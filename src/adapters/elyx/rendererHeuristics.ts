import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';
import type { Surface } from '../../core/contracts/index.js';

const JSX_AUTO_NAMES = new Set(['jsx', 'jsxs', 'jsxDEV']);

export const JSX_UI_PROPS = new Set([
  'placeholder',
  'title',
  'aria-label',
  'aria-description',
  'tooltip',
  'label',
  'shortLabel',
  'heading',
  'subtitle',
  'intro',
  'description',
  'emptyText',
  'emptyMessage',
  'emptyTitle',
  'emptyDescription',
  'emptyLabel',
  'buttonLabel',
  'confirmLabel',
  'cancelLabel',
  'addLabel',
  'stateLabel',
  'loadingLabel',
  'triggerLabel',
  'closeLabel',
  'submitLabel',
  'actionLabel',
  'helperText',
  'caption',
  'summary',
  'hint',
  'badge',
  'content',
  'text',
  'message',
]);

export const UI_CONFIG_DISPLAY_KEYS = new Set([
  'label',
  'shortLabel',
  'title',
  'heading',
  'subtitle',
  'intro',
  'description',
  'tooltip',
  'placeholder',
  'commandBarPlaceholder',
  'confirmLabel',
  'cancelLabel',
  'addLabel',
  'emptyText',
  'message',
]);

// Strong UI-specific co-keys ONLY (never generic business keys like bare `id` or `value` alone)
export const STRONG_UI_CONFIG_COKEYS = new Set([
  'icon',
  'shortcut',
  'accelerator',
  'onClick',
  'onSelect',
  'onChange',
  'action',
  'command',
  'commandId',
  'commandBarPlaceholder',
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
  'order',
  'showInSelector',
  'shortLabel',
  'intro',
  'heading',
  'subtitle',
  'badge',
]);

export const JSX_OPTION_PROP_NAMES = new Set([
  'options',
  'items',
  'tabs',
  'sections',
  'actions',
  'menuItems',
  'choices',
  'segments',
  'values',
]);

export const NON_UI_CONFIG_FORBIDDEN_KEYS = new Set([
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

export const NON_UI_HTML_TAGS = new Set(['style', 'script', 'code', 'pre', 'svg', 'path', 'defs', 'use']);
export const TOAST_METHODS = new Set(['success', 'error', 'info', 'warning', 'message']);

const HUMAN_UI_LABEL_RE = /^[A-Z][A-Za-z0-9 &/().,'’–—-]{1,120}$/;
const ALL_CAPS_CONST_RE = /^[A-Z0-9_ -]+$/;
// Single-token multi-hump PascalCase identifiers (e.g. AbortError, ArrowLeft, MouseEvent, StrictMode)
const PASCAL_CASE_IDENT_RE = /^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/;
const NON_UI_INTERNAL_SINGLE_WORDS = new Set([
  'Fragment',
  'Profiler',
  'Suspense',
  'Emphasis',
  'Strikethrough',
  'Error',
  'SyntaxError',
  'TypeError',
  'RangeError',
  'AbortError',
]);

export function getJsxCallKind(
  callee: t.Expression | t.V8IntrinsicIdentifier,
): 'jsx-auto' | 'createElement' | null {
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

export function getTagName(node: t.Node | undefined): string {
  if (!node) return 'unknown';
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? 'unknown';
  }
  if (node.type === 'Identifier') return 'Component';
  if (node.type === 'MemberExpression') return 'MemberComponent';
  return 'unknown';
}

export function getPropKeyName(prop: t.ObjectProperty): string | null {
  if (prop.computed) return null;
  if (prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'StringLiteral') return prop.key.value;
  if (prop.key.type === 'TemplateLiteral' && prop.key.expressions.length === 0) {
    return prop.key.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

export function getStaticLiteralText(node: t.Node): string | null {
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

export function isHumanUiLabelLiteral(node: t.Node, allowErrorWord = false): boolean {
  const txt = getStaticLiteralText(node);
  if (!txt) return false;
  if (!HUMAN_UI_LABEL_RE.test(txt)) return false;
  if (ALL_CAPS_CONST_RE.test(txt) && txt.length >= 2) return false;
  if (PASCAL_CASE_IDENT_RE.test(txt)) return false;
  if (!allowErrorWord && NON_UI_INTERNAL_SINGLE_WORDS.has(txt)) return false;
  return true;
}

export interface InspectedObjectProps {
  readonly hasForbiddenKey: boolean;
  readonly keyNames: ReadonlySet<string>;
  readonly displayProps: readonly { readonly key: string; readonly value: t.Node }[];
  readonly optionProps: readonly { readonly key: string; readonly value: t.Node }[];
}

export function inspectUiObjectProperties(obj: t.ObjectExpression): InspectedObjectProps {
  const keyNames = new Set<string>();
  const displayProps: { key: string; value: t.Node }[] = [];
  const optionProps: { key: string; value: t.Node }[] = [];

  for (const prop of obj.properties) {
    if (prop.type !== 'ObjectProperty') continue;
    const k = getPropKeyName(prop);
    if (!k) continue;
    if (NON_UI_CONFIG_FORBIDDEN_KEYS.has(k)) {
      return { hasForbiddenKey: true, keyNames, displayProps: [], optionProps: [] };
    }
    keyNames.add(k);
    if (UI_CONFIG_DISPLAY_KEYS.has(k)) {
      displayProps.push({ key: k, value: prop.value });
    }
    if (JSX_OPTION_PROP_NAMES.has(k)) {
      optionProps.push({ key: k, value: prop.value });
    }
  }

  return { hasForbiddenKey: false, keyNames, displayProps, optionProps };
}

export function hasStrongUiCoKey(keyNames: ReadonlySet<string>): boolean {
  for (const k of keyNames) {
    if (STRONG_UI_CONFIG_COKEYS.has(k)) return true;
  }
  return false;
}

export function isInsideJsxOptionProp(path: NodePath<t.ObjectExpression>): boolean {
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

export function isUiOptionArrayItem(
  objPath: NodePath<t.ObjectExpression>,
  keyNames: ReadonlySet<string>,
): boolean {
  const hasDisplay = keyNames.has('label') || keyNames.has('tooltip');
  if (!hasDisplay || keyNames.size > 5) return false;
  // Require UI option keys (`value` or `type`), NOT bare business `{ id, label }` arrays
  if (!keyNames.has('value') && !keyNames.has('type')) {
    return false;
  }
  const parentPath = objPath.parentPath;
  const parent = parentPath?.node;
  if (!parent || parent.type !== 'ArrayExpression') {
    return false;
  }
  const grandParent = parentPath.parentPath?.node;
  if (
    parent.elements.length === 1 &&
    grandParent?.type === 'ObjectProperty' &&
    JSX_OPTION_PROP_NAMES.has(getPropKeyName(grandParent) ?? '')
  ) {
    return true;
  }
  if (parent.elements.length < 2) {
    return false;
  }
  let validItems = 0;
  for (const el of parent.elements) {
    if (!el || el.type !== 'ObjectExpression') continue;
    let hasLabelOrTooltipStr = false;
    for (const p of el.properties) {
      if (p.type !== 'ObjectProperty') continue;
      const pk = getPropKeyName(p);
      if ((pk === 'label' || pk === 'tooltip') && getStaticLiteralText(p.value) !== null) {
        hasLabelOrTooltipStr = true;
        break;
      }
    }
    if (hasLabelOrTooltipStr) validItems++;
  }
  return validItems >= 2;
}

export function isUiLabelLookupMap(obj: t.ObjectExpression): boolean {
  if (obj.properties.length < 2 || obj.properties.length > 40) return false;
  let count = 0;
  for (const prop of obj.properties) {
    if (prop.type !== 'ObjectProperty') return false;
    const k = getPropKeyName(prop);
    if (k && NON_UI_CONFIG_FORBIDDEN_KEYS.has(k)) return false;
    if (!isHumanUiLabelLiteral(prop.value)) return false;
    count++;
  }
  return count >= 2;
}

export function inferRendererSurface(logicalTarget: string): Surface {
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
