/* Emuladores Zig — capacidades do aparelho e plano de boot (web).
 *
 * Origem: TV LG webOS 82" 120 Hz abrindo a página e o emulador não
 * iniciando, com o overlay parado em "emu 0,00 ms" e nenhum erro na
 * tela. Nesse aparelho o Chromium é o do webOS (congelado por
 * geração: webOS 6=Chromium 79, 22=87, 23=94, 24=108, 25=120 — tabela
 * da LG), então SIMD wasm (Chromium 91+), WebGPU, crossOriginIsolated/
 * SharedArrayBuffer e AudioWorklet podem simplesmente não existir ou
 * pendurar. A regra daqui:
 *
 *   1. detectar por CAPACIDADE de verdade (validate de módulo wasm,
 *      contexto criado, promise que resolve), nunca só por UA — o UA
 *      serve p/ nomear o aparelho no diagnóstico e p/ tetos de TV;
 *   2. todo caminho forte tem fallback declarado: worker+SAB ->
 *      single-thread; wasm SIMD -> wasm base; WebGPU -> WebGL2 ->
 *      WebGL1 -> Canvas2D; AudioWorklet -> buffers -> mudo;
 *   3. nenhuma etapa do boot/abertura pode pendurar em silêncio:
 *      withTimeout em tudo que é aguardado e um watchdog que nomeia
 *      a etapa parada ("sem quadro há Ns, etapa: X") em vez de
 *      deixar "emu 0,00 ms" fingindo que está rodando;
 *   4. diagnóstico exportável (texto) com UA, capacidades, plano e
 *      log de etapas — é o que o usuário fotografa/copia da TV.
 *
 * Lógica pura e injetável: navegador (global WebCaps, script
 * clássico antes do app.js) e Node (module.exports) p/ os testes de
 * simulação em tests/capabilities.test.js. Sintaxe conservadora
 * (sem optional chaining/nullish) p/ Chromium antigo parsear.
 * Nenhum jogo/BIOS aqui.
 */
(function (global) {
  'use strict';

  /* ---------------- UA: nomear o aparelho (não decidir caminho) --- */
  function parseUa(ua) {
    var s = String(ua || '');
    var chrome = /Chrome\/(\d+)/.exec(s);
    var webos = /Web0S|webOS|SmartTV|NetCast/i.test(s);
    var tizen = /Tizen/i.test(s);
    var smartTv = webos || tizen ||
      /SmartTV|SMART-TV|HbbTV|CrKey|Android TV|AFT/i.test(s);
    var ios = /iPhone|iPad|iPod/.test(s)
      ? (/OS (\d+)[_.]/.exec(s) || [])[1] : null;
    return {
      ua: s,
      chromeMajor: chrome ? Number(chrome[1]) : null,
      webos: webos,
      tizen: tizen,
      smartTv: smartTv,
      iosMajor: ios ? Number(ios) : null,
      /* Chromium do webOS por geração (tabela LG): 6.x=79, 22=87,
         23=94, 24=108, 25=120. O UA traz o Chrome/NN real; isto é
         só o rótulo p/ o diagnóstico. */
      webosLabel: !webos ? ''
        : !chrome ? 'webOS (Chromium ?)'
        : 'webOS (Chromium ' + chrome[1] + ')'
    };
  }

  /* ---------------- wasm: validate de verdade --------------------- */
  var SIMD_MODULE = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
    0x03, 0x02, 0x01, 0x00,
    0x0a, 0x08, 0x01, 0x06, 0x00,
    0x41, 0x00, 0xfd, 0x0f, 0x0b
  ]);
  var BULK_MODULE = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
    0x03, 0x02, 0x01, 0x00,
    0x05, 0x03, 0x01, 0x00, 0x01,
    0x0a, 0x0e, 0x01, 0x0c, 0x00,
    0x41, 0x00, 0x41, 0x00, 0x41, 0x00,
    0xfc, 0x0a, 0x00, 0x00, 0x0b
  ]);
  function wasmValidate(bytes, WA) {
    try {
      var wa = WA || (typeof WebAssembly !== 'undefined' ? WebAssembly : null);
      return !!(wa && typeof wa.validate === 'function' && wa.validate(bytes));
    } catch (e) { return false; }
  }

  /* ---------------- timeout: nada pendura calado ------------------ */
  function withTimeout(promise, ms, label) {
    var limit = (typeof ms === 'number' && ms > 0) ? ms : 5000;
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        var err = new Error((label || 'etapa') + ': sem resposta há ' +
          Math.round(limit / 100) / 10 + ' s (timeout)');
        err.code = 'timeout';
        err.stage = label || '';
        reject(err);
      }, limit);
      Promise.resolve(promise).then(function (v) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      }, function (e) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  /* ---------------- detecção (ambiente injetável p/ teste) -------- */
  /* env: {ua, crossOriginIsolated, hasSAB, hasWorker, hasSW, hasAtomics,
           wasm:{validate}, webgpu, webgl2, webgl1, canvas2d,
           audioContext, audioWorklet, opfsWritable, indexedDB,
           decompressionStream, fetchStreaming, deviceMemory,
           hardwareConcurrency, screenW, screenH, dpr, secureContext}
     No navegador, probeBrowser() monta o env real; nos testes cada
     aparelho (webOS 6/22/23/24, iOS 15, desktop) é um env sintético. */
  function detect(env) {
    env = env || {};
    var ua = parseUa(env.ua);
    var simd = wasmValidate(SIMD_MODULE, env.wasm);
    var bulk = wasmValidate(BULK_MODULE, env.wasm);
    return {
      ua: ua,
      secureContext: !!env.secureContext,
      crossOriginIsolated: !!env.crossOriginIsolated,
      sharedArrayBuffer: !!env.hasSAB,
      worker: !!env.hasWorker,
      serviceWorker: !!env.hasSW,
      atomics: !!env.hasAtomics,
      wasmSimd: simd,
      wasmBulk: bulk,
      webgpu: !!env.webgpu,
      webgl2: !!env.webgl2,
      webgl1: !!env.webgl1,
      canvas2d: env.canvas2d !== false,
      audioContext: !!env.audioContext,
      audioWorklet: !!env.audioWorklet,
      opfsWritable: !!env.opfsWritable,
      indexedDB: !!env.indexedDB,
      decompressionStream: !!env.decompressionStream,
      fetchStreaming: !!env.fetchStreaming,
      deviceMemory: (typeof env.deviceMemory === 'number')
        ? env.deviceMemory : null,
      hardwareConcurrency: (typeof env.hardwareConcurrency === 'number')
        ? env.hardwareConcurrency : null,
      screenW: env.screenW || 0,
      screenH: env.screenH || 0,
      dpr: env.dpr || 1
    };
  }

  function probeBrowser(win) {
    win = win || global;
    var nav = win.navigator || {};
    function glOk(kind) {
      try {
        var c = win.document.createElement('canvas');
        var gl = c.getContext(kind);
        if (!gl) return false;
        var lose = gl.getExtension && gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
        return true;
      } catch (e) { return false; }
    }
    var AC = win.AudioContext || win.webkitAudioContext;
    return detect({
      ua: nav.userAgent || '',
      secureContext: !!win.isSecureContext,
      crossOriginIsolated: win.crossOriginIsolated === true,
      hasSAB: typeof win.SharedArrayBuffer !== 'undefined',
      hasWorker: typeof win.Worker !== 'undefined',
      hasSW: 'serviceWorker' in nav,
      hasAtomics: typeof win.Atomics !== 'undefined',
      wasm: win.WebAssembly,
      webgpu: !!nav.gpu,
      webgl2: glOk('webgl2'),
      webgl1: glOk('webgl'),
      canvas2d: true,
      audioContext: !!AC,
      audioWorklet: !!(AC && win.AudioWorkletNode),
      opfsWritable: !!(win.FileSystemFileHandle &&
        win.FileSystemFileHandle.prototype &&
        typeof win.FileSystemFileHandle.prototype.createWritable === 'function' &&
        nav.storage && nav.storage.getDirectory),
      indexedDB: typeof win.indexedDB !== 'undefined',
      decompressionStream: typeof win.DecompressionStream !== 'undefined',
      fetchStreaming: !!(win.ReadableStream && win.Response &&
        win.Response.prototype && 'body' in win.Response.prototype),
      deviceMemory: nav.deviceMemory,
      hardwareConcurrency: nav.hardwareConcurrency,
      screenW: win.screen ? win.screen.width : 0,
      screenH: win.screen ? win.screen.height : 0,
      dpr: win.devicePixelRatio || 1
    });
  }

  /* ---------------- plano: caminho forte -> fallback declarado ---- */
  function plan(caps) {
    caps = caps || detect({});
    var reasons = [];
    /* Thread: worker+SAB só com isolamento de verdade. Sem ele,
       single-thread é o caminho (não é erro) — mas declarado com o
       motivo, p/ nunca parecer "travou". */
    var workerOk = caps.crossOriginIsolated && caps.sharedArrayBuffer &&
      caps.worker && caps.atomics;
    if (!workerOk) {
      if (!caps.crossOriginIsolated)
        reasons.push('sem crossOriginIsolated (COOP/COEP não liberou' +
          (caps.serviceWorker ? ' via service worker' : '; sem service worker') + ')');
      if (!caps.sharedArrayBuffer) reasons.push('sem SharedArrayBuffer');
      if (!caps.worker) reasons.push('sem Web Worker');
      if (!caps.atomics) reasons.push('sem Atomics');
    }
    /* Wasm: SIMD só se o validate disse sim (webOS 6/22 = Chromium
       79/87 não tem; 23/24 = 94/108 tem). Base sempre é o fallback. */
    var wasmOrder = (caps.wasmSimd && caps.wasmBulk)
      ? ['emulator.wasm', 'emulator-base.wasm']
      : ['emulator-base.wasm', 'emulator.wasm'];
    if (!(caps.wasmSimd && caps.wasmBulk))
      reasons.push('wasm sem ' + (!caps.wasmSimd ? 'SIMD' : 'bulk-memory') +
        ' neste Chromium: core base primeiro');
    /* Apresentação: em TV o WebGPU não existe (webOS) e a bancada
       não pode custar segundos — ordem por capacidade com teto de
       canvas; fora da TV, idem (a bancada de ms continua mandando
       no automático, dentro destes candidatos e com timeout). */
    var presenters = [];
    if (caps.webgpu) presenters.push('webgpu');
    if (caps.webgl2) presenters.push('webgl2');
    if (caps.webgl1) presenters.push('webgl1');
    if (caps.canvas2d) presenters.push('canvas2d');
    if (!caps.webgpu) reasons.push('sem WebGPU: raster CPU wasm, ' +
      'apresentação ' + (presenters[0] || 'nenhuma'));
    /* Áudio: worklet é bônus, nunca trava a abertura. */
    var audio = caps.audioWorklet ? 'worklet'
      : caps.audioContext ? 'buffer' : 'mudo';
    if (audio !== 'worklet')
      reasons.push('áudio sem AudioWorklet: ' + audio + ' (não bloqueia o jogo)');
    var tv = caps.ua.smartTv;
    return {
      threadMode: workerOk ? 'worker' : 'single',
      threadReason: workerOk
        ? 'worker + SharedArrayBuffer (crossOriginIsolated)'
        : 'SINGLE-THREAD — ' + reasons.filter(function (r) {
            return /crossOriginIsolated|SharedArrayBuffer|Web Worker|Atomics/.test(r);
          }).join('; '),
      wasmOrder: wasmOrder,
      wasmLabel: (caps.wasmSimd && caps.wasmBulk)
        ? 'wasm SIMD+bulk-memory'
        : 'wasm base (sem SIMD neste aparelho)',
      presenters: presenters,
      audio: audio,
      /* TV 4K: canvas de apresentação no máximo 1920x1080 e dpr 1 —
         escalar p/ 3840x2160 no Canvas2D/WebGL da TV custa o quadro
         inteiro e a TV faz o upscale final. Fora da TV, teto largo. */
      maxCanvasW: tv ? 1920 : 3840,
      maxCanvasH: tv ? 1080 : 2160,
      maxDpr: tv ? 1 : 2,
      benchMaxW: tv ? 1280 : 1600,
      benchMaxH: tv ? 720 : 900,
      /* Download inteiro p/ a memória: TV/iOS antigo têm pouca RAM
         por aba; disco grande vai sob demanda (Range) ou recusa
         declarada. 0 = sem teto da casca. */
      maxWholeGameBytes: tv ? 256 * 1024 * 1024
        : (caps.ua.iosMajor && caps.ua.iosMajor <= 15)
          ? 192 * 1024 * 1024 : 0,
      reasons: reasons
    };
  }

  /* ---------------- watchdog: zero ms nunca é "rodando" ----------- */
  /* state: {stage, stageSinceMs, nowMs, framesPresented, emuMs,
             gameOpen, paused}
     Retorna {kind, text}: kind = 'sem-jogo'|'abrindo'|'rodando'|
     'travado'|'pausado'. "travado" = jogo aberto, nenhum quadro
     apresentado e a etapa atual passou do limite — é o estado que
     antes aparecia como emu 0,00 ms calado. */
  var STAGE_LIMIT_MS = {
    'boot': 10000,
    'biblioteca': 20000,
    'bios': 15000,
    'audio': 4000,
    'baixar-jogo': 120000,
    'baixar-core': 60000,
    'instanciar-core': 30000,
    'abrir-jogo': 30000,
    'primeiro-quadro': 15000,
    'disco-range': 180000
  };
  function bootState(state) {
    state = state || {};
    var now = state.nowMs || 0;
    var stage = state.stage || '';
    var since = (typeof state.stageSinceMs === 'number') ? state.stageSinceMs : now;
    var elapsed = Math.max(0, now - since);
    if (state.paused) return { kind: 'pausado', text: 'PAUSADO' };
    if (state.framesPresented > 0)
      return { kind: 'rodando', text: 'rodando' };
    if (!state.gameOpen && !stage)
      return { kind: 'sem-jogo', text: 'nenhum jogo aberto ainda' };
    var limit = STAGE_LIMIT_MS[stage] || 20000;
    var secs = Math.round(elapsed / 100) / 10;
    if (elapsed > limit) {
      return {
        kind: 'travado',
        text: 'SEM QUADRO há ' + String(secs).replace('.', ',') +
          ' s — etapa parada: ' + (stage || 'desconhecida') +
          ' (não é emu 0 ms rodando; abra o Diagnóstico)'
      };
    }
    return {
      kind: 'abrindo',
      text: 'abrindo… etapa: ' + (stage || 'início') + ' (' +
        String(secs).replace('.', ',') + ' s, ainda sem quadro)'
    };
  }

  /* ms p/ overlay: sem quadro ainda é "—", nunca 0,00 fingindo
     medição; medição real abaixo de 0,005 vira "<0,01". */
  function formatMsOrDash(ms, hasFrame) {
    if (!hasFrame || typeof ms !== 'number' || !isFinite(ms)) return '—';
    if (ms > 0 && ms < 0.005) return '<0,01';
    return ms.toFixed(2).replace('.', ',');
  }

  /* ---------------- diagnóstico exportável ------------------------ */
  function yesNo(v) { return v ? 'sim' : 'não'; }
  function diagnosticsText(caps, thePlan, logLines, extra) {
    caps = caps || detect({});
    thePlan = thePlan || plan(caps);
    extra = extra || {};
    var lines = [];
    lines.push('Emuladores Zig web — diagnóstico do aparelho');
    lines.push('quando: ' + (extra.when || ''));
    lines.push('página: ' + (extra.url || ''));
    lines.push('userAgent: ' + caps.ua.ua);
    lines.push('aparelho: ' + (caps.ua.webosLabel ||
      (caps.ua.smartTv ? 'smart TV' : 'não-TV')) +
      (caps.ua.chromeMajor ? ' · Chrome/' + caps.ua.chromeMajor : '') +
      ' · tela ' + caps.screenW + 'x' + caps.screenH +
      ' · dpr ' + caps.dpr +
      (caps.deviceMemory ? ' · deviceMemory ' + caps.deviceMemory + ' GB' : '') +
      (caps.hardwareConcurrency
        ? ' · núcleos ' + caps.hardwareConcurrency : ''));
    lines.push('contexto seguro: ' + yesNo(caps.secureContext) +
      ' · crossOriginIsolated: ' + yesNo(caps.crossOriginIsolated) +
      ' · SharedArrayBuffer: ' + yesNo(caps.sharedArrayBuffer) +
      ' · Worker: ' + yesNo(caps.worker) +
      ' · serviceWorker: ' + yesNo(caps.serviceWorker) +
      ' · Atomics: ' + yesNo(caps.atomics));
    lines.push('wasm SIMD: ' + yesNo(caps.wasmSimd) +
      ' · bulk-memory: ' + yesNo(caps.wasmBulk) +
      ' · DecompressionStream: ' + yesNo(caps.decompressionStream));
    lines.push('WebGPU: ' + yesNo(caps.webgpu) +
      ' · WebGL2: ' + yesNo(caps.webgl2) +
      ' · WebGL1: ' + yesNo(caps.webgl1) +
      ' · Canvas2D: ' + yesNo(caps.canvas2d));
    lines.push('AudioContext: ' + yesNo(caps.audioContext) +
      ' · AudioWorklet: ' + yesNo(caps.audioWorklet) +
      ' · OPFS gravável: ' + yesNo(caps.opfsWritable) +
      ' · IndexedDB: ' + yesNo(caps.indexedDB) +
      ' · fetch streaming: ' + yesNo(caps.fetchStreaming));
    lines.push('plano: thread=' + thePlan.threadMode +
      ' (' + thePlan.threadReason + ')');
    lines.push('plano: wasm=' + thePlan.wasmOrder.join(' -> ') +
      ' · apresentação=' + (thePlan.presenters.join(' -> ') || 'nenhuma') +
      ' · áudio=' + thePlan.audio +
      ' · canvas máx ' + thePlan.maxCanvasW + 'x' + thePlan.maxCanvasH);
    if (extra.state) lines.push('estado: ' + extra.state);
    if (thePlan.reasons.length)
      lines.push('fallbacks: ' + thePlan.reasons.join(' | '));
    lines.push('--- log de etapas/erros ---');
    (logLines || []).forEach(function (l) { lines.push(String(l)); });
    return lines.join('\n');
  }

  var api = {
    parseUa: parseUa,
    detect: detect,
    probeBrowser: probeBrowser,
    plan: plan,
    withTimeout: withTimeout,
    bootState: bootState,
    formatMsOrDash: formatMsOrDash,
    diagnosticsText: diagnosticsText,
    STAGE_LIMIT_MS: STAGE_LIMIT_MS
  };
  global.WebCaps = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
