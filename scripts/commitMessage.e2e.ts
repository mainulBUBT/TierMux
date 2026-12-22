/* Commit-message generation — prompt + diff shaping + routing choice (2026-12-13).
 * Locks: (1) noise files/binary dropped from the diff the model sees; (2) an over-budget diff
 * keeps EVERY file represented (stat header + fair-share hunks) instead of the old blunt
 * slice(0, 12000) that silently dropped later files; (3) the prompt carries the repo-convention,
 * imperative-subject, body and no-secrets rules; (4) generation routes on the strong 'chat'
 * chain, not the speed-ordered 'trivial' table. Run: npm run test:e2e:commit-message */
import {
  COMMIT_SYSTEM, COMMIT_TASK_KIND, COMMIT_MAX_TOKENS, COMMIT_TEMPERATURE,
  filterDiff, shapeDiffForPrompt, buildCommitUserPrompt,
} from '../src/scm/commitPrompt';
import { cleanCommitMessage } from '../src/scm/commitMessageClean';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

function fileSection(path: string, body: string): string {
  return `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,3 +1,3 @@\n${body}\n`;
}
function fatFile(path: string, lines: number, tag: string): string {
  const body = Array.from({ length: lines }, (_, i) => `+const ${tag}_${i} = ${i}; // padding padding padding`).join('\n');
  return fileSection(path, body);
}

// ── 1. filterDiff drops noise, keeps code ─────────────────────────────────────
{
  const diff = [
    fileSection('src/auth.ts', '+export const login = () => {};'),
    fileSection('package-lock.json', '+{"lockfileVersion": 3,}'),
    fileSection('src/logo.png', 'Binary files a/src/logo.png and b/src/logo.png differ'),
    fileSection('dist/app.min.js', '+minified();'),
  ].join('');
  const out = filterDiff(diff);
  ok('code file kept', out.includes('src/auth.ts') && out.includes('login'));
  ok('lockfile dropped', !out.includes('package-lock.json'));
  ok('binary blob dropped', !out.includes('logo.png'));
  ok('minified file dropped', !out.includes('app.min.js'));
  const onlyNoise = fileSection('yarn.lock', '+noise');
  ok('all-noise diff falls back to the original', filterDiff(onlyNoise) === onlyNoise);
}

// ── 2. shapeDiffForPrompt: fits → unchanged; over budget → every file survives ─
{
  const small = fileSection('src/a.ts', '+const a = 1;');
  ok('under budget is returned untouched', shapeDiffForPrompt(small) === small);

  const big = fatFile('src/one.ts', 300, 'one') + fatFile('src/two.ts', 300, 'two') + fatFile('src/three.ts', 300, 'three');
  ok('fixture really is over budget', big.length > 12_000, `${big.length}`);
  const shaped = shapeDiffForPrompt(big, 12_000);
  ok('shaped output fits the budget', shaped.length <= 12_000, `${shaped.length}`);
  ok('every file is named in the stat header', ['src/one.ts', 'src/two.ts', 'src/three.ts'].every((p) => shaped.includes(p)), shaped.slice(0, 120).replace(/\n/g, ' | '));
  ok('stat header carries +/- counts', /src\/two\.ts \(\+300\/-0\)/.test(shaped));
  ok('truncation is declared, not silent', shaped.includes('truncated'));
  ok('each file still shows hunks (fair share, not first-file-wins)', shaped.includes('one_0 = 0') && shaped.includes('two_0 = 0') && shaped.includes('three_0 = 0'));

  const many = Array.from({ length: 60 }, (_, i) => fatFile(`src/f${i}.ts`, 80, `f${i}`)).join('');
  const shapedMany = shapeDiffForPrompt(many, 12_000);
  ok('many-files output fits the budget', shapedMany.length <= 12_000, `${shapedMany.length}`);
  ok('many-files: every file still named', ['src/f0.ts', 'src/f37.ts', 'src/f59.ts'].every((p) => shapedMany.includes(p)));
  ok('many-files: hunks-omitted path declared', shapedMany.includes('hunks omitted'));
}

// ── 3. user prompt assembly ───────────────────────────────────────────────────
{
  const withStyle = buildCommitUserPrompt({ recent: ['fix(agent): cap budget', 'feat(ui): add picker'], typed: '', diff: 'DIFF' });
  ok('recent style block present and exact', withStyle.includes('match this style and format exactly') && withStyle.includes('- fix(agent): cap budget'));
  ok('diff wrapped', withStyle.includes('<diff>\nDIFF\n</diff>'));
  ok('no typed hint when the box is empty', !withStyle.includes('already started'));
  const withTyped = buildCommitUserPrompt({ recent: [], typed: 'wip auth thing', diff: 'DIFF' });
  ok('typed partial message carried as intent', withTyped.includes('"wip auth thing"') && withTyped.includes('their intent'));
  ok('no style block without history', !withTyped.includes('Recent commit messages'));
}

// ── 4. the system prompt carries the rules that make subjects accurate ────────
{
  ok('output-only contract', COMMIT_SYSTEM.includes('Output ONLY the commit message text'));
  ok('repo convention wins over generic rules', COMMIT_SYSTEM.includes('follow THAT convention exactly'));
  ok('imperative + length discipline', COMMIT_SYSTEM.includes('Imperative present tense') && COMMIT_SYSTEM.includes('50 characters') && COMMIT_SYSTEM.includes('never over 72'));
  ok('body only for non-trivial changes', COMMIT_SYSTEM.includes('only when the change is non-trivial'));
  ok('secrets never copied', /Never copy secrets/.test(COMMIT_SYSTEM));
  ok('no invented tickets', COMMIT_SYSTEM.includes("Don't invent ticket numbers"));
  ok('few-shot anchors present', COMMIT_SYSTEM.includes('GOOD output:') && COMMIT_SYSTEM.includes('BAD output (never produce)'));
}

// ── 5. routing: strong chain, room for a body ─────────────────────────────────
{
  ok('commit generation routes on the strong chat chain, not trivial', COMMIT_TASK_KIND === 'chat', COMMIT_TASK_KIND);
  ok('token budget fits subject + body', COMMIT_MAX_TOKENS >= 512, `${COMMIT_MAX_TOKENS}`);
  ok('near-deterministic despite the strong chain', COMMIT_TEMPERATURE > 0 && COMMIT_TEMPERATURE <= 0.3, `${COMMIT_TEMPERATURE}`);
  // the cleaner still strips the junk shapes a strong model occasionally emits
  ok('pipeline sanity: fenced good reply survives cleaning',
    cleanCommitMessage('```\nfix(auth): guard null session\n```') === 'fix(auth): guard null session');

  // Shapes a free model actually emits, each of which used to leak into the input box.
  ok('a bold subject with a body loses its asterisks',
    cleanCommitMessage('**feat: add x**\n\nBody line one') === 'feat: add x\n\nBody line one',
    JSON.stringify(cleanCommitMessage('**feat: add x**\n\nBody line one')));
  ok('a numbered list reply loses its first marker',
    cleanCommitMessage('1. feat: add x\n2. body') === 'feat: add x\n2. body',
    JSON.stringify(cleanCommitMessage('1. feat: add x\n2. body')));
  ok('an inline-code subject loses its backticks',
    cleanCommitMessage('`feat: x`') === 'feat: x', JSON.stringify(cleanCommitMessage('`feat: x`')));
  ok('a plain subject is untouched by those passes',
    cleanCommitMessage('fix(auth): guard null session\n\nDetails') === 'fix(auth): guard null session\n\nDetails');
}

console.log(bad === 0 ? '\nALL PASS' : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
