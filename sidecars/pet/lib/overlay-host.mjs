// Builds (once, cached by source hash inside sidecar data) and manages the native transparent
// overlay window when Antigravity does not expose DevToolsActivePort.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
export const MACOS_SOURCE = join(HERE, '..', 'overlay', 'macos-overlay.swift');
const BINARY_PREFIX = 'hagemi-overlay-';
const INITIAL_RETRY_MS = 2000;
const MAX_RETRY_MS = 30000;

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function sourceHash(sourcePath = MACOS_SOURCE) {
  return createHash('sha256').update(readFileSync(sourcePath)).digest('hex').slice(0, 16);
}

export class OverlayHost {
  constructor({
    cacheDir,
    platform = process.platform,
    sourcePath = MACOS_SOURCE,
    swiftc = '/usr/bin/swiftc',
    bundleId = process.env.HAGEMI_BUNDLE_ID || 'com.google.antigravity',
    execFileFn = execFileAsync,
    spawnFn = spawn,
    log = () => {},
  }) {
    this.cacheDir = cacheDir;
    this.platform = platform;
    this.sourcePath = sourcePath;
    this.swiftc = swiftc;
    this.bundleId = bundleId;
    this.execFile = execFileFn;
    this.spawn = spawnFn;
    this.log = log;
    this.child = null;
    this.stopping = false;
    this.wantedUrl = '';
    this.retryTimer = null;
    this.retryDelayMs = INITIAL_RETRY_MS;
    this.buildPromise = null;
  }

  isSupported() {
    return this.platform === 'darwin';
  }

  binaryPath() {
    return join(this.cacheDir, `${BINARY_PREFIX}${sourceHash(this.sourcePath)}`);
  }

  pruneOldBinaries(keepPath) {
    try {
      for (const name of readdirSync(this.cacheDir)) {
        if (!name.startsWith(BINARY_PREFIX)) continue;
        const full = join(this.cacheDir, name);
        if (full !== keepPath) rmSync(full, { force: true });
      }
    } catch { /* Non-fatal cleanup. */ }
  }

  async ensureBinary() {
    const target = this.binaryPath();
    if (isExecutable(target)) return target;
    if (this.buildPromise) return this.buildPromise;
    this.buildPromise = (async () => {
      mkdirSync(this.cacheDir, { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      this.log('overlay: compiling native macOS helper (first run only)');
      try {
        await this.execFile(
          this.swiftc,
          [
            '-O',
            '-parse-as-library',
            '-framework', 'AppKit',
            '-framework', 'WebKit',
            '-framework', 'CoreGraphics',
            this.sourcePath,
            '-o', tmp,
          ],
          { timeout: 120000, maxBuffer: 4 * 1024 * 1024 },
        );
        renameSync(tmp, target);
        this.pruneOldBinaries(target);
        return target;
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    })().finally(() => {
      this.buildPromise = null;
    });
    return this.buildPromise;
  }

  async start(url) {
    if (!this.isSupported()) return false;
    this.stopping = false;
    this.wantedUrl = url;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.child && !this.child.killed) return true;

    let binary;
    try {
      binary = await this.ensureBinary();
    } catch (error) {
      const detail = error?.stderr?.trim() || error?.message || String(error);
      this.log(`overlay: failed to build native helper: ${detail.slice(0, 240)}`);
      return false;
    }
    if (this.stopping || !this.wantedUrl) return false;

    const child = this.spawn(
      binary,
      ['--url', this.wantedUrl, '--parent-pid', String(process.pid), '--bundle-id', this.bundleId],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    this.child = child;
    this.retryDelayMs = INITIAL_RETRY_MS;

    let errText = '';
    child.stderr?.on('data', chunk => {
      if (errText.length < 1024) errText += chunk.toString('utf8');
    });
    child.once('error', error => {
      if (this.child === child) this.child = null;
      this.log(`overlay: helper error: ${error.message}`);
      this.scheduleRetry();
    });
    child.once('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      if (this.stopping) return;
      const reason = errText.trim().slice(0, 200);
      this.log(`overlay: helper exited (${signal || code})${reason ? `: ${reason}` : ''}`);
      this.scheduleRetry();
    });
    return true;
  }

  scheduleRetry() {
    if (this.stopping || !this.wantedUrl || this.retryTimer) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(MAX_RETRY_MS, this.retryDelayMs * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopping && this.wantedUrl) this.start(this.wantedUrl).catch(() => {});
    }, delay);
    this.retryTimer.unref?.();
  }

  async stop() {
    this.stopping = true;
    this.wantedUrl = '';
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const child = this.child;
    this.child = null;
    if (!child) return;

    try { child.stdin?.end(); } catch { /* Already closed. */ }
    await new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      child.once('exit', finish);
      try { child.kill('SIGTERM'); } catch { finish(); return; }
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* Already gone. */ }
        finish();
      }, 1500).unref?.();
    });
  }
}
