import type { CandidateStatus } from '../../core/contracts/index.js';
import type { TextClassifier } from '../../analysis/candidateBuilder.js';

// Pure syntax/unit technical tokens that are never brand/business glossary terms
const TECHNICAL_UNITS_AND_SYSTEM = new Set([
  'macOS',
  'Windows',
  'Linux',
  'RGB',
  'RGBA',
  'HEX',
  'HSL',
  'HSLA',
  'OKLCH',
  'PX',
  'REM',
  'EM',
  'URL',
  'ID',
  'OK',
]);

const EXCLUDED_FILE_PATTERNS: readonly RegExp[] = [
  /^node_modules\//,
  /\.test\.[cm]?[jt]sx?$/,
  /\.test-d\.ts$/,
  /\.typecheck\.ts$/,
  /\.d\.ts$/,
  /^out\/preload\//,
  /MermaidDiagramSvg-/,
  /jsx-runtime-/,
  /^resources\//,
  /^workflows\//,
  /^agents\//,
];

export function isExcludedArchivePath(relPath: string): boolean {
  return EXCLUDED_FILE_PATTERNS.some((re) => re.test(relPath));
}

export interface TextClassification {
  readonly status: CandidateStatus;
  readonly reason?: string;
}

export function createTextClassifier(protectedGlossaryTerms: readonly string[]): TextClassifier {
  const protectedSet = new Set<string>([...TECHNICAL_UNITS_AND_SYSTEM, ...protectedGlossaryTerms]);

  return function classifyUiText(text: string): TextClassification {
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return { status: 'protected', reason: 'empty-text' };
    }
    const withoutSlots = trimmed.replace(/\{\d+\}|\$\{[^}]+\}/g, '').trim();
    if (withoutSlots.length === 0 || !/[A-Za-z]/.test(withoutSlots)) {
      return { status: 'protected', reason: 'no-latin-letters' };
    }
    if (withoutSlots.length === 1) {
      return { status: 'protected', reason: 'single-character' };
    }
    if (protectedSet.has(trimmed)) {
      return { status: 'protected', reason: 'protected-brand-or-tech-term' };
    }
    if (/^(https?:|mailto:|elyx:|file:|\/|\.\.?\/|--[a-z0-9-]+|#[0-9a-fA-F]{3,8}$)/.test(trimmed)) {
      return { status: 'protected', reason: 'url-path-or-css-token' };
    }
    if (/^[a-z0-9_.-]+\.(ts|tsx|js|jsx|mjs|cjs|json|css|html|svg|png|woff2?|otf|ttf|elyx|md)$/i.test(trimmed)) {
      return { status: 'protected', reason: 'filename' };
    }
    if (/^(?:CmdOrCtrl|CommandOrControl|Cmd|Command|Ctrl|Control|Alt|Option|Shift|Super|Meta)(?:\+[A-Za-z0-9\[\]\\;',./`\-]+)+$/.test(trimmed)) {
      return { status: 'protected', reason: 'keyboard-accelerator' };
    }
    if (!trimmed.includes(' ')) {
      if (/^_[a-zA-Z0-9]+_[a-z0-9]+_\d+$/.test(withoutSlots) || /^_[a-zA-Z0-9_]+$/.test(withoutSlots)) {
        return { status: 'protected', reason: 'css-module-or-private-identifier' };
      }
      if (/^[a-z][a-z0-9]*([A-Z][a-z0-9]+)+$/.test(withoutSlots)) {
        return { status: 'protected', reason: 'camelCase-identifier' };
      }
      if (/^[a-z0-9]+(_[a-z0-9]+)+$/.test(withoutSlots)) {
        return { status: 'protected', reason: 'snake_case-identifier' };
      }
      if (/^[A-Z0-9]+(_[A-Z0-9]+)+$/.test(withoutSlots)) {
        return { status: 'protected', reason: 'constant-identifier' };
      }
      if (/^[a-z0-9]+(-[a-z0-9]+)+$/.test(withoutSlots)) {
        return { status: 'protected', reason: 'kebab-case-identifier' };
      }
      if (/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/i.test(withoutSlots)) {
        return { status: 'protected', reason: 'dotted-identifier' };
      }
      if (/^[a-z0-9]+:[a-z0-9._-]+$/i.test(withoutSlots)) {
        return { status: 'protected', reason: 'namespaced-key' };
      }
      if (/^[a-z]+$/.test(withoutSlots)) {
        return { status: 'review', reason: 'lowercase-single-word' };
      }
    }

    return { status: 'eligible' };
  };
}
