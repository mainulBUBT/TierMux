// Commit-message prompt + diff shaping — pure text, no vscode, so the e2e suite can lock the
// prompt/model choices without a git extension. The model call itself lives in commitMessage.ts.
//
// Model choice (2026-12-13, user direction): commit generation runs on the STRONG 'chat' chain,
// not the speed-ordered 'trivial' table it used before. Summarizing a multi-file diff into an
// accurate subject is a comprehension task, and the package.json description of
// `tiermux.utilityModel` already promised "'auto' prefers a strong keyless model" — the trivial
// table contradicted it. A configured utilityModel still heads the chain as a preference, and
// routeOnce walks the rest of the chain on failure, so strength costs nothing in availability.

export const COMMIT_SYSTEM = `You write git commit messages. Output ONLY the commit message text — no preamble, no markdown, no fences, no JSON, no explanation.

First decide what kind of change this is from the diff: feat (new behavior), fix (bug fix), refactor (restructure with no behavior change), perf, docs, test, build/ci, style, chore. If the repo's recent commits (shown by the user) follow a convention — type(scope):, a ticket prefix, plain sentences — follow THAT convention exactly, including casing; the type/scope guidance below applies only when the repo's own history doesn't dictate a style.

Subject line:
- Imperative present tense, as if completing "This commit …": "add", not "adds"/"added" (unless the repo style is past tense)
- Aim for 50 characters or fewer, never over 72; no trailing period
- Name the behavior change or the bug fixed — not the file list, not "update code", not diff mechanics
- Use a scope like feat(auth): only when it names the main area touched and the repo style uses scopes

Body — only when the change is non-trivial (several areas, a behavior change worth explaining, or a non-obvious why):
- Blank line after the subject, then 1-3 short sentences or a few bullets grouped by area: what changed and why, especially anything not visible from the subject alone
- Wrap lines at about 72 characters; use "- " bullets for multi-part changes
- Skip the body for a one-line fix or a small docs tweak

Hard rules:
- Never copy secrets, tokens, passwords, keys or personal data from the diff into the message, even partially
- Don't invent ticket numbers, issue links, or motivations the diff doesn't support
- If the user already typed a partial message, treat it as their intent: keep their wording where it works and complete/refine it instead of replacing it wholesale
- Output the commit message and nothing else

GOOD output:
feat(auth): add refresh-token rotation on login

Access tokens now rotate on every login; the previous refresh
token is revoked so a leaked token dies with the session.

GOOD output (single-line):
fix: handle null user in profile fetch

BAD output (never produce):
- "Here is the commit message: feat: add..."
- markdown fences, JSON, or a bullet-only changelog
- "I cannot generate a commit message without more context"
- a file-by-file list ("Updated a.ts, b.ts and c.ts")
- "Sure, here's a commit message for your changes..."`;

/** Route options for the commit-message call. `model` is the configured utilityModel preference
 *  (undefined for 'auto'); routeOnce hoists it to the chain head and fails over behind it. */
export const COMMIT_TASK_KIND = 'chat';
export const COMMIT_MAX_TOKENS = 512;
export const COMMIT_TEMPERATURE = 0.2;

const DIFF_BUDGET_CHARS = 12_000;

/** Lockfiles / generated / minified paths whose diffs are noise for a commit message. */
const NOISE_FILE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|.+\.min\.(?:js|css)|.+\.map|.+\.lock)$/i;

/** Drop lockfiles, minified/generated files and binary blobs from a unified diff so the model
 *  sees real code changes. Falls back to the original if filtering would remove everything. */
export function filterDiff(diff: string): string {
  const parts = diff.split(/(?=^diff --git )/m);
  const kept = parts.filter((p) => {
    if (!p.startsWith('diff --git')) return true; // preamble, keep
    const path = p.match(/^diff --git a\/(.+?) b\//m)?.[1] ?? '';
    if (path && NOISE_FILE.test(path)) return false;
    if (/^Binary files .* differ$/m.test(p)) return false;
    return true;
  });
  const out = kept.join('');
  return out.trim() ? out : diff;
}

/** Fit a diff into the prompt budget WITHOUT losing files. The old `slice(0, 12000)` kept the
 *  first files whole and silently dropped every later file — the model then described half the
 *  commit. Over budget, the prompt gets a per-file stat header (every file, +/- counts) plus a
 *  fair share of hunk text per file, so the subject can cover the whole change. */
export function shapeDiffForPrompt(diff: string, budget: number = DIFF_BUDGET_CHARS): string {
  if (diff.length <= budget) return diff;
  const parts = diff.split(/(?=^diff --git )/m);
  const preamble = parts.filter((p) => !p.startsWith('diff --git')).join('');
  const sections = parts.filter((p) => p.startsWith('diff --git'));
  if (!sections.length) return diff.slice(0, budget);

  const statOf = (section: string): string => {
    const path = section.match(/^diff --git a\/(.+?) b\//m)?.[1] ?? '(unknown file)';
    let added = 0;
    let removed = 0;
    for (const line of section.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++;
      else if (line.startsWith('-') && !line.startsWith('---')) removed++;
    }
    return `${path} (+${added}/-${removed})`;
  };
  const header = `Files changed (${sections.length}):\n${sections.map(statOf).join('\n')}\n\n[...diff truncated to fit; every file is listed above...]\n\n`;
  const bodyBudget = Math.max(0, budget - preamble.length - header.length);
  // Reserve room for the per-file truncation marker so the shaped diff never exceeds budget.
  const marker = '\n[...end of this file\'s diff truncated...]\n';
  const perFile = Math.max(0, Math.floor(bodyBudget / sections.length) - marker.length);
  if (perFile < 200) {
    // Very many files: keep each file's header lines only — the stat header above names them all.
    const heads = sections.map((s) => `${s.split('\n').slice(0, 4).join('\n')}\n[...hunks omitted...]`);
    return `${preamble}${header}${heads.join('\n')}`.slice(0, budget);
  }
  const bodies = sections.map((s) => (s.length <= perFile ? s : `${s.slice(0, perFile)}${marker}`));
  return `${preamble}${header}${bodies.join('')}`;
}

/** The user turn: repo style first, the user's own half-typed message as intent, then the diff. */
export function buildCommitUserPrompt(opts: { recent: string[]; typed: string; diff: string }): string {
  const styleBlock = opts.recent.length
    ? `Recent commit messages in this repo — match this style and format exactly:\n${opts.recent.map((s) => `- ${s}`).join('\n')}\n\n`
    : '';
  const hintBlock = opts.typed
    ? `The user already started the commit message — treat it as their intent: keep their wording where it works and complete/refine it:\n"${opts.typed}"\n\n`
    : '';
  return `${styleBlock}${hintBlock}Generate a commit message for this diff:\n\n<diff>\n${opts.diff}\n</diff>`;
}
