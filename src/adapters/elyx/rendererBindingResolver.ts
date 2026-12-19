import type { Binding, NodePath } from '@babel/traverse';
import type * as t from '@babel/types';
import type { Surface } from '../../core/contracts/index.js';
import {
  JSX_OPTION_PROP_NAMES,
  JSX_UI_PROPS,
  UI_CONFIG_DISPLAY_KEYS,
  getJsxCallKind,
  getPropKeyName,
  inspectUiObjectProperties,
} from './rendererHeuristics.js';

export type RecordExpressionFn = (
  node: t.Node,
  surface: Surface,
  astRole: string,
  extraContext: string,
  allowArrayAndLogical?: boolean,
) => void;

function isExportedBinding(binding: Binding): boolean {
  let curr: NodePath | null = binding.path;
  while (curr) {
    const ty = curr.node.type;
    if (
      ty === 'ExportNamedDeclaration' ||
      ty === 'ExportDefaultDeclaration' ||
      ty === 'ExportSpecifier'
    ) {
      return true;
    }
    if (ty === 'FunctionDeclaration' || ty === 'FunctionExpression' || ty === 'ArrowFunctionExpression') {
      if (curr !== binding.path) break;
    }
    curr = curr.parentPath;
  }
  for (const ref of binding.referencePaths) {
    if (
      ref.parentPath?.node.type === 'ExportSpecifier' ||
      ref.parentPath?.node.type === 'ExportDefaultDeclaration'
    ) {
      return true;
    }
  }
  return false;
}

function isReactMemoCacheSlot(node: t.Node): boolean {
  return (
    node.type === 'MemberExpression' &&
    node.computed &&
    node.property.type === 'NumericLiteral'
  );
}

function isSafeReferencePath(ref: NodePath): boolean {
  const parent = ref.parentPath;
  if (!parent) return false;
  const pNode = parent.node;

  // 1. React Compiler memo-cache write (`e[1] = x`) or equality check (`e[1] !== x`, `e[1] === x`)
  if (
    pNode.type === 'AssignmentExpression' &&
    pNode.right === ref.node &&
    isReactMemoCacheSlot(pNode.left)
  ) {
    return true;
  }
  if (
    pNode.type === 'BinaryExpression' &&
    (pNode.operator === '===' || pNode.operator === '!==') &&
    (isReactMemoCacheSlot(pNode.left) || isReactMemoCacheSlot(pNode.right))
  ) {
    return true;
  }

  // 2. Direct property value in a JSX UI prop, option prop, or UI config display key
  if (pNode.type === 'ObjectProperty' && pNode.value === ref.node) {
    const keyName = getPropKeyName(pNode);
    if (!keyName) return false;
    if (
      keyName === 'children' ||
      JSX_UI_PROPS.has(keyName) ||
      UI_CONFIG_DISPLAY_KEYS.has(keyName) ||
      JSX_OPTION_PROP_NAMES.has(keyName)
    ) {
      return true;
    }
    return false;
  }

  // 3. Direct React.createElement child argument
  if (pNode.type === 'CallExpression' && getJsxCallKind(pNode.callee) === 'createElement') {
    return pNode.arguments.slice(2).includes(ref.node as t.Expression);
  }

  // 4. Direct forwarding into local variable, array element, or conditional/logical expression inside UI construction
  if (
    pNode.type === 'ArrayExpression' ||
    pNode.type === 'ConditionalExpression' ||
    (pNode.type === 'LogicalExpression' &&
      (pNode.operator === '&&' || pNode.operator === '||' || pNode.operator === '??')) ||
    (pNode.type === 'VariableDeclarator' && pNode.init === ref.node) ||
    (pNode.type === 'AssignmentExpression' &&
      pNode.operator === '=' &&
      pNode.right === ref.node &&
      pNode.left.type === 'Identifier')
  ) {
    // Reject if the reference is in the test branch of a ConditionalExpression (`x ? ... : ...` is logic unless just truthiness guard for JSX)
    if (pNode.type === 'ConditionalExpression' && pNode.test === ref.node) {
      return pNode.consequent.type === 'CallExpression' || pNode.alternate.type === 'NullLiteral';
    }
    return true;
  }

  // 5. Function helper invoked ONLY as a direct callee for a JSX prop/child
  if (pNode.type === 'CallExpression' && pNode.callee === ref.node) {
    const grand = parent.parentPath;
    if (grand?.node.type === 'ObjectProperty' && grand.node.value === pNode) {
      const keyName = getPropKeyName(grand.node);
      return Boolean(keyName && (keyName === 'children' || JSX_UI_PROPS.has(keyName)));
    }
    if (grand?.node.type === 'VariableDeclarator' || grand?.node.type === 'AssignmentExpression') {
      return true;
    }
  }

  return false;
}

function isBindingSafeForUiResolution(binding: Binding): boolean {
  if (isExportedBinding(binding)) return false;
  if (binding.referencePaths.length === 0) return false;
  for (const ref of binding.referencePaths) {
    if (!isSafeReferencePath(ref)) return false;
  }
  return true;
}

function collectExactBoundRhsNodes(binding: Binding): readonly { readonly node: t.Node; readonly scope: NodePath['scope'] }[] {
  const results: { node: t.Node; scope: NodePath['scope'] }[] = [];
  if (binding.path.node.type === 'VariableDeclarator' && binding.path.node.init) {
    results.push({ node: binding.path.node.init, scope: binding.scope });
  }
  for (const violation of binding.constantViolations) {
    if (
      violation.node.type === 'AssignmentExpression' &&
      violation.node.operator === '=' &&
      violation.node.left.type === 'Identifier' &&
      violation.node.left.name === binding.identifier.name &&
      !isReactMemoCacheSlot(violation.node.right)
    ) {
      results.push({ node: violation.node.right, scope: violation.scope });
    }
  }
  return results;
}

export function createRendererBindingResolver(
  defaultSurface: Surface,
  recordExpression: RecordExpressionFn,
) {
  function recordJsxBoundValue(
    node: t.Node,
    scope: NodePath['scope'],
    surface: Surface,
    astRole: string,
    extraContext: string,
    depth = 0,
    visited = new Set<object>(),
  ): void {
    recordExpression(node, surface, astRole, extraContext, true);
    if (depth >= 2) return;

    if (node.type === 'Identifier') {
      const binding = scope.getBinding(node.name);
      if (!binding || visited.has(binding) || !isBindingSafeForUiResolution(binding)) return;
      visited.add(binding);
      for (const rhs of collectExactBoundRhsNodes(binding)) {
        recordJsxBoundValue(rhs.node, rhs.scope, surface, astRole, extraContext, depth + 1, visited);
      }
      return;
    }

    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
      const fnBinding = scope.getBinding(node.callee.name);
      if (!fnBinding || visited.has(fnBinding) || !isBindingSafeForUiResolution(fnBinding)) return;
      if (fnBinding.path.node.type !== 'FunctionDeclaration') return;
      const bodyStmts = fnBinding.path.node.body.body;
      if (bodyStmts.length > 3) return;
      visited.add(fnBinding);
      for (const stmt of bodyStmts) {
        if (stmt.type === 'ReturnStatement' && stmt.argument) {
          recordExpression(stmt.argument, surface, astRole, extraContext, true);
        }
      }
      return;
    }

    if (node.type === 'ArrayExpression') {
      for (const el of node.elements) {
        if (el && el.type !== 'SpreadElement') {
          recordJsxBoundValue(el, scope, surface, astRole, extraContext, depth + 1, visited);
        }
      }
    } else if (node.type === 'ConditionalExpression') {
      recordJsxBoundValue(node.consequent, scope, surface, astRole, extraContext, depth + 1, visited);
      recordJsxBoundValue(node.alternate, scope, surface, astRole, extraContext, depth + 1, visited);
    } else if (
      node.type === 'LogicalExpression' &&
      (node.operator === '&&' || node.operator === '||' || node.operator === '??')
    ) {
      recordJsxBoundValue(node.right, scope, surface, astRole, extraContext, depth + 1, visited);
    }
  }

  function recordBoundOptionObjects(
    node: t.Node,
    scope: NodePath['scope'],
    depth = 0,
    visited = new Set<object>(),
  ): void {
    if (depth >= 4) return;
    if (node.type === 'Identifier') {
      const binding = scope.getBinding(node.name);
      if (!binding || visited.has(binding) || !isBindingSafeForUiResolution(binding)) return;
      visited.add(binding);
      for (const rhs of collectExactBoundRhsNodes(binding)) {
        recordBoundOptionObjects(rhs.node, rhs.scope, depth + 1, visited);
      }
      return;
    }
    if (node.type === 'ArrayExpression') {
      for (const el of node.elements) {
        if (el && el.type !== 'SpreadElement') {
          recordBoundOptionObjects(el, scope, depth + 1, visited);
        }
      }
      return;
    }
    if (node.type === 'ObjectExpression') {
      // Pass 1: inspect ALL keys for forbidden keys BEFORE emitting or recursing
      const inspected = inspectUiObjectProperties(node);
      if (inspected.hasForbiddenKey) return;

      const hasOptionMarker =
        inspected.keyNames.has('value') ||
        inspected.keyNames.has('type') ||
        inspected.keyNames.has('id') ||
        inspected.optionProps.length > 0;
      if (hasOptionMarker) {
        for (const { key, value } of inspected.displayProps) {
          recordExpression(value, defaultSurface, `ui-config:${key}`, 'jsx-bound-option', true);
        }
      }
      for (const { value } of inspected.optionProps) {
        recordBoundOptionObjects(value, scope, depth + 1, visited);
      }
    }
  }

  return { recordJsxBoundValue, recordBoundOptionObjects };
}
