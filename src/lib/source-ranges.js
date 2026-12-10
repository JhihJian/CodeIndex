import fs from 'node:fs';
import path from 'node:path';
import { gitContext } from './git.js';
import { hashBytes, hashText, stableJson } from './hash.js';
import { scanRepository } from './fs.js';
import { assignmentMatches, buildSourceFactCatalog } from './source-facts.js';
import { createSemanticCache, resolveSemanticCalls } from './semantic-ts.js';

const FUNCTION_KINDS = ['function', 'async_function', 'method'];
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;
const MAX_DEPTH = 64;
const MAX_NODES = 10_000;

export class SourceRangeQueryError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SourceRangeQueryError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = {}) {
  throw new SourceRangeQueryError(code, message, details);
}

function count(context, key, amount = 1) {
  if (!context?.queryStats) return;
  context.queryStats[key] = (context.queryStats[key] || 0) + amount;
}

function cacheKey(context, value) {
  return `${context.snapshotId}:${stableJson(value)}`;
}

function checkExecution(context) {
  if (!context) return;
  if (context.signal?.aborted) fail('cancelled', '批量查询已取消');
  if (context.deadline !== null && performance.now() >= context.deadline) {
    fail('timeout', `查询超过单条超时限制 ${context.timeoutMs} ms`, { timeoutMs: context.timeoutMs });
  }
}

function normalizedPath(value) {
  if (typeof value !== 'string' || !value) return null;
  const candidate = value.replaceAll('\\', '/');
  if (path.posix.isAbsolute(candidate) || candidate.split('/').includes('..')) return null;
  const normalized = path.posix.normalize(candidate);
  return normalized === '.' || normalized.startsWith('../') ? null : normalized;
}

function normalizedName(value) {
  return String(value || '').replaceAll('::', '.').replaceAll('\\', '.');
}

function relationSort(a, b) {
  return String(a.path || '').localeCompare(String(b.path || ''))
    || (a.start_line || 0) - (b.start_line || 0)
    || (a.start_column || 0) - (b.start_column || 0)
    || String(a.type || '').localeCompare(String(b.type || ''))
    || String(a.target_name || '').localeCompare(String(b.target_name || ''))
    || String(a.relation_id || '').localeCompare(String(b.relation_id || ''));
}

function symbolSort(a, b) {
  return a.sourceSpan.startLine - b.sourceSpan.startLine
    || a.sourceSpan.endLine - b.sourceSpan.endLine
    || a.qualifiedName.localeCompare(b.qualifiedName)
    || a.symbolId.localeCompare(b.symbolId);
}

function entryCandidateDetails(candidates) {
  return candidates.map((symbol) => ({
    symbolId: symbol.symbolId,
    symbol: symbol.qualifiedName,
    path: symbol.path,
    line: symbol.sourceSpan.startLine,
    endLine: symbol.sourceSpan.endLine,
  }));
}

function findSymbols(index, query, context) {
  if (!context) return index.findSymbols(query);
  const key = cacheKey(context, { mode: 'symbols', query });
  if (context.symbolCache.has(key)) {
    count(context, 'symbolCacheHits');
    return context.symbolCache.get(key);
  }
  count(context, 'symbolCacheMisses');
  const result = index.findSymbols(query);
  context.symbolCache.set(key, result);
  return result;
}

function resolveEntry(index, entry = {}, context) {
  checkExecution(context);
  if (!entry || typeof entry !== 'object') fail('invalid_entry', 'entry 必须是对象');
  const filePath = entry.path === undefined ? undefined : normalizedPath(entry.path);
  if (entry.path !== undefined && !filePath) fail('invalid_entry', '入口 path 必须是规范化的仓库相对路径');
  const requestedName = entry.symbol ?? entry.name;
  const line = entry.line === undefined || entry.line === null ? undefined : Number(entry.line);
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) fail('invalid_entry', '入口 line 必须是正整数');
  if (filePath === undefined && requestedName === undefined && line === undefined) {
    fail('invalid_entry', '入口至少需要 path、symbol 或 line');
  }
  if (filePath === undefined && requestedName === undefined) {
    fail('invalid_entry', '仅凭 line 无法唯一确定入口，请同时提供 path 或 symbol');
  }

  let name;
  let qualifiedSuffix;
  if (requestedName !== undefined) {
    if (typeof requestedName !== 'string' || !requestedName.trim()) fail('invalid_entry', '入口 symbol 必须是非空字符串');
    const normalized = normalizedName(requestedName.trim());
    const parts = normalized.split('.');
    name = parts.at(-1);
    qualifiedSuffix = parts.length > 1 ? normalized : undefined;
  }
  const candidates = findSymbols(index, { path: filePath, name, line, qualifiedSuffix,
    kinds: FUNCTION_KINDS, limit: 256 }, context);
  const exact = qualifiedSuffix
    ? candidates.filter((symbol) => normalizedName(symbol.qualifiedName) === qualifiedSuffix)
    : candidates;
  if (!exact.length) {
    fail('entry_not_found', '入口函数不存在或不在指定源码位置内', { entry: { ...entry, path: filePath }, candidates: [] });
  }
  if (exact.length > 1) {
    fail('entry_ambiguous', '入口函数存在多个定义，无法唯一确定', { entry: { ...entry, path: filePath }, candidates: entryCandidateDetails(exact) });
  }
  return exact[0];
}

function sourceFor(index, filePath, cache, context) {
  const key = context ? cacheKey(context, { mode: 'source', path: filePath }) : filePath;
  if (cache.has(key)) {
    count(context, 'sourceCacheHits');
    return cache.get(key);
  }
  count(context, 'sourceCacheMisses');
  const file = index.getFile(filePath);
  if (!file) return null;
  const sourcePath = path.join(index.snapshotDir, 'source', file.digest);
  const readStarted = performance.now();
  const body = fs.readFileSync(sourcePath);
  const actual = hashBytes(body);
  if (actual !== file.digest) throw new Error(`source-digest:${filePath}`);
  const source = body.toString('utf8');
  count(context, 'sourceReadCount');
  count(context, 'sourceReadBytes', body.byteLength);
  count(context, 'sourceReadMs', performance.now() - readStarted);
  const result = { file, source, lines: null };
  cache.set(key, result);
  return result;
}

function sourceLines(cached) {
  return cached.lines || (cached.lines = cached.source.split(/\n/));
}

function pointerShape(targetName) {
  const value = String(targetName || '').replaceAll(/\s+/g, '');
  const base = /^[A-Za-z_$][\w$]*/u.exec(value)?.[0];
  if (!base) return null;
  const properties = [...value.matchAll(/(?:\.|->)([A-Za-z_$][\w$]*)/gu)].map((match) => match[1]);
  return { base, property: properties.at(-1) || null,
    selector: [...value.matchAll(/\[([^\]\n]+)\]/gu)].map((match) => match[1].replaceAll(/\s+/g, '')).join('|') || null };
}

function pointerShapeFor(relation, sourceCache, index, context) {
  const direct = pointerShape(relation.target_name);
  if (direct?.property) return direct;
  const source = sourceFor(index, relation.path, sourceCache, context);
  if (!source) return direct;
  const lines = sourceLines(source);
  const line = lines[Math.max(0, (relation.start_line || 1) - 1)] || '';
  const expressions = [...line.matchAll(/([A-Za-z_$][\w$]*(?:(?:\s*(?:->|\.)\s*[A-Za-z_$][\w$]*)|(?:\s*\[[^\]\n]+\]))*)\s*\(/gu)];
  const matching = expressions.find((match) => match[0].endsWith(`${relation.target_name}(`));
  return matching ? pointerShape(matching[1]) : direct;
}

function lineAt(source, offset) {
  let line = 1;
  for (let index = source.indexOf('\n'); index >= 0 && index < offset; index = source.indexOf('\n', index + 1)) line++;
  return line;
}

function functionCandidates(index, name, languages = ['c', 'cpp'], context) {
  if (!IDENTIFIER.test(name)) return [];
  return findSymbols(index, { name, kinds: FUNCTION_KINDS, languages, limit: 128 }, context);
}

function sourceFiles(index) {
  return [...index.iterFiles()].filter((file) => ['c', 'cpp'].includes(file.language)).sort((a, b) => a.path.localeCompare(b.path));
}

function pointerAssignments(index, relation, sourceCache, filesCache, context) {
  const target = pointerShapeFor(relation, sourceCache, index, context);
  if (!target) return { assignments: [], reason: '调用目标不是可识别的函数指针表达式' };
  if (!target?.property && !target?.selector) return { assignments: [], reason: '当前索引无法确认该普通标识符是函数指针' };
  const catalog = filesCache.sourceFacts || (filesCache.sourceFacts = buildSourceFactCatalog(index, {
    sourceFor: (filePath) => sourceFor(index, filePath, sourceCache, context),
    sourceFiles: () => sourceFiles(index), checkExecution: () => checkExecution(context), count: (key, amount) => count(context, key, amount),
  }));
  const assignments = (catalog.assignmentsByBase.get(target.base) || []).filter((candidate) => assignmentMatches(target, candidate))
    .map(({ file, line, name }) => ({ file, line, name }));
  return assignments.length ? { assignments } : { assignments: [], reason: '当前索引未确认该函数指针字段的注册赋值' };
}

function registrationCandidates(index, relation, sourceCache, context) {
  const name = String(relation.target_name || '');
  if (!/(?:register|handler|callback)/iu.test(name) || !IDENTIFIER.test(name)) return { candidates: [], reason: null };
  const source = sourceFor(index, relation.path, sourceCache, context);
  if (!source) return { candidates: [], reason: '注册调用所在源码不在当前索引中' };
  const lines = sourceLines(source);
  const start = Math.max(0, (relation.start_line || 1) - 1);
  const callText = lines.slice(start, Math.min(lines.length, start + 8)).join('\n');
  const call = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(([\\s\\S]*?)\\)`).exec(callText);
  if (!call) return { candidates: [], reason: '无法从注册调用位置提取参数' };
  const identifiers = [...call[1].matchAll(/\b[A-Za-z_$][\w$]*\b/gu)].map((match) => match[0]);
  const excluded = new Set([name, 'NULL', 'nullptr', 'true', 'false', 'void', 'const', 'static']);
  const candidates = [];
  for (const identifier of identifiers) {
    if (excluded.has(identifier)) continue;
    candidates.push(...functionCandidates(index, identifier, ['c', 'cpp'], context));
  }
  const unique = [...new Map(candidates.map((candidate) => [candidate.symbolId, candidate])).values()];
  if (unique.length === 1) return { candidates: unique };
  return { candidates: [], reason: unique.length ? '注册调用中存在多个可能的函数目标' : '注册调用参数没有唯一对应的函数定义' };
}

function registeredTargets(index, relation, sourceCache, filesCache, context) {
  const shape = pointerShapeFor(relation, sourceCache, index, context);
  if (shape?.property !== 'func') return [];
  if (filesCache.registeredTargets) return filesCache.registeredTargets;
  const catalog = filesCache.sourceFacts || (filesCache.sourceFacts = buildSourceFactCatalog(index, {
    sourceFor: (filePath) => sourceFor(index, filePath, sourceCache, context),
    sourceFiles: () => sourceFiles(index), checkExecution: () => checkExecution(context), count: (key, amount) => count(context, key, amount),
  }));
  const candidatesByName = new Map();
  const targets = new Map();
  const uniqueFunctions = (name) => {
    if (!IDENTIFIER.test(name)) return [];
    if (!candidatesByName.has(name)) candidatesByName.set(name, functionCandidates(index, name, ['c', 'cpp'], context));
    return candidatesByName.get(name);
  };
  for (const identifier of catalog.registrationIdentifiers) {
    const functions = uniqueFunctions(identifier);
    if (functions.length !== 1) continue;
    targets.set(functions[0].symbolId, functions[0]);
  }
  filesCache.registeredTargets = [...targets.values()].sort((a, b) => a.path.localeCompare(b.path)
    || a.sourceSpan.startLine - b.sourceSpan.startLine || a.symbolId.localeCompare(b.symbolId));
  return filesCache.registeredTargets;
}

function resolveIndirect(index, relation, sourceCache, filesCache, context) {
  const key = context ? cacheKey(context, { mode: 'indirect', relation: relation.relation_id, path: relation.path,
    line: relation.start_line, target: relation.target_name, type: relation.type }) : null;
  if (key && context.indirectResults.has(key)) {
    count(context, 'indirectCacheHits');
    return context.indirectResults.get(key);
  }
  count(context, 'indirectCacheMisses');
  const direct = relation.target_id ? index.getSymbol(relation.target_id) : null;
  const registration = registrationCandidates(index, relation, sourceCache, context);
  const registered = registration.candidates;
  if (registered.length) {
    const result = { targets: registered, reason: null };
    if (key) context.indirectResults.set(key, result);
    return result;
  }
  const callbackTargets = registeredTargets(index, relation, sourceCache, filesCache, context);
  if (callbackTargets.length) {
    const result = { targets: callbackTargets, reason: null };
    if (key) context.indirectResults.set(key, result);
    return result;
  }
  let assignments = null;
  let targets = [];
  if (!direct) {
    assignments = pointerAssignments(index, relation, sourceCache, filesCache, context);
    const symbols = assignments.assignments.flatMap((assignment) => functionCandidates(index, assignment.name, ['c', 'cpp'], context));
    targets = [...new Map(symbols.map((symbol) => [symbol.symbolId, symbol])).values()];
    if (targets.length !== 1) targets = [];
  }
  let reason = null;
  if (!targets.length && !direct) {
    const target = pointerShapeFor(relation, sourceCache, index, context);
    if (registration.reason) {
      reason = registration.reason;
    } else if (!target?.property && !assignments?.assignments.length) {
      reason = '目标函数不在当前索引中或存在多个定义';
    } else if (!assignments?.assignments.length) {
      reason = assignments?.reason;
    } else {
      const symbols = [...new Map(assignments.assignments.flatMap((assignment) => functionCandidates(index, assignment.name, ['c', 'cpp'], context))
        .map((symbol) => [symbol.symbolId, symbol])).values()];
      reason = symbols.length > 1 ? '函数指针赋值对应多个函数定义，无法唯一确认目标' : '函数指针赋值目标不在当前索引中';
    }
  }
  const result = { targets, reason };
  if (key) context.indirectResults.set(key, result);
  return result;
}

function verifyRepository(index, repository) {
  if (repository === undefined || repository === null) return;
  let root;
  try { root = fs.realpathSync(repository); }
  catch { fail('repository_not_found', `仓库不存在：${repository}`); }
  if (root !== index.manifest.repositoryPath) {
    fail('repository_mismatch', '入口仓库与当前索引快照不一致', { repository: root, indexedRepository: index.manifest.repositoryPath });
  }
  const currentGit = gitContext(root);
  const expectedGit = index.manifest.git || {};
  if (expectedGit.revision && currentGit.revision && expectedGit.revision !== currentGit.revision) {
    fail('index_stale', '当前仓库提交已变化，索引快照已过期', { indexedRevision: expectedGit.revision, currentRevision: currentGit.revision });
  }
  if (expectedGit.dirty || currentGit.dirty || !expectedGit.revision || !currentGit.revision) {
    const config = index.manifest.buildConfig || {};
    const scan = scanRepository(root, { maxFileBytes: config.maxFileBytes || 5 * 1024 * 1024,
      retainSource: false, excludedRoots: index.storeRoot ? [index.storeRoot] : [] });
    const digest = hashText(stableJson(scan.files.map(({ path: filePath, digest, language }) => ({ path: filePath, digest, language }))));
    if (digest !== index.manifest.contentDigest) {
      fail('index_stale', '当前仓库源码已变化，索引快照已过期', { indexedContentDigest: index.manifest.contentDigest, currentContentDigest: digest });
    }
  }
}

function fallbackCalls(index, symbol, sourceCache, context) {
  if (!['c', 'cpp'].includes(symbol.language)) return [];
  const key = context ? cacheKey(context, { mode: 'fallback', symbolId: symbol.symbolId, path: symbol.path,
    startLine: symbol.sourceSpan.startLine, endLine: symbol.sourceSpan.endLine }) : null;
  if (key && context.fallbackResults.has(key)) {
    count(context, 'fallbackCacheHits');
    return context.fallbackResults.get(key);
  }
  count(context, 'fallbackCacheMisses');
  const cached = sourceFor(index, symbol.path, sourceCache, context);
  const source = cached?.source;
  if (!source) return [];
  const lines = sourceLines(cached);
  const start = lines.slice(0, Math.max(0, symbol.sourceSpan.startLine - 1)).join('\n').length
    + (symbol.sourceSpan.startLine > 1 ? 1 : 0);
  const end = lines.slice(0, symbol.sourceSpan.endLine).join('\n').length;
  const body = source.slice(start, end);
  const sanitized = body
    .replace(/\/\*[\s\S]*?\*\//g, (value) => value.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (value) => value.replace(/[^\n]/g, ' '))
    .replace(/"(?:\\[^\n]|[^"\\\n])*"/g, (value) => value.replace(/[^\n]/g, ' '))
    .replace(/'(?:\\[^\n]|[^'\\\n])*'/g, (value) => value.replace(/[^\n]/g, ' '));
  const ignored = new Set(['if', 'for', 'while', 'switch', 'sizeof', 'return', 'catch']);
  const result = [];
  const seen = new Set();
  for (const match of sanitized.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/gu)) {
    const name = match[1];
    if (ignored.has(name) || seen.has(`${name}:${match.index}`)) continue;
    const candidates = findSymbols(index, { name, kinds: FUNCTION_KINDS, languages: ['c', 'cpp'], limit: 128 }, context);
    if (candidates.length !== 1) continue;
    seen.add(`${name}:${match.index}`);
    const target = candidates[0];
    const line = symbol.sourceSpan.startLine + lineAt(body, match.index) - 1;
    result.push({ relation_id: `relation:${hashText(JSON.stringify([symbol.symbolId, 'calls', target.symbolId, line])).slice(0, 32)}`,
      source_id: symbol.symbolId, target_id: target.symbolId, target_name: name, type: 'calls', status: 'resolved', confidence: 0.7,
      origin: 'source-fallback', path: symbol.path, start_line: line, end_line: line, start_column: 0, end_column: null });
  }
  if (key) context.fallbackResults.set(key, result);
  return result;
}

function mergeRelations(relations) {
  return [...new Map(relations.map((relation) => [
    `${relation.path}:${relation.start_line}:${relation.target_name}:${relation.type}`, relation,
  ])).values()];
}

function unresolved(relation, reason) {
  return { path: relation.path, line: relation.start_line, symbol: relation.target_name || '<unknown>', reason,
    relationId: relation.relation_id, status: relation.status || 'unresolved' };
}

function addLocation(locations, symbol, callsite = null) {
  const pathName = symbol?.path || callsite?.path;
  if (!pathName) return;
  const current = locations.get(pathName) || { path: pathName, lineStart: Number.MAX_SAFE_INTEGER, lineEnd: 0, symbols: new Map(), firstSeen: locations.size };
  if (symbol) {
    current.lineStart = Math.min(current.lineStart, symbol.sourceSpan.startLine);
    current.lineEnd = Math.max(current.lineEnd, symbol.sourceSpan.endLine);
    current.symbols.set(symbol.symbolId, symbol);
  }
  if (callsite?.path === pathName) {
    current.lineStart = Math.min(current.lineStart, callsite.start_line || 1);
    current.lineEnd = Math.max(current.lineEnd, callsite.end_line || callsite.start_line || 1);
  }
  locations.set(pathName, current);
}

export function querySourceRanges(index, request = {}, internal = {}) {
  if (!index?.manifest?.snapshotId) fail('invalid_index', '当前对象不是可查询的 CodeIndex 快照');
  const input = request && typeof request === 'object' ? request : {};
  if (input.snapshotId !== undefined && input.snapshotId !== index.manifest.snapshotId) {
    fail('snapshot_mismatch', '指定的源码快照与当前索引不一致', { requested: input.snapshotId, actual: index.manifest.snapshotId });
  }
  if (input.indexVersion !== undefined && input.indexVersion !== index.manifest.schema) {
    fail('index_version_mismatch', '指定的索引版本与当前索引不一致', { requested: input.indexVersion, actual: index.manifest.schema });
  }
  if (input.parserVersion !== undefined && input.parserVersion !== index.manifest.parserVersion) {
    fail('parser_version_mismatch', '指定的解析器版本与当前索引不一致', { requested: input.parserVersion, actual: index.manifest.parserVersion });
  }
  if (!internal.context?.repositoryVerified) verifyRepository(index, input.repository);
  const context = internal.context || null;
  checkExecution(context);
  const maxDepth = input.maxDepth === undefined ? MAX_DEPTH : Number(input.maxDepth);
  const maxNodes = input.maxNodes === undefined ? MAX_NODES : Number(input.maxNodes);
  const direction = input.direction === undefined ? 'downstream' : String(input.direction);
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) fail('invalid_limit', 'maxDepth 必须是非负整数');
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) fail('invalid_limit', 'maxNodes 必须是正整数');
  if (!['downstream', 'upstream', 'both'].includes(direction)) {
    fail('invalid_direction', 'direction 必须是 downstream、upstream 或 both');
  }
  index.beginQuery?.();
  const entryStarted = performance.now();
  const entry = resolveEntry(index, input.entry, context);
  count(context, 'entryResolutionMs', performance.now() - entryStarted);
  const locations = new Map();
  const symbols = new Map([[entry.symbolId, entry]]);
  const visited = new Set([entry.symbolId]);
  const queue = [{ symbol: entry, depth: 0 }];
  const unresolvedRows = new Map();
  const traversalStarted = performance.now();
  const sourceCache = context?.sourceCache || new Map();
  const filesCache = context?.filesCache || { value: null };
  const semantic = Boolean(input.semantic);
  const semanticCache = context?.semanticCache || (semantic ? createSemanticCache() : null);
  addLocation(locations, entry);

  const addUnresolved = (relation, reason) => {
    const item = unresolved(relation, reason);
    unresolvedRows.set(`${item.path}:${item.line}:${item.symbol}:${item.reason}`, item);
  };
  const visitNeighbor = (target, relation, depth) => {
    if (visited.has(target.symbolId)) {
      addLocation(locations, target, relation);
      return;
    }
    if (depth >= maxDepth) {
      addLocation(locations, target, relation);
      visited.add(target.symbolId);
      symbols.set(target.symbolId, target);
      addUnresolved(relation, `达到最大递归深度 ${maxDepth}`);
      return;
    }
    if (symbols.size >= maxNodes) {
      addUnresolved(relation, `达到最大节点数 ${maxNodes}`);
      return;
    }
    addLocation(locations, target, relation);
    visited.add(target.symbolId);
    symbols.set(target.symbolId, target);
    queue.push({ symbol: target, depth: depth + 1 });
  };
  while (queue.length) {
    checkExecution(context);
    const current = queue.shift();
    count(context, 'nodesVisited');
    if (direction === 'downstream' || direction === 'both') {
      const fallbackStarted = performance.now();
      const fallback = fallbackCalls(index, current.symbol, sourceCache, context);
      count(context, 'fallbackMs', performance.now() - fallbackStarted);
      const relations = mergeRelations([
        ...index.getRelationsForSource(current.symbol.symbolId, ['calls'], context),
        ...fallback,
      ]).sort(relationSort);
      count(context, 'relationsVisited', relations.length);
      const resolvedByRelation = new Map();
      const pendingSemantic = [];
      const isJsTs = ['javascript', 'typescript'].includes(current.symbol.language);
      for (const relation of relations) {
        checkExecution(context);
        addLocation(locations, null, relation);
        let targets = relation.target_id ? [index.getSymbol(relation.target_id)].filter(Boolean) : [];
        let indirect = { targets: [], reason: null };
        if (!isJsTs) {
          const inferenceStarted = performance.now();
          indirect = resolveIndirect(index, relation, sourceCache, filesCache, context);
          count(context, 'indirectTargetMs', performance.now() - inferenceStarted);
          if (indirect.targets.length) targets.push(...indirect.targets);
        }
        targets = [...new Map(targets.map((target) => [target.symbolId, target])).values()];
        resolvedByRelation.set(relation, { targets, indirect });
        if (!targets.length && semantic && isJsTs) pendingSemantic.push(relation);
      }
      const semanticOutcomes = pendingSemantic.length
        ? resolveSemanticCalls(index, current.symbol.path, pendingSemantic, {
          readSnapshot: (filePath) => sourceFor(index, filePath, sourceCache, context)?.source ?? null,
          findSymbols: (query) => findSymbols(index, query, context),
          cache: semanticCache,
          stats: context?.queryStats || null,
        })
        : null;
      for (const relation of relations) {
        checkExecution(context);
        const entryData = resolvedByRelation.get(relation);
        let targets = entryData.targets;
        let semanticOutcome = null;
        if (!targets.length && semanticOutcomes) {
          semanticOutcome = semanticOutcomes.get(relation.relation_id || `${relation.start_line}:${relation.target_name}`) || null;
          if (semanticOutcome?.status === 'resolved' && semanticOutcome.targets?.length) {
            targets = semanticOutcome.targets;
          }
        }
        if (!targets.length) {
          const reasonStarted = performance.now();
          if (semanticOutcome?.status === 'external') {
            addUnresolved({ ...relation, status: 'external' }, semanticOutcome.reason);
          } else {
            addUnresolved(relation, entryData.indirect.reason || '目标函数不在当前索引中或存在多个定义');
          }
          count(context, 'indirectReasonMs', performance.now() - reasonStarted);
          continue;
        }
        for (const target of targets) visitNeighbor(target, relation, current.depth);
      }
    }
    if (direction === 'upstream' || direction === 'both') {
      const incoming = index.getRelationsForTarget(current.symbol.symbolId, ['calls'], context)
        .slice()
        .sort(relationSort);
      count(context, 'relationsVisited', incoming.length);
      for (const relation of incoming) {
        checkExecution(context);
        addLocation(locations, null, relation);
        const caller = relation.source_id ? index.getSymbol(relation.source_id) : null;
        if (!caller) continue;
        visitNeighbor(caller, relation, current.depth);
      }
    }
  }
  count(context, 'traversalMs', performance.now() - traversalStarted);

  for (const notice of index.queryNotices?.() || []) {
    const marker = { path: entry.path, start_line: entry.sourceSpan.startLine, end_line: entry.sourceSpan.startLine,
      target_name: entry.name, relation_id: null, status: 'truncated' };
    addUnresolved(marker, notice);
  }
  const ranges = [...locations.values()].map((location) => ({
    path: location.path,
    line_start: location.lineStart,
    line_end: location.lineEnd,
    symbols: [...location.symbols.values()].sort(symbolSort).map((symbol) => symbol.name),
    firstSeen: location.firstSeen,
  }));
  ranges.sort((a, b) => (a.path === entry.path ? -1 : b.path === entry.path ? 1 : a.firstSeen - b.firstSeen || a.path.localeCompare(b.path))
    || a.line_start - b.line_start);
  for (const range of ranges) delete range.firstSeen;
  return {
    entry: { path: entry.path, symbol: input.entry?.symbol || input.entry?.name || entry.name, line: input.entry?.line ?? entry.sourceSpan.startLine },
    related_source_ranges: ranges,
    unresolved: [...unresolvedRows.values()].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.symbol.localeCompare(b.symbol) || a.reason.localeCompare(b.reason)),
    source_ref: { snapshotId: index.manifest.snapshotId, revision: index.manifest.git?.revision || null,
      repositoryId: index.manifest.repositoryId, indexVersion: index.manifest.schema, parserVersion: index.manifest.parserVersion },
  };
}

function normalizedBatchRequest(row, index) {
  if (!row || typeof row !== 'object') fail('invalid_batch_request', '批量输入行必须是对象');
  const nested = row.request && typeof row.request === 'object' ? row.request : row;
  const queryId = row.query_id ?? row.queryId;
  const entryId = row.entry_id ?? row.entryId;
  if (typeof queryId !== 'string' || !queryId) fail('invalid_batch_request', 'query_id 必须是非空字符串');
  if (typeof entryId !== 'string' || !entryId) fail('invalid_batch_request', 'entry_id 必须是非空字符串', { queryId });
  const entry = row.entry ?? nested.entry;
  const repository = row.repository ?? nested.repository;
  const snapshotId = row.snapshot_id ?? row.snapshotId ?? nested.snapshot_id ?? nested.snapshotId;
  const indexVersion = row.index_version ?? row.indexVersion ?? nested.index_version ?? nested.indexVersion;
  const parserVersion = row.parser_version ?? row.parserVersion ?? nested.parser_version ?? nested.parserVersion;
  const maxDepth = row.max_depth ?? row.maxDepth ?? nested.max_depth ?? nested.maxDepth;
  const maxNodes = row.max_nodes ?? row.maxNodes ?? nested.max_nodes ?? nested.maxNodes;
  const timeoutMs = row.timeout_ms ?? row.timeoutMs ?? nested.timeout_ms ?? nested.timeoutMs;
  const semantic = row.semantic ?? nested.semantic;
  const direction = row.direction ?? nested.direction;
  return { queryId, entryId, attempt: row.attempt ?? null,
    request: { entry, repository: repository ?? null, snapshotId: snapshotId ?? index.manifest.snapshotId,
      indexVersion: indexVersion ?? index.manifest.schema, parserVersion: parserVersion ?? index.manifest.parserVersion,
      maxDepth: maxDepth === undefined ? null : Number(maxDepth), maxNodes: maxNodes === undefined ? null : Number(maxNodes),
      timeoutMs: timeoutMs === undefined ? null : Number(timeoutMs),
      ...(semantic !== undefined ? { semantic: Boolean(semantic) } : {}),
      ...(direction !== undefined ? { direction: String(direction) } : {}) } };
}

function validateBatchRequests(index, requests, options) {
  if (!Array.isArray(requests)) fail('invalid_batch_request', '批量请求必须是数组');
  const normalized = requests.map((row) => normalizedBatchRequest(row, index));
  if (options.repository !== undefined) {
    for (const item of normalized) if (item.request.repository === null) item.request.repository = options.repository;
  }
  const queryIds = new Set();
  for (const item of normalized) {
    if (queryIds.has(item.queryId)) fail('duplicate_query_id', `query_id 重复：${item.queryId}`);
    queryIds.add(item.queryId);
  }
  const expectedSnapshot = options.snapshotId ?? index.manifest.snapshotId;
  const expectedIndexVersion = options.indexVersion ?? index.manifest.schema;
  const expectedParserVersion = options.parserVersion ?? index.manifest.parserVersion;
  for (const item of normalized) {
    if (item.request.snapshotId !== expectedSnapshot) fail('snapshot_mismatch', '批量请求混用了不同源码快照', { queryId: item.queryId, requested: item.request.snapshotId, actual: expectedSnapshot });
    if (item.request.indexVersion !== expectedIndexVersion) fail('index_version_mismatch', '批量请求混用了不同索引版本', { queryId: item.queryId, requested: item.request.indexVersion, actual: expectedIndexVersion });
    if (item.request.parserVersion !== expectedParserVersion) fail('parser_version_mismatch', '批量请求混用了不同解析器版本', { queryId: item.queryId, requested: item.request.parserVersion, actual: expectedParserVersion });
  }
  return { normalized, expectedSnapshot, expectedIndexVersion, expectedParserVersion };
}

function batchError(error) {
  return { code: error.code || 'query_failed', message: error.message, details: error.details || {} };
}

function isTimeoutError(error) {
  return error?.code === 'timeout' || error?.code === 'native_timeout' || /timeout|timed out|ETIMEDOUT/iu.test(error?.message || '') || /timeout/i.test(error?.code || '');
}

export function querySourceRangesBatch(index, requests = [], options = {}) {
  if (!index?.manifest?.snapshotId) fail('invalid_index', '当前对象不是可查询的 CodeIndex 快照');
  const inputOptions = options && typeof options === 'object' ? options : {};
  const nativeCacheLimit = inputOptions.nativeCacheLimit === undefined ? 32 : Number(inputOptions.nativeCacheLimit);
  if (!Number.isSafeInteger(nativeCacheLimit) || nativeCacheLimit < 1) fail('invalid_limit', 'nativeCacheLimit 必须是正整数');
  const validation = validateBatchRequests(index, requests, inputOptions);
  if (inputOptions.repository !== undefined) verifyRepository(index, inputOptions.repository);
  const repositories = new Set();
  for (const item of validation.normalized) {
    if (item.request.repository !== null) {
      verifyRepository(index, item.request.repository);
      repositories.add(fs.realpathSync(item.request.repository));
    }
  }
  if (repositories.size > 1) fail('repository_mismatch', '批量请求混用了不同源码仓库');
  const context = { snapshotId: validation.expectedSnapshot, repositoryVerified: true,
    sourceCache: new Map(), symbolCache: new Map(), relationResults: new Map(), indirectResults: new Map(), fallbackResults: new Map(), filesCache: { value: null }, nativeCache: new Map(), nativeCacheLimit,
    semanticCache: createSemanticCache(),
    signal: inputOptions.signal || null, timeoutMs: null, deadline: null, queryStats: null };
  const started = performance.now();
  const results = [];
  try {
    for (const item of validation.normalized) {
      const queryStarted = performance.now();
      const timeoutMs = item.request.timeoutMs ?? inputOptions.timeoutMs ?? null;
      context.timeoutMs = timeoutMs;
      context.deadline = timeoutMs === null ? null : queryStarted + timeoutMs;
      context.queryStats = {};
      let result;
      let error = null;
      try {
        if (timeoutMs !== null && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) fail('invalid_limit', 'timeoutMs 必须是非负有限数');
        result = querySourceRanges(index, { ...item.request,
          semantic: item.request.semantic ?? Boolean(inputOptions.semantic),
          direction: item.request.direction ?? inputOptions.direction,
          maxDepth: item.request.maxDepth === null ? undefined : item.request.maxDepth,
          maxNodes: item.request.maxNodes === null ? undefined : item.request.maxNodes }, { context });
      } catch (caught) {
        if (!caught.code && /timeout|timed out|ETIMEDOUT/iu.test(caught.message || '')) caught.code = 'outer_tool_timeout';
        error = caught;
      }
      const queryExecutionMs = performance.now() - queryStarted;
      const serializationStarted = performance.now();
      const sourceRef = result?.source_ref || { snapshotId: validation.expectedSnapshot, revision: index.manifest.git?.revision || null,
        repositoryId: index.manifest.repositoryId, indexVersion: validation.expectedIndexVersion, parserVersion: validation.expectedParserVersion };
      const row = { query_id: item.queryId, entry_id: item.entryId, attempt: item.attempt, request: item.request,
        status: error ? (error.code === 'cancelled' || isTimeoutError(error) ? 'failed' : 'error') : 'success',
        error_code: error ? (error.code || 'query_failed') : null, exit_code: error ? 1 : 0,
        duration_ms: Math.round(performance.now() - queryStarted),
        timing: { query_execution_ms: queryExecutionMs, cache_wait_ms: 0, error_ms: error ? queryExecutionMs : 0, serialization_ms: 0,
          phases: { entry_resolution_ms: context.queryStats.entryResolutionMs || 0,
            traversal_ms: context.queryStats.traversalMs || 0, fallback_ms: context.queryStats.fallbackMs || 0,
            indirect_target_ms: context.queryStats.indirectTargetMs || 0, indirect_reason_ms: context.queryStats.indirectReasonMs || 0,
            relation_assembly_ms: context.queryStats.relationAssemblyMs || 0, native_query_ms: context.queryStats.nativeQueryMs || 0,
            source_read_ms: context.queryStats.sourceReadMs || 0, source_fact_build_ms: context.queryStats.sourceFactBuildMs || 0,
            semantic_ms: context.queryStats.semanticMs || 0 } },
        resource: { nodes_visited: context.queryStats.nodesVisited || 0, relations_visited: context.queryStats.relationsVisited || 0,
          related_source_ranges: result?.related_source_ranges?.length || 0, unresolved: result?.unresolved?.length || 0,
          native_queries: context.queryStats.nativeQueryCount || 0, native_cache_hits: context.queryStats.nativeCacheHits || 0,
          native_cache_misses: context.queryStats.nativeCacheMisses || 0, native_cache_evictions: context.queryStats.nativeCacheEvictions || 0,
          sql_relation_rows: context.queryStats.sqlRelationRows || 0,
          native_relation_rows: context.queryStats.nativeRelationRows || 0, source_reads: context.queryStats.sourceReadCount || 0,
          source_read_bytes: context.queryStats.sourceReadBytes || 0, source_scan_files: context.queryStats.sourceScanFiles || 0,
          source_scan_bytes: context.queryStats.sourceScanBytes || 0,
          semantic_queries: context.queryStats.semanticQueries || 0, semantic_resolved: context.queryStats.semanticResolved || 0,
          semantic_external: context.queryStats.semanticExternal || 0 },
        cache: { source_hits: context.queryStats.sourceCacheHits || 0, source_misses: context.queryStats.sourceCacheMisses || 0,
          symbol_hits: context.queryStats.symbolCacheHits || 0, symbol_misses: context.queryStats.symbolCacheMisses || 0,
          indirect_hits: context.queryStats.indirectCacheHits || 0, indirect_misses: context.queryStats.indirectCacheMisses || 0,
          fallback_hits: context.queryStats.fallbackCacheHits || 0, fallback_misses: context.queryStats.fallbackCacheMisses || 0,
          relation_symbol_hits: context.queryStats.relationSymbolCacheHits || 0, relation_symbol_misses: context.queryStats.relationSymbolCacheMisses || 0,
          relation_hits: (context.queryStats.relationCacheHits || 0) + (context.queryStats.relationQueryCacheHits || 0),
          relation_misses: (context.queryStats.relationCacheMisses || 0) + (context.queryStats.relationQueryCacheMisses || 0),
          semantic_hits: context.queryStats.semanticCacheHits || 0, semantic_misses: context.queryStats.semanticCacheMisses || 0 },
        source_ref: sourceRef, related_source_ranges: result?.related_source_ranges || [], unresolved: result?.unresolved || [], limitations: error?.details?.limitations || [] };
      if (error) row.error = batchError(error);
      JSON.stringify(row);
      row.timing.serialization_ms = performance.now() - serializationStarted;
      JSON.stringify(row);
      results.push(row);
    }
  } finally {
    context.sourceCache.clear();
    context.symbolCache.clear();
    context.relationResults.clear();
    context.fallbackResults.clear();
    context.indirectResults.clear();
    context.filesCache.value = null;
    context.filesCache.sourceFacts = null;
    context.filesCache.registeredTargets = null;
    context.nativeCache.clear();
    context.semanticCache.programs.clear();
    context.semanticCache.fileSymbols.clear();
    context.semanticCache.workspacePackages = null;
    context.queryStats = null;
  }
  const sum = (selector) => results.reduce((total, row) => total + selector(row), 0);
  return { results, source_ref: { snapshotId: validation.expectedSnapshot, revision: index.manifest.git?.revision || null,
    repositoryId: index.manifest.repositoryId, indexVersion: validation.expectedIndexVersion, parserVersion: validation.expectedParserVersion },
    metrics: { total_ms: performance.now() - started, query_count: results.length, native_cache_limit: nativeCacheLimit,
      cancelled: Boolean(inputOptions.signal?.aborted),
      resource_totals: { nodes_visited: sum((row) => row.resource.nodes_visited), relations_visited: sum((row) => row.resource.relations_visited),
        native_queries: sum((row) => row.resource.native_queries), native_cache_hits: sum((row) => row.resource.native_cache_hits),
        native_cache_misses: sum((row) => row.resource.native_cache_misses), native_cache_evictions: sum((row) => row.resource.native_cache_evictions),
        source_reads: sum((row) => row.resource.source_reads),
        source_scan_files: sum((row) => row.resource.source_scan_files), source_scan_bytes: sum((row) => row.resource.source_scan_bytes) },
      phase_totals_ms: { entry_resolution: sum((row) => row.timing.phases.entry_resolution_ms), traversal: sum((row) => row.timing.phases.traversal_ms),
        fallback: sum((row) => row.timing.phases.fallback_ms), indirect_target: sum((row) => row.timing.phases.indirect_target_ms),
        indirect_reason: sum((row) => row.timing.phases.indirect_reason_ms), relation_assembly: sum((row) => row.timing.phases.relation_assembly_ms),
        native_query: sum((row) => row.timing.phases.native_query_ms), source_read: sum((row) => row.timing.phases.source_read_ms),
        source_fact_build: sum((row) => row.timing.phases.source_fact_build_ms),
        semantic: sum((row) => row.timing.phases.semantic_ms) } } };
}
