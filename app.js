/* Emuladores Zig — casca web, thread principal.
 *
 * Responsabilidades: UI (arrastar/clicar para abrir), entrada
 * (teclado/gamepad/toque), BIOS persistida (OPFS/IndexedDB), apresentação,
 * áudio (AudioWorklet, com fallback) e overlay de ms emu+render+apres=total.
 *   F8       = overlay: completo -> resumido (só ms) -> oculto
 *              (sem ms/status; aviso crítico e jogadores do
 *              netplay permanecem) — overlay-mode.js, botão igual.
 *
 * Dois eixos independentes (gpu-raster.js):
 *   F9       = raster: CPU wasm ⇄ GPU WebGPU compute (SNES/NES/Mega
 *              Drive/Galaga/Neo Geo/Capcom CPS1/Konami/UMK3/PS1/Saturn/PSP
 *              prontos, demais na fila (N64 próximo); padrão
 *              GPU onde existe). Ligado, o core não rasteriza na CPU:
 *              o estado por scanline vem do worker/SAB (ou direto, no
 *              single-thread) e o compute reconstrói cada pixel aqui.
 *              PS1 é exceção: primitivas gravadas variáveis vêm na
 *              fila ordenada do worker (ps1-raster.js, VRAM
 *              persistente na GPU; exige worker+SAB — single-thread
 *              declara CPU). PSP idem: quadro gravado do GE na
 *              fila ordenada (psp-raster.js, VRAM/pool/CLUT
 *              persistentes; desligar o F9 baixa a VRAM). Saturn: LineJob do VDP2 por linha +
 *              snapshots VRAM/CRAM/LUT/FB do VDP1 (estado ~1,1 MiB
 *              no SAB; single-thread declara CPU). Onde não
 *              existe, F9 declara e não mexe
 *              em nada.
 *   Shift+F9 = apresentação: automática -> Canvas2D -> WebGL1 ->
 *              WebGL2 -> WebGPU (só suportados; seletor ao lado dos
 *              botões faz o mesmo direto). A automática mede o ms de
 *              cada caminho numa bancada curta e escolhe pela regra
 *              de presenter-selection.js (capacidade + ms).
 * Raster GPU apresentando em WebGPU: sem readback. Apresentando em
 * WebGL/Canvas2D: readback GPU->CPU medido e declarado no overlay.
 * Netplay: raster GPU não liga (lockstep confere o fb da CPU).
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

/* Capacidades do aparelho + plano de fallback (capabilities.js,
   carregado antes): TV webOS tem Chromium congelado por geração
   (6=79, 22=87, 23=94, 24=108) — SIMD wasm/WebGPU/COI/AudioWorklet
   podem não existir ou pendurar. Detecta por capacidade, escolhe
   single-thread/base wasm/WebGL-Canvas2D/buffers quando preciso e
   NUNCA deixa "emu 0,00 ms" calado: etapa nomeada + watchdog +
   diagnóstico exportável (botão Diagnóstico). */
const CAPS = window.WebCaps ? window.WebCaps.probeBrowser(window) : null;
const PLAN = window.WebCaps && CAPS ? window.WebCaps.plan(CAPS) : {
  threadMode: 'single', threadReason: 'SINGLE-THREAD (capabilities.js ausente)',
  wasmOrder: ['emulator-base.wasm', 'emulator.wasm'],
  wasmLabel: 'wasm base', presenters: ['canvas2d'], audio: 'buffer',
  maxCanvasW: 1920, maxCanvasH: 1080, maxDpr: 1,
  benchMaxW: 1280, benchMaxH: 720, maxWholeGameBytes: 0, reasons: []
};
const withTimeout = window.WebCaps
  ? window.WebCaps.withTimeout
  : (p) => Promise.resolve(p);

/* Log de diagnóstico compartilhado com o watchdog inline do
   index.html (ele captura erro antes do app.js parsear/rodar). */
const diagLogLines = window.__emuDiagLog || (window.__emuDiagLog = []);
function diagLog(text) {
  const line = '[' + new Date().toISOString().slice(11, 19) + '] ' + text;
  diagLogLines.push(line);
  if (diagLogLines.length > 300) diagLogLines.splice(0, diagLogLines.length - 300);
  try { console.log('[diag]', text); } catch (e) { /* ok */ }
  try { refreshDiagPanel(); } catch (e) { /* painel ainda não montado */ }
}
/* Etapa atual do boot/abertura: o watchdog nomeia onde parou. */
const bootStage = { stage: 'boot', since: performance.now(), travadoAnnounced: '' };
/* Status do netplay espelhado no console c/ prefixo copiável
   [netplay] (pedido do Abner: copiar do console e mandar).
   Dedupe consecutivo; progresso de sync só em degraus de 10%. */
let lastNetplayConsoleLine = '';
function netplayConsole(stateName, text) {
  let line = '[netplay] ' + stateName + ': ' + text;
  const m = /\((\d+)%\)/.exec(text);
  if (stateName === 'handshake' && m) {
    line = line.replace(/\(\d+%\)/, '(' + Math.floor(+m[1] / 10) * 10 + '%)');
  }
  if (line === lastNetplayConsoleLine) return;
  lastNetplayConsoleLine = line;
  try { console.log(line); } catch (e) { /* ok */ }
  diagLog(line);
}
function setStage(stage) {
  if (bootStage.stage !== stage) diagLog('etapa: ' + stage);
  bootStage.stage = stage;
  bootStage.since = performance.now();
  bootStage.travadoAnnounced = '';
}
window.addEventListener('error', (e) => {
  diagLog('erro JS: ' + (e.message || e.type) +
    (e.filename ? ' @ ' + String(e.filename).split('/').pop() + ':' + e.lineno : ''));
});
window.addEventListener('unhandledrejection', (e) => {
  diagLog('promise rejeitada sem catch: ' +
    (e.reason && e.reason.message ? e.reason.message : String(e.reason)));
});
diagLog('boot: ' + (CAPS && CAPS.ua.webosLabel ? CAPS.ua.webosLabel + ' · ' : '') +
  'plano thread=' + PLAN.threadMode + ' wasm=' + PLAN.wasmOrder[0] +
  ' apresentação=' + (PLAN.presenters.join('>') || 'nenhuma') +
  ' áudio=' + PLAN.audio);
PLAN.reasons.forEach((r) => diagLog('fallback: ' + r));

/* GitHub Pages não deixa mandar COOP/COEP: o service worker coi.js
   adiciona os cabeçalhos e recarrega 1x p/ liberar SharedArrayBuffer.
   Sem service worker, sem isolamento (TV webOS) ou com timeout, segue
   o fallback single-thread declarado — nunca tela morta. O registro
   NÃO bloqueia o boot: quem decide o modo é o COI no init(). */
if ('serviceWorker' in navigator && !window.crossOriginIsolated) {
  let reloaded = false;
  try { reloaded = !!sessionStorage.getItem('coi-reloaded'); } catch (e) { /* privado */ }
  if (reloaded) {
    diagLog('service worker coi.js já recarregou 1x e segue SEM ' +
      'crossOriginIsolated neste aparelho: single-thread declarado');
  } else {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      try { sessionStorage.setItem('coi-reloaded', '1'); } catch (e) { /* privado */ }
      diagLog('service worker assumiu: recarregando 1x p/ COOP/COEP');
      location.reload();
    });
    withTimeout(navigator.serviceWorker.register('coi.js'), 6000,
      'registrar service worker coi.js').then((reg) => {
      diagLog('service worker coi.js registrado (ativo=' + !!reg.active +
        ', instalando=' + !!reg.installing + ', esperando=' + !!reg.waiting + ')');
      if (reg.active && navigator.serviceWorker.controller) {
        try { sessionStorage.setItem('coi-reloaded', '1'); } catch (e) { /* privado */ }
        location.reload();
      }
    }).catch((e) => {
      diagLog('service worker coi.js indisponível (' + e.message +
        '): single-thread declarado');
    });
  }
} else if (!window.crossOriginIsolated) {
  diagLog('sem service worker neste navegador: single-thread declarado');
}

/* Compatibilidade (compat.js, carregado antes): iPhone 7 Plus para
   no iOS 15 — sem SIMD wasm, sem DecompressionStream, OPFS sem
   createWritable. Detecção por capacidade, fallback automático. */
const COMPAT = window.WebCompat || null;
const WASM_DETECT = COMPAT ? COMPAT.detectWasm()
  : { simd: false, bulkMemory: false, variant: 'base', label: 'wasm base' };
const OLD_IOS = COMPAT ? COMPAT.isOldIos(navigator.userAgent) : false;
const MAX_GAME_BYTES = Math.max(
  COMPAT ? COMPAT.maxGameBytes(navigator.userAgent) : 0,
  PLAN.maxWholeGameBytes || 0);

/* ---------------- contrato SAB (cópia de worker.js) ---------------- */
const MAX_W = 1280, MAX_H = 720;
const FB_OFFSET = 4096;
const AUDIO_OFFSET = FB_OFFSET + MAX_W * MAX_H * 4;
const AUDIO_FRAMES = 32768;
/* Disco sob demanda: região Range depois do áudio (contrato
   com worker.js; cabeçalho [18..24] = estado/id/fileId/len/
   offset/bytes prontos). */
const RANGE_OFFSET = AUDIO_OFFSET + AUDIO_FRAMES * 2 * 4;
const RANGE_BYTES = 256 * 1024;
const SAB_BYTES = RANGE_OFFSET + RANGE_BYTES;

const SYSTEM_IDS = {
  nes: 1, snes: 2, megadrive: 3, ps1: 4, n64: 5, saturn: 6, psp: 7,
  neogeo: 8, capcom: 9, konami: 10, galaga: 11, umk3: 12, ps2: 13,
  nds: 14, gamecube: 15
};
const BIOS_SYSTEMS = ['ps1', 'neogeo', 'saturn', 'ps2'];
const EXT_SYSTEM = {
  nes: 'nes', smc: 'snes', sfc: 'snes', fig: 'snes',
  md: 'megadrive', gen: 'megadrive', smd: 'megadrive',
  n64: 'n64', z64: 'n64', v64: 'n64',
  nds: 'nds', gcm: 'gamecube', dol: 'gamecube'
  // Disco (.iso/.cue/.bin/.cso/.pbp/.elf/.prx/.zip) NÃO se
  // classifica por extensão nem pasta: PSP é pelo conteúdo
  // (disc-classify.js: ISO9660 PSP_GAME/UMD_DATA.BIN, magic
  // CISO/\0PBP/ELF); o resto ambíguo cai no seletor, ou ps1
  // declarado em Automático (core confere PS2/Saturn/PS1).
};

/* bits de botão (contrato com emu_set_input do core) */
const BIT = { up: 0, down: 1, left: 2, right: 3, a: 4, b: 5, x: 6, y: 7,
              l: 8, r: 9, start: 10, select: 11, l2: 12, r2: 13 };

const $ = (id) => document.getElementById(id);
const els = {
  stage: $('stage'), overlay: $('overlay'), dropzone: $('dropzone'),
  dragVeil: $('drag-veil'), status: $('status'), coreStatus: $('core-status'),
  statusbar: $('statusbar'), btnOverlay: $('btn-overlay'),
  criticalNotice: $('critical-notice'), overlayToast: $('overlay-toast'),
  canvasWebgpu: $('canvas-webgpu'), canvasWebgl2: $('canvas-webgl2'),
  canvasWebgl1: $('canvas-webgl1'), canvasCanvas2d: $('canvas-canvas2d'),
  fileGame: $('file-game'), fileBios: $('file-bios'), selSystem: $('sel-system'),
  btnRaster: $('btn-raster'), btnPresenter: $('btn-presenter'),
  selPresenter: $('sel-presenter'),
  btnAspect: $('btn-aspect'), btnPause: $('btn-pause'),
  btnNdsLayout: $('btn-nds-layout'),
  btnNdsSaveExport: $('btn-nds-save-export'),
  btnNdsSaveImport: $('btn-nds-save-import'),
  fileNdsSave: $('file-nds-save'),
  panel: $('panel'), touch: $('touch'),
  consoleList: $('console-list'), gamesGrid: $('games-grid'),
  gamesTitle: $('games-title'), gamesCount: $('games-count'),
  catalogStatus: $('catalog-status'), catalogSearch: $('catalog-search'),
  netplayUrl: $('netplay-url'), netplayRoom: $('netplay-room'),
  netplayDelayAuto: $('netplay-delay-auto'), netplayDelay: $('netplay-delay'),
  netplayStatus: $('netplay-status'), netplayStats: $('netplay-stats'),
  netplayName: $('netplay-name'), netplayTurn: $('netplay-turn'),
  netplayPlayers: $('netplay-players'),
  netplayTransport: $('netplay-transport'),
  netplayCameraIndex: $('netplay-camera-index'),
  netplayOverlay: $('netplay-overlay'),
  roomsUrl: $('rooms-url'), roomsList: $('rooms-list'),
  roomsStatus: $('rooms-status'), netplayPane: $('netplay-pane'),
  btnNetplayCreate: $('btn-netplay-create'),
  btnNetplayConnect: $('btn-netplay-connect'),
  btnNetplayDisconnect: $('btn-netplay-disconnect'),
  btnDiag: $('btn-diag'), diagPanel: $('diag-panel'),
  diagText: $('diag-text'), btnDiagCopy: $('btn-diag-copy'),
  btnDiagDownload: $('btn-diag-download'),
  btnDiagClose: $('btn-diag-close')
};

/* Raster GPU + eixos F9/Shift+F9 (gpu-raster.js, carregado antes).
   Se o arquivo faltar no pacote, a casca não quebra: raster fica
   CPU declarado e o Shift+F9 continua ciclando a apresentação. */
const GR = window.GpuRaster || (() => {
  const cycle = ['auto', 'canvas2d', 'webgl1', 'webgl2', 'webgpu'];
  const label = { auto: 'automática', canvas2d: 'Canvas2D',
    webgl1: 'WebGL1', webgl2: 'WebGL2', webgpu: 'WebGPU' };
  const reason = 'raster GPU indisponível: gpu-raster.js ausente no pacote';
  return {
    KIND: { none: 0, snes: 1, nes: 2, megadrive: 3, galaga: 4,
            neogeo: 5, capcom: 6, konami: 7, umk3: 8, ps1: 9,
            saturn: 10, psp: 12 },
    RASTER_READY: ['SNES', 'NES', 'Mega Drive', 'Galaga',
                   'Neo Geo', 'Capcom CPS1', 'Konami', 'UMK3', 'PS1'],
    RASTER_QUEUE: [],
    readyText: () => 'SNES/NES/Mega Drive/Galaga/Neo Geo/Capcom CPS1/Konami/UMK3/PS1',
    queueText: () => '',
    pendingReason: () => reason,
    coreRefusedReason: () => reason,
    supportsKind: () => false,
    stateBytes: () => 0,
    readStateFromWasm: () => null,
    packState: () => 0,
    unpackState: () => null,
    rasterAvailability: () => ({ available: false, reason }),
    initialAxes: () => ({ raster: 'cpu', presenter: 'auto',
      rasterAvailable: false, rasterReason: reason }),
    toggleRaster: (axes) => ({ axes, changed: false, notice: reason }),
    cyclePresenter: (axes, supported) => {
      const opts = cycle.filter((id) =>
        id === 'auto' || (supported || []).includes(id));
      const next = opts[(opts.indexOf(axes.presenter) + 1) % opts.length];
      return { axes: Object.assign({}, axes, { presenter: next }),
        changed: next !== axes.presenter,
        notice: 'apresentação: ' + label[next] + ' [Shift+F9]' };
    },
    rasterLabel: () => 'CPU wasm',
    presenterLabel: (axes, active) => axes.presenter === 'auto'
      ? 'automática' + (active ? ' (' + (label[active] || active) + ')' : '')
      : (label[axes.presenter] || axes.presenter),
    axesLabels: (axes, active) => ({
      rasterButton: 'F9 · raster CPU wasm (GPU indisponível)',
      presenterButton: 'Shift+F9 · apresentação ' +
        (axes.presenter === 'auto'
          ? 'automática' + (active ? ' (' + (label[active] || active) + ')' : '')
          : (label[axes.presenter] || axes.presenter))
    }),
    needsReadback: () => false,
    overlayText: (o) => 'raster CPU wasm · apresentação ' +
      (label[o.activePresenter] || o.activePresenter || '—') + '\n' +
      'emu ' + o.emuMs.toFixed(2).replace('.', ',') + ' + render ' +
      o.renderMs.toFixed(2).replace('.', ',') + ' + apres ' +
      o.apresMs.toFixed(2).replace('.', ',') + ' = ' +
      (o.emuMs + o.renderMs + o.apresMs).toFixed(2).replace('.', ',') + ' ms',
    GpuRaster: null
  };
})();
/* kind do raster GPU por sistema da casca (contrato gpu-raster.js) */
function rasterKindForSystem(system) {
  return system === 'snes' ? GR.KIND.snes
    : system === 'nes' ? GR.KIND.nes
    : system === 'megadrive' ? GR.KIND.megadrive
    : system === 'galaga' ? GR.KIND.galaga
    : system === 'neogeo' ? GR.KIND.neogeo
    : system === 'capcom' ? GR.KIND.capcom
    : system === 'konami' ? GR.KIND.konami
    : system === 'umk3' ? GR.KIND.umk3
    : system === 'ps1' ? GR.KIND.ps1
    : system === 'saturn' ? GR.KIND.saturn
    : system === 'psp' ? GR.KIND.psp : GR.KIND.none;
}
/* Raster GPU do PS1 (kind=9): módulo próprio ps1-raster.js
 * (VRAM persistente + primitivas gravadas, fila ordenada do
 * worker). Sem o arquivo, PS1 segue CPU wasm declarado. */
const PR = window.Ps1Raster || null;
let ps1Raster = null;        // instância Ps1Raster (device WebGPU)
let ps1RasterError = '';
let ps1Queue = [];           // quadros/trechos aguardando aplicar
let ps1LastFrame = null;     // último quadro da fila (seq/scan)
function ps1Ack(seq) {
  if (workerHost.header) {
    Atomics.store(workerHost.header, 15, seq | 0);
    Atomics.notify(workerHost.header, 15);
  }
}
/* Raster GPU do PSP (kind=12): módulo próprio psp-raster.js
 * (quadro gravado do GE + VRAM/pool/CLUT persistentes, fila
 * ordenada do worker). Sem o arquivo, PSP segue CPU wasm
 * declarado. Ack no header[26] (contrato em worker.js). */
const PSPR = window.PspRaster || null;
let pspRaster = null;
let pspRasterError = '';
let pspQueue = [];
let pspLastFrame = null;
function pspAck(seq) {
  if (workerHost.header) {
    Atomics.store(workerHost.header, 26, seq | 0);
    Atomics.notify(workerHost.header, 26);
  }
}

const state = {
  // Eixos independentes: axes.raster (F9) x axes.presenter
  // (Shift+F9; presentMode é o espelho dele p/ o resto da casca).
  axes: GR.initialAxes({ kind: 0, system: null, webgpu: false }),
  rasterPreference: null, // null = padrão (GPU onde existe); 'cpu'|'gpu' após F9
  rasterNote: '',         // recusa/força declarada (core, netplay, device)
  presentMode: 'auto',    // 'auto' | id fixado no Shift+F9/seletor
  activePresenterId: 'canvas2d', // caminho apresentando agora
  autoPresenterId: null,  // escolha automática (capacidade+ms)
  stretch: false,         // false=original (proporção), true=esticado — F10
  ndsLayout: 'vertical',  // layout das duas telas do NDS (botão; salvo)
  ndsBottomRect: null,    // retângulo desenhado da tela de baixo (px do palco CSS)
  paused: false,
  gameName: null,
  system: null,
  // Metadados do jogo de netplay aberto (SNES/NES/Mega Drive/N64/PS1/Saturn/NDS/PSP/arcade) (nome/sistema/
  // tamanho/SHA-256; bytes só em memória e só até 50 MiB, p/ o host
  // enviar temporário ao guest sem jogo). Nunca persistido.
  gameMeta: null,
  // Teto de jogadores do jogo/placa aberta (core, via worker
  // 'opened' ou single-thread); null = ainda não sabe/sem netplay.
  // O seletor usa min(teto do sistema, teto do jogo).
  netplayGameCap: null,
  coreKind: 'nenhum',     // 'wasm' | 'demo' | 'nenhum' | 'erro'
  threadMode: 'single',   // 'worker' | 'single'
  threadReason: PLAN.threadReason,
  framesPresented: 0,     // quadros apresentados do jogo atual (0 = sem quadro ainda)
  workerReady: false,
  audioMode: 'mudo',      // 'worklet-sab' | 'worklet-chunks' | 'buffer' | 'mudo'
  fbW: 0, fbH: 0,
  // Último quadro p/ repintar ao trocar eixo/F10 pausado:
  // {type:'fb', fb, w, h} ou {type:'gpu', gpuState, w, h} (cópia).
  lastFrame: null,
  emuMs: 0, renderMs: 0, apresMs: 0, apresKind: '',
  renderKind: '',        // 'CPU wasm' | 'GPU timestamp' | 'submit CPU'…
  readbackMs: null,      // só raster GPU fora do WebGPU (declarado)
  readbackSkipped: 0,    // apresentações puladas c/ readback ocupado
  frameToken: 0,         // invalida readback velho ao trocar de eixo
  // Pacing: fps do JOGO (quadros emulados/s medidos), taxa-alvo do
  // sistema (refresh_hz do core) e Hz do DISPLAY (rAF medido) são
  // três números diferentes — numa TV 120 Hz o jogo segue ~60,1.
  gameFps: 0, targetHz: 0, displayHz: 0, droppedFrames: 0,
  lastFrameSeq: -1,
  lastRafAt: 0,
  fpsWindowAt: 0, fpsWindowFrames: 0, emulatedTotal: 0,
  biosPickSystem: null,
  wasmFile: null,
  // Disco sob demanda (biblioteca PSP/PS1/Saturn/PS2): sessão
  // de leitores Range + contadores p/ overlay/status.
  discRange: null
};

/* Overlay F8 (overlay-mode.js, carregado antes): completo ->
   resumido (só ms) -> oculto (sem ms/status). Aviso crítico e
   jogadores do netplay permanecem em todos os modos. Se o
   arquivo faltar no pacote, a casca não quebra: overlay completo
   fixo declarado pelo botão, em vez de tela morta. */
const OM = window.OverlayMode || {
  normalize: () => 'completo',
  nextMode: () => 'completo',
  buttonLabel: () => 'F8 · Overlay completo (overlay-mode.js ausente)',
  visibility: () => ({ overlayMs: true, summaryOnly: false,
    statusbar: true, critical: true, netplayPlayers: true }),
  load: () => 'completo',
  save: () => false,
  summaryText: () => '',
  isCriticalStatus: () => false
};
let overlayMode = OM.load(); // preferência salva (localStorage)
let criticalNoticeText = ''; // último aviso crítico (banner no oculto)
let overlayToastTimer = 0;

function refreshCriticalNotice() {
  if (!els.criticalNotice) return;
  /* No completo/resumido o crítico já está na barra de status;
     no oculto a barra some, então ele aparece no banner. */
  const show = overlayMode === 'oculto' && !!criticalNoticeText;
  els.criticalNotice.hidden = !show;
  els.criticalNotice.textContent = show ? criticalNoticeText : '';
}

function applyOverlayMode() {
  const v = OM.visibility(overlayMode);
  els.overlay.hidden = !v.overlayMs;
  if (els.statusbar) els.statusbar.hidden = !v.statusbar;
  if (els.btnOverlay) {
    els.btnOverlay.textContent = OM.buttonLabel(overlayMode);
    els.btnOverlay.dataset.mode = overlayMode;
  }
  refreshCriticalNotice();
  overlayAt = 0; // redesenha já no próximo quadro (sem esperar 250 ms)
  /* netplayOverlay NÃO é tocado aqui: jogadores/latência ficam
     visíveis em completo, resumido e oculto. */
}

function cycleOverlayMode() {
  overlayMode = OM.nextMode(overlayMode);
  OM.save(overlayMode); // persiste p/ próxima visita
  applyOverlayMode();
  /* Confirmação rápida sobre o jogo (em tela cheia a barra de
     botões some); é só o eco da tecla e some sozinha — não é
     status nem apaga aviso crítico. */
  if (els.overlayToast) {
    els.overlayToast.textContent =
      'Overlay: ' + overlayMode + ' [F8]';
    els.overlayToast.hidden = false;
    clearTimeout(overlayToastTimer);
    overlayToastTimer = setTimeout(() => {
      els.overlayToast.hidden = true;
    }, 1200);
  }
}

/* critical=true força aviso crítico; sem o 2º argumento, a
   classificação é pelo texto (overlay-mode.js). Status novo de
   rotina substitui o crítico anterior (ex.: 'rodando:' depois de
   um erro de abertura limpa o banner). */
function setStatus(text, critical) {
  els.status.textContent = text;
  const isCritical = critical === true ||
    (critical !== false && OM.isCriticalStatus(text));
  criticalNoticeText = isCritical ? String(text) : '';
  refreshCriticalNotice();
}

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
      let deadline = null, frames = 0, dropped = 0, preserve = false;
      const period = () => 1000 / rate;
      return {
        rateHz: () => rate, periodMs: period,
        totalFrames: () => frames, totalDropped: () => dropped,
        setPreserveDebt: (on) => { preserve = !!on; },
        setRate: (hz) => { if (valid(hz)) rate = hz; return rate; },
        reset: (clear) => { deadline = null; if (clear) { frames = 0; dropped = 0; } },
        nextInMs: (now) => deadline === null ? 0 : Math.max(0, deadline - now),
        advance: (now) => {
          const p = period();
          if (deadline === null) { deadline = now + p; frames++; return { frames: 1, droppedNow: 0, nextInMs: p }; }
          if (now < deadline) return { frames: 0, droppedNow: 0, nextInMs: deadline - now };
          const due = Math.floor((now - deadline) / p) + 1;
          if (due > 3 && preserve) {
            frames += 3; deadline += 3 * p;
            return { frames: 3, droppedNow: 0, nextInMs: 0 };
          }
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
/* Save NDS persistente (nds-save.js): OPFS/IndexedDB, chave          */
/* codigo+titulo+sha256 da ROM, tamanho exato do chip que o core      */
/* expõe (saveSlice variável — nunca assumir 256 KiB). O save         */
/* guardado vai ao core ANTES do emu_open (emu_set_pending_save;      */
/* core normaliza + loadSave + reset antes do 1o quadro). Dirty do    */
/* core (~300 quadros) agenda gravação com debounce; pausar,          */
/* esconder a aba, trocar de jogo e exportar forçam. Jogo             */
/* temporário de netplay e disco sob demanda não persistem.           */
/* ================================================================== */
const NS = window.NdsSave || null;
const ndsSaveStore = NS ? NS.createStore() : null;
let ndsSaveSession = null;
const ndsSavePending = new Map();
let ndsSaveSeq = 0;
function ndsSaveRequest(type, fields, transfer) {
  return new Promise((resolve, reject) => {
    if (!workerHost.worker) { reject(new Error('worker indisponível')); return; }
    const id = ++ndsSaveSeq;
    ndsSavePending.set(id, { resolve, reject });
    workerHost.worker.postMessage(Object.assign({ type, id }, fields || {}),
      transfer || []);
    setTimeout(() => {
      if (ndsSavePending.delete(id))
        reject(new Error('worker não respondeu (' + type + ')'));
    }, 15000);
  });
}
function ndsSaveHashKey(snap) { return snap.hashHi + ':' + snap.hashLo; }
async function prepareNdsSave(gameBuffer, system, opts) {
  // NDS (.sav) e GameCube (memcard .raw 2 MiB): mesma store.
  // GameCube local chaveia por codigo+titulo+hash do cabecalho
  // (nunca o disco inteiro); biblioteca sob demanda, pelo
  // caminho+tamanho do catalogo (opts.saveId).
  if (!NS || !ndsSaveStore || opts.temporary ||
      (system !== 'nds' && system !== 'gamecube') ||
      (opts.disc && system !== 'gamecube')) return null;
  const view = new Uint8Array(gameBuffer || new ArrayBuffer(0));
  let key, exportName, maxBytes = NS.MAX_SAVE_BYTES;
  if (system === 'gamecube') {
    maxBytes = 16 * 1024 * 1024; // card maior migra no core
    const code = view.length >= 6
      ? String.fromCharCode(...view.subarray(0, 6)) : '';
    const title = view.length > 0x20
      ? String.fromCharCode(...view.subarray(0x20, 0x60))
          .replace(/[\s\x00]+$/, '') : '';
    const idBytes = opts.saveId
      ? new TextEncoder().encode(opts.saveId)
      : view.subarray(0, Math.min(view.length, 0x440));
    const sha256 = await NS.sha256Hex(idBytes);
    key = 'gamecube-' + NS.sanitizeComponent(code || 'gc') + '-' +
      NS.sanitizeComponent(title || opts.saveId || 'jogo') + '-' +
      sha256.slice(0, 16) + '.memcard.raw';
    exportName = NS.sanitizeComponent(title || code || 'gamecube') +
      '.memcard.raw';
  } else {
    const sha256 = opts.sha256 || await NS.sha256Hex(view);
    key = NS.saveKey(view, sha256);
    exportName = NS.exportName(view);
  }
  const rec = await ndsSaveStore.get(key);
  const storedBytes = rec && rec.bytes ? rec.bytes : null;
  const blocked = !!(storedBytes && storedBytes.length > maxBytes);
  const session = {
    key, exportName, blocked, system,
    storedBytes, backupPromise: null, lastHash: null,
    persistChain: Promise.resolve(), retryTimer: null,
    dirtyPosted: false, saveInfo: null, debouncer: null
  };
  session.debouncer = NS.createDebouncer({
    onFlush: () => { persistNdsSave('debounce'); }
  });
  if (blocked) {
    diagLog('save guardado grande demais (' + storedBytes.length +
      ' bytes): não carregado e não será sobrescrito nesta sessão; ' +
      'importe um .sav válido p/ substituir (com backup)');
  }
  return { session, saveBytes: blocked ? null : storedBytes };
}
function activateNdsSaveSession(session, saveInfo) {
  if (ndsSaveSession && ndsSaveSession !== session) {
    ndsSaveSession.debouncer.cancel();
    if (ndsSaveSession.retryTimer)
      clearTimeout(ndsSaveSession.retryTimer);
  }
  ndsSaveSession = session || null;
  updateNdsLayoutBtn();
  if (!session) return;
  session.saveInfo = saveInfo || null;
  if (!saveInfo) {
    session.blocked = true;
    diagLog('save NDS: core sem exports de save (wasm antigo ou ' +
      'demonstração) — persistência indisponível nesta sessão, ' +
      'sem fingir que gravou');
    setStatus('aviso: save NDS não persiste com este core ' +
      '(wasm antigo/demonstração)', true);
    return;
  }
  if (session.storedBytes && session.storedBytes.length &&
      !saveInfo.loaded) {
    session.blocked = true;
    diagLog('save NDS guardado não foi carregado pelo core: ' +
      'gravação bloqueada p/ não sobrescrever o guardado');
    setStatus('aviso: save NDS guardado não carregou — não será ' +
      'sobrescrito; exporte/importe p/ resolver', true);
  }
  if (saveInfo.extra && session.storedBytes) {
    const original = session.storedBytes;
    session.storedBytes = null;
    session.backupPromise = ndsSaveStore.backup(session.key, original)
      .then((bakKey) => diagLog('save NDS: cauda com dado além do ' +
        'chip (' + saveInfo.sourceLen + ' -> ' + saveInfo.len +
        ' bytes); original preservado em ' + bakKey))
      .catch((e) => {
        session.blocked = true;
        diagLog('save NDS: backup da cauda falhou: ' + e.message +
          ' — gravação bloqueada p/ não encolher o original');
        setStatus('aviso: backup do save NDS falhou — gravação ' +
          'bloqueada p/ não perder a cauda; exporte/importe', true);
      });
  }
  session.storedBytes = null;
  diagLog('save NDS: ' + (saveInfo.loaded
      ? 'carregado (' + saveInfo.sourceLen + ' bytes guardados)'
      : 'novo') + ' · chip ' + saveInfo.len + ' bytes · chave ' +
    session.key + ' · store ' +
    (ndsSaveStore.backend || 'idb').toUpperCase());
}
async function readCurrentNdsSave() {
  if (state.threadMode === 'worker') {
    const snap = await ndsSaveRequest('nds-save-read');
    return { bytes: new Uint8Array(snap.bytes), hashLo: snap.hashLo,
             hashHi: snap.hashHi, len: snap.len };
  }
  if (!singleHost.core || !singleHost.core.readSave)
    throw new Error('core single-thread sem leitura de save');
  const snap = singleHost.core.readSave();
  if (!snap) throw new Error('sem save NDS no core');
  return snap;
}
function markNdsSaveSaved(snap) {
  if (state.threadMode === 'worker' && workerHost.worker) {
    workerHost.worker.postMessage({ type: 'nds-save-saved',
      hashLo: snap.hashLo, hashHi: snap.hashHi });
  } else if (singleHost.core && singleHost.core.markSaveSaved) {
    singleHost.core.markSaveSaved(snap.hashLo, snap.hashHi);
  }
}
function persistNdsSave(reason) {
  const session = ndsSaveSession;
  if (!session || session.blocked || !ndsSaveStore)
    return Promise.resolve(false);
  session.persistChain = session.persistChain.then(async () => {
    if (ndsSaveSession !== session) return false;
    try {
      if (session.backupPromise) await session.backupPromise;
      const snap = await readCurrentNdsSave();
      const hash = ndsSaveHashKey(snap);
      if (hash !== session.lastHash) {
        await ndsSaveStore.set(session.key, snap.bytes, {
          name: session.exportName, size: snap.bytes.length,
          savedAt: Date.now(), reason: reason || ''
        });
        session.lastHash = hash;
        diagLog('save NDS gravado (' + snap.bytes.length +
          ' bytes, ' + (reason || 'auto') + ', ' +
          (ndsSaveStore.backend || 'idb').toUpperCase() + ')');
      }
      markNdsSaveSaved(snap);
      session.dirtyPosted = false;
      if (session.retryTimer) {
        clearTimeout(session.retryTimer);
        session.retryTimer = null;
      }
      return true;
    } catch (e) {
      diagLog('save NDS não gravou (' + (reason || 'auto') + '): ' +
        e.message + ' — nova tentativa em 15 s e ao pausar/esconder');
      setStatus('aviso: save NDS não gravou (' + e.message +
        ') — tentando de novo; exporte o .sav p/ garantir', true);
      session.dirtyPosted = false;
      if (!session.retryTimer) {
        session.retryTimer = setTimeout(() => {
          session.retryTimer = null;
          if (ndsSaveSession === session) persistNdsSave('retry');
        }, 15000);
      }
      return false;
    }
  });
  return session.persistChain;
}
function flushNdsSaveNow(reason) {
  const session = ndsSaveSession;
  if (!session) return Promise.resolve(false);
  session.debouncer.cancel();
  return persistNdsSave(reason || 'flush');
}
function noteNdsSaveDirty() {
  const session = ndsSaveSession;
  if (!session || session.blocked || session.dirtyPosted) return;
  session.dirtyPosted = true;
  session.debouncer.schedule();
}
async function exportNdsSave() {
  if (!isNdsGame() || !ndsSaveSession) {
    setStatus('exportar save: abra um jogo NDS primeiro', true);
    return;
  }
  try {
    await flushNdsSaveNow('exportar');
    const snap = await readCurrentNdsSave();
    const blob = new Blob([snap.bytes],
      { type: 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = ndsSaveSession.exportName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    setStatus('save NDS exportado: ' + ndsSaveSession.exportName +
      ' (' + snap.bytes.length + ' bytes)');
  } catch (e) {
    diagLog('exportar save NDS falhou: ' + e.message);
    setStatus('erro ao exportar save NDS: ' + e.message, true);
  }
}
async function importNdsSaveFile(file) {
  if (!file) return;
  const session = ndsSaveSession;
  if (!isNdsGame() || !session || !NS) {
    setStatus('importar save: abra um jogo NDS primeiro', true);
    return;
  }
  try {
    const bytes = COMPAT ? await COMPAT.readBlobBytes(file)
      : new Uint8Array(await file.arrayBuffer());
    const verdict = NS.validateImport(bytes);
    if (!verdict.ok) throw new Error(verdict.reason);
    session.debouncer.cancel();
    await session.persistChain; // import não corre com gravação velha
    /* Backup do guardado atual antes de substituir (import é
       explícito, mas não destrói o anterior sem cópia). */
    const rec = await ndsSaveStore.get(session.key);
    if (rec && rec.bytes && rec.bytes.length) {
      const bakKey = session.key + '.bak-import-' + Date.now();
      await ndsSaveStore.set(bakKey, rec.bytes,
        { backupOf: session.key, importedFile: file.name });
      diagLog('save NDS: anterior preservado em ' + bakKey);
    }
    let snap;
    if (state.threadMode === 'worker') {
      const copy = bytes.slice();
      const reply = await ndsSaveRequest('nds-save-import',
        { bytes: copy.buffer }, [copy.buffer]);
      snap = { bytes: new Uint8Array(reply.bytes),
               hashLo: reply.hashLo, hashHi: reply.hashHi,
               saveInfo: reply.saveInfo };
    } else {
      if (!singleHost.core || !singleHost.core.importSave)
        throw new Error('core single-thread sem import de save');
      snap = singleHost.core.importSave(bytes);
    }
    session.blocked = false;
    session.saveInfo = snap.saveInfo || session.saveInfo;
    await ndsSaveStore.set(session.key, snap.bytes, {
      name: session.exportName, size: snap.bytes.length,
      savedAt: Date.now(), reason: 'import:' + file.name
    });
    session.lastHash = ndsSaveHashKey(snap);
    session.dirtyPosted = false;
    markNdsSaveSaved(snap);
    diagLog('save NDS importado de ' + file.name + ' (' +
      bytes.length + ' -> ' + snap.bytes.length +
      ' bytes do chip); jogo reiniciou com ele');
    setStatus('save NDS importado (' + snap.bytes.length +
      ' bytes) — jogo reiniciou com ele');
  } catch (e) {
    diagLog('importar save NDS falhou: ' + e.message);
    setStatus('erro ao importar save NDS: ' + e.message, true);
  }
}

/* ================================================================== */
/* Entrada: teclado + gamepad + toque -> bitmask P1 (+ eixos)         */
/* ================================================================== */
const inputState = { kb: 0, touch: 0, pad: 0, ax: 0, ay: 0, rx: 0, ry: 0 };
/* NDS: layout das duas telas + stylus (nds-layout.js). Se o
   arquivo faltar, fb empilhado apresenta como um quadro só e
   o stylus fica declarado indisponível (sem fingir). */
const NL = window.NdsLayout || null;
const stylus = { down: false, x: 0, y: 0, pointerId: null };
function releaseStylus() {
  stylus.down = false;
  stylus.pointerId = null;
}
try {
  const savedLayout = localStorage.getItem('emu-zig-nds-layout');
  if (NL && savedLayout) state.ndsLayout = NL.normalizeLayout(savedLayout);
} catch (e) { /* sem storage: vertical */ }
function isNdsGame() { return state.system === 'nds'; }
/* Retângulos das telas no destino (px do canvas): desconta a
   faixa dos controles touch p/ não cobrirem a tela de baixo. */
function ndsLayoutRects(dst) {
  if (!NL) return null;
  const stageH = els.stage.clientHeight || dst.h;
  const reserveCss = els.touch.hidden ? 0
    : Math.min(stageH * 0.28, 210);
  const reserve = Math.round(reserveCss * dst.h / Math.max(1, stageH));
  const gap = Math.max(4, Math.round(8 * dst.h / Math.max(1, stageH)));
  return NL.computeLayout(dst.w, dst.h - reserve, state.ndsLayout, gap);
}
function updateNdsLayoutBtn() {
  const show = isNdsGame();
  if (els.btnNdsLayout) {
    els.btnNdsLayout.hidden = !show;
    els.btnNdsLayout.textContent = 'NDS · ' + state.ndsLayout;
  }
  if (els.btnNdsSaveExport) els.btnNdsSaveExport.hidden = !show;
  if (els.btnNdsSaveImport) els.btnNdsSaveImport.hidden = !show;
}
function cycleNdsLayout() {
  if (!NL) { setStatus('layout NDS indisponível: nds-layout.js ausente'); return; }
  const i = NL.LAYOUTS.indexOf(state.ndsLayout);
  state.ndsLayout = NL.LAYOUTS[(i + 1) % NL.LAYOUTS.length];
  try { localStorage.setItem('emu-zig-nds-layout', state.ndsLayout); }
  catch (e) { /* sem storage */ }
  updateNdsLayoutBtn();
  repaintLastFrame();
  setStatus('NDS layout: ' + state.ndsLayout +
    ' (tela de baixo = touch/stylus)');
}
const KEY_BITS = {
  ArrowUp: BIT.up, ArrowDown: BIT.down, ArrowLeft: BIT.left, ArrowRight: BIT.right,
  KeyX: BIT.a, KeyZ: BIT.b, KeyS: BIT.x, KeyA: BIT.y,
  KeyQ: BIT.l, KeyW: BIT.r, Enter: BIT.start,
  ShiftLeft: BIT.select, ShiftRight: BIT.select
};
/* Arcades (Neo Geo/Capcom/Konami/Galaga/UMK3): A e X do P1
   invertidos (pedido do Abner, 2026-12-26) — tecla A faz o que
   a tecla X fazia e vice-versa; no gamepad, botão A e botão X
   trocam entre si. Consoles ficam como estão e o toque
   rotulado A/X não muda. A troca do teclado é aplicada na
   leitura (currentButtons), não no keydown: trocar de jogo com
   a tecla segurada não deixa bit preso. */
const ARCADE_SYSTEMS = ['neogeo', 'capcom', 'konami', 'galaga', 'umk3'];
function isArcadeSystem(system) { return ARCADE_SYSTEMS.includes(system); }
function swapMaskBits(mask, bit1, bit2) {
  const b1 = (mask >> bit1) & 1, b2 = (mask >> bit2) & 1;
  if (b1 === b2) return mask;
  return mask ^ ((1 << bit1) | (1 << bit2));
}

function pollGamepad() {
  inputState.pad = 0;
  inputState.rx = 0; inputState.ry = 0;
  let pads = [];
  try { pads = navigator.getGamepads ? navigator.getGamepads() : []; }
  catch (e) { pads = []; }
  for (const pad of pads) {
    if (!pad || !pad.connected) continue;
    // mapeamento padrão: 0=baixo(B) 1=direita(A) 2=esquerda(Y) 3=topo(X)
    // Nos arcades os botões A/X do gamepad trocam entre si.
    const arcade = isArcadeSystem(state.system);
    const map = [[0, BIT.b], [1, arcade ? BIT.x : BIT.a], [2, BIT.y],
                 [3, arcade ? BIT.a : BIT.x],
                 [4, BIT.l], [5, BIT.r], [6, BIT.l2], [7, BIT.r2],
                 [8, BIT.select], [9, BIT.start],
                 [12, BIT.up], [13, BIT.down], [14, BIT.left], [15, BIT.right]];
    for (const [idx, bit] of map) {
      if (pad.buttons[idx] && pad.buttons[idx].pressed) inputState.pad |= (1 << bit);
    }
    const ax = pad.axes[0] || 0, ay = pad.axes[1] || 0;
    inputState.ax = Math.abs(ax) > 0.18 ? ax : 0;
    inputState.ay = Math.abs(ay) > 0.18 ? ay : 0;
    // Stick direito: C-stick do GameCube / analogico direito PS2.
    const rx = pad.axes[2] || 0, ry = pad.axes[3] || 0;
    inputState.rx = Math.abs(rx) > 0.18 ? rx : 0;
    inputState.ry = Math.abs(ry) > 0.18 ? ry : 0;
    if (inputState.ax < -0.5) inputState.pad |= (1 << BIT.left);
    if (inputState.ax > 0.5) inputState.pad |= (1 << BIT.right);
    if (inputState.ay < -0.5) inputState.pad |= (1 << BIT.up);
    if (inputState.ay > 0.5) inputState.pad |= (1 << BIT.down);
    break; // P1 = primeiro gamepad conectado
  }
}
function currentButtons() {
  // Tecla X alimenta BIT.a e tecla A alimenta BIT.y no genérico;
  // nos arcades trocar esses dois bits do teclado inverte A/X.
  const kb = isArcadeSystem(state.system)
    ? swapMaskBits(inputState.kb, BIT.a, BIT.y) : inputState.kb;
  return kb | inputState.touch | inputState.pad;
}

/* ================================================================== */
/* Apresentação em cadeia: WebGPU -> WebGL2 -> WebGL1 -> Canvas2D.    */
/*                                                                    */
/* Apresentar fb CPU (raster CPU wasm, ou readback do raster GPU):    */
/* upload RGBA8888 + escala nearest p/ o retângulo de destino         */
/* (original com letterbox ou esticado, PS.viewportRect). Raster GPU  */
/* apresentando em WebGPU não passa por aqui: o GpuRaster rasteriza e  */
/* escala no mesmo device, sem readback (presentGpuFrame). Um canvas  */
/* por caminho, porque um canvas só aceita um tipo de contexto.       */
/*                                                                    */
/* Contrato de cada apresentador:                                     */
/*   init()        cria contexto/shaders ou lança erro em pt-BR       */
/*   present(fb,w,h,stretch,dst?) -> {ms, kind}                       */
/*                   ms = o que dá p/ medir sem sincronizar (ver kind)*/
/*   syncForBench() espera o trabalho terminar (só na bancada)        */
/* ================================================================== */
function presentationDstSize() {
  /* Teto por aparelho (capabilities.js): TV webOS 4K apresenta em
     no máximo 1920x1080 dpr 1 (a TV faz o upscale final); escalar
     Canvas2D/WebGL p/ 3840x2160 no Chromium da TV comia o quadro. */
  const dpr = Math.min(window.devicePixelRatio || 1, PLAN.maxDpr || 2);
  return {
    w: Math.max(1, Math.min(PLAN.maxCanvasW || 3840,
      Math.round(els.stage.clientWidth * dpr))),
    h: Math.max(1, Math.min(PLAN.maxCanvasH || 2160,
      Math.round(els.stage.clientHeight * dpr)))
  };
}

/* ---------------- WebGPU: compute escala nearest ------------------ */
/* Upload p/ storage buffer -> compute shader escala nearest p/        */
/* textura -> blit por textureLoad (texel exato, sem sampler).         */
const WGSL = /* wgsl */`
struct Params {
  srcW: u32, srcH: u32, dstW: u32, dstH: u32,
  rectX: u32, rectY: u32, rectW: u32, rectH: u32,
  // NDS: segundo retangulo (tela de baixo) + recortes da fonte.
  // rect2W=0 = um retangulo so (sistemas comuns).
  rect2X: u32, rect2Y: u32, rect2W: u32, rect2H: u32,
  srcX: u32, srcY: u32, src2X: u32, src2Y: u32,
};
@group(0) @binding(0) var<storage, read> fb: array<u32>;
@group(0) @binding(1) var outTex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> params: Params;

@compute @workgroup_size(8, 8)
fn csMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.dstW || y >= params.dstH) { return; }
  var rx = params.rectX; var ry = params.rectY;
  var rw = params.rectW; var rh = params.rectH;
  var ox = params.srcX; var oy = params.srcY;
  var sw = params.srcW; var sh = params.srcH;
  if (params.rect2W > 0u) {
    // NDS: cada metade do fb empilhado (256x192) no seu retangulo
    sw = 256u; sh = 192u;
    if (x >= params.rect2X && y >= params.rect2Y &&
        x < params.rect2X + params.rect2W &&
        y < params.rect2Y + params.rect2H) {
      rx = params.rect2X; ry = params.rect2Y;
      rw = params.rect2W; rh = params.rect2H;
      ox = params.src2X; oy = params.src2Y;
    }
  }
  if (x < rx || y < ry || x >= rx + rw || y >= ry + rh) {
    textureStore(outTex, vec2<i32>(i32(x), i32(y)), vec4<f32>(0.0, 0.0, 0.0, 1.0));
    return;
  }
  // nearest de verdade: divisão inteira (floor), sem filtrar
  let sx = ox + ((x - rx) * sw) / rw;
  let sy = oy + ((y - ry) * sh) / rh;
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
      size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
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
  present(fbBytes, w, h, stretch, dstOverride, ndsRects) {
    if (this.lost) throw new Error('dispositivo WebGPU perdido');
    const t0 = performance.now();
    const dst = dstOverride || presentationDstSize();
    if (this.canvas.width !== dst.w || this.canvas.height !== dst.h) {
      this.canvas.width = dst.w;
      this.canvas.height = dst.h;
    }
    const rect = ndsRects ? ndsRects.top
      : PS.viewportRect(w, h, dst.w, dst.h, stretch);
    this.ensureOutTexture(dst.w, dst.h);
    this.device.queue.writeBuffer(this.fbBuffer, 0, fbBytes, 0, w * h * 4);
    this.device.queue.writeBuffer(this.uniformBuffer, 0,
      new Uint32Array([w, h, dst.w, dst.h, rect.x, rect.y, rect.w, rect.h,
        ndsRects ? ndsRects.bottom.x : 0, ndsRects ? ndsRects.bottom.y : 0,
        ndsRects ? ndsRects.bottom.w : 0, ndsRects ? ndsRects.bottom.h : 0,
        0, 0, 0, ndsRects ? 192 : 0]));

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
uniform ivec4 uSrcRect; // recorte da fonte (NDS: metade do fb)
out vec4 outColor;
void main() {
  ivec2 p = ivec2(int(gl_FragCoord.x), uDst.y - 1 - int(gl_FragCoord.y));
  if (p.x < uRect.x || p.y < uRect.y ||
      p.x >= uRect.x + uRect.z || p.y >= uRect.y + uRect.w) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  ivec2 q = p - uRect.xy;
  ivec2 s = uSrcRect.xy + ivec2((q.x * uSrcRect.z) / uRect.z,
                                 (q.y * uSrcRect.w) / uRect.w);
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
uniform vec4 uSrcRect; // recorte da fonte (NDS: metade do fb)
void main() {
  vec2 p = vec2(floor(gl_FragCoord.x), uDst.y - 1.0 - floor(gl_FragCoord.y));
  if (p.x < uRect.x || p.y < uRect.y ||
      p.x >= uRect.x + uRect.z || p.y >= uRect.y + uRect.w) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec2 q = p - uRect.xy;
  vec2 s = uSrcRect.xy + min(floor(q * uSrcRect.zw / uRect.zw),
                             uSrcRect.zw - 1.0);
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
        rect: gl.getUniformLocation(program, 'uRect'),
        srcRect: gl.getUniformLocation(program, 'uSrcRect')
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
    present(fbBytes, w, h, stretch, dstOverride, ndsRects) {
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
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      // Um draw comum, ou dois recortes (NDS: metades do fb).
      const draws = ndsRects
        ? [{ rect: ndsRects.top, src: [0, 0, 256, 192] },
           { rect: ndsRects.bottom, src: [0, 192, 256, 192] }]
        : [{ rect: PS.viewportRect(w, h, dst.w, dst.h, stretch),
             src: [0, 0, w, h] }];
      for (const d of draws) {
        if (version === 2) {
          gl.uniform2i(this.uniforms.src, w, h);
          gl.uniform2i(this.uniforms.dst, dst.w, dst.h);
          gl.uniform4i(this.uniforms.rect, d.rect.x, d.rect.y,
            d.rect.w, d.rect.h);
          if (this.uniforms.srcRect) gl.uniform4i(
            this.uniforms.srcRect, d.src[0], d.src[1], d.src[2], d.src[3]);
        } else {
          gl.uniform2f(this.uniforms.src, w, h);
          gl.uniform2f(this.uniforms.dst, dst.w, dst.h);
          gl.uniform4f(this.uniforms.rect, d.rect.x, d.rect.y,
            d.rect.w, d.rect.h);
          if (this.uniforms.srcRect) gl.uniform4f(
            this.uniforms.srcRect, d.src[0], d.src[1], d.src[2], d.src[3]);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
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
  present(fbBytes, w, h, stretch, dstOverride, ndsRects) {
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
    if (ndsRects) {
      for (const [half, r] of [[0, ndsRects.top], [1, ndsRects.bottom]]) {
        ctx.drawImage(this.off, 0, half * 192, 256, 192,
          r.x, r.y, r.w, r.h);
      }
    } else {
      const rect = PS.viewportRect(w, h, dst.w, dst.h, stretch);
      ctx.drawImage(this.off, rect.x, rect.y, rect.w, rect.h);
    }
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

/* ================================================================== */
/* Eixos F9 (raster) x Shift+F9 (apresentação)                         */
/* ================================================================== */
/* Instância do raster GPU sobre o MESMO device/canvas do
   apresentador WebGPU (criada em initPresenters). null = sem
   WebGPU ou shader recusado: raster CPU declarado. */
let gpuRaster = null;
let gpuRasterError = '';
function webgpuRasterAvailable(system) {
  const inst = system === 'ps1' ? ps1Raster
    : system === 'psp' ? pspRaster : gpuRaster;
  return !!(inst && !inst.lost &&
    presenters.webgpu && presenters.webgpu.ok);
}
/* Motivo real de não haver raster GPU por falta de WebGPU —
 * distinto de sistema pendente e de recusa do core. Apresentação
 * automática em WebGL2 NÃO entra aqui: com device WebGPU de pé o
 * raster GPU liga e apresenta em WebGL2 com readback declarado;
 * só a ausência do device/contexto bloqueia. */
function webgpuRasterReason(system) {
  if (webgpuRasterAvailable(system)) return '';
  if (system === 'ps1' && !PR)
    return 'ps1-raster.js ausente no pacote (raster do PS1)';
  if (system === 'ps1' && ps1RasterError)
    return 'WebGPU presente, mas o raster GPU do PS1 falhou ' +
      'ao criar (' + ps1RasterError + ')';
  if (system === 'psp' && !PSPR)
    return 'psp-raster.js ausente no pacote (raster do PSP)';
  if (system === 'psp' && pspRasterError)
    return 'WebGPU presente, mas o raster GPU do PSP falhou ' +
      'ao criar (' + pspRasterError + ')';
  if (gpuRasterError)
    return 'WebGPU presente, mas o raster GPU falhou ao criar (' +
      gpuRasterError + ')';
  if (!navigator.gpu)
    return 'sem WebGPU neste navegador/contexto ' +
      '(navigator.gpu ausente — exige navegador com WebGPU em ' +
      'contexto seguro/HTTPS)';
  if (presenters.webgpu && !presenters.webgpu.ok)
    return 'WebGPU indisponível neste aparelho (' +
      (presenters.webgpu.reason || 'sem adaptador/device') + ')';
  if (gpuRaster && gpuRaster.lost)
    return 'dispositivo WebGPU perdido';
  return 'sem device WebGPU p/ o raster (apresentação segue)';
}
function rasterAvailabilityFor(system) {
  /* PS1: sync de leitura de VRAM bloqueia o worker
     (Atomics.wait) — single-thread não pode bloquear a
     thread principal, então declara CPU wasm. */
  if (system === 'ps1' && state.threadMode === 'single') {
    return { available: false, code: 'ps1-single',
      reason: 'raster GPU do PS1 exige worker+SAB (sync de ' +
        'VRAM bloqueante); single-thread segue CPU wasm' };
  }
  /* Saturn: estado do raster (~1,1 MiB/quadro) viaja no SAB
     do worker; single-thread declara CPU wasm. */
  /* PSP: desligar o F9 baixa a VRAM da GPU bloqueando o
     worker (Atomics.wait) — single-thread declara CPU wasm,
     igual ao PS1. */
  if (system === 'psp' && state.threadMode === 'single') {
    return { available: false, code: 'psp-single',
      reason: 'raster GPU do PSP exige worker+SAB (download ' +
        'de VRAM ao desligar o F9 é bloqueante); ' +
        'single-thread segue CPU wasm' };
  }
  if (system === 'saturn' && state.threadMode === 'single') {
    return { available: false, code: 'saturn-single',
      reason: 'raster GPU do Saturn exige worker+SAB (estado ' +
        'VDP1/VDP2 por quadro); single-thread segue CPU wasm' };
  }
  return GR.rasterAvailability({
    kind: rasterKindForSystem(system),
    system: system || null, // null = nenhum jogo escolhido ainda
    webgpu: webgpuRasterAvailable(system),
    webgpuReason: webgpuRasterReason(system)
  });
}
function netplayActive() {
  return !!(netplayUi.session &&
    ['connecting', 'waiting', 'transferring', 'handshake', 'playing']
      .includes(netplayUi.state));
}
/* Recalcula o eixo raster p/ o sistema (abertura/troca de jogo),
   PRESERVANDO o eixo de apresentação. Sem preferência do usuário
   (nunca apertou F9), vale o padrão: GPU onde existe. Com
   preferência, ela vale onde existe; onde não existe, CPU
   declarado sem apagar a preferência p/ o próximo jogo pronto.
   Sem jogo (system null): raster depende do sistema/jogo. */
function refreshAxesForSystem(system) {
  const av = rasterAvailabilityFor(system);
  let raster;
  if (state.rasterPreference) {
    raster = av.available ? state.rasterPreference : 'cpu';
  } else {
    raster = av.available ? 'gpu' : 'cpu'; // padrão: GPU onde existe
  }
  state.axes = {
    raster,
    presenter: state.axes.presenter, // outro eixo intacto
    rasterAvailable: av.available,
    rasterReason: av.reason,
    rasterCode: av.code
  };
  state.rasterNote = '';
  state.readbackMs = null;
  applyPresentation();
  return state.axes;
}
/* Manda o pedido do eixo raster p/ onde o core mora. Worker:
   mensagem (vale do próximo quadro; status volta assíncrono).
   Single-thread: direto, recusa volta na hora. Netplay ativo:
   não liga — pedido fica guardado e volta ao sair da sala. */
function sendRasterToCore() {
  const on = state.axes.raster === 'gpu';
  if (state.threadMode === 'worker') {
    if (workerHost.worker) {
      workerHost.worker.postMessage({ type: 'gpu-raster', on });
    }
    return true;
  }
  if (!singleHost.core || !singleHost.core.setGpuRaster) return true;
  const res = singleHost.core.setGpuRaster(on && !netplayActive());
  if (on && !netplayActive() && !res.applied) {
    handleRasterRefused(res.reason);
    return false;
  }
  return true;
}
/* Fallback do raster: volta p/ CPU declarado SEM tocar no eixo
   de apresentação (nem modo, nem caminho ativo). A preferência
   do usuário fica: próximo jogo pronto tenta de novo. */
function forceRasterCpu(reason) {
  state.axes = Object.assign({}, state.axes, {
    raster: 'cpu', rasterAvailable: false,
    rasterReason: reason || state.axes.rasterReason,
    rasterCode: 'core-refused'
  });
  state.rasterNote = reason || '';
  state.readbackMs = null;
  applyPresentation();
}
function handleRasterRefused(reason) {
  /* Worker antigo declara 'só SNES/NES': normaliza p/ o motivo
   * real (pendente na fila / wasm antigo), sem confundir com
   * falta de WebGPU. */
  if (reason && /só SNES\/NES/.test(reason))
    reason = GR.coreRefusedReason(
      { kind: rasterKindForSystem(state.system), system: state.system });
  forceRasterCpu(reason ||
    'raster GPU recusado pelo core — segue CPU wasm');
  setStatus(state.rasterNote +
    ' · apresentação intacta: ' +
    GR.presenterLabel(state.axes, state.activePresenterId) +
    ' [Shift+F9]');
}
/* Status vindo do worker (abertura ou F9 ao vivo). Recusa com
   pedido GPU: eixo raster cai p/ CPU declarado, apresentação
   não muda. Confirmação limpa a nota. */
function handleRasterStatus(wanted, applied, reason) {
  if (wanted && !applied && !netplayActive()) {
    handleRasterRefused(reason);
  } else if (applied || !wanted) {
    if (!netplayActive()) state.rasterNote = '';
    applyPresentation();
  }
}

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
  const dst = { w: Math.min(stage.w, PLAN.benchMaxW || 1600),
                h: Math.min(stage.h, PLAN.benchMaxH || 900) };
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
   ficam vivos p/ o Shift+F9 trocar na hora — são 4 canvas pequenos;
   o custo é declarado no README. Com WebGPU de pé, cria também o
   raster GPU (F9) sobre o mesmo device/canvas. */
async function initPresenters() {
  for (const meta of PS.PRESENTERS) {
    const p = presenters[meta.id];
    if (!p) continue;
    try {
      /* Timeout por caminho: requestAdapter/contexto pendurado na
         TV não pode travar o boot — cai p/ o próximo da cadeia. */
      await withTimeout(p.init(), meta.id === 'webgpu' ? 4000 : 2500,
        'apresentação ' + meta.id);
      p.ok = true;
      p.reason = '';
    } catch (e) {
      p.ok = false;
      p.reason = e && e.message ? e.message : String(e);
      diagLog('apresentação ' + meta.id + ' indisponível: ' + p.reason);
    }
  }
  for (const meta of PS.PRESENTERS) {
    const p = presenters[meta.id];
    if (!p || !p.ok) continue;
    try {
      await withTimeout(benchmarkPresenter(p), 6000,
        'bancada de apresentação ' + meta.id);
      diagLog('bancada ' + meta.id + ': ' +
        (p.benchMs === null ? 'sem medição' : PS.formatMs(p.benchMs) + ' ms'));
    } catch (e) {
      p.ok = false;
      p.benchMs = null;
      p.reason = 'bancada falhou: ' + (e && e.message ? e.message : e);
      diagLog('apresentação ' + meta.id + ' fora da cadeia: ' + p.reason);
    }
  }
  const choice = PS.choosePresenter(presenterCandidates());
  state.autoPresenterId = choice ? choice.id : 'canvas2d';
  state.activePresenterId = state.autoPresenterId;
  state.presentMode = 'auto';
  state.axes = Object.assign({}, state.axes, { presenter: 'auto' });
  /* Raster GPU (eixo F9) sobre o device/canvas do apresentador
     WebGPU. Falha aqui NÃO derruba a apresentação WebGPU: só o
     raster fica CPU declarado, com o motivo. */
  gpuRaster = null;
  gpuRasterError = '';
  if (presenters.webgpu.ok && GR.GpuRaster) {
    try {
      gpuRaster = await GR.GpuRaster.create({
        device: presenters.webgpu.device,
        context: presenters.webgpu.context,
        format: presenters.webgpu.format
      });
    } catch (e) {
      gpuRaster = null;
      gpuRasterError = e && e.message ? e.message : String(e);
      console.log('[raster GPU] indisponível:', gpuRasterError);
    }
  }
  /* Raster do PS1 (kind=9, módulo ps1-raster.js) sobre o
     mesmo device/canvas; falha isolada: só o PS1 fica CPU. */
  ps1Raster = null;
  ps1RasterError = '';
  if (presenters.webgpu.ok && PR && PR.Ps1Raster) {
    try {
      ps1Raster = await PR.Ps1Raster.create({
        device: presenters.webgpu.device,
        context: presenters.webgpu.context,
        format: presenters.webgpu.format,
        presentWgsl: GR.PRESENT_WGSL,
        viewportRect: GR.viewportRect
      });
    } catch (e) {
      ps1Raster = null;
      ps1RasterError = e && e.message ? e.message : String(e);
      console.log('[raster GPU PS1] indisponível:', ps1RasterError);
    }
  }
  /* Raster do PSP (kind=12, módulo psp-raster.js) sobre o
     mesmo device/canvas; falha isolada: só o PSP fica CPU. */
  pspRaster = null;
  pspRasterError = '';
  if (presenters.webgpu.ok && PSPR && PSPR.PspRaster) {
    try {
      pspRaster = await PSPR.PspRaster.create({
        device: presenters.webgpu.device,
        context: presenters.webgpu.context,
        format: presenters.webgpu.format,
        presentWgsl: GR.PRESENT_WGSL,
        viewportRect: GR.viewportRect
      });
    } catch (e) {
      pspRaster = null;
      pspRasterError = e && e.message ? e.message : String(e);
      console.log('[raster GPU PSP] indisponível:', pspRasterError);
    }
  }
  refreshAxesForSystem(state.system);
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

/* Sincroniza canvas visível + botões/seletor dos DOIS eixos.
   Não decide nada: quem muda eixo é toggleRasterAxis (F9),
   cyclePresenterAxis/setPresenterAxis (Shift+F9/seletor). */
function applyPresentation() {
  for (const meta of PS.PRESENTERS) {
    const p = presenters[meta.id];
    if (p && p.canvas) p.canvas.hidden = meta.id !== state.activePresenterId;
  }
  const labels = GR.axesLabels(state.axes, state.activePresenterId);
  if (els.btnRaster) {
    els.btnRaster.textContent = labels.rasterButton;
    els.btnRaster.setAttribute('aria-pressed',
      state.axes.raster === 'gpu' ? 'true' : 'false');
    els.btnRaster.title = 'F9 — alterna SÓ o raster: CPU wasm ⇄ ' +
      'GPU WebGPU (compute, SNES/NES/Mega Drive/Galaga/Neo Geo/Capcom CPS1/Konami/UMK3/PS1/Saturn/PSP prontos; ' +
      'demais ' +
      'na fila). Não mexe na apresentação' +
      (state.axes.rasterAvailable ? ''
        : ' — agora: ' + (state.rasterNote || state.axes.rasterReason));
  }
  if (els.btnPresenter) {
    els.btnPresenter.textContent = labels.presenterButton;
    els.btnPresenter.title = 'Shift+F9 — cicla SÓ a apresentação: ' +
      'automática → Canvas2D → WebGL1 → WebGL2 → WebGPU ' +
      '(só os suportados neste aparelho). Não mexe no raster';
  }
  if (els.selPresenter) {
    els.selPresenter.value = state.axes.presenter;
    for (const opt of els.selPresenter.options) {
      opt.disabled = opt.value !== 'auto' &&
        !(presenters[opt.value] && presenters[opt.value].ok);
    }
  }
}

let presentDepth = 0; // >0 dentro de presentFrame (evita repintar recursivo)

/* Caminho morreu (contexto/dispositivo perdido ou erro ao
   apresentar): marca fora da cadeia, reescolhe o automático entre
   os restantes e avisa. Se era manual no Shift+F9, volta p/
   automático. Perder o WebGL/Canvas NÃO mexe no raster (F9);
   perder o device WebGPU derruba também o raster GPU (mesmo
   device) — declarado, e o core volta a rasterizar na CPU. */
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
    state.axes = Object.assign({}, state.axes, { presenter: 'auto' });
    if (choice) state.activePresenterId = choice.id;
  }
  let rasterMsg = '';
  if (id === 'webgpu' && state.axes.raster === 'gpu') {
    gpuRaster = null;
    ps1Raster = null; // mesmo device: VRAM do PS1 se perdeu
    ps1Queue = [];
    pspRaster = null; // mesmo device: VRAM/pools do PSP se perderam
    pspQueue = [];
    forceRasterCpu('raster GPU indisponível: ' + reason);
    sendRasterToCore(); // core volta a rasterizar na CPU
    rasterMsg = ' · raster voltou p/ CPU wasm [F9]';
  }
  applyPresentation();
  if (wasActive && presentDepth === 0) repaintLastFrame();
  setStatus(PS.label(id) + ' indisponível (' + reason + ') — apresentação agora: ' +
    (choice ? PS.label(state.activePresenterId) + ' (automático)' : 'nenhum caminho') +
    rasterMsg);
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
      state.axes = Object.assign({}, state.axes, { presenter: 'auto' });
      applyPresentation();
      continue;
    }
    try {
      let ndsRects = null;
      if (isNdsGame() && w === 256 && h === 384 && NL) {
        const dst = presentationDstSize();
        ndsRects = ndsLayoutRects(dst);
        // Retângulo desenhado em px CSS do palco p/ o stylus.
        const sx = (els.stage.clientWidth || dst.w) / dst.w;
        const sy = (els.stage.clientHeight || dst.h) / dst.h;
        const b = ndsRects.bottom;
        state.ndsBottomRect = { x: b.x * sx, y: b.y * sy,
          w: b.w * sx, h: b.h * sy };
      } else {
        state.ndsBottomRect = null;
      }
      return p.present(fbBytes, w, h, state.stretch, null, ndsRects);
    } catch (e) {
      handlePresenterLost(p.id, e && e.message ? e.message : String(e));
    }
  }
  return { ms: 0, kind: 'sem caminho' };
}

/* Quadro de raster GPU (estado por scanline, sem fb CPU):
   - apresentando em WebGPU: compute raster + escala/blit no mesmo
     device, SEM readback; renderMs/apresMs vêm do GpuRaster.
   - apresentando em WebGL/Canvas2D: rasteriza na GPU e lê de
     volta (readback assíncrono, custo declarado). Não bloqueia o
     pacing: um readback por vez; quadro que chega com readback
     ocupado pula só a APRESENTAÇÃO (emulação segue no ritmo do
     sistema, contagem no overlay) — nunca segura o emulador.
   Erro/sem device: raster volta p/ CPU declarado e o core é
   avisado; o eixo de apresentação não muda. Retorna tempos ou
   null (async/erro/skip — quem chama não atualiza ms). */
let readbackInFlight = false;
function presentGpuFrame(frame) {
  const gpuState = frame.gpuState;
  /* PS1 (kind=9): fila ordenada de primitivas do worker
     (ps1Queue) sobre VRAM persistente — ramo próprio no
     ps1-raster.js, sem readback no WebGPU e com readback
     declarado fora dele (fila nunca se perde: readback
     ocupado só adia a apresentação, comandos acumulam). */
  if (gpuState && gpuState.kind === GR.KIND.ps1) {
    return presentPs1Frame(frame);
  }
  if (gpuState && gpuState.kind === GR.KIND.psp) {
    return presentPspFrame(frame);
  }
  if (!gpuRaster || gpuRaster.lost) {
    forceRasterCpu('raster GPU indisponível: ' +
      (gpuRasterError || 'device WebGPU perdido') +
      ' — segue CPU wasm');
    sendRasterToCore();
    setStatus(state.rasterNote + ' · apresentação intacta: ' +
      GR.presenterLabel(state.axes, state.activePresenterId));
    return null;
  }
  /* Estáticos por geração (Neo Geo/Capcom/Konami): quadro cuja ROM
     gráfica
     ainda não chegou à GPU é pulado declarado (último quadro
     fica na tela; emulação/pacing seguem) — nunca desenha com
     ROM de outro jogo/banco. Se persistir (device recriado),
     pede reenvio ao worker. */
  const staticGen = GR.staticGenOf ? GR.staticGenOf(gpuState) : 0;
  if (staticGen && gpuRaster.staticGenFor(gpuState.kind) !== staticGen) {
    state.staticPendingFrames = (state.staticPendingFrames || 0) + 1;
    if (state.staticPendingFrames === 1)
      setStatus('raster GPU: recebendo a ROM gráfica (' +
        (GR.KIND_NAME[gpuState.kind] || gpuState.kind) +
        ', 1x por jogo/banco)…');
    if (state.staticPendingFrames === 180 &&
        state.threadMode === 'worker' && workerHost.worker)
      workerHost.worker.postMessage({ type: 'gpu-raster-static' });
    return null;
  }
  state.staticPendingFrames = 0;
  if (!GR.needsReadback(state.axes, state.activePresenterId)) {
    try {
      const dst = presentationDstSize();
      const r = gpuRaster.present(gpuState,
        { dstW: dst.w, dstH: dst.h, stretch: state.stretch });
      state.lastFrame = { type: 'gpu', gpuState, w: frame.w, h: frame.h };
      /* copyUs: cópia do estado no single-thread (main); no
         worker o pack roda na thread dele, fora deste ms. */
      return { renderMs: r.renderMs + (frame.copyUs || 0) / 1000,
        renderKind: r.renderKind,
        apresMs: r.apresMs, apresKind: 'escala+blit WebGPU',
        readbackMs: null };
    } catch (e) {
      forceRasterCpu('raster GPU falhou (' +
        (e && e.message ? e.message : e) + ') — segue CPU wasm');
      sendRasterToCore();
      setStatus(state.rasterNote + ' · apresentação intacta: ' +
        GR.presenterLabel(state.axes, state.activePresenterId));
      return null;
    }
  }
  /* Readback: copia o estado antes do await (o SAB/staging do
     próximo quadro sobrescreveria as views). A cópia entra no
     custo declarado do readback. */
  if (readbackInFlight) { state.readbackSkipped++; return null; }
  readbackInFlight = true;
  const token = state.frameToken;
  const tCopy = performance.now();
  const stateCopy = {
    kind: gpuState.kind, width: gpuState.width, height: gpuState.height,
    staticGen: gpuState.staticGen || 0,
    buffers: gpuState.buffers.map((b) => b.slice())
  };
  const copyMs = performance.now() - tCopy;
  const emuMs = frame.emuUs / 1000;
  gpuRaster.rasterizeToCpu(stateCopy).then((rb) => {
    readbackInFlight = false;
    if (token !== state.frameToken) return; // eixo trocou: quadro velho
    const apres = presentFrame(rb.fb, rb.width, rb.height);
    const readbackMs = rb.readbackMs + copyMs +
      (frame.copyUs || 0) / 1000;
    state.fbW = rb.width;
    state.fbH = rb.height;
    state.lastFrame = { type: 'fb', fb: rb.fb, w: rb.width, h: rb.height };
    state.emuMs = ema(state.emuMs, emuMs, 0.12);
    state.renderMs = ema(state.renderMs, rb.renderMs + readbackMs, 0.12);
    state.renderKind = rb.renderKind;
    state.readbackMs = state.readbackMs === null
      ? readbackMs : ema(state.readbackMs, readbackMs, 0.12);
    state.apresMs = ema(state.apresMs, apres.ms, 0.12);
    state.apresKind = apres.kind;
  }).catch((e) => {
    readbackInFlight = false;
    forceRasterCpu('readback do raster GPU falhou (' +
      (e && e.message ? e.message : e) + ') — segue CPU wasm');
    sendRasterToCore();
    setStatus(state.rasterNote + ' · apresentação intacta: ' +
      GR.presenterLabel(state.axes, state.activePresenterId));
  });
  return null;
}

function presentPs1Frame(frame) {
  if (!ps1Raster || ps1Raster.lost) {
    ps1Queue = [];
    forceRasterCpu('raster GPU do PS1 indisponível: ' +
      (ps1RasterError || 'device WebGPU perdido') +
      ' — segue CPU wasm');
    sendRasterToCore();
    setStatus(state.rasterNote + ' · apresentação intacta: ' +
      GR.presenterLabel(state.axes, state.activePresenterId));
    return null;
  }
  if (!GR.needsReadback(state.axes, state.activePresenterId)) {
    try {
      const frames = ps1Queue.splice(0);
      if (!frames.length) frames.push(frame.gpuState); // repintar
      const dst = presentationDstSize();
      const r = ps1Raster.presentQueue(frames,
        { dstW: dst.w, dstH: dst.h, stretch: state.stretch });
      ps1Ack(ps1Raster.appliedSeq);
      state.lastFrame = { type: 'gpu', gpuState: frame.gpuState,
        w: r.width, h: r.height };
      return { renderMs: r.renderMs, renderKind: r.renderKind,
        apresMs: r.apresMs, apresKind: 'escala+blit WebGPU',
        readbackMs: null };
    } catch (e) {
      ps1Queue = [];
      forceRasterCpu('raster GPU do PS1 falhou (' +
        (e && e.message ? e.message : e) + ') — segue CPU wasm');
      sendRasterToCore();
      setStatus(state.rasterNote + ' · apresentação intacta: ' +
        GR.presenterLabel(state.axes, state.activePresenterId));
      return null;
    }
  }
  if (readbackInFlight) { state.readbackSkipped++; return null; }
  readbackInFlight = true;
  const token = state.frameToken;
  const frames = ps1Queue.splice(0);
  if (!frames.length) frames.push(frame.gpuState);
  const emuMs = frame.emuUs / 1000;
  const promise = ps1Raster.rasterizeQueueToCpu(frames);
  ps1Ack(ps1Raster.appliedSeq); // comandos aplicados (sync)
  promise.then((rb) => {
    readbackInFlight = false;
    if (token !== state.frameToken) return;
    const apres = presentFrame(rb.fb, rb.width, rb.height);
    state.fbW = rb.width;
    state.fbH = rb.height;
    state.lastFrame = { type: 'fb', fb: rb.fb,
      w: rb.width, h: rb.height };
    state.emuMs = ema(state.emuMs, emuMs, 0.12);
    state.renderMs = ema(state.renderMs,
      rb.renderMs + rb.readbackMs, 0.12);
    state.renderKind = rb.renderKind;
    state.readbackMs = state.readbackMs === null
      ? rb.readbackMs : ema(state.readbackMs, rb.readbackMs, 0.12);
    state.apresMs = ema(state.apresMs, apres.ms, 0.12);
    state.apresKind = apres.kind;
  }).catch((e) => {
    readbackInFlight = false;
    forceRasterCpu('readback do raster GPU do PS1 falhou (' +
      (e && e.message ? e.message : e) + ') — segue CPU wasm');
    sendRasterToCore();
    setStatus(state.rasterNote + ' · apresentação intacta: ' +
      GR.presenterLabel(state.axes, state.activePresenterId));
  });
  return null;
}

/* Sync do PS1 pedido pelo worker (jogo leu a VRAM ou F9
   desligando): aplica a fila até o seq pedido e baixa a
   VRAM p/ a região do fb do SAB, acordando o worker
   (header [16]: 2 pronto / 3 falhou, id em [17]). */
async function handlePs1Sync(msg) {
  const header = workerHost.header;
  const finish = (code) => {
    if (!header) return;
    if (Atomics.load(header, 17) === (msg.id | 0)) {
      Atomics.store(header, 16, code);
      Atomics.notify(header, 16);
    }
  };
  try {
    if (!ps1Raster || ps1Raster.lost || !workerHost.fbSab)
      throw new Error('raster PS1 indisponível p/ sync');
    const frames = [];
    while (ps1Queue.length && ps1Queue[0].seq <= msg.seq)
      frames.push(ps1Queue.shift());
    if (frames.length) ps1Raster.applyQueue(frames, false);
    ps1Ack(ps1Raster.appliedSeq);
    const bytes = await ps1Raster.downloadVram();
    workerHost.fbSab.set(bytes);
    finish(2);
  } catch (e) {
    console.log('[raster GPU PS1] sync falhou:', e.message);
    finish(3);
  }
}

/* PSP (kind=12): fila ordenada do quadro gravado do GE
 * (pspQueue) sobre VRAM/pool/CLUT persistentes — espelho do
 * presentPs1Frame: sem readback no WebGPU, readback declarado
 * fora dele (fila nunca se perde). */
function presentPspFrame(frame) {
  if (!pspRaster || pspRaster.lost) {
    pspQueue = [];
    forceRasterCpu('raster GPU do PSP indisponível: ' +
      (pspRasterError || 'device WebGPU perdido') +
      ' — segue CPU wasm');
    sendRasterToCore();
    setStatus(state.rasterNote + ' · apresentação intacta: ' +
      GR.presenterLabel(state.axes, state.activePresenterId));
    return null;
  }
  if (!GR.needsReadback(state.axes, state.activePresenterId)) {
    try {
      const frames = pspQueue.splice(0);
      if (!frames.length) frames.push(frame.gpuState); // repintar
      const dst = presentationDstSize();
      const r = pspRaster.presentQueue(frames,
        { dstW: dst.w, dstH: dst.h, stretch: state.stretch });
      pspAck(pspRaster.appliedSeq);
      state.lastFrame = { type: 'gpu', gpuState: frame.gpuState,
        w: r.width, h: r.height };
      return { renderMs: r.renderMs, renderKind: r.renderKind,
        apresMs: r.apresMs, apresKind: 'escala+blit WebGPU',
        readbackMs: null };
    } catch (e) {
      pspQueue = [];
      forceRasterCpu('raster GPU do PSP falhou (' +
        (e && e.message ? e.message : e) + ') — segue CPU wasm');
      sendRasterToCore();
      setStatus(state.rasterNote + ' · apresentação intacta: ' +
        GR.presenterLabel(state.axes, state.activePresenterId));
      return null;
    }
  }
  if (readbackInFlight) { state.readbackSkipped++; return null; }
  readbackInFlight = true;
  const token = state.frameToken;
  const frames = pspQueue.splice(0);
  if (!frames.length) frames.push(frame.gpuState);
  const emuMs = frame.emuUs / 1000;
  const promise = pspRaster.rasterizeQueueToCpu(frames);
  pspAck(pspRaster.appliedSeq);
  promise.then((rb) => {
    readbackInFlight = false;
    if (token !== state.frameToken) return;
    const apres = presentFrame(rb.fb, rb.width, rb.height);
    state.fbW = rb.width;
    state.fbH = rb.height;
    state.lastFrame = { type: 'fb', fb: rb.fb,
      w: rb.width, h: rb.height };
    state.emuMs = ema(state.emuMs, emuMs, 0.12);
    state.renderMs = ema(state.renderMs,
      rb.renderMs + rb.readbackMs, 0.12);
    state.renderKind = rb.renderKind;
    state.readbackMs = state.readbackMs === null
      ? rb.readbackMs : ema(state.readbackMs, rb.readbackMs, 0.12);
    state.apresMs = ema(state.apresMs, apres.ms, 0.12);
    state.apresKind = apres.kind;
  }).catch((e) => {
    readbackInFlight = false;
    forceRasterCpu('readback do raster GPU do PSP falhou (' +
      (e && e.message ? e.message : e) + ') — segue CPU wasm');
    sendRasterToCore();
    setStatus(state.rasterNote + ' · apresentação intacta: ' +
      GR.presenterLabel(state.axes, state.activePresenterId));
  });
  return null;
}

/* Sync do PSP pedido pelo worker (desligar o F9): aplica a
 * fila até o seq pedido e baixa a VRAM (2 MiB) p/ a região
 * do fb do SAB, acordando o worker (header [27]: 2 pronto /
 * 3 falhou, id em [28]). */
async function handlePspSync(msg) {
  const header = workerHost.header;
  const finish = (code) => {
    if (!header) return;
    if (Atomics.load(header, 28) === (msg.id | 0)) {
      Atomics.store(header, 27, code);
      Atomics.notify(header, 27);
    }
  };
  try {
    if (!pspRaster || pspRaster.lost || !workerHost.fbSab)
      throw new Error('raster PSP indisponível p/ sync');
    const frames = [];
    while (pspQueue.length && pspQueue[0].seq <= msg.seq)
      frames.push(pspQueue.shift());
    if (frames.length) pspRaster.applyQueue(frames, false);
    pspAck(pspRaster.appliedSeq);
    const bytes = await pspRaster.downloadVram();
    workerHost.fbSab.set(bytes);
    finish(2);
  } catch (e) {
    console.log('[raster GPU PSP] sync falhou:', e.message);
    finish(3);
  }
}

/* Repinta o último quadro no caminho/proporção novos — sem isso,
   trocar de eixo/F10 com o jogo pausado mostraria canvas em
   branco (preserveDrawingBuffer desligado) até o próximo quadro.
   Quadro GPU repinta do estado guardado (pausado, o SAB não é
   sobrescrito); fora do WebGPU passa pelo readback declarado. */
function repaintLastFrame() {
  const last = state.lastFrame;
  if (!last || !(last.w > 0) || !(last.h > 0)) return;
  if (last.type === 'gpu') {
    presentGpuFrame({ gpuState: last.gpuState, w: last.w, h: last.h,
      emuUs: state.emuMs * 1000 });
  } else if (last.fb) {
    presentFrame(last.fb, last.w, last.h);
  }
}


/* ================================================================== */
/* Áudio: AudioWorklet (SAB ou chunks) com fallback p/ agendamento     */
/* de AudioBuffers. Só começa após gesto do usuário (autoplay).       */
/* ================================================================== */
const audio = {
  ctx: null, node: null, nextBufferTime: 0, ringReadPos: 0, underruns: 0,
  coreRateSent: 0, queueMs: 0, coreRate: 0, ctxRate: 0, dropped: 0, ratioPpm: 0,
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
    /* Áudio NUNCA bloqueia a abertura: addModule/resume pendurados
       (webOS sem gesto válido) viram fallback declarado com timeout,
       e o jogo abre mesmo assim — era um caminho p/ "emu 0,00 ms". */
    const resumeSafe = async () => {
      if (this.ctx && this.ctx.state !== 'running') {
        await withTimeout(this.ctx.resume(), 1500, 'AudioContext.resume')
          .catch((e) => diagLog('áudio: ' + e.message +
            ' (segue sem travar o jogo)'));
      }
    };
    if (this.ctx && this.node) { await resumeSafe(); return; }
    if (this.ctx && state.audioMode === 'buffer') { await resumeSafe(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) { state.audioMode = 'mudo'; diagLog('áudio: sem AudioContext (mudo declarado)'); return; }
    if (!this.ctx) {
      try { this.ctx = new AC({ latencyHint: 'interactive' }); }
      catch (e) {
        state.audioMode = 'mudo';
        diagLog('áudio: AudioContext recusou (' + e.message + '), mudo declarado');
        return;
      }
    }
    try {
      if (!this.ctx.audioWorklet || !window.AudioWorkletNode)
        throw new Error('AudioWorklet ausente neste navegador');
      await withTimeout(
        this.ctx.audioWorklet.addModule(new URL('audio-worklet.js', location.href)),
        3000, 'AudioWorklet.addModule');
      this.node = new AudioWorkletNode(this.ctx, 'emu-audio', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
        processorOptions: sab
          ? { sab, audioOffset: AUDIO_OFFSET, audioFrames: AUDIO_FRAMES, coreRate: 48000 }
          : { coreRate: 48000 }
      });
      this.node.port.onmessage = (ev) => {
        if (ev.data && ev.data.type === 'stats') {
          // underruns = amostras de saída em silêncio/s (não eventos)
          this.underruns = ev.data.underruns;
          this.dropped = ev.data.dropped || 0;
          this.queueMs = ev.data.queueMs || 0;
          this.coreRate = ev.data.coreRate || 0;
          this.ctxRate = ev.data.sampleRate || 0;
          this.ratioPpm = ev.data.ratioPpm || 0;
        }
      };
      this.coreRateSent = 0; // worklet novo: taxa vai no 1º pushChunk
      this.node.connect(this.ctx.destination);
      state.audioMode = sab ? 'worklet-sab' : 'worklet-chunks';
    } catch (e) {
      // fallback declarado: chunks agendados com AudioBufferSourceNode
      this.node = null;
      state.audioMode = 'buffer';
      diagLog('áudio: AudioWorklet indisponível (' + e.message +
        ') — fallback de buffers, jogo não espera');
      if (!state.gameName) setStatus('AudioWorklet indisponível (' + e.message + ') — áudio por fallback de buffers');
    }
    await resumeSafe();
    if (this.ctx.state !== 'running') {
      diagLog('áudio: contexto ' + this.ctx.state +
        ' (aguardando gesto; emulação segue)');
      if (!state.gameName) setStatus('áudio aguardando toque/clique — toque num controle');
    } else {
      diagLog('áudio: ' + state.audioMode + ' rodando a ' +
        this.ctx.sampleRate + ' Hz');
    }
  },
  /* samples: Float32Array estéreo intercalado na taxa do core.
     Usado no single-thread e no fallback de buffers (worker+SAB lê o ring). */
  pushChunk(samples, coreRate) {
    if (!this.ctx || samples.length === 0) return;
    if (this.node && state.audioMode === 'worklet-chunks') {
      /* A taxa do core TEM que chegar ao worklet antes do chunk:
         sem ela ele assume 48000 Hz e consome 48000 quadros/s de
         um core de 32040 Hz (SNES) = underrun ~16053 amostras/s
         com o jogo a 60 fps. Troca de taxa (outro sistema/jogo):
         reseta a fila velha e pré-bufferiza na taxa nova. */
      const rate = coreRate > 0 ? coreRate : 48000;
      if (rate !== this.coreRateSent) {
        if (this.coreRateSent) this.node.port.postMessage({ type: 'reset' });
        this.node.port.postMessage({ type: 'rate', coreRate: rate });
        this.coreRateSent = rate;
      }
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
    if (this.nextBufferTime > now + 0.15) {
      // Produtor rápido demais p/ o relógio do contexto: descarta o
      // chunk (contado) em vez de agendar por cima do anterior
      // (overlap = coro) ou empilhar latência. O navegador faz o
      // resample do AudioBuffer na taxa do core; sem servo aqui,
      // este descarte é o teto de latência do fallback.
      this.dropped += frames;
      return;
    }
    src.start(this.nextBufferTime);
    this.nextBufferTime += buffer.duration;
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
  async open(system, gameBytes, biosBytes, wasmUrls, saveBytes) {
    this.core = null;
    try {
      this.core = await loadWasmCoreHere(system, wasmUrls, this);
      state.coreKind = 'wasm';
    } catch (e) {
      this.core = makeDemoCoreHere(this);
      state.coreKind = 'demo';
      diagLog('core wasm NÃO carregou (single-thread): ' + e.message);
      setStatus('erro: core wasm não carregou (' + e.message +
        ') — DEMONSTRAÇÃO (sem core wasm), nenhum jogo está rodando. ' +
        'Abra o Diagnóstico p/ ver as tentativas.', true);
      showDiagPanel();
    }
    this.core.open(gameBytes, biosBytes, saveBytes);
    /* Eixo F9 antes do primeiro quadro (estado GPU já vale no
       quadro 1); no netplay nasce CPU e o pedido volta ao sair.
       Recusa: raster CPU declarado, apresentação intacta. */
    if (this.core.setGpuRaster) {
      const on = state.axes.raster === 'gpu' && !netplayActive();
      const res = this.core.setGpuRaster(on);
      if (on && !res.applied) handleRasterRefused(res.reason);
    }
  },
  runFrame(buttons, ax, ay, rx, ry) {
    if (!this.core) return null;
    if (this.core.setTouch) {
      this.core.setTouch(stylus.down, stylus.x, stylus.y);
    }
    this.core.setInput(0, buttons, ax, ay, rx || 0, ry || 0);
    const result = this.core.runFrame();
    if ((state.system === 'nds' || state.system === 'gamecube') &&
        this.core.saveDirty && this.core.saveDirty())
      noteNdsSaveDirty();
    return result;
  }
};

/* ================================================================== */
/* Netplay P2P (SNES/NES/Mega Drive/N64/PS1/Saturn/NDS/PSP + arcades): sessão na thread principal      */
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
  player: -1,         // slot na sala (-1 fora; 0 = host)
  isInRoom() {
    const active = ['connecting', 'waiting', 'transferring',
      'handshake', 'playing'];
    return active.includes(this.state) ||
      !!(this.session && this.session.isActive && this.session.isActive());
  },
  /* Quem está em sala não cria nem entra em outra sem sair:
     recusa com aviso pt-BR, sem derrubar a sessão atual. */
  refuseIfInRoom() {
    if (!this.isInRoom()) return false;
    const msg = 'Você já está numa sala de netplay — desconecte ' +
      '(botão Desconectar ao lado do transporte) antes de criar ' +
      'ou entrar em outra sala.';
    els.netplayStatus.textContent = msg;
    setStatus(msg, true);
    els.panel.hidden = false;
    return true;
  },
  /* Dropdown manual 1-8 + checkbox Auto: Auto desabilita o
     manual. O host escolhe ao criar e pode ajustar na sala
     (delay da sala vale p/ todos; guest não edita). */
  syncDelayControls() {
    const auto = !!(els.netplayDelayAuto && els.netplayDelayAuto.checked);
    // Guest em sala não edita: delay é do host p/ todos.
    const editable = !this.isInRoom() || this.player === 0;
    if (els.netplayDelay) els.netplayDelay.disabled = auto || !editable;
    if (els.netplayDelayAuto) els.netplayDelayAuto.disabled = !editable;
  },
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
  /* Teto de jogadores do sistema aberto (netplay.js manda):
     SNES/NES 8, Mega Drive/PS1/Saturn/NDS/PSP 2, Konami/Capcom/N64 4, Neo Geo/Galaga/UMK3 2.
     null = sistema sem netplay. */
  systemCap(system) {
    return window.Netplay && window.Netplay.systemMaxPlayers
      ? window.Netplay.systemMaxPlayers(system || state.system)
      : null;
  },
  /* Teto efetivo do jogo aberto: sistema x placa (TMNT2 é
     Konami 2P, knights/kod Capcom 3P — seletor não oferece
     sala que o core recusaria). Sem jogo/sem teto do core,
     vale o do sistema (guest pode entrar em sala maior). */
  gameCap() {
    const sys = this.systemCap(state.system);
    let cap = sys;
    if (state.netplayGameCap != null && state.gameName) {
      cap = cap == null ? state.netplayGameCap
        : Math.min(cap, state.netplayGameCap);
    }
    return cap;
  },
  hasLocalNetplayGame() {
    return !!(state.gameName && this.systemCap(state.system) != null &&
      state.gameMeta);
  },
  /* Seletor de jogadores segue o jogo aberto: opções acima do
     teto desabilitam e o valor cai p/ o teto (sala nasce do
     jogo; PS1/Neo Geo/Galaga/UMK3 só 2, Konami/Capcom até 4). */
  syncPlayersControl() {
    if (!els.netplayPlayers) return;
    const cap = this.gameCap() || 8;
    for (const opt of els.netplayPlayers.options) {
      opt.disabled = parseInt(opt.value, 10) > cap;
    }
    if (parseInt(els.netplayPlayers.value, 10) > cap) {
      els.netplayPlayers.value = String(cap);
    }
    els.netplayPlayers.title = this.hasLocalNetplayGame()
      ? 'Este jogo vai até ' + cap + ' jogadores no netplay'
      : 'Jogadores ao criar a sala (teto segue o jogo aberto: ' +
        'SNES/NES 8, Mega Drive/PS1 2, Konami/Capcom/N64 4, Neo Geo/Galaga/UMK3 2)';
  },
  /* Um servidor só, dois campos (painel e aba de salas): editar
     qualquer um sincroniza o outro e persiste NA HORA (input),
     sem esperar criar/entrar. Antes, editar a aba de salas e
     criar pelo painel (ou vice-versa) usava o campo velho —
     ex.: ws://localhost:3000/netplay editado, conexão ainda no
     wss://*.github.io/netplay salvo. */
  syncServerUrl(source, normalize) {
    const raw = String((source && source.value) || '').trim();
    const url = normalize && window.Netplay &&
        window.Netplay.normalizeNetplayUrl
      ? window.Netplay.normalizeNetplayUrl(raw, location) : raw;
    if (source !== els.netplayUrl) els.netplayUrl.value = url;
    if (source !== els.roomsUrl) els.roomsUrl.value = url;
    if (normalize) {
      els.netplayUrl.value = url;
      els.roomsUrl.value = url;
    }
    try { localStorage.setItem('netplay-url', url); }
    catch (e) { /* privado */ }
    return url;
  },
  resolveServerUrl(preferred) {
    const values = [preferred, els.netplayUrl, els.roomsUrl]
      .filter(Boolean).map((el) => el.value.trim()).filter(Boolean);
    let saved = '';
    try { saved = localStorage.getItem('netplay-url') || ''; }
    catch (e) { /* privado */ }
    const stale = (v) => window.Netplay &&
      window.Netplay.isStaleGithubPagesNetplayUrl &&
      window.Netplay.isStaleGithubPagesNetplayUrl(v);
    /* Campos divergentes (edição antiga sem sincronizar): valor
       persistido que bate com um campo vence; URL velha do Pages
       nunca vence uma editada válida. */
    const chosen = values.find((v) => v === saved && !stale(v)) ||
      values.find((v) => !stale(v)) || values[0] || saved ||
      'ws://127.0.0.1:3000/netplay';
    const url = window.Netplay && window.Netplay.normalizeNetplayUrl
      ? window.Netplay.normalizeNetplayUrl(chosen, location) : chosen;
    els.netplayUrl.value = url;
    els.roomsUrl.value = url;
    try { localStorage.setItem('netplay-url', url); }
    catch (e) { /* privado */ }
    return url;
  },
  cfg(extra) {
    const meta = this.hasLocalNetplayGame() ? state.gameMeta : null;
    const url = this.resolveServerUrl(els.netplayUrl);
    return Object.assign({
      url,
      name: els.netplayName ? els.netplayName.value.trim() : '',
      game: state.gameName || '',
      system: state.system || '',
      // Guest sem jogo pode entrar e receber o temporário
      // do host (até 50 MB); host anuncia meta+SHA-256 daqui.
      hasLocalGame: !!meta,
      localGame: meta ? {
        name: meta.name, system: meta.system, size: meta.size,
        sha256: meta.sha256, bytes: meta.bytes || null
      } : null,
      // Tamanho da sala ao criar (2..teto do jogo, padrão 2);
      // quem entra numa sala existente adota o tamanho dela.
      maxPlayers: Math.max(2, Math.min(this.gameCap() || 8,
        parseInt(els.netplayPlayers ? els.netplayPlayers.value : '2', 10) || 2)),
      // Transporte por sala: web cria sempre WebRTC (seletor
      // travado na UI; UDP puro é só do app nativo).
      transport: 'webrtc',
      // Câmera Top Gear deste peer (junção A+B): -1 = slot do
      // jogador, 0..19 = piloto assistido. Vista local.
      cameraIndex: els.netplayCameraIndex
        ? parseInt(els.netplayCameraIndex.value, 10) : -1,
      // Auto (checkbox) desabilita o dropdown manual 1-8 frames.
      delayMode: els.netplayDelayAuto && els.netplayDelayAuto.checked
        ? 'auto' : 'manual',
      manualDelay: Math.max(1, Math.min(8, parseInt(els.netplayDelay.value, 10) || 2)),
      checkFramebuffer: true, // web x web/PC-CPU: pixel também confere
      turn: this.turnServers()
    }, extra || {});
  },
  onStatus(stateName, text) {
    const activeStates =
      ['connecting', 'waiting', 'transferring', 'handshake', 'playing'];
    const wasActive = activeStates.includes(this.state);
    this.state = stateName;
    netplayConsole(stateName, text);
    els.netplayStatus.textContent = text;
    /* Erro de netplay é aviso crítico: fica visível mesmo com o
       overlay oculto no F8 (banner), não só na barra de status. */
    setStatus(text, stateName === 'error');
    const active = activeStates.includes(stateName);
    /* Netplay não liga raster GPU (hash de fb da CPU): desde o
       conectar desliga no core single-thread (no worker, o
       np-prepare/np-begin fazem o mesmo); ao sair, reaplica o
       pedido do F9. O eixo raster em si não muda — o overlay
       declara a força enquanto a sala está ativa. */
    if (active && !wasActive) {
      if (state.threadMode !== 'worker' &&
          singleHost.core && singleHost.core.setGpuRaster) {
        singleHost.core.setGpuRaster(false);
      }
      if (state.axes.raster === 'gpu') {
        state.rasterNote =
          'netplay: raster CPU (hash de fb), GPU não ligado';
      }
    } else if (wasActive && !active) {
      if (state.rasterNote.indexOf('netplay:') === 0) {
        state.rasterNote = '';
      }
      sendRasterToCore();
    }
    // Criar/Entrar NÃO desabilitam em sala: o clique recusa com
    // aviso pt-BR (refuseIfInRoom) em vez de sumir em silêncio.
    els.btnNetplayCreate.disabled = false;
    els.btnNetplayConnect.disabled = false;
    if (els.netplayPlayers) els.netplayPlayers.disabled = active;
    this.syncPlayersControl();
    if (els.netplayTransport) els.netplayTransport.disabled = true; // Web: WebRTC, travado
    if (els.netplayCameraIndex) els.netplayCameraIndex.disabled = active;
    // Desconectar ao lado do dropdown de transporte, só em sala.
    els.btnNetplayDisconnect.hidden = !active;
    els.btnNetplayDisconnect.disabled = !active;
    if (!active) this.player = -1;
    this.syncDelayControls();
    if (this.rooms.length) this.renderRooms();
    if (!active || stateName === 'playing') this.renderTransfer(null);
    if (stateName !== 'playing') {
      if (!active) { this.stats = null; els.netplayStats.textContent = ''; }
      this.renderOverlay();
    }
  },
  onStats(stats) {
    this.stats = stats;
    if (typeof stats.player === 'number') this.player = stats.player;
    // Controles refletem o delay vigente deste peer (editado ou
    // recalculado pelo Auto na média de 1 min).
    if (this.isInRoom() && stats.delayMode) {
      const focused = typeof document !== 'undefined' &&
        (document.activeElement === els.netplayDelay ||
         document.activeElement === els.netplayDelayAuto);
      if (!focused) {
        if (els.netplayDelayAuto) {
          els.netplayDelayAuto.checked = stats.delayMode === 'auto';
        }
        if (els.netplayDelay && stats.delay) {
          els.netplayDelay.value = String(
            Math.max(1, Math.min(8, stats.delay)));
        }
      }
      this.syncDelayControls();
    }
    els.netplayStats.textContent =
      'sala ' + (stats.room ? stats.room.id : '—') +
      ' · jogador ' + (stats.player + 1) + '/' +
      (stats.playerCount || 2) +
      ' · ' + (window.Netplay && window.Netplay.transportLabel
        ? window.Netplay.transportLabel(
            stats.effectiveTransport || stats.transport, stats.roomTransport)
        : stats.transport || 'conectando') +
      ' · RTT ' + stats.rttMs + ' ms (jitter ' + stats.jitterMs + ' ms)' +
      ' · delay ' + stats.delay + 'F' +
      (stats.delayMode === 'auto'
        ? ' auto (média 1 min' +
          (stats.delayNextRecalcMs != null
            ? ', recalcula em ' +
              Math.ceil(stats.delayNextRecalcMs / 1000) + ' s' : '') + ')'
        : ' manual') +
      (stats.room && stats.room.statusText
        ? ' · ' + stats.room.statusText : '') +
      ' · quadros ' + stats.frames +
      ' · stalls ' + stats.stalls +
      (stats.buffered ? ' · ajustando delay…' : '') +
      (stats.transfer ? ' · ' + stats.transfer.text : '') +
      (stats.topGear && stats.topGear.candidate
        ? ' · Top Gear câmera piloto index ' +
          (stats.topGear.cameraSlot >= 0 ? stats.topGear.cameraSlot : stats.player) +
          (stats.topGear.cameraApplied ? '' : ' (NÃO aplicada: contrato do núcleo ausente)') +
          (stats.topGear.hashSuspect
            ? ' · suspeita de hash (simB) no quadro ' + stats.topGear.hashSuspectFrame
            : '')
        : '') +
      (stats.desyncFrame >= 0 ? ' · DESYNC no quadro ' + stats.desyncFrame : '');
    /* DESYNC é crítico e o painel pode estar fechado/overlay
       oculto: anuncia 1x por quadro de desync no banner/status. */
    const nowStats = performance.now();
    if (!this._statsConsoleAt || nowStats - this._statsConsoleAt >= 5000) {
      this._statsConsoleAt = nowStats;
      netplayConsole('stats', 'quadros ' + stats.frames +
        ' stalls ' + stats.stalls + ' delay ' + stats.delay + 'F' +
        ' rtt ' + stats.rttMs + 'ms jitter ' + stats.jitterMs + 'ms' +
        ' desync ' + stats.desyncFrame + ' jogador ' +
        (stats.player + 1) + '/' + (stats.playerCount || 2));
    }
    if (stats.desyncFrame >= 0 &&
        this._desyncAnnounced !== stats.desyncFrame) {
      this._desyncAnnounced = stats.desyncFrame;
      netplayConsole('desync', 'DESYNC no quadro ' + stats.desyncFrame);
      setStatus('DESYNC no quadro ' + stats.desyncFrame +
        ' — estados divergiram (ROM/versão diferente?)', true);
    }
    /* Suspeita nível A (sim) não para a sessão: avisa 1x por
       quadro suspeito, sem tratar como desync. */
    if (stats.topGear && stats.topGear.hashSuspect &&
        stats.desyncFrame < 0 &&
        this._suspectAnnounced !== stats.topGear.hashSuspectFrame) {
      this._suspectAnnounced = stats.topGear.hashSuspectFrame;
      setStatus('suspeita de hash (sim) no quadro ' +
        stats.topGear.hashSuspectFrame +
        ' — conferindo pelhero, sessão segue', false);
    }
    this.renderOverlay();
  },
  /* Overlay vertical: topo 'delay 3F', lista '1 - 10ms' … */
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
    // Neo Geo/PS1: a BIOS é do guest (cache/apontada ou servidor
    // de jogos), nunca vem do host nem pela sala. Neo Geo sem
    // ela = erro claro; PS1 sem ela abre em HLE (o hello dobra
    // a BIOS no hash: HLE x BIOS do host recusa no handshake).
    let biosOverride = null;
    if (meta.system === 'ps1') {
      const bios = await resolveCatalogBios({
        system: 'ps1', rom: 'roms/ps1/' + meta.name, bios: null
      });
      if (bios.bytes) biosOverride = { bytes: bios.bytes };
      else console.log('[netplay] PS1 temporário sem BIOS do ' +
        'guest: abrindo em HLE (host em BIOS recusa no hello)');
    }
    if (meta.system === 'neogeo') {
      const bios = await resolveCatalogBios({
        system: 'neogeo', rom: 'roms/neogeo/' + meta.name, bios: null
      });
      if (!bios.bytes) {
        els.panel.hidden = false; // Ajuda/BIOS p/ apontar uma vez
        throw new Error('Neo Geo pede a sua BIOS (neogeo.zip): ' +
          (bios.error || 'não achei no cache nem no servidor') +
          ' Aponte a BIOS uma vez em Ajuda/BIOS (ou ponha ' +
          'neogeo.zip em roms/neogeo/ no servidor) e entre de ' +
          'novo — a BIOS não vem do host nem pela sala');
      }
      biosOverride = { bytes: bios.bytes };
    }
    await openGameBytes(meta.name, buffer, meta.system, biosOverride, {
      keepNetplay: true, temporary: true, awaitOpened: true,
      sha256: meta.sha256
    });
    if (state.coreKind !== 'wasm') {
      throw new Error('core wasm não abriu o jogo temporário ' +
        '(sem core de netplay nesta página?)');
    }
  },
  start(cfg) {
    if (this.refuseIfInRoom()) return;
    try {
      localStorage.setItem('netplay-url', cfg.url);
      if (cfg.room) localStorage.setItem('netplay-room', cfg.room);
      localStorage.setItem('netplay-name', cfg.name || '');
      localStorage.setItem('netplay-turn', els.netplayTurn.value.trim());
      if (cfg.maxPlayers) {
        localStorage.setItem('netplay-players', String(cfg.maxPlayers));
      }
      localStorage.setItem('netplay-delay', String(cfg.manualDelay || 2));
      localStorage.setItem('netplay-delay-auto',
        cfg.delayMode === 'auto' ? '1' : '0');
    } catch (e) { /* privado */ }
    if (!window.Netplay) {
      this.onStatus('error', 'netplay.js não carregou nesta página');
      return;
    }
    // Sessão anterior encerrada é substituída; em sala, o
    // refuseIfInRoom acima já recusou sem derrubar nada.
    // Uma sala por instância: clientId estável desta aba,
    // reusado em toda sessão que ela abrir.
    if (!this.clientId) this.clientId = window.Netplay.makeClientId();
    const opts = {
      clientId: this.clientId,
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
        begin: (player, delay, fb, playerCount, cameraIndex) =>
          npRequest('np-begin',
            { player, delay, checkFramebuffer: fb, playerCount,
              cameraIndex: cameraIndex == null ? -1 : cameraIndex }),
        end: () => workerHost.worker.postMessage({ type: 'np-end' }),
        requestDelay: (frames) => workerHost.worker.postMessage(
          { type: 'np-delay', frames }),
        sessionCtl: (kind, player, frame) =>
          workerHost.worker.postMessage(
            { type: 'np-session', kind, player, frame })
      };
      opts.onCorePacket = (bytes, from) => {
        const copy = new Uint8Array(bytes);
        workerHost.worker.postMessage(
          { type: 'np-in', bytes: copy, from: from || 0 }, [copy.buffer]);
      };
    } else {
      // Single-thread: core resolvido na hora — guest sem jogo só
      // ganha core depois de abrir o temporário recebido.
      opts.coreProvider = () =>
        (singleHost.core && singleHost.core.netplay) || null;
      if (cfg.hasLocalGame && !opts.coreProvider()) {
        this.onStatus('error', 'netplay indisponível: abra um jogo de netplay no core wasm primeiro');
        return;
      }
    }
    this.session = new window.Netplay.NetplaySession(opts);
    this.session.connect(cfg);
  },
  /* Botão Netplay dentro do jogo: cria a sala do jogo atual. */
  createRoom() {
    this.resolveServerUrl(els.netplayUrl);
    if (this.refuseIfInRoom()) return;
    if (!state.gameName || this.systemCap(state.system) == null) {
      this.onStatus('error', 'abra um jogo de netplay primeiro ' +
        '(SNES/NES até 8P, Mega Drive/PS1 2P, N64/Konami/Capcom até 4P, ' +
        'Neo Geo/Galaga/UMK3 2P; PS1: arquivo local completo, ' +
        'não disco sob demanda) — a sala nasce do jogo aberto');
      els.dropzone.hidden = false;
      catalog.selected = 'netplay';
      renderCatalog();
      return;
    }
    els.dropzone.hidden = true;
    this.start(this.cfg({ create: true, room: els.netplayRoom.value.trim() || undefined }));
  },
  joinRoom(roomId) {
    if (this.refuseIfInRoom()) return;
    // Sala UDP puro é invisível na lista web e não aceita web;
    // aqui é a trava p/ código conhecido, com o motivo na tela.
    // Código digitado sem lista: servidor recusa o join UDP.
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
    if (this.refuseIfInRoom()) return;
    const code = els.netplayRoom.value.trim();
    if (!code) { this.createRoom(); return; }
    // Código digitado: entra se existir; só cria com esse código
    // quem tem jogo aberto (host sem jogo não existe).
    this.start(this.cfg({ create: false, room: code,
      createIfMissing: this.hasLocalNetplayGame() }));
  },
  disconnect() {
    if (this.session) { this.session.disconnect(); this.session = null; }
    this.state = 'idle';
    this.player = -1;
    els.btnNetplayDisconnect.hidden = true;
    els.btnNetplayDisconnect.disabled = true;
    this.syncDelayControls();
    if (this.rooms.length) this.renderRooms();
    /* Saiu da sala: volta o raster pedido no F9 (no worker o
       np-end reaplica; aqui garante o single-thread também). */
    if (state.rasterNote.indexOf('netplay:') === 0) state.rasterNote = '';
    sendRasterToCore();
    this.renderTransfer(null);
    // Jogo temporário recebido: meta sai da memória ao desconectar
    // (o core segue rodando local, mas nada dele fica p/ reenviar).
    if (state.gameMeta && state.gameMeta.temporary) state.gameMeta = null;
  },
  delayChanged() {
    this.syncDelayControls();
    const cfg = this.cfg();
    try {
      localStorage.setItem('netplay-delay', String(cfg.manualDelay));
      localStorage.setItem('netplay-delay-auto',
        cfg.delayMode === 'auto' ? '1' : '0');
    } catch (e) { /* privado */ }
    // Em sala aplica na hora pelo mecanismo do core (delay é
    // do host p/ todos; guest não edita, ver setDelay).
    if (this.session && this.isInRoom()) {
      this.session.setDelay(cfg.delayMode, cfg.manualDelay);
    }
  },
  /* Aba Netplay: lista de salas ao vivo (igual Recentes/consoles). */
  openRooms() {
    if (!window.Netplay) return;
    const url = this.resolveServerUrl(els.roomsUrl);
    if (this.browser) this.browser.close();
    this.browser = new window.Netplay.RoomBrowser({
      onRooms: (rooms) => { this.rooms = rooms; this.renderRooms(); },
      onStatus: (st, text) => { netplayConsole('salas/' + st, text); els.roomsStatus.textContent = text; }
    });
    els.roomsStatus.textContent = 'conectando no servidor de salas…';
    this.browser.connect(url);
  },
  refreshRooms() {
    if (!this.browser || !this.browser.refresh()) this.openRooms();
  },
  renderRooms() {
    // Sala UDP puro invisível na web (RoomBrowser já filtra;
    // aqui é a segunda trava p/ lista vinda de outro caminho).
    if (window.Netplay && window.Netplay.visibleRoomsForWeb) {
      this.rooms = window.Netplay.visibleRoomsForWeb(this.rooms);
    }
    els.roomsStatus.textContent = this.rooms.length
      ? this.rooms.length + ' sala(s) aberta(s) — atualiza sozinha'
      : 'nenhuma sala aberta agora — abra um jogo de netplay (SNES/NES/Mega Drive/N64/PS1/Saturn/NDS/PSP/arcades) e clique em 🌐 Netplay p/ criar a sua (guest pode entrar sem jogo e receber temporário até 50 MB)';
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
        ' · delay ' + (room.delayMode === 'manual'
          ? 'manual ' + room.delay + 'F'
          : 'automático ' + (room.delay || 2) + 'F') +
        (room.statusText ? ' · ' + room.statusText : '') +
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
      else if (this.isInRoom()) {
        join.title = 'Você já está numa sala — desconecte (botão ' +
          'Desconectar ao lado do transporte) antes de entrar em outra';
      }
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
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 45000) : 0;
  let resp;
  try {
    resp = await fetch(url, ctl ? { signal: ctl.signal } : undefined);
  } catch (e) {
    throw new Error(url.split('/').pop() + ': ' +
      (e && e.name === 'AbortError' ? 'timeout de 45 s baixando o core' : e.message));
  } finally { if (timer) clearTimeout(timer); }
  if (!resp.ok) throw new Error(url + ' -> HTTP ' + resp.status);
  if (url.indexOf('.b64') < 0) return resp.arrayBuffer();
  const text = await resp.text();
  if (!COMPAT) throw new Error('compat.js ausente p/ decodificar o core');
  return COMPAT.decodeWasmBytes(url, null, text);
}
async function loadWasmCoreHere(system, wasmUrls, host) {
  const imports = { env: {
    emu_log: (ptr, len) => console.log('[core] emu_log(' + ptr + ', ' + len + ')'),
    emu_now_ms: () => performance.now(),
    /* Raster PS1 não liga no single-thread (sync bloqueante);
       se disparar, recusa = replay na CPU + resync no core. */
    emu_ps1_gpu_sync: () => -1,
    /* Disco sob demanda exige worker+SAB (leitura bloqueante);
       single-thread declara e a biblioteca oferece baixar
       inteiro só com escolha explícita. */
    emu_disc_range_read: () => -1
  } };
  const attempts = [];
  for (const url of wasmUrls) {
    const name = url.split('/').pop();
    try {
      setStage('baixar-core');
      const bytes = await fetchWasmBytes(url);
      const size = bytes.byteLength || bytes.length || 0;
      setStage('instanciar-core');
      if (typeof WebAssembly.validate === 'function' &&
          !WebAssembly.validate(bytes)) {
        throw new Error('WebAssembly.validate recusou (features ' +
          'acima deste Chromium — ex.: SIMD no webOS antigo)');
      }
      const { instance } = await withTimeout(
        WebAssembly.instantiate(bytes, imports), 30000,
        'instanciar ' + name);
      state.wasmFile = name;
      diagLog('core wasm OK (single-thread): ' + name + ' (' +
        Math.round(size / 1048576 * 10) / 10 + ' MiB)');
      return makeWasmCoreHere(instance, system, host);
    } catch (e) {
      attempts.push(name + ': ' + (e && e.message ? e.message : e));
      diagLog('tentativa de core falhou — ' + attempts[attempts.length - 1]);
    }
  }
  throw new Error(attempts.join(' | ') || 'nenhum wasm tentado');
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
  let rasterApplied = false; // eixo F9 aplicado neste core
  return {
    kind: 'wasm',
    open(gameBytes, biosBytes, saveBytes) {
      const sid = SYSTEM_IDS[system] || 0;
      if (typeof ex.emu_set_pending_save === 'function') {
        if (saveBytes && saveBytes.length) {
          const sp = writeBytes(saveBytes);
          const sst = ex.emu_set_pending_save(sp, saveBytes.length);
          free(sp, saveBytes.length);
          if (sst !== 0)
            diagLog('emu_set_pending_save retornou ' + sst);
        } else ex.emu_set_pending_save(0, 0);
      } else if (saveBytes && saveBytes.length) {
        diagLog('core sem emu_set_pending_save: save guardado ' +
          'não entregue (wasm antigo)');
      }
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
    setInput(player, buttons, ax, ay, rx, ry) {
      if (typeof ex.emu_set_input_ex === 'function')
        ex.emu_set_input_ex(player, buttons, ax, ay, rx || 0, ry || 0);
      else if (typeof ex.emu_set_input === 'function')
        ex.emu_set_input(player, buttons, ax, ay);
    },
    saveInfo() {
      if (typeof ex.emu_save_len !== 'function') return null;
      const len = ex.emu_save_len() | 0;
      if (!len) return null;
      return { len,
        loaded: typeof ex.emu_save_loaded === 'function' &&
          ex.emu_save_loaded() === 1,
        sourceLen: typeof ex.emu_save_source_len === 'function'
          ? ex.emu_save_source_len() | 0 : 0,
        extra: typeof ex.emu_save_extra === 'function' &&
          ex.emu_save_extra() === 1 };
    },
    saveDirty() {
      return typeof ex.emu_save_dirty === 'function' &&
        ex.emu_save_dirty() === 1;
    },
    readSave() {
      const info = this.saveInfo();
      if (!info) return null;
      const ptr = ex.emu_save_ptr() >>> 0;
      const bytes = new Uint8Array(memory.buffer, ptr, info.len).slice();
      const hashLo = ex.emu_save_hash_lo() >>> 0; // lo antes do hi
      const hashHi = ex.emu_save_hash_hi() >>> 0;
      return { bytes, hashLo, hashHi, len: info.len };
    },
    markSaveSaved(hashLo, hashHi) {
      if (typeof ex.emu_save_mark_saved === 'function')
        ex.emu_save_mark_saved(hashLo >>> 0, hashHi >>> 0);
    },
    importSave(bytes) {
      if (typeof ex.emu_import_save !== 'function')
        throw new Error('core sem emu_import_save (wasm antigo)');
      const ptr = writeBytes(bytes);
      const st = ex.emu_import_save(ptr, bytes.length);
      free(ptr, bytes.length);
      if (st !== 0) throw new Error('emu_import_save retornou ' + st);
      const snap = this.readSave();
      snap.saveInfo = this.saveInfo();
      return snap;
    },
    /* Eixo F9 (single-thread): mesmo contrato do worker. Ligado
       e aplicado, emu_run_frame não rasteriza na CPU e o estado
       vale do próximo quadro emulado. */
    setGpuRaster(on) {
      if (typeof ex.emu_gpu_raster_set_enabled !== 'function' ||
          !window.GpuRaster) {
        rasterApplied = false;
        return { applied: false, kind: 0,
          reason: 'core sem exports emu_gpu_raster_* (wasm antigo?)' };
      }
      if (on && system === 'ps1') {
        rasterApplied = false;
        return { applied: false, kind: 0,
          reason: 'raster GPU do PS1 exige worker+SAB (sync de ' +
            'VRAM bloqueante); single-thread segue CPU wasm' };
      }
      if (on && system === 'psp') {
        rasterApplied = false;
        return { applied: false, kind: 0,
          reason: 'raster GPU do PSP exige worker+SAB (download ' +
            'de VRAM ao desligar o F9 é bloqueante); ' +
            'single-thread segue CPU wasm' };
      }
      rasterApplied = ex.emu_gpu_raster_set_enabled(on ? 1 : 0) === 1;
      const kind = typeof ex.emu_gpu_raster_kind === 'function'
        ? ex.emu_gpu_raster_kind() | 0 : 0;
      return { applied: rasterApplied,
        kind: rasterApplied ? kind : 0,
        reason: rasterApplied || !on ? ''
          : GR.coreRefusedReason(
              { kind: rasterKindForSystem(system), system }) };
    },
    setTouch(down, x, y) {
      if (typeof ex.emu_set_touch === 'function') {
        ex.emu_set_touch(down ? 1 : 0, x | 0, y | 0);
      }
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
    /* Copia o último quadro p/ apresentação: fb CPU, ou o estado
       do raster GPU quando aplicado (F9; fora do netplay — lá o
       raster é forçado CPU antes do tick). Áudio sempre. */
    publishFrame(t0, t1) {
      let w = Math.min(ex.emu_framebuffer_width() | 0, MAX_W);
      let h = Math.min(ex.emu_framebuffer_height() | 0, MAX_H);
      let gpuState = null;
      let copyUs = 0;
      if (rasterApplied && !netplayActive()) {
        const tCopy = performance.now();
        gpuState = GR.readStateFromWasm(ex);
        /* Estáticos por geração (Neo Geo/Capcom/Konami) no single-thread:
           leitura direta 1x quando a geração muda. */
        if (gpuState && gpuState.staticGen && gpuRaster &&
            gpuRaster.staticGenFor(gpuState.kind) !==
              gpuState.staticGen && GR.readStaticFromWasm) {
          const stat = GR.readStaticFromWasm(ex);
          if (stat) gpuRaster.setStatic(stat.kind, stat.gen,
            stat.buffers);
        }
        copyUs = Math.round((performance.now() - tCopy) * 1000);
        if (gpuState) {
          w = gpuState.width;
          h = gpuState.height;
        } else {
          /* Estado não veio: desliga e cai p/ CPU declarado do
             próximo quadro (este sai com o fb anterior). */
          rasterApplied = false;
          if (typeof ex.emu_gpu_raster_set_enabled === 'function') {
            ex.emu_gpu_raster_set_enabled(0);
          }
          handleRasterRefused('estado do raster GPU não veio do ' +
            'core — voltando p/ raster CPU wasm');
        }
      }
      if (!gpuState) {
        const stride = typeof ex.emu_framebuffer_stride === 'function' ? ex.emu_framebuffer_stride() | 0 : w * 4;
        const src = new Uint8Array(memory.buffer, ex.emu_framebuffer_ptr() >>> 0, stride * h);
        if (stride === w * 4) host.fb.set(src.subarray(0, w * h * 4));
        else for (let y = 0; y < h; y++) host.fb.set(src.subarray(y * stride, y * stride + w * 4), y * w * 4);
      }
      if (typeof ex.emu_audio_ptr === 'function' && typeof ex.emu_audio_frames === 'function') {
        const frames = Math.max(0, ex.emu_audio_frames() | 0);
        if (frames > 0) {
          const samples = new Float32Array(memory.buffer, ex.emu_audio_ptr() >>> 0, frames * 2);
          audio.pushChunk(samples, typeof ex.emu_audio_rate === 'function' ? ex.emu_audio_rate() : 48000);
        }
      }
      return { w, h, gpuState, copyUs,
        rasterKind: gpuState ? gpuState.kind : 0,
        emuUs: typeof ex.emu_emu_us === 'function' ? ex.emu_emu_us() | 0 : Math.round((t1 - t0) * 1000),
        renderUs: gpuState ? 0
          : typeof ex.emu_render_us === 'function' ? ex.emu_render_us() | 0 : 0 };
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
    setGpuRaster() {
      return { applied: false, kind: 0,
        reason: 'demonstração sem core wasm: raster CPU' };
    },
    saveInfo() { return null; },
    saveDirty() { return false; },
    readSave() { return null; },
    markSaveSaved() {},
    importSave() { throw new Error('demonstração sem save'); },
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
      return { w: W, h: H, gpuState: null, rasterKind: 0,
        emuUs: Math.round((t1 - t0) * 1000),
        renderUs: Math.round((t2 - t1) * 1000) };
    }
  };
}

/* ================================================================== */
/* Worker + SAB (caminho principal com COOP/COEP)                     */
/* ================================================================== */
const workerHost = {
  worker: null, sab: null, header: null, input: null, fbSab: null,
  rangeSab: null,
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
    return PLAN.threadMode === 'worker' &&
      window.crossOriginIsolated === true &&
      typeof SharedArrayBuffer !== 'undefined' &&
      typeof Worker !== 'undefined' && typeof Atomics !== 'undefined';
  },
  _readyWaiters: [],
  waitReady(timeoutMs) {
    if (state.workerReady) return Promise.resolve();
    return withTimeout(new Promise((resolve, reject) => {
      this._readyWaiters.push({ resolve, reject });
    }), timeoutMs || 6000, 'worker de emulação responder (ready)');
  },
  init() {
    this.sab = new SharedArrayBuffer(SAB_BYTES);
    this.header = new Int32Array(this.sab, 0, 64);
    this.input = new Int32Array(this.sab, 256, 64);
    this.fbSab = new Uint8Array(this.sab, FB_OFFSET, MAX_W * MAX_H * 4);
    this.rangeSab = new Uint8Array(this.sab, RANGE_OFFSET, RANGE_BYTES);
    this.worker = new Worker(new URL('worker.js', location.href));
    this.worker.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.type === 'ready') {
        state.workerReady = true;
        diagLog('worker de emulação pronto (SAB ' +
          Math.round(SAB_BYTES / 1048576 * 10) / 10 + ' MiB)');
        const waiters = this._readyWaiters.splice(0);
        for (const w of waiters) w.resolve();
      } else if (msg.type === 'opened') {
        diagLog('worker abriu o jogo: kind=' + msg.kind +
          ' sistema=' + msg.system);
        setStage('primeiro-quadro');
        state.coreKind = msg.kind;
        state.netplayGameCap = (typeof msg.netplayMaxPlayers === 'number' &&
            msg.netplayMaxPlayers >= 2) ? msg.netplayMaxPlayers : null;
        netplayUi.syncPlayersControl();
        setStatus((msg.kind === 'wasm' ? 'rodando: ' : 'DEMONSTRAÇÃO (sem core wasm): ') +
          state.gameName + ' [' + msg.system + '] · raster ' +
          (msg.rasterApplied ? 'GPU WebGPU (compute) [F9]'
            : 'CPU wasm [F9]') +
          ' · apresentação ' +
          GR.presenterLabel(state.axes, state.activePresenterId) +
          ' [Shift+F9]');
        /* Pedido GPU recusado na abertura: eixo raster cai p/
           CPU declarado, apresentação intacta. */
        if (msg.rasterWanted && !msg.rasterApplied && !netplayActive()) {
          handleRasterRefused(msg.rasterReason);
        }
        const pendingSave = workerHost._pendingNdsSave;
        workerHost._pendingNdsSave = null;
        activateNdsSaveSession(pendingSave ? pendingSave.session : null,
          msg.saveInfo || null);
        workerHost._settleOpenWaiters(null);
      } else if (msg.type === 'nds-save-dirty') {
        noteNdsSaveDirty();
      } else if (msg.type === 'nds-save-reply') {
        const pending = ndsSavePending.get(msg.id);
        if (pending) {
          ndsSavePending.delete(msg.id);
          if (msg.error) pending.reject(new Error(msg.error));
          else pending.resolve(msg.value);
        }
      } else if (msg.type === 'gpu-raster-status') {
        handleRasterStatus(msg.wanted, msg.applied, msg.reason);
      } else if (msg.type === 'gpu-raster-static') {
        /* ROM gráfica estática (Neo Geo/Capcom/Konami) p/ ficar residente na
           GPU; quadros da geração nova já apresentavam pulados
           declarados até ela chegar. */
        if (gpuRaster && !gpuRaster.lost) {
          try {
            const bytes = gpuRaster.setStatic(msg.kind, msg.gen,
              msg.buffers.map((b) => new Uint8Array(b)));
            if (bytes) setStatus('raster GPU: ROM gráfica ' +
              'residente na GPU (' +
              (bytes / 1048576).toFixed(1).replace('.', ',') +
              ' MiB, 1x por jogo/banco)');
          } catch (e) {
            forceRasterCpu('raster GPU: ROM gráfica não subiu (' +
              (e && e.message ? e.message : e) + ') — segue CPU wasm');
            sendRasterToCore();
          }
        }
      } else if (msg.type === 'ps1-frame') {
        /* Primitivas do PS1 (kind=9) na fila ordenada; o
           header do SAB só anuncia seq/dims/tempos. Overflow
           do gravador: aplica o que veio e volta p/ CPU
           declarado (worker baixa a VRAM ao desligar). */
        const frame = { kind: GR.KIND.ps1, seq: msg.seq,
          gen: msg.gen, width: msg.width, height: msg.height,
          scan: msg.scan, overflow: msg.overflow,
          cmds: new Uint32Array(msg.cmds),
          pokes: new Uint32Array(msg.pokes),
          batches: new Uint32Array(msg.batches),
          base: msg.base ? new Uint8Array(msg.base) : null };
        ps1Queue.push(frame);
        ps1LastFrame = frame;
        if (msg.overflow && state.axes.raster === 'gpu') {
          forceRasterCpu('raster GPU do PS1 estourou o ' +
            'gravador de primitivas — segue CPU wasm');
          sendRasterToCore();
          setStatus(state.rasterNote + ' · apresentação intacta: ' +
            GR.presenterLabel(state.axes, state.activePresenterId));
        }
      } else if (msg.type === 'ps1-sync') {
        handlePs1Sync(msg);
      } else if (msg.type === 'disc-range') {
        handleDiscRangeRead(msg);
      } else if (msg.type === 'psp-frame') {
        /* Quadro gravado do GE (kind=12) na fila ordenada; o
           header do SAB só anuncia seq/dims/tempos. Oom do
           gravador: aplica o que veio e volta p/ CPU
           declarado (worker baixa a VRAM ao desligar). */
        const frame = { kind: GR.KIND.psp, seq: msg.seq,
          gen: msg.gen, width: msg.width, height: msg.height,
          disp: msg.disp, oom: msg.oom };
        for (const n of ['cmd', 'prims', 'states', 'tileStart',
            'tileList', 'xfer', 'texData', 'texUp', 'clutData',
            'clutUp']) frame[n] = new Uint32Array(msg[n]);
        pspQueue.push(frame);
        pspLastFrame = frame;
        if (msg.oom && state.axes.raster === 'gpu') {
          forceRasterCpu('raster GPU do PSP: gravador do GE ' +
            'sem memória — segue CPU wasm');
          sendRasterToCore();
          setStatus(state.rasterNote + ' · apresentação intacta: ' +
            GR.presenterLabel(state.axes, state.activePresenterId));
        }
      } else if (msg.type === 'psp-sync') {
        handlePspSync(msg);
      } else if (msg.type === 'psp-reset') {
        pspQueue = [];
        pspLastFrame = null;
        if (pspRaster) pspRaster.invalidate();
        pspAck(msg.seq || 0); // destrava o backpressure
      } else if (msg.type === 'ps1-reset') {
        ps1Queue = [];
        ps1LastFrame = null;
        if (ps1Raster) ps1Raster.invalidate();
        ps1Ack(msg.seq || 0); // destrava o backpressure
      } else if (msg.type === 'demo') {
        state.coreKind = 'demo';
        const pendingDemo = workerHost._pendingNdsSave;
        workerHost._pendingNdsSave = null;
        activateNdsSaveSession(pendingDemo ? pendingDemo.session : null,
          null);
        diagLog('worker sem core wasm: ' + msg.text);
        setStatus('erro: ' + msg.text +
          ' Abra o Diagnóstico p/ ver as tentativas.', true);
        showDiagPanel();
      } else if (msg.type === 'error') {
        state.coreKind = 'erro';
        workerHost._pendingNdsSave = null;
        activateNdsSaveSession(null, null);
        diagLog('erro do worker/core: ' + msg.text);
        setStatus('erro: ' + msg.text +
          ' (etapa: ' + bootStage.stage + ') — abra o Diagnóstico.', true);
        showDiagPanel();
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
      } else if (msg.type === 'np-sync-out') {
        if (netplayUi.session) netplayUi.session.sendSync(
          msg.toMask, new Uint8Array(msg.bytes));
      } else if (msg.type === 'np-stats') {
        if (netplayUi.session) {
          netplayUi.session.noteCoreStats(msg.stats);
          if (msg.stats && msg.stats.sync) netplayUi.session._noteSyncPhase(
            msg.stats.sync.phase, msg.stats.sync.progress,
            msg.stats.sync.target);
        }
      } else if (msg.type === 'np-error') {
        if (netplayUi.session) netplayUi.session.noteCoreError(msg.code);
      } else if (msg.type === 'log') {
        diagLog('[worker] ' + msg.text);
      }
    };
    this.worker.onerror = (e) => {
      const text = (e && e.message) || 'worker morreu sem mensagem ' +
        '(script recusado neste Chromium?)';
      diagLog('erro no worker: ' + text);
      const waiters = this._readyWaiters.splice(0);
      for (const w of waiters) w.reject(new Error(text));
      workerHost._settleOpenWaiters(new Error(text));
      setStatus('erro no worker: ' + text +
        ' — abra o Diagnóstico; recarregar cai p/ single-thread ' +
        'se o worker não responder.', true);
    };
    this.worker.postMessage({ type: 'init', sab: this.sab });
  },
  _pendingNdsSave: null,
  open(system, gameBuffer, biosBytes, wasmUrls, saveBytes) {
    const biosBuffer = biosBytes ? biosBytes.slice().buffer : null;
    const saveBuffer = saveBytes && saveBytes.length
      ? saveBytes.slice().buffer : null;
    const transfer = [gameBuffer];
    if (biosBuffer) transfer.push(biosBuffer);
    if (saveBuffer) transfer.push(saveBuffer);
    state.lastFrameSeq = -1;
    state.lastFrame = null;
    this.tornRepeats = 0;
    /* Eixo F9 p/ este jogo: pedido + aplicar já (fora do
       netplay). No netplay o pedido fica guardado no worker e
       só aplica depois do np-end. */
    this.worker.postMessage(
      { type: 'open', system, game: gameBuffer, bios: biosBuffer,
        save: saveBuffer, wasmUrls,
        gpuRasterWanted: state.axes.raster === 'gpu',
        gpuRasterApply: !netplayActive() }, transfer);
  },
  /* Disco sob demanda: só o descritor (nome + tracks) vai ao
     worker; os bytes vêm depois, intervalo a intervalo, pelo
     pedido disc-range (handleDiscRangeRead). */
  openDisc(system, descriptorBytes, biosBytes, wasmUrls, saveBytes) {
    const biosBuffer = biosBytes ? biosBytes.slice().buffer : null;
    const saveBuffer = saveBytes && saveBytes.length
      ? saveBytes.slice().buffer : null;
    const descBuffer = descriptorBytes.buffer.slice(
      descriptorBytes.byteOffset,
      descriptorBytes.byteOffset + descriptorBytes.byteLength);
    const transfer = [descBuffer];
    if (biosBuffer) transfer.push(biosBuffer);
    if (saveBuffer) transfer.push(saveBuffer);
    state.lastFrameSeq = -1;
    state.lastFrame = null;
    this.tornRepeats = 0;
    this.worker.postMessage(
      { type: 'open', system, discDescriptor: descBuffer,
        bios: biosBuffer, save: saveBuffer, wasmUrls,
        gpuRasterWanted: state.axes.raster === 'gpu',
        gpuRasterApply: !netplayActive() }, transfer);
  },
  setPaused(paused) { this.worker.postMessage({ type: 'pause', paused }); },
  resetPacing() { if (this.worker) this.worker.postMessage({ type: 'reset-pacing' }); },
  writeInput(buttons, ax, ay, rx, ry) {
    Atomics.store(this.input, 0, buttons);
    Atomics.store(this.input, 1, Math.round(ax * 1000));
    Atomics.store(this.input, 2, Math.round(ay * 1000));
    // [9..10] stick direito P1 (C-stick GameCube/PS2)
    Atomics.store(this.input, 9, Math.round((rx || 0) * 1000));
    Atomics.store(this.input, 10, Math.round((ry || 0) * 1000));
    // [6..8] stylus do NDS (contrato em worker.js)
    Atomics.store(this.input, 6, stylus.down ? 1 : 0);
    Atomics.store(this.input, 7, stylus.x | 0);
    Atomics.store(this.input, 8, stylus.y | 0);
  },
  /* Se há quadro novo, copia p/ staging comum e devolve tempos;
     senão null (o canvas segura o quadro anterior). Quadro de
     raster GPU (header [12]=kind>0): a região do fb traz o
     ESTADO empacotado ([13]=bytes) e o retorno traz gpuState
     desempacotado (views do staging — writeBuffer copia na
     hora; readback copia antes do await).

     Seqlock (header [25], contrato em worker.js): ímpar =
     worker escrevendo fb/estado + metadados; par = íntegro.
     Só aceita cópia com [25] par e IGUAL antes/depois e [0]
     igual — metadados (dims/kind/bytes/ms) lidos dentro da
     mesma janela. Cópia disputada é DESCARTADA e relida (máx.
     4 tentativas); se a rajada de catch-up não deixar janela
     limpa, devolve null SEM consumir o seq, conta em
     tornRepeats (overlay declara) e o próximo rAF pega o mais
     novo inteiro. Nunca aceita quadro rasgado: era o buraco
     que misturava VRAM/CGRAM de rodadas diferentes (magenta/
     garble/HUD) — o seq [0] sozinho não bastava, porque ele
     só sobe DEPOIS da escrita: copiar durante a escrita
     passava no teste de seq, e a 2ª tentativa aceitava de
     qualquer jeito. */
  tornRepeats: 0,
  pollFrame() {
    let sawNew = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const lock = Atomics.load(this.header, 25);
      const seq = Atomics.load(this.header, 0);
      if (seq === state.lastFrameSeq) return null;
      sawNew = true;
      if (lock & 1) continue; // escrevendo: não copia por cima
      const w = Math.min(Atomics.load(this.header, 1), MAX_W);
      const h = Math.min(Atomics.load(this.header, 2), MAX_H);
      const rasterKind = Atomics.load(this.header, 12) | 0;
      const meta = {
        emuUs: Atomics.load(this.header, 3),
        renderUs: Atomics.load(this.header, 4),
        // pacing (contrato worker.js): [9] alvo Hz x100,
        // [10] dívida de catch-up descartada, [11] quadros
        // emulados no total (fps do jogo, não do display)
        targetHz: Atomics.load(this.header, 9) / 100,
        droppedFrames: Atomics.load(this.header, 10),
        emulatedTotal: Atomics.load(this.header, 11)
      };
      const stable = () =>
        Atomics.load(this.header, 25) === lock &&
        Atomics.load(this.header, 0) === seq;
      if (w <= 0 || h <= 0) {
        if (!stable()) continue;
        state.lastFrameSeq = seq;
        return null;
      }
      if (rasterKind === GR.KIND.ps1 ||
          rasterKind === GR.KIND.psp) {
        /* PS1/PSP: [13] = seq na fila ordenada (postMessage).
           Se a mensagem ainda não chegou, espera o próximo
           rAF sem consumir o seq do SAB. Metadados só valem
           com o seqlock estável, igual aos outros kinds. */
        const queueSeq = Atomics.load(this.header, 13) | 0;
        if (!stable()) continue;
        const lastQ = rasterKind === GR.KIND.ps1
          ? ps1LastFrame : pspLastFrame;
        if (!lastQ || lastQ.seq < queueSeq)
          return null;
        state.lastFrameSeq = seq;
        return { fb: this.staging, w, h, gpuState: lastQ,
                 rasterKind, ...meta, renderUs: 0 };
      }
      const stateBytes = rasterKind
        ? Math.min(Atomics.load(this.header, 13) | 0, this.staging.length)
        : 0;
      const bytes = rasterKind ? stateBytes : w * h * 4;
      if (bytes <= 0) {
        if (!stable()) continue;
        state.lastFrameSeq = seq;
        return null;
      }
      this.staging.set(this.fbSab.subarray(0, bytes));
      if (!stable()) continue; // rasgou: descarta e relê inteiro
      state.lastFrameSeq = seq;
      const gpuState = rasterKind
        ? GR.unpackState(this.staging.subarray(0, stateBytes),
            rasterKind, h, w) // w: Mega Drive 256/320
        : null;
      return { fb: this.staging, w, h, gpuState, rasterKind, ...meta };
    }
    /* Rajada sem janela limpa: repete o anterior declarado
       (canvas segura; overlay conta) e NÃO consome o seq —
       o próximo rAF apresenta o mais novo íntegro. */
    if (sawNew) this.tornRepeats++;
    return null;
  }
};

/* ================================================================== */
/* Abrir jogo                                                          */
/* ================================================================== */
/* ================================================================== */
/* Disco sob demanda (biblioteca PSP/PS1/Saturn/PS2/GameCube)         */
/* O core no worker pede intervalos exatos; aqui a main busca só       */
/* esses bytes por HTTP Range (disc-range.js: 206 conferido, cache    */
/* LRU memória + OPFS, contadores) e entrega pela região Range do     */
/* SAB. Leitura sequencial (corrida/streaming) dispara prefetch       */
/* limitado dos próximos blocos em segundo plano — janela adaptativa, */
/* nunca o arquivo inteiro — e a espera-disco é medida separada       */
/* (média/pior por período + hits de prefetch) p/ overlay/log.        */
/* ================================================================== */
function discStats() {
  if (!state.discRange || !window.DiscRange) return null;
  return DiscRange.sumStats(state.discRange.readers);
}
/* Medidor espera-disco: fecha o período (~1 s) mesmo com o
   overlay resumido/oculto, guarda a linha p/ o overlay
   completo e loga só período com espera relevante já jogando
   (na abertura esperar disco é o esperado, sem spam). */
function sampleDiscWait(now) {
  const session = state.discRange;
  if (!session || !window.DiscRange ||
      typeof DiscRange.takeWaitPeriod !== 'function') return;
  if (now - (session.waitSampleAt || 0) < 1000) return;
  session.waitSampleAt = now;
  const period = DiscRange.takeWaitPeriod(session.readers);
  if (!period.reads) return;
  session.waitLine = DiscRange.waitLine(period);
  if (!session.opening && period.maxMs >= 34)
    diagLog(session.waitLine);
}
function discProgressStatus() {
  const session = state.discRange;
  if (!session || !session.opening) return;
  const now = performance.now();
  if (now - session.lastStatusAt < 250) return;
  session.lastStatusAt = now;
  const stats = discStats();
  if (stats) {
    setStatus('abrindo sob demanda: ' + session.name + ' · ' +
      DiscRange.statsLine(stats) + ' · Esc cancela');
  }
}
async function handleDiscRangeRead(msg) {
  const session = state.discRange;
  const reader = session && session.readers[msg.fileId];
  let ok = false;
  try {
    if (!reader) throw new Error('leitor Range desconhecido: ' + msg.fileId);
    const bytes = await reader.read(msg.offset, msg.len);
    if (bytes.length !== msg.len) throw new Error('intervalo curto');
    workerHost.rangeSab.set(bytes);
    ok = true;
  } catch (e) {
    console.log('[disc-range]', e && e.message ? e.message : e);
    if (session) session.lastError = e && e.message ? e.message : String(e);
  }
  if (!workerHost.header) return;
  /* Só responde ao pedido corrente (cancelar/trocar de jogo
     invalida o id no worker). */
  if (Atomics.load(workerHost.header, 19) !== msg.id) return;
  Atomics.store(workerHost.header, 24, ok ? msg.len : 0);
  Atomics.store(workerHost.header, 18, ok ? 2 : 3);
  Atomics.notify(workerHost.header, 18);
  discProgressStatus();
}
function cancelDiscRange() {
  const session = state.discRange;
  if (!session) return false;
  for (const reader of session.readers) reader.cancel();
  if (workerHost.header &&
      Atomics.load(workerHost.header, 18) === 1) {
    Atomics.store(workerHost.header, 24, 0);
    Atomics.store(workerHost.header, 18, 3);
    Atomics.notify(workerHost.header, 18);
  }
  setStatus('disco sob demanda cancelado: ' + session.name +
    ' (intervalos já lidos ficam no cache p/ retomar)');
  return true;
}

function wasmUrlsFor(system) {
  const override = new URLSearchParams(location.search).get('wasm');
  if (override) return [new URL(override, location.href).href];
  /* Por capacidade: SIMD+bulk -> emulator.wasm; Safari/iOS antigo
     (sem SIMD) -> emulator-base.wasm primeiro. Cada um também na
     forma .gz.b64 do GitHub Pages; o outro é fallback. */
  const files = PLAN.wasmOrder ||
    (COMPAT ? COMPAT.wasmFileOrder(WASM_DETECT)
      : ['emulator-base.wasm', 'emulator.wasm']);
  const urls = [];
  for (const f of files) {
    urls.push(new URL(f + '.gz.b64', location.href).href);
    urls.push(new URL(f, location.href).href);
  }
  return urls;
}
function detectSystem(fileName, bytes) {
  const chosen = els.selSystem.value;
  if (chosen !== 'auto') return chosen;
  /* Conteúdo antes de extensão: .iso de PSP do explorador
     local era classificado ps1 (extensão ambígua) e a casca
     pedia BIOS de PS1/overlay errado, mesmo o core farejando.
     PSP_GAME/UMD_DATA.BIN na raiz ISO9660 (ou magic CSO/PBP)
     decide — qualquer nome/pasta. */
  if (bytes && window.DiscClassify &&
      DiscClassify.isPspImage(bytes, fileName)) return 'psp';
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
  /* Grava o save do jogo atual antes de trocar: reabrir o mesmo
     jogo não pode carregar o guardado velho por cima do progresso. */
  await flushNdsSaveNow('trocar de jogo');
  if (netplayUi.session && !opts.keepNetplay) {
    netplayUi.disconnect(); // jogo novo: sala antiga cai
  }
  if (!opts.disc && state.discRange) {
    /* Trocou p/ jogo sem disco sob demanda: cancela leitores
       (fila/fetch de prefetch do jogo anterior param já) e
       acorda uma leitura bloqueada no worker, se houver. */
    cancelDiscRange();
    state.discRange = null;
  }
  state.gameName = name;
  state.system = system;
  state.netplayGameCap = null; // core do jogo novo ainda não disse
  updateNdsLayoutBtn();
  netplayUi.syncPlayersControl();
  if (!opts.temporary) recordRecent(name, system);
  else state.currentRom = null; // temporário não aponta p/ catálogo/Recentes
  // Metadados p/ netplay (SNES/NES/Mega Drive/N64/PS1/Saturn/NDS/PSP/arcades): SHA-256 + bytes
  // (até 50 MiB; acima, só meta/hash p/ anunciar e bloquear a
  // transferência). Temporário recebido não guarda bytes.
  state.gameMeta = null;
  if (!opts.disc && window.Netplay &&
      window.Netplay.isNetplaySystem(system)) {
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
  state.framesPresented = 0;
  state.emuMs = 0; state.renderMs = 0; state.apresMs = 0;
  setStage('bios');
  diagLog('abrindo ' + name + ' [' + system + '] em ' +
    state.threadMode + ' (' + state.threadReason + ')');
  resetPacingCounters(); // jogo novo: deadline e contadores do zero
  /* Eixo F9 p/ este sistema (GPU onde existe, ou a preferência
     do usuário); eixo de apresentação fica como está. */
  refreshAxesForSystem(system);
  state.lastFrame = null;
  state.frameToken++;
  state.readbackSkipped = 0;
  ps1Queue = [];
  ps1LastFrame = null;
  if (ps1Raster) ps1Raster.invalidate();
  pspQueue = [];
  pspLastFrame = null;
  if (pspRaster) pspRaster.invalidate();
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

  let preparedSave = null;
  try {
    preparedSave = await prepareNdsSave(gameBuffer, system, opts);
  } catch (e) {
    diagLog('save NDS: preparar persistência falhou (' + e.message +
      ') — jogo abre sem save guardado nesta sessão');
    setStatus('aviso: save NDS não pôde ser preparado (' +
      e.message + ')', true);
  }

  setStage('audio');
  /* Áudio com teto: se pendurar, o jogo abre mesmo assim e o
     áudio se resolve em segundo plano/fallback declarado. */
  await withTimeout(
    audio.start(state.threadMode === 'worker' ? workerHost.sab : null),
    5000, 'iniciar áudio').catch((e) => {
      diagLog('áudio não iniciou a tempo (' + e.message +
        '): abrindo o jogo sem esperar');
      if (state.audioMode === 'mudo') state.audioMode = 'buffer';
    });
  els.dropzone.hidden = true;
  setStage(opts.disc ? 'disco-range' : 'abrir-jogo');

  if (state.threadMode === 'worker') {
    /* Sempre aguardar a confirmação (com teto): abertura que não
       confirma vira erro nomeado + diagnóstico, nunca 0,00 ms. */
    const opened = workerHost.waitOpened(opts.disc ? 180000 : 60000);
    if (opts.disc) {
      workerHost._pendingNdsSave = preparedSave;
      workerHost.openDisc(system, opts.disc.descriptor, biosBytes,
        wasmUrlsFor(system),
        preparedSave ? preparedSave.saveBytes : null);
    } else {
      workerHost._pendingNdsSave = preparedSave;
      workerHost.open(system, gameBuffer, biosBytes, wasmUrlsFor(system),
        preparedSave ? preparedSave.saveBytes : null);
    }
    try {
      await opened;
    } catch (e) {
      state.coreKind = 'erro';
      workerHost._pendingNdsSave = null;
      activateNdsSaveSession(null, null);
      diagLog('worker não abriu ' + name + ': ' + e.message +
        ' (etapa: ' + bootStage.stage + ')');
      setStatus('erro: o worker não abriu "' + name + '" (' + e.message +
        '). Etapa: ' + bootStage.stage +
        '. Abra o Diagnóstico e tente de novo; se repetir, ' +
        'recarregue a página.', true);
      showDiagPanel();
      if (opts.awaitOpened) throw e;
    }
  } else if (opts.disc) {
    state.coreKind = 'erro';
    activateNdsSaveSession(null, null);
    setStatus('erro: disco sob demanda exige worker+SAB ' +
      '(crossOriginIsolated); neste modo single-thread ele não ' +
      'lê bloqueando — iPhone antigo/iOS 15 sem SAB fica sem ' +
      'sob demanda, só download inteiro escolhido à mão');
    if (opts.awaitOpened) throw new Error('disco sob demanda sem worker+SAB');
  } else {
    try {
      await singleHost.open(system, new Uint8Array(gameBuffer), biosBytes,
        wasmUrlsFor(system),
        preparedSave ? preparedSave.saveBytes : null);
      activateNdsSaveSession(preparedSave ? preparedSave.session : null,
        singleHost.core && singleHost.core.saveInfo
          ? singleHost.core.saveInfo() : null);
      const npCore = singleHost.core && singleHost.core.netplay;
      state.netplayGameCap = (npCore && npCore.supported &&
          npCore.supported() && npCore.maxPlayers)
        ? npCore.maxPlayers() : null;
      netplayUi.syncPlayersControl();
      setStage('primeiro-quadro');
      if (state.coreKind === 'wasm') {
        setStatus('rodando: ' + name + ' [' + system + '] — single-thread (' +
          state.threadReason + ')');
      }
    } catch (e) {
      state.coreKind = 'erro';
      activateNdsSaveSession(null, null);
      diagLog('erro ao abrir (single-thread): ' + e.message);
      setStatus('erro ao abrir: ' + e.message +
        ' (etapa: ' + bootStage.stage + ') — abra o Diagnóstico.', true);
      showDiagPanel();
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
  const bytes = COMPAT ? await COMPAT.readBlobBytes(file)
    : new Uint8Array(await file.arrayBuffer());
  /* Classifica DEPOIS de ler: disco é pelo conteúdo, não pelo
     nome (ver detectSystem/disc-classify.js). */
  const system = forcedSystem || detectSystem(file.name, bytes);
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
  ['megadrive', 'MEGA DRIVE', 'megadriver', true],
  ['nds', 'NDS', 'nds', true],
  ['gamecube', 'GAMECUBE', 'gamecube', true]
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
      (['n64', 'saturn', 'psp', 'ps2', 'ps1', 'nds', 'gamecube'].includes(g.system)
        ? ' · interpretador na web' : '');
    const name = document.createElement('span');
    name.className = 'g-name';
    name.textContent = g.name;
    const meta = document.createElement('span');
    meta.className = 'g-meta';
    meta.textContent = (g.maxPlayers || 2) + 'P · ' +
      String(g.rom).split('/').pop() +
      (g.size > 1048576 ? ' · ' + (g.size / 1048576).toFixed(1)
        .replace('.', ',') + ' MiB' : '') +
      (window.DiscRange && DiscRange.isDiscSystem(g.system)
        ? ' · sob demanda' : '');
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
    setStage('biblioteca');
    const resp = await withTimeout(
      fetch(catalogServer() + '/games.json', { mode: 'cors' }),
      20000, 'baixar catálogo do servidor');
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
        size: g.size || 0, // servidor revisado; 0 = antigo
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
/* Erro cru do fetch do navegador em pt-BR p/ a tela, com o
   detalhe original entre colchetes p/ diagnóstico. */
function friendlyFetchError(e) {
  const msg = String((e && e.message) || e || '');
  if (/failed to fetch|illegal invocation|networkerror|load failed/i
      .test(msg)) {
    return 'falha de rede ou servidor inacessível — confira a ' +
      'conexão e se o servidor de jogos está no ar [' + msg + ']';
  }
  return msg;
}
async function fetchWithProgress(url, label) {
  setStage('baixar-jogo');
  diagLog('baixando jogo: ' + label);
  const resp = await withTimeout(fetch(url, { mode: 'cors' }),
    30000, 'conectar p/ baixar ' + label);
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
/* Abre jogo de disco da biblioteca sob demanda: probe Range
   206 em cada arquivo/track, descritor p/ o core e abertura
   aguardada (progresso = bytes lidos, Esc cancela; intervalos
   ficam no cache OPFS/memória p/ retomar). .cue Saturn abre
   todas as tracks; PS1/PS2 só a de dados (o Disc deles é
   imagem única, CD-DA extra declarado). */
async function openCatalogDiscRange(game, bios) {
  setStage('disco-range');
  const cache = await withTimeout(DiscRange.createOpfsCache(), 3000,
    'cache OPFS do disco sob demanda').catch((e) => {
      diagLog('disco sob demanda: ' + e.message +
        ' — cache só em memória, declarado');
      return null;
    });
  const readers = [];
  const onProgress = () => discProgressStatus();
  const mkReader = (rom, expectedSize) => {
    const reader = new DiscRange.RangeReader(romUrl(rom), {
      expectedSize: expectedSize || 0,
      cache,
      onProgress
    });
    readers.push(reader);
    return reader;
  };
  if (state.discRange) {
    /* Outro disco estava aberto: prefetch/fetch dele param
       antes de a sessão nova assumir (status é sobrescrito
       já abaixo pela abertura nova). */
    cancelDiscRange();
    state.discRange = null;
  }
  state.discRange = {
    name: game.name,
    system: game.system,
    readers,
    opening: true,
    lastStatusAt: 0,
    lastError: '',
    waitLine: '',
    waitSampleAt: 0,
    cacheKind: cache ? 'OPFS' : 'memória (sem OPFS gravável neste navegador)'
  };
  try {
    setStatus('abrindo sob demanda: ' + game.name +
      ' · conferindo HTTP Range no servidor… · Esc cancela');
    const tracks = []; // {reader,isAudio,pregap}
    if (/\.cue$/i.test(game.rom)) {
      const cueReader = mkReader(game.rom, game.size || 0);
      await cueReader.probe();
      if (cueReader.total > 1024 * 1024)
        throw new Error('.cue grande demais (' + cueReader.total + ' bytes)');
      const cueBytes = await cueReader.read(0, cueReader.total);
      const cueText = new TextDecoder().decode(cueBytes);
      const parsed = DiscRange.parseCue(cueText);
      if (!parsed.length) throw new Error('.cue sem tracks reconhecíveis');
      const dir = game.rom.replace(/\\/g, '/')
        .split('/').slice(0, -1).join('/');
      const chosen = game.system === 'saturn' ? parsed : [parsed[0]];
      if (game.system !== 'saturn' && parsed.length > 1) {
        setStatus('aviso: ' + game.name + ' tem ' + parsed.length +
          ' tracks; sob demanda só a de dados nesta etapa ' +
          '(CD-DA extra fora, declarado)');
      }
      /* O leitor do .cue sai da sessão: contadores dele já
         entraram no progresso, mas o core só pede tracks. */
      readers.splice(readers.indexOf(cueReader), 1);
      cueReader.cancel(); // .cue já lido: nada dele em segundo plano
      const cueStats = cueReader.stats;
      for (const track of chosen) {
        const file = String(track.file).split(/[\\/]/).pop();
        const rom = (dir ? dir + '/' : '') + file;
        const reader = mkReader(rom, 0);
        await reader.probe();
        tracks.push({
          reader,
          isAudio: !!track.isAudio,
          pregap: track.pregapSectors || 0
        });
      }
      /* Reaproveita os bytes do .cue nos contadores da sessão
         (transferidos de verdade, não escondidos). */
      if (tracks.length) {
        tracks[0].reader.stats.requests += cueStats.requests;
        tracks[0].reader.stats.range206 += cueStats.range206;
        tracks[0].reader.stats.bytesTransferred +=
          cueStats.bytesTransferred;
      }
    } else {
      const reader = mkReader(game.rom, game.size || 0);
      await reader.probe();
      /* Conteúdo decide, não core/pasta/extensão do catálogo:
         servidor antigo classifica .iso de PSP como ps1.
         Sonda Range mínima (magic+PVD+raiz, contada nos
         contadores) e corrige p/ psp antes de abrir — sem
         baixar o arquivo. BIOS de PS1 já resolvida é
         descartada na correção. */
      if (game.system !== 'psp' && window.DiscClassify) {
        const fileName0 = game.rom.split('/').pop();
        const isPsp = await DiscClassify.probePspImage(
          (off, len) => off >= reader.total
            ? Promise.resolve(new Uint8Array(0))
            : reader.read(off, Math.min(len, reader.total - off)),
          fileName0);
        if (isPsp) {
          diagLog('catálogo dizia ' + game.system + ', conteúdo é PSP' +
            ' (PSP_GAME/UMD_DATA.BIN ou magic): corrigindo p/ psp');
          game.system = 'psp';
          game.core = 'psp';
          state.discRange.system = 'psp';
          bios = null;
          setStatus('conteúdo é PSP (o catálogo dizia outro sistema): ' +
            'abrindo como PSP sob demanda…');
        } else {
          const unsupported =
            DiscRange.unsupportedFormatReason(game.system, game.rom);
          if (unsupported) throw new Error(unsupported);
        }
      }
      tracks.push({ reader, isAudio: false, pregap: 0 });
    }
    const fileName = game.rom.split('/').pop();
    const lines = [fileName];
    tracks.forEach((track, i) => {
      lines.push(i + ' ' + track.reader.total + ' ' +
        (track.isAudio ? 1 : 0) + ' ' + track.pregap);
    });
    const descriptor = new TextEncoder().encode(lines.join('\n'));
    state.currentRom = game.rom;
    discProgressStatus();
    await openGameBytes(fileName, new ArrayBuffer(0), game.system,
      bios, { awaitOpened: true, disc: { descriptor },
        saveId: game.rom + '|' + (game.size || 0) });
    state.discRange.opening = false;
    const stats = discStats();
    setStatus('rodando sob demanda: ' + game.name + ' · ' +
      DiscRange.statsLine(stats) + ' · cache ' +
      state.discRange.cacheKind);
  } catch (e) {
    state.discRange.opening = false;
    /* Abertura falhou/cancelada: nenhum prefetch continua
       baixando em segundo plano (cache fica p/ retomar). */
    for (const reader of state.discRange.readers) reader.cancel();
    const detail = state.discRange.lastError &&
      !String(e.message || '').includes(state.discRange.lastError)
      ? ' (' + state.discRange.lastError + ')' : '';
    throw new Error(e.message + detail);
  }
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
    /* Disco (PSP/PS1/Saturn/PS2): sob demanda por HTTP Range,
       nunca o arquivo inteiro calado. Formato sem acesso
       aleatório neste core (CHD, CSO/PBP fora do PSP) é erro
       declarado com alternativa. Sem worker+SAB (single-thread,
       iPhone antigo/iOS 15) não há leitura bloqueante: baixar
       inteiro só com escolha explícita e dentro do teto. */
    if (window.DiscRange && DiscRange.isDiscSystem(game.system)) {
      /* CHD bloqueia já; CSO/PBP com core != psp pode ser PSP
         mal classificado — a sonda de conteúdo no
         openCatalogDiscRange decide (e só então declara o
         formato não suportado, se não for PSP). */
      const unsupported = /\.chd$/i.test(game.rom)
        ? DiscRange.unsupportedFormatReason(game.system, game.rom)
        : null;
      if (unsupported) {
        setStatus('erro: ' + unsupported);
        els.dropzone.hidden = false;
        return;
      }
      if (state.threadMode !== 'worker') {
        const sizeText = game.size
          ? (game.size / 1048576).toFixed(1).replace('.', ',') + ' MiB'
          : 'tamanho desconhecido';
        const choice = window.confirm(
          'Disco sob demanda exige worker+SAB ' +
          '(crossOriginIsolated), indisponível neste modo ' +
          'single-thread (ex.: iPhone antigo/iOS 15 sem SAB).\n\n' +
          'Baixar "' + game.name + '" inteiro (' + sizeText +
          ') p/ a memória mesmo assim?');
        if (!choice) {
          setStatus('cancelado: ' + game.name +
            ' não foi baixado inteiro (sem worker+SAB p/ sob demanda)');
          return;
        }
        /* Escolha explícita: cai no caminho antigo abaixo,
           com teto de RAM do aparelho conferido no download. */
      } else {
        await openCatalogDiscRange(game, bios);
        return;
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
    /* Download inteiro (single-thread): conteúdo corrige o
       core do catálogo igual ao sob demanda. */
    if (game.system !== 'psp' && window.DiscClassify &&
        DiscClassify.isPspImage(new Uint8Array(buffer), fileName)) {
      diagLog('catálogo dizia ' + game.system +
        ', conteúdo é PSP: corrigindo p/ psp');
      game.system = 'psp';
      game.core = 'psp';
      bios = null;
    }
    await openGameBytes(fileName, buffer, game.system, bios);
  } catch (e) {
    setStatus('erro ao baixar ' + game.name + ': ' +
      friendlyFetchError(e));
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
  sampleDiscWait(now); // período espera-disco, qualquer modo F8
  /* F8: oculto nem monta o texto; resumido é só a linha de ms.
     Crítico (banner/status) e jogadores do netplay são outros
     elementos e não passam por aqui. */
  if (overlayMode === 'oculto') return;
  const boot = window.WebCaps ? window.WebCaps.bootState({
    stage: bootStage.stage, stageSinceMs: bootStage.since,
    nowMs: now, framesPresented: state.framesPresented,
    gameOpen: !!state.gameName, paused: state.paused
  }) : null;
  if (boot && boot.kind === 'travado' &&
      bootStage.travadoAnnounced !== bootStage.stage) {
    bootStage.travadoAnnounced = bootStage.stage;
    diagLog('watchdog: ' + boot.text);
    setStatus('erro: ' + boot.text, true);
    showDiagPanel();
  }
  if (overlayMode === 'resumido') {
    /* Sem quadro ainda: etapa nomeada, nunca "emu 0,00 ms". */
    els.overlay.textContent = state.framesPresented > 0
      ? OM.summaryText({
          gameFps: state.gameFps, emuMs: state.emuMs,
          renderMs: state.renderMs, apresMs: state.apresMs,
          paused: state.paused
        })
      : (boot ? boot.text : 'sem quadro ainda');
    return;
  }
  if (state.framesPresented === 0 && state.gameName) {
    els.overlay.textContent =
      (boot ? boot.text : 'sem quadro ainda') + '\n' +
      'emu — + render — + apres — = — ms (sem medição ainda)\n' +
      state.threadReason + ' · ' + PLAN.wasmLabel +
      (state.wasmFile ? ' (' + state.wasmFile + ')' : '') +
      ' · apresentação ' +
      GR.presenterLabel(state.axes, state.activePresenterId) +
      ' · áudio ' + state.audioMode;
    return;
  }
  const p = activePresenter();
  const bench = p && p.ok && p.benchMs !== null && p.benchMs !== undefined
    ? ' · bancada apres ' + PS.formatMs(p.benchMs) + ' ms' : '';
  const thread = state.threadReason ||
    (state.threadMode === 'worker'
      ? 'worker+SAB (crossOriginIsolated)'
      : 'SINGLE-THREAD (sem COOP/COEP)');
  const core = state.coreKind === 'wasm' ? 'core wasm'
    : state.coreKind === 'demo' ? 'DEMO sem core wasm'
    : state.coreKind;
  /* Dois estados + emu+render+apres=total (gpu-raster.js), com
     readback nomeado quando o raster GPU apresenta fora do
     WebGPU. Nota de força/recusa (netplay, core) vai declarada. */
  els.overlay.textContent =
    GR.overlayText({
      axes: state.axes,
      activePresenter: state.activePresenterId,
      emuMs: state.emuMs, renderMs: state.renderMs,
      apresMs: state.apresMs,
      renderKind: state.renderKind || undefined,
      readbackMs: state.readbackMs
    }) +
    (state.apresKind ? ' (apres: ' + state.apresKind + ')' : '') +
    bench + '\n' +
    (state.rasterNote ? state.rasterNote + '\n'
      : state.axes.raster === 'cpu' && state.axes.rasterReason
        ? state.axes.rasterReason + '\n' : '') +
    (state.readbackSkipped
      ? 'readback ocupado: ' + state.readbackSkipped +
        ' apresentação(ões) pulada(s), emulação no ritmo\n' : '') +
    (state.threadMode === 'worker' && workerHost.tornRepeats
      ? 'cópia SAB disputada: quadro anterior repetido ' +
        workerHost.tornRepeats + 'x (nunca quadro rasgado)\n' : '') +
    'jogo ' + state.gameFps.toFixed(1).replace('.', ',') + ' fps' +
    (state.targetHz ? ' (alvo ' + PACING.formatHz(state.targetHz, 2) + ' Hz)' : '') +
    ' · display ' + (state.displayHz ? state.displayHz + ' Hz' : '— Hz') +
    (state.droppedFrames ? ' · atraso descartado ' + state.droppedFrames + ' quadro(s)' : '') +
    ' · ' + (state.fbW ? state.fbW + 'x' + state.fbH : '—') +
    (isNdsGame()
      ? ' · NDS ' + state.ndsLayout + ' · stylus ' +
        (stylus.down ? stylus.x + ',' + stylus.y : 'solto')
      : '') +
    ' · ' + (state.stretch ? 'esticado' : 'original') + ' nearest' +
    (state.paused ? ' · PAUSADO' : '') +
    ' · ' + core + '\n' +
    (netplayUi.state === 'playing' && netplayUi.stats
      ? 'netplay ' + ((netplayUi.stats.effectiveTransport ||
          netplayUi.stats.transport) === 'webrtc' ? 'WebRTC P2P'
          : netplayUi.stats.effectiveTransport || 'relay-fallback') +
        ' · delay ' + netplayUi.stats.delay +
        (netplayUi.stats.delayMode === 'auto' ? ' auto' : ' manual') +
        ' · stalls ' + netplayUi.stats.stalls + '\n'
      : '') +
    (state.discRange && discStats()
      ? DiscRange.statsLine(discStats()) + ' · cache ' +
        state.discRange.cacheKind + '\n' +
        (state.discRange.waitLine
          ? state.discRange.waitLine + '\n' : '') : '') +
    thread + ' · ' + PLAN.wasmLabel +
    (state.wasmFile ? ' (' + state.wasmFile + ')' : '') +
    ' · áudio ' + state.audioMode +
    (audio.underruns ? ' (underrun ' + audio.underruns + ' amostras/s)' : '');
  /* Medição real abaixo de 0,005 ms não é "0,00" (parece parado):
     com quadro apresentado, vira <0,01. */
  if (state.framesPresented > 0) {
    els.overlay.textContent = els.overlay.textContent
      .replace('emu 0,00', 'emu <0,01')
      .replace('render 0,00', 'render <0,01')
      .replace('apres 0,00', 'apres <0,01');
  }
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
    workerHost.writeInput(buttons, inputState.ax, inputState.ay, inputState.rx, inputState.ry);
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
    if (singlePacer.setPreserveDebt) singlePacer.setPreserveDebt(netplayActive());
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
        const r = singleHost.runFrame(buttons, inputState.ax, inputState.ay, inputState.rx, inputState.ry);
        if (r) {
          frame = { fb: singleHost.fb, w: r.w, h: r.h,
            gpuState: r.gpuState || null, rasterKind: r.rasterKind || 0,
            copyUs: r.copyUs || 0,
            emuUs: r.emuUs, renderUs: r.renderUs };
          emulatedNow += 1;
        }
      } else if (npRan > 0) {
        const r = singleHost.core.publishFrame(performance.now(), performance.now());
        frame = { fb: singleHost.fb, w: r.w, h: r.h,
          gpuState: r.gpuState || null, rasterKind: r.rasterKind || 0,
            copyUs: r.copyUs || 0,
          emuUs: r.emuUs, renderUs: r.renderUs };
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
    /* Apresenta pelo kind DO QUADRO, não pelo eixo atual: no
       quadro da troca do F9 o fb CPU anterior ainda apresenta
       uma vez, e o estado GPU vale do próximo quadro emulado. */
    if (frame.gpuState) {
      const r = presentGpuFrame(frame);
      if (r) {
        state.framesPresented++;
        state.fbW = frame.w;
        state.fbH = frame.h;
        state.emuMs = ema(state.emuMs, frame.emuUs / 1000, 0.12);
        state.renderMs = ema(state.renderMs, r.renderMs, 0.12);
        state.renderKind = r.renderKind;
        state.readbackMs = r.readbackMs;
        state.apresMs = ema(state.apresMs, r.apresMs, 0.12);
        state.apresKind = r.apresKind;
      }
      /* r null = readback async/ocupado/erro: ms atualizam na
         conclusão (ou ficam), pacing não espera nada aqui. */
    } else {
      const apres = presentFrame(frame.fb, frame.w, frame.h);
      state.framesPresented++;
      state.fbW = frame.w;
      state.fbH = frame.h;
      state.lastFrame = { type: 'fb', fb: frame.fb, w: frame.w, h: frame.h };
      state.emuMs = ema(state.emuMs, frame.emuUs / 1000, 0.12);
      state.renderMs = ema(state.renderMs, frame.renderUs / 1000, 0.12);
      state.renderKind = 'CPU wasm';
      state.readbackMs = null;
      state.apresMs = ema(state.apresMs, apres.ms, 0.12);
      state.apresKind = apres.kind;
    }
  }
  updateOverlay(now);
}

/* ================================================================== */
/* UI: F8/F9/Shift+F9/F10/F11, arrastar, clicar, BIOS, toque        */
/* ================================================================== */
/* F9: alterna SÓ o raster (CPU wasm ⇄ GPU WebGPU compute).
   Indisponível (outro sistema, sem WebGPU, netplay): declara e
   não mexe em eixo nenhum — apresentação intacta. Ligar vale a
   partir do próximo quadro emulado. */
function toggleRasterAxis() {
  if (netplayActive()) {
    setStatus('raster GPU não liga no netplay (lockstep confere o ' +
      'framebuffer da CPU) — raster segue CPU wasm na partida e ' +
      'apresentação intacta: ' +
      GR.presenterLabel(state.axes, state.activePresenterId) +
      ' [Shift+F9]');
    return;
  }
  const av = rasterAvailabilityFor(state.system);
  if (!av.available && state.axes.raster === 'cpu' &&
      (av.code === 'ps1-single' || av.code === 'psp-single')) {
    setStatus(av.reason + ' · apresentação intacta: ' +
      GR.presenterLabel(state.axes, state.activePresenterId) +
      ' [Shift+F9]');
    return;
  }
  const r = GR.toggleRaster(state.axes, {
    kind: rasterKindForSystem(state.system),
    system: state.system || null,
    webgpu: webgpuRasterAvailable(state.system),
    webgpuReason: webgpuRasterReason(state.system)
  });
  if (!r.changed) {
    setStatus(r.notice + ' · apresentação intacta: ' +
      GR.presenterLabel(state.axes, state.activePresenterId) +
      ' [Shift+F9]');
    return;
  }
  state.axes = r.axes;
  state.rasterPreference = r.axes.raster;
  state.rasterNote = '';
  state.frameToken++; // readback velho não apresenta por cima
  state.readbackSkipped = 0;
  applyPresentation();
  if (sendRasterToCore()) {
    setStatus(r.notice + ' · apresentação intacta: ' +
      GR.presenterLabel(state.axes, state.activePresenterId) +
      ' [Shift+F9]' +
      (GR.needsReadback(state.axes, state.activePresenterId)
        ? ' · readback GPU->CPU declarado no overlay' : ''));
  }
  /* Recusa do core (single na hora, worker por status) já
     declarou e voltou o eixo p/ CPU sem tocar na apresentação. */
}
/* Shift+F9: cicla SÓ a apresentação automática -> Canvas2D ->
   WebGL1 -> WebGL2 -> WebGPU (suportados) -> automática.
   Raster intacto, inclusive GPU com readback ao sair do WebGPU. */
function cyclePresenterAxis() {
  const r = GR.cyclePresenter(state.axes, supportedPresenterIds());
  setPresenterAxis(r.axes.presenter, r.notice);
}
/* Seletor de apresentação: escolha direta, mesmo eixo. */
function setPresenterAxis(id, notice) {
  if (id !== 'auto' && !(presenters[id] && presenters[id].ok)) {
    setStatus('apresentação ' + PS.label(id) +
      ' indisponível neste aparelho — segue ' +
      GR.presenterLabel(state.axes, state.activePresenterId) +
      ' · raster intacto: ' + GR.rasterLabel(state.axes) + ' [F9]');
    applyPresentation(); // seletor volta p/ o valor real
    return;
  }
  state.axes = Object.assign({}, state.axes, { presenter: id });
  state.presentMode = id;
  state.activePresenterId = id === 'auto'
    ? (state.autoPresenterId || state.activePresenterId) : id;
  state.frameToken++;
  state.readbackSkipped = 0;
  applyPresentation();
  repaintLastFrame();
  setStatus((notice || ('apresentação: ' +
      GR.presenterLabel(state.axes, state.activePresenterId) +
      ' [Shift+F9]')) +
    ' · raster intacto: ' + GR.rasterLabel(state.axes) + ' [F9]' +
    (GR.needsReadback(state.axes, state.activePresenterId)
      ? ' · readback GPU->CPU declarado no overlay' : ''));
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
  if (state.paused) flushNdsSaveNow('pausar');
}
/* Aba escondida: rAF para e o timer do worker é estrangulado.
   Ao voltar, ressincroniza o deadline nos dois caminhos em vez
   de descartar/contar o tempo escondido como atraso. */
document.addEventListener('visibilitychange', () => {
  const st = netplayUi.stats;
  netplayConsole('foco', 'visibility=' + document.visibilityState +
    ' quadros ' + (st ? st.frames : '-') + ' stalls ' +
    (st ? st.stalls : '-') + ' delay ' + (st ? st.delay + 'F' : '-'));
  if (document.visibilityState !== 'visible') {
    flushNdsSaveNow('aba escondida');
    return;
  }
  /* Netplay: NÃO resetar pacing ao voltar — reset descartava a
     dívida do timer estrangulado sem foco e a sessão ficava
     lenta/stall/resync em loop. preserveDebt recupera em lotes. */
  if (!netplayActive()) {
    singlePacer.reset(false);
    if (state.threadMode === 'worker') workerHost.resetPacing();
  }
  state.fpsWindowAt = 0;
  state.lastRafAt = 0;
});
window.addEventListener('focus', () => {
  const st = netplayUi.stats;
  netplayConsole('foco', 'window focus quadros ' +
    (st ? st.frames : '-') + ' stalls ' + (st ? st.stalls : '-'));
});

window.addEventListener('pagehide', () => {
  /* Melhor esforço: o navegador pode matar a aba antes do
     OPFS/IDB comitar; debounce + pausar/esconder reduzem a janela. */
  flushNdsSaveNow('fechar aba');
});

function wireUi() {
  applyOverlayMode(); // preferência salva do F8 já vale ao abrir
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

  if (els.btnOverlay) {
    els.btnOverlay.addEventListener('click', cycleOverlayMode);
  }
  els.btnRaster.addEventListener('click', toggleRasterAxis);
  els.btnPresenter.addEventListener('click', cyclePresenterAxis);
  els.selPresenter.addEventListener('change', () =>
    setPresenterAxis(els.selPresenter.value));
  els.btnAspect.addEventListener('click', toggleAspect);
  if (els.btnNdsLayout) {
    els.btnNdsLayout.addEventListener('click', cycleNdsLayout);
  }
  if (els.btnNdsSaveExport) {
    els.btnNdsSaveExport.addEventListener('click', exportNdsSave);
  }
  if (els.btnNdsSaveImport && els.fileNdsSave) {
    els.btnNdsSaveImport.addEventListener('click',
      () => els.fileNdsSave.click());
    els.fileNdsSave.addEventListener('change', () => {
      importNdsSaveFile(els.fileNdsSave.files[0]);
      els.fileNdsSave.value = '';
    });
  }
  $('btn-full').addEventListener('click', toggleFullscreen);
  els.btnPause.addEventListener('click', togglePause);
  $('btn-touch').addEventListener('click', () => { els.touch.hidden = !els.touch.hidden; });
  $('btn-help').addEventListener('click', () => { els.panel.hidden = !els.panel.hidden; });
  $('btn-netplay').addEventListener('click', () => {
    if (netplayUi.isInRoom()) { netplayUi.refuseIfInRoom(); return; }
    // Dentro do jogo: cria a sala do jogo atual (aparece na aba
    // Netplay). Sem jogo de netplay: abre a lista de salas.
    if (state.gameName && netplayUi.systemCap(state.system) != null &&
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
  for (const serverField of [els.netplayUrl, els.roomsUrl]) {
    serverField.addEventListener('input', () => {
      netplayUi.syncServerUrl(serverField, false);
    });
    serverField.addEventListener('change', () => {
      netplayUi.syncServerUrl(serverField, true);
      if (serverField === els.roomsUrl || netplayUi.browser) {
        netplayUi.openRooms();
      }
    });
  }
  // Clicar em Netplay na coluna da biblioteca liga a lista ao vivo.
  els.consoleList.addEventListener('click', () => {
    if (catalog.selected === 'netplay') netplayUi.openRooms();
  });
  els.btnNetplayDisconnect.addEventListener('click', () => netplayUi.disconnect());
  $('btn-netplay-pause').addEventListener('click', (e) => {
    const session = netplayUi.session;
    if (!session || session.state !== 'playing' || session.player !== 0) {
      netplayUi.onStatus('error',
        'pausa da sessão é só do host, durante a partida');
      return;
    }
    netplayUi.hostPaused = !netplayUi.hostPaused;
    session.hostPauseResume(netplayUi.hostPaused);
    e.currentTarget.textContent = netplayUi.hostPaused
      ? '▶ Retomar (host)' : '⏸ Pausar (host)';
  });
  $('btn-netplay-room').addEventListener('click', () => {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    els.netplayRoom.value = code;
  });
  els.netplayDelayAuto.addEventListener('change', () => netplayUi.delayChanged());
  els.netplayDelay.addEventListener('change', () => netplayUi.delayChanged());
  netplayUi.syncDelayControls();
  try {
    /* Pages é estático (sem websocket na própria origem):
       defaultNetplayUrl migra o wss://*.github.io/netplay
       salvo pelo padrão antigo p/ o servidor local e aceita
       ?netplay=wss%3A%2F%2Fhost%2Fnetplay p/ servidor público. */
    els.netplayUrl.value = window.Netplay && window.Netplay.defaultNetplayUrl
      ? window.Netplay.defaultNetplayUrl(
          location, localStorage.getItem('netplay-url'), location.search)
      : 'ws://127.0.0.1:3000/netplay';
    try { localStorage.setItem('netplay-url', els.netplayUrl.value); }
    catch (e) { /* privado */ }
    els.netplayRoom.value = localStorage.getItem('netplay-room') || '';
    els.netplayName.value = localStorage.getItem('netplay-name') || '';
    els.netplayTurn.value = localStorage.getItem('netplay-turn') || '';
    if (els.netplayPlayers) {
      const savedPlayers = localStorage.getItem('netplay-players');
      if (['2','3','4','5','6','7','8'].includes(savedPlayers)) {
        els.netplayPlayers.value = savedPlayers;
      }
    }
    const savedDelay = localStorage.getItem('netplay-delay');
    if (savedDelay && /^[1-8]$/.test(savedDelay)) {
      els.netplayDelay.value = savedDelay;
    }
    const savedAuto = localStorage.getItem('netplay-delay-auto');
    if (savedAuto === '0' || savedAuto === '1') {
      els.netplayDelayAuto.checked = savedAuto === '1';
    }
    netplayUi.syncDelayControls();
    els.roomsUrl.value = els.netplayUrl.value;
  } catch (e) {
    els.netplayUrl.value = 'ws://127.0.0.1:3000/netplay';
    els.roomsUrl.value = els.netplayUrl.value;
  }
  $('btn-panel-close').addEventListener('click', () => { els.panel.hidden = true; });

  window.addEventListener('keydown', (e) => {
    /* F8 = overlay completo/resumido/oculto (botão faz o mesmo).
       F9 = raster, Shift+F9 = apresentação (eixos separados).
       Shift sozinho continua Select do jogo (KEY_BITS abaixo). */
    if (e.code === 'F8') {
      e.preventDefault();
      if (!e.repeat) cycleOverlayMode();
      return;
    }
    if (e.code === 'F9') {
      e.preventDefault();
      if (!e.repeat) {
        if (e.shiftKey) cyclePresenterAxis();
        else toggleRasterAxis();
      }
      return;
    }
    if (e.code === 'F10') { e.preventDefault(); if (!e.repeat) toggleAspect(); return; }
    if (e.code === 'Escape' && state.discRange &&
        state.discRange.opening) {
      e.preventDefault();
      if (!e.repeat) cancelDiscRange();
      return;
    }
    if (e.code === 'F11') { e.preventDefault(); if (!e.repeat) toggleFullscreen(); return; }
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
  window.addEventListener('blur', () => {
    const st = netplayUi.stats;
    netplayConsole('foco', 'window blur quadros ' +
      (st ? st.frames : '-') + ' stalls ' + (st ? st.stalls : '-') +
      ' (timer/rAF pode estrangular sem foco; dívida preservada)');
    inputState.kb = 0; inputState.touch = 0; releaseStylus();
  });
  window.addEventListener('gamepadconnected', (e) =>
    setStatus('gamepad conectado: ' + e.gamepad.id));

  /* Stylus do NDS: pointer sobre a tela de baixo desenhada.
     Controles touch têm pointer-events próprios e consomem
     antes; aqui só chega o que cai no palco. Fora do
     retângulo = soltou (sem grudar na borda). */
  function stylusPoint(e) {
    if (!isNdsGame() || !NL || !state.ndsBottomRect) return null;
    const r = els.stage.getBoundingClientRect();
    return NL.pointToTouch(e.clientX - r.left, e.clientY - r.top,
      state.ndsBottomRect);
  }
  els.stage.addEventListener('pointerdown', (e) => {
    if (stylus.pointerId !== null) return;
    const t = stylusPoint(e);
    if (!t) return;
    stylus.pointerId = e.pointerId;
    stylus.down = true; stylus.x = t.x; stylus.y = t.y;
    try { els.stage.setPointerCapture(e.pointerId); } catch (err) {}
  });
  els.stage.addEventListener('pointermove', (e) => {
    if (e.pointerId !== stylus.pointerId) return;
    const t = stylusPoint(e);
    if (t) { stylus.down = true; stylus.x = t.x; stylus.y = t.y; }
    else stylus.down = false;
  });
  const endStylus = (e) => {
    if (e.pointerId !== stylus.pointerId) return;
    releaseStylus();
  };
  els.stage.addEventListener('pointerup', endStylus);
  els.stage.addEventListener('pointercancel', endStylus);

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
/* Diagnóstico exportável (TV: fotografar/copiar/baixar o texto)       */
/* ================================================================== */
function diagTextNow() {
  const boot = window.WebCaps ? window.WebCaps.bootState({
    stage: bootStage.stage, stageSinceMs: bootStage.since,
    nowMs: performance.now(), framesPresented: state.framesPresented,
    gameOpen: !!state.gameName, paused: state.paused
  }) : null;
  const stateLine = (boot ? boot.text : '') +
    ' · jogo=' + (state.gameName || 'nenhum') +
    ' · sistema=' + (state.system || '-') +
    ' · core=' + state.coreKind +
    ' · quadros apresentados=' + state.framesPresented +
    ' · emu=' + state.emuMs.toFixed(2) + 'ms render=' +
    state.renderMs.toFixed(2) + 'ms apres=' +
    state.apresMs.toFixed(2) + 'ms' +
    ' · apresentação ativa=' + state.activePresenterId +
    ' (' + presentationSummary() + ')' +
    ' · áudio=' + state.audioMode;
  if (window.WebCaps && CAPS) {
    return window.WebCaps.diagnosticsText(CAPS, PLAN, diagLogLines, {
      when: new Date().toISOString(),
      url: location.href.split('?')[0],
      state: stateLine
    });
  }
  return 'diagnóstico (capabilities.js ausente)\n' + stateLine +
    '\n' + diagLogLines.join('\n');
}
function refreshDiagPanel() {
  if (els.diagPanel && !els.diagPanel.hidden && els.diagText) {
    els.diagText.value = diagTextNow();
  }
}
function showDiagPanel() {
  if (!els.diagPanel) return;
  els.diagPanel.hidden = false;
  refreshDiagPanel();
}
function wireDiag() {
  if (els.btnDiag) els.btnDiag.addEventListener('click', () => {
    if (els.diagPanel.hidden) showDiagPanel();
    else els.diagPanel.hidden = true;
  });
  if (els.btnDiagClose) els.btnDiagClose.addEventListener('click', () => {
    els.diagPanel.hidden = true;
  });
  if (els.btnDiagCopy) els.btnDiagCopy.addEventListener('click', async () => {
    refreshDiagPanel();
    const text = els.diagText.value;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        setStatus('diagnóstico copiado — cole onde for mandar');
        return;
      }
      throw new Error('sem clipboard API');
    } catch (e) {
      els.diagText.focus();
      els.diagText.select();
      setStatus('diagnóstico selecionado — copie com o controle/teclado ' +
        'ou use Baixar .txt');
    }
  });
  if (els.btnDiagDownload) els.btnDiagDownload.addEventListener('click', () => {
    refreshDiagPanel();
    try {
      const blob = new Blob([els.diagText.value],
        { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'emuladores-zig-diagnostico.txt';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      setStatus('diagnóstico baixado (emuladores-zig-diagnostico.txt)');
    } catch (e) {
      diagLog('baixar diagnóstico falhou: ' + e.message);
      setStatus('erro ao baixar o diagnóstico (' + e.message +
        ') — copie o texto do painel', true);
    }
  });
}

/* ================================================================== */
/* Início                                                              */
/* ================================================================== */
async function init() {
  /* rAF primeiro: overlay/watchdog vivos mesmo se uma etapa do
     boot pendurar — o erro aparece nomeado, não "0,00 ms". */
  requestAnimationFrame(mainLoop);
  wireDiag();
  try {
    wireUi();
    renderCatalog();
    loadCatalog(); // biblioteca já aparece por padrão, lista do servidor
    setStage('bios');
    await withTimeout(biosStore.init(), 4000, 'abrir cache de BIOS')
      .catch((e) => {
        diagLog(e.message + ' — BIOS só do servidor/apontada na hora');
        biosStore.backend = biosStore.backend || 'idb';
      });
    await withTimeout(refreshBiosRows(), 4000, 'ler BIOS salva')
      .catch((e) => diagLog(e.message));
    if (ndsSaveStore) {
      await withTimeout(ndsSaveStore.init(), 4000,
        'abrir store de save NDS').catch((e) => {
          diagLog(e.message + ' — save NDS tenta IndexedDB');
          ndsSaveStore.backend = ndsSaveStore.backend || 'idb';
        });
      diagLog('save NDS: store ' +
        (ndsSaveStore.backend || 'idb').toUpperCase());
    } else {
      diagLog('save NDS indisponível: nds-save.js ausente no pacote');
    }

    if (workerHost.available()) {
      state.threadMode = 'worker';
      state.threadReason = PLAN.threadReason;
      workerHost.init();
      try {
        await workerHost.waitReady(6000);
      } catch (e) {
        /* Worker não respondeu (script recusado/pendurado na TV):
           cai p/ single-thread declarado em vez de abrir jogo num
           worker morto e ficar no zero ms. */
        diagLog('worker não ficou pronto (' + e.message +
          '): caindo p/ SINGLE-THREAD declarado');
        try { workerHost.worker.terminate(); } catch (err) { /* ok */ }
        workerHost.worker = null;
        state.threadMode = 'single';
        state.threadReason = 'SINGLE-THREAD — worker não respondeu (' +
          e.message + ')';
        setStatus('aviso: worker de emulação não respondeu (' + e.message +
          ') — seguindo SINGLE-THREAD declarado', true);
      }
    } else {
      state.threadMode = 'single';
      state.threadReason = PLAN.threadReason;
      diagLog('thread: ' + state.threadReason);
    }

    // Cadeia de apresentação: testa WebGPU -> WebGL2 -> WebGL1 ->
    // Canvas2D, mede o ms de cada suportado e escolhe o automático.
    setStage('boot');
    const choice = await withTimeout(initPresenters(), 20000,
      'testar apresentação').catch((e) => {
        diagLog(e.message + ' — apresentação segue no caminho que já subiu');
        return null;
      });
    const summary = presentationSummary();
    diagLog('apresentação: ' + summary + ' · automático: ' +
      (choice ? choice.label : state.activePresenterId));
    els.coreStatus.textContent = 'apresentação: ' + summary +
      ' · automático: ' + (choice ? choice.label : state.activePresenterId) +
      ' · thread: ' + state.threadReason +
      ' · raster: depende do sistema/jogo — ' + (gpuRaster
        ? 'GPU WebGPU (compute) no ' + GR.readyText() +
          ', pendente nos demais (próximo: ' +
          (GR.RASTER_QUEUE[0] ? GR.RASTER_QUEUE[0].label : '—') +
          ') [F9]'
        : 'CPU wasm (' + webgpuRasterReason() + ') [F9]') +
      ' · ' + PLAN.wasmLabel +
      (MAX_GAME_BYTES ? ' · teto de download inteiro ' +
        Math.round(MAX_GAME_BYTES / 1048576) + ' MB neste aparelho' : '');
    setStatus('pronto (' + state.threadReason + ') · apresentação ' +
      (choice ? choice.label : state.activePresenterId) +
      ' — clique num jogo da biblioteca');
    setStage('');
    bootStage.stage = '';
  } catch (e) {
    diagLog('boot falhou: ' + (e && e.message ? e.message : e));
    setStatus('erro no início da página: ' +
      (e && e.message ? e.message : e) +
      ' — abra o Diagnóstico.', true);
    showDiagPanel();
  } finally {
    window.__emuBooted = true;
    if (window.__emuBootWatchdog) clearTimeout(window.__emuBootWatchdog);
  }
}

init();
