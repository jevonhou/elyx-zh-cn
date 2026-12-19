export type TargetOS = 'darwin' | 'win32' | 'linux';

export type Surface =
  | 'menu'
  | 'commands'
  | 'settings'
  | 'wizard'
  | 'inspector'
  | 'toolbar'
  | 'canvas-ui'
  | 'context-menu'
  | 'dialogs'
  | 'ai-ui'
  | 'sign-in'
  | 'common'
  | 'other';

export type CandidateStatus = 'eligible' | 'review' | 'protected' | 'unsupported';

export type NodeKind = 'string-literal' | 'template-literal' | 'html-title';

export type QuoteStyle = "'" | '"' | '`' | 'html';

export type MessageStatus =
  | 'discovered'
  | 'classified'
  | 'translated'
  | 'reviewed'
  | 'approved'
  | 'blocked'
  | 'stale'
  | 'obsolete'
  | 'protected';

export interface AppIdentity {
  readonly bundleId: string;
  readonly version: string;
  readonly build: string;
  readonly os: TargetOS;
  readonly arch: string;
  readonly appPath: string;
  readonly asarPath: string;
  readonly executablePath: string;
  readonly executableSha256: string;
  readonly plistSha256: string;
  readonly asarSha256: string;
  readonly headerSha256: string;
  readonly plistIntegrityHash?: string;
}

export interface StagingBundleLayout {
  readonly stagingAppPath: string;
  readonly asarPath: string;
}

export interface DestinationCheckResult {
  readonly ok: boolean;
  readonly existingManaged: boolean;
  readonly canonicalDestination?: string;
  readonly reason?: string;
}

export interface RestoreTargetCheckResult {
  readonly ok: boolean;
  readonly canonicalDestination?: string;
  readonly reason?: string;
}

export interface ManagedInstallRef {
  readonly sourceAppPath: string;
  readonly destinationAppPath: string;
  readonly snapshotDir: string;
  readonly sourceVersion: string;
  readonly sourceAsarSha256: string;
  readonly patchedAsarSha256: string;
}

export interface ExtractedCandidate {
  readonly filePath: string;
  readonly logicalTarget: string;
  readonly surface: Surface;
  readonly kind: NodeKind;
  readonly astRole: string;
  readonly start: number;
  readonly end: number;
  readonly quoteStyle: QuoteStyle;
  readonly sourceText: string;
  readonly sourceDigest: string;
  readonly contextKey: string;
  readonly contextDigest: string;
  readonly slotCount: number;
  readonly slotExpressions: readonly string[];
  readonly originalSliceHash: string;
  readonly status: CandidateStatus;
  readonly reason?: string;
}

export interface LocaleMessage {
  readonly text: string;
  readonly slots?: readonly number[];
  readonly status: MessageStatus;
  readonly note?: string;
}

export interface LocaleDocument {
  readonly schemaVersion: 1;
  readonly locale: string;
  readonly domain: string;
  readonly messages: Readonly<Record<string, LocaleMessage>>;
}

export interface ProfileRule {
  readonly messageId: string;
  readonly surface: Surface;
  readonly astRole: string;
  readonly logicalTarget?: string;
  readonly sourceDigest: string;
  readonly contextDigest?: string;
  readonly slotCount?: number;
  readonly expectedMatches?: number;
}

export interface VersionProfile {
  readonly schemaVersion: 1;
  readonly profileId: string;
  readonly target: {
    readonly bundleId: string;
    readonly version: string;
    readonly build?: string;
    readonly os: TargetOS;
    readonly arch: string;
    readonly asarSha256?: string;
    readonly headerSha256?: string;
  };
  readonly rules: readonly ProfileRule[];
}

export interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
  readonly messageId: string;
  readonly quoteStyle: QuoteStyle;
  readonly expectedOriginalSliceHash: string;
}

export interface FileEditPlan {
  readonly filePath: string;
  readonly logicalTarget: string;
  readonly edits: readonly TextEdit[];
}

export interface PatchPlan {
  readonly profileId: string;
  readonly locale: string;
  readonly filePlans: readonly FileEditPlan[];
  readonly matchedRules: number;
  readonly totalEdits: number;
  readonly warnings: readonly string[];
}

export interface CatalogIndex {
  readonly locale: string;
  readonly messages: ReadonlyMap<string, LocaleMessage & { readonly domain: string }>;
}

export interface DiffReport {
  readonly fromBuild: string;
  readonly toBuild: string;
  readonly reusable: readonly string[];
  readonly added: readonly ExtractedCandidate[];
  readonly removed: readonly string[];
  readonly changed: readonly { readonly messageId: string; readonly reason: string }[];
}

export interface SurfaceStats {
  readonly surface: Surface;
  readonly totalLocations: number;
  readonly uniqueSemantics: number;
  readonly eligible: number;
  readonly translated: number | null;
  readonly review: number;
  readonly protected: number;
  readonly unsupported: number;
}

export interface ExtractionReport {
  readonly generatedAt: string;
  readonly identity: AppIdentity;
  readonly scannedFiles: number;
  readonly plannedFiles: number;
  readonly surfaceStats: readonly SurfaceStats[];
  readonly candidates: readonly ExtractedCandidate[];
}

export interface PlatformAdapter {
  readonly os: TargetOS;
  inspect(appPath: string): Promise<AppIdentity>;
  readBundleId?(appPath: string): Promise<string | null>;
  isAppRunning(appPath: string): Promise<boolean>;
  verifyOfficialSignature(appPath: string): Promise<{ readonly ok: boolean; readonly detail: string }>;
  verifyPatchedBundle(appPath: string): Promise<{ readonly ok: boolean; readonly detail: string }>;
  validateDestinationPath(
    sourceAppPath: string,
    destinationAppPath: string,
    managed: ManagedInstallRef | null,
  ): Promise<DestinationCheckResult>;
  validateRestoreTarget(
    requestedTargetPath: string | undefined,
    managed: ManagedInstallRef,
  ): Promise<RestoreTargetCheckResult>;
  validateRecoveryDestination(
    destinationAppPath: string,
    sourceAppPath: string,
  ): Promise<{ readonly ok: boolean; readonly reason?: string }>;
  createSnapshot(identity: AppIdentity, snapshotDir: string): Promise<void>;
  verifySnapshot(snapshotDir: string): Promise<{ readonly ok: boolean; readonly detail: string }>;
  createStagingCopy(sourceAppPath: string, stagingDir: string, txId: string): Promise<StagingBundleLayout>;
  restoreSnapshotIntoStaging(
    targetAppPath: string,
    snapshotDir: string,
    stagingDir: string,
    txId: string,
  ): Promise<StagingBundleLayout>;
  syncIntegrity(layout: StagingBundleLayout, newHeaderSha256: string): Promise<void>;
  finalizeSignature(layout: StagingBundleLayout): Promise<void>;
  movePath(fromPath: string, toPath: string): Promise<void>;
  removePath(targetPath: string): Promise<void>;
  pathExists(targetPath: string): boolean;
}
