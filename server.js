'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '8080', 10);
const PUBLIC_HTML = path.join(__dirname, 'public', 'index.html');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const FIRST_TO_WINS = 5;
const MAX_HP = 500;
const MAX_MEDKITS = 2;
const HEAL_AMOUNT = 150;
const BUY_PHASE_SECONDS = 15;

// ============================================================================
// MINIMAL ZERO-DEPENDENCY RFC 6455 WEBSOCKET HELPERS
// ============================================================================
function encodeWsFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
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
  return Buffer.concat([header, data]);
}

function sendJson(client, obj) {
  if (!client || client.closed) return;
  try {
    client.socket.write(encodeWsFrame(JSON.stringify(obj), 0x1));
  } catch (_) {
    client.closed = true;
  }
}

function closeClient(client, code = 1000, reason = '') {
  if (!client || client.closed) return;
  client.closed = true;
  try {
    const r = Buffer.from(reason, 'utf8').subarray(0, 120);
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    client.socket.write(encodeWsFrame(p, 0x8));
    client.socket.end();
  } catch (_) {}
}

// ============================================================================
// ROOM & MATCH STATE
// ============================================================================
const rooms = new Map();

function cleanRoomId(raw) {
  const s = String(raw || 'lobby').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20);
  return s || 'lobby';
}

function cleanName(raw, fallback) {
  const s = String(raw || '').replace(/[\r\n\t<>]/g, '').trim().slice(0, 18);
  return s || fallback;
}

function getRoom(roomId) {
  let r = rooms.get(roomId);
  if (!r) {
    r = {
      id: roomId,
      slots: [null, null],
      status: 'waiting', // waiting | ready_check | countdown | playing | round_over | match_over
      round: 0,
      firstTo: FIRST_TO_WINS,
      countdownTimer: null,
      roundTimer: null,
      winnerSlot: null
    };
    rooms.set(roomId, r);
  }
  return r;
}

function clearTimers(room) {
  if (room.countdownTimer) { clearTimeout(room.countdownTimer); room.countdownTimer = null; }
  if (room.roundTimer) { clearTimeout(room.roundTimer); room.roundTimer = null; }
}

function serializeRoom(room) {
  return {
    type: 'room_state',
    roomId: room.id,
    status: room.status,
    round: room.round,
    firstTo: room.firstTo,
    maxHp: MAX_HP,
    winnerSlot: room.winnerSlot,
    playerCount: room.slots.filter(Boolean).length,
    players: room.slots.map((p, idx) => p ? {
      slot: idx,
      name: p.name,
      ready: p.ready,
      hp: p.hp,
      medkits: p.medkits,
      score: p.score,
      kills: p.kills,
      headshots: p.headshots
    } : null)
  };
}

function broadcastRoom(room, msgObj) {
  for (const p of room.slots) {
    if (p) sendJson(p, msgObj);
  }
}

function broadcastState(room) {
  broadcastRoom(room, serializeRoom(room));
}

function startCountdown(room, isNextRound = false) {
  clearTimers(room);
  room.status = 'countdown';
  if (!isNextRound) {
    room.round = 1;
    room.winnerSlot = null;
    for (const p of room.slots) {
      if (p) { p.score = 0; p.kills = 0; p.headshots = 0; p.hp = MAX_HP; p.medkits = MAX_MEDKITS; }
    }
  } else {
    room.round++;
    for (const p of room.slots) {
      if (p) { p.hp = MAX_HP; p.medkits = MAX_MEDKITS; }
    }
  }
  broadcastState(room);
  broadcastRoom(room, { type: 'countdown', seconds: BUY_PHASE_SECONDS, round: room.round });
  room.countdownTimer = setTimeout(() => {
    room.countdownTimer = null;
    if (!room.slots[0] || !room.slots[1]) {
      room.status = 'waiting';
      broadcastState(room);
      return;
    }
    room.status = 'playing';
    broadcastState(room);
    broadcastRoom(room, { type: 'round_start', round: room.round });
  }, BUY_PHASE_SECONDS * 1000);
}

function handleMessage(room, client, msg) {
  if (!msg || typeof msg !== 'object') return;
  const slot = client.slot;
  const opp = room.slots[slot === 0 ? 1 : 0];

  switch (msg.type) {
    case 'set_name': {
      client.name = cleanName(msg.name, slot === 0 ? 'Chiến binh 1' : 'Chiến binh 2');
      broadcastState(room);
      break;
    }
    case 'set_ready': {
      if (room.status !== 'ready_check' && room.status !== 'match_over' && room.status !== 'waiting') return;
      client.ready = !!msg.ready;
      broadcastState(room);
      if (room.slots[0] && room.slots[1] && room.slots[0].ready && room.slots[1].ready) {
        startCountdown(room, false);
      }
      break;
    }
    case 'rematch': {
      if (room.status !== 'match_over') return;
      client.ready = true;
      broadcastState(room);
      if (room.slots[0] && room.slots[1] && room.slots[0].ready && room.slots[1].ready) {
        startCountdown(room, false);
      }
      break;
    }
    case 'state': {
      if (!opp) return;
      sendJson(opp, {
        type: 'opp_state',
        x: Number(msg.x) || 0,
        y: Number(msg.y) || 0,
        z: Number(msg.z) || 0,
        yaw: Number(msg.yaw) || 0,
        pitch: Number(msg.pitch) || 0,
        crouch: !!msg.crouch,
        wIdx: Math.max(0, Math.min(6, parseInt(msg.wIdx, 10) || 0)),
        moving: !!msg.moving
      });
      break;
    }
    case 'fire': {
      if (!opp || room.status !== 'playing') return;
      sendJson(opp, {
        type: 'opp_fire',
        wIdx: Math.max(0, Math.min(6, parseInt(msg.wIdx, 10) || 0)),
        x0: Number(msg.x0) || 0, y0: Number(msg.y0) || 0, z0: Number(msg.z0) || 0,
        x1: Number(msg.x1) || 0, y1: Number(msg.y1) || 0, z1: Number(msg.z1) || 0
      });
      break;
    }
    case 'heal': {
      if (room.status !== 'playing' || client.hp <= 0 || client.hp >= MAX_HP || client.medkits <= 0) return;
      client.medkits--;
      const healed = Math.min(HEAL_AMOUNT, MAX_HP - client.hp);
      client.hp = Math.min(MAX_HP, client.hp + HEAL_AMOUNT);
      broadcastRoom(room, {
        type: 'healed',
        slot,
        hp: client.hp,
        healed,
        medkits: client.medkits
      });
      break;
    }
    case 'hit': {
      if (room.status !== 'playing' || !opp || opp.hp <= 0) return;
      const dmg = Math.max(1, Math.min(260, Math.round(Number(msg.dmg) || 0)));
      const head = !!msg.head;
      const weapon = cleanName(msg.weapon, 'M4A1');
      opp.hp = Math.max(0, opp.hp - dmg);
      broadcastRoom(room, {
        type: 'damage',
        attacker: slot,
        victim: opp.slot,
        dmg,
        head,
        weapon,
        victimHp: opp.hp
      });
      if (opp.hp <= 0) {
        client.score++;
        client.kills++;
        if (head) client.headshots++;
        if (client.score >= room.firstTo) {
          room.status = 'match_over';
          room.winnerSlot = slot;
          room.slots[0].ready = false;
          room.slots[1].ready = false;
          broadcastRoom(room, {
            type: 'kill',
            attacker: slot,
            victim: opp.slot,
            attackerName: client.name,
            victimName: opp.name,
            head,
            weapon
          });
          broadcastState(room);
        } else {
          room.status = 'round_over';
          broadcastRoom(room, {
            type: 'kill',
            attacker: slot,
            victim: opp.slot,
            attackerName: client.name,
            victimName: opp.name,
            head,
            weapon
          });
          broadcastState(room);
          room.roundTimer = setTimeout(() => {
            room.roundTimer = null;
            if (room.slots[0] && room.slots[1]) {
              startCountdown(room, true);
            }
          }, 2600);
        }
      }
      break;
    }
    case 'ping': {
      sendJson(client, { type: 'pong', t: msg.t });
      break;
    }
  }
}

function removeClient(room, client) {
  if (client.removed) return;
  client.removed = true;
  if (room.slots[client.slot] === client) {
    room.slots[client.slot] = null;
  }
  clearTimers(room);
  const remaining = room.slots.find(Boolean);
  if (remaining) {
    remaining.ready = false;
    remaining.hp = MAX_HP;
    remaining.medkits = MAX_MEDKITS;
    room.status = 'waiting';
    room.winnerSlot = null;
    sendJson(remaining, { type: 'opponent_left', name: client.name });
    broadcastState(room);
  } else {
    rooms.delete(room.id);
  }
}

// ============================================================================
// HTTP & WEBSOCKET SERVER
// ============================================================================
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/iron_range_fps.html') {
    fs.readFile(PUBLIC_HTML, (err, data) => {
      if (err) {
        res.writeHead(500);
        res.end('Missing public/index.html');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      res.end(data);
    });
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);

  const roomId = cleanRoomId(url.searchParams.get('room'));
  const room = getRoom(roomId);
  const slot = room.slots[0] === null ? 0 : (room.slots[1] === null ? 1 : -1);

  const client = {
    socket,
    slot,
    name: cleanName(url.searchParams.get('name'), slot === 0 ? 'Chiến binh 1' : 'Chiến binh 2'),
    ready: false,
    hp: MAX_HP,
    medkits: MAX_MEDKITS,
    score: 0,
    kills: 0,
    headshots: 0,
    closed: false,
    removed: false
  };

  if (slot === -1) {
    sendJson(client, { type: 'room_full', roomId });
    setTimeout(() => closeClient(client, 4000, 'Room full'), 80);
    return;
  }

  room.slots[slot] = client;
  sendJson(client, { type: 'welcome', slot, roomId, firstTo: room.firstTo });

  if (room.slots[0] && room.slots[1]) {
    room.slots[0].ready = false;
    room.slots[1].ready = false;
    room.status = 'ready_check';
    broadcastState(room);
    broadcastRoom(room, { type: 'ready_prompt' });
  } else {
    room.status = 'waiting';
    broadcastState(room);
  }

  // Incremental WebSocket frame reader
  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (payloadLen > 16384) {
        closeClient(client, 1009, 'Frame too large');
        return;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
      buf = buf.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }

      if (opcode === 0x8) {
        closeClient(client);
        removeClient(room, client);
        return;
      } else if (opcode === 0x9) {
        try { socket.write(encodeWsFrame(payload, 0xA)); } catch (_) {}
      } else if (opcode === 0x1) {
        try {
          const msg = JSON.parse(payload.toString('utf8'));
          handleMessage(room, client, msg);
        } catch (_) {}
      }
    }
  });

  socket.on('close', () => {
    client.closed = true;
    removeClient(room, client);
  });
  socket.on('error', () => {
    client.closed = true;
    removeClient(room, client);
  });
});

// Keepalive ping every 20s for proxies/Cloud Run
setInterval(() => {
  for (const room of rooms.values()) {
    for (const p of room.slots) {
      if (p && !p.closed) {
        try { p.socket.write(encodeWsFrame('', 0x9)); } catch (_) {}
      }
    }
  }
}, 20000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`IRON RANGE 1v1 server listening on http://localhost:${PORT}`);
});
