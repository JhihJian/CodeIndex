import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { indexRepository, loadIndex } from '../src/lib/indexer.js';
import { queryIndex } from '../src/lib/query.js';
import { querySourceRanges, querySourceRangesBatch } from '../src/lib/source-ranges.js';
import { extractMultilangCalls, normalizeCtagsKind, resolveBraceEndLine, sanitizeSource } from '../src/parsers/ctags-multilang.js';

function createTempRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-multilang-'));
  const repo = path.join(root, 'repo');
  const store = path.join(root, 'store');
  fs.mkdirSync(repo, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(repo, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return { root, repo, store };
}

test('unit: normalizeCtagsKind, sanitizeSource and resolveBraceEndLine handle PHP/Rust/Go/Java', () => {
  assert.equal(normalizeCtagsKind('go', 'func'), 'function');
  assert.equal(normalizeCtagsKind('go', 'methodSpec'), 'method');
  assert.equal(normalizeCtagsKind('go', 'member'), 'field');
  assert.equal(normalizeCtagsKind('rust', 'implementation'), 'impl');
  assert.equal(normalizeCtagsKind('php', 'function', 'class'), 'method');
  assert.equal(normalizeCtagsKind('php', 'function', 'namespace'), 'function');
  assert.equal(normalizeCtagsKind('java', 'annotation'), 'interface');

  const phpSource = [
    '<?php',
    'class Demo {',
    '  public function greet($name) {',
    '    $s = "} ignored { in string"; // } ignored comment',
    '    if ($name) {',
    '      return "hi " . $name;',
    '    }',
    '    return "bye";',
    '  }',
    '}',
  ].join('\n');
  const sanitized = sanitizeSource(phpSource, 'php').split('\n');
  assert.equal(resolveBraceEndLine(sanitized, 2, 'class'), 10);
  assert.equal(resolveBraceEndLine(sanitized, 3, 'method'), 9);

  const rustSource = [
    'pub trait Runner {',
    '  fn step(&self);',
    '}',
    'pub fn run_all() {',
    '  let s = "{ not a block }";',
    '  let _c = \'}\';',
    '  helper();',
    '}',
  ].join('\n');
  const rustSanitized = sanitizeSource(rustSource, 'rust').split('\n');
  assert.equal(resolveBraceEndLine(rustSanitized, 2, 'method'), 2);
  assert.equal(resolveBraceEndLine(rustSanitized, 4, 'function'), 8);
  const calls = extractMultilangCalls(rustSanitized, [{ id: 1, name: 'run_all', kind: 'function', startLine: 4, endLine: 8 }]);
  assert.deepEqual(calls.map((c) => c.targetName), ['helper']);
});

test('integration: indexes Java, Go, PHP and Rust symbols, relations, evidence and ranges', async () => {
  const { root, repo, store } = createTempRepo({
    'com/example/Base.java': `package com.example;
public class Base {
  protected int value() {
    return 42;
  }
}
`,
    'com/example/App.java': `package com.example;
import com.example.Base;
public class App extends Base {
  public int run() {
    return helper();
  }
  private int helper() {
    return value();
  }
}
`,
    'pkg/math/calc.go': `package math
func Add(a int, b int) int {
  return a + b
}
`,
    'cmd/main.go': `package main
import "pkg/math"
type Service struct {
  Name string
}
func (s *Service) Compute(x int) int {
  return Add(x, 1)
}
func main() {
  s := &Service{Name: "ok"}
  _ = s.Compute(2)
}
`,
    'src/Auth/Token.php': `<?php
namespace App\\Auth;
class Token {
  public function verify($tok) {
    return check_sig($tok);
  }
}
function check_sig($t) {
  return strlen($t) > 0;
}
`,
    'src/lib.rs': `pub mod engine {
  pub trait Task {
    fn execute(&self);
  }
  pub struct Worker {
    pub id: u32,
  }
  impl Task for Worker {
    fn execute(&self) {
      dispatch();
    }
  }
  pub fn dispatch() {}
}
`,
  });

  try {
    const result = await indexRepository(repo, store, { workers: 2 });
    assert.equal(result.manifest.status, 'published');
    assert.equal(result.manifest.coverage.unsupportedFiles, 0);
    assert.equal(result.manifest.coverage.partialFiles, 0);
    assert.equal(result.manifest.coverage.parsedFiles, 6);

    const index = loadIndex(store);
    try {
      // Java: symbol, inheritance, full body evidence, callers/callees
      const javaRun = queryIndex(index, 'what does App.run call');
      assert.ok(javaRun.evidence.some((e) => e.path === 'com/example/App.java' && e.source.includes('return helper();')));
      assert.ok(javaRun.relations.some((r) => r.type === 'calls' && r.targetName === 'helper' && r.status === 'resolved'));

      // Go: func normalized to function, body span, cross-file call Add
      const computeSym = index.findSymbols({ name: 'Compute', path: 'cmd/main.go' })[0];
      assert.ok(computeSym, 'Go Compute method should be indexed');
      assert.equal(computeSym.kind, 'function');
      assert.ok(computeSym.sourceSpan.endLine > computeSym.sourceSpan.startLine);
      const goCompute = queryIndex(index, 'Compute');
      assert.ok(goCompute.candidates.some((c) => c.type === 'symbol' && c.path === 'cmd/main.go'));
      const goCallers = queryIndex(index, 'who calls Add');
      assert.ok(goCallers.relations.some((r) => r.type === 'calls' && r.sourceSpan.path === 'cmd/main.go'));

      // PHP: backslash namespace, method kind, brace endLine > startLine, calls
      const verifySym = index.findSymbols({ name: 'verify', path: 'src/Auth/Token.php' })[0];
      assert.ok(verifySym, 'PHP verify method should be indexed');
      assert.equal(verifySym.kind, 'method');
      assert.ok(verifySym.qualifiedName.includes('\\'));
      assert.equal(verifySym.sourceSpan.endLine, 6);
      const phpVerify = queryIndex(index, 'verify');
      const phpEvidence = phpVerify.evidence.find((e) => e.path === 'src/Auth/Token.php');
      assert.ok(phpEvidence?.source.includes('check_sig($tok)'));

      // Rust: :: separator, brace endLine > startLine, calls
      const execSym = index.findSymbols({ name: 'execute', path: 'src/lib.rs' }).find((s) => s.sourceSpan.endLine > s.sourceSpan.startLine);
      assert.ok(execSym, 'Rust impl execute method should have multi-line span');
      assert.ok(execSym.qualifiedName.includes('::'));
      const rustCallers = queryIndex(index, 'who calls dispatch');
      assert.ok(rustCallers.relations.some((r) => r.type === 'calls' && r.sourceSpan.path === 'src/lib.rs'));

      // Ranges & ranges-batch across Java, Go, PHP, Rust
      const javaRanges = querySourceRanges(index, {
        repository: repo,
        entry: { path: 'com/example/App.java', symbol: 'App.run', line: 4 },
      });
      assert.ok(javaRanges.related_source_ranges.some((r) => r.path === 'com/example/App.java'));
      assert.ok(javaRanges.related_source_ranges.some((r) => r.path === 'com/example/Base.java'));

      const batch = querySourceRangesBatch(index, [
        { query_id: 'q-go', entry_id: 'e-go', entry: { path: 'cmd/main.go', symbol: 'Compute' } },
        { query_id: 'q-php', entry_id: 'e-php', entry: { path: 'src/Auth/Token.php', symbol: 'verify' } },
        { query_id: 'q-rs', entry_id: 'e-rs', entry: { path: 'src/lib.rs', symbol: 'execute', line: 9 } },
      ], { repository: repo });
      assert.equal(batch.results.length, 3);
      assert.ok(batch.results.every((r) => r.status === 'success'));
      assert.ok(batch.results[0].related_source_ranges.some((r) => r.path === 'pkg/math/calc.go'));
    } finally {
      index.close();
    }

    // Incremental update: modify one Go file and add a Rust helper
    fs.writeFileSync(path.join(repo, 'pkg/math/calc.go'), `package math
func Add(a int, b int) int {
  return a + b + 0
}
func Sub(a int, b int) int {
  return a - b
}
`, 'utf8');
    const updated = await indexRepository(repo, store, { incremental: true, workers: 2 });
    assert.equal(updated.stats.changedFiles, 1);
    assert.equal(updated.stats.reusedFiles, 5);
    const updatedIndex = loadIndex(store);
    try {
      const sub = queryIndex(updatedIndex, 'Sub');
      assert.ok(sub.candidates.some((c) => c.type === 'symbol' && c.name.endsWith('Sub') && c.path === 'pkg/math/calc.go'));
    } finally {
      updatedIndex.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
