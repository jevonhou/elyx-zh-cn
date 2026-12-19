import traverseModule, { type NodePath, type TraverseOptions } from '@babel/traverse';
import type * as t from '@babel/types';
import type { ExtractedCandidate } from '../../core/contracts/index.js';
import { createCandidateCollector, type TextClassifier } from '../../analysis/candidateBuilder.js';
import { sha256Hex } from '../../analysis/fingerprint.js';
import { inspectHtmlEntry, parseSourceAst } from '../../analysis/parser.js';
import { createRendererBindingResolver } from './rendererBindingResolver.js';
import {
  JSX_OPTION_PROP_NAMES,
  JSX_UI_PROPS,
  NON_UI_HTML_TAGS,
  TOAST_METHODS,
  getJsxCallKind,
  getPropKeyName,
  getStaticLiteralText,
  getTagName,
  hasStrongUiCoKey,
  inferRendererSurface,
  inspectUiObjectProperties,
  isHumanUiLabelLiteral,
  isInsideJsxOptionProp,
  isUiLabelLookupMap,
  isUiOptionArrayItem,
} from './rendererHeuristics.js';

type TraverseFn = (parent: t.Node, opts?: TraverseOptions) => void;
const traverse: TraverseFn =
  (traverseModule as unknown as { default?: TraverseFn }).default ??
  (traverseModule as unknown as TraverseFn);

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
  const { recordJsxBoundValue, recordBoundOptionObjects } = createRendererBindingResolver(
    defaultSurface,
    recordExpression,
  );

  traverse(ast, {
    CallExpression(path: NodePath<t.CallExpression>) {
      const { callee, arguments: args } = path.node;
      const jsxKind = getJsxCallKind(callee);

      if (jsxKind !== null && args.length >= 2) {
        const tag = getTagName(args[0]);
        if (NON_UI_HTML_TAGS.has(tag)) {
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
              recordJsxBoundValue(prop.value, path.scope, defaultSurface, 'jsx-child', tag);
            } else if (JSX_UI_PROPS.has(keyName)) {
              recordJsxBoundValue(prop.value, path.scope, defaultSurface, `jsx-prop:${keyName}`, tag);
            } else if (JSX_OPTION_PROP_NAMES.has(keyName)) {
              recordBoundOptionObjects(prop.value, path.scope);
            }
          }
        }
        // Only classic React.createElement accepts children as args[2..];
        // Automatic jsx/jsxs/jsxDEV uses args[2] as React `key` and MUST NOT be translated.
        if (jsxKind === 'createElement') {
          for (let i = 2; i < args.length; i++) {
            const child = args[i];
            if (child && child.type !== 'SpreadElement') {
              recordJsxBoundValue(child, path.scope, defaultSurface, 'jsx-child', tag);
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

      const inspected = inspectUiObjectProperties(path.node);
      if (inspected.hasForbiddenKey) {
        path.skip();
        return;
      }

      const strongUi = hasStrongUiCoKey(inspected.keyNames);
      const optionItem = isUiOptionArrayItem(path, inspected.keyNames);
      if (strongUi || isInsideJsxOptionProp(path) || optionItem) {
        const contextTag = strongUi ? 'ui-object' : optionItem ? 'ui-option' : 'jsx-option';
        for (const { key, value } of inspected.displayProps) {
          recordJsxBoundValue(value, path.scope, defaultSurface, `ui-config:${key}`, contextTag);
        }
        return;
      }

      if (isUiLabelLookupMap(path.node)) {
        for (const prop of path.node.properties) {
          if (prop.type !== 'ObjectProperty') continue;
          const k = getPropKeyName(prop) ?? 'computed';
          recordExpression(prop.value, defaultSurface, 'ui-map:value', k, false);
        }
      }
    },

    SwitchStatement(path: NodePath<t.SwitchStatement>) {
      const returnNodes: t.Node[] = [];
      for (const cs of path.node.cases) {
        for (const stmt of cs.consequent) {
          if (stmt.type !== 'ReturnStatement' || !stmt.argument) continue;
          const arg = stmt.argument;
          const staticTxt = getStaticLiteralText(arg);
          if (staticTxt !== null) {
            if (staticTxt === '') continue;
            if (!isHumanUiLabelLiteral(arg, true)) return;
            returnNodes.push(arg);
          } else if (
            arg.type === 'ConditionalExpression' &&
            isHumanUiLabelLiteral(arg.consequent, true) &&
            isHumanUiLabelLiteral(arg.alternate, true)
          ) {
            returnNodes.push(arg.consequent, arg.alternate);
          }
        }
      }
      if (returnNodes.length >= 2) {
        for (const node of returnNodes) {
          recordExpression(node, defaultSurface, 'switch-label', 'switch-return', false);
        }
      }
    },

    ConditionalExpression(path: NodePath<t.ConditionalExpression>) {
      // Compiled React default prop: `param === void 0 ? 'Layout' : param`
      const { test, consequent, alternate } = path.node;
      if (
        test.type === 'BinaryExpression' &&
        test.operator === '===' &&
        test.left.type === 'Identifier' &&
        test.right.type === 'UnaryExpression' &&
        test.right.operator === 'void' &&
        alternate.type === 'Identifier' &&
        alternate.name === test.left.name &&
        isHumanUiLabelLiteral(consequent)
      ) {
        recordExpression(consequent, defaultSurface, 'default-prop', 'compiled-default', false);
      }
    },
  });

  return candidates;
}
