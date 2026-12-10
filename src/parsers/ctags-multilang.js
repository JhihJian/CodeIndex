const BLOCK_KINDS = new Set([
  'function', 'async_function', 'method', 'class', 'struct',
  'interface', 'enum', 'impl', 'namespace', 'union',
]);

const KEYWORDS = new Set([
  'if', 'else', 'elseif', 'for', 'foreach', 'while', 'do', 'switch', 'case',
  'catch', 'try', 'finally', 'return', 'throw', 'sizeof', 'typeof', 'instanceof',
  'new', 'delete', 'match', 'when', 'synchronized', 'assert', 'super', 'this',
  'self', 'parent', 'fn', 'func', 'function', 'def', 'class', 'struct', 'enum',
  'interface', 'trait', 'impl', 'mod', 'pub', 'use', 'import', 'package',
  'namespace', 'array', 'list', 'isset', 'empty', 'unset', 'echo', 'print',
  'die', 'exit', 'eval', 'include', 'include_once', 'require', 'require_once',
  'go', 'defer', 'select', 'chan', 'make', 'len', 'cap', 'append', 'copy',
  'close', 'panic', 'recover', 'Some', 'None', 'Ok', 'Err',
]);

const KIND_MAPS = {
  c: { prototype: 'function_declaration', member: 'field' },
  cpp: { prototype: 'function_declaration', member: 'field' },
  go: { func: 'function', methodSpec: 'method', member: 'field', alias: 'typedef', package: 'namespace' },
  rust: { implementation: 'impl', typedef: 'typedef', member: 'field', enumerator: 'enum_constant', module: 'namespace' },
  php: { trait: 'interface', alias: 'import_alias' },
  java: { package: 'namespace', annotation: 'interface', enumConstant: 'enum_constant' },
};

/** Normalize Universal Ctags kind names into CodeIndex canonical symbol kinds. */
export function normalizeCtagsKind(language, kind, scopeKind = '') {
  if (language === 'php' && kind === 'function' && ['class', 'interface', 'trait'].includes(scopeKind)) {
    return 'method';
  }
  return KIND_MAPS[language]?.[kind] || kind;
}

/**
 * Strip comments and string literals while preserving line numbers (newlines kept intact).
 * Used for both brace-end-line estimation and lexical call extraction.
 */
export function sanitizeSource(source, language) {
  const out = new Array(source.length);
  let i = 0;
  const n = source.length;
  const blank = (from, to) => {
    for (let k = from; k < to; k++) out[k] = source[k] === '\n' ? '\n' : ' ';
  };
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    // Line comment // or PHP #
    if ((ch === '/' && next === '/') || (language === 'php' && ch === '#')) {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    // Go raw backtick string
    if (language === 'go' && ch === '`') {
      const end = source.indexOf('`', i + 1);
      const stop = end === -1 ? n : end + 1;
      blank(i, stop);
      i = stop;
      continue;
    }
    // Quoted strings '...' or "..."
    if (ch === '"' || ch === '\'') {
      // In Rust, 'a is a lifetime if not closed on the same line without escape; only treat as char if 'x' or '\x'
      if (language === 'rust' && ch === '\'') {
        if (source[i + 1] === '\\' && source[i + 3] === '\'') {
          blank(i, i + 4); i += 4; continue;
        }
        if (source[i + 1] !== '\'' && source[i + 2] === '\'') {
          blank(i, i + 3); i += 3; continue;
        }
        out[i++] = ch;
        continue;
      }
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === quote) { j++; break; }
        if (source[j] === '\n' && language !== 'php') break;
        j++;
      }
      blank(i, j);
      i = j;
      continue;
    }
    out[i] = ch;
    i++;
  }
  return out.join('');
}

/**
 * Resolve closing brace line for Ctags symbols missing `end` (notably PHP and Rust).
 * Expects `sanitizedLines` (split on `\n` from `sanitizeSource`).
 */
export function resolveBraceEndLine(sanitizedLines, startLine, kind) {
  if (!BLOCK_KINDS.has(kind)) return startLine;
  let depth = 0;
  let seenOpen = false;
  const maxSignatureLookahead = Math.min(sanitizedLines.length, startLine + 16);
  for (let lineNo = startLine; lineNo <= sanitizedLines.length; lineNo++) {
    const line = sanitizedLines[lineNo - 1];
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '{') {
        depth++;
        seenOpen = true;
      } else if (ch === '}') {
        if (seenOpen) {
          depth--;
          if (depth <= 0) return lineNo;
        }
      } else if (ch === ';' && !seenOpen) {
        return startLine;
      }
    }
    if (!seenOpen && lineNo >= maxSignatureLookahead) return startLine;
  }
  return startLine;
}

function lineAtOffset(source, offset, cursor) {
  while (cursor.pos < offset) {
    const nl = source.indexOf('\n', cursor.pos);
    if (nl < 0 || nl >= offset) break;
    cursor.pos = nl + 1;
    cursor.line++;
  }
  return cursor.line;
}

/** Extract syntactic import/include/use/mod relations from sanitized source. */
export function extractMultilangImports(sanitized, language) {
  const results = [];
  const cursor = { pos: 0, line: 1 };
  const push = (targetName, index) => {
    const cleaned = String(targetName || '').trim();
    if (!cleaned) return;
    results.push({ type: 'imports', targetName: cleaned, line: lineAtOffset(sanitized, index, cursor) });
  };
  if (language === 'java') {
    for (const m of sanitized.matchAll(/\bimport\s+(?:static\s+)?([A-Za-z_$][\w$.*]*(?:\.\*)?)\s*;/g)) {
      push(m[1], m.index);
    }
  } else if (language === 'go') {
    for (const m of sanitized.matchAll(/\bimport\s+(?:([A-Za-z_.\w]*)\s+)?"([^"\n]+)"/g)) {
      push(m[2], m.index);
    }
    //Note: raw source strings were blanked in sanitized; for Go imports we need the original string literals!
  } else if (language === 'php') {
    for (const m of sanitized.matchAll(/\buse\s+(?:(?:function|const)\s+)?([A-Za-z_\\][\w\\]*)(?:\s+as\s+\w+)?\s*;/g)) {
      push(m[1], m.index);
    }
  } else if (language === 'rust') {
    for (const m of sanitized.matchAll(/\bmod\s+([A-Za-z_]\w*)\s*;/g)) {
      push(m[1], m.index);
    }
    for (const m of sanitized.matchAll(/\buse\s+([A-Za-z_][\w:]*)(?:::\{([^}]+)\}|::\*)?\s*;/g)) {
      if (m[2]) {
        for (const item of m[2].split(',')) {
          const leaf = item.trim().split(/\s+as\s+/)[0].trim();
          if (leaf && leaf !== 'self') push(`${m[1]}::${leaf}`, m.index);
        }
      } else {
        push(m[1], m.index);
      }
    }
  }
  return results;
}

/**
 * Extract Go/PHP string-based imports from raw source (comments stripped, strings preserved).
 * Kept separate from `sanitized` because `sanitizeSource` blanks string literals.
 */
export function extractStringImports(source, language) {
  const results = [];
  const cursor = { pos: 0, line: 1 };
  if (language === 'go') {
    const stripped = source.replace(/\/\*[\s\S]*?\*\//g, (v) => v.replace(/[^\n]/g, ' '))
      .replace(/\/\/[^\n]*/g, (v) => v.replace(/[^\n]/g, ' '));
    for (const block of stripped.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
      const baseIndex = block.index;
      for (const spec of block[1].matchAll(/(?:[A-Za-z_.]\w*\s+)?"([^"\n]+)"/g)) {
        results.push({ type: 'imports', targetName: spec[1], line: lineAtOffset(stripped, baseIndex + spec.index, cursor) });
      }
    }
    for (const single of stripped.matchAll(/\bimport\s+(?:[A-Za-z_.]\w*\s+)?"([^"\n]+)"/g)) {
      results.push({ type: 'imports', targetName: single[1], line: lineAtOffset(stripped, single.index, cursor) });
    }
  } else if (language === 'php') {
    const stripped = source.replace(/\/\*[\s\S]*?\*\//g, (v) => v.replace(/[^\n]/g, ' '))
      .replace(/(?:\/\/|#)[^\n]*/g, (v) => v.replace(/[^\n]/g, ' '));
    for (const m of stripped.matchAll(/\b(?:require|require_once|include|include_once)\s*(?:\(\s*)?['"]([^'"\n]+)['"]\s*\)?\s*;/g)) {
      results.push({ type: 'imports', targetName: m[1], line: lineAtOffset(stripped, m.index, cursor) });
    }
  }
  return results;
}

const CALLABLE_KINDS = new Set(['function', 'async_function', 'method']);

/**
 * Extract lexical call sites inside each callable symbol's [startLine, endLine] range.
 * Returns `{ sourceId, targetName, line }` records for SQLite `relations`.
 */
export function extractMultilangCalls(sanitizedLines, symbols) {
  const calls = [];
  const callPattern = /(?:^|[^\w$!.])([A-Za-z_$][\w$]*(?:(?:\.|::|->)[A-Za-z_$][\w$]*)*)\s*\(/g;
  for (const sym of symbols) {
    if (!CALLABLE_KINDS.has(sym.kind)) continue;
    const start = Math.max(1, sym.startLine);
    const end = Math.min(sanitizedLines.length, Math.max(start, sym.endLine));
    const seen = new Set();
    for (let lineNo = start; lineNo <= end; lineNo++) {
      const line = sanitizedLines[lineNo - 1];
      callPattern.lastIndex = 0;
      let match;
      while ((match = callPattern.exec(line)) !== null) {
        const expr = match[1];
        const leaf = expr.split(/\.|::|->/).at(-1);
        if (!leaf || KEYWORDS.has(leaf) || KEYWORDS.has(expr)) continue;
        // Skip the symbol's own declaration header on startLine
        if (lineNo === sym.startLine && leaf === sym.name) continue;
        const key = `${lineNo}:${expr}`;
        if (seen.has(key)) continue;
        seen.add(key);
        calls.push({ sourceId: sym.id, targetName: expr, line: lineNo });
      }
    }
  }
  return calls;
}
