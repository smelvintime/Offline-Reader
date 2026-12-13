# Offline Reader — Architecture Contract

This document is the **binding contract** between the modules of this app. Every
module is written against it. If you change a shape here, you change it for
everyone — say so explicitly.

The app is a **static PWA**. No build step, no framework, no bundler. Vanilla
ES2020, plain `<script>` tags, served from GitHub Pages. The only server-side
component is a single Cloudflare Worker that acts as a **content gateway**
(CORS/referer bypass + HTML→JSON normalization). We do not host content.

The same tree also ships as an **iOS/Android app via a Capacitor wrapper**
(see `docs/mobile/PLAN.md` and `docs/mobile/NATIVE_BUILD.md`). Native is a
progressive enhancement behind exactly one module, `js/platform.js` (§2.3):
no other file may reference a Capacitor API, and the plain-web build keeps
working, zero-build, with `Platform.isNative === false` and every native
method degrading to a web fallback. The generated `ios/`/`android/`/`www/`
projects are never committed; the one committed piece of native code is the
local plugin `native/or-zip/` (§2.3).

---

## 1. Content model

The app handles two fundamentally different kinds of chapter:

| kind    | series `type`                | chapter payload         |
| ------- | ---------------------------- | ----------------------- |
| image   | `manga`, `manhwa`            | ordered list of image URLs |
| text    | `lightnovel`, `webnovel`     | ordered list of typed blocks |

Everything else (catalogue browsing, library, progress, import) is shared.

### 1.1 `catalog.json` (schema v2)

```jsonc
{
  "version": 2,
  "generatedAt": "2026-08-07T00:00:00.000Z",
  "series": [ /* Series */ ]
}
```

`Series`:

```jsonc
{
  "id":        "md:32d76d19-…",      // REQUIRED, globally unique, stable across rebuilds
  "type":      "manga",              // REQUIRED: manga | manhwa | lightnovel | webnovel
  "title":     "Jujutsu Kaisen",     // REQUIRED
  "altTitles": ["呪術廻戦"],
  "cover":     "https://…/cover.jpg",// absolute URL, or "covers/<id>.jpg" relative to app root
  "description": "…",
  "author":    "Gege Akutami",
  "artist":    null,
  "status":    "ongoing",            // ongoing | completed | hiatus | cancelled | unknown
  "genres":    ["Action", "Supernatural"],
  "tags":      [],
  "language":  "en",
  "source":    "generic-manga",      // adapter id, or "user" for imported series
  "sourceUrl": "https://example.org/title/…",
  "readingDirection": "ltr",         // ltr | rtl | vertical  (image types only)
  "updatedAt": "2026-08-01T…",
  "chapterCount": 271,
  "chapters":  [ /* Chapter */ ]     // ascending by num, or EPUB spine order (§5)
}
```

`Chapter`:

```jsonc
{
  "id":    "c-0271",                 // REQUIRED, unique within the series, stable
  "num":   271.5,                    // number | null   (decimals allowed)
  "order": 271,                      // optional reading order for imported EPUB sections
  "volume": 30,                      // number | null
  "title": "The Decisive Battle",    // string | null
  "updatedAt": "2026-08-01T…",
  "lang":  "en",
  "wordCount": 3210,                 // text chapters only, approximate

  // Payload — EXACTLY ONE of the following three resolution strategies:
  "pages": ["https://…/1.webp", …],  // image: inline URLs
  "text":  "para one\n\npara two",   // text: inline plain text (small chapters only)
  "src":   "chapters/xxx/c-0271.json"  // either kind: fetch a ChapterFile (see 1.2)
}
```

`mdChapterId` is a **retired** fourth strategy. v1 rows may still carry the
field and the validator still type-checks it, but nothing resolves it: the
code that did called one specific site's API from the browser, which §8 does
not allow. Such a row resolves through the gateway if it has a URL, and
otherwise fails as `no-payload`.

**Rule:** if `wordCount` or `type` says text but the payload is `pages`, the
payload wins. Renderers dispatch on payload shape, then fall back to
`series.type`.

### 1.2 `ChapterFile` — `chapters/**/*.json`

Large payloads (novel prose, long page lists) live in their own file so
`catalog.json` stays small and the service worker can cache chapters on demand.

```jsonc
{
  "seriesId": "gutenberg:84",
  "id":       "c-0003",
  "num":      3,
  "title":    "Chapter III",
  "kind":     "text",                // "text" | "image"

  // kind === "image"
  "pages":    ["https://…/1.webp"],

  // kind === "text"
  "blocks":   [ /* Block */ ],
  "wordCount": 3210,

  // kind === "image", imported-archive rows only (both OPTIONAL):
  "entries":    ["001.jpg", "002.jpg"], // this chapter's member names inside the archive
  "archiveKey": "user:ab12…"            // Store blob key / native archive file name
}
```

For an imported CBZ chapter, `entries` + `archiveKey` are the durable truth
and the **stored** row keeps `pages: []`. Live page URLs are minted per
session by `Importer.hydrateChapter` (§5): object URLs on the web, Capacitor
file URLs on native. **`pages` may carry `blob:`, `capacitor://` or
`…/_capacitor_file_/…` URLs at runtime only — they are NEVER persisted.**
Object URLs die with the session, and the iOS app container path embeds a
UUID that rotates on every app update, so a persisted native URL is a dead
link by the next build. The catalogue resolver treats any persisted
session-local URL as stale and re-hydrates instead of rendering it.

### 1.3 `Block` — the text content primitive

**We never render third-party HTML.** All prose is normalized to a flat list of
typed blocks, and renderers set `textContent`, never `innerHTML`. This is the
XSS boundary: a hostile source site cannot inject script into the reader.

```jsonc
{ "t": "p",  "c": "It was a bright cold day in April…" }
{ "t": "h2", "c": "Chapter Three" }
{ "t": "h3", "c": "Part One" }
{ "t": "hr" }
{ "t": "blockquote", "c": "…" }
{ "t": "pre", "c": "…" }
{ "t": "ul", "items": ["one", "two"] }
{ "t": "ol", "items": ["one", "two"] }
{ "t": "img", "src": "https://…", "alt": "Illustration" }
{ "t": "note", "c": "Translator's note: …" }
```

Allowed `t` values: `p h2 h3 h4 hr blockquote pre ul ol img note`.
Unknown types MUST be rendered as `p` (never dropped silently, never trusted).

Inline emphasis is intentionally not supported in v2 — prose reads fine without
it and it keeps the XSS boundary trivially auditable.

---

## 2. Module map

Load order in `index.html` (this order is part of the contract):

```
js/config.js        window.OR_CONFIG                          — owned by integrator
js/platform.js      window.Platform  (the ONLY Capacitor module) — agent: platform
js/store.js         window.Store                              — owned by integrator
js/covers.js        window.Covers    (pure SVG cover generator, no screen) — agent: catalogue
jszip.min.js
js/image-zoom.js    window.ImageZoom (scoped manga/manhwa pinch + pan)
js/reader.js        image reader (CBZ + online image chapters) — pre-existing
js/novel-voice.js   window.NovelVoice (optional — reader voice, §2.14) — agent: novel-voice
js/novel-reader.js  window.NovelReader                        — agent: novel-reader
js/importer.js      window.Importer                           — agent: importer
js/goals.js         window.Goals  (optional — app must run without it) — agent: goals
js/thoughts.js      window.Thoughts  (thoughts-screen + end-of-book UI) — agent: thoughts
js/sources.js       window.Sources   (sources-screen + home shelf)      — agent: sources
js/settings.js      window.AppSettings (settings-screen + theme engine + focus sheet) — agent: settings
js/onboarding.js    window.Onboarding (first-run setup book; optional — settings.js falls back to the focus sheet) — agent: onboarding
js/catalogue.js     window.Catalogue  (boots the app)         — agent: catalogue
```

`platform.js` sits before `store.js` because it is the only module with no
dependencies and everything after it may consult `Platform.isNative`.
`covers.js` is dependency-free and loads before reader.js (it registers no
screen). `thoughts.js` / `sources.js` / `settings.js` load after reader.js
(they register screens) and before catalogue.js (which boots). `settings.js`
applies the app theme **at parse time** (documentElement attribute + custom
properties read synchronously from prefs) so the first paint is already
themed (§2.10).

**Deletability rule.** `goals.js`, `covers.js`, `thoughts.js`, `sources.js`,
`settings.js` and `novel-voice.js` are each individually **deletable**: with
any one file absent the app boots and runs exactly as without that feature —
every cross-module reference is guarded
(`window.X && typeof window.X.y === 'function'`), every slot stays empty,
every button is simply not rendered, every event goes unheard.
`novel-voice.js` loads *before* novel-reader.js (it registers no screen and
touches nothing at parse time) purely so the guarantee "the reader sees
`window.NovelVoice` iff the file shipped" holds by construction.

Each feature module **creates its own DOM at init time** (`document.body.append`)
rather than relying on markup in `index.html`. This keeps `index.html` free of
merge conflicts. Each module owns exactly its own JS file and CSS file; do not
edit another module's files. The Phase 7 CSS files are `css/thoughts.css`
(class prefix `tho-`), `css/sources.css` (`src-`) and `css/settings.css`
(`set-`), linked in the head after `css/goals.css`; `covers.js` has no
stylesheet — consumers style the `<svg>` in their own sheets.

The service-worker cache is `CACHE_NAME` in `sw.js` (`cbz-reader-v*`, bumped
whenever a precached asset changes — `scripts/check-sw-cache.mjs` enforces
it), and `SHELL_ASSETS` precaches the full module list above plus all eight
CSS files — the five optional JS modules (`covers`, `thoughts`, `sources`,
`settings`, `novel-voice`) and their stylesheets are in the shell. NOT in the
shell: `js/novel-voice-worker.js` and `vendor/tts/**` (~24 MB), which follow the
typeface rule — cached on first use, into their own **`or-voice-engine-v1`**
cache so a shell bump does not re-bill the download. `activate` therefore
reaps only caches named `cbz-reader-*`: this origin also holds
`or-voice-engine-v1` and the voice runtime's model caches
(`transformers-cache`, `kokoro-voices`, ~90 MB of downloaded weights), and
deleting those on a shell bump would silently re-charge the narrator download
every release.

**Changing a precached asset means bumping `CACHE_NAME` (binding).** The shell
is served cache-first and `activate` deletes only caches whose name differs, so
new `css/**`, `js/**`, `styles.css` or `index.html` shipped under an unchanged
`CACHE_NAME` reaches **nobody** who has already opened the app — the old files
are served from the cache indefinitely. This failure is invisible everywhere it
would normally be caught: the diff is correct, review passes, and the test
pages load from disk rather than through the service worker. It has already
happened twice — two shipped CSS fixes went out against `v5.08` and no reader
saw either.

`scripts/check-sw-cache.mjs` is the guard: it parses `SHELL_ASSETS` and
`CACHE_NAME` out of `sw.js`, diffs the branch against its base, and fails if a
precached asset changed while `CACHE_NAME` did not. It runs on every pull
request via `.github/workflows/ci.yml`, alongside the worker and scraper suites
and the catalogue contract check.

### 2.1 Screens

`window.showScreen(id)` (in `reader.js`) hides every registered screen and shows
one. New screens register themselves:

```js
window.registerScreen(element);   // adds to the hide-all set; call at init
window.showScreen('novel-screen');
```

Screen ids in use: `upload-screen`, `loading-screen`, `reader-screen`,
`home-screen`, `series-screen`, `novel-screen`, `import-screen`,
`goals-screen`, `thoughts-screen`, `sources-screen`, `settings-screen`.

### 2.2 Navigation contract

`window.Catalogue` owns routing. Other modules never call `showScreen` to go
"back" — they call:

```js
Catalogue.openSeries(series)      // show the series detail screen for a Series object
Catalogue.openChapter(series, chapter)  // dispatch to the right reader
Catalogue.goBack()                // return to wherever the user came from
Catalogue.goHome()
```

`Catalogue.openChapter` decides: image payload → `reader.js`
(`loadOnlineChapter`), text payload → `NovelReader.open(...)`.

**Platform-aware boot.** `Catalogue.boot()` awaits
`window.Platform ? Platform.ready : Promise.resolve()` before `ensureDom()`,
so a native launch paints with mirror-restored prefs (§2.3). On the web
`ready` is pre-resolved — one microtask, no perceptible delay. When
`Platform.isNative`, `initMode()` always takes the online branch (the bundled
catalogue is local; `navigator.onLine` is not a boot gate on native) and the
window `offline` handler badges instead of forcing `upload-screen`.
`confirmDelete` awaits `Platform.confirm({...})`, and the version badge in
`#home-version` shows `Platform.appVersion()` on native (the SW cache name on
web).

**The unified back table.** Two dispatchers route "back" on
`document.body.dataset.screen` — platform.js's Android hardware-back
listener and catalogue.js's history `popstate` handler (below).
They are the same semantic table, carried once here; every branch is
guarded, so a deleted optional module's row falls through to
`Catalogue.goBack()` harmlessly:

| screen | action |
| --- | --- |
| `novel-screen` | Android: `NovelReader.close({ navigate: true })` — the module's own exit path (final flush, keydown unwire). Popstate: the same close |
| `reader-screen` | Android: `#close-btn.click()` — runs BOTH registered close listeners (catalogue's progress sync + reader's teardown). Popstate: the same click |
| `loading-screen` | **cancel** (do nothing / step history back to where it was) — a transitional screen; it resolves to a reader on its own, and tearing it down mid-fetch from a gesture helps nobody |
| `import-screen` | `Importer.close()` |
| `goals-screen` | `Goals.close()` |
| `settings-screen` | `AppSettings.close()` |
| `sources-screen` | `Sources.close()` |
| `thoughts-screen` | `Thoughts.close()` |
| `series-screen` | `Catalogue.goBack()` |
| `home-screen` / `upload-screen` | Android: minimize the app. Popstate: root — nothing to unwind |
| anything else | `Catalogue.goBack()` (defensive fall-through) |

The two reader screens must exit through their own close paths — a raw
`goBack()` would only switch screens, leaving orphaned key handlers, a live
progress timer, and no final progress flush. Popstate follows the same
rule, so browser back from a reader lands on its series screen.

**History levels** (catalogue-owned; supersedes PLAN7 §2.11-A's one-entry
sentinel): browser history mirrors **depth**, not screens: library
(`home-screen`/`upload-screen`) 0, a book's details and the module screens
1, a reader 2. Boot runs `history.replaceState({ or: 'lvl', d: 0 }, '')`;
each entry carries its depth, so a `popstate` says which way the user went.
Below the live screen's level is **back**: one route through the table
above. Above it is **forward**: reopen what was last shown at that depth
(`trail[d]`), which is only ever a catalogue book (`openSeries`) or a
reader on one (`resumeProgress`, so it reopens at the stored position).
Nothing to reopen (a module screen, a local-file image session, a book
since removed) steps history back again, so forward is inert there.

A `MutationObserver` on `body[data-screen]` runs `reconcile()` on every
screen change: going up pushes one entry per level (dropping forward
entries, as a link click would); going down calls `history.go(-n)`, keeping
the forward entries, so a book closed with its own close button can still
be reopened with forward. That `history.go` lands a tick later as a
popstate the handler swallows (`histPending`); while it is in flight
nothing may push, because a push would shift the pending traversal. The
swallowed popstate re-runs `reconcile()` instead. Every decision reads the
LIVE `data-screen`, so a transient mismatch resolves on the next event. No
URL changes, no hash routing.

What this buys: browser/PWA back and forward (toolbar buttons, mouse
buttons, Alt+Left/Right / Cmd+[ and ]) and iOS Safari/PWA edge-swipes step
reader ⇄ series screen ⇄ home. On iOS Safari an edge-swipe
inside a reader therefore closes the book, like any other back.
On **native iOS**
the WKWebView back gesture stays at its default — **off** — so the native
app has no edge-swipe anywhere; back is the header affordances (the
deliberate trade-off documented in NATIVE_BUILD.md's "Back gestures"
appendix, §2.3). Android hardware back never touches history directly — it goes
through platform.js's native dispatch, and the screen change it causes is
reconciled like any other.

**Home affordances in both readers.** The novel reader's header carries a
Home icon button after the back chevron: full teardown + final flush
(`api.close({ navigate: false })`) then `Catalogue.goHome()` (guarded, with
a `showScreen('home-screen')` fallback for stripped builds). The image
reader has `#home-btn` in `index.html` next to `#close-btn`; reader.js wires
the teardown (revoke, clear session state, `el.src=''` discipline — without
`location.reload()`) then `Catalogue.goHome()`, and **hides the button
outside series-origin sessions** (`readerOrigin !== 'series'` — mirroring
the `#close-btn` upload-origin special case, where `goHome()` would land on
a worse screen than the upload screen the session came from).
**`#home-btn` is a two-listener contract** like `#close-btn`: reader.js owns
teardown + navigation, catalogue owns the progress flush
(`syncImageProgress(true)` + `refreshSeriesProgress`). Because reader.js
registers its listener at parse time (before catalogue runs), catalogue's
flush is a **document-level capture-phase click listener** filtered to the
button — the capture phase is what guarantees the flush runs before
teardown clears the session state (a same-node bubble listener would always
fire second and flush nothing).

### 2.3 `window.Platform` — the native bridge

`js/platform.js` is the **only** app file allowed to reference a Capacitor
API (the committed plugin's own native sources are the one other place).
IIFE, `'use strict'`, loadable standalone and on pages with no Capacitor: it
detects the native runtime via `window.Capacitor` and reaches plugins through
`window.Capacitor.Plugins.*` at call time. **Every method has a web fallback
and never rejects for expected conditions** — a missing plugin, a cancelled
picker, or a missing file resolves to `null` / `[]` / a no-op, never a
rejection.

```js
window.Platform = {
  isNative,   // boolean — true iff window.Capacitor reports a native platform
  os,         // 'web' | 'ios' | 'android'
  ready,      // Promise — ALWAYS present, never rejects. Resolves after native
              //   init + pref-mirror restore; resolves in the same microtask
              //   on web. Catalogue.boot() awaits it unconditionally.

  appVersion(),   // → Promise<string | null>   (App.getInfo; null on web)
  confirm({ title, message, okLabel, cancelLabel }),
                  // → Promise<boolean>. Dialog plugin; window.confirm fallback.
  charging(),     // → Promise<true|false|null>. Device plugin's battery info, then
                  // navigator.getBattery; null when it cannot tell (Safari).
  haptic(kind),   // 'light' | 'medium' | 'success' | 'warning' → void. No-op on web.
  memoryClass(),  // → 'low' | 'mid' | 'high' — SYNCHRONOUS. Resolution order:
                  //   (1) pref platform.memoryClass when 'low'|'mid'|'high';
                  //   (2) Android: navigator.deviceMemory (≤2 low, ≥6 high);
                  //   (3) iOS: Device.getInfo() machine identifier through a
                  //       static generation table (resolved once during init);
                  //   (4) default 'mid'.
  tuning(),       // → { memoryWindow, cacheWindow, lookBehind, lookAhead,
                  //     maxLoadedChapters, chapterCacheMB, pageCacheMB,
                  //     decodedMB }
                  //   — the PLAN.md §9 budget row for the current class
                  //   (a copy; consumers re-read at session start, not per frame).

  pickFiles({ accept, multiple }),
      // → Promise<PickedFile[] | null>;  PickedFile = { name, size, uri }
      //   null  = no native picker (web / plugin missing) → caller falls back
      //           to its hidden <input>.
      //   []    = the picker opened and the user cancelled (or it errored) —
      //           the caller does NOTHING. This is a deliberate refinement of
      //           the plan's null-only contract: falling back to the <input>
      //           here would open a second dialog on top of the one the user
      //           just dismissed.
      //   The picker copies into the app cache, so `uri` is directly readable;
      //   `name`/`size` are the ORIGINALS — file identity (§5) depends on them.
  readPickedFile(picked),
      // → Promise<File | null> — materializes a picked file into the webview
      //   (fetch(convertFileSrc) → blob → new File) with the ORIGINAL name
      //   stamped back on. For files that must be parsed in JS: EPUB/TXT, and
      //   CBZ only on the fallback path. Never called for large archives.

  zip: {   // backed by the committed native/or-zip plugin; null on web
    list(src),
      // src = { key } (archive under Data/archives/), { uri } (picked file),
      //   or { cachePath } — a RELATIVE path under the app cache dir (the
      //   pageUrl root), '..'-rejected in JS and resolved to an absolute
      //   container path before it reaches the plugin (whose own
      //   outside-container rejection still applies; no plugin API change).
      //   This is what lets a zip-of-CBZs extract its inner archives to
      //   Cache/pages/ and index them natively (§2.6).
      // → Promise<{ name, size }[] | null> — central-directory read only;
      //   zero entry bytes enter the webview.
    extract(src, entryNames, cacheDirKey),  // same three src forms
      // → Promise<string[] | null> — streams just those entries natively to
      //   Cache/pages/<cacheDirKey>/ and returns RELATIVE paths
      //   ('pages/<cacheDirKey>/<file>'), one per entry, in order. Never
      //   returns absolute URLs (see pageUrl).
  },
  pageUrl(relPath),
      // → string | null — SYNCHRONOUS. Converts a relative cache path to a
      //   webview-loadable URL for THIS session (convertFileSrc over a cache
      //   root resolved once at init). Session-local BY DESIGN: the iOS
      //   container path rotates on app update, so output is never persisted.
      //   Rejects paths containing a '..' segment.

  archives: {
    importFromUri(key, uri),  // → Promise<{ size } | null> — native MOVE
                              //   (rename; copy+delete fallback) of the picked
                              //   cache file to Data/archives/<key>. Zero bytes
                              //   in JS. THE archive-save path.
    save(key, blob),          // → Promise<{ size } | null> — bridge write for
                              //   SMALL source blobs only; refuses > 64 MB
                              //   (console.warn + null).
    read(key),                // → Promise<Blob | null> — same 64 MB guard;
                              //   missing file resolves null (the expected miss).
    remove(key),              // → Promise<void>
    releasePages(cacheDirKey),// → Promise<void> — delete one chapter's page dir
    prunePageCache(maxBytes), // → Promise<{ removedDirs, bytes }> — LRU by
                              //   leaf-dir mtime under Cache/pages/
    usage(),                  // → Promise<{ archiveBytes, pageCacheBytes } | null>
    migrateBlob(key, blob, onProgress),
                              // → Promise<{ size } | null> — DELEGATION
                              //   ADDENDUM (assignments.md, not in PLAN §6.1):
                              //   the manage-view "Move library to device
                              //   storage" writer. Chunked Filesystem
                              //   writeFile/appendFile in 8 MB slices,
                              //   idempotent per archive (destination with
                              //   matching size is skipped), onProgress(0..1)
                              //   after each slice. Native-only; null on web.
  },

  onAppUrlOpen(fn),           // register fn(url) for custom-scheme deep links
                              //   (offlinereader://add?url=…) via App
                              //   'appUrlOpen'. NOT the iOS share sheet.

  backup: {                   // eviction insurance for IndexedDB
    write(json),              // → Promise<boolean> —
                              //   Documents/backup/library-<date>.json, keep 3
    readLatest(),             // → Promise<string | null>
  },
}
```

Internal behaviors (not API, but contract):

- **Pref durability.** iOS can evict WKWebView localStorage; native
  Preferences survive. Mirrored keys: `or.prefs`, `or.prefs.series`,
  `or.library`, `or.gap`, `or.autoscroll` (**`or.timer` deliberately not** —
  resurrecting an expired countdown after an eviction would chime for a timer
  the user never saw survive). On `ready`, keys **missing** from localStorage
  are restored from the mirror — a key that exists locally always wins — then
  `Store.prefs.reload()` and guarded `window.reloadReaderPrefs()` run so the
  FIRST post-eviction launch is correct, not the second. Ongoing mirroring:
  the two pref blobs are copied on `or:prefs` (debounced 2 s); ALL mirrored
  keys are copied on `visibilitychange`→hidden and `pagehide`. Those copy
  listeners are registered inside `DOMContentLoaded` — deliberately AFTER
  reader.js's parse-time `visibilitychange` handler, so same-target FIFO
  dispatch lets reader.js save `or.library` first and the mirror snapshot a
  current value instead of being one save behind at kill time.
- **Hardware back** dispatch per the §2.2 unified table. **Status bar
  follows `app.theme`**: platform.js listens to `or:prefs` for `app.*`/null
  keys (debounced past settings.js's re-apply) and sets StatusBar style by
  the theme's luminance — dark set `dark`/`dim`/`black`/`nord`/`forest`,
  light set `light`/`cream`/`sepia`/`tan`; `custom` defers to the
  `data-applum` attribute settings.js stamps. Overlay mode on Android only
  (iOS relies on the existing `black-translucent` meta +
  `viewport-fit=cover`).
- **Back gestures posture (native iOS).**
  `allowsBackForwardNavigationGestures` stays at its WKWebView default —
  **off** — deliberately: readers are protected by construction and no
  screen animates against stale same-document snapshots, at the cost of no
  edge-swipe back anywhere in the native app (header affordances instead).
  `docs/mobile/NATIVE_BUILD.md`'s "Back gestures" appendix carries the full
  trade-off; the default is load-bearing, do not flip it casually.
- **No service-worker management.** platform.js never registers or
  unregisters SWs; reader.js gates its own registration on `isNative`.
- **Origin-gate contingency seam.** A CapacitorHttp-backed
  `window.proxyImageUrl` override ships as a commented, DISABLED branch in
  platform.js, to be enabled only if the on-device origin gate (remote images
  from the Capacitor origin) fails.

**`native/or-zip/`** is the ONLY committed native code in the repo: a local
Capacitor plugin (referenced as `"or-zip": "file:native/or-zip"`) exposing
exactly `list({path}) → {entries:[{name,size}]}` and
`extract({path, entryNames, destDir}) → {paths}` — iOS via ZIPFoundation,
Android via `java.util.zip.ZipFile`. It reads central directories only,
streams extraction natively, never returns entry bytes to JS, and **rejects
any entry that would resolve outside `destDir` (zip-slip) and any path
outside the app container**. The generated `ios/`/`android/` app projects
stay uncommitted (`docs/mobile/NATIVE_BUILD.md` rebuilds them).

### 2.4 `window.Goals` — goals & timers (optional module)

`js/goals.js` + `css/goals.css`. The engine **observes** the app rather than
invading it: reading time comes from watching `body[data-screen]` +
visibility (active = `reader-screen` or `novel-screen` while visible, with an
idle cutoff), metric folds come from the `or:progress` and
`or:upload-progress` events (§2.5), and nothing in reader.js,
novel-reader.js or catalogue.js is ever called for tracking.

```js
window.Goals = {
  openScreen(),          // record the return screen, showScreen('goals-screen')
  close(),               // return via Catalogue.goBack() (the importer precedent)
  startTimer(minutes),   // begin/replace the wall-clock countdown.
                         //   minutes optional → pref goals.timer.minutes.
                         //   NOTE: the argument is only sanity-bounded
                         //   (0 < m ≤ 1440) — app-internal callers may pass
                         //   short test countdowns; the PREF path is what is
                         //   validated to 5..180.
  stopTimer(),
  state(),               // read-only diagnostics:
                         //   { today, streak, timer, session } — today is the
                         //   current DayLog snapshot (or null), timer carries
                         //   { deadline, minutes, remainingMs } or null.
}
```

Contract points:

- **Single writer of `dayLogs`** (§3): goals reads, merges its own arrays in
  memory, and hands `Store.putDayLog` a complete patch.
- **Single writer of `goals.lifetime`** (§3.1) — the all-time ledger, same
  single-writer discipline as dayLogs. Every fold delta goals already
  computes (session seconds, fractional `pctDelta × wc` words, page deltas,
  upload deltas, chapter completions, book finishes) is additionally
  accumulated in memory and persisted at the `persistDay` cadence. Seeded
  **once** from dayLogs when the pref is absent or malformed (a re-seed is a
  floor, not an exact replay — dayLogs suppress same-period re-finish rows);
  a pref that parses clean — **including with fractional numbers** — is
  never re-seeded. **Survives `clearDayLogs`** ("Reset goal history" keeps
  it; a separate "Reset lifetime totals" action zeroes it and sets `since`
  to today). Books semantics: one increment per book per **local day**
  (goals' own per-day dedup set, cleared on rollover) — deliberately
  decoupled from the mutable goal-period dedupe, so a later-day re-finish
  inside one period is lifetime +1 while the period stat stays flat.
  `Goals.state()` exposes a `lifetime` snapshot copy.
- **Folding rules** (the edge cases are the spec — PLAN.md §5.1): per-series
  baseline resets on chapterId change (fold nothing positional for that
  event); deltas clamp at zero; `words += pctDelta × wordCount` only for a
  positive finite wordCount; `chaptersCompleted` on `completed` flipping
  false→true per chapterId per day; **book finished = `row.completed` AND
  `row.chapterId` equals the series' LAST chapter's id** (via
  `Catalogue.getSeries`, guarded; `chapterNum === chapterCount` only as a
  last resort — never `num` arithmetic alone, decimal finales are legal);
  `booksFinished` deduped across the whole books period. Uploads fold from
  `or:upload-progress` under the identity `'upload:' + libraryKey`.
- **Countdown timer** is wall-clock-based: `{ deadline, minutes }` mirrored
  to localStorage `or.timer` (silent-catch; never in the native mirror). The
  1 Hz tick renders `deadline − Date.now()`; a deadline that passed while
  hidden chimes ONCE on resume; cold boot resumes a future deadline and
  silently discards a past one.
- **Mount points**: catalogue's `ensureDom` builds an EMPTY
  `<div id="goals-home-slot">` as a home-registry section (`goals` — pref
  order per §2.11; default: between the Continue rail and Latest updates),
  and a toolbar "Goals" button rendered only when `window.Goals` exists. The
  slot's CONTENTS are goals-owned; catalogue never populates it. The floating
  in-reader pill is solid (no backdrop-filter), appended to `document.body`,
  and docked bottom-RIGHT — bottom-center belongs to the autoscroll bar.
- Per-series exclusion via pref `goals.include` (§3.1), read at fold time;
  an excluded series skips events AND session time.
- No reading reminders. There is no notification permission request, no
  scheduling and no native notifications dependency; goals is timers, chimes
  and history only.

### 2.5 Events registry

Window `CustomEvent`s are the only cross-module signaling besides direct
calls. **Every dispatch is wrapped in try/catch** (a throwing listener must
never fail the write it watched) and **every listener must tolerate the
dispatcher being absent** — these events are broadcast, not RPC.

| event | dispatched by | `detail` |
| --- | --- | --- |
| `or:prefs` | `Store.prefs` (every write, `reload()`, cross-tab storage) | `{ key, value, seriesId }` — a `null` key means "anything may have changed, re-read what you care about" |
| `or:library-changed` | importer.js after commit / delete / bulk import | `{ id }` \| `{ imported }` \| `{ deleted }` |
| `or:progress` | `Store.putProgress` after every successful merge | `{ seriesId, patch, row }` — `row` is the merged Progress |
| `or:goals-changed` | goals.js after any dayLog write or goal-pref change | none |
| `or:upload-progress` | reader.js `saveToLibrary()`, **upload sessions only** (`window.readerOrigin === 'upload'` — online image sessions also pass through `saveToLibrary` but already reach goals via `or:progress`; dispatching for them would double-count every page) | `{ libraryKey, pagesDelta, chaptersDelta, completed }` — deltas against the previous entry's high-water marks, ≥ 0 by construction |
| `or:thoughts-changed` | thoughts.js after any put/delete | `{ id }` \| `{ deleted: id }` |

Theme, focus, home-layout and preset changes all ride the existing
`or:prefs` event; sources rides `or:prefs` (`sources.saved`) and
`or:library-changed`. Note that `or:prefs` now also fires at `persistDay`
cadence for `goals.lifetime` — listeners doing expensive work on it must
key-gate (settings re-applies the theme only for `app.*`/null keys; goals
itself short-circuits `goals.lifetime` to a cheap adopt).

### 2.6 reader.js — image reader amendments

**Zoom belongs to a page, never the application viewport.** `index.html`
disables browser page scaling so rapid control taps cannot enlarge the whole
shell. `js/image-zoom.js` restores magnification only for `.comic-page`: a
two-pointer pinch or double tap transforms that page inside its wrapper, and a
one-pointer drag pans it while magnified. Returning to scale 1 restores native
vertical scrolling. The controller resets before reader teardown so transformed
images cannot retain a composited layer or gesture capture across chapters.

reader.js keeps its historical shape (classic script, NO IIFE, NO
`'use strict'`; its file-scope globals are the API catalogue.js pokes) — the
mobile refactor only added seams:

- **SW registration is gated**: registered only when
  `!(window.Platform && window.Platform.isNative)`.
- **`window.reloadReaderPrefs()`** — re-reads `or.gap` and `or.autoscroll`
  and re-runs `initLibraryList()`. Called (guarded) by platform.js after an
  eviction restore; without it the first post-eviction launch would show
  defaults and an empty library because reader.js consumed those keys at
  parse time.
- **Device-classed windows**: `MEMORY_WINDOW` / `CACHE_WINDOW` /
  `LOOK_BEHIND` / `LOOK_AHEAD` are `let`s seeded with the historical mid
  values and re-read from `Platform.tuning()` at session start. Scroll-mode
  ("∞") windowing: above 800 total pages only chapters within ±2 of current
  render; the rest collapse to fixed-height spacer divs with scrollTop
  compensation.
- **`loadArchives(files)`** is the named upload entry point (the former
  anonymous `#file-input` handler; the input's change handler is now a thin
  shim over it). Upload buttons try
  `Platform.pickFiles({accept: '.cbz,.zip', multiple: true})` first, hidden
  `<input>` fallback.
- **Path-dependent `SIZE_CAP`**: 600 MB for ANY plain-File path on every
  platform (those materialize ArrayBuffers); 2 GB only for sets that arrived
  as `pickFiles` URIs (indexed via `Platform.zip.list`, pages extracted
  per-chapter natively — zero archive bytes in JS, so the cap bounds disk,
  not heap).
- **`or.library` manifest**: native uploads store `{name, size, key}` per
  archive in the entry so "Resume" reopens from disk without re-picking. MRU
  cap 10 on native, 5 on web; a row falling off the list deletes its archive
  files.
- **`window.proxyImageUrl`** exempts `https://localhost/_capacitor_file_/…`
  (Android serves extracted local pages under that origin — a local file that
  only dresses like a remote URL must not be routed through the gateway).
- **Nested zip-of-CBZs on native use zero JS archive bytes** (PLAN.md §13
  deviation 7 closed): a picked outer zip's inner archives are extracted
  natively to `Cache/pages/import-inner/…` and indexed via
  `Platform.zip.list({ cachePath })` (§2.3) — the 600 MB-blob fallback path
  for nested zips is gone. The unified pipeline also moves nested sets into
  `Data/archives/` and writes a resume manifest, so nested sets are now
  resumable (previously they never reached the manifest phase). Web behavior
  unchanged (`cachePath` resolves null on web).
- **`#reader-screen` is pinned dark** (`#0a0a0a` literals, plus a
  higher-specificity `body[data-screen='reader-screen']` background so iOS
  rubber-banding cannot reveal a light themed body) — a light app theme
  (§2.10) never bleaches the comic surround. Reading surfaces are
  reader-themed; the shell is app-themed.

### 2.7 `window.Covers` — generated default covers

`js/covers.js` (owned by the catalogue agent). IIFE, no screen, no CSS file:

```js
window.Covers = {
  element(seriesOrId, opts),  // → SVGSVGElement — a complete generated cover.
                              //   opts: { className } applied to the root svg.
                              //   Accepts a Series or a bare id string.
  designIndex(id),            // → 0..6 (exposed for tests/determinism checks)
}
```

Seven designs in the diamond-logo family (sapling, orchard row, conifer,
fern, seed & sprout, grove at night, the reader silhouette — the last, in
indigo/amber, is also the hand-committed tutorial-book cover).
**Deterministic**: FNV-1a over the series id → `design = h % 7`,
`hue = ((h >>> 3) % 12) * 30`; a series keeps its cover forever. **No text
inside the SVG** and zero content-string interpolation — `createElementNS`
with numeric/enum attributes only; trivially XSS-safe, works offline, ~1–2 KB
of DOM per card. **The palette is self-contained and theme-independent by
design**: a generated cover is content artwork, like a real cover image —
real covers do not repaint when the shell theme changes, and neither do
generated ones.

Adoption (each consumer guards `window.Covers`, falling back to the gradient
placeholder, which stays in the code): catalogue's `placeholder()`,
`spineFallback()`, `heroPlaceholder()` and rail `onerror` handlers
(`cat-cover-svg`); importer's confirm-view cover fallback (`imp-cover-svg`);
sources' browse-card `onerror`. The image-reader upload library rows are
deliberately not adopted (no series id).

### 2.8 `window.Thoughts` — depart your thoughts (optional module)

`js/thoughts.js` + `css/thoughts.css` (`tho-`), screen `thoughts-screen`.
Not "notes" — the UI says "Depart your thoughts" / "Leave a thought".

```js
window.Thoughts = {
  openScreen(),   // the reading surface (record return screen, showScreen)
  close(),        // Catalogue.goBack() (importer precedent)
  open({ seriesId, seriesTitle, chapterId, chapterTitle, kind }),
                  // open the composer sheet prefilled; kind: 'book' | 'chapter'
}
```

- **Cadence**: always offered at book end; per-chapter prompting exists but
  is off by default behind `thoughts.chapterPrompt` (§3.1; the toggle lives
  on thoughts-screen).
- **Book-end triggers, two surfaces**: (1) the novel reader appends a
  guarded `.nv-thoughts-cta` button after `.nv-end` on the last chapter
  (`--nv-*` tokens only, appended AFTER the block list — anchor indices are
  sacred; a smaller variant follows non-final chapter navs when the chapter
  toggle is on). Note `.nv-end` and this CTA render in `chapter`/`infinite`
  modes — the default `paged` mode currently has no book-end marker
  (recorded plan-level gap, PLAN7 completion log). (2) thoughts.js listens
  to `or:progress` for a `completed` flip on the series' last chapter and —
  only when `document.body.dataset.screen === 'reader-screen'` **exactly**
  (novel completion also rides `or:progress`; a looser test would stack the
  chip on the novel surface's own CTA) — shows a floating "Depart your
  thoughts" chip docked bottom-LEFT (solid, no blur; the autoscroll bar owns
  bottom-center, the goals pill bottom-right), auto-dismissing on screen
  change or after 12 s, deduped per series per session, created lazily.
- **Composer**: house bottom sheet, one textarea (maxlength 4000),
  Save/Discard; saving writes `Store.putThought` and dispatches
  `or:thoughts-changed`; a **tappable** toast ("Kept. Tap to read your
  thoughts.", rendered as a `<button>`) opens the reading surface — the
  settings-free entrance, so saved thoughts stay reachable with settings.js
  deleted.
- **Reading surface**: thoughts newest-first grouped by series, each row
  date + kind chip + text (`textContent`, `pre-wrap`), Edit/Delete, chunked
  at 100 rows. A thought's text is the reader's own writing and is
  **third-party at render time** (§7.1).
- Thoughts ride the importer backup (§5) and are storage-contracted in §3.

### 2.9 `window.Sources` — saved sources & browse (optional module)

`js/sources.js` + `css/sources.css` (`src-`), screen `sources-screen`.

```js
window.Sources = {
  openScreen(),   // record return screen, showScreen('sources-screen')
  close(),        // Catalogue.goBack()
}
```

- **Saved sources** live in pref `sources.saved` (§3.1) — bookmarks with
  superpowers; saving never hits the network. The cap (24) **refuses, never
  evicts** (toast on the 25th). URL normalization is **shared, not
  twinned**: sources calls the public `Importer.normalizeUrl` (§5), guarded;
  with Importer absent a minimal local fallback (http(s) check + lowercase
  host + strip hash/credentials) serves save-and-bookmark mode only — it
  deliberately does NOT strip tracking params or sort/trim like the real
  one, and browse/badges are off without Importer anyway, so dedupe merely
  degrades.
- **Home shelf**: catalogue's `ensureDom` builds an EMPTY
  `<div id="sources-home-slot">` (the goals-slot pattern — the slot is a
  fixture, contents are sources-owned). sources.js fills it from its own
  `data-screen` MutationObserver (fill on entering `home-screen` — the
  guaranteed first fill, since catalogue's boot ends in
  `showScreen('home-screen')` after `ensureDom`), plus re-render on
  `or:prefs` (`sources.saved`/null) and `or:library-changed`. Module absent
  → slot stays empty (invisible).
- **Browse**: a source card runs `GET /list` (§6.6); results render as a
  card grid — covers via the `/image` proxy with sources' own local
  `safeImageUrl`/`imgUrl` twins (§7.6 keep-in-sync list), `Covers.element`
  fallback; tapping an item deep-links `Importer.openDialog({ url })`; items
  already in the library (compared via `Importer.normalizeUrl` against
  stored `sourceUrl`s — never re-implemented id hashing) badge "In library"
  and open via `Catalogue.openSeries`. `nextUrl` renders a "More" row.
- **Capability + failure honesty**: first use per session probes `/health`
  and caches `canList`; `not_found`/probe failure flips it off. When listing
  is unavailable (422 `no_adapter`, `list_failed`, `canList` false) the
  browse view shows the honest card ("Open the site … use Add by link") with
  `safeHttpUrl`-checked "Open site" + "Add by link" buttons. **Gateway off**:
  the empty shelf renders nothing; saved sources render as plain
  external-link cards behind the muted gateway-off explainer naming
  `OR_CONFIG.workerBase`. Nothing pretends to work.

### 2.10 `window.AppSettings` — settings, app themes, focus (optional module)

`js/settings.js` + `css/settings.css` (`set-`), screen `settings-screen`.

```js
window.AppSettings = {
  openScreen(), close(),
  maybeOfferFocus(),   // the one-time focus sheet; catalogue calls it guarded
                       //   once, after the first successful renderHome()
}
```

**The app-wide theme engine.** The shell (home, series, upload, importer,
goals, settings, sources, thoughts screens) is themed with the novel
reader's own model, and the image reader stays pinned dark (§2.6).

**`app.theme` is the baseline; `novel.theme` is the override (binding).**
The two are no longer independent:

- **Asked once, up front.** The first-run focus sheet (§2.1) carries a
  second question — the nine **named** palettes as a swatch grid, writing
  `app.theme` on tap and repainting live through the ordinary
  `Store.prefs.on` path, so the choice shows its own result. `custom` is
  deliberately absent there: two colour pickers do not belong in the first
  thirty seconds. It stays in Settings.
- **The reader inherits it.** `readPrefs` defaults `theme` to `app.theme`
  (and `customBg`/`customFg` to `app.customBg`/`app.customFg`), so a reader
  who chose sepia opens their first book in sepia. A series with its own
  stored `novel.theme` still wins — inheritance is the DEFAULT, never an
  override, which is what keeps per-book looks working.
- **`novel.themeScope` decides where a pick lands.** `app` (default) writes
  the per-series theme *and* pushes `app.theme`, re-theming the shell;
  `series` writes the per-series theme only, leaving the shell alone. The
  scope is global, not per-series — it describes how the picker behaves,
  not how one book looks. Switching *to* `app` also pushes the book's
  current theme immediately, since asking to match is itself the request.
  Custom colours follow the same scope, and carry `app.theme: custom` with
  them (a colour the shell is not wearing would be ignored).
- The scope control renders under the swatch grid with a line of prose,
  because a reader has no way to guess a per-book look is on offer.

- At **parse time** settings.js reads `app.theme` (+ custom colors) via
  `Store.prefs`, sets `document.documentElement.dataset.apptheme` and, for
  `custom`, inline `--bg`/`--text` + `data-applum` (luminance rule copied
  from the novel custom theme) — the first paint is already themed, no dark
  flash. It also updates `<meta name="theme-color">` to the theme's bg at
  apply time (only when the applied theme actually changed);
  `manifest.json` colors stay `#0a0a0a` (splash is boot-time; accepted).
- Live re-apply subscribes `Store.prefs.on`, **key-gated** to `app.*`/null
  keys only (`or:prefs` also fires at `goals.lifetime` flush cadence —
  re-theming must not ride every goals flush).
- `css/settings.css` defines, under `html[data-apptheme]` (any value), the
  **derived layer**: `--muted` (58% text/bg `color-mix`), `--surf-1`/
  `--surf`/`--surf-2` (4/8/13% text over transparent), `--border`/
  `--border-soft` (14/8%) — the app-wide equivalent of the novel
  custom-theme derivation. Per named theme it defines the base triple +
  semantic anchors: `--bg`, `--text`, `--accent`, `--accent-ink`, `--prose`
  (the amber family's anchor), `--ok`, `--warn`, `--danger`. The **nine**
  named palettes reuse the novel themes' bg/fg/accent values — `dark`,
  `dim`, `black`, `light`, `cream`, `sepia`, `tan`, `nord`, `forest` — and
  the light themes darken the semantic anchors for contrast; `--prose` is
  always a different color than `--accent` (the amber/indigo split never
  collapses). `custom` supplies only `--bg`/`--text` from JS; accent by
  `data-applum`.
- **Module token re-pointing**: every shell sheet re-points its hard-coded
  white-alpha/status literals at the derived tokens **with the current
  literal as the fallback** — `--cat-surf-1: var(--surf-1,
  rgba(255,255,255,0.04))` and so on across catalogue.css, importer.css,
  goals.css, styles.css; the new sheets consume the tokens from birth.
  Deliberate exceptions, pinned to dark literals: floating chrome that sits
  on fixed dark capsules over reader surfaces (goals pill/toast, importer
  restore toast, thoughts chip) and reader notice banners — following a
  light theme's ink there would be illegible or would repaint the pinned
  reader.
- **No attribute set → today's app**: `styles.css`'s `:root` block remains
  the dark default; the derived layer exists only under `[data-apptheme]`.
  settings.js absent → attribute never set → permanent dark. (Note: an
  *explicitly applied* `dark` theme stamps the attribute and renders the
  novel dark triple — text `#e9e9ec` — rather than styles.css's `#f0f0f0`
  literal; the byte-for-byte-today path is the unset/absent case.)
- UI: "App theme" swatch grid (all nine named swatches + custom + two color
  inputs when custom), the 3-way Focus segmented control, the home-layout
  editor (§2.11), and a guarded "Your thoughts" entry row.

**The focus sheet.** `maybeOfferFocus()` shows a bottom sheet once when
`app.focus` is unset — Books / Comics / Both cards plus a "Start with the
tour" button that opens the tutorial book (rendered only when
`Catalogue.getSeries('fixture:welcome')` returns a row; it settles the pref
to `both` before opening, since every exit writes). Dismissing writes
`both` — it never re-prompts. Never offered when boot lands on
`upload-screen`.

**The home-layout editor** writes `home.sections` (§3.1): one row per
section with visibility pill + ▲/▼ move buttons; the All Series row shows
move buttons but no toggle ("always shown"); absent-module sections still
list with "(not installed)"; "Reset to default" **clears** the pref (writes
the key away) so the focus-derived default applies again.

### 2.11 Catalogue amendments — home registry, focus defaults, boot hook

- **Home section registry.** `ensureDom` builds home as a fixed frame
  (`#home-state` → `#cat-tabs`) plus five registry sections in pref order:
  `continue` (`#cat-continue-section`), `goals` (`#goals-home-slot`),
  `sources` (`#sources-home-slot`), `latest` (`#latest-section` — the one
  index.html-native section: *moved* into position, never rebuilt), and
  `series` (`#series-section` — REORDERABLE, never hideable; its internals
  are a sealed unit). The tabs bar stays fixed above everything because it
  filters the whole home, not just the grid. Order/visibility come from
  `home.sections` read through a validating getter (§3.1); `on: false` sets
  `display: none` and short-circuits the section's render work. Live
  reorder: on `or:prefs` `home.sections`/null, re-append the five singleton
  elements in the new order and `renderHome()`. Settings.js mirrors the
  same validation in its editor — the two implementations are a named
  keep-in-lock-step pair.
- **Focus-derived defaults** (`app.focus`, read by catalogue directly — no
  settings.js dependency; focus shapes *defaults while the reader has not
  chosen*, an explicit choice persists and focus never overrides it):
  1. `currentTab()`'s fallback while `catalogue.tab` is unset: `books` →
     `lightnovel`, `comics` → `manga`, `both` → `all`.
  2. `home.sections` default while unset: `comics` promotes Latest to
     directly under Continue; `books`/`both` keep today's order.
  3. Card-style bias **for untyped series only**: under `books` focus a
     series whose declared type was not recognized renders as a spine
     (`novelCard`) instead of the manga-card default. Because `inferType`
     canonicalizes every series, `normalizeSeries` carries an in-memory
     `untyped` flag (never persisted) capturing the raw fact. Typed series
     never change style under any focus.
  4. Empty-state copy: comics-flavored on `manga`/`manhwa` tabs,
     books-flavored (EPUB import + tutorial) on `lightnovel`/`library`,
     with guarded buttons to `Sources.openScreen()`/`Importer.openDialog()`.
- **Boot hook**: exactly once, after the first successful `renderHome()`,
  catalogue calls `AppSettings.maybeOfferFocus()` guarded. Never on
  `upload-screen` boots.
- **Toolbar**: a Settings button rendered only when `window.AppSettings`
  exists (the Goals-button pattern).

### 2.13 The library card — where your books live

The focus sheet's third block is not a question, it is an answer: the library
lives on this device. `focusAccountBlock()` in `js/settings.js` renders a
heading, a card and one paragraph of copy. There is no control, no state to
read and no module behind it.

> "It lives on this device, and nothing here needs an account to read. You can
> add one later to carry your shelf between phones — until you ask, nothing
> leaves."

**Honesty rules (binding).** The app never reports an account it cannot back,
never exposes a sign-in control that does nothing, and never implies data
leaves the device. There is no network call anywhere near this block and
nothing in it can produce one.

**Scope.** Nothing is uploaded, there is no server, and the README/COPYRIGHT
claims stand as written. A future sync provider **must** revise both — that is
a product decision with a paper trail, not a config change, and it would bring
its own UI rather than reviving a seam that shipped unreachable.

### 2.14 `window.NovelVoice` — reader voice / "Listen" (optional module)

`js/novel-voice.js` + `css/voice.css` (prefix `vc-`) + `js/novel-voice-worker.js`
+ `vendor/tts/**`. Narrates the open book, sentence by sentence, with a
highlight on the spoken sentence, follow-along page turns, chapter
auto-advance, and Media Session transport controls. **Deletable**: with the
file absent (or a browser with neither `speechSynthesis` nor `Worker`,
in which case the module leaves `window.NovelVoice` undefined), the reader
renders no Listen button and behaves exactly as before.

The floating transport is part of the reader chrome, not an independent layer.
A centre/prose tap hides or reveals the transport, header, footer and bottom
page rail together with the same 280 ms motion. Hidden controls are also
`inert` and `aria-hidden`, not merely transparent.

Waiting is shown on the play button only: a spinning ring while a clip is
being generated (armed after 350 ms, so fast clips never flash it), and the
same ring filling clockwise while the chapter pre-buffer is paid. No text sits
beside the buttons; a label that came and went with every slow sentence
resized the centred dock and slid the controls sideways. Screen readers get
"Loading voice" / "Buffering chapter" from a visually hidden live region, and
the play button carries `aria-busy`. The only text the dock prints is
"Nothing to read".

**Cores on the web build.** ONNX Runtime's wasm threads share memory through
`SharedArrayBuffer`, which a browser only allows in a cross-origin isolated
page, and one core on a phone generates audio several times slower than it is
spoken. Static hosting cannot set headers, so `sw.js` adds
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy`
to the documents and workers it serves: `credentialless` on Chromium and
Firefox, `require-corp` on WebKit, which has no `credentialless`. The cost on
WebKit is that hot-linked cross-origin images (source-site covers) are
blocked and fall back to the generated artwork. `js/reader.js` reloads once at
boot when the page is not isolated but the controlling worker says it adds the
headers (`COI_HEADERS?`), so an update takes effect on the launch that installs
it; a first visit is isolated from its next launch. The main thread picks the
thread count (`neuralThreads()`: half the cores, capped at four, with an Apple
touch device taken at six cores because WebKit under-reports them) and the
worker feeds it to ORT through `navigator.hardwareConcurrency`, the one input
ORT's default reads, since kokoro-js does not export ORT's `env`. The voice
sheet's "Ready" line says how many cores the engine got. The native app has no
service worker and runs the model natively; none of this applies there.

Three cores still measured short of real time on a current iPhone. The opt-in
GPU toggle (`voice.gpu`) was offered on phones' browser build to close that gap,
and Safari killed the page on an iPhone 18 Pro Max, so it is desktop-only again
and the phone pays its deficit through a longer pre-buffer
(`NEURAL_PREBUFFER_MAX_SEC`, 45 s). The crash guard still records which device
was running (`or.voiceGuard.device`, for loads and first sentences alike), and
a crash on `webgpu` turns `voice.gpu` off before the paused session comes up,
so a desktop's retry runs on wasm instead of repeating the crash.

**The system voice is never used.** `systemSpeech()` always returns the
unavailable stand-in and `defaultNarrator()` always returns `natural`, so
narration is Kokoro or Trevor on every build, whatever `Platform.speech`
offers or an older stored preference says. The paragraphs below describe the
narrator choice as it once was.

**One narrator.** The iPhone's own voice and `native/or-speech` were removed: narration is Kokoro, or Trevor from voice-server. While listening, Space pauses and resumes.

On a device where the OS narrator exists, that is the default. The natural voice
is one tap away, but it generates slower than it speaks on real hardware, and an
app whose default setting is "silence for ten minutes" is not offering a choice.

**The compact voice is why the first device narrator was written off.** iOS
speaks through a small default voice unless asked otherwise; the Enhanced and
Premium voices are downloads sitting one screen away in Settings. The picker
sorts on iOS's own quality tier and says so when only the compact voice is
installed, because that is a settings problem with a one-minute fix and nothing
in the old code ever surfaced it.

**The neural engine's forward pass runs natively where it can.** `tts.model` is
a plain property on the vendored engine, so `js/novel-voice-worker.js` swaps it
for a call to `native/or-kokoro` (ONNX Runtime on the CPU execution provider)
and everything else — phonemisation, tokenisation, the
voice style slice, the text splitter — stays exactly as vendored. Same weights,
same voices; only the tensor maths crosses the bridge.

Two things were slow, and only one of them was obvious. The first was where the
weights ran: WebAssembly, single-threaded, inside a WebView. The second was
which weights — q8 is *dynamic* quantisation, so the graph pays a
quantise/dequantise conversion at every boundary between its int8 matmuls and
the float convolutions and LSTMs around them. That trade buys a smaller
download, which an app bundle does not need. The native session now prefers
fp32 and falls back through fp16 to q8, and the engine line reports
`inference: native/cpu ×3 fp32` or `inference: wasm`, because "why is this
slow" should never need a rebuild to answer.

No Core ML execution provider, deliberately. It cannot run the quantised
graph's int8 nodes, and on any graph it specialises per input shape — every
group is a different number of phoneme tokens, so a chapter becomes a compile
per sentence. "cpu" here is native ARM across the performance cores, pinned to
half the logical cores because the other half are efficiency cores and a matmul
split across both makes the fast ones wait at every join.

**Lookahead is measured in seconds of playback, not in groups.** The caps
shrink groups on a slow device, so a group-counted cushion gets shorter exactly
where it needs to get longer. And the generation ratio is measured at speed 1
while the reader drains the audio at their chosen rate, so it is compared
against `ratio / rate` — a 1.34× engine is a 0.67× one to a reader at 2×.
`prefetchNeural` fills the queue to `lookaheadSeconds()` of playback and a
timer tops it up mid-clip, because a boundary-only top-up leaves the queue
unattended for precisely the window there was spare capacity to generate in.

**How deep that queue goes depends on whether the device can get ahead at all.**
Below break-even, speculative depth cannot change the arithmetic: inference
still has more work than playback gives it time to finish. Queuing minutes of
audio only pins a phone at full load and turns the deficit into heat. The
steady-state target is therefore zero there, with `NEURAL_LOOKAHEAD_MIN` still
requiring the immediate next group so generation overlaps playback. The useful
head start is paid once by the chapter prebuffer below. Above break-even the
generator genuinely can idle, and that idle is worth protecting; the cushion
only has to absorb wobble, so `lookaheadSeconds()` returns the full cushion
between 1.05× and 1.5× and half of it above.

**The wav cache is FIFO by generation order, deliberately not LRU.** For a
reader going forwards, insertion order is exactly "furthest behind first",
which is the right thing to drop. Refreshing an entry on a cache hit inverted
that: playing a group moved it to the newest end, leaving the group *about to
play* as the oldest entry and therefore first evicted. A shallow queue never
reached the bound; a deep one evicts the next clip and stalls inside audio that
had already been generated.

**The first group after a tap gets its own caps** (`FAST_START_CAPS`): one
sentence, because nothing is generated behind it and its whole length is a wait
someone is sitting through. The lookahead behind it keeps the real caps, so
nothing rendered during that wait is keyed to boundaries that stop existing
when the caps go back to normal.

After that first sample, the adaptive caps are fixed for the listening session.
The generation ratio naturally varies from clip to clip; allowing those samples
to change group boundaries after lookahead has queued audio changes the cache
keys, discards prepared work, and presents as the loading ring spinning in the
middle of a chapter. A later session can choose a new tier from the latest measurement.

Natural-voice prewarming is delayed until the reader has had its first 1.5
seconds and the browser reports idle time. This keeps model startup from
competing with initial pagination and font settling. Pressing Listen sooner
still starts the engine immediately through the normal path.

**Below break-even the deficit is paid up front, not a second at a time.** Over
a chapter of D seconds the engine produces `margin × D` and the reader consumes
`D`, so it ends `(1 − margin) × D` short however cleverly the work is ordered.
No scheduling turns 0.92 into 1.0. But that quantity is fixed, and the only real
choice is when it gets paid: `awaitPrebuffer` holds the first clip until
`prebufferTargetSeconds()` of audio sits generated behind it, showing a
percentage, and then the chapter plays through. Capped at
`NEURAL_PREBUFFER_MAX_SEC` (45 s) of waiting, which does not make a long chapter
gapless — the deficit is what it is — but front-loads as much of it as anyone
will sit through, so the gaps that remain come later and fewer. Only the group a
reader tapped for waits; `bufferedAhead` counts an *unbroken* run, because audio
past a hole cannot be played through it.

**Not on a computer.** A computer (`isDesktop()`) skips the startup wait
entirely and speaks the first clip as soon as it exists, generating ahead
behind it (`lookaheadSeconds`). The cap was raised from 15 s to 45 s for
phones, which raised it for computers too, and since computers became the only
place the voice runs live (phones play stored audio), Play on a slow computer
meant most of a minute of silence. A computer also keeps the voice loaded for
15 minutes after a pause (`DESKTOP_IDLE_MS`), instead of the 30 s that made the
next Play load the model again.

**The GPU is on by default on a computer that has WebGPU** (`gpuPref()`). The
wasm engine on four cores measured about 0.85x realtime on a computer, which
is a pause between every sentence once the startup wait is gone, and the GPU
is many times faster. It stays a setting: an explicit off is kept, a failed
init falls back to wasm for the session (`gpuInitFailed`), and a crash on the
GPU switches it off (the crash guard). The price is the one-time 330 MB
full-precision download. Phones and the native app never take this path.

**Clips are trimmed of Kokoro's padding at generation.** Every clip comes back
with near-silence at each end; played back to back that is two paddings nose to
tail at every group boundary, which is the seam a reader hears as a breath and
which no amount of buffering touches. Trimmed in the worker rather than at
playback, so the cache, the duration the lookahead plans with, and the sound all
agree on how long a clip is.

**A control that throws while syncing is recorded, not swallowed.** `syncSheet`
wraps each control so one stale entry cannot break the rest, and for an unknown
number of builds that catch hid a `ReferenceError`: `removeBtn` was passed to
`syncNeuralStatus` and never declared, because "Remove download" had been
deleted from the sheet on purpose and its references left behind. Evaluating the
argument threw *before* the function was entered, so the natural-voice panel
never synced once — no "Ready", no error text, and a download button frozen at
its build-time label inside an app that ships the weights. Two rounds of
correcting that function's branch logic could not have worked, because no branch
was ever reached. The failure now lands on the engine line, which is already the
screen for "something is wrong and I need to know what". The lesson generalises:
a test that reads a function's logic proves nothing if the function never runs,
so `voice panel` asserts the panel *syncs* before it asserts anything it says.
`window.Platform` is also absent from the test page, which left every
`isNativeApp()` branch untested; that test stubs it.

**There is one modal slot, with one owner.** The reader root's
`data-sheet-owner` is either `reader`, `voice`, or absent. CSS removes every
non-owner sheet and scrim from layout with `display: none`, so even a mobile
WebKit compositor glitch or stale `[hidden]` flag cannot draw two modal layers,
leave a gap between them, or let the wrong one catch a tap. The Aa path only
calls the voice controller when voice actually owns that slot. Each open path
still sweeps stale attributes on the other module, and the backdrop's inertness
is derived from the reader sheet's real state (`syncBackdropInert`). An inert
backdrop outliving its owner is the whole of "the screen will not move".

On narrow screens both sheets animate from a fixed viewport-height destination,
not a percentage of their own height. This is load-bearing on mobile WebKit:
font and row layout can change a sheet's measured height during its first open,
so a percentage transform can overshoot to the top of the reader before
settling. The sheet header is non-shrinking, the body has `min-height: 0`, and
only the body owns contained vertical scrolling. Keep those constraints shared
between `.nv-sheet` and `.vc-sheet`.

**The highlight is a range on the web and a block in the app.** The Custom
Highlight API paints into the same tiles as the text, and the native WebView
does not reliably invalidate those tiles when the registry entry is replaced: in
a columnated, hyphenated reader it leaves the previous ranges lit where they
were, so a reader sees several disconnected patches at once, some ahead of the
voice. The range itself is correct — `apply` clears before it sets, and a
`Highlight` holds one range — the paint is stale. A class on the block
invalidates the way every other background does, so `highlighter.rangeOk()`
picks the precise range only where it repaints.

**One neural engine, by design.** Narration is Kokoro-82M through the vendored
`vendor/tts/kokoro.web.js` (kokoro-js 1.2.1; see `vendor/tts/README.md`), in a
module worker, WASM and the q8 weights. The device engine (`speechSynthesis`,
and `Platform.tts` on native) was removed: it sounded like what it was, and
keeping it as a silent fallback meant a natural voice that could not run
looked like an app that worked. When the engine cannot run, the session ends
and says so. `Platform.tts` and `@capacitor-community/text-to-speech` are gone
with it — an unused facade is still a plugin every native build compiles.

**The heap is capped to what the device will give.** emscripten's glue creates
the engine's memory with a hardcoded `{initial: 256, maximum: 65536, shared:
true}` — 16 MB of pages behind a **4 GB reservation**. A shared memory can
never be relocated, so that maximum is reserved as contiguous address space the
moment it is created, and iOS refuses it. The throw lands inside the engine's
init where nothing is reported and nothing is retried, which is how a tap on
Listen became "Preparing the narrator" forever on a phone that had granted
shared memory perfectly happily.

`js/novel-voice-worker.js` wraps `WebAssembly.Memory` and walks
`[65536, 16384, 8192, 4096]` pages, largest first, taking the biggest
reservation the device grants. A smaller maximum links against the same binary
— the import asks for at least 256 pages and at most 65536, so any maximum
inside that range is a valid link — and Kokoro at q8 never approaches a
gigabyte. The wrapper touches only the engine's own oversized shared request
and passes everything else through, so `vendor/` stays unedited.

`neuralCapability()` walks the same list on the main thread before a worker is
spawned, and the reader-facing engine line reports the size it found. The size
is the whole answer: the probe it replaced asked for a single page, got "yes"
on the very device whose engine could not start, and made the check look like
it had cleared the engine when it had not asked the question.

Weights are **bundled when the build has them and downloaded when it does
not**: the worker points transformers.js's `localModelPath` at
`vendor/tts/models/`, and transformers.js tries local before the network, so
the native app (whose build ran `scripts/fetch-voice-model.mjs`) never reaches
huggingface.co and the plain web app downloads as before. Voice embeddings
need one extra move — kokoro-js hardcodes their URL with no env hook but checks
the Cache API first, so the worker seeds the bundled `.bin` files into
`kokoro-voices` under the URL kokoro-js will ask for rather than patching
vendored code.

**`neuralCapability()` is asked before anything loads.** The ONNX Runtime
binary imports a SHARED WebAssembly memory, which needs a cross-origin-isolated
page. Chrome grants it anyway; WebKit does not, and the native shell's custom
URL scheme sets no COOP/COEP, so there the allocation throws inside
emscripten's init where nothing reports it. The check runs in microseconds and
turns that permanent "Preparing…" into a sentence naming the cause.

Generation is by GROUP — adjacent same-block sentences merged to ~160–300
chars — not per sentence: the model gets whole-clause context and per-call
overhead is paid once per group, which keeps slower-than-realtime devices ahead
of playback, with two groups always generating ahead. A sentence long enough
that `splitLong` cut it is put back together for this engine. Generation is
deduplicated **in flight**, not just by `wavCache` — the lookahead and the
cursor otherwise race for the same group and the serial worker renders it
twice. The worker is NOT torn down on reader close: it idles out on a
**memory-class schedule** (§2.3 — high: 2 min, mid: 30 s, low: immediately).

Narration also carries a **crash-loop breaker** (`or.voiceGuard`, §3.3):
some platforms can take the whole page down when speech starts (WebKit has
hard-crashed home-screen web apps on `speechSynthesis.speak`; low-memory
phones OOM under the neural engine). It records **which phase** was in
flight, because the two fail differently and recover differently:

- `speak` — armed before a session's first utterance, cleared by two
  completed utterances, pause/stop, or `pagehide`. Found fresh, the next
  session starts paused with an explanatory toast instead of auto-playing
  back into the wall.
- `model` — armed inside `neuralEngine.ensureReady`, so it covers **every**
  way into a model load rather than only `play()`: the Download button, the
  voice preview and the open-book prewarm load the same half-gigabyte and
  none of them went through `play()`, so a device that died loading met the
  same load again next launch with nothing having noticed. Cleared the
  moment the load reaches any verdict, ready or error, since that proves the
  page survived. Found fresh, the next session drops to the device voice and
  says so, and prewarm stands down entirely — opening a book must never be
  what kills the app.

`ensureReady` also carries a **silence watchdog** (`NEURAL_INIT_STALL_MS`).
A worker the OS kills for memory fires no `error` event, so nothing settled
the promise and the sheet sat on "Preparing the narrator on this device…"
until the app was force-quit. Every message from the worker resets the
timer, so a slow download and a slow session compile each keep their time;
only true silence ends it, as a rejection the device-voice fallback can act
on.

**Coupling to the reader is one call each way.** novel-reader.js calls
`NovelVoice.readerEvent(kind, info, bridge)` with `'open'`, `'close'` and
`'chapter'` (via its `voiceNotify`, try/caught — narration must never break a
page turn), and renders the header Listen button only when `window.NovelVoice`
exists. Everything the voice module does to the reader goes through the
`bridge` (novel-reader's `voiceBridge()`): `state()`, `blockText` (the shared
canonical text function — offsets must agree or anchors drift), `entry` /
`loadEntry` (any chapter's blocks, loaded without navigating) / `entryEls`, `chapters` / `chapterIndex` / `chapterLabel`, `seriesInfo`
(carrying the book's own `lang`),
`anchorVisible(anchor)`, `reveal(anchor)` (→ `settleLayout`, so listening
persists progress through the exact path a page turn uses), `goChapter(delta)`,
`mount(node)`, `toast`, `listenPressed(on)`.

Sentence ranges come from segmenting `blockText` per block (`Intl.Segmenter`
with an abbreviation-merge pass — ICU splits after "Dr." — plus a regex
fallback, clause-splitting anything over ~300 chars), so a sentence start IS a
`{ chapterId, blockIdx, charInBlock }` anchor. The spoken string is normalized
separately (footnote markers dropped; dashes become comma-pauses for device
engines only); the highlight always uses original-text offsets. Highlighting
prefers the CSS Custom Highlight API (`::highlight(or-voice-sentence)`, zero
DOM mutation) with a block-level class fallback (`vc-speaking-block`).

Public surface: `readerEvent`, `toggle()`, `isActive()`, `state()`
(diagnostics for `test/novel-voice.test.html`), `_test` (pure internals for
that page, not API). Prefs are §3.1 `voice.*` — global on purpose: a narrator
is chosen for the app, not per book.

User chapter navigation mid-narration re-seeds and keeps reading from the new
position; opening a different book stops the session; closing the reader stops
it and terminates the worker (the model's working set is not a thing to hold
while someone browses their shelf — the weights stay cached on disk).

**Prepared books** (`docs/PREPARED_BOOKS_PLAN.md`). Running the model is what
heats the phone, so a book can be prepared once and then played from storage.
"Prepare this book" in the voice sheet renders every group of every chapter,
from the reader's chapter on, into IndexedDB (`or-voice-prepared`: `clips`
keyed by version, book, chapter, voice, group range and a hash of the spoken
text; `chapters` recording each finished chapter). Groups are always cut at the
widest caps from the start of the chapter (`preparedPlan`), never the adaptive
or fast-start caps, so a clip made earlier is found again. A Play on a prepared
chapter never loads the model: `speakPrepared` finds the stored group holding
the cursor and plays its clip through the same channel and gaps, from the
sentence under the cursor where the clip is timed (below) and from the start
of the group where it is not.

**Narration plays prepared audio and nothing else** (`preparedOnly`). A chapter
with stored audio plays; one without does not, and no other voice stands in:
the live model never runs for listening, so it is never prewarmed either, and
the iPhone voice is not offered at all (`defaultNarrator()` is always
`natural`, the narrator row is hidden). A book with nothing prepared opens the
voice sheet on Prepare instead of playing, and a partly prepared one plays its
ready chapters and stops at the first that is not, saying why. The whole-book
rule this replaces (nothing plays until every chapter is stored) made a
thousand-chapter serial wait hours to hear its first page. The live engine
remains as the thing preparing runs on, and the test page switches
`preparedOnly` off to exercise it.

Stored audio is managed library-wide through
`NovelVoice.preparedLibrary`: `list()` sums every book's clips (all voices and
versions, so half-prepared and stale audio count) with the title kept on its
chapter records, and `remove(seriesId)` deletes a book's IndexedDB records and
its native AAC folder whether or not it is open. Settings lists it under
**Prepared audio** (read when the screen opens, not at boot), including books
no longer in the library, and removing a book from the library
(`catalogue.confirmDelete`) removes its audio too. The audio kept on a
computer by `voice-server` is not touched by either: that is deleted there
(`DELETE /book`), or by removing its folder.

Preparing on the phone: off the charger (or when `Platform.charging()` cannot
tell, as in Safari) the Prepare tap asks first, since preparing heats the phone
and drains it. It never runs under a listening session (Play stops it), pauses
at serious heat, and loops a silent clip so the background audio mode keeps it
running with the screen locked. It stops when the book closes; tapping Prepare
again resumes at the first missing group. `PREPARED_VERSION` invalidates every
stored clip when segmentation, normalisation or grouping changes what a group
says.

On a native build whose `or-kokoro` has the clip methods
(`Platform.kokoro.clips`: `clipsAvailable`, `saveClip`, `readClip`,
`deleteClips`), each rendered WAV is handed over once and stored as AAC
(48 kbps mono, about 22 MB per hour) under Application Support
`prepared-audio/<book>/<clip>.m4a`, excluded from backup; IndexedDB keeps only
the path. Names are 64-bit hashes in `[A-Za-z0-9_-]`, and the plugin rejects
anything else, so JS cannot name a file outside that folder. Clips are read
back over the bridge as base64 (tens of KB each) rather than through the
WebView's file scheme. Older builds, the web, and a run whose encoder fails
store WAV in IndexedDB instead; the failure is toasted once and kept in the
voice diagnostics (`prepared.compressionError`).

**The highlight follows the sentence, exactly, because a clip is rendered a
sentence at a time.** Kokoro reports no timing, and the ONNX export has one
output, the waveform, so nothing inside a group's clip says where its second
sentence starts. Guessing from text length drifts. The only exact answer is to
render each sentence by itself and join the pieces where every length is known
to the sample. `preparedUnits(sentences, group)` cuts a group into those
pieces: one per sentence, a sentence `splitLong` cut in two kept whole (the
held, rising comma `groupSentences` warns about), a piece with nothing to
pronounce folded into its neighbour. Each is rendered, trimmed, and joined
with the same 220 ms rest the app leaves between two clips, and the clip is
stored with `marks`: the second each piece starts at. Both renderers do this
the same way (`joinWavs` in `js/novel-voice.js`, `voice-server/join.mjs`), so
a clip is timed alike whichever machine made it.

`speakPrepared` reads the marks with the clip. `followMarks` polls the playing
element's clock (60 ms) and moves the cursor, the highlight and the page with
the voice, forwards only, since a clip still seeking to its start reads zero.
Play and resume start at the sentence under the cursor (`channel.play`'s
`at`), not at the start of its group, and a skip is one sentence. The clip key
is unchanged, still one clip per group, so nothing already prepared is thrown
away: a clip without marks (made before this, or by an older voice-server)
plays from the start of its group and lights the group, as before. What it
costs is prosody across a full stop inside a group, which Kokoro no longer
sees, and a little speed, since per-call overhead is paid per sentence.

**Preparing on a computer** (`docs/MAC_PREPARE_PLAN.md`, `voice-server/`).
"Prepare on my computer" hands the book to `voice-server`, a small Node server
on the reader's own computer that runs the same Kokoro model and voices. The
computer owns the work: the phone plans the book (`preparer.runRemote`), posts
its parts to `POST /job` in chunks of 2000, and from then on only watches
`GET /job` and collects finished audio from `GET /bundle` as zips of 200 parts,
storing each clip under the key it would have had if the phone had made it.
The queue, the retries and the files (`~/OfflineReaderBooks`, AAC where ffmpeg
is installed) are the computer's, and it carries on with the app closed or the
server restarted. A part carries `cuts`, where its sentences begin in its
text; the server renders those pieces separately across its pool (this
computer, `--peer` computers, a `--gpu` service) and answers with `marks`.

The phone calls through `Platform.localHttp` (`CapacitorHttp` natively, since
a fetch from `capacitor://localhost` to `http://` on the LAN is mixed content;
plain `fetch` on a web page served over http), with the six-digit code the
server prints in `x-voice-code`. The form shows only where that can work: the
native app or an http page. A computer still loading its model is polled every
3 s; an unreachable one, a wrong code or a failed load stops with a sentence to
act on, and never falls back to the phone. No charging question and no heat
pauses, since the phone only stores files. Diagnostics say `source: 'computer'`
and the address, not the code. iOS needs `NSLocalNetworkUsageDescription` and
`NSAllowsLocalNetworking`, which `npm run sync` applies.

**Listening while the computer works.** A computer renders several times
faster than anyone listens (about 6x on a CPU, about 100x on a graphics
card), so the book can be heard while the rest of it is made:

- Play does not stop a computer's run (it still stops the phone's own), and
  starting one does not pause listening. The book is sent from the reader's
  chapter on, and sending, watching and collecting run side by side, so the
  first chapter is being rendered while chapter five hundred is still being
  read off the phone's storage.
- `remoteStreaming()` is true while a computer is preparing this book in this
  voice. Under it a chapter that is not stored yet still counts as playable:
  `speakPrepared` finds no clip and `awaitStreamedClip` holds the place, with
  the ring on the play button, until the collector stores that key
  (`preparer.have`), then plays. A silent loop holds the audio session
  meanwhile, because iOS suspends a page that is playing nothing and then
  nothing would be collected. The watch loop polls every second, not every
  three, while someone waits.
- A wait longer than two seconds means the computer is elsewhere in the book
  (the reader jumped ahead). `preparer.askFirst` posts that chapter and what
  follows it, up to 2000 parts, with `first: true`, and `voice-server/jobs.mjs`
  renders those before anything else (`run.urgent`). What follows matters as
  much as the chapter: asking for one chapter would leave the reader waiting
  again at the start of the next.
- A book that has been sent to a computer is remembered (`voice.remoteBooks`),
  and Play on audio that is not here goes back to that computer by itself
  (`resumeStreaming`): it may have finished hours ago with the app closed, in
  which case this is only the collection. A book no computer was given never
  goes looking for one.
- Closing the book stops the phone's watching and leaves the computer working.
  Only the Stop button, or deleting the audio, tells the computer to stop.
- If the computer stops or cannot be reached while playback waits, the session
  ends with that reason rather than waiting for ever.

Only a computer can do this. The phone renders slower than speech, and it is
the heat, so its own preparing still gives way to listening.

**Play goes to the computer by itself** (`playFromComputer`), when Play finds
nothing stored for the chapter and no computer already working on the book:

- In a computer's browser (`desktopBrowser()`: the web build with the desktop
  tuning flag), the browser reads aloud by itself by default
  (`liveOnComputer()`): `storedOnly()` is false there, so a chapter with no
  stored audio is narrated by the live in-browser engine as it plays, with no
  server and nothing to prepare. Heat and battery are why a phone plays only
  stored audio, and a computer has neither. Trevor exists only in
  voice-server, so in this mode `voiceHere()` uses the first Kokoro voice
  instead (the stored choice is kept) and his chip is hidden.
- With **Keep audio for my phone** on (`voice.keepForPhone`, desktop only),
  voice-server on that computer is the engine instead. An empty address
  means `localhost:8787`, the computer form shows even on the https build
  (browsers treat `http://localhost` as secure, and the server answers the
  private-network preflight), and Play checks `/status` and starts the remote
  run with no Prepare tap: the reader hears the book a few seconds after
  pressing Play while the whole book is prepared behind them and kept in the
  computer's library. Without a code, or with the server not running, the
  sheet opens saying so.
- On a phone with a computer typed in, Play asks `GET /job` (3 s timeout)
  whether the computer already holds this book in this voice, under
  `id@voice` or the bare id. If it does (listened to in that computer's
  browser, say) it is collected and played like a book this phone sent; the
  same keys mean nothing is rendered again. If not, or if the computer is out
  of reach, Play opens the sheet on Prepare as before. It only asks; a phone
  never sends a whole book to a computer without a tap. This replaces the
  earlier rule that a book no computer was given never goes looking for one.

voice-server keeps its code between starts (`voice-code.txt` in the library,
`--code` overrides and is written down), so the phone and the browser type
it once.

**Keys while listening.** Space pauses and resumes. Left and Right step the
narration a phrase back or on (`NovelVoice.skip`, the same step as the dock's
skip buttons), and the page follows the voice; Page Up and Page Down still turn
pages. With no session open, Left and Right turn pages as before.

**Changing narrator.** Stored audio is per voice: the voice is part of every
clip key, and `state.preparedIndex` is read per voice. `voiceChanged()` (the
chip's handler) therefore asks everything again for the new voice, and holds
playback until that index read is back. Restarting before it finished found
nothing prepared and ended the session, even on a book fully prepared in the
voice chosen, which read as "only Heart works". A voice with no audio yet says
so ("not prepared in this voice") rather than playing nothing.

On the computer each voice is its own book. `voice-server`'s library keeps one
voice per book id and starts a book over when its voice changes, so sending
the bare id meant trying Michael threw away every hour of Heart. The app sends
`id@voice` (`preparer.remoteIdFor`) and names the book they both are as
`family`; the server gives the folder the voice's name, renders one voice of a
family at a time (the one just asked for; the other pauses and keeps its
audio), and after a restart carries on only with the voice asked for last. A
book taken under the bare id before this keeps that id while it is in the
current voice, so nothing rendered is orphaned. Changing narrator while a
computer is working hands it the new voice (`voiceChanged` stops the phone's
watching and starts a run in the new voice), and with a session playing, Play
carries on in it as its clips arrive.

**Using the whole computer.** `onnxruntime-node` runs a forward pass
synchronously on the thread that asks for it. Inside the server that was the
only thread, so nothing else happened while a sentence rendered (no reply to
the phone, no monitor page), `--slots` above 1 rendered sentences one after
another, and one pass spread over sixteen cores measured six times realtime
with most of them waiting, because the model's graph is mostly a chain. The
voice now runs as copies in processes of their own (`engine-worker.mjs`,
managed by `farm.mjs`), one thread each: the thread count is set by building
kokoro-js's model and tokenizer by hand with `session_options`, since its own
`from_pretrained` passes none. The first copy loads alone, since on a first
run it is the one downloading the model, and a copy that dies is replaced and
its sentence rendered on another, once.

How many copies is measured, not guessed (`tuner.mjs`): start at half the
cores, measure seconds of audio per second of clock over a window in which the
copies were at least 85% busy, add one, and keep it only if that was 5% faster.
The ceiling is the core count or half the memory at about 1 GB a copy,
whichever is lower. On a laptop this tends to stop at the fast cores by
itself, since a slow core adds less than 5%, which also leaves the machine
usable. It looks again every twenty minutes and remembers the answer in
`voice-tuning.json`. `--workers N` fixes the number. `--gpu` adds the card
as a second worker on this computer, listed first so it has first pick, and
resting like a peer when its service fails; `--workers 0` leaves the
processor out. A server's `/render` answer carries `x-slots`, what it takes
at once, and a main computer sends a peer that many. The pool reads a worker's
`capacity()` rather than a fixed `slots`, and the job queue's width follows it.
`npm run bench` prints the speed of each arrangement on the machine it is run
on, and the real-model CI job runs it so the numbers are on record.

**A second model, on the computer only.** `pn_` voices (today `pn_trevor`)
are Phonon, `voice-server/phonon.mjs`: the npm package's single-threaded
WebAssembly build in its own farm (`phonon-worker.mjs`, the same IPC as
`engine-worker.mjs`), started by the first `pn_` part and closed with the
server. The model and voice files are fetched once from pinned Hugging Face
revisions; temperature (0.8, the config's own) and seed are constants.
Pace is a load-time condition (`duration_delta`), spoken into the audio, so
it is part of the voice id (`pn_trevor_13` is 1.3x) and a copy keeps one
loaded model per pace in use. Making pace a voice means the app's narrator
machinery (separate prepared books per voice, the computer handed the new
one mid-book, the old one kept) covers changing it, and a half-prepared book
never changes speed partway. The sheet's "Trevor's pace" stepper (1.0x to
1.4x; past -0.6 the model slows again) sets `voice.phononPace` and switches
`voice.neuralVoice` to that id. The pool routes by voice: a worker may declare
`accepts(voice)`, which the `--gpu` worker uses to refuse Phonon parts, and
the local worker sends `pn_` parts to the Phonon farm and the rest to Kokoro.
The app marks the voice `computer: true`; `preparer.request`/`start` refuse it
without a remote and the preview asks the computer's `/render`. Nothing else
in the app changes, since prepared-only playback already never renders live.

**Graphics chip on a Mac.** `voice-server --gpu URL` talks to any service with
two routes: `POST /render {text, voice}` answering raw little-endian float32
mono with `x-rate`, and `GET /status`. `voice-server/gpu/mac_voice.py` is one
for Apple Silicon over MLX (`mlx-audio`, pinned to the version whose Kokoro API
was read). Everything that touches MLX runs on the one thread that loaded the
model, behind a queue, because MLX streams belong to the thread that made them;
that queue is also all the locking the GPU needs, and `--slots` is how many
requests voice-server keeps waiting so it is never idle between them
(`node bench.mjs --gpu URL` finds it). The risks that are not the engine's
speed: `misaki` looks for espeak at one hard-coded Homebrew path and, when it
is missing, silently drops every word its dictionary lacks (`find_espeak`
looks properly and `--check` measures it), and bf16 weights plus a different
text-to-sound program mean the same words can sound slightly different from
the processor path. Written without a Mac to run it on: the status is in
`voice-server/README.md`, and the first measurement is the user's.

**Watching the computer work.** `voice-server` serves a monitor page at `/`
(`voice-server/monitor.html`; the server prints the link with its code). It is
an empty frame served without the code, and everything it shows comes from
`GET /activity`, which needs the code: whether the voice is loaded, how many
slots are busy, each book with its run (`jobs.overview()`: parts, time left
from the run's real throughput, audio seconds per wall second, when the last
part landed) and the last lines of the server's own log. `library.list()`
keeps each unopened book's summary by `book.json`'s modification time, since
the page asks every two seconds and a long serial's manifest is tens of
megabytes.

---

## 3. `window.Store` — persistence API

Backed by IndexedDB (`offline-reader` database, **`DB_VERSION` 3** — v2
added the `dayLogs` store, v3 adds the `thoughts` store (`keyPath: 'id'`,
index `seriesId`); the upgrade handler only creates what is missing) with
an in-memory fallback if IndexedDB is unavailable (private browsing, some iOS
webviews). **The fallback implements every method here** — including the
dayLog and thought methods — as session-scoped Map tables. Every method
returns a Promise and **never rejects for expected conditions** — missing
rows resolve to `null` / `[]`. Only programmer errors throw.

```js
// ── Imported series ("My Library") ────────────────────────────────────────
await Store.listUserSeries()               // → Series[]  (newest addedAt first)
await Store.getUserSeries(id)              // → Series | null
await Store.putUserSeries(series)          // upsert; stamps addedAt/updatedAt; → Series
await Store.deleteUserSeries(id)           // also deletes its cached chapters + progress

// ── Cached chapter content ────────────────────────────────────────────────
await Store.getChapter(seriesId, chapterId)      // → ChapterFile | null
await Store.putChapter(seriesId, chapterId, file)// → ChapterFile; stamps cachedAt (ISO)
                                                 //   + sizeEstimate (JSON string length,
                                                 //   computed once at write)
await Store.deleteChapter(seriesId, chapterId)
await Store.listCachedChapterIds(seriesId)       // → string[]
await Store.clearChapters(seriesId)              // omit seriesId to clear all
await Store.pruneChapterCache({ maxBytes, protectSeriesIds })
                                                 // → { removed, bytes } — see below
await Store.estimateUsage()                      // → { usage, quota } bytes (may be nulls);
                                                 //   folds in Platform.archives.usage()
                                                 //   when native

// ── Reading progress (one row per series) ─────────────────────────────────
await Store.getProgress(seriesId)          // → Progress | null
await Store.putProgress(seriesId, patch)   // shallow-merges patch, stamps updatedAt;
                                           //   dispatches 'or:progress' (§2.5) after
                                           //   a successful merge, in try/catch
await Store.listProgress({ limit })        // → Progress[] desc by updatedAt — "Continue reading"
await Store.deleteProgress(seriesId)

// ── Day logs (goals — one row per local calendar day) ─────────────────────
await Store.getDayLog(day)                 // → DayLog | null   (day = "YYYY-MM-DD")
await Store.putDayLog(day, patch)          // shallow-merge, stamps updatedAt; → DayLog
await Store.listDayLogs({ since, until, limit })
                                           // → DayLog[] desc by day; bounds inclusive
await Store.clearDayLogs()                 // wipe (goals "reset history")

// ── Thoughts (the reader's own reflections — see §2.8) ────────────────────
await Store.listThoughts({ seriesId, limit })
                                           // → Thought[] desc by createdAt.
                                           //   Both filters optional; {} lists all.
await Store.putThought(thought)            // → Thought. Stamps id ('t-' +
                                           //   Date.now().toString(36) + '-' + 4 rand
                                           //   chars) when absent, createdAt when
                                           //   absent, updatedAt always. Upsert by id.
await Store.deleteThought(id)              // → resolves undefined; missing id is a no-op

// ── Preferences (synchronous, localStorage-backed) ────────────────────────
Store.prefs.get(key, fallback)
Store.prefs.set(key, value)                // fires 'or:prefs' CustomEvent {key, value}
Store.prefs.all()                          // → plain object
Store.prefs.getFor(seriesId, key, fallback)// per-series override, falls back to global
Store.prefs.setFor(seriesId, key, value)
Store.prefs.clearFor(seriesId)
Store.prefs.on(fn)                         // fn({key, value, seriesId}) → unsubscribe fn
Store.prefs.reload()                       // re-read both pref blobs from localStorage
                                           //   into the module snapshots and emit
                                           //   {key:null, value:null, seriesId:null} —
                                           //   the platform mirror-restore hook.
                                           //   Synchronous, like everything here.

// ── Blobs (uploaded EPUB/CBZ kept for re-open) ────────────────────────────
await Store.putBlob(key, blob)             // putBlob(key, blob) argument order and
                                           //   out-of-line-key semantics are contract
await Store.getBlob(key)                   // → Blob | null
await Store.deleteBlob(key)
```

**`pruneChapterCache`** deletes cached chapters oldest-`cachedAt`-first until
under `maxBytes`, never touching `protectSeriesIds` (imported series'
chapters are primary data, not cache). Legacy rows without `sizeEstimate` are
stamped during the prune cursor pass, capped at **50 rewrites per call**; an
unstamped row counts 0 bytes and is **never deleted** — nothing leaves that
was never weighed. An absent or nonsense `maxBytes` prunes nothing. Callers
convert MB caps to bytes (`Platform.tuning().chapterCacheMB × 1024²` — the
catalogue's `runCachePrune` is the single call site and owns that
conversion). Prune triggers (catalogue-owned): once per boot deferred to
idle, after every 25 resolver `putChapter`s debounced 10 s, and after
`downloadRange` batches.

**Blobs under Capacitor.** When `Platform.isNative`, `putBlob` delegates
blobs ≤ 64 MB to `Platform.archives.save` (the filesystem survives WebKit
storage pressure; IndexedDB may not); `getBlob` checks the filesystem first,
then IndexedDB, so web-era rows keep working; `deleteBlob` removes from both
backends. There is deliberately **no boot-time bulk migration** — pushing a
web-era 300 MB archive through the bridge as base64 is the OOM this design
avoids; the importer's manage view offers a chunked, user-initiated "Move
library to device storage" instead (`Platform.archives.migrateBlob`, §2.3).
Large CBZ archives never pass through blob methods on native at all — they
arrive as files via `Platform.archives.importFromUri`. IndexedDB remains the
web backend; API shape and promise semantics are unchanged.

`DayLog` (single writer: js/goals.js — it read-modify-writes and merges its
own arrays; the store just replaces fields):

```jsonc
{
  "day": "2026-08-10",            // local-date key YYYY-MM-DD
  "seconds": 1260,                 // active reading time
  "words": 5400,                   // text: clamped pct-delta × chapter wordCount
  "pages": 34,                     // image: clamped pageIdx advances
  "chaptersCompleted": 2,
  "booksFinished": ["user:ab12"],  // seriesIds (or "upload:<key>"), deduped
  "seriesTouched": ["gutenberg:84"],
  "updatedAt": "2026-08-10T12:00:00.000Z"
}
```

`Progress`:

```jsonc
{
  "seriesId":   "user:ab12…",
  "seriesTitle": "…",           // denormalized so "Continue reading" needs one read
  "seriesType": "lightnovel",
  "cover":      "https://…",
  "chapterId":  "c-0012",
  "chapterNum": 12,
  "chapterTitle": "…",
  "chapterCount": 240,
  "pageIdx":    3,              // image reader: page index within the chapter
  "pageCount":  18,
  "blockIdx":   42,             // novel reader: index of the topmost visible block
  "charOffset": 1180,           // novel reader: approx characters into the chapter
  "pct":        0.63,           // 0..1 progress within the chapter
  "completed":  false,
  "updatedAt":  "2026-08-07T…"
}
```

Progress keys are `series.id`. Imported series get ids of the form
`user:<sha1-ish hash of sourceUrl>` so re-importing the same URL resumes.

`Thought` (single writer: js/thoughts.js):

```jsonc
{
  "id": "t-…",                 // REQUIRED once stored
  "seriesId": "user:ab12…",    // REQUIRED
  "seriesTitle": "…",          // denormalized — thoughts outlive series deletion
  "chapterId": "c-0009",       // string | null (null = book-level)
  "chapterTitle": null,        // string | null
  "kind": "book",              // "book" | "chapter"
  "text": "…",                 // the reader's words — third-party at render time
  "createdAt": "2026-08-10T…",
  "updatedAt": "2026-08-10T…"
}
```

**`Store.deleteUserSeries` does NOT cascade to thoughts** — a thought is the
reader's writing, not series data; `seriesTitle` is denormalized so it still
renders after the series is gone. A deliberate non-cascade.

### 3.1 Preference keys (global unless noted)

| key                   | values                                        | used by      |
| --------------------- | --------------------------------------------- | ------------ |
| `novel.mode`          | `paged` \| `chapter` \| `infinite`             | novel-reader |
| `novel.fontFamily`    | `serif` \| `sans` \| `mono` \| `literata` \| `atkinson` \| `dyslexic` | novel-reader |
| `novel.fontSize`      | px number, 14–32                               | novel-reader |
| `novel.lineHeight`    | number, 1.3–2.2                                | novel-reader |
| `novel.width`         | `narrow` \| `normal` \| `wide` \| `full`       | novel-reader |
| `novel.align`         | `left` \| `justify`                            | novel-reader |
| `novel.theme`         | `dark` \| `dim` \| `black` \| `light` \| `cream` \| `sepia` \| `tan` \| `nord` \| `forest` \| `custom`. **Defaults to `app.theme`** (§2.10) rather than a fixed value — unset means "wear what the shell wears"; a stored per-series value still wins | novel-reader |
| `novel.themeScope`    | `app` \| `series` (default `app`). **Global, never per-series.** `app` = a theme picked in the reader also writes `app.theme`; `series` = the pick stays with that book. Switching to `app` pushes the book's current theme out at once | novel-reader |
| `novel.paraSpacing`   | `tight` \| `normal` \| `loose`                 | novel-reader |
| `novel.indent`        | boolean                                        | novel-reader |
| `novel.letterSpacing` | em number, 0–0.24                              | novel-reader |
| `novel.wordSpacing`   | em number, 0–0.8                               | novel-reader |
| `novel.customBg`      | `#rrggbb` — only read when theme is `custom`   | novel-reader |
| `novel.customFg`      | `#rrggbb` — only read when theme is `custom`   | novel-reader |
| `catalogue.tab`       | `all` \| `manga` \| `manhwa` \| `lightnovel` \| `library` | catalogue |
| `catalogue.layout`    | `grid` \| `list`                               | catalogue    |
| `platform.memoryClass` | `auto` \| `low` \| `mid` \| `high` (default `auto`; UI: importer manage view "Performance" row) | platform |
| `goals.enabled`       | boolean (default `true`) — master switch       | goals        |
| `goals.timeTarget`    | int minutes, `0` or `5..480` (default `20`; 0 = off) | goals  |
| `goals.schedule`      | `everyday` \| `weekdays` \| `custom` (default `everyday`) | goals |
| `goals.scheduleDays`  | string `/^[01]{7}$/`, Mon..Sun (default `1111111`; read when schedule=`custom`) | goals |
| `goals.booksTarget`   | int `0..999` (default `0`; 0 = off)            | goals        |
| `goals.booksPeriod`   | `month` \| `year` (default `month`)            | goals        |
| `goals.chaptersTarget` | int `0..999` (default `0`; 0 = off)           | goals        |
| `goals.chaptersPeriod` | `day` \| `week` (default `week`)              | goals        |
| `goals.streakRule`    | `target` \| `any` (default `target`)           | goals        |
| `goals.timer.minutes` | int `5..180` (default `20`)                    | goals        |
| `goals.timer.autostart` | boolean (default `false`)                    | goals        |
| `goals.timer.chime`   | boolean (default `true`)                       | goals        |
| `goals.pill`          | `auto` \| `off` (default **`off`**). `auto` means **with the reader's chrome**, not "always up": the pill shows only while the host reader is showing its own header (`#novel-screen` without `nv-chrome-hidden`, or `#reader-header` without `ui-hidden`), watched with a `MutationObserver` so a tap lands in the same frame. A missing chrome node reads as "no chrome" and keeps the pill down | goals |
| `goals.idleCutoff`    | int minutes `1..30` (default `5`)              | goals        |
| `goals.reminder.enabled` / `goals.reminder.time` | **legacy, ignored.** Fed a reminder UI that only rendered behind a notification stub answering false everywhere, removed with the stub. Nothing reads or writes them now; existing values stay put in the `or.prefs` blob and are never rewritten | — |
| `identity.deviceId` | **legacy, ignored.** Was an opaque per-install id minted by the removed `js/identity.js`. Nothing reads or writes it now; existing values are left in place in the `or.prefs` blob and are never rewritten | — |
| `app.focus` | `books` \| `comics` \| `both` (default `both`; unset = never chosen → the focus sheet offers once) | settings writes; catalogue reads |
| `app.theme` | `dark` \| `dim` \| `black` \| `light` \| `cream` \| `sepia` \| `tan` \| `nord` \| `forest` \| `custom` (default `dark`) | settings writes+applies; platform reads (status bar) |
| `app.customBg` / `app.customFg` | `#rrggbb` (`/^#[0-9a-fA-F]{6}$/`; defaults `#0a0a0a` / `#f0f0f0`) | settings |
| `home.sections` | JSON array of `{id, on}` over ids `continue`, `goals`, `sources`, `latest`, `series` (order = render order; unknown/duplicate ids dropped on read, missing ids inserted at their default position, missing `on` leans visible (`e.on !== false`); **`series` is reorderable but never hideable — its `on` is coerced `true` on read**). Unset → **focus-derived** default (§2.11); once written, the stored array wins and focus never touches it again | settings writes; catalogue reads |
| `novel.presets` | JSON array ≤ 6 of `{ name: string ≤ 40, prefs: object of novel.* values }` (each value re-validated through the `readPrefs` validators at apply time; invalid entries dropped on read; **cap 6 refuses, never evicts**) | novel-reader |
| `thoughts.chapterPrompt` | boolean (default `false`) | thoughts writes; novel-reader reads (guarded) |
| `voice.engine` | `device` \| `neural` (default `device`) | novel-voice |
| `voice.deviceVoice` | `speechSynthesis` voiceURI string; `''` (default) = auto — the top-ranked voice for the page language | novel-voice |
| `voice.rate` | number `0.6..1.6` (default `1`) — utterance rate / audio playbackRate | novel-voice |
| `voice.pitch` | number `0.8..1.2` (default `1`; device engine only) | novel-voice |
| `voice.neuralVoice` | a curated Kokoro narrator id, or a computer-only Phonon id with its pace (`pn_trevor_10`..`pn_trevor_14`). Default `pn_trevor_13`; unknown → default. Trevor cannot be prepared on the phone, so a reader with no computer picks a Kokoro voice | novel-voice |
| `voice.phononPace` | number `1.0..1.4` (default `1.3`): the pace Trevor's chip picks | novel-voice |
| `voice.gpu` | boolean (default `false`): run the natural voice on WebGPU with the fp32 weights, a ~330 MB download. Offered only on a desktop with WebGPU (a phone's browser build was tried and crashed); switched off automatically after a crash attributed to the GPU (§2.14) | novel-voice |
| `voice.follow` | boolean (default `true`) — narration turns pages / scrolls, persisting progress | novel-voice |
| `voice.autoNext` | boolean (default `true`) — keep reading into the next chapter | novel-voice |
| `voice.highlight` | boolean (default `true`) — mark the spoken sentence | novel-voice |
| `goals.lifetime` | JSON `{ seconds, words, pages, chapters, books: finite Numbers ≥ 0, since: "YYYY-MM-DD" }`. **Fractions are valid** — `words` accumulates and persists as a float; rounding happens only at display; a pref that parses with non-integer numbers is VALID and must never re-seed. Malformed = missing key, non-finite/negative number, wrong type, or bad `since` — only then re-seed from dayLogs (unknown extra keys ignored, never malformed) | goals only (single writer, §2.4) |
| `sources.saved` | JSON array ≤ 24 of `{ url: http(s), title ≤ 80, host, addedAt: ISO }`; invalid entries dropped on read. **Cap 24 refuses, never evicts** — the 25th save gets the "Shelf is full" toast | sources |

All ride the existing `or.prefs` blob, so they are natively mirrored for
free (§2.3) — deliberate for `goals.lifetime` and `sources.saved` (goals
live-adopts a valid mirror-restored ledger on `goals.lifetime`/null-key
events rather than clobbering it on the next flush).

Per-series overrides use the same keys via `prefs.getFor(seriesId, key)`.
The per-series key `goals.include` (boolean, default `true`) excludes a
series from all goal counting — read at fold time; only an explicit `false`
excludes. Every `goals.*` key is validated on read like `novel.*`; streak
semantics: `goals.schedule`/`scheduleDays` define which days can BREAK a
streak (off-schedule days are skipped, never breaking) — there is no
grace/forgiveness rule.

`novel.customBg` / `novel.customFg` reach a CSS custom property, so they are
validated against `/^#[0-9a-fA-F]{6}$/` on read and any other value falls back
to the default. Every other palette token for the custom theme is derived from
those two with `color-mix()` in `css/novel.css` — nothing else is stored.

### 3.2 Bundled typefaces

`fonts/` holds three SIL OFL faces — OpenDyslexic, Atkinson Hyperlegible and
Literata (see `fonts/LICENSE.md`). Three rules govern them:

1. **They are not in `SHELL_ASSETS`.** Precaching ~550 KB of type that most
   readers never select is waste. `sw.js` matches `/fonts/**.woff2` and caches
   each file the first time it is actually requested.
2. **Every stack falls back to system fonts** and uses `font-display: swap`, so
   the reader is legible before — and without — the file.
3. **Selecting one re-settles the layout.** A face that has not arrived lays out
   on fallback metrics, so `settleWhenFontLands()` waits on `document.fonts` and
   settles again against the real metrics, carrying the anchor across both
   passes. Opening the settings sheet pulls the three regulars (~200 KB) because
   each option is rendered as a specimen of itself; bold and italic wait until a
   face is chosen.

### 3.3 Raw reader localStorage keys (`or.*`)

reader.js predates Store and keeps its own raw localStorage keys (all
silent-catch reads/writes). They are now part of the durability story:
platform.js mirrors them to native Preferences (§2.3) with the
DOMContentLoaded registration-order rule, and localStorage remains the
synchronous source of truth.

| key | shape | mirrored |
| --- | --- | --- |
| `or.prefs`, `or.prefs.series` | the Store pref blobs (§3.1) | yes — also copied on `or:prefs`, debounced 2 s |
| `or.library` | MRU list of upload/reading sessions; on native each entry additionally carries an archive manifest `[{name, size, key}]` so "Resume" reopens from disk. Cap 10 native / 5 web; progress fields only ever advance (high-water marks). | yes — hide-time copy only |
| `or.gap` | page-gap level index | yes — hide-time copy only |
| `or.autoscroll` | JSON `{ speedIdx, scrollMode }` | yes — hide-time copy only |
| `or.timer` | goals countdown `{ deadline, minutes }` | **no — deliberately.** Losing a running countdown to a WebKit eviction is accepted; resurrecting an expired one would chime for a timer the user never saw survive. |
| `or.coiReload` | `'1'`, in **sessionStorage**: `js/reader.js` reloaded this session once to become cross-origin isolated (§2.14); stops a reload loop on a browser that will not isolate. | no, it is per session by design. |
| `or.voiceGuard` | JSON `{ t, phase, device }` — novel-voice's crash-loop breaker (§2.14). `phase` is `speak` (written before a session's first utterance, cleared by two completed utterances, pause/stop, `pagehide`) or `model` (written inside `ensureReady`, cleared when the load reaches any verdict). Found fresh (<10 min) at the next session start = the last attempt likely took the page down → a `speak` crash starts paused, a `model` crash falls back to the device voice and suppresses prewarm. A bare timestamp from an older build reads as `speak`. | **no — deliberately.** It describes one runtime's crash, not the reader's data; mirroring it would trip the breaker on the other runtime. |

---

## 4. `window.NovelReader` — text reader API

```js
NovelReader.open({ series, chapter, blocks, resume })
// series  : Series
// chapter : Chapter
// blocks  : Block[]  (already resolved — the caller does the fetching)
// resume  : { blockIdx, charOffset, pct } | null
```

Requirements:

- **Three reading modes**, switchable live without losing position:
  - `paged` — page-by-page flip. CSS multi-column pagination; swipe/tap/arrow
    keys; page N of M within the chapter.
  - `chapter` — vertical scroll of one chapter, with prev/next chapter controls
    at the boundaries.
  - `infinite` — continuous scroll that appends the next chapter as the reader
    nears the end, and prepends nothing (append-only keeps scroll anchoring sane).
- Typography controls per §3.1, applied live via CSS custom properties.
- **Presets** (settings-sheet chip rail): one-tap bundles over the EXISTING
  `novel.*` keys — five built-ins plus user-saved snapshots in
  `novel.presets` (§3.1). Applying one writes every key through the normal
  per-series path in ONE relayout batch with the anchor held (the `setMode`
  pattern); presets are starting points — no "active preset" state is
  stored. Preset names are third-party strings (`textContent`, clamped 40).
  The image reader deliberately has no presets (its two knobs stay
  global-and-persistent).
- Progress written to `Store.putProgress` (throttled, ≥1 s apart, and on
  `visibilitychange`/`pagehide`).
- Must work offline for chapters already in `Store`.
- **`state.loaded` is LRU-capped** at `Platform.tuning().maxLoadedChapters`
  (read once per `open()`; default 10 when Platform is absent). Eviction
  removes the Map entry only — the DOM is already windowed — and
  `expandEntry` tolerates a missing entry by refilling through `loadChapter`
  with the scrollTop compensation kept. `api.state()` exposes the cap and
  `loaded.size` for the test page.

To fetch adjacent chapters in `infinite`/`chapter` mode, call the resolver the
catalogue provides:

```js
window.resolveChapterContent(series, chapter)  // → Promise<ChapterFile>
```

It handles: `blocks`/`pages` inline → `text` → `src` fetch → worker `/chapter`
→ `Store` cache. Implemented in `catalogue.js`; **cache-first, network-second**.

**Staleness rule for imported-archive rows:** after the Store-cache read, a
row with `archiveKey` + `entries` whose `pages` are empty **or contain any
session-local URL** (`blob:`, `capacitor://`, or a `_capacitor_file_` path —
all dead links outside the session that minted them) is re-hydrated through
`window.Importer.hydrateChapter(series.id, chapter.id)` (guarded on the
function existing) and the result is returned **without writing it back to
Store** — session-local URLs are never persisted. This is also what heals
every imported chapter after an iOS app update rotates the container UUID.

DOM ceilings, enforced here: chapter lists render 250 rows before an inline
"Show more (N remaining)" row; card grids chunk at 200 cards the same way
(covers stay `loading="lazy"`); range selects populate lazily on first open
of the range panel.

**Chrome, and immersive chrome on a desktop.** The header, the footer and
anything that travels with them (the voice transport §2.14, the goals pill
§2.4) hide together behind `nv-chrome-hidden` on the reader root. A touch
device toggles it by tapping the middle zone or the prose, or with `h`; that is
unchanged. On a **desktop** — `Platform.tuning().desktop`, read once per
`open()` exactly like `maxLoadedChapters` — the chrome also puts itself away
after the pointer has been still for 2.6 s, and comes back when the pointer
enters the reveal band at the top (96 px) or the bottom (168 px: footer plus
the transport). It stays up while the pointer rests in a band, while a sheet is
open, or while focus is inside the chrome; each of those re-arms the countdown
rather than cancelling it, so the chrome leaves on its own the moment the claim
is dropped. A finger never drives any of this: the tap zones live inside the
bands. `api.state().immersive` reports whether the session took the desktop
branch. **The tap zones take pointer capture when a drag is recognised, never
on pointerdown** — capturing on pointerdown retargets the compatibility `click`
to `.nv-zones` and makes every zone dead under a mouse.

**Reader voice (§2.14).** The reader renders a header Listen button iff
`window.NovelVoice` exists, notifies the voice module through `voiceNotify`
(`'open'` / `'close'` / `'chapter'`, try/caught), and hands it `voiceBridge()`
— the only surface the voice module may drive the reader through. The bridge
reuses this module's own machinery (`blockText`, `settleLayout`, `goChapter`),
so narration and a finger produce identical anchors and progress rows.

---

## 5. `window.Importer` — bring-your-own-series API

```js
Importer.openDialog({ url })               // show the "Add a series" screen; the
                                           //   optional url prefills the confirm flow
                                           //   (deep links, sources browse)
Importer.normalizeUrl(raw)                 // → canonical URL string (scheme check,
                                           //   lowercased host, credentials/fragment
                                           //   dropped, tracking params stripped,
                                           //   params sorted, trailing slashes
                                           //   trimmed). THE one URL normalizer —
                                           //   sources.js calls it guarded so saving,
                                           //   the "In library" badge and the ids the
                                           //   importer mints can never drift.
await Importer.importUrl(url, { onProgress })  // → Series (already saved to Store)
await Importer.importFile(file)            // EPUB / TXT / CBZ → Series
await Importer.hydrateChapter(seriesId, chapterId)
                                           // → ChapterFile | null — live pages for one
                                           //   chapter of an imported archive.
                                           //   SESSION-LOCAL: never persist the result.
await Importer.exportLibrary({ includeChapters })  // → backup JSON (no source blobs)
await Importer.importLibrary(json)         // bulk upserts — idempotent over intact rows
```

**EPUB XHTML → blocks** (`xhtmlToBlocks`) takes the prose and nothing else.
Beyond the inert-by-construction tags (`script`, `style`, `iframe`, …),
`XHTML_SKIP` drops **`rt` and `rp`**: ruby annotations are a pronunciation
gloss printed above the base text, not part of the sentence. Light novels
ruby-annotate constantly, and keeping them renders `冒険者` as
`冒険者ぼうけんしゃ` on the page and makes the reader voice (§2.14) say every
glossed word twice. `dc:language` is carried onto the `Series` and each
`Chapter`, which is what lets the voice module pick a narrator that can
actually read the book.

**EPUB structure is not chapter numbering.** The importer excludes only
high-confidence structural spine documents: package/guide declarations,
document semantics (`cover`, `titlepage`, `copyright-page`, `toc`, `index`),
the EPUB navigation document, and exact structural paths/ids. A short or
image-only document is never discarded on shape alone. When an EPUB supplies
explicit `Chapter N` labels, `num` carries those publisher numbers and named
sections such as prologues or illustrations remain `null`; the separate
one-based `order` preserves their spine position for next/previous navigation.
If the EPUB supplies no explicit numbers, sequential `num` values preserve the
legacy display. EPUB 3 titles come only from the `nav epub:type="toc"` subtree,
never landmarks or page lists.

The URL flow calls the worker's `/resolve` endpoint (§6.2), normalizes the
response into a `Series` with `source: "user"`, and persists it via
`Store.putUserSeries`. Chapters come back with `src` pointing at the worker's
`/chapter?url=…` endpoint; the resolver in §4 caches them on first read.

**Lazy hydration (no decompression at boot).** `hydrateChapter` opens the
series archive and extracts ONLY that chapter's `entries`: natively via
`Platform.zip.extract({key: archiveKey}, entries, seriesId + '/' + chapterId)`
→ `Platform.pageUrl` per page; on the web via one shared JSZip over
`Store.getBlob(archiveKey)` → object URLs. Two hard residency bounds (PLAN.md
§9): at most **one** JSZip instance app-wide, and at most **two** hydrated
chapters per archive (current + previous) — eviction revokes the object URLs
(web) or releases the page dir (native); a pruned dir simply re-extracts.
`rehydrateAll()` is a **migration shim**: it decompresses nothing and scrubs
any persisted session-local page URLs back to `pages: []` (`entries` +
`archiveKey` are the truth). `commitDraft` never writes page URLs for CBZ
chapters.

**Native import (URI path).** `prepareArchive` accepts a `PickedFile`; the
entry list comes from `Platform.zip.list({uri})` (names + sizes only — no
bytes in JS); the cover is extracted alone to `pages/import-tmp/` and
released after `shrinkToDataUrl`; `commitDraft`'s native branch calls
`Platform.archives.importFromUri(archiveKey, nativeUri)` FIRST — the commit
ordering invariant (payload → chapters → series row last) holds with the
file move as the payload step. EPUB/TXT picked natively go through
`readPickedFile` into the unchanged `prepareEpub`/`prepareTxt` (disk is not
trusted: EPUB XHTML still crosses `xhtmlToBlocks`). File identity stays
`hash(name.toLowerCase() + ':' + size)` with the ORIGINAL name/size on every
path. Deleting a series also removes its native archive file and page dirs.

**Manage view** additionally owns the "Performance" row (segmented
Auto/Low/Mid/High writing `platform.memoryClass`) and the "Move library to
device storage" action (chunked `Platform.archives.migrateBlob`, one archive
at a time, user-initiated — the delegation addendum, §2.3).

**Deep links & backup.** `Platform.onAppUrlOpen` feeds
`offlinereader://add?url=…` into the confirm-screen flow (`openDialog({url})`
— never headless `importFile`); the web `?add=` share_target keeps working.
Backups write `exportLibrary({includeChapters:false})` to
`Platform.backup.write` on debounced triggers (after commits/deletes and
`or:thoughts-changed`, 1 min; on the first `or:progress` of each local day,
5 min). At boot a **restore offer** (toast, explicit tap, never silent)
appears when the library is empty but a backup has series, OR series exist
but progress is empty while the backup has progress rows; restore goes
through `importLibrary`.

**Thoughts ride the backup** (additive; format `version` stays 1, old
builds ignore the field): `exportLibrary` includes a `thoughts` array
(`Store.listThoughts({})`, all rows, both `includeChapters` modes — thoughts
are tiny text); `importLibrary` upserts them idempotently by id when the
array is present, and its return value carries an additive `thoughts` count
(`{ series, chapters, progress, thoughts }`).

**Purchased books (DRM posture in §8).** The add view's "Books you've
bought" card is informational: a DRM-free EPUB/CBZ opens like any other
file, with a per-store "Where is my file?" disclosure list (app-authored
data rendered via `el()`/`textContent`). No ACSM handling of any kind: an
`.acsm` pick gets the honest toast ("That is a DRM license file, not a
book.") from an extension check in `importFile`'s type sniff, before any
parse attempt.

---

## 6. Cloudflare Worker — content gateway

Base URL configured once in `js/config.js` as `OR_CONFIG.workerBase`
(e.g. `https://manga-proxy.example.workers.dev`). Empty string disables all
gateway features gracefully — the app must still browse the bundled catalogue
and read local files.

All responses are JSON with `Access-Control-Allow-Origin: *` except `/image`,
which streams bytes. Errors: `{ ok: false, error: "code", message: "…" }` with a
non-2xx status.

### 6.1 `GET /image?url=<encoded>`

Streams the image with a plausible `Referer`/`Origin` derived from the target
host. Also served at `/?url=…` for backward compatibility with catalogues
already in the wild.

- Host must be in the allowlist: static entries **or** a host learned from a
  previous successful `/resolve`, `/chapter` or `/list` parse (stored in KV,
  30-day TTL). This keeps it from becoming an open proxy while still
  supporting user-brought sites.
- Rejects non-`http(s)` schemes, IP-literal hosts, and private/loopback/
  link-local targets (SSRF).
- Rejects responses whose `Content-Type` is not `image/*`.
- Caps body size and request timeout; caches in the Cloudflare edge cache.

### 6.2 `GET /resolve?url=<encoded series page URL>`

Fetches and parses a series page, returns a normalized `Series`:

```jsonc
{ "ok": true, "adapter": "generic-novel", "series": { /* Series, §1.1 */ } }
```

Each chapter in the response carries `src: "<workerBase>/chapter?url=…"`.
Any image hosts discovered are written into the KV allowlist.

### 6.3 `GET /chapter?url=<encoded chapter URL>&kind=text|image`

Fetches and parses one chapter, returns a normalized `ChapterFile` (§1.2):

```jsonc
{ "ok": true, "adapter": "generic-novel", "chapter": { /* ChapterFile */ } }
```

`kind` is a hint; the adapter may override it based on what it finds.

### 6.4 `GET /health`

`{ ok: true, version: "…", adapters: [...], adapterDetail: [...], … }` —
`adapterDetail` rows carry `canList: boolean` (the optional `/list`
capability, §6.5/§6.6), which is how the client decides whether browsing a
source can work at all.

### 6.5 Adapters

`worker/src/adapters/<id>.js` exporting:

```js
export const id = "generic-novel";
export const label = "Generic novel site";
export function matches(url) { return true; }        // lower priority = generic
export const priority = 100;                          // lower runs first
export async function resolveSeries(url, ctx) { … }   // → Series
export async function resolveChapter(url, ctx) { … }  // → ChapterFile

// OPTIONAL listing capability (§6.6). isValid keeps requiring exactly the
// five members above; an optional member of the wrong type IS a boot error.
export async function listSeries(url, ctx) { … }
// → { source: { title, url }, items: [ { title, url, cover?, type? } ], nextUrl? }
//   items.url: absolute http(s) — the value the client feeds back into /resolve.
//   The listing NEVER mints series ids (the client and /resolve own id hashing).
//   type (optional): manga | manhwa | lightnovel | webnovel — a hint, never trusted.
export function listMatches(url) { … }   // optional; when absent, matches() gates listing
```

`ctx` provides `{ fetchHtml(url), fetchJson(url), absolutize(href, base), env }`.
The generic adapters must degrade gracefully: a readability-style extraction for
prose, and a "largest run of sequential images in one container" heuristic for
image chapters.

### 6.6 `GET /list?url=<encoded catalogue/listing page URL>`

```jsonc
{ "ok": true, "adapter": "generic-novel", "source": { "title", "url" },
  "items": [ { "title", "url", "cover?", "type?" } ], "nextUrl": "…?" }
```

Turns a browse/catalogue page into series candidates for the sources module
(§2.9). Contract points:

- Rides the **parse** rate bucket (same fetch-and-parse work class as
  `/resolve`; no new bucket) and the same handler-level `assertSafeTarget`
  SSRF gate. Adapter selection: first adapter in priority order with a
  `listSeries` function whose `listMatches(url)` — or `matches(url)` when
  `listMatches` is absent — accepts the URL; debug `?adapter=` force param
  as on `/resolve`. None → `no_adapter` 422.
- Caps: items sliced at 60, titles clamped at 200 chars; the HTML fetch
  reuses the shared byte/timeout caps. Response envelope carries
  `cacheSeconds: 300` + `X-Or-Adapter`.
- Errors use the existing codes/envelope (`bad_url` 400, `blocked_host`
  403, `upstream_error` 502, `timeout` 504, `rate_limited` 429); the one
  NEW code is **`list_failed` 422** (adapter ran but found no usable
  listing), with its own `ERR` entry in `worker/src/lib/respond.js`.
- **Cover-host learning, capped and memoized.** `/list` learns cover hosts
  into the KV allowlist capped at **4 hosts per request**, fronted by an
  in-isolate seen-host memo (module-scope map in `worker/src/lib/gateway.js`
  — the entry-owned-state home — skipping hosts put within ~6 h) because
  `learnHosts` only skips *statically* allowed hosts and a browse loop
  would otherwise re-put the same hosts at up to ~120 KV writes/min,
  burning the free tier's 1,000 writes/day from one client. Repeat browsing
  from a warm isolate writes nothing; the residual is one put-batch per
  cold isolate per host (arithmetic in `worker/README.md`). `/resolve` and
  `/chapter` keep their unmemoized calls (single-shot flows).
- Registered in `route()` and the `/` service-descriptor `endpoints` array;
  the `/health` `version` constant (`VERSION`, `worker/src/lib/gateway.js`)
  was bumped to 2.1.0 with it.

---

## 7. Security rules (non-negotiable)

1. Never `innerHTML` third-party strings. Blocks in, `textContent` out.
   **Native file access does not change trust**: a chapter name, filename, or
   EPUB XHTML string coming off the device disk is exactly as third-party as
   one coming off the network — same boundary, same `textContent`/
   `xhtmlToBlocks` path, no exceptions for "local" content. The boundary
   also covers source-site listing strings (§6.6), preset names, and **the
   reader's own saved thoughts** — a thought renders via `textContent` like
   any other prose. Generated covers (§2.7) interpolate zero content
   strings (`createElementNS` + numeric/enum attributes only).
2. Worker rejects private-network targets and non-http(s) schemes.
3. `/image` is allowlist-gated; the allowlist grows only via a successful
   `/resolve`, `/chapter`, or `/list` parse — never via `/image` itself
   (`/list` capped at 4 hosts/request and memoized per isolate, §6.6).
4. No credentials, cookies, or auth headers are ever forwarded upstream.
5. Imported series are user data — they live in IndexedDB (or the app's own
   container on native), never in the repo.
6. **URL-scheme validators are prefix-exact.** Every `safeImageUrl`
   (catalogue.js, importer.js, novel-reader.js, and the sources.js twin —
   the keep-in-sync list) admits the Capacitor local origins only as exact
   prefixes — `capacitor://localhost/…` and
   `https://localhost/_capacitor_file_/…` — never substring matches, so
   `capacitor://localhost.evil` or a `capacitor-evil:` scheme still falls
   through to the drop rule.
7. **The or-zip plugin contains zip-slip.** `extract` rejects any entry name
   that would resolve outside `destDir` (canonical-path check on both
   platforms) and any archive path outside the app container; it returns
   names/sizes/paths, never entry bytes.
8. **Session-local page URLs are never persisted** (`blob:`,
   `capacitor://…`, `…/_capacitor_file_/…`) — see §1.2. A persisted one is
   treated as stale, never rendered.

## 8. Legal posture

The bundled catalogue is **the tutorial book plus public-domain classics**:
one original tutorial series written for this repository (*We Are Readers
Here*, `fixture:welcome`) and six Project Gutenberg texts — all text, all
fully readable offline. We do not redistribute copyrighted chapters, and we
do not re-host images — the worker proxies bytes on demand and caches them
at the edge, exactly as the user's own browser would. Everything a user
brings in via a link stays on that user's device.

The reader-facing statement of all this, including how to report a problem,
is `COPYRIGHT.md`. The code is AGPL-3.0-or-later (`LICENSE`); §13 of that
licence is why both home screens carry a source link in `.colophon`.

**Public-domain-only is enforced, not promised (binding).** `validate.js`
fails any catalogue carrying a series whose `source` is outside
`fixture | gutenberg | standardebooks`. The rule used to live in prose,
which left one entry in `series.json` able to turn a reader into a mirror:
`.github/workflows/scrape.yml` runs every six hours with `contents: write`
and commits whatever the builder produces. Now CI refuses it. The builder's
`SOURCES` registry is public-domain-only for the same reason, so adding a
module is not by itself enough to smuggle a source in.

**Nothing names a particular site (binding).** The worker ships two
general-purpose adapters, `generic-manga` and `generic-novel`; the compiled-in
`/image` allowlist covers only the public-domain hosts the bundled catalogue
uses; and `refererFor()` derives a Referer from the target host with no
per-site table. A shipped list of reader sites — an adapter written for one, a
hostname compiled into the allowlist, a hand-mapped Referer that defeats one
site's hotlink check — is a statement about what this software is *for*, and
this software is for whatever its reader points it at. Other hosts reach the
allowlist the honest way: the learned tier, written only after a reader
resolves a URL they supplied, or an operator's `EXTRA_ALLOWED_HOSTS`.
`adapters.test.js` and `allowlist.test.js` assert both.

**The Gutenberg trademark does not ship in harvested prose.** The texts are
public domain; the name is not ours to redistribute. `sources/gutenberg.js`
strips the licence boilerplate, the production credits and a leading
transcriber's note, and `validate.js` errors if "Project Gutenberg" survives
into any `gutenberg:*` chapter — which is how a transcriber's note that had
reached chapter one of Moby-Dick was found. Our own writing may name them
factually; the tutorial does, and the check is scoped so it stays legal.

**The tutorial book is the offline floor.** `scraper/src/validate.js` fails
(CI exit 1) a catalogue that is empty, one that ships zero bundled chapter
files, **or one whose enabled `fixture:welcome` ships no chapter file** —
the focus sheet's "Start with the tour" button depends on it (and is
render-guarded besides). Its content shape (9 chapters, `h2` openers,
400–800 words each, the block-variety floor, no `img` blocks) is enforced by
`scraper/src/check-welcome.js`, which rides `npm run validate`. (The
chapter-file guards run in the validator's checkFiles mode — standalone
`npm run validate` and real scrape runs; `--dry-run` writes nothing to
check, so only the empty-catalogue guard applies there.)

**DRM posture (binding conduct).** No DRM circumvention, ever: the app will
not strip, bypass, decode, or link to tools that do — no ACSM/Adobe flows,
no key handling, no "search for how" hints. Importable means files a store
itself hands the user DRM-free; an `.acsm` pick gets an honest refusal
toast, never a parse attempt (§5). UI copy about locked ecosystems is
factual and unresentful — we state what opens here, one sentence per store.
