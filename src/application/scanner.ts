import type {
  AppIdentity,
  ExtractedCandidate,
  ExtractionReport,
  PatchPlan,
} from '../core/contracts/index.js';
import { applyTextEdits, verifyPatchedCodeSyntax } from '../analysis/edits.js';
import { discoverElyxTargets } from '../adapters/elyx/discovery.js';
import { createTextClassifier } from '../adapters/elyx/exclusions.js';
import { analyzeMainModule } from '../adapters/elyx/mainAnalyzer.js';
import { analyzeRendererHtml, analyzeRendererModule } from '../adapters/elyx/rendererAnalyzer.js';
import { AsarArchiveReader } from '../archive/asar.js';
import { computeSurfaceStats } from '../reporting/index.js';
import { loadProtectedGlossaryTerms } from './loader.js';

export function extractFromIdentity(identity: AppIdentity, repoRoot: string): ExtractionReport {
  const protectedTerms = loadProtectedGlossaryTerms(repoRoot);
  const classifyText = createTextClassifier(protectedTerms);
  const reader = new AsarArchiveReader(identity.asarPath);
  const disc = discoverElyxTargets(reader);
  const candidates: ExtractedCandidate[] = [];

  const plannedFiles =
    disc.htmlEntries.length + disc.rendererChunks.length + disc.mainModules.length;
  let scannedFiles = 0;

  for (const html of disc.htmlEntries) {
    const content = reader.readFileUtf8(html.filePath);
    candidates.push(...analyzeRendererHtml(html.filePath, html.logicalTarget, content, classifyText));
    scannedFiles++;
  }
  for (const chunk of disc.rendererChunks) {
    const content = reader.readFileUtf8(chunk.filePath);
    candidates.push(...analyzeRendererModule(chunk.filePath, chunk.logicalTarget, content, classifyText));
    scannedFiles++;
  }
  for (const mod of disc.mainModules) {
    const content = reader.readFileUtf8(mod.filePath);
    candidates.push(
      ...analyzeMainModule(mod.filePath, mod.logicalTarget, content, mod.kind === 'main-ts', classifyText),
    );
    scannedFiles++;
  }

  return {
    generatedAt: new Date().toISOString(),
    identity,
    scannedFiles,
    plannedFiles,
    surfaceStats: computeSurfaceStats(candidates),
    candidates,
  };
}

export function buildVerifiedOverrides(
  reader: AsarArchiveReader,
  plan: PatchPlan,
): Map<string, Buffer> {
  const overrides = new Map<string, Buffer>();
  for (const filePlan of plan.filePlans) {
    const original = reader.readFileUtf8(filePlan.filePath);
    const patched = applyTextEdits(original, filePlan.edits);
    if (!filePlan.filePath.endsWith('.html')) {
      verifyPatchedCodeSyntax(original, patched, filePlan.filePath.endsWith('.ts'));
    }
    overrides.set(filePlan.filePath, Buffer.from(patched, 'utf8'));
  }
  return overrides;
}
