#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cat > "$TMP_DIR/main.swift" <<'EOF'
import AppKit
import Foundation

func expect(_ cond: @autoclosure () -> Bool, _ msg: String) {
  if !cond() {
    fputs("FAIL: \(msg)\n", stderr)
    exit(1)
  }
}

@MainActor
func runAll() {
  // Stable + build metadata
  expect(UpdateChecker.parseVersion("v0.2.0+build.7") == .stable(0, 2, 0), "build metadata valid")
  expect(UpdateChecker.parseVersion("v0.2.0+01") == .stable(0, 2, 0), "build metadata leading zero allowed")
  expect(UpdateChecker.isVersionNewer("v0.2.0+build.7", than: "0.1.0"), "0.2.0+build.7 > 0.1.0")
  expect(!UpdateChecker.isVersionNewer("v0.1.0+build.7", than: "0.1.0"), "0.1.0+build.7 == 0.1.0")

  // Malformed versions
  expect(UpdateChecker.parseVersion("v0.2") == .invalid, "two parts invalid")
  expect(UpdateChecker.parseVersion("1..2.3") == .invalid, "double dot invalid")
  expect(UpdateChecker.parseVersion("1..2") == .invalid, "double dot 3-segment invalid")
  expect(UpdateChecker.parseVersion("01.0.0") == .invalid, "major leading zero invalid")
  expect(UpdateChecker.parseVersion("0.01.0") == .invalid, "minor leading zero invalid")
  expect(UpdateChecker.parseVersion("v0.2.0-") == .invalid, "trailing dash invalid")
  expect(UpdateChecker.parseVersion("v0.2.0+") == .invalid, "trailing plus invalid")

  // Prerelease SemVer 2.0 rules (numeric-only identifiers cannot have leading zeros)
  expect(UpdateChecker.parseVersion("v0.2.0-beta.1") == .prerelease(0, 2, 0), "valid prerelease")
  expect(UpdateChecker.parseVersion("v0.2.0-rc.0") == .prerelease(0, 2, 0), "single zero prerelease valid")
  expect(UpdateChecker.parseVersion("v0.2.0-0a") == .prerelease(0, 2, 0), "alphanumeric leading zero prerelease valid")
  expect(UpdateChecker.parseVersion("v0.2.0-01") == .invalid, "numeric prerelease leading zero invalid")
  expect(UpdateChecker.parseVersion("v0.2.0-rc.01") == .invalid, "nested numeric prerelease leading zero invalid")
  expect(UpdateChecker.parseSemVer("v0.2.0-beta.1") == nil, "prerelease not treated as stable")

  // Strict API endpoint check
  expect(UpdateChecker.isValidAPIRequestURL(URL(string: "https://api.github.com/repos/jevonhou/elyx-zh-cn/releases/latest")), "exact api endpoint valid")
  expect(!UpdateChecker.isValidAPIRequestURL(URL(string: "https://api.github.com/repos/jevonhou/elyx-zh-cn/releases-old")), "prefix bypass rejected")
  expect(!UpdateChecker.isValidAPIRequestURL(URL(string: "https://api.github.com:8443/repos/jevonhou/elyx-zh-cn/releases/latest")), "custom api port rejected")
  expect(!UpdateChecker.isValidAPIRequestURL(URL(string: "https://api.github.com/repos/jevonhou/elyx-zh-cn/releases/latest?foo=1")), "api query rejected")
  expect(!UpdateChecker.isValidAPIRequestURL(URL(string: "https://evil.example/repos/jevonhou/elyx-zh-cn/releases/latest")), "foreign api host rejected")

  // Strict release html_url check
  expect(UpdateChecker.validatedReleaseURL("https://github.com/jevonhou/elyx-zh-cn/releases/tag/v0.2.0", matchingTag: "v0.2.0") != nil, "exact tag match")
  expect(UpdateChecker.validatedReleaseURL("https://github.com/jevonhou/elyx-zh-cn/releases/tag/v0.2.0%2Bbuild.7", matchingTag: "v0.2.0+build.7") != nil, "encoded build tag match")
  expect(UpdateChecker.validatedReleaseURL("https://github.com:8443/jevonhou/elyx-zh-cn/releases/tag/v0.2.0", matchingTag: "v0.2.0") == nil, "custom release port rejected")
  expect(UpdateChecker.validatedReleaseURL("https://github.com/jevonhou/elyx-zh-cn/releases/tag/v0.1.0", matchingTag: "v0.2.0") == nil, "mismatched tag rejected")
  expect(UpdateChecker.validatedReleaseURL("https://github.com/jevonhou/elyx-zh-cn/releases/download/v0.2.0/a.zip", matchingTag: "v0.2.0") == nil, "non-tag url rejected")
  expect(UpdateChecker.validatedReleaseURL("https://github.com/jevonhou/elyx-zh-cn/releases/tag/v0.2.0?foo=1", matchingTag: "v0.2.0") == nil, "query rejected")

  // Payload classification
  let validBuildJSON = Data(#"{"tag_name":"v0.2.0+build.7","html_url":"https://github.com/jevonhou/elyx-zh-cn/releases/tag/v0.2.0%2Bbuild.7","draft":false,"prerelease":false}"#.utf8)
  if case .release(let u) = UpdateChecker.parseReleasePayload(validBuildJSON) {
    expect(u.version == "0.2.0" && u.tagName == "v0.2.0+build.7", "build payload parsed cleanly")
  } else {
    expect(false, "expected .release for build payload")
  }

  let preJSON = Data(#"{"tag_name":"v0.2.0-rc.1","html_url":"https://github.com/jevonhou/elyx-zh-cn/releases/tag/v0.2.0-rc.1","draft":false,"prerelease":false}"#.utf8)
  expect(UpdateChecker.parseReleasePayload(preJSON) == .noStableRelease, "valid prerelease tag -> noStableRelease")

  let badPreJSON = Data(#"{"tag_name":"v0.2.0-rc.01","html_url":"https://github.com/jevonhou/elyx-zh-cn/releases/tag/v0.2.0-rc.01","draft":false,"prerelease":true}"#.utf8)
  expect(UpdateChecker.parseReleasePayload(badPreJSON) == .invalidPayload, "malformed prerelease with prerelease:true -> invalidPayload")

  let badDraftJSON = Data(#"{"tag_name":"v0.2","html_url":"https://evil.example/x","draft":true,"prerelease":false}"#.utf8)
  expect(UpdateChecker.parseReleasePayload(badDraftJSON) == .invalidPayload, "malformed draft payload -> invalidPayload")

  let validDraftJSON = Data(#"{"tag_name":"v0.2.0","html_url":"https://github.com/jevonhou/elyx-zh-cn/releases/tag/v0.2.0","draft":true,"prerelease":false}"#.utf8)
  expect(UpdateChecker.parseReleasePayload(validDraftJSON) == .noStableRelease, "valid draft -> noStableRelease")

  let corruptJSON = Data("{not json".utf8)
  expect(UpdateChecker.parseReleasePayload(corruptJSON) == .invalidPayload, "corrupt json -> invalidPayload")

  // Local invalid current version fails fast without reporting upToDate
  let badLocal = UpdateChecker(currentVersion: "0.1")
  badLocal.checkForUpdates(userInitiated: true)
  expect(badLocal.state == .failed("当前版本格式无效"), "malformed local version fails fast")

  // Shutdown lock prevents subsequent checks
  let checker = UpdateChecker(currentVersion: "v0.1.0")
  checker.cancel(disableFutureChecks: true)
  checker.checkForUpdates(userInitiated: true)
  expect(checker.state == .idle, "disabled checker ignores check after shutdown")

  // Drain timeout alert decision: only explicit second button forces termination
  expect(DrainTimeoutAction.resolve(response: .alertSecondButtonReturn) == .forceQuit, "second button forces quit")
  expect(DrainTimeoutAction.resolve(response: .alertFirstButtonReturn) == .waitMore, "first button keeps waiting")
  expect(DrainTimeoutAction.resolve(response: .stop) == .waitMore, "modal stop keeps waiting")
  expect(DrainTimeoutAction.resolve(response: .abort) == .waitMore, "modal abort keeps waiting")
  expect(DrainTimeoutAction.resolve(response: .cancel) == .waitMore, "modal cancel keeps waiting")
  expect(DrainTimeoutAction.resolve(response: .continue) == .waitMore, "modal continue keeps waiting")
  expect(DrainTimeoutAction.resolve(response: .alertThirdButtonReturn) == .waitMore, "unexpected button keeps waiting")

  // Source validation issue formatter: friendly Chinese only, never exposes raw diagnostics/hashes/errno
  func makeSource(
    exists: Bool = true,
    version: String? = "1.0.2",
    signatureOk: Bool = true,
    compatible: Bool = false,
    message: String
  ) -> GuiSourceAppState {
    GuiSourceAppState(
      path: "/Applications/Elyx.app",
      exists: exists,
      version: version,
      build: "100",
      arch: "arm64",
      signatureOk: signatureOk,
      signatureDetail: signatureOk ? "ok" : "bad",
      compatible: compatible,
      compatibilityMessage: message,
      running: false
    )
  }

  let okSrc = makeSource(version: "1.0.1", compatible: true, message: "已匹配 Elyx 1.0.1 简体中文词典")
  expect(SourceValidationFormatter.format(source: okSrc, catalogProfileId: "elyx-1.0.1-macos-arm64") == nil, "compatible source returns nil")

  let versionMismatch = makeSource(
    version: "1.0.2",
    message: #"Version mismatch: expected "1.0.1", got "1.0.2""#
  )
  let versionText = SourceValidationFormatter.format(source: versionMismatch, catalogProfileId: "elyx-1.0.1-macos-arm64") ?? ""
  expect(versionText.contains("1.0.1") && versionText.contains("1.0.2") && !versionText.contains("Version mismatch"), "version mismatch formatted cleanly")

  let fingerprintMismatch = makeSource(
    version: "1.0.1",
    message: "Info.plist ElectronAsarIntegrity hash (aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) does not match actual ASAR header (bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb)"
  )
  let fingerprintText = SourceValidationFormatter.format(source: fingerprintMismatch, catalogProfileId: "elyx-1.0.1-macos-arm64") ?? ""
  expect(fingerprintText.contains("指纹不匹配") && !fingerprintText.contains("aaaa") && !fingerprintText.contains("ElectronAsarIntegrity"), "fingerprint mismatch hides hashes and English diagnostics")

  let asarShaMismatch = makeSource(
    version: "1.0.1",
    message: #"ASAR SHA-256 mismatch: expected "deadbeef", got "cafebabe""#
  )
  let asarShaText = SourceValidationFormatter.format(source: asarShaMismatch) ?? ""
  expect(asarShaText.contains("指纹不匹配") && !asarShaText.contains("SHA-256") && !asarShaText.contains("deadbeef"), "ASAR sha mismatch formatted cleanly")

  let permissionErr = makeSource(
    version: nil,
    signatureOk: false,
    message: "检查原版应用失败：EACCES: permission denied, open '/Applications/Elyx.app/Contents/Resources/app.asar'"
  )
  let permText = SourceValidationFormatter.format(source: permissionErr) ?? ""
  expect(permText.contains("权限") && !permText.contains("EACCES") && !permText.contains("permission denied"), "permission error hides errno and paths")

  let genericReadErr = makeSource(
    version: nil,
    signatureOk: false,
    message: "检查原版应用失败：EISDIR: illegal operation on a directory, read"
  )
  let genericReadText = SourceValidationFormatter.format(source: genericReadErr) ?? ""
  expect(genericReadText.contains("无法读取所选应用") && !genericReadText.contains("EISDIR"), "generic read failure hides technical detail")

  let sigErr = makeSource(
    version: "1.0.1",
    signatureOk: false,
    message: "官方应用签名校验未通过，为安全起见已阻止汉化。"
  )
  expect(SourceValidationFormatter.format(source: sigErr) == "官方应用签名校验未通过，为安全起见已阻止汉化。", "signature invalid preserved")

  print("macOS helper Swift tests: ALL PASSED")
}

MainActor.assumeIsolated { runAll() }
EOF

swiftc \
  -D TESTING \
  -target arm64-apple-macos26.0 \
  -sdk "$(xcrun --show-sdk-path)" \
  -framework AppKit \
  -framework SwiftUI \
  -framework UniformTypeIdentifiers \
  "$ROOT_DIR/macos/Sources/BackendModels.swift" \
  "$ROOT_DIR/macos/Sources/NodeRuntimeResolver.swift" \
  "$ROOT_DIR/macos/Sources/UpdateChecker.swift" \
  "$ROOT_DIR/macos/Sources/BackendClient.swift" \
  "$ROOT_DIR/macos/Sources/HelperStore.swift" \
  "$ROOT_DIR/macos/Sources/HelperPresentation.swift" \
  "$ROOT_DIR/macos/Sources/LiquidGlassViews.swift" \
  "$ROOT_DIR/macos/Sources/SettingsGlassView.swift" \
  "$ROOT_DIR/macos/Sources/ElyxZhHelperApp.swift" \
  "$TMP_DIR/main.swift" \
  -o "$TMP_DIR/test_update_checker"

"$TMP_DIR/test_update_checker"
