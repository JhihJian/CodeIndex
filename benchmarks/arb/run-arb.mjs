import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { indexRepository, loadIndex, querySourceRanges, rankContext } from '../../src/index.js';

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

function addScore(scores, filePath, delta) {
  if (!filePath || !Number.isFinite(delta) || delta === 0) return;
  scores.set(filePath, (scores.get(filePath) || 0) + delta);
}

function rawQueryText(sample) {
  const q = sample.query || {};
  if (sample.task_type === 'edit2ripple') return `${q.anchor_diff || ''}\n${q.intent || ''}\n${q.pr_title || ''}`;
  if (sample.task_type === 'code2test') return `${q.changed_file || ''}\n${q.pr_title || ''}\n${q.pr_body || ''}`;
  if (sample.task_type === 'comment2context') return `${q.review_comment || ''}\n${q.pr_title || ''}\n${q.diff_hunk_context || ''}\n${q.given_file || q.path || ''}`;
  return `${q.command || ''}\n${q.failure_excerpt || ''}`;
}

function addFtsBm25Scores(index, queryText, scores, excludeSet, weight = 1) {
  for (const hit of index.searchNodes(queryText, 100)) {
    if (!excludeSet.has(hit.path)) addScore(scores, hit.path, Math.max(0.01, hit.score || 0) * weight);
  }
  for (const hit of index.searchContent(queryText, 100, { matchMode: 'any' })) {
    if (!excludeSet.has(hit.path)) addScore(scores, hit.path, Math.max(0.01, hit.score || 0) * weight);
  }
}

function addBidirectionalGraphScores(index, sample, allFiles, scores, excludeSet, weight = 1) {
  const isEdit = sample.task_type === 'edit2ripple';
  const seeds = [];

  if (isEdit) {
    const diffLines = String(sample.query?.anchor_diff || '').split(/\r?\n/u);
    const hunks = [];
    for (const line of diffLines) {
      const m = /^@@\s+-(\d+)(?:,(\d+))?/u.exec(line);
      if (m) hunks.push({ start: Number(m[1]), end: Number(m[1]) + Math.max(1, Number(m[2] || 1)) });
    }
    for (const p of sample.gold?.given_files || []) {
      const syms = index.findSymbols({ path: p, limit: 512 });
      const touched = syms.filter((s) => s.kind !== 'module'
        && hunks.some((h) => s.sourceSpan.startLine <= h.end && s.sourceSpan.endLine >= h.start));
      const picked = touched.length ? touched : syms.filter((s) => s.kind !== 'module').slice(0, 12);
      for (const s of picked) seeds.push({ path: p, sym: s });
      const modStem = p.replace(/\.[^.]+$/, '');
      for (const imp of index.getRawRelationsForModule([p, modStem, path.posix.dirname(p)], ['imports', 'includes'])) {
        if (!excludeSet.has(imp.path)) addScore(scores, imp.path, weight);
      }
      for (const imp of index.getRawRelationsForTargetLeaf(path.posix.basename(modStem), ['imports', 'includes'])) {
        if (!excludeSet.has(imp.path)) addScore(scores, imp.path, weight);
      }
    }
  } else {
    const text = rawQueryText(sample);
    const pathSet = new Set(allFiles);
    for (const m of text.matchAll(/(?:^|[\s("'`])([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})(?::\d+)?/gu)) {
      const tp = m[1].replace(/^\.\//, '');
      if (pathSet.has(tp)) {
        addScore(scores, tp, weight);
        for (const s of index.findSymbols({ path: tp, kinds: ['function', 'async_function', 'method'], limit: 16 })) {
          seeds.push({ path: tp, sym: s });
        }
      }
    }
    for (const hit of index.searchNodes(text, 24)) {
      if (hit.node_type === 'symbol') {
        const syms = index.findSymbols({ path: hit.path, name: hit.name, limit: 4 });
        for (const s of syms) seeds.push({ path: s.path, sym: s });
      }
    }
  }

  for (const { path: seedPath, sym } of seeds.slice(0, 24)) {
    if (['function', 'async_function', 'method'].includes(sym.kind)) {
      try {
        const r = querySourceRanges(index, {
          entry: { path: seedPath, symbol: sym.name, line: sym.sourceSpan.startLine },
          direction: 'both',
          maxDepth: 2,
          maxNodes: 100,
          semantic: ['javascript', 'typescript'].includes(sym.language),
        });
        for (const range of r.related_source_ranges) {
          if (!excludeSet.has(range.path)) addScore(scores, range.path, weight);
        }
      } catch { /* ignore non-unique or non-callable entry */ }
    }
    for (const rel of index.getRawRelationsForTargetLeaf(sym.name, ['calls', 'references', 'inherits', 'implements'])) {
      if (rel.path && !excludeSet.has(rel.path)) addScore(scores, rel.path, weight * 0.5);
    }
  }
}

function parseHunks(diffText) {
  const hunks = [];
  for (const line of String(diffText || '').split(/\r?\n/u)) {
    const m = /^@@\s+-(\d+)(?:,(\d+))?/u.exec(line);
    if (m) hunks.push({ start: Number(m[1]), end: Number(m[1]) + Math.max(1, Number(m[2] || 1)) });
  }
  return hunks;
}

function rankSample(index, sample, allFiles, mode) {
  const task = sample.task_type;
  const isEdit = task === 'edit2ripple';
  const isComment = task === 'comment2context';
  const isCode2Test = task === 'code2test';
  const exclude = new Set(isEdit || isComment ? (sample.gold?.given_files || []) : []);
  if (mode === 'rank-context') {
    const q = sample.query || {};
    const anchorFiles = isEdit ? (sample.gold?.given_files || [])
      : isComment ? (sample.gold?.given_files || [q.given_file || q.path].filter(Boolean))
      : isCode2Test ? [q.changed_file].filter(Boolean)
      : [];
    const anchorHunks = isEdit ? parseHunks(q.anchor_diff)
      : isComment ? (q.line ? [{ start: Number(q.line), end: Number(q.line) }] : parseHunks(q.diff_hunk_context))
      : [];
    const ranked = rankContext(index, {
      query: rawQueryText(sample),
      anchorFiles,
      anchorHunks,
      excludeFiles: [...exclude],
      semantic: true,
      limit: allFiles.length,
    }).map((r) => r.path);
    return [...ranked, ...allFiles.filter((f) => exclude.has(f))];
  }
  const scores = new Map();
  if (mode === 'pure-fts') {
    addFtsBm25Scores(index, rawQueryText(sample), scores, exclude, 1);
  } else if (mode === 'pure-graph') {
    addBidirectionalGraphScores(index, sample, allFiles, scores, exclude, 1);
  } else {
    addBidirectionalGraphScores(index, sample, allFiles, scores, exclude, 1);
    addFtsBm25Scores(index, rawQueryText(sample), scores, exclude, 0.2);
  }
  const ranked = allFiles
    .filter((f) => !exclude.has(f))
    .sort((a, b) => (scores.get(b) || 0) - (scores.get(a) || 0) || a.localeCompare(b));
  return [...ranked, ...allFiles.filter((f) => exclude.has(f))];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const arbRoot = opts.arb || '/data/github/agent-retrieval-bench';
  const release = opts.release || 'v2_edit2ripple';
  const mode = opts.mode || 'graph+fts';
  const outPath = opts.output || `/tmp/arb-eval/${release}_${mode}_preds.jsonl`;
  const workRoot = opts.work || '/tmp/arb-cache';
  const cleanup = Boolean(opts.cleanup);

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
  for (const [key, groupSamples] of groups) {
    doneGroups++;
    const chunksPath = corpusMap.get(key);
    if (!chunksPath) throw new Error(`Missing corpus chunks for ${key}`);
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
      for (const sample of groupSamples) {
        predictions.push({
          id: sample.id,
          repo: sample.repo,
          base_commit: sample.base_commit,
          task_type: sample.task_type,
          ranked_paths: rankSample(index, sample, allFiles, mode),
        });
      }
    } finally {
      index.close();
      if (cleanup) {
        fs.rmSync(workspaceDir, { recursive: true, force: true });
        fs.rmSync(storeDir, { recursive: true, force: true });
      }
    }
    if (doneGroups % 10 === 0 || doneGroups === groups.size) {
      console.error(`[${release}/${mode}] processed ${doneGroups}/${groups.size} snapshots (${predictions.length}/${samples.length} samples)`);
    }
  }

  fs.writeFileSync(outPath, `${predictions.map((p) => JSON.stringify(p)).join('\n')}\n`, 'utf8');
  console.log(JSON.stringify({ release, mode, samples: predictions.length, snapshots: groups.size, output: outPath }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
