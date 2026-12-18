import type {
  ExtractedCandidate,
  PatchPlan,
  Surface,
  SurfaceStats,
} from '../core/contracts/index.js';

const ORDERED_SURFACES: readonly Surface[] = [
  'menu',
  'commands',
  'settings',
  'wizard',
  'inspector',
  'toolbar',
  'canvas-ui',
  'context-menu',
  'dialogs',
  'ai-ui',
  'sign-in',
  'common',
  'other',
];

export function computeSurfaceStats(
  candidates: readonly ExtractedCandidate[],
  plan?: PatchPlan,
): readonly SurfaceStats[] {
  const editedSpans = new Set<string>();
  if (plan) {
    for (const fp of plan.filePlans) {
      for (const e of fp.edits) {
        editedSpans.add(`${fp.filePath}:${e.start}:${e.end}`);
      }
    }
  }

  const bySurface = new Map<Surface, ExtractedCandidate[]>();
  for (const s of ORDERED_SURFACES) bySurface.set(s, []);
  for (const c of candidates) {
    bySurface.get(c.surface)?.push(c);
  }

  const stats: SurfaceStats[] = [];
  for (const surface of ORDERED_SURFACES) {
    const list = bySurface.get(surface) ?? [];
    if (list.length === 0) continue;

    const uniqueEligibleDigests = new Set<string>();
    let eligible = 0;
    let translatedCount = 0;
    let review = 0;
    let protectedCount = 0;
    let unsupported = 0;

    for (const c of list) {
      if (c.status === 'eligible') {
        eligible++;
        uniqueEligibleDigests.add(`${c.sourceDigest}:${c.astRole}`);
        if (plan && editedSpans.has(`${c.filePath}:${c.start}:${c.end}`)) {
          translatedCount++;
        }
      } else if (c.status === 'review') {
        review++;
      } else if (c.status === 'protected') {
        protectedCount++;
      } else {
        unsupported++;
      }
    }

    stats.push({
      surface,
      totalLocations: list.length,
      uniqueSemantics: uniqueEligibleDigests.size,
      eligible,
      translated: plan ? translatedCount : null,
      review,
      protected: protectedCount,
      unsupported,
    });
  }

  return stats;
}

export function formatSurfaceTable(stats: readonly SurfaceStats[]): string {
  const hasPlan = stats.some((row) => row.translated !== null);
  const lines = [
    '界面领域        | 可见位置 | 唯一可译语义 | 可译 | 已译 | 待审核 | 受保护',
    '----------------|----------|--------------|------|------|--------|-------',
  ];
  let sumLoc = 0;
  let sumUniq = 0;
  let sumElig = 0;
  let sumTrans = 0;
  let sumRev = 0;
  let sumProt = 0;

  for (const row of stats) {
    sumLoc += row.totalLocations;
    sumUniq += row.uniqueSemantics;
    sumElig += row.eligible;
    if (row.translated !== null) sumTrans += row.translated;
    sumRev += row.review;
    sumProt += row.protected;
    const transCol = row.translated === null ? '   —' : String(row.translated).padStart(4);
    lines.push(
      `${row.surface.padEnd(15)} | ${String(row.totalLocations).padStart(8)} | ${String(row.uniqueSemantics).padStart(12)} | ${String(row.eligible).padStart(4)} | ${transCol} | ${String(row.review).padStart(6)} | ${String(row.protected).padStart(6)}`,
    );
  }
  lines.push('----------------|----------|--------------|------|------|--------|-------');
  const sumTransCol = hasPlan ? String(sumTrans).padStart(4) : '   —';
  lines.push(
    `${'合计'.padEnd(13)} | ${String(sumLoc).padStart(8)} | ${String(sumUniq).padStart(12)} | ${String(sumElig).padStart(4)} | ${sumTransCol} | ${String(sumRev).padStart(6)} | ${String(sumProt).padStart(6)}`,
  );
  return lines.join('\n');
}
