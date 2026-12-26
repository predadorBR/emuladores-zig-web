/* Emuladores Zig — casca web, thread principal.
 *
 * Responsabilidades: UI (arrastar/clicar para abrir), entrada
 * (teclado/gamepad/toque), BIOS persistida (OPFS/IndexedDB), apresentação,
 * áudio (AudioWorklet, com fallback) e overlay de ms emu+render+apres=total.
 *
 * Apresentação em cadeia, por capacidade: WebGPU (compute) -> WebGL2 ->
 * WebGL1 -> Canvas2D. A seleção automática mede o ms de apresentação de
 * cada caminho suportado numa bancada curta e escolhe pela regra de
 * presenter-selection.js (capacidade + ms); F9 cicla automático e os
 * caminhos suportados. Isto é só upload do framebuffer + escala nearest:
 * o raster continua na CPU, dentro do core wasm — nenhum caminho daqui
 * desenha o jogo na GPU.
 *
 * Pacing: a velocidade é o refresh do sistema emulado
 * (emu_target_fps do core; SNES NTSC 60,0988 Hz), nunca o do
 * display — rAF só agenda/apresenta (TV 120/144 Hz não acelera o
 * jogo nem dobra o áudio). Ver pacing.js.
 *
 * Emulação: num Web Worker com SharedArrayBuffer quando a página está
 * crossOriginIsolated (COOP/COEP — ver serve.py); sem isso, fallback
 * single-thread NESTA thread, declarado no overlay. O layout do SAB é o
 * contrato documentado no topo de worker.js; as constantes abaixo são a
 * cópia do lado daqui (sem arquivo compartilhado, de propósito: a casca é
 * só estes arquivos — mudou um lado, mude o outro).
 *
 * Sem emulator*.wasm ao lado da página, roda o padrão de demonstração,
 * declarado no overlay. Nenhum jogo/BIOS vai no pacote.
 */
'use strict';

/* GitHub Pages não deixa mandar COOP/COEP: o service worker coi.js
   adiciona os cabeçalhos e recarrega 1x p/ liberar SharedArrayBuffer.
   Sem service worker (ou Safari antigo recusando), segue o fallback
   single-thread declarado no overlay — nunca tela morta. */
if ('serviceWorker' in navigator && !window.crossOriginIsolated) {
  navigator.serviceWorker.register('coi.js').then((reg) => {
    let reloaded = false;
    try { reloaded = !!sessionStorage.getItem('coi-reloaded'); } catch (e) { /* privado */ }
    if (reg.active && !reloaded) {
      try { sessionStorage.setItem('coi-reloaded', '1'); } catch (e) { /* privado */ }
      location.reload();
    }
  }).catch(() => {});
}

/* Compatibilidade (compat.js, carregado antes): iPhone 7 Plus para
   no iOS 15 — sem SIMD wasm, sem DecompressionStream, OPFS sem
   createWritable. Detecção por capacidade, fallback automático. */
const COMPAT = window.WebCompat || null;
const WASM_DETECT = COMPAT ? COMPAT.detectWasm()
  : { simd: false, bulkMemory: false, variant: 'base', label: 'wasm base' };
const OLD_IOS = COMPAT ? COMPAT.isOldIos(navigator.userAgent) : false;
const MAX_GAME_BYTES = COMPAT ? COMPAT.maxGameBytes(navigator.userAgent) : 0;

/* ---------------- contrato SAB (cópia de worker.js) ---------------- */
const MAX_W = 1280, MAX_H = 720;
const FB_OFFSET = 4096;
const AUDIO_OFFSET = FB_OFFSET + MAX_W * MAX_H * 4;
const AUDIO_FRAMES = 32768;
const SAB_BYTES = AUDIO_OFFSET + AUDIO_FRAMES * 2 * 4;

const SYSTEM_IDS = {
  nes: 1, snes: 2, megadrive: 3, ps1: 4, n64: 5, saturn: 6, psp: 7,
  neogeo: 8, capcom: 9, konami: 10, galaga: 11, umk3: 12, ps2: 13
};
const BIOS_SYSTEMS = ['ps1', 'neogeo', 'saturn', 'ps2'];
const EXT_SYSTEM = {
  nes: 'nes', smc: 'snes', sfc: 'snes', fig: 'snes',
  md: 'megadrive', gen: 'megadrive', smd: 'megadrive',
  n64: 'n64', z64: 'n64', v64: 'n64',
  pbp: 'psp', cso: 'psp', elf: 'psp', prx: 'psp'
  // .iso/.cue/.bin/.chd/.zip são ambíguos (PS1/Saturn/PS2/arcade):
  // caem no sistema escolhido no seletor, ou ps1 se estiver em Automático.
};

/* bits de botão (contrato com emu_set_input do core) */
const BIT = { up: 0, down: 1, left: 2, right: 3, a: 4, b: 5, x: 6, y: 7,
              l: 8, r: 9, start: 10, select: 11, l2: 12, r2: 13 };

const $ = (id) => document.getElementById(id);
const els = {
  stage: $('stage'), overlay: $('overlay'), dropzone: $('dropzone'),
  dragVeil: $('drag-veil'), status: $('status'), coreStatus: $('core-status'),
  canvasWebgpu: $('canvas-webgpu'), canvasWebgl2: $('canvas-webgl2'),
  canvasWebgl1: $('canvas-webgl1'), canvasCanvas2d: $('canvas-canvas2d'),
  fileGame: $('file-game'), fileBios: $('file-bios'), selSystem: $('sel-system'),
  btnRender: $('btn-render'), btnAspect: $('btn-aspect'), btnPause: $('btn-pause'),
  panel: $('panel'), touch: $('touch'),
  consoleList: $('console-list'), gamesGrid: $('games-grid'),
  gamesTitle: $('games-title'), gamesCount: $('games-count'),
  catalogStatus: $('catalog-status'), catalogSearch: $('catalog-search'),
  netplayUrl: $('netplay-url'), netplayRoom: $('netplay-room'),
  netplayDelayMode: $('netplay-delay-mode'), netplayDelay: $('netplay-delay'),
  netplayStatus: $('netplay-status'), netplayStats: $('netplay-stats'),
  netplayName: $('netplay-name'), netplayTurn: $('netplay-turn'),
  netplayPlayers: $('netplay-players'),
  netplayTransport: $('netplay-transport'),
  netplayOverlay: $('netplay-overlay'),
  roomsUrl: $('rooms-url'), roomsList: $('rooms-list'),
  roomsStatus: $('rooms-status'), netplayPane: $('netplay-pane'),
  btnNetplayCreate: $('btn-netplay-create'),
  btnNetplayConnect: $('btn-netplay-connect'),
  btnNetplayDisconnect: $('btn-netplay-disconnect')
};

const state = {
  presentMode: 'auto',    // 'auto' | id do caminho fixado no F9
  activePresenterId: 'canvas2d', // caminho apresentando agora
  autoPresenterId: null,  // escolha automática (capacidade+ms)
  stretch: false,         // false=original (proporção), true=esticado — F10
  paused: false,
  gameName: null,
  system: null,
  // Metadados do jogo SNES/NES aberto p/ netplay (nome/sistema/
  // tamanho/SHA-256; bytes só em memória e só até 50 MiB, p/ o host
  // enviar temporário ao guest sem jogo). Nunca persistido.
  gameMeta: null,
  coreKind: 'nenhum',     // 'wasm' | 'demo' | 'nenhum' | 'erro'
  threadMode: 'single',   // 'worker' | 'single'
  audioMode: 'mudo',      // 'worklet-sab' | 'worklet-chunks' | 'buffer' | 'mudo'
  fbW: 0, fbH: 0, lastFrameFb: null, // p/ repintar no F9/F10 pausado
  emuMs: 0, renderMs: 0, apresMs: 0, apresKind: '',
  // Pacing: fps do JOGO (quadros emulados/s medidos), taxa-alvo do
  // sistema (refresh_hz do core) e Hz do DISPLAY (rAF medido) são
  // três números diferentes — numa TV 120 Hz o jogo segue ~60,1.
  gameFps: 0, targetHz: 0, displayHz: 0, droppedFrames: 0,
  lastFrameSeq: -1,
  lastRafAt: 0,
  fpsWindowAt: 0, fpsWindowFrames: 0, emulatedTotal: 0,
  biosPickSystem: null,
  wasmFile: null
};

function setStatus(text) { els.status.textContent = text; }
function fmtMs(v) { return v.toFixed(2).replace('.', ',').padStart(6, ' '); }

/* Seleção de apresentação (presenter-selection.js, carregado antes
   deste módulo). Se o arquivo faltar no pacote, a casca não quebra:
   cai no Canvas2D declarado, em vez de tela morta. */
const PS = window.PresenterSelection || {
  PRESENTERS: [{ id: 'canvas2d', label: 'Canvas2D', gpu: false }],
  label: (id) => String(id),
  median: () => null,
  choosePresenter: (cs) => {
    const ok = (cs || []).find((c) => c && c.supported);
    return ok ? { id: ok.id, label: ok.id, basis: 'capacidade' } : null;
  },
  nextPresentMode: (mode) => mode || 'auto',
  viewportRect: (srcW, srcH, dstW, dstH, stretch) => stretch
    ? { x: 0, y: 0, w: dstW, h: dstH }
    : (() => { const s = Math.min(dstW / srcW, dstH / srcH);
        const w = Math.max(1, Math.round(srcW * s));
        const h = Math.max(1, Math.round(srcH * s));
        return { x: Math.floor((dstW - w) / 2), y: Math.floor((dstH - h) / 2), w, h }; })(),
  formatMs: (ms) => (typeof ms === 'number' && isFinite(ms))
    ? ms.toFixed(2).replace('.', ',') : '—'
};
function ema(prev, next, alpha) { return prev === 0 ? next : prev + (next - prev) * alpha; }

/* Pacing (pacing.js, carregado antes): quem manda na velocidade é
   o refresh do sistema emulado (emu_target_fps do core, NTSC/PAL),
   não o rAF — TV 120/144 Hz não acelera o jogo nem dobra o áudio.
   Se pacing.js faltar no pacote, fallback mínimo com a mesma
   matemática de deadline (catch-up máx. 3, dívida descartada e
   contada), p/ nunca voltar ao 1 quadro por rAF. */
const PACING = window.Pacing || (() => {
  const valid = (hz) => typeof hz === 'number' && isFinite(hz) && hz >= 10 && hz <= 240;
  return {
    MAX_CATCH_UP: 3,
    rateFor: (system, coreHz) => valid(coreHz) ? coreHz
      : (system === 'snes' || system === 'nes') ? 60.0988 : 60,
    snapDisplayHz: (hz) => valid(hz) ? Math.round(hz) : 0,
    formatHz: (hz, d) => valid(hz) ? hz.toFixed(d == null ? 2 : d).replace('.', ',') : '—',
    createPacer: (opts) => {
      let rate = valid(opts && opts.rateHz) ? opts.rateHz : 60;
      let deadline = null, frames = 0, dropped = 0;
      const period = () => 1000 / rate;
      return {
        rateHz: () => rate, periodMs: period,
        totalFrames: () => frames, totalDropped: () => dropped,
        setRate: (hz) => { if (valid(hz)) rate = hz; return rate; },
        reset: (clear) => { deadline = null; if (clear) { frames = 0; dropped = 0; } },
        nextInMs: (now) => deadline === null ? 0 : Math.max(0, deadline - now),
        advance: (now) => {
          const p = period();
          if (deadline === null) { deadline = now + p; frames++; return { frames: 1, droppedNow: 0, nextInMs: p }; }
          if (now < deadline) return { frames: 0, droppedNow: 0, nextInMs: deadline - now };
          const due = Math.floor((now - deadline) / p) + 1;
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
/* Pacer do caminho single-thread (o worker tem o dele, em worker.js,
   com o mesmo pacing.js). rAF só agenda/apresenta. */
const singlePacer = PACING.createPacer({ rateHz: 60.0988 });

/* fps do jogo medido por quadros EMULADOS (não apresentados nem
   chamadas de rAF): janela de ~500 ms sobre o total monotônico —
   single-thread conta aqui, worker conta no cabeçalho do SAB. */
function noteEmulatedTotal(total, now) {
  if (total < state.emulatedTotal) { // jogo novo: recomeça a janela
    state.emulatedTotal = total;
    state.fpsWindowFrames = total;
    state.fpsWindowAt = now;
    state.gameFps = 0;
    return;
  }
  state.emulatedTotal = total;
  if (!state.fpsWindowAt) {
    state.fpsWindowAt = now;
    state.fpsWindowFrames = total;
    return;
  }
  const elapsed = now - state.fpsWindowAt;
  if (elapsed >= 500) {
    const inst = (total - state.fpsWindowFrames) * 1000 / elapsed;
    state.gameFps = ema(state.gameFps, inst, 0.5);
    state.fpsWindowAt = now;
    state.fpsWindowFrames = total;
  }
}
function resetPacingCounters() {
  singlePacer.reset(true);
  state.gameFps = 0;
  state.droppedFrames = 0;
  state.emulatedTotal = 0;
  state.fpsWindowAt = 0;
  state.fpsWindowFrames = 0;
}

/* ================================================================== */
/* BIOS persistida: OPFS preferido, IndexedDB como fallback.          */
/* Apontada uma vez pelo usuário; nunca vai dentro do pacote.         */
/* ================================================================== */
const biosStore = {
  backend: null, // 'opfs' | 'idb'
  async init() {
    try {
      /* OPFS só serve se der p/ ESCREVER: Safari 15.2+ tem getDirectory,
         mas createWritable só chegou no Safari 26 — no iPhone 7 Plus
         (iOS 15) o caminho certo é IndexedDB desde o início. */
      const canWriteOpfs = typeof FileSystemFileHandle !== 'undefined' &&
        typeof FileSystemFileHandle.prototype.createWritable === 'function';
      if (canWriteOpfs && navigator.storage && navigator.storage.getDirectory) {
        await navigator.storage.getDirectory();
        this.backend = 'opfs';
        return;
      }
    } catch (e) { /* cai para IndexedDB */ }
    this.backend = 'idb';
  },
  _idb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('emu-zig-web', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('bios');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async _idbOp(mode, fn) {
    const db = await this._idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('bios', mode);
      const req = fn(tx.objectStore('bios'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  },
  async get(system) {
    try {
      if (this.backend === 'opfs') {
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle('bios-' + system + '.bin');
        const file = await handle.getFile();
        let meta = null;
        try { meta = JSON.parse(localStorage.getItem('emu-bios-meta-' + system) || 'null'); }
        catch (e) { meta = null; }
        return { name: localStorage.getItem('emu-bios-name-' + system) || file.name,
                 bytes: COMPAT ? await COMPAT.readBlobBytes(file) : new Uint8Array(await file.arrayBuffer()), meta };
      }
      const rec = await this._idbOp('readonly', (s) => s.get(system));
      return rec ? { name: rec.name, bytes: new Uint8Array(rec.bytes),
                     meta: rec.meta || null } : null;
    } catch (e) {
      /* OPFS falhou na leitura (Safari antigo): tenta o IndexedDB
         antes de dizer que não há BIOS salva. */
      if (this.backend === 'opfs') {
        try {
          const rec = await this._idbOp('readonly', (s) => s.get(system));
          if (rec) return { name: rec.name, bytes: new Uint8Array(rec.bytes),
                            meta: rec.meta || null };
        } catch (e2) { /* sem BIOS salva */ }
      }
      return null;
    }
  },
  /* meta: {source:'servidor'|'apontada', path?, url?, etag?,
     lastModified?, size?} — origem p/ mostrar na UI e p/ o HEAD
     de revalidação do bios-server.js não baixar o corpo de novo. */
  async set(system, name, bytes, meta) {
    if (this.backend === 'opfs') {
      try { await this._setOpfs(system, name, bytes, meta); return; }
      catch (e) { this.backend = 'idb'; /* Safari sem createWritable: salva no IDB */ }
    }
    await this._idbOp('readwrite', (s) =>
      s.put({ name, bytes: bytes.slice().buffer, meta: meta || null }, system));
  },
  async _setOpfs(system, name, bytes, meta) {
    {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle('bios-' + system + '.bin', { create: true });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      try {
        localStorage.setItem('emu-bios-name-' + system, name);
        if (meta) localStorage.setItem('emu-bios-meta-' + system, JSON.stringify(meta));
        else localStorage.removeItem('emu-bios-meta-' + system);
      } catch (e) { /* storage cheio/privado: bytes já estão no OPFS */ }
    }
  },
  async clear(system) {
    try {
      if (this.backend === 'opfs') {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry('bios-' + system + '.bin');
        localStorage.removeItem('emu-bios-name-' + system);
        localStorage.removeItem('emu-bios-meta-' + system);
      } else {
        await this._idbOp('readwrite', (s) => s.delete(system));
      }
    } catch (e) { /* já não existia */ }
  }
};

async function refreshBiosRows() {
  for (const row of document.querySelectorAll('.bios-row')) {
    const system = row.dataset.system;
    const statusEl = row.querySelector('.bios-status');
    const rec = await biosStore.get(system);
    if (rec) {
      const origem = rec.meta && rec.meta.source === 'servidor'
        ? 'do servidor: ' + rec.meta.path
        : 'apontada: ' + rec.name;
      statusEl.textContent = 'salva (' + origem + ', ' +
        rec.bytes.length.toLocaleString('pt-BR') + ' bytes, ' +
        biosStore.backend.toUpperCase() + ')';
      statusEl.classList.add('ok');
    } else {
      statusEl.textContent = 'não salva — vem do servidor ao abrir um jogo, ou aponte uma vez';
      statusEl.classList.remove('ok');
    }
  }
}

/* ================================================================== */
/* Entrada: teclado + gamepad + toque -> bitmask P1 (+ eixos)         */
/* ================================================================== */
const inputState = { kb: 0, touch: 0, pad: 0, ax: 0, ay: 0 };
const KEY_BITS = {
  ArrowUp: BIT.up, ArrowDown: BIT.down, ArrowLeft: BIT.left, ArrowRight: BIT.right,
  KeyX: BIT.a, KeyZ: BIT.b, KeyS: BIT.x, KeyA: BIT.y,
  KeyQ: BIT.l, KeyW: BIT.r, Enter: BIT.start,
  ShiftLeft: BIT.select, ShiftRight: BIT.select
};

function pollGamepad() {
  inputState.pad = 0;
  let pads = [];
  try { pads = navigator.getGamepads ? navigator.getGamepads() : []; }
  catch (e) { pads = []; }
  for (const pad of pads) {
    if (!pad || !pad.connected) continue;
    // mapeamento padrão: 0=baixo(B) 1=direita(A) 2=esquerda(Y) 3=topo(X)
    const map = [[0, BIT.b], [1, BIT.a], [2, BIT.y], [3, BIT.x],
                 [4, BIT.l], [5, BIT.r], [6, BIT.l2], [7, BIT.r2],
                 [8, BIT.select], [9, BIT.start],
                 [12, BIT.up], [13, BIT.down], [14, BIT.left], [15, BIT.right]];
    for (const [idx, bit] of map) {
      if (pad.buttons[idx] && pad.buttons[idx].pressed) inputState.pad |= (1 << bit);
    }
    const ax = pad.axes[0] || 0, ay = pad.axes[1] || 0;
    inputState.ax = Math.abs(ax) > 0.18 ? ax : 0;
    inputState.ay = Math.abs(ay) > 0.18 ? ay : 0;
    if (inputState.ax < -0.5) inputState.pad |= (1 << BIT.left);
    if (inputState.ax > 0.5) inputState.pad |= (1 << BIT.right);
    if (inputState.ay < -0.5) inputState.pad |= (1 << BIT.up);
    if (inputState.ay > 0.5) inputState.pad |= (1 << BIT.down);
    break; // P1 = primeiro gamepad conectado
  }
}
function currentButtons() { return inputState.kb | inputState.touch | inputState.pad; }

/* ================================================================== */
/* Apresentação em cadeia: WebGPU -> WebGL2 -> WebGL1 -> Canvas2D.    */
/*                                                                    */
/* Todos os caminhos fazem a mesma coisa: upload do framebuffer       */
/* RGBA8888 já desenhado pelo core (raster na CPU wasm, declarado) +  */
/* escala nearest p/ o retângulo de destino (original com letterbox   */
/* ou esticado, PS.viewportRect) + apresentação. Um canvas por        */
/* caminho, porque um canvas só aceita um tipo de contexto.           */
/*                                                                    */
/* Contrato de cada apresentador:                                     */
/*   init()        cria contexto/shaders ou lança erro em pt-BR       */
/*   present(fb,w,h,stretch,dst?) -> {ms, kind}                       */
/*                   ms = o que dá p/ medir sem sincronizar (ver kind)*/
/*   syncForBench() espera o trabalho terminar (só na bancada)        */
/* ================================================================== */
function presentationDstSize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  return {
    w: Math.max(1, Math.round(els.stage.clientWidth * dpr)),
    h: Math.max(1, Math.round(els.stage.clientHeight * dpr))
  };
}

/* ---------------- WebGPU: compute escala nearest ------------------ */
/* Upload p/ storage buffer -> compute shader escala nearest p/        */
/* textura -> blit por textureLoad (texel exato, sem sampler).         */
const WGSL = /* wgsl */`
struct Params {
  srcW: u32, srcH: u32, dstW: u32, dstH: u32,
  rectX: u32, rectY: u32, rectW: u32, rectH: u32,
};
@group(0) @binding(0) var<storage, read> fb: array<u32>;
@group(0) @binding(1) var outTex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> params: Params;

@compute @workgroup_size(8, 8)
fn csMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.dstW || y >= params.dstH) { return; }
  if (x < params.rectX || y < params.rectY ||
      x >= params.rectX + params.rectW || y >= params.rectY + params.rectH) {
    textureStore(outTex, vec2<i32>(i32(x), i32(y)), vec4<f32>(0.0, 0.0, 0.0, 1.0));
    return;
  }
  // nearest de verdade: divisão inteira (floor), sem filtrar
  let sx = ((x - params.rectX) * params.srcW) / params.rectW;
  let sy = ((y - params.rectY) * params.srcH) / params.rectH;
  let packed = fb[sy * params.srcW + sx]; // RGBA8888 little-endian: R nos bits baixos
  let r = f32(packed & 0xffu) / 255.0;
  let g = f32((packed >> 8u) & 0xffu) / 255.0;
  let b = f32((packed >> 16u) & 0xffu) / 255.0;
  textureStore(outTex, vec2<i32>(i32(x), i32(y)), vec4<f32>(r, g, b, 1.0));
}

@group(0) @binding(0) var blitTex: texture_2d<f32>;

@vertex
fn vsMain(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  var pos = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(pos[idx], 0.0, 1.0);
}

@fragment
fn fsMain(@builtin(position) frag: vec4<f32>) -> @location(0) vec4<f32> {
  // textureLoad = texel exato, sem sampler nem filtro
  return textureLoad(blitTex, vec2<i32>(i32(frag.x), i32(frag.y)), 0);
}
`;

const webgpuPresenter = {
  id: 'webgpu', label: 'WebGPU compute', canvas: els.canvasWebgpu,
  ok: false, reason: 'não testado', benchMs: null, lost: false,
  device: null, context: null, format: null,
  fbBuffer: null, uniformBuffer: null,
  computePipeline: null, blitPipeline: null,
  outTexture: null, outW: 0, outH: 0,
  computeBindGroup: null, blitBindGroup: null,
  querySet: null, queryBuffer: null, queryReadBuffer: null,
  gpuMs: 0, queryBusy: false,

  async init() {
    if (!navigator.gpu) throw new Error('navigator.gpu ausente neste navegador');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('sem adaptador WebGPU');
    const wantTimestamp = adapter.features && adapter.features.has('timestamp-query');
    this.device = await adapter.requestDevice({
      requiredFeatures: wantTimestamp ? ['timestamp-query'] : []
    });
    this.device.lost.then((info) => {
      this.lost = true;
      if (this.ok) handlePresenterLost(this.id,
        'dispositivo WebGPU perdido' + (info && info.message ? ' (' + info.message + ')' : ''));
    });
    this.context = this.canvas.getContext('webgpu');
    if (!this.context) throw new Error('canvas sem contexto webgpu');
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({ device: this.device, format: this.format, alphaMode: 'opaque' });

    const module = this.device.createShaderModule({ code: WGSL });
    if (module.getCompilationInfo) {
      const info = await module.getCompilationInfo();
      const errors = info.messages.filter((m) => m.type === 'error');
      if (errors.length) throw new Error('shader WGSL não compilou: ' + errors[0].message);
    }
    this.fbBuffer = this.device.createBuffer({
      size: MAX_W * MAX_H * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.uniformBuffer = this.device.createBuffer({
      size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.computePipeline = this.device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint: 'csMain' }
    });
    this.blitPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vsMain' },
      fragment: { module, entryPoint: 'fsMain', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list' }
    });
    if (wantTimestamp && this.device.features.has('timestamp-query')) {
      try {
        this.querySet = this.device.createQuerySet({ type: 'timestamp', count: 2 });
        this.queryBuffer = this.device.createBuffer({
          size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
        });
        this.queryReadBuffer = this.device.createBuffer({
          size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
        });
      } catch (e) { this.querySet = null; }
    }
  },

  ensureOutTexture(w, h) {
    if (this.outTexture && this.outW === w && this.outH === h) return;
    if (this.outTexture) this.outTexture.destroy();
    this.outTexture = this.device.createTexture({
      size: [w, h], format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    this.outW = w; this.outH = h;
    this.computeBindGroup = this.device.createBindGroup({
      layout: this.computePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.fbBuffer } },
        { binding: 1, resource: this.outTexture.createView() },
        { binding: 2, resource: { buffer: this.uniformBuffer } }
      ]
    });
    this.blitBindGroup = this.device.createBindGroup({
      layout: this.blitPipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: this.outTexture.createView() }]
    });
  },

  /* fbBytes: Uint8Array RGBA8888 (staging comum, não SAB — writeBuffer
     não aceita view sobre SharedArrayBuffer em todos os navegadores).
     ms: tempo de GPU do compute via timestamp-query quando há (quadro
     anterior, só o compute); senão tempo de CPU de upload+submit, que
     é um piso — a GPU é assíncrona. O overlay nomeia qual é. */
  present(fbBytes, w, h, stretch, dstOverride) {
    if (this.lost) throw new Error('dispositivo WebGPU perdido');
    const t0 = performance.now();
    const dst = dstOverride || presentationDstSize();
    if (this.canvas.width !== dst.w || this.canvas.height !== dst.h) {
      this.canvas.width = dst.w;
      this.canvas.height = dst.h;
    }
    const rect = PS.viewportRect(w, h, dst.w, dst.h, stretch);
    this.ensureOutTexture(dst.w, dst.h);
    this.device.queue.writeBuffer(this.fbBuffer, 0, fbBytes, 0, w * h * 4);
    this.device.queue.writeBuffer(this.uniformBuffer, 0,
      new Uint32Array([w, h, dst.w, dst.h, rect.x, rect.y, rect.w, rect.h]));

    const encoder = this.device.createCommandEncoder();
    const useQuery = this.querySet && !this.queryBusy;
    const pass = encoder.beginComputePass(useQuery ? {
      timestampWrites: { querySet: this.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 }
    } : undefined);
    pass.setPipeline(this.computePipeline);
    pass.setBindGroup(0, this.computeBindGroup);
    pass.dispatchWorkgroups(Math.ceil(dst.w / 8), Math.ceil(dst.h / 8));
    pass.end();
    const renderPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.context.getCurrentTexture().createView(),
        loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store'
      }]
    });
    renderPass.setPipeline(this.blitPipeline);
    renderPass.setBindGroup(0, this.blitBindGroup);
    renderPass.draw(3);
    renderPass.end();
    if (useQuery) {
      encoder.resolveQuerySet(this.querySet, 0, 2, this.queryBuffer, 0);
      encoder.copyBufferToBuffer(this.queryBuffer, 0, this.queryReadBuffer, 0, 16);
    }
    this.device.queue.submit([encoder.finish()]);
    if (useQuery) {
      this.queryBusy = true;
      this.queryReadBuffer.mapAsync(GPUMapMode.READ).then(() => {
        const times = new BigUint64Array(this.queryReadBuffer.getMappedRange());
        const ns = Number(times[1] - times[0]);
        if (ns > 0) this.gpuMs = ns / 1e6;
        this.queryReadBuffer.unmap();
        this.queryBusy = false;
      }).catch(() => { this.queryBusy = false; this.querySet = null; });
    }
    if (this.gpuMs > 0) return { ms: Math.max(this.gpuMs, 0.01), kind: 'compute GPU' };
    return { ms: performance.now() - t0, kind: 'upload+submit CPU' };
  },

  async syncForBench() { await this.device.queue.onSubmittedWorkDone(); }
};

/* ---------------- WebGL2 / WebGL1: textura + nearest -------------- */
/* Upload p/ textura RGBA (texSubImage2D) e fragment shader mapeando   */
/* cada pixel de destino p/ o texel exato: WebGL2 usa texelFetch       */
/* (inteiro, sem sampler); WebGL1 usa texture2D no centro do texel     */
/* com filtro NEAREST e CLAMP_TO_EDGE (NPOT ok sem mipmap).            */
const GL_VERTEX_2 = `#version 300 es
layout(location = 0) in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`;
const GL_FRAGMENT_2 = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uTex;
uniform ivec2 uSrc;
uniform ivec2 uDst;
uniform ivec4 uRect; // x, y, w, h a partir do canto superior esquerdo
out vec4 outColor;
void main() {
  ivec2 p = ivec2(int(gl_FragCoord.x), uDst.y - 1 - int(gl_FragCoord.y));
  if (p.x < uRect.x || p.y < uRect.y ||
      p.x >= uRect.x + uRect.z || p.y >= uRect.y + uRect.w) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  ivec2 q = p - uRect.xy;
  ivec2 s = ivec2((q.x * uSrc.x) / uRect.z, (q.y * uSrc.y) / uRect.w);
  outColor = vec4(texelFetch(uTex, s, 0).rgb, 1.0);
}
`;
const GL_VERTEX_1 = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`;
const GL_FRAGMENT_1 = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D uTex;
uniform vec2 uSrc;
uniform vec2 uDst;
uniform vec4 uRect; // x, y, w, h a partir do canto superior esquerdo
void main() {
  vec2 p = vec2(floor(gl_FragCoord.x), uDst.y - 1.0 - floor(gl_FragCoord.y));
  if (p.x < uRect.x || p.y < uRect.y ||
      p.x >= uRect.x + uRect.z || p.y >= uRect.y + uRect.w) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec2 q = p - uRect.xy;
  vec2 s = min(floor(q * uSrc / uRect.zw), uSrc - 1.0);
  gl_FragColor = vec4(texture2D(uTex, (s + 0.5) / uSrc).rgb, 1.0);
}
`;

function makeWebGLPresenter(version, canvas) {
  const id = version === 2 ? 'webgl2' : 'webgl1';
  return {
    id, label: PS.label(id), canvas,
    ok: false, reason: 'não testado', benchMs: null,
    gl: null, program: null, texture: null, texW: 0, texH: 0,
    maxTextureSize: 0, uniforms: null, checkedOnce: false,

    init() {
      const attrs = {
        alpha: false, antialias: false, depth: false, stencil: false,
        preserveDrawingBuffer: false, powerPreference: 'high-performance',
        failIfMajorPerformanceCaveat: false // quem decide é a bancada de ms
      };
      let gl = null;
      if (version === 2) {
        gl = canvas.getContext('webgl2', attrs);
      } else {
        gl = canvas.getContext('webgl', attrs) ||
             canvas.getContext('experimental-webgl', attrs);
      }
      if (!gl) throw new Error('contexto ' + this.label + ' não criado (sem suporte ou driver recusou)');
      this.gl = gl;
      canvas.addEventListener('webglcontextlost', () => {
        if (this.ok) handlePresenterLost(this.id, 'contexto ' + this.label + ' perdido');
      });
      this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 0;
      if (this.maxTextureSize < 320) {
        throw new Error(this.label + ' com textura máxima de ' + this.maxTextureSize + 'px (pequena demais)');
      }

      const compile = (type, source) => {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          const log = gl.getShaderInfoLog(shader) || 'sem log';
          gl.deleteShader(shader);
          throw new Error('shader ' + this.label + ' não compilou: ' + log);
        }
        return shader;
      };
      const program = gl.createProgram();
      gl.attachShader(program, compile(gl.VERTEX_SHADER,
        version === 2 ? GL_VERTEX_2 : GL_VERTEX_1));
      gl.attachShader(program, compile(gl.FRAGMENT_SHADER,
        version === 2 ? GL_FRAGMENT_2 : GL_FRAGMENT_1));
      if (version === 1) gl.bindAttribLocation(program, 0, 'aPos');
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error('programa ' + this.label + ' não ligou: ' +
          (gl.getProgramInfoLog(program) || 'sem log'));
      }
      this.program = program;
      this.uniforms = {
        tex: gl.getUniformLocation(program, 'uTex'),
        src: gl.getUniformLocation(program, 'uSrc'),
        dst: gl.getUniformLocation(program, 'uDst'),
        rect: gl.getUniformLocation(program, 'uRect')
      };

      // triângulo de tela cheia, montado uma vez
      const buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      if (version === 2) {
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      } else {
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      }

      this.texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
    },

    /* ms: tempo de CPU de upload (texSubImage2D) + draw call. A GPU
       termina assíncrona; o ms comparável entre caminhos é o da
       bancada (com gl.finish), nomeado no overlay. */
    present(fbBytes, w, h, stretch, dstOverride) {
      const gl = this.gl;
      if (gl.isContextLost()) throw new Error('contexto ' + this.label + ' perdido');
      const t0 = performance.now();
      if (w > this.maxTextureSize || h > this.maxTextureSize) {
        throw new Error('framebuffer ' + w + 'x' + h + ' maior que a textura máxima ' +
          this.label + ' (' + this.maxTextureSize + 'px)');
      }
      const dst = dstOverride || presentationDstSize();
      if (this.canvas.width !== dst.w || this.canvas.height !== dst.h) {
        this.canvas.width = dst.w;
        this.canvas.height = dst.h;
      }
      const rect = PS.viewportRect(w, h, dst.w, dst.h, stretch);
      gl.viewport(0, 0, dst.w, dst.h);
      gl.useProgram(this.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      const pixels = fbBytes.subarray(0, w * h * 4);
      if (this.texW !== w || this.texH !== h) {
        gl.texImage2D(gl.TEXTURE_2D, 0,
          version === 2 ? gl.RGBA8 : gl.RGBA, w, h, 0,
          gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        this.texW = w; this.texH = h;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h,
          gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      }
      gl.uniform1i(this.uniforms.tex, 0);
      if (version === 2) {
        gl.uniform2i(this.uniforms.src, w, h);
        gl.uniform2i(this.uniforms.dst, dst.w, dst.h);
        gl.uniform4i(this.uniforms.rect, rect.x, rect.y, rect.w, rect.h);
      } else {
        gl.uniform2f(this.uniforms.src, w, h);
        gl.uniform2f(this.uniforms.dst, dst.w, dst.h);
        gl.uniform4f(this.uniforms.rect, rect.x, rect.y, rect.w, rect.h);
      }
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!this.checkedOnce) {
        this.checkedOnce = true;
        const err = gl.getError();
        if (err !== gl.NO_ERROR) {
          throw new Error(this.label + ' retornou erro GL 0x' + err.toString(16) +
            ' no primeiro quadro');
        }
      }
      return { ms: performance.now() - t0, kind: 'upload+submit CPU' };
    },

    async syncForBench() { this.gl.finish(); }
  };
}
const webgl2Presenter = makeWebGLPresenter(2, els.canvasWebgl2);
const webgl1Presenter = makeWebGLPresenter(1, els.canvasWebgl1);

/* ---------------- Canvas2D: último degrau ------------------------- */
/* Nearest com imageSmoothing desligado. É o fallback quando nenhum   */
/* caminho GPU existe (ou quando todos medem muito pior na bancada).  */
const canvas2dPresenter = {
  id: 'canvas2d', label: 'Canvas2D', canvas: els.canvasCanvas2d,
  ok: false, reason: 'não testado', benchMs: null,
  ctx: null, off: null,
  init() {
    this.ctx = this.canvas.getContext('2d');
    if (!this.ctx) throw new Error('canvas sem contexto 2d');
    this.off = document.createElement('canvas');
    this.canvas.addEventListener('contextlost', () => {
      if (this.ok) handlePresenterLost(this.id, 'contexto Canvas2D perdido');
    });
  },
  present(fbBytes, w, h, stretch, dstOverride) {
    if (this.ctx.isContextLost && this.ctx.isContextLost()) {
      throw new Error('contexto Canvas2D perdido');
    }
    const t0 = performance.now();
    const dst = dstOverride || presentationDstSize();
    if (this.canvas.width !== dst.w || this.canvas.height !== dst.h) {
      this.canvas.width = dst.w;
      this.canvas.height = dst.h;
    }
    if (this.off.width !== w || this.off.height !== h) {
      this.off.width = w;
      this.off.height = h;
    }
    const offCtx = this.off.getContext('2d');
    offCtx.putImageData(new ImageData(
      new Uint8ClampedArray(fbBytes.buffer, fbBytes.byteOffset, w * h * 4), w, h), 0, 0);
    const ctx = this.ctx;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, dst.w, dst.h);
    const rect = PS.viewportRect(w, h, dst.w, dst.h, stretch);
    ctx.drawImage(this.off, rect.x, rect.y, rect.w, rect.h);
    return { ms: performance.now() - t0, kind: 'CPU' };
  },
  /* Só na bancada: ler 1 pixel força a rasterização a terminar,
     p/ o ms ser comparável ao finish/onSubmittedWorkDone dos GPU.
     No quadro normal isso NÃO roda (seria um stall por quadro). */
  async syncForBench() { this.ctx.getImageData(0, 0, 1, 1); }
};

const presenters = {
  webgpu: webgpuPresenter,
  webgl2: webgl2Presenter,
  webgl1: webgl1Presenter,
  canvas2d: canvas2dPresenter
};
function supportedPresenterIds() {
  return PS.PRESENTERS.map((p) => p.id)
    .filter((id) => presenters[id] && presenters[id].ok);
}
function presenterCandidates() {
  return PS.PRESENTERS.map((p) => ({
    id: p.id,
    supported: !!(presenters[p.id] && presenters[p.id].ok),
    benchMs: presenters[p.id] ? presenters[p.id].benchMs : null,
    reason: presenters[p.id] ? presenters[p.id].reason : 'ausente'
  }));
}
function activePresenter() { return presenters[state.activePresenterId]; }

/* Bancada curta de apresentação: quadro sintético 320x240 (padrão
   gerado aqui, nenhum jogo/BIOS), esticado no tamanho real do palco
   (teto 1600x900), aquecimento + mediana de até 9 amostras de
   present+sincronização. Não inclui vsync nem compositor — é o
   custo de upload+escala até terminar, comparável entre caminhos.
   Amostra muito lenta encerra a bancada daquele caminho cedo, p/
   não travar a abertura num caminho de software. */
async function benchmarkPresenter(p) {
  const W = 320, H = 240;
  const fb = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    const checker = ((x >> 4) + (y >> 4)) & 1;
    fb[i] = checker ? 255 : 32;
    fb[i + 1] = (x * 255 / W) | 0;
    fb[i + 2] = (y * 255 / H) | 0;
    fb[i + 3] = 255;
  }
  const stage = presentationDstSize();
  const dst = { w: Math.min(stage.w, 1600), h: Math.min(stage.h, 900) };
  for (let i = 0; i < 2; i++) { // aquecimento (compila/aloca)
    p.present(fb, W, H, true, dst); // esticado: pior caso de escala
    await p.syncForBench();
  }
  const samples = [];
  for (let i = 0; i < 9; i++) {
    const t0 = performance.now();
    p.present(fb, W, H, true, dst); // esticado: pior caso de escala
    await p.syncForBench();
    const dt = performance.now() - t0;
    samples.push(dt);
    if (dt > 80) break;
  }
  p.benchMs = PS.median(samples);
  return p.benchMs;
}

/* Testa a cadeia inteira (capacidade), mede cada caminho suportado
   (ms) e escolhe o automático. Contextos dos caminhos não escolhidos
   ficam vivos p/ o F9 trocar na hora — são 4 canvas pequenos; o
   custo é declarado no README. */
async function initPresenters() {
  for (const meta of PS.PRESENTERS) {
    const p = presenters[meta.id];
    if (!p) continue;
    try {
      await p.init();
      p.ok = true;
      p.reason = '';
    } catch (e) {
      p.ok = false;
      p.reason = e && e.message ? e.message : String(e);
    }
  }
  for (const meta of PS.PRESENTERS) {
    const p = presenters[meta.id];
    if (!p || !p.ok) continue;
    try {
      await benchmarkPresenter(p);
    } catch (e) {
      p.ok = false;
      p.benchMs = null;
      p.reason = 'bancada falhou: ' + (e && e.message ? e.message : e);
    }
  }
  const choice = PS.choosePresenter(presenterCandidates());
  state.autoPresenterId = choice ? choice.id : 'canvas2d';
  state.activePresenterId = state.autoPresenterId;
  state.presentMode = 'auto';
  applyPresentation();
  return choice;
}

function presentationSummary() {
  return PS.PRESENTERS.map((meta) => {
    const p = presenters[meta.id];
    if (!p) return meta.label + ' ausente';
    if (!p.ok) return meta.label + ' ✗ (' + p.reason + ')';
    return meta.label + ' ✓' + (p.benchMs !== null && p.benchMs !== undefined
      ? ' ' + PS.formatMs(p.benchMs) + ' ms' : '');
  }).join(' → ');
}

function applyPresentation() {
  for (const meta of PS.PRESENTERS) {
    const p = presenters[meta.id];
    if (p && p.canvas) p.canvas.hidden = meta.id !== state.activePresenterId;
  }
  const p = activePresenter();
  els.btnRender.textContent = 'F9 · ' + (p && p.ok ? p.label : 'nenhum caminho') +
    (state.presentMode === 'auto' ? ' (auto)' : ' (manual)');
  els.btnRender.title = 'F9 — cicla apresentação: automático → ' +
    supportedPresenterIds().map((id) => PS.label(id)).join(' → ') +
    ' (só os suportados neste aparelho)';
}

let presentDepth = 0; // >0 dentro de presentFrame (evita repintar recursivo)

/* Caminho morreu (contexto/dispositivo perdido ou erro ao
   apresentar): marca fora da cadeia, reescolhe o automático entre
   os restantes e avisa. Se era manual no F9, volta p/ automático. */
function handlePresenterLost(id, reason) {
  const p = presenters[id];
  if (!p || !p.ok) return;
  p.ok = false;
  p.reason = reason;
  const wasActive = state.activePresenterId === id;
  const choice = PS.choosePresenter(presenterCandidates());
  state.autoPresenterId = choice ? choice.id : null;
  if (wasActive || state.presentMode === id) {
    state.presentMode = 'auto';
    if (choice) state.activePresenterId = choice.id;
  }
  applyPresentation();
  if (wasActive && presentDepth === 0) repaintLastFrame();
  setStatus(PS.label(id) + ' indisponível (' + reason + ') — apresentação agora: ' +
    (choice ? PS.label(state.activePresenterId) + ' (automático)' : 'nenhum caminho'));
}

/* Apresenta um quadro; se o caminho ativo falhar, desce a cadeia e
   tenta o mesmo quadro no próximo, em vez de congelar a tela. */
function presentFrame(fbBytes, w, h) {
  presentDepth++;
  try {
    return presentFrameInner(fbBytes, w, h);
  } finally {
    presentDepth--;
  }
}
function presentFrameInner(fbBytes, w, h) {
  for (let attempt = 0; attempt < PS.PRESENTERS.length; attempt++) {
    const p = activePresenter();
    if (!p || !p.ok) {
      const choice = PS.choosePresenter(presenterCandidates());
      if (!choice) break;
      state.activePresenterId = choice.id;
      state.presentMode = 'auto';
      applyPresentation();
      continue;
    }
    try {
      return p.present(fbBytes, w, h, state.stretch);
    } catch (e) {
      handlePresenterLost(p.id, e && e.message ? e.message : String(e));
    }
  }
  return { ms: 0, kind: 'sem caminho' };
}

/* Repinta o último quadro no caminho/proporção novos — sem isso,
   trocar no F9/F10 com o jogo pausado mostraria canvas em branco
   (preserveDrawingBuffer desligado) até o próximo quadro. */
function repaintLastFrame() {
  if (state.lastFrameFb && state.fbW > 0 && state.fbH > 0) {
    presentFrame(state.lastFrameFb, state.fbW, state.fbH);
  }
}


/* ================================================================== */
/* Áudio: AudioWorklet (SAB ou chunks) com fallback p/ agendamento     */
/* de AudioBuffers. Só começa após gesto do usuário (autoplay).       */
/* ================================================================== */
const audio = {
  ctx: null, node: null, nextBufferTime: 0, ringReadPos: 0, underruns: 0,
  /* iOS só libera áudio dentro do gesto: criar/retomar o contexto no
     toque/clique que escolhe o jogo, não depois do download. */
  unlock() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!this.ctx) {
      try { this.ctx = new AC({ latencyHint: 'interactive' }); } catch (e) { return; }
    }
    if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
      this.ctx.resume().catch(() => {});
    }
    // buffer silencioso de 1 quadro: destrava a saída no Safari antigo
    try {
      const src = this.ctx.createBufferSource();
      src.buffer = this.ctx.createBuffer(1, 1, this.ctx.sampleRate || 44100);
      src.connect(this.ctx.destination);
      src.start(0);
    } catch (e) { /* sem saída ainda; start() tenta de novo */ }
  },
  async start(sab) {
    if (this.ctx && this.node) {
      if (this.ctx.state !== 'running') await this.ctx.resume().catch(() => {});
      return;
    }
    if (this.ctx && state.audioMode === 'buffer') {
      if (this.ctx.state !== 'running') await this.ctx.resume().catch(() => {});
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) { state.audioMode = 'mudo'; return; }
    if (!this.ctx) this.ctx = new AC({ latencyHint: 'interactive' });
    try {
      await this.ctx.audioWorklet.addModule(new URL('audio-worklet.js', location.href));
      this.node = new AudioWorkletNode(this.ctx, 'emu-audio', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
        processorOptions: sab
          ? { sab, audioOffset: AUDIO_OFFSET, audioFrames: AUDIO_FRAMES, coreRate: 48000 }
          : { coreRate: 48000 }
      });
      this.node.port.onmessage = (ev) => {
        if (ev.data && ev.data.type === 'stats') this.underruns = ev.data.underruns;
      };
      this.node.connect(this.ctx.destination);
      state.audioMode = sab ? 'worklet-sab' : 'worklet-chunks';
    } catch (e) {
      // fallback declarado: chunks agendados com AudioBufferSourceNode
      this.node = null;
      state.audioMode = 'buffer';
      setStatus('AudioWorklet indisponível (' + e.message + ') — áudio por fallback de buffers');
    }
    if (this.ctx.state !== 'running') await this.ctx.resume().catch(() => {});
    if (this.ctx.state !== 'running') {
      setStatus('áudio aguardando toque na tela (Safari/iOS) — toque num controle');
    }
  },
  /* samples: Float32Array estéreo intercalado na taxa do core.
     Usado no single-thread e no fallback de buffers (worker+SAB lê o ring). */
  pushChunk(samples, coreRate) {
    if (!this.ctx || samples.length === 0) return;
    if (this.node && state.audioMode === 'worklet-chunks') {
      const copy = new Float32Array(samples);
      this.node.port.postMessage({ type: 'chunk', samples: copy }, [copy.buffer]);
      return;
    }
    if (state.audioMode !== 'buffer') return;
    const frames = samples.length / 2;
    const buffer = this.ctx.createBuffer(2, frames, coreRate || 48000);
    const left = buffer.getChannelData(0), right = buffer.getChannelData(1);
    for (let i = 0; i < frames; i++) { left[i] = samples[i * 2]; right[i] = samples[i * 2 + 1]; }
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.ctx.destination);
    const now = this.ctx.currentTime;
    if (this.nextBufferTime < now + 0.03) this.nextBufferTime = now + 0.03;
    src.start(this.nextBufferTime);
    this.nextBufferTime += buffer.duration;
    if (this.nextBufferTime > now + 0.25) this.nextBufferTime = now + 0.25; // não acumular atraso
  },
  /* fallback de buffers em modo worker: drena o ring do SAB */
  drainRing(sab) {
    if (!this.ctx || state.audioMode !== 'buffer' || !sab) return;
    const header = new Int32Array(sab, 0, 64);
    const ring = new Float32Array(sab, AUDIO_OFFSET, AUDIO_FRAMES * 2);
    const write = Atomics.load(header, 5);
    const rate = Atomics.load(header, 8) || 48000;
    let available = write - this.ringReadPos;
    if (available < 0 || available > AUDIO_FRAMES / 2) { this.ringReadPos = write; return; }
    if (available < 1024) return;
    const chunk = new Float32Array(available * 2);
    for (let i = 0; i < available; i++) {
      const idx = ((this.ringReadPos + i) & (AUDIO_FRAMES - 1)) * 2;
      chunk[i * 2] = ring[idx];
      chunk[i * 2 + 1] = ring[idx + 1];
    }
    this.ringReadPos += available;
    this.pushChunk(chunk, rate);
  }
};

/* ================================================================== */
/* Host single-thread (fallback sem crossOriginIsolated/SAB).         */
/* Mesmo adaptador wasm/demonstração do worker.js, nesta thread —     */
/* duplicação consciente: a casca não tem arquivo compartilhado.      */
/* ================================================================== */
const singleHost = {
  core: null,
  fb: new Uint8Array(MAX_W * MAX_H * 4),
  async open(system, gameBytes, biosBytes, wasmUrls) {
    this.core = null;
    try {
      this.core = await loadWasmCoreHere(system, wasmUrls, this);
      state.coreKind = 'wasm';
    } catch (e) {
      this.core = makeDemoCoreHere(this);
      state.coreKind = 'demo';
      setStatus('core wasm não encontrado (' + e.message + ') — padrão de demonstração, nenhum jogo está rodando');
    }
    this.core.open(gameBytes, biosBytes);
  },
  runFrame(buttons, ax, ay) {
    if (!this.core) return null;
    this.core.setInput(0, buttons, ax, ay);
    return this.core.runFrame();
  }
};

/* ================================================================== */
/* Netplay P2P (SNES/NES): sessão na thread principal (WebRTC não     */
/* existe em worker); no modo worker o core lockstep é remoto via    */
/* postMessage (np-*), no single-thread é direto. Inputs vão pelo    */
/* DataChannel; websocket só salas/sinalização.                      */
/* ================================================================== */
const npPending = new Map();
let npSeq = 0;
function npRequest(type, fields) {
  return new Promise((resolve, reject) => {
    const id = ++npSeq;
    npPending.set(id, { resolve, reject });
    workerHost.worker.postMessage(Object.assign({ type, id }, fields || {}));
    setTimeout(() => {
      if (npPending.delete(id)) reject(new Error('worker não respondeu (' + type + ')'));
    }, 10000);
  });
}
const netplayUi = {
  session: null,
  state: 'idle',
  stats: null,
  browser: null,      // RoomBrowser da aba Netplay
  rooms: [],
  turnServers() {
    const raw = els.netplayTurn ? els.netplayTurn.value.trim() : '';
    if (!raw) return null;
    // aceita "turn:host:3478" ou "usuario:senha@turn:host:3478"
    const at = raw.lastIndexOf('@');
    if (at > 0) {
      const cred = raw.slice(0, at);
      const sep = cred.indexOf(':');
      return { urls: raw.slice(at + 1),
        username: sep >= 0 ? cred.slice(0, sep) : cred,
        credential: sep >= 0 ? cred.slice(sep + 1) : '' };
    }
    return { urls: raw };
  },
  hasLocalNetplayGame() {
    return !!(state.gameName && ['snes', 'nes'].includes(state.system) &&
      state.gameMeta);
  },
  cfg(extra) {
    const meta = this.hasLocalNetplayGame() ? state.gameMeta : null;
    return Object.assign({
      url: els.netplayUrl.value.trim(),
      name: els.netplayName ? els.netplayName.value.trim() : '',
      game: state.gameName || '',
      system: state.system || '',
      // Guest sem jogo SNES/NES pode entrar e receber o temporário
      // do host (até 50 MB); host anuncia meta+SHA-256 daqui.
      hasLocalGame: !!meta,
      localGame: meta ? {
        name: meta.name, system: meta.system, size: meta.size,
        sha256: meta.sha256, bytes: meta.bytes || null
      } : null,
      // Tamanho da sala ao criar (2..4, padrão 2); quem entra
      // numa sala existente adota o tamanho dela.
      maxPlayers: Math.max(2, Math.min(4,
        parseInt(els.netplayPlayers ? els.netplayPlayers.value : '2', 10) || 2)),
      // Transporte por sala: web cria sempre WebRTC (seletor
      // travado na UI; UDP puro é só do app nativo).
      transport: 'webrtc',
      delayMode: els.netplayDelayMode.value,
      manualDelay: Math.max(1, Math.min(8, parseInt(els.netplayDelay.value, 10) || 2)),
      checkFramebuffer: true, // web x web/PC-CPU: pixel também confere
      turn: this.turnServers()
    }, extra || {});
  },
  onStatus(stateName, text) {
    this.state = stateName;
    els.netplayStatus.textContent = text;
    setStatus(text);
    const active = ['connecting', 'waiting', 'transferring', 'handshake', 'playing'].includes(stateName);
    els.btnNetplayCreate.disabled = active;
    els.btnNetplayConnect.disabled = active;
    if (els.netplayPlayers) els.netplayPlayers.disabled = active;
    if (els.netplayTransport) els.netplayTransport.disabled = true; // Web: WebRTC, travado
    els.btnNetplayDisconnect.disabled = !active;
    if (!active || stateName === 'playing') this.renderTransfer(null);
    if (stateName !== 'playing') {
      if (!active) { this.stats = null; els.netplayStats.textContent = ''; }
      this.renderOverlay();
    }
  },
  onStats(stats) {
    this.stats = stats;
    els.netplayStats.textContent =
      'sala ' + (stats.room ? stats.room.id : '—') +
      ' · jogador ' + (stats.player + 1) + '/' +
      (stats.playerCount || 2) +
      ' · ' + (window.Netplay && window.Netplay.transportLabel
        ? window.Netplay.transportLabel(
            stats.effectiveTransport || stats.transport, stats.roomTransport)
        : stats.transport || 'conectando') +
      ' · RTT ' + stats.rttMs + ' ms (jitter ' + stats.jitterMs + ' ms)' +
      ' · delay ' + stats.delay + ' quadro(s)' +
      (stats.delayMode === 'auto' ? ' automático' : ' manual') +
      ' · recomendado ' + stats.recommended +
      ' · quadros ' + stats.frames +
      ' · stalls ' + stats.stalls +
      (stats.buffered ? ' · ajustando delay…' : '') +
      (stats.transfer ? ' · ' + stats.transfer.text : '') +
      (stats.desyncFrame >= 0 ? ' · DESYNC no quadro ' + stats.desyncFrame : '');
    this.renderOverlay();
  },
  /* Overlay vertical: Jogador 1 - 6 MS (você) · boa / Jogador 2 … */
  renderOverlay() {
    const show = this.stats && ['waiting', 'transferring', 'handshake', 'playing'].includes(this.state);
    els.netplayOverlay.hidden = !show;
    if (!show) { els.netplayOverlay.textContent = ''; return; }
    els.netplayOverlay.textContent = '';
    for (const line of (this.stats.overlay || [])) {
      const div = document.createElement('div');
      div.className = 'np-' + line.cls;
      div.textContent = line.text;
      els.netplayOverlay.appendChild(div);
    }
  },
  /* Barra de progresso da transferência temporária (painel +
     aba de salas): MB, % e velocidade; some fora da transferência. */
  renderTransfer(progress) {
    for (const box of document.querySelectorAll('.netplay-transfer')) {
      box.hidden = !progress;
      if (!progress) continue;
      const bar = box.querySelector('progress');
      const text = box.querySelector('.nt-text');
      if (bar) { bar.max = 100; bar.value = progress.percent; }
      if (text) {
        text.textContent = progress.text +
          ' — só nesta sessão, nada fica salvo no aparelho';
      }
    }
  },
  /* Guest recebeu o jogo temporário já conferido (SHA-256): abre
     SÓ em memória — sem Recentes, sem storage, sem derrubar a
     sessão — e resolve quando o core já está com o jogo. */
  async onGameReceived(meta, bytes) {
    const buffer = bytes.buffer.slice(bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength);
    await openGameBytes(meta.name, buffer, meta.system, null, {
      keepNetplay: true, temporary: true, awaitOpened: true,
      sha256: meta.sha256
    });
    if (state.coreKind !== 'wasm') {
      throw new Error('core wasm não abriu o jogo temporário ' +
        '(sem core SNES/NES nesta página?)');
    }
  },
  start(cfg) {
    try {
      localStorage.setItem('netplay-url', cfg.url);
      if (cfg.room) localStorage.setItem('netplay-room', cfg.room);
      localStorage.setItem('netplay-name', cfg.name || '');
      localStorage.setItem('netplay-turn', els.netplayTurn.value.trim());
      if (cfg.maxPlayers) {
        localStorage.setItem('netplay-players', String(cfg.maxPlayers));
      }
    } catch (e) { /* privado */ }
    if (!window.Netplay) {
      this.onStatus('error', 'netplay.js não carregou nesta página');
      return;
    }
    if (this.session) this.session.disconnect(true);
    const opts = {
      onStatus: (st, text) => this.onStatus(st, text),
      onStats: (stats) => this.onStats(stats),
      onGameTransfer: (progress) => this.renderTransfer(progress),
      onGameReceived: (meta, bytes) => this.onGameReceived(meta, bytes)
    };
    if (state.threadMode === 'worker') {
      opts.remoteCore = {
        prepare: () => npRequest('np-prepare'),
        hello: async (delay, fb, playerCount) => new Uint8Array(
          await npRequest('np-hello',
            { delay, checkFramebuffer: fb, playerCount })),
        negotiate: (bytes, delay, fb, playerCount) =>
          npRequest('np-negotiate',
            { bytes, delay, checkFramebuffer: fb, playerCount }),
        begin: (player, delay, fb, playerCount) =>
          npRequest('np-begin',
            { player, delay, checkFramebuffer: fb, playerCount }),
        end: () => workerHost.worker.postMessage({ type: 'np-end' }),
        requestDelay: (frames) => workerHost.worker.postMessage(
          { type: 'np-delay', frames })
      };
      opts.onCorePacket = (bytes) => {
        const copy = new Uint8Array(bytes);
        workerHost.worker.postMessage({ type: 'np-in', bytes: copy }, [copy.buffer]);
      };
    } else {
      // Single-thread: core resolvido na hora — guest sem jogo só
      // ganha core depois de abrir o temporário recebido.
      opts.coreProvider = () =>
        (singleHost.core && singleHost.core.netplay) || null;
      if (cfg.hasLocalGame && !opts.coreProvider()) {
        this.onStatus('error', 'netplay indisponível: abra um jogo SNES/NES no core wasm primeiro');
        return;
      }
    }
    this.session = new window.Netplay.NetplaySession(opts);
    this.session.connect(cfg);
  },
  /* Botão Netplay dentro do jogo: cria a sala do jogo atual. */
  createRoom() {
    if (!state.gameName || !['snes', 'nes'].includes(state.system)) {
      this.onStatus('error', 'abra um jogo SNES/NES primeiro — a sala nasce do jogo aberto');
      els.dropzone.hidden = false;
      catalog.selected = 'netplay';
      renderCatalog();
      return;
    }
    els.dropzone.hidden = true;
    this.start(this.cfg({ create: true, room: els.netplayRoom.value.trim() || undefined }));
  },
  joinRoom(roomId) {
    // Sala UDP puro não aceita web (botão já vem desabilitado na
    // lista; aqui é a segunda trava, com o motivo na tela).
    const known = this.rooms.find((r) => r.id === roomId);
    if (known && window.Netplay && window.Netplay.roomTransportBadge) {
      const badge = window.Netplay.roomTransportBadge(known);
      if (!badge.canJoinWeb) {
        this.onStatus('error', badge.reason +
          ' (sala ' + roomId + ' é UDP puro, só app nativo)');
        return;
      }
    }
    // Sem jogo (ou com outro jogo): entra igual — se o do host
    // tiver até 50 MB, recebe temporário P2P; acima, a sessão
    // bloqueia e pede o mesmo arquivo local pelo SHA-256.
    if (!this.hasLocalNetplayGame()) {
      setStatus('entrando sem jogo: se o jogo do host tiver até 50 MB, ' +
        'ele vem temporário P2P (só nesta sessão); acima disso, ' +
        'precisa do mesmo arquivo local');
    }
    els.dropzone.hidden = true;
    this.start(this.cfg({ create: false, room: roomId }));
  },
  connectByCode() {
    const code = els.netplayRoom.value.trim();
    if (!code) { this.createRoom(); return; }
    // Código digitado: entra se existir; só cria com esse código
    // quem tem jogo aberto (host sem jogo não existe).
    this.start(this.cfg({ create: false, room: code,
      createIfMissing: this.hasLocalNetplayGame() }));
  },
  disconnect() {
    if (this.session) { this.session.disconnect(); this.session = null; }
    this.renderTransfer(null);
    // Jogo temporário recebido: meta sai da memória ao desconectar
    // (o core segue rodando local, mas nada dele fica p/ reenviar).
    if (state.gameMeta && state.gameMeta.temporary) state.gameMeta = null;
  },
  delayChanged() {
    const cfg = this.cfg();
    if (this.session) this.session.setDelay(cfg.delayMode, cfg.manualDelay);
  },
  /* Aba Netplay: lista de salas ao vivo (igual Recentes/consoles). */
  openRooms() {
    if (!window.Netplay) return;
    const url = (els.roomsUrl.value.trim() || els.netplayUrl.value.trim());
    els.roomsUrl.value = url;
    els.netplayUrl.value = url;
    if (this.browser) this.browser.close();
    this.browser = new window.Netplay.RoomBrowser({
      onRooms: (rooms) => { this.rooms = rooms; this.renderRooms(); },
      onStatus: (st, text) => { els.roomsStatus.textContent = text; }
    });
    els.roomsStatus.textContent = 'conectando no servidor de salas…';
    this.browser.connect(url);
  },
  refreshRooms() {
    if (!this.browser || !this.browser.refresh()) this.openRooms();
  },
  renderRooms() {
    els.roomsStatus.textContent = this.rooms.length
      ? this.rooms.length + ' sala(s) aberta(s) — atualiza sozinha'
      : 'nenhuma sala aberta agora — abra um jogo SNES/NES e clique em 🌐 Netplay p/ criar a sua (guest pode entrar sem jogo e receber temporário até 50 MB)';
    els.roomsList.textContent = '';
    if (!this.rooms.length) {
      const div = document.createElement('div');
      div.className = 'rooms-empty';
      div.textContent = 'Nenhuma sala no momento.';
      els.roomsList.appendChild(div);
      return;
    }
    for (const room of this.rooms) {
      const card = document.createElement('div');
      card.className = 'room-card';
      card.setAttribute('role', 'listitem');
      const main = document.createElement('div');
      main.className = 'r-main';
      const game = document.createElement('div');
      game.className = 'r-game';
      game.textContent = room.game || 'jogo não informado';
      const badge = (window.Netplay && window.Netplay.roomTransportBadge)
        ? window.Netplay.roomTransportBadge(room)
        : { label: room.transport || 'relay', cls: 'relay',
            canJoinWeb: room.transport !== 'udp',
            reason: 'sala UDP puro não aceita web — escolha uma sala WebRTC' };
      const badgeEl = document.createElement('span');
      badgeEl.className = 'r-badge r-badge-' + badge.cls;
      badgeEl.textContent = badge.label;
      game.appendChild(badgeEl);
      const meta = document.createElement('div');
      meta.className = 'r-meta';
      const when = room.createdAt
        ? new Date(room.createdAt).toLocaleTimeString('pt-BR',
            { hour: '2-digit', minute: '2-digit' }) : '';
      const roomMeta = room.gameMeta || room.gameTransfer || null;
      const roomMetaSize = roomMeta
        ? (roomMeta.sizeBytes != null ? roomMeta.sizeBytes : roomMeta.size)
        : null;
      meta.textContent =
        String(room.system || '?').toUpperCase() +
        ' · sala ' + room.id +
        ' · host ' + (room.host || '—') +
        ' · ' + room.players + '/' + room.maxPlayers + ' jogadores' +
        ' · delay ' + (room.delayMode === 'manual' ? 'manual ' + room.delay : 'automático') +
        (badge.canJoinWeb ? '' : ' · ' + badge.reason) +
        (roomMeta && roomMetaSize
          ? ' · ' + (roomMetaSize / 1048576).toFixed(1).replace('.', ',') +
            ' MB' + (roomMeta.transferable === false ||
              roomMetaSize > 50 * 1024 * 1024
              ? ' (acima de 50 MB: precisa do mesmo arquivo local)'
              : ' (sem jogo? recebe temporário)')
          : ' · sem jogo? recebe temporário até 50 MB') +
        (when ? ' · criada ' + when : '');
      main.append(game, meta);
      const join = document.createElement('button');
      join.type = 'button';
      join.className = 'r-join';
      const full = room.players >= room.maxPlayers;
      join.textContent = full ? 'Cheia'
        : !badge.canJoinWeb ? 'UDP puro — só nativo'
        : this.hasLocalNetplayGame() ? 'Entrar' : 'Entrar (receber jogo)';
      join.disabled = full || !badge.canJoinWeb;
      if (!badge.canJoinWeb) join.title = badge.reason;
      join.addEventListener('click', () => this.joinRoom(room.id));
      card.append(main, join);
      els.roomsList.appendChild(card);
    }
  },
  tickSingle(buttons, ax, ay) {
    if (!this.session || this.session.state !== 'playing') return null;
    return this.session.tickOnce(buttons, ax, ay);
  }
};

async function fetchWasmBytes(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(url + ' -> HTTP ' + resp.status);
  if (url.indexOf('.b64') < 0) return resp.arrayBuffer();
  const text = await resp.text();
  if (!COMPAT) throw new Error('compat.js ausente p/ decodificar o core');
  return COMPAT.decodeWasmBytes(url, null, text);
}
async function loadWasmCoreHere(system, wasmUrls, host) {
  const imports = { env: {
    emu_log: (ptr, len) => console.log('[core] emu_log(' + ptr + ', ' + len + ')'),
    emu_now_ms: () => performance.now()
  } };
  let lastErr = null;
  for (const url of wasmUrls) {
    try {
      const bytes = await fetchWasmBytes(url);
      const { instance } = await WebAssembly.instantiate(bytes, imports);
      state.wasmFile = url.split('/').pop();
      return makeWasmCoreHere(instance, system, host);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('nenhum wasm tentado');
}

function makeWasmCoreHere(instance, system, host) {
  const ex = instance.exports, memory = ex.memory;
  if (!memory) throw new Error('wasm sem export "memory"');
  for (const name of ['emu_alloc', 'emu_open', 'emu_run_frame', 'emu_framebuffer_ptr',
                      'emu_framebuffer_width', 'emu_framebuffer_height']) {
    if (typeof ex[name] !== 'function') throw new Error('wasm sem export "' + name + '"');
  }
  const writeBytes = (bytes) => {
    const ptr = ex.emu_alloc(bytes.length) >>> 0;
    if (!ptr) throw new Error('emu_alloc retornou 0');
    new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  };
  const free = (ptr, len) => { if (typeof ex.emu_free === 'function') ex.emu_free(ptr, len); };
  return {
    kind: 'wasm',
    open(gameBytes, biosBytes) {
      const sid = SYSTEM_IDS[system] || 0;
      if (biosBytes && biosBytes.length && typeof ex.emu_set_bios === 'function') {
        const bp = writeBytes(biosBytes);
        ex.emu_set_bios(bp, biosBytes.length, sid);
        free(bp, biosBytes.length);
      }
      const gp = writeBytes(gameBytes);
      const st = ex.emu_open(gp, gameBytes.length, sid);
      free(gp, gameBytes.length);
      if (st !== 0) throw new Error('emu_open retornou ' + st);
    },
    setInput(player, buttons, ax, ay) {
      if (typeof ex.emu_set_input === 'function') ex.emu_set_input(player, buttons, ax, ay);
    },
    netplay: window.Netplay ? window.Netplay.makeWasmNetplayCore(ex) : null,
    /* Refresh do sistema (NTSC/PAL/placa) p/ o pacing; sem o
       export, pacing.js cai na tabela do sistema. */
    targetFps() {
      return typeof ex.emu_target_fps === 'function' ? ex.emu_target_fps() : 0;
    },
    runFrame() {
      const t0 = performance.now();
      ex.emu_run_frame();
      const t1 = performance.now();
      return this.publishFrame(t0, t1);
    },
    /* Só copia framebuffer+áudio do último quadro (tick do
       netplay já rodou a emulação dentro do wasm). */
    publishFrame(t0, t1) {
      const w = Math.min(ex.emu_framebuffer_width() | 0, MAX_W);
      const h = Math.min(ex.emu_framebuffer_height() | 0, MAX_H);
      const stride = typeof ex.emu_framebuffer_stride === 'function' ? ex.emu_framebuffer_stride() | 0 : w * 4;
      const src = new Uint8Array(memory.buffer, ex.emu_framebuffer_ptr() >>> 0, stride * h);
      if (stride === w * 4) host.fb.set(src.subarray(0, w * h * 4));
      else for (let y = 0; y < h; y++) host.fb.set(src.subarray(y * stride, y * stride + w * 4), y * w * 4);
      if (typeof ex.emu_audio_ptr === 'function' && typeof ex.emu_audio_frames === 'function') {
        const frames = Math.max(0, ex.emu_audio_frames() | 0);
        if (frames > 0) {
          const samples = new Float32Array(memory.buffer, ex.emu_audio_ptr() >>> 0, frames * 2);
          audio.pushChunk(samples, typeof ex.emu_audio_rate === 'function' ? ex.emu_audio_rate() : 48000);
        }
      }
      return { w, h,
        emuUs: typeof ex.emu_emu_us === 'function' ? ex.emu_emu_us() | 0 : Math.round((t1 - t0) * 1000),
        renderUs: typeof ex.emu_render_us === 'function' ? ex.emu_render_us() | 0 : 0 };
    }
  };
}

function makeDemoCoreHere(host) {
  const W = 256, H = 224;
  let frame = 0, px = 120, py = 100, buttons = 0;
  return {
    kind: 'demo',
    netplay: null,
    open() { frame = 0; },
    setInput(player, b) { if (player === 0) buttons = b; },
    targetFps() { return 60; }, // demo: 800 amostras/quadro a 48 kHz
    runFrame() {
      const t0 = performance.now();
      frame++;
      if (buttons & 1) py = Math.max(8, py - 2);
      if (buttons & 2) py = Math.min(H - 24, py + 2);
      if (buttons & 4) px = Math.max(8, px - 2);
      if (buttons & 8) px = Math.min(W - 24, px + 2);
      const t1 = performance.now();
      const u32 = new Uint32Array(host.fb.buffer, 0, W * H);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const checker = ((x >> 4) + (y >> 4) + (frame >> 4)) & 1;
        let r = checker ? 38 : 22, g = 30 + ((y * 90 / H) | 0), b = 90 + ((x * 90 / W) | 0);
        if (x >= px && x < px + 16 && y >= py && y < py + 16) { r = 255; g = 179; b = 64; }
        if ((buttons & 16) && x >= px - 4 && x < px + 20 && y >= py - 4 && y < py + 20 &&
            !(x >= px && x < px + 16 && y >= py && y < py + 16)) { r = 76; g = 194; b = 255; }
        u32[y * W + x] = (255 << 24) | (b << 16) | (g << 8) | r;
      }
      audio.pushChunk(new Float32Array(800 * 2), 48000);
      const t2 = performance.now();
      return { w: W, h: H, emuUs: Math.round((t1 - t0) * 1000), renderUs: Math.round((t2 - t1) * 1000) };
    }
  };
}

/* ================================================================== */
/* Worker + SAB (caminho principal com COOP/COEP)                     */
/* ================================================================== */
const workerHost = {
  worker: null, sab: null, header: null, input: null, fbSab: null,
  _openWaiters: [],
  waitOpened(timeoutMs) {
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      this._openWaiters.push(waiter);
      setTimeout(() => {
        const i = this._openWaiters.indexOf(waiter);
        if (i >= 0) {
          this._openWaiters.splice(i, 1);
          reject(new Error('worker não confirmou a abertura do jogo'));
        }
      }, timeoutMs || 20000);
    });
  },
  _settleOpenWaiters(error) {
    const waiters = this._openWaiters.splice(0);
    for (const w of waiters) {
      if (error) w.reject(error); else w.resolve();
    }
  },
  staging: new Uint8Array(MAX_W * MAX_H * 4),
  available() {
    return window.crossOriginIsolated === true &&
      typeof SharedArrayBuffer !== 'undefined' && typeof Worker !== 'undefined';
  },
  init() {
    this.sab = new SharedArrayBuffer(SAB_BYTES);
    this.header = new Int32Array(this.sab, 0, 64);
    this.input = new Int32Array(this.sab, 256, 64);
    this.fbSab = new Uint8Array(this.sab, FB_OFFSET, MAX_W * MAX_H * 4);
    this.worker = new Worker(new URL('worker.js', location.href));
    this.worker.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.type === 'opened') {
        state.coreKind = msg.kind;
        setStatus((msg.kind === 'wasm' ? 'rodando: ' : 'DEMONSTRAÇÃO (sem core wasm): ') +
          state.gameName + ' [' + msg.system + ']');
        workerHost._settleOpenWaiters(null);
      } else if (msg.type === 'demo') {
        state.coreKind = 'demo';
        setStatus(msg.text);
      } else if (msg.type === 'error') {
        state.coreKind = 'erro';
        setStatus('erro: ' + msg.text);
        workerHost._settleOpenWaiters(new Error(msg.text));
      } else if (msg.type === 'np-reply') {
        const pending = npPending.get(msg.id);
        if (pending) {
          npPending.delete(msg.id);
          if (msg.error) pending.reject(new Error(msg.error));
          else pending.resolve(msg.value);
        }
      } else if (msg.type === 'np-out') {
        if (netplayUi.session) netplayUi.session.sendPacket(new Uint8Array(msg.bytes));
      } else if (msg.type === 'np-stats') {
        if (netplayUi.session) netplayUi.session.noteCoreStats(msg.stats);
      } else if (msg.type === 'np-error') {
        if (netplayUi.session) netplayUi.session.noteCoreError(msg.code);
      } else if (msg.type === 'log') {
        console.log('[worker]', msg.text);
      }
    };
    this.worker.onerror = (e) => setStatus('erro no worker: ' + e.message);
    this.worker.postMessage({ type: 'init', sab: this.sab });
  },
  open(system, gameBuffer, biosBytes, wasmUrls) {
    const biosBuffer = biosBytes ? biosBytes.slice().buffer : null;
    const transfer = biosBuffer ? [gameBuffer, biosBuffer] : [gameBuffer];
    state.lastFrameSeq = -1;
    this.worker.postMessage(
      { type: 'open', system, game: gameBuffer, bios: biosBuffer, wasmUrls }, transfer);
  },
  setPaused(paused) { this.worker.postMessage({ type: 'pause', paused }); },
  resetPacing() { if (this.worker) this.worker.postMessage({ type: 'reset-pacing' }); },
  writeInput(buttons, ax, ay) {
    Atomics.store(this.input, 0, buttons);
    Atomics.store(this.input, 1, Math.round(ax * 1000));
    Atomics.store(this.input, 2, Math.round(ay * 1000));
  },
  /* Se há quadro novo, copia p/ staging comum e devolve tempos; senão null. */
  pollFrame() {
    const seq = Atomics.load(this.header, 0);
    if (seq === state.lastFrameSeq) return null;
    state.lastFrameSeq = seq;
    const w = Math.min(Atomics.load(this.header, 1), MAX_W);
    const h = Math.min(Atomics.load(this.header, 2), MAX_H);
    if (w <= 0 || h <= 0) return null;
    this.staging.set(this.fbSab.subarray(0, w * h * 4));
    return { fb: this.staging, w, h,
             emuUs: Atomics.load(this.header, 3),
             renderUs: Atomics.load(this.header, 4),
             // pacing (contrato worker.js): [9] alvo Hz x100,
             // [10] dívida de catch-up descartada, [11] quadros
             // emulados no total (fps do jogo, não do display)
             targetHz: Atomics.load(this.header, 9) / 100,
             droppedFrames: Atomics.load(this.header, 10),
             emulatedTotal: Atomics.load(this.header, 11) };
  }
};

/* ================================================================== */
/* Abrir jogo                                                          */
/* ================================================================== */
function wasmUrlsFor(system) {
  const override = new URLSearchParams(location.search).get('wasm');
  if (override) return [new URL(override, location.href).href];
  /* Por capacidade: SIMD+bulk -> emulator.wasm; Safari/iOS antigo
     (sem SIMD) -> emulator-base.wasm primeiro. Cada um também na
     forma .gz.b64 do GitHub Pages; o outro é fallback. */
  const files = COMPAT ? COMPAT.wasmFileOrder(WASM_DETECT)
    : ['emulator-base.wasm', 'emulator.wasm'];
  const urls = [];
  for (const f of files) {
    urls.push(new URL(f + '.gz.b64', location.href).href);
    urls.push(new URL(f, location.href).href);
  }
  return urls;
}
function detectSystem(fileName) {
  const chosen = els.selSystem.value;
  if (chosen !== 'auto') return chosen;
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  return EXT_SYSTEM[ext] || 'ps1'; // ambíguo (.iso/.bin/.zip): PS1 é o palpite declarado
}

/* BIOS de jogo do servidor (catálogo): procura na pasta do jogo e
   na pasta do console do servidor HTTPS (bios.bin/biox.bin/scph*.bin/
   neogeo.zip), valida o conteúdo, salva no cache OPFS/IndexedDB e
   cai p/ a BIOS apontada uma vez se o servidor não tiver.
   Lógica em bios-server.js (testável no Node com mock fetch).
   Retorna {bytes, source, path} ou {bytes:null, error}. */
async function resolveCatalogBios(game) {
  const system = game.system;
  if (!window.BiosServer || !BiosServer.isBiosSystem(system)) {
    return { bytes: null, source: null };
  }
  const label = BiosServer.systemLabel(system);
  const result = await BiosServer.resolveServerBios({
    system,
    rom: game.rom,
    explicitBios: game.bios || null,
    server: catalogServer(),
    fetchFn: (url, opts) => fetch(url, opts),
    store: biosStore,
    onProgress: (text) => setStatus(text)
  });
  for (const a of result.attempts || []) {
    console.log('[bios ' + system + ']', a.path, '—', a.resultado);
  }
  if (result.bytes) {
    const origem = result.source === 'servidor'
      ? 'baixada do servidor (' + result.path + '), validada e salva no navegador (' +
        biosStore.backend.toUpperCase() + ')'
      : result.source === 'cache'
        ? 'do cache do navegador (' + (result.path || result.name) + '), já validada'
        : 'apontada uma vez (' + result.name + '), salva no navegador';
    setStatus('BIOS de ' + label + ' ' + origem);
    refreshBiosRows();
  }
  return result;
}

function recordRecent(name, system) {
  try {
    const key = 'emu-zig-recentes';
    let list = JSON.parse(localStorage.getItem(key) || '[]');
    if (!Array.isArray(list)) list = [];
    list = list.filter((r) => !(r.name === name && r.system === system));
    list.unshift({ name, system, rom: state.currentRom || null, at: Date.now() });
    localStorage.setItem(key, JSON.stringify(list.slice(0, 30)));
  } catch (e) { /* privado */ }
}
function loadRecents() {
  try {
    const list = JSON.parse(localStorage.getItem('emu-zig-recentes') || '[]');
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}

/* opts: keepNetplay (jogo temporário do guest não derruba a
   sessão), temporary (só memória: sem Recentes/storage e sem
   guardar bytes p/ reenviar), awaitOpened (espera o worker
   confirmar), sha256 (já conferido na transferência). */
async function openGameBytes(name, gameBuffer, system, biosOverride, opts) {
  opts = opts || {};
  if (netplayUi.session && !opts.keepNetplay) {
    netplayUi.disconnect(); // jogo novo: sala antiga cai
  }
  state.gameName = name;
  state.system = system;
  if (!opts.temporary) recordRecent(name, system);
  else state.currentRom = null; // temporário não aponta p/ catálogo/Recentes
  // Metadados p/ netplay SNES/NES: SHA-256 + bytes só em memória
  // (até 50 MiB; acima, só meta/hash p/ anunciar e bloquear a
  // transferência). Temporário recebido não guarda bytes.
  state.gameMeta = null;
  if (['snes', 'nes'].includes(system) && window.Netplay) {
    try {
      const view = new Uint8Array(gameBuffer);
      const sha256 = opts.sha256 || await window.Netplay.sha256Hex(view);
      const maxBytes = window.Netplay.GAME_TRANSFER_MAX_BYTES;
      state.gameMeta = {
        name, system, size: view.length, sha256,
        temporary: !!opts.temporary,
        bytes: (!opts.temporary && view.length <= maxBytes)
          ? view.slice() : null
      };
    } catch (e) {
      console.log('[netplay] sem metadados do jogo:', e.message);
      state.gameMeta = null;
    }
  }
  state.paused = false;
  resetPacingCounters(); // jogo novo: deadline e contadores do zero
  els.btnPause.textContent = '⏸ Pausar';
  setStatus('abrindo ' + name + ' [' + system + ']…');

  let biosBytes = null;
  if (biosOverride && biosOverride.bytes) {
    biosBytes = biosOverride.bytes;
  } else if (BIOS_SYSTEMS.includes(system)) {
    // jogo local (arrastar/Abrir arquivo): BIOS salva no navegador
    // (apontada uma vez ou baixada do servidor antes), validada.
    const rec = await biosStore.get(system);
    const verdict = rec && window.BiosServer
      ? BiosServer.validateBios(system, rec.bytes) : null;
    if (rec && (!verdict || verdict.ok)) biosBytes = rec.bytes;
    else setStatus('aviso: ' + (rec
      ? 'BIOS de ' + system.toUpperCase() + ' salva é inválida (' +
        verdict.reason + ') — aponte outra em Ajuda/BIOS'
      : 'BIOS de ' + system.toUpperCase() + ' não apontada (Ajuda/BIOS)') +
      (['saturn', 'ps2', 'neogeo'].includes(system)
        ? ' — este sistema exige a BIOS, aponte uma vez e abra de novo'
        : ' — o core pode recusar ou rodar sem ela'));
  }

  await audio.start(state.threadMode === 'worker' ? workerHost.sab : null);
  els.dropzone.hidden = true;

  if (state.threadMode === 'worker') {
    const opened = opts.awaitOpened ? workerHost.waitOpened() : null;
    workerHost.open(system, gameBuffer, biosBytes, wasmUrlsFor(system));
    if (opened) await opened;
  } else {
    try {
      await singleHost.open(system, new Uint8Array(gameBuffer), biosBytes, wasmUrlsFor(system));
      setStatus((state.coreKind === 'wasm' ? 'rodando: ' : 'DEMONSTRAÇÃO (sem core wasm): ') +
        name + ' [' + system + '] — single-thread');
    } catch (e) {
      state.coreKind = 'erro';
      setStatus('erro ao abrir: ' + e.message);
      if (opts.awaitOpened) throw e;
    }
  }
}

async function openGameFile(file, forcedSystem) {
  if (!file) return;
  audio.unlock();
  if (MAX_GAME_BYTES && file.size > MAX_GAME_BYTES) {
    setStatus('erro: ' + file.name + ' tem ' + (file.size / 1048576).toFixed(0) +
      ' MB — acima do teto de ' + (MAX_GAME_BYTES / 1048576) +
      ' MB deste aparelho (iOS antigo, pouca RAM por aba). ' +
      'Use um jogo menor ou o PC/Android.');
    return;
  }
  const system = forcedSystem || detectSystem(file.name);
  const bytes = COMPAT ? await COMPAT.readBlobBytes(file)
    : new Uint8Array(await file.arrayBuffer());
  await openGameBytes(file.name, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), system);
}

/* ================================================================== */
/* Biblioteca: servidor de ROMs + layout do GameLauncher Unity.       */
/* Coluna 1 = consoles (ordem do Unity/GameLauncher.cs), coluna 2 =   */
/* jogos em grid; clicar num console filtra, clicar num jogo baixa a  */
/* ROM sob demanda e inicia. API do server/server.js do repositório:  */
/*   GET {servidor}/games.json -> {games:[{id,name,rom,maxPlayers,   */
/*   core}]}; ROM em {servidor}/{rom} (rom já vem "roms/..."), com    */
/*   CORS liberado. Servidor padrão: jogos.centralnetpi.com.br;       */
/*   ?server=https://outro troca (e fica salvo no navegador).         */
/* ================================================================== */
const CATALOG_PLATFORMS = [
  // id da casca, rótulo, core do catálogo, no core web? (todos; pesados em interpretador serial)
  ['nes', 'NES', 'nes', true],
  ['snes', 'SNES', 'snes', true],
  ['galaga', 'Galaga', 'galaga', true],
  ['umk3', 'UMK3', 'umk3', true],
  ['konami', 'KONAMI (TMNT)', 'konami', true],
  ['capcom', 'CAPCOM (CPS1)', 'capcom', true],
  ['neogeo', 'NEOGEO', 'neogeo', true],
  ['psp', 'PSP', 'psp', true],
  ['ps1', 'PS1', 'ps1', true],
  ['ps2', 'PS2', 'ps2', true],
  ['saturn', 'SATURN', 'saturn', true],
  ['n64', 'N64', 'n64', true],
  ['megadrive', 'MEGA DRIVE', 'megadriver', true]
];
const catalog = {
  games: [],          // {id,name,rom,maxPlayers,core,system}
  selected: 'todos',  // 'todos' | id da casca
  query: '',
  loading: false,
  downloading: null   // id do jogo baixando (um por vez)
};
function catalogServer() {
  const fromUrl = new URLSearchParams(location.search).get('server');
  if (fromUrl) {
    try { localStorage.setItem('emu-zig-server', fromUrl); } catch (e) { /* sem storage */ }
    return fromUrl.replace(/\/+$/, '');
  }
  try {
    const saved = localStorage.getItem('emu-zig-server');
    if (saved) return saved.replace(/\/+$/, '');
  } catch (e) { /* sem storage */ }
  return 'https://jogos.centralnetpi.com.br';
}
function catalogSystem(core) {
  const c = String(core || '').toLowerCase();
  if (c === 'megadriver' || c === 'megadrive' || c === 'genesis') return 'megadrive';
  return c;
}
function platformLabel(system) {
  const p = CATALOG_PLATFORMS.find((x) => x[0] === system);
  return p ? p[1] : system.toUpperCase();
}
function platformInWebCore(system) {
  const p = CATALOG_PLATFORMS.find((x) => x[0] === system);
  return !!(p && p[3]);
}
function romUrl(rom) {
  // rom vem relativa ao servidor ("roms/snes/Jogo (USA).sfc"):
  // codifica segmento a segmento p/ preservar as barras.
  const path = String(rom).replace(/\\/g, '/').replace(/^\/+/, '')
    .split('/').map(encodeURIComponent).join('/');
  return catalogServer() + '/' + path;
}
function renderCatalog() {
  const counts = {};
  for (const g of catalog.games) counts[g.system] = (counts[g.system] || 0) + 1;

  els.consoleList.textContent = '';
  const mkConsole = (id, label, count) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'console-btn' + (catalog.selected === id ? ' sel' : '');
    const left = document.createElement('span');
    left.textContent = label;
    btn.appendChild(left);
    const c = document.createElement('span');
    c.className = 'count';
    c.textContent = String(count);
    btn.appendChild(c);
    btn.addEventListener('click', () => {
      catalog.selected = id;
      renderCatalog();
    });
    els.consoleList.appendChild(btn);
  };
  mkConsole('todos', '📚 Biblioteca', catalog.games.length);
  mkConsole('recentes', '🕘 Recentes', loadRecents().length);
  mkConsole('netplay', '🌐 Netplay', netplayUi.rooms.length);
  for (const [id, label] of CATALOG_PLATFORMS) {
    mkConsole(id, label, counts[id] || 0);
  }
  // Aba Netplay: pane de salas no lugar do grid de jogos.
  const isNetplay = catalog.selected === 'netplay';
  els.netplayPane.hidden = !isNetplay;
  els.gamesGrid.hidden = isNetplay;
  if (isNetplay) {
    els.gamesTitle.textContent = '🌐 Netplay — salas abertas';
    els.gamesCount.textContent = netplayUi.rooms.length + ' sala(s)';
    netplayUi.renderRooms();
    return;
  }

  const q = catalog.query.trim().toLowerCase();
  let shown;
  if (catalog.selected === 'recentes') {
    shown = loadRecents().map((r) => {
      const found = catalog.games.find((g) => r.rom && g.rom === r.rom) ||
        catalog.games.find((g) => g.system === r.system &&
          String(g.rom).split('/').pop() === r.name);
      return found || { id: 'recente:' + r.name, name: r.name, system: r.system,
        rom: r.rom || r.name, maxPlayers: 2, recentOnly: true };
    }).filter((g) => !q || g.name.toLowerCase().includes(q));
  } else {
    shown = catalog.games.filter((g) =>
      (catalog.selected === 'todos' || g.system === catalog.selected) &&
      (!q || g.name.toLowerCase().includes(q)));
  }
  els.gamesTitle.textContent = catalog.selected === 'todos'
    ? '📚 Biblioteca — todos os jogos'
    : catalog.selected === 'recentes' ? '🕘 Recentes'
    : platformLabel(catalog.selected);
  els.gamesCount.textContent = shown.length === 1 ? '1 jogo' : shown.length + ' jogos';

  els.gamesGrid.textContent = '';
  if (!shown.length) {
    const div = document.createElement('div');
    div.className = 'games-empty';
    div.textContent = catalog.loading
      ? 'Carregando catálogo do servidor…'
      : catalog.games.length
        ? 'Nenhum jogo aqui' + (q ? ' para “' + catalog.query + '”' : '') +
          '. Arraste um arquivo ou use Abrir arquivo…'
        : 'Catálogo vazio ou servidor inacessível. Arraste um arquivo ou use Abrir arquivo…';
    els.gamesGrid.appendChild(div);
    return;
  }
  for (const g of shown) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'game-card';
    card.setAttribute('role', 'listitem');
    const chip = document.createElement('span');
    chip.className = 'g-chip';
    chip.textContent = platformLabel(g.system) +
      (['n64', 'saturn', 'psp', 'ps2', 'ps1'].includes(g.system)
        ? ' · interpretador na web' : '');
    const name = document.createElement('span');
    name.className = 'g-name';
    name.textContent = g.name;
    const meta = document.createElement('span');
    meta.className = 'g-meta';
    meta.textContent = (g.maxPlayers || 2) + 'P · ' +
      String(g.rom).split('/').pop();
    card.append(chip, name, meta);
    if (catalog.downloading === g.id) card.disabled = true;
    card.addEventListener('click', () => {
      audio.unlock();
      if (g.recentOnly) {
        setStatus('"' + g.name + '" foi aberto do aparelho — use Abrir arquivo… p/ jogar de novo');
        return;
      }
      openCatalogGame(g);
    });
    els.gamesGrid.appendChild(card);
  }
}
async function loadCatalog() {
  if (catalog.loading) return;
  catalog.loading = true;
  els.catalogStatus.textContent = 'carregando catálogo de ' + catalogServer() + '…';
  renderCatalog();
  try {
    const resp = await fetch(catalogServer() + '/games.json', { mode: 'cors' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    const list = Array.isArray(data) ? data : (data.games || []);
    catalog.games = list
      .filter((g) => g && g.rom)
      .map((g) => ({
        id: g.id || g.rom,
        name: g.name || String(g.rom).split('/').pop(),
        rom: g.rom,
        bios: g.bios || null, // opcional: caminho explícito da BIOS no servidor
        maxPlayers: g.maxPlayers || 2,
        core: g.core,
        system: catalogSystem(g.core)
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    els.catalogStatus.textContent = catalog.games.length +
      ' jogos no servidor — clique num console para filtrar, num jogo para jogar';
    setStatus('biblioteca pronta: ' + catalog.games.length + ' jogos · ' + catalogServer());
  } catch (e) {
    catalog.games = [];
    els.catalogStatus.textContent = 'não consegui ler o catálogo de ' +
      catalogServer() + ' (' + e.message + ') — arraste um arquivo ou use Abrir arquivo…';
    setStatus('catálogo indisponível: ' + e.message);
  } finally {
    catalog.loading = false;
    renderCatalog();
  }
}
async function fetchWithProgress(url, label) {
  const resp = await fetch(url, { mode: 'cors' });
  if (!resp.ok) throw new Error(label + ': HTTP ' + resp.status);
  const total = Number(resp.headers.get('content-length')) || 0;
  if (MAX_GAME_BYTES && total > MAX_GAME_BYTES) {
    throw new Error(label + ' tem ' + (total / 1048576).toFixed(0) +
      ' MB — acima do teto de ' + (MAX_GAME_BYTES / 1048576) +
      ' MB deste aparelho (iOS antigo, pouca RAM por aba)');
  }
  if (!resp.body || !resp.body.getReader) {
    const buf = await resp.arrayBuffer();
    if (MAX_GAME_BYTES && buf.byteLength > MAX_GAME_BYTES) {
      throw new Error(label + ' grande demais para este aparelho (iOS antigo)');
    }
    return buf;
  }
  const reader = resp.body.getReader();
  /* Com tamanho conhecido, um buffer só (sem guardar chunks + cópia):
     metade da RAM no download — importa no iPhone antigo. */
  let out = total ? new Uint8Array(total) : null;
  const chunks = total ? null : [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (MAX_GAME_BYTES && got + value.length > MAX_GAME_BYTES) {
      try { await reader.cancel(); } catch (e) { /* já fechou */ }
      throw new Error(label + ' grande demais para este aparelho (iOS antigo)');
    }
    if (out) {
      if (got + value.length > out.length) {
        const next = new Uint8Array(Math.max(out.length * 2, got + value.length));
        next.set(out.subarray(0, got));
        out = next;
      }
      out.set(value, got);
    } else chunks.push(value);
    got += value.length;
    setStatus('baixando ' + label + '… ' +
      (got / 1048576).toFixed(1) + ' MB' +
      (total ? ' de ' + (total / 1048576).toFixed(1) + ' MB' : ''));
  }
  if (out) return out.buffer.slice(0, got);
  const joined = new Uint8Array(got);
  let off = 0;
  for (const c of chunks) { joined.set(c, off); off += c.length; }
  return joined.buffer;
}
async function openCatalogGame(game) {
  if (catalog.downloading) return;
  if (!platformInWebCore(game.system)) {
    setStatus(platformLabel(game.system) + ' não está no core web');
    return;
  }
  catalog.downloading = game.id;
  renderCatalog();
  try {
    // BIOS primeiro (PS1/Saturn/PS2/NeoGeo): procura no servidor na
    // pasta do jogo e na do console, valida e cacheia; fallback é a
    // apontada uma vez. Sistema que exige BIOS sem nenhuma das duas:
    // erro claro e nem baixa a ROM à toa. PS1 sem BIOS segue no HLE.
    let bios = null;
    if (BIOS_SYSTEMS.includes(game.system)) {
      bios = await resolveCatalogBios(game);
      if (!bios.bytes) {
        if (window.BiosServer && BiosServer.biosRequired(game.system)) {
          setStatus('erro: ' + bios.error);
          els.panel.hidden = false; // abre Ajuda/BIOS p/ apontar uma vez
          els.dropzone.hidden = false;
          return;
        }
        setStatus('aviso: ' + bios.error +
          ' Seguindo sem BIOS (HLE de reserva do PS1).');
        bios = null;
      }
    }
    let rom = game.rom;
    let buffer;
    if (/\.cue$/i.test(rom)) {
      // .cue sozinho não é o jogo: baixa a track de dados que ele
      // aponta (sob demanda, da mesma pasta no servidor). Tracks
      // de áudio extras não entram nesta etapa — declarado.
      setStatus('lendo o .cue de ' + game.name + '…');
      const cueResp = await fetch(romUrl(rom), { mode: 'cors' });
      if (!cueResp.ok) throw new Error('.cue: HTTP ' + cueResp.status);
      const cueText = await cueResp.text();
      const files = [...cueText.matchAll(/FILE\s+"([^"]+)"/gi)].map((m) => m[1]);
      const dataFile = files.find((f) => /\.(bin|iso)$/i.test(f)) || files[0];
      if (!dataFile) throw new Error('.cue sem FILE de dados');
      const dir = rom.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
      rom = (dir ? dir + '/' : '') + dataFile;
      if (files.length > 1) {
        setStatus('aviso: ' + game.name + ' tem ' + files.length +
          ' tracks; baixando só a de dados (' + dataFile + ') nesta etapa');
      }
    }
    state.currentRom = game.rom;
    buffer = await fetchWithProgress(romUrl(rom), game.name);
    const fileName = rom.split('/').pop();
    await openGameBytes(fileName, buffer, game.system, bios);
  } catch (e) {
    setStatus('erro ao baixar ' + game.name + ': ' + e.message);
    els.dropzone.hidden = false;
  } finally {
    catalog.downloading = null;
    renderCatalog();
  }
}

/* ================================================================== */
/* Overlay + laço principal                                            */
/* ================================================================== */
let overlayAt = 0;
function updateOverlay(now) {
  if (now - overlayAt < 250) return;
  overlayAt = now;
  const total = state.emuMs + state.renderMs + state.apresMs;
  const p = activePresenter();
  const path = p && p.ok
    ? p.label + ' · ' + (state.presentMode === 'auto' ? 'automático' : 'manual F9') +
      (p.benchMs !== null && p.benchMs !== undefined
        ? ' (bancada ' + PS.formatMs(p.benchMs) + ' ms)' : '')
    : 'sem caminho de apresentação';
  const thread = state.threadMode === 'worker'
    ? 'worker+SAB (crossOriginIsolated)'
    : 'SINGLE-THREAD (sem COOP/COEP)';
  const core = state.coreKind === 'wasm' ? 'core wasm'
    : state.coreKind === 'demo' ? 'DEMO sem core wasm'
    : state.coreKind;
  els.overlay.textContent =
    path + ' · ' + (state.stretch ? 'esticado' : 'original') + ' nearest' +
    (state.paused ? ' · PAUSADO' : '') + '\n' +
    'emu ' + fmtMs(state.emuMs) + ' + render ' + fmtMs(state.renderMs) +
    ' + apres ' + fmtMs(state.apresMs) + ' = ' + fmtMs(total) + ' ms' +
    (state.apresKind ? ' (apres: ' + state.apresKind + ')' : '') + '\n' +
    'jogo ' + state.gameFps.toFixed(1).replace('.', ',') + ' fps' +
    (state.targetHz ? ' (alvo ' + PACING.formatHz(state.targetHz, 2) + ' Hz)' : '') +
    ' · display ' + (state.displayHz ? state.displayHz + ' Hz' : '— Hz') +
    (state.droppedFrames ? ' · atraso descartado ' + state.droppedFrames + ' quadro(s)' : '') +
    ' · ' + (state.fbW ? state.fbW + 'x' + state.fbH : '—') +
    ' · ' + core + ' · raster CPU wasm\n' +
    (netplayUi.state === 'playing' && netplayUi.stats
      ? 'netplay ' + ((netplayUi.stats.effectiveTransport ||
          netplayUi.stats.transport) === 'webrtc' ? 'WebRTC P2P'
          : netplayUi.stats.effectiveTransport || 'relay-fallback') +
        ' · delay ' + netplayUi.stats.delay +
        (netplayUi.stats.delayMode === 'auto' ? ' auto' : ' manual') +
        ' · stalls ' + netplayUi.stats.stalls + '\n'
      : '') +
    thread + ' · ' + WASM_DETECT.label +
    (state.wasmFile ? ' (' + state.wasmFile + ')' : '') +
    ' · áudio ' + state.audioMode +
    (audio.underruns ? ' (underrun ' + audio.underruns + '/s)' : '');
}

/* rAF só agenda e apresenta — quem libera quadro emulado é o
   pacing pela taxa do sistema (pacing.js). Numa TV 120/144 Hz o
   rAF chama 120/144x/s, mas o jogo emula ~60,1 quadros/s (SNES
   NTSC): nas chamadas sem quadro vencido, o canvas segura o último
   quadro apresentado e nada é emulado nem amostrado de novo. */
function mainLoop(now) {
  requestAnimationFrame(mainLoop);
  // Hz do display: intervalo entre rAFs (medido, com snap p/ taxas
  // comuns). É só diagnóstico do overlay — nunca manda no jogo.
  if (state.lastRafAt > 0) {
    const dt = now - state.lastRafAt;
    if (dt >= 2 && dt <= 100) {
      const inst = 1000 / dt;
      state.displayHz = PACING.snapDisplayHz(
        state.displayHz ? ema(state.displayHz, inst, 0.08) : inst);
    }
  }
  state.lastRafAt = now;
  pollGamepad();
  const buttons = currentButtons();

  let frame = null;
  if (state.threadMode === 'worker') {
    // Emulação no worker, com o pacer dele (timer por deadline);
    // aqui só coleta entrada, drena áudio e apresenta o mais novo.
    workerHost.writeInput(buttons, inputState.ax, inputState.ay);
    if (!state.paused) frame = workerHost.pollFrame();
    audio.drainRing(workerHost.sab);
    if (frame) {
      if (frame.targetHz) state.targetHz = frame.targetHz;
      state.droppedFrames = frame.droppedFrames || 0;
      noteEmulatedTotal(frame.emulatedTotal || 0, now);
    }
  } else if (!state.paused && singleHost.core) {
    const coreHz = typeof singleHost.core.targetFps === 'function'
      ? singleHost.core.targetFps() : 0;
    state.targetHz = PACING.rateFor(state.system, coreHz);
    singlePacer.setRate(state.targetHz, now);
    const adv = singlePacer.advance(now);
    state.droppedFrames = singlePacer.totalDropped();
    let emulatedNow = 0;
    // Catch-up limitado (máx. 3): cada quadro vencido é emulado de
    // verdade (áudio 1x por quadro, via publishFrame/runFrame);
    // só o último é apresentado. Entrada é a amostrada neste rAF.
    for (let i = 0; i < adv.frames; i++) {
      const npRan = netplayUi.tickSingle(buttons, inputState.ax, inputState.ay);
      if (npRan === null) {
        const r = singleHost.runFrame(buttons, inputState.ax, inputState.ay);
        if (r) {
          frame = { fb: singleHost.fb, w: r.w, h: r.h, emuUs: r.emuUs, renderUs: r.renderUs };
          emulatedNow += 1;
        }
      } else if (npRan > 0) {
        const r = singleHost.core.publishFrame(performance.now(), performance.now());
        frame = { fb: singleHost.fb, w: r.w, h: r.h, emuUs: r.emuUs, renderUs: r.renderUs };
        emulatedNow += npRan;
      }
      // npRan === 0: stall/buffer do lockstep — segura o último
      // quadro; o deadline já foi consumido, sem rajada depois.
    }
    if (emulatedNow > 0) {
      noteEmulatedTotal(state.emulatedTotal + emulatedNow, now);
    }
  }

  if (frame) {
    const apres = presentFrame(frame.fb, frame.w, frame.h);
    state.fbW = frame.w;
    state.fbH = frame.h;
    state.lastFrameFb = frame.fb;
    state.emuMs = ema(state.emuMs, frame.emuUs / 1000, 0.12);
    state.renderMs = ema(state.renderMs, frame.renderUs / 1000, 0.12);
    state.apresMs = ema(state.apresMs, apres.ms, 0.12);
    state.apresKind = apres.kind;
  }
  updateOverlay(now);
}

/* ================================================================== */
/* UI: F9/F10/F11, arrastar, clicar, BIOS, toque                      */
/* ================================================================== */
/* F9 cicla: automático -> cada caminho suportado, na ordem da
   cadeia (WebGPU -> WebGL2 -> WebGL1 -> Canvas2D) -> automático.
   Com um caminho só, avisa e não mexe. */
function toggleRenderMode() {
  const supported = supportedPresenterIds();
  if (supported.length <= 1) {
    setStatus('F9: só há ' + (supported.length
      ? PS.label(supported[0]) : 'nenhum caminho') +
      ' de apresentação neste aparelho — nada para alternar');
    return;
  }
  const next = PS.nextPresentMode(state.presentMode, supported);
  state.presentMode = next;
  state.activePresenterId = next === 'auto' ? state.autoPresenterId : next;
  applyPresentation();
  repaintLastFrame();
  const p = activePresenter();
  setStatus('apresentação: ' + (p ? p.label : '—') +
    (next === 'auto'
      ? ' (automático, capacidade+ms de bancada)'
      : ' (manual; F9 de novo continua o ciclo)') +
    ' · raster continua CPU wasm [F9]');
}
function toggleAspect() {
  state.stretch = !state.stretch;
  repaintLastFrame();
  els.btnAspect.textContent = 'F10 · ' + (state.stretch ? 'Esticado' : 'Original');
  setStatus('proporção: ' + (state.stretch ? 'esticado' : 'original') + ', nearest [F10]');
}
function toggleFullscreen() {
  /* iPhone Safari não tem fullscreen de elemento (só vídeo): avisa e
     segue jogando na página, em vez de quebrar no clique. */
  const el = els.stage;
  const request = el.requestFullscreen || el.webkitRequestFullscreen;
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  } else if (request) {
    const r = request.call(el);
    if (r && r.catch) r.catch((e) => setStatus('tela cheia recusada: ' + e.message));
  } else {
    setStatus('tela cheia não existe neste navegador (iPhone Safari) — vire o aparelho de lado');
  }
}
function togglePause() {
  state.paused = !state.paused;
  els.btnPause.textContent = state.paused ? '▶ Retomar' : '⏸ Pausar';
  // Retomar não cobra o tempo pausado como dívida de catch-up.
  if (!state.paused) {
    singlePacer.reset(false);
    state.fpsWindowAt = 0;
  }
  if (state.threadMode === 'worker') workerHost.setPaused(state.paused);
}
/* Aba escondida: rAF para e o timer do worker é estrangulado.
   Ao voltar, ressincroniza o deadline nos dois caminhos em vez
   de descartar/contar o tempo escondido como atraso. */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  singlePacer.reset(false);
  state.fpsWindowAt = 0;
  state.lastRafAt = 0;
  if (state.threadMode === 'worker') workerHost.resetPacing();
});

function wireUi() {
  const openPicker = () => els.fileGame.click();
  $('btn-open').addEventListener('click', openPicker);
  $('btn-library').addEventListener('click', () => {
    els.dropzone.hidden = !els.dropzone.hidden;
    if (!els.dropzone.hidden && !catalog.games.length && !catalog.loading) loadCatalog();
  });
  $('btn-catalog-refresh').addEventListener('click', loadCatalog);
  els.catalogSearch.addEventListener('input', () => {
    catalog.query = els.catalogSearch.value;
    renderCatalog();
  });
  els.fileGame.addEventListener('change', () => {
    openGameFile(els.fileGame.files[0]);
    els.fileGame.value = '';
  });

  let dragDepth = 0;
  const draggingFiles = (e) => e.dataTransfer &&
    Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (!draggingFiles(e)) return;
    dragDepth++;
    els.dragVeil.hidden = false;
  });
  window.addEventListener('dragleave', (e) => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; els.dragVeil.hidden = true; } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    els.dragVeil.hidden = true;
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) openGameFile(file);
  });

  els.btnRender.addEventListener('click', toggleRenderMode);
  els.btnAspect.addEventListener('click', toggleAspect);
  $('btn-full').addEventListener('click', toggleFullscreen);
  els.btnPause.addEventListener('click', togglePause);
  $('btn-touch').addEventListener('click', () => { els.touch.hidden = !els.touch.hidden; });
  $('btn-help').addEventListener('click', () => { els.panel.hidden = !els.panel.hidden; });
  $('btn-netplay').addEventListener('click', () => {
    // Dentro do jogo: cria a sala do jogo atual (aparece na aba
    // Netplay). Sem jogo SNES/NES: abre a lista de salas.
    if (state.gameName && ['snes', 'nes'].includes(state.system) &&
        els.dropzone.hidden) {
      els.panel.hidden = false;
      $('netplay-title').scrollIntoView({ block: 'start' });
      netplayUi.createRoom();
    } else {
      els.dropzone.hidden = false;
      catalog.selected = 'netplay';
      renderCatalog();
      netplayUi.openRooms();
    }
  });
  els.btnNetplayCreate.addEventListener('click', () => netplayUi.createRoom());
  els.btnNetplayConnect.addEventListener('click', () => netplayUi.connectByCode());
  $('btn-rooms-refresh').addEventListener('click', () => netplayUi.refreshRooms());
  els.roomsUrl.addEventListener('change', () => {
    els.netplayUrl.value = els.roomsUrl.value.trim();
    netplayUi.openRooms();
  });
  // Clicar em Netplay na coluna da biblioteca liga a lista ao vivo.
  els.consoleList.addEventListener('click', () => {
    if (catalog.selected === 'netplay') netplayUi.openRooms();
  });
  els.btnNetplayDisconnect.addEventListener('click', () => netplayUi.disconnect());
  $('btn-netplay-room').addEventListener('click', () => {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    els.netplayRoom.value = code;
  });
  els.netplayDelayMode.addEventListener('change', () => netplayUi.delayChanged());
  els.netplayDelay.addEventListener('change', () => netplayUi.delayChanged());
  try {
    els.netplayUrl.value = localStorage.getItem('netplay-url') ||
      (location.protocol === 'https:'
        ? 'wss://' + location.host + '/netplay'
        : 'ws://127.0.0.1:3000/netplay');
    els.netplayRoom.value = localStorage.getItem('netplay-room') || '';
    els.netplayName.value = localStorage.getItem('netplay-name') || '';
    els.netplayTurn.value = localStorage.getItem('netplay-turn') || '';
    if (els.netplayPlayers) {
      const savedPlayers = localStorage.getItem('netplay-players');
      if (['2', '3', '4'].includes(savedPlayers)) {
        els.netplayPlayers.value = savedPlayers;
      }
    }
    els.roomsUrl.value = els.netplayUrl.value;
  } catch (e) {
    els.netplayUrl.value = 'ws://127.0.0.1:3000/netplay';
  }
  $('btn-panel-close').addEventListener('click', () => { els.panel.hidden = true; });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'F9') { e.preventDefault(); toggleRenderMode(); return; }
    if (e.code === 'F10') { e.preventDefault(); toggleAspect(); return; }
    if (e.code === 'F11') { e.preventDefault(); toggleFullscreen(); return; }
    const bit = KEY_BITS[e.code];
    if (bit !== undefined) {
      if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
      inputState.kb |= (1 << bit);
    }
  });
  window.addEventListener('keyup', (e) => {
    const bit = KEY_BITS[e.code];
    if (bit !== undefined) inputState.kb &= ~(1 << bit);
  });
  window.addEventListener('blur', () => { inputState.kb = 0; inputState.touch = 0; });
  window.addEventListener('gamepadconnected', (e) =>
    setStatus('gamepad conectado: ' + e.gamepad.id));

  for (const btn of els.touch.querySelectorAll('button[data-bit]')) {
    const bit = Number(btn.dataset.bit);
    const on = (e) => {
      e.preventDefault();
      audio.unlock();
      try { btn.setPointerCapture(e.pointerId); } catch (err) { /* Safari antigo */ }
      inputState.touch |= (1 << bit); btn.classList.add('pressed');
    };
    const off = (e) => { e.preventDefault(); inputState.touch &= ~(1 << bit); btn.classList.remove('pressed'); };
    btn.addEventListener('pointerdown', on);
    btn.addEventListener('pointerup', off);
    btn.addEventListener('pointercancel', off);
    btn.addEventListener('pointerleave', off);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) {
    els.touch.hidden = false;
  }

  for (const row of document.querySelectorAll('.bios-row')) {
    const system = row.dataset.system;
    row.querySelector('.bios-pick').addEventListener('click', () => {
      state.biosPickSystem = system;
      els.fileBios.click();
    });
    row.querySelector('.bios-clear').addEventListener('click', async () => {
      await biosStore.clear(system);
      await refreshBiosRows();
      setStatus('BIOS de ' + system.toUpperCase() + ' removida do navegador');
    });
  }
  els.fileBios.addEventListener('change', async () => {
    const file = els.fileBios.files[0];
    els.fileBios.value = '';
    if (!file || !state.biosPickSystem) return;
    const system = state.biosPickSystem;
    const bytes = COMPAT ? await COMPAT.readBlobBytes(file)
      : new Uint8Array(await file.arrayBuffer());
    // mesma validação da BIOS do servidor: arquivo errado não salva
    if (window.BiosServer) {
      const verdict = BiosServer.validateBios(system, bytes);
      if (!verdict.ok) {
        setStatus('erro: "' + file.name + '" não foi salva — ' + verdict.reason +
          '. Esperado: ' + BiosServer.expectedDescription(system) + '.');
        return;
      }
    }
    await biosStore.set(system, file.name, bytes,
      { source: 'apontada', size: bytes.length });
    await refreshBiosRows();
    setStatus('BIOS de ' + system.toUpperCase() + ' salva: ' + file.name +
      ' (' + biosStore.backend.toUpperCase() + ') — vale já no próximo jogo aberto');
  });
}

/* ================================================================== */
/* Início                                                              */
/* ================================================================== */
async function init() {
  wireUi();
  renderCatalog();
  loadCatalog(); // biblioteca já aparece por padrão, lista do servidor
  await biosStore.init();
  await refreshBiosRows();

  if (workerHost.available()) {
    state.threadMode = 'worker';
    workerHost.init();
  } else {
    state.threadMode = 'single';
  }

  // Cadeia de apresentação: testa WebGPU -> WebGL2 -> WebGL1 ->
  // Canvas2D, mede o ms de cada suportado e escolhe o automático.
  const choice = await initPresenters();
  const summary = presentationSummary();
  console.log('[apresentação]', summary,
    '· automático:', choice ? choice.label + ' (' + choice.basis + ')' : 'nenhum');
  els.coreStatus.textContent = 'apresentação: ' + summary +
    ' · automático: ' + (choice ? choice.label : 'nenhum caminho') +
    ' · thread: ' +
    (state.threadMode === 'worker' ? 'worker + SharedArrayBuffer' : 'SINGLE-THREAD (sem COOP/COEP)') +
    ' · raster CPU wasm · ' + WASM_DETECT.label +
    (OLD_IOS ? ' · iOS antigo: teto de jogo ' + (MAX_GAME_BYTES / 1048576) + ' MB' : '');
  setStatus('apresentação automática: ' + (choice ? choice.label : 'nenhum caminho') +
    ' — ' + summary + ' · F9 alterna quando há mais de um caminho');
  requestAnimationFrame(mainLoop);
}

init();
