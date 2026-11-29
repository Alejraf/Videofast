/**
 * StarVibe - Fase 1: Núcleo de Transmisión en Vivo y Máquina de Estados
 * Estados: IDLE -> PREVIEW -> LIVE_HOST / LIVE_VIEWER -> RECONNECTING -> ENDED
 */

export const LIVE_STATES = Object.freeze({
  IDLE: 'IDLE',
  PREVIEW: 'PREVIEW',
  LIVE_HOST: 'LIVE_HOST',
  LIVE_VIEWER: 'LIVE_VIEWER',
  RECONNECTING: 'RECONNECTING',
  ENDED: 'ENDED'
});

export const STREAM_MODES = Object.freeze({
  CAMERA: 'camera',
  GAME: 'game'
});

export class StarVibeLiveManager {
  constructor({ onStateChange, onError, onStatsUpdate } = {}) {
    this.state = LIVE_STATES.IDLE;
    this.streamType = STREAM_MODES.CAMERA; // 'camera' | 'game'
    this.gameName = '';
    this.localStream = null;
    this.facingMode = 'user'; // 'user' | 'environment'
    this.micEnabled = true;
    this.roomId = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 5;

    this.onStateChange = onStateChange || (() => {});
    this.onError = onError || ((err) => console.error('[StarVibe Live]', err));
    this.onStatsUpdate = onStatsUpdate || (() => {});

    this._bindNetworkAndVisibility();
  }

  hasNativeGameBridge() {
    return Boolean(
      typeof window !== 'undefined' &&
      window.StarVibeNative &&
      typeof window.StarVibeNative.startGameLive === 'function'
    );
  }

  setState(newState, payload = {}) {
    if (this.state === newState) return;
    const prev = this.state;
    this.state = newState;
    this.onStateChange({
      prev,
      current: newState,
      streamType: this.streamType,
      gameName: this.gameName,
      ...payload
    });
  }

  async setStreamMode(mode, gameName = '') {
    const nextMode = mode === STREAM_MODES.GAME ? STREAM_MODES.GAME : STREAM_MODES.CAMERA;
    this.streamType = nextMode;
    this.gameName = nextMode === STREAM_MODES.GAME ? String(gameName || '').trim().slice(0, 40) : '';

    if (nextMode === STREAM_MODES.GAME) {
      this._releaseMedia();
      if (this.state === LIVE_STATES.IDLE || this.state === LIVE_STATES.PREVIEW) {
        this.setState(LIVE_STATES.PREVIEW, {
          facingMode: this.facingMode,
          micEnabled: this.micEnabled
        });
      }
      this.onStatsUpdate({ streamType: this.streamType, gameName: this.gameName });
      return null;
    }

    if (this.state === LIVE_STATES.PREVIEW || this.state === LIVE_STATES.LIVE_HOST) {
      return this._startLocalMedia();
    }
    this.onStatsUpdate({ streamType: this.streamType, gameName: this.gameName });
    return this.localStream;
  }

  async enterPreview({ streamType = this.streamType, gameName = this.gameName } = {}) {
    this.streamType = streamType === STREAM_MODES.GAME ? STREAM_MODES.GAME : STREAM_MODES.CAMERA;
    this.gameName = this.streamType === STREAM_MODES.GAME ? String(gameName || '').trim().slice(0, 40) : '';

    try {
      if (this.streamType === STREAM_MODES.CAMERA) {
        await this._startLocalMedia();
      } else {
        this._releaseMedia();
      }
      this.setState(LIVE_STATES.PREVIEW, {
        facingMode: this.facingMode,
        micEnabled: this.micEnabled
      });
      return this.localStream;
    } catch (err) {
      this._releaseMedia();
      this.setState(LIVE_STATES.IDLE);
      this.onError({
        code: 'MEDIA_PERMISSION_DENIED',
        message: 'No se pudo acceder a cámara o micrófono.',
        raw: err
      });
      throw err;
    }
  }

  async _startLocalMedia() {
    this._releaseMedia();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Navegador o WebView sin soporte de getUserMedia');
    }
    this.localStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: this.facingMode },
        width: { ideal: 1280, max: 1920 },
        height: { ideal: 720, max: 1080 },
        frameRate: { ideal: 30, max: 30 }
      },
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
    this.localStream.getAudioTracks().forEach((t) => {
      t.enabled = this.micEnabled;
    });
    this.onStatsUpdate({ streamType: this.streamType, facingMode: this.facingMode });
    return this.localStream;
  }

  async switchCamera() {
    if (this.streamType !== STREAM_MODES.CAMERA) return null;
    if (this.state !== LIVE_STATES.PREVIEW && this.state !== LIVE_STATES.LIVE_HOST) return null;
    this.facingMode = this.facingMode === 'user' ? 'environment' : 'user';
    await this._startLocalMedia();
    this.onStatsUpdate({ facingMode: this.facingMode });
    return this.localStream;
  }

  toggleMic() {
    this.micEnabled = !this.micEnabled;
    if (this.localStream) {
      this.localStream.getAudioTracks().forEach((track) => {
        track.enabled = this.micEnabled;
      });
    }
    if (
      typeof window !== 'undefined' &&
      window.StarVibeNative &&
      typeof window.StarVibeNative.setMicEnabled === 'function'
    ) {
      window.StarVibeNative.setMicEnabled(this.micEnabled);
    }
    this.onStatsUpdate({ micEnabled: this.micEnabled });
    return this.micEnabled;
  }

  async startBroadcast({
    roomId,
    title = 'En vivo en StarVibe',
    streamType = this.streamType,
    gameName = this.gameName,
    livekitUrl = '',
    token = ''
  } = {}) {
    this.streamType = streamType === STREAM_MODES.GAME ? STREAM_MODES.GAME : STREAM_MODES.CAMERA;
    this.gameName = this.streamType === STREAM_MODES.GAME ? String(gameName || '').trim().slice(0, 40) : '';
    this.roomId = roomId || `live_${Date.now()}`;
    this.reconnectAttempts = 0;

    if (this.streamType === STREAM_MODES.GAME) {
      this._releaseMedia();
      if (this.hasNativeGameBridge()) {
        window.StarVibeNative.startGameLive(
          String(this.roomId),
          String(livekitUrl || ''),
          String(token || '')
        );
      } else {
        this.onError({
          code: 'NATIVE_GAME_BRIDGE_MISSING',
          message: 'Usa la app nativa de StarVibe para transmitir la pantalla del juego.'
        });
      }
      this.setState(LIVE_STATES.LIVE_HOST, {
        roomId: this.roomId,
        title,
        streamType: this.streamType,
        gameName: this.gameName
      });
      return { roomId: this.roomId, stream: null, streamType: this.streamType };
    }

    if (!this.localStream) {
      await this.enterPreview({ streamType: STREAM_MODES.CAMERA });
    }
    this.setState(LIVE_STATES.LIVE_HOST, {
      roomId: this.roomId,
      title,
      streamType: this.streamType,
      gameName: ''
    });
    return { roomId: this.roomId, stream: this.localStream, streamType: this.streamType };
  }

  joinAsViewer({ roomId }) {
    this._releaseMedia();
    this.roomId = roomId;
    this.reconnectAttempts = 0;
    this.setState(LIVE_STATES.LIVE_VIEWER, { roomId });
  }

  endSession({ showSummary = true } = {}) {
    clearTimeout(this.reconnectTimer);
    this._releaseMedia();
    if (
      typeof window !== 'undefined' &&
      window.StarVibeNative &&
      typeof window.StarVibeNative.stopGameLive === 'function'
    ) {
      try {
        window.StarVibeNative.stopGameLive();
      } catch (_) {}
    }
    const closedRoomId = this.roomId;
    this.roomId = null;
    this.reconnectAttempts = 0;
    if (showSummary) {
      this.setState(LIVE_STATES.ENDED, { roomId: closedRoomId });
    } else {
      this.setState(LIVE_STATES.IDLE);
    }
  }

  resetToIdle() {
    this.endSession({ showSummary: false });
  }

  _releaseMedia() {
    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (_) {}
      });
      this.localStream = null;
    }
  }

  _bindNetworkAndVisibility() {
    if (typeof window === 'undefined') return;

    window.addEventListener('offline', () => {
      if (this.state === LIVE_STATES.LIVE_HOST || this.state === LIVE_STATES.LIVE_VIEWER) {
        this._handleDisconnect();
      }
    });

    window.addEventListener('online', () => {
      if (this.state === LIVE_STATES.RECONNECTING) {
        this._attemptReconnect();
      }
    });

    window.addEventListener('beforeunload', () => {
      this._releaseMedia();
    });
  }

  _handleDisconnect() {
    const previousRole = this.state;
    this.setState(LIVE_STATES.RECONNECTING, { previousRole, attempt: this.reconnectAttempts + 1 });
    this._scheduleReconnect(previousRole);
  }

  _scheduleReconnect(targetRole) {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this._attemptReconnect(targetRole);
    }, 2500);
  }

  _attemptReconnect(targetRole = LIVE_STATES.LIVE_VIEWER) {
    if (!navigator.onLine) {
      this.reconnectAttempts += 1;
      if (this.reconnectAttempts >= this.maxReconnectAttempts) {
        this.onError({ code: 'RECONNECT_TIMEOUT', message: 'Se perdió la conexión y se cerró la sala.' });
        this.endSession({ showSummary: true });
        return;
      }
      this._scheduleReconnect(targetRole);
      return;
    }
    this.reconnectAttempts = 0;
    this.setState(targetRole, { roomId: this.roomId, recovered: true });
  }
  }
