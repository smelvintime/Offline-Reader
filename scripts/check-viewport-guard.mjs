#!/usr/bin/env node
// Fail if a position: fixed layer anchored to the bottom of the screen is not
// covered by the iPhone short-viewport rules at the end of styles.css.
//
// iOS can leave the layout viewport ~55 px shorter than the screen, and any
// fixed layer that sits on the viewport's bottom edge then floats above the
// real bottom with a dead band under it. platform.js measures the loss and
// styles.css pushes every listed layer back down (html.vp-short …). A new
// bottom bar, sheet or toast that is not on that list brings the gap back,
// only on a real iPhone, only some of the time. Hence this check.
//
//   node scripts/check-viewport-guard.mjs
//
// Exit 0 = every bottom-anchored fixed rule is covered, 1 = one is missing.

import { readFileSync, readdirSync } from 'fs';

const files = ['styles.css', ...readdirSync('css').filter((f) => f.endsWith('.css')).map((f) => 'css/' + f)];

// Flat rule scan: good enough for this codebase's CSS (no nesting; @media and
// @supports blocks only wrap plain rules).
function rules(text) {
  const out = [];
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(clean))) {
    out.push({ selectors: m[1].trim().replace(/^@[^{]*$/, ''), body: m[2] });
  }
  return out;
}

const guarded = new Set();
const anchored = [];
for (const file of files) {
  for (const r of rules(readFileSync(file, 'utf8'))) {
    const sels = r.selectors.split(',').map((s) => s.trim()).filter(Boolean);
    if (sels.every((s) => s.startsWith('html.vp-short '))) {
      sels.forEach((s) => guarded.add(s.slice('html.vp-short '.length)));
      continue;
    }
    if (!/position\s*:\s*fixed/.test(r.body)) continue;
    // Anchored to the bottom edge: inset (all sides) or an explicit bottom.
    if (!/(^|[;\s])(inset|bottom)\s*:/.test(r.body)) continue;
    if (/(^|[;\s])bottom\s*:\s*auto/.test(r.body)) continue;
    sels.forEach((s) => anchored.push({ file, sel: s }));
  }
}

const missing = anchored.filter((a) => !guarded.has(a.sel));
if (missing.length) {
  console.error('check-viewport-guard: these fixed layers sit on the bottom edge but are not in the');
  console.error('html.vp-short rules at the end of styles.css, so the iPhone bottom gap would come back:');
  for (const m of missing) console.error('  ' + m.file + ': ' + m.sel);
  process.exit(1);
}
console.log('check-viewport-guard: OK — ' + anchored.length + ' bottom-anchored fixed layer(s), all covered');
