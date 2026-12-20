import AppKit
import Foundation
import SwiftUI
import UniformTypeIdentifiers

enum FeedbackScope {
  case overview
  case settings
}

enum StatusTone {
  case neutral
  case ok
  case warn
}

struct PrimaryDisplaySpec: Equatable {
  let headline: String
  let buttonTitle: String
  let command: String
  let symbol: String
  let enabled: Bool
  let hint: String?
}

struct FeedbackMessage: Equatable {
  let id = UUID()
  let text: String
  let isWarning: Bool
  var scope: FeedbackScope? = nil
}

extension Int {
  var groupedCount: String {
    formatted(.number.locale(Locale(identifier: "zh_CN")))
  }
}

struct CommandStart: Equatable {
  let id = UUID()
  let action: String
  let date = Date()

  func matches(_ event: GuiProgressEvent, at timestamp: Date) -> Bool {
    // The local service timestamps events to millisecond precision.
    action == event.action && timestamp.timeIntervalSince(date) > -0.001
  }
}

struct LogEntry: Identifiable, Equatable {
  let id = UUID()
  let timestamp: String
  let message: String
  let isError: Bool
  var start: CommandStart?
  var jobId: String?
  var step: Int?
}

@MainActor
struct ActivityLog {
  private(set) var entries: [LogEntry] = []
  private static let clock: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.dateFormat = "HH:mm:ss"
    return formatter
  }()

  mutating func append(_ message: String, isError: Bool = false, start: CommandStart? = nil) {
    guard !message.isEmpty else { return }
    let timestamp = Self.clock.string(from: start?.date ?? Date())
    entries.append(LogEntry(timestamp: timestamp, message: message, isError: isError, start: start))
    trim()
  }

  mutating func bind(_ jobId: String, to id: UUID) {
    guard let index = entries.lastIndex(where: { $0.start?.id == id }) else { return }
    entries[index].jobId = jobId
  }

  // HTTP and SSE are independent. Insert by stage after the command's start
  // entry, even when the result is already visible or a later command has begun.
  mutating func record(_ event: GuiProgressEvent, at date: Date) {
    guard event.step > 0, event.step <= event.totalSteps else { return }
    let anchor: Int
    if let known = entries.lastIndex(where: { $0.jobId == event.jobId && $0.start != nil }) {
      anchor = known
    } else {
      // Before the HTTP response (or after an error without an ID), match
      // the exclusive local command by action and the original event time.
      guard let index = entries.lastIndex(where: { $0.start?.matches(event, at: date) == true }),
            entries[index].jobId == nil else { return }
      entries[index].jobId = event.jobId
      anchor = index
    }
    // The last verify/recover event already describes the outcome. Only
    // the typed HTTP result owns that line, including its counts and errors.
    if event.step == event.totalSteps && ["verify", "recover"].contains(event.action) {
      return
    }
    var index = anchor + 1
    while index < entries.count, entries[index].jobId == event.jobId, let step = entries[index].step {
      if step == event.step { return }
      if step > event.step { break }
      index += 1
    }
    let label = event.action == "restore" && event.step == 3 ? "保存英文副本" : event.label
    let detail = event.detail.map { text in
      if event.action == "apply", event.step == 3,
         let count = Int(text.prefix(while: \.isNumber)) {
        return "（\(count.groupedCount) 处界面文案）"
      }
      return "（\(text)）"
    } ?? ""
    let entry = LogEntry(timestamp: Self.clock.string(from: date), message: label + detail,
                         isError: false, jobId: event.jobId, step: event.step)
    entries.insert(entry, at: index)
    trim()
  }

  private mutating func trim() {
    if entries.count > 200 { entries.removeFirst(entries.count - 200) }
  }
}

enum HelperMotion {
  static func stateSpring(reduceMotion: Bool) -> Animation? {
    reduceMotion ? .easeInOut(duration: 0.12) : .spring(response: 0.32, dampingFraction: 0.85)
  }

  static func crossfade(reduceMotion: Bool) -> Animation? {
    reduceMotion ? nil : .easeInOut(duration: 0.18)
  }
}

enum SourceValidationFormatter {
  static func format(source: GuiSourceAppState, catalogProfileId: String? = nil) -> String? {
    guard !source.compatible else { return nil }
    let raw = source.compatibilityMessage.trimmingCharacters(in: .whitespacesAndNewlines)

    if !source.exists {
      return "未找到官方 Elyx.app，请重新选择位置。"
    }
    if raw.contains("不能将中文副本设为官方原版") {
      return "不能将中文副本设为官方原版，请选择官方 Elyx.app。"
    }
    if raw.contains("所选应用不是官方 Elyx") || raw.localizedCaseInsensitiveContains("Bundle ID mismatch") {
      return "所选应用不是官方 Elyx，请选择官方 Elyx.app。"
    }
    if raw.hasPrefix("检查原版应用失败") || source.version == nil {
      if raw.localizedCaseInsensitiveContains("EACCES")
          || raw.localizedCaseInsensitiveContains("EPERM")
          || raw.localizedCaseInsensitiveContains("permission denied")
          || raw.localizedCaseInsensitiveContains("operation not permitted") {
        return "无法读取所选应用，请检查文件访问权限，详情见运行日志。"
      }
      if raw.localizedCaseInsensitiveContains("ENOENT")
          || raw.localizedCaseInsensitiveContains("app.asar")
          || raw.localizedCaseInsensitiveContains("Info.plist") {
        return "所选应用目录不完整，请确认选择完整官方 Elyx.app，详情见运行日志。"
      }
      return "无法读取所选应用，请检查应用完整性与文件权限，详情见运行日志。"
    }
    if !source.signatureOk || raw.contains("签名校验未通过") {
      return "官方应用签名校验未通过，为安全起见已阻止汉化。"
    }
    if raw.localizedCaseInsensitiveContains("Version mismatch")
        || raw.localizedCaseInsensitiveContains("Build mismatch") {
      let expected = extractExpectedVersion(from: raw) ?? extractVersion(fromProfileId: catalogProfileId)
      if let expected, let actual = source.version, !actual.isEmpty, actual != expected {
        return "当前仅适配 Elyx \(expected)，所选版本（\(actual)）暂不兼容。"
      }
      if let expected {
        return "当前仅适配 Elyx \(expected)，所选构建版本暂不兼容。"
      }
      return "当前词典暂不适配所选 Elyx 版本，详情见运行日志。"
    }
    if raw.localizedCaseInsensitiveContains("Arch mismatch") || raw.localizedCaseInsensitiveContains("OS mismatch") {
      return "所选应用架构与当前汉化包不匹配，请选择 Apple Silicon 官方原版。"
    }
    if raw.localizedCaseInsensitiveContains("SHA-256")
        || raw.localizedCaseInsensitiveContains("ElectronAsarIntegrity")
        || raw.localizedCaseInsensitiveContains("ASAR") {
      return "应用资源指纹不匹配，请确认使用完整官方原版，详情见运行日志。"
    }
    return "所选原版应用暂不兼容，详情见运行日志。"
  }

  private static func extractExpectedVersion(from raw: String) -> String? {
    let marker = "Version mismatch: expected \""
    guard let start = raw.range(of: marker)?.upperBound,
          let end = raw[start...].firstIndex(of: "\"") else { return nil }
    let value = String(raw[start..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
    return isSimpleVersionToken(value) ? value : nil
  }

  private static func extractVersion(fromProfileId profileId: String?) -> String? {
    guard let profileId else { return nil }
    for part in profileId.split(separator: "-") {
      let token = String(part)
      if isSimpleVersionToken(token) { return token }
    }
    return nil
  }

  private static func isSimpleVersionToken(_ value: String) -> Bool {
    let parts = value.split(separator: ".", omittingEmptySubsequences: false)
    return parts.count >= 2 && parts.count <= 4 && parts.allSatisfy { !$0.isEmpty && $0.allSatisfy(\.isNumber) }
  }
}

@MainActor
extension HelperStore {
  private static let stageLabels: [String: [String]] = [
    "apply": ["准备独立副本", "校验签名与规则", "备份并汉化", "校验并签名", "保存中文副本"],
    "restore": ["校验副本与快照", "还原并校验签名", "保存英文副本"],
    "verify": ["检查签名与规则", "整理检查结果"],
    "recover": ["检查并修复上次操作", "整理修复结果"],
  ]

  private static let isoFormatterWithFractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()

  private static let isoFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
  }()

  static func eventDate(_ value: String) -> Date? {
    isoFormatterWithFractional.date(from: value) ?? isoFormatter.date(from: value)
  }

  private static let displayDateFormatter: DateFormatter = {
    let df = DateFormatter()
    df.locale = Locale(identifier: "zh_CN")
    df.dateFormat = "yyyy年M月d日 HH:mm"
    return df
  }()

  var primarySpec: PrimaryDisplaySpec {
    guard let state = dashboard else {
      if isBooting || isRefreshing {
        return PrimaryDisplaySpec(
          headline: "正在检测 Elyx 状态",
          buttonTitle: "正在检测…",
          command: "refresh",
          symbol: "arrow.clockwise",
          enabled: false,
          hint: nil
        )
      }
      return PrimaryDisplaySpec(
        headline: "暂时无法确认 Elyx 状态",
        buttonTitle: "重新检测",
        command: "refresh",
        symbol: "arrow.clockwise",
        enabled: true,
        hint: "请稍后重试，详情见运行日志。"
      )
    }

    let cap = state.capabilities
    let action = cap.primaryAction
    let symbol: String
    switch action.command {
    case "open-app":
      symbol = "arrow.up.forward.app"
    case "apply":
      symbol = "globe"
    case "recover":
      symbol = "wrench.and.screwdriver"
    case "choose-dest":
      symbol = "folder.badge.plus"
    default:
      symbol = "arrow.clockwise"
    }

    return PrimaryDisplaySpec(
      headline: cap.headline,
      buttonTitle: action.label,
      command: action.command,
      symbol: symbol,
      enabled: action.enabled,
      hint: action.hint ?? action.disabledReason
    )
  }

  var subtitleText: String {
    guard let state = dashboard else {
      return (isBooting || isRefreshing) ? "简体中文" : "无法读取版本信息"
    }
    let version = state.managed.liveState == "ok"
      ? (state.managed.sourceVersion ?? state.sourceApp.version)
      : state.sourceApp.version
    if let version, !version.isEmpty {
      return "Elyx \(version) · 简体中文"
    }
    return "未检测到 Elyx 版本"
  }

  var sourceStatusDisplay: (text: String, tone: StatusTone) {
    guard let state = dashboard else {
      return ((isBooting || isRefreshing) ? "检测中" : "未确认", .neutral)
    }
    let src = state.sourceApp
    if state.capabilities.sourceRunningConflict { return ("运行中", .warn) }
    if src.compatible { return ("签名正常", .ok) }
    if !src.exists { return ("未找到", .warn) }
    if src.version == nil { return ("检查失败", .warn) }
    return (src.signatureOk ? "不兼容" : "签名异常", .warn)
  }

  var managedStatusDisplay: (text: String, tone: StatusTone) {
    guard let copy = dashboard?.managed else {
      return ((isBooting || isRefreshing) ? "检测中" : "未确认", .neutral)
    }
    if !copy.incompleteTransactions.isEmpty { return ("待修复", .warn) }
    if copy.destinationOccupiedByUnmanaged { return ("位置被占用", .warn) }
    if copy.destinationBlockedReason != nil { return ("位置不可用", .warn) }
    switch copy.liveState {
    case "ok":
      return (copy.running ? "运行中" : "已就绪", .ok)
    case "modified":
      return ("已被修改", .warn)
    case "missing":
      return ("未找到", .warn)
    default:
      return ("尚未生成", .neutral)
    }
  }

  var primaryDisabled: Bool { isLocked || !primarySpec.enabled }
  var sourceRunningConflict: Bool { dashboard?.capabilities.sourceRunningConflict == true }
  var isManagedReady: Bool { dashboard?.managed.liveState == "ok" }
  var canRevealManaged: Bool { dashboard?.capabilities.canReveal == true }
  var isRepairingState: Bool { primarySpec.command == "recover" }

  var showSecondaryRow: Bool {
    guard !isBusy, let cap = dashboard?.capabilities else { return false }
    return cap.canQuitManaged || (canRevealManaged && !isRepairingState)
  }

  var secondaryButtonTitle: String {
    "退出中文版"
  }

  var showSecondaryActionButton: Bool {
    dashboard?.capabilities.canQuitManaged == true
  }

  var showReapplyLocalization: Bool {
    canRevealManaged && !isRepairingState
  }

  var reapplyRestriction: String? {
    guard showReapplyLocalization, let dashboard else { return nil }
    let cap = dashboard.capabilities
    if isLocked { return "当前有正在执行的操作，请稍后再试。" }
    if dashboard.managed.liveState == "modified" {
      return "中文副本已被外部修改，请先核查后再重新汉化。"
    }
    if cap.canQuitManaged { return "请先退出正在运行的中文版，再重新汉化。" }
    if !cap.canApply { return "当前环境暂不支持重新汉化，请检查上方原版或副本状态。" }
    return nil
  }

  var canReapplyLocalization: Bool {
    guard let cap = dashboard?.capabilities else { return false }
    return !isLocked && isManagedReady && showReapplyLocalization && cap.canApply && !cap.canQuitManaged
  }

  var destinationChangeRestriction: String? {
    guard dashboard?.capabilities.canChangeDestination == false else { return nil }
    return "已有受管副本，暂时无法更改副本位置。"
  }

  var sourceValidationIssue: String? {
    guard let state = dashboard else { return nil }
    return SourceValidationFormatter.format(
      source: state.sourceApp,
      catalogProfileId: state.catalog.profileId
    )
  }

  var destinationValidationIssue: String? {
    let raw = dashboard?.capabilities.destinationConflictReason ?? dashboard?.managed.destinationBlockedReason
    guard let msg = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !msg.isEmpty else { return nil }
    return msg
  }

  var canRestoreManaged: Bool { !isLocked && dashboard?.capabilities.canRestore == true }
  var incompleteCount: Int { dashboard?.managed.incompleteTransactions.count ?? 0 }
  var incompleteCheckNote: String? {
    if incompleteCheck == .checking { return "正在检查…" }
    if incompleteCount > 0 { return "\(incompleteCount.groupedCount) 项，回主页修复" }
    return incompleteCheck == .finished ? "没有未完成的操作" : nil
  }
  var canVerifyCompatibility: Bool { !isLocked && dashboard?.capabilities.canVerify == true }

  var progressLabel: String {
    if isShuttingDown {
      return "正在等待当前事务安全结束…"
    }
    if let job = activeJob {
      if let labels = Self.stageLabels[job.action], job.step >= 1, job.step <= labels.count {
        return labels[job.step - 1]
      }
      return job.label
    }
    return busyAction ?? "正在处理…"
  }

  var progressStage: (counter: String, fraction: Double)? {
    guard !isShuttingDown, let job = activeJob,
          job.step > 0, job.step <= job.totalSteps else { return nil }
    // A running event marks the start of a stage, never its completion.
    let fraction = (Double(job.step) - 0.5) / Double(job.totalSteps)
    return ("\(job.step)/\(job.totalSteps)", fraction)
  }

  var sourceMetaText: String {
    guard let src = dashboard?.sourceApp else { return "待检测" }
    let parts = [src.version, src.arch, src.signatureOk ? "签名正常" : nil].compactMap { $0 }
    return parts.isEmpty ? "暂无信息" : parts.joined(separator: " · ")
  }

  var managedMetaText: String {
    guard let appliedAt = dashboard?.managed.appliedAt else { return "暂无记录" }
    if let date = Self.eventDate(appliedAt) {
      return Self.displayDateFormatter.string(from: date)
    }
    return appliedAt
  }

  var catalogSummaryText: String {
    guard let catalog = dashboard?.catalog else { return "待检测" }
    return "\(catalog.messageCount.groupedCount) 条语义 · \(catalog.editCount.groupedCount) 处界面"
  }

  func compactPath(_ raw: String) -> String {
    guard !raw.isEmpty else { return "默认位置" }
    let home = NSHomeDirectory()
    let shortHome = raw.hasPrefix(home + "/")
      ? "~/" + raw.dropFirst(home.count + 1)
      : raw
    if shortHome.count <= 28 { return shortHome }
    let pieces = shortHome.split(separator: "/")
    if pieces.count >= 2 {
      return "…/" + pieces.suffix(2).joined(separator: "/")
    }
    return shortHome
  }

  func showTransientFeedback(_ text: String, scope: FeedbackScope? = nil) {
    feedbackDismissTask?.cancel()
    let message = FeedbackMessage(
      text: text,
      isWarning: false,
      scope: scope ?? (showingSettingsSheet ? .settings : .overview)
    )
    feedback = message
    feedbackDismissTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(2))
      guard let self, !Task.isCancelled, self.feedback?.id == message.id else { return }
      withAnimation(.easeOut(duration: 0.2)) {
        self.feedback = nil
      }
      self.feedbackDismissTask = nil
    }
  }

  func copyPathToPasteboard(_ path: String, label: String) {
    guard !path.isEmpty else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(path, forType: .string)
    showTransientFeedback("已复制\(label)路径", scope: .settings)
  }

  func copyAllLogs() {
    let joined = logs.map { "[\($0.timestamp)] \($0.message)" }.joined(separator: "\n")
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(joined, forType: .string)
  }

  func chooseSourceApp() {
    guard !isLocked, !isPresentingOpenPanel else { return }
    let panel = NSOpenPanel()
    panel.title = "选择官方 Elyx.app"
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.treatsFilePackagesAsDirectories = false
    panel.allowedContentTypes = [.applicationBundle]
    panel.directoryURL = URL(fileURLWithPath: "/Applications")
    presentPanel(panel) { [weak self] url in
      self?.applySelectedPath(source: url.path)
    }
  }

  func chooseDestinationFolder() {
    guard !isLocked, !isPresentingOpenPanel, destinationChangeRestriction == nil else { return }
    let panel = NSOpenPanel()
    panel.title = "选择中文副本存放文件夹"
    panel.canChooseFiles = false
    panel.canChooseDirectories = true
    panel.canCreateDirectories = true
    panel.directoryURL = URL(
      fileURLWithPath: (NSHomeDirectory() as NSString).appendingPathComponent("Applications")
    )
    presentPanel(panel) { [weak self] url in
      var nextPath = url.path
      if !nextPath.hasSuffix(".app") {
        nextPath = (nextPath as NSString).appendingPathComponent("Elyx-zh.app")
      }
      self?.applySelectedPath(destination: nextPath)
    }
  }

  private func presentPanel(_ panel: NSOpenPanel, onSelect: @escaping (URL) -> Void) {
    guard !isPresentingOpenPanel else { return }
    isPresentingOpenPanel = true
    let handleCompletion: (NSApplication.ModalResponse) -> Void = { [weak self] response in
      guard let self else { return }
      if response == .OK, let url = panel.url {
        self.finishOpenPanelPresentation(willRefreshImmediately: true)
        onSelect(url)
      } else {
        self.finishOpenPanelPresentation(willRefreshImmediately: false)
      }
    }
    let targetWindow = hostWindow?.attachedSheet ?? hostWindow
    if let window = targetWindow {
      panel.beginSheetModal(for: window, completionHandler: handleCompletion)
    } else {
      handleCompletion(panel.runModal())
    }
  }
}
