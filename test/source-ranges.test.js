import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { indexRepository, loadIndex } from '../src/lib/indexer.js';
import { querySourceRanges } from '../src/lib/source-ranges.js';

function gitRepository(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-ranges-repo-'));
  for (const [relative, source] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, source);
  }
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'codeindex-tests@example.invalid']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'CodeIndex Tests']);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, 'commit', '-qm', 'fixture']);
  return root;
}

async function openFixture(t, files) {
  const repo = gitRepository(files);
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-ranges-store-'));
  await indexRepository(repo, store);
  const index = loadIndex(store);
  t.after(() => {
    index.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  });
  return { repo, index };
}

test('递归查询跨文件下游并按文件聚合，循环和未解析调用都有边界', async (t) => {
  const { repo, index } = await openFixture(t, {
    'entry.js': `import { helper } from './helper.js';
export function entry() {
  helper();
  missing_external();
}
`,
    'helper.js': `import { loop } from './loop.js';
export function helper() {
  loop();
}
`,
    'loop.js': `import { helper } from './helper.js';
export function loop() {
  helper();
}
`,
  });
  const result = querySourceRanges(index, { repository: repo, entry: { path: 'entry.js', symbol: 'entry', line: 2 } });
  assert.equal(result.entry.path, 'entry.js');
  assert.equal(result.entry.symbol, 'entry');
  assert.equal(result.related_source_ranges.length, 3);
  assert.equal(result.related_source_ranges[0].path, 'entry.js');
  assert.deepEqual(result.related_source_ranges.map((range) => range.path), ['entry.js', 'helper.js', 'loop.js']);
  assert.ok(result.related_source_ranges.find((range) => range.path === 'entry.js').line_start === 2);
  assert.ok(result.related_source_ranges.find((range) => range.path === 'helper.js').symbols.includes('helper'));
  assert.ok(result.related_source_ranges.find((range) => range.path === 'loop.js').symbols.includes('loop'));
  assert.equal(result.unresolved.length, 1);
  assert.equal(result.unresolved[0].symbol, 'missing_external');
  assert.match(result.unresolved[0].reason, /索引|定义/);
  assert.equal(result.source_ref.snapshotId, index.manifest.snapshotId);
  assert.equal(result.source_ref.revision, index.manifest.git.revision);

  const limited = querySourceRanges(index, { entry: { path: 'entry.js', symbol: 'entry' }, maxDepth: 1 });
  assert.ok(limited.related_source_ranges.some((range) => range.path === 'helper.js'));
  assert.ok(limited.unresolved.some((item) => item.reason.includes('最大递归深度')));
  const repeated = querySourceRanges(index, { entry: { path: 'entry.js', symbol: 'entry' } });
  assert.deepEqual(repeated, result);
});

test('入口重复定义和过期源码会明确报错', async (t) => {
  const { repo, index } = await openFixture(t, {
    'a.js': 'export function duplicate() { return 1; }\n',
    'b.js': 'export function duplicate() { return 2; }\n',
  });
  assert.throws(() => querySourceRanges(index, { entry: { symbol: 'duplicate' } }), (error) => {
    assert.equal(error.code, 'entry_ambiguous');
    return true;
  });
  fs.appendFileSync(path.join(repo, 'a.js'), '\n');
  assert.throws(() => querySourceRanges(index, { repository: repo, entry: { path: 'a.js', symbol: 'duplicate' } }), (error) => {
    assert.equal(error.code, 'index_stale');
    return true;
  });
});

test('C 函数指针的唯一赋值目标会继续追踪，无法确认时保留未解析点', async (t) => {
  const { repo, index } = await openFixture(t, {
    'entry.c': `typedef void (*callback_t)(void);
struct callbacks { callback_t func; } callback_table[1];
void http_handler(void) { }
void register_handler(callback_t callback) { callback(); }
void entry(void) {
  callback_table[0].func();
  register_handler(http_handler);
}
void init(void) {
  callback_table[0].func = http_handler;
}
void registration_entry(void) {
  register_handler(http_handler);
}
void unknown_entry(void) {
  unknown_callback();
}
`,
  });
  const result = querySourceRanges(index, { repository: repo, entry: { path: 'entry.c', symbol: 'entry' } });
  const entryRange = result.related_source_ranges.find((range) => range.path === 'entry.c');
  assert.ok(entryRange);
  assert.ok(entryRange.symbols.includes('entry'));
  assert.ok(result.related_source_ranges.some((range) => range.symbols.includes('http_handler')));
  const registration = querySourceRanges(index, { entry: { path: 'entry.c', symbol: 'registration_entry' } });
  assert.ok(registration.related_source_ranges.some((range) => range.symbols.includes('http_handler')));
  const unresolved = querySourceRanges(index, { entry: { path: 'entry.c', symbol: 'unknown_entry' } });
  assert.equal(unresolved.related_source_ranges.filter((range) => range.path === 'entry.c').length, 1);
  assert.ok(unresolved.unresolved.some((item) => item.symbol === 'unknown_callback'));
});
