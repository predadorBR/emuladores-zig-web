/* Emuladores Zig — compatibilidade web (Safari antigo / iPhone 7 Plus).
 *
 * O iPhone 7 Plus para no iOS 15: sem WebGPU, sem SIMD wasm (Safari
 * 16.4+), sem DecompressionStream (16.4+) e OPFS sem createWritable
 * (Safari 26). Este arquivo concentra a detecção por capacidade (nunca
 * só por user-agent) e os fallbacks puros usados pela casca:
 *   - escolha emulator.wasm (SIMD+bulk) x emulator-base.wasm (genérico)
 *   - inflate gzip em JS p/ o core .gz.b64 do GitHub Pages
 *   - leitura de Blob/File sem Blob.arrayBuffer
 * Script clássico: global WebCompat no navegador/worker, module.exports
 * no Node (testes). Nenhum jogo/BIOS aqui.
 */
(function (global) {
  'use strict';

  /* Módulos wasm mínimos p/ WebAssembly.validate responder sim/não
     sem instanciar nada. */
  var SIMD_MODULE = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,       // tipo () -> v128
    0x03, 0x02, 0x01, 0x00,                         // 1 função tipo 0
    0x0a, 0x08, 0x01, 0x06, 0x00,                   // código
    0x41, 0x00, 0xfd, 0x0f, 0x0b                    // i32.const 0; i8x16.splat; end
  ]);
  var BULK_MODULE = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x04, 0x01, 0x60, 0x00, 0x00,             // tipo () -> ()
    0x03, 0x02, 0x01, 0x00,
    0x05, 0x03, 0x01, 0x00, 0x01,                   // memória 1 página
    0x0a, 0x0e, 0x01, 0x0c, 0x00,
    0x41, 0x00, 0x41, 0x00, 0x41, 0x00,
    0xfc, 0x0a, 0x00, 0x00, 0x0b                    // memory.copy; end
  ]);

  function wasmValidate(bytes, WA) {
    try {
      var wa = WA || (typeof WebAssembly !== 'undefined' ? WebAssembly : null);
      return !!(wa && typeof wa.validate === 'function' && wa.validate(bytes));
    } catch (e) { return false; }
  }

  function detectWasm(WA) {
    var simd = wasmValidate(SIMD_MODULE, WA);
    var bulk = wasmValidate(BULK_MODULE, WA);
    return {
      simd: simd,
      bulkMemory: bulk,
      variant: (simd && bulk) ? 'simd' : 'base',
      label: (simd && bulk)
        ? 'wasm SIMD+bulk-memory'
        : 'wasm base (sem SIMD — Safari/iOS antigo)'
    };
  }

  /* Ordem de tentativa dos cores. O outro fica como fallback se o
     primeiro falhar ao instanciar (ex.: arquivo ausente no pacote). */
  function wasmFileOrder(detected) {
    return detected && detected.variant === 'simd'
      ? ['emulator.wasm', 'emulator-base.wasm']
      : ['emulator-base.wasm', 'emulator.wasm'];
  }

  /* iOS antigo (<=15) pelo UA — só p/ teto de memória e texto de
     ajuda; a escolha de caminho é sempre por capacidade detectada. */
  function iosMajor(ua) {
    var m = /OS (\d+)[_.]/.exec(String(ua || ''));
    return m ? Number(m[1]) : null;
  }
  function isOldIos(ua) {
    var v = iosMajor(ua);
    return v !== null && v <= 15 && /iPhone|iPad|iPod/.test(String(ua || ''));
  }
  /* Teto de download do jogo: no iOS antigo o arquivo vive em cópias
     (download + core wasm) numa aba com pouca RAM (iPhone 7 Plus =
     3 GB). Acima disso a casca recusa com explicação em vez de a aba
     fechar sozinha. 0 = sem teto imposto pela casca. */
  function maxGameBytes(ua) {
    return isOldIos(ua) ? 192 * 1024 * 1024 : 0;
  }

  function readBlobBytes(blob) {
    if (blob && typeof blob.arrayBuffer === 'function') {
      return blob.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
    }
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(new Uint8Array(reader.result)); };
      reader.onerror = function () { reject(reader.error || new Error('FileReader falhou')); };
      reader.readAsArrayBuffer(blob);
    });
  }

  /* ---------------- inflate (DEFLATE, RFC 1951) + gzip ----------------
     Implementação própria e pequena, só p/ decodificar o core
     .gz.b64 onde não há DecompressionStream. Verifica CRC32 e ISIZE
     do rodapé gzip: arquivo truncado/corrompido vira erro claro. */
  var LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
    35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  var LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
    3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  var DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
    257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289,
    16385, 24577];
  var DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
    7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  var CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  function BitReader(bytes, pos) {
    this.bytes = bytes; this.pos = pos; this.bit = 0;
  }
  BitReader.prototype.bits = function (n) {
    var value = 0;
    for (var i = 0; i < n; i++) {
      if (this.pos >= this.bytes.length) throw new Error('gzip truncado');
      value |= ((this.bytes[this.pos] >> this.bit) & 1) << i;
      if (++this.bit === 8) { this.bit = 0; this.pos++; }
    }
    return value;
  };
  BitReader.prototype.alignByte = function () {
    if (this.bit !== 0) { this.bit = 0; this.pos++; }
  };

  function Huffman(lengths) {
    this.counts = new Uint16Array(16);
    var i;
    for (i = 0; i < lengths.length; i++) this.counts[lengths[i]]++;
    this.counts[0] = 0;
    var offsets = new Uint16Array(16);
    for (i = 1; i < 16; i++) offsets[i] = offsets[i - 1] + this.counts[i - 1];
    this.symbols = new Uint16Array(lengths.length);
    for (i = 0; i < lengths.length; i++) {
      if (lengths[i] !== 0) this.symbols[offsets[lengths[i]]++] = i;
    }
  }
  Huffman.prototype.decode = function (reader) {
    var code = 0, first = 0, index = 0;
    for (var len = 1; len <= 15; len++) {
      code |= reader.bits(1);
      var count = this.counts[len];
      if (code - first < count) return this.symbols[index + (code - first)];
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error('gzip: código Huffman inválido');
  };

  function inflate(bytes, pos, expectedSize) {
    var reader = new BitReader(bytes, pos);
    var out = expectedSize > 0 ? new Uint8Array(expectedSize) : new Uint8Array(1 << 20);
    var outLen = 0;
    function ensure(extra) {
      if (outLen + extra <= out.length) return;
      var next = new Uint8Array(Math.max(out.length * 2, outLen + extra));
      next.set(out.subarray(0, outLen));
      out = next;
    }
    function pushByte(b) { ensure(1); out[outLen++] = b; }

    for (;;) {
      var isFinal = reader.bits(1);
      var type = reader.bits(2);
      if (type === 0) {
        reader.alignByte();
        if (reader.pos + 4 > bytes.length) throw new Error('gzip truncado (stored)');
        var len = bytes[reader.pos] | (bytes[reader.pos + 1] << 8);
        var nlen = bytes[reader.pos + 2] | (bytes[reader.pos + 3] << 8);
        reader.pos += 4;
        if ((len ^ 0xffff) !== nlen) throw new Error('gzip: bloco stored inválido');
        if (reader.pos + len > bytes.length) throw new Error('gzip truncado (stored)');
        ensure(len);
        out.set(bytes.subarray(reader.pos, reader.pos + len), outLen);
        outLen += len;
        reader.pos += len;
      } else if (type === 1 || type === 2) {
        var litLengths, distLengths;
        if (type === 1) {
          litLengths = new Uint8Array(288);
          var i;
          for (i = 0; i < 144; i++) litLengths[i] = 8;
          for (; i < 256; i++) litLengths[i] = 9;
          for (; i < 280; i++) litLengths[i] = 7;
          for (; i < 288; i++) litLengths[i] = 8;
          distLengths = new Uint8Array(32);
          for (i = 0; i < 32; i++) distLengths[i] = 5;
        } else {
          var hlit = reader.bits(5) + 257;
          var hdist = reader.bits(5) + 1;
          var hclen = reader.bits(4) + 4;
          var clen = new Uint8Array(19);
          for (var j = 0; j < hclen; j++) clen[CLEN_ORDER[j]] = reader.bits(3);
          var clenHuff = new Huffman(clen);
          var all = new Uint8Array(hlit + hdist);
          var k = 0;
          while (k < all.length) {
            var sym = clenHuff.decode(reader);
            if (sym < 16) {
              all[k++] = sym;
            } else if (sym === 16) {
              if (k === 0) throw new Error('gzip: repetição sem anterior');
              var prev = all[k - 1], rep = 3 + reader.bits(2);
              while (rep-- > 0) {
                if (k >= all.length) throw new Error('gzip: comprimentos demais');
                all[k++] = prev;
              }
            } else if (sym === 17) {
              var rep17 = 3 + reader.bits(3);
              while (rep17-- > 0) {
                if (k >= all.length) throw new Error('gzip: comprimentos demais');
                all[k++] = 0;
              }
            } else {
              var rep18 = 11 + reader.bits(7);
              while (rep18-- > 0) {
                if (k >= all.length) throw new Error('gzip: comprimentos demais');
                all[k++] = 0;
              }
            }
          }
          litLengths = all.subarray(0, hlit);
          distLengths = all.subarray(hlit);
        }
        var litHuff = new Huffman(litLengths);
        var distHuff = new Huffman(distLengths);
        for (;;) {
          var symbol = litHuff.decode(reader);
          if (symbol < 256) {
            pushByte(symbol);
          } else if (symbol === 256) {
            break;
          } else {
            var li = symbol - 257;
            if (li >= LENGTH_BASE.length) throw new Error('gzip: comprimento inválido');
            var length = LENGTH_BASE[li] + reader.bits(LENGTH_EXTRA[li]);
            var distSym = distHuff.decode(reader);
            if (distSym >= DIST_BASE.length) throw new Error('gzip: distância inválida');
            var dist = DIST_BASE[distSym] + reader.bits(DIST_EXTRA[distSym]);
            if (dist > outLen) throw new Error('gzip: distância além do início');
            ensure(length);
            var from = outLen - dist;
            for (var n = 0; n < length; n++) out[outLen++] = out[from + n];
          }
        }
      } else {
        throw new Error('gzip: tipo de bloco reservado');
      }
      if (isFinal) break;
    }
    return out.subarray(0, outLen);
  }

  var CRC_TABLE = null;
  function crc32(bytes) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Uint32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        CRC_TABLE[n] = c >>> 0;
      }
    }
    var crc = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function gunzip(bytes) {
    if (!bytes || bytes.length < 18 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
      throw new Error('core .gz inválido (sem cabeçalho gzip)');
    }
    if (bytes[2] !== 8) throw new Error('core .gz com método desconhecido');
    var flg = bytes[3];
    var pos = 10;
    if (flg & 0x04) { // FEXTRA
      if (pos + 2 > bytes.length) throw new Error('gzip truncado (extra)');
      pos += 2 + (bytes[pos] | (bytes[pos + 1] << 8));
    }
    if (flg & 0x08) { while (pos < bytes.length && bytes[pos++] !== 0) { /* FNAME */ } }
    if (flg & 0x10) { while (pos < bytes.length && bytes[pos++] !== 0) { /* FCOMMENT */ } }
    if (flg & 0x02) pos += 2; // FHCRC
    if (pos >= bytes.length - 8) throw new Error('gzip truncado');
    var tail = bytes.length - 8;
    var expectedCrc = (bytes[tail] | (bytes[tail + 1] << 8) |
      (bytes[tail + 2] << 16) | (bytes[tail + 3] << 24)) >>> 0;
    var expectedSize = (bytes[tail + 4] | (bytes[tail + 5] << 8) |
      (bytes[tail + 6] << 16) | (bytes[tail + 7] << 24)) >>> 0;
    var out = inflate(bytes, pos, expectedSize);
    if (out.length !== expectedSize) {
      throw new Error('gzip: tamanho ' + out.length + ' != ' + expectedSize);
    }
    if (crc32(out) !== expectedCrc) throw new Error('gzip: CRC não confere');
    return out;
  }

  /* Bytes do core: .wasm cru ou .wasm.gz.b64 (Pages). Usa
     DecompressionStream quando existe; senão o inflate acima. */
  function decodeWasmBytes(url, arrayBuffer, text) {
    if (String(url).indexOf('.b64') < 0) return Promise.resolve(arrayBuffer);
    var bin = atob(String(text).replace(/\s+/g, ''));
    var gz = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
    if (typeof DecompressionStream !== 'undefined' &&
        typeof Blob !== 'undefined' && Blob.prototype.stream) {
      var stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
      return new Response(stream).arrayBuffer();
    }
    var out = gunzip(gz);
    return Promise.resolve(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
  }

  var api = {
    detectWasm: detectWasm,
    wasmFileOrder: wasmFileOrder,
    iosMajor: iosMajor,
    isOldIos: isOldIos,
    maxGameBytes: maxGameBytes,
    readBlobBytes: readBlobBytes,
    gunzip: gunzip,
    decodeWasmBytes: decodeWasmBytes
  };
  global.WebCompat = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
