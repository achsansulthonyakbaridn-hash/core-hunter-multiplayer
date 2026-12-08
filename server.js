'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const GAME_FILE = path.join(__dirname, 'Core_Hunter_v13.html');

// ============================================================================
// MINIMAL ZERO-DEPENDENCY RFC 6455 WEBSOCKET SERVER
// ============================================================================
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WSClient {
  constructor(socket) {
    this.socket = socket;
    this.id = 'p-' + crypto.randomBytes(4).toString('hex');
    this.roomCode = null;
    this.name = 'Hunter';
    this.dev = false;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.lastSeen = Date.now();
    this.listeners = {};

    socket.setNoDelay(true);
    socket.on('data', chunk => this._onData(chunk));
    socket.on('end', () => this._handleClose());
    socket.on('close', () => this._handleClose());
    socket.on('error', () => this._handleClose());
  }

  on(ev, fn) {
    this.listeners[ev] = fn;
  }

  emit(ev, ...args) {
    if (this.listeners[ev]) this.listeners[ev](...args);
  }

  sendJSON(obj) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this._sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
    } catch (_) {}
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    try {
      this._sendFrame(0x9, Buffer.alloc(0));
    } catch (_) {}
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this._sendFrame(0x8, Buffer.alloc(0));
    } catch (_) {}
    try {
      this.socket.end();
      this.socket.destroy();
    } catch (_) {}
    this.emit('close');
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _sendFrame(opcode, payload) {
    const len = payload.length;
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
    this.socket.write(Buffer.concat([header, payload]));
  }

  _onData(chunk) {
    this.lastSeen = Date.now();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > 512 * 1024) {
      this.close();
      return;
    }

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (payloadLen > 256 * 1024) {
        this.close();
        return;
      }
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        this.close();
        return;
      } else if (opcode === 0x9) {
        this._sendFrame(0xa, payload); // Pong
      } else if (opcode === 0xa) {
        // Pong received
      } else if (opcode === 0x1) {
        try {
          const msg = JSON.parse(payload.toString('utf8'));
          this.emit('message', msg);
        } catch (_) {}
      }
    }
  }
}

// ============================================================================
// MULTIPLAYER ROOM MANAGER
// ============================================================================
const rooms = new Map(); // code -> { code, hostId, pvp, clients: Map<id, WSClient>, createdAt }
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function genRoomCode() {
  for (let tries = 0; tries < 50; tries++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
  return crypto.randomBytes(2).toString('hex').toUpperCase();
}

function roomRoster(room) {
  const list = [];
  for (const client of room.clients.values()) {
    list.push({ id: client.id, n: client.name, dev: !!client.dev, host: client.id === room.hostId });
  }
  return list;
}

function broadcastRoom(room, msg, excludeId = null) {
  for (const client of room.clients.values()) {
    if (client.id !== excludeId) client.sendJSON(msg);
  }
}

function leaveCurrentRoom(client) {
  if (!client.roomCode) return;
  const room = rooms.get(client.roomCode);
  client.roomCode = null;
  if (!room) return;

  room.clients.delete(client.id);
  broadcastRoom(room, { t: 'bye', id: client.id });

  if (room.clients.size === 0) {
    rooms.delete(room.code);
    return;
  }

  // Seamless host migration if host left
  if (room.hostId === client.id) {
    const nextHost = room.clients.values().next().value;
    room.hostId = nextHost.id;
    nextHost.sendJSON({ t: 'ws_host_promoted', code: room.code });
    broadcastRoom(room, { t: 'roster', peers: roomRoster(room), pvp: room.pvp });
  }
}

function handleWSClient(client) {
  client.sendJSON({ t: 'ws_welcome', id: client.id });

  client.on('message', msg => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.t === 'ws_ping') {
      client.sendJSON({ t: 'ws_pong', ts: msg.ts });
      return;
    }

    if (msg.t === 'ws_create') {
      leaveCurrentRoom(client);
      const code = genRoomCode();
      client.name = String(msg.n || 'Hunter').slice(0, 14);
      client.dev = !!msg.dev;
      const room = {
        code,
        hostId: client.id,
        pvp: !!msg.pvp,
        clients: new Map([[client.id, client]]),
        createdAt: Date.now()
      };
      rooms.set(code, room);
      client.roomCode = code;
      client.sendJSON({
        t: 'ws_joined',
        code,
        id: client.id,
        host: true,
        pvp: room.pvp,
        peers: roomRoster(room)
      });
      return;
    }

    if (msg.t === 'ws_join') {
      leaveCurrentRoom(client);
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        client.sendJSON({ t: 'ws_error', message: `Room ${code || '????'} tidak ditemukan atau sudah tutup.` });
        return;
      }
      if (room.clients.size >= 16) {
        client.sendJSON({ t: 'ws_error', message: `Room ${code} sudah penuh (maks 16 pemain).` });
        return;
      }
      client.name = String(msg.n || 'Hunter').slice(0, 14);
      client.dev = !!msg.dev;
      client.roomCode = code;
      room.clients.set(client.id, client);

      client.sendJSON({
        t: 'ws_joined',
        code,
        id: client.id,
        host: false,
        pvp: room.pvp,
        peers: roomRoster(room)
      });
      broadcastRoom(room, { t: 'hello', id: client.id, n: client.name, dev: client.dev }, client.id);
      return;
    }

    if (msg.t === 'ws_leave') {
      leaveCurrentRoom(client);
      return;
    }

    // In-room relay messages
    if (!client.roomCode) return;
    const room = rooms.get(client.roomCode);
    if (!room) return;

    if (msg.t === 'room_cfg' && client.id === room.hostId) {
      room.pvp = !!msg.pvp;
      broadcastRoom(room, { t: 'room_cfg', pvp: room.pvp });
      return;
    }

    if (msg.t === 'p') {
      msg.id = client.id;
      if (msg.n) client.name = String(msg.n).slice(0, 14);
      client.dev = !!msg.dev;
    } else if (msg.t === 'hello') {
      // Sinkronkan nama/dev server-side dari paket hello, lalu relay apa adanya.
      if (msg.n) client.name = String(msg.n).slice(0, 14);
      client.dev = !!msg.dev;
      msg.id = client.id;
      msg.n = client.name;
      msg.dev = client.dev;
    } else if (msg.t === 'c') {
      // FIX v13 (CHAT): sanitasi server-side — timpa nama dengan nama resmi
      // (anti-spoof), potong pesan maks 120 karakter, abaikan pesan kosong.
      // Sebelumnya pesan diteruskan mentah, jadi nama bisa dipalsukan dan
      // pesan raksasa bisa membanjiri room.
      const text = String(msg.m || '').trim().slice(0, 120);
      if (!text) return;
      msg.n = client.name;
      msg.m = text;
    } else if (msg.t === 'bye') {
      leaveCurrentRoom(client);
      return;
    } else if (msg.t === 'pvp_hit') {
      if (!room.pvp) return;
      const target = room.clients.get(msg.targetId);
      if (target) {
        msg.fromId = client.id;
        msg.fromName = client.name;
        target.sendJSON(msg);
      }
      return;
    }

    broadcastRoom(room, msg, client.id);
  });

  client.on('close', () => {
    leaveCurrentRoom(client);
  });
}

// Keepalive sweep every 20s
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    for (const client of room.clients.values()) {
      if (now - client.lastSeen > 60000) {
        client.close();
      } else {
        client.ping();
      }
    }
  }
}, 20000);

// ============================================================================
// HTTP SERVER + WEBSOCKET UPGRADE
// ============================================================================
const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/api/health') {
    let totalPlayers = 0;
    for (const r of rooms.values()) totalPlayers += r.clients.size;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify({
      ok: true,
      service: 'core-hunter-mp',
      rooms: rooms.size,
      players: totalPlayers
    }));
    return;
  }

  if (urlPath === '/' || urlPath === '/index.html' || urlPath === '/Core_Hunter_v13.html' || urlPath === '/Core_Hunter_v12.html') {
    fs.readFile(GAME_FILE, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Gagal memuat Core_Hunter_v13.html: ' + err.message);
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

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.on('upgrade', (req, socket) => {
  const urlPath = (req.url || '').split('?')[0];
  if (urlPath !== '/ws') {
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
  const client = new WSClient(socket);
  handleWSClient(client);
});

server.listen(PORT, HOST, () => {
  console.log(`Core Hunter Server running at http://${HOST}:${PORT}`);
  console.log(`WebSocket Multiplayer Relay ready at ws://${HOST}:${PORT}/ws`);
});
