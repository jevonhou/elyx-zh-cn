import AppKit
import SwiftUI

enum DrainTimeoutAction: Equatable {
  case waitMore
  case forceQuit

  static func resolve(response: NSApplication.ModalResponse) -> DrainTimeoutAction {
    response == .alertSecondButtonReturn ? .forceQuit : .waitMore
  }
}

@MainActor
final class ElyxGuiAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuItemValidation {
  private enum ShutdownPhase {
    case idle
    case awaitingTransactionDecision
    case draining
    case awaitingTimeoutDecision
    case completed
  }

  private var window: NSWindow?
  private var fatalSyncTask: Task<Void, Never>?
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
    observeFatalErrorState()
    store.start()
  }

  func applicationWillTerminate(_ notification: Notification) {
    fatalSyncTask?.cancel()
    fatalSyncTask = nil
    if let escapeMonitor { NSEvent.removeMonitor(escapeMonitor) }
    removeAutoRefreshObservers()
  }

  // Handle Escape cleanly layer-by-layer: inner Logs view -> Settings sheet -> inline restore confirmation,
  // while leaving nested NSOpenPanel / termination alerts to AppKit.
  private func installEscapeHandler() {
    escapeMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      guard event.keyCode == 53,
            event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty,
            let self, self.shutdownPhase == .idle, !self.store.isPresentingOpenPanel,
            let window = self.window,
            let target = event.window ?? NSApp.keyWindow else { return event }

      if self.store.showingSettingsSheet,
         let sheet = window.attachedSheet,
         (target === sheet || target === window),
         sheet.attachedSheet == nil {
        if !event.isARepeat {
          if self.store.showingLogsInSettings {
            self.store.showingLogsInSettings = false
          } else {
            self.store.showingSettingsSheet = false
          }
        }
        return nil
      }

      if target === window, window.attachedSheet == nil, self.store.showingRestoreConfirm {
        if !event.isARepeat { self.store.cancelRestoreConfirmation() }
        return nil
      }

      return event
    }
  }

  private func observeFatalErrorState() {
    fatalSyncTask?.cancel()
    fatalSyncTask = Task { @MainActor [weak self] in
      guard let self else { return }
      self.syncFatalErrorState()
    }
  }

  private func syncFatalErrorState() {
    let hasFatal = withObservationTracking {
      store.fatalError != nil
    } onChange: { [weak self] in
      Task { @MainActor [weak self] in
        self?.syncFatalErrorState()
      }
    }
    if hasFatal {
      store.showingSettingsSheet = false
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
      store.requestAutoRefresh(delayMs: 0)
    } else {
      setupWindow()
    }
  }

  private func ensureMainWindowForAlert() -> NSWindow {
    if window == nil {
      setupWindow()
    }
    guard let win = window else {
      preconditionFailure("Main window must exist after setupWindow()")
    }
    if win.isMiniaturized {
      win.deminiaturize(nil)
    }
    win.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    return win
  }

  private func containsUserFilePanel(_ sheet: NSWindow) -> Bool {
    var cursor: NSWindow? = sheet
    while let current = cursor {
      if current is NSOpenPanel || current is NSSavePanel {
        return true
      }
      cursor = current.attachedSheet
    }
    return false
  }

  private func prepareAlertHostWindow() async -> NSWindow {
    store.showingSettingsSheet = false
    let initial = ensureMainWindowForAlert()

    // Wait up to ~1.5s for any SwiftUI settings sheet to finish dismissing cleanly.
    for _ in 0..<60 {
      let current = window ?? initial
      if current.attachedSheet == nil { break }
      try? await Task.sleep(for: .milliseconds(25))
    }

    let current = window ?? initial
    if let lingeringSheet = current.attachedSheet, !containsUserFilePanel(lingeringSheet) {
      current.endSheet(lingeringSheet, returnCode: .cancel)
      for _ in 0..<8 {
        if current.attachedSheet == nil { break }
        try? await Task.sleep(for: .milliseconds(25))
      }
    }

    return ensureMainWindowForAlert()
  }

  private func replyPendingTermination(_ shouldTerminate: Bool) {
    guard let app = pendingTerminateApp else { return }
    pendingTerminateApp = nil
    app.reply(toApplicationShouldTerminate: shouldTerminate)
  }

  private func finishTermination(forceKill: Bool) {
    guard shutdownPhase != .completed else { return }
    if forceKill {
      store.forceTerminateBackend()
    }
    shutdownPhase = .completed
    drainTask = nil
    store.showingSettingsSheet = false
    if pendingTerminateApp != nil {
      replyPendingTermination(true)
    } else {
      NSApp.terminate(nil)
    }
  }

  /// Single unified drain runner shared by ⌘Q / Dock Quit and "继续等待" re-entry.
  private func beginOrContinueDrain() {
    if shutdownPhase == .draining || shutdownPhase == .completed {
      return
    }
    store.showingSettingsSheet = false
    shutdownPhase = .draining
    let task = Task { @MainActor [weak self] in
      guard let self else { return ShutdownOutcome.exited }
      return await self.store.gracefulShutdown()
    }
    drainTask = task

    Task { @MainActor [weak self] in
      let outcome = await task.value
      guard let self else { return }
      if outcome == .exited {
        self.finishTermination(forceKill: false)
        return
      }
      self.shutdownPhase = .awaitingTimeoutDecision
      let host = await self.prepareAlertHostWindow()
      guard self.shutdownPhase == .awaitingTimeoutDecision else { return }
      self.presentDrainTimedOutAlert(
        for: host,
        onWaitMore: { [weak self] in
          self?.beginOrContinueDrain()
        },
        onForceQuit: { [weak self] in
          self?.finishTermination(forceKill: true)
        }
      )
    }
  }

  private func presentDrainTimedOutAlert(
    for window: NSWindow,
    onWaitMore: @escaping () -> Void,
    onForceQuit: @escaping () -> Void
  ) {
    let alert = NSAlert()
    alert.alertStyle = .critical
    alert.messageText = "后台任务仍在安全收尾"
    alert.informativeText = "本地服务尚未在等待时间内完成排空，强行退出可能让副本停留在中间状态。是否继续等待？"
    alert.addButton(withTitle: "继续等待")
    alert.addButton(withTitle: "强行退出")
    alert.beginSheetModal(for: window) { response in
      switch DrainTimeoutAction.resolve(response: response) {
      case .forceQuit:
        onForceQuit()
      case .waitMore:
        onWaitMore()
      }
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
      store.showingSettingsSheet = false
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
      pendingTerminateApp = sender
      if store.isTransactionRunning {
        shutdownPhase = .awaitingTransactionDecision
        Task { @MainActor [weak self] in
          await self?.negotiateTransactionBeforeTermination()
        }
        return .terminateLater
      }
      beginOrContinueDrain()
      return .terminateLater
    }
  }

  private func negotiateTransactionBeforeTermination() async {
    let host = await prepareAlertHostWindow()
    guard shutdownPhase == .awaitingTransactionDecision else { return }
    guard store.isTransactionRunning else {
      beginOrContinueDrain()
      return
    }
    presentTransactionInProgressAlert(for: host) { [weak self] shouldQuitAfterDrain in
      guard let self, self.shutdownPhase == .awaitingTransactionDecision else { return }
      guard shouldQuitAfterDrain else {
        self.shutdownPhase = .idle
        self.replyPendingTermination(false)
        return
      }
      self.beginOrContinueDrain()
    }
  }

  private func presentTransactionInProgressAlert(
    for window: NSWindow,
    completion: @escaping (Bool) -> Void
  ) {
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = "正在执行汉化、还原或修复操作"
    alert.informativeText = "强行中断可能导致副本处于中间状态。是否等待当前操作安全完成后再自动退出？"
    alert.addButton(withTitle: "继续留在界面")
    alert.addButton(withTitle: "等待完成后退出")
    alert.beginSheetModal(for: window) { response in
      completion(response == .alertSecondButtonReturn)
    }
  }

  func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
    if menuItem.action == #selector(handleRefresh(_:)) {
      return !store.isLocked
    }
    if menuItem.action == #selector(handleShowOverview(_:)) {
      return !store.isPresentingOpenPanel
    }
    if menuItem.action == #selector(handleCheckForUpdates(_:))
        || menuItem.action == #selector(handleToggleSettings(_:))
        || menuItem.action == #selector(handleOpenSettings(_:)) {
      return store.fatalError == nil && !store.isShuttingDown && shutdownPhase == .idle && !store.isPresentingOpenPanel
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
    viewMenu.addItem(withTitle: "主页", action: #selector(handleShowOverview(_:)), keyEquivalent: "1")
    viewMenu.addItem(withTitle: "设置", action: #selector(handleOpenSettings(_:)), keyEquivalent: "2")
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

  @objc private func handleShowOverview(_ sender: Any?) {
    guard !store.isPresentingOpenPanel else { return }
    showMainWindow()
    if window?.attachedSheet?.attachedSheet == nil {
      store.showingSettingsSheet = false
    }
  }

  @objc private func handleToggleSettings(_ sender: Any?) {
    guard store.fatalError == nil, !store.isShuttingDown, shutdownPhase == .idle, !store.isPresentingOpenPanel else { return }
    if window?.isVisible != true {
      showMainWindow()
    }
    if store.showingSettingsSheet {
      if window?.attachedSheet?.attachedSheet == nil {
        store.showingSettingsSheet = false
      }
    } else {
      store.showingLogsInSettings = false
      store.showingSettingsSheet = true
    }
  }

  @objc private func handleOpenSettings(_ sender: Any?) {
    guard store.fatalError == nil, !store.isShuttingDown, shutdownPhase == .idle, !store.isPresentingOpenPanel else { return }
    if window?.isVisible != true {
      showMainWindow()
    }
    store.showingLogsInSettings = false
    store.showingSettingsSheet = true
  }

  @objc private func handleRefresh(_ sender: Any?) {
    store.requestManualRefresh()
  }

  @objc private func handleCheckForUpdates(_ sender: Any?) {
    guard store.fatalError == nil, !store.isShuttingDown, shutdownPhase == .idle, !store.isPresentingOpenPanel else { return }
    if window?.isVisible != true {
      showMainWindow()
    }
    store.showingLogsInSettings = false
    store.showingSettingsSheet = true
    store.updateChecker.checkForUpdates(userInitiated: true)
  }

  private func setupWindow() {
    let rect = NSRect(x: 0, y: 0, width: 460, height: 500)
    let win = NSWindow(
      contentRect: rect,
      styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    // Retain the window under ARC across hide/reopen cycles driven by `windowShouldClose`.
    win.isReleasedWhenClosed = false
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
}

#if !TESTING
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
#endif
