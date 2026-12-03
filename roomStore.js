import crypto from 'crypto';

export function sanitizeText(str, maxLen = 140) {
  return String(str || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

const VALID_STREAM_TYPES = new Set(['camera', 'game']);

export class RoomStore {
  constructor(repo = null, { maxViewers = 5000, hostGraceMs = 20000 } = {}) {
    this.repo = repo;
    this.rooms = new Map();
    this.maxViewers = maxViewers;
    this.hostGraceMs = hostGraceMs;
    this.listDirty = false;
    this._listCache = { at: 0, items: [] };
    this.onEvents = null; // la asigna el servidor (para cierres por timeout)
    this.hostAliveCheck = null; // async (room) => boolean: el anfitrion sigue publicando en el SFU
  }

  get activeCount() {
    return this.rooms.size;
  }

  getRoom(roomId) {
    return roomId ? this.rooms.get(roomId) || null : null;
  }

  // Lista ordenada por espectadores, cacheada 2 s para no recalcular con cada peticion.
  listPublicRooms({ limit = 50 } = {}) {
    const now = Date.now();
    if (now - this._listCache.at < 2000) return this._listCache.items.slice(0, limit);
    const items = [];
    for (const r of this.rooms.values()) {
      items.push({
        roomId: r.roomId,
        title: r.title,
        hostName: r.hostName,
        streamType: r.streamType,
        gameName: r.gameName,
        region: r.region,
        viewersCount: r.viewers.size,
        likesCount: r.likesCount,
        giftCoins: r.totalGiftCoins,
        createdAt: r.createdAt
      });
    }
    items.sort((a, b) => b.viewersCount - a.viewersCount || b.createdAt - a.createdAt);
    this._listCache = { at: now, items };
    return items.slice(0, limit);
  }

  async createRoom({ hostWs, title, hostName, streamType = 'camera', gameName = '', region = 'global' }) {
    const roomId = `live_${crypto.randomBytes(8).toString('hex')}`;
    const cleanType = VALID_STREAM_TYPES.has(streamType) ? streamType : 'camera';
    const room = {
      roomId,
      title: sanitizeText(title, 60) || 'Live en StarVibe',
      hostId: hostWs.clientId,
      hostName: sanitizeText(hostName, 24) || hostWs.displayName,
      hostWs,
      streamType: cleanType,
      gameName: cleanType === 'game' ? sanitizeText(gameName, 40) : '',
      region: sanitizeText(region, 20) || 'global',
      viewers: new Map(),
      bannedIds: new Set(),
      likesCount: 0,
      totalGiftCoins: 0,
      peakViewers: 0,
      createdAt: Date.now(),
      statsDirty: false,
      graceTimer: null,
      chatWindowAt: 0,
      chatWindowCount: 0
    };
    hostWs.displayName = room.hostName;
    hostWs.hostingRoomId = roomId;
    this.rooms.set(roomId, room);
    this.listDirty = true;

    if (this.repo) {
      await this.repo.upsertUser({ userId: hostWs.clientId, displayName: room.hostName, role: 'host' });
      await this.repo.createRoomRecord({
        roomId,
        hostUserId: hostWs.clientId,
        title: room.title,
        streamType: room.streamType,
        gameName: room.gameName,
        region: room.region
      });
    }
    return room;
  }

  joinRoom(roomId, viewerWs, viewerName) {
    const room = this.getRoom(roomId);
    if (!room) return { ok: false, reason: 'not-found' };
    if (room.hostId === viewerWs.clientId) return { ok: false, reason: 'is-host' };
    if (room.bannedIds.has(viewerWs.clientId)) return { ok: false, reason: 'banned' };
    if (!room.viewers.has(viewerWs.clientId) && room.viewers.size >= this.maxViewers) {
      return { ok: false, reason: 'full' };
    }
    viewerWs.displayName = sanitizeText(viewerName, 24) || viewerWs.displayName;
    viewerWs.joinedRoomId = room.roomId;
    room.viewers.set(viewerWs.clientId, viewerWs);
    if (room.viewers.size > room.peakViewers) room.peakViewers = room.viewers.size;
    room.statsDirty = true;
    this.listDirty = true;
    return { ok: true, room, viewersCount: room.viewers.size };
  }

  async kickViewer(room, targetId, bannedByUserId) {
    if (!room || !targetId || targetId === room.hostId) return null;
    room.bannedIds.add(targetId);
    const targetWs = room.viewers.get(targetId) || null;
    if (targetWs) {
      room.viewers.delete(targetId);
      targetWs.joinedRoomId = null;
    }
    room.statsDirty = true;
    this.listDirty = true;
    if (this.repo) {
      await this.repo.recordBan({ roomId: room.roomId, targetUserId: targetId, bannedByUserId });
    }
    return { targetWs };
  }

  incrementLike(room, n = 1) {
    room.likesCount += n;
    room.statsDirty = true;
    return room.likesCount;
  }

  addGiftCoins(room, amount) {
    room.totalGiftCoins += Number(amount) || 0;
    room.statsDirty = true;
    return room.totalGiftCoins;
  }

  // Maximo de mensajes de chat por segundo en toda la sala (anti-inundacion en salas grandes).
  allowRoomChat(room) {
    const now = Date.now();
    if (now - room.chatWindowAt >= 1000) {
      room.chatWindowAt = now;
      room.chatWindowCount = 0;
    }
    const cap = room.viewers.size > 500 ? 15 : 40;
    room.chatWindowCount += 1;
    return room.chatWindowCount <= cap;
  }

  async flushAllMetrics() {
    if (!this.repo) return;
    for (const room of this.rooms.values()) {
      await this.repo.syncRoomMetrics({
        roomId: room.roomId,
        peakViewers: room.peakViewers,
        totalLikes: room.likesCount,
        totalGiftCoins: room.totalGiftCoins
      });
    }
  }

  async _endRoom(room) {
    if (room.graceTimer) clearTimeout(room.graceTimer);
    const viewers = Array.from(room.viewers.values());
    viewers.forEach((v) => {
      v.joinedRoomId = null;
    });
    this.rooms.delete(room.roomId);
    this.listDirty = true;
    if (room.hostWs) room.hostWs.hostingRoomId = null;
    if (this.repo) {
      await this.repo.endRoomRecord({
        roomId: room.roomId,
        peakViewers: room.peakViewers,
        totalLikes: room.likesCount,
        totalGiftCoins: room.totalGiftCoins
      });
    }
    return { type: 'room-ended', roomId: room.roomId, viewers };
  }

  // Si el anfitrion pierde la conexion del WebSocket (p. ej. la app pasa a segundo plano al abrir el juego),
  // se espera un tiempo y, si sigue publicando video en el SFU, la sala se mantiene viva.
  markHostAway(ws) {
    const room = this.getRoom(ws.hostingRoomId);
    if (!room) return;
    room.hostWs = null;
    ws.hostingRoomId = null;
    room.awaySince = Date.now();
    const grace = room.streamType === 'game' ? Math.max(this.hostGraceMs, 60000) : this.hostGraceMs;
    const tick = async () => {
      const current = this.getRoom(room.roomId);
      if (!current || current.hostWs) return;
      let alive = false;
      if (this.hostAliveCheck && Date.now() - current.awaySince < 6 * 3600 * 1000) {
        try { alive = await this.hostAliveCheck(current); } catch (_) { alive = false; }
      }
      if (current.hostWs) return; // el anfitrion volvio mientras se consultaba
      if (alive) {
        current.graceTimer = setTimeout(tick, 15000);
        return;
      }
      const ev = await this._endRoom(current);
      if (this.onEvents) this.onEvents([ev]);
    };
    room.graceTimer = setTimeout(tick, grace);
  }

  resumeHost(roomId, ws) {
    const room = this.getRoom(roomId);
    if (!room || room.hostId !== ws.clientId || room.hostWs) return null;
    if (room.graceTimer) clearTimeout(room.graceTimer);
    room.graceTimer = null;
    room.hostWs = ws;
    ws.hostingRoomId = room.roomId;
    room.statsDirty = true;
    return room;
  }

  async removeClientFromRoom(ws) {
    const events = [];
    const hosting = this.getRoom(ws.hostingRoomId);
    if (hosting) events.push(await this._endRoom(hosting));

    const joined = this.getRoom(ws.joinedRoomId);
    if (joined) {
      if (joined.viewers.get(ws.clientId) === ws) joined.viewers.delete(ws.clientId);
      joined.statsDirty = true;
      this.listDirty = true;
    }
    ws.joinedRoomId = null;
    return events;
  }
}
