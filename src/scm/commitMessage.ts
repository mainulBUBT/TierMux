

import * as vscode from 'vscode';
import { routeOnceOrUndefined, utilityModelPreference } from '../agent/core/routeOnce';
import { cleanCommitMessage, looksLikeGarbage, buildTemplateFallback } from './commitMessageClean';
import {
  COMMIT_SYSTEM, COMMIT_TASK_KIND, COMMIT_MAX_TOKENS, COMMIT_TEMPERATURE,
  filterDiff, shapeDiffForPrompt, buildCommitUserPrompt,
} from './commitPrompt';

interface GitRepo {
  rootUri: vscode.Uri;
  inputBox: { value: string };
  diff(cached?: boolean): Promise<string>;
  log?(options?: { maxEntries?: number }): Promise<Array<{ message?: string }>>;
}
interface GitApi { repositories: GitRepo[] }

function getGitApi(): GitApi | undefined {
  const ext = vscode.extensions.getExtension<{ getAPI(v: number): GitApi }>('vscode.git');
  return ext?.isActive ? ext.exports.getAPI(1) : ext?.exports?.getAPI?.(1);
}

export function registerCommitMessage(): vscode.Disposable {
  return vscode.commands.registerCommand('tiermux.generateCommitMessage', () => generateCommitMessage());
}

export async function generateCommitMessage(): Promise<void> {
  const git = getGitApi();
  if (!git || git.repositories.length === 0) {
    void vscode.window.showInformationMessage('No Git repository found.');
    return;
  }
  const repo = git.repositories[0];

  const typed = (repo.inputBox.value || '').trim();
  await vscode.window.withProgress({ location: vscode.ProgressLocation.SourceControl, title: 'Generating commit message…' }, async () => {
    let diff = '';
    try { diff = await repo.diff(true); } catch { /* ignore */ }
    if (!diff || !diff.trim()) {
      try { diff = await repo.diff(false); } catch { /* ignore */ }
    }
    if (!diff || !diff.trim()) {
      void vscode.window.showInformationMessage('No changes to summarize. Stage some changes first.');
      return;
    }
    // Filtered, then shaped to budget per-file: a blunt slice() used to drop every file after
    // the first ~12k chars, so the subject described half the commit (2026-12-13).
    const clipped = shapeDiffForPrompt(filterDiff(diff));

    let recent: string[] = [];
    try {
      const commits = await repo.log?.({ maxEntries: 10 });
      recent = (commits ?? [])
        .map((c) => (c.message ?? '').split('\n')[0].trim())
        .filter((s) => s.length > 0)
        .slice(0, 10);
    } catch { /* style matching is best-effort */ }

    const messages = [
      { role: 'system' as const, content: COMMIT_SYSTEM },
      { role: 'user' as const, content: buildCommitUserPrompt({ recent, typed, diff: clipped }) },
    ];

    try {

      // Up to three models on the STRONG 'chat' chain (gpt-oss-120b class heads, keyless
      // big-pickle/nemotron behind it), not the speed-ordered 'trivial' table: summarizing a
      // whole diff accurately is comprehension work, and the weaker models were the top source
      // of vague subjects (2026-12-13). A configured utilityModel still heads attempt 1 as a
      // preference; a junk response is the only reason left to loop to the next strong model.
      let msg = '';
      const tried: string[] = [];
      for (let attempt = 0; attempt < 3 && !msg; attempt++) {
        const r = await routeOnceOrUndefined(messages, {
          taskKind: COMMIT_TASK_KIND,
          temperature: COMMIT_TEMPERATURE,
          maxTokens: COMMIT_MAX_TOKENS,
          ...(attempt === 0 ? { model: utilityModelPreference() } : {}),
          exclude: tried,
          label: 'commitMessage',
        });
        if (!r) break;
        tried.push(r.key);
        const cleaned = cleanCommitMessage(r.text);
        if (!looksLikeGarbage(cleaned)) msg = cleaned;
      }

      if (!msg || looksLikeGarbage(msg)) {
        msg = buildTemplateFallback(diff);
      }
      if (msg) repo.inputBox.value = msg;
    } catch (e) {

      const fallback = buildTemplateFallback(diff);
      if (fallback) repo.inputBox.value = fallback;
      void vscode.window.showErrorMessage(`Commit message generation failed: ${e instanceof Error ? e.message : e}`);
    }
  });
}
