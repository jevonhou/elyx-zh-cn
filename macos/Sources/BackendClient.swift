import Foundation
import Security

private final class StartupLatch: @unchecked Sendable {
  private let lock = NSLock()
  private var settled = false
  private var stdoutAccum = ""
  private var continuation: CheckedContinuation<URL, Error>?

  init(_ continuation: CheckedContinuation<URL, Error>) {
    self.continuation = continuation
  }

  func appendStdoutAndExtractURL(_ text: String) -> URL? {
    lock.withLock {
      guard !settled else { return nil }
      stdoutAccum += text
      if stdoutAccum.count > 16384 {
        stdoutAccum = String(stdoutAccum.suffix(4096))
      }
      for line in stdoutAccum.components(separatedBy: .newlines) {
        if line.hasPrefix("ELYX_ZH_NATIVE_READY=") {
          let jsonPart = String(line.dropFirst("ELYX_ZH_NATIVE_READY=".count))
            .trimmingCharacters(in: .whitespacesAndNewlines)
          if let data = jsonPart.data(using: .utf8),
             let payload = try? JSONDecoder().decode(NativeReadyPayload.self, from: data),
             let url = URL(string: payload.url),
             url.scheme == "http",
             url.host == "127.0.0.1",
             url.port == payload.port {
            stdoutAccum = ""
            return url
          }
        }
      }
      return nil
    }
  }

  func settle(_ result: Result<URL, Error>) -> Bool {
    let cont: CheckedContinuation<URL, Error>? = lock.withLock {
      guard !settled, let pending = continuation else { return nil }
      settled = true
      continuation = nil
      return pending
    }
    guard let cont else { return false }
    switch result {
    case .success(let url):
      cont.resume(returning: url)
    case .failure(let error):
      cont.resume(throwing: error)
    }
    return true
  }
}

final class BackendClient: @unchecked Sendable {
  private let lock = NSLock()
  private var lifecycle: BackendLifecycleState = .idle
  private var process: Process?
  private var stdoutPipe: Pipe?
  private var stderrPipe: Pipe?
  private var stderrBuffer = ""
  private var connection: BackendConnection?
  private var apiSession: URLSession
  private var streamSession: URLSession
  private var unexpectedExitHandler: (@Sendable (String) -> Void)?

  init() {
    self.apiSession = Self.makeAPISession()
    self.streamSession = Self.makeStreamSession()
  }

  private static func makeAPISession() -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.connectionProxyDictionary = [:]
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.timeoutIntervalForRequest = 300
    config.timeoutIntervalForResource = 600
    return URLSession(configuration: config)
  }

  private static func makeStreamSession() -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.connectionProxyDictionary = [:]
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.timeoutIntervalForRequest = .infinity
    config.timeoutIntervalForResource = .infinity
    return URLSession(configuration: config)
  }

  func setUnexpectedExitHandler(_ handler: @escaping @Sendable (String) -> Void) {
    lock.withLock {
      self.unexpectedExitHandler = handler
    }
  }

  private static func generateSessionToken() throws -> String {
    var bytes = [UInt8](repeating: 0, count: 32)
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    guard status == errSecSuccess else {
      throw BackendClientError.tokenGenerationFailed
    }
    return bytes.map { String(format: "%02x", $0) }.joined()
  }

  private func resolveNodeAndProjectRoot() -> (String, String)? {
    let info = Bundle.main.infoDictionary ?? [:]
    let env = ProcessInfo.processInfo.environment

    let bundledAppRoot = Bundle.main.resourcePath.map {
      ($0 as NSString).appendingPathComponent("app")
    }
    let projectRoot: String
    if let envRoot = env["ELYX_ZH_PROJECT_ROOT"], !envRoot.isEmpty {
      projectRoot = envRoot
    } else if let bundled = bundledAppRoot,
              FileManager.default.fileExists(
                atPath: (bundled as NSString).appendingPathComponent("dist/src/cli/index.js")
              ) {
      projectRoot = bundled
    } else if let plistRoot = info["ElyxZhProjectRoot"] as? String, !plistRoot.isEmpty {
      projectRoot = plistRoot
    } else {
      projectRoot = FileManager.default.currentDirectoryPath
    }

    var candidates: [String] = []
    if let envNode = env["ELYX_ZH_NODE"], !envNode.isEmpty { candidates.append(envNode) }
    if let plistNode = info["ElyxZhNodePath"] as? String, !plistNode.isEmpty {
      candidates.append(plistNode)
    }
    candidates.append(contentsOf: [
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "/usr/bin/node",
    ])

    for candidate in candidates where FileManager.default.isExecutableFile(atPath: candidate) {
      return (candidate, projectRoot)
    }
    return nil
  }

  private func prepareForStart(proc: Process, outPipe: Pipe, errPipe: Pipe) {
    let oldSessions: (URLSession, URLSession) = lock.withLock {
      let prev = (self.apiSession, self.streamSession)
      self.apiSession = Self.makeAPISession()
      self.streamSession = Self.makeStreamSession()
      self.lifecycle = .starting
      self.process = proc
      self.stdoutPipe = outPipe
      self.stderrPipe = errPipe
      self.stderrBuffer = ""
      self.connection = nil
      return prev
    }
    oldSessions.0.invalidateAndCancel()
    oldSessions.1.invalidateAndCancel()
  }

  private func appendStderr(_ text: String) {
    lock.withLock {
      if self.stderrBuffer.count < 16384 {
        self.stderrBuffer += text
      }
    }
  }

  private func readStderr() -> String {
    lock.withLock {
      self.stderrBuffer.trimmingCharacters(in: .whitespacesAndNewlines)
    }
  }

  private func markReady(_ conn: BackendConnection) -> Bool {
    lock.withLock {
      guard self.lifecycle == .starting else { return false }
      self.connection = conn
      self.lifecycle = .ready
      return true
    }
  }

  private func handleProcessTermination(proc: Process, latch: StartupLatch) {
    let errText = readStderr()
    let reason = errText.isEmpty
      ? "本地服务意外退出（退出码：\(proc.terminationStatus)）"
      : errText

    let settledStartup = latch.settle(.failure(BackendClientError.startupFailed(reason)))
    if settledStartup {
      cleanupPipesAndClearProcess(matching: proc, nextState: .failed(reason))
      return
    }

    let exitCallback: (@Sendable (String) -> Void)? = lock.withLock {
      guard self.process === proc else { return nil }
      self.process = nil
      self.connection = nil
      self.stdoutPipe?.fileHandleForReading.readabilityHandler = nil
      self.stderrPipe?.fileHandleForReading.readabilityHandler = nil
      self.stdoutPipe = nil
      self.stderrPipe = nil
      if self.lifecycle == .stopping || self.lifecycle == .stopped {
        self.lifecycle = .stopped
        return nil
      }
      self.lifecycle = .failed(reason)
      return self.unexpectedExitHandler
    }
    exitCallback?(reason)
  }

  private func cleanupPipesAndClearProcess(
    matching proc: Process?,
    nextState: BackendLifecycleState,
    sendTerminate: Bool = false
  ) {
    let toTerminate: Process? = lock.withLock {
      if let proc, self.process !== proc { return nil }
      let active = self.process
      self.stdoutPipe?.fileHandleForReading.readabilityHandler = nil
      self.stderrPipe?.fileHandleForReading.readabilityHandler = nil
      self.stdoutPipe = nil
      self.stderrPipe = nil
      self.connection = nil
      if active == nil || active?.isRunning == false {
        self.process = nil
        self.lifecycle = nextState
      }
      return sendTerminate ? active : nil
    }
    if let toTerminate, toTerminate.isRunning {
      toTerminate.terminate()
    }
  }

  func start() async throws -> BackendConnection {
    guard let (nodePath, projectRoot) = resolveNodeAndProjectRoot() else {
      throw BackendClientError.missingNodeRuntime
    }
    let cliPath = (projectRoot as NSString).appendingPathComponent("dist/src/cli/index.js")
    guard FileManager.default.fileExists(atPath: cliPath) else {
      throw BackendClientError.missingBuildArtifacts(cliPath)
    }

    let sessionToken = try Self.generateSessionToken()
    let handshakeData = try JSONSerialization.data(withJSONObject: ["sessionToken": sessionToken])

    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: nodePath)
    proc.arguments = [cliPath, "gui", "--no-open", "--native"]
    proc.currentDirectoryURL = URL(fileURLWithPath: projectRoot)

    let inPipe = Pipe()
    let outPipe = Pipe()
    let errPipe = Pipe()
    proc.standardInput = inPipe
    proc.standardOutput = outPipe
    proc.standardError = errPipe

    prepareForStart(proc: proc, outPipe: outPipe, errPipe: errPipe)

    let baseURL: URL
    do {
      baseURL = try await withCheckedThrowingContinuation { continuation in
        let latch = StartupLatch(continuation)

        outPipe.fileHandleForReading.readabilityHandler = { handle in
          let data = handle.availableData
          if data.isEmpty {
            handle.readabilityHandler = nil
            return
          }
          guard let text = String(data: data, encoding: .utf8) else { return }
          if let url = latch.appendStdoutAndExtractURL(text) {
            _ = latch.settle(.success(url))
          }
        }

        errPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
          let data = handle.availableData
          if data.isEmpty {
            handle.readabilityHandler = nil
            return
          }
          if let self, let text = String(data: data, encoding: .utf8) {
            self.appendStderr(text)
          }
        }

        proc.terminationHandler = { [weak self] terminated in
          self?.handleProcessTermination(proc: terminated, latch: latch)
        }

        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 12) { [weak self] in
          if latch.settle(.failure(BackendClientError.startupFailed("等待本地服务响应超时"))) {
            self?.cleanupPipesAndClearProcess(
              matching: proc,
              nextState: .failed("等待本地服务响应超时"),
              sendTerminate: true
            )
          }
        }

        do {
          try proc.run()
          try inPipe.fileHandleForWriting.write(contentsOf: handshakeData)
          try inPipe.fileHandleForWriting.close()
        } catch {
          try? inPipe.fileHandleForWriting.close()
          if latch.settle(.failure(BackendClientError.startupFailed(error.localizedDescription))) {
            self.cleanupPipesAndClearProcess(
              matching: proc,
              nextState: .failed(error.localizedDescription),
              sendTerminate: true
            )
          }
        }
      }
    } catch {
      cleanupPipesAndClearProcess(matching: proc, nextState: .failed(error.localizedDescription), sendTerminate: true)
      throw error
    }

    guard let port = baseURL.port else {
      cleanupPipesAndClearProcess(matching: proc, nextState: .failed("无效本地端口"), sendTerminate: true)
      throw BackendClientError.invalidResponse
    }

    let conn = BackendConnection(baseURL: baseURL, port: port, sessionToken: sessionToken)
    guard markReady(conn) else {
      cleanupPipesAndClearProcess(matching: proc, nextState: .stopped, sendTerminate: true)
      throw BackendClientError.startupFailed("服务在启动期间已中止")
    }
    return conn
  }

  private func currentContext() throws -> (BackendConnection, URLSession, URLSession) {
    try lock.withLock {
      guard self.lifecycle == .ready, let conn = self.connection else {
        throw BackendClientError.startupFailed("本地服务尚未就绪")
      }
      return (conn, self.apiSession, self.streamSession)
    }
  }

  private static let strictQueryValueAllowed: CharacterSet = {
    var set = CharacterSet.urlQueryAllowed
    set.remove(charactersIn: "+&=?#%")
    return set
  }()

  /// Percent-encodes query parameter values so literal `+` becomes `%2B` and is never decoded as space by URLSearchParams.
  static func encodeQueryValue(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: strictQueryValueAllowed) ?? value
  }

  func fetchDashboardState(appPath: String?, outPath: String?) async throws -> GuiDashboardState {
    let (conn, session, _) = try currentContext()
    var components = URLComponents(
      url: conn.baseURL.appendingPathComponent("api/state"),
      resolvingAgainstBaseURL: false
    )!
    var pairs: [String] = []
    if let appPath, !appPath.isEmpty {
      pairs.append("app=\(Self.encodeQueryValue(appPath))")
    }
    if let outPath, !outPath.isEmpty {
      pairs.append("out=\(Self.encodeQueryValue(outPath))")
    }
    if !pairs.isEmpty {
      components.percentEncodedQuery = pairs.joined(separator: "&")
    }
    var request = URLRequest(url: components.url!)
    request.httpMethod = "GET"
    request.setValue(conn.sessionToken, forHTTPHeaderField: "X-Elyx-Token")

    let (data, response) = try await session.data(for: request)
    try validateResponse(data: data, response: response)
    return try JSONDecoder().decode(GuiDashboardState.self, from: data)
  }

  func postAction(_ endpoint: String, body: [String: String] = [:]) async throws -> Data {
    let (conn, session, _) = try currentContext()
    var request = URLRequest(url: conn.baseURL.appendingPathComponent("api/\(endpoint)"))
    request.httpMethod = "POST"
    request.setValue(conn.sessionToken, forHTTPHeaderField: "X-Elyx-Token")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: body)

    let (data, response) = try await session.data(for: request)
    try validateResponse(data: data, response: response)
    return data
  }

  private func validateResponse(data: Data, response: URLResponse) throws {
    guard let http = response as? HTTPURLResponse else {
      throw BackendClientError.invalidResponse
    }
    guard (200...299).contains(http.statusCode) else {
      if let err = try? JSONDecoder().decode(BackendErrorResponse.self, from: data) {
        throw BackendClientError.serverError(err.error)
      }
      throw BackendClientError.serverError("请求失败（HTTP \(http.statusCode)）")
    }
  }

  func progressEvents() -> AsyncStream<GuiProgressEvent> {
    AsyncStream { continuation in
      let task = Task {
        while !Task.isCancelled {
          let stateSnapshot: (BackendLifecycleState, BackendConnection?, URLSession) = self.lock.withLock {
            (self.lifecycle, self.connection, self.streamSession)
          }
          switch stateSnapshot.0 {
          case .stopping, .stopped, .failed:
            continuation.finish()
            return
          case .idle, .starting:
            try? await Task.sleep(for: .milliseconds(300))
            continue
          case .ready:
            break
          }
          guard let conn = stateSnapshot.1 else {
            try? await Task.sleep(for: .milliseconds(400))
            continue
          }

          var request = URLRequest(url: conn.baseURL.appendingPathComponent("api/events"))
          request.httpMethod = "GET"
          request.setValue(conn.sessionToken, forHTTPHeaderField: "X-Elyx-Token")
          request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
          do {
            let (bytes, response) = try await stateSnapshot.2.bytes(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
              try? await Task.sleep(for: .seconds(1))
              continue
            }
            var currentEvent: String?
            for try await line in bytes.lines {
              if Task.isCancelled { break }
              if line.hasPrefix("event:") {
                currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
              } else if line.hasPrefix("data:") {
                let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                if currentEvent == nil || currentEvent == "progress",
                   let jsonData = payload.data(using: .utf8),
                   let event = try? JSONDecoder().decode(GuiProgressEvent.self, from: jsonData) {
                  continuation.yield(event)
                }
                currentEvent = nil
              }
            }
          } catch {
            if Task.isCancelled { break }
          }
          try? await Task.sleep(for: .milliseconds(800))
        }
        continuation.finish()
      }

      continuation.onTermination = { _ in
        task.cancel()
      }
    }
  }

  /// Gracefully drains any active backend transaction via POST /api/shutdown without blocking the main thread.
  /// Reports `.exited` ONLY when the child process has actually terminated; returns `.timedOut` if still running.
  func gracefulShutdown() async -> ShutdownOutcome {
    let snapshot: (Process?, BackendConnection?, URLSession, URLSession) = lock.withLock {
      if self.lifecycle == .stopped {
        return (nil, nil, self.apiSession, self.streamSession)
      }
      self.lifecycle = .stopping
      return (self.process, self.connection, self.apiSession, self.streamSession)
    }

    var shutdownRequestSucceeded = false
    if let conn = snapshot.1 {
      var request = URLRequest(url: conn.baseURL.appendingPathComponent("api/shutdown"))
      request.httpMethod = "POST"
      request.setValue(conn.sessionToken, forHTTPHeaderField: "X-Elyx-Token")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = Data("{}".utf8)
      if let (_, response) = try? await snapshot.2.data(for: request),
         let http = response as? HTTPURLResponse,
         (200...299).contains(http.statusCode) {
        shutdownRequestSucceeded = true
      }
    }

    if let proc = snapshot.0, proc.isRunning {
      if !shutdownRequestSucceeded {
        proc.terminate()
      }
      let maxChecks = shutdownRequestSucceeded ? 160 : 200
      for _ in 0..<maxChecks {
        if !proc.isRunning { break }
        try? await Task.sleep(for: .milliseconds(50))
      }
      if proc.isRunning {
        return .timedOut
      }
    }

    cleanupPipesAndClearProcess(matching: snapshot.0, nextState: .stopped, sendTerminate: false)
    snapshot.2.invalidateAndCancel()
    snapshot.3.invalidateAndCancel()
    return .exited
  }

  /// Explicitly invoked only when the user chooses to force-terminate after a graceful drain timeout.
  func forceTerminateBackend() {
    let snapshot: (Process?, URLSession, URLSession) = lock.withLock {
      let proc = self.process
      self.process = nil
      self.connection = nil
      self.stdoutPipe?.fileHandleForReading.readabilityHandler = nil
      self.stderrPipe?.fileHandleForReading.readabilityHandler = nil
      self.stdoutPipe = nil
      self.stderrPipe = nil
      self.lifecycle = .stopped
      return (proc, self.apiSession, self.streamSession)
    }
    if let proc = snapshot.0, proc.isRunning {
      kill(proc.processIdentifier, SIGKILL)
    }
    snapshot.1.invalidateAndCancel()
    snapshot.2.invalidateAndCancel()
  }
}
