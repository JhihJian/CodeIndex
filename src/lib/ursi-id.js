import { spawnSync } from 'node:child_process';
import path from 'node:path';

const MAX_FTS_REF_FILES = 50_000;
const MAX_FTS_REF_SYMBOLS = 4_000;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export function parseUrsiId(id) {
  const m = /^([1-9]\d*)([A-Z]*)([a-z]?)$/u.exec(String(id || ''));
  if (!m) return null;
  return { root: Number(m[1]), stem: `${m[1]}${m[2]}`, adj: m[2], cong: m[3] || null };
}

export function compareUrsiIds(a, b) {
  const pa = parseUrsiId(a);
  const pb = parseUrsiId(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  return (pa.root - pb.root)
    || pa.adj.localeCompare(pb.adj)
    || (pa.cong || '').localeCompare(pb.cong || '');
}

export function ursiNeighbors(usedIds, id, { spineWindow = 1 } = {}) {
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
    for (let d = 1; d <= spineWindow; d++) {
      if (parsed.root > d && usedIds.has(String(parsed.root - d))) adjacents.push(String(parsed.root - d));
      if (usedIds.has(String(parsed.root + d))) adjacents.push(String(parsed.root + d));
    }
  } else {
    const parent = parsed.stem.slice(0, -1);
    if (usedIds.has(parent)) adjacents.push(parent);
    const lastCode = parsed.adj.charCodeAt(parsed.adj.length - 1);
    for (let d = 1; d <= 2; d++) {
      if (lastCode - d >= 65) {
        const prevSib = `${parent}${String.fromCharCode(lastCode - d)}`;
        if (usedIds.has(prevSib)) adjacents.push(prevSib);
      }
      if (lastCode + d <= 90) {
        const nextSib = `${parent}${String.fromCharCode(lastCode + d)}`;
        if (usedIds.has(nextSib)) adjacents.push(nextSib);
      }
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

/**
 * Extract lightweight Git co-change pairs from recent non-merge commits.
 */
export function extractGitCoChanges(repoRoot, { maxCommits = 200, maxFilesPerCommit = 15, timeoutMs = 1500 } = {}) {
  if (!repoRoot) return [];
  try {
    const res = spawnSync('git', [
      '-C', repoRoot, 'log', `-n`, String(maxCommits),
      '--no-merges', '--name-only', '--pretty=format:__CODEINDEX_COMMIT__',
    ], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    if (res.status !== 0 || !res.stdout) return [];
    const commits = [];
    let current = [];
    for (const line of res.stdout.split(/\r?\n/u)) {
      if (line === '__CODEINDEX_COMMIT__') {
        if (current.length >= 2 && current.length <= maxFilesPerCommit) commits.push(current);
        current = [];
      } else if (line.trim()) {
        current.push(line.trim());
      }
    }
    if (current.length >= 2 && current.length <= maxFilesPerCommit) commits.push(current);
    return commits;
  } catch {
    return [];
  }
}

/**
 * Deterministic weighted Label Propagation community clustering (O(E) per pass).
 */
function clusterCommunities(allPaths, adj, passes = 6) {
  const label = new Map(allPaths.map((p, idx) => [p, idx]));
  for (let pass = 0; pass < passes; pass++) {
    let changed = false;
    for (const p of allPaths) {
      const neighbors = adj.get(p);
      if (!neighbors || !neighbors.size) continue;
      const weights = new Map();
      for (const [n, w] of neighbors) {
        const l = label.get(n);
        weights.set(l, (weights.get(l) || 0) + w);
      }
      let bestLabel = label.get(p);
      let bestWeight = -1;
      for (const [l, w] of weights) {
        if (w > bestWeight || (w === bestWeight && l < bestLabel)) {
          bestWeight = w;
          bestLabel = l;
        }
      }
      if (bestLabel !== label.get(p)) {
        label.set(p, bestLabel);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const communities = new Map();
  for (const p of allPaths) {
    const l = label.get(p);
    const list = communities.get(l) || [];
    list.push(p);
    communities.set(l, list);
  }
  return [...communities.values()];
}

/**
 * Compute community-clustered ursi-id topological coordinates for all files in a finalized SQLite store.
 */
export function buildFileTopology(db, { coChanges = [] } = {}) {
  const fileRows = db.prepare('SELECT id, path FROM files ORDER BY path').all();
  if (!fileRows.length) return [];

  const idToPath = new Map(fileRows.map((r) => [r.id, r.path]));
  const pathToId = new Map(fileRows.map((r) => [r.path, r.id]));
  const allPaths = fileRows.map((r) => r.path);
  const adj = new Map(allPaths.map((p) => [p, new Map()]));
  const congenersMap = new Map(allPaths.map((p) => [p, new Set()]));

  const link = (a, b, w) => {
    if (!a || !b || a === b || !adj.has(a) || !adj.has(b)) return;
    adj.get(a).set(b, (adj.get(a).get(b) || 0) + w);
    adj.get(b).set(a, (adj.get(b).get(a) || 0) + w);
  };

  // 1. Directory & source-test congener pairing.
  const byDir = new Map();
  const byStemKey = new Map();
  const byModuleStem = new Map();
  for (const f of allPaths) {
    const dir = path.posix.dirname(f);
    const dList = byDir.get(dir) || [];
    dList.push(f);
    byDir.set(dir, dList);

    const sk = canonicalSourceTestKey(f);
    const sList = byStemKey.get(sk) || [];
    sList.push(f);
    byStemKey.set(sk, sList);

    const stem = f.replace(/\.[^.]+$/, '');
    for (const k of [f, stem, dir]) {
      const mList = byModuleStem.get(k) || [];
      mList.push(f);
      byModuleStem.set(k, mList);
    }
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

  // 2. Symbol definition index.
  const symbolFiles = new Map();
  for (const row of db.prepare("SELECT file_id, name FROM symbols WHERE kind<>'module' AND length(name)>=5").iterate()) {
    const p = idToPath.get(row.file_id);
    if (!p) continue;
    let set = symbolFiles.get(row.name);
    if (!set) { set = new Set(); symbolFiles.set(row.name, set); }
    set.add(p);
  }

  // 3. Stored relations (imports, includes, calls, inherits, implements).
  for (const rel of db.prepare('SELECT file_id, type, target_name, target_leaf, target_module_path FROM relations').iterate()) {
    const fromPath = idToPath.get(rel.file_id);
    if (!fromPath) continue;
    if (rel.type === 'imports' || rel.type === 'includes') {
      const targets = byModuleStem.get(rel.target_module_path) || byModuleStem.get(rel.target_name) || [];
      for (const t of targets.slice(0, 4)) link(fromPath, t, 2.5);
    } else if (rel.target_leaf) {
      const targets = symbolFiles.get(rel.target_leaf);
      if (targets && targets.size <= 6) {
        const isInherit = rel.type === 'inherits' || rel.type === 'implements';
        for (const t of targets) {
          link(fromPath, t, isInherit ? 2.5 : 1.5);
          if (isInherit) {
            congenersMap.get(fromPath)?.add(t);
            congenersMap.get(t)?.add(fromPath);
          }
        }
      }
    }
  }

  // 4. Unbiased cross-file rare symbol references via fts5vocab (captures all core identifiers, 0 wasted queries).
  if (allPaths.length <= MAX_FTS_REF_FILES) {
    const rareDocs = new Map();
    try {
      db.exec('CREATE VIRTUAL TABLE temp.codeindex_sv USING fts5vocab(main, source_fts, row);');
      for (const row of db.prepare('SELECT term, doc FROM temp.codeindex_sv WHERE doc BETWEEN 2 AND 8 AND length(term)>=5').iterate()) {
        rareDocs.set(row.term, row.doc);
      }
      db.exec('DROP TABLE temp.codeindex_sv;');
    } catch { /* ignore if fts5vocab unavailable */ }

    const candidates = [];
    for (const [name, files] of symbolFiles) {
      if (files.size < 1 || files.size > 4 || !IDENTIFIER.test(name)) continue;
      const docCount = rareDocs.get(name.toLowerCase());
      if (docCount) candidates.push({ name, docCount });
    }
    candidates.sort((a, b) => a.docCount - b.docCount || b.name.length - a.name.length || a.name.localeCompare(b.name));
    const ftsStmt = db.prepare('SELECT rowid FROM source_fts WHERE source_fts MATCH ? LIMIT 10');
    for (const { name } of candidates.slice(0, MAX_FTS_REF_SYMBOLS)) {
      let rows;
      try { rows = ftsStmt.all(`"${name}"`); } catch { continue; }
      if (rows.length < 2 || rows.length > 8) continue;
      const defs = symbolFiles.get(name);
      for (const row of rows) {
        const refPath = idToPath.get(row.rowid);
        if (!refPath) continue;
        for (const defPath of defs) link(refPath, defPath, 1.5);
      }
    }
  }

  // 5. Git co-change coupling (last 200 commits, weighted strongly with recency boost) + shared symbols + directory affinity.
  for (let idx = 0; idx < coChanges.length; idx++) {
    const present = coChanges[idx].filter((f) => adj.has(f));
    if (present.length < 2) continue;
    const recency = idx < 50 ? 1.2 : 1.0;
    const w = (4.0 * recency) / Math.sqrt(present.length);
    for (let i = 0; i < present.length; i++) {
      for (let j = i + 1; j < present.length; j++) link(present[i], present[j], w);
    }
  }
  for (const files of symbolFiles.values()) {
    if (files.size >= 2 && files.size <= 6) {
      const arr = [...files].sort();
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) link(arr[i], arr[j], 1.0);
      }
    }
  }
  for (const group of byDir.values()) {
    if (group.length > 1 && group.length <= 24) {
      for (let i = 0; i < group.length - 1; i++) link(group[i], group[i + 1], 0.25);
    }
  }

  // 6. Community-clustered multi-level ursi-id assignment.
  const totalWeight = (p) => {
    let sum = 0;
    for (const w of adj.get(p).values()) sum += w;
    return sum;
  };
  const communities = clusterCommunities(allPaths, adj)
    .map((members) => {
      members.sort((a, b) => totalWeight(b) - totalWeight(a) || a.localeCompare(b));
      return { members, score: members.reduce((acc, m) => acc + totalWeight(m), 0) };
    })
    .sort((a, b) => b.score - a.score || a.members[0].localeCompare(b.members[0]));

  const pathToUrsi = new Map();
  const usedIds = new Set();
  let nextRoot = 1;

  const allocRoot = (p) => {
    const id = String(nextRoot++);
    usedIds.add(id);
    pathToUrsi.set(p, id);
    return id;
  };
  const allocSuffix = (targetId, p, startCode, endCode) => {
    const parsed = parseUrsiId(targetId);
    if (!parsed) return null;
    for (let c = startCode; c <= endCode; c++) {
      const cand = `${parsed.stem}${String.fromCharCode(c)}`;
      if (!usedIds.has(cand)) {
        usedIds.add(cand);
        pathToUrsi.set(p, cand);
        return cand;
      }
    }
    return null;
  };
  const assignCongenersOf = (p, id) => {
    for (const cong of [...(congenersMap.get(p) || [])].sort()) {
      if (!pathToUrsi.has(cong)) allocSuffix(id, cong, 97, 122);
    }
  };

  for (const { members } of communities) {
    const hub = members.find((m) => !pathToUrsi.has(m));
    if (!hub) continue;
    const hubId = allocRoot(hub);
    assignCongenersOf(hub, hubId);

    // Order remaining community members in O(E + V) by maintaining a frontier of linked candidates.
    const remainingSet = new Set(members.filter((m) => !pathToUrsi.has(m)));
    const bestLink = new Map();
    const frontier = new Set();
    const updateNeighbors = (placedFile) => {
      for (const [n, w] of adj.get(placedFile) || []) {
        if (!remainingSet.has(n)) continue;
        frontier.add(n);
        const cur = bestLink.get(n);
        if (!cur || w > cur.w) bestLink.set(n, { w, anchor: placedFile });
      }
    };
    updateNeighbors(hub);
    let currentRootId = hubId;
    while (remainingSet.size) {
      let nextFile = null;
      let bestW = -1;
      for (const cand of frontier) {
        const linkInfo = bestLink.get(cand);
        const w = linkInfo ? linkInfo.w : 0;
        if (w > bestW) {
          bestW = w;
          nextFile = cand;
        }
      }
      if (!nextFile) nextFile = remainingSet.values().next().value;
      remainingSet.delete(nextFile);
      frontier.delete(nextFile);
      if (pathToUrsi.has(nextFile)) continue;
      let assigned = allocSuffix(currentRootId, nextFile, 65, 90);
      if (!assigned) {
        assigned = allocRoot(nextFile);
        currentRootId = assigned;
      }
      updateNeighbors(nextFile);
      assignCongenersOf(nextFile, assigned);
    }
  }

  return [...pathToUrsi.entries()].map(([p, ursiId]) => ({ fileId: pathToId.get(p), path: p, ursiId }));
}
