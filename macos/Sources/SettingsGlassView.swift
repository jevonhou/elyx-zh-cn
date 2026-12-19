import SwiftUI

struct SettingsPageView: View {
  @Bindable var store: HelperStore

  var body: some View {
    VStack(spacing: 10) {
      // Group 1: Standard macOS System Settings solid content card (no glass on content rows)
      VStack(spacing: 0) {
        pathRow(
          title: "原版位置",
          path: store.sourcePath,
          onCopy: { store.copyPathToPasteboard(store.sourcePath, label: "原版") },
          onChoose: { store.chooseSourceApp() }
        )
        insetDivider
        pathRow(
          title: "副本位置",
          path: store.destPath,
          restriction: store.destinationChangeRestriction,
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
      .settingsGroupCard(cornerRadius: 14)

      // Group 2: Maintenance, Diagnostics & Logs — standard grouped settings list
      VStack(spacing: 0) {
        if store.showReapplyLocalization {
          SettingsActionRow(
            title: "重新汉化",
            buttonTitle: "重新汉化",
            disabled: !store.canReapplyLocalization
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
          store.showingLogsSheet = true
        }
      }
      .settingsGroupCard(cornerRadius: 14)

      if let fb = store.feedback, fb.scopeTab == nil || fb.scopeTab == .settings {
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

      Spacer(minLength: 0)
    }
    .padding(.top, 10)
    .padding(.horizontal, 26)
    .padding(.bottom, 10)
    .animation(.easeOut(duration: 0.2), value: store.feedback?.id)
  }

  private var insetDivider: some View {
    Divider()
      .opacity(0.45)
      .padding(.horizontal, 16)
  }

  private func pathRow(
    title: String,
    path: String,
    restriction: String? = nil,
    onCopy: @escaping () -> Void,
    onChoose: @escaping () -> Void
  ) -> some View {
    HStack(spacing: 8) {
      Text(title)
        .font(.system(size: 13, weight: .medium))
        .fixedSize()
      Spacer(minLength: 4)
      Button(action: onCopy) {
        Text(store.compactPath(path))
          .font(.system(size: 12.5))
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
    .padding(.horizontal, 16)
    .frame(height: 38)
  }

  private func metaRow(title: String, value: String) -> some View {
    HStack(spacing: 10) {
      Text(title)
        .font(.system(size: 13, weight: .medium))
        .fixedSize()
      Spacer(minLength: 8)
      Text(value)
        .font(.system(size: 12.5))
        .foregroundStyle(.secondary)
        .monospacedDigit()
        .lineLimit(1)
        .truncationMode(.tail)
    }
    .padding(.horizontal, 16)
    .frame(height: 36)
  }
}

private struct SettingsActionRow: View {
  let title: String
  let buttonTitle: String?
  let disabled: Bool
  var note: String? = nil
  var isWarning = false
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
            bottomLeadingRadius: 14,
            bottomTrailingRadius: 14,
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
    .padding(.horizontal, 16)
    .frame(height: 38)
  }
}

struct LogsSheetView: View {
  @Bindable var store: HelperStore
  @Environment(\.dismiss) private var dismiss
  @State private var copiedLogs = false

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 8) {
        Text("运行日志")
          .font(.system(size: 15, weight: .semibold))
        Spacer()
        if !store.logs.isEmpty {
          Button(copiedLogs ? "已复制" : "复制") {
            store.copyAllLogs()
            copiedLogs = true
            Task { @MainActor in
              try? await Task.sleep(for: .seconds(1.8))
              copiedLogs = false
            }
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
          Button("清空") { store.clearLogs() }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        Button("完成") { dismiss() }
          .buttonStyle(.borderedProminent)
          .controlSize(.small)
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 14)

      Divider().opacity(0.45)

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
    .frame(width: 420, height: 360)
  }
}
