import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const PORT = process.env.PORT || 3000;

app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

app.use(
  '/.well-known',
  express.static(path.join(__dirname, '.well-known'), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('assetlinks.json')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=300');
      }
    }
  })
);

app.use(
  express.static(__dirname, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      }
    }
  })
);

// rooms: roomId -> { roomId, title, hostWs, hostName, viewers: Map<clientId, ws>, bannedIds: Set<string>, createdAt }
const rooms = new Map();

app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    service: 'starvibe-live',
    mode: 'lives-only',
    version: '1.3.0',
    activeRooms: rooms.size,
    timestamp: new Date().toISOString()
  });
});

app.get('*', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(__dirname, 'index.html'));
});

function sendJson(ws, payload) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastToRoom(room, payload) {
  sendJson(room.hostWs, payload);
  room.viewers.forEach((viewerWs) => sendJson(viewerWs, payload));
}

function getRoomList() {
  return Array.from(rooms.values()).map((r) => ({
    roomId: r.roomId,
    title: r.title,
    hostName: r.hostName,
    viewersCount: r.viewers.size,
    createdAt: r.createdAt
  }));
}

function broadcastRoomList() {
  const list = getRoomList();
  wss.clients.forEach((client) => {
    sendJson(client, { type: 'rooms-list', rooms: list });
  });
}

function sanitizeText(str, maxLen = 140) {
  return String(str || '').replace(/[<>]/g, '').trim().slice(0, maxLen);
}

function cleanupClient(ws) {
  const joinedRoomId = ws.joinedRoomId;
  const hostingRoomId = ws.hostingRoomId;

  if (hostingRoomId && rooms.has(hostingRoomId)) {
    const room = rooms.get(hostingRoomId);
    room.viewers.forEach((viewerWs) => {
      viewerWs.joinedRoomId = null;
      sendJson(viewerWs, { type: 'room-ended', roomId: hostingRoomId });
    });
    rooms.delete(hostingRoomId);
    ws.hostingRoomId = null;
    broadcastRoomList();
  }

  if (joinedRoomId && rooms.has(joinedRoomId)) {
    const room = rooms.get(joinedRoomId);
    room.viewers.delete(ws.clientId);
    if (room.hostWs) {
      sendJson(room.hostWs, {
        type: 'viewer-left',
        viewerId: ws.clientId,
        viewersCount: room.viewers.size
      });
    }
    room.viewers.forEach((v) => {
      sendJson(v, { type: 'viewers-count', viewersCount: room.viewers.size });
    });
    ws.joinedRoomId = null;
    broadcastRoomList();
  }
}

wss.on('connection', (ws) => {
  ws.clientId = `u_${Math.random().toString(36).slice(2, 8)}`;
  ws.displayName = `Usuario_${ws.clientId.slice(-4)}`;
  ws.lastChatAt = 0;

  sendJson(ws, { type: 'welcome', clientId: ws.clientId, displayName: ws.displayName });
  sendJson(ws, { type: 'rooms-list', rooms: getRoomList() });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }

    if (msg.type === 'ping') {
      sendJson(ws, { type: 'pong' });
      return;
    }

    if (msg.type === 'get-rooms') {
      sendJson(ws, { type: 'rooms-list', rooms: getRoomList() });
      return;
    }

    if (msg.type === 'create-room') {
      cleanupClient(ws);
      const roomId = `live_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const title = sanitizeText(msg.title, 60) || 'Live en StarVibe';
      const hostName = sanitizeText(msg.hostName, 24) || ws.displayName;
      ws.displayName = hostName;

      rooms.set(roomId, {
        roomId,
        title,
        hostName,
        hostWs: ws,
        viewers: new Map(),
        bannedIds: new Set(),
        createdAt: Date.now()
      });
      ws.hostingRoomId = roomId;
      sendJson(ws, { type: 'room-created', roomId, title, hostName });
      broadcastRoomList();
      return;
    }

    if (msg.type === 'join-room') {
      const room = rooms.get(msg.roomId);
      if (!room || !room.hostWs || room.hostWs.readyState !== room.hostWs.OPEN) {
        sendJson(ws, { type: 'room-not-found', roomId: msg.roomId });
        return;
      }
      if (room.bannedIds.has(ws.clientId)) {
        sendJson(ws, { type: 'room-banned', roomId: msg.roomId });
        return;
      }
      cleanupClient(ws);
      const viewerName = sanitizeText(msg.viewerName, 24) || ws.displayName;
      ws.displayName = viewerName;
      ws.joinedRoomId = room.roomId;
      room.viewers.set(ws.clientId, ws);

      sendJson(ws, {
        type: 'room-joined',
        roomId: room.roomId,
        title: room.title,
        hostName: room.hostName,
        viewersCount: room.viewers.size
      });

      sendJson(room.hostWs, {
        type: 'viewer-joined',
        viewerId: ws.clientId,
        viewerName,
        viewersCount: room.viewers.size
      });

      broadcastToRoom(room, {
        type: 'chat-system',
        text: `${viewerName} se unió al live`
      });

      room.viewers.forEach((v) => {
        sendJson(v, { type: 'viewers-count', viewersCount: room.viewers.size });
      });
      broadcastRoomList();
      return;
    }

    if (msg.type === 'chat-message') {
      const targetRoomId = ws.hostingRoomId || ws.joinedRoomId;
      const room = targetRoomId ? rooms.get(targetRoomId) : null;
      if (!room) return;

      const now = Date.now();
      if (now - ws.lastChatAt < 700) return; // Anti-spam básico
      ws.lastChatAt = now;

      const text = sanitizeText(msg.text, 140);
      if (!text) return;

      broadcastToRoom(room, {
        type: 'chat-message',
        senderId: ws.clientId,
        senderName: ws.displayName,
        isHost: ws === room.hostWs,
        text,
        ts: now
      });
      return;
    }

    if (msg.type === 'send-like') {
      const targetRoomId = ws.hostingRoomId || ws.joinedRoomId;
      const room = targetRoomId ? rooms.get(targetRoomId) : null;
      if (!room) return;
      broadcastToRoom(room, {
        type: 'room-like',
        senderName: ws.displayName
      });
      return;
    }

    if (msg.type === 'kick-viewer') {
      const room = ws.hostingRoomId ? rooms.get(ws.hostingRoomId) : null;
      if (!room || ws !== room.hostWs || !msg.targetId) return;
      const targetWs = room.viewers.get(msg.targetId);
      room.bannedIds.add(msg.targetId);
      if (targetWs) {
        room.viewers.delete(msg.targetId);
        targetWs.joinedRoomId = null;
        sendJson(targetWs, { type: 'room-banned', roomId: room.roomId });
      }
      broadcastToRoom(room, { type: 'viewers-count', viewersCount: room.viewers.size });
      broadcastRoomList();
      return;
    }

    if (msg.type === 'webrtc-offer') {
      const room = rooms.get(msg.roomId);
      if (room && room.hostWs && msg.viewerId) {
        const viewerWs = room.viewers.get(msg.viewerId);
        if (viewerWs) {
          sendJson(viewerWs, {
            type: 'webrtc-offer',
            roomId: msg.roomId,
            sdp: msg.sdp
          });
        }
      }
      return;
    }

    if (msg.type === 'webrtc-answer') {
      const room = rooms.get(msg.roomId);
      if (room && room.hostWs) {
        sendJson(room.hostWs, {
          type: 'webrtc-answer',
          roomId: msg.roomId,
          viewerId: ws.clientId,
          sdp: msg.sdp
        });
      }
      return;
    }

    if (msg.type === 'ice-candidate') {
      const room = rooms.get(msg.roomId);
      if (!room || !msg.candidate) return;
      if (ws === room.hostWs && msg.viewerId) {
        const viewerWs = room.viewers.get(msg.viewerId);
        if (viewerWs) {
          sendJson(viewerWs, {
            type: 'ice-candidate',
            roomId: msg.roomId,
            candidate: msg.candidate
          });
        }
      } else if (room.hostWs) {
        sendJson(room.hostWs, {
          type: 'ice-candidate',
          roomId: msg.roomId,
          viewerId: ws.clientId,
          candidate: msg.candidate
        });
      }
      return;
    }

    if (msg.type === 'leave-room' || msg.type === 'end-room') {
      cleanupClient(ws);
    }
  });

  ws.on('close', () => cleanupClient(ws));
});

server.listen(PORT, () => {
  console.log(`StarVibe Live Server activo en puerto ${PORT}`);
});
