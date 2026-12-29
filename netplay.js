/* Emuladores Zig — netplay lockstep P2P (cliente web).
 *
 * Transporte POR SALA (2026-12-25): o host escolhe no create
 * 'udp' (UDP puro, só nativo) ou 'webrtc' (web+nativo). A web só
 * fala WebRTC: cria sempre sala WebRTC (client:'web',
 * transports:['webrtc'], transport:'webrtc') e NÃO entra em sala
 * UDP puro (servidor recusa 'transport-incompatible'; a lista
 * mostra badge UDP puro/WebRTC e desabilita o Entrar). Os INPUTS
 * vão por WebRTC DataChannel direto entre os jogadores (P2P); o
 * websocket é SÓ sinalização e salas. Sala pública traz
 * transport (escolhido) + effectiveTransport (valendo:
 * webrtc|relay-fallback|relay-legacy p/ a web). Fallback relay
 * pelo websocket só quando o P2P falha de verdade e sempre
 * DECLARADO na UI (effectiveTransport:'relay-fallback').
 *
 * Transferência temporária do jogo (2026-12-25): o host anuncia
 * metadados + SHA-256 pelo 'ctl'; guest sem o jogo (ou com hash
 * diferente) pede e recebe os bytes por um DataChannel 'game'
 * confiável/ordenado, SEPARADO dos inputs, só em memória da
 * sessão (nada em localStorage/IndexedDB/OPFS/Recentes). Limite
 * de 50 MiB: acima disso a transferência é bloqueada dos dois
 * lados e o guest precisa abrir o mesmo arquivo local (o erro
 * mostra tamanho + SHA-256 esperado). Websocket continua só
 * salas/sinalização: sem P2P (fallback relay) não há transferência.
 *
 * Canais por peer (mesh completa: um RTCPeerConnection por outro
 * jogador; sessão web de 2..8 jogadores — sala nasce com
 * maxPlayers escolhido pelo host, padrão 2, e o jogo só começa
 * com a sala cheia, hello de TODOS conferido e o host mandando
 * start p/ cada guest; cada um manda o seu input p/ todos):
 *   'ctl'    confiável/ordenado: hello, start, delay, resend, bye,
 *            game-meta/game-request/game-ready/game-error
 *   'game'   confiável/ordenado: chunks NGC1 do jogo temporário
 *            (só guest sem jogo/hash diferente, até 50 MiB)
 *   'inputs' unordered + maxRetransmits:0: pacotes NPK2 (NPK1 legado aceito) e ping/pong.
 *            Perda não trava nem dessincroniza: cada NPK2 repete os
 *            últimos 8 inputs (core) e, se o buraco passar disso, o
 *            receptor pede resend pelo ctl e o emissor reenvia do
 *            anel local de pacotes. Stall, nunca input inventado.
 *
 * A sessão lockstep (ring, stall, hash de desync) mora no core Zig
 * (src/core/netplay*.zig, exports emu_netplay_*). Aqui: salas,
 * sinalização, DataChannel, ping/RTT por jogador, delay
 * adaptativo opcional (manual 1..8 também) e modelo do overlay.
 * Roda na thread principal (RTCPeerConnection não existe em
 * worker): no modo worker o core é remoto (remoteCore via
 * postMessage) e os pacotes cruzam main<->worker; no single-thread
 * o core é direto. No Node (testes) RTC é injetado/simulado.
 */
(function (global) {
  'use strict';

  var FRAME_MS = 1000 / 60;
  var DEFAULT_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  /* Menor delay (quadros) que cobre RTT/2 + jitter — mesma conta
     do core (netplay.recommendedDelay): 16 ms->1, 50->2, 100->3. */
  function recommendedDelay(rttMs, jitterMs, minFrames, maxFrames) {
    var min = minFrames == null ? 1 : minFrames;
    var max = maxFrames == null ? 8 : maxFrames;
    var need = (rttMs || 0) / 2 + (jitterMs || 0);
    var delay = Math.ceil(need / FRAME_MS);
    return Math.max(min, Math.min(max, delay));
  }

  function clampDelay(n) {
    n = parseInt(n, 10);
    return Number.isInteger(n) ? Math.max(1, Math.min(8, n)) : 2;
  }

  /* Jogadores da sessão web: 2..8 (malha WebRTC completa: até
     7 RTCPeerConnections por navegador; core e servidor aceitam
     8 — emu_netplay_*_n). Padrão 2 p/ não mudar o fluxo de quem
     só clica em criar. Sala acima de 8 é recusada, nunca truncada. */
  var WEB_MAX_PLAYERS = 8;
  function clampPlayerCount(n) {
    n = parseInt(n, 10);
    return Number.isInteger(n)
      ? Math.max(2, Math.min(WEB_MAX_PLAYERS, n)) : 2;
  }

  /* Sistemas com netplay lockstep e teto de jogadores de cada
     um (pads que o core lê): SNES/NES 2..8; arcades Konami
     (TMNT) e Capcom CPS1 até 4; Neo Geo, Galaga, UMK3, PS1 e
     Saturn (2 pads digitais, sem multitap), NDS e PSP (controle
     compartilhado do console único) são 2P. Sala nasce do jogo aberto: maxPlayers acima do teto
     do sistema é recusado claro (aqui, no core wasm e no
     servidor), nunca truncado. Web só fala WebRTC (dropdown
     travado na UI); UDP puro é só do cliente nativo. */
  var SYSTEM_MAX_PLAYERS = {
    snes: 8, nes: 8, konami: 4, capcom: 4, n64: 4,
    neogeo: 2, galaga: 2, umk3: 2, ps1: 2, saturn: 2, nds: 2, psp: 2, megadrive: 2
  };
  var SYSTEM_ALIASES = {
    'neo-geo': 'neogeo', 'neo_geo': 'neogeo',
    cps1: 'capcom', 'capcom-cps1': 'capcom',
    tmnt: 'konami', 'konami-tmnt': 'konami',
    md: 'megadrive', genesis: 'megadrive', megadriver: 'megadrive',
    z64: 'n64', v64: 'n64'
  };
  var NETPLAY_SYSTEMS_LABEL =
    'SNES/NES (até 8P), N64 (até 4P), Mega Drive/PS1/Saturn/NDS/PSP (2P) e arcades Konami/Capcom ' +
    '(até 4P), Neo Geo/Galaga/UMK3 (2P)';
  function normalizeSystem(system) {
    var s = String(system || '').trim().toLowerCase();
    return SYSTEM_ALIASES[s] || s;
  }
  function systemMaxPlayers(system) {
    var cap = SYSTEM_MAX_PLAYERS[normalizeSystem(system)];
    return cap == null ? null : cap;
  }
  function isNetplaySystem(system) {
    return systemMaxPlayers(system) != null;
  }
  /* Identidade de instância p/ a proteção "uma sala por
     instância" do servidor (clientId): a página gera 1x e passa
     em opts.clientId p/ toda sessão dela (outra aba tem a sua);
     sem opts, cada NetplaySession gera a sua (testes simulam
     vários peers no mesmo processo). Não é conta nem persiste. */
  function makeClientId() {
    {
      var rand = '';
      try {
        var buf = new Uint8Array(9);
        (typeof crypto !== 'undefined' && crypto.getRandomValues)
          ? crypto.getRandomValues(buf)
          : buf.forEach(function (_, i) {
              buf[i] = Math.floor(Math.random() * 256);
            });
        buf.forEach(function (b) {
          rand += b.toString(16).padStart(2, '0');
        });
      } catch (e) {
        rand = Math.random().toString(16).slice(2, 20);
      }
      return 'web-' + rand;
    }
  }

  /* Delay automático (checkbox Auto; manual 1..8 é escolha do
     host): média de 1 MINUTO das amostras (RTT/jitter/perda/
     stalls do pior peer). O valor vigente fica FIXADO entre
     recálculos — nunca muda por frame/segundo/amostra; só no
     fechamento da janela de 60 s ele recalcula pela média e
     fixa o próximo valor por mais 1 minuto. A aplicação usa o
     mecanismo existente do core (requestDelay/requestManualDelay:
     subir segura via buffer, descer libera quadros extras, input
     já enviado nunca é reetiquetado — sem dessincronizar). */
  var AUTO_DELAY_WINDOW_MS = 60000;
  /* ESTABILIZAÇÃO AUTOMÁTICA (descoberta do Abner, 2026-12-29):
   * pausar o host por um tempo e despausar estabilizava a conexão
   * em 1-3 tentativas, sem desync/save-load infinito. Automatizado
   * aqui, SÓ na sessão (netplay.js): ao fim da barreira de sync
   * (entrada/resync) o host pausa todos no mesmo quadro, espera,
   * retoma e OBSERVA hash/stalls/avanço; se oscilar, repete até
   * 3 tentativas e desiste declarando (nunca loop infinito).
   * Pacing/worker/app intocados. */
  var STABILIZE_DEFAULTS = {
    maxAttempts: 3, pauseMs: 1500, observeMs: 2500,
    observeFrames: 120, stallBudget: 90
  };
  function AdaptiveDelayController(opts) {
    opts = opts || {};
    this.min = opts.min || 1;
    this.max = opts.max || 8;
    this.current = clampDelay(opts.initial || 2);
    this.windowMs = opts.windowMs > 0 ? opts.windowMs : AUTO_DELAY_WINDOW_MS;
    this.recommended = this.current;
    this.pendingRecommended = this.current;
    this.lastReason = 'inicial (fixado até o recálculo de 1 min)';
    this._resetWindow(null);
  }
  AdaptiveDelayController.prototype._resetWindow = function (nowMs) {
    this._windowStart = nowMs == null ? null : nowMs;
    this._samples = 0;
    this._sumRtt = 0;
    this._sumJitter = 0;
    this._sumLoss = 0;
    this._stalls = 0;
  };
  AdaptiveDelayController.prototype.resetWindow = function (nowMs) {
    this._resetWindow(nowMs == null ? null : nowMs);
    this.pendingRecommended = this.current;
    this.recommended = this.current;
  };
  /* Valor que a média da janela atual pediria (prévia; só vira
     vigente no fechamento da janela). */
  AdaptiveDelayController.prototype._fromAverages = function () {
    if (!this._samples) return this.current;
    var avgRtt = this._sumRtt / this._samples;
    var avgJitter = this._sumJitter / this._samples;
    var avgLoss = this._sumLoss / this._samples;
    var rec = recommendedDelay(avgRtt, avgJitter, this.min, this.max);
    var reason = 'média de 1 min (RTT ' + Math.round(avgRtt) +
      ' ms, jitter ' + Math.round(avgJitter) + ' ms)';
    if (avgLoss >= 0.05) { rec += 1; reason += ' + perda'; }
    if (avgLoss >= 0.2) { rec += 1; reason += ' alta'; }
    if (this._stalls > 0 && rec <= this.current) {
      rec = this.current + 1; reason += ' + stall na janela';
    }
    return { delay: Math.max(this.min, Math.min(this.max, rec)),
      reason: reason };
  };
  AdaptiveDelayController.prototype.observe = function (sample, nowMs) {
    sample = sample || {};
    var now = (typeof nowMs === 'number' && isFinite(nowMs)) ? nowMs
      : (typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (this._windowStart == null) this._windowStart = now;
    this._samples++;
    this._sumRtt += sample.rttMs || 0;
    this._sumJitter += sample.jitterMs || 0;
    this._sumLoss += sample.lossRatio || 0;
    this._stalls += Math.max(0, sample.stallsDelta || 0);
    this.pendingRecommended = this._fromAverages().delay;
    if (now - this._windowStart >= this.windowMs) {
      var calc = this._fromAverages();
      this.current = calc.delay;
      this.recommended = this.current;
      this.pendingRecommended = this.current;
      this.lastReason = calc.reason;
      this._resetWindow(now);
    }
    return this.current;
  };
  /* ms até o próximo recálculo (null = janela ainda não abriu). */
  AdaptiveDelayController.prototype.nextRecalcInMs = function (nowMs) {
    if (this._windowStart == null) return null;
    var now = (typeof nowMs === 'number' && isFinite(nowMs)) ? nowMs
      : (typeof performance !== 'undefined' ? performance.now() : Date.now());
    return Math.max(0, this.windowMs - (now - this._windowStart));
  };
  AdaptiveDelayController.prototype.setManual = function (frames) {
    this.current = clampDelay(frames);
    this.recommended = this.current;
    this.pendingRecommended = this.current;
    this.lastReason = 'manual';
    this._resetWindow(null);
    return this.current;
  };
  /* Fixa o valor vigente (negociado/adotado do host) e reabre a
     janela: o próximo recálculo é daqui a 1 minuto. */
  AdaptiveDelayController.prototype.pin = function (frames, nowMs) {
    this.current = clampDelay(frames);
    this.recommended = this.current;
    this.pendingRecommended = this.current;
    this._resetWindow(nowMs == null ? null : nowMs);
    return this.current;
  };

  /* Qualidade p/ overlay (cor + texto, nunca só cor). */
  function qualityOf(rttMs, jitterMs, lossRatio) {
    if (rttMs == null || !(rttMs >= 0)) return { label: 'sem dados', cls: 'unknown' };
    if (rttMs <= 60 && (jitterMs || 0) <= 15 && (lossRatio || 0) < 0.02) {
      return { label: 'boa', cls: 'good' };
    }
    if (rttMs <= 140 && (jitterMs || 0) <= 40 && (lossRatio || 0) < 0.08) {
      return { label: 'ok', cls: 'ok' };
    }
    return { label: 'ruim', cls: 'bad' };
  }

  /* Transporte por sala (web): só WebRTC. Normaliza sala/mensagem
     do servidor (inclusive servidor antigo que dizia 'p2p') p/
     {transport escolhido, effectiveTransport valendo} e o badge
     da lista de salas. Sala UDP puro: web não entra (motivo). */
  var WEB_TRANSPORTS = ['webrtc'];
  var LOCAL_NETPLAY_URL = 'ws://127.0.0.1:3000/netplay';

  /* URL do servidor de salas. GitHub Pages é estático: NÃO tem
     websocket em wss://<usuario>.github.io/netplay. O padrão
     antigo (mesma origem em qualquer https) fazia exatamente
     isso e a conexão falhava antes de listar sala. No Pages o
     padrão útil é o servidor local do próprio PC
     (ws://127.0.0.1:3000/netplay; loopback é exceção de
     conteúdo misto nos navegadores). Para outro jogador fora
     da máquina/rede, o campo continua configurável p/ um
     wss:// público atrás de proxy TLS/túnel — e pode vir na
     URL da página: ?netplay=wss%3A%2F%2Fhost%2Fnetplay.
     HTTPS fora do Pages mantém mesma origem (proxy reverso). */
  function isGithubPagesHost(hostname) {
    return /(^|\.)github\.io$/i.test(String(hostname || ''));
  }
  function parseNetplayUrl(value) {
    var raw = String(value == null ? '' : value).trim();
    if (!raw) return null;
    try {
      var u = new URL(raw);
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
      if (!u.hostname) return null;
      return u;
    } catch (e) { return null; }
  }
  function isStaleGithubPagesNetplayUrl(value) {
    var u = parseNetplayUrl(value);
    return !!(u && isGithubPagesHost(u.hostname) &&
      (u.pathname === '/netplay' || u.pathname === '/netplay/'));
  }
  function normalizeNetplayUrl(value, pageLocation) {
    var raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    var parsed = parseNetplayUrl(raw);
    if (parsed) {
      return isStaleGithubPagesNetplayUrl(raw)
        ? LOCAL_NETPLAY_URL : raw;
    }
    /* Aceita host[:porta][/caminho] colado sem esquema. Loopback
       e página http usam ws; host público em página https usa
       wss (o navegador bloquearia ws público como misto). */
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /\s/.test(raw)) return raw;
    var hostPart = raw.split('/')[0].toLowerCase();
    var loopback = hostPart === 'localhost' ||
      hostPart.indexOf('localhost:') === 0 ||
      hostPart === '127.0.0.1' || hostPart.indexOf('127.0.0.1:') === 0 ||
      hostPart === '[::1]' || hostPart.indexOf('[::1]:') === 0;
    var https = pageLocation && pageLocation.protocol === 'https:';
    var scheme = https && !loopback ? 'wss://' : 'ws://';
    var withScheme = scheme + raw;
    if (!/\/netplay\/?($|[?#])/.test(withScheme)) {
      withScheme = withScheme.replace(/\/?$/, '') + '/netplay';
    }
    return parseNetplayUrl(withScheme) ? withScheme : raw;
  }
  function defaultNetplayUrl(pageLocation, savedUrl, search) {
    var loc = pageLocation || {};
    var fromQuery = '';
    try {
      var params = new URLSearchParams(
        typeof search === 'string' ? search : (loc.search || ''));
      fromQuery = params.get('netplay') || params.get('netplay-url') ||
        params.get('servidor-netplay') || '';
    } catch (e) { fromQuery = ''; }
    if (fromQuery) {
      var queryUrl = normalizeNetplayUrl(fromQuery, loc);
      if (parseNetplayUrl(queryUrl)) return queryUrl;
    }
    if (savedUrl && !isStaleGithubPagesNetplayUrl(savedUrl)) {
      var saved = normalizeNetplayUrl(savedUrl, loc);
      if (parseNetplayUrl(saved)) return saved;
    }
    if (isGithubPagesHost(loc.hostname)) return LOCAL_NETPLAY_URL;
    if (loc.protocol === 'https:' && loc.host) {
      return 'wss://' + loc.host + '/netplay';
    }
    return LOCAL_NETPLAY_URL;
  }
  function netplayConnectionErrorText(url) {
    if (isStaleGithubPagesNetplayUrl(url)) {
      return 'GitHub Pages não tem servidor de salas: use ' +
        LOCAL_NETPLAY_URL + ' (servidor local) ou um wss:// público configurado';
    }
    return 'erro de conexão com o servidor de salas ' + String(url || '') +
      ' (ele está rodando? no Pages use o servidor local ' +
      LOCAL_NETPLAY_URL + ' ou um wss:// público atrás de proxy TLS)';
  }
  function normalizeRoomTransport(room) {
    room = room || {};
    var chosen = room.transport === 'p2p' ? 'webrtc' : (room.transport || null);
    var effective = room.effectiveTransport === 'p2p' ? 'webrtc'
      : (room.effectiveTransport || chosen);
    return { transport: chosen, effectiveTransport: effective };
  }
  function transportLabel(effective, chosen) {
    if (effective === 'webrtc') return 'WebRTC P2P DataChannel';
    if (effective === 'udp') return 'UDP puro P2P';
    if (effective === 'relay-fallback') {
      return 'relay (fallback: ' +
        (chosen === 'udp' ? 'UDP puro' : 'WebRTC') + ' falhou)';
    }
    if (effective === 'relay-legacy') return 'relay (cliente legado)';
    return 'conectando…';
  }
  /* Salas visíveis p/ a web: UDP puro é invisível na lista web
     (só app nativo cria/vê/entra); WebRTC e relay legado aparecem.
     Defesa em profundidade: servidor também filtra p/ client web
     e recusa join/create UDP com transport-incompatible. */
  function visibleRoomsForWeb(rooms) {
    return (rooms || []).filter(function (room) {
      return roomTransportBadge(room).canJoinWeb;
    });
  }
  function roomTransportBadge(room) {
    var t = normalizeRoomTransport(room);
    if (t.transport === 'udp') {
      return { transport: 'udp', effectiveTransport: t.effectiveTransport,
        label: 'UDP puro', cls: 'udp', canJoinWeb: false,
        reason: 'sala UDP puro não aceita web — escolha uma sala WebRTC' };
    }
    if (t.transport === 'webrtc') {
      return { transport: 'webrtc', effectiveTransport: t.effectiveTransport,
        label: t.effectiveTransport === 'relay-fallback'
          ? 'WebRTC (relay fallback)' : 'WebRTC',
        cls: 'webrtc', canJoinWeb: true, reason: '' };
    }
    return { transport: t.transport || 'relay-legacy',
      effectiveTransport: t.effectiveTransport || 'relay-legacy',
      label: 'relay legado', cls: 'relay', canJoinWeb: true, reason: '' };
  }

  /* Top Gear Fullscreen (câmera por jogador, ETAPA2N): linha
     pura do overlay. info.topGear vem do core wasm
     (exports emu_netplay_topgear/camera/hash_suspect): candidata
     detectada por CRC, slot = jogador local, câmera aplicada
     só com o contrato do núcleo presente — sem ele declara,
     nunca finge. Suspeita (hash sim, nível A) ≠ desync
     (pelhero, nível B): textos distintos. null = jogo comum. */
  function topGearLine(info) {
    var tg = (info && info.topGear) || null;
    if (!tg || !tg.candidate) return null;
    var slot = tg.cameraSlot == null || tg.cameraSlot < 0
      ? (info.player == null ? -1 : info.player) : tg.cameraSlot;
    var text = 'Top Gear fullscreen · câmera ' +
      (slot >= 0 ? 'piloto index ' + slot
        : 'aguardando slot') +
      (tg.cameraApplied ? '' : ' · câmera NÃO aplicada (contrato do núcleo ausente)') +
      (tg.modeApplied ? ' · hash simB/pelheroB (20 slots)' : ' · hash dois níveis não ligado');
    var cls = tg.cameraApplied && tg.modeApplied ? 'good' : 'bad';
    if (info.desyncFrame != null && info.desyncFrame >= 0) {
      text += ' · DESYNC no quadro ' + info.desyncFrame;
      cls = 'bad';
    } else if (tg.hashSuspect) {
      text += ' · suspeita de hash (simB)' +
        (tg.hashSuspectFrame >= 0 ? ' no quadro ' + tg.hashSuspectFrame : '') +
        ' — conferindo pelheroB';
      cls = 'ok';
    }
    return { player: -3, cls: cls, text: text };
  }

  /* Modelo puro do overlay vertical (testável sem DOM), formato
     pedido: topo "delay 3F", lista "1 - 10ms" / "2 - 15ms" por
     jogador (latência = RTT do ping até aquele jogador; local =
     0ms), e abaixo a linha de transporte/stalls (relay fallback
     continua declarado) + Top Gear quando houver. */
  function overlayModel(info) {
    info = info || {};
    var lines = [{
      player: -1, cls: 'meta',
      text: 'delay ' + (info.delay || '?') + 'F'
    }];
    var players = (info.players || []).slice().sort(function (a, b) {
      return a.player - b.player;
    });
    players.forEach(function (p) {
      var q = p.local ? { label: 'local', cls: 'good' }
        : qualityOf(p.rttMs, p.jitterMs, p.lossRatio);
      var ms = p.local ? 0 : (p.rttMs == null ? null : Math.round(p.rttMs));
      lines.push({
        player: p.player,
        cls: q.cls,
        text: (p.player + 1) + ' - ' + (ms == null ? '…ms' : ms + 'ms')
      });
    });
    lines.push({
      player: -2,
      cls: 'meta',
      text: (info.delayMode === 'manual' ? 'manual' : 'auto (média 1 min)') +
        ' · ' + transportLabel(
          info.effectiveTransport || info.transport,
          info.roomTransport || info.transport) +
        (info.stalls != null ? ' · stalls ' + info.stalls : '')
    });
    if (info.transfer && info.transfer.text) {
      lines.push({ player: -4, cls: 'transfer',
        text: info.transfer.text });
    }
    var tgLine = topGearLine(info);
    if (tgLine) lines.push(tgLine);
    return lines;
  }

  /* Espelho JS do hello (24 B) só p/ leitura/UI/teste. */
  function decodeHello(bytes) {
    if (!bytes || bytes.length < 24) return null;
    var magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (magic !== 'NPH1') return null;
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      version: bytes[4],
      playerCount: bytes[5],
      delayFrames: bytes[6],
      checkFramebuffer: bytes[7] !== 0,
      stateSync: bytes[12] !== 0,
      systemId: view.getUint16(8, true),
      gameHash: view.getBigUint64(16, true).toString(16).padStart(16, '0')
    };
  }
  function isSyncBytes(bytes) {
    return !!bytes && bytes.length >= 64 &&
      bytes[0] === 0x4e && bytes[1] === 0x53 &&
      bytes[2] === 0x59 && bytes[3] === 0x31; // 'NSY1'
  }
  function isHello(bytes) {
    return bytes && bytes.length >= 4 &&
      bytes[0] === 0x4e && bytes[1] === 0x50 && bytes[2] === 0x48 && bytes[3] === 0x31;
  }
  /* Cabeçalho do pacote de inputs do core (src/core/netplay.zig):
     NPK2 (atual, 56 B): player [5], count [6], seq u32 [8],
     frame u32 LE [32..36]. NPK1 (legado, 40 B): frame u64 [8..16].
     Inputs cobrem frame-count+1 .. frame (redundância do core).
     Sem reconhecer o NPK2, resend/detecção de buraco morrem. */
  function parseInputPacket(bytes) {
    if (!bytes || bytes.length < 40) return null;
    if (!(bytes[0] === 0x4e && bytes[1] === 0x50 && bytes[2] === 0x4b)) {
      return null;
    }
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes[3] === 0x32) { // '2' = NPK2
      if (bytes.length < 56) return null;
      return {
        player: bytes[5], count: bytes[6],
        frame: view.getUint32(32, true),
        seq: view.getUint32(8, true)
      };
    }
    if (bytes[3] !== 0x31) return null; // '1' = NPK1 legado
    return {
      player: bytes[5],
      count: bytes[6],
      frame: Number(view.getBigUint64(8, true))
    };
  }

  /* OverlayState do core (extern, só inteiros; layout em
     src/core/netplay.zig): 12 B de cabeçalho u8, 11×u32, i64,
     8 peers × 32 B. Lê se o export existir; wasm antigo -> null. */
  function readOverlayState(ex) {
    if (!ex || typeof ex.emu_netplay_overlay_ptr !== 'function') return null;
    var ptr = ex.emu_netplay_overlay_ptr() >>> 0;
    if (!ptr) return null;
    var v = new DataView(ex.memory.buffer, ptr, 64 + 8 * 32);
    var peers = [];
    var count = Math.min(8, v.getUint8(7));
    for (var i = 0; i < count; i++) {
      var o = 64 + i * 32;
      peers.push({
        player: v.getUint8(o), seen: v.getUint8(o + 1) !== 0,
        quality: v.getUint8(o + 2), score: v.getUint8(o + 3),
        rttAvgMs: v.getUint32(o + 4, true),
        rttP95Ms: v.getUint32(o + 8, true),
        jitterMs: v.getUint32(o + 12, true),
        lossPermille: v.getUint32(o + 16, true),
        stallTicks: v.getUint32(o + 20, true),
        inputLeadFrames: v.getInt32(o + 24, true),
        reportedDelay: v.getUint8(o + 28),
        reportedMode: v.getUint8(o + 29)
      });
    }
    return {
      mode: v.getUint8(0), delayCurrent: v.getUint8(1),
      delayRecommended: v.getUint8(2), delayEffective: v.getUint8(3),
      reason: v.getUint8(4), quality: v.getUint8(5),
      score: v.getUint8(6), playerCount: count,
      localPlayer: v.getUint8(8), buffered: v.getUint8(9) !== 0,
      rttMs: v.getUint32(12, true), rttP95Ms: v.getUint32(16, true),
      jitterMs: v.getUint32(20, true),
      lossPermille: v.getUint32(24, true),
      stallPermille: v.getUint32(28, true),
      localFrameMsX100: v.getUint32(32, true),
      localFpsX10: v.getUint32(36, true),
      cooldownTicks: v.getUint32(40, true),
      framesExecuted: v.getUint32(44, true),
      stallTicks: v.getUint32(48, true),
      maxStallStreak: v.getUint32(52, true),
      desyncFrame: Number(v.getBigInt64(56, true)),
      peers: peers
    };
  }

  /* Adaptador do core wasm (exports emu_netplay_*). Null se antigo. */
  function makeWasmNetplayCore(ex) {
    if (!ex || typeof ex.emu_netplay_supported !== 'function') return null;
    var memory = ex.memory;
    function readBytes(ptr, len) {
      return new Uint8Array(new Uint8Array(memory.buffer, ptr >>> 0, len));
    }
    function writeBytes(bytes) {
      var ptr = ex.emu_alloc(bytes.length) >>> 0;
      if (!ptr) throw new Error('emu_alloc retornou 0 (netplay)');
      new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes);
      return ptr;
    }
    /* Contagem >2 exige os exports *_n (player_count); wasm
       antigo só faz 2P e recusa claro em vez de fingir 8P. */
    function counted(name, playerCount) {
      var count = clampPlayerCount(playerCount);
      if (count === 2) return { count: 2, fn: ex[name] };
      if (typeof ex[name + '_n'] !== 'function') {
        throw new Error('core wasm antigo sem netplay de ' + count +
          ' jogadores (falta ' + name + '_n) — recarregue a página');
      }
      return { count: count, fn: ex[name + '_n'] };
    }
    return {
      supported: function () { return ex.emu_netplay_supported() === 1; },
      maxPlayers: function () {
        return typeof ex.emu_netplay_max_players === 'function'
          ? ex.emu_netplay_max_players() : 2;
      },
      gameHashHex: function () {
        var lo = ex.emu_netplay_game_hash_lo() >>> 0;
        var hi = ex.emu_netplay_game_hash_hi() >>> 0;
        return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
      },
      hello: function (delay, checkFramebuffer, playerCount) {
        var c = counted('emu_netplay_hello', playerCount);
        var len = c.count === 2
          ? c.fn(delay, checkFramebuffer ? 1 : 0)
          : c.fn(delay, checkFramebuffer ? 1 : 0, c.count);
        if (len <= 0) throw new Error('emu_netplay_hello retornou ' + len);
        return readBytes(ex.emu_netplay_packet_ptr(), len);
      },
      negotiate: function (remoteHello, delay, checkFramebuffer, playerCount) {
        var c = counted('emu_netplay_negotiate', playerCount);
        var ptr = writeBytes(remoteHello);
        try {
          return c.count === 2
            ? c.fn(ptr, remoteHello.length, delay, checkFramebuffer ? 1 : 0)
            : c.fn(ptr, remoteHello.length, delay, checkFramebuffer ? 1 : 0, c.count);
        } finally {
          if (typeof ex.emu_free === 'function') ex.emu_free(ptr, remoteHello.length);
        }
      },
      begin: function (player, delay, adaptive, checkFramebuffer, playerCount, cameraIndex) {
        if (typeof ex.emu_netplay_set_camera_index === 'function') {
          var crc = ex.emu_netplay_set_camera_index(
            cameraIndex == null ? -1 : cameraIndex);
          if (crc !== 0) return crc;
        }
        var c = counted('emu_netplay_begin', playerCount);
        return c.count === 2
          ? c.fn(player, delay, adaptive ? 1 : 0, checkFramebuffer ? 1 : 0)
          : c.fn(player, delay, adaptive ? 1 : 0, checkFramebuffer ? 1 : 0, c.count);
      },
      end: function () { ex.emu_netplay_end(); },
      submit: function (buttons, ax, ay) {
        // Com relógio: liga o ping/ack embutido do NPK2 (RTT/perda
        // por peer no overlayState). Wasm antigo cai no sem-relógio.
        var len = (typeof ex.emu_netplay_submit_at === 'function')
          ? ex.emu_netplay_submit_at(buttons, ax || 0, ay || 0,
              (performance.now() >>> 0))
          : ex.emu_netplay_submit(buttons, ax || 0, ay || 0);
        if (len === -9) return null; // barreira de sincronização: pausado
        // Wasm anterior mapeava HostPaused p/ -2 genérico; a pausa
        // do host (estabilização/manual) NÃO é erro: sem pacote
        // neste tick. Jogar exceção aqui matava o laço do worker
        // e os quadros nunca retomavam depois do resume.
        if (len === -2 && typeof ex.emu_netplay_host_paused === 'function' &&
            ex.emu_netplay_host_paused() === 1) return null;
        if (len <= 0) throw new Error('emu_netplay_submit retornou ' + len);
        return readBytes(ex.emu_netplay_packet_ptr(), len);
      },
      receive: function (bytes) {
        var ptr = writeBytes(bytes);
        try {
          return (typeof ex.emu_netplay_receive_at === 'function')
            ? ex.emu_netplay_receive_at(ptr, bytes.length,
                (performance.now() >>> 0))
            : ex.emu_netplay_receive(ptr, bytes.length);
        } finally {
          if (typeof ex.emu_free === 'function') ex.emu_free(ptr, bytes.length);
        }
      },
      /* Controle de sessão 8P: drop/pausa/resume no quadro
         combinado pelo host. Wasm antigo: null/false. */
      receiveFrom: function (player, bytes) {
        if (typeof ex.emu_netplay_receive_from !== 'function')
          return this.receive(bytes);
        var ptr = writeBytes(bytes);
        try {
          return ex.emu_netplay_receive_from(player, ptr, bytes.length,
            performance.now() >>> 0);
        } finally {
          if (typeof ex.emu_free === 'function') ex.emu_free(ptr, bytes.length);
        }
      },
      dropPlayer: function (player, frame) {
        if (typeof ex.emu_netplay_drop_player !== 'function') return false;
        return ex.emu_netplay_drop_player(player,
          frame >>> 0, Math.floor(frame / 4294967296)) === 1;
      },
      hostPause: function (frame) {
        if (typeof ex.emu_netplay_host_pause !== 'function') return false;
        ex.emu_netplay_host_pause(frame >>> 0,
          Math.floor(frame / 4294967296));
        return true;
      },
      hostResume: function () {
        if (typeof ex.emu_netplay_host_resume !== 'function') return false;
        ex.emu_netplay_host_resume();
        return true;
      },
      hostPaused: function () {
        return typeof ex.emu_netplay_host_paused === 'function' &&
          ex.emu_netplay_host_paused() === 1;
      },
      nextFrame: function () {
        if (typeof ex.emu_netplay_next_frame_lo !== 'function') return null;
        return (ex.emu_netplay_next_frame_lo() >>> 0) +
          (ex.emu_netplay_next_frame_hi() >>> 0) * 4294967296;
      },
      tick: function (maxFrames) { return ex.emu_netplay_tick(maxFrames || 3); },
      /* Barreira de sincronização por save state (NSY1): pump
         devolve as mensagens p/ enviar ({toMask, bytes}); receive
         entrega a que chegou de um peer. Wasm antigo: null. */
      syncPump: function () {
        if (typeof ex.emu_netplay_sync_pump !== 'function') return null;
        var phase = ex.emu_netplay_sync_pump(performance.now() >>> 0);
        var out = [];
        for (;;) {
          var len = ex.emu_netplay_sync_outgoing();
          if (len <= 0) break;
          out.push({ toMask: ex.emu_netplay_sync_to_mask(),
            bytes: readBytes(ex.emu_netplay_sync_ptr(), len) });
        }
        return { phase: phase, out: out,
          progress: ex.emu_netplay_sync_progress(),
          target: ex.emu_netplay_sync_target() };
      },
      syncReceive: function (from, bytes) {
        if (typeof ex.emu_netplay_sync_receive !== 'function') return -1;
        var ptr = writeBytes(bytes);
        try {
          return ex.emu_netplay_sync_receive(from, ptr, bytes.length,
            performance.now() >>> 0);
        } finally {
          if (typeof ex.emu_free === 'function') ex.emu_free(ptr, bytes.length);
        }
      },
      syncStatus: function () {
        if (typeof ex.emu_netplay_sync_status_ptr !== 'function') return null;
        var ptr = ex.emu_netplay_sync_status_ptr();
        var len = ex.emu_netplay_sync_status_len();
        var bytes = readBytes(ptr, len);
        return { phase: ex.emu_netplay_sync_phase(),
          progress: ex.emu_netplay_sync_progress(),
          target: ex.emu_netplay_sync_target(),
          text: new TextDecoder().decode(bytes) };
      },
      observeRttMs: function (ms) { ex.emu_netplay_observe_rtt(ms); },
      requestManualDelay: function (frames) { ex.emu_netplay_request_delay(frames); },
      setAdaptive: function (on) { ex.emu_netplay_set_adaptive(on ? 1 : 0); },
      /* Top Gear câmera/slot/suspeita; wasm antigo -> null. */
      topGear: function () {
        if (typeof ex.emu_netplay_topgear_candidate !== 'function') return null;
        return {
          candidate: ex.emu_netplay_topgear_candidate() === 1,
          crc32: (typeof ex.emu_netplay_rom_crc32 === 'function'
            ? (ex.emu_netplay_rom_crc32() >>> 0)
                .toString(16).padStart(8, '0').toUpperCase() : ''),
          cameraSlot: ex.emu_netplay_camera_slot(),
          cameraApplied: ex.emu_netplay_camera_applied() === 1,
          modeApplied: typeof ex.emu_netplay_topgear_mode_applied === 'function'
            && ex.emu_netplay_topgear_mode_applied() === 1,
          hashSuspect: typeof ex.emu_netplay_hash_suspect === 'function'
            && ex.emu_netplay_hash_suspect() === 1,
          hashSuspectFrame: typeof ex.emu_netplay_hash_suspect_frame === 'function'
            ? ex.emu_netplay_hash_suspect_frame() : -1
        };
      },
      stats: function () {
        return {
          frames: ex.emu_netplay_stat_frames(),
          nextFrame: this.nextFrame ? this.nextFrame() : null,
          stalls: ex.emu_netplay_stat_stalls(),
          maxStallStreak: ex.emu_netplay_stat_max_stall(),
          delay: ex.emu_netplay_stat_delay(),
          effectiveDelay: ex.emu_netplay_stat_effective_delay(),
          recommended: ex.emu_netplay_stat_recommended(),
          rttMs: ex.emu_netplay_stat_rtt_ms(),
          desyncFrame: ex.emu_netplay_stat_desync_frame(),
          buffered: ex.emu_netplay_stat_buffered() === 1,
          sync: this.syncStatus ? this.syncStatus() : null,
          overlay: readOverlayState(ex),
          topGear: this.topGear()
        };
      }
    };
  }

  /* ================================================================
   * Transferência temporária do jogo p/ guest sem jogo.
   *
   * Regras (Abner, 2026-12-25):
   *  - host anuncia metadados + SHA-256 (ctl P2P e gameMeta na
   *    criação da sala, formato do servidor de salas — a lista
   *    mostra tamanho/hash e o bloqueio >50 MiB aparece cedo);
   *  - até 50 MiB o guest sem jogo (ou com hash diferente) pede e
   *    recebe em chunks por DataChannel 'game' confiável/ordenado,
   *    separado do canal de inputs; progresso em MB/%/velocidade;
   *  - acima de 50 MiB NÃO transfere (bloqueio nos dois lados):
   *    guest precisa do mesmo arquivo local, mesmo SHA-256;
   *  - bytes só em memória da sessão: nada é persistido (sem
   *    localStorage/IndexedDB/OPFS/Recentes) e as referências são
   *    soltas ao desconectar/terminar de abrir no core.
   * ================================================================ */
  var GAME_TRANSFER_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB
  var GAME_CHUNK_BYTES = 64 * 1024; // seguro p/ SCTP/DataChannel
  var GAME_CHUNK_HEADER_BYTES = 12; // 'NGC1' + índice u32 + offset u32
  var GAME_SYSTEMS = Object.keys(SYSTEM_MAX_PLAYERS);

  function formatMb(bytes) {
    return (bytes / 1048576).toFixed(1).replace('.', ',');
  }
  function isSha256Hex(v) {
    return typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
  }
  /* Nome vindo do peer é só rótulo de exibição: sem caminho, sem
     controle, curto. Nunca vira caminho de arquivo. */
  function sanitizeGameName(name) {
    var clean = String(name == null ? '' : name)
      .replace(/\\/g, '/').split('/').pop()
      .replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
    return clean || 'jogo temporário';
  }

  /* SHA-256 puro (fallback p/ contexto sem crypto.subtle, ex.:
     página http em IP da LAN; e p/ teste no Node). Incremental. */
  var SHA256_K = [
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
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  function Sha256() {
    this._h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    this._buf = new Uint8Array(64);
    this._bufLen = 0;
    this._total = 0;
    this._w = new Uint32Array(64);
  }
  Sha256.prototype._block = function (bytes, offset) {
    var w = this._w, h = this._h, i;
    for (i = 0; i < 16; i++) {
      var o = offset + i * 4;
      w[i] = ((bytes[o] << 24) | (bytes[o + 1] << 16) |
        (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
    }
    function rotr(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
    for (i = 16; i < 64; i++) {
      var s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      var s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    var a = h[0], b = h[1], c = h[2], d = h[3];
    var e = h[4], f = h[5], g = h[6], hh = h[7];
    for (i = 0; i < 64; i++) {
      var S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      var ch = ((e & f) ^ (~e & g)) >>> 0;
      var t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      var S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      var maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      var t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  };
  Sha256.prototype.update = function (bytes) {
    bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this._total += bytes.length;
    var offset = 0;
    if (this._bufLen > 0) {
      var take = Math.min(64 - this._bufLen, bytes.length);
      this._buf.set(bytes.subarray(0, take), this._bufLen);
      this._bufLen += take;
      offset += take;
      if (this._bufLen === 64) { this._block(this._buf, 0); this._bufLen = 0; }
    }
    while (offset + 64 <= bytes.length) {
      this._block(bytes, offset);
      offset += 64;
    }
    if (offset < bytes.length) {
      this._buf.set(bytes.subarray(offset), 0);
      this._bufLen = bytes.length - offset;
    }
    return this;
  };
  Sha256.prototype.digestHex = function () {
    // Padding numa cópia do estado (digest não destrói o objeto).
    var clone = new Sha256();
    clone._h.set(this._h);
    clone._buf.set(this._buf);
    clone._bufLen = this._bufLen;
    clone._total = this._total;
    var bitLenHi = Math.floor(this._total / 0x20000000) >>> 0;
    var bitLenLo = (this._total << 3) >>> 0;
    var padLen = (clone._bufLen < 56 ? 56 : 120) - clone._bufLen;
    var pad = new Uint8Array(padLen + 8);
    pad[0] = 0x80;
    var v = new DataView(pad.buffer);
    v.setUint32(padLen, bitLenHi, false);
    v.setUint32(padLen + 4, bitLenLo, false);
    clone.update(pad);
    var hex = '';
    for (var i = 0; i < 8; i++) hex += clone._h[i].toString(16).padStart(8, '0');
    return hex;
  };
  function sha256HexSync(bytes) {
    return new Sha256().update(bytes).digestHex();
  }
  /* Prefere crypto.subtle (rápido p/ 50 MiB); sem ele, o puro. */
  function sha256Hex(bytes) {
    var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var subtle = (typeof crypto !== 'undefined' && crypto.subtle &&
      typeof crypto.subtle.digest === 'function') ? crypto.subtle : null;
    if (!subtle) return Promise.resolve(sha256HexSync(view));
    // subtle exige ArrayBuffer/view comum (não SharedArrayBuffer).
    var copy = new Uint8Array(view.length);
    copy.set(view);
    return subtle.digest('SHA-256', copy).then(function (digest) {
      var out = new Uint8Array(digest), hex = '';
      for (var i = 0; i < out.length; i++) {
        hex += out[i].toString(16).padStart(2, '0');
      }
      return hex;
    }).catch(function () { return sha256HexSync(view); });
  }

  /* Valida/normaliza metadados anunciados pelo host. Acima do
     limite NÃO é metadado inválido: volta ok com transferable
     false p/ o guest mostrar tamanho+hash e pedir o arquivo local. */
  function validateGameMeta(raw) {
    raw = raw || {};
    var system = normalizeSystem(raw.system);
    // `size` é o nome interno/ctl; o servidor de salas anuncia
    // `sizeBytes` (gameMeta de netplay-server/src/protocol.js).
    var size = Number(raw.size != null ? raw.size : raw.sizeBytes);
    var sha256 = String(raw.sha256 || '').toLowerCase();
    if (GAME_SYSTEMS.indexOf(system) < 0) {
      return { ok: false, code: 'unsupported-system',
        error: 'sistema "' + (system || '?') + '" não tem netplay ' +
          '(só ' + NETPLAY_SYSTEMS_LABEL + ') — transferência ' +
          'temporária recusada' };
    }
    if (!Number.isInteger(size) || size <= 0) {
      return { ok: false, code: 'bad-meta',
        error: 'host anunciou tamanho de jogo inválido (' + size + ')' };
    }
    if (!isSha256Hex(sha256)) {
      return { ok: false, code: 'bad-hash',
        error: 'host não anunciou um SHA-256 válido do jogo — ' +
          'sem hash não dá p/ conferir a transferência' };
    }
    var chunkBytes = Number(raw.chunkBytes) || GAME_CHUNK_BYTES;
    chunkBytes = Math.max(16 * 1024, Math.min(256 * 1024,
      Math.floor(chunkBytes)));
    var meta = {
      name: sanitizeGameName(raw.name),
      system: system,
      maxPlayers: SYSTEM_MAX_PLAYERS[system],
      size: size,
      sha256: sha256,
      chunkBytes: chunkBytes,
      chunkCount: Math.ceil(size / chunkBytes),
      // offerTemporary:false do host também bloqueia (servidor).
      transferable: raw.offerTemporary !== false &&
        size <= GAME_TRANSFER_MAX_BYTES
    };
    return { ok: true, meta: meta, transferable: meta.transferable };
  }
  function makeGameMeta(input) {
    input = input || {};
    var bytes = input.bytes || null;
    var checked = validateGameMeta({
      name: input.name, system: input.system,
      size: bytes ? bytes.length : input.size,
      sha256: input.sha256 || (bytes ? sha256HexSync(bytes) : ''),
      chunkBytes: input.chunkBytes
    });
    if (!checked.ok) {
      var err = new Error(checked.error);
      err.code = checked.code;
      throw err;
    }
    return checked.meta;
  }
  /* gameMeta no formato do servidor de salas
     (netplay-server/src/protocol.js validateGameMeta):
     {name,system,sizeBytes,sha256,offerTemporary}. É o que vai no
     create (e no join que cria a sala); sem ele o servidor trata
     a sala como legada sem metadados (gameMeta null na lista) e
     guest sem jogo não tem plano de transferência. */
  function serverGameMeta(meta) {
    if (!meta) return null;
    return {
      name: meta.name, system: meta.system,
      sizeBytes: meta.size, sha256: meta.sha256,
      offerTemporary: true
    };
  }
  function tooLargeText(meta) {
    return 'o jogo do host ("' + meta.name + '", ' + formatMb(meta.size) +
      ' MB) passa do limite de 50 MB p/ transferência temporária — ' +
      'abra o mesmo arquivo local (SHA-256 ' + meta.sha256 + ') e entre de novo';
  }

  function encodeGameChunk(bytes, index, chunkBytes) {
    chunkBytes = chunkBytes || GAME_CHUNK_BYTES;
    var offset = index * chunkBytes;
    if (index < 0 || offset >= bytes.length) {
      var err = new Error('chunk ' + index + ' fora do jogo (' +
        bytes.length + ' bytes)');
      err.code = 'chunk-out-of-range';
      throw err;
    }
    var payload = bytes.subarray(offset,
      Math.min(bytes.length, offset + chunkBytes));
    var out = new Uint8Array(GAME_CHUNK_HEADER_BYTES + payload.length);
    out.set([0x4e, 0x47, 0x43, 0x31], 0); // 'NGC1'
    var v = new DataView(out.buffer);
    v.setUint32(4, index, true);
    v.setUint32(8, offset, true);
    out.set(payload, GAME_CHUNK_HEADER_BYTES);
    return out;
  }
  function decodeGameChunk(bytes) {
    if (!bytes || bytes.length <= GAME_CHUNK_HEADER_BYTES ||
        bytes[0] !== 0x4e || bytes[1] !== 0x47 ||
        bytes[2] !== 0x43 || bytes[3] !== 0x31) return null;
    var v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      index: v.getUint32(4, true),
      offset: v.getUint32(8, true),
      payload: bytes.subarray(GAME_CHUNK_HEADER_BYTES)
    };
  }
  function isGameChunk(bytes) { return decodeGameChunk(bytes) !== null; }

  function transferProgress(direction, meta, doneBytes, startedAt, nowMs) {
    var elapsed = Math.max(0, nowMs - startedAt);
    var bps = elapsed > 0 ? doneBytes / (elapsed / 1000) : 0;
    var percent = meta.size > 0
      ? Math.min(100, Math.floor(doneBytes * 100 / meta.size)) : 100;
    var p = {
      direction: direction, // 'recebendo' | 'enviando'
      name: meta.name, system: meta.system, sha256: meta.sha256,
      bytes: doneBytes, totalBytes: meta.size,
      mb: doneBytes / 1048576, totalMb: meta.size / 1048576,
      percent: percent,
      bytesPerSecond: bps, mbPerSecond: bps / 1048576,
      etaSeconds: bps > 0 && doneBytes < meta.size
        ? (meta.size - doneBytes) / bps : 0,
      done: doneBytes >= meta.size
    };
    p.text = direction + ' jogo temporário "' + meta.name + '": ' +
      formatMb(doneBytes) + '/' + formatMb(meta.size) + ' MB (' +
      percent + '%)' +
      (bps > 0 ? ' · ' + (bps / 1048576).toFixed(1).replace('.', ',') +
        ' MB/s' : '');
    return p;
  }

  /* Receptor: buffer único em memória, aceita fora de ordem e
     duplicado (canal confiável ordena, mas não confia), recusa
     chunk fora da faixa/tamanho errado. Só entrega após SHA-256. */
  function GameReceiver(rawMeta, opts) {
    opts = opts || {};
    var checked = validateGameMeta(rawMeta);
    if (!checked.ok) {
      var err = new Error(checked.error);
      err.code = checked.code;
      throw err;
    }
    if (!checked.meta.transferable) {
      var big = new Error(tooLargeText(checked.meta));
      big.code = 'too-large';
      throw big;
    }
    this.meta = checked.meta;
    this.now = opts.now || function () { return Date.now(); };
    this.buffer = new Uint8Array(this.meta.size);
    this._seen = new Uint8Array(this.meta.chunkCount);
    this.receivedBytes = 0;
    this.receivedChunks = 0;
    this.startedAt = this.now();
  }
  GameReceiver.prototype.progress = function () {
    return transferProgress('recebendo', this.meta, this.receivedBytes,
      this.startedAt, this.now());
  };
  GameReceiver.prototype.isComplete = function () {
    return this.receivedChunks >= this.meta.chunkCount;
  };
  GameReceiver.prototype.accept = function (bytes) {
    if (!this.buffer) {
      var gone = new Error('recebimento já encerrado');
      gone.code = 'receiver-closed';
      throw gone;
    }
    var chunk = decodeGameChunk(bytes);
    if (!chunk) {
      var bad = new Error('chunk de jogo inválido (sem cabeçalho NGC1)');
      bad.code = 'bad-chunk';
      throw bad;
    }
    var expectedOffset = chunk.index * this.meta.chunkBytes;
    var expectedLen = Math.min(this.meta.chunkBytes,
      this.meta.size - expectedOffset);
    if (chunk.index >= this.meta.chunkCount ||
        chunk.offset !== expectedOffset || expectedLen <= 0 ||
        chunk.payload.length !== expectedLen) {
      var range = new Error('chunk ' + chunk.index + ' inválido p/ "' +
        this.meta.name + '" (offset ' + chunk.offset + ', ' +
        chunk.payload.length + ' bytes; esperado offset ' +
        expectedOffset + ', ' + expectedLen + ' bytes)');
      range.code = 'chunk-out-of-range';
      throw range;
    }
    if (this._seen[chunk.index]) {
      var dup = this.progress();
      dup.duplicate = true;
      return dup;
    }
    this._seen[chunk.index] = 1;
    this.buffer.set(chunk.payload, chunk.offset);
    this.receivedBytes += chunk.payload.length;
    this.receivedChunks++;
    return this.progress();
  };
  GameReceiver.prototype.verify = function () {
    var self = this;
    if (!this.isComplete()) {
      var err = new Error('transferência incompleta: ' +
        this.receivedChunks + '/' + this.meta.chunkCount + ' chunks');
      err.code = 'incomplete';
      return Promise.reject(err);
    }
    return sha256Hex(this.buffer).then(function (got) {
      if (got !== self.meta.sha256) {
        var mismatch = new Error('SHA-256 não confere: esperado ' +
          self.meta.sha256 + ', recebido ' + got +
          ' — jogo temporário descartado, nada foi aberto');
        mismatch.code = 'hash-mismatch';
        throw mismatch;
      }
      return got;
    });
  };
  /* Entrega o buffer e solta a referência interna (sessão só). */
  GameReceiver.prototype.takeBytes = function () {
    var bytes = this.buffer;
    this.buffer = null;
    this._seen = null;
    return bytes;
  };
  GameReceiver.prototype.abort = function () {
    this.buffer = null;
    this._seen = null;
  };

  /* Emissor com backpressure: não enfileira 50 MiB de uma vez no
     DataChannel; espera bufferedAmount baixar (evento ou poll). */
  function sendGameBytes(channel, bytes, rawMeta, opts) {
    opts = opts || {};
    var checked = validateGameMeta(rawMeta);
    if (!checked.ok) {
      var err = new Error(checked.error);
      err.code = checked.code;
      return Promise.reject(err);
    }
    var meta = checked.meta;
    if (!meta.transferable) {
      var big = new Error(tooLargeText(meta));
      big.code = 'too-large';
      return Promise.reject(big);
    }
    if (!bytes || bytes.length !== meta.size) {
      var sizeErr = new Error('bytes do jogo (' +
        (bytes ? bytes.length : 0) + ') não batem com o anunciado (' +
        meta.size + ') — não envio');
      sizeErr.code = 'size-mismatch';
      return Promise.reject(sizeErr);
    }
    var now = opts.now || function () { return Date.now(); };
    var onProgress = opts.onProgress || function () {};
    var isCancelled = opts.isCancelled || function () { return false; };
    var highWater = opts.highWaterBytes || 1024 * 1024;
    var startedAt = now();
    var sentBytes = 0;
    try {
      channel.bufferedAmountLowThreshold = Math.floor(highWater / 4);
    } catch (e) { /* canal simulado/legado */ }
    function waitDrain() {
      return new Promise(function (resolve) {
        var done = false;
        function finish() {
          if (done) return;
          done = true;
          try { channel.onbufferedamountlow = null; } catch (e) { /* ok */ }
          resolve();
        }
        try { channel.onbufferedamountlow = finish; } catch (e) { /* ok */ }
        (function poll() {
          if (done) return;
          if (isCancelled() || channel.readyState !== 'open' ||
              (channel.bufferedAmount || 0) <= highWater / 4) {
            finish();
            return;
          }
          setTimeout(poll, 10);
        })();
      });
    }
    function step(index) {
      if (isCancelled()) {
        var cancelled = new Error('envio do jogo temporário cancelado');
        cancelled.code = 'cancelled';
        throw cancelled;
      }
      if (!channel || channel.readyState !== 'open') {
        var closed = new Error('canal de jogo fechou durante o envio ' +
          '(' + formatMb(sentBytes) + '/' + formatMb(meta.size) + ' MB)');
        closed.code = 'channel-closed';
        throw closed;
      }
      if (index >= meta.chunkCount) {
        return transferProgress('enviando', meta, sentBytes, startedAt, now());
      }
      var chunk = encodeGameChunk(bytes, index, meta.chunkBytes);
      channel.send(chunk);
      sentBytes += chunk.length - GAME_CHUNK_HEADER_BYTES;
      onProgress(transferProgress('enviando', meta, sentBytes,
        startedAt, now()));
      var next = function () { return step(index + 1); };
      if ((channel.bufferedAmount || 0) > highWater) {
        return waitDrain().then(next);
      }
      // Cede a thread de tempos em tempos (UI/progresso respiram).
      if (index % 16 === 15) {
        return new Promise(function (r) { setTimeout(r, 0); }).then(next);
      }
      return next();
    }
    return Promise.resolve().then(function () { return step(0); });
  }

  var ERROR_TEXT = {
    '-1': 'pacote inválido/truncado',
    '-2': 'input conflitante p/ o mesmo quadro (sessão quebrada)',
    '-3': 'input longe demais à frente (peer disparado?)',
    '-4': 'pacote de jogador inválido',
    '-5': 'DESYNC: os estados divergiram (ROM/versão diferente?) — sessão parada'
  };

  function defaultRtcFactory(config) {
    var RTC = global.RTCPeerConnection || global.webkitRTCPeerConnection;
    if (!RTC) return null;
    return new RTC(config);
  }
  function hasWebRtc() {
    return !!(global.RTCPeerConnection || global.webkitRTCPeerConnection);
  }

  /* Navegador de salas (aba Netplay): lista ao vivo pelo websocket
     de sinalização, sem entrar em sala nenhuma. */
  function RoomBrowser(opts) {
    opts = opts || {};
    this.socketFactory = opts.socketFactory || function (url) { return new WebSocket(url); };
    this.onRooms = opts.onRooms || function () {};
    this.onStatus = opts.onStatus || function () {};
    this.ws = null;
    this.rooms = [];
  }
  RoomBrowser.prototype.connect = function (url) {
    var self = this;
    this.close();
    url = normalizeNetplayUrl(url,
      typeof location !== 'undefined' ? location : null);
    this.url = url;
    if (!parseNetplayUrl(url)) {
      this.onStatus('error', 'endereço do servidor deve começar com ws:// ou wss://');
      return false;
    }
    var ws;
    try { ws = this.socketFactory(url); } catch (e) {
      this.onStatus('error', 'não consegui abrir o websocket: ' + e.message);
      return false;
    }
    this.ws = ws;
    ws.onopen = function () {
      self.onStatus('open', 'conectado ao servidor de salas');
      ws.send(JSON.stringify({ t: 'list', client: 'web',
        transports: WEB_TRANSPORTS.slice() }));
    };
    ws.onmessage = function (ev) {
      if (typeof ev.data !== 'string') return;
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.t === 'rooms') {
        // Sala UDP puro invisível na web, mesmo se um servidor
        // antigo mandar a lista sem filtrar.
        self.rooms = visibleRoomsForWeb(msg.rooms || []);
        self.onRooms(self.rooms);
      } else if (msg.t === 'error') {
        self.onStatus('error', 'servidor: ' + (msg.message || msg.code));
      }
    };
    ws.onerror = function () {
      self.onStatus('error', netplayConnectionErrorText(url));
    };
    ws.onclose = function () {
      if (self.ws === ws) self.onStatus('closed', 'lista de salas desconectada');
    };
    return true;
  };
  RoomBrowser.prototype.refresh = function () {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify({ t: 'list', client: 'web',
        transports: WEB_TRANSPORTS.slice() }));
      return true;
    }
    return false;
  };
  RoomBrowser.prototype.close = function () {
    if (this.ws) {
      var ws = this.ws;
      this.ws = null;
      ws.onclose = null; ws.onerror = null; ws.onmessage = null;
      try { ws.close(); } catch (e) { /* ok */ }
    }
  };

  /* Sessão de jogo P2P. opts:
       core        adaptador direto (single-thread/testes), ou
       coreProvider() adaptador direto resolvido na hora (guest sem
                   jogo no single-thread: core só existe após abrir
                   o jogo temporário recebido)
       remoteCore  {prepare,hello,negotiate,begin,end,requestDelay}
                   (worker; prepare -> {supported, gameHash})
       onCorePacket(bytes)  pacote p/ o core remoto receber
       onGameTransfer(progress|null) progresso MB/%/velocidade
       onGameReceived(meta, bytes) -> Promise: app abre o jogo
                   temporário SÓ em memória (sem persistir) e resolve
                   quando o core já está com ele; aí a sessão confere
                   o core e segue p/ o hello
       onStatus(state,text), onStats(stats), onRooms(rooms)
       socketFactory, rtcFactory (testes), now
     cfg (connect): create/room/url/name/game/system/delay… +
       hasLocalGame  true = jogo de netplay aberto; false = sem jogo (guest
                     pode receber temporário; host não cria sala);
                     undefined = legado (infere do core)
       localGame     {name,system,size,sha256,bytes?} do jogo aberto
                     (bytes só em memória, p/ host enviar até 50 MiB)
       maxPlayers    2..teto do sistema ao criar (padrão 2); quem entra
                     adota o maxPlayers da sala e só começa com
                     ela cheia (hello de todos + start do host) */
  function NetplaySession(opts) {
    opts = opts || {};
    this.core = opts.core || null;
    this.coreProvider = opts.coreProvider || null;
    this.remoteCore = opts.remoteCore || null;
    this.onCorePacket = opts.onCorePacket || function () {};
    this.onGameTransfer = opts.onGameTransfer || function () {};
    this.onGameReceived = opts.onGameReceived || null;
    this.socketFactory = opts.socketFactory || function (url) { return new WebSocket(url); };
    this.rtcFactory = opts.rtcFactory || defaultRtcFactory;
    this._rtcInjected = !!opts.rtcFactory; // testes simulam RTC
    this.clientId = opts.clientId || makeClientId();
    this.onStatus = opts.onStatus || function () {};
    this.onStats = opts.onStats || function () {};
    this.now = opts.now || function () {
      return (typeof performance !== 'undefined' ? performance.now() : Date.now());
    };
    this.state = 'idle'; // idle|connecting|waiting|transferring|handshake|playing|error|closed
    this.player = -1;
    this.room = null;
    this.transport = null;
    this.roomTransport = null;
    this.effectiveTransport = null; // effectiveTransport: webrtc|relay-fallback|relay-legacy
    this.roomTransport = null; // escolhido pelo host: webrtc (web) | relay-legacy
    this.effectiveTransport = null; // espelho de this.transport p/ stats/UI
    this.fallbackReason = '';
    this.delayMode = 'auto';
    this.manualDelay = 2;
    this.controller = new AdaptiveDelayController({ initial: 2 });
    this.peers = new Map(); // player -> peer link/stats
    this.ws = null;
    this._cfg = null;
    this.maxPlayers = 2;   // teto da sala (host escolhe 2..8)
    this.playerCount = 2;  // jogadores da sessão (= sala cheia)
    this._helloSent = false; // hello já foi p/ TODOS os peers
    this._remoteHellos = new Map(); // player -> hello (malha)
    this._relayHellos = []; // fallback: binário sem remetente
    this._negotiatedDelay = 0;
    this._negotiated = false;
    this._negotiating = false;
    this._startReceived = null; // guest: {delay,playerCount} do host
    this._beginStarted = false;
    this._handshakeGen = 0; // invalida hello/negociação em voo
    this._pingTimer = null;
    this._heartbeatTimer = null;
    this._p2pTimer = null;
    this._statsAt = 0;
    this._sentPackets = []; // anel p/ resend (frame -> bytes)
    this._coreStats = null;
    this._lastStalls = 0;
    this._gameHash = '';
    // Transferência temporária (só memória; limpa no disconnect).
    this._localGame = null;      // meta (+bytes) do jogo local
    this._hasLocalGame = undefined;
    this._remoteGameMeta = null; // meta anunciada pelo host
    this._gameReady = false;     // mesmo jogo confirmado dos 2 lados
    this._gameState = 'idle';    // idle|waiting-meta|receiving|verifying|sending|ready|blocked|error
    this._receiver = null;
    this._transfer = null;       // último progresso (MB/%/velocidade)
    this._transferAt = 0;
    this._metaTimer = null;
    this._sendingGame = false;
    this._pendingGameRequest = null; // peer aguardando canal 'game'
    this._receivedTemporary = false;
    // Host: UM guest por vez recebe o temporário nesta sala; os
    // demais precisam do mesmo arquivo local (recusa declarada).
    this._transferGuest = null;
    this._gameReadyPeers = new Set(); // host: guests com jogo ok
    this._stabCfg = Object.assign({}, STABILIZE_DEFAULTS,
      opts.stabilize || {});
    this._stab = null;      // estabilização automática em curso
    this._relaySyncQueue = []; // NSY1 no relay, com ritmo (ver sendSync)
    this._relaySyncQueued = new Set(); // dedupe de retransmissão na fila
    this._relaySyncTimer = null;
    this._relaySyncNextAt = 0;
    this._relaySyncPerSec = Math.max(30, Math.min(240,
      opts.relaySyncPerSec || 200));
    this._stabTimer = null;
    this._syncPhasePrev = null;
  }

  /* Quantos peers faltam p/ a sala encher (sessão só começa cheia). */
  NetplaySession.prototype._expectedPeers = function () {
    return Math.max(1, this.playerCount - 1);
  };
  NetplaySession.prototype._roomFull = function () {
    return this.peers.size >= this._expectedPeers();
  };
  NetplaySession.prototype._hellosComplete = function () {
    return this._remoteHellos.size + this._relayHellos.length >=
      this._expectedPeers();
  };

  NetplaySession.prototype._core = function () {
    if (this.core) return this.core;
    if (this.coreProvider) {
      try { return this.coreProvider() || null; } catch (e) { return null; }
    }
    return null;
  };
  /* Guest que ainda precisa do jogo do host p/ poder dar hello:
     sem jogo local, ou com hash diferente do anunciado. */
  NetplaySession.prototype._needsRemoteGame = function () {
    if (this._gameReady || this.player === 0) return false;
    if (this._hasLocalGame === false) return true;
    if (this._remoteGameMeta && this._localGame &&
        this._localGame.sha256 !== this._remoteGameMeta.sha256) return true;
    return false;
  };
  /* Guest com jogo local conhecido espera o anúncio do host antes
     do hello (senão o hello de jogo diferente mata a sessão antes
     da transferência poder corrigir). Host antigo sem anúncio:
     timeout libera o hello legado (ver _startMetaTimer). */
  NetplaySession.prototype._waitingGameMeta = function () {
    return this.player > 0 && !this._gameReady && !this._remoteGameMeta &&
      !!this._localGame && this._hasLocalGame === true;
  };

  NetplaySession.prototype._status = function (state, text) {
    this.state = state;
    this.onStatus(state, text);
  };
  /* LOG DE DESCONEXÃO (2026-12-29): motivo próprio e do peer no
   * console c/ prefixo copiável [netplay] + status na tela.
   * Só log/status — pacing/worker intocados. */
  NetplaySession.prototype._disconnectContext = function () {
    return 'sala=' + (this.room && this.room.id ? this.room.id : '-') +
      ' eu=jogador ' + (this.player >= 0 ? this.player + 1 : '-') +
      ' transporte=' + (this.transport || this.roomTransport || 'webrtc') +
      ' fase=' + this.state;
  };
  NetplaySession.prototype._logDisconnect = function (text) {
    var line = '[netplay] DESCONEXÃO ' + text + ' | ' +
      this._disconnectContext();
    try { console.log(line); } catch (e) { /* ok */ }
    return line;
  };
  /* Log de estabilização: console copiável + servidor (tentativa/
   * motivo) + status. Servidor antigo recusa 'stabilize' sem
   * derrubar a sessão (erro ignorado no case 'error'). */
  NetplaySession.prototype._logStabilize = function (phase, attempt, reason) {
    var line = '[netplay] ESTABILIZAÇÃO ' + phase +
      ' tentativa=' + attempt + '/' + this._stabCfg.maxAttempts +
      ' motivo=' + reason + ' | ' + this._disconnectContext();
    try { console.log(line); } catch (e) { /* ok */ }
    this._notifyServer({ t: 'stabilize', phase: phase,
      attempt: attempt, reason: String(reason).slice(0, 160) });
    return line;
  };
  NetplaySession.prototype._stabFocus = function () {
    try {
      if (typeof document !== 'undefined' && document.hidden)
        return 'aba sem foco/oculta';
    } catch (e) { /* ok */ }
    return 'aba com foco';
  };
  /* Host: pausa automática pós-sync (mesmo mecanismo do botão
   * Pausar host: todos param no mesmo quadro combinado). */
  NetplaySession.prototype._beginStabilize = function (reason, attempt) {
    if (this.player !== 0 || this.state !== 'playing') return false;
    if (this._stab && !attempt) return false; // já estabilizando
    attempt = attempt || 1;
    // Só pausa depois que TODOS confirmaram fase 0 (ctl
    // sync-ready): no relay o host sai da barreira antes do
    // guest receber o resume NSY1; pausar/retomar nesse meio
    // fazia o guest perder inputs e congelar em poucos quadros.
    // Guest antigo sem ack: prazo de 10 s e estabiliza mesmo assim.
    if (attempt === 1 && !this._stabForce && this.peers.size) {
      var target = this._syncTargetLast || 0;
      var ready = 0;
      var self0 = this;
      this.peers.forEach(function (peer) {
        var t = self0._syncReady && self0._syncReady.get(peer.player);
        if (t != null && t >= target) ready++;
      });
      if (ready < this.peers.size) {
        if (!this._stabPending) {
          this._stabPending = { reason: reason, target: target,
            deadline: this.now() + 10000 };
          this._logStabilize('aguardando-guest-sincronizado', 1,
            reason + '; ' + ready + '/' + this.peers.size +
            ' confirmaram fase 0 (alvo ' + target + ')');
          var self1 = this;
          this._stabWaitTimer = setTimeout(function () {
            self1._stabWaitTimer = null;
            var pend = self1._stabPending;
            self1._stabPending = null;
            if (pend && self1.state === 'playing') {
              self1._stabForce = true;
              self1._beginStabilize(pend.reason +
                ' (guest não confirmou em 10 s)', 1);
              self1._stabForce = false;
            }
          }, 10000);
          if (this._stabWaitTimer.unref) this._stabWaitTimer.unref();
        }
        return true;
      }
    }
    var stats = this._coreStats || {};
    this._stab = { attempt: attempt, phase: 'paused',
      reason: reason, startedAt: this.now(),
      baseFrames: stats.frames || 0, baseStalls: stats.stalls || 0,
      baseDesync: stats.desyncFrame == null ? -1 : stats.desyncFrame };
    this._logStabilize('pausando-host', attempt,
      reason + ' (' + this._stabFocus() + ')');
    this._status('playing', 'estabilizando conexão: host pausado ' +
      'automaticamente (tentativa ' + attempt + '/' +
      this._stabCfg.maxAttempts + ') — retoma sozinho');
    this._hostSessionCtl('host-pause', 0,
      { auto: true, attempt: attempt, reason: reason });
    this._stabArm(this._stabCfg.pauseMs);
    return true;
  };
  NetplaySession.prototype._stabArm = function (ms) {
    var self = this;
    if (this._stabTimer) clearTimeout(this._stabTimer);
    this._stabTimer = setTimeout(function () {
      self._stabTimer = null;
      self._stabTick();
    }, Math.max(10, ms));
    if (this._stabTimer && this._stabTimer.unref) this._stabTimer.unref();
  };
  NetplaySession.prototype._stabTick = function () {
    var st = this._stab;
    if (!st || this.state !== 'playing' || this.player !== 0) return;
    var now = this.now();
    var stats = this._coreStats || {};
    if (st.phase === 'paused') {
      if (now - st.startedAt < this._stabCfg.pauseMs) {
        this._stabArm(this._stabCfg.pauseMs - (now - st.startedAt));
        return;
      }
      st.phase = 'observing';
      st.resumeAt = now;
      st.baseFrames = stats.frames || 0;
      st.baseStalls = stats.stalls || 0;
      st.baseDesync = stats.desyncFrame == null ? -1 : stats.desyncFrame;
      this._logStabilize('retomando-observando-hash', st.attempt, st.reason);
      this._status('playing', 'estabilizando conexão: host retomou, ' +
        'observando hash/stalls (tentativa ' + st.attempt + '/' +
        this._stabCfg.maxAttempts + ')');
      this._hostSessionCtl('host-resume', 0,
        { auto: true, attempt: st.attempt, reason: st.reason });
      this._stabArm(250);
      return;
    }
    // observando: hash estável = sem desync novo, sem voltar p/
    // barreira de sync, stalls dentro do orçamento e quadros
    // avançando (aba sem foco estrangulada não avança).
    var elapsed = now - st.resumeAt;
    var frames = (stats.frames || 0) - st.baseFrames;
    var stalls = (stats.stalls || 0) - st.baseStalls;
    var desync = stats.desyncFrame == null ? -1 : stats.desyncFrame;
    var syncPhase = stats.sync ? stats.sync.phase : 0;
    var fail = null;
    if (desync >= 0 && desync !== st.baseDesync)
      fail = 'desync novo no quadro ' + desync;
    else if (syncPhase)
      fail = 'voltou p/ barreira de sync (fase ' + syncPhase + ')';
    else if (stalls > this._stabCfg.stallBudget)
      fail = 'stalls demais na observação (' + stalls + ')';
    else if (elapsed >= this._stabCfg.observeMs * 2 &&
        frames < this._stabCfg.observeFrames)
      fail = 'quadros não avançaram (' + frames + ' em ' +
        Math.round(elapsed) + ' ms, ' + this._stabFocus() + ')';
    if (!fail && elapsed >= this._stabCfg.observeMs &&
        frames >= this._stabCfg.observeFrames) {
      this._stab = null;
      this._logStabilize('estavel', st.attempt,
        st.reason + '; hash sem desync novo, +' + frames +
        ' quadros, stalls +' + stalls);
      this._status('playing', 'conexão estabilizada na tentativa ' +
        st.attempt + '/' + this._stabCfg.maxAttempts +
        ' — hash estável, sem desync');
      this._emitStats(true);
      return;
    }
    if (fail) {
      if (st.attempt < this._stabCfg.maxAttempts) {
        this._logStabilize('tentando-de-novo', st.attempt, fail);
        this._stab = null;
        this._beginStabilize(fail, st.attempt + 1);
      } else {
        this._stab = null;
        this._logStabilize('desistiu', st.attempt,
          fail + '; limite de tentativas (sem loop infinito) — ' +
          'se o hash divergiu de verdade, precisa resync de estado');
        this._status('playing', 'estabilização desistiu após ' +
          st.attempt + ' tentativas (' + fail + ') — sessão segue, ' +
          'copie o console [netplay] ESTABILIZAÇÃO p/ diagnóstico');
        this._emitStats(true);
      }
      return;
    }
    this._stabArm(250);
  };
  NetplaySession.prototype._stabCancel = function () {
    if (this._stabTimer) clearTimeout(this._stabTimer);
    if (this._stabWaitTimer) clearTimeout(this._stabWaitTimer);
    this._stabTimer = null;
    this._stabWaitTimer = null;
    this._stabPending = null;
    this._stab = null;
  };
  NetplaySession.prototype.currentDelay = function () {
    return this.delayMode === 'manual' ? clampDelay(this.manualDelay)
      : this.controller.current;
  };
  NetplaySession.prototype.wantedDelay = function () { return this.currentDelay(); };

  /* Em sala/conectado: criar ou entrar em outra sala é recusado
     (a UI avisa em pt-BR e oferece o Desconectar ao lado do
     transporte); só sai desconectando. */
  NetplaySession.prototype.isActive = function () {
    return ['connecting', 'waiting', 'transferring', 'handshake',
      'playing'].includes(this.state);
  };
  NetplaySession.prototype.connect = function (cfg) {
    var self = this;
    if (this.isActive()) {
      this.onStatus(this.state, 'você já está numa sala de netplay — ' +
        'desconecte (botão Desconectar ao lado do transporte) antes ' +
        'de criar ou entrar em outra sala');
      return false;
    }
    this.disconnect(true);
    cfg = cfg || {};
    this._cfg = cfg;
    this.delayMode = cfg.delayMode === 'manual' ? 'manual' : 'auto';
    this.manualDelay = clampDelay(cfg.manualDelay || 2);
    // Escolha do host p/ a sala (delay é dele p/ todos): se a
    // negociação do hello subir acima dela (guest antigo), o
    // host impõe a escolha no begin e anuncia.
    this._roomDelayChoice = cfg.create
      ? { mode: this.delayMode,
          frames: this.delayMode === 'manual' ? this.manualDelay : 2 }
      : null;
    this.controller = new AdaptiveDelayController({
      initial: this.delayMode === 'manual' ? this.manualDelay : 2,
      windowMs: cfg.autoDelayWindowMs
    });
    this.checkFramebuffer = !!cfg.checkFramebuffer;
    // Câmera Top Gear deste peer: -1 slot do jogador, 0..19 piloto.
    this.cameraIndex = (cfg.cameraIndex == null ? -1
      : Math.max(-1, Math.min(19, cfg.cameraIndex | 0)));
    // Host escolhe 2..8 (padrão 2); guest adota o da sala no joined.
    this.maxPlayers = clampPlayerCount(cfg.maxPlayers);
    this.playerCount = this.maxPlayers;
    this._remoteHellos = new Map();
    this._relayHellos = [];
    this._negotiated = false;
    this._negotiating = false;
    this._startReceived = null;
    this._beginStarted = false;
    this._handshakeGen++;
    this._transferGuest = null;
    this._gameReadyPeers = new Set();
    this._hasLocalGame = cfg.hasLocalGame;
    this._localGame = null;
    if (cfg.localGame) {
      var checkedLocal = validateGameMeta(cfg.localGame);
      if (checkedLocal.ok) {
        this._localGame = Object.assign({}, checkedLocal.meta,
          { bytes: cfg.localGame.bytes || null });
      }
    }
    this._remoteGameMeta = null;
    this._gameReady = false;
    this._gameState = 'idle';
    this._receivedTemporary = false;
    this._serverStatusSent = '';
    if (cfg.create && this._hasLocalGame === false) {
      this._status('error', 'p/ criar sala abra um jogo de netplay ' +
        'primeiro (' + NETPLAY_SYSTEMS_LABEL + ') — sem jogo dá p/ ' +
        'entrar numa sala da lista e receber o jogo temporário do ' +
        'host (até 50 MB)');
      return false;
    }
    // Sala nasce do jogo: maxPlayers acima do teto do sistema
    // (ex.: Neo Geo 4P, Konami 8P) recusa aqui, sem sinalizar.
    var localSystem = (this._localGame && this._localGame.system) ||
      normalizeSystem(cfg.system);
    var localCap = systemMaxPlayers(localSystem);
    if ((cfg.create || cfg.createIfMissing) && localCap != null &&
        this.maxPlayers > localCap) {
      this._status('error', 'sala de ' + localSystem + ' vai até ' +
        localCap + ' jogadores (o jogo lê até ' + localCap +
        ' pads) — escolha até ' + localCap + ' no seletor de ' +
        'jogadores e crie de novo');
      return false;
    }
    var url = normalizeNetplayUrl(cfg.url,
      typeof location !== 'undefined' ? location : null);
    this.url = url;
    if (!parseNetplayUrl(url)) {
      this._status('error', 'endereço do servidor deve começar com ws:// ou wss://');
      return false;
    }
    // Web só WebRTC: criar força WebRTC no _openSignaling (cfg
    // transport é ignorado); entrar em sala sabidamente UDP puro
    // recusa aqui, sem sinalizar (servidor também recusa).
    if (!cfg.create && (cfg.roomTransport === 'udp' ||
        cfg.transport === 'udp')) {
      this._status('error', 'sala UDP puro não aceita web — ' +
        'escolha uma sala WebRTC na lista (UDP puro é só app nativo)');
      return false;
    }
    if (!cfg.create && !/^[A-Za-z0-9_-]{1,32}$/.test(String(cfg.room || ''))) {
      this._status('error', 'código da sala: 1-32 letras/números/-/_');
      return false;
    }
    this._status('connecting', 'conectando no servidor de salas…');
    var guestWithoutGame = !cfg.create && this._hasLocalGame === false;
    var prepare = guestWithoutGame
      ? Promise.resolve({ supported: true, gameHash: '', pendingGame: true })
      : this._prepareCore();
    prepare.then(function (prep) {
      if (self.state !== 'connecting') return;
      if (!prep.supported) {
        self._status('error', 'netplay só em ' + NETPLAY_SYSTEMS_LABEL +
          ': abra um jogo desses p/ criar sala, ou entre sem jogo ' +
          'numa sala da lista p/ receber o jogo temporário do host ' +
          '(até 50 MB)');
        return;
      }
      // Core diz o teto do jogo aberto (emu_netplay_max_players):
      // criar acima dele recusa mesmo se a UI deixar passar.
      if ((cfg.create || cfg.createIfMissing) &&
          prep.maxPlayers >= 2 && self.maxPlayers > prep.maxPlayers) {
        self._status('error', 'este jogo vai até ' + prep.maxPlayers +
          ' jogadores no netplay — escolha até ' + prep.maxPlayers +
          ' no seletor de jogadores e crie de novo');
        return;
      }
      self._gameHash = prep.gameHash || '';
      self._topGear = prep.topGear || null;
      self._openSignaling(url, cfg);
    }).catch(function (e) {
      self._status('error', 'netplay indisponível: ' + e.message);
    });
    return true;
  };

  NetplaySession.prototype._prepareCore = function () {
    if (this.remoteCore) return this.remoteCore.prepare();
    var core = this._core();
    if (!core) return Promise.resolve({ supported: false, gameHash: '' });
    return Promise.resolve({
      supported: core.supported(),
      maxPlayers: core.maxPlayers ? core.maxPlayers() : null,
      gameHash: core.gameHashHex ? core.gameHashHex() : '',
      topGear: core.topGear ? core.topGear() : null
    });
  };
  NetplaySession.prototype._coreHello = function (delay) {
    if (this.remoteCore) {
      return this.remoteCore.hello(delay, this.checkFramebuffer,
        this.playerCount);
    }
    var core = this._core();
    if (!core) return Promise.reject(new Error('core sem jogo aberto'));
    return Promise.resolve(core.hello(delay, this.checkFramebuffer,
      this.playerCount));
  };
  NetplaySession.prototype._coreNegotiate = function (bytes, delay) {
    if (this.remoteCore) {
      return this.remoteCore.negotiate(bytes, delay,
        this.checkFramebuffer, this.playerCount);
    }
    var core = this._core();
    if (!core) return Promise.reject(new Error('core sem jogo aberto'));
    return Promise.resolve(core.negotiate(bytes, delay,
      this.checkFramebuffer, this.playerCount));
  };
  NetplaySession.prototype._coreBegin = function (player, delay) {
    // Adaptativo do CORE desligado: quem manda é o controlador JS
    // (RTT/jitter/perda/stall do DataChannel) via requestDelay —
    // dois adaptativos brigando oscilariam o delay.
    if (this.remoteCore) {
      return this.remoteCore.begin(player, delay, this.checkFramebuffer,
        this.playerCount, this.cameraIndex);
    }
    var core = this._core();
    if (!core) return Promise.reject(new Error('core sem jogo aberto'));
    return Promise.resolve(core.begin(player, delay, false,
      this.checkFramebuffer, this.playerCount, this.cameraIndex));
  };
  NetplaySession.prototype._coreEnd = function () {
    try {
      if (this.remoteCore) this.remoteCore.end();
      else if (this._core()) this._core().end();
    } catch (e) { /* já fechado */ }
  };
  /* Aplica controle de sessão 8P no core (direto ou worker):
     drop-player/host-pause/host-resume no quadro combinado. */
  NetplaySession.prototype._coreSessionCtl = function (kind, player, frame) {
    try {
      if (this.remoteCore && this.remoteCore.sessionCtl) {
        this.remoteCore.sessionCtl(kind, player, frame);
      } else if (this._core()) {
        var core = this._core();
        if (kind === 'drop-player' && core.dropPlayer)
          core.dropPlayer(player, frame);
        else if (kind === 'host-pause' && core.hostPause)
          core.hostPause(frame);
        else if (kind === 'host-resume' && core.hostResume)
          core.hostResume();
      }
    } catch (e) { /* core antigo sem o controle: status avisa */ }
  };

  NetplaySession.prototype._applySessionCtl = function (kind, player, frame, extra) {
    this._coreSessionCtl(kind, player, frame);
    if (kind === 'drop-player') {
      this._status('playing', 'jogador ' + (player + 1) +
        ' caiu — sessão segue sem ele (slot neutro, pode voltar ' +
        'pela sincronização)');
    } else if (kind === 'host-pause') {
      if (extra && extra.auto) {
        if (this.player > 0) this._logStabilize('pausando-host',
          extra.attempt || 1,
          (extra.reason || 'pós-sync') + ' (host automático)');
        this._status('playing', 'estabilizando conexão: host pausou ' +
          'automaticamente no quadro ' + frame + ' (tentativa ' +
          (extra.attempt || 1) + ') — retoma sozinho');
      } else {
        this._status('playing', 'host pausou a sessão no quadro ' +
          frame + ' — aguardando o host retomar');
      }
    } else if (kind === 'host-resume') {
      if (extra && extra.auto) {
        if (this.player > 0) this._logStabilize(
          'retomando-observando-hash', extra.attempt || 1,
          extra.reason || 'pós-sync');
        this._status('playing', 'estabilizando conexão: host retomou, ' +
          'observando hash (tentativa ' + (extra.attempt || 1) + ')');
      } else {
        this._status('playing', 'host retomou a sessão — todos do mesmo quadro');
      }
    }
    this._emitStats(true);
  };

  /* Host: anuncia drop/pausa/resume p/ um quadro futuro
     combinado (margem p/ o ctl chegar) e aplica aqui. */
  NetplaySession.prototype._hostSessionCtl = function (kind, player, extra) {
    // Quadro ABSOLUTO do core (next_exec), não frames da sessão:
    // depois da barreira o exec já está no alvo (~600+) e pausar
    // em frames+delay+30 (~34) virava pausa imediata via
    // max(frame,next_exec), sem margem p/ o ctl chegar.
    var st = this._coreStats || {};
    var base = st.nextFrame != null ? st.nextFrame
      : ((st.sync && st.sync.target) || 0) + (st.frames || 0);
    var frame = base + this.currentDelay() + 30;
    var msg = { t: 'ctl', kind: kind, player: player, frame: frame };
    if (extra) {
      msg.auto = !!extra.auto;
      msg.attempt = extra.attempt || 1;
      msg.reason = String(extra.reason || '').slice(0, 160);
    }
    this._broadcastCtl(msg);
    this._applySessionCtl(kind, player, frame, extra);
  };

  NetplaySession.prototype.hostPauseResume = function (pause) {
    if (this.player !== 0 || this.state !== 'playing') return false;
    if (this._stab) {
      this._logStabilize('cancelada-manual', this._stab.attempt,
        'host usou o botão Pausar/Retomar');
      this._stabCancel();
    }
    this._hostSessionCtl(pause ? 'host-pause' : 'host-resume', 0);
    return true;
  };

  NetplaySession.prototype._coreRequestDelay = function (frames) {
    try {
      if (this.remoteCore) this.remoteCore.requestDelay(frames);
      else if (this._core()) this._core().requestManualDelay(frames);
    } catch (e) { /* core fechou */ }
  };

  NetplaySession.prototype._openSignaling = function (url, cfg) {
    var self = this;
    var ws;
    try { ws = this.socketFactory(url); } catch (e) {
      this._status('error', 'não consegui abrir o websocket: ' + e.message);
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = function () {
      var base = {
        p2p: true,
        client: 'web',
        // Uma sala por instância: servidor recusa segunda sala
        // desta aba (already-in-room) mesmo em outra conexão.
        clientId: self.clientId,
        transports: WEB_TRANSPORTS.slice(),
        name: cfg.name || '',
        game: cfg.game || '',
        system: cfg.system || '',
        delayMode: self.delayMode,
        delay: self.currentDelay(),
        // Transferência temporária: host anuncia metadados+SHA-256
        // (sem bytes) no formato do servidor — gameMeta{name,
        // system,sizeBytes,sha256,offerTemporary} (validateGameMeta
        // de netplay-server/src/protocol.js); guest declara o
        // SHA-256 local (gameSha256; ausente = sem jogo, plano de
        // transferência temporária) e aceita receber. gameTransfer
        // segue p/ servidor web antigo que só lê esse campo.
        gameMeta: serverGameMeta(self._localGame),
        gameSha256: self._localGame ? self._localGame.sha256 : undefined,
        gameTransfer: self._localGame ? {
          name: self._localGame.name, system: self._localGame.system,
          size: self._localGame.size, sha256: self._localGame.sha256,
          chunkBytes: self._localGame.chunkBytes,
          transferable: self._localGame.transferable
        } : null,
        hasLocalGame: self._hasLocalGame,
        acceptsGameTransfer: true
      };
      if (cfg.create) {
        // Web cria SEMPRE sala WebRTC (seletor travado na UI):
        // navegador não tem UDP puro.
        ws.send(JSON.stringify(Object.assign({ t: 'create', room: cfg.room || undefined,
          host: cfg.name || '', maxPlayers: self.maxPlayers,
          transport: 'webrtc' }, base)));
      } else {
        // maxPlayers só vale se o join criar a sala (createIfMissing);
        // sala existente manda no tamanho e o joined confirma.
        ws.send(JSON.stringify(Object.assign({ t: 'join', room: cfg.room,
          maxPlayers: self.maxPlayers,
          createIfMissing: !!cfg.createIfMissing }, base)));
      }
      self._startHeartbeat();
    };
    ws.onmessage = function (ev) { self._onSignaling(ev.data); };
    ws.onerror = function () {
      self._logDisconnect('erro no websocket de sinalização (' + url + ')');
      if (self.state !== 'error' && self.state !== 'playing') {
        self._status('error', netplayConnectionErrorText(url));
      }
    };
    ws.onclose = function (ev) {
      var motivoWs = 'websocket de sinalização fechou codigo=' +
        (ev && ev.code != null ? ev.code : '-') +
        (ev && ev.reason ? ' "' + ev.reason + '"' : '') +
        ' limpo=' + (ev && ev.wasClean ? 'sim' : 'não');
      self._logDisconnect(motivoWs);
      self._stopTimers();
      if (self.state === 'playing' && self.transport === 'webrtc') {
        // Sinalização caiu mas o DataChannel segue: jogo continua
        // P2P; só a sala some da lista. Declarado, sem parar.
        self._status('playing', 'servidor de salas caiu (' + motivoWs + ') — jogo segue P2P direto com os outros jogadores');
        return;
      }
      if (['playing', 'handshake', 'waiting', 'transferring'].includes(self.state)) {
        self._status('closed', 'conexão de netplay fechada (' + motivoWs + ') — jogo segue local (sem sincronia)');
        self._coreEnd();
      } else if (self.state === 'connecting') {
        self._status('error', 'servidor recusou/fechou a conexão (' + motivoWs + '; endereço errado?)');
      }
    };
  };

  NetplaySession.prototype._startHeartbeat = function () {
    var self = this;
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(function () {
      if (self.ws && self.ws.readyState === 1) {
        self.ws.send(JSON.stringify({ t: 'heartbeat' }));
      }
    }, 15000);
  };
  NetplaySession.prototype._stopHeartbeat = function () {
    if (this._heartbeatTimer) { clearInterval(this._heartbeatTimer); this._heartbeatTimer = null; }
  };
  NetplaySession.prototype._stopTimers = function () {
    this._stopHeartbeat();
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
    if (this._p2pTimer) { clearTimeout(this._p2pTimer); this._p2pTimer = null; }
    if (this._metaTimer) { clearTimeout(this._metaTimer); this._metaTimer = null; }
  };

  NetplaySession.prototype._onSignaling = function (data) {
    if (typeof data !== 'string') {
      // Binário pelo websocket = fallback/legado (inputs/hello),
      // sem remetente: input se identifica no pacote (player) e
      // hello se conta por chegada (ver _onPeerBytes).
      var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      this._onPeerBytes(null, bytes);
      return;
    }
    var msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    switch (msg.t) {
      case 'joined': {
        this.player = msg.player | 0;
        this.room = msg.room || null;
        var rt = normalizeRoomTransport(
          this.room || { transport: msg.transport,
            effectiveTransport: msg.effectiveTransport });
        this.roomTransport = rt.transport || 'webrtc';
        this.transport = rt.effectiveTransport || 'webrtc';
        this.effectiveTransport = this.transport;
        if (this.roomTransport === 'udp') {
          // Servidor atual recusa antes (transport-incompatible);
          // se um servidor antigo deixar entrar, a web não joga UDP.
          this.disconnect(true);
          this._status('error', 'sala UDP puro não aceita web — ' +
            'escolha uma sala WebRTC na lista');
          return;
        }
        if (msg.iceServers && msg.iceServers.length) this._serverIce = msg.iceServers;
        // Delay da sala é do host: guest adota já no joined
        // (antes do hello negociar acima da escolha dele).
        if (this.player > 0) {
          var rd = (this.room && this.room.delay) || msg.delay;
          var rm = (this.room && this.room.delayMode) || msg.delayMode;
          if (rd) this._applyRoomDelay(rm, rd);
        }
        // Tamanho da sessão = maxPlayers da SALA (quem entra numa
        // sala 8P joga 8P mesmo com o seletor local em 2). Web
        // fecha em 8: sala maior que isso recusa claro.
        var roomMax = this.room ? parseInt(this.room.maxPlayers, 10) : NaN;
        // Sala maior que o teto do sistema dela (servidor antigo
        // ou host mentiroso): recusa em vez de jogar com pad a mais.
        var roomSystem = this.room
          ? normalizeSystem(this.room.system ||
              (this.room.gameMeta && this.room.gameMeta.system)) : '';
        var roomCap = systemMaxPlayers(roomSystem);
        if (Number.isInteger(roomMax) && roomCap != null &&
            roomMax > roomCap) {
          this.disconnect(true);
          this._status('error', 'sala de ' + roomSystem + ' com ' +
            roomMax + ' jogadores — esse sistema vai até ' + roomCap +
            ' no netplay; entre numa sala de até ' + roomCap);
          return;
        }
        if (Number.isInteger(roomMax) && roomMax > WEB_MAX_PLAYERS) {
          this.disconnect(true);
          this._status('error', 'sala de ' + roomMax + ' jogadores — ' +
            'o netplay web vai até ' + WEB_MAX_PLAYERS +
            ' jogadores; entre numa sala de até ' + WEB_MAX_PLAYERS +
            ' ou jogue essa no app nativo');
          return;
        }
        if (Number.isInteger(roomMax) && roomMax >= 2) {
          this.maxPlayers = roomMax;
          this.playerCount = roomMax;
        }
        // Peers já na sala: playersDetail traz o nº de cada um
        // (playerNames sozinho erra o índice se houver vaga no
        // meio); sem detail, índice = jogador (salas sem vaga).
        var detail = (this.room && this.room.playersDetail) || null;
        if (detail && detail.length) {
          detail.forEach((p) => {
            if (p.player !== this.player) this._ensurePeer(p.player, p.name);
          });
        } else {
          var names = (this.room && this.room.playerNames) || [];
          names.forEach((name, i) => {
            if (i !== this.player) this._ensurePeer(i, name);
          });
        }
        if (this.player === 0 && this._hasLocalGame === false) {
          this._failGame('você entrou como host sem jogo aberto — ' +
            'abra um jogo de netplay p/ criar sala, ou entre numa sala ' +
            'existente da lista p/ receber o jogo temporário');
          return;
        }
        // Se o servidor já listar os metadados do host, o bloqueio
        // de >50 MB aparece antes mesmo do P2P fechar.
        var roomMeta = this._roomGameMeta(this.room);
        if (roomMeta && this.player > 0 && this._needsRemoteGame() &&
            !(this._localGame &&
              this._localGame.sha256 === roomMeta.sha256)) {
          this._remoteGameMeta = roomMeta;
          if (!roomMeta.transferable) {
            this._gameState = 'blocked';
            this._failGame(tooLargeText(roomMeta));
            return;
          }
        }
        // Malha abre já com quem está na sala (transferência do
        // guest não espera a sala encher); o JOGO só começa com
        // a sala cheia + hello de todos (ver _maybeHandshake).
        if (this.peers.size) this._startPeerLinks();
        if (this._roomFull()) {
          this._status('handshake', 'sala cheia (' + this.playerCount +
            '/' + this.playerCount + ') — abrindo conexão P2P com todos…');
          this._maybeHandshake();
        } else {
          this._status('waiting', 'sala ' + (this.room ? this.room.id : '') +
            ' criada/aberta como jogador ' + (this.player + 1) +
            ' — ela aparece na aba Netplay; esperando encher (' +
            (this.peers.size + 1) + '/' + this.playerCount + ' jogadores)…');
        }
        this._emitStats(true);
        break;
      }
      case 'peer-joined': {
        this._ensurePeer(msg.player, msg.name);
        if (msg.room) this.room = msg.room;
        this._startPeerLinks();
        if (this._roomFull()) {
          this._status('handshake', (msg.name || 'Jogador ' + (msg.player + 1)) +
            ' entrou e a sala encheu (' + this.playerCount + '/' +
            this.playerCount + ') — abrindo conexão P2P com todos…');
          this._maybeHandshake();
        } else if (this.state !== 'transferring') {
          this._status('waiting', (msg.name || 'Jogador ' + (msg.player + 1)) +
            ' entrou (' + (this.peers.size + 1) + '/' + this.playerCount +
            ' jogadores) — esperando encher p/ começar…');
        }
        this._emitStats(true);
        break;
      }
      case 'join-refused': {
        // Servidor recusou um guest (ex.: jogo >50 MiB sem o
        // mesmo arquivo): host fica sabendo o motivo, sala
        // segue aberta esperando outro jogador.
        if (msg.room) this.room = msg.room;
        if (this.state !== 'playing') {
          this._status('waiting', 'guest ' +
            (msg.guestName || '') + ' recusado pelo servidor: ' +
            (msg.message || msg.code || 'sem motivo') +
            ' — sala segue aberta esperando jogador');
        }
        break;
      }
      case 'peer': // legado
        break;
      case 'peer-left': {
        this._onPeerLeft(msg);
        break;
      }
      case 'room-closed': {
        var motivoSala = msg.reasonText || msg.reason || 'host saiu';
        this._logDisconnect('sala fechada pelo servidor: ' + motivoSala +
          (msg.player != null ? ' (jogador ' + (msg.player + 1) +
            (msg.name ? ' "' + msg.name + '"' : '') + ')' : ''));
        if (this.state !== 'playing' && this.state !== 'error') {
          this._status('closed', 'sala fechada (' + motivoSala + ') — jogo segue local');
          this._coreEnd();
        } else if (this.state === 'playing') {
          this._status('playing', 'sala fechada no servidor (' + motivoSala +
            ') — jogo segue P2P/local conforme a sessão');
        }
        break;
      }
      case 'signal': {
        this._onSignal(msg.from, msg.data);
        break;
      }
      case 'transport': {
        // transport = escolhido (não muda); effectiveTransport =
        // valendo (relay-fallback/relay-legacy declarado).
        if (msg.transport) {
          this.roomTransport = msg.transport === 'p2p'
            ? 'webrtc' : msg.transport;
        }
        this.transport = msg.effectiveTransport || msg.transport;
        if (this.transport === 'p2p') this.transport = 'webrtc';
        this.effectiveTransport = this.transport;
        if (this.room) {
          this.room.transport = this.roomTransport;
          this.room.effectiveTransport = this.transport;
        }
        this.fallbackReason = msg.reason || '';
        if (this.transport !== 'webrtc') {
          if (this._needsRemoteGame() && this.state !== 'playing') {
            // Jogo temporário só vai P2P (websocket é só sinalização).
            var meta = this._remoteGameMeta;
            this._failGame('P2P não fechou (' + this.fallbackReason +
              ') e o jogo temporário só transfere P2P — abra o mesmo ' +
              'arquivo local' + (meta
                ? ' ("' + meta.name + '", SHA-256 ' + meta.sha256 + ')'
                : ' do host') + ' e entre de novo');
            return;
          }
          this._status(this.state === 'playing' ? 'playing' : 'handshake',
            'P2P não fechou (' + this.fallbackReason + ') — usando relay do servidor (fallback declarado, mais latência)');
          this._maybeHandshake();
        }
        this._emitStats(true);
        break;
      }
      case 'room-updated':
      case 'transfer-complete': {
        // Host atualizou a sala / transferência concluiu:
        // statusText é do servidor (nunca derivar aqui) e o
        // delay vigente é o do host — guest aplica mesmo se o
        // ctl P2P ainda não chegou.
        if (msg.room) this.room = msg.room;
        var updDelay = (msg.room && msg.room.delay) || msg.delay;
        var updMode = (msg.room && msg.room.delayMode) || msg.delayMode;
        if (updDelay) this._applyRoomDelay(updMode, updDelay);
        if (msg.t === 'transfer-complete' &&
            this.state !== 'playing' && this.state !== 'error') {
          this._status(this.state === 'transferring'
              ? 'handshake' : this.state,
            'transferência temporária concluída — aguardando ' +
            'sincronização' +
            ((msg.room && msg.room.statusText)
              ? ' (' + msg.room.statusText + ')' : ''));
        }
        this._emitStats(true);
        break;
      }
      case 'error': {
        if (msg.code === 'already-in-room' && this.isActive()) {
          // Segunda sala recusada: mostra a mensagem do
          // servidor e mantém a sala atual (só sai pelo
          // Desconectar ao lado do transporte).
          this._status(this.state, msg.message ||
            'você já está numa sala — desconecte antes de criar ' +
            'ou entrar em outra sala');
          break;
        }
        // Erro da notificação de status (servidor antigo sem
        // status/transfer-complete, ou duplicada) não derruba
        // uma sessão que já está sincronizando/jogando.
        if (['not-ready', 'no-transfer', 'bad-status',
             'bad-transfer-state', 'unknown-message', 'bad-stabilize'].includes(msg.code) &&
            ['handshake', 'playing', 'transferring'].includes(this.state)) {
          this._emitStats(true);
          break;
        }
        this._status('error', 'servidor: ' + (msg.message || msg.code || 'erro'));
        break;
      }
      case 'ping': // fallback/legado: ping relayado (from/to na malha)
        if (msg.to == null || msg.to === this.player) {
          if (this.ws) this.ws.send(JSON.stringify({ t: 'pong', id: msg.id,
            ts: msg.ts, from: this.player, to: msg.from }));
        }
        break;
      case 'pong':
        this._onPong(msg.from != null ? msg.from : this._otherPlayer(), msg);
        break;
      case 'ctl':
        this._onCtl(msg.from != null ? msg.from : this._otherPlayer(), msg);
        break;
      default:
        break;
    }
  };

  NetplaySession.prototype._otherPlayer = function () {
    for (var p of this.peers.keys()) return p;
    return this.player === 0 ? 1 : 0;
  };

  /* Peer saiu. Jogando (ou host saiu): encerra como antes.
     Antes do jogo e guest saiu — inclusive sala 2P, o caso
     comum — a sala continua esperando outro entrar no lugar:
     hello/start já trocados são descartados (o substituto
     confere o jogo de novo), a vaga/progresso da transferência
     temporária libera e o status volta p/ esperando. Guest que
     recusou/falhou a transferência e desconectou NÃO fecha a
     sala do host. */
  NetplaySession.prototype._onPeerLeft = function (msg) {
    this._handshakeGen++;
    var left = msg.player;
    var motivoPeer = msg.reasonText || msg.reason || 'motivo não informado pelo servidor (servidor antigo?)';
    this._logDisconnect('jogador ' + ((left | 0) + 1) +
      (msg.name ? ' "' + msg.name + '"' : '') + ' desconectou: ' +
      motivoPeer + (msg.phase ? ' (fase dele: ' + msg.phase + ')' : ''));
    if (msg.room) this.room = msg.room;
    var peer = this.peers.get(left);
    if (peer) {
      try { if (peer.ctl) peer.ctl.close(); } catch (e) { /* ok */ }
      try { if (peer.game) peer.game.close(); } catch (e) { /* ok */ }
      try { if (peer.inputs) peer.inputs.close(); } catch (e) { /* ok */ }
      try { if (peer.pc) peer.pc.close(); } catch (e) { /* ok */ }
      this.peers.delete(left);
    }
    if (this.state === 'playing' && left > 0 && this.playerCount > 2) {
      // Guest caiu no meio (3-8P): host anuncia o drop num
      // quadro combinado e a sessão segue com os demais.
      if (this.player === 0) this._hostSessionCtl('drop-player', left);
      else this._status('playing', 'jogador ' + ((left | 0) + 1) +
        ' caiu — aguardando o host anunciar a queda do slot');
      this._emitStats(true);
      return;
    }
    if (this.state === 'playing' || left === 0) {
      this._stopTimers();
      this._coreEnd();
      if (this.state !== 'error') {
        this._status('closed', 'jogador ' + ((left | 0) + 1) +
          ' saiu (' + motivoPeer + ') — netplay encerrado, jogo segue local');
      }
      return;
    }
    this._remoteHellos.delete(left);
    this._relayHellos = [];
    this._negotiated = false;
    this._negotiatedDelay = 0;
    this._startReceived = null;
    this._helloSent = false;
    this.peers.forEach(function (p) { p.helloSent = false; });
    var wasTransferring = this._transferGuest === left ||
      this._pendingGameRequest === peer;
    if (this._transferGuest === left) this._transferGuest = null;
    if (this._pendingGameRequest === peer) this._pendingGameRequest = null;
    this._gameReadyPeers.delete(left);
    if (wasTransferring) {
      this._transfer = null;
      try { this.onGameTransfer(null); } catch (e) { /* UI */ }
      if (this._gameState === 'sending') this._gameState = 'idle';
    }
    if (this.state !== 'error') {
      this._status('waiting', 'jogador ' + ((left | 0) + 1) +
        (wasTransferring
          ? ' saiu durante a transferência do jogo temporário'
          : ' saiu antes de começar') + ' (' + motivoPeer + ')' +
        ' — sala segue aberta (' + (this.peers.size + 1) + '/' +
        this.playerCount + ' jogadores), esperando outro entrar…');
    }
    this._emitStats(true);
  };

  NetplaySession.prototype._ensurePeer = function (player, name) {
    var peer = this.peers.get(player);
    if (!peer) {
      peer = {
        player: player, name: name || '', pc: null, ctl: null, inputs: null,
        game: null, metaSent: false,
        rttMs: null, jitterMs: 0, lossRatio: 0,
        pingSeq: 0, pingSent: new Map(), pingLost: 0, pingTotal: 0,
        nextRemoteFrame: null, gapPackets: 0, totalPackets: 0,
        lastResendAt: 0, helloSent: false
      };
      this.peers.set(player, peer);
    }
    if (name) peer.name = name;
    return peer;
  };

  NetplaySession.prototype._iceServers = function () {
    var cfg = this._cfg || {};
    if (cfg.iceServers && cfg.iceServers.length) return cfg.iceServers;
    if (this._serverIce && this._serverIce.length) return this._serverIce;
    var servers = DEFAULT_ICE_SERVERS.slice();
    if (cfg.turn && cfg.turn.urls) {
      servers.push({ urls: cfg.turn.urls, username: cfg.turn.username || '',
        credential: cfg.turn.credential || '' });
    }
    return servers;
  };

  /* Abre o DataChannel com cada peer. Quem tem o menor nº de
     jogador oferece (evita glare); o outro responde. Sem WebRTC
     ou ICE que não fecha no prazo -> fallback declarado. */
  NetplaySession.prototype._startPeerLinks = function () {
    var self = this;
    if (this.transport !== 'webrtc') { this._maybeHandshake(); return; }
    if (!hasWebRtc() && !this._rtcInjected) {
      this._requestFallback('este navegador não tem WebRTC (ex.: Safari antigo)');
      return;
    }
    this.peers.forEach(function (peer) {
      if (peer.pc) return;
      var pc;
      try {
        pc = self.rtcFactory({ iceServers: self._iceServers() });
      } catch (e) { pc = null; }
      if (!pc) {
        self._requestFallback('WebRTC indisponível neste navegador');
        return;
      }
      peer.pc = pc;
      pc.onicecandidate = function (ev) {
        if (ev && ev.candidate) {
          self._sendSignal(peer.player, { kind: 'ice', candidate: ev.candidate });
        }
      };
      pc.ondatachannel = function (ev) { self._wireChannel(peer, ev.channel); };
      pc.onconnectionstatechange = function () {
        if (pc.connectionState === 'failed') {
          self._requestFallback('ICE falhou (NAT restrito sem servidor TURN)');
        } else if (pc.connectionState === 'disconnected' && self.state === 'playing') {
          self._status('playing', 'conexão P2P oscilando (disconnected) — lockstep segura nos stalls');
        }
      };
      if (self.player < peer.player) {
        // ctl confiável + game confiável (jogo temporário, separado
        // dos inputs) + inputs sem retransmissão/ordem.
        self._wireChannel(peer, pc.createDataChannel('ctl', { ordered: true }));
        self._wireChannel(peer, pc.createDataChannel('game', { ordered: true }));
        self._wireChannel(peer, pc.createDataChannel('inputs',
          { ordered: false, maxRetransmits: 0 }));
        Promise.resolve(pc.createOffer()).then(function (offer) {
          return pc.setLocalDescription(offer).then(function () {
            self._sendSignal(peer.player, { kind: 'offer', sdp: pc.localDescription || offer });
          });
        }).catch(function (e) {
          self._requestFallback('falha ao criar oferta WebRTC: ' + e.message);
        });
      }
    });
    // Prazo p/ o P2P fechar; estourou -> fallback declarado.
    if (this._p2pTimer) clearTimeout(this._p2pTimer);
    var timeout = (this._cfg && this._cfg.p2pTimeoutMs) || 12000;
    var armP2pTimer = function () {
      self._p2pTimer = setTimeout(function () {
        if (self.transport !== 'webrtc' || self.state === 'playing' ||
            self._channelsReady()) return;
        // Transferência temporária andando/concluída prova que o
        // P2P abriu: não derruba p/ relay só porque hello/begin
        // demorou (guest abrindo o jogo no worker). Espera mais.
        if (self._p2pEstablished() || self._sendingGame ||
            self._gameState === 'receiving' ||
            self._gameState === 'verifying' || self._gameReady ||
            self._receivedTemporary) {
          armP2pTimer();
          return;
        }
        self._requestFallback('P2P não conectou em ' +
          Math.round(timeout / 1000) +
          's (NAT/firewall; configure um TURN p/ esses casos)');
      }, timeout);
    };
    armP2pTimer();
  };

  NetplaySession.prototype._wireChannel = function (peer, channel) {
    var self = this;
    if (!channel) return;
    channel.binaryType = 'arraybuffer';
    if (channel.label === 'ctl') peer.ctl = channel;
    else if (channel.label === 'inputs') peer.inputs = channel;
    else if (channel.label === 'game') peer.game = channel;
    channel.onopen = function () {
      if (channel.label === 'ctl') self._announceGameMeta(peer);
      if (channel.label === 'game' && self._pendingGameRequest === peer) {
        self._pendingGameRequest = null;
        self._sendGameToPeer(peer);
      }
      self._maybeHandshake();
    };
    channel.onmessage = function (ev) {
      if (typeof ev.data === 'string') {
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.t === 'ping') {
          self._sendToPeer(peer, 'inputs', JSON.stringify({ t: 'pong', id: msg.id, ts: msg.ts }));
        } else if (msg.t === 'pong') {
          self._onPong(peer.player, msg);
        } else {
          self._onCtl(peer.player, msg);
        }
      } else {
        var bytes = ev.data instanceof Uint8Array ? ev.data : new Uint8Array(ev.data);
        if (channel.label === 'game' && isSyncBytes(bytes)) self._onSyncBytes(peer.player, bytes);
        else if (channel.label === 'game') self._onGameChunk(peer.player, bytes);
        else self._onPeerBytes(peer.player, bytes);
      }
    };
    channel.onclose = function () {
      if (!self.peers.has(peer.player)) return; // saída já tratada
      self._logDisconnect('canal P2P "' + channel.label + '" com jogador ' +
        (peer.player + 1) + ' fechou');
      if (channel.label === 'game' && peer.player === 0 &&
          self._gameState === 'receiving') {
        self._failGame('canal de transferência fechou no meio do jogo ' +
          'temporário — entre de novo p/ tentar outra vez');
        return;
      }
      if (self.state === 'playing' && self.transport === 'webrtc') {
        self._status('closed', 'canal P2P com o jogador ' +
          (peer.player + 1) + ' fechou — netplay encerrado, jogo segue local');
        self._coreEnd();
      }
    };
  };

  NetplaySession.prototype._channelsReady = function () {
    var ready = true;
    this.peers.forEach(function (peer) {
      if (!peer.ctl || peer.ctl.readyState !== 'open' ||
          !peer.inputs || peer.inputs.readyState !== 'open') ready = false;
    });
    return ready && this.peers.size > 0;
  };

  NetplaySession.prototype._sendSignal = function (to, data) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify({ t: 'signal', to: to, data: data }));
    }
  };

  NetplaySession.prototype._onSignal = function (from, data) {
    var self = this;
    var peer = this._ensurePeer(from, '');
    if (!peer.pc) {
      // Responder: cria o PC ao receber a oferta.
      this.transport = this.transport || 'webrtc';
      this.effectiveTransport = this.transport;
      var pc;
      try { pc = this.rtcFactory({ iceServers: this._iceServers() }); } catch (e) { pc = null; }
      if (!pc) { this._requestFallback('WebRTC indisponível neste navegador'); return; }
      peer.pc = pc;
      pc.onicecandidate = function (ev) {
        if (ev && ev.candidate) self._sendSignal(from, { kind: 'ice', candidate: ev.candidate });
      };
      pc.ondatachannel = function (ev) { self._wireChannel(peer, ev.channel); };
      pc.onconnectionstatechange = function () {
        if (pc.connectionState === 'failed') {
          self._requestFallback('ICE falhou (NAT restrito sem servidor TURN)');
        }
      };
    }
    var pc2 = peer.pc;
    if (data.kind === 'offer') {
      Promise.resolve(pc2.setRemoteDescription(data.sdp)).then(function () {
        return pc2.createAnswer();
      }).then(function (answer) {
        return pc2.setLocalDescription(answer).then(function () {
          self._sendSignal(from, { kind: 'answer', sdp: pc2.localDescription || answer });
        });
      }).catch(function (e) {
        self._requestFallback('falha na negociação WebRTC: ' + e.message);
      });
    } else if (data.kind === 'answer') {
      Promise.resolve(pc2.setRemoteDescription(data.sdp)).catch(function () { /* glare */ });
    } else if (data.kind === 'ice' && data.candidate) {
      Promise.resolve(pc2.addIceCandidate(data.candidate)).catch(function () { /* tardio */ });
    }
  };

  /* P2P já provado: algum DataChannel aberto (ctl/game/inputs).
     ICE failed tardio do navegador não pode trocar uma sessão
     saudável — transferência concluída/jogo rodando — p/ relay
     (regressão sala mkj479: caiu em relay, sync estourou o
     limite do servidor e o host saiu). Canal que fecha de
     verdade é tratado no onclose. */
  NetplaySession.prototype._p2pEstablished = function () {
    var open = false;
    this.peers.forEach(function (peer) {
      [peer.ctl, peer.game, peer.inputs].forEach(function (ch) {
        if (ch && ch.readyState === 'open') open = true;
      });
    });
    return open;
  };

  NetplaySession.prototype._requestFallback = function (reason) {
    if (this.transport !== 'webrtc') return;
    if (this._p2pEstablished() || this._beginStarted ||
        this.state === 'playing' || this._gameReady ||
        this._receivedTemporary || this._sendingGame ||
        this._gameState === 'receiving' ||
        this._gameState === 'verifying') {
      try {
        console.log('[netplay] fallback relay ignorado (' + reason +
          '): P2P já estabelecido, sessão segue WebRTC | ' +
          this._disconnectContext());
      } catch (e) { /* ok */ }
      return;
    }
    this.fallbackReason = reason;
    if (this._p2pTimer) { clearTimeout(this._p2pTimer); this._p2pTimer = null; }
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify({ t: 'fallback', reason: reason }));
      // O servidor confirma com {t:'transport'} p/ os dois lados;
      // até lá não manda input pelo websocket.
      this._status('handshake', 'P2P falhou (' + reason + ') — pedindo fallback relay ao servidor…');
    } else {
      this._status('error', 'P2P falhou (' + reason + ') e o servidor de salas não está acessível p/ fallback');
    }
  };

  /* Envia p/ um peer: DataChannel no P2P; websocket só no
     fallback/legado declarado. kind: 'ctl'|'inputs'. */
  NetplaySession.prototype._sendToPeer = function (peer, kind, data) {
    if (kind === 'game' && this.transport !== 'webrtc') return false;
    if (this.transport === 'webrtc') {
      var ch = kind === 'ctl' ? peer.ctl
        : kind === 'game' ? peer.game : peer.inputs;
      if (ch && ch.readyState === 'open') { ch.send(data); return true; }
      return false;
    }
    // Fallback relay declarado: o servidor espalha p/ a sala toda,
    // então ctl/ping JSON vai endereçado (from/to) e quem não é o
    // destino ignora — sem isso a malha 3-4P duplicaria tudo.
    if (typeof data === 'string') {
      try {
        var obj = JSON.parse(data);
        if (obj && (obj.t === 'ctl' || obj.t === 'ping' || obj.t === 'pong')) {
          obj.from = this.player;
          obj.to = peer.player;
          data = JSON.stringify(obj);
        }
      } catch (e) { /* texto cru legado: manda como veio */ }
    }
    if (this.ws && this.ws.readyState === 1) { this.ws.send(data); return true; }
    return false;
  };
  /* Ctl p/ todos os peers (start/delay/bye): um envio por peer no
     P2P; no relay cada cópia vai endereçada ao seu destino. */
  NetplaySession.prototype._broadcastCtl = function (obj) {
    var self = this;
    this.peers.forEach(function (peer) {
      self._sendToPeer(peer, 'ctl', JSON.stringify(obj));
    });
  };
  /* Ctl só p/ o host (game-ready/game-error do guest). */
  NetplaySession.prototype._sendCtlToHost = function (obj) {
    var host = this.peers.get(0);
    if (host) this._sendToPeer(host, 'ctl', JSON.stringify(obj));
  };

  /* ---------- transferência temporária do jogo ---------- */

  /* Metadados que o servidor lista na sala: gameMeta do servidor
     de salas ({sizeBytes,...}) ou gameTransfer do relay web. */
  NetplaySession.prototype._roomGameMeta = function (room) {
    if (!room) return null;
    var raw = room.gameMeta || room.gameTransfer || null;
    if (!raw && room.gameSha256) {
      raw = { name: room.game, system: room.system,
        size: room.gameSize, sha256: room.gameSha256 };
    }
    if (!raw) return null;
    var checked = validateGameMeta(raw);
    return checked.ok ? checked.meta : null;
  };

  NetplaySession.prototype._announceGameMeta = function (peer) {
    if (this.player !== 0 || !this._localGame || peer.metaSent) return;
    var meta = this._localGame;
    var sent = this._sendToPeer(peer, 'ctl', JSON.stringify({
      t: 'ctl', kind: 'game-meta',
      meta: { name: meta.name, system: meta.system, size: meta.size,
        sha256: meta.sha256, chunkBytes: meta.chunkBytes,
        transferable: meta.transferable }
    }));
    if (sent) peer.metaSent = true;
  };

  NetplaySession.prototype._emitTransfer = function (progress, force) {
    this._transfer = progress;
    var nowMs = this.now();
    if (!force && progress && !progress.done &&
        nowMs - this._transferAt < 100) return;
    this._transferAt = nowMs;
    try { this.onGameTransfer(progress); } catch (e) { /* UI */ }
    if (progress && this.state !== 'playing') {
      this._status('transferring', progress.text +
        ' (só nesta sessão, nada fica salvo)');
    }
    this._emitStats(false);
  };

  /* Erro claro de transferência: avisa o host (guest) ou todos
     (host), encerra a sessão e mantém o texto do erro na tela.
     Na malha, guest que falha NÃO derruba os outros guests. */
  NetplaySession.prototype._failGame = function (text, notify) {
    if (this._gameState !== 'error') this._gameState = 'error';
    if (notify) {
      var obj = { t: 'ctl', kind: notify.kind || 'game-error',
        code: notify.code || 'error', message: text };
      if (this.player > 0) this._sendCtlToHost(obj);
      else this._broadcastCtl(obj);
    }
    if (this._receiver) { this._receiver.abort(); this._receiver = null; }
    this._transfer = null;
    try { this.onGameTransfer(null); } catch (e) { /* UI */ }
    this.disconnect(true);
    this._status('error', text);
    this._emitStats(true);
  };

  NetplaySession.prototype._startMetaTimer = function () {
    var self = this;
    if (this._metaTimer || this._remoteGameMeta || this._gameReady) return;
    if (!this._needsRemoteGame() && !this._waitingGameMeta()) return;
    this._gameState = 'waiting-meta';
    var timeout = (this._cfg && this._cfg.gameMetaTimeoutMs) || 3000;
    this._metaTimer = setTimeout(function () {
      self._metaTimer = null;
      if (self._remoteGameMeta || self._gameReady ||
          self.state === 'playing' || self.state === 'error') return;
      if (self._needsRemoteGame()) {
        self._failGame('o host não anunciou o jogo (cliente antigo ou ' +
          'sem jogo aberto?) — sem metadados+SHA-256 não dá p/ receber ' +
          'o jogo temporário; abra o mesmo jogo localmente e ' +
          'entre de novo');
      } else {
        // Guest com jogo + host antigo: segue o hello legado.
        self._gameState = 'idle';
        self._maybeHandshake();
      }
    }, timeout);
  };

  /* Guest recebe o anúncio do host e decide: mesmo hash = pronto;
     >50 MiB = bloqueia pedindo arquivo local; senão pede chunks. */
  NetplaySession.prototype._onGameMeta = function (from, rawMeta) {
    if (this.player === 0 || from !== 0) return; // só o host anuncia
    var checked = validateGameMeta(rawMeta);
    if (!checked.ok) {
      this._failGame(checked.error,
        { kind: 'game-error', code: checked.code });
      return;
    }
    var meta = checked.meta;
    if (this._remoteGameMeta &&
        this._remoteGameMeta.sha256 === meta.sha256 &&
        (this._gameState === 'receiving' || this._gameReady)) return;
    this._remoteGameMeta = meta;
    if (this._metaTimer) { clearTimeout(this._metaTimer); this._metaTimer = null; }
    if (this._localGame && this._localGame.sha256 === meta.sha256) {
      this._gameReady = true;
      this._gameState = 'ready';
      this._sendCtlToHost({ t: 'ctl', kind: 'game-ready',
        sha256: meta.sha256, temporary: false });
      this._status('handshake', 'mesmo jogo confirmado pelo SHA-256 (' +
        meta.name + ', ' + formatMb(meta.size) + ' MB) — sincronizando…');
      this._maybeHandshake();
      this._maybeStart();
      return;
    }
    if (!meta.transferable) {
      this._gameState = 'blocked';
      this._failGame(tooLargeText(meta),
        { kind: 'game-blocked', code: 'too-large' });
      return;
    }
    if (this.transport !== 'webrtc') {
      this._failGame('o jogo temporário só transfere P2P (DataChannel) ' +
        'e esta sessão caiu p/ relay — abra o mesmo arquivo local ("' +
        meta.name + '", SHA-256 ' + meta.sha256 + ') e entre de novo',
        { kind: 'game-blocked', code: 'relay-no-transfer' });
      return;
    }
    if (!this.onGameReceived) {
      this._failGame('este cliente não sabe abrir jogo temporário — ' +
        'abra o mesmo arquivo local ("' + meta.name + '", SHA-256 ' +
        meta.sha256 + ') e entre de novo',
        { kind: 'game-blocked', code: 'no-receiver' });
      return;
    }
    var peer = this.peers.get(from) || this._ensurePeer(from, '');
    try {
      this._receiver = new GameReceiver(meta, {
        now: this.now.bind(this)
      });
    } catch (e) {
      this._failGame(e.message, { kind: 'game-blocked', code: e.code });
      return;
    }
    this._gameState = 'receiving';
    this._emitTransfer(this._receiver.progress(), true);
    this._sendToPeer(peer, 'ctl', JSON.stringify({
      t: 'ctl', kind: 'game-request', sha256: meta.sha256
    }));
  };

  NetplaySession.prototype._onGameChunk = function (from, bytes) {
    if (!this._receiver || this._gameState !== 'receiving') return;
    var progress;
    try {
      progress = this._receiver.accept(bytes);
    } catch (e) {
      this._failGame('transferência do jogo temporário falhou: ' +
        e.message + ' — entre de novo p/ tentar outra vez',
        { kind: 'game-error', code: e.code || 'bad-chunk' });
      return;
    }
    this._emitTransfer(progress, progress.done);
    if (this._receiver.isComplete()) this._finishReceiving(from);
  };

  NetplaySession.prototype._finishReceiving = function (from) {
    var self = this;
    var receiver = this._receiver;
    var meta = this._remoteGameMeta;
    this._gameState = 'verifying';
    this._status('transferring', 'jogo temporário recebido (' +
      formatMb(meta.size) + ' MB) — conferindo SHA-256…');
    receiver.verify().then(function () {
      var bytes = receiver.takeBytes();
      self._receiver = null;
      return Promise.resolve(self.onGameReceived(
        Object.assign({}, meta, { temporary: true }), bytes)
      ).then(function () {
        bytes = null; // app/core já copiaram; solta a referência
        self._receivedTemporary = true;
        self._hasLocalGame = true;
        self._localGame = Object.assign({}, meta, { bytes: null });
        return self._prepareCore();
      });
    }).then(function (prep) {
      if (self.state === 'error' || self.state === 'closed') return;
      if (!prep.supported) {
        self._failGame('o jogo temporário abriu mas o core não aceita ' +
          'netplay nele (só ' + NETPLAY_SYSTEMS_LABEL + ') — sessão encerrada',
          { kind: 'game-error', code: 'unsupported-core' });
        return;
      }
      self._gameHash = prep.gameHash || self._gameHash;
      if (prep.topGear) self._topGear = prep.topGear;
      self._gameReady = true;
      self._gameState = 'ready';
      self._transfer = null;
      try { self.onGameTransfer(null); } catch (e) { /* UI */ }
      self._sendCtlToHost({ t: 'ctl', kind: 'game-ready',
        sha256: meta.sha256, temporary: true });
      // Servidor limpa o "aguardando transferência" da lista.
      self._notifyServer({ t: 'transfer-complete',
        sha256: meta.sha256 });
      self._status('handshake', 'jogo temporário "' + meta.name +
        '" conferido (SHA-256 ok) e aberto só nesta sessão — ' +
        'sincronizando…');
      self._maybeHandshake();
      self._maybeStart();
    }).catch(function (e) {
      if (self._receiver) { self._receiver.abort(); self._receiver = null; }
      self._failGame('jogo temporário recusado: ' + e.message,
        { kind: 'game-error', code: e.code || 'receive-failed' });
    });
  };

  /* Host atende o pedido do guest (bloqueios repetidos aqui:
     guest modificado não força envio >50 MiB nem pelo relay). */
  NetplaySession.prototype._onGameRequest = function (from, msg) {
    var peer = this.peers.get(from);
    if (!peer || this.player !== 0) return;
    var meta = this._localGame;
    if (!meta) {
      this._sendToPeer(peer, 'ctl', JSON.stringify({ t: 'ctl',
        kind: 'game-error', code: 'no-game',
        message: 'host sem jogo aberto p/ enviar' }));
      return;
    }
    if (msg.sha256 && msg.sha256 !== meta.sha256) {
      this._sendToPeer(peer, 'ctl', JSON.stringify({ t: 'ctl',
        kind: 'game-error', code: 'hash-mismatch',
        message: 'guest pediu outro jogo (SHA-256 diferente do host)' }));
      return;
    }
    if (!meta.transferable) {
      this._gameState = 'blocked';
      this._sendToPeer(peer, 'ctl', JSON.stringify({ t: 'ctl',
        kind: 'game-blocked', code: 'too-large',
        message: tooLargeText(meta) }));
      this._status('waiting', 'guest sem o jogo, mas ele tem ' +
        formatMb(meta.size) + ' MB (limite 50 MB p/ temporário) — ' +
        'ele precisa abrir o mesmo arquivo local (SHA-256 ' +
        meta.sha256 + ')');
      return;
    }
    if (!meta.bytes) {
      this._sendToPeer(peer, 'ctl', JSON.stringify({ t: 'ctl',
        kind: 'game-error', code: 'no-bytes',
        message: 'host não tem os bytes do jogo em memória p/ enviar — ' +
          'reabra o jogo e crie a sala de novo' }));
      this._status('error', 'não tenho os bytes do jogo em memória p/ ' +
        'enviar ao guest — reabra o jogo e crie a sala de novo');
      return;
    }
    // Um guest por vez recebe o temporário nesta sala: quem chega
    // depois sem o jogo recebe recusa declarada (os demais
    // precisam do mesmo arquivo local), sem derrubar a sala.
    if (this._transferGuest != null && this._transferGuest !== from) {
      var busyText = 'só um guest por vez recebe o jogo temporário ' +
        'nesta sala (o jogador ' + (this._transferGuest + 1) +
        ' já está recebendo/recebeu) — os demais precisam abrir o ' +
        'mesmo arquivo local ("' + meta.name + '", SHA-256 ' +
        meta.sha256 + ') e entrar de novo';
      this._sendToPeer(peer, 'ctl', JSON.stringify({ t: 'ctl',
        kind: 'game-blocked', code: 'transfer-busy', message: busyText }));
      this._status('waiting', 'jogador ' + (from + 1) + ' sem o jogo: ' +
        busyText);
      return;
    }
    this._transferGuest = from;
    if (this.transport !== 'webrtc' || !peer.game ||
        peer.game.readyState !== 'open') {
      this._pendingGameRequest = peer;
      this._status('transferring', 'guest pediu o jogo temporário "' +
        meta.name + '" (' + formatMb(meta.size) +
        ' MB) — aguardando o canal P2P de transferência abrir…');
      return;
    }
    this._sendGameToPeer(peer);
  };

  NetplaySession.prototype._sendGameToPeer = function (peer) {
    var self = this;
    if (this._sendingGame || !this._localGame) return;
    var meta = this._localGame;
    this._sendingGame = true;
    this._gameState = 'sending';
    sendGameBytes(peer.game, meta.bytes, meta, {
      now: this.now.bind(this),
      isCancelled: function () {
        return self.state === 'error' || self.state === 'closed' ||
          !self.peers.has(peer.player);
      },
      onProgress: function (progress) {
        self._emitTransfer(progress, progress.done);
      }
    }).then(function () {
      self._sendingGame = false;
      self._gameState = 'waiting-meta';
      self._transfer = null;
      try { self.onGameTransfer(null); } catch (e) { /* UI */ }
      self._sendToPeer(peer, 'ctl', JSON.stringify({ t: 'ctl',
        kind: 'game-sent', sha256: meta.sha256 }));
      self._status('handshake', 'jogo temporário enviado (' +
        formatMb(meta.size) + ' MB) — guest conferindo o SHA-256…');
      self._maybeHandshake();
    }).catch(function (e) {
      self._sendingGame = false;
      if (e.code === 'cancelled') return;
      // Falha com um guest não derruba a sala/malha: avisa ele,
      // libera a vaga do temporário e segue esperando.
      if (self._transferGuest === peer.player) self._transferGuest = null;
      self._gameState = 'idle';
      self._transfer = null;
      try { self.onGameTransfer(null); } catch (err) { /* UI */ }
      self._sendToPeer(peer, 'ctl', JSON.stringify({ t: 'ctl',
        kind: 'game-error', code: e.code || 'send-failed',
        message: 'envio do jogo temporário falhou: ' + e.message }));
      self._status('waiting', 'envio do jogo temporário p/ o jogador ' +
        (peer.player + 1) + ' falhou: ' + e.message +
        ' — sala segue aberta (' + (self.peers.size + 1) + '/' +
        self.playerCount + ' jogadores)');
    });
  };

  /* Hello só com a sala CHEIA e (no P2P) canal com TODOS os
     peers aberto: player_count do hello é o da sala e ninguém
     começa com gente faltando. Anúncio do jogo/transferência
     acontecem antes, com quem já entrou. */
  NetplaySession.prototype._maybeHandshake = function () {
    var self = this;
    if (this.state === 'playing' || this._beginStarted) return;
    if (!this.peers.size) return;
    // Host anuncia metadados+SHA-256 assim que o ctl abre (relay:
    // ctl vai pelo websocket, só o anúncio — bytes nunca).
    this.peers.forEach(function (peer) { self._announceGameMeta(peer); });
    if (!this._roomFull()) {
      if (this._needsRemoteGame() || this._waitingGameMeta()) {
        this._startMetaTimer();
      }
      return;
    }
    if (this.transport === 'webrtc' && !this._channelsReady()) return;
    if (this._needsRemoteGame() || this._waitingGameMeta()) {
      this._startMetaTimer();
      if (this.state !== 'transferring') {
        this._status('handshake', this._remoteGameMeta
          ? 'recebendo o jogo temporário do host antes de sincronizar…'
          : 'aguardando o host anunciar o jogo (metadados + SHA-256)…');
      }
      return;
    }
    if (this._helloSent) { this._maybeStart(); return; }
    if (this._p2pTimer) { clearTimeout(this._p2pTimer); this._p2pTimer = null; }
    this._status('handshake', 'jogador ' + (this.player + 1) + '/' +
      this.playerCount +
      ' — conferindo se é o mesmo jogo (hello com hash do core, via ' +
      (this.transport === 'webrtc' ? 'WebRTC P2P' : 'relay fallback') + ')…');
    var gen = this._handshakeGen;
    this._coreHello(this.currentDelay()).then(function (hello) {
      if (gen !== self._handshakeGen) { self._maybeHandshake(); return; }
      if (self.transport !== 'webrtc') {
        // Relay espalha o binário p/ a sala: um envio só.
        var first = self.peers.values().next().value;
        if (first && self._sendToPeer(first, 'ctl', hello)) {
          self.peers.forEach(function (peer) { peer.helloSent = true; });
        }
      } else {
        self.peers.forEach(function (peer) {
          if (!peer.helloSent &&
              self._sendToPeer(peer, 'ctl', hello)) {
            peer.helloSent = true;
          }
        });
      }
      self._helloSent = self.peers.size > 0 &&
        Array.from(self.peers.values()).every(function (peer) {
          return peer.helloSent;
        });
      self._maybeStart();
    }).catch(function (e) {
      self._status('error', 'netplay: ' + e.message);
    });
  };

  NetplaySession.prototype._onPeerBytes = function (from, bytes) {
    if (isSyncBytes(bytes)) {
      // Relay espalha p/ a sala: destino no bitmap[15] (ack=host).
      var kind = bytes[4];
      var toMask = kind === 5 ? 1 : bytes[63];
      if (toMask && !(toMask & (1 << this.player))) return;
      this._onSyncBytes(from != null ? from : bytes[5], bytes);
      return;
    }
    if (isHello(bytes)) {
      if (this.state === 'playing' || this._beginStarted) return;
      if (from == null) {
        // Fallback relay: hello binário sem remetente; conta por
        // chegada (cada peer manda um; duplicado não passa do teto).
        if (this._relayHellos.length < this._expectedPeers()) {
          this._relayHellos.push(bytes);
        }
      } else {
        this._remoteHellos.set(from, bytes);
      }
      this._maybeHandshake();
      this._maybeStart();
      return;
    }
    if (this.state !== 'playing') return;
    // Input se identifica no pacote (relay sem remetente incluso).
    var pkt = parseInputPacket(bytes);
    this._trackInputGap(from != null ? from : (pkt ? pkt.player : null),
      bytes);
    if (this.remoteCore) {
      // Worker valida o slot: sem remetente ele assumia jogador 0
      // e o host derrubava a sessão ao receber input do guest
      // (SlotMismatch -8). Relay não traz remetente, mas o pacote
      // NPK se identifica em pkt.player.
      this.onCorePacket(bytes, from != null ? from :
        (pkt ? pkt.player : 0));
    } else if (this._core()) {
      var code = this._core().receive(bytes);
      if (code !== 0) this.noteCoreError(code);
    }
  };

  /* Perda no canal sem retransmissão: a redundância de 8 inputs
     do NPK2 cobre buracos curtos; buraco maior pede resend. */
  NetplaySession.prototype._trackInputGap = function (from, bytes) {
    var peer = this.peers.get(from);
    var pkt = parseInputPacket(bytes);
    if (!peer || !pkt) return;
    peer.totalPackets++;
    var start = pkt.frame - pkt.count + 1;
    if (peer.nextRemoteFrame == null) {
      peer.nextRemoteFrame = pkt.frame + 1;
      // Primeiro pacote já depois do início combinado
      // (alvo+delay): os anteriores se perderam no meio da
      // barreira — pede resend deles, senão o lockstep trava
      // esperando um quadro que nunca chega.
      var expectedStart = this._syncTargetLast != null
        ? this._syncTargetLast + this.currentDelay() : null;
      if (expectedStart != null && start > expectedStart) {
        peer.lastResendAt = this.now();
        this._sendToPeer(peer, 'ctl', JSON.stringify(
          { t: 'ctl', kind: 'resend', fromFrame: expectedStart }));
      }
      return;
    }
    if (start > peer.nextRemoteFrame) {
      peer.gapPackets += start - peer.nextRemoteFrame;
      var nowMs = this.now();
      if (nowMs - peer.lastResendAt > 250) {
        peer.lastResendAt = nowMs;
        this._sendToPeer(peer, 'ctl', JSON.stringify(
          { t: 'ctl', kind: 'resend', fromFrame: peer.nextRemoteFrame }));
      }
    }
    if (pkt.frame + 1 > peer.nextRemoteFrame) peer.nextRemoteFrame = pkt.frame + 1;
    var expected = peer.totalPackets + peer.gapPackets;
    peer.lossRatio = expected > 0 ? peer.gapPackets / expected : 0;
  };

  NetplaySession.prototype._onCtl = function (from, msg) {
    if (!msg || msg.t !== 'ctl') return;
    // Relay espalha ctl p/ a sala: só o destino age.
    if (msg.to != null && msg.to !== this.player) return;
    if (msg.kind === 'start') {
      if (this.player !== 0 && from === 0 && this.state !== 'playing') {
        // Start do host guardado até o hello de TODOS chegar e
        // negociar aqui também; begin só depois disso.
        this._startReceived = {
          delay: clampDelay(msg.delay),
          playerCount: msg.playerCount
            ? clampPlayerCount(msg.playerCount) : this.playerCount
        };
        this._maybeHandshake();
        this._maybeStart();
      }
    } else if (msg.kind === 'resend') {
      // Reenvia pacotes guardados que cobrem o buraco pedido.
      // Relay: remetente vem em msg.from (from pode ser null).
      var peer = this.peers.get(from != null ? from : msg.from);
      if (!peer) return;
      var fromFrame = msg.fromFrame | 0;
      var sent = 0;
      // Teto alto: na entrada o host amostra até o lead máximo
      // (121 quadros) enquanto o guest ainda está na barreira e
      // descarta esses inputs (sync_paused); reenviar só 32
      // fazia o guest andar 32 quadros e travar no seguinte,
      // sem novo pedido (o gap já tinha sido "visto").
      for (var i = 0; i < this._sentPackets.length && sent < 256; i++) {
        var item = this._sentPackets[i];
        if (item.frame >= fromFrame && item.frame < fromFrame + 256) {
          this._sendToPeer(peer, 'inputs', item.bytes);
          sent++;
        }
      }
    } else if (msg.kind === 'delay') {
      var p = this.peers.get(from);
      if (p) { p.delay = msg.delay; p.delayMode = msg.delayMode; }
      // Delay da sala é do HOST: anúncio dele aplica em todos;
      // guest anunciando é ignorado (só overlay/stats).
      if (from === 0 && this.player > 0) {
        this._applyRoomDelay(msg.delayMode, msg.delay);
      }
      this._emitStats(true);
    } else if (msg.kind === 'game-meta') {
      this._onGameMeta(from, msg.meta);
    } else if (msg.kind === 'game-request') {
      this._onGameRequest(from, msg);
    } else if (msg.kind === 'game-ready') {
      if (this.player === 0) {
        this._gameReadyPeers.add(from);
        this._gameReady = true;
        this._gameState = 'ready';
        this._status('handshake', 'jogador ' + (from + 1) + (msg.temporary
          ? ' recebeu e conferiu o jogo temporário'
          : ' já tinha o mesmo jogo (SHA-256 confere)') +
          ' (' + (this.peers.size + 1) + '/' + this.playerCount +
          ' na sala) — sincronizando…');
        this._maybeHandshake();
        this._maybeStart();
      }
    } else if (msg.kind === 'game-sent') {
      if (from === 0 && this._gameState === 'receiving') {
        this._status('transferring', 'host terminou de enviar — ' +
          'recebendo/conferindo o jogo temporário…');
      }
    } else if (msg.kind === 'game-blocked' || msg.kind === 'game-error') {
      if (this.player === 0) {
        // Guest bloqueado/sem jogo: ele sai e a sala segue
        // esperando substituto (não derruba host nem os outros).
        this._status('waiting', 'jogador ' + (from + 1) + ': ' +
          (msg.message ||
            'transferência do jogo temporário recusada') +
          ' — sala segue aberta (' + (this.peers.size + 1) + '/' +
          this.playerCount + ' jogadores)');
        this._emitStats(true);
      } else if (from === 0) {
        this._failGame(msg.message ||
          'transferência do jogo temporário recusada pelo host');
      }
      // game-error de outro guest não é p/ mim: ignora.
    } else if (msg.kind === 'sync-ready') {
      if (this.player === 0 && from > 0) {
        if (!this._syncReady) this._syncReady = new Map();
        this._syncReady.set(from, msg.target | 0);
        var pend = this._stabPending;
        if (pend) {
          var ready2 = 0;
          var self2 = this;
          this.peers.forEach(function (peer) {
            var t = self2._syncReady.get(peer.player);
            if (t != null && t >= pend.target) ready2++;
          });
          if (ready2 >= this.peers.size) {
            this._stabPending = null;
            if (this._stabWaitTimer) clearTimeout(this._stabWaitTimer);
            this._stabWaitTimer = null;
            this._beginStabilize(pend.reason, 1);
          }
        }
      }
    } else if (msg.kind === 'drop-player' ||
        msg.kind === 'host-pause' || msg.kind === 'host-resume') {
      // Controle de sessão é do host: guest aplica o mesmo
      // quadro; anúncio de outro guest é ignorado.
      // Aceita também em handshake: a estabilização do host pode
      // anunciar pausa/retomada enquanto o guest ainda está na
      // fase 5 da barreira; ignorar o resume congelava o guest.
      if (from === 0 && this.player > 0 &&
          (this.state === 'playing' || this.state === 'handshake')) {
        this._applySessionCtl(msg.kind, msg.player | 0, msg.frame | 0,
          { auto: !!msg.auto, attempt: msg.attempt | 0,
            reason: msg.reason || '' });
      }
    } else if (msg.kind === 'bye') {
      if (this.state === 'playing' && from > 0 && this.playerCount > 2) {
        // Guest saiu no meio (3-8P): host anuncia o drop e a
        // sessão segue; guest espera o anúncio do host.
        if (this.player === 0) this._hostSessionCtl('drop-player', from);
        else this._status('playing', 'jogador ' + (from + 1) +
          ' saiu — aguardando o host anunciar a queda do slot');
      } else if (this.state === 'playing' || from === 0) {
        this._stopTimers();
        this._coreEnd();
        this._status('closed', 'jogador ' + (from + 1) +
          ' saiu — netplay encerrado, jogo segue local');
      }
      // Guest saindo antes do jogo: peer-left da sinalização
      // limpa a vaga e a sala continua esperando.
    }
  };

  /* Começa só com: sala cheia, meu hello enviado p/ todos, hello
     de TODOS recebido e negociado (mesmo jogo/sistema/contagem;
     delay da sala = escolha do host; guest adota no joined e
     o hello dele já carrega esse valor). Host manda start p/ cada
     guest e começa; guest começa no start do host. */
  NetplaySession.prototype._maybeStart = function () {
    var self = this;
    if (this.state === 'playing' || this._beginStarted ||
        this._negotiating) return;
    if (!this._roomFull() || !this._helloSent ||
        !this._hellosComplete()) return;
    if (this._negotiated) {
      if (this.player === 0) {
        this._broadcastCtl({ t: 'ctl', kind: 'start',
          delay: this._negotiatedDelay,
          playerCount: this.playerCount });
        this._begin(this._negotiatedDelay);
      } else if (this._startReceived) {
        if (this._startReceived.playerCount !== this.playerCount) {
          this._status('error', 'host começou com ' +
            this._startReceived.playerCount + ' jogadores e a sala ' +
            'é de ' + this.playerCount + ' — sessão recusada');
          this.disconnect(true);
          return;
        }
        this._begin(this._startReceived.delay);
      }
      return;
    }
    var hellos = Array.from(this._remoteHellos.entries())
      .map(function (e) { return { player: e[0], bytes: e[1] }; })
      .concat(this._relayHellos.map(function (bytes) {
        return { player: null, bytes: bytes };
      }));
    this._negotiating = true;
    var gen = this._handshakeGen;
    var chain = Promise.resolve(this.currentDelay());
    hellos.forEach(function (h) {
      chain = chain.then(function (best) {
        if (best <= 0) return best;
        return self._coreNegotiate(h.bytes, self.currentDelay())
          .then(function (negotiated) {
            return negotiated <= 0 ? negotiated
              : Math.max(best, negotiated);
          });
      });
    });
    chain.then(function (negotiated) {
      self._negotiating = false;
      if (gen !== self._handshakeGen) { self._maybeStart(); return; }
      if (negotiated <= 0) {
        var bad = hellos.map(function (h) {
          return decodeHello(h.bytes);
        }).filter(Boolean)[0];
        self._status('error', 'jogo/sistema/número de jogadores ' +
          'diferente de algum jogador' +
          (bad ? ' (hash dele ' + bad.gameHash + ', seu ' +
            self._gameHash + ', jogadores dele ' + bad.playerCount +
            ', da sala ' + self.playerCount + ')' : '') +
          ' — abram exatamente o mesmo arquivo numa sala ' +
          'do mesmo tamanho' +
          (self._remoteGameMeta
            ? ' (SHA-256 do host: ' + self._remoteGameMeta.sha256 + ')'
            : ''));
        self.disconnect(true);
        return;
      }
      self._negotiated = true;
      self._negotiatedDelay = negotiated;
      self.controller.pin(negotiated, self.now());
      if (self.delayMode === 'manual') self.manualDelay = negotiated;
      self._maybeStart();
    }).catch(function (e) {
      self._negotiating = false;
      if (gen !== self._handshakeGen) return;
      self._status('error', 'netplay: ' + e.message);
    });
  };

  NetplaySession.prototype._begin = function (delay) {
    var self = this;
    if (this._beginStarted) return;
    this._beginStarted = true;
    var gen = this._handshakeGen;
    this._coreBegin(this.player, delay).then(function (code) {
      if (gen !== self._handshakeGen) {
        // Alguém saiu no meio do begin: desfaz e volta a esperar.
        self._beginStarted = false;
        self._coreEnd();
        return;
      }
      if (code !== 0) {
        var beginReason = code === -8
          ? 'Top Gear câmera por jogador é p/ 2 jogadores nesta ROM ' +
            '(piloto index 0..19) — crie sala de 2 jogadores'
          : 'core recusou iniciar o netplay de ' +
            self.playerCount + ' jogadores como jogador ' +
            (self.player + 1) + ' (código ' + code + ')';
        self._status('error', beginReason);
        self.disconnect(false, beginReason);
        return;
      }
      self._status('playing', 'netplay rodando via ' +
        (self.transport === 'webrtc' ? 'WebRTC P2P DataChannel' : 'relay (fallback declarado)') +
        ': você é o jogador ' + (self.player + 1) + ' de ' +
        self.playerCount + ', delay ' + delay +
        ' quadro(s) (' + (self.delayMode === 'auto' ? 'automático' : 'manual') +
        ') — sincronizando pelo estado do host (host pausa, guest adota a tela dele)' +
        (self._topGear && self._topGear.candidate
          ? ' · Top Gear fullscreen: sua câmera é o jogador ' +
            (self.player + 1) + ' (slot ' + self.player + ')'
          : '') +
        (self._receivedTemporary
          ? ' (jogo temporário do host, só nesta sessão)' : ''));
      // Delay da sala é do host: negociação acima da escolha
      // dele (guest antigo) é corrigida e anunciada p/ todos.
      if (self.player === 0 && self._roomDelayChoice &&
          delay !== self._roomDelayChoice.frames) {
        self.delayMode = self._roomDelayChoice.mode;
        self.manualDelay = self._roomDelayChoice.frames;
        self.controller.pin(self._roomDelayChoice.frames, self.now());
        self._coreRequestDelay(self._roomDelayChoice.frames);
        self._broadcastCtl({ t: 'ctl', kind: 'delay',
          delay: self._roomDelayChoice.frames,
          delayMode: self.delayMode });
        self._updateRoomDelay();
      }
      self._startPing();
      self._emitStats(true);
    }).catch(function (e) {
      self._status('error', 'netplay: ' + e.message);
    });
  };

  NetplaySession.prototype._startPing = function () {
    var self = this;
    if (this._pingTimer) clearInterval(this._pingTimer);
    var ping = function () {
      if (self.state !== 'playing') return;
      self.peers.forEach(function (peer) {
        var id = ++peer.pingSeq;
        peer.pingSent.set(id, self.now());
        peer.pingTotal++;
        // Ping antigo sem resposta = perda.
        peer.pingSent.forEach(function (ts, pid) {
          if (self.now() - ts > 2000) { peer.pingSent.delete(pid); peer.pingLost++; }
        });
        self._sendToPeer(peer, 'inputs',
          JSON.stringify({ t: 'ping', id: id, ts: self.now() }));
      });
    };
    ping();
    this._pingTimer = setInterval(ping, 500);
  };

  NetplaySession.prototype._onPong = function (from, msg) {
    var peer = this.peers.get(from);
    if (!peer) return;
    var rtt = Math.max(0, this.now() - msg.ts);
    peer.pingSent.delete(msg.id);
    if (peer.rttMs != null) {
      peer.jitterMs = peer.jitterMs * 0.75 + Math.abs(rtt - peer.rttMs) * 0.25;
    }
    peer.rttMs = peer.rttMs == null ? rtt : peer.rttMs * 0.75 + rtt * 0.25;
    var pingLoss = peer.pingTotal > 0 ? peer.pingLost / peer.pingTotal : 0;
    peer.lossRatio = Math.max(peer.lossRatio || 0, pingLoss);
    this._observeDelay();
    this._emitStats(false);
  };

  /* Ajuste de atraso por qualidade/desempenho da conexão:
     pior peer manda; stalls vêm das stats do core. */
  NetplaySession.prototype._observeDelay = function () {
    if (this.state !== 'playing' || this.delayMode !== 'auto' || this.player !== 0) return; // AUTO é do host
    var worst = null;
    this.peers.forEach(function (peer) {
      if (peer.rttMs != null && (!worst || peer.rttMs > worst.rttMs)) worst = peer;
    });
    if (!worst) return;
    var stalls = this._coreStats ? (this._coreStats.stalls || 0) : 0;
    var stallsDelta = Math.max(0, stalls - this._lastStalls);
    this._lastStalls = stalls;
    var before = this.controller.current;
    var after = this.controller.observe({
      rttMs: worst.rttMs, jitterMs: worst.jitterMs,
      lossRatio: worst.lossRatio, stallsDelta: stallsDelta
    }, this.now());
    if (after !== before) {
      this._coreRequestDelay(after);
      this._broadcastCtl({ t: 'ctl', kind: 'delay', delay: after, delayMode: 'auto' });
      this._updateRoomDelay();
      this._emitStats(true);
    }
  };

  /* Status limpo da sala no servidor: sem avisar, a lista
     ficava "aguardando transferência temporária" depois do
     sync. Guest que recebeu o temporário avisa
     transfer-complete (SHA-256 conferido); sincronizado/
     jogando avisa {t:'status'}. Servidor antigo que recusa
     não derruba a sessão (ver case 'error'). */
  NetplaySession.prototype._notifyServer = function (obj) {
    if (this.ws && this.ws.readyState === 1) {
      try { this.ws.send(JSON.stringify(obj)); } catch (e) { /* ok */ }
    }
  };
  NetplaySession.prototype._notifyServerStatus = function (status) {
    if (this._serverStatusSent === status) return;
    this._serverStatusSent = status;
    this._notifyServer({ t: 'status', status: status });
  };

  /* Delay da sala anunciado pelo servidor/host: guest adota
     (joined/room-updated) antes do hello, p/ a negociação não
     subir acima da escolha do host. */
  NetplaySession.prototype._applyRoomDelay = function (mode, frames) {
    if (this.player <= 0 || !frames) return;
    this.delayMode = mode === 'manual' ? 'manual' : 'auto';
    var f = clampDelay(frames);
    this.manualDelay = f;
    this.controller.pin(f, this.now());
    if (this.state === 'playing') this._coreRequestDelay(f);
    this._emitStats(true);
  };
  NetplaySession.prototype._updateRoomDelay = function () {
    if (this.player === 0 && this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify({ t: 'update',
        delayMode: this.delayMode, delay: this.currentDelay() }));
    }
  };

  /* Stats do core remoto (worker) alimentam stalls/delay/overlay. */
  NetplaySession.prototype.noteCoreStats = function (stats) {
    this._coreStats = stats;
    if (stats && stats.sync)
      this._noteSyncPhase(stats.sync.phase, stats.sync.progress,
        stats.sync.target);
    if (this._stab && this._stab.phase === 'observing')
      this._stabTick();
    this._observeDelay();
    this._emitStats(false);
  };
  NetplaySession.prototype.noteCoreError = function (code, message) {
    var detail = message || ERROR_TEXT[String(code)] || ('erro ' + code);
    var reason = 'erro do core ' + code + ': ' + detail;
    this._status('error', 'netplay: ' + reason);
    this.disconnect(false, reason);
  };

  /* Barreira de sincronização: mensagens NSY1 do core p/ os peers
     (canal game do WebRTC; relay só no fallback declarado) e as
     que chegam p/ o core (direto ou via worker). */
  /* Relay: NSY1 com ritmo. Estado SNES ~800 chunks de 1088 B;
     sem ritmo o core despeja dezenas/quadro e o servidor de
     salas fecha o host por >300 mensagens/s (inputs a 60/s +
     ping já ocupam parte do teto) — regressão mkj479, stalls
     8800 e host desconectado. 200/s deixa folga p/ input/ctl e
     entrega o estado em ~4 s, dentro da barreira de 60 s. */
  function relaySyncKey(bytes) {
    if (!bytes || bytes.length < 48 ||
        bytes[0] !== 0x4e || bytes[1] !== 0x53 ||
        bytes[2] !== 0x59 || bytes[3] !== 0x31) return null;
    var v = new DataView(bytes.buffer, bytes.byteOffset,
      bytes.byteLength);
    // kind + sync_id + chunk/base: retransmissão do mesmo chunk
    // ainda na fila é duplicado puro.
    return bytes[4] + ':' + v.getUint32(8, true) + ':' +
      v.getUint32(40, true) + ':' + v.getUint32(44, true);
  }
  NetplaySession.prototype._drainRelaySync = function () {
    var self = this;
    if (this._relaySyncTimer) return;
    var step = function () {
      self._relaySyncTimer = null;
      if (self.transport === 'webrtc' || !self.ws ||
          self.ws.readyState !== 1) {
        self._relaySyncQueue.length = 0;
        if (self._relaySyncQueued) self._relaySyncQueued.clear();
        return;
      }
      var nowMs = Date.now();
      var wait = self._relaySyncNextAt - nowMs;
      if (wait > 0) {
        self._relaySyncTimer = setTimeout(step, wait);
        return;
      }
      // Lotes de 25 ms: mesmo ritmo médio, sem um timer por chunk
      // (aba/VM contendida atrasava o timer e o estado demorava).
      var batch = Math.max(1, Math.round(self._relaySyncPerSec / 40));
      // Timer atrasado (aba/VM contendida) recupera até 8 lotes;
      // teto continua muito abaixo das 300 msg/s do servidor.
      if (self._relaySyncNextAt) {
        var due = Math.floor((nowMs - self._relaySyncNextAt) / 25) + 1;
        batch *= Math.max(1, Math.min(8, due));
      }
      var first = self.peers.values().next().value;
      for (var i = 0; i < batch && self._relaySyncQueue.length; i++) {
        var bytes = self._relaySyncQueue.shift();
        if (bytes && self._relaySyncQueued)
          self._relaySyncQueued.delete(relaySyncKey(bytes));
        if (first && bytes) self._sendToPeer(first, 'inputs', bytes);
      }
      self._relaySyncNextAt = (self._relaySyncNextAt || nowMs) +
        25 * Math.max(1, Math.min(8,
          Math.floor((nowMs - (self._relaySyncNextAt || nowMs)) / 25) + 1));
      if (self._relaySyncNextAt <= nowMs) {
        self._relaySyncNextAt = nowMs + 25;
      }
      if (self._relaySyncQueue.length) {
        self._relaySyncTimer = setTimeout(step,
          Math.max(0, self._relaySyncNextAt - Date.now()));
      }
    };
    step();
  };

  NetplaySession.prototype.sendSync = function (toMask, bytes) {
    var self = this;
    if (this.transport !== 'webrtc') {
      var copy = new Uint8Array(bytes);
      var key = relaySyncKey(copy);
      // Sem dedupe, a fila a 200/s atrasava >300 ms e o core
      // retransmitia cada chunk dezenas de vezes p/ a mesma
      // fila (5.708 envios p/ ~800 chunks, sync de ~20 s).
      if (key && this._relaySyncQueued.has(key)) return;
      if (key) this._relaySyncQueued.add(key);
      this._relaySyncQueue.push(copy);
      this._drainRelaySync();
      return;
    }
    this.peers.forEach(function (peer) {
      if (toMask & (1 << peer.player)) self._sendToPeer(peer, 'game', bytes);
    });
  };
  NetplaySession.prototype._onSyncBytes = function (from, bytes) {
    if (this.remoteCore) {
      this.onCorePacket(bytes, from);
      return;
    }
    var core = this._core();
    if (!core || !core.syncReceive) return;
    var code = core.syncReceive(from, bytes);
    this._drainSync();
    if (code === -10) {
      var st = core.syncStatus ? core.syncStatus() : null;
      var syncReason = 'sincronização falhou: ' +
        (st && st.text ? st.text : 'erro ' + code);
      this._status('error', syncReason);
      this.disconnect(false, syncReason);
    }
  };
  NetplaySession.prototype._drainSync = function () {
    if (this.remoteCore) return; // worker drena e posta np-sync-out
    var core = this._core();
    if (!core || !core.syncPump) return;
    var pumped = core.syncPump();
    if (!pumped) return;
    var self = this;
    pumped.out.forEach(function (m) { self.sendSync(m.toMask, m.bytes); });
    this._noteSyncPhase(pumped.phase, pumped.progress, pumped.target);
  };
  NetplaySession.prototype._noteSyncPhase = function (phase, progress, target) {
    if (target) this._syncTargetLast = target;
    if (phase == null || phase === this._syncPhaseShown) return;
    if (phase !== 0 && this.player === 0 && this._syncReady)
      this._syncReady.clear();
    var prevPhase = this._syncPhasePrev;
    this._syncPhasePrev = phase;
    this._syncPhaseShown = phase;
    var labels = ['jogando', 'host pausado aguardando sincronização',
      'avançando até o quadro do host', 'pausado no quadro do host',
      'recebendo estado do host', 'sincronizado, aguardando todos',
      'aguardando o host pausar e enviar o estado',
      'sincronização falhou'];
    if (phase === 5) {
      this._notifyServerStatus('synced');
    }
    if (phase === 0) {
      this._notifyServerStatus('playing');
      this._status('playing', 'netplay sincronizado via ' +
        (this.transport === 'webrtc' ? 'WebRTC P2P' : 'relay (fallback declarado)') +
        ': você é o jogador ' + (this.player + 1) + ' de ' +
        this.playerCount + ' — mesma tela do host, controles chegando');
      if (this.player > 0) {
        var hostPeer = this.peers.get(0);
        if (hostPeer) this._sendToPeer(hostPeer, 'ctl', JSON.stringify(
          { t: 'ctl', kind: 'sync-ready',
            target: this._syncTargetLast || target || 0 }));
      }
      // Fim da barreira (entrada/resync): pausa automática do
      // host p/ estabilizar antes de liberar de vez (só host
      // comanda; guest recebe o host-pause automático).
      if (prevPhase && prevPhase !== 7 && this.player === 0)
        this._beginStabilize('entrada/resync sincronizado (fase ' +
          prevPhase + ' -> jogando)');
    } else if (phase !== 7) {
      this._status('handshake', 'sincronização: ' + (labels[phase] || phase) +
        ' (quadro-alvo ' + target + ', ' + progress + '%)');
    }
    this._emitStats(true);
  };

  /* Pacote de input local pronto (core direto ou vindo do worker):
     guarda p/ resend e manda a todos os peers pelo DataChannel. */
  NetplaySession.prototype.sendPacket = function (bytes) {
    var pkt = parseInputPacket(bytes);
    if (pkt) {
      this._sentPackets.push({ frame: pkt.frame, bytes: bytes });
      if (this._sentPackets.length > 600) this._sentPackets.shift();
    }
    var self = this;
    if (this.transport !== 'webrtc') {
      // Relay espalha p/ a sala: um envio só (sem duplicar input).
      var first = this.peers.values().next().value;
      if (first) this._sendToPeer(first, 'inputs', bytes);
      return;
    }
    // Malha: meu input vai direto p/ TODOS os outros jogadores.
    this.peers.forEach(function (peer) { self._sendToPeer(peer, 'inputs', bytes); });
  };

  /* Tick single-thread (core direto): amostra, envia, avança.
     null = sem netplay; 0 = stall/buffer (segura o quadro). */
  NetplaySession.prototype.tickOnce = function (buttons, ax, ay) {
    var core = this._core();
    if (this.state !== 'playing' || !core) return null;
    this._drainSync();
    try {
      var pkt = core.submit(buttons, ax, ay);
      if (pkt) this.sendPacket(pkt); // null = pausado na barreira
    } catch (e) {
      var tickReason = 'erro do core ao enviar input: ' + e.message;
      this._status('error', 'netplay: ' + tickReason);
      this.disconnect(false, tickReason);
      return null;
    }
    var ran = core.tick(3);
    this._drainSync();
    this._coreStats = core.stats();
    if (this._coreStats && this._coreStats.sync)
      this._noteSyncPhase(this._coreStats.sync.phase,
        this._coreStats.sync.progress, this._coreStats.sync.target);
    this._emitStats(false);
    return ran;
  };

  NetplaySession.prototype.playersInfo = function () {
    var list = [{
      player: this.player, name: (this._cfg && this._cfg.name) || '',
      local: true, rttMs: 0, jitterMs: 0, lossRatio: 0
    }];
    this.peers.forEach(function (peer) {
      list.push({
        player: peer.player, name: peer.name, local: false,
        rttMs: peer.rttMs, jitterMs: Math.round(peer.jitterMs),
        lossRatio: peer.lossRatio
      });
    });
    return list.sort(function (a, b) { return a.player - b.player; });
  };

  NetplaySession.prototype._emitStats = function (force) {
    var nowMs = this.now();
    if (!force && nowMs - this._statsAt < 250) return;
    this._statsAt = nowMs;
    var coreStats = this._coreStats || {};
    var worst = null;
    this.peers.forEach(function (peer) {
      if (peer.rttMs != null && (!worst || peer.rttMs > worst.rttMs)) worst = peer;
    });
    var stats = {
      player: this.player,
      playerCount: this.playerCount,
      maxPlayers: this.maxPlayers,
      state: this.state,
      room: this.room,
      transport: this.transport,
      effectiveTransport: this.transport,
      roomTransport: this.roomTransport,
      fallbackReason: this.fallbackReason,
      delayMode: this.delayMode,
      delay: this.currentDelay(),
      recommended: this.controller.recommended,
      delayPendingRecommended: this.controller.pendingRecommended,
      delayAutoWindowMs: this.controller.windowMs,
      delayNextRecalcMs: this.delayMode === 'auto'
        ? this.controller.nextRecalcInMs(nowMs) : null,
      delayReason: this.controller.lastReason,
      rttMs: worst ? Math.round(worst.rttMs) : 0,
      jitterMs: worst ? Math.round(worst.jitterMs) : 0,
      lossRatio: worst ? worst.lossRatio : 0,
      frames: coreStats.frames || 0,
      stalls: coreStats.stalls || 0,
      maxStallStreak: coreStats.maxStallStreak || 0,
      buffered: !!coreStats.buffered,
      desyncFrame: coreStats.desyncFrame == null ? -1 : coreStats.desyncFrame,
      players: this.playersInfo(),
      coreOverlay: coreStats.overlay || null,
      topGear: coreStats.topGear || this._topGear || null,
      gameState: this._gameState,
      gameReady: this._gameReady,
      receivedTemporary: this._receivedTemporary,
      remoteGame: this._remoteGameMeta ? {
        name: this._remoteGameMeta.name,
        system: this._remoteGameMeta.system,
        size: this._remoteGameMeta.size,
        sha256: this._remoteGameMeta.sha256,
        transferable: this._remoteGameMeta.transferable
      } : null,
      transfer: this._transfer,
      sync: coreStats.sync || null,
      stabilize: this._stab ? { attempt: this._stab.attempt,
        phase: this._stab.phase, reason: this._stab.reason } : null
    };
    stats.overlay = overlayModel(stats);
    this.onStats(stats);
  };

  /* Troca delay na UI: o host escolhe ao criar a sala (dropdown
     manual 1..8 + checkbox Auto) e pode ajustar na sala p/
     TODOS (guest em sala não edita; só vê o vigente). Manual aplica na
     hora; Auto fixa o vigente e só recalcula pela média de
     1 min. Aplicação pelo requestDelay do core (buffer/quadros
     extras, sem reetiquetar input — não dessincroniza) + aviso
     ctl {kind:'delay'} aos peers; host também manda
     {t:'update',delayMode,delay} p/ a lista de salas. */
  NetplaySession.prototype.setDelay = function (mode, manualDelay) {
    if (this.isActive() && this.player > 0) return false; // delay é do host
    this.delayMode = mode === 'manual' ? 'manual' : 'auto';
    if (manualDelay) this.manualDelay = clampDelay(manualDelay);
    if (this.delayMode === 'manual') {
      this.controller.setManual(this.manualDelay);
      if (this.state === 'playing') this._coreRequestDelay(this.manualDelay);
    } else {
      // Auto liga fixando o valor vigente; janela de média nova.
      this.controller.pin(this.controller.current, this.now());
      if (this.state === 'playing') {
        this._coreRequestDelay(this.controller.current);
      }
    }
    this._broadcastCtl({ t: 'ctl', kind: 'delay',
      delay: this.currentDelay(), delayMode: this.delayMode });
    this._updateRoomDelay();
    this._emitStats(true);
    return true;
  };

  /* disconnect(true) = limpeza interna; disconnect() = botão
     Desconectar (manual, só UI); disconnect(false, motivo) =
     erro interno com o motivo REAL — nunca fingir manual
     (regressão mkj479: erro do core virava 'manual' no log do
     servidor e escondia a causa). */
  NetplaySession.prototype.disconnect = function (silent, reason) {
    if (typeof silent === 'string') { reason = silent; silent = false; }
    var motivoProprio = reason
      ? String(reason).slice(0, 240)
      : silent
        ? 'desconexão interna (reconexão/limpeza)'
        : 'desconectei pelo botão Desconectar (manual)';
    if (this.ws || this.player >= 0 || this.isActive()) {
      this._logDisconnect(motivoProprio);
    }
    this._stabCancel();
    this._stopTimers();
    if (this._relaySyncTimer) clearTimeout(this._relaySyncTimer);
    this._relaySyncTimer = null;
    this._relaySyncQueue.length = 0;
    if (this._relaySyncQueued) this._relaySyncQueued.clear();
    if (this.state === 'playing') {
      this._broadcastCtl({ t: 'ctl', kind: 'bye' });
      this._coreEnd();
    }
    if (this._receiver) { this._receiver.abort(); this._receiver = null; }
    this._transfer = null;
    this._pendingGameRequest = null;
    this._sendingGame = false;
    if (this._localGame) this._localGame.bytes = null;
    try { this.onGameTransfer(null); } catch (e) { /* UI */ }
    this.peers.forEach(function (peer) {
      try { if (peer.ctl) peer.ctl.close(); } catch (e) { /* ok */ }
      try { if (peer.game) peer.game.close(); } catch (e) { /* ok */ }
      try { if (peer.inputs) peer.inputs.close(); } catch (e) { /* ok */ }
      try { if (peer.pc) peer.pc.close(); } catch (e) { /* ok */ }
    });
    this.peers.clear();
    if (this.ws) {
      var ws = this.ws;
      this.ws = null;
      ws.onclose = null; ws.onerror = null; ws.onmessage = null;
      try {
        if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'leave', reason: motivoProprio }));
      } catch (e) { /* ok */ }
      try { ws.close(); } catch (e) { /* ok */ }
    }
    this.player = -1;
    this.room = null;
    this.transport = null;
    this._helloSent = false;
    this._remoteHellos = new Map();
    this._relayHellos = [];
    this._negotiated = false;
    this._negotiating = false;
    this._startReceived = null;
    this._beginStarted = false;
    this._handshakeGen++;
    this._transferGuest = null;
    this._gameReadyPeers = new Set();
    this._sentPackets = [];
    this._remoteGameMeta = null;
    this._gameReady = false;
    this._gameState = 'idle';
    this._receivedTemporary = false;
    if (!silent) this._status('closed', 'netplay desconectado (' + motivoProprio + ') — jogo segue local');
    else this.state = 'idle';
  };

  var api = {
    FRAME_MS: FRAME_MS,
    DEFAULT_ICE_SERVERS: DEFAULT_ICE_SERVERS,
    recommendedDelay: recommendedDelay,
    clampDelay: clampDelay,
    clampPlayerCount: clampPlayerCount,
    WEB_MAX_PLAYERS: WEB_MAX_PLAYERS,
    SYSTEM_MAX_PLAYERS: SYSTEM_MAX_PLAYERS,
    NETPLAY_SYSTEMS_LABEL: NETPLAY_SYSTEMS_LABEL,
    normalizeSystem: normalizeSystem,
    systemMaxPlayers: systemMaxPlayers,
    isNetplaySystem: isNetplaySystem,
    makeClientId: makeClientId,
    AdaptiveDelayController: AdaptiveDelayController,
    AUTO_DELAY_WINDOW_MS: AUTO_DELAY_WINDOW_MS,
    STABILIZE_DEFAULTS: STABILIZE_DEFAULTS,
    qualityOf: qualityOf,
    overlayModel: overlayModel,
    topGearLine: topGearLine,
    WEB_TRANSPORTS: WEB_TRANSPORTS,
    LOCAL_NETPLAY_URL: LOCAL_NETPLAY_URL,
    normalizeNetplayUrl: normalizeNetplayUrl,
    defaultNetplayUrl: defaultNetplayUrl,
    isStaleGithubPagesNetplayUrl: isStaleGithubPagesNetplayUrl,
    netplayConnectionErrorText: netplayConnectionErrorText,
    normalizeRoomTransport: normalizeRoomTransport,
    transportLabel: transportLabel,
    roomTransportBadge: roomTransportBadge,
    visibleRoomsForWeb: visibleRoomsForWeb,
    decodeHello: decodeHello,
    isHello: isHello,
    isSyncBytes: isSyncBytes,
    parseInputPacket: parseInputPacket,
    readOverlayState: readOverlayState,
    makeWasmNetplayCore: makeWasmNetplayCore,
    hasWebRtc: hasWebRtc,
    GAME_TRANSFER_MAX_BYTES: GAME_TRANSFER_MAX_BYTES,
    GAME_CHUNK_BYTES: GAME_CHUNK_BYTES,
    GAME_CHUNK_HEADER_BYTES: GAME_CHUNK_HEADER_BYTES,
    formatMb: formatMb,
    isSha256Hex: isSha256Hex,
    sanitizeGameName: sanitizeGameName,
    Sha256: Sha256,
    sha256HexSync: sha256HexSync,
    sha256Hex: sha256Hex,
    validateGameMeta: validateGameMeta,
    makeGameMeta: makeGameMeta,
    serverGameMeta: serverGameMeta,
    tooLargeText: tooLargeText,
    encodeGameChunk: encodeGameChunk,
    decodeGameChunk: decodeGameChunk,
    isGameChunk: isGameChunk,
    transferProgress: transferProgress,
    GameReceiver: GameReceiver,
    sendGameBytes: sendGameBytes,
    RoomBrowser: RoomBrowser,
    NetplaySession: NetplaySession
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Netplay = api;
})(typeof self !== 'undefined' ? self : this);
