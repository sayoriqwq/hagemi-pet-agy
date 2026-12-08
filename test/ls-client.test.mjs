import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readDaemonHubs } from '../sidecars/pet/lib/ls-client.mjs';

test('readDaemonHubs prefers newest live hub and skips stale, empty or corrupt files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hagemi-hub-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const alive = new Set([1001, 1002]);
  const pidAlive = pid => alive.has(pid);

  const oldFile = join(dir, 'hub_50001.json');
  writeFileSync(oldFile, JSON.stringify({ pid: 1001, httpPort: 50001, httpsPort: 50000, csrfToken: 'tok-old' }));
  utimesSync(oldFile, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));

  const liveFile = join(dir, 'hub_51881.json');
  writeFileSync(liveFile, JSON.stringify({ pid: 1002, httpPort: 51881, httpsPort: 51880, csrfToken: 'tok-live' }));

  writeFileSync(join(dir, 'hub_40001.json'), JSON.stringify({ pid: 9999, httpPort: 40001, csrfToken: 'tok-dead' }));
  writeFileSync(join(dir, 'hub_40002.json'), JSON.stringify({ pid: 1002, httpPort: 40002, csrfToken: '' }));
  writeFileSync(join(dir, 'hub_40003.json'), 'not valid json');
  writeFileSync(join(dir, 'other.json'), JSON.stringify({ pid: 1002, httpPort: 52000, csrfToken: 'ignored' }));

  const hubs = readDaemonHubs(dir, pidAlive);
  assert.equal(hubs.length, 2);
  assert.equal(hubs[0].csrf, 'tok-live');
  assert.equal(hubs[0].httpPort, 51881);
  assert.equal(hubs[1].csrf, 'tok-old');
});

test('readDaemonHubs returns empty list when daemon directory is missing', () => {
  assert.deepEqual(readDaemonHubs(join(tmpdir(), 'hagemi-missing-daemon-dir')), []);
});
