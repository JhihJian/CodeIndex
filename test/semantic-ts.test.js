import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { indexRepository, loadIndex, querySourceRanges, querySourceRangesBatch } from '../src/index.js';

function createTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-semantic-ts-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

test('lazy semantic escalation resolves typed receiver calls, path aliases, and classifies external calls from snapshot', async () => {
  const repo = createTempRepo({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@core/*': ['packages/core/src/*'] },
      },
    }),
    'packages/core/src/storage.ts': [
      'export class Storage {',
      '  withLock(fn: () => void): void {',
      '    this.acquire();',
      '    fn();',
      '  }',
      '  acquire(): void {',
      '    console.log("locked");',
      '  }',
      '}',
      '',
    ].join('\n'),
    'packages/other/src/decoy.ts': [
      'export class OtherStorage {',
      '  withLock(): void {}',
      '  acquire(): void {}',
      '}',
      '',
    ].join('\n'),
    'packages/app/src/main.ts': [
      'import { Storage } from "@core/storage";',
      'import chalk from "chalk";',
      '',
      'export class App {',
      '  private storage = new Storage();',
      '  run(): void {',
      '    this.storage.withLock(() => {});',
      '    console.log(chalk.red("done"));',
      '  }',
      '}',
      '',
    ].join('\n'),
  });
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-semantic-store-'));
  try {
    await indexRepository(repo, store, { force: true, workers: 1 });
    // Modify working tree after indexing to prove snapshot immutability.
    fs.writeFileSync(path.join(repo, 'packages/core/src/storage.ts'), 'export const broken = 1;\n', 'utf8');

    const index = loadIndex(store);
    try {
      const syntactic = querySourceRanges(index, {
        entry: { path: 'packages/app/src/main.ts', symbol: 'run' },
      });
      assert.equal(syntactic.related_source_ranges.some((r) => r.path === 'packages/core/src/storage.ts'), false);
      assert.ok(syntactic.unresolved.some((u) => u.symbol === 'this.storage.withLock' && u.status === 'unresolved'));

      const semantic = querySourceRanges(index, {
        entry: { path: 'packages/app/src/main.ts', symbol: 'run' },
        semantic: true,
      });
      const storageRange = semantic.related_source_ranges.find((r) => r.path === 'packages/core/src/storage.ts');
      assert.ok(storageRange, 'semantic mode should traverse into Storage.withLock and Storage.acquire');
      assert.ok(storageRange.symbols.includes('withLock'));
      assert.ok(storageRange.symbols.includes('acquire'));
      assert.equal(semantic.unresolved.some((u) => u.symbol === 'this.storage.withLock'), false);

      const consoleCall = semantic.unresolved.find((u) => u.symbol === 'console.log');
      const chalkCall = semantic.unresolved.find((u) => u.symbol === 'chalk.red');
      assert.equal(consoleCall?.status, 'external');
      assert.equal(chalkCall?.status, 'external');
    } finally {
      index.close();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('querySourceRangesBatch with semantic: true reuses localized TypeScript program and records semantic metrics', async () => {
  const repo = createTempRepo({
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
    'src/helper.ts': [
      'export class Helper {',
      '  compute(): number {',
      '    return 42;',
      '  }',
      '}',
      '',
    ].join('\n'),
    'src/decoy.ts': [
      'export class Decoy {',
      '  compute(): number { return 0; }',
      '}',
      '',
    ].join('\n'),
    'src/a.ts': [
      'import { Helper } from "./helper";',
      'export function runA(h: Helper): number { return h.compute(); }',
      '',
    ].join('\n'),
    'src/b.ts': [
      'import { Helper } from "./helper";',
      'export function runB(h: Helper): number { return h.compute(); }',
      '',
    ].join('\n'),
  });
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-semantic-batch-'));
  try {
    await indexRepository(repo, store, { force: true, workers: 1 });
    const index = loadIndex(store);
    try {
      const report = querySourceRangesBatch(index, [
        { query_id: 'q1', entry_id: 'e1', entry: { path: 'src/a.ts', symbol: 'runA' } },
        { query_id: 'q2', entry_id: 'e2', entry: { path: 'src/b.ts', symbol: 'runB' } },
      ], { semantic: true });
      assert.equal(report.results.length, 2);
      for (const row of report.results) {
        assert.equal(row.status, 'success');
        assert.ok(row.related_source_ranges.some((r) => r.path === 'src/helper.ts' && r.symbols.includes('compute')));
        assert.ok(row.resource.semantic_resolved >= 1);
      }
      assert.ok(report.metrics.phase_totals_ms.semantic > 0);
    } finally {
      index.close();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});
