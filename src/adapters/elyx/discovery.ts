import path from 'node:path';
import traverseModule, { type TraverseOptions } from '@babel/traverse';
import type * as t from '@babel/types';
import type { AsarArchiveReader } from '../../archive/asar.js';
import { inspectHtmlEntry, parseSourceAst } from '../../analysis/parser.js';
import { isExcludedArchivePath } from './exclusions.js';

type TraverseFn = (parent: t.Node, opts?: TraverseOptions) => void;
const traverse: TraverseFn =
  (traverseModule as unknown as { default?: TraverseFn }).default ??
  (traverseModule as unknown as TraverseFn);

export interface DiscoveredTarget {
  readonly filePath: string;
  readonly logicalTarget: string;
  readonly kind: 'main-ts' | 'main-js' | 'renderer-js' | 'renderer-html';
}

export interface DiscoveryResult {
  readonly mainMode: 'source-ts' | 'bundled-js';
  readonly htmlEntries: readonly DiscoveredTarget[];
  readonly rendererChunks: readonly DiscoveredTarget[];
  readonly mainModules: readonly DiscoveredTarget[];
  readonly unresolvedLocalImports: readonly string[];
}

export function stripBuildHash(fileName: string): string {
  const ext = path.posix.extname(fileName);
  const base = path.posix.basename(fileName, ext);
  // Only strip 8-char Vite/Rolldown hashes that contain at least one uppercase letter or digit,
  // preserving normal hyphenated lowercase names such as panel-settings.js or menu-dropdown.js.
  const cleaned = base.replace(/-(?=[A-Za-z0-9_-]*[A-Z0-9])[A-Za-z0-9_-]{8}$/, '');
  return cleaned.length > 0 ? cleaned : base;
}

export function resolveHtmlAssetPath(htmlFile: string, rawAttr: string): string | null {
  const clean = rawAttr.split(/[?#]/, 1)[0]?.trim() ?? '';
  if (
    clean.length === 0 ||
    /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(clean)
  ) {
    return null;
  }
  const dir = path.posix.dirname(htmlFile);
  if (clean.startsWith('/')) {
    return path.posix.normalize(clean.slice(1));
  }
  return path.posix.normalize(path.posix.join(dir, clean));
}

function resolveModuleRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const clean = specifier.split(/[?#]/, 1)[0] ?? specifier;
  const dir = path.posix.dirname(fromFile);
  return path.posix.normalize(path.posix.join(dir, clean));
}

export function extractAstRelativeImportSpecifiers(jsCode: string): readonly string[] {
  const ast = parseSourceAst(jsCode, false);
  const specs = new Set<string>();

  traverse(ast, {
    ImportDeclaration(p) {
      if (p.node.source.value.startsWith('./') || p.node.source.value.startsWith('../')) {
        specs.add(p.node.source.value);
      }
    },
    ExportNamedDeclaration(p) {
      if (p.node.source && (p.node.source.value.startsWith('./') || p.node.source.value.startsWith('../'))) {
        specs.add(p.node.source.value);
      }
    },
    ExportAllDeclaration(p) {
      if (p.node.source.value.startsWith('./') || p.node.source.value.startsWith('../')) {
        specs.add(p.node.source.value);
      }
    },
    CallExpression(p) {
      if (p.node.callee.type === 'Import') {
        const arg = p.node.arguments[0];
        if (arg?.type === 'StringLiteral' && (arg.value.startsWith('./') || arg.value.startsWith('../'))) {
          specs.add(arg.value);
        } else if (
          arg?.type === 'TemplateLiteral' &&
          arg.expressions.length === 0 &&
          arg.quasis[0]?.value.cooked
        ) {
          const val = arg.quasis[0].value.cooked;
          if (val.startsWith('./') || val.startsWith('../')) specs.add(val);
        }
      }
    },
  });

  return [...specs];
}

export function discoverElyxTargets(reader: AsarArchiveReader): DiscoveryResult {
  const allFiles = reader.listFiles().filter((f) => !f.unpacked && !f.isLink);
  const fileSet = new Set(allFiles.map((f) => f.path));

  const htmlFiles = allFiles
    .map((f) => f.path)
    .filter((p) => (p.startsWith('out/renderer/') || p.startsWith('out/sign-in/')) && p.endsWith('.html'))
    .sort();

  const htmlEntries: DiscoveredTarget[] = [];
  const queue: string[] = [];
  const seenChunks = new Set<string>();
  const unresolvedLocalImports: string[] = [];

  for (const htmlPath of htmlFiles) {
    const group = htmlPath.startsWith('out/sign-in/') ? 'sign-in' : 'renderer';
    const base = path.posix.basename(htmlPath, '.html');
    htmlEntries.push({
      filePath: htmlPath,
      logicalTarget: `${group}/${base}.html`,
      kind: 'renderer-html',
    });

    const htmlText = reader.readFileUtf8(htmlPath);
    const info = inspectHtmlEntry(htmlText);
    for (const rel of [...info.scriptPaths, ...info.preloadPaths]) {
      const resolved = resolveHtmlAssetPath(htmlPath, rel);
      if (!resolved) continue;
      if (fileSet.has(resolved)) {
        if (!seenChunks.has(resolved)) {
          seenChunks.add(resolved);
          queue.push(resolved);
        }
      } else {
        unresolvedLocalImports.push(`${htmlPath} -> ${rel}`);
      }
    }
  }

  const rendererChunks: DiscoveredTarget[] = [];
  while (queue.length > 0) {
    const jsPath = queue.shift()!;
    if (isExcludedArchivePath(jsPath)) continue;

    const group = jsPath.startsWith('out/sign-in/') ? 'sign-in' : 'renderer';
    rendererChunks.push({
      filePath: jsPath,
      logicalTarget: `${group}/${stripBuildHash(jsPath)}`,
      kind: 'renderer-js',
    });

    const jsText = reader.readFileUtf8(jsPath);
    for (const spec of extractAstRelativeImportSpecifiers(jsText)) {
      const resolved = resolveModuleRelative(jsPath, spec);
      if (!resolved) continue;
      if (fileSet.has(resolved)) {
        if (!seenChunks.has(resolved)) {
          seenChunks.add(resolved);
          queue.push(resolved);
        }
      } else {
        unresolvedLocalImports.push(`${jsPath} -> ${spec}`);
      }
    }
  }
  rendererChunks.sort((a, b) => a.filePath.localeCompare(b.filePath));

  const pkgJson = JSON.parse(reader.readFileUtf8('package.json')) as { main?: string };
  const mainEntry = pkgJson.main ?? '';
  const mainMode: 'source-ts' | 'bundled-js' = mainEntry.endsWith('.ts') ? 'source-ts' : 'bundled-js';

  const mainModules: DiscoveredTarget[] = [];
  if (mainMode === 'source-ts') {
    for (const rec of allFiles) {
      if (!rec.path.startsWith('src/main/') || !rec.path.endsWith('.ts')) continue;
      if (isExcludedArchivePath(rec.path)) continue;
      mainModules.push({
        filePath: rec.path,
        logicalTarget: rec.path.replace(/^src\//, ''),
        kind: 'main-ts',
      });
    }
  } else {
    for (const rec of allFiles) {
      if (!rec.path.startsWith('out/main/') || !/\.[cm]?js$/.test(rec.path)) continue;
      if (isExcludedArchivePath(rec.path)) continue;
      mainModules.push({
        filePath: rec.path,
        logicalTarget: `main/${stripBuildHash(rec.path)}`,
        kind: 'main-js',
      });
    }
  }
  mainModules.sort((a, b) => a.filePath.localeCompare(b.filePath));

  return { mainMode, htmlEntries, rendererChunks, mainModules, unresolvedLocalImports };
}
