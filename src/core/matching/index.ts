import type {
  CatalogIndex,
  DiffReport,
  ExtractedCandidate,
  ProfileRule,
  VersionProfile,
} from '../contracts/index.js';

export interface RuleMatchResult {
  readonly rule: ProfileRule;
  readonly candidates: readonly ExtractedCandidate[];
}

export interface MatchSummary {
  readonly matched: readonly RuleMatchResult[];
  readonly unmatchedRules: readonly ProfileRule[];
  readonly warnings: readonly string[];
}

function candidateMatchesRule(candidate: ExtractedCandidate, rule: ProfileRule): boolean {
  if (candidate.status !== 'eligible') return false;
  if (candidate.sourceDigest !== rule.sourceDigest) return false;
  if (candidate.surface !== rule.surface) return false;
  if (candidate.astRole !== rule.astRole) return false;
  if (rule.logicalTarget !== undefined && candidate.logicalTarget !== rule.logicalTarget) {
    return false;
  }
  if (rule.contextDigest !== undefined && candidate.contextDigest !== rule.contextDigest) {
    return false;
  }
  const expectedSlots = rule.slotCount ?? 0;
  if (candidate.slotCount !== expectedSlots) return false;
  return true;
}

export function matchCandidatesToProfile(
  candidates: readonly ExtractedCandidate[],
  profile: VersionProfile,
  catalog: CatalogIndex,
): MatchSummary {
  const matched: RuleMatchResult[] = [];
  const unmatchedRules: ProfileRule[] = [];
  const warnings: string[] = [];

  for (const rule of profile.rules) {
    const msg = catalog.messages.get(rule.messageId);
    if (!msg || msg.status !== 'approved') {
      continue;
    }

    const hits = candidates.filter((c) => candidateMatchesRule(c, rule));
    if (hits.length === 0) {
      unmatchedRules.push(rule);
      warnings.push(`Rule "${rule.messageId}" matched 0 eligible candidates`);
      continue;
    }

    if (rule.expectedMatches !== undefined && hits.length !== rule.expectedMatches) {
      warnings.push(
        `Rule "${rule.messageId}" expected ${rule.expectedMatches} matches but found ${hits.length}`,
      );
    }

    matched.push({ rule, candidates: hits });
  }

  return { matched, unmatchedRules, warnings };
}

export function diffExtractionSnapshots(
  fromBuild: string,
  toBuild: string,
  fromProfile: VersionProfile,
  toCandidates: readonly ExtractedCandidate[],
): DiffReport {
  const eligibleTo = toCandidates.filter((c) => c.status === 'eligible');
  const reusable: string[] = [];
  const removed: string[] = [];
  const changed: { readonly messageId: string; readonly reason: string }[] = [];
  const claimedIndices = new Set<number>();
  const unmatchedRules: ProfileRule[] = [];

  // Pass 1: Claim all exact rule matches first so owned candidates cannot be misattributed
  for (const rule of fromProfile.rules) {
    const exactIndices: number[] = [];
    for (let i = 0; i < eligibleTo.length; i++) {
      if (candidateMatchesRule(eligibleTo[i]!, rule)) {
        exactIndices.push(i);
      }
    }
    if (exactIndices.length > 0) {
      for (const idx of exactIndices) claimedIndices.add(idx);
      if (rule.expectedMatches !== undefined && exactIndices.length !== rule.expectedMatches) {
        changed.push({
          messageId: rule.messageId,
          reason: `match count changed from ${rule.expectedMatches} to ${exactIndices.length}`,
        });
      } else {
        reusable.push(rule.messageId);
      }
    } else {
      unmatchedRules.push(rule);
    }
  }

  // Pass 2: Evaluate unmatched rules ONLY against unclaimed candidates
  const digestToUnclaimed = new Map<string, number[]>();
  for (let i = 0; i < eligibleTo.length; i++) {
    if (claimedIndices.has(i)) continue;
    const digest = eligibleTo[i]!.sourceDigest;
    const list = digestToUnclaimed.get(digest) ?? [];
    list.push(i);
    digestToUnclaimed.set(digest, list);
  }

  const migratedClaims = new Set<number>();
  for (const rule of unmatchedRules) {
    const remaining = (digestToUnclaimed.get(rule.sourceDigest) ?? []).filter(
      (idx) => !migratedClaims.has(idx),
    );
    if (remaining.length > 0) {
      for (const idx of remaining) {
        migratedClaims.add(idx);
        claimedIndices.add(idx);
      }
      changed.push({
        messageId: rule.messageId,
        reason: 'source text found in unclaimed candidates with moved surface/context/astRole',
      });
    } else {
      removed.push(rule.messageId);
    }
  }

  const added = eligibleTo.filter((_, idx) => !claimedIndices.has(idx));
  return { fromBuild, toBuild, reusable, added, removed, changed };
}
