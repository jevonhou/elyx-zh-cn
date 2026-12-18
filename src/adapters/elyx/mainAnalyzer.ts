import traverseModule, { type NodePath, type TraverseOptions } from '@babel/traverse';
import type * as t from '@babel/types';
import type { ExtractedCandidate } from '../../core/contracts/index.js';
import { createCandidateCollector, type TextClassifier } from '../../analysis/candidateBuilder.js';
import { parseSourceAst } from '../../analysis/parser.js';

type TraverseFn = (parent: t.Node, opts?: TraverseOptions) => void;
const traverse: TraverseFn =
  (traverseModule as unknown as { default?: TraverseFn }).default ??
  (traverseModule as unknown as TraverseFn);

const MENU_ALLOWED_PROPS = new Set(['label', 'sublabel', 'toolTip']);
const COMMAND_ALLOWED_PROPS = new Set(['label', 'title', 'menuLabel', 'shortLabel', 'description']);
const DIALOG_ALLOWED_PROPS = new Set(['title', 'message', 'detail', 'buttonLabel', 'checkboxLabel']);
const DIALOG_CALLEE_NAMES = new Set([
  'showMessageBox',
  'showMessageBoxSync',
  'showErrorBox',
  'showOpenDialog',
  'showOpenDialogSync',
  'showSaveDialog',
  'showSaveDialogSync',
]);

function getPropKeyName(prop: t.ObjectProperty): string | null {
  if (prop.computed) return null;
  if (prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'StringLiteral') return prop.key.value;
  return null;
}

function getCalleeName(callee: t.Expression | t.V8IntrinsicIdentifier): string | null {
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    return callee.property.name;
  }
  return null;
}

function isInsideDialogCall(path: NodePath): boolean {
  let curr: NodePath | null = path;
  let depth = 0;
  while (curr && depth < 6) {
    if (curr.node.type === 'CallExpression') {
      const name = getCalleeName(curr.node.callee);
      if (name && DIALOG_CALLEE_NAMES.has(name)) return true;
    }
    curr = curr.parentPath;
    depth++;
  }
  return false;
}

export function analyzeMainModule(
  filePath: string,
  logicalTarget: string,
  source: string,
  isTypeScript: boolean,
  classifyText: TextClassifier,
): readonly ExtractedCandidate[] {
  const isMenuFile = filePath.startsWith('src/main/application-menu/');
  const isCommandFile = filePath.startsWith('src/main/commands/');
  const isDialogFile = filePath.startsWith('src/main/dialogs/');

  const ast = parseSourceAst(source, isTypeScript);
  const { recordExpression, candidates } = createCandidateCollector({
    filePath,
    logicalTarget,
    source,
    contextPrefix: 'main',
    classifyText,
  });

  traverse(ast, {
    CallExpression(path) {
      const name = getCalleeName(path.node.callee);
      if (name === 'showErrorBox') {
        const [titleArg, contentArg] = path.node.arguments;
        if (titleArg) recordExpression(titleArg, 'dialogs', 'dialog-title', 'showErrorBox');
        if (contentArg) recordExpression(contentArg, 'dialogs', 'dialog-message', 'showErrorBox');
      }
    },

    ObjectProperty(path) {
      const keyName = getPropKeyName(path.node);
      if (!keyName) return;

      const inDialog = isDialogFile || isInsideDialogCall(path);
      if (inDialog) {
        if (DIALOG_ALLOWED_PROPS.has(keyName)) {
          recordExpression(path.node.value, 'dialogs', `dialog-${keyName}`, keyName);
          return;
        }
        if (keyName === 'buttons' && path.node.value.type === 'ArrayExpression') {
          for (const elem of path.node.value.elements) {
            if (elem && elem.type !== 'SpreadElement') {
              recordExpression(elem, 'dialogs', 'dialog-button', 'buttons');
            }
          }
          return;
        }
      }

      if (isMenuFile && MENU_ALLOWED_PROPS.has(keyName)) {
        recordExpression(path.node.value, 'menu', `menu-${keyName}`, keyName);
        return;
      }

      if (isCommandFile && COMMAND_ALLOWED_PROPS.has(keyName)) {
        recordExpression(path.node.value, 'commands', `command-${keyName}`, keyName);
      }
    },
  });

  return candidates;
}
