import AppKit
import Foundation
import Observation

@MainActor
@Observable
final class HelperStore {
  var selectedTab: HelperTab = .overview {
    didSet {
      if selectedTab != .overview { cancelRestoreConfirmation() }
      if selectedTab != .settings, incompleteCheck == .finished { incompleteCheck = .idle }
      if let fb = feedback, fb.isTransient || (fb.scopeTab != nil && fb.scopeTab != selectedTab) {
        feedbackDismissTask?.cancel()
        feedbackDismissTask = nil
        feedback = nil
      }
    }
  }
  var dashboard: GuiDashboardState?
  var activeJob: GuiActiveJob?
  var busyAction: String?
  var isBooting = true
  var isRefreshing = false
  var isBlockingRefresh = false
  var isDesktopActionRunning = false
  var isShuttingDown = false
  var fatalError: String?
  var fatalTechnicalDetail: String?

  var sourcePath = ""
  var destPath = ""
  var feedback: FeedbackMessage?
  private var activityLog = ActivityLog()
  var logs: [LogEntry] { activityLog.entries }

  var showingRestoreConfirm: Bool { pendingRestoreTarget != nil }
  enum IncompleteCheck { case idle, checking, finished }
  private(set) var incompleteCheck = IncompleteCheck.idle
  var showingLogsSheet = false
  let updateChecker = UpdateChecker()

  private struct PendingRestoreTarget {
    let destinationAppPath: String
    let expectedTransactionId: String
  }

  private struct PendingRefreshRequest {
    let message: FeedbackMessage?
    let checkIncompleteOnly: Bool
    let fromPoll: Bool
    let generation: Int
    var forceBlocking = false
  }

  private struct TerminalEventRecord {
    let jobId: String
    let action: String
    let status: String
    let error: String?
    let receivedAt: Date
  }

  private let client: BackendClient
  private var sseTask: Task<Void, Never>?
  private var pollTask: Task<Void, Never>?
  private var autoRefreshDebounceTask: Task<Void, Never>?
  private var activeRefreshTask: Task<Void, Never>?
  var feedbackDismissTask: Task<Void, Never>?
  private var deferredAutoRefresh = false
  private var pollGeneration = 0
  private var sessionGeneration = 0
  private var refreshSequence = 0
  private var activeCommand: CommandStart?
  private var reconcilingCommand: (command: CommandStart, jobId: String?)?
  private var recentTerminalEvent: TerminalEventRecord?
  private var pendingRestoreTarget: PendingRestoreTarget?
  private var pendingRefresh: PendingRefreshRequest?
  weak var hostWindow: NSWindow?

  init(client: BackendClient) {
    self.client = client
    client.setUnexpectedExitHandler { [weak self] reason in
      Task { @MainActor [weak self] in
        self?.handleUnexpectedBackendExit(reason)
      }
    }
  }

  func attachWindow(_ window: NSWindow) {
    self.hostWindow = window
  }

  func start() {
    sessionGeneration += 1
    refreshSequence += 1
    let gen = sessionGeneration
    isBooting = true
    fatalError = nil
    fatalTechnicalDetail = nil
    pendingRefresh = nil
    Task {
      do {
        _ = try await client.start()
        guard gen == sessionGeneration, !isShuttingDown else { return }
        isBooting = false
        deferredAutoRefresh = false
        startEventStream(generation: gen)
        await refresh(fromPoll: false, generation: gen)
        guard gen == sessionGeneration, !isShuttingDown else { return }
        updateChecker.checkSilentlyIfNeeded()
      } catch {
        guard gen == sessionGeneration, !isShuttingDown else { return }
        isBooting = false
        setFatalError(summary: "本地服务未能正常启动，请检查 Node.js 24+ 运行环境后重试。", detail: error.localizedDescription)
        appendLog("启动失败：\(error.localizedDescription)", isError: true)
      }
    }
  }

  private func setFatalError(summary: String, detail: String) {
    fatalError = summary
    let trimmed = detail.trimmingCharacters(in: .whitespacesAndNewlines)
    fatalTechnicalDetail = (trimmed.isEmpty || trimmed == summary) ? nil : trimmed
  }

  func restartBackend() {
    guard !isShuttingDown else { return }
    sseTask?.cancel()
    pollTask?.cancel()
    pollTask = nil
    autoRefreshDebounceTask?.cancel()
    autoRefreshDebounceTask = nil
    activeRefreshTask?.cancel()
    activeRefreshTask = nil
    feedbackDismissTask?.cancel()
    feedbackDismissTask = nil
    deferredAutoRefresh = false
    pendingRefresh = nil
    cancelRestoreConfirmation()
    incompleteCheck = .idle
    dashboard = nil
    activeJob = nil
    busyAction = nil
    activeCommand = nil
    reconcilingCommand = nil
    isRefreshing = false
    isBlockingRefresh = false
    isDesktopActionRunning = false
    start()
  }

  func gracefulShutdown() async -> ShutdownOutcome {
    if !isShuttingDown {
      isShuttingDown = true
      sessionGeneration += 1
      refreshSequence += 1
      updateChecker.cancel(disableFutureChecks: true)
      pollTask?.cancel()
      pollTask = nil
      autoRefreshDebounceTask?.cancel()
      autoRefreshDebounceTask = nil
      activeRefreshTask?.cancel()
      activeRefreshTask = nil
      sseTask?.cancel()
      sseTask = nil
      deferredAutoRefresh = false
      pendingRefresh = nil
      reconcilingCommand = nil
    }
    return await client.gracefulShutdown()
  }

  func forceTerminateBackend() {
    client.forceTerminateBackend()
  }

  private func handleUnexpectedBackendExit(_ reason: String) {
    guard !isShuttingDown else { return }
    sessionGeneration += 1
    refreshSequence += 1
    pollTask?.cancel()
    pollTask = nil
    autoRefreshDebounceTask?.cancel()
    autoRefreshDebounceTask = nil
    activeRefreshTask?.cancel()
    activeRefreshTask = nil
    feedbackDismissTask?.cancel()
    feedbackDismissTask = nil
    sseTask?.cancel()
    sseTask = nil
    deferredAutoRefresh = false
    pendingRefresh = nil
    cancelRestoreConfirmation()
    incompleteCheck = .idle
    dashboard = nil
    activeJob = nil
    busyAction = nil
    activeCommand = nil
    reconcilingCommand = nil
    isRefreshing = false
    isBlockingRefresh = false
    isDesktopActionRunning = false
    setFatalError(summary: "本地服务已意外断开，可尝试重新启动。", detail: reason)
    appendLog("本地服务异常退出：\(reason)", isError: true)
  }

  var isTransactionRunning: Bool {
    if let job = activeJob, ["apply", "restore", "recover"].contains(job.action) {
      return true
    }
    if let cmd = activeCommand, ["apply", "restore", "recover"].contains(cmd.action) {
      return true
    }
    return false
  }

  var isBusy: Bool {
    busyAction != nil || activeJob != nil || isShuttingDown
  }

  var isLocked: Bool {
    isBusy || isBlockingRefresh || isDesktopActionRunning || incompleteCheck == .checking || isBooting || fatalError != nil
  }

  func clearLogs() {
    activityLog = ActivityLog()
  }

  private func appendLog(_ message: String, isError: Bool = false) {
    activityLog.append(message, isError: isError)
  }

  private func startEventStream(generation: Int) {
    sseTask?.cancel()
    sseTask = Task { [weak self] in
      guard let self else { return }
      for await event in client.progressEvents() {
        if Task.isCancelled || generation != self.sessionGeneration { break }
        handleProgressEvent(event, generation: generation)
      }
    }
  }

  private func handleProgressEvent(_ event: GuiProgressEvent, generation: Int) {
    guard generation == sessionGeneration else { return }
    if event.status == "running" {
      guard let date = Self.eventDate(event.timestamp) else { return }
      activityLog.record(event, at: date)
      guard dashboard != nil,
            activeCommand?.matches(event, at: date) == true || activeJob?.jobId == event.jobId else { return }
      if let job = activeJob, job.jobId == event.jobId, event.step <= job.step { return }
      activeJob = GuiActiveJob(
        jobId: event.jobId,
        action: event.action,
        step: event.step,
        totalSteps: event.totalSteps,
        label: event.label,
        detail: event.detail,
        startedAt: event.timestamp
      )
      cancelRestoreConfirmation()
      if activeCommand == nil && !isRefreshing {
        schedulePoll(generation: generation)
      }
    } else if event.status == "done" || event.status == "error" {
      let receivedAt = Self.eventDate(event.timestamp) ?? Date()
      let trackedCmd = activeCommand ?? reconcilingCommand?.command
      let trackedJobId = activeJob?.jobId ?? reconcilingCommand?.jobId
      if let cmd = trackedCmd, cmd.matches(event, at: receivedAt) || (trackedJobId != nil && trackedJobId == event.jobId) {
        recentTerminalEvent = TerminalEventRecord(
          jobId: event.jobId, action: event.action, status: event.status,
          error: event.error, receivedAt: receivedAt
        )
        activityLog.bind(event.jobId, to: cmd.id)
        return
      }
      if activeCommand == nil && activeJob?.jobId == event.jobId {
        activeJob = nil
        if let err = event.error {
          appendLog(err, isError: true)
        }
        Task {
          await refresh(
            message: event.error != nil ? FeedbackMessage(text: "操作失败，详情见运行日志。", isWarning: true) : nil,
            fromPoll: false,
            generation: generation
          )
        }
      }
    }
  }

  private func schedulePoll(generation: Int? = nil) {
    let targetGen = generation ?? sessionGeneration
    guard targetGen == sessionGeneration, !isShuttingDown else { return }
    pollGeneration += 1
    let currentPollGen = pollGeneration
    pollTask?.cancel()
    pollTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(2))
      guard let self,
            !Task.isCancelled,
            currentPollGen == self.pollGeneration,
            targetGen == self.sessionGeneration else { return }
      await self.refresh(fromPoll: true, generation: targetGen)
    }
  }

  func requestManualRefresh() {
    guard !isLocked else { return }
    autoRefreshDebounceTask?.cancel()
    autoRefreshDebounceTask = nil
    deferredAutoRefresh = false
    let gen = sessionGeneration
    _ = enqueueRefresh(PendingRefreshRequest(
      message: nil,
      checkIncompleteOnly: false,
      fromPoll: false,
      generation: gen
    ))
  }

  /// Debounced silent refresh triggered by macOS window activation or Elyx app launch/termination.
  /// Decoupled from `activeRefreshTask` so cancelling debounce never cancels an in-flight refresh queue.
  /// Also records events arriving during initial boot/first fetch (`dashboard == nil`) so they replay once ready.
  func requestAutoRefresh(delayMs: UInt64 = 350) {
    guard !isShuttingDown else { return }
    if isLocked || dashboard == nil {
      deferredAutoRefresh = true
      return
    }
    let gen = sessionGeneration
    autoRefreshDebounceTask?.cancel()
    autoRefreshDebounceTask = Task { [weak self] in
      if delayMs > 0 {
        try? await Task.sleep(for: .milliseconds(delayMs))
      }
      guard let self, !Task.isCancelled, gen == self.sessionGeneration, !self.isShuttingDown else { return }
      self.autoRefreshDebounceTask = nil
      if self.isLocked {
        self.deferredAutoRefresh = true
        return
      }
      _ = self.enqueueRefresh(PendingRefreshRequest(
        message: nil,
        checkIncompleteOnly: false,
        fromPoll: true,
        generation: gen
      ))
    }
  }

  func refresh(
    message: FeedbackMessage? = nil,
    fromPoll: Bool = false,
    generation: Int? = nil
  ) async {
    let gen = generation ?? sessionGeneration
    if isShuttingDown || gen != sessionGeneration { return }
    let runner = enqueueRefresh(PendingRefreshRequest(
      message: message, checkIncompleteOnly: false, fromPoll: fromPoll, generation: gen
    ))
    await runner?.value
  }

  private func enqueueRefresh(_ request: PendingRefreshRequest) -> Task<Void, Never>? {
    if isShuttingDown || request.generation != sessionGeneration { return nil }
    if let existing = pendingRefresh {
      pendingRefresh = PendingRefreshRequest(
        message: request.message ?? existing.message,
        checkIncompleteOnly: existing.checkIncompleteOnly || request.checkIncompleteOnly,
        fromPoll: existing.fromPoll && request.fromPoll,
        generation: request.generation,
        forceBlocking: existing.forceBlocking || request.forceBlocking
      )
    } else {
      pendingRefresh = request
    }
    if let running = activeRefreshTask {
      return running
    }
    let runner = Task { [weak self] in
      guard let self else { return }
      await self.drainRefreshQueue()
    }
    activeRefreshTask = runner
    return runner
  }

  private func drainRefreshQueue() async {
    while !isShuttingDown, !Task.isCancelled, let currentRequest = pendingRefresh {
      pendingRefresh = nil
      if currentRequest.generation != sessionGeneration { continue }
      if !currentRequest.fromPoll {
        pollGeneration += 1
        pollTask?.cancel()
        pollTask = nil
      }
      refreshSequence += 1
      let seq = refreshSequence
      let blocking = !currentRequest.fromPoll && (
        dashboard == nil || currentRequest.checkIncompleteOnly || currentRequest.message != nil || currentRequest.forceBlocking
      )
      isRefreshing = true
      if blocking {
        isBlockingRefresh = true
        cancelRestoreConfirmation()
      }
      if currentRequest.message == nil && !currentRequest.fromPoll { feedback = nil }

      let requestedSource = sourcePath.isEmpty ? nil : sourcePath
      let requestedDest = destPath.isEmpty ? nil : destPath

      do {
        let next = try await client.fetchDashboardState(appPath: requestedSource, outPath: requestedDest)
        if currentRequest.generation == sessionGeneration,
           !isShuttingDown,
           seq == refreshSequence,
           (!currentRequest.fromPoll || activeCommand == nil) {
          let prev = dashboard
          sourcePath = next.sourceApp.path
          if destPath.isEmpty || (next.managed.liveState != "missing" && next.managed.liveState != "none") {
            destPath = next.managed.destinationAppPath
          }

          if !next.sourceApp.compatible,
             next.sourceApp.compatibilityMessage != prev?.sourceApp.compatibilityMessage {
            appendLog(next.sourceApp.compatibilityMessage, isError: true)
          }
          if ["modified", "missing"].contains(next.managed.liveState),
             next.managed.detail != prev?.managed.detail {
            appendLog(next.managed.detail, isError: true)
          }

          dashboard = next
          activeJob = next.activeJob
          if incompleteCheck == .finished, prev?.managed.incompleteTransactions != next.managed.incompleteTransactions {
            incompleteCheck = .idle
          }
          if let target = pendingRestoreTarget,
             !next.capabilities.canRestore || target.expectedTransactionId != next.managed.lastTransactionId
               || target.destinationAppPath != next.managed.destinationAppPath {
            cancelRestoreConfirmation()
          }

          if currentRequest.checkIncompleteOnly {
            let count = next.managed.incompleteTransactions.count
            let msg = count > 0 ? "发现 \(count.groupedCount) 项未完成的操作" : "没有未完成的操作"
            incompleteCheck = selectedTab == .settings ? .finished : .idle
            appendLog(msg, isError: count > 0)
          } else if let msg = currentRequest.message {
            feedback = msg
          }

          if next.activeJob != nil && activeCommand == nil {
            schedulePoll(generation: currentRequest.generation)
          }
        }
      } catch {
        if currentRequest.generation == sessionGeneration,
           !isShuttingDown,
           !Task.isCancelled,
           seq == refreshSequence,
           (!currentRequest.fromPoll || activeCommand == nil) {
          dashboard = nil
          activeJob = nil
          incompleteCheck = .idle
          cancelRestoreConfirmation()
          appendLog("读取状态失败：\(error.localizedDescription)", isError: true)
          feedback = FeedbackMessage(text: "读取状态失败，详情见运行日志。", isWarning: true)
        }
      }

      isRefreshing = false
      if blocking {
        isBlockingRefresh = false
      }
    }

    activeRefreshTask = nil
    isRefreshing = false
    isBlockingRefresh = false

    if deferredAutoRefresh, !isLocked, !isShuttingDown, dashboard != nil {
      deferredAutoRefresh = false
      _ = enqueueRefresh(PendingRefreshRequest(message: nil, checkIncompleteOnly: false, fromPoll: true, generation: sessionGeneration))
    }
  }

  func runPrimaryAction() {
    let spec = primarySpec
    switch spec.command {
    case "refresh":
      requestManualRefresh()
    case "choose-dest":
      chooseDestinationFolder()
    case "apply":
      runApply(label: spec.buttonTitle)
    case "open-app":
      var body: [String: String] = [:]
      if !sourcePath.isEmpty { body["appPath"] = sourcePath }
      Task { await runQuickDesktopAction("open-app", label: spec.buttonTitle, body: body, refreshAfterMs: 650) }
    default:
      Task { await runCommand(spec.command, label: spec.buttonTitle) }
    }
  }

  func runSecondaryAction() {
    if dashboard?.capabilities.canQuitManaged == true {
      quitApp(target: "managed")
    }
  }

  func runReapplyFromSettings() {
    guard canReapplyLocalization else { return }
    selectedTab = .overview
    runApply(label: "重新汉化")
  }

  func runApply(label: String) {
    var body: [String: String] = [:]
    if !sourcePath.isEmpty { body["appPath"] = sourcePath }
    if !destPath.isEmpty { body["destinationAppPath"] = destPath }
    Task { await runCommand("apply", label: label, body: body) }
  }

  func quitApp(target: String) {
    var body: [String: String] = ["target": target]
    if target == "source" {
      let targetSource = dashboard?.capabilities.sourceRunningToQuitPath ?? sourcePath
      if !targetSource.isEmpty { body["appPath"] = targetSource }
    } else if !sourcePath.isEmpty {
      body["appPath"] = sourcePath
    }
    let label = target == "source" ? "退出原版" : "退出中文版"
    Task { await runQuickDesktopAction("quit-app", label: label, body: body, refreshAfterMs: 650) }
  }

  func revealInFinder() {
    Task { await runQuickDesktopAction("reveal", label: "在 Finder 中显示") }
  }

  /// Executes instant desktop shell actions (Finder reveal, app launch/activate, app quit)
  /// without hijacking the primary CTA into a progress pill.
  private func runQuickDesktopAction(
    _ endpoint: String, label: String, body: [String: String] = [:], refreshAfterMs: UInt64? = nil
  ) async {
    guard !isLocked, !isShuttingDown, dashboard != nil else { return }
    let gen = sessionGeneration
    isDesktopActionRunning = true
    cancelRestoreConfirmation()
    var delayToTrigger: UInt64?
    do {
      _ = try await client.postAction(endpoint, body: body)
      if gen == sessionGeneration, !isShuttingDown {
        appendLog("\(label)完成")
        delayToTrigger = refreshAfterMs
      }
    } catch {
      if gen == sessionGeneration, !isShuttingDown {
        appendLog("\(label)失败：\(error.localizedDescription)", isError: true)
        feedback = FeedbackMessage(text: "\(label)失败，详情见运行日志。", isWarning: true)
      }
    }
    guard gen == sessionGeneration else { return }
    isDesktopActionRunning = false
    guard !isShuttingDown, dashboard != nil else { return }
    if let delayMs = delayToTrigger {
      deferredAutoRefresh = false
      requestAutoRefresh(delayMs: delayMs)
    } else if deferredAutoRefresh, !isLocked {
      deferredAutoRefresh = false
      _ = enqueueRefresh(PendingRefreshRequest(message: nil, checkIncompleteOnly: false, fromPoll: true, generation: gen))
    }
  }

  func beginRestoreConfirmation() {
    guard selectedTab == .overview, canRestoreManaged,
          let managed = dashboard?.managed,
          !managed.destinationAppPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          let txId = managed.lastTransactionId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !txId.isEmpty else {
      cancelRestoreConfirmation()
      feedback = FeedbackMessage(text: "当前缺少受管副本快照信息，请刷新后重试。", isWarning: true)
      return
    }
    pendingRestoreTarget = PendingRestoreTarget(
      destinationAppPath: managed.destinationAppPath,
      expectedTransactionId: txId
    )
  }

  func cancelRestoreConfirmation() {
    pendingRestoreTarget = nil
  }

  func confirmRestoreToEnglish() {
    guard canRestoreManaged, let target = pendingRestoreTarget,
          !target.destinationAppPath.isEmpty,
          !target.expectedTransactionId.isEmpty else {
      cancelRestoreConfirmation()
      feedback = FeedbackMessage(text: "确认信息已失效，请重新点击「还原为英文」。", isWarning: true)
      return
    }
    cancelRestoreConfirmation()
    let body: [String: String] = [
      "destinationAppPath": target.destinationAppPath,
      "expectedTransactionId": target.expectedTransactionId,
    ]
    Task { await runCommand("restore", label: "还原为英文", body: body) }
  }

  func runVerifyCompatibility() {
    var body: [String: String] = [:]
    if !sourcePath.isEmpty { body["appPath"] = sourcePath }
    selectedTab = .overview
    Task { await runCommand("verify", label: "检查汉化兼容性", body: body) }
  }

  func checkIncompleteOperations() {
    guard !isLocked, dashboard != nil else { return }
    incompleteCheck = .checking
    _ = enqueueRefresh(PendingRefreshRequest(message: nil, checkIncompleteOnly: true, fromPoll: false, generation: sessionGeneration))
  }

  private func runCommand(_ endpoint: String, label: String, body: [String: String] = [:]) async {
    guard !isLocked, dashboard != nil else { return }
    let gen = sessionGeneration
    let command = CommandStart(action: endpoint)
    activeCommand = command
    activityLog.append("开始\(label)", start: command)
    refreshSequence += 1
    autoRefreshDebounceTask?.cancel()
    autoRefreshDebounceTask = nil
    pollGeneration += 1
    pollTask?.cancel()
    pollTask = nil
    busyAction = "正在\(label)"
    cancelRestoreConfirmation()

    let preTxId = dashboard?.managed.lastTransactionId
    let preLiveState = dashboard?.managed.liveState
    let preIncompleteCount = dashboard?.managed.incompleteTransactions.count ?? 0
    recentTerminalEvent = nil
    var nextFeedback: FeedbackMessage?
    var needsPostRefreshReconcile = false
    do {
      let data = try await client.postAction(endpoint, body: body)
      guard gen == sessionGeneration, activeCommand == command else { return }
      nextFeedback = try summarizeResult(endpoint: endpoint, label: label, data: data, commandID: command.id)
    } catch let clientErr as BackendClientError {
      guard gen == sessionGeneration, activeCommand == command else { return }
      if case .serverError(let detail) = clientErr {
        appendLog("\(label)失败：\(detail)", isError: true)
        nextFeedback = FeedbackMessage(text: "\(label)失败，详情见运行日志。", isWarning: true)
      } else {
        needsPostRefreshReconcile = true
      }
    } catch {
      guard gen == sessionGeneration, activeCommand == command else { return }
      needsPostRefreshReconcile = true
    }

    guard gen == sessionGeneration, activeCommand == command else { return }
    reconcilingCommand = needsPostRefreshReconcile ? (command, activeJob?.jobId) : nil
    busyAction = needsPostRefreshReconcile ? "正在核对操作结果" : "正在更新副本状态"
    activeJob = nil
    // Release command ownership before final refresh so poll takeover engages immediately if backend job is still active
    activeCommand = nil
    await refresh(message: nextFeedback, fromPoll: false, generation: gen)
    if gen == sessionGeneration, needsPostRefreshReconcile {
      reconcileUncertainCommand(
        endpoint: endpoint, label: label, preTxId: preTxId,
        preLiveState: preLiveState, preIncompleteCount: preIncompleteCount
      )
    }
    if gen == sessionGeneration {
      reconcilingCommand = nil
      recentTerminalEvent = nil
      busyAction = nil
      if deferredAutoRefresh, !isLocked, !isShuttingDown, dashboard != nil {
        deferredAutoRefresh = false
        _ = enqueueRefresh(PendingRefreshRequest(message: nil, checkIncompleteOnly: false, fromPoll: true, generation: gen))
      }
    }
  }

  private func reconcileUncertainCommand(
    endpoint: String, label: String, preTxId: String?, preLiveState: String?, preIncompleteCount: Int
  ) {
    func setOutcome(_ msg: String, isWarning: Bool) {
      appendLog(msg, isError: isWarning)
      feedback = FeedbackMessage(text: msg, isWarning: isWarning)
    }
    let terminal = recentTerminalEvent?.action == endpoint ? recentTerminalEvent : nil
    if let terminal, terminal.status == "error" {
      appendLog("\(label)失败：\(terminal.error ?? "服务端返回异常")", isError: true)
      feedback = FeedbackMessage(text: "\(label)失败，详情见运行日志。", isWarning: true)
      return
    }
    guard let post = dashboard?.managed else {
      return setOutcome("与本地服务连接中断，且无法刷新当前状态，请稍后重试。", isWarning: true)
    }
    if let terminal, terminal.status == "done", activeJob?.jobId == terminal.jobId { activeJob = nil }
    if endpoint == "verify" {
      return setOutcome("与本地服务连接中断，无法确认兼容性检查结果，请重新检查。", isWarning: true)
    }
    if activeJob?.action == endpoint {
      return setOutcome("与本地服务连接中断，正在继续跟踪后台任务进度。", isWarning: true)
    }
    if endpoint == "recover" {
      let remaining = post.incompleteTransactions.count
      if remaining > 0 {
        return setOutcome("仍有 \(remaining.groupedCount) 项未完成操作需人工检查，详情见运行日志。", isWarning: true)
      }
      if terminal?.status == "done" || preIncompleteCount > 0 {
        return setOutcome("未完成操作已全部清理完成。", isWarning: false)
      }
      return setOutcome("与本地服务连接中断，已重新同步当前状态，请确认结果。", isWarning: true)
    }
    let doneMsg = endpoint == "restore"
      ? "副本已还原为英文版，保留在原位置。再次汉化需另选位置。"
      : "\(label)已完成。"
    let stateConfirmedDone =
      (endpoint == "restore" && post.liveState == "none" && preLiveState != "none")
      || (endpoint == "apply" && post.liveState == "ok" && post.lastTransactionId != preTxId)
    if terminal?.status == "done" || stateConfirmedDone {
      setOutcome(doneMsg, isWarning: false)
    } else {
      setOutcome("与本地服务连接中断，已重新同步当前状态，请确认结果。", isWarning: true)
    }
  }

  private func summarizeResult(
    endpoint: String, label: String, data: Data, commandID: UUID
  ) throws -> FeedbackMessage? {
    func decode<T: Decodable>(_ type: T.Type) throws -> T {
      let envelope = try JSONDecoder().decode(ActionEnvelope<T>.self, from: data)
      activityLog.bind(envelope.jobId, to: commandID)
      return envelope.result
    }

    switch endpoint {
    case "verify":
      let result = try decode(VerifyOutcome.self)
      for err in result.errors {
        appendLog(err, isError: true)
      }
      if result.ok {
        let counts = "\(result.matchedRules.groupedCount) 条规则 / \(result.totalEdits.groupedCount) 处界面"
        let msg = "兼容性检查通过，可汉化 \(result.totalEdits.groupedCount) 处界面。"
        appendLog("兼容性检查通过（\(counts)）")
        return FeedbackMessage(text: msg, isWarning: false)
      }
      appendLog("兼容性检查未通过", isError: true)
      return FeedbackMessage(text: "兼容性检查未通过，详情见运行日志。", isWarning: true)
    case "recover":
      let result = try decode(RecoverOutcome.self)
      for line in result.logs {
        appendLog(line)
      }
      if !result.allResolved {
        let msg = "仍有 \(result.remainingIncompleteCount.groupedCount) 项未完成操作需人工检查，详情见运行日志。"
        appendLog(msg, isError: true)
        return FeedbackMessage(text: msg, isWarning: true)
      }
      let msg = result.logs.isEmpty ? "未发现需要修复的事务。" : "未完成操作已全部清理完成。"
      appendLog(msg)
      return FeedbackMessage(text: msg, isWarning: false)
    case "restore":
      _ = try decode(RestoreOutcome.self)
      let msg = "副本已还原为英文版，保留在原位置。再次汉化需另选位置。"
      appendLog(msg)
      return FeedbackMessage(text: msg, isWarning: false)
    case "apply":
      let result = try decode(ApplyOutcome.self)
      appendLog("已汉化 \(result.modifiedFiles.count.groupedCount) 个文件中的 \(result.totalEdits.groupedCount) 处界面")
      return nil
    default:
      appendLog("\(label)完成")
      return nil
    }
  }

  func applySelectedPath(source: String? = nil, destination: String? = nil) {
    refreshSequence += 1
    if let source { sourcePath = source }
    if let destination { destPath = destination }
    cancelRestoreConfirmation()
    isBlockingRefresh = true
    selectedTab = .overview
    _ = enqueueRefresh(PendingRefreshRequest(
      message: nil, checkIncompleteOnly: false, fromPoll: false, generation: sessionGeneration, forceBlocking: true
    ))
  }
}
