const C_LANGUAGES = new Set(['c', 'cpp']);
const ASSIGNMENT_PATTERN = /([A-Za-z_$][\w$]*(?:(?:\s*\[[^\]\n]+\])|(?:\s*(?:\.|->)\s*[A-Za-z_$][\w$]*))*)\s*=\s*&?\s*([A-Za-z_$][\w$]*)\b/g;
const REGISTRATION_PATTERN = /\b[A-Za-z_$][\w$]*(?:register|handler|callback|set_bitmask_protocol_detection|protocol_detection)[A-Za-z_$\d]*\s*\(([\s\S]*?)\)/giu;
const IDENTIFIER_PATTERN = /\b[A-Za-z_$][\w$]*\b/gu;

export const SOURCE_FACTS_VERSION = 'source-facts-v1';

function assignmentShape(lhs) {
  const value = lhs.replaceAll(/\s+/g, '');
  const base = /^[A-Za-z_$][\w$]*/u.exec(value)?.[0];
  if (!base) return null;
  const properties = [...value.matchAll(/(?:\.|->)([A-Za-z_$][\w$]*)/gu)].map((match) => match[1]);
  return { base, property: properties.at(-1) || null,
    selector: [...value.matchAll(/\[([^\]\n]+)\]/gu)].map((match) => match[1].replaceAll(/\s+/g, '')).join('|') || null };
}

function lineNumberAt(source, offset, cursor) {
  while (cursor.position < offset) {
    const next = source.indexOf('\n', cursor.position);
    if (next < 0 || next >= offset) break;
    cursor.position = next + 1;
    cursor.line++;
  }
  return cursor.line;
}

const cProvider = {
  languages: C_LANGUAGES,
  scan(source, path, facts) {
    const assignmentCursor = { position: 0, line: 1 };
    for (const match of source.matchAll(ASSIGNMENT_PATTERN)) {
      const shape = assignmentShape(match[1]);
      if (!shape) continue;
      const item = { ...shape, file: path, line: lineNumberAt(source, match.index, assignmentCursor), name: match[2] };
      facts.assignments.push(item);
      const bucket = facts.assignmentsByBase.get(item.base) || [];
      bucket.push(item);
      facts.assignmentsByBase.set(item.base, bucket);
    }
    for (const match of source.matchAll(REGISTRATION_PATTERN)) {
      for (const identifier of match[1].matchAll(IDENTIFIER_PATTERN)) facts.registrationIdentifiers.add(identifier[0]);
    }
  },
};

function providerFor(file, providers) {
  return providers.find((provider) => provider.languages?.has(file.language)
    || provider.languages?.includes?.(file.language));
}

/**
 * Build immutable, language-provider facts lazily for one verified snapshot.
 * Providers intentionally return facts only. Request limits, traversal state,
 * errors and unresolved decisions remain in source-ranges.js.
 */
export function buildSourceFactCatalog(index, { sourceFor, sourceFiles, checkExecution, count, providers = [cProvider] } = {}) {
  const supportedLanguages = new Set(providers.flatMap((provider) => [...(provider.languages || [])]));
  const files = sourceFiles ? sourceFiles() : [...index.iterFiles()].filter((file) => supportedLanguages.has(file.language))
    .sort((a, b) => a.path.localeCompare(b.path));
  const facts = { version: SOURCE_FACTS_VERSION, assignments: [], assignmentsByBase: new Map(), registrationIdentifiers: new Set(), files: files.length };
  const started = performance.now();
  for (const file of files) {
    checkExecution?.();
    const cached = sourceFor(file.path);
    if (!cached) continue;
    count?.('sourceScanFiles');
    count?.('sourceScanBytes', Buffer.byteLength(cached.source, 'utf8'));
    providerFor(file, providers)?.scan(cached.source, file.path, facts, { file });
  }
  count?.('sourceFactBuildMs', performance.now() - started);
  count?.('sourceFactAssignments', facts.assignments.length);
  count?.('sourceFactRegistrationIdentifiers', facts.registrationIdentifiers.size);
  return facts;
}

export function assignmentMatches(target, candidate) {
  return candidate.base === target.base
    && (!target.property || candidate.property === target.property)
    && (!target.selector || !candidate.selector || target.selector === candidate.selector
      || !/^\d+(?:\|\d+)*$/u.test(target.selector) || !/^\d+(?:\|\d+)*$/u.test(candidate.selector));
}