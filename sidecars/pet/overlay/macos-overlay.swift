import AppKit
import CoreGraphics
import Foundation
import WebKit

private struct Config {
  let url: URL
  let expectedHost: String
  let expectedPort: Int
  let parentPid: Int32
  let bundleId: String

  static func parse(_ args: [String]) -> Config? {
    var urlString: String?
    var parentPid: Int32 = 0
    var bundleId = "com.google.antigravity"

    var index = 1
    while index < args.count {
      let arg = args[index]
      if arg == "--url", index + 1 < args.count {
        urlString = args[index + 1]
        index += 2
      } else if arg.hasPrefix("--url=") {
        urlString = String(arg.dropFirst("--url=".count))
        index += 1
      } else if arg == "--parent-pid", index + 1 < args.count {
        parentPid = Int32(args[index + 1]) ?? 0
        index += 2
      } else if arg.hasPrefix("--parent-pid=") {
        parentPid = Int32(arg.dropFirst("--parent-pid=".count)) ?? 0
        index += 1
      } else if arg == "--bundle-id", index + 1 < args.count {
        bundleId = args[index + 1]
        index += 2
      } else if arg.hasPrefix("--bundle-id=") {
        bundleId = String(arg.dropFirst("--bundle-id=".count))
        index += 1
      } else {
        index += 1
      }
    }

    guard
      let rawUrl = urlString,
      let url = URL(string: rawUrl),
      url.scheme == "http",
      let host = url.host,
      host == "127.0.0.1" || host == "localhost",
      let port = url.port
    else {
      return nil
    }

    return Config(
      url: url,
      expectedHost: host,
      expectedPort: port,
      parentPid: parentPid,
      bundleId: bundleId
    )
  }
}

private struct TargetWindow: Equatable {
  let windowNumber: Int
  let frame: NSRect
  let pid: pid_t
  let isFrontmost: Bool
}

@MainActor
private final class OverlayPanel: NSPanel {
  var allowKeyFocus = false

  override var canBecomeKey: Bool { allowKeyFocus }
  override var canBecomeMain: Bool { false }
}

@MainActor
private final class OverlayWebView: WKWebView {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
    true
  }

  override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
    menu.removeAllItems()
  }
}

@MainActor
private final class OverlayController: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  private let config: Config
  private let aboveNormalLevel = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.normalWindow)) + 1)

  private var panel: OverlayPanel!
  private var webView: OverlayWebView!
  private var stdinSource: DispatchSourceRead?
  private var windowTimer: Timer?
  private var pointerTimer: Timer?
  private var parentTimer: Timer?

  private var isVisible = false
  private var webReady = false
  private var lastTarget: TargetWindow?
  private var lastPresenceVisible: Bool?
  private var lastPresenceFocused: Bool?

  private var popupOpen = false
  private var needsFocus = false
  private var petHidden = false
  private var statusItem: NSStatusItem?
  private var wasMouseInside = false
  private var pointerEvalInFlight = false
  private var lastPressedButtons: Int = 0
  private var webCrashTimestamps: [Date] = []

  init(config: Config) {
    self.config = config
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    setupPanel()
    setupObservers()
    setupWatchdogs()
    syncWindow()
  }

  func applicationWillTerminate(_ notification: Notification) {
    windowTimer?.invalidate()
    pointerTimer?.invalidate()
    parentTimer?.invalidate()
    stdinSource?.cancel()
    if let item = statusItem {
      NSStatusBar.system.removeStatusItem(item)
      statusItem = nil
    }
  }

  private func setupPanel() {
    let initialFrame = NSRect(x: 0, y: 0, width: 800, height: 600)
    let panel = OverlayPanel(
      contentRect: initialFrame,
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.isMovable = false
    panel.hidesOnDeactivate = false
    panel.ignoresMouseEvents = true
    panel.level = .normal
    panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]

    let webConfig = WKWebViewConfiguration()
    webConfig.userContentController.add(self, name: "hagemi")
    webConfig.preferences.javaScriptCanOpenWindowsAutomatically = false

    let webView = OverlayWebView(frame: initialFrame, configuration: webConfig)
    webView.autoresizingMask = [.width, .height]
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.setValue(false, forKey: "drawsBackground")

    panel.contentView = webView
    self.panel = panel
    self.webView = webView

    webView.load(URLRequest(url: config.url))
  }

  private func setupObservers() {
    let center = NSWorkspace.shared.notificationCenter
    let names: [Notification.Name] = [
      NSWorkspace.didActivateApplicationNotification,
      NSWorkspace.didHideApplicationNotification,
      NSWorkspace.didUnhideApplicationNotification,
      NSWorkspace.didTerminateApplicationNotification,
      NSWorkspace.activeSpaceDidChangeNotification,
    ]
    for name in names {
      center.addObserver(self, selector: #selector(handleWorkspaceChange), name: name, object: nil)
    }

    windowTimer = Timer.scheduledTimer(withTimeInterval: 0.06, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.syncWindow() }
    }
    pointerTimer = Timer.scheduledTimer(withTimeInterval: 0.033, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.pollPointer() }
    }
  }

  private func setupWatchdogs() {
    let source = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
    source.setEventHandler {
      var byte: UInt8 = 0
      let count = read(STDIN_FILENO, &byte, 1)
      if count == 0 {
        NSApp.terminate(nil)
      }
    }
    source.resume()
    stdinSource = source

    if config.parentPid > 0 {
      let pid = config.parentPid
      parentTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { _ in
        if kill(pid, 0) != 0 && errno == ESRCH {
          MainActor.assumeIsolated { NSApp.terminate(nil) }
        }
      }
    }
  }

  @objc private func handleWorkspaceChange() {
    if needsFocus && !NSApp.isActive {
      webView.evaluateJavaScript("window.__hagemiPet && window.__hagemiPet.overlayDismiss()", completionHandler: nil)
      needsFocus = false
      popupOpen = false
      panel.allowKeyFocus = false
    }
    syncWindow()
  }

  private func findTargetApp() -> NSRunningApplication? {
    let apps = NSWorkspace.shared.runningApplications
    if let exact = apps.first(where: { $0.bundleIdentifier == config.bundleId && !$0.isTerminated }) {
      return exact
    }
    return apps.first(where: { $0.localizedName == "Antigravity" && !$0.isTerminated })
  }

  private func primaryScreenHeight() -> CGFloat {
    if let primary = NSScreen.screens.first(where: { $0.frame.origin == .zero }) {
      return primary.frame.height
    }
    return NSScreen.screens.first?.frame.height ?? 0
  }

  private func findTargetWindow() -> TargetWindow? {
    guard let app = findTargetApp(), !app.isHidden else { return nil }
    let targetPid = app.processIdentifier
    guard
      let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]]
    else {
      return nil
    }

    let screenHeight = primaryScreenHeight()
    guard screenHeight > 0 else { return nil }

    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let isFrontmost = (frontPid == targetPid) || NSApp.isActive

    for info in infoList {
      guard
        let ownerPid = info[kCGWindowOwnerPID as String] as? Int32,
        ownerPid == targetPid,
        let layer = info[kCGWindowLayer as String] as? Int,
        layer == 0,
        let windowNumber = info[kCGWindowNumber as String] as? Int,
        let boundsDict = info[kCGWindowBounds as String] as? NSDictionary
      else {
        continue
      }

      if let alpha = info[kCGWindowAlpha as String] as? Double, alpha <= 0.01 {
        continue
      }

      var cgRect = CGRect.zero
      guard CGRectMakeWithDictionaryRepresentation(boundsDict, &cgRect) else { continue }
      guard cgRect.width >= 200, cgRect.height >= 200 else { continue }

      let appKitY = screenHeight - cgRect.origin.y - cgRect.size.height
      let frame = NSRect(x: cgRect.origin.x, y: appKitY, width: cgRect.size.width, height: cgRect.size.height)
      return TargetWindow(windowNumber: windowNumber, frame: frame, pid: targetPid, isFrontmost: isFrontmost)
    }

    return nil
  }

  private func syncWindow() {
    guard let target = findTargetWindow() else {
      if isVisible {
        panel.orderOut(nil)
        panel.ignoresMouseEvents = true
        isVisible = false
        lastTarget = nil
        applyFocusPolicy(needsFocus: false)
        notifyPresence(visible: false, focused: false)
      }
      return
    }

    if panel.frame != target.frame {
      panel.setFrame(target.frame, display: true)
    }

    let frontChanged = lastTarget?.isFrontmost != target.isFrontmost
    let windowChanged = lastTarget?.windowNumber != target.windowNumber

    if target.isFrontmost {
      if panel.level != aboveNormalLevel {
        panel.level = aboveNormalLevel
      }
      if !isVisible || frontChanged || windowChanged {
        panel.orderFrontRegardless()
      }
    } else {
      if panel.level != .normal {
        panel.level = .normal
      }
      if !isVisible || frontChanged || windowChanged {
        panel.order(.above, relativeTo: target.windowNumber)
      }
    }

    isVisible = true
    lastTarget = target
    notifyPresence(visible: true, focused: target.isFrontmost)
  }

  private func notifyPresence(visible: Bool, focused: Bool) {
    guard webReady else { return }
    guard lastPresenceVisible != visible || lastPresenceFocused != focused else { return }
    lastPresenceVisible = visible
    lastPresenceFocused = focused
    let js = "window.__hagemiPet && window.__hagemiPet.overlayPresence({ visible: \(visible ? "true" : "false"), focused: \(focused ? "true" : "false") })"
    webView.evaluateJavaScript(js, completionHandler: nil)
  }

  private func updateHiddenStatusItem(hidden: Bool) {
    if hidden == petHidden { return }
    petHidden = hidden
    if hidden {
      let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
      if let button = item.button {
        if let image = NSImage(systemSymbolName: "pawprint.fill", accessibilityDescription: "Hagemi Pet") {
          image.isTemplate = true
          button.image = image
        } else {
          button.title = "🐾"
        }
        button.toolTip = "Hagemi Pet (Hidden)"
      }
      let menu = NSMenu()
      let isZh = Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true
      let showItem = NSMenuItem(title: isZh ? "显示哈基米" : "Show Hagemi", action: #selector(handleStatusShow), keyEquivalent: "")
      showItem.target = self
      menu.addItem(showItem)
      let resetItem = NSMenuItem(title: isZh ? "回到右下角" : "Reset Position", action: #selector(handleStatusReset), keyEquivalent: "")
      resetItem.target = self
      menu.addItem(resetItem)
      menu.addItem(.separator())
      let settingsItem = NSMenuItem(title: isZh ? "打开设置…" : "Settings…", action: #selector(handleStatusSettings), keyEquivalent: "")
      settingsItem.target = self
      menu.addItem(settingsItem)
      item.menu = menu
      statusItem = item
    } else if let item = statusItem {
      NSStatusBar.system.removeStatusItem(item)
      statusItem = nil
    }
  }

  @objc private func handleStatusShow() {
    webView.evaluateJavaScript("window.__hagemiPet && window.__hagemiPet.overlayUnhide(false)", completionHandler: nil)
  }

  @objc private func handleStatusReset() {
    webView.evaluateJavaScript("window.__hagemiPet && window.__hagemiPet.overlayResetPosition()", completionHandler: nil)
  }

  @objc private func handleStatusSettings() {
    webView.evaluateJavaScript("window.__hagemiPet && window.__hagemiPet.overlayUnhide(true)", completionHandler: nil)
  }

  private func applyFocusPolicy(needsFocus next: Bool) {
    if next == needsFocus { return }
    needsFocus = next
    panel.allowKeyFocus = next
    if next {
      panel.ignoresMouseEvents = false
      NSApp.activate(ignoringOtherApps: true)
      panel.makeKey()
    } else if NSApp.isActive {
      findTargetApp()?.activate()
    }
  }

  private func pollPointer() {
    guard isVisible, webReady else { return }
    let mouse = NSEvent.mouseLocation
    let frame = panel.frame
    let inside = frame.contains(mouse)
    let pressed = NSEvent.pressedMouseButtons
    let newlyPressed = (pressed != 0) && (lastPressedButtons == 0)
    lastPressedButtons = pressed

    if popupOpen && !needsFocus && panel.ignoresMouseEvents && newlyPressed {
      webView.evaluateJavaScript("window.__hagemiPet && window.__hagemiPet.overlayDismiss()", completionHandler: nil)
    }

    if !inside && !wasMouseInside && !popupOpen && panel.ignoresMouseEvents {
      return
    }
    wasMouseInside = inside

    guard !pointerEvalInFlight else { return }
    pointerEvalInFlight = true

    let localX = mouse.x - frame.minX
    let localY = frame.maxY - mouse.y
    let js = "window.__hagemiPet ? window.__hagemiPet.overlayPointer(\(localX), \(localY), \(inside ? "true" : "false")) : null"
    webView.evaluateJavaScript(js) { [weak self] value, _ in
      MainActor.assumeIsolated {
        guard let self else { return }
        self.pointerEvalInFlight = false
        guard let result = value as? [String: Any] else { return }
        let interactive = (result["interactive"] as? Bool) ?? false
        let popup = (result["popupOpen"] as? Bool) ?? false
        let focus = (result["needsFocus"] as? Bool) ?? false
        let hidden = (result["hidden"] as? Bool) ?? false
        let shouldIgnore = !interactive
        if self.panel.ignoresMouseEvents != shouldIgnore {
          self.panel.ignoresMouseEvents = shouldIgnore
        }
        self.popupOpen = popup
        self.applyFocusPolicy(needsFocus: focus)
        self.updateHiddenStatusItem(hidden: hidden)
      }
    }
  }

  // MARK: - WKScriptMessageHandler

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.name == "hagemi", let body = message.body as? [String: Any] else { return }
    if let kind = body["kind"] as? String, kind == "state" {
      popupOpen = (body["popupOpen"] as? Bool) ?? false
      let focus = (body["needsFocus"] as? Bool) ?? false
      let hidden = (body["hidden"] as? Bool) ?? false
      applyFocusPolicy(needsFocus: focus)
      updateHiddenStatusItem(hidden: hidden)
    }
  }

  // MARK: - WKNavigationDelegate & WKUIDelegate

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    webReady = true
    lastPresenceVisible = nil
    lastPresenceFocused = nil
    if let target = lastTarget {
      notifyPresence(visible: isVisible, focused: target.isFrontmost)
    }
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    let now = Date()
    webCrashTimestamps = webCrashTimestamps.filter { now.timeIntervalSince($0) < 60 } + [now]
    webReady = false
    pointerEvalInFlight = false
    lastPresenceVisible = nil
    lastPresenceFocused = nil
    popupOpen = false
    applyFocusPolicy(needsFocus: false)
    panel.ignoresMouseEvents = true
    guard webCrashTimestamps.count <= 3 else {
      fputs("hagemi-overlay: WebContent terminated \(webCrashTimestamps.count) times within 60s; stopping reload\n", stderr)
      return
    }
    fputs("hagemi-overlay: WebContent terminated; reloading\n", stderr)
    webView.load(URLRequest(url: config.url))
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.cancel)
      return
    }
    if url.scheme == "http", url.host == config.expectedHost, url.port == config.expectedPort {
      decisionHandler(.allow)
      return
    }
    if url.scheme == "https" || url.scheme == "http" {
      NSWorkspace.shared.open(url)
    }
    decisionHandler(.cancel)
  }

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url, url.scheme == "https" || url.scheme == "http" {
      NSWorkspace.shared.open(url)
    }
    return nil
  }
}

@main
@MainActor
private enum HagemiOverlayMain {
  static func main() {
    guard let config = Config.parse(CommandLine.arguments) else {
      fputs("usage: hagemi-overlay --url http://127.0.0.1:<port>/?token=... [--parent-pid <pid>] [--bundle-id <id>]\n", stderr)
      exit(2)
    }
    let app = NSApplication.shared
    let controller = OverlayController(config: config)
    app.delegate = controller
    withExtendedLifetime(controller) {
      app.run()
    }
  }
}
