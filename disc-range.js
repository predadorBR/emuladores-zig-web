/* Emuladores Zig — disco sob demanda por HTTP Range (web).
 *
 * PSP/PS1/Saturn/PS2/GameCube da biblioteca NÃO baixam o arquivo inteiro:
 * o core (worker wasm) pede intervalos exatos, a thread principal
 * busca só esses bytes com `Range: bytes=inicio-fim`, confere
 * `206 Partial Content` + `Content-Range` e entrega pelo SAB.
 * Servidor que responde 200 (sem Range) é erro claro — nunca
 * download inteiro silencioso nem completo em segundo plano.
 *
 * Cache: intervalos exatos em memória (LRU por bytes, 64 MiB
 * por leitor; 24 MiB se deviceMemory <= 2 GiB) + OPFS quando o
 * navegador permite escrever (retomar ao reabrir); iOS antigo
 * sem createWritable fica só memória, declarado pela casca.
 *
 * Prefetch sequencial (corrida/streaming tipo Sonic R): depois
 * de 2 leituras de demanda contíguas, a main busca os próximos
 * intervalos exatos em segundo plano — janela adaptativa de
 * 4 a 16 blocos (cresce com hits de prefetch, volta a 4 e
 * cancela a fila num seek), no máximo 3 fetches de prefetch
 * simultâneos por leitor, dedupe/coalescing com a demanda e
 * gravação OPFS serializada. Nunca baixa o arquivo inteiro:
 * o adiantamento é só a janela à frente da leitura corrente,
 * e trocar de jogo/cancelar aborta fila e fetches em voo.
 * O worker só bloqueia no miss inevitável; a espera é medida
 * separada (espera-disco média/pior por período + hits de
 * prefetch) p/ overlay/log, sem frame skip.
 *
 * Contadores por leitor: requisições, respostas 206, bytes
 * transferidos (inclui probe de 1 byte e prefetch, com os
 * bytes de prefetch também separados), hits de cache/prefetch,
 * coalescing e espera-disco.
 *
 * Lógica pura + fetch injetável: navegador (global DiscRange,
 * script clássico antes do app.js) e Node (module.exports)
 * para os testes sintéticos em tests/.
 */
(function (global) {
  'use strict';

  var DISC_SYSTEMS = { psp: true, ps1: true, saturn: true, ps2: true, gamecube: true };
  /* 64 MiB/leitor: janela de prefetch (até 16 x 256 KiB =
     4 MiB) + revisitas (loop de música/fase) sem despejar o
     que o core (cache próprio de 16 MiB) vai repedir. Aparelho
     fraco declarado (deviceMemory <= 2 GiB): 24 MiB. */
  var DEFAULT_MEMORY_CACHE_BYTES = 64 * 1024 * 1024;
  var LOW_MEMORY_CACHE_BYTES = 24 * 1024 * 1024;
  /* Prefetch: unidade = tamanho da leitura de demanda (o core
     pede blocos exatos de 256 KiB; CSO pede o bloco comprimido
     exato) — intervalo idêntico ao que o core vai pedir, p/ o
     cache de intervalos exatos acertar. Leitura menor que
     16 KiB (setor/probe/classificação) não dispara prefetch. */
  var PREFETCH_MIN_UNIT = 16 * 1024;
  var PREFETCH_WINDOW_MIN = 4;   // blocos à frente ao confirmar sequência
  var PREFETCH_WINDOW_MAX = 16;  // teto: 16 x 256 KiB = 4 MiB adiantados
  var PREFETCH_CONCURRENCY = 3;  // fetches de prefetch simultâneos/leitor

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
     cache (OPFS ou null), memoryCacheBytes, onProgress(stats),
     prefetch (false desliga o adiantamento; p/ teste/comparar),
     prefetchWindowMax, prefetchConcurrency, nowFn (relógio ms,
     injetável p/ teste do medidor de espera). */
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
      ((typeof navigator !== 'undefined' &&
        navigator.deviceMemory && navigator.deviceMemory <= 2)
        ? LOW_MEMORY_CACHE_BYTES : DEFAULT_MEMORY_CACHE_BYTES);
    this.onProgress = opts.onProgress || null;
    this.nowFn = typeof opts.nowFn === 'function'
      ? opts.nowFn
      : (typeof performance !== 'undefined' && performance.now
        ? function () { return performance.now(); }
        : function () { return Date.now(); });
    this.prefetchEnabled = opts.prefetch !== false;
    this.prefetchWindowMax = Math.max(1,
      opts.prefetchWindowMax || PREFETCH_WINDOW_MAX);
    this.prefetchConcurrency = Math.max(1,
      opts.prefetchConcurrency || PREFETCH_CONCURRENCY);
    this.total = 0;
    this.cancelled = false;
    /* AbortControllers em voo por chave (demanda e prefetch):
       cancelar/seek aborta os certos, não só o último criado. */
    this.controllers = new Map(); // key -> {controller, prefetch}
    this.memory = new Map(); // "offset_len" -> Uint8Array (LRU)
    this.memoryBytes = 0;
    /* Prefetch: intervalos em voo/fila (dedupe), chaves já
       adiantadas e ainda não pedidas (hit x desperdício) e o
       detector de sequência da demanda. */
    this.inflight = new Map(); // key -> {promise, prefetch}
    this.prefetchQueue = [];   // [{offset, len, key}]
    this.prefetchQueued = new Set();
    this.prefetchInFlight = 0;
    this.prefetchedUnused = new Set();
    this.seqStreak = 0;        // demandas contíguas seguidas
    this.seqEnd = -1;          // fim da última demanda
    this.seqUnit = 0;          // tamanho da última demanda
    this.prefetchWindow = PREFETCH_WINDOW_MIN;
    this.prefetchHitsSinceGrow = 0;
    /* Geração do prefetch: seek/cancelar incrementa e cargas
       agendadas mas ainda não iniciadas (esperando OPFS) não
       lançam fetch da posição velha. */
    this.prefetchGeneration = 0;
    this._opfsChain = Promise.resolve();
    this.stats = {
      requests: 0,
      range206: 0,
      bytesTransferred: 0,
      cacheHits: 0,
      cacheMisses: 0,
      errors: 0,
      total: 0,
      /* Prefetch: pedidos lançados, bytes adiantados (já estão
         em bytesTransferred), hits (demanda achou adiantado,
         pronto ou em voo), desperdício (despejado sem uso),
         cancelados por seek/troca e erros engolidos. */
      prefetchRequests: 0,
      prefetchBytes: 0,
      prefetchHits: 0,
      prefetchWasted: 0,
      prefetchWastedBytes: 0,
      prefetchCancelled: 0,
      prefetchErrors: 0,
      coalesced: 0, // demanda que entrou num pedido já em voo
      /* Espera-disco: tempo que a demanda (worker bloqueado)
         esperou por leitura — acumulado e por período (o
         período zera em takeWaitPeriod p/ overlay/log). */
      waitReads: 0,
      waitTotalMs: 0,
      waitMaxMs: 0,
      waitPeriodReads: 0,
      waitPeriodTotalMs: 0,
      waitPeriodMaxMs: 0,
      waitPeriodPrefetchHits: 0
    };
  }

  RangeReader.prototype._progress = function () {
    this.stats.total = this.total;
    if (this.onProgress) {
      try { this.onProgress(this.stats); } catch (e) { /* casca */ }
    }
  };

  /* Trocar de jogo/cancelar: fila de prefetch cai e todo fetch
     em voo (demanda + prefetch) aborta — nada continua
     baixando do jogo anterior em segundo plano. */
  RangeReader.prototype.cancel = function () {
    this.cancelled = true;
    this.prefetchGeneration++;
    this.stats.prefetchCancelled += this.prefetchQueue.length;
    this.prefetchQueue = [];
    this.prefetchQueued.clear();
    this.controllers.forEach(function (entry) {
      try { entry.controller.abort(); } catch (e) { /* já fechou */ }
    });
    this.controllers.clear();
  };

  /* Seek quebrou a sequência: o adiantado p/ a posição velha
     não serve mais — fila cai e prefetch em voo aborta p/
     liberar banda p/ a demanda nova (demanda em voo fica). */
  RangeReader.prototype._cancelPrefetch = function () {
    this.prefetchGeneration++;
    this.stats.prefetchCancelled += this.prefetchQueue.length;
    this.prefetchQueue = [];
    this.prefetchQueued.clear();
    var self = this;
    this.controllers.forEach(function (entry, key) {
      if (!entry.prefetch) return;
      /* Demanda entrou neste prefetch (coalescing): ele virou
         leitura do worker e não pode ser abortado pelo seek. */
      var load = self.inflight.get(key);
      if (load && load.demanded) return;
      self.stats.prefetchCancelled++;
      try { entry.controller.abort(); } catch (e) { /* já fechou */ }
    });
  };

  RangeReader.prototype._fetchRange = function (offset, len, meta) {
    var self = this;
    if (self.cancelled) {
      var err = new Error('leitura sob demanda cancelada');
      err.code = 'cancelled';
      return Promise.reject(err);
    }
    if (!self.fetchFn)
      return Promise.reject(new Error('fetch indisponível'));
    var end = offset + len - 1;
    var key = meta && meta.key ? meta.key : offset + '_' + len;
    var controller = typeof AbortController !== 'undefined'
      ? new AbortController() : null;
    if (controller) {
      self.controllers.set(key, {
        controller: controller,
        prefetch: !!(meta && meta.prefetch)
      });
    }
    self.stats.requests++;
    if (meta && meta.prefetch) self.stats.prefetchRequests++;
    var fetchOpts = {
      mode: 'cors',
      headers: { Range: 'bytes=' + offset + '-' + end }
    };
    if (controller) fetchOpts.signal = controller.signal;
    /* Timeout por intervalo: Range pendurado (TV/rede) vira erro
       nomeado em vez de abertura infinita sem quadro. */
    var timer = controller ? setTimeout(function () {
      try { controller.abort(); } catch (e) { /* ok */ }
    }, 30000) : 0;
    function done() {
      if (timer) clearTimeout(timer);
      if (controller &&
          self.controllers.get(key) &&
          self.controllers.get(key).controller === controller)
        self.controllers.delete(key);
    }
    /* Promise.resolve().then: fetchFn que lança síncrono (ex.:
       Illegal invocation) vira rejeição tratada, não exceção
       solta fora do fluxo de erro da casca. */
    return Promise.resolve().then(function () {
      /* Abortado antes de lançar (seek/cancelar entre agendar
         e buscar): nem chama o fetch. */
      if (controller && controller.signal &&
          controller.signal.aborted) {
        var aerr = new Error('aborted');
        aerr.name = 'AbortError';
        throw aerr;
      }
      return self.fetchFn(self.url, fetchOpts);
    }).then(function (resp) {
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
        if (meta && meta.prefetch)
          self.stats.prefetchBytes += bytes.length;
        done();
        self._progress();
        return bytes;
      });
    }).catch(function (e) {
      done();
      if (e && e.name === 'AbortError' && meta && meta.prefetch &&
          !self.cancelled) {
        /* Seek abortou o prefetch (ou timeout dele): não é
           erro da demanda nem timeout da leitura do worker. */
        var perr = new Error('prefetch cancelado');
        perr.code = 'prefetch-cancelled';
        throw perr;
      }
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

  RangeReader.prototype._memoryPut = function (key, bytes, prefetched) {
    if (bytes.length > this.memoryCap) return;
    var old = this.memory.get(key);
    if (old) {
      this.memoryBytes -= old.length;
      this.memory.delete(key);
    }
    this.memory.set(key, bytes);
    this.memoryBytes += bytes.length;
    if (prefetched) this.prefetchedUnused.add(key);
    while (this.memoryBytes > this.memoryCap && this.memory.size) {
      var firstKey = this.memory.keys().next().value;
      var evicted = this.memory.get(firstKey);
      this.memoryBytes -= evicted.length;
      this.memory.delete(firstKey);
      if (this.prefetchedUnused.delete(firstKey)) {
        /* Adiantado despejado sem a demanda pedir: desperdício
           declarado (janela grande demais p/ o padrão real). */
        this.stats.prefetchWasted++;
        this.stats.prefetchWastedBytes += evicted.length;
      }
    }
  };

  /* OPFS grava demanda E prefetch (só bytes 206 conferidos,
     como antes), serializado numa fila por leitor: rajada de
     prefetch não vira N createWritable simultâneos brigando
     por quota/disco. Cache é bônus: erro não quebra a leitura. */
  RangeReader.prototype._opfsPut = function (offset, bytes) {
    if (!this.cache) return;
    var self = this;
    this._opfsChain = this._opfsChain.then(function () {
      if (self.cancelled) return null;
      return self.cache.put(self.url, offset, bytes);
    }).catch(function () { /* cache é bônus, não erro */ });
  };

  /* Carrega um intervalo (OPFS -> Range) com dedupe: demanda
     e prefetch do mesmo intervalo compartilham UM pedido.
     Retorna {promise, joined, wasPrefetch}. */
  RangeReader.prototype._load = function (offset, len, prefetch) {
    var self = this;
    var key = offset + '_' + len;
    var existing = self.inflight.get(key);
    if (existing) {
      return {
        promise: existing.promise,
        joined: true,
        wasPrefetch: existing.prefetch
      };
    }
    var entry = { promise: null, prefetch: prefetch, demanded: false };
    var generation = self.prefetchGeneration;
    var fromCache = self.cache
      ? self.cache.get(self.url, offset, len)
      : Promise.resolve(null);
    var promise = fromCache.then(function (cached) {
      if (cached && cached.length === len) {
        if (!prefetch) self.stats.cacheHits++;
        self._memoryPut(key, cached, prefetch);
        self._progress();
        return cached;
      }
      if (self.cancelled) {
        var cerr = new Error('leitura sob demanda cancelada');
        cerr.code = 'cancelled';
        throw cerr;
      }
      if (prefetch && !entry.demanded &&
          generation !== self.prefetchGeneration) {
        var perr = new Error('prefetch cancelado');
        perr.code = 'prefetch-cancelled';
        throw perr;
      }
      if (!prefetch) self.stats.cacheMisses++;
      return self._fetchRange(offset, len,
        { key: key, prefetch: prefetch }).then(function (bytes) {
        self._memoryPut(key, bytes, prefetch);
        self._opfsPut(offset, bytes);
        return bytes;
      });
    });
    entry.promise = promise;
    self.inflight.set(key, entry);
    function settle() {
      var cur = self.inflight.get(key);
      if (cur && cur.promise === promise) self.inflight.delete(key);
    }
    promise.then(settle, settle);
    return { promise: promise, joined: false, wasPrefetch: prefetch };
  };

  /* Detector sequencial + janela adaptativa. Só demanda conta
     (prefetch não se autoalimenta). Contígua = começa onde a
     anterior terminou, mesmo tamanho de bloco; qualquer outra
     leitura grande é seek: zera a sequência, janela volta ao
     mínimo e o adiantado da posição velha é cancelado.
     Leitura pequena (probe/setor/classificação) é neutra. */
  RangeReader.prototype._noteDemand = function (offset, len) {
    if (!this.prefetchEnabled || len < PREFETCH_MIN_UNIT) return;
    /* Contígua = começa onde a anterior terminou. O tamanho
       pode variar (bloco comprimido do CSO); bloco de disco é
       fixo em 256 KiB. */
    if (offset === this.seqEnd) {
      this.seqStreak++;
    } else if (this.seqEnd >= 0) {
      this._cancelPrefetch();
      this.prefetchWindow = PREFETCH_WINDOW_MIN;
      this.prefetchHitsSinceGrow = 0;
      this.seqStreak = 0;
    }
    this.seqEnd = offset + len;
    this.seqUnit = len;
  };

  RangeReader.prototype._notePrefetchHit = function () {
    this.stats.prefetchHits++;
    this.stats.waitPeriodPrefetchHits++;
    /* Janela cresce só com prova de uso: hits suficientes p/
       encher a janela atual dobram o adiantamento (teto 16). */
    this.prefetchHitsSinceGrow++;
    if (this.prefetchHitsSinceGrow >= this.prefetchWindow &&
        this.prefetchWindow < this.prefetchWindowMax) {
      this.prefetchWindow = Math.min(this.prefetchWindowMax,
        this.prefetchWindow * 2);
      this.prefetchHitsSinceGrow = 0;
    }
  };

  /* Agenda os próximos `prefetchWindow` blocos após a demanda
     corrente, pulando o que já está em memória (ou coberto),
     em voo ou na fila. Unidade = max(demanda, 256 KiB): bloco
     de disco já é 256 KiB exato; bloco CSO menor/variável é
     servido por cobertura do bloco adiantado. Chamado DEPOIS
     que a demanda resolve: o prefetch nunca compete com o
     miss que bloqueia o worker. */
  RangeReader.prototype._schedulePrefetch = function (offset, len) {
    if (!this.prefetchEnabled || this.cancelled) return;
    if (len < PREFETCH_MIN_UNIT || this.seqStreak < 1) return;
    if (!this.total) return; // sem tamanho conhecido, não adivinha
    var unit = Math.max(len, 256 * 1024);
    var base = offset + len;
    for (var i = 0; i < this.prefetchWindow; i++) {
      var next = base + i * unit;
      if (next >= this.total) break;
      var nextLen = Math.min(unit, this.total - next);
      var key = next + '_' + nextLen;
      if (this._memoryCover(next, nextLen) ||
          this.inflight.has(key) || this.prefetchQueued.has(key))
        continue;
      this.prefetchQueue.push(
        { offset: next, len: nextLen, key: key });
      this.prefetchQueued.add(key);
    }
    /* Fila limitada: se a demanda corre mais que o prefetch,
       o excesso mais distante cai (o próximo é o que importa)
       em vez de inundar o servidor com pedidos velhos. */
    var queueCap = Math.max(this.prefetchWindow,
      this.prefetchConcurrency) * 2;
    while (this.prefetchQueue.length > queueCap) {
      var dropped = this.prefetchQueue.pop();
      this.prefetchQueued.delete(dropped.key);
      this.stats.prefetchCancelled++;
    }
    this._pumpPrefetch();
  };

  RangeReader.prototype._pumpPrefetch = function () {
    var self = this;
    while (!self.cancelled &&
        self.prefetchInFlight < self.prefetchConcurrency &&
        self.prefetchQueue.length) {
      var item = self.prefetchQueue.shift();
      self.prefetchQueued.delete(item.key);
      if (self._memoryCover(item.offset, item.len) ||
          self.inflight.has(item.key))
        continue;
      self.prefetchInFlight++;
      var loaded = self._load(item.offset, item.len, true);
      loaded.promise.then(function () {
        self.prefetchInFlight--;
        self._pumpPrefetch();
      }, function (e) {
        self.prefetchInFlight--;
        /* Erro de prefetch é engolido de propósito: quem
           declara é a demanda quando pedir o intervalo. */
        if (!e || e.code !== 'prefetch-cancelled')
          self.stats.prefetchErrors++;
        self._pumpPrefetch();
      });
    }
  };

  RangeReader.prototype._noteWait = function (startedAt) {
    var ms = Math.max(0, this.nowFn() - startedAt);
    this.stats.waitReads++;
    this.stats.waitTotalMs += ms;
    if (ms > this.stats.waitMaxMs) this.stats.waitMaxMs = ms;
    this.stats.waitPeriodReads++;
    this.stats.waitPeriodTotalMs += ms;
    if (ms > this.stats.waitPeriodMaxMs)
      this.stats.waitPeriodMaxMs = ms;
  };

  /* Intervalo em memória que cobre [offset, offset+len) —
     exato ou maior (prefetch de 256 KiB servindo blocos CSO
     menores/variáveis). Varredura curta: teto de ~256 blocos. */
  RangeReader.prototype._memoryCover = function (offset, len) {
    var exact = this._memoryGet(offset + '_' + len);
    if (exact) return { key: offset + '_' + len, bytes: exact };
    var found = null;
    this.memory.forEach(function (bytes, key) {
      if (found) return;
      var sep = key.indexOf('_');
      var start = Number(key.slice(0, sep));
      var size = Number(key.slice(sep + 1));
      if (start <= offset && offset + len <= start + size)
        found = {
          key: key,
          bytes: bytes.subarray(offset - start, offset - start + len)
        };
    });
    if (found) this._memoryGet(found.key); // renova LRU do bloco
    return found;
  };

  /* Intervalo exato [offset, offset+len): memória (exato ou
     cobertura de prefetch) -> pedido em voo (coalescing) ->
     OPFS -> Range. É o que o core pede (bloco de 256 KiB,
     bloco comprimido do CSO, seção do PBP...). A espera total
     da demanda é o espera-disco (worker bloqueado). */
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
    var startedAt = self.nowFn();
    self._noteDemand(offset, len);
    var cover = self._memoryCover(offset, len);
    if (cover) {
      self.stats.cacheHits++;
      if (self.prefetchedUnused.delete(cover.key))
        self._notePrefetchHit();
      self._noteWait(startedAt);
      self._progress();
      self._schedulePrefetch(offset, len);
      return Promise.resolve(cover.bytes);
    }
    /* Coalescing: demanda dentro de um intervalo já em voo
       (prefetch ou outra demanda) espera o mesmo pedido em
       vez de duplicar o Range no servidor. */
    var joined = null;
    self.inflight.forEach(function (entry, key) {
      if (joined) return;
      var sep = key.indexOf('_');
      var start = Number(key.slice(0, sep));
      var size = Number(key.slice(sep + 1));
      if (start <= offset && offset + len <= start + size)
        joined = { entry: entry, start: start };
    });
    var load = joined
      ? { promise: joined.entry.promise, joined: true,
          wasPrefetch: joined.entry.prefetch }
      : self._load(offset, len, false);
    if (load.joined) {
      self.stats.coalesced++;
      if (joined) joined.entry.demanded = true;
      if (load.wasPrefetch) self._notePrefetchHit();
    }
    return load.promise.then(function (bytes) {
      self._noteWait(startedAt);
      self._schedulePrefetch(offset, len);
      if (!joined) return bytes;
      return bytes.subarray(offset - joined.start,
        offset - joined.start + len);
    }, function (e) {
      self._noteWait(startedAt);
      throw e;
    });
  };

  /* Soma os contadores de vários leitores (tracks do .cue). */
  function sumStats(readers) {
    var out = {
      requests: 0, range206: 0, bytesTransferred: 0,
      cacheHits: 0, cacheMisses: 0, errors: 0, total: 0,
      prefetchRequests: 0, prefetchBytes: 0, prefetchHits: 0,
      prefetchWasted: 0, prefetchWastedBytes: 0,
      prefetchCancelled: 0, prefetchErrors: 0, coalesced: 0,
      waitReads: 0, waitTotalMs: 0, waitMaxMs: 0
    };
    (readers || []).forEach(function (r) {
      var s = r.stats;
      out.requests += s.requests;
      out.range206 += s.range206;
      out.bytesTransferred += s.bytesTransferred;
      out.cacheHits += s.cacheHits;
      out.cacheMisses += s.cacheMisses;
      out.errors += s.errors;
      out.total += r.total || s.total || 0;
      out.prefetchRequests += s.prefetchRequests || 0;
      out.prefetchBytes += s.prefetchBytes || 0;
      out.prefetchHits += s.prefetchHits || 0;
      out.prefetchWasted += s.prefetchWasted || 0;
      out.prefetchWastedBytes += s.prefetchWastedBytes || 0;
      out.prefetchCancelled += s.prefetchCancelled || 0;
      out.prefetchErrors += s.prefetchErrors || 0;
      out.coalesced += s.coalesced || 0;
      out.waitReads += s.waitReads || 0;
      out.waitTotalMs += s.waitTotalMs || 0;
      if ((s.waitMaxMs || 0) > out.waitMaxMs)
        out.waitMaxMs = s.waitMaxMs;
    });
    out.waitAvgMs = out.waitReads
      ? out.waitTotalMs / out.waitReads : 0;
    return out;
  }

  /* Fecha o período do medidor de espera (overlay/log a cada
     ~1 s): média/pior do período + hits de prefetch nele, e
     zera os contadores de período de todos os leitores. */
  function takeWaitPeriod(readers) {
    var out = {
      reads: 0, totalMs: 0, avgMs: 0, maxMs: 0, prefetchHits: 0
    };
    (readers || []).forEach(function (r) {
      var s = r.stats;
      out.reads += s.waitPeriodReads || 0;
      out.totalMs += s.waitPeriodTotalMs || 0;
      if ((s.waitPeriodMaxMs || 0) > out.maxMs)
        out.maxMs = s.waitPeriodMaxMs;
      out.prefetchHits += s.waitPeriodPrefetchHits || 0;
      s.waitPeriodReads = 0;
      s.waitPeriodTotalMs = 0;
      s.waitPeriodMaxMs = 0;
      s.waitPeriodPrefetchHits = 0;
    });
    out.avgMs = out.reads ? out.totalMs / out.reads : 0;
    return out;
  }

  function formatMs(ms) {
    return ms.toFixed(ms < 10 ? 2 : 1).replace('.', ',');
  }

  /* Linha do medidor: espera-disco separada do emu/render/
     apres — é o tempo que o worker ficou bloqueado no disco. */
  function waitLine(period) {
    if (!period || !period.reads)
      return 'espera-disco: sem leitura no período';
    return 'espera-disco média ' + formatMs(period.avgMs) +
      ' ms · pior ' + formatMs(period.maxMs) + ' ms · ' +
      period.reads + ' leitura(s) no período · prefetch ' +
      period.prefetchHits + ' hits no período';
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
    var line = 'disco sob demanda: ' +
      formatMiB(stats.bytesTransferred) +
      ' de ' + formatMiB(stats.total) + ' MiB lidos (' + pct +
      '%) · ' + stats.range206 + ' respostas Range 206 · cache ' +
      stats.cacheHits + ' hits';
    if (stats.prefetchRequests || stats.prefetchHits)
      line += ' · prefetch ' + (stats.prefetchHits || 0) +
        ' hits (' + formatMiB(stats.prefetchBytes || 0) +
        ' MiB adiantados)';
    return line;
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
    takeWaitPeriod: takeWaitPeriod,
    waitLine: waitLine,
    statsLine: statsLine
  };

  global.DiscRange = api;
  if (typeof module !== 'undefined' && module.exports)
    module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
