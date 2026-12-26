/* Emuladores Zig — raster GPU do PS1 na web (kind=9, compute
 * WebGPU), módulo próprio isolado do gpu-raster.js (os outros
 * sistemas são snapshot por quadro; o PS1 é VRAM persistente
 * mutada por primitivas, como no Windows/Android).
 *
 * Desenho (espelho do nativo src/frontend/main.zig +
 * src/platform/sdl_gpu.zig + src/video/shaders/ps1_raster.comp):
 * o core wasm grava primitivas (src/systems/ps1/gpu.zig:
 * comandos de 32 palavras + poke data de upload de imagem +
 * lotes separados por hazard textura×destino) em vez de
 * rasterizar na CPU; este módulo sobe comandos/pokes e um
 * compute (1 thread por primitiva, lotes em passes
 * sequenciais) rasteriza sobre a VRAM persistente na GPU
 * (1024x512 u32), depois um compute de scanout converte a
 * área de display (15/24 bits, reverse, display off) p/ o fb
 * RGBA — mesmo resultado do renderDisplay da CPU.
 *
 * Transporte (worker -> main): comandos são variáveis por
 * quadro e NÃO podem se perder (VRAM persistente: quadro
 * pulado = primitiva perdida), então não vão no SAB que a
 * main sobrescreve — vão por postMessage ordenado e
 * transferível, com seq monotônica e ack da main no SAB
 * (worker segura a emulação se a fila passar do teto, dívida
 * de pacing declarada). A base da VRAM (1 MiB u16) sobe 1x
 * por geração de resync (ligar o F9, abrir jogo, reset,
 * falha de sync): o quadro da geração nova carrega a base e
 * ela é aplicada antes dos comandos dele, na ordem da fila.
 *
 * Sync/flush no meio do quadro (import emu_ps1_gpu_sync do
 * core): jogo leu a VRAM com a GPU à frente (kind 1) ou o
 * gravador encheu (kind 2, ex.: transição do Metal Slug X).
 * O worker copia o gravado, manda como quadro da fila e, no
 * kind 1, bloqueia em Atomics.wait até a main aplicar a fila
 * e baixar a VRAM p/ o SAB; timeout/falha = retorno 2
 * (enfileirado sem baixar, leitura com VRAM velha declarada
 * e próxima leitura tenta de novo — rec_gpu_ahead no core).
 * Por isso o raster PS1 exige worker+SAB: single-thread
 * (sem bloquear a thread principal) declara CPU wasm.
 * Netplay: PS1 não entra no lockstep (só SNES/NES); se um dia
 * entrar, raster CPU forçado como nos outros sistemas.
 *
 * Aritmética do triângulo sem int64 (WGSL não tem): o shader
 * nativo usa baricêntrico 24.8 com int64; aqui as funções de
 * aresta são escaladas por 1/16384 exato (W = 4*cross em
 * unidades de pixel com amostra no centro, área idem — a
 * razão W/área é a mesma), o que cabe em i32; só o numerador
 * da interpolação (canal x W, até ~2^40) e o quociente
 * extrapolado fora do triângulo precisam de i64, emulado em
 * hi/lo com divisão por i32 positivo. Resultado pixel a
 * pixel igual ao raster CPU (prova em
 * web/tests/gpu-raster-proof.md, seção PS1).
 *
 * Integração (app.js/worker.js): kind 9 no contrato
 * emu_gpu_raster_* (web_main.zig); worker importa este
 * arquivo p/ ler o estado (readStateFromWasm) e a main p/
 * apresentar (Ps1Raster, mesmo device/canvas do apresentador
 * WebGPU, escala nearest + blit do PRESENT_WGSL do
 * gpu-raster.js). F9 alterna só o raster; Shift+F9 só a
 * apresentação (fora do WebGPU, readback declarado).
 */
(function (global) {
  'use strict';

  var KIND_PS1 = 9;
  var VRAM_W = 1024, VRAM_H = 512;
  var VRAM_WORDS = VRAM_W * VRAM_H;
  var FB_MAX_W = 640, FB_MAX_H = 480;
  var BATCH_SLOTS = 1024; // uniform dinâmico por lote (256 B/slot)

  /* misc de 64 u32 do core (packPs1RasterState no web_main):
   * [0] comandos [1] pokes [2] lotes [3..6] scan x/y/w/h
   * [7] scan flags (1 depth24, 2 reverse, 4 enabled)
   * [8] overflow [9] geração de resync [10] quadro do core
   * [11] syncs [12] flushes [13] syncs falhos
   * [14] overflow total [15] GPU à frente da CPU. */
  function parseMisc(words) {
    return {
      cmdCount: words[0] | 0,
      pokeCount: words[1] | 0,
      batchCount: words[2] | 0,
      scan: { x: words[3] >>> 0, y: words[4] >>> 0,
              w: Math.max(1, words[5] | 0),
              h: Math.max(1, words[6] | 0),
              flags: words[7] >>> 0 },
      overflow: (words[8] | 0) !== 0,
      gen: words[9] >>> 0,
      coreFrame: words[10] >>> 0,
      syncCount: words[11] | 0,
      flushCount: words[12] | 0,
      syncFailed: words[13] | 0,
      overflowTotal: words[14] >>> 0,
      gpuAhead: (words[15] | 0) !== 0
    };
  }

  /* Worker: lê o estado gravado do último trecho emulado
   * (cópias transferíveis). Não limpa o gravador: quem chama
   * chama emu_gpu_raster_ps1_clear depois de copiar/mandar.
   * A base da VRAM (buffer 4) só é lida quando a geração
   * muda (readBaseFromWasm) — 1 MiB não viaja por quadro. */
  function readStateFromWasm(ex) {
    if (!ex || typeof ex.emu_gpu_raster_kind !== 'function')
      return null;
    if ((ex.emu_gpu_raster_kind() | 0) !== KIND_PS1) return null;
    function copyWords(i, count) {
      var ptr = ex.emu_gpu_raster_buffer_ptr(i) >>> 0;
      var len = ex.emu_gpu_raster_buffer_len(i) | 0;
      var words = Math.min(count, (len / 4) | 0);
      if (words <= 0) return new Uint32Array(0);
      return new Uint32Array(ex.memory.buffer, ptr, words).slice();
    }
    var miscPtr = ex.emu_gpu_raster_buffer_ptr(3) >>> 0;
    var misc = parseMisc(
      new Uint32Array(ex.memory.buffer, miscPtr, 64));
    var state = {
      kind: KIND_PS1,
      width: misc.scan.w, height: misc.scan.h,
      scan: misc.scan, gen: misc.gen, overflow: misc.overflow,
      misc: misc,
      cmds: copyWords(0, misc.cmdCount * 32),
      pokes: copyWords(1, misc.pokeCount),
      batches: copyWords(2, misc.batchCount * 2)
    };
    return state;
  }

  /* Base de resync: VRAM da CPU (u16 LE, 1 MiB), cópia. */
  function readBaseFromWasm(ex) {
    var ptr = ex.emu_gpu_raster_buffer_ptr(4) >>> 0;
    var len = ex.emu_gpu_raster_buffer_len(4) | 0;
    if (!ptr || len < VRAM_WORDS * 2) return null;
    return new Uint8Array(ex.memory.buffer, ptr,
      VRAM_WORDS * 2).slice();
  }

  /* VRAM u16 -> u32/pixel (layout da GPU, igual ao nativo). */
  function expandVram(bytes) {
    var src = new Uint16Array(bytes.buffer, bytes.byteOffset,
      VRAM_WORDS);
    var out = new Uint32Array(VRAM_WORDS);
    for (var i = 0; i < VRAM_WORDS; i++) out[i] = src[i];
    return out;
  }
  /* VRAM u32/pixel (download) -> u16 LE p/ o core. */
  function shrinkVram(words) {
    var out = new Uint8Array(VRAM_WORDS * 2);
    var dst = new Uint16Array(out.buffer);
    for (var i = 0; i < VRAM_WORDS; i++) dst[i] = words[i] & 0xFFFF;
    return out;
  }

  /* ==================================================================
   * Shader de raster — port WGSL do ps1_raster.comp (Windows;
   * Android ps1_raster.glsl é o mesmo desenho). 1 thread por
   * primitiva, lote por pass (destinos disjuntos dentro do
   * lote, hazard separado na CPU). Contas = raster CPU
   * (gpu.zig): dither 4x4, modulação, semi-transparência nos
   * 4 modos, máscaras, janela de textura, flips, CLUT 4/8/15.
   * Triângulo: arestas escaladas exatas + i64 emulado (ver
   * cabeçalho do arquivo).
   * Bindings: 0 cmds, 1 pokes, 2 vram (rw), 3 uniform do lote.
   * ================================================================== */
  var RASTER_WGSL = /* wgsl */`
struct Batch { start: u32, count: u32, pad0: u32, pad1: u32 };
@group(0) @binding(0) var<storage, read> cmds: array<u32>;
@group(0) @binding(1) var<storage, read> poke_data: array<u32>;
@group(0) @binding(2) var<storage, read_write> vram: array<u32>;
@group(0) @binding(3) var<uniform> batch: Batch;

fn W(base: u32, i: u32) -> u32 { return cmds[base + i]; }
fn WI(base: u32, i: u32) -> i32 { return bitcast<i32>(cmds[base + i]); }

fn blend_ch(back: i32, fore: i32, mode: u32) -> i32 {
  var v: i32;
  if (mode == 0u) { v = (back + fore) / 2; }
  else if (mode == 1u) { v = back + fore; }
  else if (mode == 2u) { v = back - fore; }
  else { v = back + fore / 4; }
  return clamp(v, 0, 31);
}

// plot() da CPU: draw area conferida de novo, máscara/blend.
fn plot_px(base: u32, x: i32, y: i32, r: i32, g: i32, b: i32,
           stp: bool, semi: bool, semi_mode: u32, flags: u32) {
  let dx1 = i32(W(base, 4u) & 0x3FFu);
  let dy1 = i32((W(base, 4u) >> 16u) & 0x1FFu);
  let dx2 = i32(W(base, 5u) & 0x3FFu);
  let dy2 = i32((W(base, 5u) >> 16u) & 0x1FFu);
  if (x < dx1 || x > dx2 || y < dy1 || y > dy2) { return; }
  let idx = u32(y) * 1024u + u32(x);
  let dest = vram[idx];
  if ((flags & 128u) != 0u && (dest & 0x8000u) != 0u) { return; }
  var fr = r & 31;
  var fg = g & 31;
  var fb = b & 31;
  if (semi) {
    fr = blend_ch(i32(dest & 31u), fr, semi_mode);
    fg = blend_ch(i32((dest >> 5u) & 31u), fg, semi_mode);
    fb = blend_ch(i32((dest >> 10u) & 31u), fb, semi_mode);
  }
  var px = u32(fr | (fg << 5) | (fb << 10));
  if (stp || (flags & 64u) != 0u) { px |= 0x8000u; }
  vram[idx] = px;
}

fn plot_raw(x: u32, y: u32, val: u32, flags: u32) {
  let idx = (y & 511u) * 1024u + (x & 1023u);
  if ((flags & 128u) != 0u && (vram[idx] & 0x8000u) != 0u) { return; }
  vram[idx] = val | select(0u, 0x8000u, (flags & 64u) != 0u);
}

fn to5(c8: i32, dither: i32) -> i32 {
  return clamp((c8 + dither) >> 3, 0, 31);
}
fn dither_at(x: i32, y: i32, flags: u32) -> i32 {
  if ((flags & 256u) == 0u) { return 0; }
  // matriz 4x4 do hardware (gpu.zig dither_table)
  var t = array<i32, 16>(-4, 0, -3, 1, 2, -2, 3, -1,
                         -3, 1, -4, 0, 3, -1, 2, -2);
  return t[(y & 3) * 4 + (x & 3)];
}
fn modulate_ch(tex5: i32, color8: i32, dither: i32) -> i32 {
  let tex8 = (tex5 << 3) | (tex5 >> 2);
  let v = (tex8 * color8) / 128 + dither;
  return clamp(v >> 3, 0, 31);
}

// sampleTexture() da CPU; 0xFFFFFFFF = transparente.
fn sample_tex(base: u32, u_in: u32, v_in: u32) -> u32 {
  let tw = W(base, 3u);
  let mask_x = (tw & 31u) * 8u;
  let mask_y = ((tw >> 5u) & 31u) * 8u;
  let off_x = ((tw >> 10u) & 31u) * 8u;
  let off_y = ((tw >> 15u) & 31u) * 8u;
  let u = (u_in & ~mask_x) | (off_x & mask_x);
  let v = (v_in & ~mask_y) | (off_y & mask_y);
  let tpage = (W(base, 1u) >> 8u) & 0xFFFFu;
  let depth = (W(base, 1u) >> 2u) & 3u;
  let base_x = (tpage & 0xFu) * 64u;
  let base_y = ((tpage >> 4u) & 1u) * 256u;
  let ty = (base_y + (v & 255u)) & 511u;
  let clut_x = W(base, 2u) & 0xFFFFu;
  let clut_y = (W(base, 2u) >> 16u) & 0xFFFFu;
  var px: u32;
  if (depth == 0u) {
    let hw = vram[ty * 1024u + ((base_x + (u >> 2u)) & 1023u)];
    let idx = (hw >> ((u & 3u) * 4u)) & 0xFu;
    px = vram[(clut_y & 511u) * 1024u + ((clut_x + idx) & 1023u)];
  } else if (depth == 1u) {
    let hw = vram[ty * 1024u + ((base_x + (u >> 1u)) & 1023u)];
    let idx = (hw >> ((u & 1u) * 8u)) & 0xFFu;
    px = vram[(clut_y & 511u) * 1024u + ((clut_x + idx) & 1023u)];
  } else {
    px = vram[ty * 1024u + ((base_x + (u & 255u)) & 1023u)];
  }
  return select(px, 0xFFFFFFFFu, px == 0u);
}

fn plot_texel(base: u32, x: i32, y: i32, u: u32, v: u32,
              cr: i32, cg: i32, cb: i32, flags: u32, dith: i32) {
  let px = sample_tex(base, u, v);
  if (px == 0xFFFFFFFFu) { return; }
  let stp = (px & 0x8000u) != 0u;
  var r = i32(px & 31u);
  var g = i32((px >> 5u) & 31u);
  var b = i32((px >> 10u) & 31u);
  if ((flags & 2u) == 0u) { // não-raw: modula
    r = modulate_ch(r, cr, dith);
    g = modulate_ch(g, cg, dith);
    b = modulate_ch(b, cb, dith);
  }
  let semi_mode = (W(base, 1u) >> 13u) & 3u; // tpage bits 5-6
  plot_px(base, x, y, r, g, b, stp,
          (flags & 4u) != 0u && stp, semi_mode, flags);
}

// ---- i64 emulado (hi/lo) p/ o numerador do triângulo ----
struct I64 { hi: i32, lo: u32 };
fn i64_from_i32(v: i32) -> I64 {
  return I64(select(0, -1, v < 0), bitcast<u32>(v));
}
fn i64_add(a: I64, b: I64) -> I64 {
  let lo = a.lo + b.lo;
  return I64(a.hi + b.hi + select(0, 1, lo < a.lo), lo);
}
fn i64_neg(a: I64) -> I64 {
  return I64(~a.hi + select(0, 1, a.lo == 0u), ~a.lo + 1u);
}
fn i64_mul_i32(a: i32, b: i32) -> I64 {
  let ua = bitcast<u32>(select(a, -a, a < 0));
  let ub = bitcast<u32>(select(b, -b, b < 0));
  let a_lo = ua & 0xFFFFu; let a_hi = ua >> 16u;
  let b_lo = ub & 0xFFFFu; let b_hi = ub >> 16u;
  let p0 = a_lo * b_lo;
  let mid = a_lo * b_hi + a_hi * b_lo + (p0 >> 16u);
  let lo = (mid << 16u) | (p0 & 0xFFFFu);
  let hi = a_hi * b_hi + (mid >> 16u);
  let mag = I64(bitcast<i32>(hi), lo);
  if ((a < 0) != (b < 0)) { return i64_neg(mag); }
  return mag;
}
struct DivMod { q: I64, r: i32 };
// floor(a / d), d > 0 (área escalada: múltiplo de 4, >= 4).
fn i64_divmod_pos(a: I64, d: i32) -> DivMod {
  let neg = a.hi < 0;
  var mag = a;
  if (neg) { mag = i64_neg(a); }
  let du = u32(d);
  var rem = 0u;
  var qhi = 0u;
  var qlo = 0u;
  for (var i = 0u; i < 8u; i++) {
    var byte: u32;
    if (i < 4u) {
      byte = (bitcast<u32>(mag.hi) >> ((3u - i) * 8u)) & 0xFFu;
    } else {
      byte = (mag.lo >> ((7u - i) * 8u)) & 0xFFu;
    }
    let cur = (rem << 8u) | byte;
    let qbyte = cur / du;
    rem = cur - qbyte * du;
    qhi = (qhi << 8u) | (qlo >> 24u);
    qlo = (qlo << 8u) | qbyte;
  }
  let q_mag = I64(bitcast<i32>(qhi), qlo);
  if (!neg) { return DivMod(q_mag, i32(rem)); }
  if (rem == 0u) { return DivMod(i64_neg(q_mag), 0); }
  return DivMod(i64_add(i64_neg(q_mag), i64_from_i32(-1)),
                d - i32(rem));
}
fn div_floor_i32(a: i32, d: i32) -> i32 {
  var q = a / d;
  if (a % d != 0 && ((a < 0) != (d < 0))) { q -= 1; }
  return q;
}

// Triângulo incremental exato (espelho do triangleInner da
// CPU e do do_tri do .comp, com arestas escaladas 1/16384:
// W_i = 4*cross em pixel, área idem, razão idêntica; passos
// e restos escalam junto, quociente por canal é o mesmo).
fn do_tri(base: u32, flags: u32) {
  let ax = WI(base, 6u); let ay = WI(base, 7u);
  var bx = WI(base, 10u); var by = WI(base, 11u);
  var cx = WI(base, 14u); var cy = WI(base, 15u);
  let ca = W(base, 8u);
  var cb = W(base, 12u); var cc = W(base, 16u);
  let uva = W(base, 9u);
  var uvb = W(base, 13u); var uvc = W(base, 17u);
  let min_x = min(ax, min(bx, cx));
  let max_x = max(ax, max(bx, cx));
  let min_y = min(ay, min(by, cy));
  let max_y = max(ay, max(by, cy));
  var area = 4 * ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
  if (area == 0) { return; }
  if (area < 0) {
    var t: i32; t = bx; bx = cx; cx = t;
    t = by; by = cy; cy = t;
    var tu: u32; tu = cb; cb = cc; cc = tu;
    tu = uvb; uvb = uvc; uvc = tu;
    area = -area;
  }
  let dx1 = i32(W(base, 4u) & 0x3FFu);
  let dy1 = i32((W(base, 4u) >> 16u) & 0x1FFu);
  let dx2 = i32(W(base, 5u) & 0x3FFu);
  let dy2 = i32((W(base, 5u) >> 16u) & 0x1FFu);
  let x0 = max(min_x, dx1);
  let x1 = min(max_x, dx2);
  let y0 = max(min_y, dy1);
  let y1 = min(max_y, dy2);
  if (x0 > x1 || y0 > y1) { return; }
  let textured = (flags & 1u) != 0u;
  let semi = (flags & 4u) != 0u;
  let semi_mode = W(base, 1u) & 3u;
  // Canais: r,g,b,u,v (u/v em 24.8 como na CPU).
  var ch_a: array<i32, 5>;
  var ch_b: array<i32, 5>;
  var ch_c: array<i32, 5>;
  ch_a[0] = i32(ca & 0xFFu); ch_b[0] = i32(cb & 0xFFu);
  ch_c[0] = i32(cc & 0xFFu);
  ch_a[1] = i32((ca >> 8u) & 0xFFu);
  ch_b[1] = i32((cb >> 8u) & 0xFFu);
  ch_c[1] = i32((cc >> 8u) & 0xFFu);
  ch_a[2] = i32((ca >> 16u) & 0xFFu);
  ch_b[2] = i32((cb >> 16u) & 0xFFu);
  ch_c[2] = i32((cc >> 16u) & 0xFFu);
  ch_a[3] = i32(uva & 0xFFu) << 8; ch_b[3] = i32(uvb & 0xFFu) << 8;
  ch_c[3] = i32(uvc & 0xFFu) << 8;
  ch_a[4] = i32((uva >> 8u) & 0xFFu) << 8;
  ch_b[4] = i32((uvb >> 8u) & 0xFFu) << 8;
  ch_c[4] = i32((uvc >> 8u) & 0xFFu) << 8;
  let dw0x = 4 * (by - cy);
  let dw1x = 4 * (cy - ay);
  let dw2x = 4 * (ay - by);
  let dw0y = 4 * (cx - bx);
  let dw1y = 4 * (ax - cx);
  let dw2y = 4 * (bx - ax);
  var step_q: array<i32, 5>;
  var step_r: array<i32, 5>;
  for (var i = 0; i < 5; i++) {
    let snum = ch_a[i] * dw0x + ch_b[i] * dw1x + ch_c[i] * dw2x;
    step_q[i] = div_floor_i32(snum, area);
    step_r[i] = snum - step_q[i] * area;
  }
  // W no centro do pixel (x0,y0): p2 = (2x+1, 2y+1).
  let p2x = 2 * x0 + 1;
  let p2y = 2 * y0 + 1;
  var w0_row = (2 * bx - p2x) * (2 * cy - p2y) -
               (2 * by - p2y) * (2 * cx - p2x);
  var w1_row = (2 * cx - p2x) * (2 * ay - p2y) -
               (2 * cy - p2y) * (2 * ax - p2x);
  var w2_row = (2 * ax - p2x) * (2 * by - p2y) -
               (2 * ay - p2y) * (2 * bx - p2x);
  for (var y = y0; y <= y1; y++) {
    var w0 = w0_row; var w1 = w1_row; var w2 = w2_row;
    var q: array<I64, 5>;
    var r: array<i32, 5>;
    for (var i = 0; i < 5; i++) {
      let n = i64_add(i64_add(i64_mul_i32(ch_a[i], w0),
                              i64_mul_i32(ch_b[i], w1)),
                      i64_mul_i32(ch_c[i], w2));
      let dm = i64_divmod_pos(n, area);
      q[i] = dm.q;
      r[i] = dm.r;
    }
    for (var x = x0; x <= x1; x++) {
      if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
        // Dentro do triângulo q cabe em i32 (hi = 0).
        let cr = bitcast<i32>(q[0].lo);
        let cg = bitcast<i32>(q[1].lo);
        let cb2 = bitcast<i32>(q[2].lo);
        let dith = dither_at(x, y, flags);
        if (textured) {
          plot_texel(base, x, y,
            u32(clamp(bitcast<i32>(q[3].lo) >> 8, 0, 255)),
            u32(clamp(bitcast<i32>(q[4].lo) >> 8, 0, 255)),
            cr, cg, cb2, flags, dith);
        } else {
          plot_px(base, x, y, to5(cr, dith), to5(cg, dith),
                  to5(cb2, dith), semi, semi, semi_mode, flags);
        }
      }
      w0 += dw0x; w1 += dw1x; w2 += dw2x;
      for (var i = 0; i < 5; i++) {
        q[i] = i64_add(q[i], i64_from_i32(step_q[i]));
        r[i] += step_r[i];
        if (r[i] >= area) {
          r[i] -= area;
          q[i] = i64_add(q[i], i64_from_i32(1));
        }
      }
    }
    w0_row += dw0y; w1_row += dw1y; w2_row += dw2y;
  }
}

fn lerp8(a: i32, b: i32, num: i32, den: i32) -> i32 {
  return a + ((b - a) * num) / den;
}

fn do_line(base: u32, flags: u32) {
  let ax = WI(base, 6u); let ay = WI(base, 7u);
  let bx = WI(base, 10u); let by = WI(base, 11u);
  let ca = W(base, 8u); let cb = W(base, 12u);
  let steps = max(abs(bx - ax), abs(by - ay));
  let semi_mode = W(base, 1u) & 3u;
  let semi = (flags & 4u) != 0u;
  for (var i = 0; i <= steps; i++) {
    let t_num = select(i, 0, steps == 0);
    let t_den = select(steps, 1, steps == 0);
    let x = ax + ((bx - ax) * t_num) / t_den;
    let y = ay + ((by - ay) * t_num) / t_den;
    let cr = lerp8(i32(ca & 0xFFu), i32(cb & 0xFFu), t_num, t_den);
    let cg = lerp8(i32((ca >> 8u) & 0xFFu),
                   i32((cb >> 8u) & 0xFFu), t_num, t_den);
    let cb2 = lerp8(i32((ca >> 16u) & 0xFFu),
                    i32((cb >> 16u) & 0xFFu), t_num, t_den);
    let dith = dither_at(x, y, flags);
    plot_px(base, x, y, to5(cr, dith), to5(cg, dith),
            to5(cb2, dith), semi, semi, semi_mode, flags);
  }
}

fn do_rect(base: u32, flags: u32) {
  let x_base = WI(base, 6u);
  let y_base = WI(base, 7u);
  let color = W(base, 8u);
  let uv = W(base, 9u);
  let uu0 = i32(uv & 0xFFu);
  let vv0 = i32((uv >> 8u) & 0xFFu);
  let rw = W(base, 22u);
  let rh = W(base, 23u);
  let cr = i32(color & 0xFFu);
  let cg = i32((color >> 8u) & 0xFFu);
  let cb = i32((color >> 16u) & 0xFFu);
  let semi_mode = W(base, 1u) & 3u;
  let textured = (flags & 1u) != 0u;
  let semi = (flags & 4u) != 0u;
  for (var dy = 0u; dy < rh; dy++) {
    let y = y_base + i32(dy);
    for (var dx = 0u; dx < rw; dx++) {
      let x = x_base + i32(dx);
      if (textured) {
        let du = select(i32(dx), i32(rw - 1u - dx),
                        (flags & 16u) != 0u);
        let dv = select(i32(dy), i32(rh - 1u - dy),
                        (flags & 32u) != 0u);
        let u = u32((uu0 + du) & 0xFF);
        let v = u32((vv0 + dv) & 0xFF);
        plot_texel(base, x, y, u, v, cr, cg, cb, flags, 0);
      } else {
        plot_px(base, x, y, to5(cr, 0), to5(cg, 0), to5(cb, 0),
                semi, semi, semi_mode, flags);
      }
    }
  }
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= batch.count) { return; }
  let base = (batch.start + idx) * 32u;
  let kind = W(base, 0u) & 0xFFu;
  let flags = (W(base, 0u) >> 8u) & 0xFFFFu;
  if (kind == 0u) { do_tri(base, flags); }
  else if (kind == 1u) { do_line(base, flags); }
  else if (kind == 2u) { do_rect(base, flags); }
  else if (kind == 3u) { // fill
    let x0 = W(base, 22u); let y0 = W(base, 23u);
    let w = W(base, 24u); let h = W(base, 25u);
    let px = W(base, 26u);
    for (var y = 0u; y < h; y++) {
      for (var x = 0u; x < w; x++) {
        plot_raw(x0 + x, y0 + y, px, flags);
      }
    }
  } else if (kind == 4u) { // copy VRAM->VRAM (isolado)
    let sx = W(base, 22u); let sy = W(base, 23u);
    let dx = W(base, 24u); let dy = W(base, 25u);
    let w = W(base, 26u); let h = W(base, 27u);
    for (var y = 0u; y < h; y++) {
      for (var x = 0u; x < w; x++) {
        let src = vram[((sy + y) & 511u) * 1024u +
                       ((sx + x) & 1023u)];
        plot_raw(dx + x, dy + y, src, flags);
      }
    }
  } else if (kind == 5u) { // poke CPU->VRAM
    plot_raw(W(base, 22u), W(base, 23u), W(base, 24u), flags);
  } else if (kind == 6u) { // segmento de pokes (upload)
    let x0 = W(base, 22u); let y0 = W(base, 23u);
    let w = W(base, 24u); let ofs = W(base, 25u);
    for (var dx = 0u; dx < w; dx++) {
      plot_raw(x0 + dx, y0, poke_data[ofs + dx], flags);
    }
  }
}
`;

  /* Scanout — port do ps1_scanout.frag p/ compute (fb u32
   * RGBA8888 little-endian, stride = largura, igual aos
   * outros sistemas e ao renderDisplay da CPU). */
  var SCANOUT_WGSL = /* wgsl */`
struct Scan {
  x: u32, y: u32, w: u32, h: u32,
  flags: u32, pad0: u32, pad1: u32, pad2: u32,
};
@group(0) @binding(0) var<storage, read> vram: array<u32>;
@group(0) @binding(1) var<storage, read_write> fb: array<u32>;
@group(0) @binding(2) var<uniform> scan: Scan;

fn vram_byte(addr: u32) -> u32 {
  let hw = vram[(addr >> 1u) & (1024u * 512u - 1u)];
  return select(hw & 0xFFu, (hw >> 8u) & 0xFFu,
                (addr & 1u) != 0u);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  if (x >= scan.w || y >= scan.h) { return; }
  let idx = y * scan.w + x;
  if ((scan.flags & 4u) == 0u) { // display off = preto
    fb[idx] = 0xFF000000u;
    return;
  }
  let dx = select(x, scan.w - 1u - x, (scan.flags & 2u) != 0u);
  if ((scan.flags & 1u) != 0u) { // 24 bits por bytes
    let base = (scan.y + y) * 2048u + scan.x * 2u + dx * 3u;
    let r = vram_byte(base);
    let g = vram_byte(base + 1u);
    let b = vram_byte(base + 2u);
    fb[idx] = 0xFF000000u | (b << 16u) | (g << 8u) | r;
    return;
  }
  let px = vram[((scan.y + y) & 511u) * 1024u +
                ((scan.x + dx) & 1023u)];
  let r = px & 31u;
  let g = (px >> 5u) & 31u;
  let b = (px >> 10u) & 31u;
  fb[idx] = 0xFF000000u |
    (((b << 3u) | (b >> 2u)) << 16u) |
    (((g << 3u) | (g >> 2u)) << 8u) |
    ((r << 3u) | (r >> 2u));
}
`;

  function Ps1Raster(device, context, format, opts) {
    opts = opts || {};
    this.device = device;
    this.context = context || null;
    this.format = format || null;
    this.presentWgsl = opts.presentWgsl || null;
    this.viewportRect = opts.viewportRect || null;
    this.lost = false;
    this.gpuMs = 0;
    this._querySamples = 0;
    this.queryBusy = false;
    this.baseGen = 0;    // geração da VRAM residente (0 = nenhuma)
    this.appliedSeq = 0; // último seq de comandos aplicado
    this.lastScan = null;
    this.syncDownloads = 0;
    this.outTexture = null; this.outW = 0; this.outH = 0;
    this._init();
  }

  /* Cria sobre device/contexto existentes (apresentador
   * WebGPU do app) ou standalone (prova headless). opts:
   * {device, context, format, canvas, gpu, presentWgsl,
   * viewportRect} — presentWgsl/viewportRect vêm do
   * gpu-raster.js (escala nearest + blit compartilhados). */
  Ps1Raster.create = async function (opts) {
    opts = opts || {};
    var device = opts.device, context = opts.context;
    var format = opts.format;
    if (!device) {
      var gpu = opts.gpu ||
        (typeof navigator !== 'undefined' && navigator.gpu);
      if (!gpu) throw new Error('navigator.gpu ausente neste navegador');
      var adapter = await gpu.requestAdapter(
        { powerPreference: 'high-performance' });
      if (!adapter) throw new Error('sem adaptador WebGPU');
      var wantTs = adapter.features &&
        adapter.features.has('timestamp-query');
      device = await adapter.requestDevice({
        requiredFeatures: wantTs ? ['timestamp-query'] : []
      });
      if (opts.canvas) {
        context = opts.canvas.getContext('webgpu');
        if (!context) throw new Error('canvas sem contexto webgpu');
        format = gpu.getPreferredCanvasFormat();
        context.configure({ device: device, format: format,
                            alphaMode: 'opaque' });
      }
    }
    var pr = new Ps1Raster(device, context, format, opts);
    await pr._checkShaders();
    return pr;
  };

  Ps1Raster.prototype._shader = function (code, label) {
    var mod = this.device.createShaderModule(
      { code: code, label: label });
    this._modules.push(mod);
    return mod;
  };

  Ps1Raster.prototype._init = function () {
    var d = this.device;
    this._modules = [];
    var self = this;
    if (d.lost && d.lost.then)
      d.lost.then(function () { self.lost = true; });

    this.vramBuffer = d.createBuffer({
      size: VRAM_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST |
             GPUBufferUsage.COPY_SRC
    });
    this.fbBuffer = d.createBuffer({
      size: FB_MAX_W * FB_MAX_H * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    this.cmdsCap = 256 * 1024;
    this.pokeCap = 256 * 1024;
    this.cmdsBuffer = d.createBuffer({
      size: this.cmdsCap,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.pokeBuffer = d.createBuffer({
      size: this.pokeCap,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.batchUniform = d.createBuffer({
      size: BATCH_SLOTS * 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.scanUniform = d.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.downloadBuffer = d.createBuffer({
      size: VRAM_WORDS * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });

    var rasterMod = this._shader(RASTER_WGSL, 'ps1-raster');
    this.rasterLayout = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true } }
      ]
    });
    this.rasterPipeline = d.createComputePipeline({
      layout: d.createPipelineLayout(
        { bindGroupLayouts: [this.rasterLayout] }),
      compute: { module: rasterMod, entryPoint: 'main' }
    });
    this._rasterBindGroup();

    var scanMod = this._shader(SCANOUT_WGSL, 'ps1-scanout');
    this.scanPipeline = d.createComputePipeline({
      layout: 'auto',
      compute: { module: scanMod, entryPoint: 'main' }
    });
    this.scanBindGroup = d.createBindGroup({
      layout: this.scanPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.vramBuffer } },
        { binding: 1, resource: { buffer: this.fbBuffer } },
        { binding: 2, resource: { buffer: this.scanUniform } }
      ]
    });

    if (this.context && this.format && this.presentWgsl) {
      var presMod = this._shader(this.presentWgsl,
        'ps1-raster-present');
      this.scalePipeline = d.createComputePipeline({
        layout: 'auto',
        compute: { module: presMod, entryPoint: 'csMain' }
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
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
    }

    this.querySet = null;
    if (d.features && d.features.has('timestamp-query')) {
      try {
        this.querySet = d.createQuerySet(
          { type: 'timestamp', count: 2 });
        this.queryBuffer = d.createBuffer({
          size: 16,
          usage: GPUBufferUsage.QUERY_RESOLVE |
                 GPUBufferUsage.COPY_SRC
        });
        this.queryReadBuffer = d.createBuffer({
          size: 16,
          usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
        });
      } catch (e) { this.querySet = null; }
    }
  };

  Ps1Raster.prototype._rasterBindGroup = function () {
    this.rasterBindGroup = this.device.createBindGroup({
      layout: this.rasterLayout,
      entries: [
        { binding: 0, resource: { buffer: this.cmdsBuffer } },
        { binding: 1, resource: { buffer: this.pokeBuffer } },
        { binding: 2, resource: { buffer: this.vramBuffer } },
        { binding: 3,
          resource: { buffer: this.batchUniform, size: 16 } }
      ]
    });
  };

  Ps1Raster.prototype._checkShaders = async function () {
    for (var i = 0; i < this._modules.length; i++) {
      var mod = this._modules[i];
      if (!mod.getCompilationInfo) continue;
      var info = await mod.getCompilationInfo();
      var errors = info.messages.filter(
        function (m) { return m.type === 'error'; });
      if (errors.length)
        throw new Error('shader WGSL do raster PS1 não compilou: ' +
          errors[0].message);
    }
  };

  /* Jogo novo/device novo: VRAM residente não vale mais.
   * appliedSeq NÃO zera (seq é monotônica da sessão; o ack
   * do worker depende dela). */
  Ps1Raster.prototype.invalidate = function () {
    this.baseGen = 0;
    this.lastScan = null;
  };

  /* Base de resync (VRAM da CPU u16) -> VRAM persistente.
   * Chamado na ordem da fila, antes dos comandos da geração. */
  Ps1Raster.prototype.setBase = function (gen, vramBytes) {
    var words = expandVram(vramBytes);
    this.device.queue.writeBuffer(this.vramBuffer, 0, words);
    this.baseGen = gen;
    return words.byteLength;
  };

  Ps1Raster.prototype._ensureCmdBuffers = function (cmdBytes,
                                                    pokeBytes) {
    var d = this.device, resized = false;
    if (cmdBytes > this.cmdsCap) {
      while (this.cmdsCap < cmdBytes) this.cmdsCap *= 2;
      this.cmdsBuffer.destroy();
      this.cmdsBuffer = d.createBuffer({
        size: this.cmdsCap,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      resized = true;
    }
    if (pokeBytes > this.pokeCap) {
      while (this.pokeCap < pokeBytes) this.pokeCap *= 2;
      this.pokeBuffer.destroy();
      this.pokeBuffer = d.createBuffer({
        size: this.pokeCap,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      resized = true;
    }
    if (resized) this._rasterBindGroup();
  };

  /* Aplica os comandos de um quadro/trecho (seq novo) e,
   * se scanout, converte a área de display p/ o fb.
   * Retorna {renderMs, renderKind, submitMs, uploadBytes,
   * applied} — renderMs é timestamp GPU amostrado (EMA)
   * quando há, senão submit CPU, nomeado em renderKind. */
  Ps1Raster.prototype._apply = function (frame, scanout) {
    if (this.lost) throw new Error('dispositivo WebGPU perdido');
    var d = this.device;
    var t0 = performance.now();
    var uploadBytes = 0;
    var applied = false;
    // Janela do timestamp GPU: início no primeiro pass de
    // lotes, fim no scanout (ou pass vazio se sem scanout).
    var useQuery = !!(this.querySet && !this.queryBusy);
    var queryBegun = false, queryEnded = false;
    if (frame.seq > this.appliedSeq) {
      if (frame.base) {
        uploadBytes += this.setBase(frame.gen, frame.base);
      } else if (frame.gen !== this.baseGen) {
        var err = new Error('raster GPU PS1: base da VRAM da ' +
          'geração ' + frame.gen + ' ainda não chegou (residente: ' +
          this.baseGen + ')');
        err.code = 'ps1-base-pending';
        throw err;
      }
      var cmds = frame.cmds || new Uint32Array(0);
      var pokes = frame.pokes || new Uint32Array(0);
      var batches = frame.batches || new Uint32Array(0);
      this._ensureCmdBuffers(Math.max(16, cmds.byteLength),
                             Math.max(16, pokes.byteLength));
      if (cmds.byteLength) {
        d.queue.writeBuffer(this.cmdsBuffer, 0, cmds);
        uploadBytes += cmds.byteLength;
      }
      if (pokes.byteLength) {
        d.queue.writeBuffer(this.pokeBuffer, 0, pokes);
        uploadBytes += pokes.byteLength;
      }
      var batchCount = (batches.length / 2) | 0;
      // Lotes em passes sequenciais (hazard), uniform com
      // offset dinâmico por lote; > BATCH_SLOTS lotes quebra
      // em submits (ordem preservada entre submits da fila).
      for (var chunkStart = 0; chunkStart < batchCount;
           chunkStart += BATCH_SLOTS) {
        var chunk = Math.min(BATCH_SLOTS, batchCount - chunkStart);
        var uniforms = new Uint32Array(chunk * 64); // 256 B/slot
        for (var i = 0; i < chunk; i++) {
          uniforms[i * 64] = batches[(chunkStart + i) * 2];
          uniforms[i * 64 + 1] = batches[(chunkStart + i) * 2 + 1];
        }
        d.queue.writeBuffer(this.batchUniform, 0, uniforms);
        var enc = d.createCommandEncoder();
        for (var j = 0; j < chunk; j++) {
          var count = batches[(chunkStart + j) * 2 + 1];
          if (!count) continue;
          var passOpts = {};
          if (useQuery && !queryBegun) {
            passOpts.timestampWrites = {
              querySet: this.querySet,
              beginningOfPassWriteIndex: 0
            };
            queryBegun = true;
          }
          var pass = enc.beginComputePass(passOpts);
          pass.setPipeline(this.rasterPipeline);
          pass.setBindGroup(0, this.rasterBindGroup, [j * 256]);
          pass.dispatchWorkgroups(Math.ceil(count / 64));
          pass.end();
        }
        d.queue.submit([enc.finish()]);
      }
      this.appliedSeq = frame.seq;
      applied = true;
    }
    if (scanout) {
      var scan = frame.scan;
      d.queue.writeBuffer(this.scanUniform, 0, new Uint32Array([
        scan.x, scan.y, scan.w, scan.h, scan.flags, 0, 0, 0]));
      var senc = d.createCommandEncoder();
      var spassOpts = {};
      if (useQuery) {
        spassOpts.timestampWrites = {
          querySet: this.querySet,
          endOfPassWriteIndex: 1
        };
        if (!queryBegun) {
          spassOpts.timestampWrites.beginningOfPassWriteIndex = 0;
          queryBegun = true;
        }
        queryEnded = true;
      }
      var spass = senc.beginComputePass(spassOpts);
      spass.setPipeline(this.scanPipeline);
      spass.setBindGroup(0, this.scanBindGroup);
      spass.dispatchWorkgroups(Math.ceil(scan.w / 8),
                               Math.ceil(scan.h / 8));
      spass.end();
      d.queue.submit([senc.finish()]);
      this.lastScan = scan;
    }
    if (useQuery && queryBegun)
      this._resolveQuery(!queryEnded);
    var submitMs = performance.now() - t0;
    return {
      renderMs: this.gpuMs > 0 ? this.gpuMs : submitMs,
      renderKind: (this.gpuMs > 0 ? 'GPU timestamp' : 'submit CPU') +
        ' PS1 (primitivas+scanout)',
      submitMs: submitMs,
      uploadBytes: uploadBytes,
      applied: applied
    };
  };

  /* Resolve o timestamp amostrado (sem sincronizar o laço:
   * mapAsync em segundo plano, EMA em gpuMs). needEnd fecha
   * a janela com um pass vazio enfileirado depois dos lotes
   * (mesma fila, ordem preservada). */
  Ps1Raster.prototype._resolveQuery = function (needEnd) {
    var self = this;
    this.queryBusy = true;
    var enc = this.device.createCommandEncoder();
    if (needEnd) {
      var pass = enc.beginComputePass({
        timestampWrites: {
          querySet: this.querySet, endOfPassWriteIndex: 1
        }
      });
      pass.end();
    }
    enc.resolveQuerySet(this.querySet, 0, 2, this.queryBuffer, 0);
    enc.copyBufferToBuffer(this.queryBuffer, 0,
                           this.queryReadBuffer, 0, 16);
    this.device.queue.submit([enc.finish()]);
    this.queryReadBuffer.mapAsync(GPUMapMode.READ).then(function () {
      var v = new BigUint64Array(
        self.queryReadBuffer.getMappedRange());
      var ns = Number(v[1] - v[0]);
      self.queryReadBuffer.unmap();
      self.queryBusy = false;
      if (ns > 0 && ++self._querySamples > 2) {
        var ms = ns / 1e6;
        self.gpuMs = self.gpuMs > 0
          ? self.gpuMs * 0.88 + ms * 0.12 : ms;
      }
    }).catch(function () { self.queryBusy = false; });
  };

  Ps1Raster.prototype._ensureOutTexture = function (w, h) {
    if (this.outTexture && this.outW === w && this.outH === h)
      return;
    if (this.outTexture) this.outTexture.destroy();
    this.outTexture = this.device.createTexture({
      size: [w, h], format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING |
             GPUTextureUsage.TEXTURE_BINDING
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
      entries: [{ binding: 0,
                  resource: this.outTexture.createView() }]
    });
  };

  /* Aplica a fila inteira em ordem (só o último faz
   * scanout, se scanoutLast). Usado pelo present, pelo
   * readback e pelo sync de VRAM (aplicar sem apresentar).
   * Retorna {renderMs, renderKind, uploadBytes, last}. */
  Ps1Raster.prototype.applyQueue = function (frames, scanoutLast) {
    var renderMs = 0, renderKind = '', uploadBytes = 0;
    var last = null;
    for (var i = 0; i < frames.length; i++) {
      var r = this._apply(frames[i],
        !!scanoutLast && i === frames.length - 1);
      renderMs += r.renderMs;
      renderKind = r.renderKind;
      uploadBytes += r.uploadBytes;
      last = frames[i];
    }
    return { renderMs: renderMs, renderKind: renderKind,
             uploadBytes: uploadBytes, last: last };
  };

  /* Aplica a fila inteira e apresenta no canvas WebGPU sem
   * readback. frames vazio = repinta o último scanout
   * (pausado/troca de eixo). Retorna tempos nomeados. */
  Ps1Raster.prototype.presentQueue = function (frames, opts) {
    if (!this.context || !this.scalePipeline)
      throw new Error('Ps1Raster sem canvas/contexto');
    opts = opts || {};
    var dstW = Math.max(1, opts.dstW | 0);
    var dstH = Math.max(1, opts.dstH | 0);
    var applied = this.applyQueue(frames, true);
    var renderMs = applied.renderMs;
    var renderKind = applied.renderKind;
    var uploadBytes = applied.uploadBytes;
    var last = applied.last;
    if (!last) {
      if (!this.lastScan)
        throw new Error('Ps1Raster: nenhum quadro p/ repintar');
      last = { seq: this.appliedSeq, gen: this.baseGen,
               scan: this.lastScan, width: this.lastScan.w,
               height: this.lastScan.h };
      var rr = this._apply(last, true);
      renderMs = rr.renderMs;
      renderKind = rr.renderKind;
    }
    var t0 = performance.now();
    var rect = opts.rect || this.viewportRect(
      last.scan.w, last.scan.h, dstW, dstH, !!opts.stretch);
    if (this.context.canvas &&
        (this.context.canvas.width !== dstW ||
         this.context.canvas.height !== dstH)) {
      this.context.canvas.width = dstW;
      this.context.canvas.height = dstH;
    }
    this._ensureOutTexture(dstW, dstH);
    this.device.queue.writeBuffer(this.presentUniform, 0,
      new Uint32Array([last.scan.w, last.scan.h, dstW, dstH,
                       rect.x, rect.y, rect.w, rect.h]));
    var enc = this.device.createCommandEncoder();
    var pass = enc.beginComputePass();
    pass.setPipeline(this.scalePipeline);
    pass.setBindGroup(0, this.scaleBindGroup);
    pass.dispatchWorkgroups(Math.ceil(dstW / 8),
                            Math.ceil(dstH / 8));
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
    return {
      renderMs: renderMs, renderKind: renderKind,
      apresMs: performance.now() - t0,
      uploadBytes: uploadBytes,
      width: last.scan.w, height: last.scan.h
    };
  };

  /* Raster apresentando fora do WebGPU: aplica a fila,
   * scanout e lê o fb de volta (custo declarado à parte). */
  Ps1Raster.prototype.rasterizeQueueToCpu = async function (frames) {
    var applied = this.applyQueue(frames, true);
    var renderMs = applied.renderMs;
    var renderKind = applied.renderKind;
    var uploadBytes = applied.uploadBytes;
    var last = applied.last;
    if (!last) throw new Error('Ps1Raster: fila vazia');
    var t0 = performance.now();
    var fb32 = await this.readbackFb(last.scan.w, last.scan.h);
    return {
      fb: new Uint8Array(fb32.buffer, fb32.byteOffset,
                         fb32.byteLength),
      width: last.scan.w, height: last.scan.h,
      renderMs: renderMs, renderKind: renderKind,
      readbackMs: performance.now() - t0,
      uploadBytes: uploadBytes
    };
  };

  /* Só p/ prova/readback: fb do último scanout. */
  Ps1Raster.prototype.readbackFb = async function (w, h) {
    var bytes = w * h * 4;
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

  /* Download da VRAM persistente (sync de leitura do jogo /
   * desligar o F9): u16 LE 1 MiB p/ escrever no core.
   * Serializar chamadas (buffer de download é um só). */
  Ps1Raster.prototype.downloadVram = async function () {
    if (this.lost) throw new Error('dispositivo WebGPU perdido');
    var enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.vramBuffer, 0,
                           this.downloadBuffer, 0, VRAM_WORDS * 4);
    this.device.queue.submit([enc.finish()]);
    await this.downloadBuffer.mapAsync(GPUMapMode.READ);
    var words = new Uint32Array(
      this.downloadBuffer.getMappedRange()).slice();
    this.downloadBuffer.unmap();
    this.syncDownloads++;
    return shrinkVram(words);
  };

  Ps1Raster.prototype.destroy = function () {
    var bufs = [this.vramBuffer, this.fbBuffer, this.cmdsBuffer,
      this.pokeBuffer, this.batchUniform, this.scanUniform,
      this.downloadBuffer, this.presentUniform, this.queryBuffer,
      this.queryReadBuffer];
    for (var i = 0; i < bufs.length; i++)
      if (bufs[i]) bufs[i].destroy();
    if (this.outTexture) this.outTexture.destroy();
    if (this.querySet) this.querySet.destroy();
  };

  var api = {
    KIND_PS1: KIND_PS1,
    VRAM_W: VRAM_W, VRAM_H: VRAM_H, VRAM_WORDS: VRAM_WORDS,
    parseMisc: parseMisc,
    readStateFromWasm: readStateFromWasm,
    readBaseFromWasm: readBaseFromWasm,
    expandVram: expandVram,
    shrinkVram: shrinkVram,
    RASTER_WGSL: RASTER_WGSL,
    SCANOUT_WGSL: SCANOUT_WGSL,
    Ps1Raster: Ps1Raster
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.Ps1Raster = api;
})(typeof self !== 'undefined' ? self : this);
