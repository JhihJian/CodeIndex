import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { indexRepository, loadIndex } from '../src/lib/indexer.js';
import { querySourceRanges, querySourceRangesBatch } from '../src/lib/source-ranges.js';

function fixtureRepository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-batch-repo-'));
  fs.writeFileSync(path.join(root, 'entry.js'), "import { helper } from './helper.js';\nexport function entry() { helper(); }\n");
  fs.writeFileSync(path.join(root, 'helper.js'), 'export function helper() { return 1; }\n');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'codeindex-tests@example.invalid']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'CodeIndex Tests']);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, 'commit', '-qm', 'fixture']);
  return root;
}

async function openFixture(t) {
  const repo = fixtureRepository();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-batch-store-'));
  await indexRepository(repo, store);
  const index = loadIndex(store);
  t.after(() => {
    index.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  });
  return { repo, index };
}

function request(index, queryId, entry = { path: 'entry.js', symbol: 'entry' }) {
  return { query_id: queryId, entry_id: `entry-${queryId}`, attempt: 1, repository: null,
    snapshot_id: index.manifest.snapshotId, index_version: index.manifest.schema,
    parser_version: index.manifest.parserVersion, entry };
}

test('批量查询与单条 ranges 等价，并在批次内复用源码和符号缓存', async (t) => {
  const { index } = await openFixture(t);
  const single = querySourceRanges(index, { entry: { path: 'entry.js', symbol: 'entry' } });
  const report = querySourceRangesBatch(index, [request(index, 'q1'), request(index, 'q2')]);
  assert.equal(report.results.length, 2);
  for (const row of report.results) {
    assert.equal(row.status, 'success');
    assert.deepEqual(row.related_source_ranges, single.related_source_ranges);
    assert.deepEqual(row.unresolved, single.unresolved);
    assert.equal(row.source_ref.snapshotId, index.manifest.snapshotId);
    assert.equal(row.exit_code, 0);
  }
  assert.ok(report.results[1].cache.source_hits > 0 || report.results[1].cache.symbol_hits > 0);
  assert.ok(report.results[1].cache.symbol_hits > 0);
  assert.ok(report.results[1].timing.phases.traversal_ms >= 0);
  assert.ok(report.results[1].resource.source_reads >= 0);
  assert.ok(report.metrics.phase_totals_ms.traversal >= report.results[1].timing.phases.traversal_ms);
  assert.equal(report.metrics.query_count, 2);
});

test('批量查询隔离单条错误、超时和取消，并保持 query_id 身份', async (t) => {
  const { index } = await openFixture(t);
  const timeoutReport = querySourceRangesBatch(index, [request(index, 'ok'), { ...request(index, 'timeout'), timeout_ms: 0 }]);
  assert.equal(timeoutReport.results[0].status, 'success');
  assert.equal(timeoutReport.results[1].error_code, 'timeout');

  const isolated = querySourceRangesBatch(index, [request(index, 'missing-entry', { path: 'entry.js', symbol: 'missing' }), request(index, 'after-error')]);
  assert.equal(isolated.results[0].status, 'error');
  assert.equal(isolated.results[0].error_code, 'entry_not_found');
  assert.equal(isolated.results[1].status, 'success');

  const controller = new AbortController();
  const requests = [request(index, 'missing', { path: 'entry.js', symbol: 'missing' }), request(index, 'cancelled')];
  controller.abort();
  const report = querySourceRangesBatch(index, requests, { signal: controller.signal });
  assert.deepEqual(report.results.map((row) => row.query_id), ['missing', 'cancelled']);
  assert.ok(report.results.every((row) => row.status === 'failed' && row.error_code === 'cancelled'));
  assert.equal(report.results[0].request.timeoutMs, null);
});

test('批量请求拒绝混用源码快照', async (t) => {
  const { index } = await openFixture(t);
  assert.throws(() => querySourceRangesBatch(index, [request(index, 'q1'), { ...request(index, 'q2'), snapshot_id: 'other-snapshot' }]), (error) => {
    assert.equal(error.code, 'snapshot_mismatch');
    return true;
  });
});
