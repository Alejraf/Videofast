import express from 'express';
import http from 'http';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { AccessToken, RoomServiceClient, IngressClient, IngressInput } from 'livekit-server-sdk';
import { PostgresRepository, sanitizeId } from './postgresRepository.js';
import { RoomStore, sanitizeText } from './roomStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const VERSION = '2.0.0';
const PORT = process.env.PORT || 3000;

// ---------- Configuracion ----------
const LIVEKIT_URL = (process.env.LIVEKIT_URL || '').trim();
const LIVEKIT_API_KEY = (process.env.LIVEKIT_API_KEY || '').trim();
const LIVEKIT_API_SECRET = (process.env.LIVEKIT_API_SECRET || '').trim();
const sfuEnabled = Boolean(LIVEKIT_URL && LIVEKIT_API_KEY && LIVEKIT_API_SECRET);
const ALLOW_TEST_COINS = process.env.ALLOW_TEST_COINS === 'true';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const MAX_VIEWERS_PER_ROOM = Number(process.env.MAX_VIEWERS_PER_ROOM) || 5000;

let SESSION_SECRET = (process.env.SESSION_SECRET || '').trim();
if (!SESSION_SECRET) {
  SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('AVISO: define SESSION_SECRET en Render; sin ella las identidades se invalidan en cada reinicio.');
}

const roomService = sfuEnabled
  ? new RoomServiceClient(LIVEKIT_URL.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:'), LIVEKIT_API_KEY, LIVEKIT_API_SECRET)
  : null;

const ingressClient = sfuEnabled
  ? new IngressClient(LIVEKIT_URL.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:'), LIVEKIT_API_KEY, LIVEKIT_API_SECRET)
  : null;

const GIFT_CATALOG = Object.freeze([
  { id: 'rose', name: 'Rosa', icon: '\u{1F339}', cost: 10 },
  { id: 'fire', name: 'Fuego', icon: '\u{1F525}', cost: 50 },
  { id: 'crown', name: 'Corona', icon: '\u{1F451}', cost: 150 },
  { id: 'rocket', name: 'Cohete StarVibe', icon: '\u{1F680}', cost: 500 }
]);
const GIFT_MAP = new Map(GIFT_CATALOG.map((g) => [g.id, g]));

// ---------- Identidad firmada ----------
function signUser(userId) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(userId).digest('base64url').slice(0, 32);
}
function verifyUser(userId, token) {
  if (!userId || !token) return false;
  const a = Buffer.from(signUser(userId));
  const b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function newUserId() {
  return `u_${crypto.randomBytes(9).toString('hex')}`;
}

// ---------- Estado ----------
const repo = new PostgresRepository();
const store = new RoomStore(repo, { maxViewers: MAX_VIEWERS_PER_ROOM });

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024, perMessageDeflate: false });

function sendJson(ws, payload) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(payload));
}

// Serializa una sola vez y reenvia a todos los de la sala.
function broadcastToRoom(room, payload) {
  if (!room) return;
  const data = JSON.stringify(payload);
  if (room.hostWs && room.hostWs.readyState === 1) room.hostWs.send(data);
  for (const v of room.viewers.values()) {
    if (v.readyState === 1) v.send(data);
  }
}

async function handleStoreEvents(events) {
  for (const ev of events) {
    if (ev.type === 'room-ended') {
      const data = JSON.stringify({ type: 'room-ended', roomId: ev.roomId });
      ev.viewers.forEach((v) => v.readyState === 1 && v.send(data));
      if (roomService) roomService.deleteRoom(ev.roomId).catch(() => {});
      if (ingressClient) {
        ingressClient.listIngress({ roomName: ev.roomId })
          .then((list) => Promise.all(list.map((i) => ingressClient.deleteIngress(i.ingressId).catch(() => {}))))
          .catch(() => {});
      }
    }
  }
}
store.onEvents = handleStoreEvents;
// El anfitrion sigue "vivo" si su identidad todavia esta publicando en LiveKit (p. ej. captura nativa del juego).
store.hostAliveCheck = async (room) => {
  if (!roomService) return false;
  const list = await roomService.listParticipants(room.roomId);
  return list.some((p) => p.identity === room.hostId);
};

// Tick: agrupa contadores (espectadores, likes, regalos) en un solo mensaje por segundo y sala.
setInterval(() => {
  for (const room of store.rooms.values()) {
    if (!room.statsDirty) continue;
    room.statsDirty = false;
    broadcastToRoom(room, {
      type: 'room-stats',
      viewersCount: room.viewers.size,
      likesCount: room.likesCount,
      giftCoins: room.totalGiftCoins
    });
  }
}, 1000).unref();

// La lista de salas solo se envia a quien esta en el lobby y como maximo cada 3 s.
setInterval(() => {
  if (!store.listDirty) return;
  store.listDirty = false;
  const data = JSON.stringify({ type: 'rooms-list', rooms: store.listPublicRooms() });
  for (const c of wss.clients) {
    if (c.readyState === 1 && c.authed && !c.joinedRoomId && !c.hostingRoomId) c.send(data);
  }
}, 3000).unref();

setInterval(() => store.flushAllMetrics().catch(() => {}), 30000).unref();

// Latido: elimina conexiones muertas (redes moviles) para liberar memoria.
setInterval(() => {
  for (const c of wss.clients) {
    if (c.isAlive === false) {
      c.terminate();
      continue;
    }
    c.isAlive = false;
    try {
      c.ping();
    } catch (_) {}
  }
}, 30000).unref();

// ---------- HTTP ----------
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '16kb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)');
  next();
});

// assetlinks.json generado desde las variables ANDROID_PACKAGE y ANDROID_SHA256 (si existen en Render).
app.get('/.well-known/assetlinks.json', (_req, res, next) => {
  const pkg = (process.env.ANDROID_PACKAGE || '').trim();
  const fps = (process.env.ANDROID_SHA256 || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!pkg || !fps.length) return next();
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: fps }
    }
  ]);
});

app.use(
  '/.well-known',
  express.static(path.join(PUBLIC_DIR, '.well-known'), {
    dotfiles: 'allow',
    setHeaders: (res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
    }
  })
);

// Cliente de LiveKit servido desde tu propio servidor (sin CDN externo).
app.use(
  '/vendor',
  express.static(path.join(__dirname, 'node_modules', 'livekit-client', 'dist'), {
    maxAge: '7d',
    index: false
  })
);

app.use(
  express.static(PUBLIC_DIR, {
    index: false,
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html') || filePath.endsWith('sw.js')) {
        res.setHeader('Cache-Control', 'no-store');
      }
    }
  })
);

app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    version: VERSION,
    dbConnected: repo.enabled,
    sfuEnabled,
    activeRooms: store.activeCount
  });
});

app.get('/api/rooms', (_req, res) => {
  res.status(200).json({ ok: true, rooms: store.listPublicRooms() });
});

// Limitador simple por IP para el endpoint de tokens.
const tokenHits = new Map();
setInterval(() => tokenHits.clear(), 60000).unref();

app.post('/api/livekit/token', async (req, res) => {
  if (!sfuEnabled) return res.status(200).json({ sfuEnabled: false });

  const hits = (tokenHits.get(req.ip) || 0) + 1;
  tokenHits.set(req.ip, hits);
  if (hits > 60) return res.status(429).json({ error: 'Demasiadas solicitudes' });

  const roomId = String(req.body?.roomId || '');
  const userId = sanitizeId(req.body?.userId);
  const displayName = sanitizeText(req.body?.displayName, 24) || 'Usuario';

  if (!roomId || !userId || !verifyUser(userId, req.body?.token)) {
    return res.status(401).json({ error: 'Identidad invalida' });
  }
  const room = store.getRoom(roomId);
  if (!room) return res.status(404).json({ error: 'Sala no activa' });

  const isHost = room.hostId === userId;
  if (!isHost && room.bannedIds.has(userId)) {
    return res.status(403).json({ error: 'Usuario expulsado de esta sala' });
  }

  try {
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
      identity: userId,
      name: displayName,
      ttl: '6h'
    });
    at.addGrant({
      room: roomId,
      roomJoin: true,
      canPublish: isHost,
      canSubscribe: true,
      canPublishData: false
    });
    return res.status(200).json({
      sfuEnabled: true,
      wsUrl: LIVEKIT_URL,
      token: await at.toJwt(),
      role: isHost ? 'host' : 'viewer'
    });
  } catch (err) {
    console.error('Error generando token LiveKit:', err);
    return res.status(500).json({ error: 'No se pudo generar token SFU' });
  }
});

// Ruta RTMP para transmitir juegos desde apps externas (Glip / PRISM Live Studio).
// Limpia entradas viejas de salas cerradas para no exceder el limite del plan de LiveKit.
app.get('/api/rtmp-juego', async (req, res) => {
  if (!ingressClient) return res.status(503).json({ error: 'LiveKit no activo' });
  try {
    const roomId = String(req.query.room || '').trim();
    if (!roomId) return res.status(400).json({ error: 'Falta ?room=ID_DE_SALA' });

    const room = store.getRoom(roomId);
    const identity = room ? room.hostId : `rtmp-${roomId}`;

    const todos = await ingressClient.listIngress({});
    const mismo = todos.find((i) => i.roomName === roomId);
    if (mismo) {
      return res.json({ roomId, url: mismo.url, streamKey: mismo.streamKey });
    }

    for (const viejo of todos) {
      if (!store.getRoom(viejo.roomName)) {
        await ingressClient.deleteIngress(viejo.ingressId).catch(() => {});
      }
    }

    const nuevo = await ingressClient.createIngress(IngressInput.RTMP_INPUT, {
      name: `juego-${roomId}`,
      roomName: roomId,
      participantIdentity: identity,
      participantName: room ? room.hostName : 'Juego en Vivo'
    });

    res.json({ roomId, url: nuevo.url, streamKey: nuevo.streamKey });
  } catch (err) {
    console.error('Error creando RTMP Ingress:', err);
    res.status(500).json({ error: err.message });
  }
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'No encontrado' }));

app.get('*', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// ---------- WebSocket ----------
wss.on('connection', (ws, req) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.length && origin && !ALLOWED_ORIGINS.includes(origin)) {
    ws.close(1008, 'origen no permitido');
    return;
  }

  ws.isAlive = true;
  ws.authed = false;
  ws.clientId = newUserId();
  ws.displayName = `Usuario_${ws.clientId.slice(-4)}`;
  ws.lastChatAt = 0;
  ws.lastGiftAt = 0;
  ws.lastLikeAt = 0;
  ws.winStart = 0;
  ws.winCount = 0;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', async (raw) => {
    ws.isAlive = true;

    // Maximo 30 mensajes por segundo por conexion.
    const now = Date.now();
    if (now - ws.winStart > 1000) {
      ws.winStart = now;
      ws.winCount = 0;
    }
    if (++ws.winCount > 30) return;

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    try {
      await handleMessage(ws, msg, now);
    } catch (err) {
      console.error('Error manejando', msg.type, err);
    }
  });

  ws.on('close', async () => {
    if (ws.hostingRoomId) {
      store.markHostAway(ws); // 20 s de gracia por si es un corte de red
    }
    await handleStoreEvents(await store.removeClientFromRoom(ws));
  });
});

async function handleMessage(ws, msg, now) {
  if (msg.type === 'ping') return sendJson(ws, { type: 'pong' });

  if (msg.type === 'auth-identity') {
    let userId = sanitizeId(msg.userId);
    if (!userId || !verifyUser(userId, msg.token)) userId = newUserId();
    ws.clientId = userId;
    const existing = await repo.getUserById(userId);
    ws.displayName =
      sanitizeText(msg.displayName, 24) || (existing && existing.display_name) || `Usuario_${userId.slice(-4)}`;
    const wallet = await repo.upsertUser({
      userId,
      displayName: ws.displayName,
      role: (existing && existing.role) || 'viewer'
    });
    ws.authed = true;
    sendJson(ws, {
      type: 'identity-ready',
      userId,
      token: signUser(userId),
      displayName: ws.displayName,
      coinsBalance: Number(wallet.coins_balance),
      earnedCoins: Number(wallet.earned_coins),
      sfuEnabled,
      giftCatalog: GIFT_CATALOG,
      testCoins: ALLOW_TEST_COINS
    });
    sendJson(ws, { type: 'rooms-list', rooms: store.listPublicRooms() });
    return;
  }

  if (!ws.authed) return;

  switch (msg.type) {
    case 'get-rooms':
      return sendJson(ws, { type: 'rooms-list', rooms: store.listPublicRooms() });

    case 'topup-test-coins': {
      if (!ALLOW_TEST_COINS) return;
      const u = await repo.topupTestCoins(ws.clientId, 500);
      if (u) {
        sendJson(ws, {
          type: 'wallet-updated',
          coinsBalance: Number(u.coins_balance),
          note: '+500 monedas de prueba'
        });
      }
      return;
    }

    case 'create-room': {
      await handleStoreEvents(await store.removeClientFromRoom(ws));
      const room = await store.createRoom({
        hostWs: ws,
        title: msg.title,
        hostName: msg.hostName,
        streamType: msg.streamType,
        gameName: msg.gameName,
        region: msg.region
      });
      return sendJson(ws, {
        type: 'room-created',
        roomId: room.roomId,
        title: room.title,
        hostName: room.hostName,
        streamType: room.streamType,
        gameName: room.gameName,
        sfuEnabled
      });
    }

    case 'resume-room': {
      const room = store.resumeHost(String(msg.roomId || ''), ws);
      if (!room) return sendJson(ws, { type: 'room-ended', roomId: String(msg.roomId || '') });
      return sendJson(ws, {
        type: 'room-resumed',
        roomId: room.roomId,
        title: room.title,
        streamType: room.streamType,
        viewersCount: room.viewers.size,
        likesCount: room.likesCount,
        giftCoins: room.totalGiftCoins
      });
    }

    case 'join-room': {
      await handleStoreEvents(await store.removeClientFromRoom(ws));
      const roomId = String(msg.roomId || '');
      const r = store.joinRoom(roomId, ws, msg.viewerName);
      if (!r.ok) {
        const type = r.reason === 'banned' ? 'room-banned' : r.reason === 'full' ? 'room-full' : 'room-not-found';
        return sendJson(ws, { type, roomId });
      }
      const { room, viewersCount } = r;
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
      if (viewersCount <= 50) {
        broadcastToRoom(room, { type: 'chat-system', text: `${ws.displayName} se uni\u00F3 al live` });
      }
      return;
    }

    case 'send-gift': {
      const room = store.getRoom(ws.joinedRoomId);
      if (!room || ws === room.hostWs) return;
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
        return sendJson(ws, { type: 'gift-error', reason: tx.reason, coinsBalance: tx.coinsBalance });
      }
      const total = store.addGiftCoins(room, gift.cost);
      sendJson(ws, { type: 'wallet-updated', coinsBalance: tx.senderCoinsBalance });
      sendJson(room.hostWs, { type: 'wallet-updated', earnedCoins: tx.hostEarnedCoins });
      broadcastToRoom(room, {
        type: 'room-gift',
        senderId: ws.clientId,
        senderName: ws.displayName,
        giftId: gift.id,
        giftName: gift.name,
        giftIcon: gift.icon,
        giftCost: gift.cost,
        totalRoomGiftCoins: total
      });
      return;
    }

    case 'chat-message': {
      const room = store.getRoom(ws.hostingRoomId || ws.joinedRoomId);
      if (!room) return;
      if (now - ws.lastChatAt < 800) return;
      ws.lastChatAt = now;
      const text = sanitizeText(msg.text, 140);
      if (!text || !store.allowRoomChat(room)) return;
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

    case 'send-like': {
      const room = store.getRoom(ws.joinedRoomId);
      if (!room || ws === room.hostWs) return;
      if (now - ws.lastLikeAt < 150) return;
      ws.lastLikeAt = now;
      store.incrementLike(room, Math.min(Math.max(Number(msg.count) || 1, 1), 10));
      return; // se difunde agrupado en room-stats
    }

    case 'kick-viewer': {
      const room = store.getRoom(ws.hostingRoomId);
      const targetId = sanitizeId(msg.targetId);
      if (!room || ws !== room.hostWs || !targetId) return;
      const kicked = await store.kickViewer(room, targetId, ws.clientId);
      if (kicked && kicked.targetWs) sendJson(kicked.targetWs, { type: 'room-banned', roomId: room.roomId });
      return;
    }

    case 'report-user': {
      const room = store.getRoom(ws.hostingRoomId || ws.joinedRoomId);
      const reportedUserId = sanitizeId(msg.reportedUserId);
      if (!reportedUserId || reportedUserId === ws.clientId) return;
      await repo.createReport({
        roomId: room ? room.roomId : null,
        reporterUserId: ws.clientId,
        reportedUserId,
        category: sanitizeText(msg.category, 40) || 'conducta',
        notes: sanitizeText(msg.notes, 200) || null
      });
      return sendJson(ws, { type: 'report-received', ok: true });
    }

    case 'leave-room':
    case 'end-room':
      return handleStoreEvents(await store.removeClientFromRoom(ws));

    default:
      return;
  }
}

await repo.init();
await repo.endStaleRooms();

server.listen(PORT, () => {
  console.log(`StarVibe ${VERSION} en puerto ${PORT} (SFU: ${sfuEnabled ? 'LiveKit' : 'DESACTIVADO'})`);
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});
