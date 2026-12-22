

import * as vscode from 'vscode';
import { routeOnce } from '../agent/core/routeOnce';
import type { EditGate } from '../edits/applyEdit';
import { PRODUCT_NAME } from '../shared/branding';

const SYSTEM = `You are a precise code editor. The user gives an instruction and a code
selection. Reply with ONLY the rewritten code that should replace the selection — no prose,
no markdown fences, no explanation.`;

function stripFences(text: string): string {
  const m = /^\s*```[a-zA-Z0-9]*\n([\s\S]*?)\n```\s*$/.exec(text);
  return m ? m[1] : text;
}

export function registerInlineChat(editGate: EditGate): vscode.Disposable {
  return vscode.commands.registerCommand('tiermux.inlineChat', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { void vscode.window.showInformationMessage('Open a file first.'); return; }
    const instruction = await vscode.window.showInputBox({ prompt: 'Inline edit instruction', placeHolder: 'e.g. add error handling' });
    if (!instruction) return;

    const sel = editor.selection;
    const useWholeFile = sel.isEmpty;
    const range = useWholeFile ? new vscode.Range(0, 0, editor.document.lineCount, 0) : sel;
    const code = editor.document.getText(useWholeFile ? undefined : sel);
    const lang = editor.document.languageId;

    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `${PRODUCT_NAME}: editing…` }, async () => {
      try {
        const result = await routeOnce(
          [
            { role: 'system', content: SYSTEM },
            { role: 'user', content: `Instruction: ${instruction}\n\nLanguage: ${lang}\n\nCode:\n\`\`\`${lang}\n${code}\n\`\`\`` },
          ],
          { taskKind: 'coding', label: 'inlineChat' },
        );
        const newCode = stripFences(result.text).trimEnd();
        if (useWholeFile) {
          const res = await editGate.write(editor.document.uri, newCode + '\n');
          // A refusal (user reject, dirty buffer, refused applyEdit) used to be dropped here, so the
          // instruction looked like it ran and nothing happened (audit 2026-12-22).
          if (!res.applied && res.error) void vscode.window.showWarningMessage(`${PRODUCT_NAME}: ${res.error}`);
        } else {
          const edit = new vscode.WorkspaceEdit();
          edit.replace(editor.document.uri, range, newCode);
          if (!(await vscode.workspace.applyEdit(edit))) {
            void vscode.window.showWarningMessage(`${PRODUCT_NAME}: VS Code refused the edit (the file may be read-only, or another extension vetoed it).`);
          }
        }
      } catch (e) {
        void vscode.window.showErrorMessage(`Inline edit failed: ${e instanceof Error ? e.message : e}`);
      }
    });
  });
}
