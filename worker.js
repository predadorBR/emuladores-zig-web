/* Emuladores Zig — worker de emulação (casca web).
 *
 * Roda o core wasm32-freestanding fora da thread principal e publica cada
 * quadro num SharedArrayBuffer (framebuffer + ring de áudio + cabeçalho),
 * no mesmo espírito dos rings SPSC do desktop. A thread principal (app.js)
 * apresenta e coleta entrada. Dois eixos independentes: F9 = raster
 * (CPU wasm aqui, ou GPU WebGPU compute na thread principal p/
 * SNES/NES/Mega Drive/Galaga/Neo Geo/Capcom CPS1/Konami/UMK3 — ligado, o
 * core não rasteriza e
 * este worker publica o ESTADO por scanline/snapshot no lugar
 * do fb); Shift+F9 = apresentação (upload + escala
 * nearest, cadeia WebGPU -> WebGL2 -> WebGL1 -> Canvas2D, seleção
 * automática por capacidade+ms). Um eixo nunca mexe no outro.
 *
 * Layout do SAB — CONTRATO com app.js e audio-worklet.js, não mudar um lado só:
 *   0        Int32Array cabeçalho[64]:
 *              [0] frameSeq (incrementa a cada quadro publicado)
 *              [1] largura do framebuffer   [2] altura
 *              [3] emuUs (CPU do console)   [4] renderUs (desenho no core)
 *              [5] audioWriteFrames (total de quadros de áudio já escritos, monotônico)
 *              [6] controle: bit0 rodando, bit1 pausado
 *              [7] estado do core: 0 nenhum, 1 demonstração, 2 wasm, 3 erro
 *              [8] taxa de áudio do core (Hz)  [9] fps alvo x100
 *              [10] dívida de catch-up descartada (quadros, total)
 *              [11] quadros emulados (total; fps do jogo no overlay)
 *              [12] rasterKind do quadro: 0 = fb CPU na região do fb,
 *                   1 = SNES, 2 = NES, 3 = Mega Drive, 4 = Galaga,
 *                   5 = Neo Geo, 6 = Capcom CPS1, 7 = Konami,
 *                   8 = UMK3 (raster GPU;
 *                   estado empacotado na região do
 *                   fb, ver gpu-raster.js packState/unpackState)
 *              [13] bytes do estado GPU (kind>0; senão 0)
 *              [14] raster GPU aplicado no core (0/1)
 *              [25] seqlock do quadro: ímpar = worker escrevendo
 *                   a região do fb/estado + metadados [1..14],
 *                   par = quadro íntegro p/ a main copiar. A main
 *                   só aceita cópia com [25] par e igual antes/
 *                   depois (e [0] igual); senão descarta a cópia
 *                   rasgada e repete o quadro anterior declarado
 *                   no overlay — nunca mistura dois quadros
 *                   (VRAM/CGRAM desencontrados = magenta/garble).
 *   256      Int32Array entrada[64]: [0] botões P1, [1] eixo X x1000, [2] eixo Y x1000,
 *              [3] botões P2, [4] eixo X P2 x1000, [5] eixo Y P2 x1000
 *   4096     framebuffer RGBA8888, no máximo MAX_W x MAX_H
 *   FB_END   ring de áudio: AUDIO_FRAMES quadros estéreo Float32 intercalados (L,R)
 *
 * API wasm esperada (detalhe e como adaptar: README-WEB.md):
 *   memory, emu_alloc(len)->ptr, emu_free(ptr,len) [opcional],
 *   emu_open(ptr,len,systemId)->status, emu_set_bios(ptr,len,systemId) [opcional],
 *   emu_run_frame(), emu_framebuffer_ptr/width/height/stride,
 *   emu_audio_ptr(), emu_audio_frames(), emu_set_input(player,buttons,ax,ay),
 *   emu_emu_us(), emu_render_us(), emu_audio_rate(), emu_target_fps() [opcionais],
 *   emu_reset(), emu_close() [opcionais]
 * Imports que a casca oferece: env.emu_log(ptr,len), env.emu_now_ms()->f64.
 *
 * Raster GPU (mensagem {type:'gpu-raster', on} do app, eixo F9):
 * emu_gpu_raster_set_enabled(1) aplicado (retorno 1 nos sistemas
 * prontos) faz
 * emu_run_frame pular o raster CPU (renderUs=0) e o estado vale a
 * partir do PRÓXIMO quadro emulado — o quadro já publicado continua
 * fb CPU e a main o apresenta uma vez. Recusado (0: outro sistema,
 * core antigo/demo), segue CPU e o worker avisa em
 * {type:'gpu-raster-status'} sem tocar na apresentação. Netplay:
 * nunca liga (lockstep rasteriza CPU p/ o hash de fb) — np-begin
 * força CPU e np-end reaplica o pedido do F9.
 *
 * Sem emulator*.wasm ao lado da página, roda o padrão de demonstração
 * (declarado no overlay) — serve para provar F9/F10/F11/entrada/ms sem core.
 */
'use strict';
try { importScripts('gpu-raster.js'); } catch (e) { /* sem gpu-raster.js: raster CPU declarado */ }
try { importScripts('pacing.js'); } catch (e) { /* fallback mínimo abaixo */ }
try { importScripts('compat.js'); } catch (e) { /* sem compat: só .wasm cru */ }
try { importScripts('netplay.js'); } catch (e) { /* sem netplay.js: netplay declarado indisponível */ }

var MAX_W = 1280, MAX_H = 720;
var FB_OFFSET = 4096;
var AUDIO_OFFSET = FB_OFFSET + MAX_W * MAX_H * 4;
var AUDIO_FRAMES = 32768; // potência de 2: índice do ring = pos & (AUDIO_FRAMES-1)

var SYSTEM_IDS = {
  nes: 1, snes: 2, megadrive: 3, ps1: 4, n64: 5, saturn: 6, psp: 7,
  neogeo: 8, capcom: 9, konami: 10, galaga: 11, umk3: 12, ps2: 13
};

var sab = null, header = null, input = null, fbView = null, audioView = null;
var core = null;          // adaptador wasm ou demonstração
var system = 'snes';
var running = false, paused = false;
var timer = 0;
/* Pacing pelo refresh do sistema (pacing.js): deadline por quadro,
   catch-up máx. 3 com dívida excedente descartada e contada no
   cabeçalho [10]. O display (120/144 Hz) não entra aqui — quem
   apresenta é a thread principal, no rAF dela. Fallback mínimo se
   pacing.js faltar no pacote: mesma matemática, sem tabela. */
var PacingLib = (typeof Pacing !== 'undefined') ? Pacing : (function () {
  function valid(hz) { return typeof hz === 'number' && isFinite(hz) && hz >= 10 && hz <= 240; }
  return {
    rateFor: function (system, coreHz) {
      return valid(coreHz) ? coreHz
        : (system === 'snes' || system === 'nes') ? 60.0988 : 60;
    },
    createPacer: function (opts) {
      var rate = valid(opts && opts.rateHz) ? opts.rateHz : 60;
      var deadline = null, frames = 0, dropped = 0;
      function period() { return 1000 / rate; }
      return {
        rateHz: function () { return rate; },
        totalFrames: function () { return frames; },
        totalDropped: function () { return dropped; },
        setRate: function (hz) { if (valid(hz)) rate = hz; return rate; },
        reset: function (clear) {
          deadline = null;
          if (clear) { frames = 0; dropped = 0; }
        },
        nextInMs: function (now) {
          return deadline === null ? 0 : Math.max(0, deadline - now);
        },
        advance: function (now) {
          var p = period();
          if (deadline === null) {
            deadline = now + p; frames++;
            return { frames: 1, droppedNow: 0, nextInMs: p };
          }
          if (now < deadline) {
            return { frames: 0, droppedNow: 0, nextInMs: deadline - now };
          }
          var due = Math.floor((now - deadline) / p) + 1;
          if (due > 3) {
            dropped += due - 3; frames += 3; deadline = now + p;
            return { frames: 3, droppedNow: due - 3, nextInMs: p };
          }
          deadline += due * p; frames += due;
          return { frames: due, droppedNow: 0, nextInMs: Math.max(0, deadline - now) };
        }
      };
    }
  };
})();
var pacer = PacingLib.createPacer({ rateHz: 60.0988 });
var emulatedTotal = 0; // quadros emulados desde a abertura (header [11])
var audioWrite = 0;       // quadros de áudio escritos desde o início (monotônico)
/* Netplay P2P: a sessão (salas/sinalização/WebRTC) mora na thread
   principal (RTCPeerConnection não existe em worker); aqui fica só
   o core lockstep. Pacotes cruzam por postMessage: np-out (input
   local -> DataChannel) e np-in (DataChannel -> core). */
var npPlaying = false;
var npStatsTick = 0;
/* Eixo F9 (raster): pedido do usuário x aplicado no core. Pedido
   sobrevive a troca de jogo e ao netplay (que força CPU enquanto
   joga); aplicado é o que o core confirmou. */
var rasterWanted = false;
var rasterApplied = false;
var rasterKind = 0; // kind do último quadro publicado (header [12])
/* Geração estática já enviada à main (Neo Geo c_pix/fix/l0;
 * Capcom ROM gráfica,
 * dezenas de MiB residentes na GPU — fora do SAB, 1x por
 * geração via postMessage transferível). */
var rasterStaticSentGen = 0;
/* Seqlock do quadro (cabeçalho [25], contrato no topo): abre
   ANTES de escrever a região do fb/estado (publish do core wasm
   e runFrame da demonstração) e fecha no publishFrame, depois
   dos metadados e do frameSeq. Só a janela de escrita no SAB
   fica ímpar — a emulação em si roda com o lock par, senão a
   main repetiria quadro à toa. frameWriteEnd é idempotente p/
   o catch do step fechar se a escrita falhar no meio (lock
   ímpar eterno congelaria a tela repetindo o anterior). */
var frameWriteOpen = false;
function frameWriteBegin() {
  if (!header || frameWriteOpen) return;
  frameWriteOpen = true;
  Atomics.add(header, 25, 1); // ímpar: escrevendo
}
function frameWriteEnd() {
  if (!header || !frameWriteOpen) return;
  frameWriteOpen = false;
  Atomics.add(header, 25, 1); // par: quadro íntegro
  Atomics.notify(header, 25);
}

function postRasterStatus(reason) {
  post('gpu-raster-status', {
    wanted: rasterWanted, applied: rasterApplied,
    kind: rasterKind, reason: reason || ''
  });
}
/* Aplica o pedido no core atual (ou desliga). Retorna aplicado.
   Sem core ainda: só guarda o pedido p/ a abertura. */
function applyRasterWanted() {
  if (!core) { rasterApplied = false; return false; }
  var want = rasterWanted && !npPlaying;
  var res = core.setGpuRaster ? core.setGpuRaster(want)
    : { applied: false, kind: 0, reason: 'core sem raster GPU' };
  rasterApplied = !!res.applied;
  if (!rasterApplied) rasterKind = 0;
  return rasterApplied;
}

function post(type, data) {
  var msg = data || {};
  msg.type = type;
  self.postMessage(msg);
}
function log(text) { post('log', { text: String(text) }); }

function netplayDisconnect() {
  var wasPlaying = npPlaying;
  if (npPlaying && core && core.netplay) { try { core.netplay.end(); } catch (e) { /* ok */ } }
  npPlaying = false;
  /* Fim do netplay: volta o raster pedido no F9 (durante a partida
     foi CPU p/ o hash de fb). Estado GPU vale do próximo quadro. */
  if (wasPlaying) { applyRasterWanted(); postRasterStatus(''); }
}
function npReply(id, value, transfer) {
  var msg = { type: 'np-reply', id: id, value: value };
  if (transfer) self.postMessage(msg, transfer); else post('np-reply', msg);
}
function npHandle(msg) {
  var np = core && core.netplay;
  try {
    if (msg.type === 'np-prepare') {
      /* Netplay não liga raster GPU desde o prepare (o pedido
         do F9 fica guardado e volta no np-end). */
      if (core && core.setGpuRaster) core.setGpuRaster(false);
      rasterApplied = false;
      rasterKind = 0;
      postRasterStatus(rasterWanted
        ? 'netplay: raster CPU (hash de fb), GPU não ligado' : '');
      npReply(msg.id, np ? { supported: np.supported(), gameHash: np.gameHashHex() }
                         : { supported: false, gameHash: '' });
    } else if (msg.type === 'np-hello') {
      var hello = np.hello(msg.delay, !!msg.checkFramebuffer,
        msg.playerCount || 2);
      npReply(msg.id, hello, [hello.buffer]);
    } else if (msg.type === 'np-negotiate') {
      npReply(msg.id, np.negotiate(new Uint8Array(msg.bytes), msg.delay,
        !!msg.checkFramebuffer, msg.playerCount || 2));
    } else if (msg.type === 'np-begin') {
      // Adaptativo do core desligado: controlador JS (main) manda.
      /* Netplay não liga raster GPU: desliga ANTES do primeiro
         quadro lockstep (hash de fb é do raster CPU). O pedido
         do F9 fica guardado e volta no np-end. */
      if (core && core.setGpuRaster) core.setGpuRaster(false);
      rasterApplied = false;
      rasterKind = 0;
      var code = np.begin(msg.player, msg.delay, false,
        !!msg.checkFramebuffer, msg.playerCount || 2);
      npPlaying = code === 0;
      if (!npPlaying) applyRasterWanted(); // begin recusado: volta o F9
      postRasterStatus(npPlaying
        ? 'netplay: raster CPU (hash de fb), GPU não ligado' : '');
      npReply(msg.id, code);
    } else if (msg.type === 'np-end') {
      netplayDisconnect();
    } else if (msg.type === 'np-delay') {
      if (np && npPlaying) np.requestManualDelay(msg.frames);
    } else if (msg.type === 'np-in') {
      if (np && npPlaying) {
        var rc = np.receive(new Uint8Array(msg.bytes));
        if (rc !== 0) post('np-error', { code: rc });
      }
    }
  } catch (e) {
    if (msg.id != null) post('np-reply', { id: msg.id, error: String(e && e.message ? e.message : e) });
    else post('np-error', { code: -1, message: String(e && e.message ? e.message : e) });
  }
}

/* ------------------------------------------------------------------ */
/* Adaptador wasm                                                      */
/* ------------------------------------------------------------------ */
function makeWasmCore(instance, systemName) {
  var ex = instance.exports;
  var memory = ex.memory;
  if (!memory) throw new Error('wasm sem export "memory"');
  ['emu_alloc', 'emu_open', 'emu_run_frame', 'emu_framebuffer_ptr',
   'emu_framebuffer_width', 'emu_framebuffer_height'].forEach(function (name) {
    if (typeof ex[name] !== 'function') throw new Error('wasm sem export "' + name + '"');
  });

  function writeBytes(bytes) {
    var ptr = ex.emu_alloc(bytes.length) >>> 0;
    if (!ptr) throw new Error('emu_alloc(' + bytes.length + ') retornou 0');
    new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }
  function free(ptr, len) { if (typeof ex.emu_free === 'function') ex.emu_free(ptr, len); }

  return {
    kind: 'wasm',
    open: function (gameBytes, biosBytes) {
      var sid = SYSTEM_IDS[systemName] || 0;
      if (biosBytes && biosBytes.length) {
        if (typeof ex.emu_set_bios === 'function') {
          var bp = writeBytes(biosBytes);
          var bst = ex.emu_set_bios(bp, biosBytes.length, sid);
          free(bp, biosBytes.length);
          if (bst !== 0) log('emu_set_bios retornou ' + bst + ' (seguindo sem BIOS?)');
        } else {
          log('core sem emu_set_bios: BIOS apontada não foi entregue ao core');
        }
      }
      var gp = writeBytes(gameBytes);
      var st = ex.emu_open(gp, gameBytes.length, sid);
      free(gp, gameBytes.length);
      if (st !== 0) throw new Error('emu_open retornou ' + st);
    },
    setInput: function (player, buttons, ax, ay) {
      if (typeof ex.emu_set_input === 'function') ex.emu_set_input(player, buttons, ax, ay);
    },
    /* Eixo F9: pede raster GPU ao core. Aplicado só nos sistemas
       prontos (SNES/NES/Mega Drive/Galaga/Neo Geo/Capcom CPS1/Konami/UMK3)
       com
       exports emu_gpu_raster_*; recusado = CPU declarado, sem
       tocar na apresentação. O estado vale do próximo quadro. */
    setGpuRaster: function (on) {
      if (typeof ex.emu_gpu_raster_set_enabled !== 'function' ||
          typeof GpuRaster === 'undefined') {
        return { applied: false, kind: 0,
          reason: 'core sem exports emu_gpu_raster_* (wasm antigo?)' };
      }
      var applied = ex.emu_gpu_raster_set_enabled(on ? 1 : 0) === 1;
      var kind = typeof ex.emu_gpu_raster_kind === 'function'
        ? ex.emu_gpu_raster_kind() | 0 : 0;
      return { applied: applied, kind: applied ? kind : 0,
        reason: applied || !on ? ''
          : 'raster GPU pendente neste sistema (próximo: PS1; ' +
            'SNES/NES/Mega Drive/Galaga/Neo Geo/Capcom CPS1/Konami/UMK3 prontos)' };
    },
    netplay: (typeof Netplay !== 'undefined') ? Netplay.makeWasmNetplayCore(ex) : null,
    /* Roda 1 quadro e copia framebuffer+áudio para o SAB.
       Retorna {w,h,emuUs,renderUs,audioFrames}. */
    runFrame: function () {
      var t0 = performance.now();
      ex.emu_run_frame();
      var t1 = performance.now();
      return this.publish(t0, t1);
    },
    /* Só copia framebuffer+áudio do último quadro p/ o SAB (o
       tick do netplay já rodou a emulação dentro do wasm). */
    publish: function (t0, t1) {
      frameWriteBegin(); // fecha no publishFrame (metadados+seq)
      var w = Math.min(ex.emu_framebuffer_width() | 0, MAX_W);
      var h = Math.min(ex.emu_framebuffer_height() | 0, MAX_H);
      var gpuKind = 0, gpuStateBytes = 0;

      /* Raster GPU aplicado (F9, fora do netplay): o core não
         rasterizou na CPU; publica o estado empacotado na
         região do fb do SAB (estado máx. ~313 KiB do Mega
         Drive << fb; Galaga 54100 B; Neo Geo 86048 B; Capcom
         276736 B; Konami 52528 B + estáticos por geração fora
         do SAB; UMK3 289440 B) p/ a main
         reconstruir no
         compute WebGPU.
         renderUs vai 0 — quem mede render é a main. Se o estado
         não vier, desliga o pedido aplicado e cai p/ CPU
         declarado a partir do próximo quadro (este sai com o fb
         anterior, um quadro só, sem tela morta). */
      if (rasterApplied && !npPlaying &&
          typeof GpuRaster !== 'undefined') {
        var st = GpuRaster.readStateFromWasm(ex);
        /* Estáticos por geração (Neo Geo/Capcom/Konami): manda ANTES de
           publicar o quadro; a main pula declarado o quadro
           cuja geração ainda não chegou (nunca ROM velha). */
        if (st && st.staticGen &&
            st.staticGen !== rasterStaticSentGen &&
            GpuRaster.readStaticFromWasm) {
          var stat = GpuRaster.readStaticFromWasm(ex);
          if (stat && stat.gen === st.staticGen) {
            var bufs = stat.buffers.map(function (b) {
              return b.buffer.slice(b.byteOffset,
                b.byteOffset + b.byteLength);
            });
            self.postMessage({ type: 'gpu-raster-static',
              kind: stat.kind, gen: stat.gen, buffers: bufs }, bufs);
            rasterStaticSentGen = stat.gen;
          }
        }
        var need = st ? GpuRaster.stateBytes(st.kind, st.height) : 0;
        if (st && need > 0 && need <= fbView.length) {
          gpuStateBytes = GpuRaster.packState(fbView, st);
          gpuKind = st.kind;
          w = st.width;
          h = st.height;
        } else {
          rasterApplied = false;
          if (typeof ex.emu_gpu_raster_set_enabled === 'function')
            ex.emu_gpu_raster_set_enabled(0);
          postRasterStatus('estado do raster GPU não veio do core — ' +
            'voltando p/ raster CPU wasm');
        }
      }
      if (!gpuKind) {
        var stride = typeof ex.emu_framebuffer_stride === 'function'
          ? (ex.emu_framebuffer_stride() | 0) : w * 4;
        var ptr = ex.emu_framebuffer_ptr() >>> 0;
        // memory.buffer pode ter sido realocado (memory.grow) durante o quadro:
        var src = new Uint8Array(memory.buffer, ptr, stride * h);
        if (stride === w * 4) {
          fbView.set(src.subarray(0, w * h * 4));
        } else {
          for (var y = 0; y < h; y++) {
            fbView.set(src.subarray(y * stride, y * stride + w * 4), y * w * 4);
          }
        }
      }
      rasterKind = gpuKind;

      var audioFrames = 0;
      if (typeof ex.emu_audio_ptr === 'function' && typeof ex.emu_audio_frames === 'function') {
        audioFrames = Math.max(0, ex.emu_audio_frames() | 0);
        if (audioFrames > 0) {
          var aptr = ex.emu_audio_ptr() >>> 0;
          var samples = new Float32Array(memory.buffer, aptr, audioFrames * 2);
          writeAudioRing(samples, audioFrames);
        }
      }

      // Tempos separados se o core os expõe; senão tudo é "emu" e render=0
      // (o overlay mostra assim mesmo — nada de inventar divisão).
      var emuUs = typeof ex.emu_emu_us === 'function' ? ex.emu_emu_us() | 0 : Math.round((t1 - t0) * 1000);
      var renderUs = gpuKind ? 0
        : typeof ex.emu_render_us === 'function' ? ex.emu_render_us() | 0 : 0;
      return { w: w, h: h, emuUs: emuUs, renderUs: renderUs,
        audioFrames: audioFrames,
        rasterKind: gpuKind, stateBytes: gpuStateBytes };
    },
    audioRate: function () {
      return typeof ex.emu_audio_rate === 'function' ? (ex.emu_audio_rate() | 0) || 48000 : 48000;
    },
    targetFps: function () {
      return typeof ex.emu_target_fps === 'function' ? ex.emu_target_fps() || 60 : 60;
    },
    close: function () { if (typeof ex.emu_close === 'function') ex.emu_close(); }
  };
}

function writeAudioRing(samples, frames) {
  for (var i = 0; i < frames; i++) {
    var idx = ((audioWrite + i) & (AUDIO_FRAMES - 1)) * 2;
    audioView[idx] = samples[i * 2];
    audioView[idx + 1] = samples[i * 2 + 1];
  }
  audioWrite += frames;
  Atomics.store(header, 5, audioWrite | 0);
}

async function loadWasmCore(systemName, wasmUrls) {
  var imports = {
    env: {
      emu_log: function (ptr, len) {
        // memória ainda não conhecida aqui; o core de verdade registra depois.
        log('[core] emu_log(' + ptr + ', ' + len + ')');
      },
      emu_now_ms: function () { return performance.now(); }
    }
  };
  var lastErr = null;
  for (var i = 0; i < wasmUrls.length; i++) {
    try {
      var resp = await fetch(wasmUrls[i]);
      if (!resp.ok) { lastErr = new Error(wasmUrls[i] + ' -> HTTP ' + resp.status); continue; }
      var bytes;
      if (wasmUrls[i].indexOf('.b64') >= 0) {
        if (!self.WebCompat) throw new Error('compat.js ausente p/ decodificar o core');
        bytes = await self.WebCompat.decodeWasmBytes(wasmUrls[i], null, await resp.text());
      } else {
        bytes = await resp.arrayBuffer();
      }
      var result = await WebAssembly.instantiate(bytes, imports);
      var c = makeWasmCore(result.instance, systemName);
      log('core wasm carregado: ' + wasmUrls[i]);
      return c;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('nenhum wasm tentado');
}

/* ------------------------------------------------------------------ */
/* Demonstração (sem core): padrão animado 256x224, reage à entrada.   */
/* Declarada como DEMO no overlay — não é jogo rodando.                */
/* ------------------------------------------------------------------ */
function makeDemoCore() {
  var W = 256, H = 224, frame = 0, px = 120, py = 100, buttons = 0;
  return {
    kind: 'demo',
    netplay: null,
    open: function () { frame = 0; },
    setInput: function (player, b) { if (player === 0) buttons = b; },
    setGpuRaster: function () {
      return { applied: false, kind: 0,
        reason: 'demonstração sem core wasm: raster CPU' };
    },
    runFrame: function () {
      frameWriteBegin(); // escreve direto no fbView; fecha no publishFrame
      var t0 = performance.now();
      frame++;
      if (buttons & 1) py = Math.max(8, py - 2);        // cima
      if (buttons & 2) py = Math.min(H - 24, py + 2);   // baixo
      if (buttons & 4) px = Math.max(8, px - 2);        // esquerda
      if (buttons & 8) px = Math.min(W - 24, px + 2);   // direita
      var t1 = performance.now();
      var u32 = new Uint32Array(fbView.buffer, FB_OFFSET, W * H);
      for (var y = 0; y < H; y++) {
        for (var x = 0; x < W; x++) {
          var checker = ((x >> 4) + (y >> 4) + (frame >> 4)) & 1;
          var r = checker ? 38 : 22, g = 30 + ((y * 90 / H) | 0), b = 90 + ((x * 90 / W) | 0);
          if (x >= px && x < px + 16 && y >= py && y < py + 16) { r = 255; g = 179; b = 64; }
          if ((buttons & 16) && x >= px - 4 && x < px + 20 && y >= py - 4 && y < py + 20 &&
              !(x >= px && x < px + 16 && y >= py && y < py + 16)) { r = 76; g = 194; b = 255; }
          u32[y * W + x] = (255 << 24) | (b << 16) | (g << 8) | r; // RGBA8888 little-endian
        }
      }
      // silêncio na taxa nominal: mantém o ring andando sem estalar
      var silent = new Float32Array(800 * 2);
      writeAudioRing(silent, 800);
      var t2 = performance.now();
      rasterKind = 0;
      return {
        w: W, h: H,
        emuUs: Math.round((t1 - t0) * 1000),
        renderUs: Math.round((t2 - t1) * 1000),
        audioFrames: 800,
        rasterKind: 0, stateBytes: 0
      };
    },
    audioRate: function () { return 48000; },
    targetFps: function () { return 60; },
    close: function () {}
  };
}

/* ------------------------------------------------------------------ */
/* Laço de quadros: setTimeout até o próximo deadline do pacer        */
/* (mensagens entram entre quadros; Atomics.wait bloquearia o laço    */
/* de eventos do worker). A taxa é a do sistema emulado               */
/* (emu_target_fps: NTSC/PAL/placa), nunca a do display — a thread    */
/* principal apresenta no rAF dela, a 60/120/144 Hz, o quadro mais    */
/* novo publicado aqui. Catch-up máx. 3 por chamada; dívida maior é   */
/* descartada, contada no cabeçalho [10] e mostrada no overlay.       */
/* ------------------------------------------------------------------ */
function publishFrame(r, fps) {
  Atomics.store(header, 1, r.w);
  Atomics.store(header, 2, r.h);
  Atomics.store(header, 3, r.emuUs);
  Atomics.store(header, 4, r.renderUs);
  Atomics.store(header, 8, core.audioRate());
  Atomics.store(header, 9, Math.round(fps * 100));
  Atomics.store(header, 10, pacer.totalDropped() | 0);
  Atomics.store(header, 11, emulatedTotal | 0);
  Atomics.store(header, 12, r.rasterKind | 0);
  Atomics.store(header, 13, r.stateBytes | 0);
  Atomics.store(header, 14, rasterApplied ? 1 : 0);
  Atomics.add(header, 0, 1); // publica o quadro por último
  Atomics.notify(header, 0);
  frameWriteEnd(); // par: fb/estado + metadados íntegros p/ cópia
}

function step() {
  if (!running || !core) return;
  if (paused) {
    // Pausado não acumula dívida: retomar ressincroniza (pause msg).
    timer = setTimeout(step, 50);
    return;
  }
  var now = performance.now();
  var fps = PacingLib.rateFor(system, core.targetFps());
  pacer.setRate(fps, now); // NTSC<->PAL/placa no meio, sem salto
  var adv = pacer.advance(now);

  try {
    // Cada quadro vencido é emulado de verdade (áudio 1x por
    // quadro, no ring); publicar sobrescreve o SAB e a main
    // apresenta o mais novo — intermediário de catch-up não é
    // frame skip do emulador, é quadro que nasceu atrasado p/ tela.
    for (var i = 0; i < adv.frames; i++) {
      var r;
      var npRan = null;
      if (npPlaying && core.netplay) {
        // Lockstep: amostra o P1 local, manda o pacote p/ a main
        // enviar pelo DataChannel P2P e avança o que der.
        // 0 = stall/buffer: segura o último quadro (não publica).
        var pkt = core.netplay.submit(
          Atomics.load(input, 0), Atomics.load(input, 1) / 1000, Atomics.load(input, 2) / 1000);
        self.postMessage({ type: 'np-out', bytes: pkt }, [pkt.buffer]);
        npRan = core.netplay.tick(3);
        if (++npStatsTick >= 15) {
          npStatsTick = 0;
          post('np-stats', { stats: core.netplay.stats() });
        }
      }
      if (npRan !== null) {
        if (npRan === 0) continue; // stall: deadline consumido, sem rajada
        emulatedTotal += npRan;
        r = core.publish(performance.now(), performance.now());
      } else {
        core.setInput(0, Atomics.load(input, 0), Atomics.load(input, 1) / 1000, Atomics.load(input, 2) / 1000);
        core.setInput(1, Atomics.load(input, 3), Atomics.load(input, 4) / 1000, Atomics.load(input, 5) / 1000);
        r = core.runFrame();
        emulatedTotal += 1;
      }
      publishFrame(r, fps);
    }
  } catch (e) {
    frameWriteEnd(); // escrita falhou no meio: não deixa o seqlock ímpar
    Atomics.store(header, 7, 3);
    post('error', { text: 'erro no core: ' + (e && e.message ? e.message : e) });
    running = false;
    return;
  }
  // Dorme só até o próximo deadline (trabalho do quadro descontado).
  timer = setTimeout(step, pacer.nextInMs(performance.now()));
}

function startLoop() {
  if (running) return;
  running = true;
  pacer.reset(false);
  Atomics.store(header, 6, 1 | (paused ? 2 : 0));
  step();
}
function stopLoop() {
  running = false;
  clearTimeout(timer);
  if (header) Atomics.store(header, 6, 0);
}

self.onmessage = async function (ev) {
  var msg = ev.data || {};
  try {
    if (msg.type === 'init') {
      sab = msg.sab;
      header = new Int32Array(sab, 0, 64);
      input = new Int32Array(sab, 256, 64);
      fbView = new Uint8Array(sab, FB_OFFSET, MAX_W * MAX_H * 4);
      audioView = new Float32Array(sab, AUDIO_OFFSET, AUDIO_FRAMES * 2);
      post('ready', {});
    } else if (msg.type === 'open') {
      /* Pedido do eixo F9 p/ este jogo (gpuRasterWanted); em
         netplay (jogo temporário do guest) o aplicado nasce CPU
         e o pedido volta no np-end. */
      if (typeof msg.gpuRasterWanted === 'boolean')
        rasterWanted = msg.gpuRasterWanted;
      netplayDisconnect();
      stopLoop();
      if (core) { try { core.close(); } catch (e) { /* troca de jogo */ } core = null; }
      rasterApplied = false;
      rasterKind = 0;
      rasterStaticSentGen = 0; // jogo novo: estáticos de novo
      system = msg.system || 'snes';
      audioWrite = 0;
      emulatedTotal = 0;
      pacer.reset(true);
      Atomics.store(header, 5, 0);
      Atomics.store(header, 10, 0);
      Atomics.store(header, 11, 0);
      Atomics.store(header, 12, 0);
      Atomics.store(header, 13, 0);
      Atomics.store(header, 14, 0);
      frameWriteOpen = false;
      Atomics.store(header, 25, 0); // seqlock par: nenhum quadro em escrita
      try {
        core = await loadWasmCore(system, msg.wasmUrls || []);
        Atomics.store(header, 7, 2);
      } catch (e) {
        core = makeDemoCore();
        Atomics.store(header, 7, 1);
        post('demo', { text: 'core wasm não encontrado (' + (e && e.message ? e.message : e) +
          ') — padrão de demonstração, nenhum jogo está rodando' });
      }
      core.open(new Uint8Array(msg.game), msg.bios ? new Uint8Array(msg.bios) : null);
      /* Liga o raster pedido ANTES do primeiro quadro: o estado
         GPU já vale no quadro 1 (sem quadro CPU de troca). Em
         netplay fica CPU declarado (applyRasterWanted trava). */
      var rasterReason = '';
      if (rasterWanted && msg.gpuRasterApply !== false &&
          !npPlaying && core.setGpuRaster) {
        var rr = core.setGpuRaster(true);
        rasterApplied = !!rr.applied;
        rasterReason = rr.reason || '';
      }
      post('opened', { kind: core.kind, system: system,
        rasterWanted: rasterWanted, rasterApplied: rasterApplied,
        rasterReason: rasterReason });
      startLoop();
    } else if (msg.type === 'gpu-raster') {
      /* Eixo F9 ao vivo: vale do próximo quadro emulado; o quadro
         já publicado no SAB continua como está (fb CPU ou estado)
         e a main apresenta pelo kind dele. No netplay o pedido
         fica guardado, aplicado só depois do np-end. */
      rasterWanted = !!msg.on;
      var appliedNow = applyRasterWanted();
      postRasterStatus(rasterWanted && !appliedNow
        ? (npPlaying
            ? 'netplay: raster CPU (hash de fb), GPU não ligado'
            : 'raster GPU indisponível neste sistema/core — segue CPU wasm')
        : '');
    } else if (msg.type === 'gpu-raster-static') {
      /* Main perdeu os estáticos (device recriado): reenvia na
         próxima publicação. */
      rasterStaticSentGen = 0;
    } else if (msg.type && msg.type.indexOf('np-') === 0) {
      npHandle(msg);
    } else if (msg.type === 'pause') {
      paused = !!msg.paused;
      if (!paused) pacer.reset(false); // retomar sem cobrar a pausa
      if (header) Atomics.store(header, 6, (running ? 1 : 0) | (paused ? 2 : 0));
    } else if (msg.type === 'reset-pacing') {
      pacer.reset(false); // aba voltou a ficar visível
    } else if (msg.type === 'stop') {
      netplayDisconnect();
      stopLoop();
      if (core) { try { core.close(); } catch (e) { /* fim */ } core = null; }
      Atomics.store(header, 7, 0);
    }
  } catch (e) {
    if (header) Atomics.store(header, 7, 3);
    post('error', { text: String(e && e.message ? e.message : e) });
  }
};
