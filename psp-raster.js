/* Emuladores Zig — raster GPU do PSP (GE) na web (kind=12,
 * compute WebGPU), módulo próprio isolado do gpu-raster.js
 * (como o PS1 kind=9: VRAM persistente mutada por primitivas
 * gravadas, não snapshot por quadro).
 *
 * Desenho (espelho do nativo src/systems/psp/ge_recorder.zig +
 * ge_gpu.zig SdlGpu + shaders/psp_ge.comp): o core wasm grava
 * o quadro do GE em vez de rasterizar na CPU — sprites/
 * triângulos em espaço de tela com snapshot de estado (40
 * palavras cada), binning em tiles 16x16 (grade 32x32, ordem
 * gravada preservada dentro do tile), texturas em RAM dedupadas
 * por hash num pool persistente de 32 MiB, CLUTs expandidas
 * dedupadas (2 MiB), escritas da CPU na VRAM como uploads por
 * faixa suja e transfers GE. Este módulo sobe os slices do
 * quadro + só os trechos novos de textura/CLUT e executa as
 * operações na ordem gravada (batch = dispatch de 1024 tiles,
 * transfer, upload), um compute pass por operação sobre a VRAM
 * persistente de 2 MiB na GPU; no fim, scanout 480x272 p/ o fb
 * RGBA (mesma conversão do present CPU). O WGSL abaixo é port
 * 1:1 do psp_ge.comp (que é o PspGpu.compute do Abner /
 * PspGpuReference.cs); escritas de 16/8 bits usam CAS atômico
 * (vram é array<atomic<u32>>) p/ não perder o pixel vizinho
 * que compartilha o u32, igual ao shader nativo.
 *
 * Resync: ligar o F9 marca a VRAM inteira como suja no core
 * (setGpuRecording), então o primeiro quadro gravado carrega o
 * upload integral de 2 MiB — não há base separada como no PS1.
 * Pools de textura/CLUT: o core invalida o dedupe a cada
 * transição CPU->GPU (web_main), então device novo/recriado
 * nunca amostra pool vazio achando que já subiu.
 *
 * Transporte (worker -> main): slices variáveis por quadro e
 * que NÃO podem se perder (VRAM persistente: quadro pulado =
 * primitiva perdida) — vão por postMessage ordenado e
 * transferível, com seq monotônica e ack da main no SAB
 * (header[26]; worker segura a emulação se a fila passar do
 * teto, dívida de pacing declarada), igual ao PS1.
 *
 * Desligar o F9: o worker pede à main aplicar a fila e baixar
 * a VRAM da GPU (2 MiB, região do fb do SAB, header[27..28])
 * antes de a CPU voltar a rasterizar — bloqueia em
 * Atomics.wait, por isso exige worker+SAB; single-thread
 * declara CPU wasm (como PS1/Saturn). Limitações herdadas do
 * gravador nativo/C#, declaradas: linhas/pontos não desenham
 * (unsupported), cópia GE VRAM->RAM é ignorada (readbacks) e
 * leitura da VRAM pela CPU durante o modo GPU vê dado velho.
 * Netplay: PSP não entra no lockstep; se um dia entrar,
 * raster CPU forçado como nos outros sistemas.
 *
 * Integração (app.js/worker.js): kind 12 no contrato
 * emu_gpu_raster_* (web_main.zig); worker importa este arquivo
 * p/ ler o estado (readStateFromWasm) e a main p/ apresentar
 * (PspRaster, mesmo device/canvas do apresentador WebGPU,
 * escala nearest + blit do PRESENT_WGSL do gpu-raster.js).
 * F9 alterna só o raster; Shift+F9 só a apresentação (fora do
 * WebGPU, readback declarado).
 */
(function (global) {
  'use strict';

  var KIND_PSP = 12;
  var WIDTH = 480, HEIGHT = 272;
  var VRAM_BYTES = 2 * 1024 * 1024;
  var POOL_WORDS = 8 * 1024 * 1024;      // 32 MiB (ge_recorder)
  var CLUT_ENTRIES = 1024 * 512;         // 2 MiB
  var OP_SLOTS = 512; // uniform dinâmico por operação (256 B/slot)
  var OP_BATCH = 1, OP_TRANSFER = 2, OP_UPLOAD = 3;

  /* misc de 64 u32 do core (packPspRasterState no web_main):
   * [0] prim_count [1] disp_addr [2] disp_stride [3] disp_fmt
   * [4] id do quadro gravado [5] unsupported (linhas/pontos)
   * [6] readbacks ignorados [7] oom do gravador [8] geração
   * (sobe a cada ligar do F9) [9] tem quadro gravado (0/1)
   * [10..19] palavras de cmd/prims/states/tile_start/tile_list/
   * xfer/tex_data/tex_up/clut_data/clut_up. */
  function parseMisc(words) {
    return {
      primCount: words[0] >>> 0,
      dispAddr: words[1] >>> 0,
      dispStride: words[2] >>> 0,
      dispFmt: words[3] >>> 0,
      frameId: words[4] >>> 0,
      unsupported: words[5] | 0,
      readbacks: words[6] | 0,
      oom: (words[7] | 0) !== 0,
      gen: words[8] >>> 0,
      hasFrame: (words[9] | 0) !== 0
    };
  }

  /* Worker: lê o quadro gravado do último present (cópias
   * transferíveis). Não libera o quadro no core: quem chama
   * chama emu_gpu_raster_psp_clear depois de copiar/mandar.
   * Buffers: 0 cmd, 1 prims, 2 states, 3 tile_start,
   * 4 tile_list, 5 xfer, 6 tex_data, 7 tex_up, 8 clut_data,
   * 9 clut_up, 10 misc. */
  function readStateFromWasm(ex) {
    if (!ex || typeof ex.emu_gpu_raster_kind !== 'function')
      return null;
    if ((ex.emu_gpu_raster_kind() | 0) !== KIND_PSP) return null;
    function copyWords(i) {
      var ptr = ex.emu_gpu_raster_buffer_ptr(i) >>> 0;
      var len = ex.emu_gpu_raster_buffer_len(i) | 0;
      var words = (len / 4) | 0;
      if (!ptr || words <= 0) return new Uint32Array(0);
      return new Uint32Array(ex.memory.buffer, ptr, words).slice();
    }
    var miscPtr = ex.emu_gpu_raster_buffer_ptr(10) >>> 0;
    if (!miscPtr) return null;
    var misc = parseMisc(
      new Uint32Array(ex.memory.buffer, miscPtr, 64));
    return {
      kind: KIND_PSP,
      width: WIDTH, height: HEIGHT,
      gen: misc.gen, oom: misc.oom, misc: misc,
      disp: { addr: misc.dispAddr, stride: misc.dispStride,
              fmt: misc.dispFmt },
      cmd: copyWords(0), prims: copyWords(1),
      states: copyWords(2), tileStart: copyWords(3),
      tileList: copyWords(4), xfer: copyWords(5),
      texData: copyWords(6), texUp: copyWords(7),
      clutData: copyWords(8), clutUp: copyWords(9)
    };
  }

  /* Operações do quadro na ordem gravada, com dispatch de
   * cada uma (espelho do SdlGpu.record nativo). Operação
   * malformada/fora do teto é pulada e contada — nunca
   * dispatch gigante por campo negativo virado u32. */
  function parseOps(cmd) {
    var ops = [], skipped = 0, k = 0;
    while (k < cmd.length) {
      var op = cmd[k] >>> 0;
      if (op === OP_BATCH) {
        if (k + 10 > cmd.length) { skipped++; break; }
        ops.push({ ofs: k, mode: 0, gx: 1024, gy: 1 });
        k += 10;
      } else if (op === OP_TRANSFER) {
        if (k + 13 > cmd.length) { skipped++; break; }
        var w = cmd[k + 10] | 0, h = cmd[k + 11] | 0;
        if (w > 0 && h > 0 && w <= 4096 && h <= 4096)
          ops.push({ ofs: k, mode: 1,
                     gx: Math.ceil(w / 16), gy: Math.ceil(h / 16) });
        else skipped++;
        k += 13;
      } else if (op === OP_UPLOAD) {
        if (k + 4 > cmd.length) { skipped++; break; }
        var bytes = cmd[k + 2] >>> 0;
        if (bytes > 0 && bytes <= 16 * 1024 * 1024)
          ops.push({ ofs: k, mode: 3,
                     gx: Math.ceil(bytes / 256), gy: 1 });
        else if (bytes !== 0) skipped++;
        k += 4;
      } else { skipped++; break; }
    }
    return { ops: ops, skipped: skipped };
  }

  /* ==================================================================
   * Shader — port WGSL 1:1 de src/systems/psp/shaders/psp_ge.comp
   * (Windows SDL compute). Um kernel, mode no uniform:
   * 0=draw (1024 tiles), 1=transfer, 2=scanout, 3=upload.
   * Bindings: 0 pool, 1 clut, 2 framebuf (cmd/prims/states/
   * tile_start/tile_list/xfer concatenados, offsets no
   * uniform — 5 storage buffers, dentro do limite mínimo de
   * 8/estágio do WebGPU), 3 vram (atomic rw), 4 scanout
   * (rw), 5 uniform dinâmico.
   * Guardas de índice onde o GLSL confiava no robust access do
   * Vulkan (texWord/clut/vram): fora do buffer lê 0 / não
   * escreve, igual à Reference CPU (ge_gpu.zig).
   * ================================================================== */
  var RASTER_WGSL = /* wgsl */`
struct FrameInfo {
  cmd_ofs: u32, mode: u32, disp_addr: u32, disp_stride: u32,
  disp_fmt: u32, out_w: u32, out_h: u32, prim_ofs: u32,
  state_ofs: u32, tile_start_ofs: u32, tile_list_ofs: u32,
  xfer_ofs: u32, pad0: u32, pad1: u32, pad2: u32, pad3: u32,
};
@group(0) @binding(0) var<storage, read> pool: array<u32>;
@group(0) @binding(1) var<storage, read> clut_pool: array<u32>;
@group(0) @binding(2) var<storage, read> framebuf: array<u32>;
@group(0) @binding(3) var<storage, read_write> vram: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> scanout: array<u32>;
@group(0) @binding(5) var<uniform> frame: FrameInfo;

const PRIM_STRIDE: u32 = 40u;
const STATE_STRIDE: u32 = 40u;
const TILES_X: u32 = 32u;
const VRAM_WORDS: u32 = 524288u;

const S_FbPtr: u32 = 0u; const S_FbStride: u32 = 1u;
const S_FbFmt: u32 = 2u; const S_ZbPtr: u32 = 3u;
const S_ZbStride: u32 = 4u; const S_Flags: u32 = 5u;
const S_BlendMode: u32 = 6u; const S_FixA: u32 = 7u;
const S_FixB: u32 = 8u; const S_AlphaTest: u32 = 9u;
const S_ZFunc: u32 = 10u; const S_StencilTest: u32 = 11u;
const S_StencilOp: u32 = 12u; const S_ClearMode: u32 = 13u;
const S_TexFunc: u32 = 14u; const S_ScX1: u32 = 15u;
const S_ScY1: u32 = 16u; const S_ScX2: u32 = 17u;
const S_ScY2: u32 = 18u; const S_TexSpace: u32 = 19u;
const S_TexOff: u32 = 20u; const S_TexFmt: u32 = 21u;
const S_TexW: u32 = 22u; const S_TexH: u32 = 23u;
const S_TexBufW: u32 = 24u; const S_ClutBase: u32 = 25u;
const S_ClutFmt: u32 = 26u; const S_MaskColor: u32 = 27u;
const S_MaskAlpha: u32 = 28u;

const F_Blend: u32 = 1u; const F_AlphaTest: u32 = 2u;
const F_Tex: u32 = 4u; const F_ZTest: u32 = 8u;
const F_ZWrite: u32 = 16u; const F_Stencil: u32 = 32u;
const F_Clear: u32 = 64u; const F_GenericBlend: u32 = 128u;
const F_TexValid: u32 = 256u; const F_Swizzle: u32 = 512u;
const F_ClampU: u32 = 1024u; const F_ClampV: u32 = 2048u;
const F_ClutFix: u32 = 4096u; const F_DepthClip: u32 = 8192u;
const F_TexAlpha: u32 = 16384u; const F_TexDouble: u32 = 32768u;

var<private> sb: u32;
var<private> pb: u32;
var<private> cur_sten: i32;
fn St(i: u32) -> u32 { return framebuf[frame.state_ofs + sb + i]; }
fn Pw(i: u32) -> u32 { return framebuf[frame.prim_ofs + pb + i]; }
fn Pf(i: u32) -> f32 { return bitcast<f32>(Pw(i)); }

fn R32(off: u32) -> u32 {
  let i = off >> 2u;
  if (i >= VRAM_WORDS) { return 0u; }
  return atomicLoad(&vram[i]);
}
fn R16(off: u32) -> u32 {
  return (R32(off) >> ((off & 2u) * 8u)) & 0xFFFFu;
}
fn W32(off: u32, v: u32) {
  let i = off >> 2u;
  if (i >= VRAM_WORDS) { return; }
  atomicStore(&vram[i], v);
}
fn W16(off: u32, v: u32) {
  let i = off >> 2u;
  if (i >= VRAM_WORDS) { return; }
  let sh = (off & 2u) * 8u;
  let m = 0xFFFFu << sh;
  var old = atomicLoad(&vram[i]);
  loop {
    let want = (old & ~m) | ((v & 0xFFFFu) << sh);
    let res = atomicCompareExchangeWeak(&vram[i], old, want);
    if (res.exchanged) { break; }
    old = res.old_value;
  }
}
fn StoreByte(off: u32, v: u32) {
  let i = off >> 2u;
  if (i >= VRAM_WORDS) { return; }
  let sh = (off & 3u) * 8u;
  let m = 0xFFu << sh;
  var old = atomicLoad(&vram[i]);
  loop {
    let want = (old & ~m) | ((v & 0xFFu) << sh);
    let res = atomicCompareExchangeWeak(&vram[i], old, want);
    if (res.exchanged) { break; }
    old = res.old_value;
  }
}
fn TexWord(space: u32, off: u32) -> u32 {
  if (space == 0u) { return R32(off); }
  let i = off >> 2u;
  if (i >= arrayLength(&pool)) { return 0u; }
  return pool[i];
}
fn TexR8(space: u32, off: u32) -> u32 {
  return (TexWord(space, off) >> ((off & 3u) * 8u)) & 0xFFu;
}
fn TexR16(space: u32, off: u32) -> u32 {
  return (TexWord(space, off) >> ((off & 2u) * 8u)) & 0xFFFFu;
}

fn Expand16(c: u32, fmt: u32) -> u32 {
  if (fmt == 0u) {
    let r = (c & 31u) * 255u / 31u;
    let g = ((c >> 5u) & 63u) * 255u / 63u;
    let b = ((c >> 11u) & 31u) * 255u / 31u;
    return 0xFF000000u | (b << 16u) | (g << 8u) | r;
  }
  if (fmt == 1u) {
    let r = (c & 31u) * 255u / 31u;
    let g = ((c >> 5u) & 31u) * 255u / 31u;
    let b = ((c >> 10u) & 31u) * 255u / 31u;
    var a = 0u;
    if ((c & 0x8000u) != 0u) { a = 255u; }
    return (a << 24u) | (b << 16u) | (g << 8u) | r;
  }
  if (fmt == 2u) {
    let r = (c & 15u) * 17u;
    let g = ((c >> 4u) & 15u) * 17u;
    let b = ((c >> 8u) & 15u) * 17u;
    let a = ((c >> 12u) & 15u) * 17u;
    return (a << 24u) | (b << 16u) | (g << 8u) | r;
  }
  return 0xFF000000u | c;
}

fn SwizzleOff(x: i32, y: i32, bufw: i32, bpp: i32) -> u32 {
  if (bufw <= 0 || bpp <= 0) { return 0u; }
  var bw = 16 / bpp;
  if (bw <= 0) { bw = 1; }
  let bx = x / bw; let rx = x % bw;
  let by = y / 8; let ry = y % 8;
  var row_blocks = bufw / bw;
  if (row_blocks <= 0) { row_blocks = 1; }
  return u32((by * row_blocks + bx) * 128 + ry * 16 + rx * bpp);
}
fn WrapC(c0: i32, n: i32) -> i32 {
  if (n <= 0) { return 0; }
  var c = c0 % n;
  if (c < 0) { c += n; }
  return c;
}
fn AtOff(origin: u32, sw: bool, px: i32, py: i32,
         bufw: i32, bytes: i32) -> u32 {
  var off: u32;
  if (sw) { off = SwizzleOff(px, py, bufw, bytes); }
  else { off = u32((py * bufw + px) * bytes); }
  return origin + off;
}

fn SampleTex(u: f32, v: f32, texel: bool) -> u32 {
  let flags = St(S_Flags);
  if ((flags & F_TexValid) == 0u) { return 0xFFFFFFFFu; }
  let space = St(S_TexSpace);
  let origin = St(S_TexOff);
  let tw = i32(St(S_TexW));
  let th = i32(St(S_TexH));
  let bufw = i32(St(S_TexBufW));
  var x: i32; var y: i32;
  if (texel) { x = i32(floor(u)); y = i32(floor(v)); }
  else {
    x = i32(floor(u * f32(tw)));
    y = i32(floor(v * f32(th)));
  }
  if ((flags & F_ClampU) != 0u) { x = max(0, min(tw - 1, x)); }
  else { x = WrapC(x, tw); }
  if ((flags & F_ClampV) != 0u) { y = max(0, min(th - 1, y)); }
  else { y = WrapC(y, th); }
  let fmt = St(S_TexFmt);
  let sw = (flags & F_Swizzle) != 0u;
  if (fmt <= 2u) {
    return Expand16(TexR16(space, AtOff(origin, sw, x, y, bufw, 2)), fmt);
  }
  if (fmt == 3u) {
    return TexWord(space, AtOff(origin, sw, x, y, bufw, 4));
  }
  if (fmt == 4u || fmt == 5u) {
    var idx: u32;
    if (fmt == 4u) {
      var boff: u32;
      if (sw) { boff = SwizzleOff(x / 2, y, max(1, bufw / 2), 1); }
      else { boff = u32(y * bufw + x) / 2u; }
      let byt = TexR8(space, origin + boff);
      if ((x & 1) != 0) { idx = byt >> 4u; } else { idx = byt & 15u; }
    } else {
      idx = TexR8(space, AtOff(origin, sw, x, y, bufw, 1));
    }
    let cf = St(S_ClutFmt);
    let shift = (cf >> 2u) & 31u;
    var mask = (cf >> 8u) & 255u;
    let start = (cf >> 16u) & 255u;
    if (mask == 0u) {
      if (fmt == 4u) { mask = 15u; } else { mask = 255u; }
    }
    if ((flags & F_ClutFix) != 0u) {
      idx = ((idx >> shift) & mask) | (((cf >> 16u) & 0x1Fu) << 4u);
    } else {
      idx = ((idx >> shift) & mask) + start;
    }
    if (idx > 1023u) { idx = 1023u; }
    let ci = St(S_ClutBase) + idx;
    if (ci >= arrayLength(&clut_pool)) { return 0u; }
    return clut_pool[ci];
  }
  return 0xFF808080u;
}

fn ChMul(a: u32, b: u32, s: u32) -> u32 {
  return (((a >> s) & 255u) * ((b >> s) & 255u)) / 255u;
}
fn Modulate(t: u32, c: u32) -> u32 {
  return (ChMul(t, c, 24u) << 24u) | (ChMul(t, c, 16u) << 16u) |
         (ChMul(t, c, 8u) << 8u) | ChMul(t, c, 0u);
}
fn ApplyTexFunc(t: u32, c: u32, func: u32,
                use_alpha: bool, dbl: bool) -> u32 {
  let tr = t & 255u; let tg = (t >> 8u) & 255u;
  let tb = (t >> 16u) & 255u; let ta = t >> 24u;
  let cr = c & 255u; let cg = (c >> 8u) & 255u;
  let cb = (c >> 16u) & 255u; let ca = c >> 24u;
  var r: u32; var g: u32; var b: u32; var a: u32;
  if (func == 1u) {
    if (use_alpha) {
      r = (tr * ta + cr * (255u - ta)) / 255u;
      g = (tg * ta + cg * (255u - ta)) / 255u;
      b = (tb * ta + cb * (255u - ta)) / 255u;
    } else { r = tr; g = tg; b = tb; }
    a = ca;
  } else if (func == 3u) {
    r = tr; g = tg; b = tb;
    if (use_alpha) { a = ta; } else { a = ca; }
  } else if (func == 4u) {
    r = min(255u, tr + cr); g = min(255u, tg + cg);
    b = min(255u, tb + cb);
    if (use_alpha) { a = ta * ca / 255u; } else { a = ca; }
  } else {
    r = tr * cr / 255u; g = tg * cg / 255u; b = tb * cb / 255u;
    if (use_alpha) { a = ta * ca / 255u; } else { a = ca; }
  }
  if (dbl) {
    r = min(255u, r * 2u); g = min(255u, g * 2u);
    b = min(255u, b * 2u);
  }
  return (a << 24u) | (b << 16u) | (g << 8u) | r;
}
fn PackCh(v: f32) -> u32 {
  if (v != v) { return 0u; }
  return u32(clamp(i32(clamp(v + 0.5, -1000000000.0, 1000000000.0)),
                   0, 255));
}
fn PackC(r: f32, g: f32, b: f32, a: f32) -> u32 {
  return (PackCh(a) << 24u) | (PackCh(b) << 16u) |
         (PackCh(g) << 8u) | PackCh(r);
}

fn Factor(mode: i32, is_src: bool, s: vec4<i32>, d: vec4<i32>,
          fix: u32) -> vec4<i32> {
  if (mode == 0) {
    if (is_src) { return d; } return s;
  }
  if (mode == 1) {
    var o = s;
    if (is_src) { o = d; }
    return vec4<i32>(255) - o;
  }
  if (mode == 2) { return vec4<i32>(s.w); }
  if (mode == 3) { return vec4<i32>(255 - s.w); }
  if (mode == 4) { return vec4<i32>(d.w); }
  if (mode == 5) { return vec4<i32>(255 - d.w); }
  if (mode == 6) { return vec4<i32>(min(255, 2 * s.w)); }
  if (mode == 7) { return vec4<i32>(max(0, 255 - 2 * s.w)); }
  if (mode == 8) { return vec4<i32>(min(255, 2 * d.w)); }
  if (mode == 9) { return vec4<i32>(max(0, 255 - 2 * d.w)); }
  return vec4<i32>(i32(fix & 255u), i32((fix >> 8u) & 255u),
                   i32((fix >> 16u) & 255u), 255);
}
fn Equation(eq: i32, s: i32, fs: i32, d: i32, fd: i32) -> i32 {
  var v: i32;
  if (eq == 1) { v = (s * fs - d * fd) / 255; }
  else if (eq == 2) { v = (d * fd - s * fs) / 255; }
  else if (eq == 3) { v = min(s, d); }
  else if (eq == 4) { v = max(s, d); }
  else if (eq == 5) { v = abs(s * fs - d * fd) / 255; }
  else { v = (s * fs + d * fd) / 255; }
  return clamp(v, 0, 255);
}
fn BlendGeneric(src: u32, dst: u32) -> u32 {
  let mode = St(S_BlendMode);
  let s = vec4<i32>(i32(src & 255u), i32((src >> 8u) & 255u),
                    i32((src >> 16u) & 255u), i32(src >> 24u));
  let d = vec4<i32>(i32(dst & 255u), i32((dst >> 8u) & 255u),
                    i32((dst >> 16u) & 255u), i32(dst >> 24u));
  let fs = Factor(i32(mode & 15u), true, s, d, St(S_FixA));
  let fd = Factor(i32((mode >> 4u) & 15u), false, s, d, St(S_FixB));
  let eq = i32((mode >> 8u) & 7u);
  let r = u32(Equation(eq, s.x, fs.x, d.x, fd.x));
  let g = u32(Equation(eq, s.y, fs.y, d.y, fd.y));
  let b = u32(Equation(eq, s.z, fs.z, d.z, fd.z));
  let a = u32(Equation(eq, s.w, fs.w, d.w, fd.w));
  return (a << 24u) | (b << 16u) | (g << 8u) | r;
}

fn Pix(x: i32, y: i32, rgba0: u32) -> bool {
  var rgba = rgba0;
  if (x < i32(St(S_ScX1)) || y < i32(St(S_ScY1)) ||
      x > i32(St(S_ScX2)) || y > i32(St(S_ScY2))) { return false; }
  if (x < 0 || y < 0 || x >= 512 || y >= 512) { return false; }
  let flags = St(S_Flags);
  let fbfmt = St(S_FbFmt);
  var bpp = 2u;
  if (fbfmt == 3u) { bpp = 4u; }
  let stride = St(S_FbStride);
  let a = St(S_FbPtr) + u32(y * i32(stride) + x) * bpp;
  if ((flags & F_AlphaTest) != 0u) {
    let at = St(S_AlphaTest);
    let atfn = at & 7u;
    let rf = (at >> 8u) & 255u;
    var mask = (at >> 16u) & 255u;
    if (mask == 0u) { mask = 255u; }
    let av = (rgba >> 24u) & mask;
    let atref = rf & mask;
    var apass = false;
    if (atfn == 0u) { apass = false; }
    else if (atfn == 1u) { apass = true; }
    else if (atfn == 2u) { apass = av == atref; }
    else if (atfn == 3u) { apass = av != atref; }
    else if (atfn == 4u) { apass = av < atref; }
    else if (atfn == 5u) { apass = av <= atref; }
    else if (atfn == 6u) { apass = av > atref; }
    else { apass = av >= atref; }
    if (!apass) { return false; }
  }
  let blend = (flags & F_Blend) != 0u;
  let gen_blend = (flags & F_GenericBlend) != 0u;
  if (bpp == 4u) {
    if (blend && !gen_blend) {
      let dst = R32(a);
      let sa = rgba >> 24u;
      if (sa == 0u) { return false; }
      if (sa < 255u) {
        let sr = rgba & 255u; let sg = (rgba >> 8u) & 255u;
        let sbb = (rgba >> 16u) & 255u;
        let dr = dst & 255u; let dg = (dst >> 8u) & 255u;
        let db = (dst >> 16u) & 255u; let da = dst >> 24u;
        let r = (sr * sa + dr * (255u - sa)) / 255u;
        let g = (sg * sa + dg * (255u - sa)) / 255u;
        let b = (sbb * sa + db * (255u - sa)) / 255u;
        let A = sa + da * (255u - sa) / 255u;
        rgba = (A << 24u) | (b << 16u) | (g << 8u) | r;
      }
    } else if (gen_blend) {
      rgba = BlendGeneric(rgba, R32(a));
    }
    if (cur_sten >= 0) {
      rgba = (rgba & 0x00FFFFFFu) | (u32(cur_sten) << 24u);
    }
    let pmask = (St(S_MaskColor) & 0xFFFFFFu) |
                ((St(S_MaskAlpha) & 255u) << 24u);
    if (pmask != 0u) { rgba = (R32(a) & pmask) | (rgba & ~pmask); }
    W32(a, rgba);
    return true;
  }
  if (gen_blend) { rgba = BlendGeneric(rgba, Expand16(R16(a), fbfmt)); }
  let pmask2 = (St(S_MaskColor) & 0xFFFFFFu) |
               ((St(S_MaskAlpha) & 255u) << 24u);
  if (pmask2 != 0u) {
    rgba = (Expand16(R16(a), fbfmt) & pmask2) | (rgba & ~pmask2);
  }
  let r2 = rgba & 255u; let g2 = (rgba >> 8u) & 255u;
  let b2 = (rgba >> 16u) & 255u; let A2 = rgba >> 24u;
  var c: u32;
  if (fbfmt == 1u) {
    c = (r2 >> 3u) | ((g2 >> 3u) << 5u) | ((b2 >> 3u) << 10u);
    if (A2 >= 128u) { c = c | 0x8000u; }
  } else if (fbfmt == 2u) {
    c = (r2 >> 4u) | ((g2 >> 4u) << 4u) | ((b2 >> 4u) << 8u) |
        ((A2 >> 4u) << 12u);
  } else {
    c = (r2 >> 3u) | ((g2 >> 2u) << 5u) | ((b2 >> 3u) << 11u);
  }
  W16(a, c);
  return true;
}

fn HasZ() -> bool { return St(S_ZbPtr) != 0xFFFFFFFFu; }
fn CmpFunc(f: u32, a: u32, b: u32) -> bool {
  if (f == 0u) { return false; }
  if (f == 1u) { return true; }
  if (f == 2u) { return a == b; }
  if (f == 3u) { return a != b; }
  if (f == 4u) { return a < b; }
  if (f == 5u) { return a <= b; }
  if (f == 6u) { return a > b; }
  return a >= b;
}
fn DepthPass(x: i32, y: i32, z: f32) -> bool {
  if ((St(S_Flags) & F_ZTest) == 0u || !HasZ()) { return true; }
  let cur = R16(St(S_ZbPtr) +
                u32(y * i32(St(S_ZbStride)) + x) * 2u);
  return CmpFunc(St(S_ZFunc), u32(z), cur);
}
fn DepthWrite(x: i32, y: i32, z: f32) {
  if (!HasZ() || (St(S_Flags) & F_ZWrite) == 0u) { return; }
  W16(St(S_ZbPtr) + u32(y * i32(St(S_ZbStride)) + x) * 2u, u32(z));
}
fn ClearDepth(x: i32, y: i32, z: u32) {
  if (!HasZ() || x < 0 || y < 0 || x >= 512 || y >= 512) { return; }
  W16(St(S_ZbPtr) + u32(y * i32(St(S_ZbStride)) + x) * 2u,
      z & 0xFFFFu);
}
fn StOp(op: u32, cur: u32, rf: u32) -> u32 {
  if (op == 1u) { return 0u; }
  if (op == 2u) { return rf; }
  if (op == 3u) { return (~cur) & 255u; }
  if (op == 4u) {
    if (cur < 255u) { return cur + 1u; }
    return 255u;
  }
  if (op == 5u) {
    if (cur > 0u) { return cur - 1u; }
    return 0u;
  }
  return cur;
}
struct StencilResult { ok: bool, sout: i32 };
fn StencilDepth(x: i32, y: i32, z: f32) -> StencilResult {
  let zpass = DepthPass(x, y, z);
  if ((St(S_Flags) & F_Stencil) == 0u || St(S_FbFmt) != 3u) {
    return StencilResult(zpass, -1);
  }
  let stride = St(S_FbStride);
  let addr = St(S_FbPtr) + u32(y * i32(stride) + x) * 4u;
  let dst = R32(addr);
  let sten = dst >> 24u;
  let stt = St(S_StencilTest);
  let so = St(S_StencilOp);
  let mask = (stt >> 16u) & 255u;
  let rf = (stt >> 8u) & 255u;
  let sp = CmpFunc(stt & 7u, rf & mask, sten & mask);
  var op: u32;
  if (!sp) { op = so & 7u; }
  else if (!zpass) { op = (so >> 8u) & 7u; }
  else { op = (so >> 16u) & 7u; }
  let ns = StOp(op, sten, rf);
  if (!sp || !zpass) {
    let ma = St(S_MaskAlpha) & 255u;
    let na = (sten & ma) | (ns & ~ma);
    W32(addr, (dst & 0x00FFFFFFu) | (na << 24u));
    return StencilResult(false, -1);
  }
  return StencilResult(true, i32(ns));
}

fn SpritePixel(x: i32, y: i32) {
  let flags = St(S_Flags);
  let ox0 = Pf(6u); let oy0 = Pf(7u);
  let ox1 = Pf(8u); let oy1 = Pf(9u);
  let u0 = Pf(10u); let v0 = Pf(11u);
  let u1 = Pf(12u); let v1 = Pf(13u);
  let z = Pf(14u);
  let rgba = Pw(15u);
  let texel = ((Pw(0u) >> 8u) & 2u) != 0u;
  if ((flags & F_Clear) != 0u) {
    let cm = St(S_ClearMode);
    var cc = (cm & 0x300u) != 0u;
    let cd = (cm & 0x400u) != 0u;
    if (!cc && !cd) { cc = true; }
    if (cc) { _ = Pix(x, y, rgba); }
    if (cd) { ClearDepth(x, y, u32(z)); }
    return;
  }
  var col = rgba;
  if ((flags & F_Tex) != 0u) {
    var fx = 0.0; var fy = 0.0;
    if (ox1 != ox0) { fx = (f32(x) + 0.5 - ox0) / (ox1 - ox0); }
    if (oy1 != oy0) { fy = (f32(y) + 0.5 - oy0) / (oy1 - oy0); }
    let uu = u0 + (u1 - u0) * fx;
    let vv = v0 + (v1 - v0) * fy;
    let t = SampleTex(uu, vv, texel);
    let tf = St(S_TexFunc) & 7u;
    if (tf == 3u || tf == 1u) { col = t; }
    else { col = Modulate(t, rgba); }
  }
  _ = Pix(x, y, col);
}

fn TrianglePixel(x: i32, y: i32) {
  let flags = St(S_Flags);
  let through = ((Pw(0u) >> 8u) & 1u) != 0u;
  let texel = ((Pw(0u) >> 8u) & 2u) != 0u;
  let ax = Pf(6u); let ay = Pf(7u);
  let az = Pf(8u); let aiw = Pf(9u);
  let bx = Pf(16u); let by = Pf(17u);
  let bz = Pf(18u); let biw = Pf(19u);
  let cx = Pf(26u); let cy = Pf(27u);
  let cz = Pf(28u); let ciw = Pf(29u);
  let area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
  let px = f32(x) + 0.5; let py = f32(y) + 0.5;
  var w0: f32; var w1: f32;
  if (through) {
    w0 = ((bx - px) * (cy - py) - (cx - px) * (by - py)) / area;
    w1 = ((cx - px) * (ay - py) - (ax - px) * (cy - py)) / area;
  } else {
    let inva = 1.0 / area;
    w0 = ((bx - px) * (cy - py) - (cx - px) * (by - py)) * inva;
    w1 = ((cx - px) * (ay - py) - (ax - px) * (cy - py)) * inva;
  }
  let w2 = 1.0 - w0 - w1;
  if (w0 < 0.0 || w1 < 0.0 || w2 < 0.0) { return; }
  let tf = St(S_TexFunc);
  if (through) {
    let rgba = u32(Pf(10u)) | (u32(Pf(11u)) << 8u) |
               (u32(Pf(12u)) << 16u) | (u32(Pf(13u)) << 24u);
    var col = rgba;
    if ((flags & F_Tex) != 0u) {
      let u = Pf(14u) * w0 + Pf(24u) * w1 + Pf(34u) * w2;
      let v = Pf(15u) * w0 + Pf(25u) * w1 + Pf(35u) * w2;
      let t = SampleTex(u, v, texel);
      if ((tf & 7u) == 3u) { col = t; }
      else { col = Modulate(t, rgba); }
    }
    _ = Pix(x, y, col);
    return;
  }
  var z = az * w0 + bz * w1 + cz * w2;
  if (z < 0.0) {
    if ((flags & F_DepthClip) != 0u) { return; }
    z = 0.0;
  } else if (z > 65535.0) {
    if ((flags & F_DepthClip) != 0u) { return; }
    z = 65535.0;
  }
  let sd = StencilDepth(x, y, z);
  if (!sd.ok) { return; }
  let iw = aiw * w0 + biw * w1 + ciw * w2;
  var k0 = w0 * aiw; var k1 = w1 * biw; var k2 = w2 * ciw;
  var ks = 0.0;
  if (iw != 0.0) { ks = 1.0 / iw; }
  k0 = k0 * ks; k1 = k1 * ks; k2 = k2 * ks;
  let r = Pf(10u) * k0 + Pf(20u) * k1 + Pf(30u) * k2;
  let g = Pf(11u) * k0 + Pf(21u) * k1 + Pf(31u) * k2;
  let bl = Pf(12u) * k0 + Pf(22u) * k1 + Pf(32u) * k2;
  let al = Pf(13u) * k0 + Pf(23u) * k1 + Pf(33u) * k2;
  var c = PackC(r, g, bl, al);
  if ((flags & F_Tex) != 0u) {
    let u = Pf(14u) * k0 + Pf(24u) * k1 + Pf(34u) * k2;
    let v = Pf(15u) * k0 + Pf(25u) * k1 + Pf(35u) * k2;
    let t = SampleTex(u, v, false);
    c = ApplyTexFunc(t, c, tf & 7u, (flags & F_TexAlpha) != 0u,
                     (flags & F_TexDouble) != 0u);
  }
  cur_sten = sd.sout;
  let wrote = Pix(x, y, c);
  cur_sten = -1;
  if (wrote) { DepthWrite(x, y, z); }
}

@compute @workgroup_size(16, 16)
fn main(@builtin(workgroup_id) wg: vec3<u32>,
        @builtin(local_invocation_id) lid: vec3<u32>,
        @builtin(local_invocation_index) lidx: u32,
        @builtin(global_invocation_id) gid: vec3<u32>) {
  let co = frame.cmd_ofs;
  if (frame.mode == 0u) {
    let tile = wg.x;
    let ts = framebuf[co +  7u];
    let tl = framebuf[co +  8u];
    let s0 = framebuf[frame.tile_start_ofs + ts + tile];
    let s1 = framebuf[frame.tile_start_ofs + ts + tile + 1u];
    let x = i32((tile % TILES_X) * 16u + lid.x);
    let y = i32((tile / TILES_X) * 16u + lid.y);
    cur_sten = -1;
    for (var i = s0; i < s1; i = i + 1u) {
      let pi = framebuf[frame.tile_list_ofs + tl + i];
      pb = pi * PRIM_STRIDE;
      sb = Pw(1u) * STATE_STRIDE;
      let bx0 = i32(Pw(2u));
      let by0 = i32(Pw(3u));
      let bx1 = i32(Pw(4u));
      let by1 = i32(Pw(5u));
      if (x < bx0 || x >= bx1 || y < by0 || y >= by1) { continue; }
      if ((Pw(0u) & 255u) == 0u) { SpritePixel(x, y); }
      else { TrianglePixel(x, y); }
    }
  } else if (frame.mode == 1u) {
    let src_space = framebuf[co +  1u];
    let src_off = framebuf[co +  2u];
    let src_w = framebuf[co +  3u];
    let dst_off = framebuf[co +  4u];
    let dst_w = framebuf[co +  5u];
    let sx = framebuf[co +  6u]; let sy = framebuf[co +  7u];
    let dx = framebuf[co +  8u]; let dy = framebuf[co +  9u];
    let w = framebuf[co +  10u]; let h = framebuf[co +  11u];
    let bpp = framebuf[co +  12u];
    if (gid.x >= w || gid.y >= h) { return; }
    let s = src_off + ((sy + gid.y) * src_w + sx + gid.x) * bpp;
    let d = dst_off + ((dy + gid.y) * dst_w + dx + gid.x) * bpp;
    for (var i = 0u; i < bpp; i = i + 1u) {
      let a = s + i;
      var word: u32;
      if (src_space == 0u) { word = R32(a); }
      else {
        let wi = frame.xfer_ofs + (a >> 2u);
        if (wi < arrayLength(&framebuf)) { word = framebuf[wi]; }
      }
      StoreByte(d + i, (word >> ((a & 3u) * 8u)) & 0xFFu);
    }
  } else if (frame.mode == 3u) {
    let dst_off = framebuf[co +  1u];
    let bytes = framebuf[co +  2u];
    let data_ofs = framebuf[co +  3u];
    let idx = wg.x * 256u + lidx;
    if (idx >= bytes) { return; }
    let a = data_ofs * 4u + idx;
    var word = 0u;
    let wi = frame.xfer_ofs + (a >> 2u);
    if (wi < arrayLength(&framebuf)) { word = framebuf[wi]; }
    StoreByte(dst_off + idx, (word >> ((a & 3u) * 8u)) & 0xFFu);
  } else {
    if (gid.x >= frame.out_w || gid.y >= frame.out_h) { return; }
    var cc = 0u;
    if (frame.disp_addr != 0xFFFFFFFFu) {
      var stride = frame.disp_stride;
      if (stride == 0u) { stride = 512u; }
      var bpp = 2u;
      if (frame.disp_fmt == 3u) { bpp = 4u; }
      let a = frame.disp_addr + (gid.y * stride + gid.x) * bpp;
      if (bpp == 4u) {
        cc = R32(a);
      } else {
        let p = R16(a);
        if (frame.disp_fmt == 1u) {
          let r = (p & 31u) * 255u / 31u;
          let g = ((p >> 5u) & 31u) * 255u / 31u;
          let b = ((p >> 10u) & 31u) * 255u / 31u;
          cc = (b << 16u) | (g << 8u) | r;
        } else if (frame.disp_fmt == 2u) {
          let r = (p & 15u) * 17u;
          let g = ((p >> 4u) & 15u) * 17u;
          let b = ((p >> 8u) & 15u) * 17u;
          cc = (b << 16u) | (g << 8u) | r;
        } else {
          let r = (p & 31u) * 255u / 31u;
          let g = ((p >> 5u) & 63u) * 255u / 63u;
          let b = ((p >> 11u) & 31u) * 255u / 31u;
          cc = (b << 16u) | (g << 8u) | r;
        }
      }
    }
    scanout[gid.y * frame.out_w + gid.x] =
      0xFF000000u | (cc & 0x00FFFFFFu);
  }
}
`;

  function PspRaster(device, context, format, opts) {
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
    this.appliedSeq = 0; // último seq de quadros aplicado
    this.appliedGen = 0;
    this.lastDisp = null;
    this.skippedOps = 0;
    this.syncDownloads = 0;
    this.outTexture = null; this.outW = 0; this.outH = 0;
    this._init();
  }

  /* Cria sobre device/contexto existentes (apresentador
   * WebGPU do app) ou standalone (prova headless). opts:
   * {device, context, format, canvas, gpu, presentWgsl,
   * viewportRect} — presentWgsl/viewportRect vêm do
   * gpu-raster.js (escala nearest + blit compartilhados). */
  PspRaster.create = async function (opts) {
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
    var pr = new PspRaster(device, context, format, opts);
    await pr._checkShaders();
    return pr;
  };

  PspRaster.prototype._shader = function (code, label) {
    var mod = this.device.createShaderModule(
      { code: code, label: label });
    this._modules.push(mod);
    return mod;
  };

  PspRaster.prototype._init = function () {
    var d = this.device;
    this._modules = [];
    var self = this;
    if (d.lost && d.lost.then)
      d.lost.then(function () { self.lost = true; });

    function storage(size, extra) {
      return d.createBuffer({
        size: size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST |
               (extra || 0)
      });
    }
    /* Persistentes: pool/CLUT dedupados pelo gravador e a
     * VRAM do GE. Upload parcial via writeBuffer (fila
     * ordenada: seguro mesmo com trabalho anterior em voo,
     * sem o cycling que apagava segmentos no SDL nativo). */
    this.poolBuffer = storage(POOL_WORDS * 4);
    this.clutBuffer = storage(CLUT_ENTRIES * 4);
    this.vramBuffer = storage(VRAM_BYTES, GPUBufferUsage.COPY_SRC);
    this.fbBuffer = d.createBuffer({
      size: WIDTH * HEIGHT * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    /* Slices do quadro (cmd/prims/states/tiles/xfer) num
     * buffer só concatenado (offsets no uniform; limite de 8
     * storage buffers/estágio do WebGPU). Cap cresce
     * dobrando, como o ensureRo nativo. */
    this.roNames = ['cmd', 'prims', 'states', 'tileStart',
                    'tileList', 'xfer'];
    this.frameCap = 256 * 1024;
    this.frameBuffer = storage(this.frameCap);
    this.opUniform = d.createBuffer({
      size: OP_SLOTS * 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.downloadBuffer = d.createBuffer({
      size: VRAM_BYTES,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });

    var mod = this._shader(RASTER_WGSL, 'psp-ge-raster');
    var ro = { visibility: GPUShaderStage.COMPUTE,
               buffer: { type: 'read-only-storage' } };
    var rw = { visibility: GPUShaderStage.COMPUTE,
               buffer: { type: 'storage' } };
    var entries = [
      Object.assign({ binding: 0 }, ro),
      Object.assign({ binding: 1 }, ro),
      Object.assign({ binding: 2 }, ro),
      Object.assign({ binding: 3 }, rw),
      Object.assign({ binding: 4 }, rw),
      { binding: 5, visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true } }
    ];
    this.rasterLayout = d.createBindGroupLayout({ entries: entries });
    this.rasterPipeline = d.createComputePipeline({
      layout: d.createPipelineLayout(
        { bindGroupLayouts: [this.rasterLayout] }),
      compute: { module: mod, entryPoint: 'main' }
    });
    this._bindGroup();

    if (this.context && this.format && this.presentWgsl) {
      var presMod = this._shader(this.presentWgsl,
        'psp-raster-present');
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

  PspRaster.prototype._bindGroup = function () {
    this.rasterBindGroup = this.device.createBindGroup({
      layout: this.rasterLayout,
      entries: [
        { binding: 0, resource: { buffer: this.poolBuffer } },
        { binding: 1, resource: { buffer: this.clutBuffer } },
        { binding: 2, resource: { buffer: this.frameBuffer } },
        { binding: 3, resource: { buffer: this.vramBuffer } },
        { binding: 4, resource: { buffer: this.fbBuffer } },
        { binding: 5,
          resource: { buffer: this.opUniform, size: 64 } }
      ]
    });
  };

  PspRaster.prototype._checkShaders = async function () {
    for (var i = 0; i < this._modules.length; i++) {
      var mod = this._modules[i];
      if (!mod.getCompilationInfo) continue;
      var info = await mod.getCompilationInfo();
      var errors = info.messages.filter(
        function (m) { return m.type === 'error'; });
      if (errors.length)
        throw new Error('shader WGSL do raster PSP não compilou: ' +
          errors[0].message);
    }
  };

  /* Jogo novo/device novo: scanout anterior não vale mais.
   * appliedSeq NÃO zera (seq é monotônica da sessão; o ack
   * do worker depende dela). Pool/CLUT/VRAM residentes só
   * valem com o mesmo device — instância nova nasce vazia e
   * o core re-sobe tudo (resync + dedupe invalidado). */
  PspRaster.prototype.invalidate = function () {
    this.lastDisp = null;
    this.appliedGen = 0;
  };

  PspRaster.prototype._ensureFrame = function (bytes) {
    if (bytes <= this.frameCap) return;
    while (this.frameCap < bytes) this.frameCap *= 2;
    this.frameBuffer.destroy();
    this.frameBuffer = this.device.createBuffer({
      size: this.frameCap,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this._bindGroup();
  };

  /* Segmentos dedupados [dest_palavra, contagem, src_palavra]
   * p/ o pool/CLUT persistente. Fora dos tetos: pula e conta
   * (quadro malformado não estoura a fila). */
  PspRaster.prototype._uploadSegments = function (dst, dstWords,
      up, data) {
    var bytes = 0, skipped = 0;
    for (var i = 0; i + 2 < up.length; i += 3) {
      var dstW = up[i] >>> 0, n = up[i + 1] >>> 0,
          src = up[i + 2] >>> 0;
      if (!n) continue;
      if (dstW + n > dstWords || src + n > data.length) {
        skipped++;
        continue;
      }
      this.device.queue.writeBuffer(dst, dstW * 4,
        data.subarray(src, src + n));
      bytes += n * 4;
    }
    return { bytes: bytes, skipped: skipped };
  };

  /* Aplica um quadro gravado (seq novo) e, se scanout,
   * converte o display p/ o fb. Retorna {renderMs,
   * renderKind, submitMs, uploadBytes, applied, skippedOps}
   * — renderMs é timestamp GPU amostrado (EMA) quando há,
   * senão submit CPU, nomeado em renderKind. */
  PspRaster.prototype._apply = function (frame, scanout) {
    if (this.lost) throw new Error('dispositivo WebGPU perdido');
    var d = this.device;
    var t0 = performance.now();
    var uploadBytes = 0, applied = false, skipped = 0;
    var useQuery = !!(this.querySet && !this.queryBusy);
    var queryBegun = false, queryEnded = false;
    if (frame.seq > this.appliedSeq) {
      var names = this.roNames;
      var offsets = {};
      var totalWords = 0;
      for (var i = 0; i < names.length; i++) {
        offsets[names[i]] = totalWords;
        totalWords += (frame[names[i]] || new Uint32Array(0)).length;
      }
      this._ensureFrame(Math.max(16, totalWords * 4));
      for (var i2 = 0; i2 < names.length; i2++) {
        var words = frame[names[i2]] || new Uint32Array(0);
        if (words.byteLength) {
          d.queue.writeBuffer(this.frameBuffer,
            offsets[names[i2]] * 4, words);
          uploadBytes += words.byteLength;
        }
      }
      var tex = this._uploadSegments(this.poolBuffer, POOL_WORDS,
        frame.texUp || new Uint32Array(0),
        frame.texData || new Uint32Array(0));
      var clut = this._uploadSegments(this.clutBuffer,
        CLUT_ENTRIES, frame.clutUp || new Uint32Array(0),
        frame.clutData || new Uint32Array(0));
      uploadBytes += tex.bytes + clut.bytes;
      skipped += tex.skipped + clut.skipped;

      var parsed = parseOps(frame.cmd || new Uint32Array(0));
      skipped += parsed.skipped;
      var ops = parsed.ops;
      /* Operações em passes sequenciais na ordem gravada
       * (hazard batch/transfer/upload), uniform com offset
       * dinâmico por operação; > OP_SLOTS quebra em submits
       * (ordem preservada entre submits da fila). */
      for (var chunkStart = 0; chunkStart < ops.length;
           chunkStart += OP_SLOTS) {
        var chunk = Math.min(OP_SLOTS, ops.length - chunkStart);
        var uniforms = new Uint32Array(chunk * 64); // 256 B/slot
        for (var j = 0; j < chunk; j++) {
          var op = ops[chunkStart + j];
          uniforms[j * 64] = offsets.cmd + op.ofs;
          uniforms[j * 64 + 1] = op.mode;
          uniforms[j * 64 + 5] = WIDTH;
          uniforms[j * 64 + 6] = HEIGHT;
          uniforms[j * 64 + 7] = offsets.prims;
          uniforms[j * 64 + 8] = offsets.states;
          uniforms[j * 64 + 9] = offsets.tileStart;
          uniforms[j * 64 + 10] = offsets.tileList;
          uniforms[j * 64 + 11] = offsets.xfer;
        }
        d.queue.writeBuffer(this.opUniform, 0, uniforms);
        var enc = d.createCommandEncoder();
        for (var k2 = 0; k2 < chunk; k2++) {
          var o = ops[chunkStart + k2];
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
          pass.setBindGroup(0, this.rasterBindGroup, [k2 * 256]);
          pass.dispatchWorkgroups(o.gx, o.gy);
          pass.end();
        }
        d.queue.submit([enc.finish()]);
      }
      this.appliedSeq = frame.seq;
      this.appliedGen = frame.gen || this.appliedGen;
      this.skippedOps += skipped;
      applied = true;
    }
    if (scanout) {
      var disp = frame.disp || this.lastDisp ||
        { addr: 0xFFFFFFFF, stride: 512, fmt: 3 };
      var uniforms2 = new Uint32Array(64);
      uniforms2[1] = 2; // mode scanout
      uniforms2[2] = disp.addr >>> 0;
      uniforms2[3] = disp.stride >>> 0;
      uniforms2[4] = disp.fmt >>> 0;
      uniforms2[5] = WIDTH;
      uniforms2[6] = HEIGHT;
      d.queue.writeBuffer(this.opUniform, 0, uniforms2);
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
      spass.setPipeline(this.rasterPipeline);
      spass.setBindGroup(0, this.rasterBindGroup, [0]);
      spass.dispatchWorkgroups(Math.ceil(WIDTH / 16),
                               Math.ceil(HEIGHT / 16));
      spass.end();
      d.queue.submit([senc.finish()]);
      this.lastDisp = disp;
    }
    if (useQuery && queryBegun)
      this._resolveQuery(!queryEnded);
    var submitMs = performance.now() - t0;
    return {
      renderMs: this.gpuMs > 0 ? this.gpuMs : submitMs,
      renderKind: (this.gpuMs > 0 ? 'GPU timestamp' : 'submit CPU') +
        ' PSP GE (primitivas+scanout)',
      submitMs: submitMs,
      uploadBytes: uploadBytes,
      applied: applied,
      skippedOps: skipped
    };
  };

  PspRaster.prototype._resolveQuery = function (needEnd) {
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

  PspRaster.prototype._ensureOutTexture = function (w, h) {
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
   * scanout, se scanoutLast). Present, readback e o sync de
   * desligar o F9 (aplicar sem apresentar). */
  PspRaster.prototype.applyQueue = function (frames, scanoutLast) {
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

  /* Aplica a fila e apresenta no canvas WebGPU sem readback.
   * frames vazio = repinta o último scanout (pausado/troca
   * de eixo). Retorna tempos nomeados. */
  PspRaster.prototype.presentQueue = function (frames, opts) {
    if (!this.context || !this.scalePipeline)
      throw new Error('PspRaster sem canvas/contexto');
    opts = opts || {};
    var dstW = Math.max(1, opts.dstW | 0);
    var dstH = Math.max(1, opts.dstH | 0);
    var applied = this.applyQueue(frames, true);
    var renderMs = applied.renderMs;
    var renderKind = applied.renderKind;
    if (!applied.last) {
      if (!this.lastDisp)
        throw new Error('PspRaster: nenhum quadro p/ repintar');
      var rr = this._apply(
        { seq: this.appliedSeq, disp: this.lastDisp }, true);
      renderMs = rr.renderMs;
      renderKind = rr.renderKind;
    }
    var t0 = performance.now();
    var rect = opts.rect || this.viewportRect(
      WIDTH, HEIGHT, dstW, dstH, !!opts.stretch);
    if (this.context.canvas &&
        (this.context.canvas.width !== dstW ||
         this.context.canvas.height !== dstH)) {
      this.context.canvas.width = dstW;
      this.context.canvas.height = dstH;
    }
    this._ensureOutTexture(dstW, dstH);
    this.device.queue.writeBuffer(this.presentUniform, 0,
      new Uint32Array([WIDTH, HEIGHT, dstW, dstH,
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
      uploadBytes: applied.uploadBytes,
      width: WIDTH, height: HEIGHT
    };
  };

  /* Raster apresentando fora do WebGPU: aplica a fila,
   * scanout e lê o fb de volta (custo declarado à parte). */
  PspRaster.prototype.rasterizeQueueToCpu = async function (frames) {
    var applied = this.applyQueue(frames, true);
    if (!applied.last) throw new Error('PspRaster: fila vazia');
    var t0 = performance.now();
    var fb32 = await this.readbackFb();
    return {
      fb: new Uint8Array(fb32.buffer, fb32.byteOffset,
                         fb32.byteLength),
      width: WIDTH, height: HEIGHT,
      renderMs: applied.renderMs, renderKind: applied.renderKind,
      readbackMs: performance.now() - t0,
      uploadBytes: applied.uploadBytes
    };
  };

  /* Só p/ prova/readback: fb do último scanout (u32 RGBA). */
  PspRaster.prototype.readbackFb = async function () {
    var bytes = WIDTH * HEIGHT * 4;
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

  /* Download da VRAM persistente (desligar o F9): 2 MiB
   * crus p/ escrever no core. Serializar chamadas (buffer
   * de download é um só). */
  PspRaster.prototype.downloadVram = async function () {
    if (this.lost) throw new Error('dispositivo WebGPU perdido');
    var enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.vramBuffer, 0,
                           this.downloadBuffer, 0, VRAM_BYTES);
    this.device.queue.submit([enc.finish()]);
    await this.downloadBuffer.mapAsync(GPUMapMode.READ);
    var out = new Uint8Array(
      this.downloadBuffer.getMappedRange()).slice();
    this.downloadBuffer.unmap();
    this.syncDownloads++;
    return out;
  };

  PspRaster.prototype.destroy = function () {
    var bufs = [this.poolBuffer, this.clutBuffer, this.vramBuffer,
      this.fbBuffer, this.frameBuffer, this.opUniform,
      this.downloadBuffer, this.presentUniform, this.queryBuffer,
      this.queryReadBuffer];
    for (var j = 0; j < bufs.length; j++)
      if (bufs[j]) bufs[j].destroy();
    if (this.outTexture) this.outTexture.destroy();
    if (this.querySet) this.querySet.destroy();
  };

  var api = {
    KIND_PSP: KIND_PSP,
    WIDTH: WIDTH, HEIGHT: HEIGHT, VRAM_BYTES: VRAM_BYTES,
    POOL_WORDS: POOL_WORDS, CLUT_ENTRIES: CLUT_ENTRIES,
    parseMisc: parseMisc,
    parseOps: parseOps,
    readStateFromWasm: readStateFromWasm,
    RASTER_WGSL: RASTER_WGSL,
    PspRaster: PspRaster
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.PspRaster = api;
})(typeof self !== 'undefined' ? self : this);
