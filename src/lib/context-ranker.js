import path from 'node:path';
import { querySourceRanges } from './source-ranges.js';

function addScore(scores, filePath, delta) {
  if (!filePath || !Number.isFinite(delta) || delta === 0) return;
  scores.set(filePath, (scores.get(filePath) || 0) + delta);
}

function addEdge(graph, a, b, w) {
  if (!a || !b || a === b || !Number.isFinite(w) || w <= 0) return;
  let ma = graph.get(a);
  if (!ma) { ma = new Map(); graph.set(a, ma); }
  ma.set(b, (ma.get(b) || 0) + w);
  let mb = graph.get(b);
  if (!mb) { mb = new Map(); graph.set(b, mb); }
  mb.set(a, (mb.get(a) || 0) + w);
}

function personalizedPageRank(graph, personalization, damping = 0.85, iterations = 20) {
  const nodes = [...graph.keys()];
  if (!nodes.length) return new Map();
  let totalSeed = 0;
  for (const node of nodes) totalSeed += Math.max(0, personalization.get(node) || 0);
  const base = new Map();
  for (const node of nodes) {
    base.set(node, totalSeed > 0 ? Math.max(0, personalization.get(node) || 0) / totalSeed : 1 / nodes.length);
  }
  let ranks = new Map(base);
  const outWeight = new Map();
  for (const [node, neighbors] of graph) {
    let sum = 0;
    for (const w of neighbors.values()) sum += w;
    outWeight.set(node, sum);
  }
  for (let iter = 0; iter < iterations; iter++) {
    const next = new Map();
    for (const node of nodes) next.set(node, (1 - damping) * base.get(node));
    let dangling = 0;
    for (const node of nodes) {
      if ((outWeight.get(node) || 0) <= 0) dangling += ranks.get(node) || 0;
    }
    if (dangling > 0) {
      for (const node of nodes) next.set(node, next.get(node) + damping * dangling * base.get(node));
    }
    for (const [node, neighbors] of graph) {
      const total = outWeight.get(node) || 0;
      if (total <= 0) continue;
      const share = (damping * (ranks.get(node) || 0)) / total;
      for (const [neighbor, w] of neighbors) {
        next.set(neighbor, (next.get(neighbor) || 0) + share * w);
      }
    }
    ranks = next;
  }
  return ranks;
}

/**
 * General-purpose repository context ranker combining:
 * 1. Multi-term SQLite FTS5 BM25 (symbols, paths, and full content)
 * 2. Bidirectional call/import graph traversal (`direction: 'both'`)
 * 3. Localized Subgraph Personalized PageRank + O(1) ursi-id neighborhood expansion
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
  const subgraph = new Map();

  // 1. Multi-term FTS5 BM25 (SQLite FTS5 already applies Okapi BM25 length normalization).
  const queryStr = String(query || '');
  if (queryStr) {
    for (const hit of index.searchNodes(queryStr, 100)) {
      if (!exclude.has(hit.path)) addScore(ftsScores, hit.path, Math.max(0.01, hit.score || 0));
    }
    for (const hit of index.searchContent(queryStr, 100, { matchMode: 'any' })) {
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
    const modStem = p.replace(/\.[^.]+$/, '');
    for (const imp of index.getRawRelationsForModule([p, modStem, path.posix.dirname(p)], ['imports', 'includes'])) {
      addEdge(subgraph, p, imp.path, 1.5);
      if (!exclude.has(imp.path)) addScore(graphScores, imp.path, 1.0);
    }
  }
  if (queryStr) {
    for (const m of queryStr.matchAll(/(?:^|[\s("'`])([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})(?::\d+)?/gu)) {
      const tp = m[1].replace(/^\.\//, '');
      if (fileSet.has(tp)) {
        if (!exclude.has(tp)) addScore(graphScores, tp, 2.0);
        for (const s of index.findSymbols({ path: tp, kinds: ['function', 'async_function', 'method'], limit: 16 })) {
          seeds.push({ path: tp, sym: s });
        }
      }
    }
    for (const hit of index.searchNodes(queryStr, 24)) {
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
        addEdge(subgraph, seedPath, range.path, 1.5);
        if (!exclude.has(range.path)) addScore(graphScores, range.path, 1.0);
      }
    } catch { /* ignore non-unique or non-callable entry */ }
  }

  // 3. O(1) ursi-id neighborhood expansion + localized subgraph Personalized PageRank.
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
    ...anchorFiles.filter((f) => fileSet.has(f)).map((file) => ({ file, w: 1.0 })),
    ...primarySeeds.map((x) => ({ file: x.file, w: x.score })),
  ];
  for (const { file, w } of ursiAnchors) {
    if (!subgraph.has(file)) subgraph.set(file, new Map());
    if (!exclude.has(file)) addScore(ursiScores, file, w * 0.5);
    const { congeners, adjacents } = index.getUrsiNeighbors(file, { hops: 2, spineWindow: 2 });
    for (const c of congeners) {
      addEdge(subgraph, file, c.path, 2.0);
      if (!exclude.has(c.path)) addScore(ursiScores, c.path, w * 1.0);
    }
    for (const a of adjacents) {
      addEdge(subgraph, file, a.path, a.hop === 1 ? 1.5 : 0.75);
      if (!exclude.has(a.path)) addScore(ursiScores, a.path, w * (a.hop === 1 ? 0.75 : 0.35));
    }
  }

  const personalization = new Map();
  for (const node of subgraph.keys()) {
    const normSeed = ((ftsScores.get(node) || 0) / maxFts)
      + ((graphScores.get(node) || 0) / maxGraph)
      + (anchorFiles.includes(node) ? 1.0 : 0);
    personalization.set(node, normSeed);
  }
  const pprScores = personalizedPageRank(subgraph, personalization, 0.85, 20);

  const maxUrsi = Math.max(...ursiScores.values(), 1e-9);
  const maxPpr = Math.max(...pprScores.values(), 1e-9);
  const ranked = allFiles
    .filter((f) => !exclude.has(f))
    .map((f) => {
      const fts = (ftsScores.get(f) || 0) / maxFts;
      const graph = (graphScores.get(f) || 0) / maxGraph;
      const ursi = (ursiScores.get(f) || 0) / maxUrsi;
      const ppr = (pprScores.get(f) || 0) / maxPpr;
      const diffusion = 0.5 * ursi + 0.5 * ppr;
      return {
        path: f,
        ursiId: index.getUrsiId(f),
        score: 0.55 * fts + 0.20 * graph + 0.25 * diffusion,
        fts,
        graph,
        ursi,
        ppr,
      };
    })
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  return ranked.slice(0, Math.max(0, limit));
}
