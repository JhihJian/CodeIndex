export { indexRepository, loadIndex, exportIndex, preflightRepository } from './lib/indexer.js';
export { queryIndex, formatQuery, askPi, outlineFile, sliceFile, buildGovernance } from './lib/query.js';
export { querySourceRanges, querySourceRangesBatch, SourceRangeQueryError } from './lib/source-ranges.js';
export { runBenchmark } from './lib/benchmark.js';
export { rankContext } from './lib/context-ranker.js';
