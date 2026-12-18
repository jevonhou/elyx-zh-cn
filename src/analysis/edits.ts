import type { TextEdit } from '../core/contracts/index.js';
import { sha256Hex } from './fingerprint.js';
import { parseSourceAst } from './parser.js';

export function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return source;

  const sortedAsc = [...edits].sort((a, b) => a.start - b.start);
  for (let i = 0; i < sortedAsc.length; i++) {
    const edit = sortedAsc[i]!;
    if (edit.start < 0 || edit.end < edit.start || edit.end > source.length) {
      throw new Error(`Out-of-bounds edit [${edit.start}, ${edit.end}] for message "${edit.messageId}"`);
    }
    if (i > 0 && edit.start < sortedAsc[i - 1]!.end) {
      throw new Error(`Overlapping edits detected at offset ${edit.start} for message "${edit.messageId}"`);
    }
    const actualHash = sha256Hex(source.slice(edit.start, edit.end));
    if (actualHash !== edit.expectedOriginalSliceHash) {
      throw new Error(
        `Original source slice drift detected for "${edit.messageId}" at [${edit.start}, ${edit.end}]`,
      );
    }
  }

  let output = source;
  for (let i = sortedAsc.length - 1; i >= 0; i--) {
    const edit = sortedAsc[i]!;
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }
  return output;
}

export function verifyPatchedCodeSyntax(
  originalCode: string,
  patchedCode: string,
  isTypeScript: boolean,
): void {
  const beforeAst = parseSourceAst(originalCode, isTypeScript);
  const afterAst = parseSourceAst(patchedCode, isTypeScript);

  if (beforeAst.program.body.length !== afterAst.program.body.length) {
    throw new Error(
      `Top-level AST statement count changed after patching: ${beforeAst.program.body.length} -> ${afterAst.program.body.length}`,
    );
  }
}
