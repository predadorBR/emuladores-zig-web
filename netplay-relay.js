/* Emuladores Zig — servidor de sinalização/salas do netplay P2P
 * (Node, sem dependências). Nome do arquivo mantido por compat.
 *
 * PAPEL (2026-12-25, netplay P2P): websocket é SÓ sinalização e
 * salas — listar/criar/entrar/sair, heartbeat e troca de SDP/ICE
 * entre os peers. Os INPUTS do jogo vão por WebRTC DataChannel
 * direto entre os jogadores (P2P, unordered/sem retransmissão;
 * ver web/netplay.js) e NÃO passam por aqui.
 *
 * TRANSPORTE POR SALA (2026-12-25, espelho de
 * netplay-server/src/protocol.js+server.js): host escolhe no
 * create transport:'udp' (UDP puro, só nativo) ou 'webrtc'
 * (web+nativo); create/join declaram client:'web'|'native' +
 * transports (web ['webrtc'], nativo ['udp','webrtc']). Sala
 * pública: transport (escolhido, não muda) + effectiveTransport
 * ('udp'|'webrtc'|'relay-fallback'|'relay-legacy'). Web criando
 * ou entrando em sala UDP puro: error 'transport-incompatible'
 * (sala UDP puro não aceita web, escolha sala WebRTC); transport
 * inválido: 'bad-transport'. Legado p2p:true sem transport:
 * web->webrtc, native->udp, desconhecido->webrtc; legado sem p2p
 * continua relay-legacy declarado.
 *
 * Exceções declaradas em que binário ainda é relayado:
 *  1. FALLBACK: se o P2P falhar (NAT sem TURN, navegador sem
 *     WebRTC), o cliente pede {t:'fallback', reason} e a sala cai
 *     p/ effectiveTransport:'relay-fallback' p/ todos — nunca
 *     silencioso, e o transport escolhido não muda.
 *  2. LEGADO: cliente antigo (Windows/Android) que entra com
 *     {t:'join', room} sem p2p:true — effectiveTransport:
 *     'relay-legacy', comportamento idêntico ao relay anterior.
 * Nenhuma ROM/BIOS/estado passa por aqui em nenhum modo: só
 * metadados da sala, SDP/ICE e (fallback/legado) pacotes de input.
 *
 * Por que sem o pacote `ws`: o servidor do usuário é Node puro e o
 * pacote web não pode assumir npm install; RFC 6455 p/ este uso
 * (frames pequenos, sem extensões) é curto e auditável.
 *
 * Uso:
 *   const { attachNetplayRelay, createNetplayServer } =
 *     require('./netplay-relay.js');
 *   attachNetplayRelay(meuHttpServer);            // path /netplay
 *   createNetplayServer({ port: 3000 }).listen(); // standalone
 *
 * Protocolo (docs/NETPLAY.md, seção web/servidor):
 *   -> {t:'list'}                       <- {t:'rooms', rooms:[sala…]}
 *      (quem listou fica "lobby": recebe {t:'rooms'} a cada mudança)
 *   -> {t:'create', room?, game, system, host, maxPlayers (web 2..4),
 *        client:'web'|'native', transports:['webrtc']|['udp','webrtc'],
 *        transport:'udp'|'webrtc' (escolha do host),
 *        gameMeta:{name,system,sizeBytes,sha256,offerTemporary},
 *        delayMode:'auto'|'manual', delay, p2p:true}
 *                                       <- {t:'joined', player:0, room:sala,
 *                                           transport, effectiveTransport}
 *   -> {t:'join', room, name, client, transports, p2p:true}
 *                                       <- {t:'joined', player, room:sala}
 *   <- {t:'peer-joined', player, name, room} / {t:'peer-left', player, room}
 *   -> {t:'signal', to:player, data:{kind:'offer'|'answer'|'ice'|'udp-candidates', …}}
 *      ('udp-candidates': candidatos UDP do cliente nativo Windows/Android,
 *       que não fala WebRTC; o relay só endereça, não interpreta)
 *                                       <- {t:'signal', from, data}
 *   -> {t:'heartbeat'}                  <- {t:'heartbeat-ack', ts}
 *   -> {t:'update', delayMode, delay, game, system}  (host atualiza)
 *   -> {t:'fallback', reason}           <- {t:'transport', transport,
 *                                           effectiveTransport, reason}
 *   -> {t:'leave'}                      sala fecha se o host sair
 *   <- {t:'error', code, message}
 *   sala pública: {id, game, system, host, players, maxPlayers,
 *     delayMode, delay, transport, effectiveTransport, p2p,
 *     createdAt, playerNames:[…],
 *     playersDetail:[{player,name,client}], gameMeta|null, gameTransfer}
 */
'use strict';

const http = require('http');
const crypto = require('crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 256 * 1024; // SDP cabe folgado; input tem <= 144 B
const MAX_BINARY_INPUT = 4096;  // pacote de input/hello tem <= ~144 B
const MAX_MSGS_PER_SEC = 300;   // fallback: 60 pacotes/s + ping + folga
const ROOM_RE = /^[A-Za-z0-9_-]{1,32}$/;
const DEFAULT_ROOM_TTL_MS = 60000; // sem heartbeat de ninguém: expira

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

/* Frame servidor->cliente: sem máscara, FIN sempre (não fragmenta). */
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/* Parser incremental cliente->servidor (com máscara obrigatória,
   fragmentação remontada, ping/pong/close tratados). */
function makeFrameParser(onMessage, onControl, onError) {
  let buf = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragParts = [];
  let fragLen = 0;
  return function push(chunk) {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < off + 2) return;
        len = buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (buf.length < off + 8) return;
        const big = buf.readBigUInt64BE(off);
        if (big > BigInt(MAX_PAYLOAD)) return onError(1009, 'mensagem grande demais');
        len = Number(big);
        off += 8;
      }
      if (len > MAX_PAYLOAD) return onError(1009, 'mensagem grande demais');
      if (!masked) return onError(1002, 'frame de cliente sem máscara');
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      off += 4;
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = buf[off + i] ^ mask[i & 3];
      buf = buf.subarray(off + len);

      if (opcode === 0x8 || opcode === 0x9 || opcode === 0xa) {
        onControl(opcode, payload);
        continue;
      }
      if (opcode === 0x0) {
        if (!fragOpcode) return onError(1002, 'continuação sem início');
        fragParts.push(payload);
        fragLen += len;
        if (fragLen > MAX_PAYLOAD) return onError(1009, 'mensagem grande demais');
        if (fin) {
          onMessage(fragOpcode, Buffer.concat(fragParts));
          fragOpcode = 0; fragParts = []; fragLen = 0;
        }
        continue;
      }
      if (opcode !== 0x1 && opcode !== 0x2) return onError(1002, 'opcode desconhecido');
      if (!fin) {
        fragOpcode = opcode;
        fragParts = [payload];
        fragLen = len;
        continue;
      }
      onMessage(opcode, payload);
    }
  };
}

function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max || 80);
}
function cleanDelay(v) {
  const n = parseInt(v, 10);
  return Number.isInteger(n) ? Math.max(1, Math.min(8, n)) : 2;
}
/* Transporte por sala — MESMAS regras de
   netplay-server/src/protocol.js (planCreateTransport/
   planJoinTransport); mudou lá, muda aqui. */
const TRANSPORTS = ['udp', 'webrtc'];
const WEB_UDP_MESSAGE =
  'sala UDP puro não aceita web (navegador não tem UDP puro): ' +
  'escolha uma sala WebRTC ou crie a sua sala WebRTC';
function clientKind(msg) {
  return msg && (msg.client === 'web' || msg.client === 'native')
    ? msg.client : null;
}
function parseTransports(msg) {
  if (!msg || msg.transports == null) return { ok: true, transports: null };
  if (!Array.isArray(msg.transports) || !msg.transports.length ||
      msg.transports.some((t) => !TRANSPORTS.includes(t))) {
    return { ok: false, code: 'bad-transport',
      message: "transports deve ser lista com 'udp' e/ou 'webrtc' " +
        "(web: ['webrtc']; nativo: ['udp','webrtc'])" };
  }
  return { ok: true, transports: Array.from(new Set(msg.transports)) };
}
function defaultTransports(client, chosen) {
  if (client === 'web') return ['webrtc'];
  if (client === 'native') return ['udp', 'webrtc'];
  return chosen ? [chosen] : null;
}
function planCreateTransport(msg) {
  msg = msg || {};
  const pt = parseTransports(msg);
  if (!pt.ok) return pt;
  const client = clientKind(msg);
  if (msg.transport != null) {
    if (!TRANSPORTS.includes(msg.transport)) {
      return { ok: false, code: 'bad-transport',
        message: "transport inválido: use 'udp' (UDP puro, só nativo) " +
          "ou 'webrtc' (web e nativo)" };
    }
    const chosen = msg.transport;
    if (client === 'web' && chosen === 'udp') {
      return { ok: false, code: 'transport-incompatible', message: WEB_UDP_MESSAGE };
    }
    if (pt.transports && !pt.transports.includes(chosen)) {
      return { ok: false, code: 'transport-incompatible',
        message: 'seu cliente declarou transports [' + pt.transports.join(', ') +
          "] e não fala '" + chosen + "': escolha um transporte que ele suporte" };
    }
    return { ok: true, client, transport: chosen, effectiveTransport: chosen,
      transports: pt.transports || defaultTransports(client, chosen) };
  }
  if (msg.p2p || client || pt.transports) {
    let chosen = client === 'native' ? 'udp' : 'webrtc';
    if (pt.transports && !pt.transports.includes(chosen)) chosen = pt.transports[0];
    if (client === 'web' && chosen === 'udp') {
      return { ok: false, code: 'transport-incompatible', message: WEB_UDP_MESSAGE };
    }
    return { ok: true, client, transport: chosen, effectiveTransport: chosen,
      transports: pt.transports || defaultTransports(client, chosen) };
  }
  return { ok: true, client, transport: 'relay-legacy',
    effectiveTransport: 'relay-legacy', transports: pt.transports };
}
function planJoinTransport(room, msg) {
  msg = msg || {};
  const pt = parseTransports(msg);
  if (!pt.ok) return pt;
  const client = clientKind(msg);
  const chosen = room && room.transport;
  if (chosen !== 'udp' && chosen !== 'webrtc') {
    return { ok: true, client, transports: pt.transports };
  }
  if (client === 'web' && chosen === 'udp') {
    return { ok: false, code: 'transport-incompatible', message: WEB_UDP_MESSAGE };
  }
  if (pt.transports && !pt.transports.includes(chosen)) {
    return { ok: false, code: 'transport-incompatible',
      message: "esta sala é '" + chosen + "' e seu cliente declarou transports [" +
        pt.transports.join(', ') + ']: escolha uma sala ' +
        (chosen === 'udp' ? 'WebRTC' : 'UDP puro') + ' ou um cliente que fale ' + chosen };
  }
  const legacy = !msg.p2p && !client && !pt.transports;
  return { ok: true, client, transports: pt.transports,
    downgradeTo: legacy ? 'relay-legacy' : null };
}
function isP2pEffective(room) {
  return !!room && (room.effectiveTransport === 'udp' ||
    room.effectiveTransport === 'webrtc');
}
/* gameMeta do host, mesmo formato/regra do servidor de salas
   (netplay-server/src/protocol.js validateGameMeta):
   {name,system,sizeBytes,sha256,offerTemporary}. Aceita também o
   gameTransfer legado da web ({size} em vez de sizeBytes).
   Sem metadados = sala legada (meta null); pela metade = recusa. */
const TRANSFER_LIMIT_BYTES = 50 * 1024 * 1024;
function validateGameMeta(msg) {
  const raw = (msg && typeof msg.gameMeta === 'object' && msg.gameMeta) ||
    (msg && typeof msg.gameTransfer === 'object' && msg.gameTransfer) ||
    null;
  if (!raw) return { ok: true, meta: null };
  const name = cleanText(raw.name || msg.game, 120);
  const system = cleanText(raw.system || msg.system, 24).toLowerCase();
  const sizeBytes = raw.sizeBytes != null ? raw.sizeBytes : raw.size;
  const sha256 = typeof raw.sha256 === 'string' &&
    /^[0-9a-fA-F]{64}$/.test(raw.sha256.trim())
    ? raw.sha256.trim().toLowerCase() : null;
  if (!name || !system || !Number.isSafeInteger(sizeBytes) ||
      sizeBytes <= 0 || !sha256) {
    return { ok: false, code: 'bad-game-meta',
      message: 'gameMeta precisa {name,system,sizeBytes>0,sha256 hex 64}' };
  }
  const offerTemporary = raw.offerTemporary !== false;
  const transferable = offerTemporary && sizeBytes <= TRANSFER_LIMIT_BYTES;
  return { ok: true, meta: {
    name, system, sizeBytes, sha256, offerTemporary, transferable,
    transferLimitBytes: TRANSFER_LIMIT_BYTES,
    requiresSameHash: !transferable
  } };
}
function randomRoomId(rooms) {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  for (let tries = 0; tries < 50; tries++) {
    let id = '';
    for (let i = 0; i < 6; i++) id += chars[crypto.randomInt(chars.length)];
    if (!rooms.has(id)) return id;
  }
  return 'sala-' + Date.now().toString(36);
}

function attachNetplayRelay(server, opts) {
  opts = opts || {};
  const path = opts.path || '/netplay';
  const log = opts.log || function () {};
  const roomTtlMs = opts.roomTtlMs || DEFAULT_ROOM_TTL_MS;
  const now = opts.now || Date.now;
  const rooms = new Map(); // id -> sala
  const lobby = new Set(); // conns que pediram list (recebem updates)
  const conns = new Set(); // todas as conexões (p/ fechar limpo)
  // Contadores p/ prova/auditoria (mesmos nomes do servidor de
  // salas): binário em effectiveTransport udp/webrtc é recusado e
  // binaryRelayed fica 0 — inputs não passam pelo websocket.
  const counters = {
    connections: 0, textMessages: 0, signalRelayed: 0,
    binaryReceived: 0, binaryRefusedP2p: 0, binaryRefusedTooLarge: 0,
    binaryRelayed: 0, ctlRelayed: 0, ctlRefusedP2p: 0,
    fallbackDeclared: 0, roomsCreated: 0,
    transportIncompatible: 0, badTransport: 0
  };

  function publicRoom(room) {
    const peers = Array.from(room.peers.values())
      .sort((a, b) => a.player - b.player);
    return {
      id: room.id,
      game: room.game,
      system: room.system,
      host: room.host,
      players: room.peers.size,
      maxPlayers: room.maxPlayers,
      delayMode: room.delayMode,
      delay: room.delay,
      transport: room.transport,
      effectiveTransport: room.effectiveTransport,
      p2p: isP2pEffective(room),
      createdAt: room.createdAt,
      playerNames: peers.map((c) => c.name),
      // Nº de cada jogador (playerNames erra o índice com vaga
      // no meio, ex.: jogadores 1 e 3 esperando o 2).
      playersDetail: peers.map((c) => ({
        player: c.player, name: c.name, client: c.client || null })),
      // Metadados do jogo do host (null = legado sem metadados);
      // gameTransfer é o espelho legado ({size}) p/ cliente antigo.
      gameMeta: room.gameMeta || null,
      gameTransfer: room.gameMeta ? {
        name: room.gameMeta.name, system: room.gameMeta.system,
        size: room.gameMeta.sizeBytes, sha256: room.gameMeta.sha256,
        transferable: room.gameMeta.transferable
      } : null
    };
  }
  function listRooms() {
    return Array.from(rooms.values())
      .sort((a, b) => a.createdAt - b.createdAt).map(publicRoom);
  }
  function sendJson(conn, obj) {
    if (!conn.closed) conn.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj))));
  }
  function sendRaw(conn, opcode, payload) {
    if (!conn.closed) conn.socket.write(encodeFrame(opcode, payload));
  }
  function broadcastLobby() {
    if (!lobby.size) return;
    const msg = { t: 'rooms', rooms: listRooms() };
    for (const conn of lobby) sendJson(conn, msg);
  }
  function broadcastRoom(room, obj, except) {
    for (const conn of room.peers.values()) {
      if (conn !== except) sendJson(conn, obj);
    }
  }
  function transportMsg(room, reason) {
    return { t: 'transport', transport: room.transport,
      effectiveTransport: room.effectiveTransport, reason };
  }

  function closeConn(conn, code, reason) {
    if (conn.closed) return;
    conn.closed = true;
    try {
      const payload = Buffer.alloc(2 + Buffer.byteLength(reason || ''));
      payload.writeUInt16BE(code || 1000, 0);
      payload.write(reason || '', 2);
      conn.socket.write(encodeFrame(0x8, payload));
    } catch (e) { /* socket já morto */ }
    conn.socket.destroy();
    leaveRoom(conn, 'close');
    lobby.delete(conn);
  }

  /* Sair da sala. Host saiu (ou sala vazia): a sala fecha e some
     da lista — quem ficou recebe peer-left + room-closed. */
  function leaveRoom(conn, why) {
    const room = conn.roomRef;
    if (!room) return;
    conn.roomRef = null;
    const wasPlayer = conn.player;
    conn.player = -1;
    room.peers.delete(wasPlayer);
    if (wasPlayer === 0 || room.peers.size === 0) {
      rooms.delete(room.id);
      for (const other of room.peers.values()) {
        other.roomRef = null;
        other.player = -1;
        sendJson(other, { t: 'peer-left', player: wasPlayer, room: publicRoom(room) });
        sendJson(other, { t: 'room-closed', room: room.id, reason: why || 'host-left' });
      }
      room.peers.clear();
      log('netplay: sala ' + room.id + ' fechada (' + (why || 'host-left') + ')');
    } else {
      broadcastRoom(room, { t: 'peer-left', player: wasPlayer, room: publicRoom(room) });
      log('netplay: jogador ' + (wasPlayer + 1) + ' saiu da sala ' + room.id);
    }
    broadcastLobby();
  }

  function makeRoom(id, msg, meta, tplan) {
    const room = {
      id,
      game: meta ? meta.name
        : (cleanText(msg.game, 120) || 'jogo não informado'),
      system: meta ? meta.system
        : (cleanText(msg.system, 24).toLowerCase() || '?'),
      host: cleanText(msg.host || msg.name, 40) || 'Jogador 1',
      // Web cria sala de 2..4 (padrão 2); a sinalização aceita
      // até 8 p/ cliente nativo, e a lista mostra o teto real.
      maxPlayers: Math.max(2, Math.min(8, parseInt(msg.maxPlayers, 10) || 2)),
      delayMode: msg.delayMode === 'manual' ? 'manual' : 'auto',
      delay: cleanDelay(msg.delay),
      transport: tplan.transport,
      effectiveTransport: tplan.effectiveTransport,
      createdAt: now(),
      lastSeen: now(),
      gameMeta: meta || null,
      peers: new Map()
    };
    rooms.set(id, room);
    counters.roomsCreated++;
    return room;
  }

  function enterRoom(conn, room, msg, tplan) {
    let slot = -1;
    for (let i = 0; i < room.maxPlayers; i++) {
      if (!room.peers.has(i)) { slot = i; break; }
    }
    if (slot < 0) {
      sendJson(conn, { t: 'error', code: 'room-full', message: 'sala cheia (' + room.maxPlayers + ' jogadores)' });
      return false;
    }
    conn.name = cleanText(msg.name || msg.host, 40) || ('Jogador ' + (slot + 1));
    conn.client = tplan ? tplan.client : null;
    conn.transports = tplan ? tplan.transports : null;
    conn.player = slot;
    conn.roomRef = room;
    room.peers.set(slot, conn);
    room.lastSeen = now();
    // Cliente legado sem P2P numa sala udp/webrtc: só o
    // effectiveTransport vira relay-legacy declarado; o transport
    // escolhido pelo host não muda.
    if (tplan && tplan.downgradeTo && isP2pEffective(room)) {
      room.effectiveTransport = tplan.downgradeTo;
      broadcastRoom(room, transportMsg(room, 'cliente legado sem P2P entrou'), conn);
    }
    lobby.delete(conn);
    sendJson(conn, {
      t: 'joined', player: slot, peers: room.peers.size,
      room: publicRoom(room),
      transport: room.transport,
      effectiveTransport: room.effectiveTransport,
      iceServers: opts.iceServers || undefined, // STUN/TURN do servidor, se configurado
      // compat legado: clientes antigos leem room como string
      roomId: room.id
    });
    broadcastRoom(room, { t: 'peer-joined', player: slot, name: conn.name, room: publicRoom(room) }, conn);
    // compat legado: {t:'peer', peers:2} quando o segundo entra
    if (room.peers.size === 2) {
      for (const p of room.peers.values()) sendJson(p, { t: 'peer', peers: 2 });
    }
    log('netplay: sala ' + room.id + ' jogador ' + (slot + 1) +
      ' entrou (' + room.peers.size + '/' + room.maxPlayers + ', ' +
      room.transport + '/' + room.effectiveTransport + ')');
    broadcastLobby();
    return true;
  }

  /* Expiração: sala sem heartbeat de nenhum peer pelo TTL fecha
     (host que fechou a aba sem close limpo some da lista). */
  const sweep = setInterval(function () {
    const t = now();
    for (const room of Array.from(rooms.values())) {
      if (t - room.lastSeen > roomTtlMs) {
        for (const conn of Array.from(room.peers.values())) {
          sendJson(conn, { t: 'room-closed', room: room.id, reason: 'expired' });
          conn.roomRef = null; conn.player = -1;
        }
        rooms.delete(room.id);
        log('netplay: sala ' + room.id + ' expirada (sem heartbeat)');
        broadcastLobby();
      }
    }
  }, Math.min(15000, Math.max(250, roomTtlMs / 2)));
  if (sweep.unref) sweep.unref();

  server.on('upgrade', function (req, socket, head) {
    let pathname;
    try { pathname = new URL(req.url, 'http://localhost').pathname; }
    catch (e) { pathname = req.url; }
    if (pathname !== path) return;
    const key = req.headers['sec-websocket-key'];
    if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n');
    socket.setNoDelay(true);

    const conn = {
      socket, roomRef: null, player: -1, name: '', closed: false,
      client: null, transports: null,
      msgWindowStart: Date.now(), msgCount: 0, lastSeen: Date.now()
    };
    conns.add(conn);
    counters.connections++;
    const idleTimer = setInterval(function () {
      if (Date.now() - conn.lastSeen > 90000) closeConn(conn, 1001, 'ocioso');
    }, 30000);
    if (idleTimer.unref) idleTimer.unref();

    function fail(code, message) {
      if (code === 'transport-incompatible') counters.transportIncompatible++;
      if (code === 'bad-transport') counters.badTransport++;
      sendJson(conn, { t: 'error', code, message });
    }

    const parser = makeFrameParser(
      function onMessage(opcode, payload) {
        conn.lastSeen = Date.now();
        const tNow = Date.now();
        if (tNow - conn.msgWindowStart >= 1000) {
          conn.msgWindowStart = tNow;
          conn.msgCount = 0;
        }
        if (++conn.msgCount > MAX_MSGS_PER_SEC) {
          closeConn(conn, 1008, 'mensagens demais');
          return;
        }
        const room = conn.roomRef;
        if (room) room.lastSeen = now();

        if (opcode === 0x2) {
          // Binário = pacote de input/hello. Com effectiveTransport
          // udp/webrtc isso NÃO passa pelo servidor: só fallback
          // declarado ou legado (relay-*), com teto de input.
          counters.binaryReceived++;
          if (!room) { closeConn(conn, 1002, 'binário fora de sala'); return; }
          if (isP2pEffective(room)) {
            counters.binaryRefusedP2p++;
            fail('p2p-required', 'inputs vão P2P (' + room.effectiveTransport +
              '); peça {t:"fallback"} se o P2P falhou');
            return;
          }
          if (payload.length > MAX_BINARY_INPUT) {
            counters.binaryRefusedTooLarge++;
            fail('binary-too-large',
              'binário acima de ' + MAX_BINARY_INPUT + ' bytes recusado: aqui só pacote de input, nunca arquivo de jogo');
            return;
          }
          for (const other of room.peers.values()) {
            if (other !== conn && !other.closed) {
              sendRaw(other, opcode, payload);
              counters.binaryRelayed++;
            }
          }
          return;
        }
        counters.textMessages++;

        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); }
        catch (e) { fail('bad-json', 'mensagem não é JSON'); return; }
        if (!msg || typeof msg.t !== 'string') { fail('bad-msg', 'sem campo t'); return; }

        switch (msg.t) {
          case 'list': {
            if (!room) lobby.add(conn);
            sendJson(conn, { t: 'rooms', rooms: listRooms() });
            return;
          }
          case 'create': {
            if (room) { fail('already-in-room', 'já está numa sala; saia antes de criar outra'); return; }
            let id = cleanText(msg.room, 32);
            if (id && !ROOM_RE.test(id)) {
              fail('bad-room', 'código de sala inválido (1-32 letras/números/-/_)');
              return;
            }
            if (!id) id = randomRoomId(rooms);
            if (rooms.has(id)) { fail('room-exists', 'já existe sala com esse código'); return; }
            const tp = planCreateTransport(msg);
            if (!tp.ok) { fail(tp.code, tp.message); return; }
            const v = validateGameMeta(msg);
            if (!v.ok) { fail(v.code, v.message); return; }
            enterRoom(conn, makeRoom(id, msg, v.meta, tp), msg, tp);
            return;
          }
          case 'join': {
            if (room) { fail('already-in-room', 'já está numa sala'); return; }
            const id = String(msg.room || '');
            if (!ROOM_RE.test(id)) {
              fail('bad-room', 'código de sala inválido (1-32 letras/números/-/_)');
              if (!msg.p2p) closeConn(conn, 1008, 'sala inválida'); // legado esperava fechar
              return;
            }
            let target = rooms.get(id);
            let tp;
            if (!target) {
              // Legado entra por código sem criar antes: cria implícita.
              // P2P novo entra pela lista: sala inexistente é erro claro.
              // Quem cria (createIfMissing/legado) é host: vale a
              // escolha de transporte do create.
              if (msg.p2p && !msg.createIfMissing) {
                fail('room-not-found', 'sala não existe mais (expirou ou o host fechou)');
                return;
              }
              tp = planCreateTransport(msg);
              if (!tp.ok) { fail(tp.code, tp.message); return; }
              const v = validateGameMeta(msg);
              if (!v.ok) { fail(v.code, v.message); return; }
              target = makeRoom(id, msg, v.meta, tp);
            } else {
              tp = planJoinTransport(target, msg);
              if (!tp.ok) { fail(tp.code, tp.message); return; }
            }
            if (!enterRoom(conn, target, msg, tp) && !msg.p2p) {
              closeConn(conn, 1008, 'sala cheia'); // legado esperava fechar
            }
            return;
          }
          case 'leave': {
            leaveRoom(conn, 'left');
            sendJson(conn, { t: 'left' });
            return;
          }
          case 'heartbeat': {
            sendJson(conn, { t: 'heartbeat-ack', ts: now() });
            return;
          }
          case 'update': {
            if (!room || conn.player !== 0) { fail('not-host', 'só o host atualiza a sala'); return; }
            if (msg.delayMode) room.delayMode = msg.delayMode === 'manual' ? 'manual' : 'auto';
            if (msg.delay != null) room.delay = cleanDelay(msg.delay);
            if (msg.gameMeta != null || msg.gameTransfer != null) {
              if (room.peers.size > 1) {
                fail('game-meta-locked', 'metadados do jogo não mudam com guest na sala');
                return;
              }
              const v = validateGameMeta(msg);
              if (!v.ok) { fail(v.code, v.message); return; }
              room.gameMeta = v.meta;
              if (v.meta) { room.game = v.meta.name; room.system = v.meta.system; }
            }
            if (msg.game && !room.gameMeta) room.game = cleanText(msg.game, 120);
            if (msg.system && !room.gameMeta) room.system = cleanText(msg.system, 24).toLowerCase();
            broadcastRoom(room, { t: 'room-updated', room: publicRoom(room) });
            broadcastLobby();
            return;
          }
          case 'signal': {
            // SDP/ICE só entre peers da mesma sala, endereçado.
            if (!room) { fail('not-in-room', 'signal fora de sala'); return; }
            const to = parseInt(msg.to, 10);
            const target = room.peers.get(to);
            if (!target || target === conn) { fail('bad-peer', 'peer destino inválido'); return; }
            const data = msg.data;
            if (!data || typeof data !== 'object' ||
                !['offer', 'answer', 'ice', 'udp-candidates', 'game-transfer'].includes(data.kind)) {
              fail('bad-signal', 'signal precisa data.kind offer|answer|ice|udp-candidates|game-transfer');
              return;
            }
            counters.signalRelayed++;
            sendJson(target, { t: 'signal', from: conn.player, data });
            return;
          }
          case 'fallback': {
            if (!room) { fail('not-in-room', 'fallback fora de sala'); return; }
            if (isP2pEffective(room)) {
              counters.fallbackDeclared++;
              room.effectiveTransport = 'relay-fallback';
              const reason = cleanText(msg.reason, 120) || 'P2P falhou';
              log('netplay: sala ' + room.id + ' (' + room.transport +
                ') caiu p/ relay-fallback: ' + reason);
              for (const p of room.peers.values()) {
                sendJson(p, transportMsg(room, reason));
              }
              broadcastLobby();
            }
            return;
          }
          default: {
            // Legado: ctl/ping/pong de controle relayados crus.
            if (room && !isP2pEffective(room) &&
                (msg.t === 'ctl' || msg.t === 'ping' || msg.t === 'pong')) {
              for (const other of room.peers.values()) {
                if (other !== conn && !other.closed) {
                  sendRaw(other, opcode, payload);
                  counters.ctlRelayed++;
                }
              }
            } else if (room && isP2pEffective(room) &&
                (msg.t === 'ctl' || msg.t === 'ping' || msg.t === 'pong')) {
              counters.ctlRefusedP2p++;
              fail('p2p-required', 'controle do jogo vai pelo canal P2P (' +
                room.effectiveTransport + ')');
            } else {
              fail('unknown', 'mensagem desconhecida fora de sala: ' + msg.t);
            }
          }
        }
      },
      function onControl(opcode, payload) {
        conn.lastSeen = Date.now();
        if (conn.roomRef) conn.roomRef.lastSeen = now();
        if (opcode === 0x9) sendRaw(conn, 0xa, payload);
        else if (opcode === 0x8) closeConn(conn, 1000, '');
      },
      function onError(code, reason) { closeConn(conn, code, reason); }
    );

    socket.on('data', parser);
    socket.on('error', function () { closeConn(conn, 1011, 'erro de socket'); });
    // Socket de upgrade HTTP é half-open: cliente que fecha o
    // TCP sem frame close (desktop/Android ao desconectar,
    // processo morto) emite 'end', não 'close' — sem isto o
    // slot ficava ocupado, o host nunca recebia peer-left e
    // substituto não entrava (sala cheia fantasma até o TTL).
    socket.on('end', function () {
      clearInterval(idleTimer);
      conns.delete(conn); lobby.delete(conn);
      if (!conn.closed) { conn.closed = true; leaveRoom(conn, 'close'); }
      try { socket.destroy(); } catch (e) { /* já morto */ }
    });
    socket.on('close', function () {
      clearInterval(idleTimer);
      conns.delete(conn);
      lobby.delete(conn);
      if (!conn.closed) { conn.closed = true; leaveRoom(conn, 'close'); }
    });
    if (head && head.length) parser(head);
  });

  return {
    rooms,
    listRooms,
    stats: function () {
      let players = 0;
      for (const room of rooms.values()) players += room.peers.size;
      return { rooms: rooms.size, players,
        counters: Object.assign({}, counters) };
    },
    close: function () {
      clearInterval(sweep);
      for (const conn of Array.from(conns)) closeConn(conn, 1001, 'servidor fechando');
    }
  };
}

/* Servidor standalone: HTTP só saúde + lista de salas (JSON);
   websocket de sinalização em /netplay. Não serve ROM nenhuma. */
function createNetplayServer(opts) {
  opts = opts || {};
  const relayHolder = {};
  const server = http.createServer(function (req, res) {
    const stats = relayHolder.relay ? relayHolder.relay.stats() : { rooms: 0, players: 0 };
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) { /* */ }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    if (pathname === '/rooms' || pathname === '/rooms.json') {
      res.end(JSON.stringify({ rooms: relayHolder.relay ? relayHolder.relay.listRooms() : [] }));
      return;
    }
    res.end(JSON.stringify({
      servico: 'emuladores-zig netplay (sinalização/salas P2P)',
      websocket: (opts.path || '/netplay'),
      salas: stats.rooms,
      jogadores: stats.players,
      contadores: stats.counters || null,
      transportePorSala: "host escolhe transport 'udp' (só nativo) ou 'webrtc' (web+nativo); sala pública traz transport + effectiveTransport; web em sala UDP puro: transport-incompatible",
      nota: 'websocket só sinalização/salas; inputs vão P2P por sala (UDP puro nativo ou WebRTC; fallback relay declarado se o P2P falhar); nenhuma ROM/BIOS passa por aqui'
    }));
  });
  relayHolder.relay = attachNetplayRelay(server, opts);
  return {
    server,
    relay: relayHolder.relay,
    listen: function (port, host) {
      return new Promise(function (resolve) {
        server.listen(port == null ? 3000 : port, host || '0.0.0.0', function () {
          resolve(server.address());
        });
      });
    },
    close: function () {
      relayHolder.relay.close();
      if (server.closeAllConnections) server.closeAllConnections();
      return new Promise(function (resolve) { server.close(function () { resolve(); }); });
    }
  };
}

module.exports = {
  attachNetplayRelay, createNetplayServer,
  _encodeFrame: encodeFrame, _acceptKey: acceptKey
};
