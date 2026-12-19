import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalizationApplication } from '../application/index.js';
import { loadLocaleCatalog, loadVersionProfile, resolveRepoRoot } from '../application/loader.js';
import { checkProfileCompatibility } from '../core/validation/index.js';
import {
  buildCapabilities,
  formatDestinationBlockedReason,
  normalizeGuiPath,
  sameAppIdentity,
} from './capabilities.js';
import type {
  GuiActiveJob,
  GuiCatalogSummary,
  GuiDashboardState,
  GuiJobAction,
  GuiManagedState,
  GuiProgressEvent,
  GuiSourceAppState,
} from './types.js';

export const DEFAULT_SOURCE_APP = '/Applications/Elyx.app';
export const DEFAULT_LOCALE = 'zh-CN';
export const DEFAULT_PROFILE_ID = 'macos-arm64-1.0.1';

export function getDefaultDestinationApp(): string {
  return path.join(os.homedir(), 'Applications', 'Elyx-zh.app');
}

export interface DesktopShellBridge {
  openApp(appPath: string): void;
  revealInFinder(targetPath: string): void;
  quitApp(appPath: string): void;
}

function createDefaultDesktopBridge(): DesktopShellBridge {
  return {
    openApp(appPath: string) {
      execFileSync('open', [appPath], { stdio: 'pipe' });
    },
    revealInFinder(targetPath: string) {
      execFileSync('open', ['-R', targetPath], { stdio: 'pipe' });
    },
    quitApp(appPath: string) {
      // Pass appPath as an argv parameter rather than interpolating into AppleScript source
      execFileSync(
        'osascript',
        ['-e', 'on run argv', '-e', 'tell application (item 1 of argv) to quit', '-e', 'end run', appPath],
        { stdio: 'pipe' },
      );
    },
  };
}

export class GuiService {
  private readonly app: LocalizationApplication;
  private readonly repoRoot: string;
  private readonly desktop: DesktopShellBridge;
  private activeJob: GuiActiveJob | null = null;
  private activeJobPromise: Promise<unknown> | null = null;
  private readonly activeDesktopOps = new Set<Promise<unknown>>();
  private stateRevision = 0;
  private shuttingDown = false;
  private readonly listeners = new Set<(event: GuiProgressEvent) => void>();

  constructor(options: {
    readonly app: LocalizationApplication;
    readonly repoRoot?: string;
    readonly desktop?: DesktopShellBridge;
  }) {
    this.app = options.app;
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.desktop = options.desktop ?? createDefaultDesktopBridge();
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  hasActiveJob(): boolean {
    return this.activeJob !== null;
  }

  async beginShutdown(): Promise<void> {
    this.shuttingDown = true;
    while (this.activeJobPromise || this.activeDesktopOps.size > 0) {
      const inflight: Promise<unknown>[] = [];
      if (this.activeJobPromise) inflight.push(this.activeJobPromise);
      for (const op of this.activeDesktopOps) inflight.push(op);
      await Promise.allSettled(inflight);
    }
  }

  subscribe(listener: (event: GuiProgressEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: GuiProgressEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate broken SSE client listeners
      }
    }
  }

  getCatalogSummary(locale = DEFAULT_LOCALE, profileId = DEFAULT_PROFILE_ID): GuiCatalogSummary {
    const catalog = loadLocaleCatalog(locale, this.repoRoot);
    const profile = loadVersionProfile(profileId, this.repoRoot);
    const editCount = profile.rules.reduce((sum, rule) => sum + (rule.expectedMatches ?? 0), 0);
    return {
      locale,
      profileId,
      messageCount: catalog.messages.size,
      ruleCount: profile.rules.length,
      editCount,
    };
  }

  private async inspectSourceCandidate(
    candidatePath: string,
    managed: { readonly sourceAppPath: string; readonly destinationAppPath: string } | null,
    profile: ReturnType<typeof loadVersionProfile>,
  ): Promise<{ readonly sourceApp: GuiSourceAppState; readonly isOfficialElyx: boolean; readonly isManagedCopy: boolean }> {
    const resolved = path.resolve(candidatePath);
    if (managed && sameAppIdentity(resolved, managed.destinationAppPath)) {
      return {
        isOfficialElyx: false,
        isManagedCopy: true,
        sourceApp: {
          path: resolved,
          exists: fs.existsSync(resolved),
          version: null,
          build: null,
          arch: null,
          signatureOk: false,
          signatureDetail: '不能将中文副本设为官方原版',
          compatible: false,
          compatibilityMessage: '不能将中文副本设为官方原版，请选择官方 Elyx.app。',
          running: false,
        },
      };
    }

    if (!fs.existsSync(resolved)) {
      return {
        isOfficialElyx: false,
        isManagedCopy: false,
        sourceApp: {
          path: resolved,
          exists: false,
          version: null,
          build: null,
          arch: null,
          signatureOk: false,
          signatureDetail: '未在指定路径找到 Elyx.app',
          compatible: false,
          compatibilityMessage: '请先安装官方正版 Elyx，或在设置中指定 Elyx.app 路径。',
          running: false,
        },
      };
    }

    try {
      const inspected = await this.app.inspect(resolved);
      if (inspected.identity.bundleId !== 'design.elyx.app') {
        return {
          isOfficialElyx: false,
          isManagedCopy: false,
          sourceApp: {
            path: inspected.identity.appPath,
            exists: true,
            version: inspected.identity.version,
            build: inspected.identity.build,
            arch: inspected.identity.arch,
            signatureOk: false,
            signatureDetail: `Bundle ID 不匹配（${inspected.identity.bundleId}）`,
            compatible: false,
            compatibilityMessage: '所选应用不是官方 Elyx，请选择官方 Elyx.app。',
            running: false,
          },
        };
      }
      const compat = checkProfileCompatibility(inspected.identity, profile);
      return {
        isOfficialElyx: true,
        isManagedCopy: false,
        sourceApp: {
          path: inspected.identity.appPath,
          exists: true,
          version: inspected.identity.version,
          build: inspected.identity.build,
          arch: inspected.identity.arch,
          signatureOk: inspected.signature.ok,
          signatureDetail: inspected.signature.ok ? '官方开发者签名有效' : inspected.signature.detail,
          compatible: compat.compatible && inspected.signature.ok,
          compatibilityMessage: !inspected.signature.ok
            ? '官方应用签名校验未通过，为安全起见已阻止汉化。'
            : compat.compatible
              ? `已匹配 Elyx ${inspected.identity.version} 简体中文词典`
              : compat.reasons.join('；'),
          running: inspected.running,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isKnownLinkedSource = Boolean(managed && sameAppIdentity(resolved, managed.sourceAppPath));
      const probed = await this.app.probeAppBundleIdentity(resolved);
      if (probed.kind === 'other') {
        return {
          isOfficialElyx: false,
          isManagedCopy: false,
          sourceApp: {
            path: resolved,
            exists: true,
            version: null,
            build: null,
            arch: null,
            signatureOk: false,
            signatureDetail: `Bundle ID 不匹配（${probed.bundleId}）`,
            compatible: false,
            compatibilityMessage: '所选应用不是官方 Elyx，请选择官方 Elyx.app。',
            running: false,
          },
        };
      }
      let runningFallback = false;
      if (probed.kind === 'elyx' || isKnownLinkedSource) {
        try {
          runningFallback = await this.app.checkAppRunning(resolved);
        } catch {
          runningFallback = false;
        }
      }
      return {
        isOfficialElyx: probed.kind === 'elyx' || isKnownLinkedSource,
        isManagedCopy: false,
        sourceApp: {
          path: resolved,
          exists: true,
          version: null,
          build: null,
          arch: null,
          signatureOk: false,
          signatureDetail: msg,
          compatible: false,
          compatibilityMessage: `检查原版应用失败：${msg}`,
          running: runningFallback,
        },
      };
    }
  }

  /**
   * Single source of truth for resolving official source identity, running conflict, and quit target
   * across getDashboardState(), openLocalizedApp(), and quitKnownApp().
   */
  private async resolveSourceConflict(
    requestedSourcePath: string | undefined,
    managed: { readonly sourceAppPath: string; readonly destinationAppPath: string } | null,
    profile: ReturnType<typeof loadVersionProfile>,
  ): Promise<{
    readonly sourceApp: GuiSourceAppState;
    readonly selectedIsOfficialElyx: boolean;
    readonly selectedIsManagedCopy: boolean;
    readonly linkedSourcePath: string | null;
    readonly linkedSourceRunning: boolean;
    readonly sourceRunningConflict: boolean;
    readonly sourceRunningToQuitPath: string | null;
  }> {
    const selectedPath = normalizeGuiPath(requestedSourcePath, DEFAULT_SOURCE_APP);
    const inspected = await this.inspectSourceCandidate(selectedPath, managed, profile);
    const linkedSourcePath =
      managed && !sameAppIdentity(managed.sourceAppPath, managed.destinationAppPath)
        ? managed.sourceAppPath
        : null;
    let linkedSourceRunning = false;
    if (linkedSourcePath) {
      if (sameAppIdentity(linkedSourcePath, inspected.sourceApp.path)) {
        linkedSourceRunning = inspected.sourceApp.running;
      } else if (fs.existsSync(linkedSourcePath)) {
        try {
          const linkedInspected = await this.app.inspect(linkedSourcePath);
          linkedSourceRunning =
            linkedInspected.identity.bundleId === 'design.elyx.app' && linkedInspected.running;
        } catch {
          const probed = await this.app.probeAppBundleIdentity(linkedSourcePath);
          if (probed.kind === 'other') {
            linkedSourceRunning = false;
          } else {
            try {
              linkedSourceRunning = await this.app.checkAppRunning(linkedSourcePath);
            } catch {
              linkedSourceRunning = false;
            }
          }
        }
      }
    }
    const sourceRunningConflict = linkedSourceRunning || inspected.sourceApp.running;
    const sourceRunningToQuitPath = linkedSourceRunning && linkedSourcePath
      ? linkedSourcePath
      : inspected.sourceApp.running
        ? inspected.sourceApp.path
        : null;

    return {
      sourceApp: inspected.sourceApp,
      selectedIsOfficialElyx: inspected.isOfficialElyx,
      selectedIsManagedCopy: inspected.isManagedCopy,
      linkedSourcePath,
      linkedSourceRunning,
      sourceRunningConflict,
      sourceRunningToQuitPath,
    };
  }

  async getDashboardState(
    requestedSourcePath?: string,
    requestedDestinationPath?: string,
  ): Promise<GuiDashboardState> {
    const defaultDst = getDefaultDestinationApp();
    const profile = loadVersionProfile(DEFAULT_PROFILE_ID, this.repoRoot);
    const catalogSummary = this.getCatalogSummary(DEFAULT_LOCALE, DEFAULT_PROFILE_ID);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const revBefore = this.stateRevision;
      const status = await this.app.status();
      const txBefore = status.managed?.lastTransactionId ?? null;
      const destinationAppPath = normalizeGuiPath(
        requestedDestinationPath,
        status.managed?.destinationAppPath || defaultDst,
      );
      const resolvedSource = await this.resolveSourceConflict(requestedSourcePath, status.managed, profile);
      const { sourceApp, linkedSourcePath, linkedSourceRunning } = resolvedSource;

      const effectiveDestinationPath =
        status.managed && status.liveState !== 'missing'
          ? status.managed.destinationAppPath
          : destinationAppPath;
      const destinationExists = fs.existsSync(effectiveDestinationPath);
      const matchesManagedPath =
        status.managed !== null &&
        sameAppIdentity(effectiveDestinationPath, status.managed.destinationAppPath);
      const destinationOccupiedByUnmanaged = destinationExists && !matchesManagedPath;
      let dstAdmittance: { readonly ok: boolean; readonly existingManaged: boolean; readonly reason?: string };
      try {
        dstAdmittance = await this.app.validateDestinationPath(
          sourceApp.path,
          effectiveDestinationPath,
        );
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        const msg = err instanceof Error ? err.message : String(err);
        dstAdmittance = {
          ok: false,
          existingManaged: false,
          reason: code === 'ENOTDIR' ? 'parent path is not a directory' : msg,
        };
      }
      const destinationBlockedReason = dstAdmittance.ok
        ? null
        : formatDestinationBlockedReason(dstAdmittance.reason, destinationOccupiedByUnmanaged);
      const managedRunning = status.managed
        ? await this.app.checkAppRunning(status.managed.destinationAppPath)
        : false;

      if (this.stateRevision !== revBefore || this.app.currentManagedTransactionId() !== txBefore) {
        continue;
      }

      const managed: GuiManagedState = {
        liveState: status.liveState,
        detail: status.detail,
        lastTransactionId: status.managed?.lastTransactionId ?? null,
        sourceAppPath: linkedSourcePath,
        linkedSourceRunning,
        destinationAppPath: effectiveDestinationPath,
        destinationExists,
        destinationOccupiedByUnmanaged,
        destinationBlockedReason,
        appliedAt: status.managed?.appliedAt ?? null,
        sourceVersion: status.managed?.sourceVersion ?? null,
        profileId: status.managed?.profileId ?? null,
        running: managedRunning,
        incompleteTransactions: this.app.listIncompleteTransactions(),
      };

      const capabilities = buildCapabilities(sourceApp, managed, resolvedSource);

      return {
        toolVersion: '0.1.0',
        os: process.platform,
        sourceApp,
        managed,
        capabilities,
        catalog: catalogSummary,
        defaults: {
          sourceAppPath: DEFAULT_SOURCE_APP,
          destinationAppPath: defaultDst,
          locale: DEFAULT_LOCALE,
          profileId: DEFAULT_PROFILE_ID,
        },
        activeJob: this.activeJob,
      };
    }

    throw Object.assign(new Error('读取状态时事务持续变化，请稍后重试。'), { statusCode: 409 });
  }

  private async runExclusiveJob<T>(
    action: GuiJobAction,
    totalSteps: number,
    initialLabel: string,
    work: (report: (step: number, total: number, label: string, detail?: string) => void) => Promise<T>,
  ): Promise<{ readonly jobId: string; readonly result: T }> {
    if (this.shuttingDown) {
      throw Object.assign(new Error('服务正在退出，不再接受新任务'), { statusCode: 503 });
    }
    if (this.activeJob || this.activeDesktopOps.size > 0) {
      throw Object.assign(
        new Error(`已有任务正在执行中（${this.activeJob?.label ?? '桌面操作'}），请等待完成`),
        { statusCode: 409 },
      );
    }
    this.stateRevision += 1;
    const jobId = `job-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const startedAt = new Date().toISOString();
    this.activeJob = { jobId, action, step: 1, totalSteps, label: initialLabel, startedAt };

    const report = (step: number, total: number, label: string, detail?: string): void => {
      this.activeJob = {
        jobId,
        action,
        step,
        totalSteps: total,
        label,
        ...(detail ? { detail } : {}),
        startedAt,
      };
      this.emit({
        jobId,
        action,
        status: 'running',
        step,
        totalSteps: total,
        label,
        ...(detail ? { detail } : {}),
        timestamp: new Date().toISOString(),
      });
    };

    report(1, totalSteps, initialLabel);
    const jobPromise = (async () => {
      try {
        const result = await work(report);
        this.activeJob = null;
        this.emit({
          jobId,
          action,
          status: 'done',
          step: totalSteps,
          totalSteps,
          label: '已完成',
          timestamp: new Date().toISOString(),
          result,
        });
        return { jobId, result };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const lastStep = this.activeJob?.step ?? 1;
        this.activeJob = null;
        this.emit({
          jobId,
          action,
          status: 'error',
          step: lastStep,
          totalSteps,
          label: '执行失败',
          error: message,
          timestamp: new Date().toISOString(),
        });
        throw err;
      } finally {
        this.activeJobPromise = null;
        this.stateRevision += 1;
      }
    })();

    this.activeJobPromise = jobPromise;
    return jobPromise;
  }

  async applyLocalization(options: { readonly appPath?: string; readonly destinationAppPath?: string }) {
    const appPath = normalizeGuiPath(options.appPath, DEFAULT_SOURCE_APP);
    const explicitDst = options.destinationAppPath?.trim();
    const normalizedExplicitDst = explicitDst ? normalizeGuiPath(explicitDst, getDefaultDestinationApp()) : undefined;

    return this.runExclusiveJob('apply', 5, '正在检查环境与目标路径', async (report) => {
      const status = await this.app.status();
      const destinationAppPath =
        normalizedExplicitDst || path.resolve(status.managed?.destinationAppPath || getDefaultDestinationApp());
      return this.app.apply({
        appPath,
        destinationAppPath,
        mode: 'copy',
        locale: DEFAULT_LOCALE,
        profileId: DEFAULT_PROFILE_ID,
        onProgress: report,
      });
    });
  }

  async restoreOriginal(options: {
    readonly destinationAppPath: string;
    readonly expectedTransactionId: string;
  }) {
    const rawDst = options.destinationAppPath?.trim();
    const expectedTransactionId = options.expectedTransactionId?.trim();
    if (!rawDst || !expectedTransactionId) {
      throw Object.assign(
        new Error('恢复操作缺少受管副本路径或事务快照标识，请刷新状态后重新确认。'),
        { statusCode: 400 },
      );
    }
    const destinationAppPath = normalizeGuiPath(rawDst, getDefaultDestinationApp());
    return this.runExclusiveJob('restore', 3, '正在校验受管副本与原版快照', (report) =>
      this.app.restore(destinationAppPath, report, expectedTransactionId),
    );
  }

  async recoverTransactions() {
    return this.runExclusiveJob('recover', 2, '正在检查并恢复中断事务', async (report) => {
      const logs = await this.app.recover();
      const remainingIncompleteCount = this.app.listIncompleteTransactions().length;
      const allResolved = remainingIncompleteCount === 0;
      report(
        2,
        2,
        allResolved
          ? logs.length > 0
            ? `已处理 ${logs.length} 条恢复记录`
            : '未发现需要恢复的事务'
          : `仍有 ${remainingIncompleteCount} 项事务需人工检查`,
      );
      return { logs, remainingIncompleteCount, allResolved };
    });
  }

  async verifyOnly(appPath?: string) {
    const resolved = normalizeGuiPath(appPath, DEFAULT_SOURCE_APP);
    return this.runExclusiveJob('verify', 2, '正在只读校验原版与全部汉化规则', async (report) => {
      const outcome = await this.app.verify(resolved, DEFAULT_LOCALE, DEFAULT_PROFILE_ID);
      report(
        2,
        2,
        outcome.ok ? '校验通过' : '校验未通过',
        outcome.plan ? `${outcome.plan.matchedRules} 条规则 / ${outcome.plan.totalEdits} 处替换` : undefined,
      );
      return {
        ok: outcome.ok,
        matchedRules: outcome.plan?.matchedRules ?? 0,
        totalEdits: outcome.plan?.totalEdits ?? 0,
        fileCount: outcome.plan?.filePlans.length ?? 0,
        warnings: outcome.warnings,
        errors: outcome.errors,
      };
    });
  }

  private ensureNotShuttingDown(): void {
    if (this.shuttingDown) {
      throw Object.assign(new Error('服务正在退出，不再接受新操作'), { statusCode: 503 });
    }
  }

  private async runDesktopOp<T>(work: () => Promise<T>): Promise<T> {
    this.ensureNotShuttingDown();
    if (this.activeJob) {
      throw Object.assign(
        new Error(`已有任务正在执行中（${this.activeJob.label}），请等待完成`),
        { statusCode: 409 },
      );
    }
    const opPromise = (async () => work())();
    this.activeDesktopOps.add(opPromise);
    try {
      return await opPromise;
    } finally {
      this.activeDesktopOps.delete(opPromise);
    }
  }

  async openLocalizedApp(requestedSourcePath?: string): Promise<{ readonly openedPath: string; readonly sourceWasRunning: boolean }> {
    return this.runDesktopOp(async () => {
      const incomplete = this.app.listIncompleteTransactions();
      if (incomplete.length > 0) {
        throw Object.assign(
          new Error('存在未完成的操作事务，请先执行修复检查后再打开中文版。'),
          { statusCode: 409 },
        );
      }
      const status = await this.app.status();
      if (!status.managed || status.liveState !== 'ok') {
        throw new Error('当前没有可打开的正常中文副本，请先生成汉化副本。');
      }
      const expectedTxId = status.managed.lastTransactionId;
      const expectedDst = status.managed.destinationAppPath;
      const profile = loadVersionProfile(DEFAULT_PROFILE_ID, this.repoRoot);
      const conflict = await this.resolveSourceConflict(requestedSourcePath, status.managed, profile);
      if (conflict.sourceRunningConflict) {
        throw new Error(
          '检测到官方英文原版 Elyx 正在运行。由于两者共享单实例锁，请先退出英文原版再打开中文版。',
        );
      }
      this.ensureNotShuttingDown();
      if (this.app.currentManagedTransactionId() !== expectedTxId || !fs.existsSync(expectedDst)) {
        throw Object.assign(
          new Error('受管副本状态在打开前已发生变化，请刷新后重试。'),
          { statusCode: 409 },
        );
      }
      this.desktop.openApp(expectedDst);
      return { openedPath: expectedDst, sourceWasRunning: false };
    });
  }

  async revealLocalizedApp(): Promise<{ readonly revealedPath: string }> {
    return this.runDesktopOp(async () => {
      const status = await this.app.status();
      if (!status.managed || !fs.existsSync(status.managed.destinationAppPath)) {
        throw new Error('尚未生成中文副本，或副本已不在磁盘上。');
      }
      this.ensureNotShuttingDown();
      this.desktop.revealInFinder(status.managed.destinationAppPath);
      return { revealedPath: status.managed.destinationAppPath };
    });
  }

  async quitKnownApp(target: 'source' | 'managed', requestedSourcePath?: string): Promise<{ readonly quitPath: string }> {
    return this.runDesktopOp(async () => {
      const status = await this.app.status();
      let targetPath: string | undefined;
      if (target === 'managed') {
        targetPath = status.managed?.destinationAppPath;
      } else {
        const profile = loadVersionProfile(DEFAULT_PROFILE_ID, this.repoRoot);
        const explicitSource = requestedSourcePath?.trim();
        const conflict = await this.resolveSourceConflict(explicitSource, status.managed, profile);
        if (explicitSource) {
          if (conflict.selectedIsManagedCopy) {
            throw Object.assign(
              new Error('拒绝通过「退出原版」关闭中文副本，请使用「退出中文版」。'),
              { statusCode: 403 },
            );
          }
          if (!conflict.sourceApp.path.endsWith('.app') || !conflict.sourceApp.exists) {
            throw Object.assign(new Error('未找到可退出的有效 Elyx 应用路径。'), { statusCode: 400 });
          }
          if (!conflict.selectedIsOfficialElyx) {
            throw Object.assign(
              new Error(`拒绝退出非 Elyx 应用（${conflict.sourceApp.signatureDetail || '未知应用'}）`),
              { statusCode: 403 },
            );
          }
        }
        targetPath =
          conflict.sourceRunningToQuitPath
          ?? (explicitSource
            ? conflict.sourceApp.path
            : conflict.linkedSourcePath ?? conflict.sourceApp.path);
        if (targetPath && status.managed && sameAppIdentity(targetPath, status.managed.destinationAppPath)) {
          throw Object.assign(
            new Error('拒绝通过「退出原版」关闭中文副本，请使用「退出中文版」。'),
            { statusCode: 403 },
          );
        }
      }
      if (!targetPath || !targetPath.endsWith('.app') || !fs.existsSync(targetPath)) {
        throw Object.assign(new Error('未找到可退出的有效 Elyx 应用路径。'), { statusCode: 400 });
      }
      let resolvedQuitPath: string;
      try {
        const inspected = await this.app.inspect(targetPath);
        if (inspected.identity.bundleId !== 'design.elyx.app') {
          throw Object.assign(new Error(`拒绝退出非 Elyx 应用（${inspected.identity.bundleId}）`), { statusCode: 403 });
        }
        resolvedQuitPath = inspected.identity.appPath;
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 403) throw err;
        const knownLinkedOrManaged = Boolean(
          status.managed
          && (
            (target === 'managed' && sameAppIdentity(targetPath, status.managed.destinationAppPath))
            || (target === 'source' && sameAppIdentity(targetPath, status.managed.sourceAppPath))
          ),
        );
        if (!knownLinkedOrManaged) {
          throw err;
        }
        const probed = await this.app.probeAppBundleIdentity(targetPath);
        if (probed.kind === 'other') {
          throw Object.assign(new Error(`拒绝退出非 Elyx 应用（${probed.bundleId}）`), { statusCode: 403 });
        }
        if (probed.kind !== 'elyx') {
          throw Object.assign(
            new Error('无法安全确认运行中应用的包身份（应用资源可能已损坏或移动），请手动退出 Elyx 后再试。'),
            { statusCode: 409 },
          );
        }
        resolvedQuitPath = path.resolve(targetPath);
      }
      const running = await this.app.checkAppRunning(resolvedQuitPath);
      if (!running) {
        return { quitPath: resolvedQuitPath };
      }
      this.ensureNotShuttingDown();
      this.desktop.quitApp(resolvedQuitPath);
      return { quitPath: resolvedQuitPath };
    });
  }
}
