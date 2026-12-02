// Per-edit lint gate: the VERIFY gate proves the project, this proves the FILES the turn
// touched still pass the project's own linter. Same contract as verifyCommand.ts — detection
// is manifest-driven and silent (undefined) when nothing honest exists, a non-zero exit feeds
// `agent.lintFixRounds`, and a linter that cannot run is "no signal", never a failure.
//
// Check-only by construction: every detected command is a lint/check mode (`eslint`,
// `biome lint`, `pint --test`, `ruff check`, `rubocop`) — never a formatter in fix mode, so a
// reformat can't exit non-zero and loop the fix rounds forever (aider's documented trap).
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { capMiddle } from '../capOutput';
import { runShell } from '../shell';
import { effectiveRootUri } from '../workspaceRoot';
import { isDangerous } from '../../../../edits/commandClassify';
import { hasOnPath } from './verifyCommand';

/** What the lint-fix round can show the model (engine.ts caps the prompt the same way). */
const LINT_OUTPUT_CHARS = 6_000;
/** Beyond this many lintable files a command line is a path salad — skip, quietly. */
const MAX_LINT_FILES = 12;
/** Vendored/generated trees are never the agent's lint problem. */
const IGNORE_RE = /(^|[\\/])(node_modules|vendor|dist|build|coverage|\.git|\.next|out)[\\/]/;

export interface LintSpec {
  /** Command template; `{files}` is replaced by the shell-quoted changed paths. */
  template: string;
  /** Which changed paths this linter covers. */
  exts: RegExp;
}

export interface LintRun {
  /** true = exit 0; false = non-zero; null = could not run — "no signal", never a failure. */
  ok: boolean | null;
  output: string;
}

interface Ctx {
  has: (...rel: string[]) => boolean;
  json: (rel: string) => Record<string, unknown> | undefined;
  text: (rel: string) => string | undefined;
}

function makeCtx(root: string): Ctx {
  const seen = new Map<string, boolean>();
  const exists = (rel: string) => {
    let v = seen.get(rel);
    if (v === undefined) { v = fs.existsSync(path.join(root, rel)); seen.set(rel, v); }
    return v;
  };
  return {
    has: (...rel) => rel.some(exists),
    json: (rel) => (exists(rel) ? (() => { try { return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')); } catch { return undefined; } })() : undefined),
    text: (rel) => (exists(rel) ? (() => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return undefined; } })() : undefined),
  };
}

const JS_TS = /\.[cm]?[jt]sx?$/;

/** A repo-local bin as a runnable command: POSIX gets `./x`, Windows PowerShell needs `.\x`
 *  (a bare relative path is not a command there). */
function relBin(rel: string): string {
  return process.platform === 'win32' ? `'.\\${rel.replace(/\//g, '\\')}'` : `./${rel}`;
}

function detectEslint(c: Ctx): LintSpec | undefined {
  // eslint v8 (.eslintrc*) and v9 (eslint.config.*) are both honoured; package.json's
  // eslintConfig key counts too. Without a config eslint exits 2 on every file — a linter
  // that can only fail is worse than none.
  const configured = c.has(
    'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts',
    '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml',
  ) || c.json('package.json')?.eslintConfig !== undefined;
  if (!configured) return undefined;
  if (!c.has('node_modules/.bin/eslint', 'node_modules/eslint/bin/eslint.js')) return undefined;
  return { template: `${relBin('node_modules/.bin/eslint')} {files}`, exts: JS_TS };
}

function detectBiome(c: Ctx): LintSpec | undefined {
  if (!c.has('node_modules/.bin/biome')) return undefined;
  // `biome lint` is lint-only; `biome check` would also enforce formatting — check mode is
  // the formatter trap this module exists to avoid.
  if (!c.has('biome.json', 'biome.jsonc', '.biome')) return undefined;
  return { template: `${relBin('node_modules/.bin/biome')} lint {files}`, exts: JS_TS };
}

function detectPint(c: Ctx): LintSpec | undefined {
  if (!c.has('vendor/bin/pint') || !hasOnPath('php')) return undefined;
  // Pint defaults to the Laravel preset even unconfigured, which is noise on a non-Laravel
  // repo — require the project's own pint.json or a Laravel dependency.
  const composer = c.text('composer.json') ?? '';
  if (!c.has('pint.json') && !composer.includes('laravel/framework')) return undefined;
  return { template: 'php vendor/bin/pint --test {files}', exts: /\.php$/ };
}

function detectRuff(c: Ctx): LintSpec | undefined {
  const configured = c.has('ruff.toml', '.ruff.toml')
    || /\[tool\.ruff/.test(c.text('pyproject.toml') ?? '');
  if (!configured) return undefined;
  const local = ['.venv/bin/ruff', 'venv/bin/ruff', '.venv/Scripts/ruff.exe', 'venv/Scripts/ruff.exe']
    .find((b) => c.has(b));
  const template = local
    ? `${relBin(local)} check {files}`
    : hasOnPath('ruff') ? 'ruff check {files}' : undefined;
  return template ? { template, exts: /\.py$/ } : undefined;
}

function detectRubocop(c: Ctx): LintSpec | undefined {
  if (!c.has('.rubocop.yml', '.rubocop.yaml')) return undefined;
  if (c.has('Gemfile', 'Gemfile.lock') && hasOnPath('bundle')) {
    return { template: 'bundle exec rubocop {files}', exts: /\.rb$/ };
  }
  return hasOnPath('rubocop') ? { template: 'rubocop {files}', exts: /\.rb$/ } : undefined;
}

/** First match wins — one linter per turn keeps the gate cheap; the order is the priority. */
const DETECTORS: Array<(c: Ctx) => LintSpec | undefined> = [
  detectEslint, detectBiome, detectPint, detectRuff, detectRubocop,
];

/** Zero-LLM detection of the project's per-file linter. Undefined when the workspace has no
 *  honest lint command — the caller then skips the gate quietly. */
export function detectLintSpec(root: string): LintSpec | undefined {
  const c = makeCtx(root);
  for (const detect of DETECTORS) {
    let spec: LintSpec | undefined;
    try { spec = detect(c); } catch { spec = undefined; }
    if (spec) return spec;
  }
  return undefined;
}

const q = (f: string) => `'${f.replaceAll("'", `'\\''`)}'`;

/** Changed paths → lintable, existing, workspace-relative files for this spec. Exported for e2e. */
export function selectLintFiles(root: string, changed: Array<{ path: string; status: string }>, exts: RegExp): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of changed) {
    if (f.status === 'deleted' || !exts.test(f.path) || IGNORE_RE.test(f.path)) continue;
    const rel = path.isAbsolute(f.path) ? path.relative(root, f.path) : f.path.replace(/^\.\//, '');
    if (!rel || rel.startsWith('..') || seen.has(rel)) continue;
    try { if (!fs.statSync(path.join(root, rel)).isFile()) continue; } catch { continue; }
    seen.add(rel);
    out.push(rel);
    if (out.length >= MAX_LINT_FILES) break;
  }
  return out;
}

/** Resolves the lint command for THIS turn: an explicit `tiermux.agent.lintCommand` value
 *  wins ('auto' detects, 'off' disables; `{files}` marks where the file list goes, appended
 *  when absent), otherwise auto-detect from the workspace. Returns undefined when linting is
 *  off, no linter exists, or no changed file is lintable. */
export function resolveLintCommand(changed: Array<{ path: string; status: string }>): { command: string; files: string[] } | undefined {
  const setting = vscode.workspace.getConfiguration('tiermux.agent').get<string>('lintCommand', 'auto');
  const v = setting.trim();
  if (v.toLowerCase() === 'off') return undefined;
  let root: string;
  try { root = effectiveRootUri().fsPath; } catch { return undefined; }
  const files = selectLintFiles(root, changed, /\.[a-z0-9]+$/i);
  if (!files.length) return undefined;
  if (v && v.toLowerCase() !== 'auto') {
    const list = files.map(q).join(' ');
    return { command: v.includes('{files}') ? v.replace('{files}', list) : `${v} ${list}`, files };
  }
  const spec = detectLintSpec(root);
  if (!spec) return undefined;
  const lintable = selectLintFiles(root, changed, spec.exts);
  if (!lintable.length) return undefined;
  return { command: spec.template.replace('{files}', lintable.map(q).join(' ')), files: lintable };
}

/** Runs the lint command as a fresh one-shot spawn at the workspace root — same guards as the
 *  verify gate: `commandApproval: 'never'` and the dangerous-command classifier both apply,
 *  because the command can come from a manifest a cloned repo controls. */
export async function runLintCommand(command: string, signal?: AbortSignal): Promise<LintRun> {
  const none = (output: string): LintRun => ({ ok: null, output });
  try {
    if (vscode.workspace.getConfiguration('tiermux.agent').get<string>('commandApproval', 'always') === 'never') {
      return none('Command execution is disabled (tiermux.agent.commandApproval = "never").');
    }
    if (isDangerous(command)) return none(`Lint command looks destructive and was not run: ${command}`);
    const res = await runShell(command, { cwd: effectiveRootUri().fsPath, timeoutMs: 90_000, signal });
    const errPart = res.stderr ? capMiddle(res.stderr, res.stdout ? 2_500 : LINT_OUTPUT_CHARS) : '';
    const outPart = capMiddle(res.stdout, Math.max(1_000, LINT_OUTPUT_CHARS - errPart.length));
    const output = ((res.error ? res.error + '\n' : '') + outPart + (errPart ? '\n' + errPart : '')).trim();
    if (res.exitCode === null) return { ok: null, output };
    return { ok: res.exitCode === 0, output };
  } catch (e) {
    return none(e instanceof Error ? e.message : String(e));
  }
}
