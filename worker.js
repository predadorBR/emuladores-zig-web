/* Emuladores Zig — worker de emulação (casca web).
 *
 * Roda o core wasm32-freestanding fora da thread principal e publica cada
 * quadro num SharedArrayBuffer (framebuffer + ring de áudio + cabeçalho),
 * no mesmo espírito dos rings SPSC do desktop. A thread principal (app.js)
 * apresenta e coleta entrada. Dois eixos independentes: F9 = raster
 * (CPU wasm aqui, ou GPU WebGPU compute na thread principal p/
 * SNES/NES/Mega Drive/Galaga/Neo Geo/Capcom CPS1/Konami/UMK3/PS1/Saturn/PSP — ligado, o
 * core não rasteriza e
 * este worker publica o ESTADO por scanline/snapshot no lugar
 * do fb; PS1 é exceção: primitivas gravadas variáveis vão por
 * postMessage ordenado c/ ack, ver ps1-raster.js); Shift+F9 = apresentação (upload + escala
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
 *                   fb, ver gpu-raster.js packState/unpackState),
 *                   9 = PS1 (primitivas por postMessage ordenado,
 *                   região do fb livre p/ o download de sync),
 *                   10 = Saturn (LineJob VDP2 + snapshots no SAB),
 *                   12 = PSP (quadro gravado do GE por
 *                   postMessage ordenado, VRAM persistente)
 *              [13] bytes do estado GPU (kind>0; senão 0;
 *                   kind 9: seq do quadro PS1 na fila)
 *              [14] raster GPU aplicado no core (0/1)
 *              [15] PS1: seq aplicado na GPU (ack da main)
 *              [16] PS1 sync: 0 ocioso, 1 aguardando download,
 *                   2 download pronto na região do fb, 3 falhou
 *              [17] PS1 sync: id do pedido corrente
 *              [26] PSP: seq aplicado na GPU (ack da main)
 *              [27] PSP sync (desligar F9): 0 ocioso,
 *                   1 aguardando download da VRAM (2 MiB na
 *                   região do fb), 2 pronto, 3 falhou
 *              [28] PSP sync: id do pedido corrente
 *                   (kind 12 = PSP, primitivas do GE por
 *                   postMessage ordenado, igual ao PS1)
 *              [25] seqlock do quadro: ímpar = worker escrevendo
 *                   a região do fb/estado + metadados [1..14],
 *                   par = quadro íntegro p/ a main copiar. A main
 *                   só aceita cópia com [25] par e igual antes/
 *                   depois (e [0] igual); senão descarta a cópia
 *                   rasgada e repete o quadro anterior declarado
 *                   no overlay — nunca mistura dois quadros
 *                   (VRAM/CGRAM desencontrados = magenta/garble).
 *   256      Int32Array entrada[64]: [0] botões P1, [1] eixo X x1000, [2] eixo Y x1000,
 *              [3] botões P2, [4] eixo X P2 x1000, [5] eixo Y P2 x1000,
 *              [6] stylus NDS down, [7] stylus x 0..255, [8] stylus y 0..191
 *   4096     framebuffer RGBA8888, no máximo MAX_W x MAX_H
 *   FB_END   ring de áudio: AUDIO_FRAMES quadros estéreo Float32 intercalados (L,R)
 *   RANGE    disco sob demanda: 256 KiB p/ o intervalo buscado
 *            pela main (HTTP Range); cabeçalho [18] estado
 *            (0 ocioso, 1 aguardando, 2 pronto, 3 falhou),
 *            [19] id do pedido, [20] fileId, [21] len,
 *            [22] offset baixo, [23] offset alto, [24] bytes
 *            prontos. O worker bloqueia em Atomics.wait no
 *            import emu_disc_range_read, igual ao sync PS1.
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
 * prontos: SNES/NES/Mega Drive/Galaga/Neo Geo/Capcom CPS1/Konami/UMK3/PS1/Saturn/PSP) faz
 * emu_run_frame pular o raster CPU (renderUs=0) e o estado vale a
 * partir do PRÓXIMO quadro emulado — o quadro já publicado continua
 * fb CPU e a main o apresenta uma vez. Recusado (0: outro sistema,
 * core antigo/demo), segue CPU e o worker avisa em
 * {type:'gpu-raster-status'} sem tocar na apresentação. Netplay:
 * nunca liga (lockstep rasteriza CPU p/ o hash de fb) — np-begin
 * força CPU e np-end reaplica o pedido do F9.
 *
 * Save NDS: a main entrega o .sav guardado em msg.save na
 * abertura (emu_set_pending_save antes do emu_open; core
 * normaliza p/ o chip e reboot antes do 1o quadro). Dirty do
 * core (checagem a cada ~300 quadros) vira {type:'nds-save-dirty'}
 * 1x por episodio; main grava (debounce OPFS/IDB) e responde
 * 'nds-save-saved' c/ o hash do snapshot. Read/import por
 * 'nds-save-read'/'nds-save-import' c/ id (reply 'nds-save-reply').
 *
 * Sem emulator*.wasm ao lado da página, roda o padrão de demonstração
 * (declarado no overlay) — serve para provar F9/F10/F11/entrada/ms sem core.
 */
'use strict';
try { importScripts('gpu-raster.js'); } catch (e) { /* sem gpu-raster.js: raster CPU declarado */ }
try { importScripts('ps1-raster.js'); } catch (e) { /* sem ps1-raster.js: PS1 raster CPU declarado */ }
try { importScripts('psp-raster.js'); } catch (e) { /* sem psp-raster.js: PSP raster CPU declarado */ }
try { importScripts('pacing.js'); } catch (e) { /* fallback mínimo abaixo */ }
try { importScripts('compat.js'); } catch (e) { /* sem compat: só .wasm cru */ }
try { importScripts('netplay.js'); } catch (e) { /* sem netplay.js: netplay declarado indisponível */ }

var MAX_W = 1280, MAX_H = 720;
var FB_OFFSET = 4096;
var AUDIO_OFFSET = FB_OFFSET + MAX_W * MAX_H * 4;
var AUDIO_FRAMES = 32768; // potência de 2: índice do ring = pos & (AUDIO_FRAMES-1)
var RANGE_OFFSET = AUDIO_OFFSET + AUDIO_FRAMES * 2 * 4;
var RANGE_BYTES = 256 * 1024; // bloco do core (disc_source/PSP)

var SYSTEM_IDS = {
  nes: 1, snes: 2, megadrive: 3, ps1: 4, n64: 5, saturn: 6, psp: 7,
  neogeo: 8, capcom: 9, konami: 10, galaga: 11, umk3: 12, ps2: 13,
  nds: 14, gamecube: 15
};

var sab = null, header = null, input = null, fbView = null, audioView = null;
var rangeView = null, discRangeId = 0;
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

/* Segundo plano (minimizar/fora de foco): o setTimeout deste worker
   é estrangulado pelo navegador com a aba escondida (clamp de 1 s,
   depois 1/min), então a emulação "parava" mesmo com o worker vivo
   e o rAF da main parado só na apresentação. Quem agenda o próximo
   quadro passa a ser um worker auxiliar bloqueado em Atomics.wait
   (espera do SO, sem timer p/ estrangular): ele dorme até o
   deadline do pacer e avisa por postMessage, que não é timer e
   não é estrangulado. Este worker nunca bloqueia: mensagens
   (pause, np-in do netplay, sync) entram entre quadros como antes,
   e o pacer/deadline/catch-up são exatamente os mesmos — nada de
   preservar dívida nem mudar pacing. Sem worker aninhado/SAB
   (Safari antigo), cai p/ setTimeout declarado no log: em segundo
   plano esse navegador pode estrangular. */
var TICKER_SRC =
  'var sab=new SharedArrayBuffer(4);var view=new Int32Array(sab);' +
  'onmessage=function(e){var ms=e.data.ms|0;' +
  'if(ms>0)Atomics.wait(view,0,0,ms);' +
  'postMessage({gen:e.data.gen});};';
var ticker = null, tickerTried = false, schedGen = 0;
function ensureTicker() {
  if (tickerTried) return ticker;
  tickerTried = true;
  try {
    if (typeof Worker === 'undefined' ||
        typeof SharedArrayBuffer === 'undefined' ||
        typeof Blob === 'undefined' || !URL.createObjectURL) {
      throw new Error('sem worker aninhado/SAB');
    }
    var url = URL.createObjectURL(
      new Blob([TICKER_SRC], { type: 'text/javascript' }));
    ticker = new Worker(url);
    ticker.onmessage = function (e) {
      if (e.data && e.data.gen === schedGen) step();
    };
    ticker.onerror = function () {
      ticker = null;
      post('log', { text: 'segundo plano: ticker caiu, ' +
        'agendamento voltou p/ setTimeout (pode estrangular ' +
        'minimizado)' });
      if (running) scheduleStep(0);
    };
    post('log', { text: 'segundo plano: ticker Atomics ativo — ' +
      'emulação continua minimizado/fora de foco, apresentação ' +
      'pausa e volta no quadro mais novo' });
  } catch (err) {
    ticker = null;
    post('log', { text: 'segundo plano: sem ticker (' +
      (err && err.message ? err.message : err) +
      '), agendamento por setTimeout pode estrangular minimizado' });
  }
  return ticker;
}
function scheduleStep(ms) {
  var gen = ++schedGen;
  var delay = Math.max(0, Math.min(1000, Math.floor(ms || 0)));
  if (ensureTicker()) {
    ticker.postMessage({ gen: gen, ms: delay });
  } else {
    timer = setTimeout(function () {
      if (gen === schedGen) step();
    }, delay);
  }
}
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
var appliedRasterKind = 0; // kind aplicado no core (0 = CPU)
/* PS1 (kind 9): fila ordenada de primitivas p/ a main.
 * ps1Seq monotônica da sessão; ack da main no header [15];
 * ps1SentGen = geração da base de VRAM já enviada. */
var ps1Seq = 0;
var ps1SentGen = 0;
var ps1SyncId = 0;
/* PSP (kind 12): fila ordenada do quadro gravado do GE.
 * pspSeq monotônica da sessão; ack da main no header [26]. */
var pspSeq = 0;
var pspSyncId = 0;
var wasmEx = null; // exports do core corrente (sync do PS1)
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
  appliedRasterKind = rasterApplied ? (res.kind | 0) : 0;
  if (!rasterApplied) rasterKind = 0;
  return rasterApplied;
}

/* PS1: copia o gravado do core e manda p/ a main na fila
 * ordenada (transferível), com a base da VRAM quando a
 * geração de resync muda; limpa o gravador depois de copiar
 * (sem limpar, os comandos aplicariam 2x na GPU). Retorna
 * {seq, state} ou null se o estado não veio. */
function ps1CopyAndPost(ex) {
  if (typeof Ps1Raster === 'undefined') return null;
  var state = Ps1Raster.readStateFromWasm(ex);
  if (!state) return null;
  var base = null;
  if (state.gen !== ps1SentGen) {
    base = Ps1Raster.readBaseFromWasm(ex);
    if (!base) return null;
  }
  var seq = ++ps1Seq;
  var msg = { type: 'ps1-frame', seq: seq, gen: state.gen,
    width: state.width, height: state.height, scan: state.scan,
    overflow: state.overflow,
    cmds: state.cmds.buffer, pokes: state.pokes.buffer,
    batches: state.batches.buffer,
    base: base ? base.buffer : null };
  var transfer = [msg.cmds, msg.pokes, msg.batches];
  if (base) transfer.push(msg.base);
  self.postMessage(msg, transfer);
  if (base) ps1SentGen = state.gen;
  if (typeof ex.emu_gpu_raster_ps1_clear === 'function')
    ex.emu_gpu_raster_ps1_clear();
  if (state.overflow)
    log('raster GPU PS1: gravador estourou (overflow total ' +
      state.misc.overflowTotal + ') — main declara e volta p/ CPU');
  return { seq: seq, state: state };
}

/* PS1 sync (import emu_ps1_gpu_sync do core, no meio da
 * emulação): kind 2 = gravador cheio (enfileira e segue);
 * kind 1 = jogo leu a VRAM (enfileira, pede download à main
 * e bloqueia em Atomics.wait até a VRAM baixar p/ a região
 * do fb do SAB; copia p/ o wasm e retorna 0). Timeout/falha
 * retorna 2: enfileirado sem baixar, leitura com VRAM velha
 * declarada e próxima leitura tenta de novo. */
function ps1SyncImport(ex, kind) {
  if (!ex) return -1;
  var posted = ps1CopyAndPost(ex);
  if (!posted) return -1;
  if (kind === 2) return 2;
  return ps1RequestDownload(ex, posted.seq) ? 0 : 2;
}

/* Pede à main aplicar a fila até seq e baixar a VRAM p/ a
 * região do fb do SAB; bloqueia este worker (Atomics.wait)
 * e copia p/ a VRAM do core. true = baixou. */
function ps1RequestDownload(ex, seq) {
  if (!header || !fbView) return false;
  var id = ++ps1SyncId;
  Atomics.store(header, 17, id);
  Atomics.store(header, 16, 1);
  post('ps1-sync', { id: id, seq: seq });
  var deadline = performance.now() + 5000;
  while (Atomics.load(header, 16) === 1 &&
         performance.now() < deadline) {
    Atomics.wait(header, 16, 1, 250);
  }
  var state = Atomics.load(header, 16);
  Atomics.store(header, 16, 0);
  if (state !== 2 || Atomics.load(header, 17) !== id) {
    ps1SyncId++; // invalida resposta tardia
    log('raster GPU PS1: download de VRAM ' +
      (state === 3 ? 'falhou na main' : 'expirou (5 s)') +
      ' — segue com a VRAM anterior, próximo sync tenta de novo');
    return false;
  }
  var ptr = typeof ex.emu_gpu_raster_ps1_vram_ptr === 'function'
    ? ex.emu_gpu_raster_ps1_vram_ptr() >>> 0 : 0;
  if (!ptr) return false;
  new Uint8Array(ex.memory.buffer, ptr, 1024 * 512 * 2)
    .set(fbView.subarray(0, 1024 * 512 * 2));
  return true;
}

/* PSP: copia o quadro gravado do GE e manda p/ a main na
 * fila ordenada (transferível); libera o Frame no core
 * depois de copiar (sem liberar, o próximo pack seguraria
 * o quadro velho). Resync/pools são do core (upload
 * integral + dedupe invalidado ao ligar) — sem base aqui.
 * Retorna {seq, state} ou null. */
function pspCopyAndPost(ex) {
  if (typeof PspRaster === 'undefined') return null;
  var state = PspRaster.readStateFromWasm(ex);
  if (!state) return null;
  var seq = ++pspSeq;
  var names = ['cmd', 'prims', 'states', 'tileStart', 'tileList',
               'xfer', 'texData', 'texUp', 'clutData', 'clutUp'];
  var msg = { type: 'psp-frame', seq: seq, gen: state.gen,
    width: state.width, height: state.height, disp: state.disp,
    oom: state.oom, primCount: state.misc.primCount };
  var transfer = [];
  for (var i = 0; i < names.length; i++) {
    msg[names[i]] = state[names[i]].buffer;
    transfer.push(msg[names[i]]);
  }
  self.postMessage(msg, transfer);
  if (typeof ex.emu_gpu_raster_psp_clear === 'function')
    ex.emu_gpu_raster_psp_clear();
  if (state.oom)
    log('raster GPU PSP: gravador do GE sem memória (oom) — ' +
      'main declara e volta p/ CPU');
  return { seq: seq, state: state };
}

/* PSP desligando o F9: pede à main aplicar a fila até seq
 * e baixar a VRAM da GPU (2 MiB) p/ a região do fb do SAB;
 * bloqueia (Atomics.wait) e copia p/ a VRAM do core.
 * true = baixou. Falha: CPU segue com a VRAM anterior,
 * declarado no log (nunca finge que baixou). */
function pspRequestDownload(ex, seq) {
  if (!header || !fbView) return false;
  var id = ++pspSyncId;
  Atomics.store(header, 28, id);
  Atomics.store(header, 27, 1);
  post('psp-sync', { id: id, seq: seq });
  var deadline = performance.now() + 5000;
  while (Atomics.load(header, 27) === 1 &&
         performance.now() < deadline) {
    Atomics.wait(header, 27, 1, 250);
  }
  var state = Atomics.load(header, 27);
  Atomics.store(header, 27, 0);
  if (state !== 2 || Atomics.load(header, 28) !== id) {
    pspSyncId++; // invalida resposta tardia
    log('raster GPU PSP: download de VRAM ao desligar ' +
      (state === 3 ? 'falhou na main' : 'expirou (5 s)') +
      ' — CPU segue com a VRAM anterior');
    return false;
  }
  var ptr = typeof ex.emu_gpu_raster_psp_vram_ptr === 'function'
    ? ex.emu_gpu_raster_psp_vram_ptr() >>> 0 : 0;
  if (!ptr) return false;
  new Uint8Array(ex.memory.buffer, ptr, 2 * 1024 * 1024)
    .set(fbView.subarray(0, 2 * 1024 * 1024));
  return true;
}

/* Disco sob demanda (import emu_disc_range_read do core, no
 * meio da emulação/abertura): pede o intervalo exato à main
 * (Range 206 + cache LRU/OPFS lá), bloqueia em Atomics.wait e
 * copia p/ a memória wasm. Retorno = bytes ou -1 (erro/
 * cancelado/sem SAB — o core declara a falha de leitura). */
function discRangeImport(fileId, offsetLo, offsetHi, dstPtr, len) {
  if (!header || !rangeView || !wasmEx) return -1;
  if (len <= 0 || len > RANGE_BYTES) return -1;
  var id = ++discRangeId;
  Atomics.store(header, 19, id);
  Atomics.store(header, 20, fileId | 0);
  Atomics.store(header, 21, len | 0);
  Atomics.store(header, 22, offsetLo | 0);
  Atomics.store(header, 23, offsetHi | 0);
  Atomics.store(header, 24, 0);
  Atomics.store(header, 18, 1);
  post('disc-range', {
    id: id,
    fileId: fileId | 0,
    offset: (offsetHi >>> 0) * 4294967296 + (offsetLo >>> 0),
    len: len | 0
  });
  /* Rede lenta pode demorar; cancelar na main acorda com
     estado 3. Teto generoso p/ não matar boot em rede ruim. */
  var deadline = performance.now() + 120000;
  while (Atomics.load(header, 18) === 1 &&
         performance.now() < deadline) {
    Atomics.wait(header, 18, 1, 250);
  }
  var state = Atomics.load(header, 18);
  var got = Atomics.load(header, 24) | 0;
  Atomics.store(header, 18, 0);
  if (state !== 2 || Atomics.load(header, 19) !== id || got !== len) {
    discRangeId++; // invalida resposta tardia
    log('disco sob demanda: leitura fileId=' + fileId + ' len=' +
      len + ' ' + (state === 3 ? 'falhou/cancelada na main'
        : 'expirou (120 s)'));
    return -1;
  }
  new Uint8Array(wasmEx.memory.buffer, dstPtr >>> 0, len)
    .set(rangeView.subarray(0, len));
  return len;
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
function npDrainSync() {
  var np = core && core.netplay;
  if (!np || !np.syncPump) return;
  var pumped = np.syncPump();
  if (!pumped) return;
  pumped.out.forEach(function (m) {
    self.postMessage({ type: 'np-sync-out', toMask: m.toMask, bytes: m.bytes },
      [m.bytes.buffer]);
  });
}
function npHandle(msg) {
  var np = core && core.netplay;
  try {
    if (msg.type === 'np-prepare') {
      /* Netplay não liga raster GPU desde o prepare (o pedido
         do F9 fica guardado e volta no np-end). */
      if (core && core.setGpuRaster) core.setGpuRaster(false);
      rasterApplied = false;
      appliedRasterKind = 0;
      rasterKind = 0;
      postRasterStatus(rasterWanted
        ? 'netplay: raster CPU (hash de fb), GPU não ligado' : '');
      npReply(msg.id, np ? { supported: np.supported(), gameHash: np.gameHashHex(),
                             // Teto do jogo/placa (arcade 2P/4P):
                             // sessão recusa sala acima dele.
                             maxPlayers: np.maxPlayers ? np.maxPlayers() : null,
                             topGear: np.topGear ? np.topGear() : null }
                         : { supported: false, gameHash: '', maxPlayers: null,
                             topGear: null });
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
      appliedRasterKind = 0;
      rasterKind = 0;
      var code = np.begin(msg.player, msg.delay, false,
        !!msg.checkFramebuffer, msg.playerCount || 2,
        msg.cameraIndex == null ? -1 : msg.cameraIndex);
      npPlaying = code === 0;
      if (!npPlaying) applyRasterWanted(); // begin recusado: volta o F9
      postRasterStatus(npPlaying
        ? 'netplay: raster CPU (hash de fb), GPU não ligado' : '');
      npReply(msg.id, code);
    } else if (msg.type === 'np-end') {
      netplayDisconnect();
    } else if (msg.type === 'np-delay') {
      if (np && npPlaying) np.requestManualDelay(msg.frames);
    } else if (msg.type === 'np-session') {
      // Controle de sessão 8P do host (drop/pausa/resume).
      if (np && npPlaying) {
        if (msg.kind === 'drop-player' && np.dropPlayer)
          np.dropPlayer(msg.player | 0, msg.frame | 0);
        else if (msg.kind === 'host-pause' && np.hostPause)
          np.hostPause(msg.frame | 0);
        else if (msg.kind === 'host-resume' && np.hostResume)
          np.hostResume();
      }
    } else if (msg.type === 'np-in') {
      if (np && npPlaying) {
        var bytes = new Uint8Array(msg.bytes);
        if (typeof Netplay !== 'undefined' && Netplay.isSyncBytes(bytes)) {
          var src = np.syncReceive(msg.from || 0, bytes);
          npDrainSync();
          if (src === -10) {
            var st = np.syncStatus ? np.syncStatus() : null;
            post('np-error', { code: src,
              message: st && st.text ? st.text : 'sincronização falhou' });
          }
        } else {
          var rc = np.receiveFrom ? np.receiveFrom(msg.from || 0, bytes)
            : np.receive(bytes);
          if (rc !== 0) post('np-error', { code: rc });
        }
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
  wasmEx = ex; // sync do PS1 (import) lê o gravado daqui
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
    open: function (gameBytes, biosBytes, saveBytes) {
      var sid = SYSTEM_IDS[systemName] || 0;
      if (typeof ex.emu_set_pending_save === 'function') {
        if (saveBytes && saveBytes.length) {
          var sp = writeBytes(saveBytes);
          var sst = ex.emu_set_pending_save(sp, saveBytes.length);
          free(sp, saveBytes.length);
          if (sst !== 0) log('emu_set_pending_save retornou ' + sst);
        } else {
          ex.emu_set_pending_save(0, 0);
        }
      } else if (saveBytes && saveBytes.length) {
        log('core sem emu_set_pending_save: save guardado nao entregue (wasm antigo)');
      }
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
    /* Disco sob demanda: descritor texto (nome + fileId/total/
       isAudio/pregap por track); as leituras voltam pelo import
       emu_disc_range_read durante a abertura e o jogo. */
    openDisc: function (descriptorBytes, biosBytes, saveBytes) {
      if (typeof ex.emu_set_pending_save === 'function') {
        if (saveBytes && saveBytes.length) {
          var sp = writeBytes(saveBytes);
          var sst = ex.emu_set_pending_save(sp, saveBytes.length);
          free(sp, saveBytes.length);
          if (sst !== 0) log('emu_set_pending_save retornou ' + sst);
        } else {
          ex.emu_set_pending_save(0, 0);
        }
      }
      var sid = SYSTEM_IDS[systemName] || 0;
      if (typeof ex.emu_open_disc !== 'function')
        throw new Error('core wasm sem emu_open_disc (wasm antigo ' +
          'sem disco sob demanda); reconstrua o core web');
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
      var dp = writeBytes(descriptorBytes);
      var st = ex.emu_open_disc(dp, descriptorBytes.length, sid);
      free(dp, descriptorBytes.length);
      if (st !== 0) {
        var detail = '';
        if (typeof ex.emu_last_error_ptr === 'function' &&
            typeof ex.emu_last_error_len === 'function') {
          var lp = ex.emu_last_error_ptr() >>> 0;
          var ll = ex.emu_last_error_len() | 0;
          if (lp && ll > 0)
            detail = ': ' + new TextDecoder().decode(
              new Uint8Array(memory.buffer, lp, ll));
        }
        throw new Error('emu_open_disc retornou ' + st + detail);
      }
    },
    setInput: function (player, buttons, ax, ay, rx, ry) {
      if (typeof ex.emu_set_input_ex === 'function')
        ex.emu_set_input_ex(player, buttons, ax, ay, rx || 0, ry || 0);
      else if (typeof ex.emu_set_input === 'function')
        ex.emu_set_input(player, buttons, ax, ay);
    },
    /* Eixo F9: pede raster GPU ao core. Aplicado só nos sistemas
       prontos (SNES/NES/Mega Drive/Galaga/Neo Geo/Capcom CPS1/Konami/UMK3/PS1/Saturn/PSP)
       com
       exports emu_gpu_raster_*; recusado = CPU declarado, sem
       tocar na apresentação. O estado vale do próximo quadro.
       PS1 desligando: baixa a VRAM da GPU ANTES (fila aplicada
       + download bloqueante), senão a CPU rasterizaria sobre
       a VRAM de quando o F9 ligou. */
    setGpuRaster: function (on) {
      if (typeof ex.emu_gpu_raster_set_enabled !== 'function' ||
          typeof GpuRaster === 'undefined') {
        return { applied: false, kind: 0,
          reason: 'core sem exports emu_gpu_raster_* (wasm antigo?)' };
      }
      if (!on && appliedRasterKind === 9) {
        var posted = ps1CopyAndPost(ex);
        var downloaded = posted &&
          ps1RequestDownload(ex, posted.seq);
        if (!downloaded)
          log('raster GPU PS1: desligando sem baixar a VRAM ' +
            '(download falhou) — CPU segue com a VRAM anterior');
      }
      if (!on && appliedRasterKind === 12) {
        var postedPsp = pspCopyAndPost(ex);
        var downloadedPsp = postedPsp &&
          pspRequestDownload(ex, postedPsp.seq);
        if (!downloadedPsp)
          log('raster GPU PSP: desligando sem baixar a VRAM ' +
            '(download falhou) — CPU segue com a VRAM anterior');
      }
      var applied = ex.emu_gpu_raster_set_enabled(on ? 1 : 0) === 1;
      var kind = typeof ex.emu_gpu_raster_kind === 'function'
        ? ex.emu_gpu_raster_kind() | 0 : 0;
      if (on && kind === 9 && typeof Ps1Raster === 'undefined') {
        ex.emu_gpu_raster_set_enabled(0);
        return { applied: false, kind: 0,
          reason: 'raster GPU do PS1 indisponível: ps1-raster.js ' +
            'ausente no pacote — segue CPU wasm' };
      }
      if (on && kind === 12 && typeof PspRaster === 'undefined') {
        ex.emu_gpu_raster_set_enabled(0);
        return { applied: false, kind: 0,
          reason: 'raster GPU do PSP indisponível: psp-raster.js ' +
            'ausente no pacote — segue CPU wasm' };
      }
      return { applied: applied, kind: applied ? kind : 0,
        reason: applied || !on ? ''
          : 'raster GPU pendente neste sistema (fila: N64/PS2/NDS; ' +
            'SNES/NES/Mega Drive/Galaga/Neo Geo/Capcom CPS1/Konami/UMK3/PS1/Saturn/PSP prontos)' };
    },
    setTouch: function (down, x, y) {
      if (typeof ex.emu_set_touch === 'function') {
        ex.emu_set_touch(down ? 1 : 0, x | 0, y | 0);
      }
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
         do SAB; UMK3 289440 B; PS1 fora do SAB, fila ordenada)
         p/ a main
         reconstruir no
         compute WebGPU.
         renderUs vai 0 — quem mede render é a main. Se o estado
         não vier, desliga o pedido aplicado e cai p/ CPU
         declarado a partir do próximo quadro (este sai com o fb
         anterior, um quadro só, sem tela morta). */
      if (rasterApplied && !npPlaying && appliedRasterKind === 9) {
        /* PS1: primitivas variáveis na fila ordenada (não no
           SAB); header [13] = seq do quadro p/ a main casar
           com a fila. Falha ao copiar = volta p/ CPU declarado
           do próximo quadro (este sai com o fb anterior). */
        var postedPs1 = ps1CopyAndPost(ex);
        if (postedPs1) {
          gpuKind = 9;
          gpuStateBytes = postedPs1.seq;
          w = postedPs1.state.width;
          h = postedPs1.state.height;
        } else {
          rasterApplied = false;
          appliedRasterKind = 0;
          if (typeof ex.emu_gpu_raster_set_enabled === 'function')
            ex.emu_gpu_raster_set_enabled(0);
          postRasterStatus('estado do raster GPU PS1 não veio ' +
            'do core — voltando p/ raster CPU wasm');
        }
      } else if (rasterApplied && !npPlaying &&
          appliedRasterKind === 12) {
        /* PSP: quadro gravado do GE na fila ordenada (não no
           SAB); header [13] = seq p/ a main casar com a fila.
           Falha ao copiar = volta p/ CPU declarado do próximo
           quadro (este sai com o fb anterior). */
        var postedPsp2 = pspCopyAndPost(ex);
        if (postedPsp2) {
          gpuKind = 12;
          gpuStateBytes = postedPsp2.seq;
          w = postedPsp2.state.width;
          h = postedPsp2.state.height;
        } else {
          rasterApplied = false;
          appliedRasterKind = 0;
          if (typeof ex.emu_gpu_raster_set_enabled === 'function')
            ex.emu_gpu_raster_set_enabled(0);
          postRasterStatus('estado do raster GPU PSP não veio ' +
            'do core — voltando p/ raster CPU wasm');
        }
      } else if (rasterApplied && !npPlaying &&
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
    saveInfo: function () {
      if (typeof ex.emu_save_len !== 'function') return null;
      var len = ex.emu_save_len() | 0;
      if (!len) return null;
      return { len: len,
        loaded: typeof ex.emu_save_loaded === 'function' &&
          ex.emu_save_loaded() === 1,
        sourceLen: typeof ex.emu_save_source_len === 'function'
          ? ex.emu_save_source_len() | 0 : 0,
        extra: typeof ex.emu_save_extra === 'function' &&
          ex.emu_save_extra() === 1 };
    },
    saveDirty: function () {
      return typeof ex.emu_save_dirty === 'function' &&
        ex.emu_save_dirty() === 1;
    },
    saveCheck: function () {
      return typeof ex.emu_save_check === 'function' &&
        ex.emu_save_check() === 1;
    },
    readSave: function () {
      var info = this.saveInfo();
      if (!info) return null;
      var ptr = ex.emu_save_ptr() >>> 0;
      var bytes = new Uint8Array(memory.buffer, ptr, info.len).slice();
      var hashLo = ex.emu_save_hash_lo() >>> 0; // lo antes do hi
      var hashHi = ex.emu_save_hash_hi() >>> 0;
      return { bytes: bytes, hashLo: hashLo, hashHi: hashHi,
               len: info.len };
    },
    markSaveSaved: function (hashLo, hashHi) {
      if (typeof ex.emu_save_mark_saved === 'function')
        ex.emu_save_mark_saved(hashLo >>> 0, hashHi >>> 0);
    },
    importSave: function (bytes) {
      if (typeof ex.emu_import_save !== 'function')
        throw new Error('core sem emu_import_save (wasm antigo)');
      var ptr = writeBytes(bytes);
      var st = ex.emu_import_save(ptr, bytes.length);
      free(ptr, bytes.length);
      if (st !== 0) throw new Error('emu_import_save retornou ' + st);
      return this.saveInfo();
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
      emu_now_ms: function () { return performance.now(); },
      /* Sync/flush do raster PS1 no meio da emulação (só
         dispara com kind 9 ligado; ver ps1SyncImport). */
      emu_ps1_gpu_sync: function (kind) {
        return ps1SyncImport(wasmEx, kind | 0);
      },
      /* Disco sob demanda: só dispara com jogo de disco aberto
         por emu_open_disc (ver discRangeImport). */
      emu_disc_range_read: function (fileId, offsetLo, offsetHi, dstPtr, len) {
        return discRangeImport(fileId | 0, offsetLo | 0,
          offsetHi | 0, dstPtr | 0, len | 0);
      }
    }
  };
  var attempts = [];
  for (var i = 0; i < wasmUrls.length; i++) {
    var name = String(wasmUrls[i]).split('/').pop();
    try {
      var ctl = typeof AbortController !== 'undefined'
        ? new AbortController() : null;
      var timer = ctl ? setTimeout(function () { ctl.abort(); }, 45000) : 0;
      var resp;
      try {
        resp = await fetch(wasmUrls[i],
          ctl ? { signal: ctl.signal } : undefined);
      } finally { if (timer) clearTimeout(timer); }
      if (!resp.ok) throw new Error(name + ' -> HTTP ' + resp.status);
      var bytes;
      if (wasmUrls[i].indexOf('.b64') >= 0) {
        if (!self.WebCompat) throw new Error('compat.js ausente p/ decodificar o core');
        bytes = await self.WebCompat.decodeWasmBytes(wasmUrls[i], null, await resp.text());
      } else {
        bytes = await resp.arrayBuffer();
      }
      if (typeof WebAssembly.validate === 'function' &&
          !WebAssembly.validate(bytes)) {
        throw new Error(name + ': WebAssembly.validate recusou ' +
          '(features acima deste Chromium — ex.: SIMD no webOS antigo)');
      }
      var result = await WebAssembly.instantiate(bytes, imports);
      var c = makeWasmCore(result.instance, systemName);
      log('core wasm carregado: ' + name + ' (' +
        Math.round((bytes.byteLength || 0) / 1048576 * 10) / 10 + ' MiB)');
      return c;
    } catch (e) {
      attempts.push(name + ': ' + (e && e.message ? e.message : e));
      log('tentativa de core falhou — ' + attempts[attempts.length - 1]);
    }
  }
  throw new Error(attempts.join(' | ') || 'nenhum wasm tentado');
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
    saveInfo: function () { return null; },
    saveDirty: function () { return false; },
    saveCheck: function () { return false; },
    readSave: function () { return null; },
    markSaveSaved: function () {},
    importSave: function () { throw new Error('demonstração sem save'); },
    close: function () {}
  };
}

/* ------------------------------------------------------------------ */
/* Laço de quadros: ticker Atomics até o próximo deadline do pacer  */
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

var saveDirtyPosted = false;
function maybePostSaveDirty(forceCheck) {
  if (!core || system !== 'nds') return;
  var dirty = forceCheck ? core.saveCheck() : core.saveDirty();
  if (dirty && !saveDirtyPosted) {
    saveDirtyPosted = true;
    post('nds-save-dirty', {});
  }
}

function step() {
  if (!running || !core) return;
  if (paused) {
    // Pausado não acumula dívida: retomar ressincroniza (pause msg).
    scheduleStep(50);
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
        npDrainSync();
        var pkt = core.netplay.submit(
          Atomics.load(input, 0), Atomics.load(input, 1) / 1000, Atomics.load(input, 2) / 1000);
        if (pkt) self.postMessage({ type: 'np-out', bytes: pkt }, [pkt.buffer]);
        npRan = core.netplay.tick(3);
        npDrainSync();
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
        /* PS1 GPU: comandos não podem se perder (VRAM
           persistente) — se a main atrasar >12 quadros na
           fila, segura a emulação (dívida de pacing descartada
           e contada pelo pacer) em vez de enfileirar sem teto. */
        if (rasterApplied && appliedRasterKind === 9 && header) {
          var waitedMs = 0;
          while (ps1Seq - Atomics.load(header, 15) > 12 &&
                 waitedMs < 1000) {
            Atomics.wait(header, 15, Atomics.load(header, 15), 50);
            waitedMs += 50;
          }
        }
        if (rasterApplied && appliedRasterKind === 12 && header) {
          var waitedMsPsp = 0;
          while (pspSeq - Atomics.load(header, 26) > 12 &&
                 waitedMsPsp < 1000) {
            Atomics.wait(header, 26, Atomics.load(header, 26), 50);
            waitedMsPsp += 50;
          }
        }
        if (core.setTouch) {
          core.setTouch(Atomics.load(input, 6) !== 0,
            Atomics.load(input, 7), Atomics.load(input, 8));
        }
        core.setInput(0, Atomics.load(input, 0), Atomics.load(input, 1) / 1000, Atomics.load(input, 2) / 1000, Atomics.load(input, 9) / 1000, Atomics.load(input, 10) / 1000);
        core.setInput(1, Atomics.load(input, 3), Atomics.load(input, 4) / 1000, Atomics.load(input, 5) / 1000);
        r = core.runFrame();
        emulatedTotal += 1;
      }
      publishFrame(r, fps);
      maybePostSaveDirty(false);
    }
  } catch (e) {
    frameWriteEnd(); // escrita falhou no meio: não deixa o seqlock ímpar
    Atomics.store(header, 7, 3);
    post('error', { text: 'erro no core: ' + (e && e.message ? e.message : e) });
    running = false;
    return;
  }
  // Dorme só até o próximo deadline (trabalho do quadro descontado).
  scheduleStep(pacer.nextInMs(performance.now()));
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
  schedGen++; // invalida tick pendente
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
      rangeView = new Uint8Array(sab, RANGE_OFFSET, RANGE_BYTES);
      post('ready', {});
    } else if (msg.type === 'open') {
      /* Pedido do eixo F9 p/ este jogo (gpuRasterWanted); em
         netplay (jogo temporário do guest) o aplicado nasce CPU
         e o pedido volta no np-end. */
      if (typeof msg.gpuRasterWanted === 'boolean')
        rasterWanted = msg.gpuRasterWanted;
      netplayDisconnect();
      stopLoop();
      maybePostSaveDirty(true); // seguranca: main ja gravou antes
      saveDirtyPosted = false;
      if (core) { try { core.close(); } catch (e) { /* troca de jogo */ } core = null; }
      rasterApplied = false;
      rasterKind = 0;
      appliedRasterKind = 0;
      ps1SentGen = 0; // jogo novo: base da VRAM sobe de novo
      post('ps1-reset', { seq: ps1Seq }); // main limpa a fila
      post('psp-reset', { seq: pspSeq }); // idem PSP (kind 12)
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
      Atomics.store(header, 16, 0); // sync PS1 ocioso
      Atomics.store(header, 27, 0); // sync PSP ocioso
      Atomics.store(header, 18, 0); // disco sob demanda ocioso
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
      if (msg.discDescriptor) {
        if (!core.openDisc)
          throw new Error('core sem disco sob demanda (demonstração?)');
        core.openDisc(new Uint8Array(msg.discDescriptor),
          msg.bios ? new Uint8Array(msg.bios) : null,
          msg.save ? new Uint8Array(msg.save) : null);
      } else {
        core.open(new Uint8Array(msg.game),
          msg.bios ? new Uint8Array(msg.bios) : null,
          msg.save ? new Uint8Array(msg.save) : null);
      }
      /* Liga o raster pedido ANTES do primeiro quadro: o estado
         GPU já vale no quadro 1 (sem quadro CPU de troca). Em
         netplay fica CPU declarado (applyRasterWanted trava). */
      var rasterReason = '';
      if (rasterWanted && msg.gpuRasterApply !== false &&
          !npPlaying && core.setGpuRaster) {
        var rr = core.setGpuRaster(true);
        rasterApplied = !!rr.applied;
        appliedRasterKind = rasterApplied ? (rr.kind | 0) : 0;
        rasterReason = rr.reason || '';
      }
      post('opened', { kind: core.kind, system: system,
        rasterWanted: rasterWanted, rasterApplied: rasterApplied,
        rasterReason: rasterReason,
        // Teto de jogadores do JOGO/placa (arcade: TMNT2/knights
        // fecham abaixo do teto do sistema); null = sem netplay.
        netplayMaxPlayers: (core.netplay && core.netplay.supported &&
            core.netplay.supported() && core.netplay.maxPlayers)
          ? core.netplay.maxPlayers() : null,
        saveInfo: core.saveInfo ? core.saveInfo() : null });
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
    } else if (msg.type === 'nds-save-read' ||
               msg.type === 'nds-save-import' ||
               msg.type === 'nds-save-saved' ||
               msg.type === 'nds-save-retry' ||
               msg.type === 'nds-save-check') {
      try {
        if (msg.type === 'nds-save-saved') {
          if (core) core.markSaveSaved(msg.hashLo, msg.hashHi);
          saveDirtyPosted = false;
          maybePostSaveDirty(false); // mudou durante a gravacao?
        } else if (msg.type === 'nds-save-retry') {
          saveDirtyPosted = false;
          maybePostSaveDirty(true);
        } else if (msg.type === 'nds-save-check') {
          maybePostSaveDirty(true);
        } else if (msg.type === 'nds-save-read') {
          var snap = core ? core.readSave() : null;
          if (!snap) throw new Error('sem save NDS no core');
          var buf = snap.bytes.buffer.slice(snap.bytes.byteOffset,
            snap.bytes.byteOffset + snap.bytes.byteLength);
          self.postMessage({ type: 'nds-save-reply', id: msg.id,
            value: { bytes: buf, hashLo: snap.hashLo,
                     hashHi: snap.hashHi, len: snap.len } }, [buf]);
        } else { // import: troca, reboot e devolve o normalizado
          if (!core) throw new Error('sem jogo aberto');
          var info = core.importSave(new Uint8Array(msg.bytes));
          saveDirtyPosted = false;
          var snap2 = core.readSave();
          var buf2 = snap2.bytes.buffer.slice(snap2.bytes.byteOffset,
            snap2.bytes.byteOffset + snap2.bytes.byteLength);
          self.postMessage({ type: 'nds-save-reply', id: msg.id,
            value: { bytes: buf2, hashLo: snap2.hashLo,
                     hashHi: snap2.hashHi, len: snap2.len,
                     saveInfo: info } }, [buf2]);
        }
      } catch (e) {
        if (msg.id != null)
          post('nds-save-reply', { id: msg.id,
            error: String(e && e.message ? e.message : e) });
        else post('log', { text: 'save NDS: ' +
          String(e && e.message ? e.message : e) });
      }
    } else if (msg.type && msg.type.indexOf('np-') === 0) {
      npHandle(msg);
    } else if (msg.type === 'pause') {
      paused = !!msg.paused;
      if (paused) maybePostSaveDirty(true);
      if (!paused) pacer.reset(false); // retomar sem cobrar a pausa
      if (header) Atomics.store(header, 6, (running ? 1 : 0) | (paused ? 2 : 0));
    } else if (msg.type === 'reset-pacing') {
      pacer.reset(false); // aba voltou a ficar visível
    } else if (msg.type === 'stop') {
      maybePostSaveDirty(true);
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
