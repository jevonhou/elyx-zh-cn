import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020Module from 'ajv/dist/2020.js';
import type {
  CatalogIndex,
  LocaleDocument,
  VersionProfile,
} from '../core/contracts/index.js';
import { buildCatalogIndex } from '../core/catalog/index.js';

export function resolveRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Works both from dist/src/application and src/application
  let curr = here;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(curr, 'package.json')) && fs.existsSync(path.join(curr, 'schemas'))) {
      return curr;
    }
    curr = path.dirname(curr);
  }
  return process.cwd();
}

function createValidator(): {
  validateLocale: (data: unknown, filePath: string) => LocaleDocument;
  validateProfile: (data: unknown, filePath: string) => VersionProfile;
} {
  const root = resolveRepoRoot();
  const AjvCtor =
    (Ajv2020Module as unknown as { default?: typeof Ajv2020Module.default }).default ??
    (Ajv2020Module as unknown as typeof Ajv2020Module.default);
  const ajv = new AjvCtor({ allErrors: true });
  const localeSchema = JSON.parse(
    fs.readFileSync(path.join(root, 'schemas', 'locale.schema.json'), 'utf8'),
  ) as Record<string, unknown>;
  const profileSchema = JSON.parse(
    fs.readFileSync(path.join(root, 'schemas', 'profile.schema.json'), 'utf8'),
  ) as Record<string, unknown>;

  const checkLocale = ajv.compile(localeSchema);
  const checkProfile = ajv.compile(profileSchema);

  return {
    validateLocale(data: unknown, filePath: string): LocaleDocument {
      if (!checkLocale(data)) {
        throw new Error(`Invalid locale schema in ${filePath}: ${ajv.errorsText(checkLocale.errors)}`);
      }
      return data as LocaleDocument;
    },
    validateProfile(data: unknown, filePath: string): VersionProfile {
      if (!checkProfile(data)) {
        throw new Error(`Invalid profile schema in ${filePath}: ${ajv.errorsText(checkProfile.errors)}`);
      }
      return data as VersionProfile;
    },
  };
}

export function loadLocaleCatalog(locale: string, repoRoot = resolveRepoRoot()): CatalogIndex {
  const { validateLocale } = createValidator();
  const localeDir = path.join(repoRoot, 'locales', locale);
  if (!fs.existsSync(localeDir)) {
    throw new Error(`Locale directory not found: ${localeDir}`);
  }
  const files = fs
    .readdirSync(localeDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  if (files.length === 0) {
    throw new Error(`No locale JSON files found in: ${localeDir}`);
  }
  const docs: LocaleDocument[] = files.map((file) => {
    const full = path.join(localeDir, file);
    const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as unknown;
    return validateLocale(parsed, full);
  });
  return buildCatalogIndex(locale, docs);
}

export function loadVersionProfile(profilePathOrId: string, repoRoot = resolveRepoRoot()): VersionProfile {
  const { validateProfile } = createValidator();
  const candidatePath = fs.existsSync(profilePathOrId)
    ? profilePathOrId
    : path.join(repoRoot, 'profiles', `${profilePathOrId}.json`);
  if (!fs.existsSync(candidatePath)) {
    throw new Error(`Version profile not found: ${candidatePath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(candidatePath, 'utf8')) as unknown;
  return validateProfile(parsed, candidatePath);
}

export function loadProtectedGlossaryTerms(repoRoot = resolveRepoRoot()): readonly string[] {
  const full = path.join(repoRoot, 'glossary', 'protected.json');
  if (!fs.existsSync(full)) return [];
  const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as { preserveVerbatim?: string[] };
  return parsed.preserveVerbatim ?? [];
}
