/* Attachment classification — the extension/dialog mapping that decides how a picked file is
 * sent to a model (image data URL vs PDF FilePart vs extracted text). Untested until the
 * 2026-12-22 audit: `.bmp`/`.ico` were attachable but hidden from the open-dialog filter.
 * Run: npm run test:e2e:attachments */
import {
  kindForPath, mimeForPath, isSupportedAttachmentPath, ATTACHMENT_FILE_FILTERS, IMAGE_BYTE_LIMIT,
} from '../src/util/extractAttachments';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

console.log('— kindForPath maps an extension to the wire shape —');
ok('png is an image', kindForPath('/ws/shot.PNG') === 'image');
ok('jpeg is an image', kindForPath('/ws/photo.jpeg') === 'image');
ok('pdf is a pdf', kindForPath('/ws/report.pdf') === 'pdf');
ok('docx is a doc', kindForPath('/ws/spec.DOCX') === 'doc');
ok('markdown is a doc (text-extracted)', kindForPath('/ws/README.md') === 'doc');
ok('an unknown extension is a plain file', kindForPath('/ws/data.csv') === 'file');
ok('a dotless file is a plain file', kindForPath('/ws/Makefile') === 'file');
// A dot in a DIRECTORY must not be read as the extension ("my.folder/README" → "folder/README").
ok('a dotted directory does not become the extension', kindForPath('/ws/my.folder/README') === 'file');

console.log('\n— mimeForPath —');
ok('png mime', mimeForPath('/ws/a.png') === 'image/png');
ok('svg keeps its xml type', mimeForPath('/ws/a.svg') === 'image/svg+xml');
ok('docx keeps the long OOXML type', mimeForPath('/ws/a.docx').startsWith('application/vnd.openxmlformats'));
ok('unknown falls back to octet-stream', mimeForPath('/ws/a.bin') === 'application/octet-stream');

console.log('\n— the dialog filter and the accept-list agree —');
ok('markdown is attachable', isSupportedAttachmentPath('/ws/README.md'));
ok('json is attachable', isSupportedAttachmentPath('/ws/package.json'));
ok('csv is not attachable', !isSupportedAttachmentPath('/ws/data.csv'));
ok('a dotless file is not attachable', !isSupportedAttachmentPath('/ws/Makefile'));
{
  // Everything kindForPath classifies must be reachable from the dialog, or the file can be
  // drag-dropped but never picked by hand (`.bmp`/`.ico` were exactly that).
  const allSupported = ATTACHMENT_FILE_FILTERS['All supported'].map((e) => `x.${e}`);
  for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'pdf', 'docx', 'doc', 'md', 'markdown', 'txt', 'json', 'rst']) {
    ok(`dialog lists .${ext}`, allSupported.includes(`x.${ext}`), ATTACHMENT_FILE_FILTERS['All supported'].join(','));
  }
  for (const ext of ATTACHMENT_FILE_FILTERS['All supported']) {
    ok(`filter entry .${ext} is attachable`, isSupportedAttachmentPath(`/ws/x.${ext}`), ext);
  }
  for (const ext of ATTACHMENT_FILE_FILTERS['Images']) {
    ok(`image filter entry .${ext} classifies as an image`, kindForPath(`/ws/x.${ext}`) === 'image', ext);
  }
  // Every attachable extension must appear in at least one dialog filter.
  for (const ext of ['bmp', 'ico']) {
    ok(`.${ext} is in a filter group`, Object.values(ATTACHMENT_FILE_FILTERS).some((list) => list.includes(ext)));
  }
}

console.log('\n— size caps —');
ok('the image cap is 8 MB', IMAGE_BYTE_LIMIT === 8 * 1024 * 1024, String(IMAGE_BYTE_LIMIT));

console.log(bad === 0 ? '\nATTACHMENT MAPPING HOLDS' : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
