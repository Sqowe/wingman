// Check the phone UI's build — the last step of `npm run build:remote`.
//
// The extension packs dist/remote/main.js and main.css into one container and
// sends it to the phone (the UI bundle of @sqowe/remote-protocol/host); the
// loader runs them from blob: URLs. This fails the build, here, when the
// output is not that: exactly the two files, not empty; the phone's channel
// swapped in for VS Code's (a phone page that calls acquireVsCodeApi would
// not start); and nothing the page's security policy forbids.
//
// Usage: node scripts/check-remote-build.mjs [dir]

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(process.argv[2] ?? path.join(here, '../../dist/remote'));

const FILES = ['main.css', 'main.js'];
const problems = [];

let present;
try {
  present = readdirSync(dir).sort();
} catch {
  console.error(`the phone UI was not built: ${dir} does not exist`);
  process.exit(1);
}
if (JSON.stringify(present) !== JSON.stringify(FILES)) {
  problems.push(`it holds ${present.join(', ') || 'nothing'} — the extension sends ${FILES.join(' and ')}`);
}

const js = present.includes('main.js') ? readFileSync(path.join(dir, 'main.js'), 'utf8') : '';
if (js.length === 0) problems.push('main.js is missing or empty');
const css = present.includes('main.css') ? readFileSync(path.join(dir, 'main.css'), 'utf8') : '';
// The app's own styles and the phone's theme are in it: a page without them
// shows unstyled.
if (css.trim().length === 0) problems.push('main.css is missing or empty');
else if (!/--vscode-foreground\s*:/.test(css)) {
  problems.push("main.css does not define the phone's theme (remote/theme.css)");
}
if (js.includes('acquireVsCodeApi')) {
  problems.push("main.js calls VS Code's channel: the phone's (remote/remoteApi.ts) was not swapped in");
}
if (js.length > 0 && !js.includes('wingmanLoader')) {
  problems.push("main.js does not reach the loader's interface (window.wingmanLoader)");
}
for (const forbidden of ['eval(', 'new Function(', 'import.meta']) {
  if (js.includes(forbidden)) problems.push(`main.js contains ${forbidden}, which the page cannot run`);
}

if (problems.length > 0) {
  console.error(`the phone UI's build is not what the extension sends (${dir}):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log('the phone UI\'s build is complete: main.js and main.css, on the loader\'s channel');
