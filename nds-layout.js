/* NDS — lógica pura das duas telas (layouts + touch + catálogo).
 * Mesmo padrão dos módulos web puros (overlay-mode.js,
 * pacing.js, disc-range.js): script clássico no navegador
 * (global NdsLayout) + module.exports no Node. Espelho Java:
 * android/.../NdsLayout.java. Testes: web/tests/nds-layout.test.js.
 *
 * Contrato:
 * - O core expõe UM framebuffer empilhado 256x384 (tela de cima
 *   nas linhas 0..191, tela de baixo/touch nas 192..383). Cabe nos
 *   tetos atuais sem mudar SAB nem argb: web MAX_W x MAX_H =
 *   1280x720, Android argb 1280x720.
 * - Layout é decisão da CASCA (Android/web): ela recorta as duas
 *   metades do fb empilhado e desenha cada uma no seu retângulo,
 *   nearest, escala inteira quando couber (pixel perfeito).
 * - Touch/stylus: a casca mapeia o ponteiro sobre o retângulo da
 *   tela de baixo para coordenadas do DS (x 0..255, y 0..191) e
 *   entrega {down, x, y} ao core. Fora do retângulo = soltou
 *   (null), nunca clamp silencioso para a borda.
 */
(function (global) {
  'use strict';

  var SCREEN_W = 256;
  var SCREEN_H = 192;
  var FB_W = SCREEN_W;          // framebuffer empilhado
  var FB_H = SCREEN_H * 2;      // 384: cima 0..191, baixo 192..383
  var REFRESH_HZ = 59.8261;     // fallback de pacing; core reporta
  var SYSTEM_ID_WEB = 14;       // próximo livre (ps2 = 13); não renumerar
  var SYSTEM_ID_ANDROID = 11;   // próximo livre (umk3 = 10)
  var SYSTEM_ID_SAVE_STATE = 12; // próximo livre (psp = 11)
  var RASTER_KIND_RESERVED = 11; // próximo livre (saturn = 10); sem raster ainda

  var LAYOUTS = ['vertical', 'horizontal', 'top-big', 'bottom-big'];

  function normalizeLayout(layout) {
    return LAYOUTS.indexOf(layout) >= 0 ? layout : 'vertical';
  }

  /* Escala de uma tela 256x192 dentro de (availW x availH):
   * inteira quando couber (>= 1), fracionária só quando a tela
   * nem em 1x cabe (celular em paisagem com controles, p.ex.).
   * Mesmo critério do GameView Android (floor do fit). */
  function fitScale(availW, availH) {
    var fit = Math.min(availW / SCREEN_W, availH / SCREEN_H);
    if (!(fit > 0)) return 0;
    return fit >= 1 ? Math.floor(fit) : fit;
  }

  function rect(cx, cy, scale) {
    var w = Math.max(1, Math.round(SCREEN_W * scale));
    var h = Math.max(1, Math.round(SCREEN_H * scale));
    return {
      x: Math.round(cx - w / 2), y: Math.round(cy - h / 2),
      w: w, h: h, scale: scale
    };
  }

  /* Retângulos das duas telas dentro do palco (containerW x
   * containerH, já sem overlay/controles: quem chama desconta).
   * gap = respiro entre as telas em px (dobradiça visual).
   * - vertical:    cima sobre baixo, mesma escala (padrão retrato)
   * - horizontal:  lado a lado, mesma escala (padrão paisagem)
   * - top-big:     cima grande, baixo pequena embaixo (foco cima)
   * - bottom-big:  baixo grande (touch), cima pequena em cima
   * Retorna {layout, top, bottom}; bottom é o retângulo do touch. */
  function computeLayout(containerW, containerH, layout, gap) {
    layout = normalizeLayout(layout);
    gap = Math.max(0, Math.floor(gap) || 0);
    var W = Math.max(1, Math.floor(containerW) || 1);
    var H = Math.max(1, Math.floor(containerH) || 1);
    var top, bottom, s, sBig, sSmall;

    if (layout === 'horizontal') {
      s = fitScale((W - gap) / 2, H);
      top = rect(W / 2 - gap / 2 - (SCREEN_W * s) / 2, H / 2, s);
      bottom = rect(W / 2 + gap / 2 + (SCREEN_W * s) / 2, H / 2, s);
    } else if (layout === 'top-big' || layout === 'bottom-big') {
      /* Grande fica com ~72% da altura, pequena com o resto;
       * escalas independentes, cada uma inteira quando couber. */
      var bigH = Math.floor((H - gap) * 0.72);
      var smallH = H - gap - bigH;
      sBig = fitScale(W, bigH);
      sSmall = fitScale(W, smallH);
      if (layout === 'top-big') {
        top = rect(W / 2, bigH / 2, sBig);
        bottom = rect(W / 2, bigH + gap + smallH / 2, sSmall);
      } else {
        top = rect(W / 2, smallH / 2, sSmall);
        bottom = rect(W / 2, smallH + gap + bigH / 2, sBig);
      }
    } else { /* vertical */
      s = fitScale(W, (H - gap) / 2);
      top = rect(W / 2, H / 2 - gap / 2 - (SCREEN_H * s) / 2, s);
      bottom = rect(W / 2, H / 2 + gap / 2 + (SCREEN_H * s) / 2, s);
    }
    return { layout: layout, top: top, bottom: bottom };
  }

  /* Ponteiro (px do palco) -> touch do DS sobre o retângulo da
   * tela de baixo. Dentro: {down:true, x:0..255, y:0..191}.
   * Fora (inclusive sobre a tela de cima ou no gap): null — a
   * casca traduz para down=false, sem grudar na borda. */
  function pointToTouch(px, py, bottomRect) {
    if (!bottomRect || !(bottomRect.w > 0) || !(bottomRect.h > 0)) return null;
    var rx = px - bottomRect.x;
    var ry = py - bottomRect.y;
    if (rx < 0 || ry < 0 || rx >= bottomRect.w || ry >= bottomRect.h) return null;
    return {
      down: true,
      x: Math.min(SCREEN_W - 1, Math.floor(rx * SCREEN_W / bottomRect.w)),
      y: Math.min(SCREEN_H - 1, Math.floor(ry * SCREEN_H / bottomRect.h))
    };
  }

  /* Classificação do catálogo (espelho do guessCore planejado no
   * server.js): .nds é extensão inequívoca, como .nes/.sfc — vale
   * em qualquer pasta; roms/nds/ é a pasta recomendada. NDS é
   * cartucho: download inteiro, NUNCA disco sob demanda/Range. */
  function guessCore(ext, relativePath) {
    var e = String(ext || '').toLowerCase();
    if (e && e.charAt(0) !== '.') e = '.' + e;
    if (e === '.nds') return 'nds';
    return null;
  }

  function isDiscSystem(system) {
    /* NDS fora de propósito: disc-range.js/DISC_SYSTEMS segue só
     * psp/ps1/saturn/ps2. ROM .nds baixa inteira (teto normal). */
    return ['psp', 'ps1', 'saturn', 'ps2'].indexOf(system) >= 0;
  }

  var api = {
    SCREEN_W: SCREEN_W, SCREEN_H: SCREEN_H,
    FB_W: FB_W, FB_H: FB_H,
    REFRESH_HZ: REFRESH_HZ,
    SYSTEM_ID_WEB: SYSTEM_ID_WEB,
    SYSTEM_ID_ANDROID: SYSTEM_ID_ANDROID,
    SYSTEM_ID_SAVE_STATE: SYSTEM_ID_SAVE_STATE,
    RASTER_KIND_RESERVED: RASTER_KIND_RESERVED,
    LAYOUTS: LAYOUTS,
    normalizeLayout: normalizeLayout,
    fitScale: fitScale,
    computeLayout: computeLayout,
    pointToTouch: pointToTouch,
    guessCore: guessCore,
    isDiscSystem: isDiscSystem
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.NdsLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);
