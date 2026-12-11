#!/usr/bin/env node
// Builds the Firefox extension into firefox-extension/dist (plain copies: no bundler, no minifier).
//   node firefox-extension/scripts/build.mjs          -> dist/
//   node firefox-extension/scripts/build.mjs --zip    -> dist/ + artifacts/bopbop-firefox-<version>.zip
//                                                        + artifacts/bopbop-firefox-<version>-source.zip (for AMO review)
// The page agent (agent.js) and the overlay (overlay.js) are shared with the Chrome extension: they are copied
// unchanged from prototype/src/page/.
import { cpSync, mkdirSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');
const PAGE = join(ROOT, '..', 'src', 'page');

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });
cpSync(join(ROOT, 'manifest.json'), join(DIST, 'manifest.json'));
for (const f of readdirSync(join(ROOT, 'src'))) cpSync(join(ROOT, 'src', f), join(DIST, f));
cpSync(join(PAGE, 'agent.js'), join(DIST, 'agent.js'));
cpSync(join(PAGE, 'overlay.js'), join(DIST, 'overlay.js'));
cpSync(join(ROOT, 'icons'), join(DIST, 'icons'), { recursive: true });

const { version } = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
console.log(`built ${DIST} (version ${version})`);

if (process.argv.includes('--zip')) {
  const out = join(ROOT, 'artifacts');
  mkdirSync(out, { recursive: true });
  const zip = join(out, `bopbop-firefox-${version}.zip`);
  rmSync(zip, { force: true });
  // -X: no extra file attributes; files at the zip root (manifest.json first)
  execFileSync('zip', ['-X', '-r', zip, 'manifest.json', '.'], { cwd: DIST, stdio: 'ignore' });
  console.log(`zipped ${zip}`);
  // the source archive: the add-on sources + the shared page files, at their repo paths (see SOURCE-README.md)
  const src = join(out, `bopbop-firefox-${version}-source.zip`);
  rmSync(src, { force: true });
  const files = [
    'prototype/firefox-extension/SOURCE-README.md',
    'prototype/firefox-extension/manifest.json',
    'prototype/firefox-extension/src',
    'prototype/firefox-extension/icons',
    'prototype/firefox-extension/scripts/build.mjs',
    'prototype/src/page/agent.js',
    'prototype/src/page/overlay.js',
  ];
  execFileSync('zip', ['-X', '-r', src, ...files], { cwd: join(ROOT, '..', '..'), stdio: 'ignore' });
  console.log(`zipped ${src}`);
}
