import fs from 'node:fs';
import { loadIndex, queryIndex } from '../src/index.js';

const [store, output] = process.argv.slice(2);
if (!store || !output) {
  throw new Error('usage: node benchmarks/cross-file-validation.mjs STORE OUTPUT');
}

const cases = [
  {
    id: 'call-agent-tool-to-client',
    source: { name: '_refetch_entry', path: 'pageindex/agent_tools.py' },
    relation: 'calls',
    question: 'What does _refetch_entry call?',
    expected: { path: 'pageindex/client.py', name: 'get_document' },
  },
  {
    id: 'call-document-list-to-client',
    source: { name: '_all_documents', path: 'pageindex/agent_tools.py' },
    relation: 'calls',
    question: 'What does _all_documents call?',
    expected: { path: 'pageindex/client.py', name: 'list_documents' },
  },
  {
    id: 'call-structure-tool-to-client',
    source: { name: '_get_document_structure', path: 'pageindex/agent_tools.py' },
    relation: 'calls',
    question: 'What does _get_document_structure call?',
    expected: { path: 'pageindex/client.py', name: 'get_tree' },
  },
  {
    id: 'import-package-to-client-module',
    source: { name: 'pageindex', path: 'pageindex/__init__.py' },
    relation: 'imports',
    question: 'What does pageindex includes?',
    expected: { path: 'pageindex/client.py', name: 'pageindex.client' },
  },
];

const chainCase = {
  id: 'two-hop-tool-client-utils',
  source: { name: '_get_document_structure', path: 'pageindex/agent_tools.py' },
  first: { path: 'pageindex/client.py', name: 'get_tree' },
  second: { path: 'pageindex/utils.py', name: '_subtree' },
};

function getSource(index, expected) {
  return index.findSymbols({ name: expected.name, path: expected.path, limit: 20 })[0] || null;
}

function getTarget(index, relation) {
  if (!relation.target_id) return null;
  return index.getSymbols([relation.target_id])[0] || null;
}

function matches(symbol, expected) {
  if (!symbol || symbol.path !== expected.path) return false;
  const names = [symbol.name, symbol.qualifiedName].filter(Boolean);
  return names.some((name) => name === expected.name || name.split('.').at(-1) === expected.name);
}

function relationRecord(index, relation) {
  const target = getTarget(index, relation);
  return {
    type: relation.type,
    status: relation.status,
    targetName: relation.targetName,
    target: target ? {
      name: target.name,
      qualifiedName: target.qualifiedName,
      path: target.path,
      line: target.sourceSpan.startLine,
    } : null,
    line: relation.start_line,
  };
}

function candidateRank(result, expected) {
  const index = result.candidates.findIndex((candidate) => candidate.path === expected.path
    && (candidate.name === expected.name || candidate.name?.split('.').at(-1) === expected.name));
  return index < 0 ? null : index + 1;
}

function evaluateCase(index, test) {
  const source = getSource(index, test.source);
  if (!source) return { id: test.id, sourceFound: false, directRelationHit: false, relationQueryHit: false };

  const directRelations = index.getRelationsForSource(source.symbolId, [test.relation]);
  const directMatch = directRelations.find((relation) => matches(getTarget(index, relation), test.expected));
  const baseline = queryIndex(index, test.source.name, { maxEvidence: 8 });
  const assisted = queryIndex(index, test.question, { maxEvidence: 8 });
  const relationMatch = assisted.relations.find((relation) => matches(relation.peer, test.expected));
  return {
    id: test.id,
    sourceFound: true,
    source: { name: source.qualifiedName, path: source.path, line: source.sourceSpan.startLine },
    expected: test.expected,
    baseline: {
      query: test.source.name,
      targetRank: candidateRank(baseline, test.expected),
      evidenceCount: baseline.evidence.length,
      contextBytes: baseline.metrics.contextBytes,
    },
    relationQuery: {
      query: test.question,
      mode: assisted.mode,
      target: assisted.target,
      targetRank: candidateRank(assisted, test.expected),
      hit: Boolean(relationMatch),
      evidenceCount: assisted.evidence.length,
      contextBytes: assisted.metrics.contextBytes,
      relations: assisted.relations.filter((relation) => relation.peer).map((relation) => ({
        type: relation.type,
        targetName: relation.targetName,
        peer: relation.peer,
      })),
    },
    directRelationHit: Boolean(directMatch),
    directRelations: directRelations.filter((relation) => relation.status === 'resolved').map((relation) => relationRecord(index, relation)),
    crossFile: Boolean(directMatch && source.path !== getTarget(index, directMatch).path),
  };
}

function evaluateChain(index) {
  const source = getSource(index, chainCase.source);
  if (!source) return { id: chainCase.id, sourceFound: false, firstHop: false, secondHop: false };
  const firstRelations = index.getRelationsForSource(source.symbolId, ['calls']);
  const first = firstRelations.find((relation) => matches(getTarget(index, relation), chainCase.first));
  const intermediate = first ? getTarget(index, first) : null;
  const secondRelations = intermediate ? index.getRelationsForSource(intermediate.symbolId, ['calls']) : [];
  const second = secondRelations.find((relation) => matches(getTarget(index, relation), chainCase.second));
  return {
    id: chainCase.id,
    sourceFound: true,
    path: [
      { name: source.qualifiedName, path: source.path, line: source.sourceSpan.startLine },
      ...(intermediate ? [{ name: intermediate.qualifiedName, path: intermediate.path, line: intermediate.sourceSpan.startLine }] : []),
      ...(second ? [{ name: getTarget(index, second).qualifiedName, path: getTarget(index, second).path, line: getTarget(index, second).sourceSpan.startLine }] : []),
    ],
    firstHop: Boolean(first),
    secondHop: Boolean(second),
    firstRelations: firstRelations.filter((relation) => relation.status === 'resolved').map((relation) => relationRecord(index, relation)),
    secondRelations: secondRelations.filter((relation) => relation.status === 'resolved').map((relation) => relationRecord(index, relation)),
  };
}

const index = loadIndex(store);
try {
  const relationCases = cases.map((test) => evaluateCase(index, test));
  const chain = evaluateChain(index);
  const result = {
    tool: 'CodeIndex',
    repository: {
      repositoryId: index.manifest.repositoryId,
      snapshotId: index.manifest.snapshotId,
      status: index.manifest.status,
      stats: index.manifest.stats,
      coverage: index.manifest.coverage,
    },
    cases: relationCases,
    chain,
    summary: {
      relationCases: relationCases.length,
      directRelationHits: relationCases.filter((test) => test.directRelationHit).length,
      relationQueryHits: relationCases.filter((test) => test.relationQuery?.hit).length,
      baselineTargetHits: relationCases.filter((test) => test.baseline?.targetRank !== null).length,
      crossFileHits: relationCases.filter((test) => test.crossFile).length,
      twoHopPathComplete: chain.firstHop && chain.secondHop,
    },
  };
  fs.writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result.summary, null, 2));
} finally {
  index.close();
}