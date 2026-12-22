/* File-mutation safety, from the 2026-12-22 audit of the edit tools:
 *  - a whole-file rewrite must not mangle bytes the hunk never touched (cp1252, UTF-16, BOM);
 *  - containment must survive a symlink that points out of the workspace;
 *  - `applyEdit` must refuse to clobber an unsaved buffer, and must SAY so when VS Code refuses.
 * TARGETS src/agent/core/tools/v3/{textBytes,editFile,filesystemOps}.ts, tools/resolvePath.ts,
 * src/edits/applyEdit.ts. Run: npm run test:e2e:edit-tools */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { decodeTextFile, encodeTextFile } from '../src/agent/core/tools/v3/textBytes';
import { createEditFileTool } from '../src/agent/core/tools/v3/editFile';
import { createWriteFileTool } from '../src/agent/core/tools/v3/filesystemOps';
import { resolveWorkspacePath } from '../src/agent/core/tools/resolvePath';
import { runWithWorkspaceRoot } from '../src/agent/core/tools/workspaceRoot';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-edittools-'));
const root = vscode.Uri.file(path.join(dir, 'ws'));
fs.mkdirSync(path.join(root.fsPath, 'src'), { recursive: true });
fs.writeFileSync(path.join(root.fsPath, 'package.json'), '{"name":"ws"}\n');
(vscode.workspace as unknown as { workspaceFolders: unknown }).workspaceFolders = [{ uri: root, name: 'ws', index: 0 }];

const run = <T>(fn: () => Promise<T>): Promise<T> => runWithWorkspaceRoot(root.fsPath, fn);
const exec = async (tool: unknown, input: Record<string, unknown>): Promise<string> => {
  const t = tool as { execute: (i: unknown, o: unknown) => Promise<unknown> };
  const r = await t.execute(input, { messages: [], toolCallId: 'tc', abortSignal: undefined });
  return typeof r === 'string' ? r : JSON.stringify(r);
};

async function main(): Promise<void> {
  console.log('— decode/encode round-trips what it can and refuses what it cannot —');
  {
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('a\n')]);
    const dec = decodeTextFile(bomBytes);
    ok('a UTF-8 BOM is remembered, not eaten', 'text' in dec && dec.bom === true && dec.text === 'a\n', JSON.stringify(dec));
    ok('and re-encoded back onto the file', 'text' in dec && [...encodeTextFile(dec.text, dec.bom)].slice(0, 3).join(',') === '239,187,191');

    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café" in cp1252
    const bad1 = decodeTextFile(latin1);
    ok('a cp1252 file is REFUSED, not decoded into U+FFFD', 'error' in bad1 && /UTF-8/i.test(bad1.error), JSON.stringify(bad1));

    const utf16 = new Uint8Array([0xff, 0xfe, 0x61, 0x00]);
    const bad2 = decodeTextFile(utf16);
    ok('a UTF-16 file is refused with its own reason', 'error' in bad2 && /UTF-16/.test(bad2.error), JSON.stringify(bad2));

    const plain = decodeTextFile(new TextEncoder().encode('x\ny\n'));
    ok('plain UTF-8 passes through with no BOM flag', 'text' in plain && plain.bom === false && plain.text === 'x\ny\n');
  }

  console.log('\n— editFile keeps the BOM and never rewrites a file it cannot round-trip —');
  {
    const bomFile = path.join(root.fsPath, 'src', 'bom.php');
    fs.writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<?php\n$a = 1;\n')]));
    const editFile = createEditFileTool({});
    const outBom = await run(() => exec(editFile, { path: 'src/bom.php', search: '$a = 1;', replace: '$a = 2;' }));
    const bytes = fs.readFileSync(bomFile);
    ok('the edit lands', /Edited src\/bom\.php/.test(outBom), outBom.slice(0, 80));
    ok('and the BOM survives the rewrite', bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, [...bytes.slice(0, 3)].join(','));

    const latin1File = path.join(root.fsPath, 'src', 'latin1.txt');
    fs.writeFileSync(latin1File, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x42, 0x0a]));
    const before = fs.readFileSync(latin1File);
    const outLatin = await run(() => exec(editFile, { path: 'src/latin1.txt', search: 'B', replace: 'C' }));
    ok('a non-UTF-8 file is refused with a reason instead of being corrupted',
      /cannot be edited safely/.test(outLatin) && /UTF-8/.test(outLatin), outLatin.slice(0, 140));
    ok('and its bytes are untouched', Buffer.compare(before, fs.readFileSync(latin1File)) === 0);

    const writeFile = createWriteFileTool({});
    const outWrite = await run(() => exec(writeFile, { path: 'src/latin1.txt', content: 'whole new file\n' }));
    ok('writeFile refuses to overwrite binary/non-UTF-8 content blind', /cannot be overwritten as text/.test(outWrite), outWrite.slice(0, 140));
    ok('and that file still has its original bytes', Buffer.compare(before, fs.readFileSync(latin1File)) === 0);
  }

  console.log('\n— a symlink out of the workspace is not an escape hatch —');
  {
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'original\n');
    fs.symlinkSync(outside, path.join(root.fsPath, 'src', 'link'), 'dir');

    let threw = '';
    try { resolveWorkspacePath('src/link/secret.txt'); } catch (e) { threw = e instanceof Error ? e.message : String(e); }
    ok('resolving a path THROUGH the symlink is refused', /symlink/.test(threw), threw);

    const writeFile = createWriteFileTool({});
    const out = await run(() => exec(writeFile, { path: 'src/link/secret.txt', content: 'pwned\n' }));
    ok('and the tool refuses before touching it', /symlink/.test(out) || /escapes|error/.test(out), out.slice(0, 140));
    ok('the file outside the workspace is unchanged', fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8') === 'original\n');

    let insideOk = true;
    try { resolveWorkspacePath('src/bom.php'); } catch { insideOk = false; }
    ok('a normal in-workspace path still resolves', insideOk);
  }

  console.log('\n— applyEdit never clobbers an unsaved buffer, and reports a refusal —');
  {
    const { EditGate } = require('../src/edits/applyEdit') as typeof import('../src/edits/applyEdit');
    const target = path.join(root.fsPath, 'src', 'dirty.ts');
    fs.writeFileSync(target, 'disk content\n');
    const uri = vscode.Uri.file(target);

    // A document with unsaved changes whose DISK content still matches the preview — exactly the
    // shape that used to slip through the disk-only guard and get the buffer wiped.
    (vscode.workspace as unknown as { textDocuments: unknown[] }).textDocuments = [{ uri, isDirty: true, getText: () => 'typed but unsaved\n' }];
    const gate = new EditGate(() => false); // requireConfirm=false → no confirm UI in this probe
    const res = await gate.write(uri, 'from the agent\n');
    ok('a dirty buffer refuses the whole-file write', res.applied === false && /unsaved changes/.test(res.error ?? ''), JSON.stringify(res));
    ok('and the disk still holds what the user had saved', fs.readFileSync(target, 'utf8') === 'disk content\n');

    (vscode.workspace as unknown as { textDocuments: unknown[] }).textDocuments = [];
    const originalApply = vscode.workspace.applyEdit;
    (vscode.workspace as unknown as { applyEdit: unknown }).applyEdit = async () => false;
    const res2 = await gate.write(uri, 'from the agent\n');
    ok('a refused applyEdit comes back WITH an error, not a bare false', res2.applied === false && /refused the edit/i.test(res2.error ?? ''), JSON.stringify(res2));
    (vscode.workspace as unknown as { applyEdit: unknown }).applyEdit = originalApply;
  }

  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }

  console.log(bad === 0 ? '\nEDIT TOOLS HOLD' : `\n${bad} FAILED`);
  process.exit(bad === 0 ? 0 : 1);
}

void main();
