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
 *   -> {t:'create', room?, game, system, host, maxPlayers (2..8),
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
 *   -> {t:'update'|'delay-update', delayMode, delay} (só host;
 *        guest: not-host; inválido: bad-delay. Auto = média de
 *        latência em janela de 1 min fixada pelo cliente/host)
 *   -> {t:'status', status:'synced'|'playing'|'ready'}
 *   -> {t:'transfer-request'|'transfer-progress'|
 *        'transfer-complete'|'transfer-failed'} (guest) e
 *        'transfer-accept'|'transfer-decline' (host): controle da
 *        cópia temporária; bytes seguem P2P, nunca por aqui.
 *        transfer-complete aceito mesmo sem request/accept
 *        prévios (negociação só P2P) e limpa o status da sala.
 *   create/join com sala ativa (conexão ou mesmo clientId
 *   estável da instância) -> error already-in-room; libera ao
 *   sair/desconectar/expirar. Sala pública traz status/
 *   statusText (waiting-players|waiting-transfer|transferring|
 *   transfer-complete|ready|synced|playing), transferState,
 *   pendingTransfers, delayMode/delay/delayAutoWindowMs.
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
/* Teto por sistema — MESMAS regras de
   netplay-server/src/netplay-protocol.js; mudou lá, muda aqui.
   konami/capcom/n64 até 4, neogeo/galaga/umk3/ps1/saturn/nds/psp/megadrive até 2, snes/nes 8;
   acima em sistema conhecido = bad-max-players, nunca trunca. */
const SYSTEM_MAX_PLAYERS = { snes: 8, nes: 8, konami: 4, capcom: 4, n64: 4,
  neogeo: 2, galaga: 2, umk3: 2, ps1: 2, saturn: 2, nds: 2, psp: 2, megadrive: 2 };
const SYSTEM_ALIASES = { 'neo-geo': 'neogeo', 'neo_geo': 'neogeo',
  cps1: 'capcom', 'capcom-cps1': 'capcom',
  tmnt: 'konami', 'konami-tmnt': 'konami',
    md: 'megadrive', genesis: 'megadrive', megadriver: 'megadrive',
    z64: 'n64', v64: 'n64' };
function normalizeSystem(v) {
  const s = cleanText(v, 24).toLowerCase();
  return SYSTEM_ALIASES[s] || s;
}
function systemMaxPlayers(system) {
  const cap = SYSTEM_MAX_PLAYERS[normalizeSystem(system)];
  return cap == null ? null : cap;
}
function validateMaxPlayers(msg, meta) {
  msg = msg || {};
  const system = normalizeSystem((meta && meta.system) || msg.system || '');
  const cap = systemMaxPlayers(system);
  if (cap == null) {
    return { ok: true, system: system || null, systemMaxPlayers: null,
      maxPlayers: Math.max(2, Math.min(8, parseInt(msg.maxPlayers, 10) || 2)) };
  }
  if (msg.maxPlayers == null) {
    return { ok: true, system, systemMaxPlayers: cap, maxPlayers: 2 };
  }
  if (!Number.isInteger(msg.maxPlayers) ||
      msg.maxPlayers < 2 || msg.maxPlayers > cap) {
    return { ok: false, code: 'bad-max-players',
      message: 'sala de ' + system + ' vai de 2 a ' + cap +
        ' jogadores (o jogo lê até ' + cap + ' pads); maxPlayers=' +
        JSON.stringify(msg.maxPlayers) +
        ' recusado — crie a sala com até ' + cap,
      details: { system, systemMaxPlayers: cap,
        maxPlayers: msg.maxPlayers } };
  }
  return { ok: true, system, systemMaxPlayers: cap,
    maxPlayers: msg.maxPlayers };
}
/* Delay/status/uma-sala-por-cliente — MESMAS regras de
   netplay-server/src/netplay-protocol.js; mudou lá, muda aqui. */
const DELAY_AUTO_WINDOW_MS = 60000;
function validateDelayUpdate(msg) {
  const out = {};
  if (msg && msg.delayMode != null) {
    if (msg.delayMode !== 'auto' && msg.delayMode !== 'manual') {
      return { ok: false, code: 'bad-delay',
        message: "delayMode deve ser 'auto' ou 'manual'" };
    }
    out.delayMode = msg.delayMode;
  }
  if (msg && msg.delay != null) {
    if (!Number.isInteger(msg.delay) || msg.delay < 1 || msg.delay > 8) {
      return { ok: false, code: 'bad-delay',
        message: 'delay deve ser inteiro de 1 a 8 quadros' };
    }
    out.delay = msg.delay;
  }
  return { ok: true, delayMode: out.delayMode, delay: out.delay };
}
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
function cleanClientId(v) {
  return typeof v === 'string' && CLIENT_ID_RE.test(v.trim())
    ? v.trim() : null;
}
function alreadyInRoomMessage(roomId, player) {
  return 'você já está na sala ' + roomId + ' como jogador ' +
    (player + 1) + '; saia da sala atual (ou desconecte) antes de ' +
    'criar ou entrar em outra sala';
}
const STATUS_TEXT = {
  'waiting-players': 'aguardando jogadores',
  'waiting-transfer': 'aguardando transferência temporária',
  'transferring': 'transferindo jogo temporário',
  'transfer-complete': 'transferência concluída — aguardando sincronização',
  'ready': 'pronto — aguardando sincronização',
  'synced': 'sincronizado',
  'playing': 'jogando'
};
function playerStatus(peer) {
  let status;
  if (peer.syncState === 'playing') status = 'playing';
  else if (peer.syncState === 'synced') status = 'synced';
  else if (!peer.ready) status = 'waiting-transfer';
  else if (peer.gameState === 'temporary') status = 'transfer-complete';
  else status = 'ready';
  return { status, statusText: STATUS_TEXT[status] };
}
function roomStatus(peers, transfers) {
  const list = peers || [], trs = transfers || [];
  const pending = trs.filter((tr) =>
    ['offered', 'requested', 'transferring', 'declined', 'failed']
      .includes(tr.state)).length;
  let transferState = 'none';
  if (trs.some((tr) => tr.state === 'transferring')) transferState = 'transferring';
  else if (trs.some((tr) =>
    ['offered', 'requested', 'declined'].includes(tr.state))) transferState = 'waiting';
  else if (trs.some((tr) => tr.state === 'failed')) transferState = 'failed';
  else if (trs.some((tr) => tr.state === 'complete')) transferState = 'complete';
  let status;
  if (transferState === 'transferring') status = 'transferring';
  else if (pending > 0 || list.some((x) => !x.ready)) status = 'waiting-transfer';
  else if (list.length < 2) status = 'waiting-players';
  else if (list.every((x) =>
      x.syncState === 'synced' || x.syncState === 'playing')) {
    status = list.some((x) => x.syncState === 'playing') ? 'playing' : 'synced';
  } else if (transferState === 'complete') status = 'transfer-complete';
  else status = 'ready';
  return { status, statusText: STATUS_TEXT[status], transferState,
    pendingTransfers: pending,
    readyPlayers: list.filter((x) => x.ready).length,
    syncedPlayers: list.filter((x) =>
      x.syncState === 'synced' || x.syncState === 'playing').length };
}
function normalizeSha256(v) {
  return typeof v === 'string' && /^[0-9a-fA-F]{64}$/.test(v.trim())
    ? v.trim().toLowerCase() : null;
}
/* Plano de entrada do guest (espelho de planJoin do protocolo):
   mesmo hash = local/pronto; sem jogo e <=50 MiB oferecido =
   temporary-transfer aguardando cópia; acima/não oferecido sem
   mesmo hash = recusado sem ocupar vaga. */
function planJoin(meta, guestSha256Raw) {
  if (!meta) return { ok: true, mode: 'legacy', requiresTransfer: false, ready: true };
  const guestSha256 = normalizeSha256(guestSha256Raw);
  if (guestSha256Raw != null && guestSha256Raw !== '' && !guestSha256) {
    return { ok: false, code: 'bad-game-hash',
      message: 'gameSha256 do guest deve ser SHA-256 hex (64 caracteres) ou ausente se ele não tem o jogo' };
  }
  if (guestSha256 && guestSha256 === meta.sha256) {
    return { ok: true, mode: 'local', requiresTransfer: false, ready: true };
  }
  if (meta.transferable) {
    return { ok: true, mode: 'temporary-transfer', requiresTransfer: true,
      ready: false,
      transfer: { sizeBytes: meta.sizeBytes, sha256: meta.sha256 } };
  }
  return { ok: false, code: 'game-hash-required',
    message: 'guest precisa ter o mesmo arquivo local (mesmo SHA-256 do host ' +
      meta.sha256 + '): ' +
      (meta.sizeBytes > TRANSFER_LIMIT_BYTES
        ? 'o jogo passa do limite de 50 MB (50 MiB) p/ transferência temporária'
        : 'o host não oferece cópia temporária deste jogo'),
    details: { sizeBytes: meta.sizeBytes, sha256: meta.sha256,
      transferLimitBytes: TRANSFER_LIMIT_BYTES, transferable: false } };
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
  const clientRooms = new Map(); // clientId -> conn em sala
  // Contadores p/ prova/auditoria (mesmos nomes do servidor de
  // salas): binário em effectiveTransport udp/webrtc é recusado e
  // binaryRelayed fica 0 — inputs não passam pelo websocket.
  const counters = {
    connections: 0, textMessages: 0, signalRelayed: 0,
    binaryReceived: 0, binaryRefusedP2p: 0, binaryRefusedTooLarge: 0,
    binaryRelayed: 0, ctlRelayed: 0, ctlRefusedP2p: 0,
    fallbackDeclared: 0, roomsCreated: 0,
    transportIncompatible: 0, badTransport: 0,
    alreadyInRoomRefused: 0, delayUpdates: 0, statusUpdates: 0,
    badMaxPlayers: 0
  };

  function publicTransfer(tr) {
    return { id: tr.id, guest: tr.guest, state: tr.state, via: tr.via,
      sizeBytes: tr.sizeBytes, sha256: tr.sha256,
      receivedBytes: tr.receivedBytes, temporary: true, persist: false };
  }
  function publicRoom(room) {
    const peers = Array.from(room.peers.values())
      .sort((a, b) => a.player - b.player);
    const st = roomStatus(peers, Array.from(room.transfers.values()));
    return {
      id: room.id,
      game: room.game,
      system: room.system,
      host: room.host,
      players: room.peers.size,
      maxPlayers: room.maxPlayers,
      systemMaxPlayers: systemMaxPlayers(room.system),
      status: st.status, statusText: st.statusText,
      transferState: st.transferState,
      pendingTransfers: st.pendingTransfers,
      readyPlayers: st.readyPlayers, syncedPlayers: st.syncedPlayers,
      delayMode: room.delayMode,
      delay: room.delay,
      delayAutoWindowMs: DELAY_AUTO_WINDOW_MS,
      delayUpdatedAt: room.delayUpdatedAt || room.createdAt,
      transport: room.transport,
      effectiveTransport: room.effectiveTransport,
      p2p: isP2pEffective(room),
      createdAt: room.createdAt,
      playerNames: peers.map((c) => c.name),
      // Nº de cada jogador (playerNames erra o índice com vaga
      // no meio, ex.: jogadores 1 e 3 esperando o 2).
      playersDetail: peers.map((c) => {
        const ps = playerStatus(c);
        return { player: c.player, name: c.name, client: c.client || null,
          ready: c.ready, gameState: c.gameState,
          status: ps.status, statusText: ps.statusText,
          syncState: c.syncState || null };
      }),
      transfers: Array.from(room.transfers.values()).map(publicTransfer),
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
  /* Lista por cliente: web só vê sala WebRTC/relay (UDP puro é
   * invisível na web; só nativo cria/vê/entra). Sem client
   * declarado (legado/HTTP) mantém a lista completa. */
  function listRooms(client) {
    return Array.from(rooms.values())
      .filter((room) => client !== 'web' || room.transport !== 'udp')
      .sort((a, b) => a.createdAt - b.createdAt).map(publicRoom);
  }
  function roomsMsgFor(conn) {
    return { t: 'rooms', rooms: listRooms(conn && conn.listClient) };
  }
  function sendJson(conn, obj) {
    if (!conn.closed) conn.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj))));
  }
  function sendRaw(conn, opcode, payload) {
    if (!conn.closed) conn.socket.write(encodeFrame(opcode, payload));
  }
  function broadcastLobby() {
    if (!lobby.size) return;
    for (const conn of lobby) sendJson(conn, roomsMsgFor(conn));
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
  function roomUpdatedMsg(room) {
    const pub = publicRoom(room);
    return { t: 'room-updated', room: pub, status: pub.status,
      statusText: pub.statusText, delayMode: pub.delayMode,
      delay: pub.delay, delayAutoWindowMs: pub.delayAutoWindowMs,
      delayUpdatedAt: pub.delayUpdatedAt };
  }
  function releaseClient(conn) {
    if (conn.clientId && clientRooms.get(conn.clientId) === conn) {
      clientRooms.delete(conn.clientId);
    }
  }
  function refuseIfAlreadyInRoom(conn, msg, fail) {
    if (conn.roomRef) {
      fail('already-in-room',
        alreadyInRoomMessage(conn.roomRef.id, conn.player),
        { room: conn.roomRef.id, player: conn.player });
      return true;
    }
    if (msg.clientId != null && !cleanClientId(msg.clientId)) {
      fail('bad-client-id',
        'clientId deve ter 8-64 caracteres [A-Za-z0-9_-] ' +
        '(identidade estável da instância do cliente)');
      return true;
    }
    const clientId = cleanClientId(msg.clientId);
    if (clientId) {
      const other = clientRooms.get(clientId);
      if (other && other !== conn && !other.closed && other.roomRef) {
        fail('already-in-room',
          alreadyInRoomMessage(other.roomRef.id, other.player),
          { room: other.roomRef.id, player: other.player });
        return true;
      }
    }
    return false;
  }
  function cancelTransfers(room, why) {
    for (const tr of room.transfers.values()) {
      if (tr.state === 'complete' || tr.state === 'cancelled') continue;
      tr.state = 'cancelled';
      const pub = publicRoom(room);
      broadcastRoom(room, { t: 'transfer-cancelled',
        transfer: publicTransfer(tr), reason: why, room: pub,
        status: pub.status, statusText: pub.statusText });
    }
  }


  /* LOG DE DESCONEXÃO (2026-12-29, pedido do Abner): toda saída
   * loga sala, jogador/slot, nome, cliente, transporte, fase e
   * MOTIVO — e o motivo viaja no peer-left/room-closed p/ o log
   * de cada jogador mostrar por que o outro caiu. */
  function phaseOf(conn, room) {
    if (!room) return 'sem-sala';
    if (conn.syncState) return conn.syncState; // synced|playing
    const tr = room.transfers.get(conn.player);
    if (tr && tr.state !== 'complete' && tr.state !== 'cancelled') {
      return 'transferencia:' + tr.state;
    }
    if (conn.player === 0) return room.peers.size > 1 ? 'host-com-guest' : 'aguardando-jogadores';
    return conn.ready ? 'pronto-aguardando-sync' : (conn.gameState || 'aguardando');
  }
  function disconnectText(why, detail) {
    const d = detail && typeof detail === 'object' ? detail : null;
    const extra = d
      ? (d.code != null ? ' codigo=' + d.code : '') +
        (d.reason ? ' "' + String(d.reason).slice(0, 120) + '"' : '')
      : (detail ? ' "' + String(detail).slice(0, 120) + '"' : '');
    switch (why) {
      case 'left': return 'saiu da sala (leave/botão Desconectar)' + extra;
      case 'ws-close': return 'fechou o websocket (frame close do cliente)' + extra;
      case 'socket-end': return 'fechou o TCP sem frame close (aba/processo fechado ou rede caiu)';
      case 'socket-close': return 'socket fechou sem frame close (aba/processo fechado ou rede caiu)';
      case 'socket-error': return 'erro de socket' + extra;
      case 'server-close': return 'servidor fechou a conexão' + extra;
      case 'expired': return 'sala expirada sem heartbeat (TTL)';
      case 'host-left': return 'sala fechada porque o host saiu' + extra;
      default: return String(why || 'close') + extra;
    }
  }
  function logDisconnect(conn, room, why, detail) {
    const text = disconnectText(why, detail);
    log('netplay: DESCONEXÃO sala=' + (room ? room.id : '-') +
      ' jogador=' + (conn.player >= 0 ? conn.player + 1 : '-') +
      ' slot=' + (conn.player >= 0 ? conn.player : '-') +
      ' nome="' + (conn.name || '-') + '"' +
      ' cliente=' + (conn.client || conn.listClient || '-') +
      ' transporte=' + (room ? room.transport + '/' + room.effectiveTransport : '-') +
      ' fase=' + phaseOf(conn, room) +
      ' motivo=' + (why || 'close') + ' (' + text + ')' +
      ' jogadores-na-sala=' + (room ? room.peers.size : 0));
    return text;
  }

  function closeConn(conn, code, reason, why) {
    if (conn.closed) return;
    conn.closed = true;
    try {
      const payload = Buffer.alloc(2 + Buffer.byteLength(reason || ''));
      payload.writeUInt16BE(code || 1000, 0);
      payload.write(reason || '', 2);
      conn.socket.write(encodeFrame(0x8, payload));
    } catch (e) { /* socket já morto */ }
    conn.socket.destroy();
    leaveRoom(conn, why || 'server-close', { code: code || 1000, reason: reason || '' });
    lobby.delete(conn);
  }

  /* Sair da sala. Host saiu (ou sala vazia): a sala fecha e some
     da lista — quem ficou recebe peer-left + room-closed. */
  function leaveRoom(conn, why, detail) {
    const room = conn.roomRef;
    const reasonText = logDisconnect(conn, room, why, detail);
    const wasName = conn.name || '';
    const wasPhase = phaseOf(conn, room);
    if (!room) { releaseClient(conn); return; }
    conn.roomRef = null;
    releaseClient(conn);
    const wasPlayer = conn.player;
    conn.player = -1;
    conn.ready = false; conn.syncState = null;
    room.peers.delete(wasPlayer);
    if (wasPlayer !== 0) {
      const tr = room.transfers.get(wasPlayer);
      if (tr && tr.state !== 'complete') {
        tr.state = 'cancelled';
        const pub = publicRoom(room);
        broadcastRoom(room, { t: 'transfer-cancelled',
          transfer: publicTransfer(tr), reason: 'guest-left',
          room: pub, status: pub.status, statusText: pub.statusText });
      }
      room.transfers.delete(wasPlayer);
    }
    if (wasPlayer === 0 || room.peers.size === 0) {
      cancelTransfers(room, why || 'host-left');
      rooms.delete(room.id);
      for (const other of room.peers.values()) {
        logDisconnect(other, room, 'host-left', reasonText);
        other.roomRef = null;
        other.player = -1;
        other.ready = false; other.syncState = null;
        releaseClient(other);
        sendJson(other, { t: 'peer-left', player: wasPlayer, name: wasName,
          reason: why || 'host-left', reasonText, phase: wasPhase,
          room: publicRoom(room) });
        sendJson(other, { t: 'room-closed', room: room.id,
          reason: why || 'host-left', player: wasPlayer, name: wasName,
          reasonText: 'sala fechada: host (jogador ' + (wasPlayer + 1) +
            ') ' + reasonText });
      }
      room.peers.clear(); room.transfers.clear();
      log('netplay: sala ' + room.id + ' fechada (' + (why || 'host-left') + ')');
    } else {
      broadcastRoom(room, { t: 'peer-left', player: wasPlayer, name: wasName,
        reason: why || 'close', reasonText, phase: wasPhase,
        room: publicRoom(room) });
      log('netplay: jogador ' + (wasPlayer + 1) + ' saiu da sala ' + room.id);
    }
    broadcastLobby();
  }

  function makeRoom(id, msg, meta, tplan, maxPlayers) {
    const room = {
      id,
      game: meta ? meta.name
        : (cleanText(msg.game, 120) || 'jogo não informado'),
      system: meta ? meta.system
        : (cleanText(msg.system, 24).toLowerCase() || '?'),
      host: cleanText(msg.host || msg.name, 40) || 'Jogador 1',
      // Já validado por validateMaxPlayers (teto do sistema).
      maxPlayers,
      delayMode: msg.delayMode === 'manual' ? 'manual' : 'auto',
      delay: cleanDelay(msg.delay),
      delayUpdatedAt: now(),
      transport: tplan.transport,
      effectiveTransport: tplan.effectiveTransport,
      createdAt: now(),
      lastSeen: now(),
      gameMeta: meta || null,
      peers: new Map(),
      transfers: new Map()
    };
    rooms.set(id, room);
    counters.roomsCreated++;
    return room;
  }

  function enterRoom(conn, room, msg, tplan, plan) {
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
    conn.syncState = null;
    conn.clientId = cleanClientId(msg.clientId);
    if (conn.clientId) clientRooms.set(conn.clientId, conn);
    conn.ready = slot === 0 ? true : !!(plan && plan.ready);
    conn.gameState = slot === 0 ? 'host'
      : plan && plan.mode === 'temporary-transfer' ? 'waiting-transfer'
      : plan && plan.mode === 'local' ? 'local' : 'legacy';
    room.peers.set(slot, conn);
    room.lastSeen = now();
    // Cliente legado sem P2P numa sala udp/webrtc: só o
    // effectiveTransport vira relay-legacy declarado; o transport
    // escolhido pelo host não muda.
    if (tplan && tplan.downgradeTo && isP2pEffective(room)) {
      room.effectiveTransport = tplan.downgradeTo;
      broadcastRoom(room, transportMsg(room, 'cliente legado sem P2P entrou'), conn);
    }
    let transfer = null;
    if (slot !== 0 && plan && plan.requiresTransfer) {
      transfer = {
        id: crypto.randomBytes(8).toString('hex'), guest: slot,
        state: 'offered', via: 'p2p',
        sizeBytes: plan.transfer.sizeBytes, sha256: plan.transfer.sha256,
        receivedBytes: 0
      };
      room.transfers.set(slot, transfer);
    }
    lobby.delete(conn);
    const pubJoined = publicRoom(room);
    sendJson(conn, {
      t: 'joined', player: slot, peers: room.peers.size,
      room: pubJoined,
      status: pubJoined.status, statusText: pubJoined.statusText,
      delayMode: room.delayMode, delay: room.delay,
      delayAutoWindowMs: DELAY_AUTO_WINDOW_MS,
      transport: room.transport,
      effectiveTransport: room.effectiveTransport,
      joinPlan: plan ? { mode: plan.mode,
        requiresTransfer: !!plan.requiresTransfer, ready: conn.ready } : undefined,
      transfer: transfer ? publicTransfer(transfer) : undefined,
      fileRelay: false, transferLimitBytes: TRANSFER_LIMIT_BYTES,
      iceServers: opts.iceServers || undefined, // STUN/TURN do servidor, se configurado
      // compat legado: clientes antigos leem room como string
      roomId: room.id
    });
    broadcastRoom(room, { t: 'peer-joined', player: slot, name: conn.name, room: publicRoom(room) }, conn);
    // compat legado: {t:'peer', peers:2} quando o segundo entra
    if (room.peers.size === 2) {
      for (const peer of room.peers.values()) sendJson(peer, { t: 'peer', peers: 2 });
    }
    if (transfer) {
      const note = {
        t: 'transfer-required', transfer: publicTransfer(transfer),
        via: 'p2p', fileRelayAvailable: false,
        nota: 'guest recebe copia temporaria direto do host (P2P); servidor nao recebe nem grava o jogo'
      };
      sendJson(conn, note);
      const host = room.peers.get(0);
      if (host) sendJson(host, note);
    }
    log('netplay: sala ' + room.id + ' jogador ' + (slot + 1) +
      ' entrou (' + room.peers.size + '/' + room.maxPlayers + ', ' +
      room.transport + '/' + room.effectiveTransport +
      (transfer ? ', aguardando transferência temporária' : '') + ')');
    broadcastLobby();
    return true;
  }

  /* Expiração: sala sem heartbeat de nenhum peer pelo TTL fecha
     (host que fechou a aba sem close limpo some da lista). */
  const sweep = setInterval(function () {
    const t = now();
    for (const room of Array.from(rooms.values())) {
      if (t - room.lastSeen > roomTtlMs) {
        cancelTransfers(room, 'expired');
        for (const conn of Array.from(room.peers.values())) {
          logDisconnect(conn, room, 'expired');
          sendJson(conn, { t: 'room-closed', room: room.id, reason: 'expired',
            reasonText: disconnectText('expired') });
          conn.roomRef = null; conn.player = -1;
          conn.ready = false; conn.syncState = null;
          releaseClient(conn);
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
      client: null, transports: null, clientId: null, syncState: null,
      ready: false, gameState: 'legacy',
      msgWindowStart: Date.now(), msgCount: 0, lastSeen: Date.now()
    };
    conns.add(conn);
    counters.connections++;
    const idleTimer = setInterval(function () {
      if (Date.now() - conn.lastSeen > 90000) closeConn(conn, 1001, 'ocioso');
    }, 30000);
    if (idleTimer.unref) idleTimer.unref();

    function fail(code, message, details) {
      if (code === 'transport-incompatible') counters.transportIncompatible++;
      if (code === 'bad-transport') counters.badTransport++;
      if (code === 'already-in-room') counters.alreadyInRoomRefused++;
      if (code === 'bad-max-players') counters.badMaxPlayers++;
      sendJson(conn, { t: 'error', code, message,
        details: details || undefined });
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
            // Web declara client:'web' e recebe só WebRTC/relay;
            // nativo declara 'native' e vê também UDP puro.
            conn.listClient = msg.client === 'web' ? 'web'
              : msg.client === 'native' ? 'native' : conn.listClient;
            sendJson(conn, roomsMsgFor(conn));
            return;
          }
          case 'create': {
            if (refuseIfAlreadyInRoom(conn, msg, fail)) return;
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
            const mp = validateMaxPlayers(msg, v.meta);
            if (!mp.ok) { fail(mp.code, mp.message, mp.details); return; }
            enterRoom(conn, makeRoom(id, msg, v.meta, tp, mp.maxPlayers),
              msg, tp,
              { mode: 'host', requiresTransfer: false, ready: true });
            return;
          }
          case 'join': {
            if (refuseIfAlreadyInRoom(conn, msg, fail)) return;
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
              const mp = validateMaxPlayers(msg, v.meta);
              if (!mp.ok) { fail(mp.code, mp.message, mp.details); return; }
              target = makeRoom(id, msg, v.meta, tp, mp.maxPlayers);
              if (!enterRoom(conn, target, msg, tp,
                  { mode: 'host', requiresTransfer: false, ready: true }) &&
                  !msg.p2p) {
                closeConn(conn, 1008, 'sala cheia');
              }
              return;
            }
            tp = planJoinTransport(target, msg);
            if (!tp.ok) { fail(tp.code, tp.message); return; }
            if (target.peers.size >= target.maxPlayers) {
              fail('room-full', 'sala cheia (' + target.maxPlayers + ' jogadores)');
              if (!msg.p2p) closeConn(conn, 1008, 'sala cheia');
              return;
            }
            const plan = planJoin(target.gameMeta,
              msg.gameSha256 != null ? msg.gameSha256 : msg.sha256);
            if (!plan.ok) {
              fail(plan.code, plan.message, plan.details);
              const pubRef = publicRoom(target);
              broadcastRoom(target, { t: 'join-refused', code: plan.code,
                message: plan.message,
                guestName: cleanText(msg.name || msg.host, 40),
                room: pubRef, status: pubRef.status,
                statusText: pubRef.statusText });
              return;
            }
            if (!enterRoom(conn, target, msg, tp, plan) && !msg.p2p) {
              closeConn(conn, 1008, 'sala cheia'); // legado esperava fechar
            }
            return;
          }
          case 'leave': {
            leaveRoom(conn, 'left', cleanText(msg.reason, 120) || undefined);
            sendJson(conn, { t: 'left' });
            return;
          }
          case 'heartbeat': {
            sendJson(conn, { t: 'heartbeat-ack', ts: now() });
            return;
          }
          case 'update':
          case 'delay-update': {
            const querDelay = msg.delayMode != null || msg.delay != null;
            if (!room || conn.player !== 0) {
              fail('not-host', querDelay
                ? 'só o host pode alterar o delay da sala ' +
                  '(delayMode/delay); guest só lê o valor anunciado'
                : 'só o host atualiza a sala');
              return;
            }
            const dv = validateDelayUpdate(msg);
            if (!dv.ok) { fail(dv.code, dv.message); return; }
            if (msg.t === 'update' &&
                (msg.gameMeta != null || msg.gameTransfer != null)) {
              if (room.peers.size > 1) {
                fail('game-meta-locked', 'metadados do jogo não mudam com guest na sala');
                return;
              }
              const v = validateGameMeta(msg);
              if (!v.ok) { fail(v.code, v.message); return; }
              const cap = v.meta ? systemMaxPlayers(v.meta.system) : null;
              if (cap != null && room.maxPlayers > cap) {
                const mp = validateMaxPlayers(
                  { maxPlayers: room.maxPlayers }, v.meta);
                fail(mp.code, mp.message, mp.details); return;
              }
              room.gameMeta = v.meta;
              if (v.meta) { room.game = v.meta.name; room.system = v.meta.system; }
            }
            if (msg.t === 'update' && msg.system && !room.gameMeta) {
              const cap = systemMaxPlayers(msg.system);
              if (cap != null && room.maxPlayers > cap) {
                const mp = validateMaxPlayers(
                  { maxPlayers: room.maxPlayers, system: msg.system }, null);
                fail(mp.code, mp.message, mp.details); return;
              }
            }
            if (dv.delayMode) room.delayMode = dv.delayMode;
            if (dv.delay != null) room.delay = dv.delay;
            if (querDelay) { room.delayUpdatedAt = now(); counters.delayUpdates++; }
            if (msg.t === 'update' && msg.game && !room.gameMeta) room.game = cleanText(msg.game, 120);
            if (msg.t === 'update' && msg.system && !room.gameMeta) room.system = cleanText(msg.system, 24).toLowerCase();
            broadcastRoom(room, roomUpdatedMsg(room));
            broadcastLobby();
            return;
          }
          case 'status': {
            if (!room) { fail('not-in-room', 'status fora de sala'); return; }
            if (!['synced', 'playing', 'ready'].includes(msg.status)) {
              fail('bad-status',
                "status deve ser 'synced', 'playing' ou 'ready'");
              return;
            }
            if (msg.status !== 'ready' && !conn.ready) {
              fail('not-ready',
                'transferência temporária ainda não concluída: ' +
                'só anuncie sincronizado/jogando depois do ' +
                'transfer-complete com o SHA-256 conferido');
              return;
            }
            conn.syncState = msg.status === 'ready' ? null : msg.status;
            counters.statusUpdates++;
            broadcastRoom(room, roomUpdatedMsg(room));
            broadcastLobby();
            return;
          }
          case 'stabilize': {
            // Estabilização automática do host (pausa pós-sync +
            // observação de hash): só log copiável c/ tentativa e
            // motivo; não muda estado da sala nem inputs (P2P).
            if (!room) { fail('not-in-room', 'stabilize fora de sala'); return; }
            const phases = ['pausando-host', 'retomando-observando-hash',
              'estavel', 'tentando-de-novo', 'desistiu',
              'cancelada-manual'];
            if (!phases.includes(msg.phase)) {
              fail('bad-stabilize', 'fase de estabilização inválida');
              return;
            }
            counters.stabilizeUpdates = (counters.stabilizeUpdates || 0) + 1;
            log('netplay: ESTABILIZAÇÃO sala=' + room.id +
              ' jogador=' + (conn.player + 1) + ' slot=' + conn.player +
              ' nome=' + JSON.stringify(conn.name || '') +
              ' cliente=' + (conn.client || '-') +
              ' transporte=' + room.transport +
              ' fase=' + msg.phase +
              ' tentativa=' + Math.max(1, Math.min(9, msg.attempt | 0)) +
              ' motivo=' + cleanText(msg.reason, 160));
            return;
          }
          case 'transfer-request': {
            if (!room) { fail('not-in-room', 'transfer-request fora de sala'); return; }
            if (conn.player === 0) { fail('not-guest', 'quem pede a cópia temporária é o guest'); return; }
            const tr = room.transfers.get(conn.player);
            if (!tr) { fail('no-transfer', 'nenhuma transferência pendente p/ você nesta sala'); return; }
            if (msg.via === 'relay') {
              fail('file-relay-disabled',
                'relay de arquivo desligado neste servidor: transferência temporária é P2P ' +
                '(DataChannel/UDP direto do host) ou guest entra com o mesmo SHA-256 local');
              return;
            }
            if (!['offered', 'declined', 'failed'].includes(tr.state)) {
              fail('bad-transfer-state', 'transferência em estado ' + tr.state);
              return;
            }
            tr.via = 'p2p'; tr.state = 'requested'; tr.receivedBytes = 0;
            const pub = publicRoom(room);
            const reqMsg = { t: 'transfer-requested', from: conn.player,
              transfer: publicTransfer(tr), room: pub,
              status: pub.status, statusText: pub.statusText };
            const host = room.peers.get(0);
            if (host) sendJson(host, reqMsg);
            sendJson(conn, reqMsg);
            broadcastLobby();
            return;
          }
          case 'transfer-accept':
          case 'transfer-decline': {
            if (!room || conn.player !== 0) { fail('not-host', 'só o host aceita/recusa a transferência'); return; }
            let tr = Number.isInteger(msg.guest)
              ? room.transfers.get(msg.guest) : null;
            if (!tr && room.transfers.size === 1) {
              tr = Array.from(room.transfers.values())[0];
            }
            if (!tr || tr.state !== 'requested') {
              fail('bad-transfer-state', 'nenhuma transferência pedida aguardando o host');
              return;
            }
            const guest = room.peers.get(tr.guest);
            if (msg.t === 'transfer-decline') {
              tr.state = 'declined';
              const pub = publicRoom(room);
              if (guest) sendJson(guest, { t: 'transfer-declined',
                transfer: publicTransfer(tr),
                reason: cleanText(msg.reason, 120), room: pub,
                status: pub.status, statusText: pub.statusText });
            } else {
              tr.state = 'transferring'; tr.receivedBytes = 0;
              const pub = publicRoom(room);
              const note = { t: 'transfer-accepted',
                transfer: publicTransfer(tr), room: pub,
                status: pub.status, statusText: pub.statusText,
                canal: 'P2P: canal game-transfer (web) / UDP confiável (nativo), direto host->guest' };
              if (guest) sendJson(guest, note);
              sendJson(conn, note);
              log('netplay: sala ' + room.id +
                ' transferência temporária aceita via p2p (' +
                tr.sizeBytes + ' bytes, teto ' + TRANSFER_LIMIT_BYTES + ')');
            }
            broadcastLobby();
            return;
          }
          case 'transfer-progress': {
            if (!room || conn.player === 0) { fail('not-guest', 'progresso vem do guest'); return; }
            const tr = room.transfers.get(conn.player);
            if (!tr || !['offered', 'requested', 'transferring'].includes(tr.state)) {
              fail('bad-transfer-state', 'sem transferência em andamento'); return;
            }
            const n = msg.receivedBytes;
            if (!Number.isSafeInteger(n) || n < tr.receivedBytes || n > tr.sizeBytes) {
              fail('bad-progress', 'receivedBytes deve crescer de 0 até sizeBytes (' + tr.sizeBytes + ')');
              return;
            }
            tr.receivedBytes = n;
            if (tr.state !== 'transferring') tr.state = 'transferring';
            const host = room.peers.get(0);
            if (host) sendJson(host, { t: 'transfer-progress',
              from: conn.player, transfer: publicTransfer(tr) });
            return;
          }
          case 'transfer-chunk': {
            fail('file-relay-disabled',
              'servidor não recebe bytes do jogo: transferência temporária é P2P direto host->guest');
            return;
          }
          case 'transfer-complete': {
            if (!room || conn.player === 0) { fail('not-guest', 'quem confirma a cópia é o guest'); return; }
            const tr = room.transfers.get(conn.player);
            // Aceito sem request/accept prévios (negociação só
            // P2P): era o que prendia o status em "aguardando
            // transferência" depois do sync. SHA-256 é a prova.
            if (!tr || !['offered', 'requested', 'transferring', 'failed'].includes(tr.state)) {
              fail('bad-transfer-state',
                'sem transferência ativa p/ concluir (estado ' +
                (tr ? tr.state : 'nenhuma') + ')');
              return;
            }
            const sha = normalizeSha256(msg.sha256);
            if (!sha || sha !== tr.sha256) {
              tr.state = 'failed'; conn.syncState = null;
              fail('transfer-hash-mismatch',
                'SHA-256 remontado não bate com o do host; cópia temporária descartada, peça de novo');
              const host = room.peers.get(0);
              const pub = publicRoom(room);
              if (host) sendJson(host, { t: 'transfer-failed',
                from: conn.player, transfer: publicTransfer(tr),
                reason: 'hash-mismatch', room: pub,
                status: pub.status, statusText: pub.statusText });
              broadcastLobby();
              return;
            }
            tr.state = 'complete'; tr.receivedBytes = tr.sizeBytes;
            conn.ready = true; conn.gameState = 'temporary';
            const pub = publicRoom(room);
            broadcastRoom(room, { t: 'transfer-complete',
              from: conn.player, transfer: publicTransfer(tr),
              room: pub, status: pub.status, statusText: pub.statusText });
            log('netplay: sala ' + room.id +
              ' transferência temporária concluída (hash confere); status=' +
              pub.status);
            broadcastLobby();
            return;
          }
          case 'transfer-failed': {
            if (!room) { fail('not-in-room', 'transfer-failed fora de sala'); return; }
            let tr = conn.player !== 0
              ? room.transfers.get(conn.player)
              : (Number.isInteger(msg.guest)
                ? room.transfers.get(msg.guest)
                : (room.transfers.size === 1
                  ? Array.from(room.transfers.values())[0] : null));
            if (!tr || tr.state === 'complete') {
              fail('bad-transfer-state', 'sem transferência ativa'); return;
            }
            tr.state = 'failed';
            const guest = room.peers.get(tr.guest);
            if (guest) {
              guest.ready = false; guest.gameState = 'waiting-transfer';
              guest.syncState = null;
            }
            const pub = publicRoom(room);
            broadcastRoom(room, { t: 'transfer-failed',
              from: conn.player, transfer: publicTransfer(tr),
              reason: cleanText(msg.reason, 120) || 'falhou',
              room: pub, status: pub.status, statusText: pub.statusText }, conn);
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
        else if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (!conn.closed) {
          conn.closed = true;
          try { conn.socket.write(encodeFrame(0x8, payload)); } catch (e) { /* morto */ }
          conn.socket.destroy();
          leaveRoom(conn, 'ws-close', { code, reason });
          lobby.delete(conn);
        }
      }
      },
      function onError(code, reason) { closeConn(conn, code, reason); }
    );

    socket.on('data', parser);
    socket.on('error', function (err) { closeConn(conn, 1011, 'erro de socket: ' + (err && err.message || err), 'socket-error'); });
    // Socket de upgrade HTTP é half-open: cliente que fecha o
    // TCP sem frame close (desktop/Android ao desconectar,
    // processo morto) emite 'end', não 'close' — sem isto o
    // slot ficava ocupado, o host nunca recebia peer-left e
    // substituto não entrava (sala cheia fantasma até o TTL).
    socket.on('end', function () {
      clearInterval(idleTimer);
      conns.delete(conn); lobby.delete(conn);
      if (!conn.closed) { conn.closed = true; leaveRoom(conn, 'socket-end'); }
      try { socket.destroy(); } catch (e) { /* já morto */ }
    });
    socket.on('close', function () {
      clearInterval(idleTimer);
      conns.delete(conn);
      lobby.delete(conn);
      if (!conn.closed) { conn.closed = true; leaveRoom(conn, 'socket-close'); }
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
    let pathname = '/'; let listClient = null;
    try { const u = new URL(req.url, 'http://localhost'); pathname = u.pathname;
      listClient = u.searchParams.get('client'); } catch (e) { /* */ }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    if (pathname === '/rooms' || pathname === '/rooms.json') {
      res.end(JSON.stringify({ rooms: relayHolder.relay ? relayHolder.relay.listRooms(listClient) : [] }));
      return;
    }
    res.end(JSON.stringify({
      servico: 'emuladores-zig netplay (sinalização/salas P2P)',
      websocket: (opts.path || '/netplay'),
      salas: stats.rooms,
      jogadores: stats.players,
      contadores: stats.counters || null,
      transportePorSala: "host escolhe transport 'udp' (só nativo) ou 'webrtc' (web+nativo); sala pública traz transport + effectiveTransport; web só cria/entra WebRTC, sala UDP puro invisível na lista web e join recusado transport-incompatible; nativo (Windows/Android) cria/vê/entra UDP+WebRTC",
      statusSala: 'room.status/statusText: waiting-players|waiting-transfer|transferring|transfer-complete|ready|synced|playing; transfer-complete limpa o aguardando, {t:"status",status:"synced"|"playing"} fecha',
      umaSalaPorCliente: 'create/join com sala ativa (conexão ou mesmo clientId): error already-in-room; libera ao sair/desconectar/expirar',
      delay: 'host define delayMode auto|manual + delay 1..8 (auto: média de 1 min fixada pelo cliente); update/delay-update só do host',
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
