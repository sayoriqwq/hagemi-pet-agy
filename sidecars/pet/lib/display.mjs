// Chooses between Antigravity's in-window DevTools bridge and a native transparent overlay when
// DevToolsActivePort is absent. Guarantees only one rendering transport is active at a time.
export class DisplayCoordinator {
  constructor({ cdp, overlayBridge, overlayHost, log = () => {} }) {
    this.cdp = cdp;
    this.overlayBridge = overlayBridge;
    this.overlayHost = overlayHost;
    this.log = log;
    this.mode = 'cdp';
    this.overlayWanted = false;
    this.overlayStarting = null;
    this.fallbackLogged = false;
    this.unsupportedLogged = false;
    this.stopped = false;
  }

  start() {
    this.stopped = false;
    this.cdp.start();
  }

  async stop() {
    this.stopped = true;
    this.overlayWanted = false;
    await Promise.allSettled([
      this.cdp.stop(),
      this.stopOverlay(),
    ]);
  }

  onCdpHealth(health) {
    if (this.stopped) return;
    if (health.windows > 0 || health.state === 'mounted') {
      if (this.mode !== 'cdp') this.log('renderer: attached to Antigravity window via DevTools, stopping native overlay');
      this.mode = 'cdp';
      this.overlayWanted = false;
      this.fallbackLogged = false;
      this.stopOverlay().catch(error => this.log(`overlay stop failed: ${error.message}`));
      return;
    }

    if (health.state === 'retrying' && health.code === 'ENOENT') {
      if (this.overlayHost?.isSupported()) {
        if (!this.fallbackLogged) {
          this.fallbackLogged = true;
          this.log('renderer: DevToolsActivePort not found, switching to native overlay');
        }
        this.mode = 'overlay';
        this.overlayWanted = true;
        this.ensureOverlay().catch(error => this.log(`overlay start failed: ${error.message}`));
      } else if (!this.unsupportedLogged) {
        this.unsupportedLogged = true;
        this.log(`renderer: ${health.message} (launch Antigravity with --remote-debugging-port=0)`);
      }
    }
  }

  async ensureOverlay() {
    if (!this.overlayWanted || this.stopped) return false;
    if (this.overlayStarting) return this.overlayStarting;
    this.overlayStarting = (async () => {
      const { url } = await this.overlayBridge.start();
      if (!this.overlayWanted || this.stopped) {
        await this.overlayBridge.stop();
        return false;
      }
      return await this.overlayHost.start(url);
    })().finally(() => {
      this.overlayStarting = null;
    });
    return this.overlayStarting;
  }

  async stopOverlay() {
    if (this.overlayStarting) {
      try { await this.overlayStarting; } catch { /* Already logged. */ }
    }
    if (this.overlayBridge?.hasClients()) {
      this.overlayBridge.broadcast({ t: 'bye' });
    }
    await this.overlayHost?.stop();
    await this.overlayBridge?.stop();
  }

  post(session, message) {
    if (!session) return;
    if (session.transport === 'overlay') this.overlayBridge?.post(session, message);
    else this.cdp.post(session, message);
  }

  broadcast(message) {
    if (this.cdp.sessions?.size > 0) this.cdp.broadcast(message);
    else if (this.mode === 'overlay') this.overlayBridge?.broadcast(message);
  }

  remount(session) {
    if (!session) return;
    if (session.transport === 'overlay') this.overlayBridge?.remount(session);
    else this.cdp.remount(session);
  }
}
