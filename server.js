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
