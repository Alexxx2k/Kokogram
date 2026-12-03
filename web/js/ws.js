/**
 * Kokogram WebSocket Client (HLD §4.4)
 *
 * Provides:
 *  - Connection to ws(s)://{location.host}/api/v1/ws?token=<token>
 *  - 25s heartbeat (`ping` -> `pong`)
 *  - Event subscription (`on(eventType, handler) -> unsubscribe`)
 *  - Presence subscriptions (`subscribeStatus`, `unsubscribeStatus`) with auto-resubscribe on reconnect
 *  - Exponential backoff reconnection on unexpected disconnects
 *  - Immediate reconnect stop + session cleanup via `notifyUnauthorized` on close code 4401
 *  - Silent no-op when `isMockEnabled() === true`
 */

import { isMockEnabled, notifyUnauthorized } from './api.js';

export const WS_CLOSE_UNAUTHORIZED = 4401;
export const HEARTBEAT_INTERVAL_MS = 25_000;
export const PONG_TIMEOUT_MS = 75_000;
export const BASE_RECONNECT_DELAY_MS = 1_000;
export const MAX_RECONNECT_DELAY_MS = 30_000;
export const STABLE_CONNECTION_MS = 4_000;

export const WS_EVENT_TYPES = Object.freeze([
  'status_snapshot',
  'status_changed',
  'message_created',
  'message_edited',
  'message_deleted',
  'message_read',
  'chat_created',
  'chat_updated',
  'chat_deleted',
  'chat_member_added',
  'chat_member_removed',
  'chat_role_changed',
  'pong',
  'error',
]);

const WS_READY_STATE_CONNECTING = 0;
const WS_READY_STATE_OPEN = 1;

function normalizeUserIds(userIds) {
  if (!Array.isArray(userIds)) return [];
  const seen = new Set();
  const result = [];
  for (const id of userIds) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function buildDefaultWsUrl(token) {
  const loc = typeof globalThis !== 'undefined' ? globalThis.location : undefined;
  const protocol = loc?.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = loc?.host || 'localhost';
  return `${protocol}//${host}/api/v1/ws?token=${encodeURIComponent(token)}`;
}

export class WsClient {
  /**
   * @param {object} [options]
   * @param {typeof WebSocket} [options.WebSocketImpl]
   * @param {function(): boolean} [options.isMockEnabledFn]
   * @param {function(): void} [options.onUnauthorized]
   * @param {function(string): string} [options.buildUrl]
   * @param {number} [options.heartbeatIntervalMs]
   * @param {number} [options.pongTimeoutMs]
   * @param {number} [options.baseReconnectDelayMs]
   * @param {number} [options.maxReconnectDelayMs]
   * @param {number} [options.stableConnectionMs]
   */
  constructor(options = {}) {
    this._WebSocketImpl = options.WebSocketImpl || null;
    this._isMockEnabledFn = options.isMockEnabledFn || isMockEnabled;
    this._onUnauthorized = options.onUnauthorized || notifyUnauthorized;
    this._buildUrl = options.buildUrl || buildDefaultWsUrl;
    this._heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this._pongTimeoutMs = options.pongTimeoutMs ?? this._heartbeatIntervalMs * 3;
    this._baseReconnectDelayMs = options.baseReconnectDelayMs ?? BASE_RECONNECT_DELAY_MS;
    this._maxReconnectDelayMs = options.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS;
    this._stableConnectionMs = options.stableConnectionMs ?? STABLE_CONNECTION_MS;

    this._ws = null;
    this._token = null;
    this._manualDisconnect = false;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._heartbeatTimer = null;
    this._stableTimer = null;
    this._lastPongAt = null;

    this._subscribedUserIds = new Set();
    this._listeners = new Map();
  }

  /**
   * Returns true if the underlying WebSocket is currently open.
   * @returns {boolean}
   */
  isConnected() {
    return Boolean(this._ws && this._ws.readyState === WS_READY_STATE_OPEN);
  }

  /**
   * Opens a WebSocket connection using the given session token.
   * No-op in mock mode or if token is missing.
   * @param {string|null|undefined} token
   */
  connect(token) {
    if (this._isMockEnabledFn()) {
      return;
    }

    const cleanToken = typeof token === 'string' ? token.trim() : '';
    if (!cleanToken) {
      return;
    }

    if (
      this._ws &&
      (this._ws.readyState === WS_READY_STATE_CONNECTING || this._ws.readyState === WS_READY_STATE_OPEN) &&
      this._token === cleanToken
    ) {
      return;
    }

    this._clearReconnectTimer();
    this._closeActiveSocket();
    this._token = cleanToken;
    this._manualDisconnect = false;
    this._reconnectAttempts = 0;

    this._openSocket();
  }

  /**
   * Intentionally closes the WebSocket connection, cancels reconnects,
   * and clears active status subscriptions.
   */
  disconnect() {
    this._manualDisconnect = true;
    this._token = null;
    this._reconnectAttempts = 0;
    this._lastPongAt = null;
    this._subscribedUserIds.clear();
    this._clearReconnectTimer();
    this._clearStableTimer();
    this._stopHeartbeat();
    this._closeActiveSocket();
  }

  /**
   * Subscribes to online status updates for the given user IDs.
   * Subscriptions are retained and automatically re-sent after reconnects.
   * @param {string[]} userIds
   */
  subscribeStatus(userIds) {
    const ids = normalizeUserIds(userIds);
    if (ids.length === 0) return;

    for (const id of ids) {
      this._subscribedUserIds.add(id);
    }

    if (this.isConnected()) {
      this._send({
        type: 'subscribe_status',
        payload: { user_ids: ids },
      });
    }
  }

  /**
   * Unsubscribes from online status updates for the given user IDs.
   * @param {string[]} userIds
   */
  unsubscribeStatus(userIds) {
    const ids = normalizeUserIds(userIds);
    if (ids.length === 0) return;

    for (const id of ids) {
      this._subscribedUserIds.delete(id);
    }

    if (this.isConnected()) {
      this._send({
        type: 'unsubscribe_status',
        payload: { user_ids: ids },
      });
    }
  }

  /**
   * Registers an event listener for a server WebSocket event type.
   * @param {string} eventType
   * @param {function(payload: object, rawMessage: object): void} handler
   * @returns {function(): void} Unsubscribe function
   */
  on(eventType, handler) {
    if (typeof eventType !== 'string' || !eventType || typeof handler !== 'function') {
      return () => {};
    }

    let handlers = this._listeners.get(eventType);
    if (!handlers) {
      handlers = new Set();
      this._listeners.set(eventType, handlers);
    }
    handlers.add(handler);

    return () => {
      const current = this._listeners.get(eventType);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this._listeners.delete(eventType);
      }
    };
  }

  _getWebSocketCtor() {
    if (this._WebSocketImpl) return this._WebSocketImpl;
    return typeof globalThis !== 'undefined' ? globalThis.WebSocket : undefined;
  }

  _openSocket() {
    if (this._isMockEnabledFn() || this._manualDisconnect || !this._token) {
      return;
    }

    const WsCtor = this._getWebSocketCtor();
    if (typeof WsCtor !== 'function') {
      return;
    }

    let socket;
    try {
      const url = this._buildUrl(this._token);
      socket = new WsCtor(url);
    } catch (err) {
      this._ws = null;
      console.warn('[WS] Failed to create WebSocket:', err);
      if (err?.name !== 'SecurityError' && err?.name !== 'SyntaxError') {
        this._scheduleReconnect();
      }
      return;
    }

    this._ws = socket;

    socket.onopen = () => {
      if (this._ws !== socket) return;
      this._lastPongAt = Date.now();
      this._startStableTimer(socket);
      this._startHeartbeat();

      if (this._subscribedUserIds.size > 0) {
        this._send({
          type: 'subscribe_status',
          payload: { user_ids: [...this._subscribedUserIds] },
        });
      }
    };

    socket.onmessage = (event) => {
      if (this._ws !== socket) return;
      this._handleRawMessage(event?.data);
    };

    socket.onerror = () => {
      // Browser WebSocket always follows an error with `onclose`,
      // which handles reconnection without noisy console errors.
    };

    socket.onclose = (event) => {
      if (this._ws !== socket) return;
      this._ws = null;
      this._lastPongAt = null;
      this._clearStableTimer();
      this._stopHeartbeat();

      if (this._manualDisconnect) {
        return;
      }

      if (event?.code === WS_CLOSE_UNAUTHORIZED) {
        this._token = null;
        this._reconnectAttempts = 0;
        this._subscribedUserIds.clear();
        this._clearReconnectTimer();
        if (typeof this._onUnauthorized === 'function') {
          this._onUnauthorized();
        }
        return;
      }

      this._scheduleReconnect();
    };
  }

  _closeActiveSocket() {
    this._clearStableTimer();
    this._lastPongAt = null;
    const socket = this._ws;
    if (!socket) return;
    this._ws = null;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      if (socket.readyState === WS_READY_STATE_CONNECTING || socket.readyState === WS_READY_STATE_OPEN) {
        socket.close(1000, 'client_disconnect');
      }
    } catch {
      // Ignore close errors on already-closed sockets
    }
  }

  _startStableTimer(socket) {
    this._clearStableTimer();
    this._stableTimer = setTimeout(() => {
      this._stableTimer = null;
      if (this._ws !== socket || !this.isConnected()) return;
      this._reconnectAttempts = 0;
    }, this._stableConnectionMs);
  }

  _clearStableTimer() {
    if (this._stableTimer !== null) {
      clearTimeout(this._stableTimer);
      this._stableTimer = null;
    }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(() => {
      if (!this.isConnected()) return;
      if (this._lastPongAt !== null && Date.now() - this._lastPongAt > this._pongTimeoutMs) {
        this._stopHeartbeat();
        this._closeActiveSocket();
        this._scheduleReconnect();
        return;
      }
      this._send({ type: 'ping', payload: {} });
    }, this._heartbeatIntervalMs);
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer !== null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this._manualDisconnect || !this._token || this._isMockEnabledFn()) {
      return;
    }

    this._clearReconnectTimer();
    const delay = Math.min(
      this._baseReconnectDelayMs * 2 ** this._reconnectAttempts,
      this._maxReconnectDelayMs,
    );
    this._reconnectAttempts += 1;

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._openSocket();
    }, delay);
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _send(message) {
    if (!this.isConnected()) return false;
    try {
      this._ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  _handleRawMessage(rawData) {
    if (typeof rawData !== 'string') return;

    let msg;
    try {
      msg = JSON.parse(rawData);
    } catch {
      return;
    }

    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string' || !msg.type) {
      return;
    }

    if (msg.type !== 'error') {
      this._clearStableTimer();
      this._reconnectAttempts = 0;
    }

    const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};

    if (msg.type === 'pong') {
      this._lastPongAt = Date.now();
    }

    this._dispatch(msg.type, payload, msg);
  }

  _dispatch(eventType, payload, rawMessage) {
    const handlers = this._listeners.get(eventType);
    if (!handlers || handlers.size === 0) return;

    for (const handler of [...handlers]) {
      try {
        handler(payload, rawMessage);
      } catch (err) {
        console.error(`[WS] Error in handler for "${eventType}":`, err);
      }
    }
  }
}

export const wsClient = new WsClient();
export default wsClient;
