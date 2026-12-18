#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { LocalizationApplication } from '../application/index.js';
import { MacOsPlatformAdapter } from '../platform/macos/index.js';
import { formatSurfaceTable } from '../reporting/index.js';

function printHelp(): void {
  console.log(`elyx-zh — Elyx 离线 AST 简体中文汉化工具 (MVP)

用法:
  elyx-zh inspect --app /Applications/Elyx.app
  elyx-zh extract --app /Applications/Elyx.app
  elyx-zh diff    --app /Applications/Elyx.app --profile macos-arm64-1.0.1
  elyx-zh verify  --app /Applications/Elyx.app --locale zh-CN --profile macos-arm64-1.0.1
  elyx-zh apply   --app /Applications/Elyx.app --mode copy --out ~/Applications/Elyx-zh.app --locale zh-CN --profile macos-arm64-1.0.1 [--dry-run]
  elyx-zh restore [--out <已受管的副本路径>]
  elyx-zh status
  elyx-zh recover
`);
}

export async function runCli(
  argv: readonly string[],
  appFactory?: () => LocalizationApplication,
): Promise<void> {
  const command = argv[0];
  if (!command || command === '-h' || command === '--help') {
    printHelp();
    return;
  }

  const rest = argv.slice(1);
  if (!appFactory && process.platform !== 'darwin') {
    throw new Error(`当前 MVP 仅实现 macOS 平台适配（检测到: ${process.platform}）`);
  }
  const app = appFactory
    ? appFactory()
    : new LocalizationApplication({ platform: new MacOsPlatformAdapter() });

  switch (command) {
    case 'inspect': {
      const { values } = parseArgs({
        args: [...rest],
        strict: true,
        options: { app: { type: 'string', default: '/Applications/Elyx.app' } },
      });
      const res = await app.inspect(values.app);
      console.log(`应用路径:   ${res.identity.appPath}`);
      console.log(`Bundle ID:  ${res.identity.bundleId}`);
      console.log(`版本 / 构建: ${res.identity.version} (${res.identity.build}) [${res.identity.os}/${res.identity.arch}]`);
      console.log(`ASAR 哈希:  ${res.identity.asarSha256}`);
      console.log(`Header 哈希: ${res.identity.headerSha256}`);
      console.log(`Plist 哈希: ${res.identity.plistIntegrityHash ?? '(无)'}`);
      console.log(`运行状态:   ${res.running ? '运行中' : '未运行'}`);
      console.log(`官方签名:   ${res.signature.ok ? '通过' : `失败 (${res.signature.detail})`}`);
      console.log(
        `入口发现:   main=${res.discovery.mainMode} (${res.discovery.mainModules} 文件), HTML=${res.discovery.htmlCount}, 渲染分包=${res.discovery.rendererChunks}, 未解析本地导入=${res.discovery.unresolvedLocalImports}`,
      );
      break;
    }
    case 'extract': {
      const { values } = parseArgs({
        args: [...rest],
        strict: true,
        options: { app: { type: 'string', default: '/Applications/Elyx.app' } },
      });
      const { report, indexPath } = await app.extract(values.app, true);
      console.log(`版本: ${report.identity.version} (${report.identity.headerSha256.slice(0, 12)})`);
      console.log(`扫描文件: ${report.scannedFiles} / ${report.plannedFiles}`);
      console.log('');
      console.log(formatSurfaceTable(report.surfaceStats));
      if (indexPath) {
        console.log(`\n私有扫描索引已写入仓库外目录: ${indexPath}`);
      }
      break;
    }
    case 'diff': {
      const { values } = parseArgs({
        args: [...rest],
        strict: true,
        options: {
          app: { type: 'string', default: '/Applications/Elyx.app' },
          profile: { type: 'string', default: 'macos-arm64-1.0.1' },
        },
      });
      const report = await app.diff(values.profile, values.app);
      console.log(`版本差异: ${report.fromBuild} -> ${report.toBuild}`);
      console.log(`可复用规则: ${report.reusable.length}`);
      console.log(`变动需复核: ${report.changed.length}`);
      for (const ch of report.changed.slice(0, 20)) {
        console.log(`  [CHANGED] ${ch.messageId}: ${ch.reason}`);
      }
      console.log(`已移除规则: ${report.removed.length}`);
      for (const rem of report.removed.slice(0, 20)) {
        console.log(`  [REMOVED] ${rem}`);
      }
      console.log(`未覆盖候选: ${report.added.length}`);
      break;
    }
    case 'verify': {
      const { values } = parseArgs({
        args: [...rest],
        strict: true,
        options: {
          app: { type: 'string', default: '/Applications/Elyx.app' },
          locale: { type: 'string', default: 'zh-CN' },
          profile: { type: 'string', default: 'macos-arm64-1.0.1' },
        },
      });
      const res = await app.verify(values.app, values.locale, values.profile);
      console.log(`校验结果: ${res.ok ? 'PASS' : 'FAIL'}`);
      if (res.plan) {
        console.log(`命中规则: ${res.plan.matchedRules}, 计划替换: ${res.plan.totalEdits} 处 (${res.plan.filePlans.length} 个文件)`);
      }
      for (const w of res.warnings) console.log(`  [WARN] ${w}`);
      for (const e of res.errors) console.error(`  [ERR]  ${e}`);
      if (!res.ok) process.exitCode = 1;
      break;
    }
    case 'apply': {
      const { values } = parseArgs({
        args: [...rest],
        strict: true,
        options: {
          app: { type: 'string', default: '/Applications/Elyx.app' },
          out: { type: 'string', default: path.join(os.homedir(), 'Applications', 'Elyx-zh.app') },
          mode: { type: 'string', default: 'copy' },
          locale: { type: 'string', default: 'zh-CN' },
          profile: { type: 'string', default: 'macos-arm64-1.0.1' },
          'dry-run': { type: 'boolean', default: false },
        },
      });
      if (values.mode !== 'copy') {
        throw new Error(`不支持的 --mode "${values.mode}"；当前 MVP 仅支持 --mode copy`);
      }
      const res = await app.apply({
        appPath: values.app,
        destinationAppPath: values.out,
        mode: 'copy',
        locale: values.locale,
        profileId: values.profile,
        dryRun: values['dry-run'],
      });
      console.log(res.dryRun ? '[DRY-RUN] 只读预演完成（未写入磁盘、未建锁）' : '汉化副本构建完成');
      console.log(`事务 ID:    ${res.transactionId}`);
      console.log(`输出副本:   ${res.destinationAppPath}`);
      console.log(`原版快照:   ${res.snapshotDir}`);
      console.log(`替换处数:   ${res.totalEdits} (${res.modifiedFiles.length} 个文件)`);
      console.log(`新 Header:  ${res.newHeaderSha256 ?? '(预演未生成)'}`);
      console.log(
        `签名校验:   ${res.signatureVerified === null ? '未执行（预演模式）' : res.signatureVerified ? '通过' : '失败'}`,
      );
      break;
    }
    case 'restore': {
      const { values } = parseArgs({
        args: [...rest],
        strict: true,
        options: { out: { type: 'string' } },
      });
      const res = await app.restore(values.out);
      console.log(`已从原版快照恢复: ${res.restoredPath}`);
      console.log(`官方签名校验: ${res.signatureVerified ? '通过（原版完整）' : '失败'}`);
      break;
    }
    case 'status': {
      parseArgs({ args: [...rest], strict: true, options: {} });
      const st = await app.status();
      console.log(`私有数据目录: ${st.dataRoot}`);
      console.log(`实时状态:     ${st.liveState} (${st.detail})`);
      if (st.managed) {
        console.log(`最近事务:     ${st.managed.lastTransactionId}`);
        console.log(`原版路径:     ${st.managed.sourceAppPath} (v${st.managed.sourceVersion})`);
        console.log(`汉化副本:     ${st.managed.destinationAppPath}`);
        console.log(`应用时间:     ${st.managed.appliedAt}`);
      }
      break;
    }
    case 'recover': {
      parseArgs({ args: [...rest], strict: true, options: {} });
      const logs = await app.recover();
      if (logs.length === 0) {
        console.log('未发现需要恢复的中断事务。');
      } else {
        for (const line of logs) console.log(`- ${line}`);
      }
      break;
    }
    default:
      console.error(`未知命令: ${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  runCli(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
