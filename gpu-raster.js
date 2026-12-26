/* Emuladores Zig — rasterização GPU de verdade na web (SNES + NES).
 *
 * Antes: o F9 só trocava a APRESENTAÇÃO (upload + escala nearest do
 * framebuffer já desenhado pela CPU wasm); o raster era sempre CPU e
 * o ms não mudava. Aqui quem reconstrói cada pixel é um compute
 * shader WebGPU, a partir do estado por scanline exportado pelo core
 * wasm (src/frontend/web_main.zig, exports emu_gpu_raster_*):
 *
 *   SNES: VRAM 64 KiB + OAM 544 B + CGRAM 512 B + estado/scanline
 *         (32 u32 por linha) -> shader portado 1:1 do Android
 *         (src/frontend/android_shaders/snes.glsl, gerado do
 *         src/video/shaders/snes_scanline.frag do Windows).
 *   NES:  primitivas tileline gravadas por scanline (74 u32/linha:
 *         meta_w + 32 cores + 33 tiles BG + 8 sprites) -> shader
 *         portado 1:1 de android_shaders/tileline.glsl (o mesmo
 *         shader também cobre Mega Drive, system=1; o export do
 *         MD ainda não foi ligado no web_main — declarado).
 *
 * Com o raster GPU ligado o core NÃO rasteriza na CPU
 * (emu_run_frame pula o renderSoftware; render_us = 0 no worker e
 * quem mede render é este módulo: upload do estado + dispatch).
 * Equivalência pixel a pixel CPU x GPU provada headless com Dawn
 * (WebGPU real sobre Vulkan/lavapipe) em Bomberman/Mario (SNES) e
 * Contra/Mario (NES) — ver web/tests/gpu-raster-proof.md.
 *
 * WebGL2/WebGL1/Canvas2D não têm compute: nesses caminhos o raster
 * continua CPU wasm e só a apresentação muda — o rótulo do F9 e do
 * overlay dizem isso explicitamente, sem vender apresentação como
 * raster GPU.
 *
 * ------------------------------------------------------------------
 * INTEGRAÇÃO (pai liga em app.js/worker.js; este arquivo não toca
 * nos dois):
 *
 * 1) Carregar na página depois de presenter-selection.js:
 *      <script src="gpu-raster.js"></script>   // window.GpuRaster
 *    E no worker (só p/ ler o estado do wasm):
 *      importScripts('gpu-raster.js');         // self.GpuRaster
 *
 * 2) Worker: ao ligar o modo GPU (mensagem nova do app, ex.
 *    {type:'gpu-raster', on:true}), chamar
 *    ex.emu_gpu_raster_set_enabled(1) e conferir o retorno (1 =
 *    aplicado; 0 = sistema sem raster GPU, segue CPU declarado).
 *    A cada quadro com GPU aplicado, em vez de copiar o fb p/ o
 *    SAB, copiar o estado: GpuRaster.readStateFromWasm(ex) e
 *    GpuRaster.packState(fbView, state) reusando a região do fb
 *    do SAB (estado máx. ~93 KiB << fb 1280x720) + publicar no
 *    cabeçalho kind/height (slots livres, ex. [10]=kind,
 *    [11]=height, [12]=bytes do estado). renderUs do cabeçalho
 *    vai 0 (o core não rasterizou); emuUs segue igual.
 *    Desligar: emu_gpu_raster_set_enabled(0) e volta o fb CPU.
 *    Ao LIGAR, o estado GPU vale a partir do PRÓXIMO quadro
 *    emulado (no NES as primitivas são gravadas durante a
 *    emulação; o quadro já rasterizado na CPU não tem estado
 *    GPU) — no quadro da troca, apresente o fb CPU uma vez.
 *    Netplay: não ligar (o lockstep rasteriza CPU p/ o hash de
 *    fb; ligar ali pagaria os dois rasters).
 *
 * 3) App (thread principal): criar uma vez sobre o MESMO device/
 *    canvas do apresentador WebGPU atual:
 *      const gr = await GpuRaster.create({
 *        device: webgpuPresenter.device,
 *        context: webgpuPresenter.context,
 *        format: webgpuPresenter.format });
 *    Por quadro GPU: ler o estado do SAB com
 *    GpuRaster.unpackState(fbView, kind, height) e apresentar:
 *      const r = gr.present(state, { dstW, dstH, stretch });
 *      // r.renderMs = upload+dispatch do raster (GPU timestamp
 *      // quando o device tem 'timestamp-query', senão submit CPU,
 *      // nomeado em r.renderKind); r.apresMs = escala+blit.
 *      state.renderMs = ema(state.renderMs, r.renderMs);
 *      state.apresMs  = ema(state.apresMs, r.apresMs);
 *    Sem readback: o fb rasterizado fica na GPU (storage buffer)
 *    e a escala nearest lê dele direto. readback() existe só p/
 *    prova/teste.
 *
 * 4) Eixos independentes (F9 / Shift+F9, botões separados):
 *      let axes = GpuRaster.initialAxes({kind, webgpu: !!device});
 *      F9:       const r = GpuRaster.toggleRaster(axes, {kind, webgpu});
 *                axes = r.axes; setStatus(r.notice);
 *                // indisponível: changed=false, nada muda (nem a
 *                // apresentação); disponível: mensagem ao worker
 *                // ligando/desligando o raster GPU.
 *      Shift+F9: const r = GpuRaster.cyclePresenter(axes, supportedIds);
 *                axes = r.axes; // só apresentação; raster intacto
 *      Botões:   GpuRaster.axesLabels(axes, activePresenterId)
 *                -> {rasterButton, presenterButton}
 *      Overlay:  GpuRaster.overlayText({axes, activePresenter,
 *                emuMs, renderMs, apresMs, renderKind, readbackMs})
 *    Combinações por quadro:
 *      raster cpu            -> fb CPU do SAB no apresentador ativo
 *                               (caminho atual, pacing intacto);
 *      raster gpu + WebGPU   -> gr.present(state, ...) sem readback;
 *      raster gpu + outro    -> const rb = await gr.rasterizeToCpu(state);
 *                               apresentar rb.fb (Uint8Array RGBA) no
 *                               WebGL/Canvas; renderMs do overlay =
 *                               rb.renderMs + rb.readbackMs,
 *                               readbackMs = rb.readbackMs declarado.
 *    GpuRaster.needsReadback(axes, activePresenterId) decide.
 * ------------------------------------------------------------------
 */
(function (global) {
  'use strict';

  var KIND = { none: 0, snes: 1, nes: 2 };
  var KIND_NAME = { 0: 'nenhum', 1: 'snes', 2: 'nes' };

  /* Layout do estado exportado pelo wasm (contrato com
   * web_main.zig emu_gpu_raster_buffer_*; ordem = índice). */
  var STATE_LAYOUT = {
    1: { // SNES
      width: 256, maxHeight: 240,
      buffers: [
        { name: 'vram', bytes: 65536 },
        { name: 'oam', bytes: 544 },
        { name: 'cgram', bytes: 512 },
        { name: 'states', bytesPerLine: 128 } // height * 128
      ]
    },
    2: { // NES (tileline)
      width: 256, height: 240, wordsPerLine: 74,
      buffers: [{ name: 'words', bytes: 240 * 74 * 4 }]
    }
  };

  function bufferBytes(spec, height) {
    return spec.bytesPerLine ? spec.bytesPerLine * height : spec.bytes;
  }
  function stateBytes(kind, height) {
    var layout = STATE_LAYOUT[kind];
    if (!layout) return 0;
    var total = 0;
    for (var i = 0; i < layout.buffers.length; i++)
      total += bufferBytes(layout.buffers[i], height);
    return total;
  }
  function supportsKind(kind) { return !!STATE_LAYOUT[kind]; }

  /* Worker: lê o estado do último quadro do wasm (cópias; a
   * memória linear pode crescer e invalidar views). Retorna
   * null se o sistema atual não tem raster GPU ou o core é
   * antigo (sem os exports) — chamador cai p/ CPU declarado. */
  function readStateFromWasm(ex) {
    if (!ex || typeof ex.emu_gpu_raster_kind !== 'function') return null;
    var kind = ex.emu_gpu_raster_kind() | 0;
    if (!supportsKind(kind)) return null;
    var width = ex.emu_gpu_raster_width() | 0;
    var height = ex.emu_gpu_raster_height() | 0;
    var count = ex.emu_gpu_raster_buffer_count() | 0;
    var buffers = [];
    for (var i = 0; i < count; i++) {
      var ptr = ex.emu_gpu_raster_buffer_ptr(i) >>> 0;
      var len = ex.emu_gpu_raster_buffer_len(i) | 0;
      buffers.push(new Uint8Array(ex.memory.buffer, ptr, len).slice());
    }
    return { kind: kind, width: width, height: height, buffers: buffers };
  }

  /* Empacota o estado num Uint8Array destino (ex.: região do fb
   * no SAB), buffers em sequência sem padding. Retorna bytes. */
  function packState(dst, state) {
    var off = 0;
    for (var i = 0; i < state.buffers.length; i++) {
      dst.set(state.buffers[i], off);
      off += state.buffers[i].length;
    }
    return off;
  }

  /* Inverso do packState: views (sem cópia) sobre src. Quem
   * apresenta deve subir p/ a GPU antes do próximo quadro
   * sobrescrever o SAB — writeBuffer copia na hora, então o
   * uso normal (present no mesmo tick) é seguro. */
  function unpackState(src, kind, height) {
    var layout = STATE_LAYOUT[kind];
    if (!layout) return null;
    var buffers = [], off = 0;
    for (var i = 0; i < layout.buffers.length; i++) {
      var n = bufferBytes(layout.buffers[i], height);
      buffers.push(src.subarray(off, off + n));
      off += n;
    }
    return { kind: kind, width: layout.width, height: height, buffers: buffers };
  }

  /* ---------------- Eixos independentes F9 / Shift+F9 ----------------
   * F9        = raster: CPU wasm <-> GPU WebGPU compute (SNES/NES).
   *             Onde o raster GPU não existe (outro sistema ou sem
   *             WebGPU), F9 declara indisponível e NÃO mexe em nada
   *             — nem no raster, nem na apresentação.
   * Shift+F9  = apresentação: automática -> Canvas2D -> WebGL1 ->
   *             WebGL2 -> WebGPU (só os suportados) -> automática.
   * Um eixo nunca altera o outro (provado em web/tests/
   * gpu-raster.test.js). Raster GPU apresentando em WebGL/Canvas
   * passa por readback (GPU->CPU) com custo medido e declarado no
   * overlay; apresentando em WebGPU não há readback. */
  var PRESENTER_LABEL = {
    webgpu: 'WebGPU', webgl2: 'WebGL2', webgl1: 'WebGL1',
    canvas2d: 'Canvas2D', auto: 'automática'
  };
  var PRESENTER_CYCLE = ['auto', 'canvas2d', 'webgl1', 'webgl2', 'webgpu'];

  /* opts: {kind, webgpu} — webgpu = device WebGPU disponível
   * (independe do apresentador escolhido no outro eixo). */
  function rasterAvailability(opts) {
    opts = opts || {};
    if (!supportsKind(opts.kind))
      return { available: false,
        reason: 'raster GPU indisponível neste sistema (só SNES/NES por enquanto)' };
    if (!opts.webgpu)
      return { available: false,
        reason: 'raster GPU indisponível: sem WebGPU neste navegador/aparelho' };
    return { available: true, reason: '' };
  }

  /* Estado dos dois eixos. Padrão: raster GPU onde existe
   * (é o pedido), apresentação automática. */
  function initialAxes(opts) {
    var av = rasterAvailability(opts);
    return {
      raster: av.available ? 'gpu' : 'cpu',
      presenter: 'auto',
      rasterAvailable: av.available,
      rasterReason: av.reason
    };
  }

  /* F9: alterna SÓ o raster. Indisponível: devolve o mesmo
   * estado + notice p/ a UI declarar, sem tocar apresentação. */
  function toggleRaster(axes, opts) {
    var av = rasterAvailability(opts);
    if (!av.available) {
      return { axes: axes, changed: false, notice: av.reason };
    }
    var next = {
      raster: axes.raster === 'gpu' ? 'cpu' : 'gpu',
      presenter: axes.presenter,
      rasterAvailable: true, rasterReason: ''
    };
    return { axes: next, changed: true,
      notice: 'raster: ' + rasterLabel(next) + ' [F9]' };
  }

  /* Shift+F9: cicla SÓ a apresentação entre automática e os
   * apresentadores suportados, na ordem do ciclo. */
  function cyclePresenter(axes, supported) {
    supported = supported || [];
    var options = PRESENTER_CYCLE.filter(function (id) {
      return id === 'auto' || supported.indexOf(id) >= 0;
    });
    var i = options.indexOf(axes.presenter);
    var nextPresenter = options[(i + 1) % options.length];
    var next = {
      raster: axes.raster,
      presenter: nextPresenter,
      rasterAvailable: axes.rasterAvailable,
      rasterReason: axes.rasterReason
    };
    return { axes: next, changed: nextPresenter !== axes.presenter,
      notice: 'apresentação: ' + presenterLabel(next) + ' [Shift+F9]' };
  }

  function rasterLabel(axes) {
    return axes.raster === 'gpu'
      ? 'GPU WebGPU (compute)' : 'CPU wasm';
  }
  function presenterLabel(axes, activePresenter) {
    if (axes.presenter === 'auto')
      return 'automática' + (activePresenter
        ? ' (' + (PRESENTER_LABEL[activePresenter] || activePresenter) + ')'
        : '');
    return PRESENTER_LABEL[axes.presenter] || axes.presenter;
  }
  /* Rótulos dos botões/seletores separados da UI. */
  function axesLabels(axes, activePresenter) {
    return {
      rasterButton: 'F9 · raster ' + rasterLabel(axes) +
        (axes.rasterAvailable ? '' : ' (GPU indisponível)'),
      presenterButton: 'Shift+F9 · apresentação ' +
        presenterLabel(axes, activePresenter)
    };
  }
  /* Raster GPU + apresentador que não é WebGPU = readback. */
  function needsReadback(axes, activePresenter) {
    return axes.raster === 'gpu' && activePresenter !== 'webgpu';
  }

  /* Overlay: dois estados + emu+render+apres=total. readbackMs
   * (quando há) entra declarado dentro do render e nomeado. */
  function fmtMs(ms) {
    return (Math.round(ms * 100) / 100).toFixed(2).replace('.', ',');
  }
  function overlayText(o) {
    var total = o.emuMs + o.renderMs + o.apresMs;
    var lines = 'raster ' + rasterLabel(o.axes) +
      ' · apresentação ' + presenterLabel(o.axes, o.activePresenter) +
      '\n' +
      'emu ' + fmtMs(o.emuMs) + ' + render ' + fmtMs(o.renderMs) +
      ' + apres ' + fmtMs(o.apresMs) + ' = ' + fmtMs(total) + ' ms';
    var notes = [];
    if (o.renderKind) notes.push('render: ' + o.renderKind);
    if (o.readbackMs != null)
      notes.push('readback GPU->CPU ' + fmtMs(o.readbackMs) +
        ' ms (raster GPU apresentando fora do WebGPU)');
    if (notes.length) lines += ' (' + notes.join('; ') + ')';
    return lines;
  }

  /* ==================================================================
   * Shader NES (tileline) — port WGSL 1:1 de
   * src/frontend/android_shaders/tileline.glsl (compute GLES 3.1,
   * gerado de src/video/shaders/tileline.frag). Workgroup 64x4,
   * palavras das 4 linhas em workgroup memory. system: 0 NES,
   * 1 Mega Drive (MD no shader, export ainda não ligado).
   * Bindings: 0 words (read), 1 fb (read_write), 2 uniform.
   * ================================================================== */
  var TILELINE_WGSL = /* wgsl */`
struct FrameInfo {
  system: u32,
  words_per_line: u32,
  frame_w: u32,
  frame_h: u32,
};
@group(0) @binding(0) var<storage, read> words: array<u32>;
@group(0) @binding(1) var<storage, read_write> fb: array<u32>;
@group(0) @binding(2) var<uniform> frame: FrameInfo;

var<workgroup> sh_words: array<array<u32, 358>, 4>;
var<private> sh_line: u32;

fn W(base: u32, i: u32) -> u32 { return sh_words[base][i]; }

fn argbPack(c: u32) -> u32 {
  return ((c >> 16u) & 0xFFu) | (((c >> 8u) & 0xFFu) << 8u) |
         ((c & 0xFFu) << 16u) | 0xFF000000u;
}

// ---------------- NES ----------------
// Linha: meta_w, colors[32] ARGB, bg[33] (lo|hi<<8|pal<<16),
// sprites[8] (lo|hi<<8|x<<16|attr<<24), ordem de prioridade.
fn nesPixel(base: u32, x: u32) -> u32 {
  let meta_w = W(base, 0u);
  let mask = meta_w & 0xFFu;
  let fine_x = (meta_w >> 8u) & 7u;
  let spr_count = (meta_w >> 16u) & 0xFFu;
  let show_bg = (meta_w & (1u << 24u)) != 0u;
  let show_spr = (meta_w & (1u << 25u)) != 0u;

  var bg_pal_idx = 0u;
  var bg_opaque = false;
  if (show_bg && !(x < 8u && (mask & 0x02u) == 0u)) {
    let sx = x + fine_x;
    let tile = W(base, 33u + (sx >> 3u));
    let bit = 7u - (sx & 7u);
    let pix = (((tile >> 8u) >> bit) & 1u) * 2u + ((tile >> bit) & 1u);
    if (pix != 0u) {
      bg_opaque = true;
      bg_pal_idx = ((tile >> 16u) & 3u) * 4u + pix;
    }
  }

  var spr_pal_idx = 0u;
  var spr_opaque = false;
  var spr_behind = false;
  if (show_spr && !(x < 8u && (mask & 0x04u) == 0u)) {
    for (var i = 0u; i < 8u; i++) {
      if (i >= spr_count) { break; }
      let s = W(base, 66u + i);
      let sx0 = (s >> 16u) & 0xFFu;
      if (x < sx0 || x >= sx0 + 8u) { continue; }
      let bit = 7u - (x - sx0);
      let pix = (((s >> 8u) >> bit) & 1u) * 2u + ((s >> bit) & 1u);
      if (pix == 0u) { continue; }
      spr_opaque = true;
      spr_behind = ((s >> 24u) & 0x20u) != 0u;
      spr_pal_idx = 16u + (((s >> 24u) & 3u) * 4u) + pix;
      break;
    }
  }

  var idx = 0u;
  if (spr_opaque && (!bg_opaque || !spr_behind)) { idx = spr_pal_idx; }
  else if (bg_opaque) { idx = bg_pal_idx; }
  return argbPack(W(base, 1u + idx));
}

// ---------------- Mega Drive (system=1; export não ligado) ----------------
fn cramWord(base: u32, i: u32) -> u32 {
  return (W(base, 2u + (i >> 1u)) >> ((i & 1u) * 16u)) & 0xFFFFu;
}

fn mdColor(base: u32, pal_idx: u32, bright: u32) -> u32 {
  let word = cramWord(base, pal_idx);
  let cr = (word >> 1u) & 7u;
  let cg = (word >> 5u) & 7u;
  let cb = (word >> 9u) & 7u;
  var lr = cr * 2u; var lg = cg * 2u; var lb = cb * 2u;
  if (bright == 1u) { lr = cr; lg = cg; lb = cb; }
  else if (bright == 2u) { lr = cr + 7u; lg = cg + 7u; lb = cb + 7u; }
  return ((lr * 583u) >> 5u) | (((lg * 583u) >> 5u) << 8u) |
         (((lb * 583u) >> 5u) << 16u) | 0xFF000000u;
}

fn mdPixel(base: u32, x: u32) -> u32 {
  let meta_w = W(base, 0u);
  let backdrop = ((meta_w >> 13u) & 3u) * 16u + ((meta_w >> 9u) & 0xFu);
  let sh = (meta_w & (1u << 15u)) != 0u;
  let display = (meta_w & (1u << 16u)) != 0u;
  let span_count = (meta_w >> 17u) & 0xFFu;
  if (!display) { return mdColor(base, backdrop, 0u); }

  var layer_idx = array<u32, 3>(0u, 0u, 0u);
  var layer_pal = array<u32, 3>(0u, 0u, 0u);
  var layer_prio = array<bool, 3>(false, false, false);
  var layer_present = array<bool, 3>(false, false, false);
  for (var i = 0u; i < span_count; i++) {
    let s0 = W(base, 34u + i * 2u);
    let x0 = s0 & 0x1FFu;
    let count = (s0 >> 9u) & 0x1Fu;
    if (x < x0 || x >= x0 + count) { continue; }
    let layer = (s0 >> 14u) & 3u;
    if (layer_present[layer]) { continue; }
    let offset = (s0 >> 19u) & 7u;
    let nibbles = W(base, 35u + i * 2u);
    let idx = (nibbles >> ((offset + (x - x0)) * 4u)) & 0xFu;
    if (idx == 0u) { continue; }
    layer_present[layer] = true;
    layer_idx[layer] = idx;
    layer_pal[layer] = (s0 >> 16u) & 3u;
    layer_prio[layer] = (s0 & (1u << 18u)) != 0u;
    if (layer_present[0] && layer_present[1] && layer_present[2]) { break; }
  }

  var tier = 0u;
  var winner = backdrop;
  var winner_idx = (meta_w >> 9u) & 0xFu;
  if (layer_present[0]) {
    tier = select(1u, 4u, layer_prio[0]);
    winner = layer_pal[0] * 16u + layer_idx[0];
    winner_idx = layer_idx[0];
  }
  let tier_a = select(2u, 5u, layer_prio[1]);
  if (layer_present[1] && tier_a > tier) {
    tier = tier_a;
    winner = layer_pal[1] * 16u + layer_idx[1];
    winner_idx = layer_idx[1];
  }

  if (layer_present[2]) {
    let s_idx = layer_idx[2];
    let s_pal = layer_pal[2];
    if (sh && s_pal == 3u && (s_idx == 14u || s_idx == 15u)) {
      return mdColor(base, winner, select(1u, 2u, s_idx == 14u));
    }
    let sprite_tier = select(3u, 6u, layer_prio[2]);
    if (sprite_tier > tier) {
      let bright = select(0u, 1u, sh && !layer_prio[2] && s_idx != 14u);
      return mdColor(base, s_pal * 16u + s_idx, bright);
    }
  }
  let bright = select(0u, 1u, sh && tier < 4u && winner_idx != 14u);
  return mdColor(base, winner, bright);
}

fn pixelMain(x: u32, y: u32) -> u32 {
  if (x >= frame.frame_w || y >= frame.frame_h) { return 0xFF000000u; }
  if (frame.system == 0u) { return nesPixel(sh_line, x); }
  return mdPixel(sh_line, x);
}

@compute @workgroup_size(64, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>,
        @builtin(local_invocation_id) lid: vec3<u32>,
        @builtin(workgroup_id) wg: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  let tid = lid.y * 64u + lid.x;
  sh_line = lid.y;
  let wpl = frame.words_per_line;
  let line0 = wg.y * 4u;
  for (var k = tid; k < 4u * wpl; k += 256u) {
    let line = line0 + k / wpl;
    let col = k - (k / wpl) * wpl;
    sh_words[k / wpl][col] =
      select(0u, words[line * wpl + col], line < frame.frame_h);
  }
  workgroupBarrier();
  if (x >= frame.frame_w || y >= frame.frame_h) { return; }
  fb[y * frame.frame_w + x] = pixelMain(x, y);
}
`;

  /* ==================================================================
   * Shader SNES — port WGSL 1:1 de
   * src/frontend/android_shaders/snes.glsl (compute GLES 3.1 com
   * caches em shared memory, gerado de
   * src/video/shaders/snes_scanline.frag). Reconstrói cada pixel
   * do estado por scanline + VRAM/OAM/CGRAM: mesma prioridade,
   * janelas, color math, mosaic, Mode 7 e limite de sprites do
   * renderer software (referência de equivalência).
   * Bindings: 0 vram, 1 oam, 2 cgram, 3 states (read),
   *           4 fb (read_write), 5 uniform {height,...}.
   * Workgroup 64x4 (4 scanlines); dispatch (4, ceil(height/4)).
   * ================================================================== */
  var SNES_WGSL = /* wgsl */`
struct FrameInfo {
  height: u32,
  reserved0: u32,
  reserved1: u32,
  reserved2: u32,
};
@group(0) @binding(0) var<storage, read> vram: array<u32>;
@group(0) @binding(1) var<storage, read> oam: array<u32>;
@group(0) @binding(2) var<storage, read> cgram: array<u32>;
@group(0) @binding(3) var<storage, read> states: array<u32>;
@group(0) @binding(4) var<storage, read_write> fb: array<u32>;
@group(0) @binding(5) var<uniform> frame: FrameInfo;

var<workgroup> sh_oam: array<u32, 136>;
var<workgroup> sh_cgram: array<u32, 128>;
var<workgroup> sh_state: array<array<u32, 21>, 4>;
var<workgroup> sh_par: array<array<u32, 10>, 4>;
var<workgroup> sh_spr_count: array<i32, 4>;
var<workgroup> sh_spr: array<array<array<u32, 2>, 32>, 4>;
var<workgroup> sh_bg: array<array<u32, 256>, 4>;
var<private> spr_line: u32;

fn vramWord(i: u32) -> u32 {
  return (vram[(i & 0x7FFFu) >> 1u] >> ((i & 1u) * 16u)) & 0xFFFFu;
}
fn oamByte(i: u32) -> u32 {
  return (sh_oam[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu;
}
fn cgramWord(i: u32) -> u32 {
  return (sh_cgram[(i & 0xFFu) >> 1u] >> ((i & 1u) * 16u)) & 0xFFFFu;
}

fn W(i: u32) -> u32 { return sh_state[spr_line][i]; }
fn byteAt(word: u32, idx: u32) -> u32 { return (word >> (idx * 8u)) & 0xFFu; }

fn f_inidisp() -> u32 { return byteAt(W(0u), 0u); }
fn f_obsel() -> u32 { return byteAt(W(0u), 1u); }
fn f_bgmode() -> u32 { return byteAt(W(0u), 2u); }
fn f_mosaic() -> u32 { return byteAt(W(0u), 3u); }
fn f_bgsc(n: u32) -> u32 { return byteAt(W(1u), n); }
fn f_bgnba(n: u32) -> u32 { return byteAt(W(2u), n); }
fn f_hofs(n: u32) -> u32 {
  return (W(3u + (n >> 1u)) >> ((n & 1u) * 16u)) & 0xFFFFu;
}
fn f_vofs(n: u32) -> u32 {
  return (W(5u + (n >> 1u)) >> ((n & 1u) * 16u)) & 0xFFFFu;
}
fn f_m7sel() -> u32 { return byteAt(W(7u), 0u); }
fn f_w12sel() -> u32 { return byteAt(W(7u), 1u); }
fn f_w34sel() -> u32 { return byteAt(W(7u), 2u); }
fn f_wobjsel() -> u32 { return byteAt(W(7u), 3u); }
fn f_wh(n: u32) -> u32 { return byteAt(W(8u), n); }
fn f_wbglog() -> u32 { return byteAt(W(9u), 0u); }
fn f_wobjlog() -> u32 { return byteAt(W(9u), 1u); }
fn f_tm() -> u32 { return byteAt(W(9u), 2u); }
fn f_ts() -> u32 { return byteAt(W(9u), 3u); }
fn f_tmw() -> u32 { return byteAt(W(10u), 0u); }
fn f_tsw() -> u32 { return byteAt(W(10u), 1u); }
fn f_cgwsel() -> u32 { return byteAt(W(10u), 2u); }
fn f_cgadsub() -> u32 { return byteAt(W(10u), 3u); }
fn f_fixed() -> u32 { return W(11u) & 0xFFFFu; }
fn f_setini() -> u32 { return byteAt(W(11u), 2u); }
fn f_oam_priority() -> bool { return (W(11u) & 0x01000000u) != 0u; }
fn f_oam_addr() -> u32 { return W(12u) & 0xFFFFu; }
fn f_m7(i: u32) -> i32 { return i32(W(13u + i)); }

fn bppOf(mode: u32, n: u32) -> i32 {
  switch (mode * 4u + n) {
    case 0u, 1u, 2u, 3u: { return 2; }
    case 4u, 5u: { return 4; }
    case 6u: { return 2; }
    case 8u, 9u: { return 4; }
    case 12u: { return 8; }
    case 13u: { return 4; }
    case 16u: { return 8; }
    case 17u: { return 2; }
    case 20u: { return 4; }
    case 21u: { return 2; }
    case 24u: { return 4; }
    default: { return 0; }
  }
}

fn zOf(zm: u32, layer: u32, pri: i32) -> i32 {
  var packed = 0u;
  switch (zm * 5u + layer) {
    case 0u: { packed = 0x00B8u; }
    case 1u: { packed = 0x00A7u; }
    case 2u: { packed = 0x0052u; }
    case 3u: { packed = 0x0041u; }
    case 4u: { packed = 0xC963u; }
    case 5u: { packed = 0x0096u; }
    case 6u: { packed = 0x0085u; }
    case 7u: { packed = 0x0031u; }
    case 9u: { packed = 0xA742u; }
    case 10u: { packed = 0x0073u; }
    case 11u: { packed = 0x0051u; }
    case 14u: { packed = 0x8642u; }
    case 15u: { packed = 0x0073u; }
    case 16u: { packed = 0x0051u; }
    case 19u: { packed = 0x8642u; }
    case 20u: { packed = 0x0073u; }
    case 21u: { packed = 0x0051u; }
    case 24u: { packed = 0x8642u; }
    case 25u: { packed = 0x0073u; }
    case 26u: { packed = 0x0051u; }
    case 29u: { packed = 0x8642u; }
    case 30u: { packed = 0x0051u; }
    case 34u: { packed = 0x6432u; }
    case 35u: { packed = 0x0033u; }
    case 36u: { packed = 0x0051u; }
    case 39u: { packed = 0x7642u; }
    case 40u: { packed = 0x0096u; }
    case 41u: { packed = 0x0085u; }
    case 42u: { packed = 0x00B1u; }
    case 44u: { packed = 0xA742u; }
    default: { packed = 0u; }
  }
  return i32((packed >> (u32(pri) * 4u)) & 0xFu);
}

fn sprSize(sel: u32, big: u32) -> vec2<i32> {
  let wl = select(0x44544333u, 0x55665654u, big != 0u);
  let hl = select(0x55544333u, 0x56665654u, big != 0u);
  let sh = sel * 4u;
  return vec2<i32>(i32(1u << ((wl >> sh) & 0xFu)),
                   i32(1u << ((hl >> sh) & 0xFu)));
}

fn mapEntry(n: u32, tx: u32, ty: u32) -> u32 {
  let sc = f_bgsc(n);
  let base = (sc & 0xFCu) << 8u;
  var off = ((ty & 31u) << 5u) | (tx & 31u);
  if ((tx & 32u) != 0u && (sc & 1u) != 0u) { off += 0x400u; }
  if ((ty & 32u) != 0u && (sc & 2u) != 0u) {
    off += select(0x400u, 0x800u, (sc & 1u) != 0u);
  }
  return vramWord(base + off);
}

fn tilePixel(addr: u32, bpp: i32, fy: u32, fx: u32) -> u32 {
  let sh = 7u - fx;
  let p0 = vramWord(addr + fy);
  var c = (p0 >> sh) & 1u;
  c |= ((p0 >> (sh + 8u)) & 1u) << 1u;
  if (bpp >= 4) {
    let p1 = vramWord(addr + 8u + fy);
    c |= ((p1 >> sh) & 1u) << 2u;
    c |= ((p1 >> (sh + 8u)) & 1u) << 3u;
  }
  if (bpp == 8) {
    let p2 = vramWord(addr + 16u + fy);
    let p3 = vramWord(addr + 24u + fy);
    c |= ((p2 >> sh) & 1u) << 4u;
    c |= ((p2 >> (sh + 8u)) & 1u) << 5u;
    c |= ((p3 >> sh) & 1u) << 6u;
    c |= ((p3 >> (sh + 8u)) & 1u) << 7u;
  }
  return c;
}

fn directColor(c: u32, pal: u32) -> u32 {
  let r = ((c & 7u) << 2u) | ((pal & 1u) << 1u);
  let g = (((c >> 3u) & 7u) << 2u) | (pal & 2u);
  let b = (((c >> 6u) & 3u) << 3u) | (pal & 4u);
  return r | (g << 5u) | (b << 10u);
}

// Pixel de BG: x=índice CGRAM (-1 transparente, bit16 = cor
// direta), y=prioridade.
fn bgPixel(n: u32, mode: u32, v_line: u32, width: u32,
           x: u32) -> vec2<i32> {
  let bpp = bppOf(mode, n);
  let big = (f_bgmode() & (0x10u << n)) != 0u;
  let tile_w = select(8u, 16u, big || width == 512u);
  let tile_h = select(8u, 16u, big);
  let pal_base = select(0, i32(n) * 32, mode == 0u);
  let tile_base = f_bgnba(n) << 12u;
  let tile_words = u32(bpp) * 4u;
  var hs = f_hofs(n);
  let vs = f_vofs(n);
  let mos = select(1u, (f_mosaic() >> 4u) + 1u,
                   (f_mosaic() & (1u << n)) != 0u);
  var yy = v_line;
  if (mos > 1u) { yy = v_line - ((v_line - 1u) % mos); }
  let opt = mode == 2u || mode == 4u || mode == 6u;
  let hires_shift = select(0u, 1u, width == 512u);
  if (width == 512u) { hs <<= 1u; }

  var sx = x;
  if (mos > 1u) {
    let mx = sx >> hires_shift;
    sx = (mx - (mx % mos)) << hires_shift;
  }
  var lhs = hs;
  var lvs = vs;
  if (opt && ((sx + (hs & 7u)) >> 3u) >= 1u) {
    let col = ((sx + (hs & 7u)) >> 3u) - 1u;
    let ox = (f_hofs(2u) >> 3u) + col;
    let oy = f_vofs(2u) >> 3u;
    var eh = mapEntry(2u, ox, oy);
    var ev = 0u;
    if (mode == 4u) {
      if ((eh & 0x8000u) != 0u) { ev = eh; eh = 0u; }
    } else {
      ev = mapEntry(2u, ox, oy + 1u);
    }
    let bit = 0x2000u << n;
    if ((eh & bit) != 0u) {
      let nh = eh & 0x3FFu;
      lhs = select((nh & 0x3F8u) | (hs & 7u),
                   (nh << 1u) | (hs & 15u), hires_shift == 1u);
    }
    if ((ev & bit) != 0u) { lvs = ev & 0x3FFu; }
  }
  let px = sx + lhs;
  let py = yy + lvs;
  let entry = mapEntry(n, px >> select(3u, 4u, tile_w == 16u),
                          py >> select(3u, 4u, tile_h == 16u));
  let hflip = (entry & 0x4000u) != 0u;
  let vflip = (entry & 0x8000u) != 0u;
  var tile = entry & 0x3FFu;
  var fy = py & 7u;
  var fx = px & 7u;
  if (tile_w == 16u) {
    var subx = (px >> 3u) & 1u;
    if (hflip) { subx ^= 1u; }
    tile += subx;
  }
  if (tile_h == 16u) {
    var suby = (py >> 3u) & 1u;
    if (vflip) { suby ^= 1u; }
    tile += suby << 4u;
  }
  if (vflip) { fy = 7u - fy; }
  let t_addr = (tile_base + (tile & 0x3FFu) * tile_words) & 0x7FFFu;
  if (hflip) { fx = 7u - fx; }
  let c = tilePixel(t_addr, bpp, fy, fx);
  if (c == 0u) { return vec2<i32>(-1, 0); }
  let pal = (entry >> 10u) & 7u;
  var pix = 0;
  if (bpp == 8) {
    pix = select(i32(c), i32(0x10000u | directColor(c, pal)),
                 (f_cgwsel() & 1u) != 0u);
  } else if (bpp == 4) {
    pix = pal_base + i32(pal) * 16 + i32(c);
  } else {
    pix = pal_base + i32(pal) * 4 + i32(c);
  }
  return vec2<i32>(pix, i32((entry >> 13u) & 1u));
}

fn clip10(v: i32) -> i32 {
  if ((v & 0x2000) != 0) { return v | ~0x3FF; }
  return v & 0x3FF;
}

fn mode7Pixel(v_line: u32, extbg: bool, x: u32) -> vec2<i32> {
  var a = f_m7(0u); let b = f_m7(1u);
  let c = f_m7(2u); var d = f_m7(3u);
  if (a == 0 && b == 0 && c == 0 && d == 0) { a = 0x0100; d = 0x0100; }
  let cx = f_m7(4u); let cy = f_m7(5u);
  let large_map = (f_m7sel() & 0x80u) != 0u;
  let fill_tile0 = (f_m7sel() & 0x40u) != 0u;
  let mos = select(1u, (f_mosaic() >> 4u) + 1u,
                   (f_mosaic() & 1u) != 0u);
  var sy = i32(v_line);
  if (mos > 1u) { sy = i32(v_line - ((v_line - 1u) % mos)); }
  if ((f_m7sel() & 2u) != 0u) { sy = 255 - sy; }
  let hc = clip10(f_m7(6u) - cx);
  let vc = clip10(f_m7(7u) - cy);
  let basex = ((a * hc) & ~63) + ((b * sy) & ~63) +
              ((b * vc) & ~63) + (cx << 8u);
  let basey = ((c * hc) & ~63) + ((d * sy) & ~63) +
              ((d * vc) & ~63) + (cy << 8u);

  var sx = i32(x);
  if (mos > 1u) { sx = i32(x - (x % mos)); }
  if ((f_m7sel() & 1u) != 0u) { sx = 255 - sx; }
  var px = (basex + a * sx) >> 8u;
  var py = (basey + c * sx) >> 8u;
  var tile = 0u;
  if (!large_map) {
    px &= 0x3FF; py &= 0x3FF;
    tile = vramWord(u32(((py & ~7) << 4u) | (px >> 3u))) & 0xFFu;
  } else if (px < 0 || px > 0x3FF || py < 0 || py > 0x3FF) {
    if (fill_tile0) { tile = 0u; }
    else { return vec2<i32>(-1, 0); }
  } else {
    tile = vramWord(u32(((py & ~7) << 4u) | (px >> 3u))) & 0xFFu;
  }
  var col = (vramWord((tile << 6u) | (u32(py & 7) << 3u) |
                      u32(px & 7)) >> 8u) & 0xFFu;
  var pri = 0;
  if (extbg) { pri = i32(col >> 7u); col &= 0x7Fu; }
  if (col == 0u) { return vec2<i32>(-1, 0); }
  if ((f_cgwsel() & 1u) != 0u && !extbg) {
    return vec2<i32>(i32(0x10000u | directColor(col, 0u)), pri);
  }
  return vec2<i32>(i32(col), pri);
}

// (elegível 0/1, sx, w) — sem out param no WGSL.
fn spriteEligible(n: u32, sel: u32, v_line: u32) -> vec3<i32> {
  let hi = (oamByte(0x200u + (n >> 2u)) >> ((n & 3u) << 1u)) & 3u;
  let big = (hi >> 1u) & 1u;
  let size = sprSize(sel, big);
  let sy = oamByte(n * 4u + 1u);
  let row = (v_line - sy - 1u) & 0xFFu;
  var sx = i32(oamByte(n * 4u) | ((hi & 1u) << 8u));
  if (sx >= 256) { sx -= 512; }
  let ok = row < u32(size.y) && (sx == -256 || sx + size.x > 0);
  return vec3<i32>(select(0, 1, ok), sx, size.x);
}
`;

  var SNES_WGSL_2 = /* wgsl */`
fn buildLineParams(y: u32) {
  let mode = f_bgmode() & 7u;
  let zm = select(mode, 8u, mode == 1u && (f_bgmode() & 8u) != 0u);
  let hires = mode == 5u || mode == 6u;
  let force = y >= frame.height || (f_inidisp() & 0x80u) != 0u;
  let both = f_tm() | f_ts();
  var fast = 0u;
  if (!force && mode != 7u && !hires &&
      mode != 2u && mode != 4u && mode != 6u) {
    for (var n = 0u; n < 4u; n++) {
      if ((both & (1u << n)) == 0u) { continue; }
      if (bppOf(mode, n) == 0) { continue; }
      if ((f_mosaic() & (1u << n)) != 0u) { continue; }
      if ((f_bgmode() & (0x10u << n)) != 0u) { continue; }
      fast |= 1u << n;
    }
  }
  sh_par[spr_line][0] = mode | (zm << 8u) |
    select(0u, 0x10000u, hires) | select(0u, 0x20000u, force) |
    ((f_inidisp() & 15u) << 18u) | (fast << 24u);
  sh_par[spr_line][1] = f_tm() | (f_ts() << 8u) |
    (f_tmw() << 16u) | (f_tsw() << 24u);
  sh_par[spr_line][2] = f_cgwsel() | (f_cgadsub() << 8u) |
    (f_setini() << 16u) | (f_obsel() << 24u);
  sh_par[spr_line][3] = f_fixed();
  sh_par[spr_line][4] = f_wh(0u) | (f_wh(1u) << 8u) |
    (f_wh(2u) << 16u) | (f_wh(3u) << 24u);
  let sel0 = f_w12sel() & 15u;
  let sel1 = f_w12sel() >> 4u;
  let sel2 = f_w34sel() & 15u;
  let sel3 = f_w34sel() >> 4u;
  let sel4 = f_wobjsel() & 15u;
  let sel5 = f_wobjsel() >> 4u;
  sh_par[spr_line][5] = sel0 | (sel1 << 8u) | (sel2 << 16u) |
    (sel3 << 24u);
  sh_par[spr_line][6] = sel4 | (sel5 << 8u) |
    ((f_wbglog() & 3u) << 16u) |
    (((f_wbglog() >> 2u) & 3u) << 18u) |
    (((f_wbglog() >> 4u) & 3u) << 20u) |
    (((f_wbglog() >> 6u) & 3u) << 22u) |
    ((f_wobjlog() & 3u) << 24u) |
    (((f_wobjlog() >> 2u) & 3u) << 26u);
}

fn windowMaskFast(layer: u32, x: u32) -> bool {
  var sel = 0u;
  if (layer < 4u) {
    sel = (sh_par[spr_line][5] >> (layer * 8u)) & 0xFFu;
  } else {
    sel = (sh_par[spr_line][6] >> ((layer - 4u) * 8u)) & 0xFFu;
  }
  let logic = (sh_par[spr_line][6] >> (16u + layer * 2u)) & 3u;
  let e1 = (sel & 2u) != 0u;
  let e2 = (sel & 8u) != 0u;
  if (!e1 && !e2) { return false; }
  let wh = sh_par[spr_line][4];
  var in1 = x >= (wh & 0xFFu) && x <= ((wh >> 8u) & 0xFFu);
  if ((sel & 1u) != 0u) { in1 = !in1; }
  var in2 = x >= ((wh >> 16u) & 0xFFu) && x <= (wh >> 24u);
  if ((sel & 4u) != 0u) { in2 = !in2; }
  if (e1 && !e2) { return in1; }
  if (e2 && !e1) { return in2; }
  if (logic == 0u) { return in1 || in2; }
  if (logic == 1u) { return in1 && in2; }
  if (logic == 2u) { return in1 != in2; }
  return in1 == in2;
}

fn decodeBgTile(n: u32, y: u32, col_off: u32) {
  let mode = sh_par[spr_line][0] & 7u;
  let bpp = bppOf(mode, n);
  let pal_base = select(0, i32(n) * 32, mode == 0u);
  let tile_base = f_bgnba(n) << 12u;
  let tile_words = u32(bpp) * 4u;
  let hs = f_hofs(n);
  let py = y + 1u + f_vofs(n);
  let col = (hs >> 3u) + col_off;
  if ((col << 3u) >= hs + 256u) { return; }
  let entry = mapEntry(n, col, py >> 3u);
  let hflip = (entry & 0x4000u) != 0u;
  let vflip = (entry & 0x8000u) != 0u;
  let tile = entry & 0x3FFu;
  var fy = py & 7u;
  if (vflip) { fy = 7u - fy; }
  let t_addr = (tile_base + tile * tile_words) & 0x7FFFu;
  let p0 = vramWord(t_addr + fy);
  let p1 = select(0u, vramWord(t_addr + 8u + fy), bpp >= 4);
  let p2 = select(0u, vramWord(t_addr + 16u + fy), bpp == 8);
  let p3 = select(0u, vramWord(t_addr + 24u + fy), bpp == 8);
  let pal = (entry >> 10u) & 7u;
  let pri = (entry >> 13u) & 1u;
  for (var fxs = 0u; fxs < 8u; fxs++) {
    let sx = i32((col << 3u) + fxs) - i32(hs);
    if (sx < 0 || sx >= 256) { continue; }
    let fx = select(fxs, 7u - fxs, hflip);
    let sh = 7u - fx;
    var c = (p0 >> sh) & 1u;
    c |= ((p0 >> (sh + 8u)) & 1u) << 1u;
    if (bpp >= 4) {
      c |= ((p1 >> sh) & 1u) << 2u;
      c |= ((p1 >> (sh + 8u)) & 1u) << 3u;
    }
    if (bpp == 8) {
      c |= ((p2 >> sh) & 1u) << 4u;
      c |= ((p2 >> (sh + 8u)) & 1u) << 5u;
      c |= ((p3 >> sh) & 1u) << 6u;
      c |= ((p3 >> (sh + 8u)) & 1u) << 7u;
    }
    var code = 0u;
    if (c != 0u) {
      var pix = 0;
      if (bpp == 8) {
        pix = select(i32(c), i32(0x10000u | directColor(c, pal)),
                     (f_cgwsel() & 1u) != 0u);
      } else if (bpp == 4) {
        pix = pal_base + i32(pal) * 16 + i32(c);
      } else {
        pix = pal_base + i32(pal) * 4 + i32(c);
      }
      code = u32(pix + 1) | (pri << 18u);
    }
    sh_bg[spr_line][u32(sx)] = code;
  }
}

fn evalSpriteCandidate(y: u32, i: u32) {
  sh_bg[spr_line][i * 2u] = 0u;
  sh_bg[spr_line][i * 2u + 1u] = 0xFF00u; // inválido
  if (y >= frame.height) { return; }
  if ((f_inidisp() & 0x80u) != 0u) { return; }
  if (((f_tm() | f_ts()) & 0x10u) == 0u) { return; }
  let v_line = y + 1u;
  let sel = (f_obsel() >> 5u) & 7u;
  let first = select(0u, (f_oam_addr() >> 1u) & 127u, f_oam_priority());
  let n = (first + i) & 127u;
  let elig = spriteEligible(n, sel, v_line);
  if (elig.x == 0) { return; }
  var sx = elig.y;
  let w = elig.z;
  if (sx == -256) { sx = 0; }
  let ncols = w / 8;
  var cxi_first = 0;
  while (cxi_first < ncols && sx + cxi_first * 8 <= -8) { cxi_first++; }
  var cxi_last = ncols;
  while (cxi_last > cxi_first && sx + (cxi_last - 1) * 8 >= 256) {
    cxi_last--;
  }
  sh_bg[spr_line][i * 2u] = u32(sx + 256) |
    (u32(w) << 9u) | (oamByte(n * 4u + 3u) << 16u) |
    (oamByte(n * 4u + 1u) << 24u);
  sh_bg[spr_line][i * 2u + 1u] = oamByte(n * 4u + 2u) |
    (u32(cxi_first) << 16u) |
    (u32(cxi_last - cxi_first) << 24u);
}

fn compactSpriteLine() {
  var count = 0;
  for (var i = 0u; i < 128u && count < 32; i++) {
    let w1 = sh_bg[spr_line][i * 2u + 1u];
    if (((w1 >> 8u) & 0xFFu) == 0xFFu) { continue; }
    sh_spr[spr_line][count][0] = sh_bg[spr_line][i * 2u];
    sh_spr[spr_line][count][1] = w1;
    count++;
  }
  var tiles = 0u;
  for (var i = count - 1; i >= 0; i--) {
    sh_spr[spr_line][i][1] |= tiles << 8u;
    tiles += sh_spr[spr_line][i][1] >> 24u;
    if (tiles > 34u) { tiles = 34u; }
  }
  sh_spr_count[spr_line] = count;
}

fn spritePixel(v_line: u32, x: u32) -> vec2<i32> {
  let obsel = (sh_par[spr_line][2] >> 24u) & 0xFFu;
  let base = (obsel & 7u) << 13u;
  let gap = (((obsel >> 3u) & 3u) + 1u) << 12u;
  let count = sh_spr_count[spr_line];
  for (var i = 0; i < count; i++) {
    let w0 = sh_spr[spr_line][i][0];
    let sx = i32(w0 & 0x1FFu) - 256;
    let w = i32((w0 >> 9u) & 0x7Fu);
    if (i32(x) < sx || i32(x) >= sx + w) { continue; }
    let w1 = sh_spr[spr_line][i][1];
    let tiles_before = (w1 >> 8u) & 0xFFu;
    if (tiles_before >= 34u) { continue; }
    if ((w1 >> 24u) == 0u) { continue; }
    let cxi = (i32(x) - sx) >> 3u;
    var visible_before = cxi - i32((w1 >> 16u) & 0xFFu);
    if (visible_before < 0) { visible_before = 0; }
    if (tiles_before + u32(visible_before) >= 34u) { continue; }
    let attr = (w0 >> 16u) & 0xFFu;
    let sy = w0 >> 24u;
    let tile_num = w1 & 0xFFu;
    let ncols = w >> 3u;
    let y_gap = (v_line - sy - 1u) & 0xFFu;
    var row = y_gap;
    if ((attr & 0x80u) != 0u) {
      let uw = u32(w);
      row = select(uw * 3u - 1u - y_gap, uw - 1u - y_gap, y_gap < uw);
    }
    let table = select(base, base + gap, (attr & 1u) != 0u);
    let trow = ((tile_num >> 4u) + (row >> 3u)) & 15u;
    let fy = row & 7u;
    let col = select(u32(cxi), u32(ncols - 1 - cxi),
                     (attr & 0x40u) != 0u);
    let dx = sx + cxi * 8;
    let tcol = ((tile_num & 15u) + col) & 15u;
    let addr = (table + (((trow << 4u) | tcol) << 4u)) & 0x7FFFu;
    let pp = u32(i32(x) - dx);
    let fx = select(pp, 7u - pp, (attr & 0x40u) != 0u);
    let c = tilePixel(addr, 4, fy, fx);
    if (c != 0u) {
      return vec2<i32>(128 + i32((attr >> 1u) & 7u) * 16 + i32(c),
                       i32((attr >> 4u) & 3u));
    }
  }
  return vec2<i32>(-1, 0);
}

fn colorOf(p: i32) -> u32 {
  if ((p & 0x10000) != 0) { return u32(p) & 0x7FFFu; }
  return cgramWord(u32(p & 0xFF));
}

fn packColor(brightness: u32, c: u32) -> u32 {
  let r = (((c & 31u) * brightness * 1093u) >> 14u);
  let g = ((((c >> 5u) & 31u) * brightness * 1093u) >> 14u);
  let b = ((((c >> 10u) & 31u) * brightness * 1093u) >> 14u);
  return ((r << 3u) | (r >> 2u)) |
         (((g << 3u) | (g >> 2u)) << 8u) |
         (((b << 3u) | (b >> 2u)) << 16u) |
         0xFF000000u;
}
`;

  var SNES_WGSL_3 = /* wgsl */`
@compute @workgroup_size(64, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>,
        @builtin(local_invocation_id) lid: vec3<u32>,
        @builtin(workgroup_id) wg: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  let tid = lid.y * 64u + lid.x;
  spr_line = lid.y;
  if (tid < 136u) { sh_oam[tid] = oam[tid]; }
  if (tid < 128u) { sh_cgram[tid] = cgram[tid]; }
  if (tid < 128u && (tid & 31u) < 21u) {
    let line = wg.y * 4u + (tid >> 5u);
    sh_state[tid >> 5u][tid & 31u] =
      select(0u, states[line * 32u + (tid & 31u)], line < frame.height);
  }
  workgroupBarrier();
  if (lid.x == 0u) { buildLineParams(y); }
  evalSpriteCandidate(y, lid.x);
  evalSpriteCandidate(y, lid.x + 64u);
  workgroupBarrier();
  if (lid.x == 0u) { compactSpriteLine(); }
  workgroupBarrier();

  let par0 = sh_par[spr_line][0];
  let par1 = sh_par[spr_line][1];
  let par2 = sh_par[spr_line][2];
  let mode = par0 & 7u;
  let zm = (par0 >> 8u) & 15u;
  let hires = (par0 & 0x10000u) != 0u;
  let force = (par0 & 0x20000u) != 0u;
  let brightness = (par0 >> 18u) & 15u;
  let bg_fast = (par0 >> 24u) & 15u;
  let tm = par1 & 0xFFu;
  let ts = (par1 >> 8u) & 0xFFu;
  let tmw = (par1 >> 16u) & 0xFFu;
  let tsw = (par1 >> 24u) & 0xFFu;
  let both = tm | ts;
  let width = select(256u, 512u, hires);
  let v_line = y + 1u;

  var main_z = 0; var main_col = cgramWord(0u); var main_lay = 5u;
  var sub_z = 0; var sub_col = sh_par[spr_line][3]; var sub_lay = 5u;

  for (var n = 0u; n < 4u; n++) {
    if (lid.x < 9u && (bg_fast & (1u << n)) != 0u) {
      decodeBgTile(n, y, wg.x * 8u + lid.x);
    }
    workgroupBarrier();
    let bit = 1u << n;
    if (!force && (both & bit) != 0u) {
      var skip = false;
      if (mode == 7u) {
        if (n != 0u && !(n == 1u && (par2 & 0x400000u) != 0u)) {
          skip = true;
        }
      } else if (bppOf(mode, n) == 0) { skip = true; }
      if (!skip) {
        let win = ((tmw | tsw) & bit) != 0u && windowMaskFast(n, x);
        let masked_main = (tmw & bit) != 0u && win;
        let masked_sub = (tsw & bit) != 0u && win;
        let on_main = (tm & bit) != 0u;
        let on_sub = (ts & bit) != 0u;
        if ((bg_fast & bit) != 0u) {
          let code = sh_bg[spr_line][x];
          if (code != 0u) {
            let z = zOf(zm, n, i32(code >> 18u));
            let want_main = on_main && z > main_z && !masked_main;
            let want_sub = on_sub && z > sub_z && !masked_sub;
            if (want_main || want_sub) {
              let col = colorOf(i32(code & 0x3FFFFu) - 1);
              if (want_main) { main_z = z; main_col = col; main_lay = n; }
              if (want_sub) { sub_z = z; sub_col = col; sub_lay = n; }
            }
          }
        } else if (hires) {
          let even = bgPixel(n, mode, v_line, width, x * 2u);
          if (even.x >= 0) {
            let z = zOf(zm, n, even.y);
            if (on_sub && z > sub_z && !masked_sub) {
              sub_z = z; sub_col = colorOf(even.x); sub_lay = n;
            }
          }
          let odd = bgPixel(n, mode, v_line, width, x * 2u + 1u);
          if (odd.x >= 0) {
            let z = zOf(zm, n, odd.y);
            if (on_main && z > main_z && !masked_main) {
              main_z = z; main_col = colorOf(odd.x); main_lay = n;
            }
          }
        } else {
          var pp = vec2<i32>(-1, 0);
          if (mode == 7u) { pp = mode7Pixel(v_line, n == 1u, x); }
          else { pp = bgPixel(n, mode, v_line, width, x); }
          if (pp.x >= 0) {
            let z = zOf(zm, n, pp.y);
            let want_main = on_main && z > main_z && !masked_main;
            let want_sub = on_sub && z > sub_z && !masked_sub;
            if (want_main || want_sub) {
              let col = colorOf(pp.x);
              if (want_main) { main_z = z; main_col = col; main_lay = n; }
              if (want_sub) { sub_z = z; sub_col = col; sub_lay = n; }
            }
          }
        }
      }
    }
    workgroupBarrier();
  }

  if (!force && (both & 0x10u) != 0u) {
    let pp = spritePixel(v_line, x);
    if (pp.x >= 0) {
      let lay = select(4u, 7u, pp.x < 192);
      let z = zOf(zm, 4u, pp.y);
      let win = ((tmw | tsw) & 0x10u) != 0u && windowMaskFast(4u, x);
      let want_main = (tm & 0x10u) != 0u && z > main_z &&
                      !((tmw & 0x10u) != 0u && win);
      let want_sub = (ts & 0x10u) != 0u && z > sub_z &&
                     !((tsw & 0x10u) != 0u && win);
      if (want_main || want_sub) {
        let col = cgramWord(u32(pp.x));
        if (want_main) { main_z = z; main_col = col; main_lay = lay; }
        if (want_sub) { sub_z = z; sub_col = col; sub_lay = lay; }
      }
    }
  }

  if (force) {
    fb[y * 256u + x] = 0xFF000000u;
    return;
  }
  let cgwsel = par2 & 0xFFu;
  let cgadsub = (par2 >> 8u) & 0xFFu;
  let in_win = (cgwsel & 0xF0u) != 0u && windowMaskFast(5u, x);
  let clip_mode = (cgwsel >> 6u) & 3u;
  let prevent_mode = (cgwsel >> 4u) & 3u;
  let use_sub = (cgwsel & 2u) != 0u;
  let subtract = (cgadsub & 0x80u) != 0u;
  let half_math = (cgadsub & 0x40u) != 0u;
  let avg_hires = hires && (ts & 0x1Fu) != 0u && !use_sub;

  var c = main_col;
  var clipped = false;
  if (clip_mode == 3u || (clip_mode == 2u && in_win) ||
      (clip_mode == 1u && !in_win)) {
    c = 0u; clipped = true;
  }
  var math_on = main_lay != 7u && (cgadsub & (1u << main_lay)) != 0u;
  if (math_on && (prevent_mode == 3u ||
                  (prevent_mode == 1u && !in_win) ||
                  (prevent_mode == 2u && in_win))) {
    math_on = false;
  }
  if (math_on) {
    var o = sh_par[spr_line][3];
    var h = half_math && !clipped;
    if (use_sub) {
      if (sub_lay == 5u) { h = false; }
      else { o = sub_col; }
    }
    var r = i32(c & 31u);
    var g = i32((c >> 5u) & 31u);
    var b = i32((c >> 10u) & 31u);
    let orr = i32(o & 31u);
    let og = i32((o >> 5u) & 31u);
    let ob = i32((o >> 10u) & 31u);
    if (subtract) {
      r -= orr; g -= og; b -= ob;
      if (h) { r >>= 1u; g >>= 1u; b >>= 1u; }
      r = max(r, 0); g = max(g, 0); b = max(b, 0);
    } else {
      r += orr; g += og; b += ob;
      if (h) { r >>= 1u; g >>= 1u; b >>= 1u; }
      r = min(r, 31); g = min(g, 31); b = min(b, 31);
    }
    c = u32(r | (g << 5u) | (b << 10u));
  }
  if (avg_hires) {
    let sc = sub_col;
    c = (((c & 31u) + (sc & 31u)) >> 1u) |
        (((((c >> 5u) & 31u) + ((sc >> 5u) & 31u)) >> 1u) << 5u) |
        (((((c >> 10u) & 31u) + ((sc >> 10u) & 31u)) >> 1u) << 10u);
  }
  fb[y * 256u + x] = packColor(brightness, c);
}
`;
  var SNES_SHADER = SNES_WGSL + SNES_WGSL_2 + SNES_WGSL_3;

  /* Apresentação: escala nearest do fb rasterizado na GPU p/
   * textura + blit texel-exato (mesmo padrão do apresentador
   * WebGPU do app.js; aqui a fonte é o fb do raster, sem upload
   * de framebuffer da CPU). */
  var PRESENT_WGSL = /* wgsl */`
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
      x >= params.rectX + params.rectW ||
      y >= params.rectY + params.rectH) {
    textureStore(outTex, vec2<i32>(i32(x), i32(y)),
                 vec4<f32>(0.0, 0.0, 0.0, 1.0));
    return;
  }
  let sx = ((x - params.rectX) * params.srcW) / params.rectW;
  let sy = ((y - params.rectY) * params.srcH) / params.rectH;
  let packed = fb[sy * 256u + sx];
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
  return textureLoad(blitTex, vec2<i32>(i32(frag.x), i32(frag.y)), 0);
}
`;

  function viewportRect(srcW, srcH, dstW, dstH, stretch) {
    if (stretch) return { x: 0, y: 0, w: dstW, h: dstH };
    var scale = Math.min(dstW / srcW, dstH / srcH);
    var w = Math.min(dstW, Math.max(1, Math.round(srcW * scale)));
    var h = Math.min(dstH, Math.max(1, Math.round(srcH * scale)));
    return {
      x: Math.floor((dstW - w) / 2), y: Math.floor((dstH - h) / 2),
      w: w, h: h
    };
  }

  var FB_BYTES = 256 * 240 * 4; // SNES/NES: 256 x até 240

  function GpuRaster(device, context, format) {
    this.device = device;
    this.context = context || null;   // null = só raster (teste)
    this.format = format || null;
    this.lost = false;
    this.gpuMs = 0;          // EMA do timestamp GPU (0 = sem dado)
    this._querySamples = 0;  // 2 primeiras amostras = compilação, fora
    this.queryBusy = false;
    this.outTexture = null; this.outW = 0; this.outH = 0;
    this._init();
  }

  /* Cria sobre device/contexto existentes (o apresentador
   * WebGPU do app) ou standalone num canvas. Lança Error pt-BR
   * se WebGPU/shader falhar — chamador declara e cai p/ CPU. */
  GpuRaster.create = async function (opts) {
    opts = opts || {};
    var device = opts.device, context = opts.context, format = opts.format;
    if (!device) {
      var gpu = opts.gpu || (typeof navigator !== 'undefined' && navigator.gpu);
      if (!gpu) throw new Error('navigator.gpu ausente neste navegador');
      var adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) throw new Error('sem adaptador WebGPU');
      var wantTs = adapter.features && adapter.features.has('timestamp-query');
      device = await adapter.requestDevice({
        requiredFeatures: wantTs ? ['timestamp-query'] : []
      });
      if (opts.canvas) {
        context = opts.canvas.getContext('webgpu');
        if (!context) throw new Error('canvas sem contexto webgpu');
        format = gpu.getPreferredCanvasFormat();
        context.configure({ device: device, format: format, alphaMode: 'opaque' });
      }
    }
    var gr = new GpuRaster(device, context, format);
    await gr._checkShaders();
    return gr;
  };

  GpuRaster.prototype._shader = function (code, label) {
    var mod = this.device.createShaderModule({ code: code, label: label });
    this._modules.push(mod);
    return mod;
  };

  GpuRaster.prototype._init = function () {
    var d = this.device;
    this._modules = [];
    var self = this;
    if (d.lost && d.lost.then) d.lost.then(function () { self.lost = true; });

    this.fbBuffer = d.createBuffer({
      size: FB_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    // Buffers de estado por sistema (tamanhos fixos do contrato;
    // states SNES no máximo 240 linhas).
    function stateBuf(bytes) {
      return d.createBuffer({
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
    }
    this.snesBuffers = [stateBuf(65536), stateBuf(544), stateBuf(512),
                        stateBuf(240 * 128)];
    this.snesUniform = d.createBuffer({
      size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.nesBuffers = [stateBuf(240 * 74 * 4)];
    this.nesUniform = d.createBuffer({
      size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });

    var snesMod = this._shader(SNES_SHADER, 'snes-raster');
    this.snesPipeline = d.createComputePipeline({
      layout: 'auto', compute: { module: snesMod, entryPoint: 'main' }
    });
    this.snesBindGroup = d.createBindGroup({
      layout: this.snesPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.snesBuffers[0] } },
        { binding: 1, resource: { buffer: this.snesBuffers[1] } },
        { binding: 2, resource: { buffer: this.snesBuffers[2] } },
        { binding: 3, resource: { buffer: this.snesBuffers[3] } },
        { binding: 4, resource: { buffer: this.fbBuffer } },
        { binding: 5, resource: { buffer: this.snesUniform } }
      ]
    });

    var nesMod = this._shader(TILELINE_WGSL, 'tileline-raster');
    this.nesPipeline = d.createComputePipeline({
      layout: 'auto', compute: { module: nesMod, entryPoint: 'main' }
    });
    this.nesBindGroup = d.createBindGroup({
      layout: this.nesPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.nesBuffers[0] } },
        { binding: 1, resource: { buffer: this.fbBuffer } },
        { binding: 2, resource: { buffer: this.nesUniform } }
      ]
    });

    if (this.context && this.format) {
      var presMod = this._shader(PRESENT_WGSL, 'gpu-raster-present');
      this.scalePipeline = d.createComputePipeline({
        layout: 'auto', compute: { module: presMod, entryPoint: 'csMain' }
      });
      this.blitPipeline = d.createRenderPipeline({
        layout: 'auto',
        vertex: { module: presMod, entryPoint: 'vsMain' },
        fragment: {
          module: presMod, entryPoint: 'fsMain',
          targets: [{ format: this.format }]
        },
        primitive: { topology: 'triangle-list' }
      });
      this.presentUniform = d.createBuffer({
        size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
    }

    // Timestamp GPU opcional (ms de render de verdade, amostrado
    // sem sincronizar o laço; sem a feature, renderMs = submit).
    this.querySet = null;
    if (d.features && d.features.has('timestamp-query')) {
      try {
        this.querySet = d.createQuerySet({ type: 'timestamp', count: 2 });
        this.queryBuffer = d.createBuffer({
          size: 16,
          usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
        });
        this.queryReadBuffer = d.createBuffer({
          size: 16,
          usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
        });
      } catch (e) { this.querySet = null; }
    }
  };

  GpuRaster.prototype._checkShaders = async function () {
    for (var i = 0; i < this._modules.length; i++) {
      var mod = this._modules[i];
      if (!mod.getCompilationInfo) continue;
      var info = await mod.getCompilationInfo();
      var errors = info.messages.filter(function (m) { return m.type === 'error'; });
      if (errors.length)
        throw new Error('shader WGSL do raster GPU não compilou: ' +
          errors[0].message);
    }
  };

  /* Sobe o estado e dispara o compute do raster (sem apresentar).
   * Retorna {renderMs, renderKind, uploadBytes}: renderMs é o
   * timestamp GPU amostrado (EMA) quando disponível, senão o
   * tempo de CPU do upload+submit — nomeado em renderKind p/ o
   * overlay não vender submit como tempo de GPU. */
  GpuRaster.prototype.rasterize = function (state) {
    if (this.lost) throw new Error('dispositivo WebGPU perdido');
    var d = this.device;
    var t0 = performance.now();
    var buffers, pipeline, bindGroup, gx, gy, uploadBytes = 0;
    if (state.kind === KIND.snes) {
      buffers = this.snesBuffers; pipeline = this.snesPipeline;
      bindGroup = this.snesBindGroup; gx = 4;
      gy = Math.ceil(state.height / 4);
      d.queue.writeBuffer(this.snesUniform, 0,
        new Uint32Array([state.height, 0, 0, 0]));
    } else if (state.kind === KIND.nes) {
      buffers = this.nesBuffers; pipeline = this.nesPipeline;
      bindGroup = this.nesBindGroup; gx = 4; gy = 60;
      d.queue.writeBuffer(this.nesUniform, 0,
        new Uint32Array([0, 74, 256, 240]));
    } else {
      throw new Error('raster GPU: sistema sem suporte (kind ' +
        state.kind + ')');
    }
    for (var i = 0; i < buffers.length; i++) {
      var data = state.buffers[i];
      // AllowSharedBufferSource: view sobre o SAB entra direto.
      d.queue.writeBuffer(buffers[i], 0, data);
      uploadBytes += data.byteLength;
    }
    var enc = d.createCommandEncoder();
    var passOpts = {};
    var useQuery = this.querySet && !this.queryBusy;
    if (useQuery) {
      passOpts.timestampWrites = {
        querySet: this.querySet,
        beginningOfPassWriteIndex: 0,
        endOfPassWriteIndex: 1
      };
    }
    var pass = enc.beginComputePass(passOpts);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(gx, gy);
    pass.end();
    if (useQuery) {
      enc.resolveQuerySet(this.querySet, 0, 2, this.queryBuffer, 0);
      enc.copyBufferToBuffer(this.queryBuffer, 0,
        this.queryReadBuffer, 0, 16);
    }
    d.queue.submit([enc.finish()]);
    if (useQuery) this._readQuery();
    var submitMs = performance.now() - t0;
    return {
      renderMs: this.gpuMs > 0 ? this.gpuMs : submitMs,
      renderKind: this.gpuMs > 0 ? 'GPU timestamp' : 'submit CPU',
      submitMs: submitMs,
      uploadBytes: uploadBytes
    };
  };

  GpuRaster.prototype._readQuery = function () {
    var self = this;
    this.queryBusy = true;
    this.queryReadBuffer.mapAsync(GPUMapMode.READ).then(function () {
      var v = new BigUint64Array(self.queryReadBuffer.getMappedRange());
      var ns = Number(v[1] - v[0]);
      self.queryReadBuffer.unmap();
      self.queryBusy = false;
      if (ns > 0 && ++self._querySamples > 2) {
        var ms = ns / 1e6;
        self.gpuMs = self.gpuMs > 0 ? self.gpuMs * 0.88 + ms * 0.12 : ms;
      }
    }).catch(function () { self.queryBusy = false; });
  };

  GpuRaster.prototype._ensureOutTexture = function (w, h) {
    if (this.outTexture && this.outW === w && this.outH === h) return;
    if (this.outTexture) this.outTexture.destroy();
    this.outTexture = this.device.createTexture({
      size: [w, h], format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    this.outW = w; this.outH = h;
    this.scaleBindGroup = this.device.createBindGroup({
      layout: this.scalePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.fbBuffer } },
        { binding: 1, resource: this.outTexture.createView() },
        { binding: 2, resource: { buffer: this.presentUniform } }
      ]
    });
    this.blitBindGroup = this.device.createBindGroup({
      layout: this.blitPipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: this.outTexture.createView() }]
    });
  };

  /* Raster + apresentação num submit só (escala nearest + blit).
   * opts: {dstW, dstH, stretch, rect?} — rect no formato do
   * PS.viewportRect; sem rect, calcula daqui (original/esticado).
   * Retorna {renderMs, renderKind, apresMs, uploadBytes}. */
  GpuRaster.prototype.present = function (state, opts) {
    if (!this.context) throw new Error('GpuRaster sem canvas/contexto');
    opts = opts || {};
    var dstW = Math.max(1, opts.dstW | 0);
    var dstH = Math.max(1, opts.dstH | 0);
    var r = this.rasterize(state);
    var t0 = performance.now();
    var rect = opts.rect ||
      viewportRect(state.width, state.height, dstW, dstH, !!opts.stretch);
    if (this.context.canvas &&
        (this.context.canvas.width !== dstW ||
         this.context.canvas.height !== dstH)) {
      this.context.canvas.width = dstW;
      this.context.canvas.height = dstH;
    }
    this._ensureOutTexture(dstW, dstH);
    this.device.queue.writeBuffer(this.presentUniform, 0, new Uint32Array([
      state.width, state.height, dstW, dstH,
      rect.x, rect.y, rect.w, rect.h
    ]));
    var enc = this.device.createCommandEncoder();
    var pass = enc.beginComputePass();
    pass.setPipeline(this.scalePipeline);
    pass.setBindGroup(0, this.scaleBindGroup);
    pass.dispatchWorkgroups(Math.ceil(dstW / 8), Math.ceil(dstH / 8));
    pass.end();
    var view = this.context.getCurrentTexture().createView();
    var rpass = enc.beginRenderPass({
      colorAttachments: [{
        view: view, loadOp: 'clear', storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 1 }
      }]
    });
    rpass.setPipeline(this.blitPipeline);
    rpass.setBindGroup(0, this.blitBindGroup);
    rpass.draw(3);
    rpass.end();
    this.device.queue.submit([enc.finish()]);
    r.apresMs = performance.now() - t0;
    return r;
  };

  /* Só p/ prova/teste: lê o fb rasterizado (256 x height u32
   * RGBA8888 little-endian). No caminho normal NÃO usar —
   * readback sincroniza e mata o ganho. */
  GpuRaster.prototype.readback = async function (height) {
    var bytes = 256 * height * 4;
    var staging = this.device.createBuffer({
      size: bytes,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    var enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.fbBuffer, 0, staging, 0, bytes);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    var out = new Uint32Array(staging.getMappedRange()).slice();
    staging.unmap();
    staging.destroy();
    return out;
  };

  /* Raster GPU apresentando fora do WebGPU (WebGL1/2, Canvas2D):
   * rasteriza na GPU e lê o fb de volta p/ a CPU apresentar.
   * O readback sincroniza (espera a GPU) — custo medido à parte
   * e declarado no overlay, nunca escondido no render. Async:
   * quem chama não pode bloquear o pacing esperando isto todo
   * quadro sem medir; se readbackMs estourar o orçamento, o
   * overlay mostra e o usuário volta p/ apresentação WebGPU ou
   * raster CPU no F9/Shift+F9. */
  GpuRaster.prototype.rasterizeToCpu = async function (state) {
    var r = this.rasterize(state);
    var t0 = performance.now();
    var fb32 = await this.readback(state.height);
    var readbackMs = performance.now() - t0;
    return {
      fb: new Uint8Array(fb32.buffer, fb32.byteOffset, fb32.byteLength),
      width: state.width, height: state.height,
      renderMs: r.renderMs, renderKind: r.renderKind,
      readbackMs: readbackMs, uploadBytes: r.uploadBytes
    };
  };

  GpuRaster.prototype.destroy = function () {
    var bufs = [this.fbBuffer, this.snesUniform, this.nesUniform,
      this.presentUniform, this.queryBuffer, this.queryReadBuffer]
      .concat(this.snesBuffers || [], this.nesBuffers || []);
    for (var i = 0; i < bufs.length; i++)
      if (bufs[i]) bufs[i].destroy();
    if (this.outTexture) this.outTexture.destroy();
    if (this.querySet) this.querySet.destroy();
  };

  var api = {
    KIND: KIND, KIND_NAME: KIND_NAME, STATE_LAYOUT: STATE_LAYOUT,
    supportsKind: supportsKind, stateBytes: stateBytes,
    readStateFromWasm: readStateFromWasm,
    packState: packState, unpackState: unpackState,
    PRESENTER_CYCLE: PRESENTER_CYCLE,
    rasterAvailability: rasterAvailability, initialAxes: initialAxes,
    toggleRaster: toggleRaster, cyclePresenter: cyclePresenter,
    rasterLabel: rasterLabel, presenterLabel: presenterLabel,
    axesLabels: axesLabels, needsReadback: needsReadback,
    overlayText: overlayText, fmtMs: fmtMs,
    viewportRect: viewportRect,
    GpuRaster: GpuRaster,
    SNES_WGSL: SNES_SHADER, TILELINE_WGSL: TILELINE_WGSL,
    PRESENT_WGSL: PRESENT_WGSL
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.GpuRaster = api;
})(typeof self !== 'undefined' ? self : this);
