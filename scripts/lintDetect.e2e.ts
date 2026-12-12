/** lintDetect e2e — per-edit lint-command detection. The lint gate must find the project's
 *  own CHECK-ONLY linter (never a formatter in fix mode), stay silent when there is no honest
 *  command, and only ever cover files the turn actually touched. Fixtures in a temp dir;
 *  nothing installed or run. Run: npm run test:e2e:lint-detect */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { detectLintSpec, selectLintFiles } from '../src/agent/core/tools/workspace/lintCommand';
import { hasOnPath } from '../src/agent/core/tools/workspace/verifyCommand';

let pass = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { pass++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tiermux-lint-detect-'));

/** Build a fixture workspace: keys are relative paths, values are file contents (a value of
 *  null means "empty directory"). */
function fixture(name: string, files: Record<string, string | null>): string {
  const root = path.join(tmpRoot, name);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    if (body === null) { fs.mkdirSync(full, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function expectSpec(name: string, files: Record<string, string | null>, want: RegExp | undefined): void {
  const got = detectLintSpec(fixture(name, files));
  const ok = want === undefined ? got === undefined : !!got && want.test(got.template);
  assert(ok, `${name}: ${JSON.stringify(got)} ${want ? `~ ${want}` : '=== undefined'}`);
}

console.log('\n── 1. eslint: config AND installed bin, both required ──');
expectSpec('eslint-flat', {
  'eslint.config.js': 'export default [];',
  'node_modules/.bin/eslint': '',
}, /eslint \{files\}/);
expectSpec('eslint-legacy', {
  '.eslintrc.json': '{}',
  'node_modules/.bin/eslint': '',
}, /eslint \{files\}/);
expectSpec('eslint-pkgkey', {
  'package.json': JSON.stringify({ eslintConfig: { rules: {} } }),
  'node_modules/.bin/eslint': '',
}, /eslint \{files\}/);
expectSpec('eslint-no-config', {
  'node_modules/.bin/eslint': '',
}, undefined); // eslint exits 2 on every file without a config — a linter that can only fail
expectSpec('eslint-no-bin', {
  'eslint.config.js': 'export default [];',
}, undefined);

console.log('\n── 2. biome: lint-only, never `check` (the formatter trap) ──');
expectSpec('biome', {
  'biome.json': '{}',
  'node_modules/.bin/biome': '',
}, /biome lint \{files\}/);
expectSpec('biome-no-config', {
  'node_modules/.bin/biome': '',
}, undefined);
expectSpec('biome-no-bin', {
  'biome.json': '{}',
}, undefined);

console.log('\n── 3. Priority: eslint outranks biome when a repo has both ──');
{
  const got = detectLintSpec(fixture('eslint-over-biome', {
    'eslint.config.js': 'export default [];',
    'node_modules/.bin/eslint': '',
    'biome.json': '{}',
    'node_modules/.bin/biome': '',
  }));
  assert(!!got && got.template.includes('eslint') && !got.template.includes('biome'),
    `eslint-over-biome: ${JSON.stringify(got)}`);
}

console.log('\n── 4. pint: Laravel PHP only, check mode ──');
const php = hasOnPath('php');
{
  const files = { 'vendor/bin/pint': '', 'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11' } }) };
  const got = php ? detectLintSpec(fixture('pint-laravel', files)) : undefined;
  assert(!php || (!!got && /pint --test \{files\}/.test(got.template) && got.exts.test('a.php') && !got.exts.test('a.ts')),
    `pint-laravel (php=${php}): ${JSON.stringify(got)}`);
  const gotPlain = detectLintSpec(fixture('pint-plain', {
    'vendor/bin/pint': '',
    'composer.json': JSON.stringify({ require: {} }),
  }));
  assert(gotPlain === undefined, `pint without Laravel/pint.json stays silent: ${JSON.stringify(gotPlain)}`);
  const gotJson = php ? detectLintSpec(fixture('pint-json', {
    'vendor/bin/pint': '', 'pint.json': '{}', 'composer.json': '{}',
  })) : undefined;
  assert(!php || !!gotJson, `pint.json is enough (php=${php})`);
}

console.log('\n── 5. ruff: configured AND a binary that exists ──');
{
  const got = detectLintSpec(fixture('ruff-venv', {
    'ruff.toml': 'line-length = 100',
    '.venv/bin/ruff': '',
  }));
  assert(!!got && /ruff check \{files\}|\.venv\/bin\/ruff check \{files\}/.test(got.template) && got.exts.test('a.py') && !got.exts.test('a.ts'),
    `ruff-venv: ${JSON.stringify(got)}`);
  const gotPyproject = detectLintSpec(fixture('ruff-pyproject', {
    'pyproject.toml': '[tool.ruff]\nline-length = 100\n',
    'venv/bin/ruff': '',
  }));
  assert(!!gotPyproject, `ruff via pyproject: ${JSON.stringify(gotPyproject)}`);
  const gotNoBin = detectLintSpec(fixture('ruff-no-bin', { 'ruff.toml': '' }));
  // No venv binary: only a PATH ruff can serve — assert whatever THIS machine honestly has.
  assert((gotNoBin !== undefined) === hasOnPath('ruff'),
    `ruff-no-bin consistent with PATH (hasOnPath=${hasOnPath('ruff')}): ${JSON.stringify(gotNoBin)}`);
  const gotNoCfg = detectLintSpec(fixture('ruff-no-config', { '.venv/bin/ruff': '' }));
  assert(gotNoCfg === undefined, `ruff without config stays silent: ${JSON.stringify(gotNoCfg)}`);
}

console.log('\n── 6. rubocop: config file required ──');
{
  const bundle = hasOnPath('bundle');
  const rubocop = hasOnPath('rubocop');
  const got = detectLintSpec(fixture('rubocop', {
    '.rubocop.yml': 'AllCops:\n  NewCops: enable\n',
    Gemfile: "source 'https://rubygems.org'",
    'Gemfile.lock': '',
  }));
  const want = bundle ? /bundle exec rubocop/ : rubocop ? /rubocop \{files\}/ : undefined;
  const ok = want === undefined ? got === undefined : !!got && want.test(got.template);
  assert(ok, `rubocop (bundle=${bundle}, rubocop=${rubocop}): ${JSON.stringify(got)}`);
  const gotNoCfg = detectLintSpec(fixture('rubocop-no-config', { Gemfile: '', 'Gemfile.lock': '' }));
  assert(gotNoCfg === undefined, `no .rubocop.yml ⇒ silent: ${JSON.stringify(gotNoCfg)}`);
}

console.log('\n── 7. Nothing detectable ⇒ undefined ──');
expectSpec('docs-only', { 'README.md': '# docs' }, undefined);
expectSpec('empty', { '.keep': '' }, undefined);

console.log('\n── 8. selectLintFiles: only touched, existing, lintable files ──');
{
  const root = fixture('select', {
    'src/a.ts': 'x', 'src/b.php': '<?php', 'docs/c.md': 'x',
    'node_modules/pkg/index.js': 'x', 'src/deep/d.py': 'x',
  });
  const changed = [
    { path: 'src/a.ts', status: 'modified' },
    { path: 'src/b.php', status: 'modified' },
    { path: 'docs/c.md', status: 'modified' },
    { path: 'src/a.ts', status: 'deleted' },   // same path, other status — dedupe+status both apply
    { path: 'node_modules/pkg/index.js', status: 'created' },
    { path: 'missing.ts', status: 'created' },  // not on disk
    { path: path.join(root, 'src/deep/d.py'), status: 'modified' }, // absolute → relativized
  ];
  const js = selectLintFiles(root, changed, /\.[cm]?[jt]sx?$/);
  assert(js.length === 1 && js[0] === 'src/a.ts', `JS/TS picks only src/a.ts: ${JSON.stringify(js)}`);
  const php = selectLintFiles(root, changed, /\.php$/);
  assert(php.length === 1 && php[0] === 'src/b.php', `PHP picks only src/b.php: ${JSON.stringify(php)}`);
  const py = selectLintFiles(root, changed, /\.py$/);
  assert(py.length === 1 && py[0] === 'src/deep/d.py', `absolute path relativized: ${JSON.stringify(py)}`);
  // The 12-file cap: a 15-file edit is a path salad, not a lint run.
  const many = Array.from({ length: 15 }, (_, i) => ({ path: `f${i}.ts`, status: 'modified' }));
  for (let i = 0; i < 15; i++) fs.writeFileSync(path.join(root, `f${i}.ts`), 'x');
  assert(selectLintFiles(root, many, /\.ts$/).length === 12, 'capped at 12 files');
}

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`\n${failed === 0 ? '✅' : '❌'} lintDetect e2e: ${pass} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
