import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { indexRepository, loadIndex, rankContext } from '../src/index.js';
import { buildFileTopology, compareUrsiIds, parseUrsiId } from '../src/lib/ursi-id.js';

function createTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-ursi-topo-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

test('ursi-id parser and natural ordering handle D[A-Z]*[a-z]? coordinates', () => {
  assert.deepEqual(parseUrsiId('12Aa'), { root: 12, stem: '12A', adj: 'A', cong: 'a' });
  assert.equal(parseUrsiId('0'), null);
  const ids = ['12B', '2', '12Aa', '12', '12Ab', '12A'];
  ids.sort(compareUrsiIds);
  assert.deepEqual(ids, ['2', '12', '12A', '12Aa', '12Ab', '12B']);
});

test('compact store builds file_topology ursi-ids with congener and rare-symbol neighbors', async () => {
  const repo = createTempRepo({
    'src/metrics.go': [
      'package http',
      'type MetricsRouteConfig struct { Enabled bool }',
      'func RecordMetric(cfg MetricsRouteConfig) bool { return cfg.Enabled }',
      '',
    ].join('\n'),
    'src/metrics_test.go': [
      'package http',
      'func TestMetrics() { RecordMetric(MetricsRouteConfig{Enabled: true}) }',
      '',
    ].join('\n'),
    'cmd/routes.go': [
      'package main',
      'func SetupRoutes(cfg MetricsRouteConfig) bool { return cfg.Enabled }',
      '',
    ].join('\n'),
    'unrelated/readme.txt': 'just some unrelated notes\n',
  });
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-ursi-store-'));
  try {
    await indexRepository(repo, store, { force: true, workers: 1 });
    const index = loadIndex(store);
    try {
      const metricsId = index.getUrsiId('src/metrics.go');
      const testId = index.getUrsiId('src/metrics_test.go');
      const routesId = index.getUrsiId('cmd/routes.go');
      assert.ok(parseUrsiId(metricsId));
      assert.ok(parseUrsiId(testId));
      assert.ok(parseUrsiId(routesId));

      const neighbors = index.getUrsiNeighbors('src/metrics.go', { hops: 2, spineWindow: 2 });
      assert.equal(neighbors.ursiId, metricsId);
      assert.ok(neighbors.congeners.some((c) => c.path === 'src/metrics_test.go'));
      assert.ok(
        neighbors.adjacents.some((a) => a.path === 'cmd/routes.go')
        || neighbors.congeners.some((c) => c.path === 'cmd/routes.go'),
        'cross-directory rare symbol reference should link cmd/routes.go into ursi-id neighborhood',
      );

      const ranked = rankContext(index, {
        query: 'MetricsRouteConfig',
        anchorFiles: ['src/metrics.go'],
        excludeFiles: ['src/metrics.go'],
        limit: 10,
      });
      const rankedPaths = ranked.map((r) => r.path);
      assert.ok(rankedPaths.slice(0, 2).includes('src/metrics_test.go'));
      assert.ok(rankedPaths.slice(0, 2).includes('cmd/routes.go'));
    } finally {
      index.close();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('Git co-change commits strongly cluster cross-directory files in ursi-id topology', async () => {
  const repo = createTempRepo({
    'config/routes.yaml': 'route: /v1/pay\n',
    'handlers/payment.js': 'export function handlePay() { return true; }\n',
    'other/noise.js': 'export function unrelated() { return false; }\n',
  });
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-ursi-cochange-'));
  try {
    await indexRepository(repo, store, { force: true, workers: 1 });
    const index = loadIndex(store);
    try {
      const entries = buildFileTopology(index.db, {
        coChanges: [['config/routes.yaml', 'handlers/payment.js']],
      });
      const byPath = new Map(entries.map((e) => [e.path, e.ursiId]));
      const cfg = parseUrsiId(byPath.get('config/routes.yaml'));
      const pay = parseUrsiId(byPath.get('handlers/payment.js'));
      assert.ok(cfg && pay);
      assert.equal(cfg.root, pay.root, 'co-changed files should share the same ursi-id community root');
    } finally {
      index.close();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});
