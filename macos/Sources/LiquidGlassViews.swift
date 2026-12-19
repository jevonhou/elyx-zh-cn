import AppKit
import SwiftUI

struct SettingsGroupCard: ViewModifier {
  @Environment(\.colorScheme) private var colorScheme
  let cornerRadius: CGFloat

  func body(content: Content) -> some View {
    content
      .background(
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
          .fill(
            colorScheme == .dark
              ? Color.white.opacity(0.055)
              : Color.white
          )
      )
      .overlay(
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
          .strokeBorder(
            colorScheme == .dark
              ? Color.white.opacity(0.09)
              : Color.black.opacity(0.08),
            lineWidth: 0.75
          )
      )
      .shadow(
        color: Color.black.opacity(colorScheme == .dark ? 0 : 0.03),
        radius: 2,
        y: 1
      )
  }
}

extension View {
  func settingsGroupCard(cornerRadius: CGFloat = 14) -> some View {
    modifier(SettingsGroupCard(cornerRadius: cornerRadius))
  }
}

struct ElyxHelperRootView: View {
  @Bindable var store: HelperStore
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Namespace private var actionGlassNS

  private var canvasBackground: Color {
    colorScheme == .dark
      ? Color(nsColor: .windowBackgroundColor)
      : Color(red: 0.965, green: 0.967, blue: 0.976)
  }

  var body: some View {
    ZStack {
      canvasBackground
        .ignoresSafeArea()

      if let fatal = store.fatalError {
        FatalErrorView(
          summary: fatal,
          technicalDetail: store.fatalTechnicalDetail,
          onRetry: { store.restartBackend() }
        )
      } else {
        ZStack(alignment: .top) {
          if store.selectedTab == .settings {
            Text("设置")
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(.primary)
              .frame(maxWidth: .infinity)
              .frame(height: 52)
              .allowsHitTesting(false)
              .transition(.opacity)
          }

          ZStack {
            if store.selectedTab == .overview {
              OverviewPageView(store: store, actionGlassNS: actionGlassNS)
                .transition(.opacity)
            } else {
              SettingsPageView(store: store)
                .transition(.opacity)
            }
          }
          .padding(.top, store.selectedTab == .settings ? 48 : 36)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .animation(HelperMotion.crossfade(reduceMotion: reduceMotion), value: store.selectedTab)
        .ignoresSafeArea(.container, edges: .top)
      }
    }
    .frame(width: 460, height: 520)
    .sheet(isPresented: $store.showingLogsSheet) {
      LogsSheetView(store: store)
    }
  }
}

private struct OverviewPageView: View {
  @Bindable var store: HelperStore
  let actionGlassNS: Namespace.ID
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(spacing: 0) {
      if store.sourceRunningConflict {
        SourceRunningNotice(store: store)
          .padding(.top, 10)
          .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
      } else if let update = store.updateChecker.visibleBannerUpdate {
        UpdateAvailableNotice(update: update, store: store)
          .padding(.top, 10)
          .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
      }

      Spacer(minLength: 14)

      BrandAppIconEmblem()
        .padding(.bottom, 16)

      Text(store.primarySpec.headline)
        .font(.system(size: 22, weight: .semibold))
        .tracking(-0.3)
        .multilineTextAlignment(.center)
        .contentTransition(.numericText())

      Text(store.subtitleText)
        .font(.system(size: 13))
        .foregroundStyle(.secondary)
        .monospacedDigit()
        .padding(.top, 4)

      StatusContentCard(
        sourceStatus: store.sourceStatusDisplay,
        managedStatus: store.managedStatusDisplay
      )
      .padding(.top, 24)

      VStack(spacing: 8) {
        PrimaryActionCluster(store: store, actionGlassNS: actionGlassNS)
        if !store.showingRestoreConfirm {
          feedbackSlot
            .frame(height: 32, alignment: .top)
        }
      }
      .frame(minHeight: 128, alignment: .top) // Keep the status card fixed when confirmation replaces actions and feedback.
      .padding(.top, 24)

      Spacer(minLength: 12)
    }
    .padding(.horizontal, 34)
    .animation(HelperMotion.stateSpring(reduceMotion: reduceMotion), value: store.sourceRunningConflict)
    .animation(HelperMotion.stateSpring(reduceMotion: reduceMotion), value: store.updateChecker.visibleBannerUpdate)
    .animation(HelperMotion.stateSpring(reduceMotion: reduceMotion), value: store.isBusy)
    .animation(HelperMotion.stateSpring(reduceMotion: reduceMotion), value: store.showingRestoreConfirm)
    .animation(.easeOut(duration: 0.2), value: store.feedback?.id)
  }

  @ViewBuilder
  private var feedbackSlot: some View {
    if !store.isBusy {
      if let fb = store.feedback, fb.scopeTab == nil || fb.scopeTab == .overview {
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
        .transition(.opacity)
      } else if let hint = store.primarySpec.hint {
        Text(hint)
          .font(.system(size: 12))
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
          .lineLimit(2)
          .transition(.opacity)
      }
    }
  }
}

private struct SourceRunningNotice: View {
  let store: HelperStore

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.system(size: 12))
        .foregroundStyle(.orange)
      Text("官方英文原版正在运行")
        .font(.system(size: 12.5, weight: .medium))
      Spacer(minLength: 0)
      Button("退出原版") {
        store.quitApp(target: "source")
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
      .disabled(store.isLocked)
    }
    .padding(.leading, 14)
    .padding(.trailing, 8)
    .padding(.vertical, 7)
    .background(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .fill(Color.orange.opacity(0.12))
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(Color.orange.opacity(0.24), lineWidth: 0.75)
    )
  }
}

private struct UpdateAvailableNotice: View {
  let update: AvailableUpdate
  @Bindable var store: HelperStore

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "arrow.down.circle.fill")
        .font(.system(size: 12))
        .foregroundStyle(Color.accentColor)
      Text("发现新版本 v\(update.version)")
        .font(.system(size: 12.5, weight: .medium))
        .monospacedDigit()
      Spacer(minLength: 0)
      Button("前往下载") {
        if !store.updateChecker.openDownloadPage() {
          store.feedback = FeedbackMessage(
            text: "无法打开浏览器，请稍后重试。",
            isWarning: true,
            scopeTab: .overview
          )
        }
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
      .disabled(store.isShuttingDown || store.fatalError != nil)
      Button {
        store.updateChecker.dismissBanner()
      } label: {
        Image(systemName: "xmark")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(.secondary)
          .frame(width: 20, height: 20)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("暂时忽略更新提示")
    }
    .padding(.leading, 14)
    .padding(.trailing, 8)
    .padding(.vertical, 7)
    .background(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .fill(Color.accentColor.opacity(0.1))
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(Color.accentColor.opacity(0.22), lineWidth: 0.75)
    )
  }
}

private struct BrandAppIconEmblem: View {
  @Environment(\.colorScheme) private var colorScheme

  private static let heroImage: NSImage? = {
    if let url = Bundle.main.url(forResource: "AppIcon-Hero", withExtension: "png"),
       let img = NSImage(contentsOf: url) {
      return img
    }
    if let url = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
       let img = NSImage(contentsOf: url) {
      return img
    }
    return nil
  }()

  var body: some View {
    Group {
      if let img = Self.heroImage {
        Image(nsImage: img)
          .resizable()
          .interpolation(.high)
          .antialiased(true)
          .aspectRatio(contentMode: .fit)
          .frame(width: 68, height: 68)
          .shadow(
            color: Color.black.opacity(colorScheme == .dark ? 0.42 : 0.18),
            radius: 10,
            y: 5
          )
      } else {
        RoundedRectangle(cornerRadius: 16, style: .continuous)
          .fill(Color.accentColor)
          .frame(width: 68, height: 68)
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Elyx 汉化助手图标")
  }
}

private struct StatusContentCard: View {
  let sourceStatus: (text: String, tone: StatusTone)
  let managedStatus: (text: String, tone: StatusTone)

  var body: some View {
    VStack(spacing: 0) {
      statusRow(title: "官方原版", status: sourceStatus)
      Divider()
        .opacity(0.45)
        .padding(.horizontal, 16)
      statusRow(title: "中文副本", status: managedStatus)
    }
    .frame(maxWidth: .infinity)
    .settingsGroupCard(cornerRadius: 14)
  }

  private func statusRow(title: String, status: (text: String, tone: StatusTone)) -> some View {
    HStack {
      Text(title)
        .font(.system(size: 13.5, weight: .medium))
        .foregroundStyle(.primary)
      Spacer()
      HStack(spacing: 8) {
        StatusDot(tone: status.tone)
        Text(status.text)
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(status.tone == .warn ? Color.orange : .secondary)
      }
    }
    .padding(.horizontal, 16)
    .frame(height: 44)
  }
}

private struct StatusDot: View {
  let tone: StatusTone

  private var color: Color {
    switch tone {
    case .ok: return .accentColor
    case .warn: return .orange
    case .neutral: return .secondary.opacity(0.6)
    }
  }

  var body: some View {
    Circle()
      .fill(color)
      .frame(width: 6, height: 6)
      .background {
        if tone == .warn {
          Circle().fill(color.opacity(0.16)).frame(width: 13, height: 13)
        }
      }
  }
}

private struct PrimaryActionCluster: View {
  @Bindable var store: HelperStore
  let actionGlassNS: Namespace.ID
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(spacing: 12) {
      if store.showingRestoreConfirm {
        restoreConfirmBar
      } else {
        GlassEffectContainer(spacing: 10) {
          if store.isBusy {
            progressPill
              .glassEffectID("primaryAction", in: actionGlassNS)
              .glassEffectTransition(reduceMotion ? .identity : .matchedGeometry)
          } else {
            primaryButton
              .glassEffectID("primaryAction", in: actionGlassNS)
              .glassEffectTransition(reduceMotion ? .identity : .matchedGeometry)
          }
        }
      }

      if store.showSecondaryRow && !store.showingRestoreConfirm {
        let showPrimarySecondary = store.showSecondaryActionButton
        let showReveal = store.canRevealManaged && !store.isRepairingState
        let showRestore = store.canRestoreManaged
        HStack(spacing: 10) {
          if showPrimarySecondary {
            SecondaryTextButton(
              title: store.secondaryButtonTitle,
              symbol: "power",
              disabled: store.isLocked
            ) {
              store.runSecondaryAction()
            }
          }

          if showReveal {
            SecondaryTextButton(
              title: "在 Finder 中显示",
              symbol: "folder",
              disabled: store.isLocked
            ) {
              store.revealInFinder()
            }
          }

          if showRestore {
            SecondaryTextButton(
              title: "还原为英文",
              symbol: "arrow.counterclockwise",
              disabled: store.isLocked
            ) {
              withAnimation(HelperMotion.stateSpring(reduceMotion: reduceMotion)) {
                store.beginRestoreConfirmation()
              }
            }
          }
        }
        .transition(.opacity)
      }
    }
    .frame(minHeight: 88, alignment: .top)
  }

  @ViewBuilder
  private var primaryButton: some View {
    let spec = store.primarySpec
    let isProminent = ["open-app", "apply", "recover", "choose-dest"].contains(spec.command)
    let accentTint: Color = (spec.command == "recover" || spec.command == "choose-dest") ? .orange : .accentColor

    if isProminent {
      Button {
        store.runPrimaryAction()
      } label: {
        HStack(spacing: 7) {
          Image(systemName: spec.symbol)
            .font(.system(size: 13, weight: .semibold))
          Text(spec.buttonTitle)
            .font(.system(size: 14, weight: .semibold))
        }
        .frame(width: 224, height: 34)
      }
      .buttonStyle(.glassProminent)
      .tint(accentTint)
      .controlSize(.large)
      .disabled(store.primaryDisabled)
    } else {
      Button {
        store.runPrimaryAction()
      } label: {
        HStack(spacing: 7) {
          Image(systemName: spec.symbol)
            .font(.system(size: 13, weight: .semibold))
          Text(spec.buttonTitle)
            .font(.system(size: 14, weight: .semibold))
        }
        .frame(width: 224, height: 34)
      }
      .buttonStyle(.glass)
      .controlSize(.large)
      .disabled(store.primaryDisabled)
    }
  }

  private var progressPill: some View {
    VStack(spacing: 10) {
      let stage = store.progressStage
      HStack(spacing: 8) {
        Text(store.progressLabel)
          .font(.system(size: 12.5, weight: .medium))
          .lineLimit(1)
        if let stage {
          Spacer(minLength: 0)
          Text(stage.counter)
            .font(.system(size: 12))
            .monospacedDigit()
            .foregroundStyle(.primary.opacity(0.8))
        }
      }
      .frame(width: 184)

      SlimProgressBar(fraction: stage?.fraction)
        .frame(width: 184, height: 4)
    }
    .padding(.horizontal, 28)
    .padding(.vertical, 12)
    .frame(width: 244, height: 56)
    .glassEffect(.regular, in: Capsule())
  }

  private var restoreConfirmBar: some View {
    VStack(spacing: 10) {
      VStack(spacing: 4) {
        Text("将中文副本还原为英文版？")
          .font(.system(size: 13.5, weight: .medium))
        Text("官方原版不受影响。英文副本将保留在当前位置，再次汉化需另选位置。")
          .font(.system(size: 12))
          .foregroundStyle(.secondary)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
          .multilineTextAlignment(.center)
          .frame(maxWidth: 264)
      }
      HStack(spacing: 8) {
        Button("取消") {
          withAnimation(HelperMotion.stateSpring(reduceMotion: reduceMotion)) {
            store.cancelRestoreConfirmation()
          }
        }
        .buttonStyle(.bordered)
        .controlSize(.regular)

        Button("还原为英文", role: .destructive) {
          store.confirmRestoreToEnglish()
        }
        .buttonStyle(.borderedProminent)
        .tint(.red)
        .controlSize(.regular)
        .disabled(!store.canRestoreManaged)
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 12)
    .frame(maxWidth: .infinity)
    .settingsGroupCard(cornerRadius: 14)
  }
}

private struct SlimProgressBar: View {
  let fraction: Double?
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var movingRight = false

  var body: some View {
    GeometryReader { geo in
      let w = geo.size.width
      ZStack(alignment: .leading) {
        Capsule()
          .fill(Color.primary.opacity(colorScheme == .dark ? 0.14 : 0.1))

        if let fraction {
          Capsule()
            .fill(Color.accentColor)
            .frame(width: max(8, w * min(1.0, max(0.06, fraction))))
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.22), value: fraction)
        } else {
          Capsule()
            .fill(Color.accentColor)
            .frame(width: w * 0.36)
            .offset(x: w * (reduceMotion ? 0.32 : (movingRight ? 0.64 : 0)))
            .animation(
              reduceMotion ? nil : .easeInOut(duration: 1.05).repeatForever(autoreverses: true),
              value: movingRight
            )
            .onAppear { movingRight = true }
            .onDisappear { movingRight = false }
        }
      }
      .clipShape(Capsule())
    }
  }
}

private struct SecondaryTextButton: View {
  let title: String
  let symbol: String
  let disabled: Bool
  let action: () -> Void
  @State private var isHovered = false

  var body: some View {
    Button(action: action) {
      HStack(spacing: 5) {
        Image(systemName: symbol)
          .font(.system(size: 11.5, weight: .medium))
          .offset(y: -0.25)
        Text(title)
          .font(.system(size: 12.5, weight: .medium))
      }
      .foregroundStyle(Color.primary.opacity(isHovered && !disabled ? 0.92 : 0.62))
      .padding(.horizontal, 10)
      .frame(height: 28)
      .background(
        Capsule()
          .fill(Color.primary.opacity(isHovered && !disabled ? 0.06 : 0))
      )
      .contentShape(Capsule())
      .animation(.easeOut(duration: 0.12), value: isHovered)
    }
    .buttonStyle(.plain)
    .onHover { isHovered = $0 }
    .opacity(disabled ? 0.45 : 1)
    .disabled(disabled)
  }
}

struct FatalErrorView: View {
  let summary: String
  let technicalDetail: String?
  let onRetry: () -> Void
  @State private var showTechnicalDetail = false

  var body: some View {
    VStack(spacing: 14) {
      Image(systemName: "exclamationmark.triangle")
        .font(.system(size: 30, weight: .medium))
        .foregroundStyle(.orange)
      Text("本地服务已断开")
        .font(.system(size: 17, weight: .semibold))
      Text(summary)
        .font(.system(size: 13))
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 12)

      if let technicalDetail, !technicalDetail.isEmpty {
        DisclosureGroup("技术详情", isExpanded: $showTechnicalDetail) {
          ScrollView {
            Text(technicalDetail)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(.secondary)
              .frame(maxWidth: .infinity, alignment: .leading)
              .textSelection(.enabled)
              .padding(8)
          }
          .frame(maxHeight: 110)
          .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
              .fill(Color.primary.opacity(0.05))
          )
        }
        .font(.system(size: 12))
        .foregroundStyle(.secondary)
        .padding(.horizontal, 8)
      }

      Button("重新启动本地服务", action: onRetry)
        .buttonStyle(.glassProminent)
        .controlSize(.regular)
    }
    .padding(22)
    .settingsGroupCard(cornerRadius: 16)
    .padding(28)
  }
}
