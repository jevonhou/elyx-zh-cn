import SwiftUI

struct SettingsModalSheetView: View {
  @Bindable var store: HelperStore
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var copiedLogs = false
  @State private var copyResetTask: Task<Void, Never>?
  @State private var isBackHovered = false

  var body: some View {
    VStack(spacing: 0) {
      headerBar
      Divider().opacity(0.45)

      if store.showingLogsInSettings {
        logsContent
          .transition(.opacity)
      } else {
        SettingsPageView(store: store)
          .transition(.opacity)
      }
    }
    .frame(width: 416, height: store.showReapplyLocalization ? 436 : 400)
    .animation(HelperMotion.crossfade(reduceMotion: reduceMotion), value: store.showingLogsInSettings)
    .onChange(of: store.showingLogsInSettings) { _, showingLogs in
      if !showingLogs {
        resetCopyIndicator()
      }
    }
    .onDisappear {
      resetCopyIndicator()
    }
  }

  private func resetCopyIndicator() {
    copyResetTask?.cancel()
    copyResetTask = nil
    copiedLogs = false
  }

  private var headerBar: some View {
    HStack(spacing: 8) {
      if store.showingLogsInSettings {
        Button {
          store.showingLogsInSettings = false
        } label: {
          HStack(spacing: 3) {
            Image(systemName: "chevron.left")
              .font(.system(size: 11, weight: .semibold))
            Text("设置")
              .font(.system(size: 13, weight: .medium))
          }
          .foregroundStyle(isBackHovered ? Color.primary : Color.secondary)
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(
            Capsule()
              .fill(Color.primary.opacity(isBackHovered ? 0.06 : 0))
          )
          .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { isBackHovered = $0 }
        .help("返回设置 (Esc)")

        Text("运行日志")
          .font(.system(size: 14.5, weight: .semibold))

        Spacer()

        if !store.logs.isEmpty {
          Button(copiedLogs ? "已复制" : "复制") {
            store.copyAllLogs()
            copyResetTask?.cancel()
            copiedLogs = true
            copyResetTask = Task { @MainActor in
              try? await Task.sleep(for: .seconds(1.8))
              guard !Task.isCancelled else { return }
              copiedLogs = false
              copyResetTask = nil
            }
          }
          .buttonStyle(.bordered)
          .controlSize(.small)

          Button("清空") {
            resetCopyIndicator()
            store.clearLogs()
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
          .disabled(store.isBusy)
          .help(store.isBusy ? "任务执行期间暂时无法清空日志" : "清空运行日志")
        }
      } else {
        Text("设置")
          .font(.system(size: 15, weight: .semibold))
        Spacer()
      }

      Button("完成") {
        store.showingSettingsSheet = false
      }
      .buttonStyle(.borderedProminent)
      .controlSize(.small)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 11)
  }

  @ViewBuilder
  private var logsContent: some View {
    if store.logs.isEmpty {
      VStack(spacing: 8) {
        Image(systemName: "doc.text")
          .font(.system(size: 24))
          .foregroundStyle(.tertiary)
        Text("暂无运行记录")
          .font(.system(size: 13))
          .foregroundStyle(.secondary)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 6) {
          ForEach(store.logs) { item in
            HStack(alignment: .firstTextBaseline, spacing: 8) {
              Text(item.timestamp)
                .font(.system(size: 11))
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .fixedSize()
              Text(item.message)
                .font(.system(size: 12.5))
                .monospacedDigit()
                .foregroundStyle(item.isError ? Color.orange : .primary)
                .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
          }
        }
        .padding(16)
      }
    }
  }
}

struct SettingsPageView: View {
  @Bindable var store: HelperStore

  var body: some View {
    ScrollView(.vertical) {
      VStack(spacing: 10) {
        // Group 1: Standard macOS System Settings solid content card (no glass on content rows)
        VStack(spacing: 0) {
          pathRow(
            title: "原版位置",
            path: store.sourcePath,
            issue: store.sourceValidationIssue,
            onCopy: { store.copyPathToPasteboard(store.sourcePath, label: "原版") },
            onChoose: { store.chooseSourceApp() }
          )
          insetDivider
          pathRow(
            title: "副本位置",
            path: store.destPath,
            restriction: store.destinationChangeRestriction,
            issue: store.destinationValidationIssue,
            onCopy: { store.copyPathToPasteboard(store.destPath, label: "副本") },
            onChoose: { store.chooseDestinationFolder() }
          )
          insetDivider
          metaRow(title: "原版信息", value: store.sourceMetaText)
          insetDivider
          metaRow(title: "副本更新", value: store.managedMetaText)
          insetDivider
          metaRow(title: "内置词典", value: store.catalogSummaryText)
        }
        .settingsGroupCard(cornerRadius: 12)

        // Group 2: Maintenance, Diagnostics & Logs — standard grouped settings list
        VStack(spacing: 0) {
          if store.showReapplyLocalization {
            SettingsActionRow(
              title: "重新汉化",
              buttonTitle: "重新汉化",
              disabled: !store.canReapplyLocalization,
              buttonHelp: store.reapplyRestriction ?? "重新汉化中文副本"
            ) {
              store.runReapplyFromSettings()
            }
            insetDivider
          }
          SettingsActionRow(
            title: "检查汉化兼容性",
            buttonTitle: "检查",
            disabled: !store.canVerifyCompatibility
          ) {
            store.runVerifyCompatibility()
          }
          insetDivider
          SettingsActionRow(
            title: "检查未完成的操作",
            buttonTitle: "检查",
            disabled: store.isLocked || store.dashboard == nil,
            note: store.incompleteCheckNote,
            isWarning: store.incompleteCount > 0
          ) {
            store.checkIncompleteOperations()
          }
          insetDivider
          SettingsActionRow(
            title: "助手更新",
            buttonTitle: store.updateChecker.availableUpdate != nil ? "前往下载" : "检查",
            disabled: store.isShuttingDown || store.fatalError != nil || store.updateChecker.isChecking,
            note: store.updateChecker.settingsNote,
            isWarning: store.updateChecker.isSettingsWarning
          ) {
            guard !store.isShuttingDown, store.fatalError == nil else { return }
            if store.updateChecker.availableUpdate != nil {
              store.updateChecker.openDownloadPage()
            } else {
              store.updateChecker.checkForUpdates(userInitiated: true)
            }
          }
          insetDivider
          SettingsActionRow(
            title: "运行日志",
            buttonTitle: nil,
            disabled: false,
            note: store.logs.isEmpty ? nil : "\(store.logs.count)",
            isWarning: store.logs.contains(where: \.isError)
          ) {
            store.showingLogsInSettings = true
          }
        }
        .settingsGroupCard(cornerRadius: 12)

        if let fb = store.feedback, fb.scope == nil || fb.scope == .settings {
          HStack(spacing: 5) {
            Image(systemName: fb.isWarning ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
              .font(.system(size: 11))
              .foregroundStyle(fb.isWarning ? Color.orange : .secondary)
            Text(fb.text)
              .font(.system(size: 12))
              .foregroundStyle(fb.isWarning ? Color.orange : .secondary)
              .multilineTextAlignment(.center)
              .lineLimit(2)
          }
          .padding(.top, 2)
          .transition(.opacity)
        }
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 12)
      .animation(.easeOut(duration: 0.2), value: store.feedback?.id)
      .animation(.easeOut(duration: 0.18), value: store.sourceValidationIssue)
      .animation(.easeOut(duration: 0.18), value: store.destinationValidationIssue)
    }
    .scrollBounceBehavior(.basedOnSize)
  }

  private var insetDivider: some View {
    Divider()
      .opacity(0.45)
      .padding(.horizontal, 14)
  }

  private func pathRow(
    title: String,
    path: String,
    restriction: String? = nil,
    issue: String? = nil,
    onCopy: @escaping () -> Void,
    onChoose: @escaping () -> Void
  ) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Text(title)
          .font(.system(size: 13, weight: .medium))
          .fixedSize()
        Spacer(minLength: 4)
        Button(action: onCopy) {
          Text(store.compactPath(path))
            .font(.system(size: 12))
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
        .buttonStyle(.plain)
        .help(path.isEmpty ? "默认位置" : "\(path)（点击复制）")

        Button("更改", action: onChoose)
          .buttonStyle(.bordered)
          .controlSize(.small)
          .disabled(store.isLocked || restriction != nil)
          .help(restriction ?? "更改\(title)")
      }
      .padding(.horizontal, 14)
      .frame(height: 36)

      if let issue {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
          Image(systemName: "exclamationmark.triangle.fill")
            .font(.system(size: 10.5))
            .foregroundStyle(.orange)
          Text(issue)
            .font(.system(size: 11.5))
            .foregroundStyle(.orange)
            .lineLimit(2)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 14)
        .padding(.bottom, 8)
        .transition(.opacity)
      }
    }
  }

  private func metaRow(title: String, value: String) -> some View {
    HStack(spacing: 10) {
      Text(title)
        .font(.system(size: 13, weight: .medium))
        .fixedSize()
      Spacer(minLength: 8)
      Text(value)
        .font(.system(size: 12))
        .foregroundStyle(.secondary)
        .monospacedDigit()
        .lineLimit(1)
        .truncationMode(.tail)
    }
    .padding(.horizontal, 14)
    .frame(height: 32)
  }
}

private struct SettingsActionRow: View {
  let title: String
  let buttonTitle: String?
  let disabled: Bool
  var note: String? = nil
  var isWarning = false
  var buttonHelp: String? = nil
  let action: () -> Void
  @State private var isHovered = false

  var body: some View {
    if let buttonTitle {
      row {
        Button(buttonTitle, action: action)
          .buttonStyle(.bordered)
          .controlSize(.small)
          .accessibilityLabel(title)
          .disabled(disabled)
          .help(buttonHelp ?? title)
      }
    } else {
      Button(action: action) {
        row {
          Image(systemName: "chevron.right")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(isHovered ? .secondary : .tertiary)
        }
        .background(
          UnevenRoundedRectangle(
            topLeadingRadius: 0,
            bottomLeadingRadius: 12,
            bottomTrailingRadius: 12,
            topTrailingRadius: 0,
            style: .continuous
          )
          .fill(Color.primary.opacity(isHovered ? 0.032 : 0))
        )
        .contentShape(Rectangle())
        .animation(.easeOut(duration: 0.12), value: isHovered)
      }
      .buttonStyle(.plain)
      .onHover { isHovered = $0 }
    }
  }

  private func row<Trailing: View>(@ViewBuilder trailing: () -> Trailing) -> some View {
    HStack(spacing: 8) {
      Text(title)
        .font(.system(size: 13, weight: .medium))
      Spacer(minLength: 8)
      if let note {
        Text(note)
          .font(.system(size: 12))
          .monospacedDigit()
          .foregroundStyle(isWarning ? Color.orange : .secondary)
          .lineLimit(1)
      }
      trailing()
    }
    .padding(.horizontal, 14)
    .frame(height: 36)
  }
}
