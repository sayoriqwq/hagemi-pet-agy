import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DisplayCoordinator } from '../sidecars/pet/lib/display.mjs';
import { OverlayBridge } from '../sidecars/pet/lib/overlay-bridge.mjs';
import { OverlayHost } from '../sidecars/pet/lib/overlay-host.mjs';

test('OverlayBridge enforces token auth, blocks traversal, caps payloads and bridges SSE/POST', async () => {
  const received = [];
  const bridge = new OverlayBridge({
    onMessage: (msg, session) => {
      received.push(msg);
      if (msg.type === 'ready') bridge.post(session, { t: 'hello', ok: true });
    },
  });
  const { port, token } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(`${base}/`)).status, 403);
    assert.equal((await fetch(`${base}/?token=wrong`)).status, 403);
    assert.equal((await fetch(`${base}/renderer.js?token=wrong`)).status, 403);

    const htmlRes = await fetch(`${base}/?token=${token}`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /\/renderer\.js\?token=/);

    const jsRes = await fetch(`${base}/renderer.js?token=${token}`);
    assert.equal(jsRes.status, 200);
    assert.match(await jsRes.text(), /overlay: true/);

    assert.equal((await fetch(`${base}/art?token=${token}&name=${encodeURIComponent('../main')}`)).status, 404);
    const artRes = await fetch(`${base}/art?token=${token}&name=idle`);
    assert.equal(artRes.status, 200);
    assert.ok((await artRes.text()).length > 100);

    const ac = new AbortController();
    const sse = await fetch(`${base}/events?token=${token}&client=c1`, { signal: ac.signal });
    assert.equal(sse.status, 200);
    assert.equal(bridge.hasClients(), true);

    const reader = sse.body.getReader();
    const decoder = new TextDecoder();
    const first = decoder.decode((await reader.read()).value);
    assert.match(first, /: connected/);

    const huge = await fetch(`${base}/msg?token=${token}&client=c1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(70 * 1024),
    });
    assert.equal(huge.status, 413);

    const readyRes = await fetch(`${base}/msg?token=${token}&client=c1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ready' }),
    });
    assert.equal(readyRes.status, 204);
    assert.deepEqual(received, [{ type: 'ready' }]);

    const helloChunk = decoder.decode((await reader.read()).value);
    assert.match(helloChunk, /"t":"hello"/);

    bridge.broadcast({ t: 'facts', state: 'idle' });
    const factsChunk = decoder.decode((await reader.read()).value);
    assert.match(factsChunk, /"t":"facts"/);

    ac.abort();
  } finally {
    await bridge.stop();
  }
});

test('DisplayCoordinator falls back to native overlay on missing DevToolsActivePort and yields back to CDP', async () => {
  const logs = [];
  const cdpSent = [];
  const overlaySent = [];
  let overlayBridgeRunning = false;
  let overlayHostUrl = '';

  const cdp = {
    sessions: new Map(),
    started: false,
    stopped: false,
    start() { this.started = true; },
    async stop() { this.stopped = true; },
    post(_s, m) { cdpSent.push(m); },
    broadcast(m) { cdpSent.push(m); },
    remount() {},
  };
  const overlayBridge = {
    async start() { overlayBridgeRunning = true; return { url: 'http://127.0.0.1:9999/?token=abc' }; },
    async stop() { overlayBridgeRunning = false; },
    hasClients() { return overlayBridgeRunning; },
    post(_s, m) { overlaySent.push(m); },
    broadcast(m) { overlaySent.push(m); },
    remount() {},
  };
  const overlayHost = {
    isSupported() { return true; },
    async start(url) { overlayHostUrl = url; return true; },
    async stop() { overlayHostUrl = ''; },
  };

  const display = new DisplayCoordinator({ cdp, overlayBridge, overlayHost, log: m => logs.push(m) });
  display.start();
  assert.equal(cdp.started, true);

  // Missing DevToolsActivePort triggers native overlay fallback once.
  display.onCdpHealth({ state: 'retrying', windows: 0, code: 'ENOENT', message: 'ENOENT' });
  display.onCdpHealth({ state: 'retrying', windows: 0, code: 'ENOENT', message: 'ENOENT' });
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(display.mode, 'overlay');
  assert.equal(overlayBridgeRunning, true);
  assert.equal(overlayHostUrl, 'http://127.0.0.1:9999/?token=abc');
  assert.equal(logs.filter(l => l.includes('native overlay')).length, 1);

  display.broadcast({ t: 'facts', state: 'thinking' });
  assert.deepEqual(overlaySent, [{ t: 'facts', state: 'thinking' }]);
  assert.deepEqual(cdpSent, []);

  // If CDP later connects, native overlay stops and broadcasts go to CDP.
  cdp.sessions.set('ws://127.0.0.1:1234/page/1', { ready: true });
  display.onCdpHealth({ state: 'mounted', windows: 1 });
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(display.mode, 'cdp');
  assert.equal(overlayBridgeRunning, false);
  assert.equal(overlayHostUrl, '');

  display.broadcast({ t: 'facts', state: 'idle' });
  assert.deepEqual(cdpSent, [{ t: 'facts', state: 'idle' }]);

  await display.stop();
  assert.equal(cdp.stopped, true);
});

test('DisplayCoordinator logs guidance when platform has no native overlay', () => {
  const logs = [];
  const display = new DisplayCoordinator({
    cdp: { sessions: new Map(), start() {}, async stop() {}, post() {}, broadcast() {}, remount() {} },
    overlayBridge: { async start() {}, async stop() {}, hasClients() { return false; } },
    overlayHost: { isSupported() { return false; }, async start() { return false; }, async stop() {} },
    log: m => logs.push(m),
  });
  display.onCdpHealth({ state: 'retrying', windows: 0, code: 'ENOENT', message: 'missing file' });
  display.onCdpHealth({ state: 'retrying', windows: 0, code: 'ENOENT', message: 'missing file' });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /--remote-debugging-port=0/);
});

test('OverlayHost caches compiled binary by source hash, prunes stale binaries, and stops cleanly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hagemi-overlay-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sourcePath = join(dir, 'overlay.swift');
  const cacheDir = join(dir, 'bin');
  writeFileSync(sourcePath, '// v1');

  let builds = 0;
  const spawned = [];
  const execFileFn = async (_cmd, args) => {
    builds++;
    const out = args[args.indexOf('-o') + 1];
    writeFileSync(out, '#!/bin/sh\nexit 0\n');
    chmodSync(out, 0o755);
    return { stdout: '', stderr: '' };
  };
  const spawnFn = (bin, args) => {
    const child = new EventEmitter();
    child.killed = false;
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.killed = true;
      queueMicrotask(() => child.emit('exit', 0, null));
    };
    spawned.push({ bin, args, child });
    return child;
  };

  const host = new OverlayHost({ cacheDir, platform: 'darwin', sourcePath, execFileFn, spawnFn });
  assert.equal(host.isSupported(), true);

  assert.equal(await host.start('http://127.0.0.1:4321/?token=t'), true);
  assert.equal(builds, 1);
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].args.includes('--url'));
  assert.ok(spawned[0].args.includes('http://127.0.0.1:4321/?token=t'));
  const firstBin = host.binaryPath();
  assert.equal(existsSync(firstBin), true);

  await host.stop();
  // Starting again reuses cached binary without rebuilding.
  assert.equal(await host.start('http://127.0.0.1:4321/?token=t2'), true);
  assert.equal(builds, 1);
  await host.stop();

  // Changing source invalidates cache and prunes old binary.
  writeFileSync(sourcePath, '// v2');
  assert.equal(await host.start('http://127.0.0.1:4321/?token=t3'), true);
  assert.equal(builds, 2);
  assert.equal(existsSync(firstBin), false);
  assert.equal(existsSync(host.binaryPath()), true);
  await host.stop();
});
