import type {
  AppIdentity,
  CatalogIndex,
  VersionProfile,
} from '../contracts/index.js';
import { validateProfileRulesAgainstCatalog } from '../catalog/index.js';

export interface CompatibilityResult {
  readonly compatible: boolean;
  readonly reasons: readonly string[];
}

export function checkProfileCompatibility(
  identity: AppIdentity,
  profile: VersionProfile,
): CompatibilityResult {
  const reasons: string[] = [];

  if (identity.bundleId !== profile.target.bundleId) {
    reasons.push(`Bundle ID mismatch: expected "${profile.target.bundleId}", got "${identity.bundleId}"`);
  }
  if (identity.version !== profile.target.version) {
    reasons.push(`Version mismatch: expected "${profile.target.version}", got "${identity.version}"`);
  }
  if (profile.target.build !== undefined && identity.build !== profile.target.build) {
    reasons.push(`Build mismatch: expected "${profile.target.build}", got "${identity.build}"`);
  }
  if (identity.os !== profile.target.os) {
    reasons.push(`OS mismatch: expected "${profile.target.os}", got "${identity.os}"`);
  }
  if (identity.arch !== profile.target.arch) {
    reasons.push(`Arch mismatch: expected "${profile.target.arch}", got "${identity.arch}"`);
  }
  if (identity.os === 'darwin' && identity.plistIntegrityHash === undefined) {
    reasons.push('Missing Info.plist ElectronAsarIntegrity hash on macOS target');
  } else if (
    identity.plistIntegrityHash !== undefined &&
    identity.plistIntegrityHash !== identity.headerSha256
  ) {
    reasons.push(
      `Info.plist ElectronAsarIntegrity hash (${identity.plistIntegrityHash}) does not match actual ASAR header (${identity.headerSha256})`,
    );
  }
  if (profile.target.asarSha256 && identity.asarSha256 !== profile.target.asarSha256) {
    reasons.push(`ASAR SHA-256 mismatch: expected "${profile.target.asarSha256}", got "${identity.asarSha256}"`);
  }
  if (profile.target.headerSha256 && identity.headerSha256 !== profile.target.headerSha256) {
    reasons.push(`ASAR header SHA-256 mismatch: expected "${profile.target.headerSha256}", got "${identity.headerSha256}"`);
  }

  return { compatible: reasons.length === 0, reasons };
}

export function validateGlossaryProtectedTerms(
  catalog: CatalogIndex,
  protectedTerms: readonly string[],
): readonly string[] {
  const warnings: string[] = [];
  const protectedLower = new Set(protectedTerms.map((t) => t.toLowerCase()));

  for (const [id, msg] of catalog.messages.entries()) {
    if (msg.status !== 'approved') continue;
    if (msg.text.trim().length === 0) {
      warnings.push(`Approved message "${id}" has empty text`);
    }
    if (protectedLower.has('elyx') && /艾利克斯|伊利克斯/.test(msg.text)) {
      warnings.push(`Message "${id}" transliterates protected brand term "Elyx"`);
    }
  }
  return warnings;
}

export function validateAllContracts(
  identity: AppIdentity,
  profile: VersionProfile,
  catalog: CatalogIndex,
  protectedTerms: readonly string[],
): { readonly ok: boolean; readonly errors: readonly string[]; readonly warnings: readonly string[] } {
  const compat = checkProfileCompatibility(identity, profile);
  const ruleErrors = validateProfileRulesAgainstCatalog(profile, catalog);
  const warnings = validateGlossaryProtectedTerms(catalog, protectedTerms);
  const errors = [...compat.reasons, ...ruleErrors];
  return { ok: errors.length === 0, errors, warnings };
}
