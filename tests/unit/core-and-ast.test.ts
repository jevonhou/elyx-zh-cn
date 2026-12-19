import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeMainModule } from '../../src/adapters/elyx/mainAnalyzer.js';
import { analyzeRendererHtml, analyzeRendererModule } from '../../src/adapters/elyx/rendererAnalyzer.js';
import {
  extractAstRelativeImportSpecifiers,
  resolveHtmlAssetPath,
  stripBuildHash,
} from '../../src/adapters/elyx/discovery.js';
import { createTextClassifier } from '../../src/adapters/elyx/exclusions.js';
import { applyTextEdits, verifyPatchedCodeSyntax } from '../../src/analysis/edits.js';
import { sha256Hex } from '../../src/analysis/fingerprint.js';
import { buildCatalogIndex, validateProfileRulesAgainstCatalog } from '../../src/core/catalog/index.js';
import { diffExtractionSnapshots } from '../../src/core/matching/index.js';
import { buildPatchPlan, buildPatchPlanResult, formatReplacementLiteral } from '../../src/core/planning/index.js';
import { checkProfileCompatibility } from '../../src/core/validation/index.js';
import type { AppIdentity, LocaleDocument, VersionProfile } from '../../src/core/contracts/index.js';
import {
  loadLocaleCatalog,
  loadProtectedGlossaryTerms,
  loadVersionProfile,
} from '../../src/application/loader.js';

const protectedTerms = loadProtectedGlossaryTerms();
const classifyText = createTextClassifier(protectedTerms);

test('protected glossary is single source of truth for classifier (including Agents)', () => {
  for (const term of protectedTerms) {
    const res = classifyText(term);
    assert.equal(res.status, 'protected', `Protected glossary term "${term}" must not be eligible`);
  }
});

test('stripBuildHash strips 8-char Vite/Rolldown hashes without corrupting normal hyphenated names', () => {
  assert.equal(stripBuildHash('out/renderer/assets/shell-Cl3vCnzW.js'), 'shell');
  assert.equal(stripBuildHash('out/sign-in/assets/sign-in-Uzu34cFR.js'), 'sign-in');
  assert.equal(stripBuildHash('out/renderer/assets/AppActiveProvider-AHzb5B-t.js'), 'AppActiveProvider');
  assert.equal(stripBuildHash('out/renderer/assets/panel-settings.js'), 'panel-settings');
  assert.equal(stripBuildHash('out/renderer/assets/menu-dropdown.js'), 'menu-dropdown');
  assert.equal(stripBuildHash('out/renderer/assets/menu-commands.js'), 'menu-commands');
});

test('AST ESM import discovery handles minified imports/exports and ignores comments', () => {
  const code = `
    // import "./commented.js";
    /* export { x } from "./block-comment.js"; */
    import{f}from"./next.js";
    export{g}from"./other.js";
    export*from"../shared.js";
    const load = () => import("./lazy.js");
  `;
  const specs = extractAstRelativeImportSpecifiers(code);
  assert.deepEqual([...specs].sort(), ['../shared.js', './lazy.js', './next.js', './other.js']);
  assert.equal(resolveHtmlAssetPath('out/renderer/shell.html', 'assets/main.js'), 'out/renderer/assets/main.js');
  assert.equal(resolveHtmlAssetPath('out/renderer/shell.html', './assets/main.js?v=1'), 'out/renderer/assets/main.js');
  assert.equal(resolveHtmlAssetPath('out/renderer/shell.html', 'https://cdn.example.com/a.js'), null);
});

test('mainAnalyzer extracts menu/command/dialog strings while protecting ids, accelerators, and brand names', () => {
  const sampleTs = `
    export const menu = [
      { id: 'file-menu', role: 'fileMenu', label: 'File', accelerator: 'CmdOrCtrl+F' },
      { label: isOpen ? 'Hide Layer' : 'Show Layer', commandId: 'layer.toggle' }
    ];
    export function ask(workspaceTitle: string) {
      return dialog.showMessageBox({
        title: 'Elyx',
        message: \`Switch workspace to “\${workspaceTitle}” now?\`,
        buttons: ['Confirm', 'Cancel'],
        defaultId: 0,
        cancelId: 1
      });
    }
  `;

  const cands = analyzeMainModule(
    'src/main/application-menu/ApplicationMenuTemplate.ts',
    'main/application-menu/ApplicationMenuTemplate.ts',
    sampleTs,
    true,
    classifyText,
  );
  const eligibleTexts = cands.filter((c) => c.status === 'eligible').map((c) => c.sourceText);
  assert.ok(eligibleTexts.includes('File'));
  assert.ok(eligibleTexts.includes('Hide Layer'));
  assert.ok(eligibleTexts.includes('Show Layer'));
  assert.ok(eligibleTexts.includes('Switch workspace to “{0}” now?'));
  assert.ok(eligibleTexts.includes('Confirm'));
  assert.ok(eligibleTexts.includes('Cancel'));
  assert.ok(!eligibleTexts.includes('Elyx'));
  assert.ok(!eligibleTexts.includes('file-menu'));
  assert.ok(!eligibleTexts.includes('CmdOrCtrl+F'));
});

test('rendererAnalyzer ignores JSX key arg, business {id,label} objects, protected <code> subtrees, CSS modules, and mathjs', () => {
  const sampleJs = `
    const userLayer = { name: "Fill" };
    const savedLayer = { id: "layer-A", label: "Fill" };
    const css = { title: "_title_1ert4_60" };
    const mathDoc = { label: "Logarithm", syntax: ["log(x)"], examples: ["log(10)"] };
    const menuItems = [{ id: "light", label: "Light", icon: "sun" }];
    export function Panel(Z) {
      return (0, Z.jsxs)(\`div\`, {
        className: css.title,
        children: [
          (0, Z.jsx)(\`button\`, { title: \`Appearance\`, children: \`Save\` }, \`Save\`),
          (0, Z.jsx)(\`span\`, { children: userLayer.name }),
          (0, Z.jsx)(\`code\`, { children: (0, Z.jsx)(\`span\`, { children: \`Export Frame\` }) }),
          (0, Z.jsx)(Select, { options: [{ value: "dark", label: "Dark" }] })
        ]
      });
    }
  `;

  const cands = analyzeRendererModule(
    'out/renderer/assets/shell-Ab12Cd34.js',
    'renderer/shell',
    sampleJs,
    classifyText,
  );
  const elig = cands.filter((c) => c.status === 'eligible');
  const texts = elig.map((c) => c.sourceText);

  assert.ok(texts.includes('Light'));
  assert.ok(texts.includes('Dark'));
  assert.ok(texts.includes('Appearance'));
  // `Save` must appear ONLY once (children), NEVER twice (JSX key arg[2] must be ignored!)
  assert.equal(elig.filter((c) => c.sourceText === 'Save').length, 1);
  // Business object {id,label}, nested <code><span>, CSS module hash, mathjs, and user vars must be untouched
  assert.ok(!texts.includes('Fill'));
  assert.ok(!texts.includes('Export Frame'));
  assert.ok(!texts.includes('_title_1ert4_60'));
  assert.ok(!texts.includes('Logarithm'));
});

test('AST span replacement preserves syntax, Unicode offsets, escaping, and template slot expressions', () => {
  const sampleTs = `export const msg = (n: string) => ({ message: \`Switch to “\${n}” workspace?\`, buttons: ['Cancel'] });`;
  const cands = analyzeMainModule(
    'src/main/dialogs/SyntheticDialog.ts',
    'main/dialogs/SyntheticDialog.ts',
    sampleTs,
    true,
    classifyText,
  );
  const doc: LocaleDocument = {
    schemaVersion: 1,
    locale: 'zh-CN',
    domain: 'dialogs',
    messages: {
      'dialogs.syntheticSwitch': { text: '切换到“{0}”工作区？', slots: [0], status: 'approved' },
      'dialogs.syntheticCancel': { text: '取消', status: 'approved' },
    },
  };
  const catalog = buildCatalogIndex('zh-CN', [doc]);
  const profile: VersionProfile = {
    schemaVersion: 1,
    profileId: 'test-1.0',
    target: { bundleId: 'design.elyx.app', version: '1.0.1', os: 'darwin', arch: 'arm64' },
    rules: [
      {
        messageId: 'dialogs.syntheticSwitch',
        surface: 'dialogs',
        astRole: 'dialog-message',
        logicalTarget: 'main/dialogs/SyntheticDialog.ts',
        sourceDigest: sha256Hex('Switch to “{0}” workspace?'),
        slotCount: 1,
        expectedMatches: 1,
      },
      {
        messageId: 'dialogs.syntheticCancel',
        surface: 'dialogs',
        astRole: 'dialog-button',
        logicalTarget: 'main/dialogs/SyntheticDialog.ts',
        sourceDigest: sha256Hex('Cancel'),
        expectedMatches: 1,
      },
    ],
  };

  const plan = buildPatchPlan(cands, profile, catalog);
  assert.equal(plan.totalEdits, 2);
  const patched = applyTextEdits(sampleTs, plan.filePlans[0]!.edits);
  assert.equal(
    patched,
    `export const msg = (n: string) => ({ message: \`切换到“\${n}”工作区？\`, buttons: ['取消'] });`,
  );
  verifyPatchedCodeSyntax(sampleTs, patched, true);
});

test('strict buildPatchPlanResult fails on zero-hit rules and duplicate placeholders', () => {
  const catalog = loadLocaleCatalog('zh-CN');
  const profile = loadVersionProfile('macos-arm64-1.0.1');

  const zeroResult = buildPatchPlanResult([], profile, catalog, { strictExpectedMatches: true });
  assert.equal(zeroResult.ok, false);
  assert.equal(zeroResult.errors.length, profile.rules.length);

  // Duplicate placeholder `{0}{0}{1}` must be rejected
  const badDoc: LocaleDocument = {
    schemaVersion: 1,
    locale: 'zh-CN',
    domain: 'dialogs',
    messages: {
      'dialogs.dup': { text: '重复 {0}{0} 和 {1}', slots: [0, 1], status: 'approved' },
    },
  };
  const badCatalog = buildCatalogIndex('zh-CN', [badDoc]);
  const badProfile: VersionProfile = {
    schemaVersion: 1,
    profileId: 'bad',
    target: { bundleId: 'design.elyx.app', version: '1.0.1', os: 'darwin', arch: 'arm64' },
    rules: [
      {
        messageId: 'dialogs.dup',
        surface: 'dialogs',
        astRole: 'dialog-detail',
        sourceDigest: sha256Hex('a {0} b {1}'),
        slotCount: 2,
      },
    ],
  };
  const errs = validateProfileRulesAgainstCatalog(badProfile, badCatalog);
  assert.ok(errs.some((e) => e.includes('must match exact sequence')));
  assert.throws(() => formatReplacementLiteral('重复 {0}{0} 和 {1}', '`', ['a', 'b']));
});

test('checkProfileCompatibility enforces build and Info.plist integrity hash match', () => {
  const profile = loadVersionProfile('macos-arm64-1.0.1');
  const baseIdentity: AppIdentity = {
    bundleId: 'design.elyx.app',
    version: '1.0.1',
    build: '1.0.2',
    os: 'darwin',
    arch: 'arm64',
    appPath: '/Applications/Elyx.app',
    asarPath: '/Applications/Elyx.app/Contents/Resources/app.asar',
    executablePath: '/Applications/Elyx.app/Contents/MacOS/Elyx',
    executableSha256: '1'.repeat(64),
    plistSha256: '2'.repeat(64),
    asarSha256: profile.target.asarSha256!,
    headerSha256: profile.target.headerSha256!,
    plistIntegrityHash: '0'.repeat(64),
  };
  const res = checkProfileCompatibility(baseIdentity, profile);
  assert.equal(res.compatible, false);
  assert.ok(res.reasons.some((r) => r.includes('Build mismatch')));
  assert.ok(res.reasons.some((r) => r.includes('ElectronAsarIntegrity')));

  // Missing plistIntegrityHash on macOS must fail even if profile omits headerSha256
  const { plistIntegrityHash: _omit, ...withoutPlistHash } = baseIdentity;
  const { headerSha256: _omitH, ...targetWithoutHeader } = profile.target;
  const missingRes = checkProfileCompatibility(
    { ...withoutPlistHash, build: '1.0.1' },
    { ...profile, target: targetWithoutHeader },
  );
  assert.equal(missingRes.compatible, false);
  assert.ok(missingRes.reasons.some((r) => r.includes('Missing Info.plist ElectronAsarIntegrity')));
});

test('2-pass diff classifies removed shared-digest rules as removed when owned by exact match', () => {
  const v2Js = `export function App(Z) { return (0, Z.jsx)(\`button\`, { children: \`Cancel\` }); }`;
  const v2Cands = analyzeRendererModule(
    'out/renderer/assets/shell-NewHash99.js',
    'renderer/shell',
    v2Js,
    classifyText,
  );
  const cancelDigest = sha256Hex('Cancel');
  const v1Profile: VersionProfile = {
    schemaVersion: 1,
    profileId: 'test-v1',
    target: { bundleId: 'design.elyx.app', version: '1.0.1', os: 'darwin', arch: 'arm64' },
    rules: [
      {
        messageId: 'common.cancel',
        surface: 'common',
        astRole: 'jsx-child',
        logicalTarget: 'renderer/shell',
        sourceDigest: cancelDigest,
        expectedMatches: 1,
      },
      {
        messageId: 'wizard.cancelRemoved',
        surface: 'wizard',
        astRole: 'jsx-child',
        logicalTarget: 'renderer/projectWizard',
        sourceDigest: cancelDigest,
        expectedMatches: 1,
      },
    ],
  };

  const diff = diffExtractionSnapshots('1.0.1', '1.0.2', v1Profile, v2Cands);
  assert.deepEqual(diff.reusable, ['common.cancel']);
  assert.deepEqual(diff.changed, []);
  assert.deepEqual(diff.removed, ['wizard.cancelRemoved']);
});

test('analyzeRendererHtml extracts only <head><title>, ignoring <svg><title>', () => {
  const html =
    '<!doctype html><html><head><title>Project Setup</title></head><body><svg><title>Icon</title></svg></body></html>';
  const cands = analyzeRendererHtml(
    'out/renderer/project-wizard.html',
    'renderer/project-wizard.html',
    html,
    classifyText,
  );
  assert.equal(cands.length, 1);
  assert.equal(cands[0]!.sourceText, 'Project Setup');
});

test('rendererAnalyzer extracts ui-map, switch-label, ui-option array, default-prop, and React Compiler hoisted bindings safely', () => {
  const sample = `
    var tabs = { projectGraph: \`Project Graph\`, appSettings: \`App Settings\` };
    var modes = [{ label: \`Stack\`, value: 1 }, { label: \`Grid\`, value: 2 }];
    function getTab(k) { switch (k) { case 'tokens': return \`Tokens\`; case 'settings': return \`Settings\`; } }
    function Panel(e) { var n = e.title; var a = n === void 0 ? \`Layout\` : n; return a; }
    function getHeading(x) { return x === 'm' ? \`Workspace Settings\` : \`Project Settings\`; }
    var q9 = \`Search…\`;
    var cmdState = { commandBarPlaceholder: q9 };
    function View(e) {
      let l, u, opt, opts;
      l = \`Model Providers\`;
      u = \`Sign in to use models.\`;
      opt = { label: \`System Default\`, value: 0 };
      opts = [opt];
      return (0, Z.jsx)(Card, { title: getHeading(e), intro: u, label: l, values: opts });
    }
    var badMap = { a: \`ERROR\`, b: \`OK\` };
  `;
  const cands = analyzeRendererModule('out/renderer/assets/shell-Test1234.js', 'renderer/shell', sample, classifyText);
  const pairs = cands.map((c) => `${c.astRole}:${c.sourceText}`);
  assert.ok(pairs.includes('ui-map:value:Project Graph'));
  assert.ok(pairs.includes('ui-map:value:App Settings'));
  assert.ok(pairs.includes('ui-config:label:Stack'));
  assert.ok(pairs.includes('ui-config:label:Grid'));
  assert.ok(pairs.includes('switch-label:Tokens'));
  assert.ok(pairs.includes('switch-label:Settings'));
  assert.ok(pairs.includes('default-prop:Layout'));
  assert.ok(pairs.includes('jsx-prop:title:Workspace Settings'));
  assert.ok(pairs.includes('jsx-prop:title:Project Settings'));
  assert.ok(pairs.includes('jsx-prop:label:Model Providers'));
  assert.ok(pairs.includes('jsx-prop:intro:Sign in to use models.'));
  assert.ok(pairs.includes('ui-config:label:System Default'));
  assert.ok(pairs.includes('ui-config:commandBarPlaceholder:Search…'));
  assert.ok(!pairs.some((p) => p.includes('ERROR')));
});

test('rendererAnalyzer blocks cyclic bindings, destructuring, trailing forbidden keys, exported/shared bindings, PascalCase internals, and bare id/label arrays', () => {
  const sample = `
    export const EXPORTED_TITLE = \`Exported Label\`;
    const SHARED_KEY = \`Active\`;
    function Guarded(state) {
      let cycA, cycB;
      cycA = cycB;
      cycB = cycA;
      let internalKey, displayLbl;
      [internalKey, displayLbl] = [\`InternalSecret\`, \`VisibleLabel\`];
      if (state === SHARED_KEY) { console.log(SHARED_KEY); }
      const nestedBad = { items: [{ label: \`LeakOption\`, value: 1 }], schema: { type: 'object' } };
      return (0, Z.jsxs)(Box, {
        title: EXPORTED_TITLE,
        label: SHARED_KEY,
        placeholder: cycA,
        description: displayLbl,
        options: nestedBad,
      });
    }
    var pascalMap = { a: \`AbortError\`, b: \`MouseEvent\`, c: \`ArrowLeft\` };
    var reactSwitch = function(t) { switch (t) { case 1: return \`Fragment\`; case 2: return \`StrictMode\`; } };
    var bareBusinessArr = [{ id: 'layer-1', label: \`Business Item A\` }, { id: 'layer-2', label: \`Business Item B\` }];
    function DefComp(e) { var x = e.err; var y = x === void 0 ? \`TypeError\` : x; return y; }
  `;
  const cands = analyzeRendererModule('out/renderer/assets/shell-NegTest1.js', 'renderer/shell', sample, classifyText);
  const texts = cands.map((c) => c.sourceText);
  assert.ok(!texts.includes('Exported Label'));
  assert.ok(!texts.includes('Active'));
  assert.ok(!texts.includes('InternalSecret'));
  assert.ok(!texts.includes('LeakOption'));
  assert.ok(!texts.includes('AbortError'));
  assert.ok(!texts.includes('MouseEvent'));
  assert.ok(!texts.includes('ArrowLeft'));
  assert.ok(!texts.includes('Fragment'));
  assert.ok(!texts.includes('StrictMode'));
  assert.ok(!texts.includes('Business Item A'));
  assert.ok(!texts.includes('Business Item B'));
  assert.ok(!texts.includes('TypeError'));
});

test('repository zh-CN locales and 1.0.1 profile pass exact count and schema checks', () => {
  const catalog = loadLocaleCatalog('zh-CN');
  const profile = loadVersionProfile('macos-arm64-1.0.1');
  const errors = validateProfileRulesAgainstCatalog(profile, catalog);
  assert.deepEqual(errors, []);
  assert.equal(catalog.messages.size, 1642);
  assert.equal(profile.rules.length, 1959);
  const totalExpected = profile.rules.reduce((sum, r) => sum + (r.expectedMatches ?? 0), 0);
  assert.equal(totalExpected, 2331);
});
