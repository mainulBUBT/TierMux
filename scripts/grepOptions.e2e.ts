/* grep must answer "which files?" (-l) and "what's around it?" (-C) without a readFile, and must
 * not lose what it found. Also pins three older faults from the 2026-09-05 review: `path` went
 * to ripgrep raw (so `../` searched OUTSIDE the workspace); rg exit 2 with matches on stdout was
 * turned into {error}; and at the 20KB cap rg was never killed, so the timer rejected and threw
 * away the buffer. Assertions are about OUTPUT SHAPE only. Run: npm run test:e2e:grep-options */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createGlobTool, createGrepTool } from '../src/agent/core/tools/v3/search';
import { runWithWorkspaceRoot } from '../src/agent/core/tools/workspaceRoot';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };
const paths = (out: string) => out.split('\n').filter(Boolean).map((l) => l.replace(/^\.\//, '')).sort();

// Two sibling dirs under one parent: the workspace, and a neighbour it must never see.
const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grep-'));
const root = path.join(parent, 'ws');
const sibling = path.join(parent, 'ws-backup');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.mkdirSync(sibling);
fs.writeFileSync(path.join(root, 'src', 'a.ts'), [
  'const before2 = 1;',
  'const before1 = 2;',
  'export const NEEDLE = 3;',
  'const after1 = 4;',
  'const after2 = 5;',
].join('\n'));
fs.writeFileSync(path.join(root, 'src', 'b.ts'), 'import { NEEDLE } from "./a";\n');
fs.writeFileSync(path.join(root, 'src', 'c.ts'), 'const needle = "lowercase only";\n');
fs.writeFileSync(path.join(root, 'notes.md'), 'NEEDLE appears in prose too.\n');
fs.writeFileSync(path.join(sibling, '.env'), 'SECRET_NEEDLE=hunter2\n');

const grep = createGrepTool() as { execute: (a: unknown, o?: unknown) => Promise<string | { error: string }> };
const run = (args: unknown) => runWithWorkspaceRoot(root, async () => {
  const r = await grep.execute(args, {});
  return typeof r === 'string' ? r : `ERROR: ${r.error}`;
});

async function main() {
  console.log('— the default shape is unchanged: path:line:text —');
  const plain = await run({ pattern: 'NEEDLE' });
  ok('matches carry a line number', /a\.ts:3:/.test(plain), plain.split('\n')[0]);
  ok('every file with a match is present', /b\.ts:/.test(plain) && /notes\.md:/.test(plain));
  ok('a case-mismatched line is absent by default', !/c\.ts:/.test(plain));

  console.log('\n— filesOnly answers "where is X used?" with paths alone —');
  const only = await run({ pattern: 'NEEDLE', filesOnly: true });
  ok('exactly the three matching paths, nothing else',
    JSON.stringify(paths(only)) === JSON.stringify(['notes.md', 'src/a.ts', 'src/b.ts']), only.replace(/\n/g, ' | '));

  console.log('\n— context returns the surrounding lines instead of a whole-file read —');
  const ctx = await run({ pattern: 'NEEDLE', glob: 'a.ts', context: 2 });
  ok('two lines before are included', /before2/.test(ctx) && /before1/.test(ctx), ctx.replace(/\n/g, ' | '));
  ok('two lines after are included', /after1/.test(ctx) && /after2/.test(ctx));
  const ctx0 = await run({ pattern: 'NEEDLE', glob: 'a.ts', context: 0 });
  ok('context: 0 prints a single line, like absent', !/before1/.test(ctx0), ctx0.replace(/\n/g, ' | '));

  console.log('\n— ignoreCase widens the match —');
  const ci = await run({ pattern: 'NEEDLE', ignoreCase: true });
  ok('the lowercase file now matches', /c\.ts:/.test(ci), ci.replace(/\n/g, ' | '));

  console.log('\n— the options compose, and a miss is still a clean miss —');
  const both = await run({ pattern: 'needle', filesOnly: true, ignoreCase: true, path: 'src' });
  ok('filesOnly + ignoreCase + path scope',
    JSON.stringify(paths(both)) === JSON.stringify(['src/a.ts', 'src/b.ts', 'src/c.ts']), both.replace(/\n/g, ' | '));
  const miss = await run({ pattern: 'ZZZ_NOT_PRESENT', filesOnly: true });
  ok('no matches still LEADS with "(no matches)" (then the ignored-files note)', miss.startsWith('(no matches)'), JSON.stringify(miss));

  console.log('\n— `path` is confined to the workspace like every other tool —');
  const escape = await run({ pattern: 'SECRET_NEEDLE', path: '../ws-backup', filesOnly: true });
  ok('`../` is refused, not searched', escape.startsWith('ERROR: Path escapes the workspace'), escape.slice(0, 80));
  const abs = await run({ pattern: 'SECRET_NEEDLE', path: sibling, filesOnly: true });
  ok('an absolute path outside the root never reaches the sibling', !/hunter2|\.env/.test(abs), abs.slice(0, 80));
  const inside = await run({ pattern: 'NEEDLE', path: path.join(root, 'src'), filesOnly: true });
  ok('an absolute path INSIDE the root still works, relative in the output',
    JSON.stringify(paths(inside)) === JSON.stringify(['src/a.ts', 'src/b.ts']), inside.replace(/\n/g, ' | '));

  console.log('\n— a path error elsewhere in the tree does not discard the matches —');
  const locked = path.join(root, 'locked');
  fs.mkdirSync(locked);
  fs.chmodSync(locked, 0o000);
  let withLocked = '';
  try {
    withLocked = await run({ pattern: 'NEEDLE', filesOnly: true });
  } finally {
    fs.chmodSync(locked, 0o755);
    fs.rmdirSync(locked);
  }
  // Root can read a chmod-000 dir, so on a root-run CI this case simply degrades to the
  // ordinary success shape — the assertion holds either way.
  ok('rg exit 2 with matches still returns them',
    JSON.stringify(paths(withLocked)) === JSON.stringify(['notes.md', 'src/a.ts', 'src/b.ts']), withLocked.slice(0, 100));
  const emptyErr = await run({ pattern: 'NEEDLE', path: 'does-not-exist' });
  ok('an empty result with a real error is still an error', emptyErr.startsWith('ERROR:'), emptyErr.slice(0, 80));

  console.log('\n— the output cap stops the search instead of waiting for the timeout —');
  // -m 200 bounds one file at ~210 lines, so the lines themselves must be wide to pass 20KB.
  const big = Array.from({ length: 400 }, (_, i) => `line ${i} NEEDLE ${'x'.repeat(200)}`).join('\n');
  fs.writeFileSync(path.join(root, 'big.txt'), big);
  const t0 = Date.now();
  const capped = await run({ pattern: 'NEEDLE', glob: 'big.txt', context: 10 });
  const ms = Date.now() - t0;
  ok('a huge result returns promptly, not after 15s', ms < 5_000, `${ms}ms`);
  ok('it returns content, not a timeout error', !capped.startsWith('ERROR:'), capped.slice(0, 60));
  ok('the marker says the search was stopped early', /search stopped early/.test(capped), capped.slice(-120));
  ok('and does not invent a total', !/of [\d,]+ chars omitted/.test(capped));

  console.log('\n— ignored and hidden files: a blind spot that is SAID, and an opt-in that stays narrow —');
  // `.ignore` is honoured by rg with or without a git repo, so it stands in for .gitignore here.
  fs.writeFileSync(path.join(root, '.ignore'), 'ignored/\nnode_modules/\n');
  fs.mkdirSync(path.join(root, 'ignored'));
  fs.writeFileSync(path.join(root, 'ignored', 'x.ts'), 'export const ONLYHERE = 1;\n');
  fs.writeFileSync(path.join(root, '.hidden.md'), 'ONLYHERE lives in a dotfile\n');
  fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'i.js'), 'module.exports = "ONLYHERE";\n');

  const blind = await run({ pattern: 'ONLYHERE' });
  ok('by default ignored and hidden files are NOT searched (unchanged)', blind.startsWith('(no matches)') && !/ignored\/x\.ts|\.hidden\.md/.test(blind), blind);
  ok('and the empty result says so, pointing at includeIgnored with a narrow scope',
    /gitignore'd and hidden files are not searched/.test(blind) && /includeIgnored:true/.test(blind) && /narrow/.test(blind), blind);
  const found = await run({ pattern: 'NEEDLE', filesOnly: true });
  ok('a search that HAS matches carries no such note', !/not searched/.test(found), found);

  const opt = await run({ pattern: 'ONLYHERE', filesOnly: true, includeIgnored: true });
  ok('includeIgnored:true reaches the ignored file and the dotfile',
    JSON.stringify(paths(opt)) === JSON.stringify(['.hidden.md', 'ignored/x.ts']), opt.replace(/\n/g, ' | '));
  ok('but never node_modules, even though the ignore filters are off', !/node_modules/.test(opt), opt);
  const none = await run({ pattern: 'NOSUCHTHING', includeIgnored: true });
  ok('with includeIgnored an empty result is plain (nothing left to caveat)', none === '(no matches)', none);

  console.log('\n— glob under a workspace-root override walks that root —');
  const glob = createGlobTool() as { execute: (a: unknown, o?: unknown) => Promise<string | { error: string }> };
  const g = await runWithWorkspaceRoot(root, async () => { const r = await glob.execute({ pattern: 'src/**/*.ts' }, {}); return typeof r === 'string' ? r : `ERROR: ${r.error}`; });
  ok('glob lists the matching files', paths(g).join() === 'src/a.ts,src/b.ts,src/c.ts', g);

  console.log('\n— fixedString matches literal code fragments, regex chars and all —');
  fs.writeFileSync(path.join(root, 'src', 'lit.ts'), 'const v = arr[0].value;\nconst w = arr0Xvalue;\nconst u = a+b;\nconst t = aaab;\n');
  const lit = await run({ pattern: 'arr[0].value', fixedString: true });
  ok('fixedString finds the literal line', /lit\.ts:1:.*arr\[0\]\.value/.test(lit), lit.replace(/\n/g, ' | '));
  ok('…and not the regex-shaped neighbour', !/arr0Xvalue/.test(lit), lit.replace(/\n/g, ' | '));
  const rx = await run({ pattern: 'a+b' });
  ok('without fixedString the same pattern is a regex (matches aaab, not a+b)', /lit\.ts:4:/.test(rx) && !/a\+b;/.test(rx), rx.replace(/\n/g, ' | '));

  console.log(`\n${bad === 0 ? 'ALL PASS' : `${bad} FAILED`}`);
}

main()
  .catch((e) => { console.error('harness crashed:', e); bad++; })
  .finally(() => {
    fs.rmSync(parent, { recursive: true, force: true });
    process.exitCode = bad === 0 ? 0 : 1;
  });
