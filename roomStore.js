export function sanitizeText(str, maxLen = 140) {
  return String(str || '').replace(/[<>]/g, '').trim().slice(0, maxLen);
}

export class RoomStore {
  constructor(repo = null, onAsyncEvents = null) {
    this.repo = repo;
    this.onAsyncEvents = onAsyncEvents;
    this.rooms = new Map();
  }

  get activeCount() {
    return this.rooms.size;
  }

  getRoom(roomId) {
    return roomId ? this.rooms.get(roomId) || null : null;
  }

  findActiveRtmpRoomByHost(hostUserId) {
    if (!hostUserId) return null;
    for (const room of this.rooms.values()) {
      if (room.hostId === hostUserId && room.streamMode === 'rtmp') {
        return room;
      }
    }
    return null;
  }

  listPublicRooms() {
    return Array.from(this.rooms.values()).map((r) => ({
      roomId: r.roomId,
      title: r.title,
      hostName: r.hostName,
      streamMode: r.streamMode || 'camera',
      viewersCount: r.viewers.size,
      likesCount: r.likesCount,
      giftCoins: r.totalGiftCoins,
      createdAt: r.createdAt
    }));
  }

  async createRoom({ hostWs, title, hostName, streamMode = 'camera' }) {
    const roomId = `live_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const cleanTitle = sanitizeText(title, 60) || 'Live en StarVibe';
    const cleanHost = sanitizeText(hostName, 24) || hostWs.displayName;
    hostWs.displayName = cleanHost;

    const room = {
      roomId,
      title: cleanTitle,
      hostId: hostWs.clientId,
      hostName: cleanHost,
      hostWs,
      streamMode: streamMode === 'rtmp' ? 'rtmp' : 'camera',
      ingressId: null,
      rtmpUrl: null,
      streamKey: null,
      graceTimer: null,
      viewers: new Map(),
      bannedIds: new Set(),
      likesCount: 0,
      totalGiftCoins: 0,
      peakViewers: 0,
      createdAt: Date.now()
    };

    this.rooms.set(roomId, room);
    hostWs.hostingRoomId = roomId;

    if (this.repo) {
      await this.repo.upsertUser({
        userId: hostWs.clientId,
        displayName: cleanHost,
        role: 'host'
      });
      await this.repo.createRoomRecord({
        roomId,
        hostUserId: hostWs.clientId,
        title: cleanTitle
      });
    }

    return room;
  }

  reclaimHostRoom(roomId, hostWs) {
    const room = this.getRoom(roomId) || this.findActiveRtmpRoomByHost(hostWs.clientId);
    if (!room || room.hostId !== hostWs.clientId) return null;
    if (room.graceTimer) {
      clearTimeout(room.graceTimer);
      room.graceTimer = null;
    }
    room.hostWs = hostWs;
    hostWs.hostingRoomId = room.roomId;
    return room;
  }

  async joinRoom(roomId, viewerWs, viewerName) {
    const room = this.getRoom(roomId);
    const hostAvailable =
      room &&
      ((room.hostWs && room.hostWs.readyState === room.hostWs.OPEN) ||
        (room.streamMode === 'rtmp' && Boolean(room.graceTimer)));

    if (!hostAvailable) {
      return { ok: false, reason: 'not-found' };
    }

    let banned = room.bannedIds.has(viewerWs.clientId);
    if (!banned && this.repo) {
      banned = await this.repo.isBanned(room.roomId, viewerWs.clientId);
      if (banned) room.bannedIds.add(viewerWs.clientId);
    }
    if (banned) {
      return { ok: false, reason: 'banned' };
    }

    const cleanName = sanitizeText(viewerName, 24) || viewerWs.displayName;
    viewerWs.displayName = cleanName;
    viewerWs.joinedRoomId = room.roomId;
    room.viewers.set(viewerWs.clientId, viewerWs);
    if (room.viewers.size > room.peakViewers) {
      room.peakViewers = room.viewers.size;
    }

    if (this.repo) {
      await this.repo.upsertUser({
        userId: viewerWs.clientId,
        displayName: cleanName,
        role: 'viewer'
      });
      await this.repo.syncRoomMetrics({
        roomId: room.roomId,
        peakViewers: room.peakViewers,
        totalLikes: room.likesCount
      });
    }

    return {
      ok: true,
      room,
      viewerName: cleanName,
      viewersCount: room.viewers.size
    };
  }

  async kickViewer(room, targetId, bannedByUserId) {
    if (!room || !targetId) return null;
    room.bannedIds.add(targetId);
    const targetWs = room.viewers.get(targetId) || null;
    if (targetWs) {
      room.viewers.delete(targetId);
      targetWs.joinedRoomId = null;
    }
    if (this.repo) {
      await this.repo.recordBan({
        roomId: room.roomId,
        targetUserId: targetId,
        bannedByUserId,
        reason: 'Expulsado por el anfitrion'
      });
    }
    return { targetWs, viewersCount: room.viewers.size };
  }

  incrementLike(room) {
    if (!room) return 0;
    room.likesCount += 1;
    return room.likesCount;
  }

  addGiftCoins(room, amount) {
    if (!room) return 0;
    room.totalGiftCoins += Number(amount) || 0;
    return room.totalGiftCoins;
  }

  async _finalizeRoomClose(hostingRoomId) {
    if (!this.rooms.has(hostingRoomId)) return [];
    const room = this.rooms.get(hostingRoomId);
    if (room.graceTimer) {
      clearTimeout(room.graceTimer);
      room.graceTimer = null;
    }
    const affectedViewers = Array.from(room.viewers.values());
    affectedViewers.forEach((v) => {
      v.joinedRoomId = null;
    });
    this.rooms.delete(hostingRoomId);

    if (this.repo) {
      await this.repo.endRoomRecord({
        roomId: hostingRoomId,
        peakViewers: room.peakViewers,
        totalLikes: room.likesCount,
        totalGiftCoins: room.totalGiftCoins
      });
    }

    return [
      {
        type: 'room-ended',
        roomId: hostingRoomId,
        ingressId: room.ingressId || null,
        viewers: affectedViewers
      },
      { type: 'rooms-changed' }
    ];
  }

  async removeClientFromRoom(ws, { explicitEnd = false } = {}) {
    const events = [];
    const hostingRoomId = ws.hostingRoomId;
    const joinedRoomId = ws.joinedRoomId;

    if (hostingRoomId && this.rooms.has(hostingRoomId)) {
      const room = this.rooms.get(hostingRoomId);
      ws.hostingRoomId = null;

      // En modo juego RTMP, si no se presionó Finalizar explícitamente, dar 15 min de gracia
      // para que el anfitrión copie URL/Key en PRISM y abra su juego sin perder la sala.
      if (room.streamMode === 'rtmp' && !explicitEnd) {
        room.hostWs = null;
        if (room.graceTimer) clearTimeout(room.graceTimer);
        room.graceTimer = setTimeout(async () => {
          const delayedEvents = await this._finalizeRoomClose(hostingRoomId);
          if (this.onAsyncEvents && delayedEvents.length > 0) {
            await this.onAsyncEvents(delayedEvents);
          }
        }, 15 * 60 * 1000);
      } else {
        const closedEvents = await this._finalizeRoomClose(hostingRoomId);
        events.push(...closedEvents);
      }
    }

    if (joinedRoomId && this.rooms.has(joinedRoomId)) {
      const room = this.rooms.get(joinedRoomId);
      room.viewers.delete(ws.clientId);
      ws.joinedRoomId = null;
      events.push({
        type: 'viewer-left',
        room,
        viewerId: ws.clientId,
        viewersCount: room.viewers.size
      });
      events.push({ type: 'rooms-changed' });
    }

    return events;
  }
}
