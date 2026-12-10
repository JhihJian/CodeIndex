import path from 'node:path';
import { hashText, stableJson } from './hash.js';
import { resolveNativeTools, queryCscope } from './native-tools.js';

const FUNCTIONS = ['function', 'async_function', 'method'];
const TYPES = ['class', 'struct', 'interface', 'union', 'enum', 'typedef'];
const isNative = (symbol) => ['c', 'cpp'].includes(symbol?.language);
const normalize = (name) => String(name || '').replaceAll('::', '.').replaceAll('\\', '.').replace(/->/g, '.');
const leaf = (name) => normalize(name).split('.').at(-1);

/** Relations stay queryable without materializing millions of native edges in SQLite. */
export function attachRelations(index, options = {}) {
  const nativeCache = new Map();
  let nativeTools;
  let notices = [];
  const fileOffsets = index.db.prepare('SELECT line_offsets,line_count FROM files WHERE id=?');
  const maxRelations = options.maxRelations || 256;
  const statementModules = index.db.prepare("SELECT id FROM symbols WHERE file_id=? AND kind='module' LIMIT 1");
  function moduleFor(file) {
    const row = file && statementModules.get(file.internalId);
    return row ? index.getSymbol(row.id) : null;
  }
  function findSymbols(query, queryContext = null) {
    if (!queryContext?.symbolCache) return index.findSymbols(query);
    const key = `${queryContext.snapshotId}:${stableJson({ mode: 'symbols', query })}`;
    if (queryContext.symbolCache.has(key)) {
      queryContext.queryStats && (queryContext.queryStats.relationSymbolCacheHits = (queryContext.queryStats.relationSymbolCacheHits || 0) + 1);
      return queryContext.symbolCache.get(key);
    }
    queryContext.queryStats && (queryContext.queryStats.relationSymbolCacheMisses = (queryContext.queryStats.relationSymbolCacheMisses || 0) + 1);
    const result = index.findSymbols(query);
    queryContext.symbolCache.set(key, result);
    return result;
  }
  function remainingQueryTimeout(queryContext) {
    if (!queryContext?.deadline) return undefined;
    const remaining = Math.floor(queryContext.deadline - performance.now());
    if (remaining <= 0) throw Object.assign(new Error(`查询超过单条超时限制 ${queryContext.timeoutMs} ms`), { code: 'timeout' });
    return remaining;
  }

  function nativeRows(name, mode, queryContext = null) {
    if (!index.manifest.native?.files) return [];
    const cache = queryContext?.nativeCache || nativeCache;
    const key = `${queryContext?.snapshotId || index.manifest.snapshotId}:${mode}:${name}`;
    if (!cache.has(key)) {
      queryContext?.queryStats && (queryContext.queryStats.relationCacheMisses = (queryContext.queryStats.relationCacheMisses || 0) + 1);
      queryContext?.queryStats && (queryContext.queryStats.nativeCacheMisses = (queryContext.queryStats.nativeCacheMisses || 0) + 1);
      nativeTools ||= resolveNativeTools({ cscope: options.cscope, needsCtags: false });
      const nativeStarted = performance.now();
      let response;
      try {
        response = queryCscope({ snapshotDir: index.snapshotDir, treeRoot: path.join(index.snapshotDir, 'tree'),
          name: name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), mode, tools: nativeTools, limit: maxRelations,
          timeoutMs: remainingQueryTimeout(queryContext) });
      } finally {
        if (queryContext?.queryStats) {
          queryContext.queryStats.nativeQueryCount = (queryContext.queryStats.nativeQueryCount || 0) + 1;
          queryContext.queryStats.nativeQueryMs = (queryContext.queryStats.nativeQueryMs || 0) + performance.now() - nativeStarted;
        }
      }
      const capacity = queryContext?.nativeCacheLimit || 32;
      if (cache.size >= capacity) {
        cache.delete(cache.keys().next().value);
        queryContext?.queryStats && (queryContext.queryStats.nativeCacheEvictions = (queryContext.queryStats.nativeCacheEvictions || 0) + 1);
      }
      cache.set(key, response);
    } else {
      queryContext?.queryStats && (queryContext.queryStats.relationCacheHits = (queryContext.queryStats.relationCacheHits || 0) + 1);
      queryContext?.queryStats && (queryContext.queryStats.nativeCacheHits = (queryContext.queryStats.nativeCacheHits || 0) + 1);
    }
    const response = cache.get(key);
    if (response.truncated) notices.push(`原生 ${mode} 查询超过 ${maxRelations} 条，结果已截断。`);
    return response.rows;
  }
  function unique(items) { return items.length === 1 ? items[0] : null; }
  function targetFor(raw, source, queryContext = null) {
    if (['imports', 'includes'].includes(raw.type)) {
      const modulePath = raw.target_module_path || raw.target_name;
      const paths = [modulePath];
      if (raw.type === 'includes') paths.push(`include/${modulePath}`);
      else for (const extension of ['.py', '/__init__.py', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '/index.ts', '/index.js', '.java', '.go', '.php', '.phtml', '.rs', '/mod.rs', '/lib.rs']) paths.push(modulePath + extension);
      for (const candidate of paths) {
        const file = index.getFile(candidate);
        if (file) return moduleFor(file);
      }
      return null;
    }
    const kinds = ['inherits', 'implements'].includes(raw.type) ? TYPES
      : raw.type === 'references' ? ['macro', 'variable', 'field', ...FUNCTIONS, ...TYPES] : [...FUNCTIONS, ...TYPES];
    const name = raw.target_leaf || leaf(raw.target_name);
    const qualified = normalize(raw.target_normalized || raw.target_name);
    const namePrefix = qualified.slice(0, -(name.length + 1));
    const qualifiedSuffix = qualified.includes('.') && !/^(self|this|super)\./.test(qualified) ? qualified : undefined;
    const languages = isNative(source) ? ['c', 'cpp']
      : source?.language === 'python' ? ['python']
      : ['javascript', 'typescript'].includes(source?.language) ? ['javascript', 'typescript']
      : source?.language ? [source.language] : ['javascript', 'typescript'];
    const sameFile = findSymbols({ name, path: source?.path, kinds, qualifiedSuffix, languages, limit: 64 }, queryContext);
    if (!qualifiedSuffix && source?.scope) {
      const sameScope = sameFile.filter((symbol) => symbol.scope === source.scope || symbol.scope === source.qualifiedName);
      if (sameScope.length === 1) return sameScope[0];
    }
    if (sameFile.length) return unique(sameFile);
    if (qualifiedSuffix && source && !isNative(source)) {
      for (const base of [namePrefix.replaceAll('.', '/'), path.posix.join(path.posix.dirname(source.path), namePrefix.replaceAll('.', '/'))]) {
        for (const extension of ['.py', '.js', '.ts', '/__init__.py', '.java', '.go', '.php', '.rs', '/mod.rs']) {
          const candidatePath = base + extension;
          if (!index.getFile(candidatePath)) continue;
          const matching = findSymbols({ name, path: candidatePath, kinds, languages, limit: 2 }, queryContext);
          if (matching.length) return unique(matching);
        }
      }
    }
    return unique(findSymbols({ name, kinds, qualifiedSuffix, languages, limit: 2 }, queryContext));
  }
  function resolved(raw, queryContext = null, knownSource = null) {
    const source = knownSource || index.getSymbol(raw.source_id);
    const target = source && targetFor(raw, source, queryContext);
    return { ...raw, target_id: target?.symbolId || null,
      status: target ? 'resolved' : 'unresolved', confidence: target ? 0.8 : 0, origin: 'parser' };
  }
  function callsite(row, source, type, targetName, target = null) {
    const file = index.getFile(row.path);
    if (!file) throw new Error(`native relation file missing: ${row.path}`);
    const record = fileOffsets.get(file.internalId);
    if (row.line > record.line_count) throw new Error(`native relation span out of bounds: ${row.path}:${row.line}`);
    const offsets = Buffer.from(record.line_offsets);
    return { relation_id: `relation:${hashText(JSON.stringify([source.symbolId, type, targetName, row.path, row.line])).slice(0, 32)}`,
      source_id: source.symbolId, target_id: target?.symbolId || null, target_name: targetName, type,
      status: target ? 'resolved' : 'unresolved', confidence: target ? 0.6 : 0, origin: 'cscope',
      path: row.path, start_line: row.line, end_line: row.line, start_column: 0, end_column: null,
      start_byte: offsets.readUInt32LE((row.line - 1) * 4),
      end_byte: offsets.readUInt32LE(row.line * 4) - (row.line < record.line_count ? 1 : 0), blob_digest: file.digest };
  }
  function sourceAt(row, queryContext = null) {
    const found = findSymbols({ path: row.path, name: row.peer === '<global>' ? undefined : row.peer,
      line: row.line, kinds: FUNCTIONS, limit: 2 }, queryContext);
    return unique(found) || (row.peer === '<global>' ? moduleFor(index.getFile(row.path)) : null);
  }
  function nativeOutgoing(source, types, queryContext = null) {
    if (!isNative(source) || !FUNCTIONS.includes(source.kind)) return [];
    const result = [];
    for (const row of nativeRows(source.name, 'callees', queryContext)) {
      if (row.path !== source.path || row.line < source.sourceSpan.startLine || row.line > source.sourceSpan.endLine) continue;
      const macros = findSymbols({ name: row.peer, path: row.path, kinds: ['macro'], limit: 2 }, queryContext);
      const type = macros.length ? 'references' : 'calls';
      if (!types.includes(type)) continue;
      const target = macros.length ? unique(macros) : targetFor({ type, target_name: row.peer, target_leaf: row.peer }, source, queryContext);
      result.push(callsite(row, source, type, row.peer, target));
    }
    return result;
  }
  function nativeIncoming(target, types, queryContext = null) {
    if (!isNative(target)) return [];
    const type = types.includes('references') && !FUNCTIONS.includes(target.kind) ? 'references' : types.includes('calls') ? 'calls' : types.includes('references') ? 'references' : null;
    if (!type) return [];
    const mode = type === 'calls' ? 'callers' : 'references';
    const result = [];
    for (const row of nativeRows(target.name, mode, queryContext)) {
      if (type === 'references' && row.path === target.path && row.line === target.sourceSpan.startLine) continue;
      const source = sourceAt(row, queryContext);
      if (!source) continue;
      const selected = targetFor({ type, target_name: target.name, target_leaf: target.name }, source, queryContext);
      if (selected && selected.symbolId !== target.symbolId) continue;
      result.push(callsite(row, source, type, target.name, selected));
    }
    if (result.some((row) => row.status === 'unresolved')) notices.push('部分原生交叉引用按名称匹配，同名目标的归属尚未确定。');
    return result;
  }
  function limited(rows) {
    const uniqueRows = [...new Map(rows.map((row) => [row.relation_id, row])).values()];
    if (uniqueRows.length > maxRelations) notices.push(`关系超过 ${maxRelations} 条，结果已截断。`);
    return uniqueRows.slice(0, maxRelations);
  }
  index.getRelationsForSource = (id, types = ['calls'], queryContext = null) => {
    const relationKey = `${queryContext?.snapshotId || index.manifest.snapshotId}:${id}:${types.join(',')}`;
    if (queryContext?.relationResults?.has(relationKey)) {
      const cached = queryContext.relationResults.get(relationKey);
      for (const notice of cached.notices) notices.push(notice);
      queryContext.queryStats && (queryContext.queryStats.relationQueryCacheHits = (queryContext.queryStats.relationQueryCacheHits || 0) + 1);
      return cached.rows;
    }
    queryContext?.queryStats && (queryContext.queryStats.relationQueryCacheMisses = (queryContext.queryStats.relationQueryCacheMisses || 0) + 1);
    const beforeNotices = notices.length;
    const relationStarted = performance.now();
    const source = index.getSymbol(id);
    if (!source) return [];
    const stored = index.getRawRelationsForSource(id, types).map((row) => resolved(row, queryContext, source));
    const relationRows = nativeOutgoing(source, types, queryContext);
    const rows = limited([...stored, ...relationRows]);
    if (queryContext?.queryStats) {
      queryContext.queryStats.relationAssemblyMs = (queryContext.queryStats.relationAssemblyMs || 0) + performance.now() - relationStarted;
      queryContext.queryStats.sqlRelationRows = (queryContext.queryStats.sqlRelationRows || 0) + stored.length;
      queryContext.queryStats.nativeRelationRows = (queryContext.queryStats.nativeRelationRows || 0) + relationRows.length;
    }
    queryContext?.relationResults?.set(relationKey, { rows, notices: notices.slice(beforeNotices) });
    return rows;
  };
  index.getRelationsForTarget = (id, types = ['calls'], queryContext = null) => {
    const relationKey = `target:${queryContext?.snapshotId || index.manifest.snapshotId}:${id}:${types.join(',')}`;
    if (queryContext?.relationResults?.has(relationKey)) {
      const cached = queryContext.relationResults.get(relationKey);
      for (const notice of cached.notices) notices.push(notice);
      return cached.rows;
    }
    const beforeNotices = notices.length;
    const target = index.getSymbol(id);
    if (!target) return [];
    const modulePaths = [target.path, target.path.replace(/\.[^/.]+$/, ''), target.path.replace(/\/(?:__init__\.py|index\.[jt]s|mod\.rs|lib\.rs)$/, ''), target.path.replace(/^include\//, '')];
    const raw = target.kind === 'module'
      ? index.getRawRelationsForModule(modulePaths, types)
      : index.getRawRelationsForTargetLeaf(target.name, types);
    if (raw.length >= 4097) notices.push('SQL 关系候选超过 4096 条，当前结果可能不完整。');
    const stored = raw.map((row) => resolved(row, queryContext)).filter((row) => row.target_id === target.symbolId);
    const rows = limited([...stored, ...nativeIncoming(target, types, queryContext)]);
    queryContext?.relationResults?.set(relationKey, { rows, notices: notices.slice(beforeNotices) });
    return rows;
  };
  index.getRelationsForSymbols = (ids) => limited(ids.flatMap((id) => [
    ...index.getRelationsForSource(id, ['calls', 'references', 'imports', 'includes', 'inherits', 'implements']),
    ...index.getRelationsForTarget(id, ['calls', 'references', 'inherits', 'implements']),
  ]));
  index.iterStoredRelations = function* () {
    for (const row of index.iterRelations()) {
      const relation = resolved(row);
      yield { relationId: relation.relation_id, sourceId: relation.source_id, targetId: relation.target_id,
        targetName: relation.target_name, type: relation.type, status: relation.status, confidence: relation.confidence,
        sourceSpan: { path: relation.path, startLine: relation.start_line, endLine: relation.end_line,
          startColumn: relation.start_column, endColumn: relation.end_column,
          startByte: relation.start_byte, endByte: relation.end_byte, blobDigest: relation.blob_digest, snapshotId: index.manifest.snapshotId } };
    }
  };
  index.beginQuery = () => { notices = []; };
  index.queryNotices = () => [...new Set(notices)];
  return index;
}
