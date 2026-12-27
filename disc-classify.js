/* Emuladores Zig — classificação de disco por CONTEÚDO (web).
 *
 * .iso é ambíguo (PS1/Saturn/PS2/PSP): extensão e pasta NÃO
 * decidem. ISO de PSP se reconhece pelo ISO9660: PVD (setor 16,
 * "CD001") com PSP_GAME ou UMD_DATA.BIN na raiz — mesma regra do
 * core (src/systems/psp/iso.zig isPspIso), espelhada aqui p/ a
 * casca classificar ANTES de abrir (arquivo local do explorador
 * e catálogo do servidor mal classificado como ps1). CSO/PBP só
 * pelo magic (CISO / \0PBP), nunca só pela extensão; ELF/PRX
 * pelo magic ELF + extensão (ELF de outro sistema não é PSP).
 *
 * Lógica pura: navegador (global DiscClassify, script clássico
 * antes do app.js) e Node (module.exports) p/ os testes.
 */
(function (global) {
  'use strict';

  var SECTOR = 2048;
  var PVD_OFFSET = 16 * SECTOR;
  var MAX_ROOT_BYTES = 1024 * 1024;

  function asBytes(v) {
    if (!v) return null;
    if (v instanceof Uint8Array) return v;
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (ArrayBuffer.isView(v))
      return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    return null;
  }

  function u32le(b, off) {
    return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) |
      (b[off + 3] << 24)) >>> 0;
  }

  /* PVD ISO9660 (setor de 2048 bytes) -> {offset,length} da raiz
     ou null se não é PVD válido. */
  function pvdRootRange(pvdIn) {
    var pvd = asBytes(pvdIn);
    if (!pvd || pvd.length < SECTOR) return null;
    if (pvd[1] !== 0x43 || pvd[2] !== 0x44 || pvd[3] !== 0x30 ||
        pvd[4] !== 0x30 || pvd[5] !== 0x31) return null; // CD001
    var rootExt = u32le(pvd, 156 + 2);
    var rootSize = u32le(pvd, 156 + 10);
    if (!rootExt || !rootSize || rootSize > MAX_ROOT_BYTES)
      return null;
    return { offset: rootExt * SECTOR, length: rootSize };
  }

  /* Diretório raiz ISO9660 tem PSP_GAME ou UMD_DATA.BIN? */
  function rootHasPsp(rootIn) {
    var d = asBytes(rootIn);
    if (!d) return false;
    var i = 0;
    while (i < d.length) {
      var ln = d[i];
      if (ln === 0) {
        i = (i + SECTOR) & ~(SECTOR - 1);
        continue;
      }
      if (i + 33 > d.length) break;
      var nlen = d[i + 32];
      if (nlen && i + 33 + nlen <= d.length) {
        var name = '';
        for (var k = 0; k < nlen; k++) {
          var c = d[i + 33 + k];
          if (c === 0x3b) break; // ';' versão
          name += String.fromCharCode(c).toUpperCase();
        }
        if (name === 'PSP_GAME' || name === 'UMD_DATA.BIN')
          return true;
      }
      i += ln;
    }
    return false;
  }

  /* Imagem inteira em memória é ISO de PSP? (PVD + raiz) */
  function isPspIso(bytesIn) {
    var b = asBytes(bytesIn);
    if (!b || b.length < 17 * SECTOR) return false;
    var root = pvdRootRange(b.subarray(PVD_OFFSET, PVD_OFFSET + SECTOR));
    if (!root || root.offset + root.length > b.length) return false;
    return rootHasPsp(b.subarray(root.offset, root.offset + root.length));
  }

  /* Magic inequívoco de PSP (CSO/PBP) ou ELF/PRX. Extensão
     sozinha (.cso/.pbp renomeado) NÃO classifica. */
  function isPspMagic(bytesIn, name) {
    var b = asBytes(bytesIn);
    if (!b || b.length < 4) return false;
    if (b[0] === 0 && b[1] === 0x50 && b[2] === 0x42 && b[3] === 0x50)
      return true; // \0PBP
    if (b[0] === 0x43 && b[1] === 0x49 && b[2] === 0x53 && b[3] === 0x4f)
      return true; // CISO
    if (b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) {
      var n = String(name || '').toLowerCase();
      return n.endsWith('.elf') || n.endsWith('.prx');
    }
    return false;
  }

  function isPspImage(bytes, name) {
    return isPspMagic(bytes, name) || isPspIso(bytes);
  }

  /* Sonda por intervalos (servidor Range / arquivo): lê só o
     magic (4 B), o PVD (2 KiB) e a raiz (<=1 MiB, na prática
     2 KiB). readRange(offset,len) -> Promise<Uint8Array>.
     Erro de leitura propaga (quem chama declara em pt-BR). */
  async function probePspImage(readRange, name) {
    var head = asBytes(await readRange(0, 4));
    if (head && isPspMagic(head, name)) return true;
    var pvd = asBytes(await readRange(PVD_OFFSET, SECTOR));
    var root = pvdRootRange(pvd);
    if (!root) return false;
    var rootBytes = asBytes(await readRange(root.offset, root.length));
    return rootHasPsp(rootBytes);
  }

  /* Disco de GameCube pelo conteudo: magic 0xC2339F3D em 0x1C
     (big-endian). Disco de Wii (0x5D1C9EA3 em 0x18) nao e GC. */
  function isGameCubeDisc(bytesIn) {
    var b = asBytes(bytesIn);
    if (!b || b.length < 0x20) return false;
    var wii = ((b[0x18] << 24) | (b[0x19] << 16) | (b[0x1A] << 8) | b[0x1B]) >>> 0;
    if (wii === 0x5D1C9EA3) return false;
    var magic = ((b[0x1C] << 24) | (b[0x1D] << 16) | (b[0x1E] << 8) | b[0x1F]) >>> 0;
    return magic === 0xC2339F3D;
  }
  function isWiiDisc(bytesIn) {
    var b = asBytes(bytesIn);
    if (!b || b.length < 0x20) return false;
    return (((b[0x18] << 24) | (b[0x19] << 16) | (b[0x1A] << 8) | b[0x1B]) >>> 0) === 0x5D1C9EA3;
  }
  async function probeGameCubeDisc(readRange) {
    var head = asBytes(await readRange(0, 0x20));
    return isGameCubeDisc(head);
  }

  var api = {
    SECTOR: SECTOR,
    PVD_OFFSET: PVD_OFFSET,
    MAX_ROOT_BYTES: MAX_ROOT_BYTES,
    pvdRootRange: pvdRootRange,
    rootHasPsp: rootHasPsp,
    isPspIso: isPspIso,
    isPspMagic: isPspMagic,
    isPspImage: isPspImage,
    probePspImage: probePspImage,
    isGameCubeDisc: isGameCubeDisc,
    isWiiDisc: isWiiDisc,
    probeGameCubeDisc: probeGameCubeDisc
  };
  if (typeof module !== 'undefined' && module.exports)
    module.exports = api;
  global.DiscClassify = api;
})(typeof window !== 'undefined' ? window : globalThis);
