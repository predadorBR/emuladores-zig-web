/* Emuladores Zig — BIOS do servidor HTTPS (web).
 *
 * Ao iniciar um jogo do catálogo (games.json), a BIOS de PS1/Saturn/
 * PS2/NeoGeo é procurada NO SERVIDOR do usuário, nesta ordem:
 *   1. pasta do jogo   (ex.: roms/ps1/bomberman/biox.bin)
 *   2. pasta do console (ex.: roms/ps1/biox.bin)
 * Nomes procurados: bios.bin, biox.bin, scph*.bin (PS1/PS2) e
 * neogeo.zip (NeoGeo). O conteúdo é validado (tamanho + assinatura,
 * os mesmos critérios dos loaders Zig) antes de aceitar; candidato
 * inválido é ignorado e a busca continua. BIOS válida é salva no
 * cache do navegador (OPFS/IndexedDB, via biosStore do app.js) e
 * reusada: nas próximas vezes um HEAD confere ETag/tamanho e, se
 * nada mudou, o corpo não é baixado de novo.
 *
 * Se o servidor não tiver a BIOS (ou estiver inacessível), vale o
 * fallback de sempre: a BIOS apontada uma vez em Ajuda/BIOS (que
 * também fica no mesmo cache). Sem nenhuma das duas, o erro é
 * claro, em pt-BR, dizendo onde procurou e o que fazer.
 *
 * NENHUMA BIOS vai dentro do pacote web: ela só é baixada sob
 * demanda do servidor do próprio usuário, ao clicar num jogo.
 *
 * Este arquivo é lógica pura + fetch injetável: roda no navegador
 * (global BiosServer, script clássico antes do app.js) e no Node
 * (module.exports) para os testes sintéticos em tests/ — nenhum
 * teste baixa BIOS de verdade.
 */
(function (global) {
  'use strict';

  var KiB = 1024, MiB = 1024 * 1024;

  /* Sistemas que pedem BIOS e os nomes procurados no servidor,
     em ordem de preferência dentro de cada pasta. */
  var BIOS_CANDIDATES = {
    ps1: ['bios.bin', 'biox.bin',
          'scph5501.bin', 'scph1001.bin', 'scph7001.bin',
          'scph7501.bin', 'scph9001.bin', 'scph101.bin',
          'ps1_bios.bin', 'psx_bios.bin'],
    saturn: ['bios.bin', 'biox.bin'],
    ps2: ['bios.bin', 'biox.bin',
          'scph39001.bin', 'scph50001.bin', 'scph70012.bin',
          'scph77001.bin', 'scph90001.bin', 'scph30001.bin',
          'scph10000.bin'],
    neogeo: ['neogeo.zip']
  };
  /* Sem BIOS, estes não bootam (PS1 tem HLE de reserva no core). */
  var BIOS_REQUIRED = { saturn: true, ps2: true, neogeo: true };
  var SYSTEM_LABEL = { ps1: 'PS1', saturn: 'Saturn', ps2: 'PS2', neogeo: 'NeoGeo' };
  /* Tamanho exato esperado (neogeo.zip varia: faixa plausível). */
  var EXPECTED_SIZE = { ps1: 512 * KiB, saturn: 512 * KiB, ps2: 4 * MiB };
  var NEOGEO_MIN = 8 * KiB, NEOGEO_MAX = 16 * MiB;

  function isBiosSystem(system) {
    return Object.prototype.hasOwnProperty.call(BIOS_CANDIDATES, system);
  }
  function biosRequired(system) { return !!BIOS_REQUIRED[system]; }
  function systemLabel(system) { return SYSTEM_LABEL[system] || String(system).toUpperCase(); }

  /* ---------- caminhos no servidor ---------- */

  function normalizeRomPath(rom) {
    return String(rom || '').replace(/\\/g, '/').replace(/^\/+/, '')
      .split('/').filter(function (s) { return s && s !== '.'; }).join('/');
  }

  /* Pasta do jogo e pasta do console a partir do rom do catálogo.
     roms/ps1/bomberman/x.bin -> jogo roms/ps1/bomberman, console roms/ps1
     roms/ps1/x.bin           -> as duas são roms/ps1 (sem duplicar)
     outro/x.bin              -> jogo outro, console roms/<sistema>     */
  function biosFolders(system, rom) {
    var parts = normalizeRomPath(rom).split('/');
    var gameDir = parts.slice(0, -1).join('/');
    var consoleDir;
    if (parts.length >= 2 && parts[0].toLowerCase() === 'roms') {
      consoleDir = parts[0] + '/' + parts[1];
    } else {
      consoleDir = 'roms/' + system;
    }
    var folders = [];
    if (gameDir) folders.push(gameDir);
    if (consoleDir && folders.indexOf(consoleDir) < 0) folders.push(consoleDir);
    return folders;
  }

  /* Lista ordenada de caminhos candidatos (relativos ao servidor):
     todos os nomes na pasta do jogo, depois todos na do console.
     biosPath explícito do catálogo (campo "bios", se um dia vier)
     entra na frente. */
  function candidatePaths(system, rom, explicitBios) {
    var names = BIOS_CANDIDATES[system] || [];
    var out = [];
    function push(p) { if (p && out.indexOf(p) < 0) out.push(p); }
    if (explicitBios) push(normalizeRomPath(explicitBios));
    var folders = biosFolders(system, rom);
    for (var f = 0; f < folders.length; f++) {
      for (var n = 0; n < names.length; n++) push(folders[f] + '/' + names[n]);
    }
    return out;
  }

  function biosUrl(server, path) {
    var base = String(server || '').replace(/\/+$/, '');
    var encoded = normalizeRomPath(path).split('/')
      .map(encodeURIComponent).join('/');
    return base + '/' + encoded;
  }

  /* ---------- validação por conteúdo ----------
     Mesmos critérios dos loaders Zig (ps1/loader.zig,
     ps2/loader.zig, neogeo/romset.zig): tamanho + assinatura.
     Retorna {ok:true} ou {ok:false, reason:'...'} em pt-BR. */

  function containsAscii(bytes, text) {
    var needle = [];
    for (var i = 0; i < text.length; i++) needle.push(text.charCodeAt(i));
    outer: for (var j = 0; j + needle.length <= bytes.length; j++) {
      for (var k = 0; k < needle.length; k++) {
        if (bytes[j + k] !== needle[k]) continue outer;
      }
      return true;
    }
    return false;
  }

  function isPs1Bios(bytes) {
    return bytes.length === 512 * KiB &&
      (containsAscii(bytes, 'Sony Computer Entertainment') ||
       containsAscii(bytes, 'Licensed by Sony'));
  }

  /* Nomes das entradas de um zip (cabeçalhos locais + diretório
     central), sem descomprimir nada. */
  function zipEntryNames(bytes) {
    var names = [];
    function u16(o) { return bytes[o] | (bytes[o + 1] << 8); }
    function u32(o) {
      return (bytes[o] | (bytes[o + 1] << 8) |
              (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0;
    }
    function readName(o, len) {
      var s = '';
      for (var i = 0; i < len && o + i < bytes.length; i++) {
        s += String.fromCharCode(bytes[o + i]);
      }
      return s.toLowerCase();
    }
    for (var i = 0; i + 30 <= bytes.length; i++) {
      if (bytes[i] !== 0x50 || bytes[i + 1] !== 0x4b) continue; // 'PK'
      var kind = bytes[i + 2], kind2 = bytes[i + 3];
      if (kind === 3 && kind2 === 4) {          // local file header
        var nameLen = u16(i + 26), extraLen = u16(i + 28);
        var compSize = u32(i + 18);
        if (nameLen > 0 && nameLen < 512) names.push(readName(i + 30, nameLen));
        // pula p/ o próximo cabeçalho quando os tamanhos são confiáveis
        var next = i + 30 + nameLen + extraLen + compSize;
        if (compSize > 0 && next > i && next < bytes.length) i = next - 1;
      } else if (kind === 1 && kind2 === 2) {   // central directory
        var cNameLen = u16(i + 28);
        if (cNameLen > 0 && cNameLen < 512) names.push(readName(i + 46, cNameLen));
        var cNext = i + 46 + cNameLen + u16(i + 30) + u16(i + 32);
        if (cNext > i && cNext < bytes.length) i = cNext - 1;
      }
    }
    return names;
  }

  function looksLikeHtml(bytes) {
    var head = '';
    for (var i = 0; i < Math.min(bytes.length, 64); i++) {
      head += String.fromCharCode(bytes[i]);
    }
    return /^\s*<(?:!doctype|html|head|body)/i.test(head);
  }

  function validateBios(system, bytes) {
    if (!bytes || !bytes.length) {
      return { ok: false, reason: 'arquivo vazio' };
    }
    if (looksLikeHtml(bytes)) {
      return { ok: false, reason: 'o servidor devolveu uma página HTML, não a BIOS' };
    }
    if (system === 'ps1') {
      if (bytes.length !== 512 * KiB) {
        return { ok: false, reason: 'tamanho ' + bytes.length +
          ' bytes, diferente dos 512 KiB da BIOS de PS1' };
      }
      if (!isPs1Bios(bytes)) {
        return { ok: false, reason: '512 KiB sem assinatura Sony — ' +
          'não parece BIOS de PS1 (pode ser a de Saturn)' };
      }
      return { ok: true };
    }
    if (system === 'ps2') {
      if (bytes.length === 512 * KiB) {
        return { ok: false, reason: '512 KiB: parece BIOS de PS1; ' +
          'PS2 pede BIOS de 4 MiB (ex.: scph39001.bin)' };
      }
      if (bytes.length !== 4 * MiB) {
        return { ok: false, reason: 'tamanho ' + bytes.length +
          ' bytes, diferente dos 4 MiB da BIOS de PS2' };
      }
      if (!containsAscii(bytes, 'Sony Computer Entertainment') ||
          !containsAscii(bytes, 'OSDSYS')) {
        return { ok: false, reason: '4 MiB sem assinatura Sony/OSDSYS — ' +
          'não parece BIOS de PS2' };
      }
      return { ok: true };
    }
    if (system === 'saturn') {
      if (bytes.length !== 512 * KiB) {
        return { ok: false, reason: 'tamanho ' + bytes.length +
          ' bytes, diferente dos 512 KiB da BIOS de Saturn (bios.bin)' };
      }
      if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
        return { ok: false, reason: 'é um zip, não a BIOS de Saturn (bios.bin)' };
      }
      if (isPs1Bios(bytes)) {
        return { ok: false, reason: '512 KiB com assinatura Sony — ' +
          'isso é BIOS de PS1, não de Saturn' };
      }
      var allSame = true;
      for (var i = 1; i < bytes.length; i++) {
        if (bytes[i] !== bytes[0]) { allSame = false; break; }
      }
      if (allSame) {
        return { ok: false, reason: 'arquivo todo zerado/preenchido, não é BIOS' };
      }
      return { ok: true };
    }
    if (system === 'neogeo') {
      if (bytes.length < NEOGEO_MIN || bytes.length > NEOGEO_MAX) {
        return { ok: false, reason: 'tamanho ' + bytes.length +
          ' bytes, fora do esperado p/ o neogeo.zip' };
      }
      if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) {
        return { ok: false, reason: 'não é um zip (sem assinatura PK) — ' +
          'NeoGeo pede o neogeo.zip' };
      }
      var names = zipEntryNames(bytes);
      var hasSfix = names.some(function (n) { return n.indexOf('sfix') >= 0; });
      var hasSm1 = names.some(function (n) { return n.indexOf('sm1') >= 0; });
      if (!hasSfix || !hasSm1) {
        return { ok: false, reason: 'zip sem sfix/sm1 dentro — ' +
          'não parece o neogeo.zip da BIOS' };
      }
      return { ok: true };
    }
    return { ok: false, reason: 'sistema sem BIOS conhecida: ' + system };
  }

  /* Tamanho plausível p/ descartar candidato já pelo HEAD/
     Content-Length, sem baixar o corpo. */
  function plausibleSize(system, size) {
    if (!size || size <= 0) return true; // sem informação: baixa e valida
    if (EXPECTED_SIZE[system]) return size === EXPECTED_SIZE[system];
    if (system === 'neogeo') return size >= NEOGEO_MIN && size <= NEOGEO_MAX;
    return true;
  }

  function expectedDescription(system) {
    switch (system) {
      case 'ps1': return 'bios.bin, biox.bin ou scph*.bin de 512 KiB';
      case 'saturn': return 'bios.bin ou biox.bin de 512 KiB';
      case 'ps2': return 'bios.bin, biox.bin ou scph*.bin de 4 MiB';
      case 'neogeo': return 'neogeo.zip';
      default: return 'BIOS';
    }
  }

  /* ---------- resolução: servidor -> cache -> apontada ----------
     opts: {
       system, rom, server, explicitBios?,
       fetchFn(url, {method}) -> Promise<Response-like>
         {ok, status, headers:{get(name)}, arrayBuffer()},
       store: { get(system)->Promise<{name,bytes,meta}|null>,
                set(system,name,bytes,meta)->Promise },
       onProgress(textoPtBr)?,
       timeoutMs?
     }
     Retorna {bytes, name, source:'servidor'|'cache'|'apontada',
              path?, attempts:[{path,resultado}]}
     ou {bytes:null, error:'...pt-BR...', attempts}.            */

  function headerOf(resp, name) {
    try {
      return resp && resp.headers && resp.headers.get
        ? resp.headers.get(name) : null;
    } catch (e) { return null; }
  }

  function fetchWithTimeout(fetchFn, url, method, timeoutMs) {
    var opts = { method: method, mode: 'cors' };
    if (typeof AbortController !== 'undefined' && timeoutMs > 0) {
      var ctl = new AbortController();
      opts.signal = ctl.signal;
      var timer = setTimeout(function () { ctl.abort(); }, timeoutMs);
      return fetchFn.call(global, url, opts).then(function (r) {
        clearTimeout(timer); return r;
      }, function (e) { clearTimeout(timer); throw e; });
    }
    return fetchFn.call(global, url, opts);
  }

  async function resolveServerBios(opts) {
    var system = opts.system;
    var label = systemLabel(system);
    /* fetchFn injetado solto (fetch nativo) exige receptor
       global — fetchWithTimeout chama com .call(global,...),
       igual ao disc-range.js. Não-função = sem rede (erro
       claro no fluxo), nunca TypeError cru. */
    var fetchFn = typeof opts.fetchFn === 'function'
      ? opts.fetchFn
      : function () {
          return Promise.reject(new Error('fetch indisponível'));
        };
    var store = opts.store;
    var progress = opts.onProgress || function () {};
    var timeoutMs = opts.timeoutMs == null ? 30000 : opts.timeoutMs;
    var attempts = [];
    var paths = candidatePaths(system, opts.rom, opts.explicitBios);
    var folders = biosFolders(system, opts.rom);

    /* Cache atual (BIOS do servidor de outra vez OU apontada):
       só vale se o conteúdo ainda valida p/ este sistema. */
    var cached = null;
    if (store) {
      try { cached = await store.get(system); } catch (e) { cached = null; }
      if (cached && !validateBios(system, cached.bytes).ok) {
        attempts.push({ path: '(cache)', resultado: 'BIOS salva inválida p/ ' +
          label + ' (' + validateBios(system, cached.bytes).reason + '), ignorada' });
        cached = null;
      }
    }

    var headSupported = true;
    var networkErrors = 0;

    for (var i = 0; i < paths.length; i++) {
      var path = paths[i];
      var url = biosUrl(opts.server, path);
      progress('procurando BIOS de ' + label + ' no servidor: ' + path + '…');

      /* 1) HEAD barato: 404 pula, tamanho errado pula, e se for o
            mesmo arquivo já em cache (ETag/tamanho), nem baixa. */
      var head = null;
      if (headSupported) {
        try {
          head = await fetchWithTimeout(fetchFn, url, 'HEAD', timeoutMs);
        } catch (e) {
          networkErrors++;
          attempts.push({ path: path, resultado: 'erro de rede (' + e.message + ')' });
          continue;
        }
        if (head.status === 404 || head.status === 410) {
          attempts.push({ path: path, resultado: 'não existe (HTTP ' + head.status + ')' });
          continue;
        }
        if (head.status === 405 || head.status === 501) {
          headSupported = false; // servidor sem HEAD: sonda com GET
          head = null;
        } else if (!head.ok) {
          attempts.push({ path: path, resultado: 'HTTP ' + head.status });
          continue;
        }
      }
      if (head) {
        var headSize = Number(headerOf(head, 'content-length')) || 0;
        if (!plausibleSize(system, headSize)) {
          attempts.push({ path: path, resultado: 'tamanho ' + headSize +
            ' bytes não bate com a BIOS de ' + label + ', ignorado sem baixar' });
          continue;
        }
        var headType = String(headerOf(head, 'content-type') || '');
        if (/text\/html/i.test(headType)) {
          attempts.push({ path: path, resultado: 'servidor devolveu HTML, ignorado' });
          continue;
        }
        var etag = headerOf(head, 'etag');
        var lastMod = headerOf(head, 'last-modified');
        if (cached && cached.meta && cached.meta.source === 'servidor' &&
            cached.meta.path === path &&
            ((etag && cached.meta.etag === etag) ||
             (!etag && lastMod && cached.meta.lastModified === lastMod) ||
             (!etag && !lastMod && headSize > 0 &&
              cached.bytes.length === headSize))) {
          attempts.push({ path: path, resultado: 'igual à do cache (HEAD), sem baixar de novo' });
          return { bytes: cached.bytes, name: cached.name,
                   source: 'cache', path: path, attempts: attempts };
        }
      }

      /* 2) GET + validação de conteúdo. */
      var resp;
      try {
        resp = await fetchWithTimeout(fetchFn, url, 'GET', timeoutMs);
      } catch (e) {
        networkErrors++;
        attempts.push({ path: path, resultado: 'erro de rede (' + e.message + ')' });
        continue;
      }
      if (resp.status === 404 || resp.status === 410) {
        attempts.push({ path: path, resultado: 'não existe (HTTP ' + resp.status + ')' });
        continue;
      }
      if (!resp.ok) {
        attempts.push({ path: path, resultado: 'HTTP ' + resp.status });
        continue;
      }
      var declared = Number(headerOf(resp, 'content-length')) || 0;
      if (!plausibleSize(system, declared)) {
        attempts.push({ path: path, resultado: 'tamanho ' + declared +
          ' bytes não bate com a BIOS de ' + label + ', ignorado' });
        continue;
      }
      var bytes;
      try {
        bytes = new Uint8Array(await resp.arrayBuffer());
      } catch (e) {
        networkErrors++;
        attempts.push({ path: path, resultado: 'falha ao baixar (' + e.message + ')' });
        continue;
      }
      var verdict = validateBios(system, bytes);
      if (!verdict.ok) {
        attempts.push({ path: path, resultado: 'inválida: ' + verdict.reason });
        continue;
      }

      /* 3) Válida: salva no cache do navegador e usa. */
      var name = path.split('/').pop();
      var meta = {
        source: 'servidor', path: path, url: url,
        etag: headerOf(resp, 'etag'),
        lastModified: headerOf(resp, 'last-modified'),
        size: bytes.length
      };
      if (store) {
        try { await store.set(system, name, bytes, meta); }
        catch (e) { /* sem cache: usa mesmo assim, declarado no attempts */
          attempts.push({ path: path, resultado: 'válida, mas não deu p/ salvar no cache (' + e.message + ')' });
        }
      }
      attempts.push({ path: path, resultado: 'BIOS válida baixada do servidor' });
      return { bytes: bytes, name: name, source: 'servidor',
               path: path, attempts: attempts };
    }

    /* Servidor não entregou: fallback p/ a BIOS já salva
       (apontada uma vez, ou baixada do servidor antes). */
    if (cached) {
      var fromServer = cached.meta && cached.meta.source === 'servidor';
      attempts.push({ path: '(cache)', resultado: 'usando a BIOS já salva no navegador' });
      return { bytes: cached.bytes, name: cached.name,
               source: fromServer ? 'cache' : 'apontada',
               path: fromServer ? cached.meta.path : null,
               attempts: attempts };
    }

    var where = folders.map(function (f) { return f + '/'; }).join(' e ');
    var netNote = networkErrors > 0
      ? ' O servidor não respondeu em ' + networkErrors + ' tentativa(s) ' +
        '(rede/CORS/timeout).'
      : '';
    return {
      bytes: null,
      attempts: attempts,
      error: 'BIOS de ' + label + ' não encontrada: procurei ' +
        expectedDescription(system) + ' em ' + where + ' no servidor ' +
        String(opts.server || '').replace(/\/+$/, '') +
        ' e não há BIOS apontada salva no navegador.' + netNote +
        ' Coloque o arquivo numa dessas pastas do servidor ou aponte ' +
        'uma vez em Ajuda/BIOS e abra o jogo de novo.'
    };
  }

  var api = {
    BIOS_CANDIDATES: BIOS_CANDIDATES,
    isBiosSystem: isBiosSystem,
    biosRequired: biosRequired,
    systemLabel: systemLabel,
    normalizeRomPath: normalizeRomPath,
    biosFolders: biosFolders,
    candidatePaths: candidatePaths,
    biosUrl: biosUrl,
    validateBios: validateBios,
    plausibleSize: plausibleSize,
    expectedDescription: expectedDescription,
    zipEntryNames: zipEntryNames,
    resolveServerBios: resolveServerBios
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.BiosServer = api;
})(typeof window !== 'undefined' ? window : globalThis);
