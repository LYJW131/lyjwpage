/* global window */
import { resolveSocketUrl } from './protocol.js';

const PING_INTERVAL_MS = 5000;
const MAX_BACKOFF_MS = 4000;
const BASE_BACKOFF_MS = 600;
export const OFFLINE_AFTER_FAILURES = 3;

export class LiveSocketTransport {
  constructor(opts = {}) {
    this.epoch = opts.epoch ?? (() => Date.now());
    this.createWebSocket = opts.createWebSocket ?? ((url) => new WebSocket(url));
    this.setTimeoutFn = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = opts.clearTimeoutFn ?? ((id) => clearTimeout(id));
    this.setIntervalFn = opts.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = opts.clearIntervalFn ?? ((id) => clearInterval(id));
    this.onBinary = opts.onBinary ?? (() => {});
    this.onText = opts.onText ?? (() => {});
    this.onStateChange = opts.onStateChange ?? (() => {});
    this.onError = opts.onError ?? (() => {});

    this.state = 'closed';
    this.consecutiveFailures = 0;
    this._ws = null;
    this._detachWs = null;
    this._pingTimer = null;
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._openedAtLeastOnce = false;
    this._resolvedUrl = null;
    this._disposed = false;
  }

  connect(socketUrl) {
    if (this._disposed) return false;
    const baseHref = typeof window !== 'undefined' ? window.location?.href : undefined;
    const resolved = resolveSocketUrl(socketUrl, baseHref);
    if (!resolved) {
      this.state = 'closed';
      this.onError('Invalid live stream URL.');
      return false;
    }
    this._resolvedUrl = resolved;
    this._openSocket();
    return true;
  }

  _clearTimers() {
    if (this._reconnectTimer != null) {
      this.clearTimeoutFn(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._pingTimer != null) {
      this.clearIntervalFn(this._pingTimer);
      this._pingTimer = null;
    }
  }

  _closeCurrentSocket() {
    if (this._detachWs) {
      this._detachWs();
      this._detachWs = null;
    }
    if (this._ws) {
      const old = this._ws;
      this._ws = null;
      try {
        old.close();
      } catch {}
    }
  }

  _openSocket() {
    if (this._disposed || !this._resolvedUrl) return;
    this._clearTimers();
    this._closeCurrentSocket();

    this.state = this._openedAtLeastOnce || this.consecutiveFailures > 0 ? 'reconnecting' : 'connecting';
    this.onStateChange(this.state, this.consecutiveFailures);

    let ws;
    try {
      ws = this.createWebSocket(this._resolvedUrl);
    } catch {
      this.state = 'closed';
      this.onError('Unable to open live stream connection.');
      return;
    }

    ws.binaryType = 'arraybuffer';
    this._ws = ws;

    const sendPing = () => {
      if (this._disposed || this._ws !== ws || ws.readyState !== 1) return;
      try {
        ws.send(JSON.stringify({ type: 'ping', t: this.epoch() }));
      } catch {}
    };

    const onOpen = () => {
      if (this._disposed || this._ws !== ws) return;
      this.state = 'open';
      this._openedAtLeastOnce = true;
      this._reconnectAttempt = 0;
      this.consecutiveFailures = 0;
      sendPing();
      this._pingTimer = this.setIntervalFn(sendPing, PING_INTERVAL_MS);
      this.onStateChange(this.state, 0);
    };

    const onMessage = (ev) => {
      if (this._disposed || this._ws !== ws) return;
      const payload = ev.data;
      if (payload instanceof ArrayBuffer || ArrayBuffer.isView(payload)) {
        this.onBinary(payload);
        return;
      }
      if (typeof Blob !== 'undefined' && payload instanceof Blob) {
        void payload.arrayBuffer().then((buf) => {
          if (!this._disposed && this._ws === ws) this.onBinary(buf);
        });
        return;
      }
      if (typeof payload === 'string') {
        this.onText(payload);
      }
    };

    const onClose = () => {
      if (this._disposed || this._ws !== ws) return;
      if (this._detachWs) {
        this._detachWs();
        this._detachWs = null;
      }
      this._ws = null;
      this._clearTimers();
      this.state = 'reconnecting';
      this.consecutiveFailures++;
      // Transient disconnects stay on the stream's reconnecting/offline status rather than
      // triggering the fatal full-screen React error overlay, so auto-recovery clears cleanly.
      this.onStateChange(this.state, this.consecutiveFailures);
      const delayMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(1.6, this._reconnectAttempt++));
      this._reconnectTimer = this.setTimeoutFn(() => {
        this._reconnectTimer = null;
        this._openSocket();
      }, delayMs);
    };

    ws.addEventListener('open', onOpen);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    this._detachWs = () => {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
    };
  }

  dispose() {
    this._disposed = true;
    this._clearTimers();
    this._closeCurrentSocket();
    this.consecutiveFailures = 0;
    this.state = 'closed';
  }
}
