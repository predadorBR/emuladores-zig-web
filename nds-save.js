/* NDS — persistência do save (.sav) na casca web.
 * Mesmo padrão dos módulos web puros (nds-layout.js,
 * overlay-mode.js): script clássico no navegador (global
 * NdsSave) + module.exports no Node. Espelho Zig:
 * src/frontend/nds_save.zig (chave/normalize/sanitize) —
 * mudar os dois juntos. Testes: web/tests/nds-save.test.js.
 *
 * Contrato:
 * - O core decide o TAMANHO do chip por jogo (saveSlice do
 *   wasm, variável: EEPROM/flash/NAND). A casca nunca assume
 *   256 KiB: guarda exatamente os bytes que o core expõe e,
 *   ao carregar/importar, normaliza p/ esse tamanho (menor
 *   completa com 0xFF, maior fica com o começo + backup da
 *   cauda com dado antes de sobrescrever).
 * - Chave: `<CODIGO>-<titulo>-<sha256 da ROM>.sav` (código e
 *   título do header NDS). Renomear o arquivo da ROM não perde
 *   o save; revisão/hack com mesmo código separa pelo hash.
 * - Store: OPFS preferido (createWritable grava em temporário
 *   e o close comita — troca atômica), IndexedDB de reserva
 *   (put em transação). Banco IDB PRÓPRIO
 *   ('emu-zig-web-saves'): o da BIOS é v1 com store 'bios' e
 *   abrir versão maior quebraria o biosStore.
 * - Debounce: o core avisa dirty a cada ~300 quadros; a casca
 *   coalesce gravações (createDebouncer) e força ao
 *   pausar/esconder/trocar de jogo/exportar.
 */
(function (global) {
  'use strict';

  var MAX_SAVE_BYTES = 1024 * 1024; // save_size do core: teto de leitura NDS (chip real é saveSlice)
  var DEBOUNCE_MS = 800;

  /* ---- sanitize/chave (espelho de nds_save.zig) ---- */
  function sanitizeComponent(text) {
    var out = '';
    var lastDash = true; // corta '-' inicial
    var s = String(text == null ? '' : text);
    for (var i = 0; i < s.length; i++) {
      var c = s[i];
      var keep = /[A-Za-z0-9_]/.test(c);
      if (keep) { out += c; lastDash = false; }
      else if (!lastDash) { out += '-'; lastDash = true; }
    }
    out = out.replace(/-+$/, '');
    return out || 'jogo';
  }
  function headerTitle(rom) {
    if (!rom || rom.length < 12) return '';
    var s = '';
    for (var i = 0; i < 12; i++) s += String.fromCharCode(rom[i]);
    return s.replace(/[\s\x00]+$/, '').replace(/^[\s\x00]+/, '');
  }
  function headerCode(rom) {
    if (!rom || rom.length < 0x10) return '';
    var s = '';
    for (var i = 0x0C; i < 0x10; i++) s += String.fromCharCode(rom[i]);
    return s;
  }
  function saveKey(rom, sha256Hex) {
    return sanitizeComponent(headerCode(rom)) + '-' +
      sanitizeComponent(headerTitle(rom)) + '-' +
      String(sha256Hex).toLowerCase() + '.sav';
  }
  function exportName(rom) {
    return sanitizeComponent(headerTitle(rom)) + '-' +
      sanitizeComponent(headerCode(rom)) + '.sav';
  }

  /* ---- SHA-256 puro (fallback sem crypto.subtle: contexto
   * inseguro/Safari antigo; mesma chave do caminho nativo) ---- */
  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
  function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }
  function sha256HexSync(bytes) {
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
             0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var len = bytes.length;
    var padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
    padded.set(bytes);
    padded[len] = 0x80;
    var dv = new DataView(padded.buffer);
    dv.setUint32(padded.length - 4, (len << 3) >>> 0);
    dv.setUint32(padded.length - 8, Math.floor(len / 0x20000000));
    var w = new Uint32Array(64);
    for (var off = 0; off < padded.length; off += 64) {
      var t;
      for (t = 0; t < 16; t++) w[t] = dv.getUint32(off + t * 4);
      for (t = 16; t < 64; t++) {
        var s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
        var s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3];
      var e = H[4], f = H[5], g = H[6], h = H[7];
      for (t = 0; t < 64; t++) {
        var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + K[t] + w[t]) | 0;
        var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0;
      H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0;
      H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    return H.map(function (x) {
      return ('0000000' + (x >>> 0).toString(16)).slice(-8);
    }).join('');
  }
  /* crypto.subtle quando existe (rápido, fora da thread em
   * ROM grande); senão o puro acima — mesma chave. */
  function sha256Hex(bytes, subtle) {
    var sub = subtle ||
      (typeof crypto !== 'undefined' && crypto.subtle) || null;
    if (sub && sub.digest) {
      return sub.digest('SHA-256', bytes).then(function (buf) {
        return Array.from(new Uint8Array(buf)).map(function (x) {
          return ('0' + x.toString(16)).slice(-2);
        }).join('');
      }).catch(function () { return sha256HexSync(bytes); });
    }
    return Promise.resolve(sha256HexSync(bytes));
  }

  /* ---- normalize (espelho de nds_save.zig) ---- */
  function extraHasData(bytes, expectedLen) {
    if (!bytes || bytes.length <= expectedLen) return false;
    for (var i = expectedLen; i < bytes.length; i++) {
      if (bytes[i] !== 0xFF && bytes[i] !== 0x00) return true;
    }
    return false;
  }
  function normalize(bytes, expectedLen) {
    if (!expectedLen || expectedLen > MAX_SAVE_BYTES)
      throw new Error('tamanho de save inválido: ' + expectedLen);
    if (!bytes || bytes.length > MAX_SAVE_BYTES)
      throw new Error('arquivo de save grande demais: ' +
        (bytes ? bytes.length : 0) + ' bytes');
    var out = new Uint8Array(expectedLen).fill(0xFF);
    out.set(bytes.subarray(0, Math.min(bytes.length, expectedLen)));
    return { bytes: out, sourceLen: bytes.length,
             extraHasData: extraHasData(bytes, expectedLen) };
  }
  function validateImport(bytes) {
    if (!bytes || bytes.length === 0)
      return { ok: false, reason: 'arquivo vazio' };
    if (bytes.length > MAX_SAVE_BYTES)
      return { ok: false, reason: 'arquivo grande demais p/ save (' +
        bytes.length + ' bytes)' };
    return { ok: true, reason: '' };
  }

  /* ---- debounce de gravação ---- */
  function createDebouncer(opts) {
    opts = opts || {};
    var delay = opts.delayMs != null ? opts.delayMs : DEBOUNCE_MS;
    var setT = opts.setTimeoutFn || setTimeout;
    var clearT = opts.clearTimeoutFn || clearTimeout;
    var onFlush = opts.onFlush || function () {};
    var timer = null;
    var queued = false;
    function fire() {
      timer = null;
      if (!queued) return;
      queued = false;
      onFlush();
    }
    return {
      schedule: function () {
        queued = true;
        if (timer != null) clearT(timer);
        timer = setT(fire, delay);
      },
      /* Força agora (pausar/esconder/trocar/exportar). */
      flushNow: function () {
        if (timer != null) { clearT(timer); timer = null; }
        if (!queued) return false;
        queued = false;
        onFlush();
        return true;
      },
      cancel: function () {
        if (timer != null) { clearT(timer); timer = null; }
        queued = false;
      },
      pending: function () { return queued; }
    };
  }

  /* ---- store OPFS/IndexedDB (padrão do biosStore) ---- */
  function createStore(env) {
    env = env || {};
    var nav = env.navigator ||
      (typeof navigator !== 'undefined' ? navigator : null);
    var idb = env.indexedDB ||
      (typeof indexedDB !== 'undefined' ? indexedDB : null);
    var ls = env.localStorage ||
      (typeof localStorage !== 'undefined' ? localStorage : null);
    var FSH = env.FileSystemFileHandle ||
      (typeof FileSystemFileHandle !== 'undefined'
        ? FileSystemFileHandle : null);
    var store = {
      backend: null, // 'opfs' | 'idb'
      async init() {
        try {
          var canWriteOpfs = FSH &&
            typeof FSH.prototype.createWritable === 'function';
          if (canWriteOpfs && nav && nav.storage &&
              nav.storage.getDirectory) {
            await nav.storage.getDirectory();
            this.backend = 'opfs';
            return this.backend;
          }
        } catch (e) { /* cai p/ IndexedDB */ }
        this.backend = 'idb';
        return this.backend;
      },
      _fileName(key) { return 'nds-save-' + key; },
      _idb() {
        return new Promise(function (resolve, reject) {
          var req = idb.open('emu-zig-web-saves', 1);
          req.onupgradeneeded = function () {
            req.result.createObjectStore('saves');
          };
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { reject(req.error); };
        });
      },
      async _idbOp(mode, fn) {
        var db = await this._idb();
        return new Promise(function (resolve, reject) {
          var tx = db.transaction('saves', mode);
          var req = fn(tx.objectStore('saves'));
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { reject(req.error); };
          tx.oncomplete = function () { db.close(); };
          tx.onerror = function () { reject(tx.error); };
        });
      },
      async get(key) {
        try {
          if (this.backend === 'opfs') {
            var root = await nav.storage.getDirectory();
            var handle = await root.getFileHandle(this._fileName(key));
            var file = await handle.getFile();
            var bytes = new Uint8Array(await file.arrayBuffer());
            var meta = null;
            try {
              meta = JSON.parse(ls.getItem('emu-nds-save-meta-' + key) || 'null');
            } catch (e) { meta = null; }
            return { bytes: bytes, meta: meta };
          }
          var rec = await this._idbOp('readonly', function (s) {
            return s.get(key);
          });
          return rec ? { bytes: new Uint8Array(rec.bytes),
                         meta: rec.meta || null } : null;
        } catch (e) {
          if (this.backend === 'opfs') {
            /* OPFS sem o arquivo: tenta IDB. Se o IDB também
               falhar, PROPAGA — "não consegui ler" não pode
               virar "não há save" e autorizar sobrescrever. */
            var rec2 = await this._idbOp('readonly', function (s) {
              return s.get(key);
            });
            return rec2 ? { bytes: new Uint8Array(rec2.bytes),
                            meta: rec2.meta || null } : null;
          }
          throw e;
        }
      },
      async set(key, bytes, meta) {
        if (bytes.length > MAX_SAVE_BYTES)
          throw new Error('save grande demais: ' + bytes.length);
        if (this.backend === 'opfs') {
          try { await this._setOpfs(key, bytes, meta); return; }
          catch (e) { this.backend = 'idb'; /* Safari sem writable */ }
        }
        await this._idbOp('readwrite', function (s) {
          return s.put({ bytes: bytes.slice().buffer,
                         meta: meta || null }, key);
        });
      },
      async _setOpfs(key, bytes, meta) {
        var root = await nav.storage.getDirectory();
        var handle = await root.getFileHandle(this._fileName(key),
          { create: true });
        var writable = await handle.createWritable();
        await writable.write(bytes);
        await writable.close(); // comita a troca (atômico)
        try {
          if (meta) ls.setItem('emu-nds-save-meta-' + key,
            JSON.stringify(meta));
          else ls.removeItem('emu-nds-save-meta-' + key);
        } catch (e) { /* bytes já estão no OPFS */ }
      },
      /* Backup do guardado antes de sobrescrever menor/maior:
       * copia p/ `<key>.bak-<sourceLen>` uma vez (primeiro
       * backup é o original). Retorna a chave do backup ou null. */
      async backup(key, bytes) {
        var bakKey = key + '.bak-' + bytes.length;
        var existing = await this.get(bakKey);
        if (existing) return bakKey;
        await this.set(bakKey, bytes, { backupOf: key });
        return bakKey;
      },
      async clear(key) {
        try {
          if (this.backend === 'opfs') {
            var root = await nav.storage.getDirectory();
            await root.removeEntry(this._fileName(key));
            try { ls.removeItem('emu-nds-save-meta-' + key); }
            catch (e) { /* ok */ }
          } else {
            await this._idbOp('readwrite', function (s) {
              return s.delete(key);
            });
          }
        } catch (e) { /* já não existia */ }
      }
    };
    return store;
  }

  var api = {
    MAX_SAVE_BYTES: MAX_SAVE_BYTES,
    DEBOUNCE_MS: DEBOUNCE_MS,
    sanitizeComponent: sanitizeComponent,
    headerTitle: headerTitle,
    headerCode: headerCode,
    saveKey: saveKey,
    exportName: exportName,
    sha256Hex: sha256Hex,
    sha256HexSync: sha256HexSync,
    extraHasData: extraHasData,
    normalize: normalize,
    validateImport: validateImport,
    createDebouncer: createDebouncer,
    createStore: createStore
  };
  global.NdsSave = api;
  if (typeof module !== 'undefined' && module.exports)
    module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
