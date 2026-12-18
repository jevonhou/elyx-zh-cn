import type * as t from '@babel/types';
import type {
  CandidateStatus,
  ExtractedCandidate,
  QuoteStyle,
  Surface,
} from '../core/contracts/index.js';
import { normalizeTemplateLiteral, sha256Hex } from './fingerprint.js';

export type TextClassifier = (text: string) => { readonly status: CandidateStatus; readonly reason?: string };

export function detectQuoteStyle(source: string, start: number, nodeType: string): QuoteStyle {
  if (nodeType === 'TemplateLiteral') return '`';
  return source[start] === "'" ? "'" : '"';
}

export function createCandidateCollector(options: {
  readonly filePath: string;
  readonly logicalTarget: string;
  readonly source: string;
  readonly contextPrefix: 'main' | 'renderer';
  readonly classifyText: TextClassifier;
}) {
  const candidates: ExtractedCandidate[] = [];
  const seenSpans = new Set<string>();

  function recordExpression(
    node: t.Node,
    surface: Surface,
    astRole: string,
    extraContext: string,
    allowArrayAndLogical = false,
  ): void {
    if (allowArrayAndLogical && node.type === 'ArrayExpression') {
      for (const el of node.elements) {
        if (el && el.type !== 'SpreadElement') {
          recordExpression(el, surface, astRole, extraContext, true);
        }
      }
      return;
    }
    if (node.type === 'ConditionalExpression') {
      recordExpression(node.consequent, surface, astRole, extraContext, allowArrayAndLogical);
      recordExpression(node.alternate, surface, astRole, extraContext, allowArrayAndLogical);
      return;
    }
    if (
      allowArrayAndLogical &&
      node.type === 'LogicalExpression' &&
      (node.operator === '&&' || node.operator === '||' || node.operator === '??')
    ) {
      recordExpression(node.right, surface, astRole, extraContext, true);
      return;
    }
    if (
      node.type === 'TSAsExpression' ||
      node.type === 'TSSatisfiesExpression' ||
      node.type === 'ParenthesizedExpression'
    ) {
      recordExpression(node.expression, surface, astRole, extraContext, allowArrayAndLogical);
      return;
    }
    if (node.start == null || node.end == null) return;

    const spanKey = `${node.start}:${node.end}`;
    if (seenSpans.has(spanKey)) return;

    const contextKey = `${options.contextPrefix}:${options.logicalTarget}:${astRole}:${extraContext}`;
    const originalSliceHash = sha256Hex(options.source.slice(node.start, node.end));

    let sourceText: string;
    let slotCount = 0;
    let slotExpressions: readonly string[] = [];
    let kind: 'string-literal' | 'template-literal';
    let quoteStyle: QuoteStyle;

    if (node.type === 'StringLiteral') {
      sourceText = node.value;
      kind = 'string-literal';
      quoteStyle = detectQuoteStyle(options.source, node.start, node.type);
    } else if (node.type === 'TemplateLiteral') {
      const norm = normalizeTemplateLiteral(node, options.source);
      if (!norm.ok) {
        seenSpans.add(spanKey);
        candidates.push({
          filePath: options.filePath,
          logicalTarget: options.logicalTarget,
          surface,
          kind: 'template-literal',
          astRole,
          start: node.start,
          end: node.end,
          quoteStyle: '`',
          sourceText: '',
          sourceDigest: originalSliceHash,
          contextKey,
          contextDigest: sha256Hex(contextKey),
          slotCount: norm.slotCount,
          slotExpressions: [],
          originalSliceHash,
          status: 'review',
          ...(norm.reason ? { reason: norm.reason } : {}),
        });
        return;
      }
      sourceText = norm.sourceText;
      slotCount = norm.slotCount;
      slotExpressions = norm.slotExpressions;
      kind = 'template-literal';
      quoteStyle = '`';
    } else {
      return;
    }

    const classification = options.classifyText(sourceText);
    seenSpans.add(spanKey);

    candidates.push({
      filePath: options.filePath,
      logicalTarget: options.logicalTarget,
      surface,
      kind,
      astRole,
      start: node.start,
      end: node.end,
      quoteStyle,
      sourceText,
      sourceDigest: sha256Hex(sourceText),
      contextKey,
      contextDigest: sha256Hex(contextKey),
      slotCount,
      slotExpressions,
      originalSliceHash,
      status: classification.status,
      ...(classification.reason ? { reason: classification.reason } : {}),
    });
  }

  return { recordExpression, candidates };
}
