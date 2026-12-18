import { createHash } from 'node:crypto';
import type * as t from '@babel/types';

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export interface NormalizedTemplate {
  readonly ok: boolean;
  readonly sourceText: string;
  readonly slotCount: number;
  readonly slotExpressions: readonly string[];
  readonly reason?: string;
}

function hasSideEffectOrNestedTemplate(node: t.Node): boolean {
  if (
    node.type === 'AssignmentExpression' ||
    node.type === 'UpdateExpression' ||
    node.type === 'TemplateLiteral' ||
    node.type === 'YieldExpression' ||
    node.type === 'AwaitExpression'
  ) {
    return true;
  }
  for (const value of Object.values(node)) {
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object' && 'type' in item) {
          if (hasSideEffectOrNestedTemplate(item as t.Node)) return true;
        }
      }
    } else if ('type' in value) {
      if (hasSideEffectOrNestedTemplate(value as t.Node)) return true;
    }
  }
  return false;
}

export function normalizeTemplateLiteral(
  node: t.TemplateLiteral,
  source: string,
): NormalizedTemplate {
  const parts: string[] = [];
  const slotExpressions: string[] = [];

  for (let i = 0; i < node.quasis.length; i++) {
    const quasi = node.quasis[i]!;
    if (quasi.value.cooked === null || quasi.value.cooked === undefined) {
      return {
        ok: false,
        sourceText: '',
        slotCount: node.expressions.length,
        slotExpressions: [],
        reason: 'invalid-cooked-quasi',
      };
    }
    parts.push(quasi.value.cooked);
    if (i < node.expressions.length) {
      const expr = node.expressions[i]!;
      if (expr.start == null || expr.end == null) {
        return {
          ok: false,
          sourceText: '',
          slotCount: node.expressions.length,
          slotExpressions: [],
          reason: 'missing-expression-span',
        };
      }
      if (hasSideEffectOrNestedTemplate(expr)) {
        return {
          ok: false,
          sourceText: '',
          slotCount: node.expressions.length,
          slotExpressions: [],
          reason: 'complex-or-side-effect-expression',
        };
      }
      slotExpressions.push(source.slice(expr.start, expr.end));
      parts.push(`{${i}}`);
    }
  }

  return {
    ok: true,
    sourceText: parts.join(''),
    slotCount: slotExpressions.length,
    slotExpressions,
  };
}
