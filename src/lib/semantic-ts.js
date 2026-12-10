import path from 'node:path';
import ts from 'typescript';

const VIRTUAL_ROOT = '/__codeindex_repo__/';
const CALLABLE_KINDS = ['function', 'async_function', 'method'];
const FALLBACK_CALLABLE_KINDS = ['function', 'async_function', 'method', 'class', 'field'];
const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'];

const KNOWN_GLOBALS = new Set([
  'Array', 'Object', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Math', 'JSON', 'Date',
  'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'Promise', 'Proxy', 'Reflect', 'Intl', 'Buffer', 'Uint8Array', 'Int32Array', 'Float64Array',
  'ArrayBuffer', 'DataView', 'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'AbortController',
  'console', 'process', 'globalThis', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'setImmediate', 'clearImmediate', 'queueMicrotask', 'fetch', 'parseInt', 'parseFloat', 'isNaN',
  'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'structuredClone',
  'require',
]);

function toVirtual(relPath) {
  return `${VIRTUAL_ROOT}${String(relPath).replace(/^\/+/, '')}`;
}

function fromVirtual(fileName) {
  const normalized = String(fileName || '').replaceAll('\\', '/');
  return normalized.startsWith(VIRTUAL_ROOT) ? normalized.slice(VIRTUAL_ROOT.length) : null;
}

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) {
    node = node.expression;
  }
  return node;
}

function expressionName(node) {
  node = unwrap(node);
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  if (node.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (node.kind === ts.SyntaxKind.SuperKeyword) return 'super';
  if (ts.isPropertyAccessExpression(node)) {
    const base = expressionName(node.expression);
    return base ? `${base}.${node.name.text}` : node.name.text;
  }
  if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteralLike(node.argumentExpression)) {
    const base = expressionName(node.expression);
    return base ? `${base}.${node.argumentExpression.text}` : node.argumentExpression.text;
  }
  return null;
}

function rootIdentifier(node) {
  let current = unwrap(node);
  while (current) {
    if (ts.isIdentifier(current)) return current.text;
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current) || ts.isCallExpression(current)) {
      current = unwrap(current.expression);
      continue;
    }
    if (current.kind === ts.SyntaxKind.ThisKeyword || current.kind === ts.SyntaxKind.SuperKeyword) return null;
    if (ts.isStringLiteralLike(current) || ts.isArrayLiteralExpression(current) || ts.isObjectLiteralExpression(current)) {
      return '__literal__';
    }
    return null;
  }
  return null;
}

function scriptKind(relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (['.js', '.mjs', '.cjs'].includes(ext)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function findNearestTsconfig(index, relPath) {
  let dir = path.posix.dirname(relPath);
  while (true) {
    const candidate = dir === '.' ? 'tsconfig.json' : `${dir}/tsconfig.json`;
    if (index.getFile(candidate)) return candidate;
    if (dir === '.' || dir === '') break;
    const parent = path.posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function buildWorkspacePackages(index, readSnapshot) {
  const packages = new Map();
  for (const file of index.iterFiles()) {
    if (path.posix.basename(file.path) !== 'package.json') continue;
    if (file.path.includes('node_modules/')) continue;
    const text = readSnapshot(file.path);
    if (!text) continue;
    try {
      const pkg = JSON.parse(text);
      if (typeof pkg?.name !== 'string' || !pkg.name) continue;
      packages.set(pkg.name, { dir: path.posix.dirname(file.path), pkg });
    } catch { /* ignore invalid package.json */ }
  }
  return packages;
}

function resolveWorkspaceEntry(index, pkgInfo, subpath = '.') {
  const { dir, pkg } = pkgInfo;
  const candidates = [];
  const pushTarget = (target) => {
    if (typeof target !== 'string') return;
    const clean = target.replace(/^\.\//, '');
    const joined = dir === '.' ? clean : path.posix.normalize(path.posix.join(dir, clean));
    candidates.push(joined);
    if (joined.endsWith('.js')) candidates.push(joined.replace(/\.js$/, '.ts'), joined.replace(/\.js$/, '.tsx'));
    if (joined.includes('/dist/')) {
      const srcPath = joined.replace('/dist/', '/src/');
      candidates.push(srcPath, srcPath.replace(/\.js$/, '.ts'), srcPath.replace(/\.js$/, '.tsx'));
    }
  };
  const exportsField = pkg.exports;
  if (exportsField && typeof exportsField === 'object') {
    const entry = exportsField[subpath] ?? (subpath === '.' ? exportsField : null);
    if (typeof entry === 'string') pushTarget(entry);
    else if (entry && typeof entry === 'object') {
      pushTarget(entry.types || entry.import || entry.default || entry.require);
    }
  }
  if (subpath === '.') {
    pushTarget(pkg.types || pkg.typings || pkg.module || pkg.main);
    candidates.push(dir === '.' ? 'src/index.ts' : `${dir}/src/index.ts`, dir === '.' ? 'index.ts' : `${dir}/index.ts`);
  } else {
    const sub = subpath.replace(/^\.\//, '');
    candidates.push(dir === '.' ? `src/${sub}.ts` : `${dir}/src/${sub}.ts`, dir === '.' ? `${sub}.ts` : `${dir}/${sub}.ts`);
  }
  for (const candidate of candidates) {
    if (index.getFile(candidate)) return toVirtual(candidate);
    for (const ext of TS_EXTENSIONS) {
      if (index.getFile(`${candidate}${ext}`)) return toVirtual(`${candidate}${ext}`);
      if (index.getFile(`${candidate}/index${ext}`)) return toVirtual(`${candidate}/index${ext}`);
    }
  }
  return null;
}

function createSnapshotHost(index, readSnapshot, compilerOptions, workspacePackages) {
  const sourceFileCache = new Map();
  const exists = (fileName) => {
    if (fileName.includes('/node_modules/')) return false;
    const rel = fromVirtual(fileName);
    return rel ? Boolean(index.getFile(rel)) : false;
  };
  const readFile = (fileName) => {
    if (fileName.includes('/node_modules/')) return undefined;
    const rel = fromVirtual(fileName);
    return rel ? (readSnapshot(rel) ?? undefined) : undefined;
  };
  const host = {
    getSourceFile(fileName, languageVersion) {
      if (sourceFileCache.has(fileName)) return sourceFileCache.get(fileName);
      const rel = fromVirtual(fileName);
      if (!rel) return undefined;
      const content = readSnapshot(rel);
      if (content === null || content === undefined) return undefined;
      const sf = ts.createSourceFile(fileName, content, languageVersion, true, scriptKind(rel));
      sourceFileCache.set(fileName, sf);
      return sf;
    },
    getDefaultLibFileName: () => toVirtual('__lib.d.ts'),
    writeFile: () => {},
    getCurrentDirectory: () => VIRTUAL_ROOT.slice(0, -1),
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: exists,
    readFile,
    directoryExists: (dirName) => {
      if (dirName.includes('/node_modules')) return false;
      return Boolean(fromVirtual(dirName.endsWith('/') ? dirName : `${dirName}/`) !== null);
    },
    getDirectories: () => [],
    resolveModuleNames(moduleNames, containingFile) {
      return moduleNames.map((moduleName) => {
        const resolved = ts.resolveModuleName(moduleName, containingFile, compilerOptions, host);
        if (resolved.resolvedModule) return resolved.resolvedModule;
        if (!moduleName.startsWith('.') && !moduleName.startsWith('/')) {
          const parts = moduleName.split('/');
          const pkgName = moduleName.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
          const rest = moduleName.startsWith('@') ? parts.slice(2).join('/') : parts.slice(1).join('/');
          const pkgInfo = workspacePackages.get(pkgName);
          if (pkgInfo) {
            const target = resolveWorkspaceEntry(index, pkgInfo, rest ? `./${rest}` : '.');
            if (target) return { resolvedFileName: target, isExternalLibraryImport: false };
          }
        }
        return undefined;
      });
    },
  };
  return host;
}

function loadCompilerOptions(index, readSnapshot, tsconfigRel) {
  const base = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.Preserve,
    noLib: true,
    types: [],
    skipLibCheck: true,
    skipDefaultLibCheck: true,
    noEmit: true,
    allowImportingTsExtensions: true,
  };
  if (!tsconfigRel) return base;
  const text = readSnapshot(tsconfigRel);
  if (!text) return base;
  const parsed = ts.readConfigFile(toVirtual(tsconfigRel), () => text);
  if (parsed.error || !parsed.config) return base;
  const parseHost = {
    useCaseSensitiveFileNames: true,
    fileExists: (f) => {
      const rel = fromVirtual(f);
      return rel ? Boolean(index.getFile(rel)) : false;
    },
    readFile: (f) => {
      const rel = fromVirtual(f);
      return rel ? (readSnapshot(rel) ?? undefined) : undefined;
    },
    readDirectory: () => [],
  };
  const baseDir = path.posix.dirname(toVirtual(tsconfigRel));
  const result = ts.parseJsonConfigFileContent(parsed.config, parseHost, baseDir);
  return { ...base, ...result.options, noLib: true, types: [], skipLibCheck: true, skipDefaultLibCheck: true, noEmit: true };
}

function getOrCreateProgram(index, relPath, semanticCache, readSnapshot) {
  const tsconfigRel = findNearestTsconfig(index, relPath);
  const key = `${index.manifest.snapshotId}:${tsconfigRel || '<root>'}`;
  const virtualPath = toVirtual(relPath);
  const existing = semanticCache.programs.get(key);
  if (existing && existing.program.getSourceFile(virtualPath)) {
    return { ...existing, cacheHit: true };
  }
  if (!semanticCache.workspacePackages) {
    semanticCache.workspacePackages = buildWorkspacePackages(index, readSnapshot);
  }
  const options = existing?.options || loadCompilerOptions(index, readSnapshot, tsconfigRel);
  const host = existing?.host || createSnapshotHost(index, readSnapshot, options, semanticCache.workspacePackages);
  const rootNames = existing ? [...new Set([...existing.rootNames, virtualPath])] : [virtualPath];
  const program = ts.createProgram(rootNames, options, host, existing?.program);
  const checker = program.getTypeChecker();
  const entry = { program, checker, options, host, rootNames, callIndex: existing?.callIndex || new Map(), importIndex: existing?.importIndex || new Map() };
  semanticCache.programs.set(key, entry);
  return { ...entry, cacheHit: false };
}

function indexCallsInFile(sourceFile) {
  const calls = new Map();
  const visit = (node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expr = node.expression;
      const line = sourceFile.getLineAndCharacterOfPosition(expr.getStart(sourceFile)).line + 1;
      const name = expressionName(expr);
      if (name) {
        const list = calls.get(line) || [];
        list.push({ node, expr, name });
        calls.set(line, list);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return calls;
}

function indexExternalImports(sourceFile, program, host) {
  const external = new Set();
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const isRepoResolved = host.resolveModuleNames([spec], sourceFile.fileName)[0] !== undefined;
    if (isRepoResolved || spec.startsWith('.') || spec.startsWith('/')) continue;
    const clause = stmt.importClause;
    if (!clause) continue;
    if (clause.name) external.add(clause.name.text);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) external.add(clause.namedBindings.name.text);
      else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) external.add(el.name.text);
      }
    }
  }
  return external;
}

const CALLABLE_KINDS_SET = new Set(CALLABLE_KINDS);
const FALLBACK_CALLABLE_KINDS_SET = new Set(FALLBACK_CALLABLE_KINDS);

function mapDeclToSymbol(decl, findSymbolsFn, cache) {
  const sf = decl.getSourceFile?.();
  if (!sf) return null;
  const relPath = fromVirtual(sf.fileName);
  if (!relPath) return null;
  const line = sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line + 1;
  let symbols = cache?.fileSymbols?.get(relPath);
  if (!symbols) {
    symbols = findSymbolsFn({ path: relPath, limit: 2048 });
    if (cache?.fileSymbols) cache.fileSymbols.set(relPath, symbols);
  }
  let fallback = null;
  for (const sym of symbols) {
    if (sym.sourceSpan.startLine > line || sym.sourceSpan.endLine < line) continue;
    if (CALLABLE_KINDS_SET.has(sym.kind)) return sym;
    if (!fallback && FALLBACK_CALLABLE_KINDS_SET.has(sym.kind)) fallback = sym;
  }
  return fallback;
}

function resolveCallExpression(callEntry, entry, findSymbolsFn, cache) {
  const { checker, program, host } = entry;
  const { node, expr } = callEntry;
  const candidates = [];
  const trySymbol = (sym) => {
    if (!sym) return;
    const resolved = (sym.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(sym) : sym;
    for (const decl of resolved.getDeclarations() || []) {
      const target = mapDeclToSymbol(decl, findSymbolsFn, cache);
      if (target) candidates.push(target);
    }
  };
  if (ts.isPropertyAccessExpression(expr)) trySymbol(checker.getSymbolAtLocation(expr.name));
  if (!candidates.length) trySymbol(checker.getSymbolAtLocation(expr));
  if (!candidates.length) {
    const sig = checker.getResolvedSignature(node);
    if (sig?.declaration) {
      const target = mapDeclToSymbol(sig.declaration, findSymbolsFn, cache);
      if (target) candidates.push(target);
    }
  }
  if (candidates.length) {
    const unique = [...new Map(candidates.map((s) => [s.symbolId, s])).values()];
    return { status: 'resolved', targets: unique };
  }
  const sf = expr.getSourceFile();
  let externalImports = entry.importIndex.get(sf.fileName);
  if (!externalImports) {
    externalImports = indexExternalImports(sf, program, host);
    entry.importIndex.set(sf.fileName, externalImports);
  }
  const rootId = rootIdentifier(expr);
  if (rootId === '__literal__' || (rootId && (KNOWN_GLOBALS.has(rootId) || externalImports.has(rootId)))) {
    return { status: 'external', reason: '外部依赖或标准库调用（非仓库源码）' };
  }
  return { status: 'unresolved', reason: null };
}

export function createSemanticCache() {
  return { programs: new Map(), fileSymbols: new Map(), workspacePackages: null };
}

function targetRootIdentifier(targetName) {
  const match = /^[A-Za-z_$][\w$]*/u.exec(String(targetName || '').trim());
  return match ? match[0] : null;
}

/**
 * Lazily resolve unresolved JS/TS call relations for a single source file using
 * a snapshot-pinned, localized TypeScript Program + TypeChecker.
 */
export function resolveSemanticCalls(index, relPath, relations, { readSnapshot, findSymbols, cache, stats }) {
  const results = new Map();
  if (!relations?.length) return results;
  const started = performance.now();
  const remaining = [];
  for (const relation of relations) {
    const rootId = targetRootIdentifier(relation.target_name);
    if (rootId && KNOWN_GLOBALS.has(rootId)) {
      results.set(relation.relation_id || `${relation.start_line}:${relation.target_name}`, {
        status: 'external',
        reason: '外部依赖或标准库调用（非仓库源码）',
      });
      if (stats) stats.semanticExternal = (stats.semanticExternal || 0) + 1;
    } else {
      remaining.push(relation);
    }
  }
  if (!remaining.length) {
    if (stats) stats.semanticMs = (stats.semanticMs || 0) + (performance.now() - started);
    return results;
  }
  const entry = getOrCreateProgram(index, relPath, cache, readSnapshot);
  if (stats) {
    if (entry.cacheHit) stats.semanticCacheHits = (stats.semanticCacheHits || 0) + 1;
    else stats.semanticCacheMisses = (stats.semanticCacheMisses || 0) + 1;
    stats.semanticQueries = (stats.semanticQueries || 0) + 1;
  }
  const virtualPath = toVirtual(relPath);
  const sf = entry.program.getSourceFile(virtualPath);
  if (!sf) {
    if (stats) stats.semanticMs = (stats.semanticMs || 0) + (performance.now() - started);
    return results;
  }
  let callsByLine = entry.callIndex.get(virtualPath);
  if (!callsByLine) {
    callsByLine = indexCallsInFile(sf);
    entry.callIndex.set(virtualPath, callsByLine);
  }
  for (const relation of remaining) {
    const lineCalls = callsByLine.get(relation.start_line) || [];
    const match = lineCalls.find((c) => c.name === relation.target_name)
      || lineCalls.find((c) => c.name.split('.').at(-1) === relation.target_name?.split('.').at(-1));
    if (!match) continue;
    const outcome = resolveCallExpression(match, entry, findSymbols, cache);
    results.set(relation.relation_id || `${relation.start_line}:${relation.target_name}`, outcome);
    if (stats) {
      if (outcome.status === 'resolved') stats.semanticResolved = (stats.semanticResolved || 0) + 1;
      else if (outcome.status === 'external') stats.semanticExternal = (stats.semanticExternal || 0) + 1;
    }
  }
  if (stats) stats.semanticMs = (stats.semanticMs || 0) + (performance.now() - started);
  return results;
}
