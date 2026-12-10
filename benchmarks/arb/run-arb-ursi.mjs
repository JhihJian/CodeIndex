import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { indexRepository, loadIndex, querySourceRanges } from '../../src/index.js';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { opts[key] = next; i++; }
    else opts[key] = true;
  }
  return opts;
}

function readJsonl(filePath) {
  return fs.readFileSync(filePath, 'utf8')
    .split(/\r?\n/u)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function loadCorpusManifest(arbRoot, corpusDir) {
  const manifestPath = path.join(corpusDir, 'corpus_manifest.jsonl');
  const map = new Map();
  for (const row of readJsonl(manifestPath)) {
    const rel = row.chunks_path || row.path;
    const full = path.isAbsolute(rel) ? rel
      : fs.existsSync(path.join(arbRoot, rel)) ? path.join(arbRoot, rel) : path.join(corpusDir, rel);
    map.set(`${row.repo}::${row.base_commit}`, full);
  }
  return map;
}

function materializeSnapshot(chunksPath, workspaceDir) {
  if (fs.existsSync(path.join(workspaceDir, '.materialized'))) return;
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const content = fs.readFileSync(chunksPath, 'utf8');
  for (const line of content.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.kind !== 'file' || !row.path) continue;
    const dest = path.join(workspaceDir, row.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, row.text ?? '', 'utf8');
  }
  fs.writeFileSync(path.join(workspaceDir, '.materialized'), '1', 'utf8');
}

// --- ursi-id algebra (D[A-Z]*[a-z]?) ---
function parseUrsiId(id) {
  const m = /^([1-9]\d*)([A-Z]*)([a-z]?)$/u.exec(id);
  if (!m) return null;
  return { root: Number(m[1]), stem: m[1] + m[2], adj: m[2], cong: m[3] || null };
}

function ursiNeighbors(usedIds, id) {
  const parsed = parseUrsiId(id);
  if (!parsed) return { congeners: [], adjacents: [] };
  const congeners = [];
  if (parsed.cong && usedIds.has(parsed.stem)) congeners.push(parsed.stem);
  for (let c = 97; c <= 122; c++) {
    const cand = `${parsed.stem}${String.fromCharCode(c)}`;
    if (cand !== id && usedIds.has(cand)) congeners.push(cand);
  }
  const adjacents = [];
  if (!parsed.adj) {
    if (parsed.root > 1 && usedIds.has(String(parsed.root - 1))) adjacents.push(String(parsed.root - 1));
    if (usedIds.has(String(parsed.root + 1))) adjacents.push(String(parsed.root + 1));
  } else {
    const parent = parsed.stem.slice(0, -1);
    if (usedIds.has(parent)) adjacents.push(parent);
    const lastCode = parsed.adj.charCodeAt(parsed.adj.length - 1);
    if (lastCode > 65) {
      const prevSib = `${parent}${String.fromCharCode(lastCode - 1)}`;
      if (usedIds.has(prevSib)) adjacents.push(prevSib);
    }
    if (lastCode < 90) {
      const nextSib = `${parent}${String.fromCharCode(lastCode + 1)}`;
      if (usedIds.has(nextSib)) adjacents.push(nextSib);
    }
  }
  for (let c = 65; c <= 90; c++) {
    const child = `${parsed.stem}${String.fromCharCode(c)}`;
    if (usedIds.has(child)) adjacents.push(child);
  }
  return { congeners, adjacents };
}

function canonicalSourceTestKey(filePath) {
  const dir = path.posix.dirname(filePath);
  const base = path.posix.basename(filePath).replace(/\.[^.]+$/, '');
  const clean = base
    .replace(/_test$/i, '')
    .replace(/\.test$/i, '')
    .replace(/\.spec$/i, '')
    .replace(/^test_/i, '')
    .replace(/Test$/u, '');
  return `${dir}/${clean}`.toLowerCase();
}

function buildUrsiTopology(index, allFiles) {
  const adj = new Map(allFiles.map((f) => [f, new Map()]));
  const congenersMap = new Map(allFiles.map((f) => [f, new Set()]));
  const fileSet = new Set(allFiles);

  const link = (a, b, w) => {
    if (!a || !b || a === b || !fileSet.has(a) || !fileSet.has(b)) return;
    adj.get(a).set(b, (adj.get(a).get(b) || 0) + w);
    adj.get(b).set(a, (adj.get(b).get(a) || 0) + w);
  };

  // 1. Symbol index for rare shared-symbol coupling & relation resolution.
  const symbolFiles = new Map();
  const byDir = new Map();
  const byStemKey = new Map();
  for (const f of allFiles) {
    const dir = path.posix.dirname(f);
    const list = byDir.get(dir) || [];
    list.push(f);
    byDir.set(dir, list);

    const sk = canonicalSourceTestKey(f);
    const skList = byStemKey.get(sk) || [];
    skList.push(f);
    byStemKey.set(sk, skList);
  }
  for (const group of byStemKey.values()) {
    if (group.length >= 2 && group.length <= 6) {
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          congenersMap.get(group[i]).add(group[j]);
          congenersMap.get(group[j]).add(group[i]);
          link(group[i], group[j], 3.0);
        }
      }
    }
  }

  for (const sym of index.iterSymbols()) {
    if (sym.kind === 'module' || sym.name.length < 5) continue;
    let set = symbolFiles.get(sym.name);
    if (!set) { set = new Set(); symbolFiles.set(sym.name, set); }
    set.add(sym.path);
  }

  // 2. Stored relations (imports, includes, calls, inherits, implements).
  const byModuleStem = new Map();
  for (const f of allFiles) {
    const stem = f.replace(/\.[^.]+$/, '');
    for (const k of [f, stem, path.posix.dirname(f)]) {
      const arr = byModuleStem.get(k) || [];
      arr.push(f);
      byModuleStem.set(k, arr);
    }
  }
  for (const rel of index.iterRelations()) {
    if (rel.type === 'imports' || rel.type === 'includes') {
      const targets = byModuleStem.get(rel.target_module_path) || byModuleStem.get(rel.target_name) || [];
      for (const t of targets.slice(0, 4)) link(rel.path, t, 2.5);
    } else if (rel.target_leaf) {
      const targets = symbolFiles.get(rel.target_leaf);
      if (targets && targets.size <= 6) {
        for (const t of targets) {
          link(rel.path, t, rel.type === 'inherits' || rel.type === 'implements' ? 2.5 : 1.5);
          if (rel.type === 'inherits' || rel.type === 'implements') {
            congenersMap.get(rel.path)?.add(t);
            congenersMap.get(t)?.add(rel.path);
          }
        }
      }
    }
  }

  // 3. Rare shared symbol definitions across files (<= 6 files).
  for (const files of symbolFiles.values()) {
    if (files.size >= 2 && files.size <= 6) {
      const arr = [...files];
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) link(arr[i], arr[j], 1.0);
      }
    }
  }

  // 4. Lightweight directory affinity so isolated files still cluster locally.
  for (const group of byDir.values()) {
    if (group.length > 1 && group.length <= 24) {
      for (let i = 0; i < group.length - 1; i++) link(group[i], group[i + 1], 0.25);
    }
  }

  // 5. Assign ursi-ids by heavy-edge spanning spine + Congener ([a-z]) + Branch ([A-Z]).
  const fileToId = new Map();
  const idToFile = new Map();
  const usedIds = new Set();
  let nextRoot = 1;

  const allocRoot = (file) => {
    const id = String(nextRoot++);
    usedIds.add(id);
    fileToId.set(file, id);
    idToFile.set(id, file);
    return id;
  };
  const allocCongener = (targetId, file) => {
    const p = parseUrsiId(targetId);
    if (!p) return null;
    for (let c = 97; c <= 122; c++) {
      const cand = `${p.stem}${String.fromCharCode(c)}`;
      if (!usedIds.has(cand)) {
        usedIds.add(cand);
        fileToId.set(file, cand);
        idToFile.set(cand, file);
        return cand;
      }
    }
    return null;
  };
  const allocBranch = (targetId, file) => {
    const p = parseUrsiId(targetId);
    if (!p) return null;
    for (let c = 65; c <= 90; c++) {
      const cand = `${p.stem}${String.fromCharCode(c)}`;
      if (!usedIds.has(cand)) {
        usedIds.add(cand);
        fileToId.set(file, cand);
        idToFile.set(cand, file);
        return cand;
      }
    }
    return null;
  };

  // Sort files by total coupling weight descending as spine starting seeds.
  const totalWeight = (f) => {
    let s = 0;
    for (const w of adj.get(f).values()) s += w;
    return s;
  };
  const seeds = [...allFiles].sort((a, b) => totalWeight(b) - totalWeight(a) || a.localeCompare(b));

  const assignCongenersOf = (file, id) => {
    for (const cong of [...(congenersMap.get(file) || [])].sort()) {
      if (!fileToId.has(cong)) allocCongener(id, cong);
    }
  };

  for (const seed of seeds) {
    if (fileToId.has(seed)) continue;
    let current = seed;
    let currentId = allocRoot(current);
    assignCongenersOf(current, currentId);

    // Greedy heavy-edge spine walk (Adjacent: D -> D+1), branching secondary neighbors to [A-Z].
    while (true) {
      const neighbors = [...adj.get(current).entries()]
        .filter(([n]) => !fileToId.has(n))
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      if (!neighbors.length) break;
      const [best, bestWeight] = neighbors[0];
      if (bestWeight < 0.5) break;
      const bestId = allocRoot(best);
      assignCongenersOf(best, bestId);
      // Attach top strongly-coupled secondary neighbors as [A-Z] branches off currentId.
      for (const [sec, secW] of neighbors.slice(1, 5)) {
        if (!fileToId.has(sec) && secW >= 1.5) {
          const bId = allocBranch(currentId, sec);
          if (bId) assignCongenersOf(sec, bId);
        }
      }
      current = best;
      currentId = bestId;
    }
  }

  return { fileToId, idToFile, usedIds };
}

function addScore(scores, filePath, delta) {
  if (!filePath || !Number.isFinite(delta) || delta === 0) return;
  scores.set(filePath, (scores.get(filePath) || 0) + delta);
}

function rawQueryText(sample) {
  const q = sample.query || {};
  return sample.task_type === 'edit2ripple'
    ? `${q.anchor_diff || ''}\n${q.intent || ''}\n${q.pr_title || ''}`
    : `${q.command || ''}\n${q.failure_excerpt || ''}`;
}

function rankWithUrsiId(index, sample, allFiles, topology) {
  const isEdit = sample.task_type === 'edit2ripple';
  const exclude = new Set(isEdit ? (sample.gold?.given_files || []) : []);
  const text = rawQueryText(sample);

  // 1. Primary signals: FTS5 BM25 + Bidirectional Graph.
  const ftsScores = new Map();
  for (const hit of index.searchNodes(text, 100)) {
    if (!exclude.has(hit.path)) addScore(ftsScores, hit.path, Math.max(0.01, hit.score || 0));
  }
  for (const hit of index.searchContent(text, 100, { matchMode: 'any' })) {
    if (!exclude.has(hit.path)) addScore(ftsScores, hit.path, Math.max(0.01, hit.score || 0));
  }

  const graphScores = new Map();
  const seeds = [];
  if (isEdit) {
    const hunks = [];
    for (const line of String(sample.query?.anchor_diff || '').split(/\r?\n/u)) {
      const m = /^@@\s+-(\d+)(?:,(\d+))?/u.exec(line);
      if (m) hunks.push({ start: Number(m[1]), end: Number(m[1]) + Math.max(1, Number(m[2] || 1)) });
    }
    for (const p of sample.gold?.given_files || []) {
      const syms = index.findSymbols({ path: p, limit: 512 });
      const touched = syms.filter((s) => s.kind !== 'module'
        && hunks.some((h) => s.sourceSpan.startLine <= h.end && s.sourceSpan.endLine >= h.start));
      const picked = touched.length ? touched : syms.filter((s) => s.kind !== 'module').slice(0, 12);
      for (const s of picked) seeds.push({ path: p, sym: s });
    }
  } else {
    const pathSet = new Set(allFiles);
    for (const m of text.matchAll(/(?:^|[\s("'`])([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})(?::\d+)?/gu)) {
      const tp = m[1].replace(/^\.\//, '');
      if (pathSet.has(tp)) {
        addScore(graphScores, tp, 2.0);
        for (const s of index.findSymbols({ path: tp, kinds: ['function', 'async_function', 'method'], limit: 16 })) {
          seeds.push({ path: tp, sym: s });
        }
      }
    }
    for (const hit of index.searchNodes(text, 24)) {
      if (hit.node_type === 'symbol') {
        for (const s of index.findSymbols({ path: hit.path, name: hit.name, limit: 4 })) {
          seeds.push({ path: s.path, sym: s });
        }
      }
    }
  }
  for (const { path: seedPath, sym } of seeds.slice(0, 20)) {
    if (['function', 'async_function', 'method'].includes(sym.kind)) {
      try {
        const r = querySourceRanges(index, {
          entry: { path: seedPath, symbol: sym.name, line: sym.sourceSpan.startLine },
          direction: 'both',
          maxDepth: 2,
          maxNodes: 80,
          semantic: ['javascript', 'typescript'].includes(sym.language),
        });
        for (const range of r.related_source_ranges) {
          if (!exclude.has(range.path)) addScore(graphScores, range.path, 1.0);
        }
      } catch { /* ignore */ }
    }
  }

  // 2. O(1) ursi-id Neighborhood Expansion from top anchor files (+ given_files for edit2ripple).
  const ursiScores = new Map();
  const maxFts = Math.max(...ftsScores.values(), 1e-9);
  const maxGraph = Math.max(...graphScores.values(), 1e-9);
  const primaryRanked = allFiles
    .filter((f) => !exclude.has(f))
    .map((f) => ({
      file: f,
      score: 0.55 * ((ftsScores.get(f) || 0) / maxFts) + 0.45 * ((graphScores.get(f) || 0) / maxGraph),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  const anchorSeeds = [
    ...(isEdit ? (sample.gold?.given_files || []).map((f) => ({ file: f, w: 1.0 })) : []),
    ...primaryRanked.slice(0, 8).map((x) => ({ file: x.file, w: x.score })),
  ];

  for (const { file, w } of anchorSeeds) {
    const id = topology.fileToId.get(file);
    if (!id) continue;
    const hop1 = ursiNeighbors(topology.usedIds, id);
    for (const cId of hop1.congeners) {
      const f = topology.idToFile.get(cId);
      if (f && !exclude.has(f)) addScore(ursiScores, f, w * 1.0);
    }
    for (const aId of hop1.adjacents) {
      const f = topology.idToFile.get(aId);
      if (f && !exclude.has(f)) addScore(ursiScores, f, w * 0.75);
      const hop2 = ursiNeighbors(topology.usedIds, aId);
      for (const a2Id of [...hop2.congeners, ...hop2.adjacents]) {
        const f2 = topology.idToFile.get(a2Id);
        if (f2 && !exclude.has(f2)) addScore(ursiScores, f2, w * 0.35);
      }
    }
  }

  const maxUrsi = Math.max(...ursiScores.values(), 1e-9);
  const finalScores = new Map();
  for (const f of allFiles) {
    if (exclude.has(f)) continue;
    const s = 0.45 * ((ftsScores.get(f) || 0) / maxFts)
      + 0.30 * ((graphScores.get(f) || 0) / maxGraph)
      + 0.25 * ((ursiScores.get(f) || 0) / maxUrsi);
    finalScores.set(f, s);
  }

  const ranked = allFiles
    .filter((f) => !exclude.has(f))
    .sort((a, b) => (finalScores.get(b) || 0) - (finalScores.get(a) || 0) || a.localeCompare(b));
  return [...ranked, ...allFiles.filter((f) => exclude.has(f))];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const arbRoot = opts.arb || '/data/github/agent-retrieval-bench';
  const release = opts.release || 'v2_edit2ripple';
  const outPath = opts.output || `/tmp/arb-eval/${release}_ursi_preds.jsonl`;
  const workRoot = opts.work || '/tmp/arb-cache';

  const samplesPath = path.join(arbRoot, 'data/benchmark', release, 'samples.jsonl');
  const corpusDir = path.join(arbRoot, 'data/corpus', release);
  const samples = readJsonl(samplesPath);
  const corpusMap = loadCorpusManifest(arbRoot, corpusDir);

  const groups = new Map();
  for (const sample of samples) {
    const key = `${sample.repo}::${sample.base_commit}`;
    const list = groups.get(key) || [];
    list.push(sample);
    groups.set(key, list);
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const predictions = [];
  let doneGroups = 0;
  let buildTopoMs = 0;
  let queryMs = 0;
  for (const [key, groupSamples] of groups) {
    doneGroups++;
    const chunksPath = corpusMap.get(key);
    const slug = key.replace(/[^A-Za-z0-9._-]+/g, '_');
    const workspaceDir = path.join(workRoot, 'repos', slug);
    const storeDir = path.join(workRoot, 'stores', slug);
    materializeSnapshot(chunksPath, workspaceDir);
    if (!fs.existsSync(storeDir)) {
      await indexRepository(workspaceDir, storeDir, { force: true, workers: 4 });
    }
    const index = loadIndex(storeDir);
    try {
      const allFiles = [...index.iterFiles()].map((f) => f.path).sort();
      const t0 = performance.now();
      const topology = buildUrsiTopology(index, allFiles);
      buildTopoMs += performance.now() - t0;
      const q0 = performance.now();
      for (const sample of groupSamples) {
        predictions.push({
          id: sample.id,
          repo: sample.repo,
          base_commit: sample.base_commit,
          task_type: sample.task_type,
          ranked_paths: rankWithUrsiId(index, sample, allFiles, topology),
        });
      }
      queryMs += performance.now() - q0;
    } finally {
      index.close();
    }
    if (doneGroups % 10 === 0 || doneGroups === groups.size) {
      console.error(`[${release}/ursi-id] processed ${doneGroups}/${groups.size} snapshots`);
    }
  }

  fs.writeFileSync(outPath, `${predictions.map((p) => JSON.stringify(p)).join('\n')}\n`, 'utf8');
  console.log(JSON.stringify({ release, samples: predictions.length, buildTopoMs: Math.round(buildTopoMs), queryMs: Math.round(queryMs), output: outPath }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
