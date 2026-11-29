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

export class StarVibeLiveManager {
  constructor({ onStateChange, onError, onStatsUpdate } = {}) {
    this.state = LIVE_STATES.IDLE;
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

  setState(newState, payload = {}) {
    if (this.state === newState) return;
    const prev = this.state;
    this.state = newState;
    this.onStateChange({ prev, current: newState, ...payload });
  }

  async enterPreview() {
    try {
      await this._startLocalMedia();
      this.setState(LIVE_STATES.PREVIEW, { facingMode: this.facingMode, micEnabled: this.micEnabled });
      return this.localStream;
    } catch (err) {
      this._releaseMedia();
      this.setState(LIVE_STATES.IDLE);
      this.onError({ code: 'MEDIA_PERMISSION_DENIED', message: 'No se pudo acceder a cámara o micrófono.', raw: err });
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
    return this.localStream;
  }

  async switchCamera() {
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
    this.onStatsUpdate({ micEnabled: this.micEnabled });
    return this.micEnabled;
  }

  async startBroadcast({ roomId, title = 'En vivo en StarVibe' } = {}) {
    if (!this.localStream) {
      await this.enterPreview();
    }
    this.roomId = roomId || `live_${Date.now()}`;
    this.reconnectAttempts = 0;
    this.setState(LIVE_STATES.LIVE_HOST, { roomId: this.roomId, title });
    return { roomId: this.roomId, stream: this.localStream };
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
