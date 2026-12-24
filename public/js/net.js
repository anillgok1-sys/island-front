// WebSocket istemcisi ve olay dağıtıcısı. Kısa bağlantı kopmalarında
// (kasıtlı close/leave hariç) sınırlı denemeli otomatik yeniden bağlanma yapar.
const RECONNECT_DELAYS = [1500, 3000, 5000];

export class Net {
  constructor() {
    this.ws = null;
    this.handlers = new Map();
    this.connected = false;
    this.joinPayload = null;
    this.ping = 0;
    this.lastPingAt = 0;
    this.pingTimer = null;
    this.intentional = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.reconnecting = false;
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
  }

  emit(type, msg) {
    const list = this.handlers.get(type);
    if (list) for (const fn of list) fn(msg);
    const all = this.handlers.get('*');
    if (all) for (const fn of all) fn(msg);
  }

  connect() {
    this.intentional = false;
    return new Promise((resolve, reject) => {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${location.host}/ws`;
      let settled = false;
      try {
        this.ws = new WebSocket(url);
      } catch (err) {
        reject(err);
        return;
      }
      const ws = this.ws;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Sunucu yanıt vermedi.'));
          try { ws.close(); } catch { /* soket zaten kapanmış olabilir */ }
        }
      }, 8000);

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.connected = true;
        this.reconnectAttempts = 0;
        clearTimeout(timeout);
        if (!settled) {
          settled = true;
          resolve();
        }
        this.pingLoop();
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.t === 'pong' && msg.time) {
          this.ping = Math.round(performance.now() - msg.time);
          return;
        }
        this.emit(msg.t, msg);
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        this.connected = false;
        clearTimeout(timeout);
        if (this.pingTimer) {
          clearTimeout(this.pingTimer);
          this.pingTimer = null;
        }
        this.ws = null;
        if (!settled) {
          settled = true;
          reject(new Error('Sunucu bağlantısı kapandı.'));
        } else if (!this.intentional && this.joinPayload && !this.reconnecting) {
          // Bağlantı koptu: otomatik yeniden bağlanmayı dene.
          this.scheduleReconnect();
          return;
        }
        if (!this.reconnecting) this.emit('disconnected', {});
      });

      ws.addEventListener('error', () => {
        clearTimeout(timeout);
        if (!settled) {
          settled = true;
          reject(new Error('Sunucuya bağlanılamadı.'));
        }
      });
    });
  }

  scheduleReconnect() {
    if (this.reconnectAttempts >= RECONNECT_DELAYS.length) {
      this.reconnecting = false;
      this.joinPayload = null;
      this.emit('disconnected', {});
      return;
    }
    this.reconnecting = true;
    const attempt = this.reconnectAttempts + 1;
    this.reconnectAttempts = attempt;
    const delay = RECONNECT_DELAYS[attempt - 1] ?? 5000;
    this.emit('reconnecting', { attempt, max: RECONNECT_DELAYS.length });
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.intentional || !this.joinPayload) {
        this.reconnecting = false;
        return;
      }
      try {
        await this.connect();
        this.reconnecting = false;
        this.reconnectAttempts = 0;
        if (this.joinPayload) this.ws.send(JSON.stringify(this.joinPayload));
        else this.ws.send(JSON.stringify({ t: 'join', name: 'Asker', team: 'red', weapon: 'pistol' }));
        this.emit('reconnected', {});
      } catch {
        if (this.ws) {
          try { this.ws.close(); } catch { /* yoksay */ }
          this.ws = null;
        }
        this.connected = false;
        this.reconnecting = false;
        this.scheduleReconnect();
      }
    }, delay);
  }

  join(payload) {
    this.joinPayload = { t: 'join', ...payload };
    if (this.connected) this.ws.send(JSON.stringify(this.joinPayload));
  }

  send(msg) {
    if (!this.connected || !this.ws) return;
    if (this.ws.readyState !== 1) return;
    try {
      this.ws.send(JSON.stringify(msg));
    } catch {
      // yoksay
    }
  }

  pingLoop() {
    if (this.pingTimer) clearTimeout(this.pingTimer);
    const tick = () => {
      if (!this.connected) {
        this.pingTimer = null;
        return;
      }
      this.send({ t: 'ping', time: performance.now() });
      this.pingTimer = setTimeout(tick, 3000);
    };
    tick();
  }

  close() {
    this.intentional = true;
    this.reconnecting = false;
    this.reconnectAttempts = 0;
    this.joinPayload = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.ws) {
      try {
        if (this.connected) this.send({ t: 'leave' });
        this.ws.close();
      } catch {
        // yoksay
      }
    }
    this.connected = false;
  }
}
