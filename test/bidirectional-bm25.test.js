import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { indexRepository, loadIndex, querySourceRanges, SourceRangeQueryError } from '../src/index.js';

function createTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-bidir-bm25-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

test('searchContent matchMode: any ranks multi-term hits using SQLite FTS5 BM25', async () => {
  const repo = createTempRepo({
    'src/common.js': 'export function a() { return "error"; }\n',
    'src/other.js': 'export function b() { return "error"; }\n',
    'src/target.js': 'export function c() { return "error sharedQuicHandshake"; }\n',
  });
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-bm25-store-'));
  try {
    await indexRepository(repo, store, { force: true, workers: 1 });
    const index = loadIndex(store);
    try {
      const phrase = index.searchContent('error sharedQuicHandshake', 10);
      assert.equal(phrase.length, 1);

      const multi = index.searchContent('error sharedQuicHandshake', 10, { matchMode: 'any' });
      assert.equal(multi.length, 3);
      assert.equal(multi[0].path, 'src/target.js');
      assert.equal(typeof multi[0].score, 'number');
      assert.ok(multi[0].score > multi[1].score);
    } finally {
      index.close();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('querySourceRanges supports upstream and both traversal directions', async () => {
  const repo = createTempRepo({
    'src/leaf.js': 'export function leafFn() { return 1; }\n',
    'src/mid.js': 'import { leafFn } from "./leaf.js";\nexport function midFn() { return leafFn(); }\n',
    'src/top.js': 'import { midFn } from "./mid.js";\nexport function topFn() { return midFn(); }\n',
    'src/down.js': 'export function downFn() { return 2; }\n',
    'src/mid_with_down.js': 'import { leafFn } from "./leaf.js";\nimport { downFn } from "./down.js";\nexport function midDown() { leafFn(); return downFn(); }\n',
  });
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-bidir-store-'));
  try {
    await indexRepository(repo, store, { force: true, workers: 1 });
    const index = loadIndex(store);
    try {
      const upstream = querySourceRanges(index, {
        entry: { path: 'src/leaf.js', symbol: 'leafFn' },
        direction: 'upstream',
      });
      const upPaths = upstream.related_source_ranges.map((r) => r.path);
      assert.ok(upPaths.includes('src/leaf.js'));
      assert.ok(upPaths.includes('src/mid.js'));
      assert.ok(upPaths.includes('src/top.js'));
      assert.equal(upPaths.includes('src/down.js'), false);

      const both = querySourceRanges(index, {
        entry: { path: 'src/mid_with_down.js', symbol: 'midDown' },
        direction: 'both',
      });
      const bothPaths = both.related_source_ranges.map((r) => r.path);
      assert.ok(bothPaths.includes('src/leaf.js'));
      assert.ok(bothPaths.includes('src/down.js'));

      assert.throws(
        () => querySourceRanges(index, { entry: { path: 'src/leaf.js', symbol: 'leafFn' }, direction: 'sideways' }),
        (err) => err instanceof SourceRangeQueryError && err.code === 'invalid_direction',
      );
    } finally {
      index.close();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});
