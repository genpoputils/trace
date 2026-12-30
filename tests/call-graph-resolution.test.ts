import { test, describe } from 'node:test';
import assert from 'node:assert';
import { CodebaseAnalyzer } from '../src/lib/analyzer/codebase-analyzer';
import { ImpactAnalysisService } from '../src/lib/impact/impact-analysis';
import { FileRecord, ProjectAnalysis } from '../src/lib/types/trace';

function analyze(sources: Record<string, string>): ProjectAnalysis {
  return new CodebaseAnalyzer().analyzeProject('fixture', toFiles(sources));
}

function toFiles(sources: Record<string, string>): Record<string, FileRecord> {
  return Object.fromEntries(
    Object.entries(sources).map(([path, content]) => [
      path,
      {
        path,
        content,
        lines: content.split('\n').length,
        size: content.length,
        language: path.endsWith('.json') ? 'json' : path.endsWith('.tsx') ? 'tsx' : 'typescript',
      } as FileRecord,
    ])
  );
}

/** "caller -> target@file" for every resolved, non-structural relationship. */
function links(analysis: ProjectAnalysis): string[] {
  return analysis.relationships
    .filter((r) => r.kind !== 'defines' && r.confidence !== 'dynamic_unresolved')
    .map((r) => {
      const target = analysis.entities[r.targetId];
      return `${analysis.entities[r.sourceId].name} -> ${target.name}@${target.filePath}`;
    });
}

function assertLink(analysis: ProjectAnalysis, expected: string) {
  assert.ok(links(analysis).includes(expected), `Missing "${expected}" in:\n${links(analysis).join('\n')}`);
}

const ALIAS_TSCONFIG = `{
  // comments and trailing commas are legal here
  "compilerOptions": { "paths": { "@/*": ["./src/*"], } },
}`;

describe('Call graph: import resolution', () => {
  test('resolves tsconfig path aliases to repository files', () => {
    const analysis = analyze({
      'tsconfig.json': ALIAS_TSCONFIG,
      'src/lib/save.ts': 'export function save() {}',
      'src/app/page.ts': `import { save } from '@/lib/save';\nexport function page() { save(); }`,
    });
    assertLink(analysis, 'page -> save@src/lib/save.ts');
  });

  test('uses the nearest config and follows extends', () => {
    const analysis = analyze({
      'tsconfig.base.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@shared/*": ["libs/shared/*"] } } }',
      'apps/web/tsconfig.json': '{ "extends": "../../tsconfig.base.json" }',
      'libs/shared/log.ts': 'export function writeLog() {}',
      'apps/web/main.ts': `import { writeLog } from '@shared/log';\nexport function main() { writeLog(); }`,
    });
    assertLink(analysis, 'main -> writeLog@libs/shared/log.ts');
  });

  test('reports a broken alias as unresolved, never as an external package', () => {
    const analysis = analyze({
      'tsconfig.json': ALIAS_TSCONFIG,
      'src/a.ts': `import { gone } from '@/missing';\nexport function a() { gone(); }`,
    });
    assert.ok(!Object.values(analysis.entities).some((e) => e.kind === 'external_api'));
    assert.strictEqual(analysis.stats.unresolvedCalls, 1);
  });

  test('keeps real packages external, including node: specifiers', () => {
    const analysis = analyze({
      'tsconfig.json': ALIAS_TSCONFIG,
      'src/a.ts': `import { readFile } from 'node:fs';\nimport { z } from '@scope/pkg';\nexport function a() { readFile(); z(); }`,
    });
    assert.ok(analysis.entities['external#node:fs#readFile']);
    assert.ok(analysis.entities['external#@scope/pkg#z']);
  });

  test('follows renamed, star and default re-exports, and survives cycles', () => {
    const analysis = analyze({
      'impl.ts': 'export function original() {}\nfunction main() {}\nexport default main;',
      'barrel.ts': `export { original as renamed, default as main } from './impl';\nexport * from './other';\nexport * from './barrel';`,
      'other.ts': 'export const starred = () => {};',
      'use.ts': `import { renamed as r, main, starred, absent } from './barrel';\nexport function use() { r(); main(); starred(); absent(); }`,
    });
    assertLink(analysis, 'use -> original@impl.ts');
    assertLink(analysis, 'use -> main@impl.ts');
    assertLink(analysis, 'use -> starred@other.ts');
    assert.strictEqual(analysis.stats.unresolvedCalls, 1);
  });

  test('resolves .js specifiers that point at TypeScript sources', () => {
    const analysis = analyze({
      'db.ts': 'export function connect() {}',
      'main.ts': `import { connect } from './db.js';\nexport function main() { connect(); }`,
    });
    assertLink(analysis, 'main -> connect@db.ts');
  });

  test('a default import links to the default export, not the first exported symbol', () => {
    const analysis = analyze({
      'mod.ts': 'export function first() {}\nexport default function second() {}',
      'main.ts': `import anything from './mod';\nexport function main() { anything(); }`,
    });
    assertLink(analysis, 'main -> second@mod.ts');
    assert.ok(!links(analysis).includes('main -> first@mod.ts'));
  });
});

describe('Call graph: JSX and function values', () => {
  test('links rendered components, including default exports wrapped in memo', () => {
    const analysis = analyze({
      'Card.tsx': `import { memo } from 'react';\nfunction Card() { return <div />; }\nexport default memo(Card);`,
      'ui.tsx': `import { forwardRef } from 'react';\nexport const Button = forwardRef((props, ref) => <button ref={ref} />);`,
      'Page.tsx': `import Card from './Card';\nimport * as UI from './ui';\nimport { Icon } from 'icons';\nexport function Page() { return <Card><UI.Button /><Icon /></Card>; }`,
    });
    assertLink(analysis, 'Page -> Card@Card.tsx');
    assertLink(analysis, 'Page -> Button@ui.tsx');
    assert.ok(!Object.values(analysis.entities).some((e) => e.name === 'icons.Icon'), 'external JSX adds no nodes');
  });

  test('treats useCallback functions as callers and callees of their own', () => {
    const analysis = analyze({
      'api.ts': 'export function load() {}',
      'Page.tsx': `import { useCallback } from 'react';\nimport { load } from './api';\nexport function Page() {\n  const refresh = useCallback(() => { load(); }, []);\n  refresh();\n  return <button onClick={refresh} />;\n}`,
    });
    assertLink(analysis, 'Page -> refresh@Page.tsx');
    assertLink(analysis, 'refresh -> load@api.ts');
  });

  test('links functions passed as values, but not plain data', () => {
    const analysis = analyze({
      'format.ts': 'export function format() {}\nexport const LIMIT = 5;',
      'Page.tsx': `import { format, LIMIT } from './format';\nexport function Page({ rows }) {\n  function save() {}\n  rows.map(format, LIMIT);\n  return <button onClick={save} />;\n}`,
    });
    assertLink(analysis, 'Page -> format@format.ts');
    assertLink(analysis, 'Page -> save@Page.tsx');
    assert.ok(!links(analysis).some((l) => l.includes('LIMIT')));
  });
});

describe('Call graph: methods', () => {
  const SERVICE = `
import { Base } from './base';
export class Service extends Base {
  run() { this.step(); this.shared(); }
  step() {}
  handle = () => { this.step(); };
}
export const service = new Service();
`;
  const BASE = 'export class Base { shared() {} }';

  test('links calls through instances, fields, parameters and singletons', () => {
    const analysis = analyze({
      'base.ts': BASE,
      'service.ts': SERVICE,
      'use.ts': `
import { Service, service } from './service';
export function viaLocal() { const s = new Service(); s.run(); }
export function viaParam(s: Service | null) { s?.run(); }
export function viaSingleton() { service.run(); }
export function viaInherited() { service.shared(); }
export class Owner {
  constructor(private injected: Service) {}
  go() { this.injected.handle(); }
}
`,
    });
    for (const caller of ['viaLocal', 'viaParam', 'viaSingleton']) {
      assertLink(analysis, `${caller} -> Service.run@service.ts`);
    }
    assertLink(analysis, 'viaLocal -> Service@service.ts');
    assertLink(analysis, 'viaInherited -> Base.shared@base.ts');
    assertLink(analysis, 'Owner.go -> Service.handle@service.ts');
    assertLink(analysis, 'Service.run -> Service.step@service.ts');
    assertLink(analysis, 'Service.run -> Base.shared@base.ts');
    assertLink(analysis, 'Service.handle -> Service.step@service.ts');
    assertLink(analysis, 'Service -> Base@base.ts');
  });

  test('object literal methods link to the object that owns them', () => {
    const analysis = analyze({
      'paths.ts': 'export const paths = { join() {} };',
      'use.ts': `import { paths } from './paths';\nexport function use() { paths.join(); }`,
    });
    assertLink(analysis, 'use -> paths@paths.ts');
  });

  test('links mounted routers, which are objects rather than functions', () => {
    const analysis = analyze({
      'orders.ts': `import { Router } from 'express';\nexport const orderRouter = Router();`,
      'server.ts': `import express from 'express';\nimport { orderRouter } from './orders';\nconst app = express();\napp.use('/api/orders', orderRouter);`,
    });
    assertLink(analysis, 'USE /api/orders -> orderRouter@orders.ts');
  });

  test('links route handlers that are controller methods', () => {
    const analysis = analyze({
      'ctrl.ts': 'class Ctrl { list() {} }\nexport default new Ctrl();',
      'routes.ts': `import { Router } from 'express';\nimport ctrl from './ctrl';\nconst router = Router();\nrouter.get('/users', ctrl.list);`,
    });
    assertLink(analysis, 'GET /users -> Ctrl.list@ctrl.ts');
  });
});

describe('Call graph: no invented links', () => {
  test('a parameter or local shadows a same-named symbol', () => {
    const analysis = analyze({
      'a.ts': 'export function save() {}',
      'b.ts': `import { save } from './a';\nexport function viaParam(save: () => void) { save(); }\nexport function viaLocal() { const { save } = other(); save(); }\nexport function real() { save(); }`,
    });
    assert.deepStrictEqual(links(analysis), ['real -> save@a.ts']);
  });

  test('a function nested in another function is not visible outside it', () => {
    const analysis = analyze({
      'a.ts': 'export function one() { function helper() {} helper(); }\nexport function two() { helper(); }',
    });
    assert.deepStrictEqual(links(analysis), ['one -> helper@a.ts']);
  });

  test('ambiguous names stay unresolved instead of picking the first match', () => {
    const analysis = analyze({
      'a.ts': 'export class Store { static get() {} }',
      'b.ts': 'export class Store { static get() {} }',
      'c.ts': 'export function read() { Store.get(); }',
    });
    assert.deepStrictEqual(links(analysis), []);
    assert.strictEqual(analysis.stats.unresolvedCalls, 1);
  });

  test('interface-typed calls stay unresolved', () => {
    const analysis = analyze({
      'a.ts': 'interface Repo { find(): void }\nexport function load(repo: Repo) { repo.find(); }',
    });
    assert.deepStrictEqual(links(analysis), []);
  });

  test('inherited names such as "constructor" are not mistaken for files or symbols', () => {
    assert.doesNotThrow(() =>
      analyze({ 'a.ts': `import { toString } from './constructor';\nexport function a() { toString(); }` })
    );
  });
});

describe('Call graph: consumers', () => {
  const SOURCES = {
    'tsconfig.json': ALIAS_TSCONFIG,
    'src/hooks/use-modal.ts': 'export function useModal() {}',
    'src/Modal.tsx': `import { useModal } from '@/hooks/use-modal';\nexport function Modal() { useModal(); return <div />; }`,
    'src/Page.tsx': `import { Modal } from '@/Modal';\nexport function Page() { return <Modal />; }`,
    'tests/modal.test.ts': `import { useModal } from '../src/hooks/use-modal';\nuseModal();`,
  };

  test('change impact reaches callers through aliases, JSX and tests', () => {
    const analysis = analyze(SOURCES);
    const hook = Object.values(analysis.entities).find((e) => e.name === 'useModal')!;
    const report = new ImpactAnalysisService(analysis).analyzeImpact(hook.id);

    assert.deepStrictEqual(report.directImpacts.map((i) => i.name).sort(), ['Modal', 'modal.test.ts']);
    assert.deepStrictEqual(report.transitiveImpacts.map((i) => i.name), ['Page']);
    assert.strictEqual(report.affectedTests.length, 1);
  });

  test('sync and async pipelines produce the same graph', async () => {
    const sync = analyze(SOURCES);
    const async_ = await new CodebaseAnalyzer().analyzeProjectAsync('fixture', toFiles(SOURCES));
    assert.deepStrictEqual(async_.relationships, sync.relationships);
    assert.strictEqual(async_.stats.unresolvedCalls, sync.stats.unresolvedCalls);
  });
});
