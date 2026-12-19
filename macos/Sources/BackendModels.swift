import Foundation

struct GuiSourceAppState: Codable, Sendable, Equatable {
  let path: String
  let exists: Bool
  let version: String?
  let build: String?
  let arch: String?
  let signatureOk: Bool
  let signatureDetail: String
  let compatible: Bool
  let compatibilityMessage: String
  let running: Bool
}

struct GuiManagedState: Codable, Sendable, Equatable {
  let liveState: String
  let detail: String
  let lastTransactionId: String?
  let sourceAppPath: String?
  let linkedSourceRunning: Bool
  let destinationAppPath: String
  let destinationExists: Bool
  let destinationOccupiedByUnmanaged: Bool
  let destinationBlockedReason: String?
  let appliedAt: String?
  let sourceVersion: String?
  let profileId: String?
  let running: Bool
  let incompleteTransactions: [String]
}

struct GuiPrimaryActionSpec: Codable, Sendable, Equatable {
  let command: String
  let label: String
  let enabled: Bool
  let disabledReason: String?
  let hint: String?
}

struct GuiCapabilities: Codable, Sendable, Equatable {
  let headline: String
  let primaryAction: GuiPrimaryActionSpec
  let sourceRunningConflict: Bool
  let sourceRunningToQuitPath: String?
  let canApply: Bool
  let canOpen: Bool
  let canReveal: Bool
  let canRestore: Bool
  let canChangeDestination: Bool
  let canVerify: Bool
  let canQuitManaged: Bool
  let destinationConflictReason: String?
}

struct GuiCatalogSummary: Codable, Sendable, Equatable {
  let locale: String
  let profileId: String
  let messageCount: Int
  let ruleCount: Int
  let editCount: Int
}

struct GuiDefaults: Codable, Sendable, Equatable {
  let sourceAppPath: String
  let destinationAppPath: String
  let locale: String
  let profileId: String
}

struct GuiActiveJob: Codable, Sendable, Equatable {
  let jobId: String
  let action: String
  let step: Int
  let totalSteps: Int
  let label: String
  let detail: String?
  let startedAt: String
}

struct GuiDashboardState: Codable, Sendable, Equatable {
  let toolVersion: String
  let os: String
  let sourceApp: GuiSourceAppState
  let managed: GuiManagedState
  let capabilities: GuiCapabilities
  let catalog: GuiCatalogSummary
  let defaults: GuiDefaults
  let activeJob: GuiActiveJob?
}

struct GuiProgressEvent: Codable, Sendable, Equatable {
  let jobId: String
  let action: String
  let status: String
  let step: Int
  let totalSteps: Int
  let label: String
  let detail: String?
  let timestamp: String
  let error: String?
}

struct VerifyOutcome: Codable, Sendable {
  let ok: Bool
  let matchedRules: Int
  let totalEdits: Int
  let errors: [String]
}

struct RestoreOutcome: Decodable {
  let restoredPath: String
}

struct RecoverOutcome: Codable, Sendable {
  let logs: [String]
  let remainingIncompleteCount: Int
  let allResolved: Bool
}

struct ApplyOutcome: Codable, Sendable {
  let modifiedFiles: [String]
  let totalEdits: Int
}

struct ActionEnvelope<T: Decodable>: Decodable {
  let jobId: String
  let result: T
}

struct NativeReadyPayload: Codable, Sendable {
  let url: String
  let port: Int
}

struct BackendErrorResponse: Codable, Sendable {
  let error: String
}

struct BackendConnection: Sendable {
  let baseURL: URL
  let port: Int
  let sessionToken: String
}

enum BackendLifecycleState: Sendable, Equatable {
  case idle
  case starting
  case ready
  case stopping
  case stopped
  case failed(String)
}

enum ShutdownOutcome: Sendable, Equatable {
  case exited
  case timedOut
}

enum BackendClientError: LocalizedError {
  case missingNodeRuntime
  case missingBuildArtifacts(String)
  case startupFailed(String)
  case tokenGenerationFailed
  case invalidResponse
  case serverError(String)

  var errorDescription: String? {
    switch self {
    case .missingNodeRuntime:
      return "未找到 Node.js 运行时。请安装 Node.js 24+，或在项目目录执行 npm run build:mac-app 重新生成桌面助手。"
    case .missingBuildArtifacts(let path):
      return "未找到编译产物，请先运行 npm run build。\n预期路径：\(path)"
    case .startupFailed(let detail):
      return detail.isEmpty ? "本地服务启动失败" : detail
    case .tokenGenerationFailed:
      return "无法生成安全的本地会话凭证"
    case .invalidResponse:
      return "本地服务返回了无法解析的数据"
    case .serverError(let message):
      return message
    }
  }
}
