import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { AccessToken } from 'livekit-server-sdk';
import { PostgresRepository, sanitizeId } from './postgresRepository.js';
import { RoomStore, sanitizeText } from './roomStore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const PORT = process.env.PORT || 3000;

const LIVEKIT_URL = (process.env.LIVEKIT_URL || '').trim();
const LIVEKIT_API_KEY = (process.env.LIVEKIT_API_KEY || '').trim();
const LIVEKIT_API_SECRET = (process.env.LIVEKIT_API_SECRET || '').trim();
const sfuEnabled = Boolean(LIVEKIT_URL && LIVEKIT_API_KEY && LIVEKIT_API_SECRET);

const GIFT_CATALOG = Object.freeze([
  { id: 'rose', name: 'Rosa', icon: '🌹', cost: 10 },
  { id: 'fire', name: 'Fuego', icon: '🔥', cost: 50 },
  { id: 'crown', name: 'Corona', icon: '👑', cost: 150 },
  { id: 'rocket', name: 'Cohete StarVibe', icon: '🚀', cost: 500 }
]);
const GIFT_MAP = new Map(GIFT_CATALOG.map((g) => [g.id, g]));

const repo = new PostgresRepository();
const store = new RoomStore(repo);

function sendJson(ws, payload) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastToRoom(room, payload) {
  if (!room) return;
  sendJson(room.hostWs, payload);
  room.viewers.forEach((viewerWs) => sendJson(viewerWs, payload));
}

function broadcastRoomList() {
  const list = store.listPublicRooms();
  wss.clients.forEach((client) => {
    sendJson(client, { type: 'rooms-list', rooms: list });
  });
}

async function handleStoreEvents(events) {
  for (const ev of events) {
    if (ev.type === 'room-ended') {
      ev.viewers.forEach((viewerWs) => {
        sendJson(viewerWs, { type: 'room-ended', roomId: ev.roomId });
      });
    } else if (ev.type === 'viewer-left') {
      sendJson(ev.room.hostWs, {
        type: 'viewer-left',
        viewerId: ev.viewerId,
        viewersCount: ev.viewersCount
      });
      ev.room.viewers.forEach((v) => {
        sendJson(v, { type: 'viewers-count', viewersCount: ev.viewersCount });
      });
    } else if (ev.type === 'rooms-changed') {
      broadcastRoomList();
    }
  }
}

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

app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    service: 'starvibe-live',
    mode: 'lives-only',
    version: '1.9.2',
    dbConnected: repo.enabled,
    sfuEnabled,
    giftsEnabled: true,
    activeRooms: store.activeCount,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/rooms', (_req, res) => {
  res.status(200).json({
    ok: true,
    rooms: store.listPublicRooms()
  });
});

app.post('/api/livekit/token', async (req, res) => {
  if (!sfuEnabled) {
    return res.status(200).json({ sfuEnabled: false });
  }

  const roomId = sanitizeId(req.body?.roomId);
  const userId = sanitizeId(req.body?.userId);
  const displayName = sanitizeText(req.body?.displayName, 24) || 'Usuario';

  if (!roomId || !userId) {
    return res.status(400).json({ error: 'roomId y userId requeridos' });
  }

  const room = store.getRoom(roomId);
  if (!room) {
    return res.status(404).json({ error: 'Sala no activa' });
  }

  const isHost = room.hostId === userId;
  if (!isHost) {
    let banned = room.bannedIds.has(userId);
    if (!banned) {
      banned = await repo.isBanned(roomId, userId);
    }
    if (banned) {
      return res.status(403).json({ error: 'Usuario expulsado de esta sala' });
    }
  }

  try {
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
      identity: userId,
      name: displayName,
      ttl: '4h'
    });

    at.addGrant({
      room: roomId,
      roomJoin: true,
      canPublish: isHost,
      canSubscribe: true,
      canPublishData: true,
      roomAdmin: isHost
    });

    const token = await at.toJwt();
    return res.status(200).json({
      sfuEnabled: true,
      wsUrl: LIVEKIT_URL,
      token,
      role: isHost ? 'host' : 'viewer'
    });
  } catch (err) {
    console.error('Error generando token LiveKit:', err);
    return res.status(500).json({ error: 'No se pudo generar token SFU' });
  }
});

app.get('*', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(__dirname, 'index.html'));
});

wss.on('connection', (ws) => {
  const fallbackId = `u_${Math.random().toString(36).slice(2, 10)}`;
  ws.clientId = fallbackId;
  ws.displayName = `Usuario_${fallbackId.slice(-4)}`;
  ws.lastChatAt = 0;
  ws.lastGiftAt = 0;

  sendJson(ws, {
    type: 'welcome',
    clientId: ws.clientId,
    displayName: ws.displayName,
    sfuEnabled,
    giftCatalog: GIFT_CATALOG
  });
  sendJson(ws, { type: 'rooms-list', rooms: store.listPublicRooms() });

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }

    if (msg.type === 'auth-identity') {
      const validId = sanitizeId(msg.userId) || ws.clientId;
      ws.clientId = validId;
      const existing = await repo.getUserById(validId);
      const requestedName = sanitizeText(msg.displayName, 24);
      ws.displayName = requestedName || (existing && existing.display_name) || `Usuario_${validId.slice(-4)}`;
      const wallet = await repo.upsertUser({
        userId: ws.clientId,
        displayName: ws.displayName,
        role: (existing && existing.role) || 'viewer'
      });

      sendJson(ws, {
        type: 'identity-ready',
        userId: ws.clientId,
        displayName: ws.displayName,
        coinsBalance: wallet.coins_balance,
        earnedCoins: wallet.earned_coins,
        sfuEnabled,
        giftCatalog: GIFT_CATALOG
      });
      return;
    }

    if (msg.type === 'topup-test-coins') {
      const updated = await repo.topupTestCoins(ws.clientId, 500);
      if (updated) {
        sendJson(ws, {
          type: 'wallet-updated',
          coinsBalance: updated.coins_balance,
          earnedCoins: updated.earned_coins,
          note: '+500 monedas de prueba acreditadas'
        });
      }
      return;
    }

    if (msg.type === 'ping') {
      sendJson(ws, { type: 'pong' });
      return;
    }

    if (msg.type === 'get-rooms') {
      sendJson(ws, { type: 'rooms-list', rooms: store.listPublicRooms() });
      return;
    }

    if (msg.type === 'create-room') {
      await handleStoreEvents(await store.removeClientFromRoom(ws));
      const room = await store.createRoom({
        hostWs: ws,
        title: msg.title,
        hostName: msg.hostName,
        streamType: msg.streamType,
        gameName: msg.gameName,
        region: msg.region
      });
      sendJson(ws, {
        type: 'room-created',
        roomId: room.roomId,
        title: room.title,
        hostName: room.hostName,
        streamType: room.streamType,
        gameName: room.gameName,
        region: room.region,
        giftCoins: 0,
        sfuEnabled
      });
      broadcastRoomList();
      return;
    }

    if (msg.type === 'join-room') {
      await handleStoreEvents(await store.removeClientFromRoom(ws));
      const res = await store.joinRoom(msg.roomId, ws, msg.viewerName);
      if (!res.ok) {
        sendJson(ws, {
          type: res.reason === 'banned' ? 'room-banned' : 'room-not-found',
          roomId: msg.roomId
        });
        return;
      }

      const { room, viewerName, viewersCount } = res;
      sendJson(ws, {
        type: 'room-joined',
        roomId: room.roomId,
        title: room.title,
        hostName: room.hostName,
        streamType: room.streamType,
        gameName: room.gameName,
        viewersCount,
        likesCount: room.likesCount,
        giftCoins: room.totalGiftCoins,
        sfuEnabled
      });

      sendJson(room.hostWs, {
        type: 'viewer-joined',
        viewerId: ws.clientId,
        viewerName,
        viewersCount,
        sfuEnabled
      });

      broadcastToRoom(room, {
        type: 'chat-system',
        text: `${viewerName} se unió al live`
      });

      room.viewers.forEach((v) => {
        sendJson(v, { type: 'viewers-count', viewersCount });
      });
      broadcastRoomList();
      return;
    }

    if (msg.type === 'send-gift') {
      const room = store.getRoom(ws.joinedRoomId);
      if (!room || ws === room.hostWs) return;

      const now = Date.now();
      if (now - ws.lastGiftAt < 400) return;
      ws.lastGiftAt = now;

      const gift = GIFT_MAP.get(String(msg.giftId || ''));
      if (!gift) return;

      const tx = await repo.sendGiftTransaction({
        roomId: room.roomId,
        senderUserId: ws.clientId,
        recipientUserId: room.hostId,
        gift
      });

      if (!tx.ok) {
        sendJson(ws, {
          type: 'gift-error',
          reason: tx.reason,
          coinsBalance: tx.coinsBalance
        });
        return;
      }

      const totalRoomGiftCoins = store.addGiftCoins(room, gift.cost);

      sendJson(ws, {
        type: 'wallet-updated',
        coinsBalance: tx.senderCoinsBalance
      });

      sendJson(room.hostWs, {
        type: 'wallet-updated',
        earnedCoins: tx.hostEarnedCoins
      });

      broadcastToRoom(room, {
        type: 'room-gift',
        senderId: ws.clientId,
        senderName: ws.displayName,
        giftId: gift.id,
        giftName: gift.name,
        giftIcon: gift.icon,
        giftCost: gift.cost,
        totalRoomGiftCoins
      });
      return;
    }

    if (msg.type === 'chat-message') {
      const room = store.getRoom(ws.hostingRoomId || ws.joinedRoomId);
      if (!room) return;

      const now = Date.now();
      if (now - ws.lastChatAt < 500) return;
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
      const room = store.getRoom(ws.joinedRoomId);
      if (!room || ws === room.hostWs) return;
      const likesCount = store.incrementLike(room);
      broadcastToRoom(room, {
        type: 'room-like',
        senderName: ws.displayName,
        likesCount
      });
      return;
    }

    if (msg.type === 'kick-viewer') {
      const room = store.getRoom(ws.hostingRoomId);
      if (!room || ws !== room.hostWs || !msg.targetId) return;
      const kicked = await store.kickViewer(room, msg.targetId, ws.clientId);
      if (kicked && kicked.targetWs) {
        sendJson(kicked.targetWs, { type: 'room-banned', roomId: room.roomId });
      }
      broadcastToRoom(room, {
        type: 'viewers-count',
        viewersCount: room.viewers.size
      });
      broadcastRoomList();
      return;
    }

    if (msg.type === 'report-user') {
      const room = store.getRoom(ws.hostingRoomId || ws.joinedRoomId);
      const reportedUserId = sanitizeId(msg.reportedUserId);
      const category = sanitizeText(msg.category, 40) || 'conducta';
      const notes = sanitizeText(msg.notes, 200) || null;
      if (reportedUserId && reportedUserId !== ws.clientId) {
        await repo.createReport({
          roomId: room ? room.roomId : null,
          reporterUserId: ws.clientId,
          reportedUserId,
          category,
          notes
        });
        sendJson(ws, { type: 'report-received', ok: true });
      }
      return;
    }

    if (msg.type === 'webrtc-offer') {
      const room = store.getRoom(msg.roomId);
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
      const room = store.getRoom(msg.roomId);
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
      const room = store.getRoom(msg.roomId);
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
      await handleStoreEvents(await store.removeClientFromRoom(ws));
    }
  });

  ws.on('close', async () => {
    await handleStoreEvents(await store.removeClientFromRoom(ws));
  });
});

await repo.init();

server.listen(PORT, () => {
  console.log(`StarVibe Live Server v1.9.2 activo en puerto ${PORT} (SFU: ${sfuEnabled ? 'LiveKit' : 'P2P fallback'})`);
});
    
