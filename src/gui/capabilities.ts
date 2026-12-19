import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GuiCapabilities, GuiManagedState, GuiSourceAppState } from './types.js';

export function normalizeGuiPath(rawPath: string | undefined, fallback: string): string {
  const trimmed = rawPath?.trim();
  if (!trimmed) return path.resolve(fallback);
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) {
    return path.resolve(path.join(os.homedir(), trimmed.slice(2)));
  }
  if (!path.isAbsolute(trimmed)) {
    throw Object.assign(
      new Error(`路径必须为绝对路径或以 ~/ 开头：${trimmed}`),
      { statusCode: 400 },
    );
  }
  return path.resolve(trimmed);
}

export function sameAppIdentity(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) return true;
  try {
    if (fs.existsSync(ra) && fs.existsSync(rb)) {
      if (fs.realpathSync(ra) === fs.realpathSync(rb)) return true;
      const sa = fs.statSync(ra);
      const sb = fs.statSync(rb);
      return sa.dev === sb.dev && sa.ino === sb.ino;
    }
  } catch {
    return false;
  }
  return false;
}

export function formatDestinationBlockedReason(
  reason: string | undefined,
  occupiedByUnmanaged: boolean,
): string {
  if (occupiedByUnmanaged) {
    return '目标位置已存在非受管应用（如恢复后的英文版），请另选位置再生成中文版。';
  }
  const r = reason ?? '';
  if (/dangling symlink/i.test(r)) {
    return '目标路径包含失效的符号链接目录，请另选安全位置。';
  }
  if (/symlink/i.test(r)) {
    return '目标路径不能为符号链接，请另选安全位置。';
  }
  if (/\.app bundle path/i.test(r)) {
    return '目标副本路径必须以 .app 结尾，请重新选择位置。';
  }
  if (/official \/Applications\/Elyx\.app/i.test(r)) {
    return '不能覆盖或嵌套在官方 /Applications/Elyx.app 目录内，请另选副本位置。';
  }
  if (/overlap with source app path/i.test(r)) {
    return '目标副本不能与原版应用路径重叠或嵌套，请另选副本位置。';
  }
  if (/parent path is not a directory|ENOTDIR/i.test(r)) {
    return '目标父路径不是有效文件夹，请另选副本位置。';
  }
  if (/length limit|ENAMETOOLONG/i.test(r)) {
    return '目标路径或文件名过长，请换用更短的路径。';
  }
  if (/unmanaged/i.test(r)) {
    return '目标位置已存在非受管文件或应用，请另选位置再生成中文版。';
  }
  return '当前目标副本位置不可用，请另选安全的文件夹位置。';
}

export interface SourceConflictSummary {
  readonly sourceRunningConflict: boolean;
  readonly sourceRunningToQuitPath: string | null;
}

export function buildCapabilities(
  sourceApp: GuiSourceAppState,
  managed: GuiManagedState,
  sourceConflict: SourceConflictSummary,
): GuiCapabilities {
  const isReady = managed.liveState === 'ok';
  const canReveal = isReady || managed.liveState === 'modified';
  const hasIncomplete = managed.incompleteTransactions.length > 0;
  const { sourceRunningConflict, sourceRunningToQuitPath } = sourceConflict;

  const destinationConflictReason = managed.destinationBlockedReason
    ?? (managed.destinationOccupiedByUnmanaged
      ? '目标位置已存在非受管应用（如恢复后的英文版），请另选位置再生成中文版。'
      : undefined);

  const canChangeDestination = !isReady && managed.liveState !== 'modified';
  const hasDestinationConflict = Boolean(destinationConflictReason);
  const canApply =
    !hasIncomplete &&
    sourceApp.compatible &&
    !managed.running &&
    !hasDestinationConflict &&
    managed.liveState !== 'modified';
  const canOpen = isReady && !sourceRunningConflict && !hasIncomplete;
  const canRestore = isReady && !managed.running && !hasIncomplete;
  const canVerify = sourceApp.exists;
  const canQuitManaged = managed.running;

  if (hasIncomplete) {
    return {
      headline: '需要修复上次操作',
      primaryAction: {
        command: 'recover',
        label: '修复未完成操作',
        enabled: true,
        hint: '检测到未完成事务，建议先完成清理与恢复。',
      },
      sourceRunningConflict,
      sourceRunningToQuitPath,
      canApply,
      canOpen,
      canReveal,
      canRestore,
      canChangeDestination,
      canVerify,
      canQuitManaged,
      ...(destinationConflictReason ? { destinationConflictReason } : {}),
    };
  }

  if (isReady) {
    return {
      headline: managed.running ? '中文版正在运行' : '中文版已就绪',
      primaryAction: {
        command: 'open-app',
        label: managed.running ? '前往中文版' : '打开中文版',
        enabled: canOpen,
        ...(sourceRunningConflict
          ? {
              disabledReason: '官方英文原版正在运行，请先退出原版再打开中文版。',
              hint: '官方英文原版正在运行，请先退出原版。',
            }
          : {}),
      },
      sourceRunningConflict,
      sourceRunningToQuitPath,
      canApply,
      canOpen,
      canReveal,
      canRestore,
      canChangeDestination,
      canVerify,
      canQuitManaged,
    };
  }

  if (managed.liveState === 'modified') {
    return {
      headline: '中文副本已被修改',
      primaryAction: {
        command: 'refresh',
        label: '重新检测',
        enabled: true,
        hint: '请在 Finder 中检查副本，助手不会覆盖它。',
      },
      sourceRunningConflict,
      sourceRunningToQuitPath,
      canApply,
      canOpen,
      canReveal,
      canRestore,
      canChangeDestination,
      canVerify,
      canQuitManaged,
    };
  }

  if (!sourceApp.compatible) {
    const headline = !sourceApp.exists
      ? '未找到官方原版'
      : !sourceApp.version
        ? '无法检查官方原版'
        : sourceApp.signatureOk
          ? '当前版本暂不支持汉化'
          : '原版签名未通过校验';
    return {
      headline,
      primaryAction: {
        command: 'refresh',
        label: '重新检测',
        enabled: true,
        hint: '请检查官方原版位置。',
      },
      sourceRunningConflict,
      sourceRunningToQuitPath,
      canApply,
      canOpen,
      canReveal,
      canRestore,
      canChangeDestination,
      canVerify,
      canQuitManaged,
      ...(destinationConflictReason ? { destinationConflictReason } : {}),
    };
  }

  if (hasDestinationConflict) {
    return {
      headline: managed.destinationOccupiedByUnmanaged ? '目标位置已有应用' : '目标位置不可用',
      primaryAction: {
        command: 'choose-dest',
        label: '选择新的副本位置',
        enabled: true,
        ...(destinationConflictReason ? { hint: destinationConflictReason } : {}),
      },
      sourceRunningConflict,
      sourceRunningToQuitPath,
      canApply,
      canOpen,
      canReveal,
      canRestore,
      canChangeDestination,
      canVerify,
      canQuitManaged,
      ...(destinationConflictReason ? { destinationConflictReason } : {}),
    };
  }

  return {
    headline: managed.liveState === 'missing' ? '未找到中文副本' : '准备生成中文版',
    primaryAction: {
      command: 'apply',
      label: '生成中文版',
      enabled: canApply,
      hint: '官方原版保持不变，汉化将在独立副本中完成。',
    },
    sourceRunningConflict,
    sourceRunningToQuitPath,
    canApply,
    canOpen,
    canReveal,
    canRestore,
    canChangeDestination,
    canVerify,
    canQuitManaged,
  };
}
