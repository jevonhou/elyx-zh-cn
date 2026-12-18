import fs from 'node:fs';
import path from 'node:path';
import type {
  AppIdentity,
  DiffReport,
  ExtractionReport,
  PatchPlan,
  PlatformAdapter,
} from '../core/contracts/index.js';
import { diffExtractionSnapshots } from '../core/matching/index.js';
import { buildPatchPlanResult } from '../core/planning/index.js';
import { validateAllContracts } from '../core/validation/index.js';
import { discoverElyxTargets } from '../adapters/elyx/discovery.js';
import { AsarArchiveReader, rebuildAsarArchive } from '../archive/asar.js';
import { TransactionManager, type ManagedInstallState } from '../transaction/coordinator.js';
import {
  loadLocaleCatalog,
  loadProtectedGlossaryTerms,
  loadVersionProfile,
  resolveRepoRoot,
} from './loader.js';
import { buildVerifiedOverrides, extractFromIdentity } from './scanner.js';

export interface AppServicesOptions {
  readonly platform: PlatformAdapter;
  readonly txManager?: TransactionManager;
  readonly repoRoot?: string;
}

export interface VerifyOutcome {
  readonly ok: boolean;
  readonly identity: AppIdentity;
  readonly plan?: PatchPlan;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export interface ApplyOutcome {
  readonly transactionId: string;
  readonly destinationAppPath: string;
  readonly snapshotDir: string;
  readonly totalEdits: number;
  readonly modifiedFiles: readonly string[];
  readonly newHeaderSha256: string | null;
  readonly signatureVerified: boolean | null;
  readonly dryRun: boolean;
}

export interface LiveStatusReport {
  readonly dataRoot: string;
  readonly managed: ManagedInstallState | null;
  readonly liveState: 'none' | 'ok' | 'missing' | 'modified';
  readonly detail: string;
}

export class LocalizationApplication {
  private readonly platform: PlatformAdapter;
  private readonly txManager: TransactionManager;
  private readonly repoRoot: string;

  constructor(options: AppServicesOptions) {
    this.platform = options.platform;
    this.txManager = options.txManager ?? new TransactionManager();
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
  }

  private async verifyIdentityAndPlan(
    identity: AppIdentity,
    locale: string,
    profileId: string,
    requireOfficialSignature: boolean,
  ): Promise<VerifyOutcome> {
    const catalog = loadLocaleCatalog(locale, this.repoRoot);
    const profile = loadVersionProfile(profileId, this.repoRoot);
    const protectedTerms = loadProtectedGlossaryTerms(this.repoRoot);

    const validation = validateAllContracts(identity, profile, catalog, protectedTerms);
    const errors = [...validation.errors];
    const warnings = [...validation.warnings];

    if (requireOfficialSignature) {
      const sig = await this.platform.verifyOfficialSignature(identity.appPath);
      if (!sig.ok) {
        errors.push(sig.detail);
      }
    }

    if (errors.length > 0) {
      return { ok: false, identity, errors, warnings };
    }

    const report = extractFromIdentity(identity, this.repoRoot);
    const planResult = buildPatchPlanResult(report.candidates, profile, catalog, {
      strictExpectedMatches: true,
    });
    warnings.push(...planResult.warnings);
    if (!planResult.ok || !planResult.plan) {
      errors.push(...planResult.errors);
      return { ok: false, identity, errors, warnings };
    }

    try {
      const reader = new AsarArchiveReader(identity.asarPath);
      buildVerifiedOverrides(reader, planResult.plan);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      return { ok: false, identity, errors, warnings };
    }

    return { ok: true, identity, plan: planResult.plan, errors, warnings };
  }

  async inspect(appPath: string): Promise<{
    readonly identity: AppIdentity;
    readonly running: boolean;
    readonly signature: { readonly ok: boolean; readonly detail: string };
    readonly discovery: {
      readonly mainMode: string;
      readonly htmlCount: number;
      readonly rendererChunks: number;
      readonly mainModules: number;
      readonly unresolvedLocalImports: number;
    };
  }> {
    const identity = await this.platform.inspect(appPath);
    const running = await this.platform.isAppRunning(appPath);
    const signature = await this.platform.verifyOfficialSignature(appPath);
    const reader = new AsarArchiveReader(identity.asarPath);
    const disc = discoverElyxTargets(reader);

    return {
      identity,
      running,
      signature,
      discovery: {
        mainMode: disc.mainMode,
        htmlCount: disc.htmlEntries.length,
        rendererChunks: disc.rendererChunks.length,
        mainModules: disc.mainModules.length,
        unresolvedLocalImports: disc.unresolvedLocalImports.length,
      },
    };
  }

  async extract(appPath: string, savePrivateIndex = true): Promise<{
    readonly report: ExtractionReport;
    readonly indexPath?: string;
  }> {
    const identity = await this.platform.inspect(appPath);
    const report = extractFromIdentity(identity, this.repoRoot);

    let indexPath: string | undefined;
    if (savePrivateIndex) {
      this.txManager.ensureDirs();
      indexPath = path.join(
        this.txManager.indexesDir,
        `extract-${identity.version}-${identity.headerSha256.slice(0, 12)}.json`,
      );
      fs.writeFileSync(indexPath, JSON.stringify(report, null, 2), 'utf8');
    }

    return indexPath ? { report, indexPath } : { report };
  }

  async diff(profileId: string, targetAppPath: string): Promise<DiffReport> {
    const profile = loadVersionProfile(profileId, this.repoRoot);
    const { report } = await this.extract(targetAppPath, false);
    return diffExtractionSnapshots(
      profile.profileId,
      `${report.identity.version}-${report.identity.headerSha256.slice(0, 12)}`,
      profile,
      report.candidates,
    );
  }

  async verify(appPath: string, locale: string, profileId: string): Promise<VerifyOutcome> {
    const identity = await this.platform.inspect(appPath);
    return this.verifyIdentityAndPlan(identity, locale, profileId, true);
  }

  async apply(options: {
    readonly appPath: string;
    readonly destinationAppPath: string;
    readonly locale: string;
    readonly profileId: string;
    readonly mode?: 'copy';
    readonly dryRun?: boolean;
  }): Promise<ApplyOutcome> {
    const mode = options.mode ?? 'copy';
    if (mode !== 'copy') {
      throw new Error(`Unsupported apply mode "${String(mode)}"; MVP only supports "copy"`);
    }

    if (options.dryRun) {
      const managed = this.txManager.loadManagedState();
      const dstCheck = await this.platform.validateDestinationPath(
        options.appPath,
        options.destinationAppPath,
        managed,
      );
      if (!dstCheck.ok || !dstCheck.canonicalDestination) {
        throw new Error(dstCheck.reason ?? 'Destination path rejected');
      }
      if (managed && !dstCheck.existingManaged && this.platform.pathExists(managed.destinationAppPath)) {
        throw new Error(
          `A managed copy already exists at "${managed.destinationAppPath}"; restore it first or target the same path`,
        );
      }
      const verified = await this.verify(options.appPath, options.locale, options.profileId);
      if (!verified.ok || !verified.plan) {
        throw new Error(`Verification failed:\n- ${verified.errors.join('\n- ')}`);
      }
      const snapshotDir = this.txManager.snapshotPathFor(
        verified.identity.version,
        verified.identity.asarSha256,
        verified.identity.executableSha256,
        verified.identity.plistSha256,
      );
      return {
        transactionId: 'dry-run',
        destinationAppPath: dstCheck.canonicalDestination,
        snapshotDir,
        totalEdits: verified.plan.totalEdits,
        modifiedFiles: verified.plan.filePlans.map((f) => f.filePath),
        newHeaderSha256: null,
        signatureVerified: null,
        dryRun: true,
      };
    }

    const releaseLock = this.txManager.acquireLock();
    let txId: string | undefined;

    try {
      const incomplete = this.txManager.listIncompleteTransactionIds();
      if (incomplete.length > 0) {
        throw new Error(
          `Found incomplete transaction(s) [${incomplete.join(', ')}]; run "elyx-zh recover" first`,
        );
      }

      const managed = this.txManager.loadManagedState();
      const dstCheck = await this.platform.validateDestinationPath(
        options.appPath,
        options.destinationAppPath,
        managed,
      );
      if (!dstCheck.ok || !dstCheck.canonicalDestination) {
        throw new Error(dstCheck.reason ?? 'Destination path rejected');
      }
      if (managed && !dstCheck.existingManaged && this.platform.pathExists(managed.destinationAppPath)) {
        throw new Error(
          `A managed copy already exists at "${managed.destinationAppPath}"; restore it first or target the same path`,
        );
      }
      if (dstCheck.existingManaged && (await this.platform.isAppRunning(dstCheck.canonicalDestination))) {
        throw new Error(
          `Managed copy is currently running; quit it before updating: ${dstCheck.canonicalDestination}`,
        );
      }

      // Create durable transaction record BEFORE creating staging so partial copies are always tracked
      let tx = this.txManager.createTransaction({
        kind: 'apply',
        sourceAppPath: path.resolve(options.appPath),
        destinationAppPath: dstCheck.canonicalDestination,
        snapshotDir: '',
        locale: options.locale,
        profileId: options.profileId,
        sourceAsarSha256: '',
      });
      txId = tx.id;

      const layout = await this.platform.createStagingCopy(
        options.appPath,
        this.txManager.stagingDir,
        tx.id,
      );
      const frozenIdentity = await this.platform.inspect(layout.stagingAppPath);
      const snapshotDir = this.txManager.snapshotPathFor(
        frozenIdentity.version,
        frozenIdentity.asarSha256,
        frozenIdentity.executableSha256,
        frozenIdentity.plistSha256,
      );
      tx = this.txManager.updatePhase(tx, 'STAGING_READY', {
        snapshotDir,
        sourceAsarSha256: frozenIdentity.asarSha256,
      });

      const verified = await this.verifyIdentityAndPlan(
        frozenIdentity,
        options.locale,
        options.profileId,
        true,
      );
      if (!verified.ok || !verified.plan) {
        throw new Error(`Frozen staging copy verification failed:\n- ${verified.errors.join('\n- ')}`);
      }

      await this.platform.createSnapshot(frozenIdentity, snapshotDir);
      tx = this.txManager.updatePhase(tx, 'SNAPSHOT_VERIFIED');

      const reader = new AsarArchiveReader(layout.asarPath);
      const overrides = buildVerifiedOverrides(reader, verified.plan);
      tx = this.txManager.updatePhase(tx, 'PATCHED');

      const rebuilt = rebuildAsarArchive(layout.asarPath, layout.asarPath, overrides);
      tx = this.txManager.updatePhase(tx, 'ARCHIVE_VERIFIED');

      await this.platform.syncIntegrity(layout, rebuilt.newHeaderSha256);
      tx = this.txManager.updatePhase(tx, 'INTEGRITY_UPDATED');

      await this.platform.finalizeSignature(layout);
      tx = this.txManager.updatePhase(tx, 'SIGNED');

      const sigCheck = await this.platform.verifyPatchedBundle(layout.stagingAppPath);
      if (!sigCheck.ok) {
        throw new Error(`Staged bundle signature verification failed: ${sigCheck.detail}`);
      }
      tx = this.txManager.updatePhase(tx, 'VERIFIED');

      const nextManaged: ManagedInstallState = {
        schemaVersion: 1,
        lastTransactionId: tx.id,
        sourceAppPath: path.resolve(options.appPath),
        destinationAppPath: dstCheck.canonicalDestination,
        snapshotDir,
        locale: options.locale,
        profileId: options.profileId,
        sourceVersion: frozenIdentity.version,
        sourceAsarSha256: frozenIdentity.asarSha256,
        patchedAsarSha256: rebuilt.newAsarSha256,
        appliedAt: new Date().toISOString(),
      };

      const committedTx = await this.txManager.commitBundleSwap({
        tx,
        platform: this.platform,
        stagingAppPath: layout.stagingAppPath,
        allowReplaceExisting: dstCheck.existingManaged,
        ...(dstCheck.existingManaged && managed
          ? { previousDestinationAsarSha256: managed.patchedAsarSha256 }
          : {}),
        expectedFinalAsarSha256: rebuilt.newAsarSha256,
        nextManagedState: nextManaged,
        preSwapCheck: async () => {
          const finalCheck = await this.platform.validateDestinationPath(
            options.appPath,
            dstCheck.canonicalDestination!,
            managed,
          );
          if (!finalCheck.ok) {
            throw new Error(finalCheck.reason ?? 'Destination path became invalid immediately before swap');
          }
          if (finalCheck.existingManaged !== dstCheck.existingManaged) {
            throw new Error('Destination existence state changed between preflight and commit');
          }
        },
      });

      return {
        transactionId: committedTx.id,
        destinationAppPath: dstCheck.canonicalDestination,
        snapshotDir,
        totalEdits: verified.plan.totalEdits,
        modifiedFiles: rebuilt.modifiedFiles,
        newHeaderSha256: rebuilt.newHeaderSha256,
        signatureVerified: sigCheck.ok,
        dryRun: false,
      };
    } catch (err) {
      if (txId) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.txManager.abortBeforeCommit(txId, this.platform, msg);
      }
      throw err;
    } finally {
      releaseLock();
    }
  }

  async restore(targetAppPath?: string): Promise<{
    readonly restoredPath: string;
    readonly signatureVerified: boolean;
  }> {
    const releaseLock = this.txManager.acquireLock();
    let txId: string | undefined;

    try {
      const incomplete = this.txManager.listIncompleteTransactionIds();
      if (incomplete.length > 0) {
        throw new Error(
          `Found incomplete transaction(s) [${incomplete.join(', ')}]; run "elyx-zh recover" first`,
        );
      }

      const managed = this.txManager.loadManagedState();
      if (!managed) {
        throw new Error('No managed localization state found to restore');
      }

      const check = await this.platform.validateRestoreTarget(targetAppPath, managed);
      if (!check.ok || !check.canonicalDestination) {
        throw new Error(check.reason ?? 'Restore target rejected');
      }
      if (await this.platform.isAppRunning(check.canonicalDestination)) {
        throw new Error(
          `Managed copy is currently running; quit it before restoring: ${check.canonicalDestination}`,
        );
      }

      let tx = this.txManager.createTransaction({
        kind: 'restore',
        sourceAppPath: managed.sourceAppPath,
        destinationAppPath: check.canonicalDestination,
        snapshotDir: managed.snapshotDir,
        locale: managed.locale,
        profileId: managed.profileId,
        sourceAsarSha256: managed.sourceAsarSha256,
      });
      txId = tx.id;
      tx = this.txManager.updatePhase(tx, 'PREFLIGHT_PASSED');

      const layout = await this.platform.restoreSnapshotIntoStaging(
        check.canonicalDestination,
        managed.snapshotDir,
        this.txManager.stagingDir,
        tx.id,
      );
      tx = this.txManager.updatePhase(tx, 'STAGING_READY');

      const sig = await this.platform.verifyOfficialSignature(layout.stagingAppPath);
      if (!sig.ok) {
        throw new Error(`Restored staging bundle failed official signature verification: ${sig.detail}`);
      }
      tx = this.txManager.updatePhase(tx, 'VERIFIED');

      await this.txManager.commitBundleSwap({
        tx,
        platform: this.platform,
        stagingAppPath: layout.stagingAppPath,
        allowReplaceExisting: true,
        previousDestinationAsarSha256: managed.patchedAsarSha256,
        expectedFinalAsarSha256: managed.sourceAsarSha256,
        nextManagedState: null,
        preSwapCheck: async () => {
          const finalCheck = await this.platform.validateRestoreTarget(
            check.canonicalDestination,
            managed,
          );
          if (!finalCheck.ok) {
            throw new Error(finalCheck.reason ?? 'Restore target changed before swap');
          }
        },
      });

      return { restoredPath: check.canonicalDestination, signatureVerified: true };
    } catch (err) {
      if (txId) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.txManager.abortBeforeCommit(txId, this.platform, msg);
      }
      throw err;
    } finally {
      releaseLock();
    }
  }

  async status(): Promise<LiveStatusReport> {
    const managed = this.txManager.loadManagedState();
    if (!managed) {
      return {
        dataRoot: this.txManager.rootDir,
        managed: null,
        liveState: 'none',
        detail: '暂无受管的汉化副本',
      };
    }

    if (!this.platform.pathExists(managed.destinationAppPath)) {
      return {
        dataRoot: this.txManager.rootDir,
        managed,
        liveState: 'missing',
        detail: `受管副本路径不存在: ${managed.destinationAppPath}`,
      };
    }

    try {
      const live = await this.platform.inspect(managed.destinationAppPath);
      if (live.asarSha256 === managed.patchedAsarSha256) {
        return {
          dataRoot: this.txManager.rootDir,
          managed,
          liveState: 'ok',
          detail: '汉化副本完整且与记录一致',
        };
      }
      return {
        dataRoot: this.txManager.rootDir,
        managed,
        liveState: 'modified',
        detail: `受管副本 ASAR 已变化（当前 ${live.asarSha256.slice(0, 12)}，记录 ${managed.patchedAsarSha256.slice(0, 12)}）`,
      };
    } catch (err) {
      return {
        dataRoot: this.txManager.rootDir,
        managed,
        liveState: 'modified',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async recover(): Promise<readonly string[]> {
    const releaseLock = this.txManager.acquireLock();
    try {
      return await this.txManager.recoverIncomplete(this.platform);
    } finally {
      releaseLock();
    }
  }
}
