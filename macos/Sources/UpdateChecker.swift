import AppKit
import Foundation
import Observation

struct AvailableUpdate: Equatable, Sendable {
  let version: String
  let tagName: String
  let releaseURL: URL
}

enum UpdateCheckState: Equatable {
  case idle
  case checking
  case upToDate
  case available(AvailableUpdate)
  case failed(String)
}

private final class StrictAPIRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    if UpdateChecker.isValidAPIRequestURL(request.url) {
      completionHandler(request)
    } else {
      completionHandler(nil)
    }
  }
}

@MainActor
@Observable
final class UpdateChecker {
  enum ParsedVersion: Equatable, Sendable {
    case stable(Int, Int, Int)
    case prerelease(Int, Int, Int)
    case invalid
  }

  enum FetchOutcome: Equatable, Sendable {
    case release(AvailableUpdate)
    case noStableRelease
    case invalidPayload
  }

  private static let latestReleaseAPI = URL(string: "https://api.github.com/repos/jevonhou/elyx-zh-cn/releases/latest")!
  private nonisolated static let allowedAPIHost = "api.github.com"
  private nonisolated static let allowedAPIPath = "/repos/jevonhou/elyx-zh-cn/releases/latest"
  private static let allowedReleaseHost = "github.com"
  private static let expectedReleasePathComponents = ["/", "jevonhou", "elyx-zh-cn", "releases", "tag"]

  private static let redirectDelegate = StrictAPIRedirectDelegate()
  private static let apiSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.timeoutIntervalForRequest = 8
    config.timeoutIntervalForResource = 12
    return URLSession(configuration: config, delegate: redirectDelegate, delegateQueue: nil)
  }()

  private struct GitHubReleasePayload: Decodable {
    let tagName: String
    let htmlUrl: String
    let draft: Bool
    let prerelease: Bool

    enum CodingKeys: String, CodingKey {
      case tagName = "tag_name"
      case htmlUrl = "html_url"
      case draft
      case prerelease
    }
  }

  let currentVersion: String
  private(set) var state: UpdateCheckState = .idle
  private(set) var dismissedTag: String?
  private var hasStartedSilentCheck = false
  private var isDisabledForShutdown = false
  private var activeTask: Task<Void, Never>?
  private var checkGeneration = 0

  init(currentVersion: String? = nil) {
    let bundleVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
    self.currentVersion = Self.normalizeVersion(currentVersion ?? bundleVersion ?? "0.1.0")
  }

  var isChecking: Bool {
    if case .checking = state { return true }
    return false
  }

  var availableUpdate: AvailableUpdate? {
    if case .available(let update) = state { return update }
    return nil
  }

  var visibleBannerUpdate: AvailableUpdate? {
    guard let update = availableUpdate, dismissedTag != update.tagName else { return nil }
    return update
  }

  var settingsNote: String {
    switch state {
    case .idle:
      return "v\(currentVersion)"
    case .checking:
      return "正在检查…"
    case .upToDate:
      return "v\(currentVersion) · 已是最新"
    case .available(let update):
      return "发现 v\(update.version)"
    case .failed(let reason):
      return reason
    }
  }

  var isSettingsWarning: Bool {
    if case .failed = state { return true }
    return false
  }

  func checkSilentlyIfNeeded() {
    guard !isDisabledForShutdown, !hasStartedSilentCheck else { return }
    hasStartedSilentCheck = true
    checkForUpdates(userInitiated: false)
  }

  func cancel(disableFutureChecks: Bool = false) {
    if disableFutureChecks {
      isDisabledForShutdown = true
    }
    checkGeneration += 1
    activeTask?.cancel()
    activeTask = nil
    if case .checking = state {
      state = .idle
    }
  }

  func checkForUpdates(userInitiated: Bool) {
    guard !isDisabledForShutdown else { return }
    if !userInitiated && activeTask != nil { return }
    if userInitiated && isChecking { return }

    guard Self.parseSemVer(currentVersion) != nil else {
      if userInitiated {
        state = .failed("当前版本格式无效")
      }
      return
    }

    activeTask?.cancel()
    checkGeneration += 1
    let gen = checkGeneration

    if userInitiated {
      dismissedTag = nil
      state = .checking
    }

    let current = currentVersion
    activeTask = Task { [weak self] in
      defer {
        Task { @MainActor [weak self] in
          guard let self, self.checkGeneration == gen else { return }
          self.activeTask = nil
        }
      }

      do {
        let outcome = try await Self.fetchLatestRelease(currentVersion: current)
        guard let self, !Task.isCancelled, !self.isDisabledForShutdown, self.checkGeneration == gen else { return }
        switch outcome {
        case .release(let release):
          if Self.isVersionNewer(release.version, than: current) {
            self.state = .available(release)
          } else if userInitiated {
            self.state = .upToDate
          }
        case .noStableRelease:
          if userInitiated {
            self.state = .upToDate
          }
        case .invalidPayload:
          if userInitiated {
            self.state = .failed("发布信息无效")
          }
        }
      } catch {
        guard let self, !Task.isCancelled, !self.isDisabledForShutdown, self.checkGeneration == gen else { return }
        if userInitiated {
          self.state = .failed("无法连接 GitHub")
        }
      }
    }
  }

  func dismissBanner() {
    if let update = availableUpdate {
      dismissedTag = update.tagName
    }
  }

  @discardableResult
  func openDownloadPage() -> Bool {
    guard !isDisabledForShutdown, let update = availableUpdate else { return false }
    let opened = NSWorkspace.shared.open(update.releaseURL)
    if !opened {
      state = .failed("无法打开浏览器")
    }
    return opened
  }

  private static func fetchLatestRelease(currentVersion: String) async throws -> FetchOutcome {
    var request = URLRequest(url: latestReleaseAPI)
    request.timeoutInterval = 8
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
    request.setValue("ElyxZhHelper/\(currentVersion)", forHTTPHeaderField: "User-Agent")

    let (data, response) = try await apiSession.data(for: request)
    guard let http = response as? HTTPURLResponse else {
      throw URLError(.badServerResponse)
    }
    if (300...399).contains(http.statusCode) {
      return .invalidPayload
    }
    guard (200...299).contains(http.statusCode) else {
      throw URLError(.badServerResponse)
    }
    guard isValidAPIRequestURL(http.url) else {
      return .invalidPayload
    }
    return parseReleasePayload(data)
  }

  nonisolated static func isValidAPIRequestURL(_ url: URL?) -> Bool {
    guard let url,
          url.scheme?.lowercased() == "https",
          url.host?.lowercased() == allowedAPIHost,
          url.port == nil,
          url.user == nil,
          url.password == nil,
          url.path == allowedAPIPath,
          url.query == nil,
          url.fragment == nil else {
      return false
    }
    return true
  }

  static func parseReleasePayload(_ data: Data) -> FetchOutcome {
    guard let payload = try? JSONDecoder().decode(GitHubReleasePayload.self, from: data) else {
      return .invalidPayload
    }
    let parsed = parseVersion(payload.tagName)
    guard parsed != .invalid else {
      return .invalidPayload
    }
    guard let url = validatedReleaseURL(payload.htmlUrl, matchingTag: payload.tagName) else {
      return .invalidPayload
    }
    guard !payload.draft, !payload.prerelease else {
      return .noStableRelease
    }

    switch parsed {
    case .stable(let major, let minor, let patch):
      let canonicalVersion = "\(major).\(minor).\(patch)"
      return .release(AvailableUpdate(version: canonicalVersion, tagName: payload.tagName, releaseURL: url))
    case .prerelease:
      return .noStableRelease
    case .invalid:
      return .invalidPayload
    }
  }

  static func validatedReleaseURL(_ htmlUrl: String, matchingTag tagName: String) -> URL? {
    guard !tagName.isEmpty,
          tagName != ".",
          tagName != "..",
          !tagName.contains("/"),
          !tagName.contains("\\"),
          !tagName.contains("?"),
          !tagName.contains("#"),
          let url = URL(string: htmlUrl),
          url.scheme?.lowercased() == "https",
          url.host?.lowercased() == allowedReleaseHost,
          url.port == nil,
          url.user == nil,
          url.password == nil,
          url.query == nil,
          url.fragment == nil,
          url.pathComponents == expectedReleasePathComponents + [tagName] else {
      return nil
    }
    return url
  }

  static func normalizeVersion(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
      return String(trimmed.dropFirst())
    }
    return trimmed
  }

  static func parseVersion(_ raw: String) -> ParsedVersion {
    let normalized = normalizeVersion(raw)
    guard !normalized.isEmpty else { return .invalid }

    let plusParts = normalized.split(separator: "+", omittingEmptySubsequences: false)
    guard plusParts.count <= 2 else { return .invalid }
    if plusParts.count == 2, !isValidBuildMetadata(plusParts[1]) {
      return .invalid
    }

    let beforeBuild = plusParts[0]
    let dashParts = beforeBuild.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
    let core = dashParts[0]
    let prereleasePart = dashParts.count == 2 ? dashParts[1] : nil
    if let prereleasePart, !isValidPrereleaseIdentifiers(prereleasePart) {
      return .invalid
    }

    let parts = core.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 3,
          let major = parseSemVerNumericIdentifier(parts[0]),
          let minor = parseSemVerNumericIdentifier(parts[1]),
          let patch = parseSemVerNumericIdentifier(parts[2]) else {
      return .invalid
    }

    return prereleasePart == nil ? .stable(major, minor, patch) : .prerelease(major, minor, patch)
  }

  static func parseSemVer(_ version: String) -> (Int, Int, Int)? {
    if case .stable(let major, let minor, let patch) = parseVersion(version) {
      return (major, minor, patch)
    }
    return nil
  }

  static func isVersionNewer(_ candidate: String, than current: String) -> Bool {
    guard let lhs = parseSemVer(candidate), let rhs = parseSemVer(current) else {
      return false
    }
    return lhs > rhs
  }

  private static func parseSemVerNumericIdentifier(_ token: Substring) -> Int? {
    guard !token.isEmpty else { return nil }
    if token.count > 1, token.first == "0" { return nil }
    guard token.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) }) else { return nil }
    return Int(token)
  }

  private static func isValidPrereleaseIdentifiers(_ text: Substring) -> Bool {
    guard !text.isEmpty else { return false }
    let segments = text.split(separator: ".", omittingEmptySubsequences: false)
    return segments.allSatisfy { segment in
      guard isValidSemVerIdentifierChars(segment) else { return false }
      let isPureDigits = segment.unicodeScalars.allSatisfy { ("0"..."9").contains($0) }
      if isPureDigits, segment.count > 1, segment.first == "0" {
        return false
      }
      return true
    }
  }

  private static func isValidBuildMetadata(_ text: Substring) -> Bool {
    guard !text.isEmpty else { return false }
    let segments = text.split(separator: ".", omittingEmptySubsequences: false)
    return segments.allSatisfy { isValidSemVerIdentifierChars($0) }
  }

  private static func isValidSemVerIdentifierChars(_ segment: Substring) -> Bool {
    !segment.isEmpty && segment.unicodeScalars.allSatisfy { scalar in
      ("0"..."9").contains(scalar) ||
      ("A"..."Z").contains(scalar) ||
      ("a"..."z").contains(scalar) ||
      scalar == "-"
    }
  }
}
