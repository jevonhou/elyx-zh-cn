import type {
  CatalogIndex,
  ExtractedCandidate,
  FileEditPlan,
  PatchPlan,
  QuoteStyle,
  TextEdit,
  VersionProfile,
} from '../contracts/index.js';
import { extractPlaceholderSlots } from '../catalog/index.js';
import { matchCandidatesToProfile } from '../matching/index.js';

function escapeForSingleQuote(text: string): string {
  return text
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function escapeForDoubleQuote(text: string): string {
  return text
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function escapeForTemplateQuasi(text: string): string {
  return text
    .replaceAll('\\', '\\\\')
    .replaceAll('`', '\\`')
    .replaceAll('${', '\\${')
    .replaceAll('\r', '\\r');
}

function escapeForHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function formatReplacementLiteral(
  translatedText: string,
  quoteStyle: QuoteStyle,
  slotExpressions: readonly string[],
): string {
  const actualSlots = extractPlaceholderSlots(translatedText);
  const expectedOrder = Array.from({ length: slotExpressions.length }, (_, idx) => idx);
  if (
    actualSlots.length !== expectedOrder.length ||
    actualSlots.some((slot, idx) => slot !== expectedOrder[idx])
  ) {
    throw new Error(
      `Placeholder sequence mismatch in "${translatedText}": expected [${expectedOrder.join(',')}], got [${actualSlots.join(',')}]`,
    );
  }

  if (quoteStyle === 'html') {
    if (slotExpressions.length > 0) {
      throw new Error('HTML title edits cannot contain template slot expressions');
    }
    return escapeForHtmlText(translatedText);
  }

  if (slotExpressions.length > 0) {
    if (quoteStyle !== '`') {
      throw new Error(`Template replacement requires backtick quoteStyle, got "${quoteStyle}"`);
    }
    let result = '';
    let cursor = 0;
    for (let i = 0; i < slotExpressions.length; i++) {
      const token = `{${i}}`;
      const pos = translatedText.indexOf(token, cursor);
      if (pos === -1) {
        throw new Error(`Missing ordered slot placeholder ${token} in "${translatedText}"`);
      }
      result += escapeForTemplateQuasi(translatedText.slice(cursor, pos));
      result += `\${${slotExpressions[i]}}`;
      cursor = pos + token.length;
    }
    result += escapeForTemplateQuasi(translatedText.slice(cursor));
    return `\`${result}\``;
  }

  switch (quoteStyle) {
    case "'":
      return `'${escapeForSingleQuote(translatedText)}'`;
    case '"':
      return `"${escapeForDoubleQuote(translatedText)}"`;
    case '`':
      return `\`${escapeForTemplateQuasi(translatedText)}\``;
  }
}

export interface PatchPlanOutcome {
  readonly ok: boolean;
  readonly plan?: PatchPlan;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export function buildPatchPlanResult(
  candidates: readonly ExtractedCandidate[],
  profile: VersionProfile,
  catalog: CatalogIndex,
  options: { readonly strictExpectedMatches?: boolean } = {},
): PatchPlanOutcome {
  const { matched, unmatchedRules, warnings } = matchCandidatesToProfile(candidates, profile, catalog);
  const strictExpected = options.strictExpectedMatches ?? true;
  const errors: string[] = [];

  if (strictExpected) {
    for (const rule of unmatchedRules) {
      errors.push(
        `Rule "${rule.messageId}" matched 0 eligible candidates (expected ${rule.expectedMatches ?? '>=1'})`,
      );
    }
    for (const item of matched) {
      if (
        item.rule.expectedMatches !== undefined &&
        item.candidates.length !== item.rule.expectedMatches
      ) {
        errors.push(
          `Rule "${item.rule.messageId}" expected ${item.rule.expectedMatches} matches, got ${item.candidates.length}`,
        );
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  const byFile = new Map<string, { logicalTarget: string; edits: TextEdit[] }>();
  const claimedSpans = new Set<string>();

  for (const item of matched) {
    const msg = catalog.messages.get(item.rule.messageId);
    if (!msg || msg.status !== 'approved') continue;

    for (const candidate of item.candidates) {
      const spanKey = `${candidate.filePath}:${candidate.start}:${candidate.end}`;
      if (claimedSpans.has(spanKey)) {
        errors.push(
          `Conflicting rules claim the same source span ${spanKey} (including "${item.rule.messageId}")`,
        );
        continue;
      }
      claimedSpans.add(spanKey);

      const replacement = formatReplacementLiteral(
        msg.text,
        candidate.quoteStyle,
        candidate.slotExpressions,
      );

      let entry = byFile.get(candidate.filePath);
      if (!entry) {
        entry = { logicalTarget: candidate.logicalTarget, edits: [] };
        byFile.set(candidate.filePath, entry);
      }
      entry.edits.push({
        start: candidate.start,
        end: candidate.end,
        replacement,
        messageId: item.rule.messageId,
        quoteStyle: candidate.quoteStyle,
        expectedOriginalSliceHash: candidate.originalSliceHash,
      });
    }
  }

  const filePlans: FileEditPlan[] = [];
  let totalEdits = 0;

  for (const [filePath, entry] of [...byFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = [...entry.edits].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]!;
      const curr = sorted[i]!;
      if (curr.start < prev.end) {
        errors.push(
          `Overlapping edit spans in ${filePath}: [${prev.start},${prev.end}] (${prev.messageId}) vs [${curr.start},${curr.end}] (${curr.messageId})`,
        );
      }
    }
    totalEdits += sorted.length;
    filePlans.push({
      filePath,
      logicalTarget: entry.logicalTarget,
      edits: sorted,
    });
  }

  if (totalEdits === 0) {
    errors.push('Patch plan produced 0 edits; refusing empty localization apply');
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  return {
    ok: true,
    plan: {
      profileId: profile.profileId,
      locale: catalog.locale,
      filePlans,
      matchedRules: matched.length,
      totalEdits,
      warnings,
    },
    errors: [],
    warnings,
  };
}

export function buildPatchPlan(
  candidates: readonly ExtractedCandidate[],
  profile: VersionProfile,
  catalog: CatalogIndex,
  options: { readonly strictExpectedMatches?: boolean } = {},
): PatchPlan {
  const result = buildPatchPlanResult(candidates, profile, catalog, options);
  if (!result.ok || !result.plan) {
    throw new Error(result.errors.join('; '));
  }
  return result.plan;
}
