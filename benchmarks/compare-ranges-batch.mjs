#!/usr/bin/env node
import fs from 'node:fs';
import process from 'node:process';

function usage() {
  console.error('用法: node benchmarks/compare-ranges-batch.mjs --baseline-output FILE --optimized-output FILE --baseline-metrics FILE --optimized-metrics FILE [--min-improvement 0.5]');
  process.exit(2);
}

function option(name, argv) {
  const index = argv.indexOf(name);
  return index < 0 ? null : argv[index + 1];
}

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/u).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

const argv = process.argv.slice(2);
const baselineOutput = option('--baseline-output', argv);
const optimizedOutput = option('--optimized-output', argv);
const baselineMetrics = option('--baseline-metrics', argv);
const optimizedMetrics = option('--optimized-metrics', argv);
const minimum = Number(option('--min-improvement', argv) ?? 0.5);
if (!baselineOutput || !optimizedOutput || !baselineMetrics || !optimizedMetrics || !Number.isFinite(minimum) || minimum < 0 || minimum >= 1) usage();

const baseline = readJsonl(baselineOutput);
const optimized = readJsonl(optimizedOutput);
const fields = ['query_id', 'entry_id', 'attempt', 'request', 'status', 'error_code', 'exit_code', 'source_ref', 'related_source_ranges', 'unresolved'];
const differences = [];
if (baseline.length !== optimized.length) differences.push({ field: 'row_count', baseline: baseline.length, optimized: optimized.length });
for (let index = 0; index < Math.min(baseline.length, optimized.length); index++) {
  for (const field of fields) {
    if (JSON.stringify(baseline[index][field]) !== JSON.stringify(optimized[index][field])) {
      differences.push({ index, query_id: baseline[index].query_id, field });
      break;
    }
  }
}
const before = JSON.parse(fs.readFileSync(baselineMetrics, 'utf8'));
const after = JSON.parse(fs.readFileSync(optimizedMetrics, 'utf8'));
const improvement = before.total_ms > 0 ? 1 - after.total_ms / before.total_ms : 0;
const report = { baseline_ms: before.total_ms, optimized_ms: after.total_ms, improvement, minimum_improvement: minimum,
  rows: optimized.length, equivalent: differences.length === 0, differences: differences.slice(0, 20) };
console.log(JSON.stringify(report, null, 2));
if (differences.length || improvement < minimum) process.exit(1);
