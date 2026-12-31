import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Build legacy needles dynamically so this test file itself never contains them verbatim.
const LEGACY_PATTERN = new RegExp(
  ['cu' + 'dane', 'ti' + 'tan' + 'bot', 'ti' + 'tan' + '-bot', 'ti' + 'tan' + '_bot'].join('|'),
  'i',
);

const SCAN_DIRS = ['src', 'scripts', 'tests', '.github'];
const SCAN_EXTS = new Set(['.js', '.mjs', '.cjs', '.json', '.md', '.txt', '.yml', '.yaml', '.sh', '.sql', '.env', '.example']);
const SKIP_NAMES = new Set(['.git', 'node_modules', 'logs', 'backups', '.env', 'package-lock.json']);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (
      SCAN_EXTS.has(path.extname(entry.name)) ||
      ['Dockerfile', '.env.example', '.dockerignore', '.gitignore'].includes(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function trackedAndWorkspaceFiles() {
  const set = new Set();
  try {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
    for (const rel of tracked.split('\0').filter(Boolean)) {
      const full = path.join(root, rel);
      if (!SKIP_NAMES.has(rel) && fs.existsSync(full) && fs.statSync(full).isFile()) set.add(full);
    }
  } catch {
    // git unavailable — fall back to directory walk below
  }
  for (const dir of SCAN_DIRS) {
    for (const f of walk(path.join(root, dir))) set.add(f);
  }
  for (const f of fs.readdirSync(root)) {
    const full = path.join(root, f);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    if (SKIP_NAMES.has(f)) continue;
    if (
      SCAN_EXTS.has(path.extname(f)) ||
      ['Dockerfile', '.env.example', '.dockerignore', '.gitignore'].includes(f) ||
      f.endsWith('.md') || f.endsWith('.txt')
    ) {
      set.add(full);
    }
  }
  return [...set].sort();
}

test('no pre-rename legacy branding anywhere in source, tests, or docs', () => {
  const offenders = [];
  for (const file of trackedAndWorkspaceFiles()) {
    const rel = path.relative(root, file);
    if (rel === '.env') continue;
    const content = fs.readFileSync(file, 'utf8');
    const idx = content.search(LEGACY_PATTERN);
    if (idx !== -1) {
      const line = content.slice(0, idx).split('\n').length;
      offenders.push(`${rel}:${line} -> ${JSON.stringify(content.slice(Math.max(0, idx - 20), idx + 30))}`);
    }
  }
  assert.deepEqual(offenders, [], `Legacy brand references found:\n${offenders.join('\n')}`);
});

test('package metadata, entry point, and docs use Xuto and multi-platform branding', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'xuto');
  assert.match(pkg.description, /Discord/i);
  assert.match(pkg.description, /Telegram/i);

  const indexJs = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  assert.match(indexJs, /main/);
  assert.match(indexJs, /src\/app\.js/);

  const { BRAND_NAME, DEFAULT_BRANDING } = await import('../src/core/defaults.js');
  assert.equal(BRAND_NAME, 'Xuto');
  assert.equal(DEFAULT_BRANDING.name, 'Xuto');
  assert.equal(DEFAULT_BRANDING.footerText, 'Xuto');
});

test('Privacy Policy (PP.md) and Terms of Service (TOS.md) are simple, direct, and cover both platforms', () => {
  const pp = fs.readFileSync(path.join(root, 'PP.md'), 'utf8');
  const tos = fs.readFileSync(path.join(root, 'TOS.md'), 'utf8');

  for (const [name, doc] of [['PP.md', pp], ['TOS.md', tos]]) {
    assert.ok(doc.length > 800, `${name} should have meaningful content`);
    assert.ok(doc.length < 12_000, `${name} should stay concise (${doc.length} bytes)`);
    assert.match(doc, /Xuto/);
    assert.match(doc, /Discord/);
    assert.match(doc, /Telegram/);
    assert.doesNotMatch(doc, /\b(TODO|TBD)\b|lorem ipsum/i);
  }

  // Essential privacy topics
  assert.match(pp, /data (we )?collect|Data We Collect/i);
  assert.match(pp, /how we use|How We Use/i);
  assert.match(pp, /delete|removal|rights/i);
  assert.match(pp, /PostgreSQL|database|store/i);

  // Essential terms topics
  assert.match(tos, /acceptable use|Acceptable Use/i);
  assert.match(tos, /termination|suspend|remove/i);
  assert.match(tos, /liability|warrant/i);
});
