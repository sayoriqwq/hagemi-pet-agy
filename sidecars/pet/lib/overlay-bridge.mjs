// Loopback HTTP + SSE bridge for a native transparent overlay window when Antigravity does not
// expose a Chrome DevTools port. Uses a per-run random token and never leaves loopback.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { BINDING, readArt, rendererSource } from './renderer-source.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const KEEPALIVE_MS = 25000;

function tokenMatches(expected, actual) {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let exceeded = false;
    req.on('data', chunk => {
      if (exceeded) return;
      total += chunk.length;
      if (total > limit) {
        exceeded = true;
        chunks.length = 0;
        const error = new Error('payload too large');
        error.status = 413;
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!exceeded) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', error => {
      if (!exceeded) reject(error);
    });
  });
}

export class OverlayBridge {
  constructor({
    onMessage = () => {},
    onConnectionChange = () => {},
    log = () => {},
    host = '127.0.0.1',
    port = 0,
    readArtFn = readArt,
    rendererSourceFn = rendererSource,
  } = {}) {
    this.onMessage = onMessage;
    this.onConnectionChange = onConnectionChange;
    this.log = log;
    this.host = host;
    this.requestedPort = port;
    this.readArt = readArtFn;
    this.rendererSource = rendererSourceFn;
    this.token = randomBytes(24).toString('hex');
    this.sessions = new Map();
    this.server = null;
    this.port = 0;
    this.nextClientId = 1;
  }

  hasClients() {
    for (const session of this.sessions.values()) if (!session.closed) return true;
    return false;
  }

  url() {
    if (!this.port) return '';
    return `http://${this.host}:${this.port}/?token=${this.token}`;
  }

  start() {
    if (this.server) return Promise.resolve({ port: this.port, token: this.token, url: this.url() });
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handleRequest(req, res));
      server.once('error', reject);
      server.listen(this.requestedPort, this.host, () => {
        server.removeListener('error', reject);
        this.server = server;
        this.port = server.address().port;
        resolve({ port: this.port, token: this.token, url: this.url() });
      });
    });
  }

  async stop() {
    for (const session of this.sessions.values()) this.closeSession(session);
    this.sessions.clear();
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    this.port = 0;
    await new Promise(resolve => {
      server.close(() => resolve());
      setTimeout(resolve, 1000).unref?.();
    });
  }

  closeSession(session) {
    if (!session || session.closed) return;
    session.closed = true;
    clearInterval(session.ping);
    try { session.res?.end(); } catch { /* Already closed. */ }
    if (this.sessions.get(session.id) === session) {
      this.sessions.delete(session.id);
      this.onConnectionChange(this.sessions.size);
    }
  }

  post(session, message) {
    if (!session || session.closed || !session.res || session.res.writableEnded) return;
    try {
      session.res.write(`data: ${JSON.stringify(message)}\n\n`);
    } catch {
      this.closeSession(session);
    }
  }

  broadcast(message) {
    for (const session of this.sessions.values()) {
      if (session.ready && !session.closed) this.post(session, message);
    }
  }

  remount(session) {
    this.post(session, { t: 'reload' });
  }

  buildHtml() {
    const clientId = `c${this.nextClientId++}`;
    const tokenJson = JSON.stringify(this.token);
    const clientJson = JSON.stringify(clientId);
    const bindingJson = JSON.stringify(BINDING);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hagemi</title>
<style>
html, body { margin: 0; padding: 0; width: 100vw; height: 100vh; overflow: hidden; background: transparent !important; }
</style></head><body>
<script>
(() => {
  'use strict';
  const TOKEN = ${tokenJson};
  const CLIENT = ${clientJson};
  const queue = [];
  const outbox = [];
  let sseOpen = false;
  let openedOnce = false;
  let sentReady = false;
  const deliver = payload => {
    if (window.__hagemiPet) window.__hagemiPet.receive(payload);
    else queue.push(payload);
  };
  const postRaw = raw => {
    fetch('/msg?token=' + encodeURIComponent(TOKEN) + '&client=' + encodeURIComponent(CLIENT), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: raw,
    }).catch(() => {});
  };
  const notifyNative = msg => {
    try { window.webkit?.messageHandlers?.hagemi?.postMessage(msg); } catch {}
    try { window.__hagemiOverlay?.postMessage(msg); } catch {}
  };
  window[${bindingJson}] = raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'overlay') {
      notifyNative(msg);
      return;
    }
    if (msg.type === 'art') {
      fetch('/art?token=' + encodeURIComponent(TOKEN) + '&name=' + encodeURIComponent(msg.name || ''))
        .then(r => r.ok ? r.text() : '')
        .then(data => deliver({ t: 'art', name: msg.name, data: data || null }))
        .catch(() => deliver({ t: 'art', name: msg.name, data: null }));
      return;
    }
    if (msg.type === 'ready') sentReady = true;
    if (sseOpen) postRaw(raw);
    else outbox.push(raw);
  };
  const source = new EventSource('/events?token=' + encodeURIComponent(TOKEN) + '&client=' + encodeURIComponent(CLIENT));
  source.onopen = () => {
    const isReconnect = openedOnce;
    openedOnce = true;
    sseOpen = true;
    if (outbox.length) {
      for (const item of outbox.splice(0)) postRaw(item);
    } else if (isReconnect && sentReady) {
      postRaw(JSON.stringify({ type: 'ready' }));
    }
  };
  source.onerror = () => {
    sseOpen = false;
  };
  source.onmessage = event => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg && msg.t === 'reload') { location.reload(); return; }
    deliver(msg);
  };
  const flush = setInterval(() => {
    if (!window.__hagemiPet) return;
    clearInterval(flush);
    for (const item of queue.splice(0)) window.__hagemiPet.receive(item);
  }, 20);
  setTimeout(() => clearInterval(flush), 15000);
})();
</script>
<script src="/renderer.js?token=${encodeURIComponent(this.token)}"></script>
</body></html>`;
  }

  async handleRequest(req, res) {
    const baseHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    let url;
    try {
      url = new URL(req.url || '/', `http://${this.host}:${this.port || 80}`);
    } catch {
      res.writeHead(400, baseHeaders);
      res.end();
      return;
    }

    if (!tokenMatches(this.token, url.searchParams.get('token'))) {
      res.writeHead(403, baseHeaders);
      res.end('forbidden');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(this.buildHtml());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/renderer.js') {
      const { source } = this.rendererSource({ overlay: true });
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(source);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/art') {
      const data = this.readArt(url.searchParams.get('name'));
      res.writeHead(data ? 200 : 404, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(data || '');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      const clientId = url.searchParams.get('client');
      if (!clientId || clientId.length > 64) {
        res.writeHead(400, baseHeaders);
        res.end();
        return;
      }
      const existing = this.sessions.get(clientId);
      if (existing) this.closeSession(existing);

      res.writeHead(200, {
        ...baseHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');

      const session = { id: clientId, res, ready: false, closed: false, transport: 'overlay', ping: null };
      session.ping = setInterval(() => {
        if (session.closed || res.writableEnded) { this.closeSession(session); return; }
        try { res.write(': ping\n\n'); } catch { this.closeSession(session); }
      }, KEEPALIVE_MS);
      session.ping.unref?.();

      this.sessions.set(clientId, session);
      this.onConnectionChange(this.sessions.size);
      req.once('close', () => this.closeSession(session));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/msg') {
      const clientId = url.searchParams.get('client');
      const session = clientId ? this.sessions.get(clientId) : null;
      if (!session || session.closed) {
        res.writeHead(404, baseHeaders);
        res.end();
        return;
      }
      let raw;
      try {
        raw = await readBody(req);
      } catch (error) {
        res.writeHead(error.status || 400, { ...baseHeaders, Connection: 'close' });
        res.end();
        return;
      }
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        res.writeHead(400, baseHeaders);
        res.end();
        return;
      }
      if (!message || typeof message !== 'object') {
        res.writeHead(400, baseHeaders);
        res.end();
        return;
      }
      if (message.type === 'ready') session.ready = true;
      res.writeHead(204, baseHeaders);
      res.end();
      this.onMessage(message, session);
      return;
    }

    res.writeHead(404, baseHeaders);
    res.end();
  }
}
