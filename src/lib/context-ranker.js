import { querySourceRanges } from './source-ranges.js';

function addScore(scores, filePath, delta) {
  if (!filePath || !Number.isFinite(delta) || delta === 0) return;
  scores.set(filePath, (scores.get(filePath) || 0) + delta);
}

/**
 * General-purpose repository context ranker combining:
 * 1. Multi-term SQLite FTS5 BM25 (symbols, paths, and full content)
 * 2. Bidirectional call/import graph traversal (`direction: 'both'`)
 * 3. O(1) ursi-id topological neighborhood expansion (`congeners` + `adjacents`)
 */
export function rankContext(index, {
  query = '',
  anchorFiles = [],
  anchorHunks = [],
  excludeFiles = [],
  semantic = false,
  limit = 50,
} = {}) {
  const allFiles = [...index.iterFiles()].map((f) => f.path).sort();
  const fileSet = new Set(allFiles);
  const exclude = new Set(excludeFiles);
  const ftsScores = new Map();
  const graphScores = new Map();
  const ursiScores = new Map();

  // 1. Multi-term FTS5 BM25 over symbol/path metadata and source content.
  if (query) {
    for (const hit of index.searchNodes(query, 100)) {
      if (!exclude.has(hit.path)) addScore(ftsScores, hit.path, Math.max(0.01, hit.score || 0));
    }
    for (const hit of index.searchContent(query, 100, { matchMode: 'any' })) {
      if (!exclude.has(hit.path)) addScore(ftsScores, hit.path, Math.max(0.01, hit.score || 0));
    }
  }

  // 2. Bidirectional graph traversal from anchor files/hunks and query-mentioned symbols/paths.
  const seeds = [];
  for (const p of anchorFiles) {
    if (!fileSet.has(p)) continue;
    const syms = index.findSymbols({ path: p, limit: 512 });
    const touched = anchorHunks.length
      ? syms.filter((s) => s.kind !== 'module'
        && anchorHunks.some((h) => s.sourceSpan.startLine <= h.end && s.sourceSpan.endLine >= h.start))
      : [];
    const picked = touched.length ? touched : syms.filter((s) => s.kind !== 'module').slice(0, 12);
    for (const s of picked) seeds.push({ path: p, sym: s });
  }
  if (query) {
    for (const m of String(query).matchAll(/(?:^|[\s("'`])([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})(?::\d+)?/gu)) {
      const tp = m[1].replace(/^\.\//, '');
      if (fileSet.has(tp)) {
        if (!exclude.has(tp)) addScore(graphScores, tp, 2.0);
        for (const s of index.findSymbols({ path: tp, kinds: ['function', 'async_function', 'method'], limit: 16 })) {
          seeds.push({ path: tp, sym: s });
        }
      }
    }
    for (const hit of index.searchNodes(query, 24)) {
      if (hit.node_type === 'symbol') {
        for (const s of index.findSymbols({ path: hit.path, name: hit.name, limit: 4 })) {
          seeds.push({ path: s.path, sym: s });
        }
      }
    }
  }

  for (const { path: seedPath, sym } of seeds.slice(0, 20)) {
    if (!['function', 'async_function', 'method'].includes(sym.kind)) continue;
    try {
      const r = querySourceRanges(index, {
        entry: { path: seedPath, symbol: sym.name, line: sym.sourceSpan.startLine },
        direction: 'both',
        maxDepth: 2,
        maxNodes: 80,
        semantic: semantic && ['javascript', 'typescript'].includes(sym.language),
      });
      for (const range of r.related_source_ranges) {
        if (!exclude.has(range.path)) addScore(graphScores, range.path, 1.0);
      }
    } catch { /* ignore non-unique or non-callable entry */ }
  }

  // 3. O(1) ursi-id topological neighborhood expansion from anchors + top primary hits.
  const maxFts = Math.max(...ftsScores.values(), 1e-9);
  const maxGraph = Math.max(...graphScores.values(), 1e-9);
  const primarySeeds = allFiles
    .filter((f) => !exclude.has(f))
    .map((f) => ({
      file: f,
      score: 0.55 * ((ftsScores.get(f) || 0) / maxFts) + 0.45 * ((graphScores.get(f) || 0) / maxGraph),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);

  const ursiAnchors = [
    ...anchorFiles.map((file) => ({ file, w: 1.0 })),
    ...primarySeeds.map((x) => ({ file: x.file, w: x.score })),
  ];
  for (const { file, w } of ursiAnchors) {
    const { congeners, adjacents } = index.getUrsiNeighbors(file, { hops: 2, spineWindow: 2 });
    for (const c of congeners) {
      if (!exclude.has(c.path)) addScore(ursiScores, c.path, w * 1.0);
    }
    for (const a of adjacents) {
      if (!exclude.has(a.path)) addScore(ursiScores, a.path, w * (a.hop === 1 ? 0.75 : 0.35));
    }
  }

  // 4. Max-normalized multi-signal fusion.
  const maxUrsi = Math.max(...ursiScores.values(), 1e-9);
  const ranked = allFiles
    .filter((f) => !exclude.has(f))
    .map((f) => {
      const fts = (ftsScores.get(f) || 0) / maxFts;
      const graph = (graphScores.get(f) || 0) / maxGraph;
      const ursi = (ursiScores.get(f) || 0) / maxUrsi;
      return { path: f, ursiId: index.getUrsiId(f), score: 0.45 * fts + 0.30 * graph + 0.25 * ursi, fts, graph, ursi };
    })
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  return ranked.slice(0, Math.max(0, limit));
}
