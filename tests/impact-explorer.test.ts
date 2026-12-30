import { test, describe } from 'node:test';
import assert from 'node:assert';
import { CodebaseAnalyzer } from '../src/lib/analyzer/codebase-analyzer';
import { ImpactAnalysisService } from '../src/lib/impact/impact-analysis';
import { generateMarkdownImpactReport } from '../src/lib/impact/copy-report';
import { FileRecord, ImpactAnalysisOptions, ImpactReport, ProjectAnalysis } from '../src/lib/types/trace';

function analyze(sources: Record<string, string>): ProjectAnalysis {
  const files: Record<string, FileRecord> = {};
  for (const [path, content] of Object.entries(sources)) {
    files[path] = { path, content, lines: content.split('\n').length, size: content.length, language: 'typescript' };
  }
  return new CodebaseAnalyzer().analyzeProject('fixture', files);
}

function impactOf(analysis: ProjectAnalysis, name: string, options?: ImpactAnalysisOptions): ImpactReport {
  const entity = Object.values(analysis.entities).find((e) => e.name === name);
  assert.ok(entity, `No entity named ${name}`);
  return new ImpactAnalysisService(analysis).analyzeImpact(entity.id, options);
}

const names = (items: { name: string }[]) => items.map((i) => i.name).sort();

const CHAIN = {
  'a.ts': 'export function a() {}',
  'b.ts': `import { a } from './a';\nexport function b() { a(); }`,
  'c.ts': `import { b } from './b';\nexport function c() { b(); }`,
};

describe('Impact: targets', () => {
  test('file impact covers every symbol in the file and leaves out the file itself', () => {
    const analysis = analyze({
      'lib.ts': 'export function one() { two(); }\nexport function two() {}',
      'x.ts': `import { one } from './lib';\nexport function x() { one(); }`,
      'y.ts': `import { two } from './lib';\nexport function y() { two(); }`,
    });
    const report = new ImpactAnalysisService(analysis).analyzeFileImpact('lib.ts');
    assert.strictEqual(report.targetMode, 'file');
    assert.deepStrictEqual(names(report.directImpacts), ['x', 'y']);
  });

  test('class impact includes callers of its methods, not its own methods', () => {
    const analysis = analyze({
      'svc.ts': 'export class Svc { run() { this.step(); } step() {} }\nexport const svc = new Svc();',
      'use.ts': `import { svc } from './svc';\nexport function use() { svc.run(); }`,
    });
    const report = impactOf(analysis, 'Svc');
    assert.ok(names(report.directImpacts).includes('use'));
    assert.ok(!report.directImpacts.some((i) => i.name.startsWith('Svc.')));
  });

  test('an unknown target gives an empty, clearly limited report', () => {
    const report = new ImpactAnalysisService(analyze(CHAIN)).analyzeImpact('nope');
    assert.strictEqual(report.completeness, 'limited');
    assert.strictEqual(report.blastRadiusScore, 0);
  });
});

describe('Impact: honesty about what is missing', () => {
  test('is complete when everything that could match was resolved', () => {
    const report = impactOf(analyze(CHAIN), 'a');
    assert.deepStrictEqual(names(report.directImpacts), ['b']);
    assert.deepStrictEqual(names(report.transitiveImpacts), ['c']);
    assert.strictEqual(report.completeness, 'complete');
  });

  test('unresolved calls with the same name are reported as possible callers', () => {
    const report = impactOf(
      analyze({
        'store.ts': 'export class Store { persist() {} }',
        'use.ts': 'export function use(anything) { anything.persist(); }',
      }),
      'Store.persist'
    );
    assert.strictEqual(report.directImpacts.length, 0);
    assert.strictEqual(report.completeness, 'limited');
    const step = report.verificationPlan.find((s) => s.category === 'uncertain_links');
    assert.match(step?.evidence.join() || '', /use \(use\.ts:1, unresolved call\)/);
  });

  test('types and constants are never reported as complete', () => {
    const report = impactOf(analyze({ 'a.ts': 'export interface Shape { x: number }' }), 'Shape');
    assert.strictEqual(report.completeness, 'limited');
  });

  test('the depth limit is reported only when it hides something', () => {
    const analysis = analyze(CHAIN);
    assert.strictEqual(impactOf(analysis, 'a', { maxDepth: 1 }).maxDepthReached, true);
    assert.strictEqual(impactOf(analysis, 'a', { maxDepth: 1 }).completeness, 'limited');
    assert.strictEqual(impactOf(analysis, 'a', { maxDepth: 2 }).maxDepthReached, false);
  });
});

describe('Impact: tests and score', () => {
  test('counts test files, not the helpers inside them', () => {
    const report = impactOf(
      analyze({
        ...CHAIN,
        'tests/a.test.ts': `import { a } from '../a';\nfunction helper() { a(); }\nfunction other() { a(); }\nhelper(); other();`,
      }),
      'a'
    );
    assert.strictEqual(report.affectedTests.length, 1);
    assert.strictEqual(report.testCoverageStatus, 'linked_tests_found');
  });

  test('skipped test files make coverage unknown; a skipped lockfile does not', () => {
    const analysis = analyze({ ...CHAIN, 'tests/other.test.ts': 'export {};' });
    const reason = 'Non-source, test spec, declaration, or lockfile asset';

    analysis.skippedFiles = [{ path: 'package-lock.json', reason }];
    assert.strictEqual(impactOf(analysis, 'a').testCoverageStatus, 'none_found');

    analysis.skippedFiles = [{ path: 'src/a.test.ts', reason }];
    assert.strictEqual(impactOf(analysis, 'a').testCoverageStatus, 'coverage_unknown');
  });

  test('the score is the sum of its parts', () => {
    const { scoreBreakdown: b, blastRadiusScore } = impactOf(analyze(CHAIN), 'a');
    assert.strictEqual(b.directScore + b.transitiveScore + b.exportedBonus, blastRadiusScore);
    assert.strictEqual(blastRadiusScore, 4 + 1 + 8);
  });
});

describe('Impact: copied report', () => {
  test('contains the findings and does not invent a branch', () => {
    const analysis = analyze(CHAIN);
    const markdown = generateMarkdownImpactReport(analysis, impactOf(analysis, 'a'));
    assert.match(markdown, /\*\*Repository:\*\* fixture\n/);
    assert.match(markdown, /Direct Dependents \(1\)/);
    assert.match(markdown, /`b` \[function\] \(`b\.ts`\)/);
  });

  test('names the branch and commit when they are known', () => {
    const analysis = analyze(CHAIN);
    analysis.gitMetadata = { branch: 'dev', commitSha: '0123456789abcdef' };
    assert.match(generateMarkdownImpactReport(analysis, impactOf(analysis, 'a')), /fixture \(dev@0123456\)/);
  });
});
