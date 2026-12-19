import AppKit
import SwiftUI

private extension NSToolbarItem.Identifier {
  static let toggleSettings = NSToolbarItem.Identifier("ElyxHelperToggleSettings")
}

@MainActor
final class ElyxGuiAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSToolbarDelegate, NSMenuItemValidation {
  private enum ShutdownPhase {
    case idle
    case awaitingTransactionDecision
    case draining
    case awaitingTimeoutDecision
    case completed
  }

  private var window: NSWindow?
  private weak var settingsToolbarItem: NSToolbarItem?
  private var tabSyncTask: Task<Void, Never>?
  private let client = BackendClient()
  private lazy var store = HelperStore(client: client)
  private var shutdownPhase: ShutdownPhase = .idle
  private var drainTask: Task<ShutdownOutcome, Never>?
  private var pendingTerminateApp: NSApplication?
  private var workspaceObservers: [NSObjectProtocol] = []
  private var escapeMonitor: Any?
  private var appObservers: [NSObjectProtocol] = []

  func applicationDidFinishLaunching(_ notification: Notification) {
    if let iconURL = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
       let iconImage = NSImage(contentsOf: iconURL) {
      NSApp.applicationIconImage = iconImage
    }
    setupMainMenu()
    setupWindow()
    installEscapeHandler()
    setupAutoRefreshObservers()
    observeStoreToolbarState()
    store.start()
  }

  func applicationWillTerminate(_ notification: Notification) {
    tabSyncTask?.cancel()
    tabSyncTask = nil
    if let escapeMonitor { NSEvent.removeMonitor(escapeMonitor) }
    removeAutoRefreshObservers()
  }

  // SwiftUI presents the log sheet in its own NSWindow. Handle both windows
  // before first-responder dispatch, leaving panels and termination alerts alone.
  private func installEscapeHandler() {
    escapeMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      guard event.keyCode == 53,
            event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty,
            let self, self.shutdownPhase == .idle, let window = self.window,
            let target = event.window ?? NSApp.keyWindow else { return event }
      if self.store.showingLogsSheet, target === window.attachedSheet || target === window {
        if !event.isARepeat { self.store.showingLogsSheet = false }
        return nil
      }
      guard target === window, window.attachedSheet == nil else { return event }
      if self.store.showingRestoreConfirm {
        if !event.isARepeat { self.store.cancelRestoreConfirmation() }
      } else if self.store.selectedTab == .settings {
        if !event.isARepeat { self.showOverviewTab(nil) }
      } else {
        return event
      }
      return nil
    }
  }

  private func observeStoreToolbarState() {
    tabSyncTask?.cancel()
    tabSyncTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        guard let self else { return }
        let (tab, hasFatal) = withObservationTracking {
          (self.store.selectedTab, self.store.fatalError != nil)
        } onChange: { [weak self] in
          Task { @MainActor [weak self] in
            self?.syncToolbarSegmentedControl()
          }
        }
        self.applyToolbarSegmentedState(tab: tab, hasFatal: hasFatal)
        // Suspend until next change triggers sync; observation loop re-arms via syncToolbarSegmentedControl
        return
      }
    }
  }

  private func syncToolbarSegmentedControl() {
    let (tab, hasFatal) = withObservationTracking {
      (store.selectedTab, store.fatalError != nil)
    } onChange: { [weak self] in
      Task { @MainActor [weak self] in
        self?.syncToolbarSegmentedControl()
      }
    }
    applyToolbarSegmentedState(tab: tab, hasFatal: hasFatal)
  }

  private func applyToolbarSegmentedState(tab: HelperTab, hasFatal: Bool) {
    guard let item = settingsToolbarItem else { return }
    item.isHidden = hasFatal
    if tab == .settings {
      let cfg = NSImage.SymbolConfiguration(pointSize: 12.5, weight: .medium)
      item.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "返回主页")?
        .withSymbolConfiguration(cfg)
      item.label = "返回主页"
      item.toolTip = "返回主页 (⌘,)"
    } else {
      let cfg = NSImage.SymbolConfiguration(pointSize: 13.5, weight: .medium)
      item.image = NSImage(systemSymbolName: "ellipsis", accessibilityDescription: "设置与选项")?
        .withSymbolConfiguration(cfg)
      item.label = "设置"
      item.toolTip = "设置与选项 (⌘,)"
    }
  }

  private func setupAutoRefreshObservers() {
    let wsCenter = NSWorkspace.shared.notificationCenter
    let onWorkspaceEvent: @Sendable (Notification) -> Void = { [weak self] note in
      guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
            app.bundleIdentifier == "design.elyx.app" else { return }
      Task { @MainActor [weak self] in
        self?.store.requestAutoRefresh(delayMs: 250)
      }
    }
    workspaceObservers.append(
      wsCenter.addObserver(forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: .main, using: onWorkspaceEvent)
    )
    workspaceObservers.append(
      wsCenter.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main, using: onWorkspaceEvent)
    )

    let appObserver = NotificationCenter.default.addObserver(
      forName: NSApplication.didBecomeActiveNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.store.requestAutoRefresh(delayMs: 150)
      }
    }
    appObservers.append(appObserver)
  }

  private func removeAutoRefreshObservers() {
    let wsCenter = NSWorkspace.shared.notificationCenter
    for token in workspaceObservers { wsCenter.removeObserver(token) }
    workspaceObservers.removeAll()
    for token in appObservers { NotificationCenter.default.removeObserver(token) }
    appObservers.removeAll()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    false
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    showMainWindow()
    return true
  }

  private func showMainWindow() {
    guard shutdownPhase == .idle else { return }
    if let win = window {
      if win.isMiniaturized {
        win.deminiaturize(nil)
      }
      win.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
      store.requestAutoRefresh(delayMs: 100)
    } else {
      setupWindow()
    }
  }

  private func usableAlertWindow(preferred: NSWindow?) -> NSWindow? {
    for candidate in [preferred, window].compactMap({ $0 }) {
      if candidate.isVisible {
        return candidate
      }
    }
    return nil
  }

  func windowWillClose(_ notification: Notification) {
    guard let closing = notification.object as? NSWindow else { return }
    if window === closing {
      window = nil
    }
  }

  private func finishTermination(forceKillBackend: Bool) {
    if forceKillBackend {
      store.forceTerminateBackend()
    }
    shutdownPhase = .completed
    drainTask = nil
    if let app = pendingTerminateApp {
      pendingTerminateApp = nil
      app.reply(toApplicationShouldTerminate: true)
    } else {
      NSApp.terminate(nil)
    }
  }

  /// Single unified drain runner shared by ⌘Q / Dock Quit and "继续等待" re-entry.
  private func beginOrContinueDrain(hostWindow: NSWindow?) {
    if shutdownPhase == .draining || shutdownPhase == .completed {
      return
    }
    shutdownPhase = .draining
    let task = Task { @MainActor [weak self] in
      guard let self else { return ShutdownOutcome.exited }
      return await self.store.gracefulShutdown()
    }
    drainTask = task
    Task { @MainActor [weak self] in
      let outcome = await task.value
      guard let self else { return }
      self.drainTask = nil
      if outcome == .exited {
        self.finishTermination(forceKillBackend: false)
        return
      }
      self.shutdownPhase = .awaitingTimeoutDecision
      let alertWindow = self.usableAlertWindow(preferred: hostWindow)
      self.presentDrainTimedOutAlert(
        for: alertWindow,
        onForceQuit: { [weak self] in
          self?.finishTermination(forceKillBackend: true)
        },
        onKeepWaiting: { [weak self] in
          self?.beginOrContinueDrain(hostWindow: alertWindow)
        }
      )
    }
  }

  private func presentDrainTimedOutAlert(
    for window: NSWindow?,
    onForceQuit: @escaping () -> Void,
    onKeepWaiting: @escaping () -> Void
  ) {
    let alert = NSAlert()
    alert.alertStyle = .critical
    alert.messageText = "后台事务尚未完成"
    alert.informativeText = "本地服务仍在收尾当前事务。建议继续等待；强行退出可能留下待恢复事务（下次启动可自动修复）。"
    alert.addButton(withTitle: "继续等待")
    alert.addButton(withTitle: "强制退出")
    let handleResponse: (NSApplication.ModalResponse) -> Void = { response in
      if response == .alertSecondButtonReturn {
        onForceQuit()
      } else {
        onKeepWaiting()
      }
    }
    if let window {
      alert.beginSheetModal(for: window, completionHandler: handleResponse)
    } else {
      handleResponse(alert.runModal())
    }
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    switch shutdownPhase {
    case .completed:
      return true
    case .awaitingTransactionDecision, .draining, .awaitingTimeoutDecision:
      return false
    case .idle:
      // Standard macOS behavior: closing the window hides it to the Dock while keeping background tasks & service alive;
      // clicking the Dock icon reopens immediately, and ⌘Q triggers graceful drain & termination.
      store.cancelRestoreConfirmation()
      sender.orderOut(nil)
      return false
    }
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    switch shutdownPhase {
    case .completed:
      return .terminateNow
    case .awaitingTransactionDecision, .draining, .awaitingTimeoutDecision:
      pendingTerminateApp = sender
      return .terminateLater
    case .idle:
      if store.isTransactionRunning {
        shutdownPhase = .awaitingTransactionDecision
        pendingTerminateApp = sender
        if let win = window, !win.isVisible {
          if win.isMiniaturized { win.deminiaturize(nil) }
          win.makeKeyAndOrderFront(nil)
          NSApp.activate(ignoringOtherApps: true)
        }
        let host = usableAlertWindow(preferred: window)
        presentTransactionInProgressAlert(for: host) { [weak self] shouldQuitAfterDrain in
          guard let self else {
            sender.reply(toApplicationShouldTerminate: false)
            return
          }
          guard shouldQuitAfterDrain else {
            self.shutdownPhase = .idle
            let appToReply = self.pendingTerminateApp ?? sender
            self.pendingTerminateApp = nil
            appToReply.reply(toApplicationShouldTerminate: false)
            return
          }
          self.beginOrContinueDrain(hostWindow: host)
        }
        return .terminateLater
      }
      pendingTerminateApp = sender
      beginOrContinueDrain(hostWindow: usableAlertWindow(preferred: window))
      return .terminateLater
    }
  }

  private func presentTransactionInProgressAlert(
    for window: NSWindow?,
    completion: @escaping (Bool) -> Void
  ) {
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = "正在执行汉化、还原或修复操作"
    alert.informativeText = "强行中断可能导致副本处于中间状态。是否等待当前操作安全完成后再自动退出？"
    alert.addButton(withTitle: "继续留在界面")
    alert.addButton(withTitle: "等待完成后退出")
    let handleResponse: (NSApplication.ModalResponse) -> Void = { response in
      completion(response == .alertSecondButtonReturn)
    }
    if let window {
      alert.beginSheetModal(for: window, completionHandler: handleResponse)
    } else {
      handleResponse(alert.runModal())
    }
  }

  func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
    if menuItem.action == #selector(handleRefresh(_:)) {
      return !store.isLocked
    }
    if menuItem.action == #selector(handleCheckForUpdates(_:)) {
      return store.fatalError == nil && !store.isShuttingDown && shutdownPhase == .idle
    }
    return true
  }

  private func setupMainMenu() {
    let mainMenu = NSMenu()

    let appMenuItem = NSMenuItem()
    mainMenu.addItem(appMenuItem)
    let appMenu = NSMenu()
    appMenu.addItem(
      withTitle: "设置…",
      action: #selector(handleToggleSettings(_:)),
      keyEquivalent: ","
    )
    appMenu.addItem(
      withTitle: "检查更新…",
      action: #selector(handleCheckForUpdates(_:)),
      keyEquivalent: ""
    )
    appMenu.addItem(
      withTitle: "刷新状态",
      action: #selector(handleRefresh(_:)),
      keyEquivalent: "r"
    )
    appMenu.addItem(NSMenuItem.separator())
    appMenu.addItem(
      withTitle: "退出 Elyx 汉化助手",
      action: #selector(NSApplication.terminate(_:)),
      keyEquivalent: "q"
    )
    appMenuItem.submenu = appMenu

    let viewMenuItem = NSMenuItem()
    mainMenu.addItem(viewMenuItem)
    let viewMenu = NSMenu(title: "视图")
    viewMenu.addItem(withTitle: "主页", action: #selector(showOverviewTab(_:)), keyEquivalent: "1")
    viewMenu.addItem(withTitle: "设置", action: #selector(showSettingsTab(_:)), keyEquivalent: "2")
    viewMenuItem.submenu = viewMenu

    let editMenuItem = NSMenuItem()
    mainMenu.addItem(editMenuItem)
    let editMenu = NSMenu(title: "编辑")
    editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editMenuItem.submenu = editMenu

    let windowMenuItem = NSMenuItem()
    mainMenu.addItem(windowMenuItem)
    let windowMenu = NSMenu(title: "窗口")
    windowMenu.addItem(withTitle: "显示主窗口", action: #selector(handleShowMainWindow(_:)), keyEquivalent: "0")
    windowMenu.addItem(NSMenuItem.separator())
    windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.miniaturize(_:)), keyEquivalent: "m")
    windowMenuItem.submenu = windowMenu

    NSApp.mainMenu = mainMenu
  }

  @objc private func handleShowMainWindow(_ sender: Any?) {
    showMainWindow()
  }

  @objc private func handleRefresh(_ sender: Any?) {
    store.requestManualRefresh()
  }

  @objc private func handleCheckForUpdates(_ sender: Any?) {
    guard store.fatalError == nil, !store.isShuttingDown, shutdownPhase == .idle else { return }
    showSettingsTab(sender)
    store.updateChecker.checkForUpdates(userInitiated: true)
  }

  @objc private func showOverviewTab(_ sender: Any?) {
    if window?.isVisible != true {
      showMainWindow()
    }
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    withAnimation(HelperMotion.tabSpring(reduceMotion: reduceMotion)) {
      store.selectedTab = .overview
    }
  }

  @objc private func showSettingsTab(_ sender: Any?) {
    if window?.isVisible != true {
      showMainWindow()
    }
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    withAnimation(HelperMotion.tabSpring(reduceMotion: reduceMotion)) {
      store.selectedTab = .settings
    }
  }

  private func setupWindow() {
    let rect = NSRect(x: 0, y: 0, width: 460, height: 520)
    let win = NSWindow(
      contentRect: rect,
      styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    // Required under ARC/Swift so closing the window never double-releases alongside `windowWillClose` clearing references
    win.isReleasedWhenClosed = false
    let toolbar = NSToolbar(identifier: "ElyxHelperUnifiedToolbar")
    toolbar.delegate = self
    toolbar.displayMode = .iconOnly
    win.toolbar = toolbar
    win.toolbarStyle = .unified
    win.title = "Elyx 汉化助手"
    win.titlebarAppearsTransparent = true
    win.titleVisibility = .hidden
    win.titlebarSeparatorStyle = .none
    win.isMovableByWindowBackground = true
    win.delegate = self

    let hosting = NSHostingView(rootView: ElyxHelperRootView(store: store))
    hosting.frame = rect
    hosting.autoresizingMask = [.width, .height]
    win.contentView = hosting
    win.center()
    win.makeKeyAndOrderFront(nil)

    self.window = win
    store.attachWindow(win)
    NSApp.activate(ignoringOtherApps: true)
  }

  // MARK: - NSToolbarDelegate

  func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
    [.flexibleSpace, .toggleSettings]
  }

  func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
    [.flexibleSpace, .toggleSettings]
  }

  @objc private func handleToggleSettings(_ sender: Any?) {
    if window?.isVisible != true {
      showMainWindow()
    }
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    withAnimation(HelperMotion.tabSpring(reduceMotion: reduceMotion)) {
      store.selectedTab = store.selectedTab == .settings ? .overview : .settings
    }
  }

  func toolbar(
    _ toolbar: NSToolbar,
    itemForItemIdentifier itemIdentifier: NSToolbarItem.Identifier,
    willBeInsertedIntoToolbar flag: Bool
  ) -> NSToolbarItem? {
    guard itemIdentifier == .toggleSettings else { return nil }
    let item = NSToolbarItem(itemIdentifier: itemIdentifier)
    item.isBordered = true
    item.target = self
    item.action = #selector(handleToggleSettings(_:))
    self.settingsToolbarItem = item
    applyToolbarSegmentedState(tab: store.selectedTab, hasFatal: store.fatalError != nil)
    return item
  }
}

@main
struct ElyxZhHelperMain {
  @MainActor
  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let delegate = ElyxGuiAppDelegate()
    app.delegate = delegate
    withExtendedLifetime(delegate) {
      app.run()
    }
  }
}
