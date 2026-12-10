import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { indexRepository, loadIndex, outlineFile, sliceFile } from '../src/index.js';

function createFixtureRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-primitives-repo-'));
  fs.mkdirSync(path.join(root, 'pkg'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'pkg', 'service.py'),
    [
      'class Base:',
      '    pass',
      '',
      'class Service(Base):',
      '    def run(self, value):',
      '        return helper(value)',
      '',
      '    def stop(self):',
      '        return None',
      '',
      'def helper(value):',
      '    return value + 1',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(root, 'pkg', 'utf8.js'),
    [
      '// 第一行：中文注释',
      'export class Widget {',
      '  render(label = "你好世界 🚀") {',
      '    return `<span>${label}</span>`;',
      '  }',
      '}',
      'export function ping() { return "pong"; }',
    ].join('\n'),
  );
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'codeindex-tests@example.invalid']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'CodeIndex Tests']);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, 'commit', '-qm', 'fixture']);
  return root;
}

test('outlineFile returns nested symbol tree, excludes module by default, and never reads source blobs', async () => {
  const repo = createFixtureRepo();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-primitives-store-'));
  await indexRepository(repo, store);
  const index = loadIndex(store);

  try {
    const file = index.getFile('pkg/service.py');
    assert.ok(file);
    // Remove the snapshot source blob to prove outlineFile never touches source/<digest>.
    fs.unlinkSync(path.join(index.snapshotDir, 'source', file.digest));

    const outline = outlineFile(index, { path: 'pkg/service.py' });
    assert.equal(outline.found, true);
    assert.equal(outline.path, 'pkg/service.py');
    assert.equal(outline.snapshotId, index.manifest.snapshotId);
    assert.equal(outline.repositoryId, index.manifest.repositoryId);
    assert.equal(outline.file.fileId, file.fileId);
    assert.equal(outline.file.language, 'python');
    assert.ok(outline.symbols.every((symbol) => symbol.kind !== 'module'));

    const serviceNode = outline.tree.find((node) => node.name === 'Service');
    assert.ok(serviceNode);
    assert.deepEqual(serviceNode.children.map((child) => child.name), ['run', 'stop']);
    assert.ok(outline.tree.some((node) => node.name === 'Base'));
    assert.ok(outline.tree.some((node) => node.name === 'helper'));

    const withModule = outlineFile(index, { path: 'pkg/service.py', includeModule: true });
    assert.ok(withModule.symbols.some((symbol) => symbol.kind === 'module'));

    const missing = outlineFile(index, { path: 'pkg/does-not-exist.py' });
    assert.equal(missing.found, false);
    assert.equal(missing.file, null);
    assert.deepEqual(missing.symbols, []);
    assert.deepEqual(missing.tree, []);

    for (const badPath of ['', '   ', '/etc/passwd', '../secret.py', 'pkg/../secret.py', 'pkg\\service.py', '.']) {
      assert.throws(() => outlineFile(index, { path: badPath }), (error) => error.code === 'invalid_path');
    }
  } finally {
    index.close();
  }
});

test('sliceFile returns exact UTF-8 byte offsets, enforces maxLines truncation, handles out-of-range, and verifies SHA-256', async () => {
  const repo = createFixtureRepo();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-primitives-store-'));
  await indexRepository(repo, store);
  const index = loadIndex(store);

  try {
    const exact = sliceFile(index, { path: 'pkg/utf8.js', startLine: 2, endLine: 4 });
    assert.equal(exact.found, true);
    assert.equal(exact.slice.startLine, 2);
    assert.equal(exact.slice.endLine, 4);
    assert.equal(exact.slice.lineCount, 3);
    assert.equal(exact.slice.truncated, false);
    assert.equal(
      exact.slice.source,
      [
        'export class Widget {',
        '  render(label = "你好世界 🚀") {',
        '    return `<span>${label}</span>`;',
      ].join('\n'),
    );
    const fullBuffer = fs.readFileSync(path.join(index.snapshotDir, 'source', exact.file.digest));
    assert.equal(
      fullBuffer.subarray(exact.slice.startByte, exact.slice.endByte).toString('utf8'),
      exact.slice.source,
    );
    assert.equal(Buffer.byteLength(exact.slice.source, 'utf8'), exact.slice.endByte - exact.slice.startByte);

    const truncated = sliceFile(index, { path: 'pkg/utf8.js', startLine: 1, endLine: 6, maxLines: 2 });
    assert.equal(truncated.found, true);
    assert.equal(truncated.slice.startLine, 1);
    assert.equal(truncated.slice.endLine, 2);
    assert.equal(truncated.slice.lineCount, 2);
    assert.equal(truncated.slice.truncated, true);

    const outOfRange = sliceFile(index, { path: 'pkg/utf8.js', startLine: 999 });
    assert.equal(outOfRange.found, true);
    assert.equal(outOfRange.slice, null);
    assert.equal(outOfRange.truncated, false);
    assert.equal(outOfRange.reason, 'start_line_exceeds_file');

    const missing = sliceFile(index, { path: 'pkg/missing.js' });
    assert.equal(missing.found, false);
    assert.equal(missing.slice, null);

    assert.throws(() => sliceFile(index, { path: '../utf8.js' }), (error) => error.code === 'invalid_path');
    for (const badOpts of [
      { path: 'pkg/utf8.js', startLine: 0 },
      { path: 'pkg/utf8.js', startLine: 1.5 },
      { path: 'pkg/utf8.js', startLine: 4, endLine: 2 },
      { path: 'pkg/utf8.js', startLine: 1, maxLines: 0 },
      { path: 'pkg/utf8.js', startLine: 1, maxLines: 501 },
    ]) {
      assert.throws(() => sliceFile(index, badOpts), (error) => error.code === 'invalid_range');
    }

    // Tamper with snapshot blob and ensure SHA-256 verification fails.
    const blobPath = path.join(index.snapshotDir, 'source', exact.file.digest);
    fs.chmodSync(blobPath, 0o644);
    fs.writeFileSync(blobPath, 'tampered content\n');
    assert.throws(() => sliceFile(index, { path: 'pkg/utf8.js', startLine: 1, endLine: 2 }), /source-digest:pkg\/utf8\.js/);
  } finally {
    index.close();
  }
});

test('CLI outline and slice support --json and human-readable output', async () => {
  const repo = createFixtureRepo();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'codeindex-primitives-store-'));
  await indexRepository(repo, store);
  const cli = path.resolve('bin/codeindex.js');

  const outlineJson = JSON.parse(
    execFileSync(process.execPath, [cli, 'outline', '--store', store, '--path', 'pkg/service.py', '--json'], {
      encoding: 'utf8',
    }),
  );
  assert.equal(outlineJson.found, true);
  assert.equal(outlineJson.path, 'pkg/service.py');
  assert.ok(outlineJson.tree.some((node) => node.name === 'Service'));

  const sliceJson = JSON.parse(
    execFileSync(
      process.execPath,
      [cli, 'slice', '--store', store, '--path', 'pkg/utf8.js', '--start-line', '2', '--end-line', '3', '--json'],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(sliceJson.found, true);
  assert.equal(sliceJson.slice.startLine, 2);
  assert.equal(sliceJson.slice.endLine, 3);
  assert.ok(sliceJson.slice.source.includes('你好世界'));

  const sliceText = execFileSync(
    process.execPath,
    [cli, 'slice', '--store', store, '--path', 'pkg/utf8.js', '--start-line', '7', '--end-line', '7'],
    { encoding: 'utf8' },
  );
  assert.ok(sliceText.includes('[pkg/utf8.js:7-7 @'));
  assert.ok(sliceText.includes('export function ping()'));
});
