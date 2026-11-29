export function sanitizeText(str, maxLen = 140) {
  return String(str || '').replace(/[<>]/g, '').trim().slice(0, maxLen);
}

export class RoomStore {
  constructor() {
    // roomId -> { roomId, title, hostName, hostWs, viewers: Map<clientId, ws>, bannedIds: Set<string>, likesCount, createdAt }
    this.rooms = new Map();
  }

  get activeCount() {
    return this.rooms.size;
  }

  getRoom(roomId) {
    return roomId ? this.rooms.get(roomId) || null : null;
  }

  listPublicRooms() {
    return Array.from(this.rooms.values()).map((r) => ({
      roomId: r.roomId,
      title: r.title,
      hostName: r.hostName,
      viewersCount: r.viewers.size,
      likesCount: r.likesCount,
      createdAt: r.createdAt
    }));
  }

  createRoom({ hostWs, title, hostName }) {
    const roomId = `live_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const cleanTitle = sanitizeText(title, 60) || 'Live en StarVibe';
    const cleanHost = sanitizeText(hostName, 24) || hostWs.displayName;
    hostWs.displayName = cleanHost;

    const room = {
      roomId,
      title: cleanTitle,
      hostName: cleanHost,
      hostWs,
      viewers: new Map(),
      bannedIds: new Set(),
      likesCount: 0,
      createdAt: Date.now()
    };

    this.rooms.set(roomId, room);
    hostWs.hostingRoomId = roomId;
    return room;
  }

  joinRoom(roomId, viewerWs, viewerName) {
    const room = this.getRoom(roomId);
    if (!room || !room.hostWs || room.hostWs.readyState !== room.hostWs.OPEN) {
      return { ok: false, reason: 'not-found' };
    }
    if (room.bannedIds.has(viewerWs.clientId)) {
      return { ok: false, reason: 'banned' };
    }

    const cleanName = sanitizeText(viewerName, 24) || viewerWs.displayName;
    viewerWs.displayName = cleanName;
    viewerWs.joinedRoomId = room.roomId;
    room.viewers.set(viewerWs.clientId, viewerWs);

    return {
      ok: true,
      room,
      viewerName: cleanName,
      viewersCount: room.viewers.size
    };
  }

  kickViewer(room, targetId) {
    if (!room || !targetId) return null;
    room.bannedIds.add(targetId);
    const targetWs = room.viewers.get(targetId) || null;
    if (targetWs) {
      room.viewers.delete(targetId);
      targetWs.joinedRoomId = null;
    }
    return { targetWs, viewersCount: room.viewers.size };
  }

  incrementLike(room) {
    if (!room) return 0;
    room.likesCount += 1;
    return room.likesCount;
  }

  removeClientFromRoom(ws) {
    const events = [];
    const hostingRoomId = ws.hostingRoomId;
    const joinedRoomId = ws.joinedRoomId;

    if (hostingRoomId && this.rooms.has(hostingRoomId)) {
      const room = this.rooms.get(hostingRoomId);
      const affectedViewers = Array.from(room.viewers.values());
      affectedViewers.forEach((v) => {
        v.joinedRoomId = null;
      });
      this.rooms.delete(hostingRoomId);
      ws.hostingRoomId = null;
      events.push({ type: 'room-ended', roomId: hostingRoomId, viewers: affectedViewers });
      events.push({ type: 'rooms-changed' });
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
