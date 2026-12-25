/* Emuladores Zig — seleção do caminho de apresentação (web).
 *
 * Cadeia de apresentação, em ordem de capacidade:
 *   WebGPU (compute) -> WebGL2 -> WebGL1 -> Canvas2D
 *
 * Isto é SÓ apresentação: upload do framebuffer já desenhado +
 * escala nearest até a tela. O raster (desenho do framebuffer do
 * console) continua na CPU, dentro do core wasm — nenhum caminho
 * daqui desenha o jogo na GPU.
 *
 * A escolha automática combina capacidade e ms medido:
 *   1. só entram candidatos suportados de verdade (contexto criado,
 *      shader compilado e um quadro de bancada apresentado);
 *   2. mede-se o ms de apresentação de cada um (mediana da bancada
 *      em app.js: upload + escala + sincronização, sem vsync nem
 *      compositor do navegador);
 *   3. vence o caminho de maior capacidade cujo ms esteja dentro
 *      da tolerância do melhor ms (25% + 0,05 ms) — assim WebGPU
 *      não perde para WebGL2 por ruído de medição, mas um WebGPU
 *      de software muito lento perde para um WebGL2 rápido;
 *   4. sem nenhuma medição válida, vence a maior capacidade
 *      suportada (a ordem da cadeia pura).
 *
 * Lógica pura, sem DOM: roda no navegador (global
 * PresenterSelection, script clássico antes do app.js) e no Node
 * (module.exports) para os testes em tests/presenter-selection.test.js.
 */
(function (global) {
  'use strict';

  /* Ordem = capacidade, da maior para a menor. "gpu" diz se o
     upload+escala roda na GPU; Canvas2D é o caminho de CPU. */
  var PRESENTERS = [
    { id: 'webgpu',   label: 'WebGPU compute', gpu: true },
    { id: 'webgl2',   label: 'WebGL2',         gpu: true },
    { id: 'webgl1',   label: 'WebGL1',         gpu: true },
    { id: 'canvas2d', label: 'Canvas2D',       gpu: false }
  ];
  var ORDER = {};
  var LABEL = {};
  PRESENTERS.forEach(function (p, i) { ORDER[p.id] = i; LABEL[p.id] = p.label; });

  /* Tolerância da escolha: maior capacidade vence se o ms dela for
     <= melhorMs * FATOR + FOLGA_MS. */
  var TOLERANCE_FACTOR = 1.25;
  var TOLERANCE_SLACK_MS = 0.05;

  function isKnown(id) {
    return Object.prototype.hasOwnProperty.call(ORDER, id);
  }
  function label(id) { return LABEL[id] || String(id); }
  function priority(id) { return isKnown(id) ? ORDER[id] : PRESENTERS.length; }

  function validBench(ms) {
    return typeof ms === 'number' && isFinite(ms) && ms >= 0;
  }

  /* Mediana das amostras da bancada (robusta a um quadro isolado
     lento). Retorna null sem amostra válida. */
  function median(samples) {
    if (!samples) return null;
    var clean = [];
    for (var i = 0; i < samples.length; i++) {
      if (validBench(samples[i])) clean.push(samples[i]);
    }
    if (!clean.length) return null;
    clean.sort(function (a, b) { return a - b; });
    var mid = clean.length >> 1;
    return clean.length % 2 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
  }

  /* candidates: [{id, supported, benchMs, reason}]
     Retorna {id, label, basis, bestId, bestMs, thresholdMs} ou null
     se nenhum candidato é suportado.
     basis: 'capacidade+ms' quando a bancada decidiu/confirmou,
            'capacidade' quando não há medição válida. */
  function choosePresenter(candidates) {
    var seen = {};
    var supported = [];
    (candidates || []).forEach(function (c) {
      if (!c || !isKnown(c.id) || seen[c.id] || !c.supported) return;
      seen[c.id] = true;
      supported.push({
        id: c.id,
        benchMs: validBench(c.benchMs) ? c.benchMs : null
      });
    });
    if (!supported.length) return null;
    supported.sort(function (a, b) { return priority(a.id) - priority(b.id); });

    var measured = supported.filter(function (c) { return c.benchMs !== null; });
    if (!measured.length) {
      return {
        id: supported[0].id, label: label(supported[0].id),
        basis: 'capacidade', bestId: null, bestMs: null, thresholdMs: null
      };
    }

    var best = measured[0];
    measured.forEach(function (c) { if (c.benchMs < best.benchMs) best = c; });
    var threshold = best.benchMs * TOLERANCE_FACTOR + TOLERANCE_SLACK_MS;

    /* Maior capacidade dentro da tolerância do melhor ms. Quem não
       tem medição não entra aqui: se a bancada dele falhou, o app.js
       já o marca como não suportado; medição ausente com outras
       presentes não pode vencer no escuro. */
    for (var i = 0; i < supported.length; i++) {
      var c = supported[i];
      if (c.benchMs !== null && c.benchMs <= threshold) {
        return {
          id: c.id, label: label(c.id), basis: 'capacidade+ms',
          bestId: best.id, bestMs: best.benchMs, thresholdMs: threshold
        };
      }
    }
    /* Inalcançável (o melhor sempre está dentro da própria
       tolerância), mas nunca devolver null com candidato válido. */
    return {
      id: best.id, label: label(best.id), basis: 'capacidade+ms',
      bestId: best.id, bestMs: best.benchMs, thresholdMs: threshold
    };
  }

  /* F9: cicla 'auto' -> cada caminho suportado (ordem da cadeia)
     -> 'auto'. Com 0 ou 1 caminho suportado, devolve o modo atual
     (não há para onde alternar; o app.js avisa na barra). */
  function nextPresentMode(currentMode, supportedIds) {
    var ids = [];
    var seen = {};
    (supportedIds || []).forEach(function (id) {
      if (isKnown(id) && !seen[id]) { seen[id] = true; ids.push(id); }
    });
    ids.sort(function (a, b) { return priority(a) - priority(b); });
    if (ids.length <= 1) return currentMode || 'auto';
    var modes = ['auto'].concat(ids);
    var idx = modes.indexOf(currentMode);
    if (idx < 0) return 'auto';
    return modes[(idx + 1) % modes.length];
  }

  /* Retângulo de destino (inteiro, canto superior esquerdo) da
     apresentação: esticado = tela toda; original = maior tamanho
     que cabe mantendo a proporção (letterbox). Todos os caminhos
     (WGSL, GLSL, Canvas2D) usam este mesmo retângulo e mapeiam
     cada pixel de destino para floor(q * src / rect) — nearest de
     verdade, sem filtro, pixel perfeito. */
  function viewportRect(srcW, srcH, dstW, dstH, stretch) {
    srcW = Math.max(1, Math.floor(srcW) || 1);
    srcH = Math.max(1, Math.floor(srcH) || 1);
    dstW = Math.max(1, Math.floor(dstW) || 1);
    dstH = Math.max(1, Math.floor(dstH) || 1);
    if (stretch) {
      return { x: 0, y: 0, w: dstW, h: dstH, scaleX: dstW / srcW, scaleY: dstH / srcH };
    }
    var scale = Math.min(dstW / srcW, dstH / srcH);
    var w = Math.min(dstW, Math.max(1, Math.round(srcW * scale)));
    var h = Math.min(dstH, Math.max(1, Math.round(srcH * scale)));
    return {
      x: Math.floor((dstW - w) / 2),
      y: Math.floor((dstH - h) / 2),
      w: w, h: h, scaleX: w / srcW, scaleY: h / srcH
    };
  }

  /* ms em pt-BR: vírgula decimal (ex.: 0,42). */
  function formatMs(ms, digits) {
    if (!validBench(ms)) return '—';
    var d = (typeof digits === 'number') ? digits : 2;
    return ms.toFixed(d).replace('.', ',');
  }

  var api = {
    PRESENTERS: PRESENTERS,
    TOLERANCE_FACTOR: TOLERANCE_FACTOR,
    TOLERANCE_SLACK_MS: TOLERANCE_SLACK_MS,
    isKnown: isKnown,
    label: label,
    priority: priority,
    median: median,
    choosePresenter: choosePresenter,
    nextPresentMode: nextPresentMode,
    viewportRect: viewportRect,
    formatMs: formatMs
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.PresenterSelection = api;
})(typeof window !== 'undefined' ? window : globalThis);
