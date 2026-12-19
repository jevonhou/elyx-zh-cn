import AppKit
import Foundation
import SwiftUI
import UniformTypeIdentifiers

enum HelperTab: String, CaseIterable, Identifiable {
  case overview
  case settings

  var id: String { rawValue }
  var title: String {
    switch self {
    case .overview: return "主页"
    case .settings: return "设置"
    }
  }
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
  var isTransient = false
  var scopeTab: HelperTab? = nil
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
  static func tabSpring(reduceMotion: Bool) -> Animation? {
    reduceMotion ? .easeInOut(duration: 0.12) : .spring(response: 0.3, dampingFraction: 0.84)
  }

  static func stateSpring(reduceMotion: Bool) -> Animation? {
    reduceMotion ? .easeInOut(duration: 0.12) : .spring(response: 0.32, dampingFraction: 0.85)
  }

  static func crossfade(reduceMotion: Bool) -> Animation? {
    reduceMotion ? nil : .easeInOut(duration: 0.18)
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
    guard let cap = dashboard?.capabilities else { return false }
    return isManagedReady && cap.canApply && !cap.canQuitManaged && !isRepairingState
  }

  var canReapplyLocalization: Bool { !isLocked && showReapplyLocalization }

  var destinationChangeRestriction: String? {
    guard dashboard?.capabilities.canChangeDestination == false else { return nil }
    return "已有受管副本，暂时无法更改副本位置。"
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

  func showTransientFeedback(_ text: String, tab: HelperTab? = nil) {
    feedbackDismissTask?.cancel()
    let message = FeedbackMessage(
      text: text,
      isWarning: false,
      isTransient: true,
      scopeTab: tab ?? selectedTab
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
    showTransientFeedback("已复制\(label)路径", tab: .settings)
  }

  func copyAllLogs() {
    let joined = logs.map { "[\($0.timestamp)] \($0.message)" }.joined(separator: "\n")
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(joined, forType: .string)
    showTransientFeedback("已复制全部运行日志", tab: .settings)
  }

  func chooseSourceApp() {
    guard !isLocked else { return }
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
    guard !isLocked, destinationChangeRestriction == nil else { return }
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
    if let window = hostWindow {
      panel.beginSheetModal(for: window) { response in
        if response == .OK, let url = panel.url {
          onSelect(url)
        }
      }
    } else if panel.runModal() == .OK, let url = panel.url {
      onSelect(url)
    }
  }
}
