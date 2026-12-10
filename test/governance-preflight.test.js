import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  buildGovernance,
  indexRepository,
  loadIndex,
  outlineFile,
  preflightRepository,
  queryIndex,
  sliceFile,
} from '../src/index.js';

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(root) {
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'codeindex-tests@example.invalid']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'CodeIndex Tests']);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, 'commit', '-qm', 'fixture']);
}

function createSourceRepo({ includeUnsupported = false } = {}) {
  const root = createTempDir('codeindex-gov-source-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'src', 'app.js'),
    [
      'export function greet(name) {',
      '  return `hello ${name}`;',
      '}',
      'export function runApp() {',
      '  return greet("world");',
      '}',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(root, 'src', 'helper.py'),
    [
      'def compute(x):',
      '    return x * 2',
    ].join('\n'),
  );
  if (includeUnsupported) {
    fs.writeFileSync(path.join(root, 'notes.txt'), 'plain text notes\nline two\n');
  }
  initGitRepo(root);
  return root;
}

function createBinaryOnlyRepo() {
  const root = createTempDir('codeindex-gov-bin-');
  fs.writeFileSync(path.join(root, 'image.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  fs.writeFileSync(path.join(root, 'blob.dat'), Buffer.from([0x00, 0xff, 0xfe, 0x00]));
  return root;
}

test('preflightRepository evaluates source, binary-only, empty, mixed, and missing repositories', () => {
  const sourceRepo = createSourceRepo();
  const sourceResult = preflightRepository(sourceRepo);
  assert.equal(sourceResult.verdict, 'source_ready');
  assert.equal(sourceResult.isSourceTarget, true);
  assert.equal(sourceResult.reason, 'ok');
  assert.equal(sourceResult.textFiles, 2);
  assert.equal(sourceResult.binaryFiles, 0);
  assert.equal(sourceResult.supportedCodeFiles, 2);
  assert.equal(sourceResult.textRatio, 1);
  assert.deepEqual(sourceResult.languages, { javascript: 1, python: 1 });
  assert.equal(sourceResult.skippedByReason.binary, 0);

  const binaryRepo = createBinaryOnlyRepo();
  const binaryResult = preflightRepository(binaryRepo);
  assert.equal(binaryResult.verdict, 'non_source_target');
  assert.equal(binaryResult.isSourceTarget, false);
  assert.equal(binaryResult.reason, 'no_text_files');
  assert.equal(binaryResult.textFiles, 0);
  assert.equal(binaryResult.binaryFiles, 2);
  assert.equal(binaryResult.supportedCodeFiles, 0);
  assert.equal(binaryResult.textRatio, 0);
  assert.equal(binaryResult.skippedByReason.binary, 2);

  const emptyRepo = createTempDir('codeindex-gov-empty-');
  const emptyResult = preflightRepository(emptyRepo);
  assert.equal(emptyResult.verdict, 'non_source_target');
  assert.equal(emptyResult.isSourceTarget, false);
  assert.equal(emptyResult.reason, 'no_text_files');
  assert.equal(emptyResult.textFiles, 0);
  assert.equal(emptyResult.binaryFiles, 0);

  const mixedRepo = createTempDir('codeindex-gov-mixed-');
  fs.writeFileSync(path.join(mixedRepo, 'one.js'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(mixedRepo, 'a.bin'), Buffer.from([0x00, 0x01]));
  fs.writeFileSync(path.join(mixedRepo, 'b.bin'), Buffer.from([0x00, 0x02]));
  fs.writeFileSync(path.join(mixedRepo, 'c.bin'), Buffer.from([0x00, 0x03]));
  const mixedResult = preflightRepository(mixedRepo, { minSourceRatio: 0.5 });
  assert.equal(mixedResult.verdict, 'non_source_target');
  assert.equal(mixedResult.isSourceTarget, false);
  assert.equal(mixedResult.reason, 'binary_dominated');
  assert.equal(mixedResult.textFiles, 1);
  assert.equal(mixedResult.binaryFiles, 3);
  assert.equal(mixedResult.textRatio, 0.25);

  const missingPath = path.join(os.tmpdir(), `does-not-exist-${Date.now()}`);
  assert.throws(
    () => preflightRepository(missingPath),
    (error) => error.code === 'repository_not_found',
  );
  const filePath = path.join(mixedRepo, 'one.js');
  assert.throws(
    () => preflightRepository(filePath),
    (error) => error.code === 'repository_not_found',
  );
});

test('indexRepository with requireSource aborts without creating store or snapshot on binary-only directory', async () => {
  const binaryRepo = createBinaryOnlyRepo();
  const storeRoot = path.join(createTempDir('codeindex-gov-store-parent-'), 'store');

  await assert.rejects(
    () => indexRepository(binaryRepo, storeRoot, { requireSource: true }),
    (error) => error.code === 'non_source_target' && error.details?.verdict === 'non_source_target',
  );
  assert.equal(fs.existsSync(storeRoot), false);
});

test('buildGovernance and query primitives return unified hit, not_found, and partial states', async () => {
  assert.deepEqual(buildGovernance({ found: false, coverage: null }), {
    state: 'not_found',
    found: false,
    partial: false,
    reason: 'target_not_in_index',
    coverage: null,
  });

  const cleanRepo = createSourceRepo({ includeUnsupported: false });
  const cleanStore = createTempDir('codeindex-gov-clean-store-');
  await indexRepository(cleanRepo, cleanStore);
  const cleanIndex = loadIndex(cleanStore);

  try {
    const queryHit = queryIndex(cleanIndex, 'greet');
    assert.equal(queryHit.queryState, 'hit');
    assert.equal(queryHit.governance.state, 'hit');
    assert.equal(queryHit.governance.found, true);
    assert.equal(queryHit.governance.partial, false);
    assert.equal(queryHit.governance.reason, null);

    const queryMiss = queryIndex(cleanIndex, 'nonexistent_symbol_xyz_999');
    assert.equal(queryMiss.queryState, 'not_found');
    assert.equal(queryMiss.governance.state, 'not_found');
    assert.equal(queryMiss.governance.found, false);
    assert.equal(queryMiss.governance.reason, 'target_not_in_index');

    const outlineHit = outlineFile(cleanIndex, { path: 'src/app.js' });
    assert.equal(outlineHit.queryState, 'hit');
    assert.equal(outlineHit.governance.state, 'hit');
    assert.equal(outlineHit.governance.found, true);

    const outlineMiss = outlineFile(cleanIndex, { path: 'src/missing.js' });
    assert.equal(outlineMiss.queryState, 'not_found');
    assert.equal(outlineMiss.governance.state, 'not_found');
    assert.equal(outlineMiss.governance.found, false);

    const sliceHit = sliceFile(cleanIndex, { path: 'src/app.js', startLine: 1, endLine: 2 });
    assert.equal(sliceHit.queryState, 'hit');
    assert.equal(sliceHit.governance.state, 'hit');
    assert.equal(sliceHit.governance.found, true);

    const sliceTruncated = sliceFile(cleanIndex, { path: 'src/app.js', startLine: 1, endLine: 6, maxLines: 2 });
    assert.equal(sliceTruncated.queryState, 'partial');
    assert.equal(sliceTruncated.governance.state, 'partial');
    assert.equal(sliceTruncated.governance.partial, true);

    const sliceOutOfRange = sliceFile(cleanIndex, { path: 'src/app.js', startLine: 999 });
    assert.equal(sliceOutOfRange.found, true);
    assert.equal(sliceOutOfRange.slice, null);
    assert.equal(sliceOutOfRange.queryState, 'not_found');
    assert.equal(sliceOutOfRange.governance.state, 'not_found');
    assert.equal(sliceOutOfRange.governance.found, false);
    assert.equal(sliceOutOfRange.governance.reason, 'start_line_exceeds_file');

    const sliceMiss = sliceFile(cleanIndex, { path: 'src/missing.js' });
    assert.equal(sliceMiss.queryState, 'not_found');
    assert.equal(sliceMiss.governance.state, 'not_found');
  } finally {
    cleanIndex.close();
  }

  const partialRepo = createSourceRepo({ includeUnsupported: true });
  const partialStore = createTempDir('codeindex-gov-partial-store-');
  await indexRepository(partialRepo, partialStore);
  const partialIndex = loadIndex(partialStore);

  try {
    const queryPartial = queryIndex(partialIndex, 'greet');
    assert.equal(queryPartial.queryState, 'partial');
    assert.equal(queryPartial.governance.partial, true);
    assert.ok(queryPartial.governance.coverage.unsupportedFiles > 0);

    const outlineUnsupported = outlineFile(partialIndex, { path: 'notes.txt' });
    assert.equal(outlineUnsupported.queryState, 'partial');
    assert.equal(outlineUnsupported.governance.partial, true);
  } finally {
    partialIndex.close();
  }
});

function parseJsonStderr(stderr) {
  const start = stderr.indexOf('{');
  assert.notEqual(start, -1, `Expected JSON object in stderr, got: ${stderr}`);
  return JSON.parse(stderr.slice(start));
}

test('CLI supports preflight --json, index --require-source --json, and unified JSON error payloads', async () => {
  const cli = path.resolve('bin/codeindex.js');
  const sourceRepo = createSourceRepo();
  const binaryRepo = createBinaryOnlyRepo();
  const store = createTempDir('codeindex-gov-cli-store-');

  const preflightOk = spawnSync(process.execPath, [cli, 'preflight', '--repo', sourceRepo, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(preflightOk.status, 0);
  const okJson = JSON.parse(preflightOk.stdout);
  assert.equal(okJson.verdict, 'source_ready');
  assert.equal(okJson.isSourceTarget, true);

  const preflightBad = spawnSync(process.execPath, [cli, 'preflight', '--repo', binaryRepo, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(preflightBad.status, 2);
  const badJson = JSON.parse(preflightBad.stdout);
  assert.equal(badJson.verdict, 'non_source_target');
  assert.equal(badJson.isSourceTarget, false);

  const indexBad = spawnSync(
    process.execPath,
    [cli, 'index', '--repo', binaryRepo, '--store', store, '--require-source', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(indexBad.status, 1);
  const indexErr = parseJsonStderr(indexBad.stderr);
  assert.equal(indexErr.status, 'error');
  assert.equal(indexErr.queryState, 'error');
  assert.equal(indexErr.error.code, 'non_source_target');
  assert.equal(indexErr.error.details.verdict, 'non_source_target');

  await indexRepository(sourceRepo, store);

  const queryErrRun = spawnSync(
    process.execPath,
    [cli, 'query', '--store', store, '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(queryErrRun.status, 1);
  const queryErr = parseJsonStderr(queryErrRun.stderr);
  assert.equal(queryErr.status, 'error');
  assert.equal(queryErr.queryState, 'error');
  assert.equal(queryErr.error.code, 'query_failed');

  const outlineErrRun = spawnSync(
    process.execPath,
    [cli, 'outline', '--store', store, '--path', '../secret.js', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(outlineErrRun.status, 1);
  const outlineErr = parseJsonStderr(outlineErrRun.stderr);
  assert.equal(outlineErr.status, 'error');
  assert.equal(outlineErr.queryState, 'error');
  assert.equal(outlineErr.error.code, 'invalid_path');

  const sliceErrRun = spawnSync(
    process.execPath,
    [cli, 'slice', '--store', store, '--path', 'src/app.js', '--start-line', '0', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(sliceErrRun.status, 1);
  const sliceErr = parseJsonStderr(sliceErrRun.stderr);
  assert.equal(sliceErr.status, 'error');
  assert.equal(sliceErr.queryState, 'error');
  assert.equal(sliceErr.error.code, 'invalid_range');
});
