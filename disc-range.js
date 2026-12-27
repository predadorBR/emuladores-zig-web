/* Emuladores Zig — disco sob demanda por HTTP Range (web).
 *
 * PSP/PS1/Saturn/PS2/GameCube da biblioteca NÃO baixam o arquivo inteiro:
 * o core (worker wasm) pede intervalos exatos, a thread principal
 * busca só esses bytes com `Range: bytes=inicio-fim`, confere
 * `206 Partial Content` + `Content-Range` e entrega pelo SAB.
 * Servidor que responde 200 (sem Range) é erro claro — nunca
 * download inteiro silencioso nem completo em segundo plano.
 *
 * Cache: intervalos exatos em memória (LRU por bytes) + OPFS
 * quando o navegador permite escrever (retomar ao reabrir);
 * iOS antigo sem createWritable fica só memória, declarado pela
 * casca. Contadores por leitor: requisições, respostas 206,
 * bytes transferidos (inclui o probe de 1 byte), hits de cache.
 *
 * Lógica pura + fetch injetável: navegador (global DiscRange,
 * script clássico antes do app.js) e Node (module.exports)
 * para os testes sintéticos em tests/.
 */
(function (global) {
  'use strict';

  var DISC_SYSTEMS = { psp: true, ps1: true, saturn: true, ps2: true, gamecube: true };
  var DEFAULT_MEMORY_CACHE_BYTES = 16 * 1024 * 1024;

  function isDiscSystem(system) {
    return Object.prototype.hasOwnProperty.call(DISC_SYSTEMS, system);
  }

  /* Formato sem acesso aleatório neste core: declarar e oferecer
     alternativa explícita, nunca baixar inteiro calado p/ tentar.
     Retorna texto do limite ou null se o formato lê sob demanda. */
  function unsupportedFormatReason(system, rom) {
    var ext = String(rom || '').split('.').pop().toLowerCase();
    if (ext === 'chd')
      return 'CHD não é suportado neste core (sem leitor CHD); ' +
        'use .cue/.bin ou .iso do mesmo jogo no servidor';
    if (system !== 'psp' && (ext === 'cso' || ext === 'pbp'))
      return '.' + ext + ' de ' + String(system).toUpperCase() +
        ' não é suportado neste core; use .cue/.bin ou .iso no ' +
        'servidor (CSO/PBP sob demanda é do PSP)';
    return null;
  }

  /* "bytes 0-0/470123456" -> {start,end,total} ou null. */
  function parseContentRange(value) {
    var m = /^\s*bytes\s+(\d+)-(\d+)\/(\d+)\s*$/.exec(String(value || ''));
    if (!m) return null;
    return {
      start: Number(m[1]),
      end: Number(m[2]),
      total: Number(m[3])
    };
  }

  function rangeUnsupportedError(url) {
    var err = new Error(
      'servidor sem HTTP Range (' + url + ' respondeu sem 206): ' +
      'não vou baixar o jogo inteiro em silêncio; atualize o ' +
      'server.js do servidor ou baixe o arquivo e arraste ele');
    err.code = 'range-unsupported';
    return err;
  }

  /* .cue -> tracks [{file,isAudio,pregapSectors}] na ordem.
     Pregap = INDEX 01 - INDEX 00 (frames de 1/75 s = setores),
     mesmo cálculo do parseCue do core Saturn. */
  function parseCue(text) {
    var tracks = [];
    var currentFile = '';
    var current = null;
    function msf(s) {
      var p = s.split(':');
      if (p.length !== 3) return null;
      var m = Number(p[0]), sec = Number(p[1]), f = Number(p[2]);
      if (!isFinite(m) || !isFinite(sec) || !isFinite(f)) return null;
      return ((m * 60) + sec) * 75 + f;
    }
    String(text || '').split(/\r?\n/).forEach(function (raw) {
      var line = raw.trim();
      var fileM = /^FILE\s+"([^"]+)"/i.exec(line) ||
        /^FILE\s+(\S+)/i.exec(line);
      if (fileM) { currentFile = fileM[1]; return; }
      var trackM = /^TRACK\s+(\d+)\s+(\S+)/i.exec(line);
      if (trackM) {
        current = {
          file: currentFile,
          number: Number(trackM[1]),
          isAudio: /^AUDIO/i.test(trackM[2]),
          index0: null,
          index1: 0
        };
        tracks.push(current);
        return;
      }
      var indexM = /^INDEX\s+(\d+)\s+(\d+:\d+:\d+)/i.exec(line);
      if (indexM && current) {
        var frames = msf(indexM[2]);
        if (frames === null) return;
        if (Number(indexM[1]) === 0) current.index0 = frames;
        else if (Number(indexM[1]) === 1) current.index1 = frames;
      }
    });
    return tracks.filter(function (t) { return t.file; }).map(function (t) {
      return {
        file: t.file,
        number: t.number,
        isAudio: t.isAudio,
        pregapSectors: t.index0 === null
          ? 0 : Math.max(0, t.index1 - t.index0)
      };
    });
  }

  /* Hash curto e estável da URL p/ nomear o cache OPFS (não é
     segurança, é só chave de pasta; colisão = intervalo de outro
     jogo com mesmo offset/tamanho, conferido pelo tamanho). */
  function urlKey(url) {
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    var s = String(url);
    for (var i = 0; i < s.length; i++) {
      h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 + s.charCodeAt(i), 0x85ebca6b) >>> 0;
    }
    return ('0000000' + h1.toString(16)).slice(-8) +
      ('0000000' + h2.toString(16)).slice(-8);
  }

  /* Cache OPFS de intervalos exatos: disc-range/<urlKey>/
     <offset>_<len>.bin. Sem OPFS gravável (iOS 15: sem
     createWritable) retorna null e a casca declara memória só. */
  function createOpfsCache() {
    if (typeof navigator === 'undefined' || !navigator.storage ||
        !navigator.storage.getDirectory)
      return Promise.resolve(null);
    return navigator.storage.getDirectory().then(function (root) {
      return root.getDirectoryHandle('disc-range', { create: true });
    }).then(function (dir) {
      /* Prova de escrita: createWritable existe e funciona. */
      return dir.getFileHandle('.probe', { create: true })
        .then(function (fh) {
          if (!fh.createWritable) throw new Error('sem createWritable');
          return fh.createWritable();
        })
        .then(function (w) { return w.close(); })
        .then(function () {
          return {
            kind: 'opfs',
            get: function (url, offset, len) {
              return dir.getDirectoryHandle(urlKey(url))
                .then(function (sub) {
                  return sub.getFileHandle(offset + '_' + len + '.bin');
                })
                .then(function (fh) { return fh.getFile(); })
                .then(function (file) {
                  if (file.size !== len) return null;
                  return file.arrayBuffer();
                })
                .then(function (buf) {
                  return buf ? new Uint8Array(buf) : null;
                })
                .catch(function () { return null; });
            },
            put: function (url, offset, bytes) {
              return dir.getDirectoryHandle(urlKey(url), { create: true })
                .then(function (sub) {
                  return sub.getFileHandle(
                    offset + '_' + bytes.length + '.bin',
                    { create: true });
                })
                .then(function (fh) { return fh.createWritable(); })
                .then(function (w) {
                  return w.write(bytes).then(function () {
                    return w.close();
                  });
                })
                .catch(function () { /* cache é bônus, não erro */ });
            }
          };
        });
    }).catch(function () { return null; });
  }

  /* Leitor de um arquivo (jogo ou track) por Range.
     opts: fetchFn, expectedSize (catálogo; 0 = não confere),
     cache (OPFS ou null), memoryCacheBytes, onProgress(stats). */
  function RangeReader(url, opts) {
    opts = opts || {};
    this.url = url;
    /* fetch do navegador EXIGE o receptor Window: guardar a
       função solta e chamar como método (this.fetchFn(...),
       receptor = leitor) estoura "Failed to execute 'fetch'
       on 'Window': Illegal invocation" no Chrome. Vale p/ o
       padrão E p/ o fetchFn INJETADO (quem injeta o fetch
       nativo solto, ex.: {fetchFn: fetch}, quebrava igual):
       envelopar sempre chamando com receptor global. Valor
       injetado que não é função é ignorado (cai p/ o padrão
       ou p/ erro claro 'fetch indisponível'), nunca vira
       TypeError cru no meio da leitura. */
    var injected = typeof opts.fetchFn === 'function'
      ? opts.fetchFn : null;
    this.fetchFn = injected
      ? function (u, o) { return injected.call(global, u, o); }
      : (global && typeof global.fetch === 'function'
        ? function (u, o) { return global.fetch(u, o); }
        : null);
    this.expectedSize = opts.expectedSize || 0;
    this.cache = opts.cache || null;
    this.memoryCap = opts.memoryCacheBytes ||
      DEFAULT_MEMORY_CACHE_BYTES;
    this.onProgress = opts.onProgress || null;
    this.total = 0;
    this.cancelled = false;
    this.controller = null;
    this.memory = new Map(); // "offset_len" -> Uint8Array (LRU)
    this.memoryBytes = 0;
    this.stats = {
      requests: 0,
      range206: 0,
      bytesTransferred: 0,
      cacheHits: 0,
      cacheMisses: 0,
      errors: 0,
      total: 0
    };
  }

  RangeReader.prototype._progress = function () {
    this.stats.total = this.total;
    if (this.onProgress) {
      try { this.onProgress(this.stats); } catch (e) { /* casca */ }
    }
  };

  RangeReader.prototype.cancel = function () {
    this.cancelled = true;
    if (this.controller) {
      try { this.controller.abort(); } catch (e) { /* já fechou */ }
    }
  };

  RangeReader.prototype._fetchRange = function (offset, len) {
    var self = this;
    if (self.cancelled) {
      var err = new Error('leitura sob demanda cancelada');
      err.code = 'cancelled';
      return Promise.reject(err);
    }
    if (!self.fetchFn)
      return Promise.reject(new Error('fetch indisponível'));
    var end = offset + len - 1;
    self.controller = typeof AbortController !== 'undefined'
      ? new AbortController() : null;
    self.stats.requests++;
    var fetchOpts = {
      mode: 'cors',
      headers: { Range: 'bytes=' + offset + '-' + end }
    };
    if (self.controller) fetchOpts.signal = self.controller.signal;
    /* Timeout por intervalo: Range pendurado (TV/rede) vira erro
       nomeado em vez de abertura infinita sem quadro. */
    var timer = self.controller ? setTimeout(function () {
      try { self.controller.abort(); } catch (e) { /* ok */ }
    }, 30000) : 0;
    /* Promise.resolve().then: fetchFn que lança síncrono (ex.:
       Illegal invocation) vira rejeição tratada, não exceção
       solta fora do fluxo de erro da casca. */
    return Promise.resolve().then(function () {
      return self.fetchFn(self.url, fetchOpts);
    }).then(function (resp) {
      if (timer) clearTimeout(timer);
      if (!resp || typeof resp.status !== 'number' ||
          typeof resp.arrayBuffer !== 'function') {
        self.stats.errors++;
        throw new Error('resposta inválida do servidor (' +
          self.url + '): fetch não devolveu uma Response');
      }
      if (resp.status === 200) {
        /* Sem Range: NÃO consome o corpo (seria o arquivo
           inteiro); cancela e declara. */
        if (resp.body && resp.body.cancel) {
          try { resp.body.cancel(); } catch (e) { /* ok */ }
        }
        self.stats.errors++;
        throw rangeUnsupportedError(self.url);
      }
      if (resp.status !== 206) {
        self.stats.errors++;
        throw new Error('Range ' + offset + '-' + end + ' de ' +
          self.url + ' -> HTTP ' + resp.status);
      }
      var cr = parseContentRange(
        resp.headers && resp.headers.get
          ? resp.headers.get('content-range') : null);
      if (!cr || cr.start !== offset || cr.end !== end) {
        self.stats.errors++;
        throw new Error('Content-Range inesperado de ' + self.url +
          ': ' + (resp.headers && resp.headers.get
            ? resp.headers.get('content-range') : '(ausente)'));
      }
      if (self.expectedSize && cr.total !== self.expectedSize) {
        self.stats.errors++;
        throw new Error('tamanho no servidor (' + cr.total +
          ') difere do catálogo (' + self.expectedSize + ') em ' +
          self.url);
      }
      if (self.total && cr.total !== self.total) {
        self.stats.errors++;
        throw new Error('arquivo mudou no servidor durante a ' +
          'leitura: ' + self.url);
      }
      self.total = cr.total;
      self.stats.range206++;
      return resp.arrayBuffer().then(function (buf) {
        var bytes = new Uint8Array(buf);
        if (bytes.length !== len) {
          self.stats.errors++;
          throw new Error('Range devolveu ' + bytes.length +
            ' bytes, esperado ' + len + ' (' + self.url + ')');
        }
        self.stats.bytesTransferred += bytes.length;
        self._progress();
        return bytes;
      });
    }).catch(function (e) {
      if (timer) clearTimeout(timer);
      if (e && e.name === 'AbortError' && !self.cancelled) {
        self.stats.errors++;
        throw new Error('Range ' + offset + '-' + end + ' de ' +
          self.url + ': timeout de 30 s (rede/TV não respondeu)');
      }
      if (self.cancelled && e && e.name === 'AbortError') {
        var err = new Error('leitura sob demanda cancelada');
        err.code = 'cancelled';
        throw err;
      }
      /* Erro cru do navegador (Failed to fetch / Illegal
         invocation / NetworkError) não vai p/ a tela em inglês:
         traduz p/ pt-BR mantendo o detalhe original. */
      if (e && (e.name === 'TypeError' ||
          /failed to fetch|illegal invocation|networkerror|load failed/i
            .test(String(e.message || e)))) {
        self.stats.errors++;
        throw new Error('não consegui ler do servidor (' + self.url +
          '): falha de rede ou servidor inacessível — confira a ' +
          'conexão e se o servidor de jogos está no ar [' +
          String(e.message || e) + ']');
      }
      throw e;
    });
  };

  /* Probe de 1 byte: prova Range 206 e aprende o tamanho total
     sem baixar o arquivo. */
  RangeReader.prototype.probe = function () {
    var self = this;
    return self._fetchRange(0, 1).then(function () {
      return self.total;
    });
  };

  RangeReader.prototype._memoryGet = function (key) {
    var bytes = this.memory.get(key);
    if (!bytes) return null;
    this.memory.delete(key); // renova posição (LRU)
    this.memory.set(key, bytes);
    return bytes;
  };

  RangeReader.prototype._memoryPut = function (key, bytes) {
    if (bytes.length > this.memoryCap) return;
    var old = this.memory.get(key);
    if (old) {
      this.memoryBytes -= old.length;
      this.memory.delete(key);
    }
    this.memory.set(key, bytes);
    this.memoryBytes += bytes.length;
    while (this.memoryBytes > this.memoryCap && this.memory.size) {
      var firstKey = this.memory.keys().next().value;
      this.memoryBytes -= this.memory.get(firstKey).length;
      this.memory.delete(firstKey);
    }
  };

  /* Intervalo exato [offset, offset+len): memória -> OPFS ->
     Range. É o que o core pede (bloco de 256 KiB, bloco
     comprimido do CSO, seção do PBP...). */
  RangeReader.prototype.read = function (offset, len) {
    var self = this;
    if (self.cancelled) {
      var err = new Error('leitura sob demanda cancelada');
      err.code = 'cancelled';
      return Promise.reject(err);
    }
    if (len <= 0) return Promise.resolve(new Uint8Array(0));
    if (self.total && offset + len > self.total)
      return Promise.reject(new Error(
        'leitura fora do arquivo: ' + offset + '+' + len +
        ' > ' + self.total + ' (' + self.url + ')'));
    var key = offset + '_' + len;
    var hit = self._memoryGet(key);
    if (hit) {
      self.stats.cacheHits++;
      self._progress();
      return Promise.resolve(hit);
    }
    var fromCache = self.cache
      ? self.cache.get(self.url, offset, len)
      : Promise.resolve(null);
    return fromCache.then(function (cached) {
      if (cached && cached.length === len) {
        self.stats.cacheHits++;
        self._memoryPut(key, cached);
        self._progress();
        return cached;
      }
      self.stats.cacheMisses++;
      return self._fetchRange(offset, len).then(function (bytes) {
        self._memoryPut(key, bytes);
        if (self.cache) self.cache.put(self.url, offset, bytes);
        return bytes;
      });
    });
  };

  /* Soma os contadores de vários leitores (tracks do .cue). */
  function sumStats(readers) {
    var out = {
      requests: 0, range206: 0, bytesTransferred: 0,
      cacheHits: 0, cacheMisses: 0, errors: 0, total: 0
    };
    (readers || []).forEach(function (r) {
      out.requests += r.stats.requests;
      out.range206 += r.stats.range206;
      out.bytesTransferred += r.stats.bytesTransferred;
      out.cacheHits += r.stats.cacheHits;
      out.cacheMisses += r.stats.cacheMisses;
      out.errors += r.stats.errors;
      out.total += r.total || r.stats.total || 0;
    });
    return out;
  }

  function formatMiB(bytes) {
    return (bytes / 1048576).toFixed(1).replace('.', ',');
  }

  /* Linha de overlay/status: bytes lidos/cache/tamanho total. */
  function statsLine(stats) {
    var pct = stats.total
      ? (stats.bytesTransferred * 100 / stats.total)
        .toFixed(1).replace('.', ',')
      : '0,0';
    return 'disco sob demanda: ' + formatMiB(stats.bytesTransferred) +
      ' de ' + formatMiB(stats.total) + ' MiB lidos (' + pct +
      '%) · ' + stats.range206 + ' respostas Range 206 · cache ' +
      stats.cacheHits + ' hits';
  }

  var api = {
    isDiscSystem: isDiscSystem,
    unsupportedFormatReason: unsupportedFormatReason,
    parseContentRange: parseContentRange,
    parseCue: parseCue,
    urlKey: urlKey,
    createOpfsCache: createOpfsCache,
    RangeReader: RangeReader,
    sumStats: sumStats,
    statsLine: statsLine
  };

  global.DiscRange = api;
  if (typeof module !== 'undefined' && module.exports)
    module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
