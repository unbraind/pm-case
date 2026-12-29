import { testTimeout } from './support/time.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { npmEnvironment, testEnvironment } from '../scripts/environment.ts';

test('package gate refuses each missing linked proof document from the real packed file list', () => {
  const root = mkdtempSync(join(tmpdir(), 'case-pack-policy-'));
  try {
    // npm 10 runs prepare during its dry-run pack.
    for (const path of ['src', 'index.ts', 'dist', 'scripts/prepare-merge-driver.ts', 'package.json', 'manifest.json', 'README.md', 'LICENSE', 'CHANGELOG.md', 'ARCHITECTURE.md', 'docs']) cpSync(path, join(root, path), { recursive: true });
    const run = () => spawnSync(process.execPath, [resolve('scripts/pack-gate.ts')], { cwd: root, env: testEnvironment(npmEnvironment(process.env)), encoding: 'utf8', timeout: testTimeout(30000) });
    const baseline = run(); assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
    for (const [file, message] of [
      ['dist/index.js', 'Package entrypoint is missing'],
      ...['docs/real-data.md', 'docs/real-data-receipt.json', 'docs/public-harness-receipt.json'].map(file => [file, `Package document is missing: ${file}`]),
    ]) {
      rmSync(join(root, file));
      try { const rejected = run(); assert.equal(rejected.status, 1); assert.ok(rejected.stderr.includes(message)); }
      finally { cpSync(file, join(root, file)); }
    }
    const stale = join(root, 'dist', 'stale.js');
    writeFileSync(stale, 'export const stale = true;\n');
    assert.match(run().stderr, /Tarball contains a stale or undeclared emitted source/);
    rmSync(stale);
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { files: string[] };
    manifest.files.push('extra.txt');
    writeFileSync(join(root, 'extra.txt'), 'unapproved package asset\n');
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
    assert.match(run().stderr, /Package allowlist failed: extra.txt/);
    writeFileSync(join(root, 'package.json'), '{');
    assert.match(run().stderr, /Package enumeration failed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
