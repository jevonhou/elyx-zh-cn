import traverseModule, { type NodePath, type TraverseOptions } from '@babel/traverse';
import type * as t from '@babel/types';
import type { ExtractedCandidate, Surface } from '../../core/contracts/index.js';
import { createCandidateCollector, type TextClassifier } from '../../analysis/candidateBuilder.js';
import { sha256Hex } from '../../analysis/fingerprint.js';
import { inspectHtmlEntry, parseSourceAst } from '../../analysis/parser.js';

type TraverseFn = (parent: t.Node, opts?: TraverseOptions) => void;
const traverse: TraverseFn =
  (traverseModule as unknown as { default?: TraverseFn }).default ??
  (traverseModule as unknown as TraverseFn);

const JSX_AUTO_NAMES = new Set(['jsx', 'jsxs', 'jsxDEV']);

const JSX_UI_PROPS = new Set([
  'placeholder',
  'title',
  'aria-label',
  'tooltip',
  'label',
  'heading',
  'subtitle',
  'description',
  'emptyText',
  'emptyMessage',
  'buttonLabel',
  'confirmLabel',
  'cancelLabel',
  'addLabel',
  'stateLabel',
  'loadingLabel',
  'helperText',
  'caption',
  'content',
  'text',
  'message',
]);

const UI_CONFIG_DISPLAY_KEYS = new Set([
  'label',
  'title',
  'description',
  'tooltip',
  'placeholder',
  'confirmLabel',
  'cancelLabel',
  'addLabel',
  'emptyText',
  'message',
]);

// Strong UI-specific co-keys ONLY (never generic business keys like bare `id` or `value` alone)
const STRONG_UI_CONFIG_COKEYS = new Set([
  'icon',
  'shortcut',
  'onClick',
  'onSelect',
  'action',
  'command',
  'commandId',
  'category',
  'section',
  'disabled',
  'submenu',
  'checked',
  'keywords',
  'variant',
  'tone',
  'tab',
  'panel',
]);

const JSX_OPTION_PROP_NAMES = new Set([
  'options',
  'items',
  'tabs',
  'sections',
  'actions',
  'menuItems',
  'choices',
  'segments',
]);

const NON_UI_CONFIG_FORBIDDEN_KEYS = new Set([
  'syntax',
  'examples',
  'seealso',
  'mathjs',
  'params',
  'schema',
  'inputSchema',
  'properties',
  'additionalProperties',
  'required',
  'tokenType',
  'mimeType',
]);

const NON_UI_HTML_TAGS = new Set(['style', 'script', 'code', 'pre', 'svg', 'path', 'defs', 'use']);
const TOAST_METHODS = new Set(['success', 'error', 'info', 'warning', 'message']);

function getJsxCallKind(callee: t.Expression | t.V8IntrinsicIdentifier): 'jsx-auto' | 'createElement' | null {
  if (callee.type === 'SequenceExpression' && callee.expressions.length === 2) {
    const first = callee.expressions[0]!;
    const second = callee.expressions[1]!;
    if (first.type === 'NumericLiteral' && first.value === 0) {
      return getJsxCallKind(second);
    }
  }
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    if (JSX_AUTO_NAMES.has(callee.property.name)) return 'jsx-auto';
    if (callee.property.name === 'createElement') return 'createElement';
  }
  if (callee.type === 'Identifier') {
    if (JSX_AUTO_NAMES.has(callee.name)) return 'jsx-auto';
    if (callee.name === 'createElement') return 'createElement';
  }
  return null;
}

function getTagName(node: t.Node | undefined): string {
  if (!node) return 'unknown';
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? 'unknown';
  }
  if (node.type === 'Identifier') return 'Component';
  if (node.type === 'MemberExpression') return 'MemberComponent';
  return 'unknown';
}

function getPropKeyName(prop: t.ObjectProperty): string | null {
  if (prop.computed) return null;
  if (prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'StringLiteral') return prop.key.value;
  if (prop.key.type === 'TemplateLiteral' && prop.key.expressions.length === 0) {
    return prop.key.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function isInsideJsxOptionProp(path: NodePath<t.ObjectExpression>): boolean {
  let curr: NodePath | null = path.parentPath;
  let depth = 0;
  while (curr && depth < 4) {
    if (curr.node.type === 'ObjectProperty') {
      const propName = getPropKeyName(curr.node);
      if (propName && JSX_OPTION_PROP_NAMES.has(propName)) {
        const maybePropsObj = curr.parentPath;
        const maybeCall = maybePropsObj?.parentPath;
        if (
          maybePropsObj?.node.type === 'ObjectExpression' &&
          maybeCall?.node.type === 'CallExpression' &&
          getJsxCallKind(maybeCall.node.callee) !== null &&
          maybeCall.node.arguments[1] === maybePropsObj.node
        ) {
          return true;
        }
      }
    }
    curr = curr.parentPath;
    depth++;
  }
  return false;
}

function inferRendererSurface(logicalTarget: string): Surface {
  if (logicalTarget.startsWith('sign-in/')) return 'sign-in';
  if (logicalTarget.includes('projectWizard') || logicalTarget.includes('project-wizard')) {
    return 'wizard';
  }
  if (logicalTarget.includes('ToastHost')) return 'dialogs';
  if (logicalTarget.includes('DropdownMenu')) return 'context-menu';
  if (
    logicalTarget.includes('ecsInspector') ||
    logicalTarget.includes('eyedropper') ||
    logicalTarget.includes('remote-jets')
  ) {
    return 'other';
  }
  return 'common';
}

export function analyzeRendererHtml(
  filePath: string,
  logicalTarget: string,
  html: string,
  classifyText: TextClassifier,
): readonly ExtractedCandidate[] {
  const info = inspectHtmlEntry(html);
  if (!info.titleSpan) return [];
  const { start, end, text } = info.titleSpan;
  const classification = classifyText(text);
  const surface = inferRendererSurface(logicalTarget);
  const contextKey = `html:${logicalTarget}:title`;

  return [
    {
      filePath,
      logicalTarget,
      surface,
      kind: 'html-title',
      astRole: 'html-title',
      start,
      end,
      quoteStyle: 'html',
      sourceText: text,
      sourceDigest: sha256Hex(text),
      contextKey,
      contextDigest: sha256Hex(contextKey),
      slotCount: 0,
      slotExpressions: [],
      originalSliceHash: sha256Hex(html.slice(start, end)),
      status: classification.status,
      ...(classification.reason ? { reason: classification.reason } : {}),
    },
  ];
}

export function analyzeRendererModule(
  filePath: string,
  logicalTarget: string,
  source: string,
  classifyText: TextClassifier,
): readonly ExtractedCandidate[] {
  const ast = parseSourceAst(source, false);
  const defaultSurface = inferRendererSurface(logicalTarget);
  const { recordExpression, candidates } = createCandidateCollector({
    filePath,
    logicalTarget,
    source,
    contextPrefix: 'renderer',
    classifyText,
  });

  traverse(ast, {
    CallExpression(path: NodePath<t.CallExpression>) {
      const { callee, arguments: args } = path.node;
      const jsxKind = getJsxCallKind(callee);

      if (jsxKind !== null && args.length >= 2) {
        const tag = getTagName(args[0]);
        if (NON_UI_HTML_TAGS.has(tag)) {
          // Skip entire protected subtree (e.g. <code><span>...</span></code>)
          path.skip();
          return;
        }

        const propsArg = args[1];
        if (propsArg && propsArg.type === 'ObjectExpression') {
          for (const prop of propsArg.properties) {
            if (prop.type !== 'ObjectProperty') continue;
            const keyName = getPropKeyName(prop);
            if (!keyName) continue;
            if (keyName === 'children') {
              recordExpression(prop.value, defaultSurface, 'jsx-child', tag, true);
            } else if (JSX_UI_PROPS.has(keyName)) {
              recordExpression(prop.value, defaultSurface, `jsx-prop:${keyName}`, tag, true);
            }
          }
        }
        // Only classic React.createElement accepts children as args[2..];
        // Automatic jsx/jsxs/jsxDEV uses args[2] as React `key` and MUST NOT be translated.
        if (jsxKind === 'createElement') {
          for (let i = 2; i < args.length; i++) {
            const child = args[i];
            if (child && child.type !== 'SpreadElement') {
              recordExpression(child, defaultSurface, 'jsx-child', tag, true);
            }
          }
        }
        return;
      }

      if (
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        callee.object.type === 'Identifier' &&
        /toast/i.test(callee.object.name) &&
        callee.property.type === 'Identifier' &&
        TOAST_METHODS.has(callee.property.name) &&
        args[0]
      ) {
        recordExpression(args[0], 'dialogs', 'toast-message', callee.property.name, true);
      }
    },

    ObjectExpression(path: NodePath<t.ObjectExpression>) {
      if (
        path.parentPath?.node.type === 'CallExpression' &&
        getJsxCallKind(path.parentPath.node.callee) !== null &&
        path.parentPath.node.arguments[1] === path.node
      ) {
        return;
      }

      const keyNames = new Set<string>();
      const propList: { key: string; value: t.Node }[] = [];
      for (const prop of path.node.properties) {
        if (prop.type !== 'ObjectProperty') continue;
        const k = getPropKeyName(prop);
        if (!k) continue;
        if (NON_UI_CONFIG_FORBIDDEN_KEYS.has(k)) return;
        keyNames.add(k);
        propList.push({ key: k, value: prop.value });
      }

      let hasStrongUiCoKey = false;
      for (const k of keyNames) {
        if (STRONG_UI_CONFIG_COKEYS.has(k)) {
          hasStrongUiCoKey = true;
          break;
        }
      }
      if (!hasStrongUiCoKey && !isInsideJsxOptionProp(path)) {
        return;
      }

      const contextTag = hasStrongUiCoKey ? 'ui-object' : 'jsx-option';
      for (const { key, value } of propList) {
        if (UI_CONFIG_DISPLAY_KEYS.has(key)) {
          recordExpression(value, defaultSurface, `ui-config:${key}`, contextTag, true);
        }
      }
    },
  });

  return candidates;
}
