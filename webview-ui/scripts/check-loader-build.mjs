// Check the loader's build — the last step of `npm run build:loader`.
//
// The relay's `npm run copy:loader` takes exactly six files from
// dist/remote-loader/ and refuses an incomplete loader; this check fails the
// build instead, here, where the mistake was made: every file is there and
// not empty, `version.txt` says which loader it is, and nothing else was
// emitted (a stray chunk would be a file the copy leaves behind, and a page
// that cannot find it).
//
// Usage: node scripts/check-loader-build.mjs [dir]

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(process.argv[2] ?? path.join(here, '../../dist/remote-loader'));

/** The files the relay's copy command requires (wingman-relay, scripts/copy-loader.ts). */
const RELAY_FILES = [
  'icon-192.png',
  'icon-512.png',
  'index.html',
  'loader.js',
  'manifest.webmanifest',
  'sw.js',
];

/** The loader's version record, read by the copy command. */
const VERSION_FILE = 'version.txt';

const problems = [];
let present;
try {
  present = readdirSync(dir).sort();
} catch {
  console.error(`the loader was not built: ${dir} does not exist`);
  process.exit(1);
}

for (const file of RELAY_FILES) {
  if (!present.includes(file)) problems.push(`${file} is missing`);
  else if (statSync(path.join(dir, file)).size === 0) problems.push(`${file} is empty`);
}
if (!present.includes(VERSION_FILE)) {
  problems.push(`${VERSION_FILE} is missing`);
} else if (!/^\d+$/.test(readFileSync(path.join(dir, VERSION_FILE), 'utf8').trim())) {
  problems.push(`${VERSION_FILE} does not hold a whole number`);
}
for (const file of present) {
  if (!RELAY_FILES.includes(file) && file !== VERSION_FILE) {
    problems.push(`${file} was emitted, and the relay would not copy it`);
  }
}

if (problems.length > 0) {
  console.error(`the loader's build is not what the relay takes (${dir}):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`the loader's build is complete: ${RELAY_FILES.length} files and ${VERSION_FILE}`);
