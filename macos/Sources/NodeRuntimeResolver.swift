import Darwin
import Foundation

enum NodeRuntimeResolver {
  private static let minimumMajorVersion = 24
  private static let probeTimeoutSeconds = 2.0

  static func resolve() throws -> (nodePath: String, projectRoot: String) {
    let info = Bundle.main.infoDictionary ?? [:]
    let env = ProcessInfo.processInfo.environment

    let projectRoot = resolveProjectRoot(info: info, env: env)
    var seen = Set<String>()
    var rejectedNotes: [String] = []

    if let envNode = env["ELYX_ZH_NODE"]?.trimmingCharacters(in: .whitespacesAndNewlines),
       !envNode.isEmpty {
      let check = probeNodeBinary(at: envNode, workingDirectory: projectRoot)
      if check.ok {
        return (envNode, projectRoot)
      }
      throw BackendClientError.startupFailed(
        "环境变量 ELYX_ZH_NODE 指定的 Node.js 不可用（\(envNode)：\(check.detail)），需要 Node.js \(minimumMajorVersion)+。"
      )
    }

    var candidates: [String] = []
    if let bundledNode = Bundle.main.resourcePath.map({
      ($0 as NSString).appendingPathComponent("runtime/node")
    }) {
      candidates.append(bundledNode)
    }
    if let plistNode = info["ElyxZhNodePath"] as? String, !plistNode.isEmpty {
      candidates.append(plistNode)
    }
    let home = NSHomeDirectory()
    candidates.append(contentsOf: [
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "/usr/bin/node",
      (home as NSString).appendingPathComponent(".volta/bin/node"),
      (home as NSString).appendingPathComponent(".asdf/shims/node"),
      (home as NSString).appendingPathComponent(".local/share/mise/shims/node"),
    ])

    for candidate in candidates {
      let normalized = (candidate as NSString).standardizingPath
      guard seen.insert(normalized).inserted else { continue }
      guard FileManager.default.isExecutableFile(atPath: normalized) else { continue }
      let check = probeNodeBinary(at: normalized, workingDirectory: projectRoot)
      if check.ok {
        return (normalized, projectRoot)
      }
      rejectedNotes.append("\(normalized)（\(check.detail)）")
    }

    if !rejectedNotes.isEmpty {
      throw BackendClientError.startupFailed(
        "未找到 Node.js \(minimumMajorVersion)+ 运行环境（已跳过：\(rejectedNotes.joined(separator: "；"))）。"
      )
    }
    throw BackendClientError.missingNodeRuntime
  }

  private static func resolveProjectRoot(info: [String: Any], env: [String: String]) -> String {
    let bundledAppRoot = Bundle.main.resourcePath.map {
      ($0 as NSString).appendingPathComponent("app")
    }
    if let envRoot = env["ELYX_ZH_PROJECT_ROOT"], !envRoot.isEmpty {
      return envRoot
    }
    if let bundled = bundledAppRoot,
       FileManager.default.fileExists(
         atPath: (bundled as NSString).appendingPathComponent("dist/src/cli/index.js")
       ) {
      return bundled
    }
    if let plistRoot = info["ElyxZhProjectRoot"] as? String, !plistRoot.isEmpty {
      return plistRoot
    }
    return FileManager.default.currentDirectoryPath
  }

  private static func probeNodeBinary(
    at nodePath: String,
    workingDirectory: String
  ) -> (ok: Bool, detail: String) {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: nodePath)
    proc.arguments = ["-v"]
    if FileManager.default.fileExists(atPath: workingDirectory) {
      proc.currentDirectoryURL = URL(fileURLWithPath: workingDirectory)
    }
    let outPipe = Pipe()
    proc.standardOutput = outPipe
    proc.standardError = FileHandle.nullDevice

    let dataLock = NSLock()
    var collected = Data()
    var isClosed = false
    let eofReached = DispatchSemaphore(value: 0)
    var eofSignaled = false
    let outHandle = outPipe.fileHandleForReading
    let fd = outHandle.fileDescriptor
    let flags = fcntl(fd, F_GETFL)
    if flags >= 0 {
      _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
    }
    outHandle.readabilityHandler = { handle in
      dataLock.lock()
      defer { dataLock.unlock() }
      guard !isClosed else { return }
      var buf = [UInt8](repeating: 0, count: 4096)
      let n = Darwin.read(handle.fileDescriptor, &buf, buf.count)
      if n > 0 {
        if collected.count < 4096 {
          let take = min(n, 4096 - collected.count)
          collected.append(contentsOf: buf[0..<take])
        }
        return
      }
      if n < 0 && (errno == EAGAIN || errno == EINTR) {
        return
      }
      if !eofSignaled {
        eofSignaled = true
        eofReached.signal()
      }
      handle.readabilityHandler = nil
    }

    let exited = DispatchSemaphore(value: 0)
    proc.terminationHandler = { _ in exited.signal() }

    defer {
      dataLock.lock()
      isClosed = true
      outHandle.readabilityHandler = nil
      try? outHandle.close()
      dataLock.unlock()
    }

    do {
      try proc.run()
    } catch {
      return (false, "无法执行：\(error.localizedDescription)")
    }

    let deadline = DispatchTime.now() + probeTimeoutSeconds
    if exited.wait(timeout: deadline) == .timedOut {
      proc.terminate()
      if exited.wait(timeout: .now() + 0.3) == .timedOut {
        kill(proc.processIdentifier, SIGKILL)
      }
      return (false, "版本探测超时")
    }

    // Drain any buffered stdout up to a short bounded window (never blocks if a grandchild keeps stdout open)
    _ = eofReached.wait(timeout: min(deadline, .now() + 0.1))
    let outData: Data = dataLock.withLock { collected }
    let raw = String(data: outData, encoding: .utf8)?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard proc.terminationStatus == 0 else {
      return (false, "退出码 \(proc.terminationStatus)")
    }
    guard let major = parseMajorVersion(raw) else {
      return (false, "无法识别版本：\(raw.isEmpty ? "空输出" : raw)")
    }
    guard major >= minimumMajorVersion else {
      return (false, "当前 \(raw)，需要 v\(minimumMajorVersion)+")
    }
    return (true, raw)
  }

  private static func parseMajorVersion(_ versionText: String) -> Int? {
    let trimmed = versionText.trimmingCharacters(in: .whitespacesAndNewlines)
    let withoutV = trimmed.hasPrefix("v") ? String(trimmed.dropFirst()) : trimmed
    let majorPart = withoutV.split(separator: ".").first
    return majorPart.flatMap { Int($0) }
  }
}
