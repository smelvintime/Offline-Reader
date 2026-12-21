// Offline Reader — catalogue, routing and the shared chapter resolver.
// Replaces the old js/online.js. See docs/ARCHITECTURE.md §1, §2.2, §4.
//
// This module owns navigation for the whole app: every other module asks
// `Catalogue` to move the user somewhere rather than calling `showScreen`
// itself, so there is exactly one place that knows what "back" means.
//
// It also owns `window.resolveChapterContent`, the single funnel through which
// any chapter payload — inline, external file, worker gateway — turns
// into a normalized ChapterFile. Putting it here (rather than in each reader)
// means the cache-first policy and the block normalization that forms our XSS
// boundary are written once and cannot drift between readers.
//
// Loaded as a classic script AFTER reader.js: it deliberately reads and writes
// reader.js's global lexical bindings (`pages`, `chapters`, `maxChapterNum`, …)
// because the image reader has no module API to hand off to.

(function () {
  'use strict';

  // ─────────────────────────────────────────────────────────────────────────
  // State
  // ─────────────────────────────────────────────────────────────────────────

  const TABS = [
    { id: 'all',        label: 'All' },
    { id: 'manga',      label: 'Manga' },
    { id: 'manhwa',     label: 'Manhwa' },
    { id: 'lightnovel', label: 'Light Novels' },
    { id: 'library',    label: 'My Library' },
  ];

  const TEXT_TYPES  = new Set(['lightnovel', 'webnovel']);
  const BLOCK_TYPES = new Set(['p', 'h2', 'h3', 'h4', 'hr', 'blockquote', 'pre', 'ul', 'ol', 'img', 'note']);
  const WPM = 250;                 // average adult prose reading speed

  // DOM is the scarcest resource on a phone. Chapter lists and card grids
  // render in chunks behind a "Show more" row instead of flooding thousands of
  // nodes at once — the full-rebuild philosophy stays, the build just stops
  // early (§9 budget: ≤250 rows, ≤200 cards before the seam).
  const CHAPTER_CHUNK = 250;
  const GRID_CHUNK    = 200;
  // Resolver cache writes between steady-state prunes, so the chapter cache
  // cannot balloon unbounded.
  const PRUNE_EVERY_WRITES = 25;

  let bundledSeries = [];   // from catalog.json (already migrated to v2 shape)
  let userSeries    = [];   // from Store.listUserSeries()
  let allSeries     = [];   // merged, user entries win on id collision
  let catalogError  = null; // truthy when the fetch failed — drives the error state

  let currentSeries  = null;
  let chapterSortAsc = false;
  let chapterQuery   = '';
  let cachedIds      = new Set(); // cached chapter ids for currentSeries
  let seriesProgress = null;      // Progress row for currentSeries

  let searchQuery  = '';
  let progressRows = [];
  let navStack     = [];          // screen ids, for goBack()
  // The library root a reader returns to. Always the catalogue home now.
  // (Retired: the web build used to start on the offline reader, 'upload-screen'.)
  let homeId       = 'home-screen';
  let domReady     = false;
  let booted       = false;
  let focusHookFired = false;     // AppSettings.maybeOfferFocus fires once per boot (§2.1)

  let chapterRowLimit = CHAPTER_CHUNK; // rows before "Show more"; reset per series open
  let gridCardLimit   = GRID_CHUNK;   // cards before "Show more"; reset on tab/search change

  // ─────────────────────────────────────────────────────────────────────────
  // Small utilities
  // ─────────────────────────────────────────────────────────────────────────

  function prefGet(key, fallback) {
    try { return window.Store ? window.Store.prefs.get(key, fallback) : fallback; }
    catch (e) { return fallback; }
  }
  function prefSet(key, value) {
    try { if (window.Store) window.Store.prefs.set(key, value); } catch (e) { /* prefs are not worth throwing over */ }
  }

  // ── Focus (PLAN7 §2.1) ───────────────────────────────────────────────────
  // The pref is settings-owned but read HERE, directly: with js/settings.js
  // deleted, a previously-written app.focus still steers every default below
  // — that is the intended read-time design. Focus shapes defaults while the
  // reader has not chosen; an explicit choice persists and focus never
  // overrides it.

  const FOCUS_VALUES = ['books', 'comics', 'both'];

  function readFocus() {
    const v = prefGet('app.focus', 'both');
    return FOCUS_VALUES.indexOf(v) !== -1 ? v : 'both';
  }

  // §2.1 effect 1: the fallback tab is focus-derived, and used only while
  // `catalogue.tab` is unset (or invalid). The moment the user taps a tab,
  // the stored pref wins and focus no longer influences it.
  function defaultTab() {
    const f = readFocus();
    if (f === 'books')  return 'lightnovel';
    if (f === 'comics') return 'manga';
    return 'all';
  }

  function currentTab()    { const t = prefGet('catalogue.tab', null);     return TABS.some(x => x.id === t) ? t : defaultTab(); }
  function currentLayout() { const l = prefGet('catalogue.layout', 'grid'); return l === 'list' ? 'list' : 'grid'; }

  // ── Home section registry (PLAN7 §2.12 / §1.2) ───────────────────────────
  // Five sections, ordered and toggled by `home.sections`. This getter is the
  // canonical read for RENDERING; settings.js mirrors the same validation in
  // its editor, so the editor always edits what the home screen actually
  // shows: unknown ids dropped, duplicates dropped, missing ids inserted at
  // their default position, `on` coerced boolean with missing leaning visible
  // (`e.on !== false` — hiding content is the worse failure), and `series`
  // coerced always-on. Keep the two implementations in lock-step.

  // Sources (online catalogues) and Latest updates are retired: this is an
  // offline reader and series only arrive as files. A stored home.sections
  // that still names them is fine; unknown ids are dropped on read.
  // Goals was a section too (a full-width strip); it now lives inside the
  // toolbar's Goals button, so a stored entry for it is dropped like the rest.
  const SECTION_IDS = ['continue', 'series'];

  function defaultSections() {
    const order = ['continue', 'series'];
    return order.map(function (id) { return { id: id, on: true }; });
  }

  function readHomeSections() {
    const dflt = defaultSections();
    const raw = prefGet('home.sections', null);
    if (!Array.isArray(raw)) return dflt;
    const seen = new Set();
    const out = [];
    raw.forEach(function (e) {
      if (!e || typeof e !== 'object') return;
      const id = e.id;
      if (SECTION_IDS.indexOf(id) === -1 || seen.has(id)) return;
      seen.add(id);
      out.push({ id: id, on: id === 'series' ? true : e.on !== false });
    });
    dflt.forEach(function (d, i) {
      if (seen.has(d.id)) return;
      out.splice(Math.min(i, out.length), 0, { id: d.id, on: true });
      seen.add(d.id);
    });
    return out;
  }

  function sectionVisible(id) {
    const entry = readHomeSections().find(function (e) { return e.id === id; });
    return !entry || entry.on !== false;
  }

  function debounce(fn, ms) {
    let t = null;
    return function () {
      const args = arguments;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(null, args); }, ms);
    };
  }

  function el(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text != null) n.textContent = String(text);
    return n;
  }

  // Static, author-controlled SVG only. Never called with catalogue data.
  const ICONS = {
    grid:   '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>',
    list:   '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
    book:   '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
    image:  '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>',
    down:   '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    play:   '<polygon points="5 3 19 12 5 21 5 3" fill="currentColor" stroke="none"/>',
    plus:   '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    trash:  '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
    sortD:  '<line x1="4" y1="6" x2="16" y2="6"/><line x1="4" y1="12" x2="12" y2="12"/><line x1="4" y1="18" x2="8" y2="18"/>',
    sortA:  '<line x1="4" y1="6" x2="8" y2="6"/><line x1="4" y1="12" x2="12" y2="12"/><line x1="4" y1="18" x2="16" y2="18"/>',
    chev:   '<polyline points="9 18 15 12 9 6"/>',
    target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
    search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    x:      '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
    gear:   '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  };

  function icon(name, size) {
    const s = size || 14;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', s); svg.setAttribute('height', s);
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2'); svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = ICONS[name] || ''; // static markup from the table above only
    return svg;
  }

  // Only http(s)/data:image/blob/relative may reach an <img src>. A catalogue is
  // third-party data; refusing exotic schemes here keeps that boundary explicit.
  //
  // Capacitor's local-file origins are the one addition: iOS serves extracted
  // pages from capacitor://localhost, Android re-serves them under
  // https://localhost with a /_capacitor_file_/ path. Both are pinned as EXACT
  // prefixes — origin plus path start, never a substring — so a lookalike
  // (capacitor://localhost.evil, some capacitor-evil scheme) still falls
  // through to the drop-everything-else rule below.
  function safeImageUrl(url) {
    if (!url || typeof url !== 'string') return '';
    const u = url.trim();
    if (/^capacitor:\/\/localhost\//i.test(u)) return u;
    if (/^https:\/\/localhost\/_capacitor_file_\//i.test(u)) return u;
    if (/^(https?:)/i.test(u)) return u;
    if (/^data:image\//i.test(u)) return u;
    if (/^blob:/i.test(u)) return u;
    if (/^[a-z][a-z0-9+.\-]*:/i.test(u)) return ''; // some other scheme — drop it
    return u;                                        // relative path
  }

  function imgUrl(url) {
    const safe = safeImageUrl(url);
    if (!safe) return '';
    return window.proxyImageUrl ? window.proxyImageUrl(safe) : safe;
  }

  function safeHttpUrl(url) {
    return (typeof url === 'string' && /^https?:\/\//i.test(url.trim())) ? url.trim() : '';
  }

  function fmtDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const diff = Math.floor((Date.now() - d) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    if (diff > 0 && diff < 7) return diff + 'd ago';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  // A single chapter's count is shown exactly ("3,482 words"); only the
  // series total is rounded, where the scale is the point.
  function fmtWordsExact(n) {
    if (!n) return '';
    return Number(n).toLocaleString() + (n === 1 ? ' word' : ' words');
  }

  function fmtWords(n) {
    if (!n) return '';
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M words';
    if (n >= 1000)    return Math.round(n / 1000) + 'k words';
    return n + ' words';
  }

  function readingTime(words) {
    if (!words) return '';
    const m = Math.max(1, Math.round(words / WPM));
    if (m < 60) return m + ' min read';
    const h = Math.floor(m / 60), r = m % 60;
    return h + 'h' + (r ? ' ' + r + 'm' : '') + ' read';
  }

  function countWords(str) {
    if (!str) return 0;
    const m = String(str).trim().match(/\S+/g);
    return m ? m.length : 0;
  }

  function isTextSeries(s) { return !!s && TEXT_TYPES.has(s.type); }

  // The spoiler toggle (Settings → Chapter titles): when on, chapters are
  // named by number only and the title never reaches the page.
  function chapterTitlesHidden() {
    try { return !!(window.Store && window.Store.prefs.get('app.hideChapterTitles', false)); }
    catch (e) { return false; }
  }

  function chapterLabel(ch) {
    if (ch.num != null) return 'Ch. ' + ch.num;
    return ch.title && !chapterTitlesHidden() ? '' : '—';
  }

  function chapterName(ch) {
    if (ch.title && !chapterTitlesHidden()) return ch.title;
    if (ch.num != null) return 'Chapter ' + ch.num;
    return 'Chapter';
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Tagged errors
  //
  // The resolver never lets a raw network failure escape: callers need to tell
  // "you are offline" apart from "this chapter has no payload" so they can show
  // something better than a spinner that never stops.
  // ─────────────────────────────────────────────────────────────────────────

  function catErr(code, message, cause) {
    const e = new Error(message || code);
    e.name = 'ChapterError';
    e.code = code;
    if (cause) e.cause = cause;
    return e;
  }

  const ERROR_TEXT = {
    'offline':          'You are offline — this chapter is not saved on this device yet.',
    'network':          'Could not reach the chapter. Check your connection and try again.',
    'parse':            'That chapter file could not be read.',
    'empty':            'That chapter came back empty.',
    'no-payload':       'This chapter has no readable content.',
    'gateway-disabled': 'This chapter needs the content gateway, which is not configured.',
  };
  function errorText(err) {
    return (err && ERROR_TEXT[err.code]) || 'Something went wrong loading that chapter.';
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Store wrappers — the catalogue must render even if persistence is broken.
  // ─────────────────────────────────────────────────────────────────────────

  function store() { return window.Store || null; }

  async function safeCall(method, args, fallback) {
    const S = store();
    if (!S || typeof S[method] !== 'function') return fallback;
    try { return await S[method].apply(S, args || []); }
    catch (e) { console.warn('[Catalogue] Store.' + method + ' failed', e); return fallback; }
  }

  // Same absence tolerance for the platform bridge: the catalogue must behave
  // like the plain web app when js/platform.js is missing (test harnesses load
  // this file standalone).
  function platform() { return window.Platform || null; }
  function isNativeApp() { const P = platform(); return !!(P && P.isNative); }

  // ─────────────────────────────────────────────────────────────────────────
  // Catalogue normalization (schema v1 → v2)
  // ─────────────────────────────────────────────────────────────────────────

  function slugify(str) {
    return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  }

  function inferType(raw) {
    const t = String(raw.type || '').toLowerCase();
    if (t === 'manga' || t === 'manhwa' || t === 'lightnovel' || t === 'webnovel') return t;
    if (t === 'novel' || t === 'ln') return 'lightnovel';
    // No declared type: let the payload speak. §1.1 says payload wins over type,
    // so a chapter carrying prose makes this a text series no matter what.
    const chs = Array.isArray(raw.chapters) ? raw.chapters : [];
    const textish = chs.some(function (c) {
      return c && (typeof c.text === 'string' || Array.isArray(c.blocks) || c.wordCount != null);
    });
    if (textish) return 'lightnovel';
    return 'manga';
  }

  function normalizeChapter(raw, idx, seriesId) {
    const ch = Object.assign({}, raw);
    // Some v1 rows carry no id of their own. Store keys need a stable one, so
    // fall back to whatever identifier the row does have before minting.
    if (!ch.id) {
      ch.id = raw.mdChapterId ||
              (raw.num != null ? 'c-' + String(raw.num).replace(/[^0-9.]/g, '') : '') ||
              ('c-' + idx);
    }
    ch.id = String(ch.id);
    ch.num = (raw.num != null && raw.num !== '' && isFinite(Number(raw.num))) ? Number(raw.num) : null;
    ch.title = typeof raw.title === 'string' ? raw.title : null;
    ch.seriesId = seriesId;
    return ch;
  }

  function normalizeSeries(raw, fallbackIdx) {
    if (!raw || typeof raw !== 'object') return null;
    const s = Object.assign({}, raw);

    s.type = inferType(raw);
    // §2.1 effect 3 needs to know whether the type was DECLARED or guessed:
    // after inference `type` is always canonical, so the "genuinely untyped"
    // fact must be captured here or it is lost. Recognized declarations are
    // exactly the strings inferType accepts without falling back to payload.
    const declared = String(raw.type || '').toLowerCase();
    s.untyped = ['manga', 'manhwa', 'lightnovel', 'webnovel', 'novel', 'ln'].indexOf(declared) === -1;
    s.title = typeof raw.title === 'string' && raw.title ? raw.title : 'Untitled';
    // v1 entries were keyed by `source` + `slug`/`mdId`; synthesize the same id
    // the v2 scraper would emit so progress written under v1 keeps resolving.
    if (!s.id) {
      const src = raw.source || 'cat';
      const key = raw.slug || raw.mdId || slugify(s.title) || String(fallbackIdx);
      s.id = src + ':' + key;
    }
    s.id = String(s.id);
    s.altTitles = Array.isArray(raw.altTitles) ? raw.altTitles.filter(function (t) { return typeof t === 'string'; }) : [];
    s.genres    = Array.isArray(raw.genres) ? raw.genres.filter(function (t) { return typeof t === 'string'; }) : [];
    s.tags      = Array.isArray(raw.tags) ? raw.tags.filter(function (t) { return typeof t === 'string'; }) : [];
    s.author    = typeof raw.author === 'string' ? raw.author : (typeof raw.artist === 'string' ? raw.artist : '');
    s.status    = typeof raw.status === 'string' ? raw.status : '';
    s.description = typeof raw.description === 'string' ? raw.description : '';
    s.chapters  = (Array.isArray(raw.chapters) ? raw.chapters : []).map(function (c, i) {
      return normalizeChapter(c, i, s.id);
    });
    s.chapterCount = typeof raw.chapterCount === 'number' ? raw.chapterCount : s.chapters.length;
    s.wordCount = s.chapters.reduce(function (n, c) { return n + (typeof c.wordCount === 'number' ? c.wordCount : 0); }, 0);
    return s;
  }

  function migrateCatalog(data) {
    if (!data || typeof data !== 'object') return [];
    const list = Array.isArray(data.series) ? data.series : (Array.isArray(data) ? data : []);
    // v1 had no `version` key. The only structural difference that matters to us
    // is the missing `type`/`id`, and normalizeSeries synthesizes both, so one
    // code path handles both schemas.
    return list.map(normalizeSeries).filter(Boolean);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Block normalization — the XSS boundary (ARCHITECTURE §1.3, §7.1)
  // ─────────────────────────────────────────────────────────────────────────

  function normalizeBlocks(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const b of raw) {
      if (b == null) continue;
      if (typeof b === 'string') { if (b.trim()) out.push({ t: 'p', c: b }); continue; }
      if (typeof b !== 'object') continue;
      const t = BLOCK_TYPES.has(b.t) ? b.t : 'p'; // unknown types degrade to p, never dropped
      if (t === 'hr') { out.push({ t: 'hr' }); continue; }
      if (t === 'img') {
        const src = safeImageUrl(b.src);
        if (!src) continue;
        out.push({ t: 'img', src: src, alt: typeof b.alt === 'string' ? b.alt : '' });
        continue;
      }
      if (t === 'ul' || t === 'ol') {
        const items = (Array.isArray(b.items) ? b.items : []).map(String).filter(function (x) { return x.trim(); });
        if (items.length) out.push({ t: t, items: items });
        continue;
      }
      const c = b.c != null ? String(b.c) : (b.text != null ? String(b.text) : '');
      if (c.trim()) out.push({ t: t, c: c });
    }
    return out;
  }

  // Inline `text` is plain prose. Blank lines are paragraph breaks; if the
  // source used single newlines only, fall back to those rather than emitting
  // one wall-of-text block.
  function textToBlocks(text) {
    const raw = String(text).replace(/\r\n?/g, '\n').trim();
    if (!raw) return [];
    let parts = raw.split(/\n[ \t]*\n+/);
    if (parts.length === 1 && raw.indexOf('\n') !== -1) parts = raw.split(/\n+/);
    return parts
      .map(function (p) { return p.replace(/\s*\n\s*/g, ' ').trim(); })
      .filter(Boolean)
      .map(function (p) { return { t: 'p', c: p }; });
  }

  function blocksWordCount(blocks) {
    return blocks.reduce(function (n, b) {
      if (b.c) return n + countWords(b.c);
      if (b.items) return n + b.items.reduce(function (m, i) { return m + countWords(i); }, 0);
      return n;
    }, 0);
  }

  function fileHasPayload(f) {
    return !!f && ((Array.isArray(f.blocks) && f.blocks.length) || (Array.isArray(f.pages) && f.pages.length));
  }

  // Build a ChapterFile from whatever a fetch returned: the bare file, or the
  // worker's `{ ok, chapter }` envelope.
  function normalizeChapterFile(raw, series, chapter) {
    const src = (raw && typeof raw === 'object' && raw.chapter && typeof raw.chapter === 'object') ? raw.chapter : raw;
    if (!src || typeof src !== 'object') throw catErr('parse', 'Chapter file was not an object');

    let blocks = null;
    if (Array.isArray(src.blocks) && src.blocks.length) blocks = normalizeBlocks(src.blocks);
    else if (typeof src.text === 'string' && src.text.trim()) blocks = textToBlocks(src.text);

    const pages = (Array.isArray(src.pages) ? src.pages : [])
      .map(function (p) { return typeof p === 'string' ? p : (p && typeof p.url === 'string' ? p.url : ''); })
      .filter(Boolean);

    // §1.1: renderers dispatch on payload shape. When a file somehow carries
    // both, series.type breaks the tie — an explicit author choice beats a guess.
    let kind;
    if (blocks && blocks.length && pages.length) kind = isTextSeries(series) ? 'text' : 'image';
    else if (blocks && blocks.length) kind = 'text';
    else if (pages.length) kind = 'image';
    else throw catErr('empty', 'Chapter file had neither blocks nor pages');

    const file = {
      seriesId: series.id,
      id: chapter.id,
      num: chapter.num != null ? chapter.num : (src.num != null ? src.num : null),
      title: chapter.title || src.title || null,
      kind: kind,
    };
    if (kind === 'text') {
      file.blocks = blocks;
      file.wordCount = typeof src.wordCount === 'number' ? src.wordCount : blocksWordCount(blocks);
    } else {
      file.pages = pages;
    }
    return file;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Fetch helpers
  // ─────────────────────────────────────────────────────────────────────────

  async function fetchJson(url, errCode) {
    let res;
    try {
      res = await fetch(url, { credentials: 'omit' });
    } catch (e) {
      throw catErr(navigator.onLine ? (errCode || 'network') : 'offline', 'Fetch failed: ' + url, e);
    }
    if (!res.ok) throw catErr(errCode || 'network', 'HTTP ' + res.status + ' for ' + url);
    try { return await res.json(); }
    catch (e) { throw catErr('parse', 'Response was not JSON: ' + url, e); }
  }

  // `src` is relative to the app root unless it is already absolute.
  function resolveSrcUrl(src) {
    if (/^https?:\/\//i.test(src)) return src;
    if (src.charAt(0) === '/') return src;
    const base = (window.OR_CONFIG && window.OR_CONFIG.chapterBase) || './';
    // Paths that already name a directory are used as-is; bare filenames get
    // the configured chapter base prepended.
    if (src.indexOf('/') !== -1 || src.indexOf('./') === 0) return src.indexOf('./') === 0 ? src : './' + src;
    return base.replace(/\/*$/, '/') + src;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // window.resolveChapterContent — the one funnel (ARCHITECTURE §4)
  //
  // Order, cache-first:
  //   1. Store.getChapter
  //   2. inline blocks / pages / text on the Chapter
  //   3. chapter.src        (relative to app root, or absolute)
  //   4. worker /chapter?url=…   (only when OR_CONFIG.workerBase is set)
  // Whatever wins is normalized to a ChapterFile, written to Store, returned.
  //
  // There used to be a step between 3 and 4 that called one specific site's
  // API from the browser to expand a `mdChapterId` into page URLs. It was the
  // last place the app itself named a site, so it is gone (§8). A legacy v1
  // row carrying only that field now resolves through the gateway if it has a
  // URL, and otherwise fails honestly as `no-payload`.
  // ─────────────────────────────────────────────────────────────────────────

  const inflight = new Map(); // de-dupe concurrent resolves of the same chapter

  // blob: object URLs die with their session; Capacitor page URLs die with the
  // next app update (the iOS container path embeds a UUID that rotates on
  // every build). Finding one in a PERSISTED row means it leaked from an
  // earlier session and is a dead link — the row must re-hydrate, never render.
  function isSessionLocalPageUrl(u) {
    return typeof u === 'string' && (
      /^blob:/i.test(u) ||
      /^capacitor:\/\//i.test(u) ||
      u.indexOf('_capacitor_file_') !== -1
    );
  }

  async function resolveChapterContent(series, chapter) {
    if (!series || !series.id) throw catErr('no-payload', 'resolveChapterContent: series.id is required');
    if (!chapter || !chapter.id) throw catErr('no-payload', 'resolveChapterContent: chapter.id is required');

    const key = series.id + '\x00' + chapter.id;
    if (inflight.has(key)) return inflight.get(key);

    const job = (async function () {
      // 1 ── cache. Imported CBZ rows persist `entries` + `archiveKey` as the
      // durable truth; their `pages` are either empty (the modern shape) or
      // stale session-local URLs left behind by an earlier build. Either way
      // the archive re-yields live pages on demand. The hydrated file is
      // returned as-is and NEVER written back to Store — its page URLs are
      // session-local by design.
      let cached = await safeCall('getChapter', [series.id, chapter.id], null);
      if (cached && cached.archiveKey && Array.isArray(cached.entries) && cached.entries.length) {
        const pages = Array.isArray(cached.pages) ? cached.pages : [];
        if (!pages.length || pages.some(isSessionLocalPageUrl)) {
          if (window.Importer && typeof window.Importer.hydrateChapter === 'function') {
            let live = null;
            try { live = await window.Importer.hydrateChapter(series.id, chapter.id); }
            catch (e) { console.warn('[Catalogue] hydrateChapter failed', e); }
            if (fileHasPayload(live)) return live;
          }
          // No hydrator, or the archive is gone: treat the row as a cache
          // miss rather than hand a reader page URLs that cannot render.
          cached = null;
        }
      }
      if (fileHasPayload(cached)) return cached;

      let file = null;

      // 2 ── inline payloads
      if (Array.isArray(chapter.blocks) && chapter.blocks.length) {
        file = normalizeChapterFile({ blocks: chapter.blocks, wordCount: chapter.wordCount }, series, chapter);
      } else if (Array.isArray(chapter.pages) && chapter.pages.length) {
        file = normalizeChapterFile({ pages: chapter.pages }, series, chapter);
      } else if (typeof chapter.text === 'string' && chapter.text.trim()) {
        file = normalizeChapterFile({ text: chapter.text, wordCount: chapter.wordCount }, series, chapter);
      }

      // 3 ── external ChapterFile
      if (!file && chapter.src) {
        const json = await fetchJson(resolveSrcUrl(String(chapter.src)));
        file = normalizeChapterFile(json, series, chapter);
      }

      // 4 ── worker gateway
      if (!file) {
        const target = safeHttpUrl(chapter.url || chapter.sourceUrl || chapter.href);
        if (target) {
          const gw = window.gatewayUrl
            ? window.gatewayUrl('/chapter', { url: target, kind: isTextSeries(series) ? 'text' : 'image' })
            : null;
          if (!gw) throw catErr('gateway-disabled', 'No workerBase configured');
          const json = await fetchJson(gw);
          if (json && json.ok === false) throw catErr('network', json.message || json.error || 'Gateway error');
          file = normalizeChapterFile(json, series, chapter);
        }
      }

      if (!file) throw catErr('no-payload', 'Chapter ' + chapter.id + ' has no resolvable payload');

      await safeCall('putChapter', [series.id, chapter.id, file], file);
      noteChapterCacheWrite();
      return file;
    })();

    inflight.set(key, job);
    try { return await job; }
    finally { inflight.delete(key); }
  }

  window.resolveChapterContent = resolveChapterContent;

  // ─────────────────────────────────────────────────────────────────────────
  // Cache housekeeping (two triggers, one prune)
  //
  // The same prune fires once per boot at idle and after every 25 resolver
  // cache writes (debounced).
  // ─────────────────────────────────────────────────────────────────────────

  let cacheWriteCount = 0;
  let pruneDebounce   = null;

  function userSeriesIds() {
    return userSeries.map(function (s) { return s.id; });
  }

  async function runCachePrune() {
    const P = platform();
    if (!P || typeof P.tuning !== 'function') return;
    let t = null;
    try { t = P.tuning(); } catch (e) { /* no tuning row — nothing to size against */ }
    if (!t) return;

    // tuning() speaks in MB; the Store cap is bytes. Passing the raw MB count
    // through would set a ~200-byte budget and evict the entire cache — and a
    // missing row must not read as a zero-byte budget, which would do the
    // same, so anything non-positive prunes nothing.
    const chapterMB = t.chapterCacheMB;
    if (typeof chapterMB === 'number' && isFinite(chapterMB) && chapterMB > 0) {
      // Imported series' chapters are primary data, not cache — never evicted.
      await safeCall('pruneChapterCache', [{
        maxBytes: chapterMB * 1024 * 1024,
        protectSeriesIds: userSeriesIds(),
      }], null);
    }

    const pageMB = t.pageCacheMB;
    if (P.isNative && P.archives && typeof P.archives.prunePageCache === 'function'
        && typeof pageMB === 'number' && isFinite(pageMB) && pageMB > 0) {
      try { await P.archives.prunePageCache(pageMB * 1024 * 1024); }
      catch (e) { console.warn('[Catalogue] prunePageCache failed'); }
    }
  }

  // Steady-state trigger, counted at the resolver's putChapter site. The
  // debounce means a burst of writes schedules one prune after the dust settles, not one per threshold cross.
  function noteChapterCacheWrite() {
    cacheWriteCount++;
    if (cacheWriteCount < PRUNE_EVERY_WRITES) return;
    cacheWriteCount = 0;
    clearTimeout(pruneDebounce);
    pruneDebounce = setTimeout(function () { runCachePrune(); }, 10000);
  }

  // Boot trigger helper. Safari ships no requestIdleCallback, so a plain
  // timeout stands in — late enough that first paint and the boot fetches own
  // the frame budget, early enough that the prune still happens this session.
  function deferToIdle(fn) {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(fn, { timeout: 10000 });
    } else {
      setTimeout(fn, 2000);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // DOM construction
  //
  // index.html is owned by the integrator and only guarantees the containers
  // that already existed. Everything new is built here at init time and
  // appended, so index.html never has to change again for this module.
  // ─────────────────────────────────────────────────────────────────────────

  const dom = {};

  function ensureDom() {
    if (domReady) return;

    dom.homeBody      = document.getElementById('home-body');
    dom.homeState     = document.getElementById('home-state');
    dom.seriesSection = document.getElementById('series-section');
    dom.seriesGrid    = document.getElementById('series-grid');
    dom.seriesBody    = document.getElementById('series-body');
    dom.seriesHero    = document.getElementById('series-hero');
    dom.heroInfo      = document.getElementById('series-hero-info');
    dom.heroTitle     = document.getElementById('series-hero-title');
    dom.heroDesc      = document.getElementById('series-hero-desc');
    dom.heroMeta      = document.getElementById('series-hero-meta');
    dom.chapterList   = document.getElementById('series-chapter-list');
    dom.headerTitle   = document.getElementById('series-header-title');

    if (!dom.homeBody) { console.error('[Catalogue] #home-body missing — index.html is out of date'); return; }

    buildCrown();
    buildTabs();
    buildContinue();
    buildGridToolbar();
    buildEmptyState();
    buildSeriesExtras();
    buildToast();

    domReady = true;

    // First placement of the five registry sections (§2.12). After this the
    // fixed frame is #home-state → the sections in pref order. The tab strip
    // travels inside #series-section, since it only ever filtered the grid.
    applySectionOrder();
  }

  // ── Section registry placement (PLAN7 §2.12) ─────────────────────────────
  // The customizable sections, by registry id. #series-section (which now
  // carries the tab strip at its head) is index.html-native: they are MOVED into position
  // (appendChild re-parents), never rebuilt — #series-section's internals
  // (toolbar, grid, chunking, empty state) travel with it as a sealed unit.

  function sectionNode(id) {
    if (id === 'continue') return dom.continueSection || null;
    if (id === 'series')   return dom.seriesSection || null;
    return null;
  }

  function applySectionOrder() {
    if (!domReady || !dom.homeBody) return;
    const entries = readHomeSections();
    const want = [];
    entries.forEach(function (entry) {
      const node = sectionNode(entry.id);
      if (!node) return;
      want.push(node);
      // Visibility: hidden sections are display:none at the root and their
      // render calls short-circuit (renderHome/renderContinue consult
      // sectionVisible before doing any work). Continue owns its
      // visible-state display in its render path, and `series` is never
      // hidden (`on` is coerced true on read).
      if (!entry.on) {
        node.style.display = 'none';
      }
    });
    // Only touch the DOM when the live order differs — renderHome passes
    // through here on every render, and re-parenting five nodes for nothing
    // would churn layout (and drop focus) on every tab switch.
    const live = Array.prototype.filter.call(dom.homeBody.children, function (n) {
      return want.indexOf(n) !== -1;
    });
    const same = live.length === want.length && live.every(function (n, i) { return n === want[i]; });
    if (!same) {
      want.forEach(function (n) { dom.homeBody.appendChild(n); });
    }
    // The colophon (the AGPL §13 source offer) is index.html-native and sits
    // last in the markup, but the re-parenting above appends the five sections
    // AFTER it — which floated it up under the tab strip. It is a footer, so it
    // is re-appended here to stay the final child whatever order the sections
    // take. Cheap and idempotent: appendChild on a node already last is a no-op
    // move, and the guard keeps it out of the common path entirely.
    const colophon = dom.homeBody.querySelector(':scope > .colophon');
    if (colophon && dom.homeBody.lastElementChild !== colophon) {
      dom.homeBody.appendChild(colophon);
    }
  }

  // The crown band, like crown moulding along a ceiling: five diamonds stepping
  // down in size from the centre, flanked by a tapered gold stroke on each side
  // that fades out toward the edge. Settings sits at the outer end of the right
  // half; both halves are equal flex boxes so the diamonds stay dead centre.
  //
  // Finalist strokes, picked by CROWN_STYLE:
  //   'q2' spindle: one stroke, pointed at both ends, widest near the diamonds
  //   'r1' lens + blade: a short wide lens, then a long thin blade, tips meeting
  //   'r2' the same lens + blade, finer
  //   'r3' R2 as one outline: the lens swells into the blade through a soft waist
  // Each is drawn for the right side in a 1000-wide box (inner end at x=0) and
  // stretched to fit; the left side is the same drawing mirrored.
  const CROWN_STYLE = 'r3';
  // The app's diamond mark at the left end of the band, balancing the gear on
  // the right.
  const CROWN_LOGO = true;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  let crownGradId = 0;

  // A lens from x0 to x1, widest (half-height h) at xm, on centre line c.
  function crownLens(x0, xm, x1, h, c) {
    const q1 = (x0 + xm) / 2, q2 = (xm + x1) / 2, k = h * 0.62;
    return 'M' + x0 + ' ' + c +
      ' Q' + q1 + ' ' + (c - k) + ' ' + xm + ' ' + (c - h) +
      ' Q' + q2 + ' ' + (c - k) + ' ' + x1 + ' ' + c +
      ' Q' + q2 + ' ' + (c + k) + ' ' + xm + ' ' + (c + h) +
      ' Q' + q1 + ' ' + (c + k) + ' ' + x0 + ' ' + c + 'Z';
  }

  // One closed outline whose half-height follows the [x, h] stations, eased
  // between them (flat at each station), so swells and waists stay soft.
  function crownSwell(stations, c) {
    const top = [], bot = [];
    for (let i = 0; i < stations.length - 1; i++) {
      const a = stations[i], b = stations[i + 1];
      for (let j = 0; j < 24; j++) {
        const t = j / 24, e = (1 - Math.cos(Math.PI * t)) / 2;
        const x = a[0] + (b[0] - a[0]) * t, h = a[1] + (b[1] - a[1]) * e;
        top.push(x.toFixed(1) + ' ' + (c - h).toFixed(2));
        bot.push(x.toFixed(1) + ' ' + (c + h).toFixed(2));
      }
    }
    const end = stations[stations.length - 1];
    top.push(end[0] + ' ' + (c - end[1]));
    bot.push(end[0] + ' ' + (c + end[1]));
    return 'M' + top.join(' L') + ' L' + bot.reverse().join(' L') + 'Z';
  }

  const CROWN_STROKES = {
    q2: { h: 6,  paths: ['M0 3 Q120 0 300 0.4 L1000 3 L300 5.6 Q120 6 0 3Z'],
          stops: [[0, 0.95], [0.55, 0.55], [1, 0]] },
    r1: { h: 10, paths: [crownLens(0, 150, 380, 4.2, 5), crownLens(380, 560, 1000, 2.4, 5)],
          stops: [[0, 1], [0.45, 0.7], [1, 0]] },
    r2: { h: 10, paths: [crownLens(0, 150, 380, 3, 5), crownLens(380, 560, 1000, 1.7, 5)],
          stops: [[0, 1], [0.45, 0.7], [1, 0]] },
    // R2 refined: the lens and blade run together, swelling and easing in at a
    // soft waist instead of pinching to a point where they meet.
    r3: { h: 10, paths: [crownSwell([[0, 0], [150, 3], [380, 1.1], [560, 1.7], [1000, 0]], 5)],
          stops: [[0, 1], [0.45, 0.7], [1, 0]] },
  };

  function svgNode(tag, attrs) {
    const n = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }

  function crownStroke(mirrored) {
    const spec = CROWN_STROKES[CROWN_STYLE] || CROWN_STROKES.r2;
    const id = 'cat-crown-grad-' + (crownGradId++);
    const svg = svgNode('svg', {
      'class': 'cat-crown-stroke' + (mirrored ? ' cat-crown-stroke--mirror' : ''),
      viewBox: '0 0 1000 ' + spec.h, height: String(spec.h),
      preserveAspectRatio: 'none', 'aria-hidden': 'true',
    });
    // One gradient across the whole drawing, so the lens and blade fade as one.
    const grad = svgNode('linearGradient', { id: id, gradientUnits: 'userSpaceOnUse', x1: '0', y1: '0', x2: '1000', y2: '0' });
    spec.stops.forEach(function (st) {
      grad.appendChild(svgNode('stop', { offset: String(st[0]), 'stop-color': 'currentColor', 'stop-opacity': String(st[1]) }));
    });
    const defs = svgNode('defs', {});
    defs.appendChild(grad);
    svg.appendChild(defs);
    spec.paths.forEach(function (d) { svg.appendChild(svgNode('path', { d: d, fill: 'url(#' + id + ')' })); });
    return svg;
  }

  // Five diamonds stepping down in size and weight from the centre. Phones get
  // the compact three (no outer dots), which leaves the strokes longer and
  // slimmer; CSS shows one or the other (.cat-crown-orn--wide / --compact).
  const CROWN_DIAMONDS_WIDE = [[8, 2, 0.4], [29, 3.6, 0.65], [56, 8, 1], [83, 3.6, 0.65], [104, 2, 0.4]];
  const CROWN_DIAMONDS_COMPACT = [[8, 3.6, 0.65], [35, 8, 1], [62, 3.6, 0.65]];

  function crownDiamonds(list, width, variant) {
    const svg = svgNode('svg', {
      'class': 'cat-crown-orn cat-crown-orn--' + variant, width: String(width), height: '18',
      viewBox: '0 0 ' + width + ' 18', fill: 'currentColor', 'aria-hidden': 'true',
    });
    list.forEach(function (dm) {
      const x = dm[0], r = dm[1], y = 9;
      svg.appendChild(svgNode('path', {
        d: 'M' + x + ' ' + (y - r) + 'L' + (x + r) + ' ' + y + 'L' + x + ' ' + (y + r) + 'L' + (x - r) + ' ' + y + 'Z',
        opacity: String(dm[2]),
      }));
    });
    return svg;
  }

  // The diamond mark the old home header carried (same drawing as icon.svg).
  function crownLogo() {
    const wrap = el('span', 'cat-crown-logo');
    wrap.setAttribute('aria-hidden', 'true');
    const svg = svgNode('svg', { width: '28', height: '28', viewBox: '0 0 512 512' });
    [
      ['M256 112 L400 256 L256 400 L112 256 Z', 'currentColor', '0.8'],
      ['M256 144 L368 256 L256 368 L144 256 Z', 'var(--bg, #faf3e3)', null],
      ['M256 176 L336 256 L256 336 L176 256 Z', 'currentColor', null],
      ['M72 256 L104 288 L136 256 L104 224 Z', 'currentColor', '0.5'],
      ['M376 256 L408 288 L440 256 L408 224 Z', 'currentColor', '0.5'],
    ].forEach(function (p) {
      const node = svgNode('path', { d: p[0] });
      node.style.fill = p[1];
      if (p[2]) node.setAttribute('opacity', p[2]);
      svg.appendChild(node);
    });
    wrap.appendChild(svg);
    return wrap;
  }

  function buildCrown() {
    const crown = el('div', 'cat-crown');
    crown.id = 'cat-crown';
    crown.dataset.style = CROWN_STYLE;

    const left = el('div', 'cat-crown-side cat-crown-side--left');
    // The left end always carries a cap the same size as the gear (the logo,
    // or an empty box), so both strokes are the same length and the band is
    // truly symmetrical, not just centred.
    left.appendChild(CROWN_LOGO ? crownLogo() : el('span', 'cat-crown-logo'));
    left.appendChild(crownStroke(true));

    const right = el('div', 'cat-crown-side cat-crown-side--right');
    right.appendChild(crownStroke(false));

    crown.appendChild(left);
    crown.appendChild(crownDiamonds(CROWN_DIAMONDS_WIDE, 112, 'wide'));
    crown.appendChild(crownDiamonds(CROWN_DIAMONDS_COMPACT, 70, 'compact'));
    crown.appendChild(right);

    dom.crown = crown;
    dom.crownRight = right;
    dom.homeBody.insertBefore(crown, dom.homeBody.firstChild);
  }

  function buildTabs() {
    const bar = el('div', 'cat-tabs');
    bar.id = 'cat-tabs';
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', 'Filter library by type');

    dom.tabButtons = {};
    TABS.forEach(function (t) {
      const b = el('button', 'cat-tab', t.label);
      b.id = 'cat-tab-' + t.id;
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-controls', 'series-section');
      b.dataset.tab = t.id;
      b.addEventListener('click', function () { setTab(t.id); });
      b.addEventListener('keydown', onTabKeydown);
      dom.tabButtons[t.id] = b;
      bar.appendChild(b);
    });

    // The tab strip heads the series section, where the "All Series" label
    // used to be: there is no top bar any more, so Continue reading leads the
    // page. Settings sits at the right end of the crown band at the top of
    // the page (buildCrown). Same guard as every optional module: no
    // window.AppSettings, no button.
    const row = el('div', 'cat-tabs-row');
    row.id = 'cat-tabs-row';
    row.appendChild(bar);

    let settingsBtn = null;
    if (window.AppSettings && typeof window.AppSettings.openScreen === 'function') {
      settingsBtn = el('button', 'home-settings-btn');
      settingsBtn.id = 'cat-settings-btn';
      settingsBtn.type = 'button';
      settingsBtn.setAttribute('aria-label', 'App settings');
      settingsBtn.title = 'Settings';
      settingsBtn.appendChild(icon('gear', 20));
      settingsBtn.addEventListener('click', function () {
        if (window.AppSettings && typeof window.AppSettings.openScreen === 'function') window.AppSettings.openScreen();
      });
      if (dom.crownRight) dom.crownRight.appendChild(settingsBtn);
    }

    dom.tabs = bar;
    dom.tabsRow = row;
    dom.settingsBtn = settingsBtn;
    if (dom.seriesSection) dom.seriesSection.insertBefore(row, dom.seriesSection.firstChild);

    if (dom.seriesSection) {
      dom.seriesSection.setAttribute('role', 'tabpanel');
      dom.seriesSection.setAttribute('tabindex', '-1');
    }
  }

  function onTabKeydown(e) {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const ids = TABS.map(function (t) { return t.id; });
    let i = ids.indexOf(e.currentTarget.dataset.tab);
    if (e.key === 'ArrowRight') i = (i + 1) % ids.length;
    else if (e.key === 'ArrowLeft') i = (i - 1 + ids.length) % ids.length;
    else if (e.key === 'Home') i = 0;
    else i = ids.length - 1;
    setTab(ids[i]);
    dom.tabButtons[ids[i]].focus();
  }

  function buildContinue() {
    const section = el('section', 'cat-section');
    section.id = 'cat-continue-section';
    section.style.display = 'none';

    const label = el('div', 'home-section-label', 'Continue reading');
    const rail  = el('div', 'cat-rail');
    rail.id = 'cat-continue-rail';

    section.appendChild(label);
    section.appendChild(rail);

    dom.continueSection = section;
    dom.continueRail = rail;
    // Placement is applySectionOrder's job (§2.12) — built detached here.
  }

  function buildGridToolbar() {
    const bar = el('div', 'cat-toolbar');
    bar.id = 'cat-grid-toolbar';

    const count = el('span', 'cat-count');
    count.id = 'cat-count';
    count.setAttribute('aria-live', 'polite');

    const spacer = el('span', 'cat-spacer');

    const addBtn = el('button', 'cat-btn cat-btn--accent');
    addBtn.id = 'cat-add-series';
    addBtn.type = 'button';
    addBtn.setAttribute('aria-label', 'Add a series from a file');
    addBtn.appendChild(icon('plus', 14));
    addBtn.appendChild(el('span', null, 'Add series'));
    addBtn.addEventListener('click', openImporter);

    // Optional module, guarded like every cross-module call: no window.Goals,
    // no button — the toolbar must look exactly as it did before the feature
    // existed (goals absence tolerance, PLAN §5.4).
    let goalsBtn = null;
    if (window.Goals && typeof window.Goals.openScreen === 'function') {
      goalsBtn = el('button', 'cat-btn');
      goalsBtn.id = 'cat-goals-btn';
      goalsBtn.type = 'button';
      goalsBtn.setAttribute('aria-label', 'Reading goals');
      goalsBtn.appendChild(icon('target', 14));
      goalsBtn.appendChild(el('span', null, 'Goals'));
      goalsBtn.addEventListener('click', function () {
        if (window.Goals && typeof window.Goals.openScreen === 'function') window.Goals.openScreen();
      });
    }

    const search = buildSearch();

    const group = el('div', 'cat-segmented');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Layout');

    const gridBtn = el('button', 'cat-seg');
    gridBtn.id = 'cat-layout-grid';
    gridBtn.type = 'button';
    gridBtn.setAttribute('aria-label', 'Grid layout');
    gridBtn.appendChild(icon('grid', 14));
    gridBtn.addEventListener('click', function () { setLayout('grid'); });

    const listBtn = el('button', 'cat-seg');
    listBtn.id = 'cat-layout-list';
    listBtn.type = 'button';
    listBtn.setAttribute('aria-label', 'List layout');
    listBtn.appendChild(icon('list', 14));
    listBtn.addEventListener('click', function () { setLayout('list'); });

    group.appendChild(gridBtn);
    group.appendChild(listBtn);

    bar.appendChild(count);
    bar.appendChild(spacer);
    if (goalsBtn) bar.appendChild(goalsBtn);
    bar.appendChild(addBtn);
    bar.appendChild(search);
    bar.appendChild(group);

    dom.gridToolbar = bar;
    dom.count = count;
    dom.addBtn = addBtn;
    dom.goalsBtn = goalsBtn;
    dom.layoutGrid = gridBtn;
    dom.layoutList = listBtn;

    // Slot it between the tab row and the grid itself.
    if (dom.seriesSection && dom.seriesGrid) dom.seriesSection.insertBefore(bar, dom.seriesGrid);

    // Goals draws today's progress inside its button; tell it the button exists
    // (goals.js loads first, so its own boot render found nothing to dress).
    if (goalsBtn) {
      try { window.dispatchEvent(new CustomEvent('or:goals-button')); } catch (e) { /* best-effort */ }
    }
  }

  // Search lives in the toolbar as an icon button that opens into a text box
  // sideways, so it costs one tap target until it is wanted. It stays open
  // while it holds a query (the grid is filtered, and the box is what says
  // so) and folds back up when it is left empty. The input keeps the
  // #home-search id the wiring below listens on.
  function buildSearch() {
    const wrap = el('div', 'cat-search');
    wrap.id = 'cat-search';

    const toggle = el('button', 'cat-search-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-label', 'Search series');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', 'home-search');
    toggle.appendChild(icon('search', 16));

    const input = el('input', 'cat-search-input');
    input.id = 'home-search';
    input.type = 'search';
    input.placeholder = 'Search series…';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.tabIndex = -1;
    input.setAttribute('aria-label', 'Search series');
    input.setAttribute('enterkeyhint', 'search');

    const clear = el('button', 'cat-search-clear');
    clear.type = 'button';
    clear.setAttribute('aria-label', 'Clear search');
    clear.tabIndex = -1;
    clear.appendChild(icon('x', 14));

    function setOpen(open) {
      wrap.classList.toggle('open', open);
      if (dom.gridToolbar) dom.gridToolbar.classList.toggle('cat-toolbar--searching', open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      input.tabIndex = open ? 0 : -1;
      clear.tabIndex = open ? 0 : -1;
    }
    function syncClear() { wrap.classList.toggle('has-text', !!input.value); }
    function setQuery(v) {
      input.value = v;
      syncClear();
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    toggle.addEventListener('click', function () {
      if (!wrap.classList.contains('open')) {
        setOpen(true);
        input.focus();
      } else if (!input.value) {
        setOpen(false);
      } else {
        input.focus();
      }
    });
    clear.addEventListener('click', function () {
      setQuery('');
      input.focus();
    });
    input.addEventListener('input', syncClear);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setQuery('');
        setOpen(false);
        toggle.focus();
      } else if (e.key === 'Enter') {
        input.blur(); // dismiss the phone keyboard; the filter is already live
      }
    });
    // Fold up once focus leaves the whole control with nothing typed. The
    // check waits a tick so a tap on the toggle or clear button (which
    // blurs the input first) is not read as leaving.
    wrap.addEventListener('focusout', function () {
      setTimeout(function () {
        if (!wrap.contains(document.activeElement) && !input.value.trim()) {
          input.value = '';
          syncClear();
          setOpen(false);
        }
      }, 0);
    });

    wrap.appendChild(toggle);
    wrap.appendChild(input);
    wrap.appendChild(clear);
    dom.homeSearch = input;
    return wrap;
  }

  function buildEmptyState() {
    const box = el('div', 'cat-empty');
    box.id = 'cat-empty';
    box.style.display = 'none';

    const title = el('div', 'cat-empty-title');
    const body  = el('div', 'cat-empty-body');
    const action = el('button', 'cat-btn cat-btn--accent');
    action.type = 'button';
    action.style.display = 'none';

    // Second, quieter action slot. Unused since the online sources were
    // retired, kept so an empty state can offer two doors again.
    const action2 = el('button', 'cat-btn');
    action2.type = 'button';
    action2.style.display = 'none';

    box.appendChild(title);
    box.appendChild(body);
    box.appendChild(action);
    box.appendChild(action2);

    dom.empty = box;
    dom.emptyTitle = title;
    dom.emptyBody = body;
    dom.emptyAction = action;
    dom.emptyAction2 = action2;

    if (dom.seriesSection) dom.seriesSection.appendChild(box);
  }

  function buildSeriesExtras() {
    if (!dom.seriesBody || !dom.seriesHero || !dom.heroTitle || !dom.heroDesc) return;

    // Author / status line, above the genre chips.
    const sub = el('div', 'cat-series-sub');
    sub.id = 'cat-series-sub';
    if (dom.heroTitle && dom.heroTitle.parentNode) {
      dom.heroTitle.parentNode.insertBefore(sub, dom.heroTitle.nextSibling);
    }
    dom.seriesSub = sub;

    // Description "more" toggle, right under the clamped description.
    const more = el('button', 'cat-more', 'more');
    more.id = 'cat-desc-toggle';
    more.type = 'button';
    more.setAttribute('aria-expanded', 'false');
    more.addEventListener('click', function () {
      const open = dom.heroDesc.classList.toggle('cat-desc-open');
      more.textContent = open ? 'less' : 'more';
      more.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    if (dom.heroDesc && dom.heroDesc.parentNode) {
      dom.heroDesc.parentNode.insertBefore(more, dom.heroDesc.nextSibling);
    }
    dom.descToggle = more;

    // Stats strip (novels: words + reading time; images: chapter count).
    const stats = el('div', 'cat-stats');
    stats.id = 'cat-series-stats';
    if (dom.seriesHero) dom.seriesHero.parentNode.insertBefore(stats, dom.seriesHero.nextSibling);
    dom.stats = stats;

    // Primary action row.
    const actions = el('div', 'cat-actions');
    actions.id = 'cat-series-actions';

    const primary = el('button', 'cat-primary');
    primary.id = 'cat-primary-read';
    primary.type = 'button';
    dom.primaryBtn = primary;

    actions.appendChild(primary);
    stats.parentNode.insertBefore(actions, stats.nextSibling);
    dom.actions = actions;

    // Chapter toolbar: jump box + sort direction.
    const chBar = el('div', 'cat-toolbar cat-toolbar--chapters');
    chBar.id = 'cat-chapter-toolbar';

    const jump = document.createElement('input');
    jump.type = 'search';
    jump.id = 'cat-chapter-search';
    jump.className = 'cat-input';
    jump.placeholder = 'Jump to chapter…';
    jump.autocomplete = 'off';
    jump.setAttribute('aria-label', 'Filter chapters by number or title');
    jump.addEventListener('input', debounce(function () {
      chapterQuery = jump.value.trim().toLowerCase();
      renderChapterList();
    }, 150));

    const sort = el('button', 'cat-btn');
    sort.id = 'cat-sort-toggle';
    sort.type = 'button';
    sort.addEventListener('click', function () {
      chapterSortAsc = !chapterSortAsc;
      updateSortButton();
      renderChapterList();
    });

    chBar.appendChild(jump);
    chBar.appendChild(sort);
    dom.chapterToolbar = chBar;
    dom.chapterSearch = jump;
    dom.sortBtn = sort;

    // The "Chapters" label sits directly above the chapter list.
    if (dom.chapterList && dom.chapterList.parentNode) {
      dom.chapterList.parentNode.insertBefore(chBar, dom.chapterList);
    }
  }

  function updateSortButton() {
    const b = dom.sortBtn;
    if (!b) return;
    b.textContent = '';
    b.appendChild(icon(chapterSortAsc ? 'sortA' : 'sortD', 14));
    b.appendChild(el('span', null, chapterSortAsc ? 'Oldest' : 'Newest'));
    b.setAttribute('aria-label', 'Sort chapters, currently ' + (chapterSortAsc ? 'oldest first' : 'newest first'));
  }

  function buildToast() {
    const t = el('div', 'cat-toast');
    t.id = 'cat-toast';
    t.setAttribute('role', 'status');
    t.setAttribute('aria-live', 'polite');
    document.body.appendChild(t);
    dom.toast = t;
  }

  // The chunk seam for lists and grids: a real button carrying the remaining
  // count in its text and accessible name. Each rebuild replaces it, so the
  // click handler is responsible for putting focus somewhere sensible in the
  // fresh DOM — keyboard users must not be dropped back to <body>.
  function showMoreRow(remaining, noun, onClick) {
    const b = el('button', 'cat-btn cat-show-more', 'Show more (' + remaining + ' remaining)');
    b.type = 'button';
    b.setAttribute('aria-label', 'Show more ' + noun + ', ' + remaining + ' remaining');
    b.setAttribute('aria-live', 'polite');
    b.addEventListener('click', onClick);
    return b;
  }

  let toastTimer = null;
  function toast(msg) {
    if (!dom.toast) return;
    dom.toast.textContent = msg;
    dom.toast.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { dom.toast.classList.remove('visible'); }, 3200);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Data loading
  // ─────────────────────────────────────────────────────────────────────────

  async function loadCatalog() {
    const url = (window.OR_CONFIG && window.OR_CONFIG.catalogUrl) || './catalog.json';
    try {
      const res = await fetch(url, { cache: 'no-cache' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      bundledSeries = migrateCatalog(data);
      catalogError = null;
    } catch (e) {
      // A missing bundled catalogue is survivable: the user's own library and
      // the offline CBZ reader still work, so we degrade instead of blanking.
      bundledSeries = [];
      catalogError = e;
    }
  }

  async function loadUserSeries() {
    const rows = await safeCall('listUserSeries', [], []);
    userSeries = (rows || []).map(normalizeSeries).filter(Boolean);
  }

  async function loadProgress() {
    progressRows = (await safeCall('listProgress', [{ limit: 12 }], [])) || [];
  }

  function mergeSeries() {
    const byId = new Map();
    // Bundled first, user second: a user's own copy of a series should win, and
    // "My Library" must keep showing their edits after a catalogue rebuild.
    bundledSeries.forEach(function (s) { byId.set(s.id, s); });
    userSeries.forEach(function (s) { byId.set(s.id, s); });
    allSeries = Array.from(byId.values());
  }

  function findSeries(id) {
    return allSeries.find(function (s) { return s.id === id; }) || null;
  }

  function isUserSeries(s) {
    return !!s && (s.source === 'user' || userSeries.some(function (u) { return u.id === s.id; }));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Home screen
  // ─────────────────────────────────────────────────────────────────────────

  function matchesTab(s, tab) {
    if (tab === 'all') return true;
    if (tab === 'library') return isUserSeries(s);
    if (tab === 'lightnovel') return TEXT_TYPES.has(s.type);
    return s.type === tab;
  }

  function matchesQuery(s, q) {
    if (!q) return true;
    const hay = [s.title].concat(s.altTitles || [], [s.author || ''], s.genres || [], s.tags || [])
      .join(' \x00 ').toLowerCase();
    return hay.indexOf(q) !== -1;
  }

  function visibleSeries() {
    const tab = currentTab();
    const q = searchQuery;
    return allSeries.filter(function (s) { return matchesTab(s, tab) && matchesQuery(s, q); });
  }

  function renderHome() {
    ensureDom();
    if (!dom.homeBody) return;

    // Order + visibility first (§2.12): a no-op when nothing changed, a five-
    // node re-append when the pref (or the focus-derived default) moved.
    applySectionOrder();

    const tab = currentTab();
    const list = visibleSeries();

    if (dom.homeState) dom.homeState.style.display = 'none';
    if (dom.tabs) dom.tabs.style.display = 'flex';

    syncTabs(tab);
    syncLayout();
    renderContinue();

    if (dom.seriesSection) dom.seriesSection.style.display = 'block';
    if (dom.addBtn) dom.addBtn.style.display = (tab === 'library') ? 'inline-flex' : 'none';
    // "series" is its own plural, so there is no singular/plural branch here.
    // The count is an aria-live region; when the grid is chunked it carries
    // the shown-of-total tally, so expanding announces the new count.
    if (dom.count) {
      dom.count.textContent = !list.length ? ''
        : (list.length > gridCardLimit
          ? 'Showing ' + gridCardLimit + ' of ' + list.length + ' series'
          : list.length + ' series');
    }
    // The home grid's toolbar — not the series-detail chapter toolbar, which
    // belongs to a different screen and hides itself when a series has no
    // chapters. Setting that one here left an inline display:flex behind that
    // outlived the screen and showed a chapter jump box over an empty list.
    if (dom.gridToolbar) dom.gridToolbar.style.display = 'flex';

    renderGrid(list, tab);
    renderEmpty(list, tab);

    // The focus first-run hook (PLAN7 §2.1): called exactly once, after the
    // first successful home render, guarded — settings.js owns the sheet and
    // itself declines once a focus has
    // ever been chosen. With js/settings.js deleted nothing happens at all.
    if (!focusHookFired) {
      focusHookFired = true;
      if (window.AppSettings && typeof window.AppSettings.maybeOfferFocus === 'function') {
        try { window.AppSettings.maybeOfferFocus(); }
        catch (e) { console.warn('[Catalogue] maybeOfferFocus failed', e); }
      }
    }
  }

  function syncTabs(tab) {
    TABS.forEach(function (t) {
      const b = dom.tabButtons[t.id];
      if (!b) return;
      const active = t.id === tab;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
      b.tabIndex = active ? 0 : -1;
    });
  }

  function syncLayout() {
    const layout = currentLayout();
    if (dom.seriesGrid) {
      dom.seriesGrid.classList.toggle('cat-layout-list', layout === 'list');
      dom.seriesGrid.classList.toggle('cat-layout-grid', layout === 'grid');
    }
    if (dom.layoutGrid) {
      dom.layoutGrid.classList.toggle('active', layout === 'grid');
      dom.layoutGrid.setAttribute('aria-pressed', layout === 'grid' ? 'true' : 'false');
    }
    if (dom.layoutList) {
      dom.layoutList.classList.toggle('active', layout === 'list');
      dom.layoutList.setAttribute('aria-pressed', layout === 'list' ? 'true' : 'false');
    }
  }

  function setTab(id) {
    prefSet('catalogue.tab', id);
    gridCardLimit = GRID_CHUNK; // a new tab is a new list; expansion does not carry over
    renderHome();
  }

  function setLayout(id) {
    prefSet('catalogue.layout', id);
    renderHome();
  }

  // ── Continue reading rail ────────────────────────────────────────────────

  function renderContinue() {
    if (!dom.continueRail) return;
    // Hidden via home.sections (§2.12): stay hidden and do no work — the
    // pref's show/hide must win over this function's own display writers.
    if (!sectionVisible('continue')) {
      if (dom.continueSection) dom.continueSection.style.display = 'none';
      return;
    }
    dom.continueRail.textContent = '';

    const rows = (progressRows || []).filter(function (p) { return p && p.seriesId && findSeries(p.seriesId); });
    if (!rows.length) { dom.continueSection.style.display = 'none'; return; }
    dom.continueSection.style.display = 'block';

    rows.forEach(function (p) {
      const series = findSeries(p.seriesId);
      const card = el('button', 'cat-cont');
      card.type = 'button';
      const chLabel = p.chapterNum != null ? 'Chapter ' + p.chapterNum : (p.chapterTitle || 'Chapter');
      card.setAttribute('aria-label', 'Resume ' + series.title + ', ' + chLabel);

      const shot = el('div', 'cat-cont-cover');
      const src = imgUrl(p.cover || series.cover);
      if (src) {
        const img = document.createElement('img');
        img.src = src; img.alt = ''; img.loading = 'lazy';
        img.addEventListener('error', function () { img.replaceWith(placeholder(series, 'cat-cont-ph')); });
        shot.appendChild(img);
      } else {
        shot.appendChild(placeholder(series, 'cat-cont-ph'));
      }

      const meta = el('div', 'cat-cont-meta');
      meta.appendChild(el('div', 'cat-cont-title', series.title));
      meta.appendChild(el('div', 'cat-cont-ch', chLabel));

      const bar = el('div', 'cat-bar');
      const fill = el('div', 'cat-bar-fill');
      const pct = Math.max(0, Math.min(1, typeof p.pct === 'number' ? p.pct : 0));
      fill.style.width = (pct * 100).toFixed(1) + '%';
      bar.appendChild(fill);
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-valuenow', Math.round(pct * 100));
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      meta.appendChild(bar);

      card.appendChild(shot);
      card.appendChild(meta);
      card.addEventListener('click', function () { resumeProgress(p); });
      dom.continueRail.appendChild(card);
    });
  }

  async function resumeProgress(row) {
    const series = findSeries(row.seriesId);
    if (!series) { toast('That series is no longer in your library.'); return; }
    // Re-read rather than trusting the row the rail was rendered from: that row
    // can be a boot-time snapshot, and handing a stale anchor to the reader
    // does not merely start in the wrong place — the reader writes that anchor
    // straight back, destroying the real furthest-read position.
    const p = (await safeCall('getProgress', [row.seriesId], null)) || row;
    const chapter = (series.chapters || []).find(function (c) { return c.id === p.chapterId; }) ||
                    (series.chapters || [])[0];
    if (!chapter) { toast('No chapters available for ' + series.title + '.'); return; }
    // Render the detail screen first (without showing it) so the reader's close
    // button has somewhere coherent to return to.
    await openSeries(series, { show: false });
    await openChapter(series, chapter, { resume: p });
  }

  // ── Chapter dates ───────────────────────────────────────────────────────

  function latestChapter(s) {
    const chs = s.chapters || [];
    if (!chs.length) return null;
    return chs.reduce(function (best, ch) {
      if (!best) return ch;
      return (ch.num != null ? ch.num : 0) > (best.num != null ? best.num : 0) ? ch : best;
    }, null);
  }

  function latestDate(s) {
    const lc = latestChapter(s);
    return (lc && lc.updatedAt) || s.updatedAt || null;
  }

  // Generated cover (PLAN7 §2.8), guarded: with js/covers.js present every
  // placeholder slot gets the deterministic SVG cover instead of the gradient
  // div; with it deleted (or throwing) the gradient code below still carries
  // the feature exactly as before — it is the guard fallback, never deleted.
  function generatedCover(series, cls) {
    if (!(window.Covers && typeof window.Covers.element === 'function')) return null;
    try {
      const svg = window.Covers.element(series, { className: 'cat-cover-svg' });
      if (svg && cls) svg.classList.add(cls);
      return svg || null;
    } catch (e) {
      console.warn('[Catalogue] Covers.element failed', e);
      return null;
    }
  }

  function placeholder(series, cls) {
    // The context class carries the slot's box sizing (the rail thumbs size
    // the element itself); the artwork ignores the gradient rules behind it.
    const generated = generatedCover(series, cls || 'series-cover-ph');
    if (generated) return generated;
    const ph = el('div', cls || 'series-cover-ph');
    if (isTextSeries(series)) {
      ph.classList.add('cat-ph-novel');
      ph.appendChild(el('span', 'cat-ph-spine-title', series.title));
    } else {
      ph.appendChild(icon('image', 22));
    }
    return ph;
  }

  function kindBadge(series) {
    const b = el('span', 'cat-kind');
    if (isTextSeries(series)) {
      b.classList.add('cat-kind--novel');
      b.appendChild(icon('book', 11));
      b.appendChild(el('span', null, series.type === 'webnovel' ? 'Web novel' : 'Novel'));
    } else {
      b.appendChild(icon('image', 11));
      b.appendChild(el('span', null, series.type === 'manhwa' ? 'Manhwa' : 'Manga'));
    }
    return b;
  }

  // ── Series grid ──────────────────────────────────────────────────────────

  function renderGrid(list, tab) {
    const grid = dom.seriesGrid;
    if (!grid) return;
    grid.textContent = '';
    grid.setAttribute('aria-labelledby', 'cat-tab-' + tab);

    // Chunked, not virtualized: the full-rebuild philosophy stays, the build
    // just stops at 200 cards until asked for more. The bundled catalogue plus
    // a normal library never crosses the threshold, so this only engages for
    // grown libraries. Covers keep loading="lazy" either way.
    const shown = list.slice(0, gridCardLimit);
    // §2.1 effect 3 — the renderer bias, for UNTYPED series only: under books
    // focus a series that never declared a type reads as a spine, not a
    // poster. Typed series NEVER change card style under any focus, comics/
    // both keep today's default, and rails are uniform rows and unaffected.
    // Grid renderer only.
    const booksBias = readFocus() === 'books';
    shown.forEach(function (s) {
      const asNovel = isTextSeries(s) || (booksBias && s.untyped === true);
      grid.appendChild(asNovel ? novelCard(s, tab) : mangaCard(s, tab));
    });

    if (list.length > shown.length) {
      const before = shown.length;
      grid.appendChild(showMoreRow(list.length - shown.length, 'series', function () {
        gridCardLimit += GRID_CHUNK;
        renderHome();
        const next = grid.querySelector('.cat-show-more');
        if (next) { next.focus(); return; }
        const cards = grid.querySelectorAll('.series-card');
        if (cards[before]) cards[before].focus();
      }));
    }
  }

  function cardShell(s, tab, extraClass) {
    const wrap = el('div', 'cat-card-wrap');
    const card = el('button', 'series-card ' + extraClass);
    card.type = 'button';
    card.setAttribute('aria-label', 'Open ' + s.title);
    card.addEventListener('click', function () { openSeries(s); });
    wrap.appendChild(card);

    // My Library rows carry a delete affordance; a nested <button> would be
    // invalid markup, so it is a sibling positioned over the card.
    if (tab === 'library' && isUserSeries(s)) {
      const del = el('button', 'cat-del');
      del.type = 'button';
      del.setAttribute('aria-label', 'Remove ' + s.title + ' from your library');
      del.appendChild(icon('trash', 13));
      del.addEventListener('click', function (e) { e.stopPropagation(); confirmDelete(s); });
      wrap.appendChild(del);
    }
    return { wrap: wrap, card: card };
  }

  function mangaCard(s, tab) {
    const built = cardShell(s, tab, 'cat-card cat-card--image');
    const card = built.card;

    const coverWrap = el('div', 'series-cover-wrap');
    const src = imgUrl(s.cover);
    if (src) {
      const img = document.createElement('img');
      img.className = 'series-cover'; img.src = src; img.alt = ''; img.loading = 'lazy';
      img.addEventListener('error', function () { img.replaceWith(placeholder(s, 'series-cover-ph')); });
      coverWrap.appendChild(img);
    } else {
      coverWrap.appendChild(placeholder(s, 'series-cover-ph'));
    }
    card.appendChild(coverWrap);

    const body = el('div', 'cat-card-body');
    body.appendChild(el('div', 'series-card-title', s.title));
    const lc = latestChapter(s);
    body.appendChild(el('div', 'series-card-meta',
      lc && lc.num != null ? 'Ch. ' + lc.num : (s.chapters.length + ' ch')));
    card.appendChild(body);
    return built.wrap;
  }

  // Novels get a spine, not a poster: a bound-book edge, the author, and a
  // chapter count. Page counts are meaningless for prose.
  function novelCard(s, tab) {
    const built = cardShell(s, tab, 'cat-card cat-card--novel');
    const card = built.card;

    const spine = el('div', 'cat-spine');
    const src = imgUrl(s.cover);
    if (src) {
      const img = document.createElement('img');
      img.className = 'cat-spine-img'; img.src = src; img.alt = ''; img.loading = 'lazy';
      img.addEventListener('error', function () { img.replaceWith(spineFallback(s)); });
      spine.appendChild(img);
    } else {
      spine.appendChild(spineFallback(s));
    }
    spine.appendChild(el('span', 'cat-spine-edge'));
    card.appendChild(spine);

    const body = el('div', 'cat-card-body');
    body.appendChild(el('div', 'series-card-title', s.title));
    if (s.author) body.appendChild(el('div', 'cat-card-author', s.author));
    body.appendChild(el('div', 'series-card-meta',
      s.chapters.length + (s.chapters.length === 1 ? ' chapter' : ' chapters')));
    card.appendChild(body);
    return built.wrap;
  }

  function spineFallback(s) {
    // No context class here: .cat-spine is the sized (and clipped) box, and
    // .cat-spine-ph's padding would inset the artwork.
    const generated = generatedCover(s, null);
    if (generated) return generated;
    const ph = el('div', 'cat-spine-ph');
    ph.appendChild(el('span', 'cat-spine-title', s.title));
    if (s.author) ph.appendChild(el('span', 'cat-spine-author', s.author));
    return ph;
  }

  async function confirmDelete(s) {
    const msg = 'Remove “' + s.title + '” from your library?\n\nCached chapters, reading progress and prepared audio for it will also be deleted.';
    // Platform.confirm is a native dialog under Capacitor (window.confirm in a
    // WebView paints a browser-styled box with the origin string in it) and
    // falls back to window.confirm itself on the web, so one call serves both.
    const P = platform();
    const ok = (P && typeof P.confirm === 'function')
      ? await P.confirm({ title: 'Remove series', message: msg, okLabel: 'Remove', cancelLabel: 'Cancel' })
      : window.confirm(msg);
    if (!ok) return;
    await safeCall('deleteUserSeries', [s.id], null);
    // Its prepared narration is the largest thing a book leaves on disk.
    const V = window.NovelVoice;
    if (V && V.preparedLibrary) {
      try { await V.preparedLibrary.remove(s.id); } catch (e) { /* the book is gone either way */ }
    }
    await refresh();
  }

  function openImporter() {
    if (window.Importer && typeof window.Importer.openDialog === 'function') {
      window.Importer.openDialog();
    } else {
      toast('Adding your own series is not available in this build yet.');
    }
  }

  // ── Empty states ─────────────────────────────────────────────────────────

  function renderEmpty(list, tab) {
    const box = dom.empty;
    if (!box) return;
    if (list.length) { box.style.display = 'none'; return; }
    box.style.display = 'flex';

    dom.emptyAction.style.display = 'none';
    dom.emptyAction.onclick = null;
    if (dom.emptyAction2) {
      dom.emptyAction2.style.display = 'none';
      dom.emptyAction2.onclick = null;
    }

    if (catalogError && !allSeries.length) {
      dom.emptyTitle.textContent = 'Library unavailable';
      // On the web this is a connectivity story. On native the catalogue is a
      // file inside the app bundle — a missing one is a broken install, and
      // telling the user to check their connection would send them chasing
      // the wrong problem.
      dom.emptyBody.textContent = isNativeApp()
        ? 'Could not load the bundled catalogue — reinstalling the app should repair it. Your imported series and reading progress are kept.'
        : 'Could not load the catalogue. Check your connection, or add a series you already read.';
      dom.emptyAction.textContent = 'Retry';
      dom.emptyAction.style.display = 'inline-flex';
      dom.emptyAction.onclick = function () { refresh(); };
      return;
    }
    if (searchQuery) {
      dom.emptyTitle.textContent = 'Nothing matched';
      dom.emptyBody.textContent = 'No series match “' + searchQuery + '”. Try a shorter search, or check another tab.';
      return;
    }
    // Focus-flavored guidance (§2.1 effect 4). All copy is app-authored and
    // lands as textContent.
    if (tab === 'library') {
      dom.emptyTitle.textContent = 'Your library is empty';
      dom.emptyBody.textContent = 'Nothing here yet. Add a file (EPUB, TXT, CBZ) from this device.';
      dom.emptyAction.textContent = 'Add a series';
      dom.emptyAction.style.display = 'inline-flex';
      dom.emptyAction.onclick = openImporter;
      return;
    }
    if (tab === 'lightnovel') {
      dom.emptyTitle.textContent = 'No books yet';
      dom.emptyBody.textContent = 'No books yet. Add an EPUB or TXT from this device.';
      dom.emptyAction.textContent = 'Add a series';
      dom.emptyAction.style.display = 'inline-flex';
      dom.emptyAction.onclick = openImporter;
      return;
    }
    if (tab === 'manga' || tab === 'manhwa') {
      dom.emptyTitle.textContent = 'No comics yet';
      dom.emptyBody.textContent = 'No comics yet. Import CBZ or ZIP files from this device.';
      dom.emptyAction.textContent = 'Import CBZ files';
      dom.emptyAction.style.display = 'inline-flex';
      dom.emptyAction.onclick = openImporter;
      return;
    }
    const label = (TABS.find(function (t) { return t.id === tab; }) || {}).label || 'series';
    dom.emptyTitle.textContent = 'Nothing here yet';
    if (tab === 'all') {
      dom.emptyBody.textContent = 'Add a file (EPUB, TXT, CBZ) from this device.';
      dom.emptyAction.textContent = 'Add a series';
      dom.emptyAction.style.display = 'inline-flex';
      dom.emptyAction.onclick = openImporter;
      return;
    }
    dom.emptyBody.textContent = 'No ' + label.toLowerCase() + ' yet. Try the All tab, or add a series of your own.';
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Series detail screen
  // ─────────────────────────────────────────────────────────────────────────

  async function openSeries(series, opts) {
    ensureDom();
    const show = !opts || opts.show !== false;
    if (!series) return;

    // Accept an id as well as a Series — importer callbacks often only have one.
    if (typeof series === 'string') series = findSeries(series);
    if (!series) return;

    currentSeries = series;
    chapterQuery = '';
    chapterSortAsc = false;
    chapterRowLimit = CHAPTER_CHUNK; // fresh view, fresh chunk — like the query/sort resets above
    if (dom.chapterSearch) dom.chapterSearch.value = '';
    updateSortButton();

    if (dom.headerTitle) dom.headerTitle.textContent = series.title;

    renderHero(series);

    // Cached ids and progress drive per-chapter state; fetch before first paint
    // so rows don't visibly flip from "not saved" to "saved".
    const [ids, prog] = await Promise.all([
      safeCall('listCachedChapterIds', [series.id], []),
      safeCall('getProgress', [series.id], null),
    ]);
    cachedIds = new Set(ids || []);
    seriesProgress = prog;

    renderStats(series);
    renderPrimaryAction(series);
    syncActions(series);
    renderChapterList();

    if (show) {
      pushScreen('series-screen');
      window.showScreen('series-screen');
      if (dom.seriesBody) dom.seriesBody.scrollTop = 0;
      window.scrollTo(0, 0);
    }
  }

  function renderHero(s) {
    const hero = dom.seriesHero;
    if (!hero) return;

    const old = hero.querySelector('#series-hero-cover, #series-hero-cover-ph');
    if (old) old.remove();

    const src = imgUrl(s.cover);
    if (src) {
      const img = document.createElement('img');
      img.id = 'series-hero-cover'; img.src = src; img.alt = '';
      img.addEventListener('error', function () { img.replaceWith(heroPlaceholder(s)); });
      hero.prepend(img);
    } else {
      hero.prepend(heroPlaceholder(s));
    }
    hero.classList.toggle('cat-hero--novel', isTextSeries(s));

    dom.heroTitle.textContent = s.title;
    dom.heroDesc.textContent = s.description || 'No description available.';
    dom.heroDesc.classList.remove('cat-desc-open');
    if (dom.descToggle) {
      dom.descToggle.textContent = 'more';
      dom.descToggle.setAttribute('aria-expanded', 'false');
      // Only offer the toggle when there is genuinely more to reveal.
      dom.descToggle.style.display = (s.description && s.description.length > 220) ? 'inline' : 'none';
    }

    // Author / alt title line.
    const sub = dom.seriesSub;
    if (sub) {
      sub.textContent = '';
      const bits = [];
      if (s.author) bits.push(s.author);
      if (s.altTitles && s.altTitles.length) bits.push(s.altTitles[0]);
      bits.forEach(function (b, i) {
        if (i) sub.appendChild(el('span', 'cat-dot', '·'));
        sub.appendChild(el('span', null, b));
      });
      sub.style.display = bits.length ? 'flex' : 'none';
    }

    const meta = dom.heroMeta;
    meta.textContent = '';
    meta.appendChild(kindBadge(s));
    if (s.status) meta.appendChild(el('span', 'series-tag', s.status));
    (s.genres || []).slice(0, 8).forEach(function (g) { meta.appendChild(el('span', 'series-tag', g)); });

    const link = safeHttpUrl(s.sourceUrl);
    if (link) {
      const a = document.createElement('a');
      a.className = 'series-tag cat-tag-link';
      a.href = link; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow';
      a.textContent = 'Source';
      meta.appendChild(a);
    }
  }

  function heroPlaceholder(s) {
    // The id carries the hero slot's sizing (and lets renderHero find and
    // replace it), for the SVG exactly as for the div.
    const generated = generatedCover(s, null);
    if (generated) { generated.id = 'series-hero-cover-ph'; return generated; }
    const ph = el('div');
    ph.id = 'series-hero-cover-ph';
    if (isTextSeries(s)) {
      ph.classList.add('cat-ph-novel');
      ph.appendChild(el('span', 'cat-ph-spine-title', s.title));
    } else {
      ph.appendChild(icon('image', 30));
    }
    return ph;
  }

  function renderStats(s) {
    const box = dom.stats;
    if (!box) return;
    box.textContent = '';

    const add = function (value, label) {
      const cell = el('div', 'cat-stat');
      cell.appendChild(el('div', 'cat-stat-value', value));
      cell.appendChild(el('div', 'cat-stat-label', label));
      box.appendChild(cell);
    };

    const n = s.chapters.length;
    add(String(n), n === 1 ? 'chapter' : 'chapters');

    if (isTextSeries(s)) {
      // Prose is measured in words and minutes, not pages.
      if (s.wordCount) {
        add(fmtWords(s.wordCount).replace(' words', ''), 'words');
        add(readingTime(s.wordCount).replace(' read', ''), 'to read');
      }
    } else {
      const withPages = s.chapters.filter(function (c) { return Array.isArray(c.pages); });
      const totalPages = withPages.reduce(function (t, c) { return t + c.pages.length; }, 0);
      if (totalPages) add(String(totalPages), 'pages');
    }

    if (cachedIds.size) add(String(cachedIds.size), 'saved offline');
  }

  function orderedChapters(s) {
    // Imported EPUBs can contain readable, unnumbered sections around numbered
    // chapters. Their explicit `order` keeps prologues/illustrations/afterwords
    // in spine order without fabricating a chapter number. Existing catalogues
    // have no `order` and keep the long-standing numeric sort.
    return (s.chapters || []).map(function (chapter, index) {
      return { chapter: chapter, index: index };
    }).sort(function (a, b) {
      const ao = Number(a.chapter.order), bo = Number(b.chapter.order);
      const aHasOrder = a.chapter.order != null && Number.isFinite(ao);
      const bHasOrder = b.chapter.order != null && Number.isFinite(bo);
      if (aHasOrder && bHasOrder && ao !== bo) return ao - bo;
      const an = a.chapter.num != null ? Number(a.chapter.num) : 0;
      const bn = b.chapter.num != null ? Number(b.chapter.num) : 0;
      return an !== bn ? an - bn : a.index - b.index;
    }).map(function (row) { return row.chapter; });
  }

  function resumeTarget(s) {
    const ordered = orderedChapters(s);
    if (!ordered.length) return null;
    if (!seriesProgress || !seriesProgress.chapterId) return { chapter: ordered[0], fresh: true };
    const idx = ordered.findIndex(function (c) { return c.id === seriesProgress.chapterId; });
    if (idx === -1) return { chapter: ordered[0], fresh: true };
    // Finished that chapter? Point at the next one; otherwise resume in place.
    if (seriesProgress.completed && idx + 1 < ordered.length) {
      return { chapter: ordered[idx + 1], fresh: true };
    }
    return { chapter: ordered[idx], fresh: false };
  }

  function renderPrimaryAction(s) {
    const btn = dom.primaryBtn;
    if (!btn) return;
    const target = resumeTarget(s);
    btn.textContent = '';

    if (!target) {
      btn.disabled = true;
      btn.appendChild(el('span', null, 'No chapters yet'));
      return;
    }
    btn.disabled = false;
    btn.appendChild(icon('play', 15));
    const label = target.fresh
      ? (target.chapter.num != null && target.chapter.num > 1 ? 'Start at Ch. ' + target.chapter.num : 'Start reading')
      : 'Continue from Ch. ' + (target.chapter.num != null ? target.chapter.num : chapterName(target.chapter));
    btn.appendChild(el('span', null, label));
    btn.setAttribute('aria-label', label + ' — ' + s.title);
    btn.onclick = function () {
      openChapter(s, target.chapter, { resume: target.fresh ? null : seriesProgress });
    };
  }

  function chapterState(ch) {
    if (!seriesProgress || !seriesProgress.chapterId) return 'unread';
    if (ch.id === seriesProgress.chapterId) return seriesProgress.completed ? 'read' : 'reading';
    const cur = seriesProgress.chapterNum;
    if (cur != null && ch.num != null) return ch.num < cur ? 'read' : 'unread';
    return 'unread';
  }

  function renderChapterList() {
    const s = currentSeries;
    const list = dom.chapterList;
    if (!s || !list) return;
    list.textContent = '';

    const ordered = orderedChapters(s);
    let rows = ordered.map(function (c, i) { return { ch: c, idx: i }; });

    if (chapterQuery) {
      // Matching on a hidden title would leak it one filter result at a time.
      const titlesHidden = chapterTitlesHidden();
      rows = rows.filter(function (r) {
        const num = r.ch.num != null ? String(r.ch.num) : '';
        return num.indexOf(chapterQuery) === 0 ||
               (!titlesHidden && (r.ch.title || '').toLowerCase().indexOf(chapterQuery) !== -1) ||
               num.indexOf(chapterQuery) !== -1;
      });
    }
    if (!chapterSortAsc) rows = rows.slice().reverse();

    if (!rows.length) {
      list.appendChild(el('div', 'no-results',
        chapterQuery ? 'No chapter matches “' + chapterQuery + '”.' : 'No chapters available'));
      return;
    }

    // A 3000-chapter series must not become 3000 rows of DOM (§9): render a
    // chunk, park the rest behind "Show more". refreshSeriesProgress re-renders
    // through here without resetting the limit, so an expanded list — and the
    // scroll position within it — survives a read-and-return round trip.
    const shown = rows.slice(0, chapterRowLimit);
    shown.forEach(function (r) {
      list.appendChild(chapterRow(s, r.ch));
    });

    if (rows.length > shown.length) {
      const before = shown.length;
      list.appendChild(showMoreRow(rows.length - shown.length, 'chapters', function () {
        chapterRowLimit += CHAPTER_CHUNK;
        renderChapterList();
        const next = list.querySelector('.cat-show-more');
        if (next) { next.focus(); return; }
        const mains = list.querySelectorAll('.cat-ch-main');
        if (mains[before]) mains[before].focus();
      }));
    }
  }

  function chapterRow(s, ch) {
    const state = chapterState(ch);
    const row = el('div', 'ch-item cat-ch-row cat-ch--' + state);

    const main = el('button', 'cat-ch-main');
    main.type = 'button';
    main.setAttribute('aria-label', 'Read ' + chapterName(ch) + ' of ' + s.title);

    const num = el('span', 'ch-num', chapterLabel(ch));
    const name = el('span', 'ch-name', chapterName(ch));

    const tail = el('span', 'cat-ch-tail');
    if (isTextSeries(s) && ch.wordCount) {
      tail.appendChild(el('span', 'ch-date', fmtWordsExact(ch.wordCount)));
    } else if (Array.isArray(ch.pages) && ch.pages.length) {
      tail.appendChild(el('span', 'ch-date', ch.pages.length + 'p'));
    }
    const d = fmtDate(ch.updatedAt);
    if (d) tail.appendChild(el('span', 'ch-date', d));

    main.appendChild(num);
    main.appendChild(name);
    if (state === 'reading') {
      const dot = el('span', 'cat-ch-here');
      dot.setAttribute('aria-label', 'You are here');
      dot.title = 'You are here';
      main.appendChild(dot);
    }
    main.appendChild(tail);
    const arrow = el('span', 'ch-arrow');
    arrow.appendChild(icon('chev', 14));
    main.appendChild(arrow);
    main.addEventListener('click', function () {
      openChapter(s, ch, { resume: (seriesProgress && seriesProgress.chapterId === ch.id) ? seriesProgress : null });
    });

    row.appendChild(main);
    if (!cachedIds.has(ch.id)) {
      const dl = el('button', 'cat-ch-dl');
      dl.type = 'button';
      dl.setAttribute('aria-label', 'Download for offline: ' + chapterName(ch));
      dl.appendChild(icon('down', 14));
      dl.addEventListener('click', function (e) {
        e.stopPropagation();
        downloadChapter(s, ch, dl);
      });
      row.appendChild(dl);
    }
    return row;
  }

  // ── Offline download ─────────────────────────────────────────────────────

  async function downloadChapter(s, ch, btn) {
    if (cachedIds.has(ch.id)) { btn.remove(); return; }
    btn.classList.add('busy');
    btn.disabled = true;
    try {
      await resolveChapterContent(s, ch);
      cachedIds.add(ch.id);
      btn.remove();
      renderStats(s);
    } catch (err) {
      btn.classList.remove('busy');
      btn.disabled = false;
      toast(errorText(err));
    }
  }

  // The action row holds the primary Read button; a series with no chapters
  // has nothing to read, so the row goes.
  function syncActions(s) {
    if (dom.actions) dom.actions.style.display = orderedChapters(s).length ? 'flex' : 'none';
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Dispatch — the one place that decides which reader gets a chapter
  // ─────────────────────────────────────────────────────────────────────────

  async function openChapter(series, chapter, opts) {
    if (!series || !chapter) return;
    // Callers pass whatever progress row they were rendered from, which may be
    // stale (the Continue rail, the cached seriesProgress behind the chapter
    // list). A stale anchor is not a cosmetic problem: the reader adopts it and
    // then writes it back, erasing the real position. The store is the truth.
    let resume = (opts && opts.resume) || null;
    if (resume) {
      const fresh = await safeCall('getProgress', [series.id], null);
      if (fresh && fresh.chapterId === chapter.id) resume = fresh;
      else if (fresh && resume.chapterId !== chapter.id) resume = null;
    }
    const backTo = (opts && opts.backTo) ||
      (currentSeries && currentSeries.id === series.id ? 'series-screen' : homeId);

    window.showScreen('loading-screen');
    const lt = document.getElementById('loading-text');
    if (lt) lt.textContent = 'Loading chapter…';

    let file;
    try {
      file = await resolveChapterContent(series, chapter);
    } catch (err) {
      console.warn('[Catalogue] chapter resolve failed', err);
      window.showScreen(backTo);
      toast(errorText(err));
      return;
    }

    await writeOpenProgress(series, chapter, file, resume);

    // Push the reader itself, so goBack() pops the reader and lands on the
    // screen underneath. Without this it popped 'series-screen' — the entry
    // for the screen the reader was opened *from* — and every close went home,
    // losing the chapter list and its scroll position.
    pushScreen(backTo);
    pushScreen('reader');

    if (file.kind === 'image' || (Array.isArray(file.pages) && file.pages.length)) {
      const resumePage = (resume && resume.chapterId === chapter.id && typeof resume.pageIdx === 'number')
        ? resume.pageIdx : null;
      loadOnlineChapter(series.title, Object.assign({}, chapter, { pages: file.pages }), {
        series: series, chapter: chapter, resumePageIdx: resumePage,
      });
      return;
    }

    if (window.NovelReader && typeof window.NovelReader.open === 'function') {
      activeImageSession = null;
      window.NovelReader.open({
        series: series,
        chapter: chapter,
        blocks: file.blocks || [],
        resume: (resume && resume.chapterId === chapter.id)
          ? { blockIdx: resume.blockIdx || 0, charOffset: resume.charOffset || 0, pct: resume.pct || 0 }
          : null,
      });
      return;
    }

    // The novel reader is optional at load time (it ships as its own module).
    window.showScreen(backTo);
    toast('The novel reader is not available in this build.');
  }

  // Reading a new chapter must not inherit the previous chapter's scroll
  // position, so positional fields are reset unless we are genuinely resuming.
  async function writeOpenProgress(series, chapter, file, resume) {
    const resuming = !!(resume && resume.chapterId === chapter.id);
    const patch = {
      seriesTitle: series.title,
      seriesType: series.type,
      cover: series.cover || null,
      chapterId: chapter.id,
      chapterNum: chapter.num,
      chapterTitle: chapter.title || null,
      chapterCount: (series.chapters || []).length,
    };
    if (!resuming) {
      patch.pageIdx = 0;
      patch.blockIdx = 0;
      patch.charOffset = 0;
      patch.pct = 0;
      patch.completed = false;
    }
    if (file.kind === 'image') patch.pageCount = (file.pages || []).length;
    await safeCall('putProgress', [series.id, patch], null);
    seriesProgress = await safeCall('getProgress', [series.id], seriesProgress);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Image reader hand-off — ported from js/online.js, behaviour preserved.
  //
  // reader.js has no module API: it reads and writes a set of file-scope
  // globals. Poking them from here is the contract, not an accident — see the
  // list in resetReaderState().
  // ─────────────────────────────────────────────────────────────────────────

  let activeImageSession = null; // { series, chapter } while an online image chapter is open

  async function loadOnlineChapter(seriesTitle, chData, opts) {
    const options = opts || {};
    window.showScreen('loading-screen');
    const lt = document.getElementById('loading-text');
    if (lt) lt.textContent = 'Loading chapter…';

    let pageUrls = chData.pages;

    // External chapter JSON (pages not inlined in catalog.json).
    if ((!pageUrls || !pageUrls.length) && chData.src) {
      try {
        if (lt) lt.textContent = 'Fetching chapter…';
        const json = await fetchJson(resolveSrcUrl(String(chData.src)));
        const body = (json && json.chapter) ? json.chapter : json;
        pageUrls = body && body.pages;
      } catch (err) {
        window.showScreen('series-screen');
        toast(errorText(err));
        return;
      }
    }

    if (!pageUrls || !pageUrls.length) {
      window.showScreen('series-screen');
      toast('That chapter has no pages.');
      return;
    }

    resetReaderState();

    pageUrls.forEach(function (url) {
      pages.push({ entry: null, directUrl: imgUrl(url), url: null, loading: false, aspectLocked: false, gen: 0 });
    });

    const chNum  = chData.num != null ? chData.num : null;
    const chName = chData.title || (chNum != null ? 'Chapter ' + chNum : 'Chapter');
    chapters.push({ name: chName, displayNum: chNum, start: 0, end: pages.length - 1, wrappers: [], dividerEl: null });

    maxChapterNum     = chNum != null ? chNum : 1;
    baseChapterOffset = chNum != null ? chNum - 1 : 0;
    comicTitle.textContent = seriesTitle;
    lastLoadedFileNames    = [seriesTitle];
    // Keeps reader.js's close button returning to the series screen rather than
    // reloading the app. reader.js reads this as a bare global.
    window.readerOrigin    = 'series';

    activeImageSession = (options.series && options.chapter)
      ? { series: options.series, chapter: options.chapter }
      : null;

    renderShell();
    setupObservers();
    window.showScreen('reader-screen');
    uiHidden = false;
    updateUI(); resetIdle(); setupUI();
    if (chapterMode && chapters.length > 0) {
      const target = (typeof options.resumePageIdx === 'number' && options.resumePageIdx > 0)
        ? Math.min(options.resumePageIdx, pages.length - 1)
        : null;
      jumpToChapter(0, target);
    }
  }

  window.loadOnlineChapter = loadOnlineChapter;

  // reader.js owns page tracking but knows nothing about Store, so the
  // catalogue samples its `currentPage` global and writes progress. Throttled,
  // plus a final write when the tab is hidden or the page is going away.
  let lastImageSave = 0;
  function syncImageProgress(force) {
    if (!activeImageSession) return;
    if (document.body.dataset.screen !== 'reader-screen') return;
    const now = Date.now();
    if (!force && now - lastImageSave < 1500) return;
    lastImageSave = now;

    const total = (typeof pages !== 'undefined' && pages) ? pages.length : 0;
    if (!total) return;
    const idx = Math.max(0, Math.min(total - 1, typeof currentPage === 'number' ? currentPage : 0));
    const s = activeImageSession.series, ch = activeImageSession.chapter;
    safeCall('putProgress', [s.id, {
      seriesTitle: s.title, seriesType: s.type, cover: s.cover || null,
      chapterId: ch.id, chapterNum: ch.num, chapterTitle: ch.title || null,
      chapterCount: (s.chapters || []).length,
      pageIdx: idx, pageCount: total,
      pct: total > 1 ? (idx / (total - 1)) : 1,
      completed: idx >= total - 1,
    }], null);
  }

  // reader.js calls this at the top of its exit routine, before the state this
  // reads is cleared. It is the authoritative flush: the click listeners below
  // fire in registration order after reader.js's own, which is too late.
  function flushImageProgress() { syncImageProgress(true); }

  // Only the image reader: the novel reader owns its own screen and teardown.
  function exitImageReaderIfOpen() {
    if (document.body.dataset.screen !== 'reader-screen') return;
    if (typeof window.exitReaderSession === 'function') window.exitReaderSession();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Offline shelf: ebooks on the offline reader screen
  //
  // EPUB and TXT files picked on the offline screen are imported through the
  // same in-browser importer the online library uses (no network involved),
  // so they persist and can be reopened from here with their progress. The
  // shelf lists every imported text series; comics keep their own list below.
  // ─────────────────────────────────────────────────────────────────────────

  let bookImportBusy = false;

  async function openBookFiles(files) {
    const list = Array.from(files || []);
    if (!list.length || bookImportBusy) return;
    const I = window.Importer;
    if (!I || typeof I.importFile !== 'function') {
      toast('Books cannot be opened in this build.');
      return;
    }
    bookImportBusy = true;
    const back = 'home-screen'; // Retired: was 'upload-screen' when not on home
    const lt = document.getElementById('loading-text');
    window.showScreen('loading-screen');
    let first = null;
    const failed = [];
    for (const f of list) {
      if (lt) lt.textContent = 'Opening: ' + (f.name || 'book');
      try {
        const series = await I.importFile(f);
        if (series && !first) first = series;
      } catch (e) {
        console.warn('[Catalogue] book import failed', e);
        failed.push((f.name || 'file') + ': ' + ((e && e.message) || 'could not be opened'));
      }
    }
    bookImportBusy = false;
    try { await refresh(); } catch (e) { /* the shelf can lag safely */ }
    if (failed.length) toast(failed[0]);
    const s = first ? (findSeries(first.id) || normalizeSeries(first)) : null;
    if (s) { await openBookFromShelf(s, back); return; }
    window.showScreen(back);
    renderOfflineShelf();
  }

  async function openBookFromShelf(series, back) {
    if (!series) return;
    const p = await safeCall('getProgress', [series.id], null);
    const chapters = series.chapters || [];
    const chapter = (p && chapters.find(function (c) { return c.id === p.chapterId; })) || chapters[0];
    if (!chapter) { toast('No chapters in ' + series.title + '.'); return; }
    currentSeries = null; // a shelf book has no details screen behind it
    navStack = [back || 'home-screen'];
    await openChapter(series, chapter, { resume: p, backTo: back || 'home-screen' });
  }

  let shelfRender = 0;

  async function renderOfflineShelf() {
    const box = document.getElementById('offline-books');
    if (!box) return;
    const books = userSeries.filter(isTextSeries).map(function (s) { return findSeries(s.id) || s; });
    if (!books.length) { box.textContent = ''; box.classList.add('hidden'); return; }
    // The home rail only keeps the 12 most recent rows; the shelf needs every
    // book's position, so it reads its own list.
    const ticket = ++shelfRender;
    const rows = (await safeCall('listProgress', [{ limit: 500 }], progressRows)) || [];
    if (ticket !== shelfRender) return; // a newer render started while we waited
    box.textContent = '';
    const byId = new Map(rows.map(function (r) { return [r.seriesId, r]; }));
    books.sort(function (a, b) {
      const ta = byId.get(a.id) ? Date.parse(byId.get(a.id).updatedAt || 0) || 0 : 0;
      const tb = byId.get(b.id) ? Date.parse(byId.get(b.id).updatedAt || 0) || 0 : 0;
      if (ta !== tb) return tb - ta;
      return String(a.title).localeCompare(String(b.title));
    });
    box.appendChild(el('div', 'offline-books-label', 'Books'));
    books.forEach(function (s) {
      const row = el('button', 'library-row library-row-resume offline-book-row');
      row.type = 'button';
      const info = el('span', 'library-info');
      const p = byId.get(s.id);
      const chs = s.chapters || [];
      let label = s.title;
      if (p) {
        const idx = chs.findIndex(function (c) { return c.id === p.chapterId; });
        if (idx >= 0) label += ' · Ch. ' + (chs[idx].num != null ? chs[idx].num : idx + 1) + ' of ' + chs.length;
      } else if (chs.length) {
        label += ' · ' + chs.length + (chs.length === 1 ? ' chapter' : ' chapters');
      }
      info.appendChild(el('span', 'library-info-text', label));
      row.appendChild(info);
      row.appendChild(el('span', 'library-date', p ? 'Continue' : 'Start'));
      row.setAttribute('aria-label', (p ? 'Continue ' : 'Start ') + s.title);
      row.addEventListener('click', function () { openBookFromShelf(s, 'home-screen'); });
      box.appendChild(row);
    });
    box.classList.remove('hidden');
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Routing
  // ─────────────────────────────────────────────────────────────────────────

  function pushScreen(id) {
    if (navStack[navStack.length - 1] !== id) navStack.push(id);
    if (navStack.length > 20) navStack.shift();
  }

  function goHome() {
    ensureDom();
    // Reached directly (the home rail, a deep link) as well as from reader.js's
    // own Home button, which has already exited; exitReaderSession is
    // idempotent, so the second call is a no-op.
    exitImageReaderIfOpen();
    navStack = [homeId];
    activeImageSession = null;
    window.readerOrigin = 'upload';
    // Retired: online home is the only start screen. Kept for possible return.
    // if (homeId === 'upload-screen') {
    //   window.showScreen('upload-screen');
    //   renderOfflineShelf();
    //   return;
    // }
    window.showScreen('home-screen');
    renderHome();
    // Progress was last read at boot, so the Continue rail would otherwise show
    // a snapshot from before anything in this session was read. Re-read and
    // re-render; the screen is already up, so this only refreshes the rail.
    loadProgress().then(function () { renderContinue(); }).catch(function () {});
  }

  // Re-read the progress row the series screen was rendered from. Everything on
  // that screen that says "where you are" — the resume button, the per-chapter
  // read/reading marks — is drawn from `seriesProgress`, which a reading session
  // invalidates without telling anyone: the reader writes to the store, not to
  // this cache.
  function refreshSeriesProgress() {
    const s = currentSeries;
    if (!s) return;
    Promise.resolve(safeCall('getProgress', [s.id], null)).then(function (p) {
      if (currentSeries !== s) return;   // navigated on while we were waiting
      seriesProgress = p;
      renderPrimaryAction(s);
      renderChapterList();
    }).catch(function () {});
  }

  function goBack() {
    // The back gesture is a third way out of the image reader, next to Close
    // and Home, and it used to be the one that tore nothing down: no progress
    // flush, no revoked URLs, no released page dirs. reader.js owns that work.
    exitImageReaderIfOpen();
    navStack.pop();
    const prev = navStack[navStack.length - 1];
    if (prev === 'series-screen' && currentSeries) {
      window.showScreen('series-screen');
      // This is the path back out of the novel reader, and the one the hardware
      // back button takes out of either reader.
      refreshSeriesProgress();
      return;
    }
    // Retired: online home is the only start screen. Kept for possible return.
    // if (prev === 'upload-screen') {
    //   navStack = ['upload-screen'];
    //   activeImageSession = null;
    //   window.readerOrigin = 'upload';
    //   window.showScreen('upload-screen');
    //   renderOfflineShelf();
    //   return;
    // }
    goHome();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // History levels (supersedes the one-entry sentinel of PLAN7 §2.11-A)
  //
  // Browser history mirrors DEPTH, not screens: library 0, a book's details
  // (and the module screens) 1, a reader 2. Each history entry carries its
  // depth ({ or: 'lvl', d }), so a popstate says which way the user went:
  // below the live screen's level is back, above it is forward. Back routes
  // through the same close paths as platform.js's hardware back; forward
  // reopens what was last shown at that level (`trail`), which is only ever
  // a book or a book's reader — anything else is inert.
  //
  // The app's one navigation signal is body[data-screen]. reconcile() runs on
  // every change and makes history match the live screen: going up pushes
  // entries (dropping any forward ones, as a link click would); going down
  // steps history back by the difference, keeping the forward entries.
  // Our own history.go() lands a tick later as a popstate we swallow; while
  // one is in flight nothing may push, because a push would shift the
  // pending traversal. The swallowed popstate re-runs reconcile() instead.
  // Every decision reads the LIVE screen, so a mismatch heals on the next
  // event instead of accumulating. No URL changes, no hash routing.
  //
  // On iOS Safari/PWA an edge-swipe is a back gesture like any other. Android
  // hardware back never reaches here — platform.js handles it natively — but
  // the screen change it causes is reconciled like any other.
  // ─────────────────────────────────────────────────────────────────────────

  const LEVELS = { 'home-screen': 0, 'upload-screen': 0, 'novel-screen': 2, 'reader-screen': 2 };
  let histDepth   = 0;   // depth of the history entry we are on
  let histPending = 0;   // our own history.go() calls whose popstate has not landed
  const trail     = [];  // trail[d]: what forward should reopen at depth d

  function liveScreen() { return (document.body && document.body.dataset.screen) || ''; }
  function levelOf(s) { return Object.prototype.hasOwnProperty.call(LEVELS, s) ? LEVELS[s] : 1; }

  // What a forward gesture could reopen for this screen: a catalogue book, or
  // a reader opened on one. Image sessions from a local file have no book.
  function describe(s) {
    if (!currentSeries) return null;
    if (s === 'series-screen') return { series: currentSeries, reader: false };
    if (s === 'novel-screen' || (s === 'reader-screen' && window.readerOrigin === 'series')) {
      return { series: currentSeries, reader: true };
    }
    return null;
  }

  function histGo(delta) {
    if (!delta) return;
    histPending++;
    try { history.go(delta); }
    catch (e) { histPending--; }
  }

  function reconcile() {
    const s = liveScreen();
    if (!s || s === 'loading-screen' || histPending) return;   // transitional / in flight
    const level = levelOf(s);
    const here = describe(s);
    trail[level] = here;
    // Reached a reader straight from the library (the Continue rail): its
    // book is the level in between, so back and forward pass through it.
    if (level === 2 && histDepth === 0) trail[1] = here ? { series: here.series, reader: false } : null;
    if (level > histDepth) {
      // Safari rate-limits pushState; a refused push only means one back
      // gesture leaves the app, which is the pre-history behaviour.
      try {
        for (let d = histDepth + 1; d <= level; d++) history.pushState({ or: 'lvl', d: d }, '');
        histDepth = level;
      } catch (e) { /* history unavailable — gestures fall back to the browser */ }
    } else if (level < histDepth) {
      const delta = level - histDepth;
      histDepth = level;
      histGo(delta);
    }
  }

  // Module screens close through their own close() so their teardown runs;
  // an absent optional module's row falls through to goBack() harmlessly
  // (§0.5) — the same guarded dispatch as platform.js's hardware-back table.
  function closeVia(name) {
    const M = window[name];
    if (M && typeof M.close === 'function') {
      try { M.close(); return; } catch (e) { console.warn('[Catalogue] ' + name + '.close failed', e); }
    }
    goBack();
  }

  // One back step out of the live screen, through its own close path.
  function routeBack(s) {
    // Readers leave through their OWN close paths (§2.2: final flush, key
    // handlers unwired), the same rows as platform.js's hardware back. The
    // close lands on the book's details page.
    if (s === 'novel-screen'
        && window.NovelReader && typeof window.NovelReader.close === 'function') {
      window.NovelReader.close({ navigate: true });
      return;
    }
    if (s === 'reader-screen') {
      // The click runs BOTH close listeners: our progress sync and
      // reader.js's teardown/navigation.
      const btn = document.getElementById('close-btn');
      if (btn) { btn.click(); return; }
    }
    if (s === 'import-screen')   { closeVia('Importer');    return; }
    if (s === 'goals-screen')    { closeVia('Goals');       return; }
    if (s === 'settings-screen') { closeVia('AppSettings'); return; }
    if (s === 'thoughts-screen') { closeVia('Thoughts');    return; }
    // series-screen — and any screen a future module registers.
    goBack();
  }

  // Forward to depth d: reopen what was last there. Nothing to reopen means
  // the gesture is undone, so history stays in step with the screen.
  function routeForward(from, d) {
    const t = trail[d];
    const series = t && findSeries(t.series.id);
    if (!series) { histDepth = from; histGo(from - d); return; }
    // resumeProgress re-reads the stored position, so the book reopens at the
    // exact place the back gesture closed it.
    if (t.reader) resumeProgress({ seriesId: series.id });
    else openSeries(series);
  }

  function wireHistorySentinel() {
    if (!window.history || typeof history.pushState !== 'function') return;
    try { history.replaceState({ or: 'lvl', d: 0 }, ''); } catch (e) { /* same tolerance as reconcile */ }

    const mo = new MutationObserver(reconcile);
    mo.observe(document.body, { attributes: true, attributeFilter: ['data-screen'] });

    window.addEventListener('popstate', function (e) {
      if (histPending) {        // our own history.go() landing
        histPending--;
        reconcile();
        return;
      }
      const st = e.state;
      const d = st && st.or === 'lvl' && typeof st.d === 'number' ? st.d : 0;
      const s = liveScreen();
      const from = histDepth;
      if (s === 'loading-screen') {
        // Cancel: a transitional screen — it resolves to a reader on its
        // own, and tearing it down mid-fetch from a gesture helps nobody.
        histGo(from - d);
        return;
      }
      histDepth = d;
      const level = levelOf(s);
      if (d < level) routeBack(s);
      else if (d > level) routeForward(level, d);
      // d === level: history already matches the screen.
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Wiring
  // ─────────────────────────────────────────────────────────────────────────

  function wireEvents() {
    const search = document.getElementById('home-search');
    if (search) {
      search.addEventListener('input', debounce(function () {
        searchQuery = search.value.trim().toLowerCase();
        gridCardLimit = GRID_CHUNK; // a new query is a new list, like a tab switch
        renderHome();
      }, 180));
    }

    const back = document.getElementById('series-back-btn');
    if (back) {
      back.setAttribute('aria-label', 'Back to library');
      back.addEventListener('click', function () { goBack(); });
    }

    const online = document.getElementById('go-online-btn');
    if (online) {
      online.addEventListener('click', async function () {
        homeId = 'home-screen';
        window.showScreen('home-screen');
        navStack = ['home-screen'];
        await refresh();
      });
    }

    // Retired: online home is the only start screen. Kept for possible return.
    // const offline = document.getElementById('go-offline-btn');
    // if (offline) offline.addEventListener('click', function () {
    //   if (!isNativeApp()) homeId = 'upload-screen';
    //   navStack = ['upload-screen'];
    //   window.showScreen('upload-screen');
    //   renderOfflineShelf();
    // });

    // Progress sampling for the image reader.
    window.addEventListener('scroll', function () { syncImageProgress(false); }, { passive: true });
    document.addEventListener('visibilitychange', function () { if (document.hidden) syncImageProgress(true); });
    window.addEventListener('pagehide', function () { syncImageProgress(true); });
    const closeBtn = document.getElementById('close-btn');
    if (closeBtn) closeBtn.addEventListener('click', function () {
      // No flush here: reader.js's exit routine runs one before it clears the
      // pages this would read. This listener only refreshes the chapter list,
      // after that handler has shown the series screen, so read-state and the
      // resume button reflect the session that just ended.
      setTimeout(refreshSeriesProgress, 0);
    });

    // #home-btn — the refresh half of the two-listener contract (PLAN7
    // §2.11-C). The flush used to live here, in a capture-phase listener on
    // document, because reader.js wired its teardown listener at PARSE time and
    // same-node listeners fire in registration order: a plain listener here
    // would have run after the teardown, with nothing left to flush. The
    // ordering is explicit now — reader.js flushes inside its exit routine,
    // before it clears anything — so this is an ordinary listener again.
    const homeBtn = document.getElementById('home-btn');
    if (homeBtn) {
      homeBtn.addEventListener('click', function () {
        // reader.js's own listener tears the session down and hands off to
        // goHome(); refresh the series screen's cached progress after that
        // hand-off has run (the #close-btn pattern above).
        setTimeout(refreshSeriesProgress, 0);
      });
    }

    // Live home-layout changes (§2.12): re-place the five registry sections
    // and re-render when home.sections is written (settings' editor) or the
    // pref blob reloads wholesale (key null — mirror restore, storage event).
    // renderHome runs applySectionOrder itself, so one call covers both.
    window.addEventListener('or:prefs', function (ev) {
      if (!domReady) return;
      const d = ev && ev.detail;
      const key = d ? d.key : undefined;
      if (key !== null && key !== 'home.sections') return;
      renderHome();
    });

    // The chapter-title spoiler toggle can flip while a series page is up
    // (the novel reader's sheet writes it too), so the list re-renders.
    window.addEventListener('or:prefs', function (ev) {
      if (!domReady) return;
      const d = ev && ev.detail;
      const key = d ? d.key : undefined;
      if (key !== null && key !== 'app.hideChapterTitles') return;
      if (currentSeries) renderChapterList();
    });

    // Connectivity. On the WEB, losing the network while browsing drops to the
    // CBZ reader — the only thing guaranteed to work without a connection. On
    // native that logic inverts: the catalogue is a bundled local file that
    // always works, so the user keeps browsing and only the badge changes.
    window.addEventListener('offline', function () {
      const screen = document.body.dataset.screen;
      // Retired: online home is the only start screen, so losing the network
      // only changes the badge. Kept for possible return.
      // if (!isNativeApp() && (screen === 'home-screen' || screen === 'series-screen')) {
      //   homeId = 'upload-screen';
      //   navStack = ['upload-screen'];
      //   window.showScreen('upload-screen');
      //   renderOfflineShelf();
      //   const b = document.getElementById('offline-reader-badge');
      //   if (b) b.classList.add('visible');
      // }
      const badge = document.getElementById('offline-badge');
      if (badge) badge.classList.add('visible');
    });

    window.addEventListener('online', function () {
      const badge = document.getElementById('offline-badge');
      if (badge) badge.classList.remove('visible');
      const rb = document.getElementById('offline-reader-badge');
      if (rb) rb.classList.remove('visible');
      // Stay on whatever screen the reader is on; just refresh the data so
      // the online library is current if they switch to it.
      refresh();
    });

    // Imported series land in the store asynchronously; refresh when told.
    window.addEventListener('or:library-changed', function () { refresh(); });
  }

  function wireServiceWorkerBadge() {
    // Native builds run without a service worker (reader.js gates its own
    // registration on Platform.isNative), so the version stamp comes from the
    // app binary instead of the SW cache name.
    const P = platform();
    if (P && P.isNative && typeof P.appVersion === 'function') {
      P.appVersion().then(function (v) {
        const stamp = document.getElementById('home-version');
        if (stamp && v) stamp.textContent = 'v' + String(v);
      }).catch(function () { /* no version info — the badge just stays blank */ });
      return;
    }
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.ready.then(function (reg) {
      const sw = reg.active;
      if (!sw) return;
      navigator.serviceWorker.addEventListener('message', function handler(e) {
        if (e.data && e.data.type === 'VERSION') {
          const stamp = document.getElementById('home-version');
          if (stamp) stamp.textContent = String(e.data.version || '').replace('cbz-reader-', '');
          navigator.serviceWorker.removeEventListener('message', handler);
        }
      });
      sw.postMessage('GET_VERSION');
    }).catch(function () { /* no SW in this context — the badge just stays blank */ });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Boot
  // ─────────────────────────────────────────────────────────────────────────

  async function refresh() {
    ensureDom();
    await Promise.all([loadCatalog(), loadUserSeries()]);
    mergeSeries();
    await loadProgress();
    renderHome();
    renderOfflineShelf();
    // Keep an open series detail screen in sync with the reloaded data.
    if (currentSeries) {
      const fresh = findSeries(currentSeries.id);
      if (fresh) await openSeries(fresh, { show: false });
    }
  }

  async function initMode() {
    ensureDom();
    // navigator.onLine is not a boot gate on native: the WebView can report
    // false at cold start, and the "online" branch's catalogue is a bundled
    // local file that loads with the radios off. Native always boots to home;
    // real connectivity loss shows as badge state, never as a screen swap.
    // Retired: online home is the only start screen; web boots like native.
    // The old web branch is kept below for possible return.
    window.showScreen('home-screen');
    navStack = ['home-screen'];
    await refresh();
    /* if (isNativeApp()) {
      window.showScreen('home-screen');
      navStack = ['home-screen'];
      await refresh();
    } else {
      // The web build always lands on the offline reader, online or not. The
      // online library is one tap away ("Switch to Online Library"). The
      // catalogue still loads in the background so that switch is instant.
      homeId = 'upload-screen';
      navStack = ['upload-screen'];
      window.showScreen('upload-screen');
      if (!navigator.onLine) {
        const b = document.getElementById('offline-reader-badge');
        if (b) b.classList.add('visible');
        const badge = document.getElementById('offline-badge');
        if (badge) badge.classList.add('visible');
      }
      await refresh();
    } */
    if (!isNativeApp() && !navigator.onLine) {
      const badge = document.getElementById('offline-badge');
      if (badge) badge.classList.add('visible');
    }
  }

  async function boot() {
    if (booted) return;
    booted = true;
    if (typeof window.readerOrigin === 'undefined') window.readerOrigin = 'upload';
    // Native init restores mirror-evicted prefs before anything renders, so
    // the first post-eviction launch paints with the user's real settings. On
    // the web ready is a pre-resolved promise — one microtask, no delay.
    await (window.Platform ? Platform.ready : Promise.resolve());
    ensureDom();
    wireEvents();
    wireHistorySentinel();
    wireServiceWorkerBadge();
    await initMode();
    // Cache-prune trigger 1: once per boot, off the critical path — the first
    // render owns the frame budget, housekeeping waits for idle.
    deferToIdle(function () { runCachePrune(); });
  }

  window.Catalogue = {
    boot: boot,
    flushImageProgress: flushImageProgress,
    openSeries: openSeries,
    openChapter: openChapter,
    goBack: goBack,
    goHome: goHome,
    refresh: refresh,
    // The offline screen hands picked EPUB/TXT files here (reader.js).
    openBookFiles: openBookFiles,
    // Read-only accessors other modules occasionally need (novel reader wants
    // the neighbouring chapters; importer wants to jump to what it just added).
    getSeries: findSeries,
    listSeries: function () { return allSeries.slice(); },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
