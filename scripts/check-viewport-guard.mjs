#!/usr/bin/env node
// Fail if the installed iPhone app could lose the bottom of the screen again.
//
// With viewport-fit=cover and the black-translucent status bar, iOS launches
// the Home Screen app one status bar (~55-60 pt) short of the screen and only
// grows it if the document asks for more. A root sized in dvh never asks, so
// every bottom bar floats above a dead band that nothing can paint into. That
// cost three rounds to find (PR 126 forced a re-measure, PR 129 pushed the
// bars down into the band and got them clipped). The fix is one CSS rule in
// styles.css; this check keeps it there and keeps it last.
//
//   node scripts/check-viewport-guard.mjs
//
// Exit 0 = fine, 1 = the rule is missing or something overrides it.

import { readFileSync } from 'fs';

const css = readFileSync('styles.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const errors = [];

const standalone = /@media\s*\(display-mode:\s*standalone\)[^{]*\{\s*html,\s*body[^{]*\{\s*min-height:\s*100vh;?\s*\}/;
const m = standalone.exec(css);
if (!m) errors.push('styles.css lost the (display-mode: standalone) rule that sizes html, body at min-height: 100vh.');
if (!/html\.ios-standalone\s*,/.test(css)) errors.push('styles.css lost the html.ios-standalone fallback rule.');

// Nothing after the standalone rule may size the root in dvh/svh again.
if (m) {
  const after = css.slice(m.index + m[0].length);
  if (/(^|[}\s,])(html|body)\s*[,{][^}]*min-height:\s*100[ds]vh/.test(after)) {
    errors.push('a rule after the standalone fix sizes html/body in dvh or svh, which brings the gap back.');
  }
}

const meta = readFileSync('index.html', 'utf8');
if (!/viewport-fit=cover/.test(meta)) errors.push('index.html viewport meta lost viewport-fit=cover.');

if (errors.length) {
  console.error('check-viewport-guard: the iPhone Home Screen bottom gap would come back:');
  for (const e of errors) console.error('  ' + e);
  process.exit(1);
}
console.log('check-viewport-guard: OK — installed-app root is sized in vh');
