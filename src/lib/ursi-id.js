import path from 'node:path';

const MAX_FTS_REF_FILES = 50_000;
const MAX_FTS_REF_SYMBOLS = 2_000;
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

/**
 * Compute deterministic ursi-id topological coordinates for all files in a finalized SQLite store.
 * Combines imports, calls/inheritance, rare cross-file symbol references (via source_fts), and
 * source/test pairing into a linearized D[A-Z]*[a-z]? space.
 */
export function buildFileTopology(db) {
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

  // 4. Cross-file rare symbol references via source_fts (captures type/struct/constant refs across all languages).
  if (allPaths.length <= MAX_FTS_REF_FILES) {
    const rareNames = [];
    for (const [name, files] of symbolFiles) {
      if (name.length >= 6 && files.size >= 1 && files.size <= 4 && IDENTIFIER.test(name)) {
        rareNames.push(name);
      }
    }
    rareNames.sort((a, b) => b.length - a.length || a.localeCompare(b));
    const ftsStmt = db.prepare('SELECT rowid FROM source_fts WHERE source_fts MATCH ? LIMIT 10');
    for (const name of rareNames.slice(0, MAX_FTS_REF_SYMBOLS)) {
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

  // 5. Rare shared symbol definitions + lightweight directory affinity.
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

  // 6. Heavy-edge spanning spine + [A-Z] branches + [a-z] congeners.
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

  const totalWeight = (p) => {
    let sum = 0;
    for (const w of adj.get(p).values()) sum += w;
    return sum;
  };
  const seeds = [...allPaths].sort((a, b) => totalWeight(b) - totalWeight(a) || a.localeCompare(b));

  for (const seed of seeds) {
    if (pathToUrsi.has(seed)) continue;
    let current = seed;
    let currentId = allocRoot(current);
    assignCongenersOf(current, currentId);

    while (true) {
      const neighbors = [...adj.get(current).entries()]
        .filter(([n]) => !pathToUrsi.has(n))
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      if (!neighbors.length) break;
      const [best, bestWeight] = neighbors[0];
      if (bestWeight < 0.5) break;
      const bestId = allocRoot(best);
      assignCongenersOf(best, bestId);
      for (const [sec, secW] of neighbors.slice(1, 5)) {
        if (!pathToUrsi.has(sec) && secW >= 1.5) {
          const bId = allocSuffix(currentId, sec, 65, 90);
          if (bId) assignCongenersOf(sec, bId);
        }
      }
      current = best;
      currentId = bestId;
    }
  }

  return [...pathToUrsi.entries()].map(([p, ursiId]) => ({ fileId: pathToId.get(p), path: p, ursiId }));
}
