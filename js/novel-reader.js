// Offline Reader — light-novel / web-novel text reader.  See docs/ARCHITECTURE.md §4.
//
// Owns:  window.NovelReader, #novel-screen, css/novel.css
//
// ─────────────────────────────────────────────────────────────────────────────
// Why this file is shaped the way it is
// ─────────────────────────────────────────────────────────────────────────────
//
// 1. ANCHORS, NOT SCROLL OFFSETS.
//    Three reading modes, nine typography knobs and an arbitrary viewport all
//    change where a given sentence lands. A pixel offset survives none of them.
//    So the single source of truth for "where the reader is" is
//
//        { chapterId, blockIdx, charInBlock }
//
//    — a semantic cursor into the content model. Every layout-changing event
//    (mode switch, font change, resize, chapter load) follows the same three
//    steps: capture the anchor, mutate the layout, re-derive a position from
//    the anchor. There is exactly one capture function and one restore
//    function; each dispatches on mode. Adding a fourth mode means teaching
//    those two functions about it and nothing else.
//
//    Character precision comes from Range.getClientRects(): a Range around one
//    character reports exactly which column or scroll offset that character
//    landed in. Binary search over a block's characters turns "which character
//    is at the top of the page" into ~10 rect reads.
//
// 2. PAGINATION IS THE BROWSER'S JOB.
//    Paged mode is CSS multi-column with column-width == viewport width and a
//    definite height, which makes the browser lay the chapter out into N
//    columns that overflow horizontally; we clip with overflow:hidden and
//    translate the track. We never split blocks ourselves — hand-splitting
//    prose is how readers end up with orphaned punctuation and broken hyphens.
//
// 3. TEXTCONTENT ONLY.
//    Blocks are third-party data (§1.3, §7.1). Every content string reaches the
//    DOM through textContent or a text node. There is not one innerHTML
//    assignment in this file, and the only markup we build is our own chrome.
//
// 4. THE STYLESHEET IS THE DOM CONTRACT.
//    css/novel.css defines the class names, the theme tokens and the custom
//    properties. This file writes attributes and custom properties on the root;
//    it does not write colours, sizes or spacing. Settings changes are one
//    style write, not a re-render.

(function () {
  'use strict';

  // ─────────────────────────────────────────────────────────────────────────
  // Constants
  // ─────────────────────────────────────────────────────────────────────────

  const SCREEN_ID = 'novel-screen';

  const MODES  = ['paged', 'chapter', 'infinite'];
  const FONTS  = ['serif', 'sans', 'mono', 'literata', 'atkinson', 'dyslexic'];
  const WIDTHS = ['narrow', 'normal', 'wide', 'full'];
  const THEMES = ['dark', 'dim', 'black', 'light', 'cream', 'sepia', 'tan', 'nord', 'forest',
                  'cream-dark', 'sepia-dark', 'tan-dark', 'nord-light', 'forest-light', 'custom'];
  const PARAS  = ['tight', 'normal', 'loose'];
  const ALIGNS = ['left', 'justify'];
  const COLS   = [1, 2];

  // Which typefaces need a file fetched before the layout they produce is
  // final. Selecting one has to wait for document.fonts before re-settling, or
  // the anchor is restored against fallback metrics and then the real face
  // arrives and moves it. Keyed by data-font value → CSS family name.
  const WEBFONTS = {
    literata: 'Literata',
    atkinson: 'Atkinson Hyperlegible',
    dyslexic: 'OpenDyslexic',
  };

  // Swatches for the theme grid: [value, label, background, text]. The colours
  // are duplicated from css/novel.css on purpose — a swatch is a *preview*, and
  // reading the real tokens back would mean mounting ten hidden elements to
  // resolve ten sets of custom properties.
  //
  // The fifth field is the side of the Light / Dark switch the theme lives on;
  // the grid shows one side at a time.
  const THEME_SWATCHES = [
    ['dark',         'Dark',         '#0a0a0a', '#e9e9ec', 'dark'],
    ['dim',          'Dim',          '#1a1b1e', '#dcdce1', 'dark'],
    ['black',        'Black',        '#000000', '#d6d6da', 'dark'],
    ['cream-dark',   'Dark Cream',   '#221f19', '#ebe3d0', 'dark'],
    ['sepia-dark',   'Dark Sepia',   '#2b2219', '#e6d5b8', 'dark'],
    ['tan-dark',     'Dark Tan',     '#32271a', '#e5d2ae', 'dark'],
    ['nord',         'Nord',         '#2e3440', '#e0e4ec', 'dark'],
    ['forest',       'Forest',       '#1a2420', '#dbe4de', 'dark'],
    ['light',        'Light',        '#fbfaf8', '#1c1c1f', 'light'],
    ['cream',        'Cream',        '#faf3e3', '#33302a', 'light'],
    ['sepia',        'Sepia',        '#f4ecd8', '#43341f', 'light'],
    ['tan',          'Tan',          '#e3d2b0', '#3a2c17', 'light'],
    ['nord-light',   'Nord Light',   '#eceff4', '#2e3440', 'light'],
    ['forest-light', 'Forest Light', '#eaf1ec', '#1d2a23', 'light'],
  ];

  // Each theme's partner on the other side of the switch. Dim and Black are
  // darker takes on Dark, so they all come up as Light.
  const THEME_PAIR = {
    dark: 'light', dim: 'light', black: 'light', light: 'dark',
    cream: 'cream-dark', 'cream-dark': 'cream',
    sepia: 'sepia-dark', 'sepia-dark': 'sepia',
    tan: 'tan-dark', 'tan-dark': 'tan',
    nord: 'nord-light', 'nord-light': 'nord',
    forest: 'forest-light', 'forest-light': 'forest',
  };

  const CUSTOM_DEFAULT = { bg: '#f4ecd8', fg: '#43341f' };

  // Defaults mirror the initial values in css/novel.css so the first paint and
  // the settings sheet agree before anything is persisted.
  const DEFAULTS = {
    mode:       'paged',
    fontFamily: 'serif',
    fontSize:   19,
    lineHeight: 1.65,
    width:      'normal',
    align:      'left',
    theme:      'cream',
    paraSpacing:'normal',
    indent:     false,
    letterSpacing: 0,
    wordSpacing:   0,
    customBg:   CUSTOM_DEFAULT.bg,
    customFg:   CUSTOM_DEFAULT.fg,
    columns:    1,
    colGap:     40,
    brightness: 100,
  };

  const PREF_KEY = {
    mode: 'novel.mode', fontFamily: 'novel.fontFamily', fontSize: 'novel.fontSize',
    lineHeight: 'novel.lineHeight', width: 'novel.width', align: 'novel.align',
    theme: 'novel.theme', paraSpacing: 'novel.paraSpacing', indent: 'novel.indent',
    letterSpacing: 'novel.letterSpacing', wordSpacing: 'novel.wordSpacing',
    customBg: 'novel.customBg', customFg: 'novel.customFg',
    columns: 'novel.columns', colGap: 'novel.colGap', brightness: 'novel.brightness',
  };

  // ── Reader-mode presets (PLAN7 §2.6) ──────────────────────────────────────
  // One-tap bundles over the EXISTING novel.* keys — no new settings system.
  // The preset LIST is the one new pref (novel.presets, global: the shelf of
  // saved setups is app-wide); APPLYING a preset writes ordinary per-series
  // prefs through the same storeSet path as every other sheet control.
  const PRESETS_KEY     = 'novel.presets';
  const HIDE_TITLES_KEY = 'app.hideChapterTitles';
  const MAX_PRESETS     = 6;      // saved presets; the 7th save refuses, never evicts
  const PRESET_NAME_MAX = 40;

  // Built-ins. Every value sits inside the ranges above/below and is
  // re-validated at apply time anyway (the same validators readPrefs uses), so
  // an edit here can never smuggle an out-of-range value past the knobs.
  // Custom theme colours are deliberately absent: customBg/customFg are only
  // ever part of a preset the reader saved themselves.
  const BUILTIN_PRESETS = [
    { name: 'Classic paperback', prefs: { mode: 'paged',    fontFamily: 'literata', fontSize: 19, lineHeight: 1.6,  width: 'normal', align: 'justify', paraSpacing: 'tight',  indent: true,  letterSpacing: 0,    wordSpacing: 0,    theme: 'cream'  } },
    { name: 'Night scroll',      prefs: { mode: 'infinite', fontFamily: 'sans',     fontSize: 18, lineHeight: 1.75, width: 'narrow', align: 'left',    paraSpacing: 'normal', indent: false, letterSpacing: 0,    wordSpacing: 0,    theme: 'black'  } },
    { name: 'Dyslexia-friendly', prefs: { mode: 'chapter',  fontFamily: 'dyslexic', fontSize: 20, lineHeight: 1.9,  width: 'narrow', align: 'left',    paraSpacing: 'loose',  indent: false, letterSpacing: 0.06, wordSpacing: 0.24, theme: 'cream'  } },
    { name: 'Dense terminal',    prefs: { mode: 'chapter',  fontFamily: 'mono',     fontSize: 15, lineHeight: 1.5,  width: 'wide',   align: 'left',    paraSpacing: 'tight',  indent: false, letterSpacing: 0,    wordSpacing: 0,    theme: 'forest' } },
    { name: 'Large print',       prefs: { mode: 'paged',    fontFamily: 'atkinson', fontSize: 26, lineHeight: 1.8,  width: 'normal', align: 'left',    paraSpacing: 'normal', indent: false, letterSpacing: 0.02, wordSpacing: 0.08, theme: 'light'  } },
  ];

  const FONT_MIN = 14, FONT_MAX = 32, FONT_STEP = 1;
  const LH_MIN = 1.3,  LH_MAX = 2.2,  LH_STEP = 0.05;
  // Letter and word spacing are in em, so they hold their proportion when the
  // text size changes. The ceilings are where prose stops reading as prose.
  const LS_MIN = 0, LS_MAX = 0.24, LS_STEP = 0.01;
  const WS_MIN = 0, WS_MAX = 0.8,  WS_STEP = 0.04;
  // Brightness is a black veil over the reader, not the screen backlight,
  // which a web page cannot reach. The floor keeps the text findable.
  const BR_MIN = 30, BR_MAX = 100, BR_STEP = 10;
  // The gutter between two paged columns. The floor keeps the columns from
  // reading as one line; the ceiling is where they stop reading as a spread.
  const GAP_MIN = 16, GAP_MAX = 160, GAP_STEP = 8;

  const WPM = 230;                 // "N min left" — deliberately slower than the
                                   // catalogue's 250, because that number is a
                                   // promise to the reader, not a boast.
  const COL_GAP = 40;              // px between paginated columns. Non-zero so a
                                   // clipped column cannot bleed a pixel of the
                                   // next page's ink into this one.
  const WINDOW_RADIUS = 2;         // infinite mode keeps 2 chapters either side
  const MAX_STACK     = 12;        // …and at most this many sections in the DOM
  const MAX_LOADED_DEFAULT = 10;   // state.loaded LRU cap when Platform.tuning()
                                   // is unavailable — the mid-class row of the
                                   // memory budget, i.e. today's web behavior
  const PROGRESS_MS   = 1000;      // §4: progress writes ≥1 s apart
  const SWIPE_SLOP    = 10;        // px before a touch counts as a drag
  const RUBBER        = 0.34;      // end-of-book drag resistance
  const TURN_MS       = 220;       // upper bound on the flip animation

  // ── Immersive chrome on a desktop (docs/desktop/PLAN.md D06) ──────────────
  // Hiding the chrome is a tap gesture, and a tap is something a phone reader
  // makes every few pages anyway. A mouse makes none: the pointer sits still
  // for a whole chapter, so on a computer the header, the footer and the voice
  // transport stay lit over prose nobody asked them to cover. So on a desktop
  // the chrome puts itself away once the pointer has been still, and comes back
  // when the pointer goes looking for it at the top or the bottom of the
  // window. On a phone or tablet the chrome also puts itself away, after a
  // slightly longer pause (a thumb is slower than a mouse to reach a button),
  // and only a tap brings it back. Every manual toggle — the middle zone, a
  // click on the prose, `h` — keeps working exactly as it did.
  const IMMERSIVE_IDLE_MS   = 2600; // pointer still this long → chrome away
  const TOUCH_IDLE_MS       = 4000; // the same, on a touch device
  const IMMERSIVE_TOP_PX    = 96;   // reveal band below the top edge
  const IMMERSIVE_BOTTOM_PX = 168;  // …and above the bottom: footer + voice bar

  const BLOCK_TAGS = { p: 'p', h2: 'h2', h3: 'h3', h4: 'h4', pre: 'pre', ul: 'ul', ol: 'ol' };

  // ─────────────────────────────────────────────────────────────────────────
  // Small helpers
  // ─────────────────────────────────────────────────────────────────────────

  function el(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text != null) n.textContent = String(text);
    return n;
  }

  function clamp(n, lo, hi) { return n < lo ? lo : (n > hi ? hi : n); }

  function num(v, fallback) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function oneOf(v, list, fallback) { return list.indexOf(v) === -1 ? fallback : v; }

  // Custom-theme colours end up in a CSS custom property, so they are validated
  // to a literal #rrggbb rather than trusted. Anything else — including the
  // shorthand and named colours — is rejected in favour of the default.
  function hexColor(v, fallback) {
    return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : fallback;
  }

  // Perceived lightness of a #rrggbb colour, 0–1. Used only to decide which of
  // two accent colours reads against a custom background.
  function luminance(hex) {
    const n = parseInt(hex.slice(1), 16);
    const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(function (v) {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }

  function fmtNum(n) {
    if (n == null || !Number.isFinite(Number(n))) return '';
    const x = Number(n);
    return Number.isInteger(x) ? String(x) : String(x);
  }

  // The spoiler toggle: `app.hideChapterTitles` is global (Settings, and the
  // reading sheet's "Chapter titles" row). On, a chapter is only its number
  // everywhere the reader names it — header, dividers, the heading above the
  // prose, the lock-screen line the voice module asks for.
  function titlesHidden() {
    return !!appGet(HIDE_TITLES_KEY, false);
  }

  /**
   * "Chapter 1: Nightmare Begins" under a "Ch. 1" label reads twice. Drop the
   * leading "Chapter N" only when N is this chapter's own number and it stands
   * alone or is followed by a separator, so "Chapter 1 of My Life" or "A
   * Chapter of Fate" are left as written.
   */
  const CH_PREFIX_RE = /^\s*chapter\s+(\d+(?:\.\d+)?)\s*(?:$|[:.\-\u2013\u2014|]\s*)/i;
  function cleanChapterTitle(title, num) {
    const m = CH_PREFIX_RE.exec(title);
    if (!m || num == null || Number(m[1]) !== Number(num)) return title;
    return title.slice(m[0].length).trim();
  }

  function chapterLabel(ch) {
    if (!ch) return 'Chapter';
    const n = ch.num != null ? 'Ch. ' + fmtNum(ch.num) : '';
    if (titlesHidden()) {
      if (n) return n;
      const i = chapterIndexOf(ch.id);
      return i >= 0 ? 'Chapter ' + (i + 1) : 'Chapter';
    }
    const t = ch.title ? cleanChapterTitle(String(ch.title), ch.num) : '';
    if (n && t) return n + ' · ' + t;
    return n || t || 'Chapter';
  }

  // Only http(s)/data:image/blob/relative may reach an <img src>. Mirrors the
  // same guard in catalogue.js: blocks may arrive from a cached ChapterFile that
  // predates that normalization, so the reader re-checks rather than trusting.
  //
  // Capacitor's local-file origins are the one addition: iOS serves extracted
  // illustrations from capacitor://localhost, Android re-serves them under
  // https://localhost with a /_capacitor_file_/ path. Both are pinned as EXACT
  // prefixes — origin plus path start, never a substring — so a lookalike
  // (capacitor://localhost.evil, some capacitor-evil scheme) still falls
  // through to the drop rule below.
  function safeImageUrl(url) {
    if (!url || typeof url !== 'string') return '';
    const u = url.trim();
    if (/^capacitor:\/\/localhost\//i.test(u)) return u;
    if (/^https:\/\/localhost\/_capacitor_file_\//i.test(u)) return u;
    if (/^https?:/i.test(u)) return u;
    if (/^data:image\//i.test(u)) return u;
    if (/^blob:/i.test(u)) return u;
    if (/^[a-z][a-z0-9+.\-]*:/i.test(u)) return '';   // some other scheme — drop it
    return u;                                          // relative path
  }

  function prefersReducedMotion() {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
    catch (e) { return false; }
  }

  // Store may be absent in a stripped build or a test page; never throw for it.
  function storeGet(key, fallback) {
    try {
      if (!window.Store) return fallback;
      return window.Store.prefs.getFor(state.series && state.series.id, key, fallback);
    } catch (e) { return fallback; }
  }
  function storeSet(key, value) {
    try {
      if (!window.Store) return;
      if (state.series && state.series.id) window.Store.prefs.setFor(state.series.id, key, value);
      else window.Store.prefs.set(key, value);
    } catch (e) { /* prefs are not worth throwing over */ }
  }

  // Global (never per-series) read/write, for the app-wide theme keys. The
  // reader's own settings are per-series by design; `app.theme` is the one
  // thing it can push out to the whole shell, so it needs a door past
  // storeGet/storeSet's series scoping.
  function appGet(key, fallback) {
    try {
      if (!window.Store) return fallback;
      return window.Store.prefs.get(key, fallback);
    } catch (e) { return fallback; }
  }
  function appSet(key, value) {
    try {
      if (window.Store) window.Store.prefs.set(key, value);
    } catch (e) { /* prefs are not worth throwing over */ }
  }

  // The reader's baseline look is whatever the shell is wearing (§2.9): a
  // reader who picked "sepia" at first run opens their first book in sepia
  // rather than the old hardcoded dark. This is only the DEFAULT — a series
  // with its own stored theme still wins, which is what keeps per-book looks
  // working. `custom` carries its colours across too, or inheriting it would
  // hand the reader someone else's two colours.
  function inheritedTheme() {
    const t = appGet('app.theme', DEFAULTS.theme);
    return THEMES.indexOf(t) !== -1 ? t : DEFAULTS.theme;
  }

  // Where a theme pick lands. 'app' (the default) re-themes the whole shell as
  // well as this book, which is what most readers mean when they change the
  // look. 'series' keeps the pick to the book in hand — the spooky-novel case:
  // read one thing dark without dragging the rest of the app there.
  //
  // Global, not per-series: it describes how the picker behaves, not how this
  // book looks. Otherwise "only this book" would itself be a per-book setting,
  // which is the kind of recursion nobody asked for.
  const THEME_SCOPES = ['app', 'series'];
  const THEME_SCOPE_KEY = 'novel.themeScope';

  function themeScope() {
    const v = appGet(THEME_SCOPE_KEY, 'app');
    return THEME_SCOPES.indexOf(v) !== -1 ? v : 'app';
  }

  /**
   * Apply a theme pick at the scope the reader chose.
   *
   * The per-series write happens either way, so the book always shows what was
   * just tapped; 'app' additionally pushes to `app.theme`, which settings.js
   * picks up through its Store.prefs.on gate and repaints the shell.
   */
  /** 'light' or 'dark': the side of the switch this theme sits on. */
  function themeSide(p) {
    if (p.theme === 'custom') return luminance(p.customBg) < 0.4 ? 'dark' : 'light';
    const sw = THEME_SWATCHES.find(function (t) { return t[0] === p.theme; });
    return sw ? sw[4] : 'dark';
  }

  // "System" on the Light / Dark switch. Global (`app.themeFollow`, shared
  // with Settings): the picked theme is kept and the OS's side picks it or its
  // partner at paint time. Custom has no partner and is left alone.
  const FOLLOW_KEY = 'app.themeFollow';
  const DARK_QUERY = '(prefers-color-scheme: dark)';

  function followsSystem() { return appGet(FOLLOW_KEY, false) === true; }

  function systemSide() {
    try { return window.matchMedia && window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'; }
    catch (e) { return 'dark'; }
  }

  /** The theme actually painted: the pick, or its partner when following. */
  function effectiveTheme(p) {
    if (!followsSystem() || p.theme === 'custom' || !THEME_PAIR[p.theme]) return p.theme;
    return themeSide(p) === systemSide() ? p.theme : THEME_PAIR[p.theme];
  }

  /** Light / Dark: stop following, and flip what is on screen if needed. */
  function setThemeSide(side) {
    const shown = { theme: effectiveTheme(state.prefs), customBg: state.prefs.customBg };
    const next = themeSide(shown) === side ? shown.theme : (THEME_PAIR[shown.theme] || side);
    appSet(FOLLOW_KEY, false);
    setThemeChoice(next);
    applyPrefs();
    syncSheet();
  }

  function setFollowSystem() {
    appSet(FOLLOW_KEY, true);
    applyPrefs();
    syncSheet();
  }

  // The OS flipping sides re-resolves a following theme while a book is open.
  try {
    const mq = window.matchMedia && window.matchMedia(DARK_QUERY);
    const onSystem = function () {
      if (!state.open || !followsSystem()) return;
      applyPrefs();
      syncSheet();
    };
    if (mq && mq.addEventListener) mq.addEventListener('change', onSystem);
    else if (mq && mq.addListener) mq.addListener(onSystem);
  } catch (e) { /* no matchMedia: System simply never flips */ }

  function setThemeChoice(value) {
    setPref('theme', value, false);
    if (themeScope() === 'app') appSet('app.theme', value);
  }

  /** The custom colours follow the same scope as the theme they belong to. */
  function setCustomColour(key, value) {
    setPref(key, value, false);
    if (themeScope() !== 'app') return;
    appSet(key === 'customBg' ? 'app.customBg' : 'app.customFg', value);
    // A custom colour is meaningless to the shell unless it is also wearing
    // the custom theme, so carry that across rather than writing a colour the
    // shell will ignore.
    if (state.prefs.theme === 'custom') appSet('app.theme', 'custom');
  }

  // The canonical text of a block. Used for both character offsets and word
  // counts, and it must equal the element's DOM textContent character-for-
  // character or anchors drift — see the render functions below.
  function blockText(b) {
    if (!b || typeof b !== 'object') return '';
    if (b.t === 'hr') return '';
    if (b.t === 'img') return typeof b.alt === 'string' ? b.alt : '';
    if (Array.isArray(b.items)) return b.items.join('');
    return b.c != null ? String(b.c) : '';
  }

  function countWords(s) {
    const m = String(s || '').trim();
    return m ? m.split(/\s+/).length : 0;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // State
  // ─────────────────────────────────────────────────────────────────────────

  const state = {
    open: false,
    series: null,
    chapters: [],          // series.chapters, ascending
    chIndex: 0,            // index of the chapter the reader is *in*
    mode: DEFAULTS.mode,
    prefs: Object.assign({}, DEFAULTS),

    stack: [],             // rendered sections, reading order. 1 entry outside infinite.
    loaded: new Map(),     // chapterId → { chapter, blocks, wordCount }
    pending: new Map(),    // chapterId → Promise, de-dupes concurrent resolves

    anchor: { chapterId: null, blockIdx: 0, charInBlock: 0 },
    page: 0,
    pageCount: 1,
    colW: 0,
    pct: 0,

    appending: false,
    suppressSyncUntil: 0,
    suppressSyncTop: 0,
  };

  const dom = {};          // built once in ensureDom()
  const disposers = [];    // everything close() has to undo
  let built = false;
  let wired = false;
  let sheetOpen = false;
  let dividerIO = null;
  let tailIO = null;
  let resizeObs = null;
  let scrollRaf = 0;
  let stagePadCache = -1;
  let turnTimer = 0;
  let toastTimer = 0;
  let progressTimer = 0;
  let progressDirty = false;
  let lastProgressAt = 0;
  let suppressClickUntil = 0;
  let lastFocus = null;
  let fontToken = 0;              // guards out-of-order webfont settle passes
  let maxLoaded = MAX_LOADED_DEFAULT; // state.loaded cap — re-read once per open()
  let layoutCount = 0;            // diagnostics: how many layout() passes have run
  let immersive = false;          // auto-hide on — re-read once per open()
  let immersiveIdleMs = IMMERSIVE_IDLE_MS; // desktop or touch pause, per open()
  let immersiveTimer = 0;
  let immersiveAtEdge = false;    // pointer is in a reveal band right now
  let immersiveRaf = 0;
  let immersiveY = 0;
  let liftRaf = 0;               // chapter-end lift animation frame
  let liftProg = -1;              // how far the chrome is shown, 0..1 (-1 = not driven yet)

  function on(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    disposers.push(function () { target.removeEventListener(type, fn, opts); });
  }

  // The voice module can arrive or leave after the header was built (Settings
  // switch), so the Listen button is reconciled with window.NovelVoice on open.
  function syncListen() {
    if (!dom.header) return;
    if (window.NovelVoice && !dom.listenBtn) {
      const btn = iconBtn('Listen', 'listen');
      btn.setAttribute('aria-pressed', 'false');
      btn.addEventListener('click', function () {
        if (window.NovelVoice && typeof window.NovelVoice.toggle === 'function') window.NovelVoice.toggle();
      });
      dom.header.insertBefore(btn, dom.fsBtn || dom.settingsBtn);
      dom.listenBtn = btn;
    } else if (!window.NovelVoice && dom.listenBtn) {
      dom.listenBtn.remove();
      dom.listenBtn = null;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // DOM construction — every class name here comes from css/novel.css
  // ─────────────────────────────────────────────────────────────────────────

  function ensureDom() {
    if (built) return;
    built = true;

    const root = el('div');
    root.id = SCREEN_ID;
    root.tabIndex = -1;
    // Deliberately NOT role="application": that switches assistive tech out of
    // browse mode, which is the one mode in which a screen-reader user can
    // actually read a novel.
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Novel reader');

    // ── Viewport / stage / measure / doc ──────────────────────────────────
    const viewport = el('div', 'nv-viewport');
    const stage    = el('div', 'nv-stage');
    const measure  = el('div', 'nv-measure');
    const doc      = el('div', 'nv-doc');
    doc.setAttribute('role', 'document');
    measure.appendChild(doc);
    stage.appendChild(measure);
    viewport.appendChild(stage);
    // Room for the chrome under the last chapter, only while the chrome is up.
    // A sibling of the stage, not part of it, so paged mode and the progress
    // maths (which read the stage's own padding) never see it. See liftChrome().
    const lift = el('div', 'nv-lift');
    lift.setAttribute('aria-hidden', 'true');
    viewport.appendChild(lift);
    root.appendChild(viewport);

    // ── Tap zones (paged mode only; CSS hides them elsewhere) ─────────────
    const zones = el('div', 'nv-zones');
    const zPrev = el('button', 'nv-zone nv-zone-prev');
    const zMid  = el('button', 'nv-zone nv-zone-mid');
    const zNext = el('button', 'nv-zone nv-zone-next');
    zPrev.type = zMid.type = zNext.type = 'button';
    zPrev.setAttribute('aria-label', 'Previous page');
    zMid.setAttribute('aria-label', 'Show or hide reader controls');
    zNext.setAttribute('aria-label', 'Next page');
    zones.append(zPrev, zMid, zNext);
    // A mouse click must not focus a zone: a focused zone draws its focus
    // ring over a third of the page as soon as any key is pressed (Chrome
    // flips :focus-visible on for a mouse-focused element once the keyboard
    // is used). Tab still reaches the zones, ring and all. Click still fires.
    zones.addEventListener('mousedown', function (e) { e.preventDefault(); });
    root.appendChild(zones);

    // ── Header ────────────────────────────────────────────────────────────
    const header = el('header', 'nv-header');
    const back = iconBtn('Close reader', 'back');
    // Home is one tap from anywhere in the book (PLAN7 §2.11-C). Same .nv-btn
    // chrome; the ::after pad in novel.css lifts the hit area to 44px.
    const homeBtn = iconBtn('Home', 'home');
    homeBtn.classList.add('nv-home');
    const titles = el('div', 'nv-titles');
    const title = el('span', 'nv-title');
    const subtitle = el('span', 'nv-subtitle');
    titles.append(title, subtitle);
    const settingsBtn = iconBtn('Reading settings', 'aa');
    settingsBtn.setAttribute('aria-expanded', 'false');
    // Listen (§2.14) — rendered only when the voice module is loaded, same
    // guarded pattern as the Thoughts CTA. With novel-voice.js deleted this
    // button simply does not exist.
    let listenBtn = null;
    if (window.NovelVoice) {
      listenBtn = iconBtn('Listen', 'listen');
      listenBtn.setAttribute('aria-pressed', 'false');
    }
    // Full screen (web only): hides the browser's own tabs and address bar.
    // Not rendered where the Fullscreen API is missing (iPhone, native).
    let fsBtn = null;
    if (fullscreenApi()) {
      fsBtn = iconBtn('Full screen', 'expand');
      fsBtn.setAttribute('aria-pressed', 'false');
      fsBtn.addEventListener('click', function () { fullscreenApi().toggle(); });
    }
    header.append(back, homeBtn, titles);
    if (listenBtn) header.appendChild(listenBtn);
    if (fsBtn) header.appendChild(fsBtn);
    header.appendChild(settingsBtn);
    root.appendChild(header);

    // ── Footer ────────────────────────────────────────────────────────────
    const footer = el('footer', 'nv-footer');
    const prevCh = iconBtn('Previous chapter', 'prev');
    const nextCh = iconBtn('Next chapter', 'next');
    // A real button: it opens the chapter picker (§ chapter picker below).
    const status = el('button', 'nv-status');
    status.type = 'button';
    status.setAttribute('aria-label', 'Choose a chapter');
    status.setAttribute('aria-haspopup', 'dialog');
    status.setAttribute('aria-expanded', 'false');
    const statusLine = el('div', 'nv-status-line');
    statusLine.setAttribute('aria-live', 'polite');
    const bar = el('div', 'nv-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', 'Progress through this chapter');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.appendChild(el('i'));
    status.append(statusLine, bar);
    // Auto-scroll toggle (ported from the image reader): appended at the right
    // end so the status element in the middle is left alone.
    const asToggle = iconBtn('Auto-scroll', 'autoscroll');
    asToggle.classList.add('nv-as-toggle');
    asToggle.setAttribute('aria-pressed', 'false');
    asToggle.querySelector('svg').setAttribute('stroke-width', '2');
    footer.append(prevCh, status, nextCh, asToggle);
    root.appendChild(footer);

    // ── Chapter picker (same shape as the image reader's chapter sheet) ───
    const picker = el('div', 'nv-cs');
    picker.hidden = true;
    picker.inert = true;
    const pickerModal = el('div', 'nv-cs-modal');
    pickerModal.setAttribute('role', 'dialog');
    pickerModal.setAttribute('aria-modal', 'true');
    const pickerHead = el('div', 'nv-cs-header');
    const pickerTitle = el('h3', null, 'Chapters');
    pickerTitle.id = 'nv-cs-title';
    pickerModal.setAttribute('aria-labelledby', 'nv-cs-title');
    const pickerClose = iconBtn('Close chapter list', 'close');
    pickerClose.classList.add('nv-cs-close');
    // Same app-wide spoiler guard as the Aa sheet's "Hide chapter titles".
    const pickerTitles = el('button', 'nv-cs-titles', 'Titles');
    pickerTitles.type = 'button';
    pickerTitles.setAttribute('aria-label', 'Show chapter titles');
    pickerHead.append(pickerTitles, pickerTitle, pickerClose);
    const pickerList = el('div', 'nv-cs-list');
    pickerModal.append(pickerHead, pickerList);
    picker.appendChild(pickerModal);
    root.appendChild(picker);
    // Floating auto-scroll bar: same layout as the image reader's pill.
    const asBar = el('div', 'nv-as-bar');
    asBar.setAttribute('role', 'toolbar');
    asBar.setAttribute('aria-label', 'Auto-scroll');
    const asModeBtn = el('button', 'nv-as-btn nv-as-mode');
    const asDivider = el('div', 'nv-as-divider');
    const asSlower = el('button', 'nv-as-btn', '\u2212');
    const asPlay = el('button', 'nv-as-btn nv-as-play');
    const asLabel = el('span', 'nv-as-label');
    const asFaster = el('button', 'nv-as-btn', '+');
    [asModeBtn, asSlower, asPlay, asFaster].forEach(function (b) { b.type = 'button'; });
    asModeBtn.setAttribute('aria-label', 'Scroll style');
    asSlower.setAttribute('aria-label', 'Slower');
    asFaster.setAttribute('aria-label', 'Faster');
    asPlay.setAttribute('aria-label', 'Start auto-scroll');
    asLabel.setAttribute('role', 'status');
    // The reading sits at the far end, after the controls that change it.
    asBar.append(asModeBtn, asDivider, asSlower, asPlay, asFaster, asLabel);
    root.appendChild(asBar);

    // ── Scrim + settings sheet ────────────────────────────────────────────
    const scrim = el('div', 'nv-scrim');
    scrim.hidden = true;
    root.appendChild(scrim);

    const sheet = buildSheet();
    root.appendChild(sheet);

    // ── Toast ─────────────────────────────────────────────────────────────
    const toast = el('div', 'nv-toast');
    toast.setAttribute('role', 'status');
    toast.hidden = true;
    root.appendChild(toast);

    document.body.appendChild(root);

    Object.assign(dom, {
      lift: lift,
      root, viewport, stage, measure, doc,
      zones, zPrev, zMid, zNext,
      header, back, homeBtn, title, subtitle, listenBtn, fsBtn, settingsBtn,
      footer, prevCh, nextCh, statusBtn: status, statusLine, bar,
      picker, pickerTitle, pickerClose, pickerTitles, pickerList,
      asToggle, asBar, asModeBtn, asDivider, asSlower, asPlay, asLabel, asFaster,
      scrim, sheet, toast,
    });

    if (fsBtn) {
      window.Platform.fullscreen.onChange(syncFullscreenBtn);
      syncFullscreenBtn();
    }

    // A zero-height marker pinned to the end of the document. Infinite mode
    // watches it with an IntersectionObserver instead of doing scroll maths.
    dom.tail = el('div');
    dom.tail.style.cssText = 'height:1px;width:100%;pointer-events:none;';
    dom.tail.setAttribute('aria-hidden', 'true');

    // Registered exactly once. The element outlives close() on purpose: a
    // detached node left in reader.js's screen set would leak one per chapter.
    if (typeof window.registerScreen === 'function') window.registerScreen(root);
  }

  // Static, author-controlled SVG. Never called with catalogue data — the
  // paths below are the only markup this module creates.
  const ICON_PATHS = {
    back: 'M15 18 L9 12 L15 6',
    prev: 'M15 18 L9 12 L15 6',
    next: 'M9 18 L15 12 L9 6',
    close:'M18 6 L6 18 M6 6 L18 18',
    // The app logo's diamond over a baseline — "home" (PLAN7 §2.11-C).
    home: 'M12 3.5 L18.5 10 L12 16.5 L5.5 10 Z M5 20.5 L19 20.5',
    // Headphones — "Listen" (§2.14). Rendered only when NovelVoice is present.
    listen: 'M4 13 a8 8 0 0 1 16 0 M4 13 v4 a1.6 1.6 0 0 0 3.2 0 v-4 M20 13 v4 a1.6 1.6 0 0 1 -3.2 0 v-4',
    // Browser full screen, and the way back out of it.
    expand: 'M4 9 V4 H9 M15 4 H20 V9 M20 15 V20 H15 M9 20 H4 V15',
    shrink: 'M9 4 V9 H4 M20 9 H15 V4 M15 20 V15 H20 M4 15 H9 V20',
    // Double chevron: the image reader's auto-scroll glyph.
    autoscroll: 'M7 13l5 5 5-5M7 6l5 5 5-5',
  };

  function fullscreenApi() {
    const fs = window.Platform && window.Platform.fullscreen;
    return fs && fs.supported() ? fs : null;
  }

  function syncFullscreenBtn() {
    const b = dom.fsBtn;
    if (!b) return;
    const on = fullscreenApi().active();
    const label = on ? 'Exit full screen' : 'Full screen';
    b.setAttribute('aria-pressed', String(on));
    b.setAttribute('aria-label', label);
    b.title = label + ' (F)';
    const path = b.querySelector('path');
    if (path) path.setAttribute('d', ICON_PATHS[on ? 'shrink' : 'expand']);
  }

  function iconBtn(label, kind) {
    const b = el('button', 'nv-btn');
    b.type = 'button';
    b.setAttribute('aria-label', label);
    b.title = label;
    if (kind === 'aa') {
      // The universal "typography" affordance reads better as glyphs than as a
      // line-art icon, and it needs no <path> at all.
      const s = el('span', null, 'Aa');
      s.setAttribute('aria-hidden', 'true');
      s.style.fontSize = '0.95rem';
      s.style.fontWeight = '700';
      b.appendChild(s);
      return b;
    }
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '20'); svg.setAttribute('height', '20');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.5');
    svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICON_PATHS[kind] || ICON_PATHS.next);
    svg.appendChild(path);
    b.appendChild(svg);
    return b;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Settings sheet
  //
  // Every control writes a pref and then calls applyPrefs(), which sets an
  // attribute or a custom property on the root element. Nothing here re-renders
  // the prose; the only follow-up work is re-deriving the reading position.
  // ─────────────────────────────────────────────────────────────────────────

  const sheetSync = [];   // fn(prefs) → refresh a control from state
  let sliderSeq = 0;      // unique ids so each slider label points at its input

  function buildSheet() {
    const sheet = el('aside', 'nv-sheet');
    sheet.hidden = true;
    // The stylesheet keeps [hidden] sheets displayed (translated off-screen) so
    // they can animate, which means `hidden` alone does not remove them from the
    // tab order. `inert` does.
    sheet.inert = true;
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', 'Reading settings');

    const head = el('div', 'nv-sheet-head');
    head.appendChild(el('h2', null, 'Reading settings'));
    const closeBtn = iconBtn('Close settings', 'close');
    head.appendChild(closeBtn);
    sheet.appendChild(head);

    const body = el('div', 'nv-sheet-body');
    sheet.appendChild(body);

    // Presets first (PLAN7 §2.6): one-tap starting points sit above the
    // individual knobs they set. Every existing row keeps its order below.
    body.appendChild(presetsRow());

    body.appendChild(segRow('Reading mode', [
      { value: 'paged',    label: 'Paged' },
      { value: 'chapter',  label: 'Scroll' },
      { value: 'infinite', label: 'Endless' },
    ], function () { return state.mode; }, function (v) { setMode(v); }));

    body.appendChild(themeRow());

    body.appendChild(segRow('Typeface', [
      { value: 'serif',    label: 'Serif',    note: 'System' },
      { value: 'sans',     label: 'Sans',     note: 'System' },
      { value: 'mono',     label: 'Mono',     note: 'System' },
      { value: 'literata', label: 'Literata', note: 'For long reading' },
      { value: 'atkinson', label: 'Atkinson', note: 'High legibility' },
      { value: 'dyslexic', label: 'OpenDyslexic', note: 'Dyslexia-friendly' },
    ], function () { return state.prefs.fontFamily; }, function (v) { setPref('fontFamily', v, true); },
       { className: 'nv-seg-fonts', preview: true }));

    body.appendChild(stepRow('Text size', {
      get:  function () { return state.prefs.fontSize; },
      fmt:  function (v) { return v + ' px'; },
      dec:  function () { setPref('fontSize', clamp(state.prefs.fontSize - FONT_STEP, FONT_MIN, FONT_MAX), true); },
      inc:  function () { setPref('fontSize', clamp(state.prefs.fontSize + FONT_STEP, FONT_MIN, FONT_MAX), true); },
      label: 'Text size',
    }));

    body.appendChild(stepRow('Line height', {
      get:  function () { return state.prefs.lineHeight; },
      fmt:  function (v) { return v.toFixed(2); },
      dec:  function () { setPref('lineHeight', round2(clamp(state.prefs.lineHeight - LH_STEP, LH_MIN, LH_MAX)), true); },
      inc:  function () { setPref('lineHeight', round2(clamp(state.prefs.lineHeight + LH_STEP, LH_MIN, LH_MAX)), true); },
      label: 'Line height',
    }));

    body.appendChild(segRow('Line width', [
      { value: 'narrow', label: 'Narrow' },
      { value: 'normal', label: 'Normal' },
      { value: 'wide',   label: 'Wide' },
      { value: 'full',   label: 'Full' },
    ], function () { return state.prefs.width; }, function (v) { setPref('width', v, true); }));

    body.appendChild(segRow('Alignment', [
      { value: 'left',    label: 'Ragged' },
      { value: 'justify', label: 'Justified' },
    ], function () { return state.prefs.align; }, function (v) { setPref('align', v, true); }));

    // Two columns side by side, like an open book. Paged mode only; the
    // scroll modes ignore it.
    body.appendChild(segRow('Columns (paged)', [
      { value: 1, label: 'One' },
      { value: 2, label: 'Two' },
    ], function () { return String(state.prefs.columns); }, function (v) { setPref('columns', v, true); }));

    body.appendChild(sliderRow('Column gap (two columns)', {
      min: GAP_MIN, max: GAP_MAX, step: GAP_STEP,
      get:  function () { return state.prefs.colGap; },
      fmt:  function (v) { return v + ' px'; },
      set:  function (v) { setPref('colGap', clamp(v, GAP_MIN, GAP_MAX), true); },
      // Only a two-column page has a gap to see.
      enabled: function () { return state.mode === 'paged' && state.prefs.columns === 2; },
    }));

    body.appendChild(stepRow('Brightness', {
      get:  function () { return state.prefs.brightness; },
      fmt:  function (v) { return v + '%'; },
      dec:  function () { setPref('brightness', clamp(state.prefs.brightness - BR_STEP, BR_MIN, BR_MAX), false); },
      inc:  function () { setPref('brightness', clamp(state.prefs.brightness + BR_STEP, BR_MIN, BR_MAX), false); },
      label: 'Brightness',
    }));

    body.appendChild(segRow('Paragraph spacing', [
      { value: 'tight',  label: 'Tight' },
      { value: 'normal', label: 'Normal' },
      { value: 'loose',  label: 'Loose' },
    ], function () { return state.prefs.paraSpacing; }, function (v) { setPref('paraSpacing', v, true); }));

    // Loosening letters and words is one of the few typographic changes with
    // evidence behind it for dyslexic readers, and it helps crowded scripts at
    // small sizes generally. Both are in em so they scale with the text size.
    body.appendChild(stepRow('Letter spacing', {
      get:  function () { return state.prefs.letterSpacing; },
      fmt:  function (v) { return v > 0 ? '+' + v.toFixed(2) + ' em' : 'Normal'; },
      dec:  function () { setPref('letterSpacing', round2(clamp(state.prefs.letterSpacing - LS_STEP, LS_MIN, LS_MAX)), true); },
      inc:  function () { setPref('letterSpacing', round2(clamp(state.prefs.letterSpacing + LS_STEP, LS_MIN, LS_MAX)), true); },
      label: 'Letter spacing',
    }));

    body.appendChild(stepRow('Word spacing', {
      get:  function () { return state.prefs.wordSpacing; },
      fmt:  function (v) { return v > 0 ? '+' + v.toFixed(2) + ' em' : 'Normal'; },
      dec:  function () { setPref('wordSpacing', round2(clamp(state.prefs.wordSpacing - WS_STEP, WS_MIN, WS_MAX)), true); },
      inc:  function () { setPref('wordSpacing', round2(clamp(state.prefs.wordSpacing + WS_STEP, WS_MIN, WS_MAX)), true); },
      label: 'Word spacing',
    }));

    // Indent row
    const indentRow = el('div', 'nv-row');
    indentRow.appendChild(el('span', 'nv-row-label', 'Paragraph style'));
    const toggle = el('button', 'nv-toggle');
    toggle.type = 'button';
    toggle.append(el('span', null, 'First-line indent'), el('span', 'nv-pill', 'Off'));
    toggle.addEventListener('click', function () { setPref('indent', !state.prefs.indent, true); });
    indentRow.appendChild(toggle);
    body.appendChild(indentRow);
    sheetSync.push(function (p) {
      toggle.setAttribute('aria-pressed', String(!!p.indent));
      toggle.lastChild.textContent = p.indent ? 'On' : 'Off';
    });

    // Spoiler guard. Global rather than per-series, so it reads and writes the
    // app pref directly instead of going through setPref.
    const titlesRow = el('div', 'nv-row');
    titlesRow.appendChild(el('span', 'nv-row-label', 'Chapter titles'));
    const titlesToggle = el('button', 'nv-toggle');
    titlesToggle.type = 'button';
    titlesToggle.append(el('span', null, 'Hide chapter titles'), el('span', 'nv-pill', 'Off'));
    titlesToggle.addEventListener('click', function () { setTitlesHidden(!titlesHidden()); });
    titlesRow.appendChild(titlesToggle);
    titlesRow.appendChild(el('p', 'nv-theme-note', 'Shows chapter numbers only, to avoid spoilers. Applies to every series.'));
    body.appendChild(titlesRow);
    sheetSync.push(function () {
      const on = titlesHidden();
      titlesToggle.setAttribute('aria-pressed', String(on));
      titlesToggle.lastChild.textContent = on ? 'On' : 'Off';
    });

    // Page turn animation. App-wide, like the spoiler guard above.
    const animRow = el('div', 'nv-row');
    animRow.appendChild(el('span', 'nv-row-label', 'Page turns'));
    const animToggle = el('button', 'nv-toggle');
    animToggle.type = 'button';
    animToggle.append(el('span', null, 'Page turn animation'), el('span', 'nv-pill', 'On'));
    animToggle.addEventListener('click', function () {
      appSet(ANIMATE_KEY, !pageAnimationOn());
      syncSheet();
    });
    animRow.appendChild(animToggle);
    body.appendChild(animRow);
    sheetSync.push(function () {
      const on = pageAnimationOn();
      animToggle.setAttribute('aria-pressed', String(on));
      animToggle.lastChild.textContent = on ? 'On' : 'Off';
    });

    // Progress readout. App-wide; the footer reads the pref live.
    const progRow = el('div', 'nv-row');
    progRow.appendChild(el('span', 'nv-row-label', 'Progress'));
    const progToggle = el('button', 'nv-toggle');
    progToggle.type = 'button';
    progToggle.append(el('span', null, 'Show progress'), el('span', 'nv-pill', 'On'));
    progToggle.addEventListener('click', function () {
      appSet(PROGRESS_KEY, !showProgressOn());
      applyProgressPref();
      syncSheet();
    });
    progRow.appendChild(progToggle);
    progRow.appendChild(el('p', 'nv-theme-note', 'Page, time left and the progress bar in the footer. Off leaves just the chapter number.'));
    body.appendChild(progRow);
    sheetSync.push(function () {
      const on = showProgressOn();
      progToggle.setAttribute('aria-pressed', String(on));
      progToggle.lastChild.textContent = on ? 'On' : 'Off';
    });

    // Actions
    const actionRow = el('div', 'nv-row');
    actionRow.appendChild(el('span', 'nv-row-label', 'This series'));
    const actions = el('div', 'nv-actions');
    const resetBtn = el('button', null, 'Reset to defaults');
    resetBtn.type = 'button';
    resetBtn.title = 'Forget this series’ overrides and use your defaults';
    resetBtn.addEventListener('click', resetPrefs);
    const applyAllBtn = el('button', null, 'Apply to all series');
    applyAllBtn.type = 'button';
    applyAllBtn.title = 'Make these settings the default for every series';
    applyAllBtn.addEventListener('click', applyPrefsToAll);
    actions.append(resetBtn, applyAllBtn);
    actionRow.appendChild(actions);
    body.appendChild(actionRow);

    // Keyboard help — css hides this whole row on touch-only devices.
    const keyRow = el('div', 'nv-row nv-keys-wrap');
    keyRow.appendChild(el('span', 'nv-row-label', 'Keyboard'));
    const keys = el('div', 'nv-keys');
    [
      ['Next page / scroll down', ['→', 'PgDn', 'Space']],
      ['Previous page / scroll up', ['←', 'PgUp', '⇧ Space']],
      ['Pause or resume listening', ['Space']],
      ['Previous / next phrase while listening', ['←', '→']],
      ['Previous / next chapter', ['[', ']']],
      ['Smaller / larger text', ['−', '+']],
      ['Reading settings', ['S']],
      ['Show / hide controls', ['H']],
      ['Full screen', ['F']],
      ['Close the reader', ['Esc']],
    ].forEach(function (pair) {
      const row = el('div');
      row.appendChild(el('span', null, pair[0]));
      const kbds = el('span');
      pair[1].forEach(function (k, i) {
        if (i) kbds.appendChild(document.createTextNode(' '));
        kbds.appendChild(el('kbd', null, k));
      });
      row.appendChild(kbds);
      keys.appendChild(row);
    });
    keyRow.appendChild(keys);
    keyRow.appendChild(el('p', 'nv-keys-note', 'Shortcuts work whenever the reader has focus.'));
    body.appendChild(keyRow);

    closeBtn.addEventListener('click', function () { closeSheet(); });

    return sheet;
  }

  function round2(n) { return Math.round(n * 100) / 100; }

  function segRow(label, options, get, set, opts) {
    const o2 = opts || {};
    const row = el('div', 'nv-row');
    row.appendChild(el('span', 'nv-row-label', label));
    const seg = el('div', 'nv-seg' + (o2.className ? ' ' + o2.className : ''));
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', label);
    const buttons = options.map(function (o) {
      const b = el('button');
      b.type = 'button';
      b.setAttribute('aria-pressed', 'false');
      b.dataset.value = o.value;
      if (o2.preview) {
        // Each option renders in the face it selects — the only honest way to
        // choose a typeface is to look at it. data-font on the button picks up
        // the same --nv-font rules the prose uses.
        b.dataset.font = o.value;
        b.appendChild(el('span', 'nv-font-name', o.label));
        if (o.note) b.appendChild(el('span', 'nv-font-note', o.note));
      } else {
        b.textContent = o.label;
      }
      b.addEventListener('click', function () { set(o.value); });
      seg.appendChild(b);
      return b;
    });
    row.appendChild(seg);
    sheetSync.push(function () {
      const cur = String(get());
      buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.value === cur)); });
    });
    return row;
  }

  // Themes are colours, so they are chosen by looking at colours. Each swatch
  // paints itself in the palette it selects; the trailing one opens two colour
  // inputs instead.
  function themeRow() {
    const row = el('div', 'nv-row');
    row.appendChild(el('span', 'nv-row-label', 'Theme'));

    // Light / Dark: flips the current theme to its partner (Cream and Dark
    // Cream, Nord and Nord Light…) and shows that side's themes below.
    const side = el('div', 'nv-seg nv-theme-side');
    side.setAttribute('role', 'group');
    side.setAttribute('aria-label', 'Light, dark or follow system');
    const sideBtns = [['light', 'Light'], ['dark', 'Dark'], ['system', 'System']].map(function (o) {
      const b = el('button', null, o[1]);
      b.type = 'button';
      b.dataset.value = o[0];
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', function () {
        if (o[0] === 'system') setFollowSystem(); else setThemeSide(o[0]);
      });
      side.appendChild(b);
      return b;
    });
    row.appendChild(side);

    const grid = el('div', 'nv-themes');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', 'Theme');

    const buttons = THEME_SWATCHES.map(function (t) {
      const b = el('button', 'nv-swatch');
      b.type = 'button';
      b.dataset.value = t[0];
      b.setAttribute('aria-pressed', 'false');
      b.setAttribute('aria-label', t[1]);
      b.title = t[1];
      b.style.background = t[2];
      b.style.color = t[3];
      b.appendChild(el('span', 'nv-swatch-aa', 'Aa'));
      b.appendChild(el('span', 'nv-swatch-name', t[1]));
      b.dataset.side = t[4];
      b.addEventListener('click', function () { setThemeChoice(t[0]); });
      grid.appendChild(b);
      return b;
    });

    // Custom sits in the same grid so it reads as one more choice.
    const custom = el('button', 'nv-swatch nv-swatch-custom');
    custom.type = 'button';
    custom.dataset.value = 'custom';
    custom.setAttribute('aria-pressed', 'false');
    custom.setAttribute('aria-label', 'Custom colours');
    custom.title = 'Custom colours';
    custom.appendChild(el('span', 'nv-swatch-aa', 'Aa'));
    custom.appendChild(el('span', 'nv-swatch-name', 'Custom'));
    custom.addEventListener('click', function () { setThemeChoice('custom'); });
    grid.appendChild(custom);
    buttons.push(custom);

    row.appendChild(grid);

    // The two pickers. Hidden unless the custom theme is the active one —
    // there is nothing for them to change otherwise.
    const pickers = el('div', 'nv-pickers');
    const bgField = colorField('Background', function () { return state.prefs.customBg; },
      function (v) { setCustomColour('customBg', v); });
    const fgField = colorField('Text', function () { return state.prefs.customFg; },
      function (v) { setCustomColour('customFg', v); });
    pickers.append(bgField.el, fgField.el);
    row.appendChild(pickers);

    // Where the next pick lands. Sits under the swatches because it changes
    // what they do, and carries a line of prose because a reader has no way to
    // guess that a per-book look is on offer.
    const scopeWrap = el('div', 'nv-theme-scope');
    const scope = el('div', 'nv-seg');
    scope.setAttribute('role', 'group');
    scope.setAttribute('aria-label', 'Apply theme to');
    const scopeBtns = [
      ['app', 'Whole app'],
      ['series', 'Only this book'],
    ].map(function (o) {
      const b = el('button', null, o[1]);
      b.type = 'button';
      b.dataset.value = o[0];
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', function () {
        appSet(THEME_SCOPE_KEY, o[0]);
        // Switching to "whole app" is itself a request to match, so push the
        // book's current theme out rather than waiting for another tap.
        if (o[0] === 'app') {
          appSet('app.theme', state.prefs.theme);
          if (state.prefs.theme === 'custom') {
            appSet('app.customBg', state.prefs.customBg);
            appSet('app.customFg', state.prefs.customFg);
          }
        }
        syncSheet();
      });
      scope.appendChild(b);
      return b;
    });
    scopeWrap.appendChild(scope);
    const scopeNote = el('p', 'nv-theme-note', '');
    scopeWrap.appendChild(scopeNote);
    row.appendChild(scopeWrap);

    sheetSync.push(function (p) {
      const shown = effectiveTheme(p);
      const cur = themeSide({ theme: shown, customBg: p.customBg });
      const pressed = followsSystem() ? 'system' : cur;
      sideBtns.forEach(function (b) {
        b.setAttribute('aria-pressed', String(b.dataset.value === pressed));
      });
      buttons.forEach(function (b) {
        b.setAttribute('aria-pressed', String(b.dataset.value === shown));
        if (b.dataset.side) b.hidden = b.dataset.side !== cur;
      });
      custom.style.background = p.customBg;
      custom.style.color = p.customFg;
      pickers.hidden = p.theme !== 'custom';
      bgField.sync();
      fgField.sync();
      const sc = themeScope();
      scopeBtns.forEach(function (b) {
        b.setAttribute('aria-pressed', String(b.dataset.value === sc));
      });
      scopeNote.textContent = sc === 'app'
        ? 'Themes you pick here dress the whole app.'
        : 'Themes you pick here stay with this book — handy when one story wants a darker room than the rest of your shelf.';
    });

    return row;
  }

  function colorField(label, get, set) {
    const wrap = el('label', 'nv-picker');
    const input = document.createElement('input');
    input.type = 'color';
    // Safari and Firefox fire `input` continuously while the picker is open,
    // which is what makes the preview live; each one is a cheap style write.
    input.addEventListener('input', function () { set(hexColor(input.value, get())); });
    wrap.append(input, el('span', null, label));
    return {
      el: wrap,
      sync: function () {
        const v = get();
        if (input.value !== v) input.value = v;
      },
    };
  }

  function stepRow(label, cfg) {
    const row = el('div', 'nv-row');
    row.appendChild(el('span', 'nv-row-label', label));
    const step = el('div', 'nv-step');
    const minus = el('button', null, '−');
    const plus  = el('button', null, '+');
    minus.type = plus.type = 'button';
    minus.setAttribute('aria-label', 'Decrease ' + cfg.label.toLowerCase());
    plus.setAttribute('aria-label', 'Increase ' + cfg.label.toLowerCase());
    const out = el('output');
    out.setAttribute('aria-live', 'polite');
    minus.addEventListener('click', cfg.dec);
    plus.addEventListener('click', cfg.inc);
    step.append(minus, out, plus);
    row.appendChild(step);
    sheetSync.push(function () { out.textContent = cfg.fmt(cfg.get()); });
    return row;
  }

  function sliderRow(label, cfg) {
    const row = el('div', 'nv-row');
    const id = 'nv-slider-' + (++sliderSeq);
    const lab = el('label', 'nv-row-label', label);
    lab.htmlFor = id;
    row.appendChild(lab);
    const wrap = el('div', 'nv-slider');
    const input = document.createElement('input');
    input.type = 'range';
    input.id = id;
    input.min = String(cfg.min); input.max = String(cfg.max); input.step = String(cfg.step);
    const out = el('output');
    out.htmlFor = id;
    // `input` fires while dragging, so the page follows the thumb live.
    input.addEventListener('input', function () { cfg.set(Number(input.value)); });
    wrap.append(input, out);
    row.appendChild(wrap);
    sheetSync.push(function () {
      const v = cfg.get();
      if (Number(input.value) !== v) input.value = String(v);
      input.disabled = !cfg.enabled();
      input.setAttribute('aria-valuetext', cfg.fmt(v));
      out.textContent = cfg.fmt(v);
    });
    return row;
  }

  function syncSheet() { sheetSync.forEach(function (fn) { fn(state.prefs); }); }

  // ─────────────────────────────────────────────────────────────────────────
  // Reader-mode presets (PLAN7 §2.6)
  //
  // A preset is a bundle of ordinary novel.* values — nothing here invents a
  // key or a range. Application is ONE batch: capture the anchor once, write
  // every key, then a single applyPrefs() + layout() + settleLayout() pass
  // (the setMode/resetPrefs shape — never one relayout per knob). No "active
  // preset" is ever stored: a preset is a starting point, and tweaking a knob
  // afterwards is normal and tracked by nothing.
  // ─────────────────────────────────────────────────────────────────────────

  let refreshPresets = null;   // set by presetsRow(); re-renders the chip rail
  let presetUndo = null;       // single-level delete undo, held in memory only

  // The same validation rules readPrefs applies, expressed per key. null means
  // "invalid — leave that knob alone"; numbers clamp exactly like readPrefs.
  const PRESET_VALIDATORS = {
    mode:        function (v) { return oneOf(v, MODES, null); },
    fontFamily:  function (v) { return oneOf(v, FONTS, null); },
    fontSize:    function (v) { const n = num(v, NaN); return Number.isFinite(n) ? clamp(Math.round(n), FONT_MIN, FONT_MAX) : null; },
    lineHeight:  function (v) { const n = num(v, NaN); return Number.isFinite(n) ? round2(clamp(n, LH_MIN, LH_MAX)) : null; },
    width:       function (v) { return oneOf(v, WIDTHS, null); },
    align:       function (v) { return oneOf(v, ALIGNS, null); },
    theme:       function (v) { return oneOf(v, THEMES, null); },
    paraSpacing: function (v) { return oneOf(v, PARAS, null); },
    indent:      function (v) { return !!v; },                     // readPrefs coerces the same way
    letterSpacing: function (v) { const n = num(v, NaN); return Number.isFinite(n) ? round2(clamp(n, LS_MIN, LS_MAX)) : null; },
    wordSpacing:   function (v) { const n = num(v, NaN); return Number.isFinite(n) ? round2(clamp(n, WS_MIN, WS_MAX)) : null; },
    customBg:    function (v) { return hexColor(v, null); },
    customFg:    function (v) { return hexColor(v, null); },
  };

  // Keep only the keys that survive their own validator. Unknown keys are
  // dropped; a preset carries customBg/customFg only when it recorded them.
  function sanitizePresetPrefs(map) {
    const out = {};
    if (!map || typeof map !== 'object') return out;
    Object.keys(PRESET_VALIDATORS).forEach(function (k) {
      if (!Object.prototype.hasOwnProperty.call(map, k)) return;
      const v = PRESET_VALIDATORS[k](map[k]);
      if (v !== null && v !== undefined) out[k] = v;
    });
    return out;
  }

  // novel.presets, validated on read: an array of { name, prefs } — anything
  // else (hand-corrupted entries included) is dropped silently. Value-level
  // validation happens at apply time, exactly once, in sanitizePresetPrefs.
  function readSavedPresets() {
    let raw;
    try { raw = window.Store ? window.Store.prefs.get(PRESETS_KEY, []) : []; }
    catch (e) { raw = []; }
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (e) { raw = []; } }
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (let i = 0; i < raw.length && out.length < MAX_PRESETS; i++) {
      const p = raw[i];
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
      if (typeof p.name !== 'string' || !p.name.trim()) continue;
      if (!p.prefs || typeof p.prefs !== 'object' || Array.isArray(p.prefs)) continue;
      out.push({ name: p.name.slice(0, PRESET_NAME_MAX), prefs: p.prefs });
    }
    return out;
  }

  function writeSavedPresets(list) {
    try { if (window.Store) window.Store.prefs.set(PRESETS_KEY, list.slice(0, MAX_PRESETS)); }
    catch (e) { /* prefs are not worth throwing over */ }
  }

  // The swatch pair a chip paints itself in — the THEME_SWATCHES idiom. A
  // custom-theme preset uses its own recorded pair; an unknown theme leaves
  // the chip in the sheet's surface colours.
  function presetColors(prefs) {
    if (!prefs || typeof prefs !== 'object') return null;
    if (prefs.theme === 'custom') {
      const bg = hexColor(prefs.customBg, null), fg = hexColor(prefs.customFg, null);
      return bg && fg ? [bg, fg] : null;
    }
    for (let i = 0; i < THEME_SWATCHES.length; i++) {
      if (THEME_SWATCHES[i][0] === prefs.theme) return [THEME_SWATCHES[i][2], THEME_SWATCHES[i][3]];
    }
    return null;
  }

  // What "Save current" snapshots: the CURRENT effective prefs — post-readPrefs,
  // i.e. what the reader is looking at. Custom colours ride along only when the
  // custom theme is the one being looked at.
  function snapshotCurrentPrefs() {
    const p = state.prefs;
    const snap = {
      mode: state.mode, fontFamily: p.fontFamily, fontSize: p.fontSize,
      lineHeight: p.lineHeight, width: p.width, align: p.align,
      paraSpacing: p.paraSpacing, indent: !!p.indent,
      letterSpacing: p.letterSpacing, wordSpacing: p.wordSpacing, theme: p.theme,
    };
    if (p.theme === 'custom') { snap.customBg = p.customBg; snap.customFg = p.customFg; }
    return snap;
  }

  // Apply a preset to THIS series (storeSet — the same per-series path as
  // every sheet edit; "Apply to all series" generalises it, unchanged). One
  // anchor capture, one relayout batch, rebuild only when the mode changed.
  function applyPreset(name, map) {
    const p = sanitizePresetPrefs(map);
    const keys = Object.keys(p);
    if (!keys.length) return;
    const anchor = currentAnchor();
    const wasMode = state.mode;
    keys.forEach(function (k) {
      state.prefs[k] = p[k];
      storeSet(PREF_KEY[k], p[k]);
    });
    if (p.mode) state.mode = p.mode;
    applyPrefs();
    syncSheet();
    if (state.mode !== wasMode) rebuildForMode(anchor);
    else layout();
    settleLayout(anchor);
    settleWhenFontLands(state.prefs.fontFamily);
  }

  function deleteSavedPreset(idx) {
    const list = readSavedPresets();
    if (idx < 0 || idx >= list.length) return;
    const gone = list.splice(idx, 1)[0];
    writeSavedPresets(list);
    presetUndo = { preset: gone, index: idx };
    if (refreshPresets) refreshPresets();
    undoToast('Deleted “' + gone.name + '”', function () {
      if (!presetUndo) return;
      const cur = readSavedPresets();
      if (cur.length < MAX_PRESETS) {
        cur.splice(Math.min(presetUndo.index, cur.length), 0, presetUndo.preset);
        writeSavedPresets(cur);
      }
      presetUndo = null;
      if (refreshPresets) refreshPresets();
    });
  }

  function presetsRow() {
    const row = el('div', 'nv-row');
    row.appendChild(el('span', 'nv-row-label', 'Presets'));

    const strip = el('div', 'nv-presets');
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-label', 'Reading presets');

    // The save-current mini-form, swapped in for the rail while naming.
    const form = el('div', 'nv-preset-form');
    form.hidden = true;
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.maxLength = PRESET_NAME_MAX;
    nameInput.setAttribute('aria-label', 'Preset name');
    // The known iOS keyboard-overlap risk, accepted and noted (PLAN7 §2.6):
    // nudge the input into view when the keyboard would cover it. At ≥720px
    // the sheet is a side panel and unaffected.
    nameInput.addEventListener('focus', function () {
      try { nameInput.scrollIntoView({ block: 'nearest' }); } catch (e) {}
    });
    const saveBtn = el('button', null, 'Save');
    const cancelBtn = el('button', null, 'Cancel');
    saveBtn.type = cancelBtn.type = 'button';
    form.append(nameInput, saveBtn, cancelBtn);

    function closeForm() { form.hidden = true; strip.hidden = false; }

    function openForm() {
      const count = readSavedPresets().length;
      if (count >= MAX_PRESETS) {
        toast('Presets are full — remove one first.');
        return;
      }
      strip.hidden = true;
      form.hidden = false;
      nameInput.value = 'My preset ' + (count + 1);
      try { nameInput.focus(); nameInput.select(); } catch (e) {}
    }

    saveBtn.addEventListener('click', function () {
      const list = readSavedPresets();
      if (list.length >= MAX_PRESETS) {           // cap 6 refuses, never evicts
        toast('Presets are full — remove one first.');
        closeForm();
        return;
      }
      const name = (nameInput.value || '').trim().slice(0, PRESET_NAME_MAX)
        || ('My preset ' + (list.length + 1));
      list.push({ name: name, prefs: snapshotCurrentPrefs() });
      writeSavedPresets(list);
      closeForm();
      render();
    });
    cancelBtn.addEventListener('click', closeForm);
    nameInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter')  { e.preventDefault(); saveBtn.click(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeForm(); }
    });

    // One chip. Preset names are third-party strings: textContent only,
    // clamped to PRESET_NAME_MAX on every path in and out.
    function presetItem(preset, savedIdx) {
      const item = el('div', 'nv-preset-item');
      const name = String(preset.name).slice(0, PRESET_NAME_MAX);
      const chip = el('button', 'nv-preset-chip', name);
      chip.type = 'button';
      chip.title = name;
      chip.setAttribute('aria-label', 'Apply preset ' + name);
      // Painted in its preset's theme pair, set in its preset's face — the
      // swatch + data-font specimen idioms.
      const face = preset.prefs ? oneOf(preset.prefs.fontFamily, FONTS, null) : null;
      if (face) chip.dataset.font = face;
      const colors = presetColors(preset.prefs);
      if (colors) { chip.style.background = colors[0]; chip.style.color = colors[1]; }
      chip.addEventListener('click', function () { applyPreset(name, preset.prefs); });
      item.appendChild(chip);
      if (savedIdx >= 0) {
        const del = el('button', 'nv-preset-del', '×');
        del.type = 'button';
        del.setAttribute('aria-label', 'Delete preset ' + name);
        del.title = 'Delete preset';
        del.addEventListener('click', function () { deleteSavedPreset(savedIdx); });
        item.appendChild(del);
      }
      return item;
    }

    const saveChip = el('button', 'nv-preset-chip nv-preset-save', '+ Save current');
    saveChip.type = 'button';
    saveChip.setAttribute('aria-label', 'Save current settings as a preset');
    saveChip.addEventListener('click', openForm);

    function render() {
      strip.textContent = '';
      BUILTIN_PRESETS.forEach(function (p) { strip.appendChild(presetItem(p, -1)); });
      readSavedPresets().forEach(function (p, i) { strip.appendChild(presetItem(p, i)); });
      strip.appendChild(saveChip);
    }

    render();
    refreshPresets = render;   // openSheet re-renders so external pref writes land

    row.append(strip, form);
    return row;
  }

  // aria-modal only claims the rest of the screen is unavailable; `inert` makes
  // it true, so Tab and the virtual cursor cannot wander into the prose behind
  // an open sheet.
  function setBackdropInert(on) {
    [dom.viewport, dom.zones, dom.header, dom.footer, dom.asBar].forEach(function (n) { if (n) n.inert = !!on; });
  }

  /**
   * Hide a voice sheet that is still on screen after being asked to leave.
   *
   * By class rather than through the module, because the point is to be the
   * check that does not depend on the module answering. Its own closeSheet()
   * has already been called and is the path that restores focus and inertness
   * properly; this only guarantees that nothing stays visible.
   */
  function hideStrandedVoiceSheet() {
    const voiceSheet = document.querySelector('#novel-screen .vc-sheet');
    const voiceScrim = document.querySelector('#novel-screen .vc-scrim');
    if (voiceSheet) { voiceSheet.hidden = true; voiceSheet.inert = true; }
    if (voiceScrim) voiceScrim.hidden = true;
  }

  function readerSheetVisible() { return !!(dom.sheet && !dom.sheet.hidden); }

  function voiceSheetVisible() {
    return !!(dom.root && dom.root.dataset.sheetOwner === 'voice'
      && document.querySelector('#novel-screen .vc-sheet:not([hidden])'));
  }

  function setSheetOwner(owner) {
    if (!dom.root) return;
    if (owner) dom.root.dataset.sheetOwner = owner;
    else delete dom.root.dataset.sheetOwner;
  }

  /**
   * Derive the backdrop's inertness from what is actually on screen.
   *
   * setBackdropInert is called in pairs, and a pair only balances if every
   * path that opens the sheet is matched by one that closes it. The voice
   * sheet (§2.14) opens and closes this one through the bridge, which makes
   * that a promise across two modules — and the failure mode when it is not
   * kept is the worst one in the app: the sheet is gone, the header and the
   * page are still inert, and there is nothing left on screen that responds to
   * a tap. "The screen is unable to move."
   *
   * Derived, it cannot drift. Anything that changes what is visible calls this
   * afterwards and the backdrop follows.
   */
  function syncBackdropInert() {
    setBackdropInert(!!(dom.sheet && !dom.sheet.hidden) || pickerVisible());
  }

  function openSheet() {
    closePicker();
    stopAutoscroll();
    // The voice sheet (§2.14) docks in the same modal slot. Do not even call
    // into its controller unless its sheet is actually the current owner: an
    // Aa tap has no reason to wake or otherwise touch voice settings.
    if (voiceSheetVisible()) {
      try {
        if (window.NovelVoice && typeof window.NovelVoice.closeSheet === 'function') window.NovelVoice.closeSheet();
      } catch (e) { /* an accessory must not block the settings sheet */ }
    }
    // …and then check the screen rather than trusting that call.
    //
    // Asking the other module to close is a request, and a request can fail in
    // ways nothing here can see: an exception swallowed above, a module that
    // never got its bridge, a flag that says closed over a sheet that is not.
    // Two sheets open at once is not a cosmetic problem — theirs layers above
    // this one and this one makes the header inert, so between them they can
    // take every control off the screen. Hiding an element that is already
    // hidden costs nothing; this is the cheap half of a very expensive bug.
    hideStrandedVoiceSheet();
    setSheetOwner('reader');
    // Recovery can call this from an impossible state where the sheet and its
    // scrim disagree. Reassert the complete visible state instead of returning
    // early from a sheet that merely happens not to have [hidden].
    const alreadyVisible = readerSheetVisible();
    sheetOpen = true;
    if (!alreadyVisible) lastFocus = document.activeElement;
    dom.scrim.hidden = false;
    dom.sheet.hidden = false;
    dom.sheet.inert = false;
    syncBackdropInert();
    dom.settingsBtn.setAttribute('aria-expanded', 'true');
    if (refreshPresets) refreshPresets();   // pick up saves/deletes from elsewhere
    syncSheet();
    const first = dom.sheet.querySelector('.nv-sheet-head .nv-btn');
    if (first) first.focus();
  }

  /**
   * Closes when EITHER the flag or the DOM says open. The voice sheet (§2.14)
   * calls this to get out of its way, so a stale flag here strands a settings
   * sheet on screen behind one that is trying to replace it.
   */
  function closeSheet() {
    const ownsSlot = !!(dom.root && dom.root.dataset.sheetOwner === 'reader');
    if (!sheetOpen && !readerSheetVisible() && !ownsSlot) return;
    sheetOpen = false;
    dom.scrim.hidden = true;
    dom.sheet.hidden = true;
    // The sheet stays displayed (the stylesheet translates it off-screen for
    // the animation), so it has to be explicitly removed from the tab order.
    dom.sheet.inert = true;
    if (ownsSlot) setSheetOwner(null);
    syncBackdropInert();
    dom.settingsBtn.setAttribute('aria-expanded', 'false');
    if (lastFocus && document.contains(lastFocus)) { try { lastFocus.focus(); } catch (e) {} }
    lastFocus = null;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Chapter picker
  //
  // Opened from the footer status button. Same shape as the image reader's
  // chapter sheet: series title, close, a scrolling list with the current
  // chapter highlighted. It takes the one modal slot, so opening it closes the
  // settings and voice sheets, and openSheet() closes it in return.
  // ─────────────────────────────────────────────────────────────────────────

  let pickerFocus = null;

  function pickerVisible() { return !!(dom.picker && !dom.picker.hidden); }

  function currentChapterIndex() {
    const entry = anchorEntry();
    const i = entry ? chapterIndexOf(entry.chapter.id) : -1;
    return i >= 0 ? i : state.chIndex;
  }

  function openPicker() {
    if (!state.open || !dom.picker || !state.chapters.length) return;
    if (pickerVisible()) { closePicker(); return; }
    closeSheet();
    stopAutoscroll();
    try {
      if (voiceSheetVisible() && window.NovelVoice && typeof window.NovelVoice.closeSheet === 'function') window.NovelVoice.closeSheet();
    } catch (e) { /* an accessory must not block the picker */ }
    hideStrandedVoiceSheet();

    const cur = currentChapterIndex();
    dom.pickerTitle.textContent = (state.series && state.series.title) || 'Chapters';

    // One fragment, one reflow. Rows below the fold are skipped by
    // content-visibility in the stylesheet, so a 1500 chapter series costs
    // creation of the nodes and little layout.
    const frag = document.createDocumentFragment();
    const chapters = state.chapters;
    for (let i = 0; i < chapters.length; i++) {
      const b = el('button', 'nv-cs-item' + (i === cur ? ' active' : ''), chapterLabel(chapters[i]));
      b.type = 'button';
      b.dataset.i = String(i);
      if (i === cur) b.setAttribute('aria-current', 'true');
      frag.appendChild(b);
    }
    dom.pickerList.textContent = '';
    dom.pickerList.appendChild(frag);
    syncPickerTitles();

    pickerFocus = document.activeElement;
    setSheetOwner('picker');
    dom.picker.inert = false;
    dom.picker.hidden = false;
    dom.statusBtn.setAttribute('aria-expanded', 'true');
    syncBackdropInert();
    const active = dom.pickerList.querySelector('.active');
    if (active) {
      // Centre the current row without disturbing the page behind.
      const list = dom.pickerList;
      list.scrollTop = active.offsetTop - (list.clientHeight - active.offsetHeight) / 2;
      try { active.focus({ preventScroll: true }); } catch (e) { active.focus(); }
    } else {
      dom.pickerClose.focus();
    }
  }

  function syncPickerTitles() {
    if (!dom.pickerTitles) return;
    const shown = !titlesHidden();
    dom.pickerTitles.setAttribute('aria-pressed', String(shown));
    dom.pickerTitles.classList.toggle('on', shown);
  }

  function togglePickerTitles() {
    setTitlesHidden(!titlesHidden());
    syncPickerTitles();
    if (!pickerVisible()) return;
    const rows = dom.pickerList.children;
    for (let i = 0; i < rows.length; i++) {
      rows[i].textContent = chapterLabel(state.chapters[+rows[i].dataset.i]);
    }
  }

  function closePicker() {
    if (!dom.picker) return;
    const owns = !!(dom.root && dom.root.dataset.sheetOwner === 'picker');
    if (dom.picker.hidden && !owns) return;
    dom.picker.hidden = true;
    dom.picker.inert = true;
    if (owns) setSheetOwner(null);
    dom.statusBtn.setAttribute('aria-expanded', 'false');
    syncBackdropInert();
    const f = pickerFocus;
    pickerFocus = null;
    if (f && document.contains(f) && !f.inert) { try { f.focus(); } catch (e) {} }
    // The list is only needed while open; do not carry 1500 nodes around.
    dom.pickerList.textContent = '';
  }

  function onPickerClick(e) {
    const item = e.target.closest && e.target.closest('.nv-cs-item');
    if (!item) return;
    const idx = parseInt(item.dataset.i, 10);
    closePicker();
    if (!(idx >= 0) || (idx === state.chIndex && idx === currentChapterIndex())) return;
    goChapter(idx - state.chIndex, 'start');
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Preferences → CSS
  // ─────────────────────────────────────────────────────────────────────────

  function readPrefs() {
    const p = {
      mode:        oneOf(storeGet(PREF_KEY.mode, DEFAULTS.mode), MODES, DEFAULTS.mode),
      fontFamily:  oneOf(storeGet(PREF_KEY.fontFamily, DEFAULTS.fontFamily), FONTS, DEFAULTS.fontFamily),
      fontSize:    clamp(Math.round(num(storeGet(PREF_KEY.fontSize, DEFAULTS.fontSize), DEFAULTS.fontSize)), FONT_MIN, FONT_MAX),
      lineHeight:  round2(clamp(num(storeGet(PREF_KEY.lineHeight, DEFAULTS.lineHeight), DEFAULTS.lineHeight), LH_MIN, LH_MAX)),
      width:       oneOf(storeGet(PREF_KEY.width, DEFAULTS.width), WIDTHS, DEFAULTS.width),
      align:       oneOf(storeGet(PREF_KEY.align, DEFAULTS.align), ALIGNS, DEFAULTS.align),
      theme:       oneOf(storeGet(PREF_KEY.theme, inheritedTheme()), THEMES, inheritedTheme()),
      paraSpacing: oneOf(storeGet(PREF_KEY.paraSpacing, DEFAULTS.paraSpacing), PARAS, DEFAULTS.paraSpacing),
      indent:      !!storeGet(PREF_KEY.indent, DEFAULTS.indent),
      letterSpacing: round2(clamp(num(storeGet(PREF_KEY.letterSpacing, DEFAULTS.letterSpacing), DEFAULTS.letterSpacing), LS_MIN, LS_MAX)),
      wordSpacing:   round2(clamp(num(storeGet(PREF_KEY.wordSpacing, DEFAULTS.wordSpacing), DEFAULTS.wordSpacing), WS_MIN, WS_MAX)),
      // Custom colours inherit alongside the custom theme itself, so a shell
      // set to custom does not open books in a stranger's palette.
      customBg:    hexColor(storeGet(PREF_KEY.customBg, appGet('app.customBg', DEFAULTS.customBg)), DEFAULTS.customBg),
      customFg:    hexColor(storeGet(PREF_KEY.customFg, appGet('app.customFg', DEFAULTS.customFg)), DEFAULTS.customFg),
      columns:     oneOf(num(storeGet(PREF_KEY.columns, DEFAULTS.columns), DEFAULTS.columns), COLS, DEFAULTS.columns),
      colGap:      clamp(Math.round(num(storeGet(PREF_KEY.colGap, DEFAULTS.colGap), DEFAULTS.colGap) / GAP_STEP) * GAP_STEP, GAP_MIN, GAP_MAX),
      brightness:  clamp(Math.round(num(storeGet(PREF_KEY.brightness, DEFAULTS.brightness), DEFAULTS.brightness)), BR_MIN, BR_MAX),
    };
    state.prefs = p;
    state.mode = p.mode;
    return p;
  }

  // The only place that touches the root element's presentation. One attribute
  // or custom-property write per knob; the stylesheet does the rest.
  function applyPrefs() {
    const p = state.prefs, r = dom.root;
    r.dataset.mode   = state.mode;
    r.dataset.theme  = effectiveTheme(p);
    r.dataset.font   = p.fontFamily;
    r.dataset.width  = p.width;
    r.dataset.para   = p.paraSpacing;
    r.dataset.indent = String(!!p.indent);
    r.dataset.cols   = String(p.columns);
    r.style.setProperty('--nv-colgap', colGap() + 'px');
    r.style.setProperty('--nv-dim', String((100 - p.brightness) / 100));
    r.style.setProperty('--nv-size', p.fontSize + 'px');
    r.style.setProperty('--nv-lh', String(p.lineHeight));
    r.style.setProperty('--nv-align', p.align);
    r.style.setProperty('--nv-track', p.letterSpacing + 'em');
    r.style.setProperty('--nv-word', p.wordSpacing + 'em');

    // Only the custom theme writes colours; the presets own theirs in the
    // stylesheet, and leaving these set would bleed the last custom pair into
    // whichever preset the reader switched to.
    if (p.theme === 'custom') {
      r.style.setProperty('--nv-bg', p.customBg);
      r.style.setProperty('--nv-fg', p.customFg);
      r.dataset.lum = luminance(p.customBg) < 0.4 ? 'dark' : 'light';
    } else {
      r.style.removeProperty('--nv-bg');
      r.style.removeProperty('--nv-fg');
      delete r.dataset.lum;
    }
  }

  // A face that has not downloaded yet lays out with fallback metrics, so a
  // layout computed now is provisional. Resolve once the real file is in, and
  // let the caller re-settle against it.
  //
  // Never rejects: a font that fails to load is a cosmetic problem, and the
  // fallback stack is already on screen.
  function fontReady(family) {
    if (!family || !document.fonts || typeof document.fonts.load !== 'function') {
      return Promise.resolve(false);
    }
    try {
      // The size is arbitrary but required by the shorthand grammar; `load`
      // matches on family and returns the faces it fetched.
      return Promise.all([
        document.fonts.load('400 1em "' + family + '"'),
        document.fonts.load('700 1em "' + family + '"'),
        document.fonts.load('italic 400 1em "' + family + '"'),
      ]).then(function () { return true; }, function () { return false; });
    } catch (e) { return Promise.resolve(false); }
  }

  // `relayout` is false for purely chromatic changes (theme), which cannot move
  // a single glyph and therefore must not pay for a repagination.
  function setPref(key, value, relayout) {
    if (state.prefs[key] === value) return;
    state.prefs[key] = value;
    storeSet(PREF_KEY[key], value);
    const anchor = relayout ? currentAnchor() : null;
    applyPrefs();
    syncSheet();
    if (!relayout) return;
    layout();
    settleLayout(anchor);
    if (key === 'fontFamily') settleWhenFontLands(value);
  }

  // Picking a bundled face lays out twice: once immediately against the
  // fallback, so the reader is never watching a frozen screen while a font
  // downloads, and once when the file lands and the metrics are real. The
  // anchor carries across both, so the sentence being read does not move.
  function settleWhenFontLands(fontValue) {
    const family = WEBFONTS[fontValue];
    if (!family) return;
    const token = ++fontToken;
    fontReady(family).then(function (loaded) {
      // A later change owns the layout now, or the reader has moved on.
      if (!loaded || !state.open || token !== fontToken) return;
      if (state.prefs.fontFamily !== fontValue) return;
      const a = currentAnchor();
      layout();
      settleLayout(a);
    });
  }

  function resetPrefs() {
    try { if (window.Store && state.series) window.Store.prefs.clearFor(state.series.id); } catch (e) {}
    const anchor = currentAnchor();
    const wasMode = state.mode;
    readPrefs();
    applyPrefs();
    syncSheet();
    if (state.mode !== wasMode) rebuildForMode(anchor);
    else layout();
    settleLayout(anchor);
    settleWhenFontLands(state.prefs.fontFamily);
  }

  function applyPrefsToAll() {
    try {
      if (!window.Store) return;
      const p = state.prefs;
      window.Store.prefs.set(PREF_KEY.mode, state.mode);
      Object.keys(PREF_KEY).forEach(function (k) {
        if (k !== 'mode') window.Store.prefs.set(PREF_KEY[k], p[k]);
      });
      if (state.series) window.Store.prefs.clearFor(state.series.id);
    } catch (e) { /* ignore */ }
    toast('Applied to all series');
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Block rendering — textContent only, always (§1.3, §7.1)
  // ─────────────────────────────────────────────────────────────────────────

  // Returns an element for every block, including ones whose payload we reject,
  // so that blockEls[i] always corresponds to blocks[i]. Anchors are indices;
  // silently dropping a block would shift every anchor after it.
  function renderBlock(b) {
    const t = b && typeof b === 'object' ? b.t : 'p';

    if (t === 'hr') return el('hr');

    if (t === 'img') {
      const fig = el('figure', 'nv-figure');
      const src = safeImageUrl(b.src);
      if (!src) { fig.classList.add('nv-img-failed'); return fig; }
      const img = el('img');
      // Lazy in the scrolling modes, where "near the viewport" means something
      // and deferring is a straight win. Eager in paged mode, where it is not:
      // an illustration on page 7 sits in a column translated far off-screen and
      // clipped, so it never intersects and a lazy image there would simply
      // never load. Pagination also needs the intrinsic height to place the
      // page break correctly, and guessing means repaginating on every arrival.
      img.loading = state.mode === 'paged' ? 'eager' : 'lazy';
      img.decoding = 'async';
      // The alt text becomes a visible caption when there is one, so the image
      // itself is left unlabelled — otherwise a screen reader announces the
      // same sentence twice, once for the img and once for the figcaption.
      img.alt = '';
      // A dead illustration should cost zero layout, not a broken-image glyph.
      // Settle first: a failed figure is display:none, and a hidden box has
      // no position to tell whether it was above or below the reader.
      img.addEventListener('error', function () { onImageSettled(fig); fig.classList.add('nv-img-failed'); }, { once: true });
      img.addEventListener('load', function () { onImageSettled(fig); }, { once: true });
      img.src = window.proxyImageUrl ? window.proxyImageUrl(src) : src;
      fig.appendChild(img);
      if (b.alt) fig.appendChild(el('figcaption', null, b.alt));
      return fig;
    }

    if (t === 'note') {
      // Deliberately not a <p>: `.nv-doc p` out-specifies `.nv-note` on
      // text-indent, so a note rendered as a paragraph would inherit the
      // first-line indent the stylesheet explicitly zeroes out.
      return el('aside', 'nv-note', blockTextOf(b));
    }

    if (t === 'blockquote') {
      const q = el('blockquote');
      q.appendChild(el('p', null, blockTextOf(b)));
      return q;
    }

    if (t === 'ul' || t === 'ol') {
      const list = el(t);
      const items = Array.isArray(b.items) ? b.items : [];
      items.forEach(function (i) { list.appendChild(el('li', null, String(i))); });
      return list;
    }

    // Everything else — including unknown types, per §1.3 — is a paragraph.
    const tag = BLOCK_TAGS[t] || 'p';
    return el(tag, null, blockTextOf(b));
  }

  function blockTextOf(b) { return b && b.c != null ? String(b.c) : ''; }

  // Late-loading images repaginate paged mode and shift scroll modes. Coalesce
  // them into one re-layout so a chapter of twenty plates does not thrash.
  //
  // In the scroll modes a plate that settles below the reader's line moves
  // nothing they can see, and restoring the anchor for it would snap the page
  // back to the start of the anchored line (a visible hitch mid auto-scroll,
  // where the next chapter's plates load just ahead of the reader). Only one
  // that settles above the line needs the correction.
  let imgSettleTimer = 0;
  let imgSettleAbove = false;
  let prefetchTimer = 0;
  function onImageSettled(fig) {
    if (!state.open) return;
    // A plate whose section was emptied or dropped before it finished has
    // nothing left to move.
    if (fig && !fig.isConnected) return;
    if (state.mode === 'paged' || !fig) imgSettleAbove = true;
    else {
      const line = dom.viewport.getBoundingClientRect().top + stagePadTop();
      if (fig.getBoundingClientRect().top < line) imgSettleAbove = true;
    }
    clearTimeout(imgSettleTimer);
    imgSettleTimer = setTimeout(function () {
      if (!state.open) return;
      const above = imgSettleAbove;
      imgSettleAbove = false;
      if (!above) { updateChrome(); return; }
      const anchor = currentAnchor();
      layout();
      settleLayout(anchor);
    }, 120);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Section building
  // ─────────────────────────────────────────────────────────────────────────

  function makeEntry(data) {
    return {
      chapter: data.chapter,
      blocks: data.blocks,
      wordCount: data.wordCount,
      section: null,
      blockEls: [],
      divider: null,
      collapsed: false,
      height: 0,
      refilling: false,   // an evicted spacer's async re-load is in flight
    };
  }

  function buildSection(entry, indexInStack) {
    const sec = el('section', 'nv-section');
    sec.dataset.chapterId = entry.chapter.id;
    sec.setAttribute('aria-label', chapterLabel(entry.chapter));

    // Infinite mode divides chapters with a rule; it is also the element the
    // IntersectionObserver watches to decide which chapter the reader is in.
    if (state.mode === 'infinite') {
      const div = el('div', 'nv-divider');
      div.appendChild(el('span', null, chapterLabel(entry.chapter)));
      div.dataset.chapterId = entry.chapter.id;
      sec.appendChild(div);
      entry.divider = div;
    } else {
      entry.divider = null;
    }

    entry.section = sec;

    if (entry.collapsed) {
      // Windowed out: an empty box of exactly the height the prose occupied.
      sec.classList.add('nv-collapsed');
      sec.style.height = entry.height + 'px';
      entry.blockEls = [];
      return sec;
    }

    fillSection(entry);
    return sec;
  }

  // Does the prose open with a heading that names the chapter? Matches the
  // exact title and the usual variants around it ("Chapter 3: The Fall" for a
  // title of "The Fall", or the reverse).
  function openingTitleHeading(first, chapter) {
    if (!first || !/^h[1-3]$/.test(first.t) || !chapter || !chapter.title) return false;
    const text = blockTextOf(first).trim().toLowerCase();
    const title = String(chapter.title).trim().toLowerCase();
    if (!text || !title) return false;
    return text.indexOf(title) !== -1 || title.indexOf(text) !== -1;
  }

  // Everything inside a section except the divider, which the caller owns
  // because it doubles as the IntersectionObserver target and must survive
  // collapse/expand cycles.
  function fillSection(entry) {
    const sec = entry.section;

    if (state.mode === 'chapter') sec.appendChild(chapterNav(entry, true));

    // Skip our own title when the prose already opens with the same heading —
    // otherwise every chapter starts by saying its name twice.
    const first = entry.blocks[0];
    const dupTitle = first && (first.t === 'h2' || first.t === 'h3') && entry.chapter.title &&
      blockTextOf(first).trim().toLowerCase() === String(entry.chapter.title).trim().toLowerCase();
    // With titles hidden, the prose's own opening heading is the spoiler: it
    // stays in the DOM (block indices are load-bearing for progress, voice and
    // thoughts) but is not shown, and our number-only heading stands in.
    const hideFirst = titlesHidden() && openingTitleHeading(first, entry.chapter);
    if (!dupTitle || hideFirst) {
      const h = el('div', 'nv-chapter-title', chapterLabel(entry.chapter));
      h.setAttribute('role', 'heading');
      h.setAttribute('aria-level', '2');
      sec.appendChild(h);
    }

    entry.blockEls = new Array(entry.blocks.length);
    if (!entry.blocks.length) {
      sec.appendChild(el('p', 'nv-empty', 'This chapter has no text.'));
    } else {
      for (let i = 0; i < entry.blocks.length; i++) {
        const node = renderBlock(entry.blocks[i]);
        node.dataset.b = String(i);
        if (i === 0 && hideFirst) node.classList.add('nv-spoiler-hidden');
        entry.blockEls[i] = node;
        sec.appendChild(node);
      }
    }

    const idx = chapterIndexOf(entry.chapter.id);
    const isLast = idx >= 0 && idx === state.chapters.length - 1;

    if (state.mode === 'chapter') {
      sec.appendChild(chapterNav(entry, false));
      if (isLast) {
        sec.appendChild(el('div', 'nv-end', 'You have reached the end of this series.'));
        // Book end, in place (§2.7): the quiet CTA directly under the end
        // marker. Rendered only when window.Thoughts exists.
        appendThoughtsCta(sec, entry, 'book');
      } else if (chapterPromptOn()) {
        // Per-chapter cadence is opt-in (thoughts.chapterPrompt, default off):
        // a smaller text-button after the bottom chapter nav.
        appendThoughtsCta(sec, entry, 'chapter');
      }
    } else if (state.mode === 'infinite' && isLast) {
      sec.appendChild(el('div', 'nv-end', 'You have reached the end of this series.'));
      appendThoughtsCta(sec, entry, 'book');
    }
  }

  // Strip a section back to just its divider (if any).
  function emptySection(entry) {
    const sec = entry.section;
    if (!sec) return;
    const keep = entry.divider;
    let node = sec.lastChild;
    while (node) {
      const prev = node.previousSibling;
      if (node !== keep) sec.removeChild(node);
      node = prev;
    }
    entry.blockEls = [];
  }

  // The chapter ornament: a diamond flanked by two small ones, between
  // two lens-and-blade strokes that fade outward (the home page crown, drawn
  // small). Rebuilt as DOM; static and author-controlled, no catalogue data
  // reaches these attributes. Each copy gets its own gradient ids, since a
  // url(#id) that resolves to a hidden copy paints nothing.
  const SVG_NS = 'http://www.w3.org/2000/svg';   // also used by the auto-scroll icons
  let ornGradSeq = 0;

  // A lens from x0 to x1, widest (half-height h) at xm, on centre line c.
  function lensPath(x0, xm, x1, h, c) {
    const q1 = (x0 + xm) / 2, q2 = (xm + x1) / 2, k = h * 0.62;
    return 'M' + x0 + ' ' + c + ' Q' + q1 + ' ' + (c - k) + ' ' + xm + ' ' + (c - h) +
      ' Q' + q2 + ' ' + (c - k) + ' ' + x1 + ' ' + c + ' Q' + q2 + ' ' + (c + k) + ' ' +
      xm + ' ' + (c + h) + ' Q' + q1 + ' ' + (c + k) + ' ' + x0 + ' ' + c + 'Z';
  }

  function svgEl(tag, attrs) {
    const n = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }

  // One fading lens-and-blade stroke, drawn for the right side (inner end at
  // x=0) and stretched to whatever width the flex row gives it.
  function ornStroke(mirrored) {
    const svg = svgEl('svg', {
      'class': 'nv-orn-stroke' + (mirrored ? ' nv-orn-stroke--mirror' : ''),
      viewBox: '0 0 1000 6', height: '6', preserveAspectRatio: 'none', 'aria-hidden': 'true',
    });
    const id = 'nv-orn-g' + (ornGradSeq++);
    const g = svgEl('linearGradient', { id: id, gradientUnits: 'userSpaceOnUse', x1: '0', y1: '0', x2: '1000', y2: '0' });
    [[0, 1], [0.45, 0.7], [1, 0]].forEach(function (st) {
      g.appendChild(svgEl('stop', { offset: String(st[0]), 'stop-color': 'currentColor', 'stop-opacity': String(st[1]) }));
    });
    const defs = svgEl('defs', {});
    defs.appendChild(g);
    svg.appendChild(defs);
    // Lens then blade, tips overlapping a touch so they read as one stroke.
    svg.appendChild(svgEl('path', { d: lensPath(0, 150, 390, 2.6, 3), fill: 'url(#' + id + ')' }));
    svg.appendChild(svgEl('path', { d: lensPath(370, 560, 1000, 1.5, 3), fill: 'url(#' + id + ')' }));
    return svg;
  }

  // The legs stretch and the diamonds never scale, so the ornament keeps its
  // proportions in a narrow nav row. The gap between each leg and the small
  // diamonds matches the gap between the diamonds themselves.
  function geometricRule() {
    const wrap = el('div', 'nv-orn');
    wrap.setAttribute('aria-hidden', 'true');
    const dia = svgEl('svg', {
      'class': 'nv-orn-dia', width: '70', height: '16', viewBox: '0 0 70 16',
      fill: 'currentColor', 'aria-hidden': 'true',
    });
    dia.appendChild(svgEl('path', { d: 'M14 4.6L17.4 8L14 11.4L10.6 8Z', opacity: '0.65' }));
    dia.appendChild(svgEl('path', { d: 'M35 1L42 8L35 15L28 8Z' }));
    dia.appendChild(svgEl('path', { d: 'M56 4.6L59.4 8L56 11.4L52.6 8Z', opacity: '0.65' }));
    wrap.append(ornStroke(true), dia, ornStroke(false));
    return wrap;
  }

  // A short, sharp arrowhead (a diamond with its back notched in); dir -1
  // points left, 1 right.
  function arrowhead(dir) {
    const svg = svgEl('svg', {
      width: '12', height: '16', viewBox: '0 0 12 16',
      fill: 'currentColor', 'aria-hidden': 'true', 'class': 'nv-chnav-arrow',
    });
    svg.appendChild(svgEl('path', {
      d: dir > 0 ? 'M1.5 0.5L11.5 8L1.5 15.5L5.5 8Z'
                 : 'M10.5 0.5L0.5 8L10.5 15.5L6.5 8Z',
    }));
    return svg;
  }

  // The bottom chapter nav: arrowheads either side of the ornament,
  // drawn from the novel reader's own tokens so it follows every theme.
  function chapterNav(entry, top) {
    const idx = chapterIndexOf(entry.chapter.id);

    // At the head of a chapter the ornament is decoration, not navigation: the
    // reader has just arrived, and the footer already carries prev/next.
    if (top) {
      const rule = el('div', 'nv-rule nv-rule-top');
      rule.setAttribute('aria-hidden', 'true');
      rule.appendChild(geometricRule());
      return rule;
    }

    const nav = el('nav', 'nv-chnav');
    nav.setAttribute('aria-label', 'Chapter navigation');

    const prev = el('button', 'nv-chnav-btn');
    prev.appendChild(arrowhead(-1));
    const mid = el('div', 'nv-chnav-mid');
    mid.setAttribute('aria-hidden', 'true');
    mid.appendChild(geometricRule());
    const next = el('button', 'nv-chnav-btn');
    next.appendChild(arrowhead(1));

    prev.type = next.type = 'button';
    prev.setAttribute('aria-label', 'Previous chapter');
    next.setAttribute('aria-label', 'Next chapter');
    prev.title = 'Previous chapter';
    next.title = 'Next chapter';
    prev.disabled = idx <= 0;
    next.disabled = idx < 0 || idx >= state.chapters.length - 1;

    // An explicit "previous chapter" lands at its beginning; only *paging*
    // backwards off the first page lands at the previous chapter's end.
    prev.addEventListener('click', function () { goChapter(-1, 'start'); });
    next.addEventListener('click', function () { goChapter(1, 'start'); });

    nav.append(prev, mid, next);
    return nav;
  }

  // ── "Depart your thoughts" CTAs (PLAN7 §2.7) ─────────────────────────────
  //
  // Guarded end to end: with js/thoughts.js deleted the buttons are simply
  // never rendered (§0.5). They are appended AFTER the block list and never
  // enter blockEls — anchor indices are sacred, and scrollPct's end-of-prose
  // measure walks blockEls, so the geometry is untouched by their presence.

  function thoughtsAvailable() {
    return !!(window.Thoughts && typeof window.Thoughts.open === 'function');
  }

  // thoughts.chapterPrompt is thoughts-owned and global; off is the default.
  function chapterPromptOn() {
    try { return !!(window.Store && window.Store.prefs.get('thoughts.chapterPrompt', false)); }
    catch (e) { return false; }
  }

  function appendThoughtsCta(sec, entry, kind) {
    if (!thoughtsAvailable()) return;
    const isBook = kind === 'book';
    const btn = el('button', 'nv-thoughts-cta' + (isBook ? '' : ' nv-thoughts-cta-sm'),
      'Depart your thoughts');
    btn.type = 'button';
    btn.addEventListener('click', function () {
      if (!thoughtsAvailable() || !state.series) return;
      window.Thoughts.open({
        seriesId: state.series.id,
        seriesTitle: state.series.title || null,
        chapterId: isBook ? null : entry.chapter.id,
        chapterTitle: isBook ? null : (entry.chapter.title || null),
        kind: kind,
      });
    });
    sec.appendChild(btn);
  }

  function chapterIndexOf(id) {
    for (let i = 0; i < state.chapters.length; i++) if (state.chapters[i].id === id) return i;
    return -1;
  }

  function entryFor(id) {
    for (let i = 0; i < state.stack.length; i++) if (state.stack[i].chapter.id === id) return state.stack[i];
    return null;
  }

  function currentEntry() {
    const ch = state.chapters[state.chIndex];
    return (ch && entryFor(ch.id)) || state.stack[0] || null;
  }

  function renderStack() {
    dom.doc.textContent = '';
    for (let i = 0; i < state.stack.length; i++) {
      dom.doc.appendChild(buildSection(state.stack[i], i));
    }
    if (state.mode === 'infinite') {
      dom.doc.appendChild(dom.tail);
      observeInfinite();
    } else {
      teardownInfiniteObservers();
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Layout
  // ─────────────────────────────────────────────────────────────────────────

  function layout() {
    if (!state.open) return;
    layoutCount++;               // diagnostics only — tests assert batch relayouts
    if (state.mode === 'paged') paginate();
    else {
      const d = dom.doc.style;
      d.height = ''; d.columnWidth = ''; d.columnCount = ''; d.columnGap = ''; d.transform = '';
      state.pageCount = 1;
      state.page = 0;
    }
    updateChrome();
  }

  // CSS multi-column pagination. column-width == the measured column box makes
  // the browser lay out exactly one visible column; the rest of the chapter
  // overflows to the right, is clipped by .nv-measure, and we translate the
  // track to bring a given page into view.
  function paginate() {
    const w = Math.max(1, dom.measure.clientWidth);
    const h = Math.max(1, dom.measure.clientHeight);
    state.colW = w;

    const d = dom.doc.style;
    d.height = h + 'px';
    // Two columns: each is (w - gap) / 2 wide, so a pair plus one gap is still
    // exactly one page step and every page-maths below is unchanged.
    if (state.prefs.columns === 2) { d.columnWidth = 'auto'; d.columnCount = '2'; }
    else { d.columnWidth = w + 'px'; d.columnCount = ''; }
    d.columnGap = colGap() + 'px';
    // Hand the column height to the stylesheet so an illustration can never be
    // taller than the page it has to fit on. Leave room for a caption.
    dom.root.style.setProperty('--nv-colh', Math.max(120, h - 28) + 'px');

    const step = w + colGap();
    // Reading scrollWidth forces the reflow we need before measuring.
    let total = dom.doc.scrollWidth;
    // scrollWidth on an overflow:visible multicol has been unreliable across
    // engines; the far edge of the last laid-out box is a second opinion that
    // costs one rect read.
    const lastEl = lastLaidOutElement();
    if (lastEl) {
      const docRect = dom.doc.getBoundingClientRect();
      total = Math.max(total, lastEl.getBoundingClientRect().right - docRect.left);
    }
    state.pageCount = Math.max(1, Math.ceil((total - 1) / step));
    state.page = clamp(state.page, 0, state.pageCount - 1);
    setTranslate(-state.page * step, false);
  }

  function lastLaidOutElement() {
    const sec = dom.doc.lastElementChild;
    if (!sec) return null;
    return sec.lastElementChild || sec;
  }

  function pageStep() { return state.colW + colGap(); }

  // A single column keeps the fixed gutter: it only ever sits between pages,
  // where nobody sees it. The reader's gap is the one inside a spread.
  function colGap() { return state.prefs.columns === 2 ? state.prefs.colGap : COL_GAP; }

  // App-wide "Page turn animation" switch (Settings and the Aa sheet). Read at
  // each turn, so a change applies to the very next page with no re-render.
  const PROGRESS_KEY = 'reader.showProgress';
  function showProgressOn() { return appGet(PROGRESS_KEY, true) !== false; } // on unless turned off
  function applyProgressPref() {
    if (!dom.root) return;
    dom.root.classList.toggle('nv-progress-off', !showProgressOn());
    if (state.open) updateChrome();
  }

  const ANIMATE_KEY = 'reader.pageAnimation';
  function pageAnimationOn() { return appGet(ANIMATE_KEY, false) === true; } // off unless turned on

  function setTranslate(x, animate) {
    if (animate && pageAnimationOn() && !prefersReducedMotion()) {
      dom.doc.classList.add('nv-animate');
      clearTimeout(turnTimer);
      turnTimer = setTimeout(function () { dom.doc.classList.remove('nv-animate'); }, TURN_MS);
    } else {
      dom.doc.classList.remove('nv-animate');
    }
    dom.doc.style.transform = 'translate3d(' + x + 'px, 0, 0)';
  }

  function gotoPage(p, animate) {
    const next = clamp(p, 0, state.pageCount - 1);
    state.page = next;
    setTranslate(-next * pageStep(), animate !== false);
    syncPosition();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Anchors — the heart of position preservation
  // ─────────────────────────────────────────────────────────────────────────

  function textLengthOf(el) {
    let n = 0;
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = w.nextNode())) n += node.nodeValue.length;
    return n;
  }

  // A DOMRect for one character inside an element, or null if it has no box
  // (collapsed whitespace, a hidden node). Ranges are the only way to ask the
  // engine "where did this character actually end up".
  function rectAtChar(root, idx) {
    if (!root) return null;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let seen = 0, node;
    while ((node = w.nextNode())) {
      const len = node.nodeValue.length;
      if (seen + len > idx) {
        const off = clamp(idx - seen, 0, Math.max(0, len - 1));
        const r = document.createRange();
        try {
          r.setStart(node, off);
          r.setEnd(node, Math.min(len, off + 1));
        } catch (e) { return null; }
        const rects = r.getClientRects();
        if (rects.length) return rects[0];
        const b = r.getBoundingClientRect();
        return (b.width || b.height) ? b : null;
      }
      seen += len;
    }
    return null;
  }

  // Binary search for the first character whose rect satisfies `test`. The test
  // is monotonic in reading order for both modes (columns increase to the
  // right, lines increase downward), which is what makes this legal.
  function firstCharMatching(el, test) {
    const total = textLengthOf(el);
    if (total <= 1) return 0;
    let lo = 0, hi = total - 1, best = 0, found = false;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = rectAtChar(el, mid);
      if (r && test(r)) { best = mid; found = true; hi = mid - 1; }
      else lo = mid + 1;
    }
    return found ? best : 0;
  }

  function anchorOf(entry, blockIdx, charInBlock) {
    return {
      chapterId: entry ? entry.chapter.id : state.anchor.chapterId,
      blockIdx: blockIdx | 0,
      charInBlock: charInBlock | 0,
    };
  }

  // Where is the reader right now? Dispatches on mode; both branches answer in
  // the same content-model coordinates.
  function captureAnchor() {
    if (!state.open || !state.stack.length) return null;
    return state.mode === 'paged' ? capturePaged() : captureScroll();
  }

  function capturePaged() {
    const docRect = dom.doc.getBoundingClientRect();
    const start = state.page * pageStep();
    const end = start + state.colW;
    const entry = state.stack[0];
    if (!entry) return null;
    for (let i = 0; i < entry.blockEls.length; i++) {
      const node = entry.blockEls[i];
      if (!node) continue;
      const r = node.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      const x0 = r.left - docRect.left, x1 = r.right - docRect.left;
      // A block that spans several columns reports one rect covering all of
      // them, so overlap — not containment — is the right test.
      if (x1 > start + 1 && x0 < end - 1) {
        const ch = firstCharMatching(node, function (cr) {
          return (cr.left - docRect.left) >= start - 1;
        });
        return anchorOf(entry, i, ch);
      }
    }
    return anchorOf(entry, 0, 0);
  }

  function captureScroll() {
    const top = dom.viewport.getBoundingClientRect().top + stagePadTop();
    // If the fold sits inside a collapsed spacer we genuinely cannot say where
    // the reader is — the text is not in the DOM. Returning the first live
    // entry's opening block would be a confident lie, and because the caller
    // persists what we return, it would overwrite a real furthest-read position
    // with block 0. Keep the previous anchor instead; the next scroll into live
    // content re-establishes it honestly.
    for (let s = 0; s < state.stack.length; s++) {
      const e = state.stack[s];
      if (!e.collapsed || !e.section) continue;
      const r = e.section.getBoundingClientRect();
      if (r.top <= top + 1 && r.bottom > top + 1) return state.anchor;
    }
    for (let s = 0; s < state.stack.length; s++) {
      const entry = state.stack[s];
      if (entry.collapsed || !entry.section) continue;
      const sr = entry.section.getBoundingClientRect();
      if (sr.bottom <= top + 1) continue;        // entirely above the fold
      for (let i = 0; i < entry.blockEls.length; i++) {
        const node = entry.blockEls[i];
        if (!node) continue;
        const r = node.getBoundingClientRect();
        if (!r.width && !r.height) continue;
        if (r.bottom > top + 1) {
          const ch = firstCharMatching(node, function (cr) { return cr.bottom > top + 1; });
          return anchorOf(entry, i, ch);
        }
      }
      return anchorOf(entry, 0, 0);
    }
    const last = state.stack[state.stack.length - 1];
    return last ? anchorOf(last, Math.max(0, last.blockEls.length - 1), 0) : null;
  }

  // The reader's cursor, for code that is about to change the layout under it.
  //
  // Deliberately the *stored* anchor rather than a fresh geometric read. Layout
  // operations chain — four taps on "larger text" is four of them — and a
  // capture between each one re-reads the anchor off the page it was just
  // restored onto. Since restore only guarantees the character is *on* the
  // page, not at its top, that capture keeps snapping back to whichever block
  // owns the top, and the reader drifts a block backwards per tap. Only
  // syncPosition(), which runs when the reader actually moves, may re-capture.
  function currentAnchor() {
    if (state.anchor && state.anchor.chapterId) return state.anchor;
    return captureAnchor() || state.anchor;
  }

  function stagePadTop() {
    // The chrome floats over the prose, so this padding is constant — but it is
    // expressed in rem + env() and only the engine knows what that resolves to.
    // getComputedStyle forces a style resolution, and syncPosition() asks for
    // this on every scroll frame. Cached, and dropped by settleLayout(), which
    // is what runs when the layout this describes has changed.
    if (stagePadCache >= 0) return stagePadCache;
    const v = parseFloat(getComputedStyle(dom.stage).paddingTop);
    stagePadCache = Number.isFinite(v) ? v : 0;
    return stagePadCache;
  }

  // The viewport-space rect the anchor points at, or null when the anchor's
  // chapter is not currently rendered.
  function anchorRect(anchor) {
    if (!anchor) return null;
    const entry = entryFor(anchor.chapterId) || state.stack[0];
    if (!entry || entry.collapsed) return entry && entry.section ? entry.section.getBoundingClientRect() : null;
    const node = entry.blockEls[clamp(anchor.blockIdx, 0, Math.max(0, entry.blockEls.length - 1))];
    if (!node) return entry.section ? entry.section.getBoundingClientRect() : null;
    if (anchor.charInBlock > 0) {
      const r = rectAtChar(node, anchor.charInBlock);
      if (r) return r;
    }
    return node.getBoundingClientRect();
  }

  function restoreAnchor(anchor) {
    if (!anchor || !state.open) return;
    state.anchor = anchor;
    const rect = anchorRect(anchor);
    if (!rect) return;

    if (state.mode === 'paged') {
      const docRect = dom.doc.getBoundingClientRect();
      const x = rect.left - docRect.left;
      state.page = clamp(Math.floor((x + 1) / pageStep()), 0, state.pageCount - 1);
      setTranslate(-state.page * pageStep(), false);
    } else {
      const want = dom.viewport.getBoundingClientRect().top + stagePadTop();
      // At the very start of a chapter, line up the section itself rather than
      // its first paragraph, so the chapter-head ornament above the prose sits
      // inside the padded area and not under the status bar or Dynamic Island.
      const entry = (state.mode === 'chapter' && anchor.blockIdx === 0 && !(anchor.charInBlock > 0))
        ? entryFor(anchor.chapterId) : null;
      const top = entry && entry.section && !entry.collapsed
        ? Math.min(rect.top, entry.section.getBoundingClientRect().top)
        : rect.top;
      const delta = top - want;
      if (Math.abs(delta) > 0.5) {
        dom.viewport.scrollTop = clamp(
          dom.viewport.scrollTop + delta,
          0,
          Math.max(0, dom.viewport.scrollHeight - dom.viewport.clientHeight)
        );
        suppressSync(250);
      }
    }
  }

  // Called right AFTER one of our own scrollTop writes, so the scroll event it
  // fires does not re-capture the anchor off the position we just restored.
  // Only that echo is swallowed: a frame where the viewport has moved off the
  // value we wrote is the reader scrolling, and it must sync. A blanket time
  // window also ate the reader's own frames, the anchor went stale, and in
  // endless mode the next window shift resized .nv-measure, whose resize
  // settle restored that stale anchor and re-armed the window: a scroll-back
  // loop the reader could not get out of.
  function suppressSync(ms) {
    state.suppressSyncUntil = Date.now() + ms;
    state.suppressSyncTop = dom.viewport.scrollTop;
  }
  function syncSuppressed() {
    return Date.now() < state.suppressSyncUntil
      && Math.abs(dom.viewport.scrollTop - state.suppressSyncTop) < 1;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Character offsets ↔ Progress
  // ─────────────────────────────────────────────────────────────────────────

  function prefixChars(entry, blockIdx) {
    let n = 0;
    const lim = Math.min(blockIdx, entry.blocks.length);
    for (let i = 0; i < lim; i++) n += blockText(entry.blocks[i]).length + 1;
    return n;
  }

  function totalChars(entry) {
    if (entry._chars == null) {
      let n = 0;
      for (let i = 0; i < entry.blocks.length; i++) n += blockText(entry.blocks[i]).length + 1;
      entry._chars = Math.max(1, n);
    }
    return entry._chars;
  }

  function charOffsetOf(entry, anchor) {
    if (!entry) return 0;
    return prefixChars(entry, anchor.blockIdx) + Math.max(0, anchor.charInBlock);
  }

  function anchorFromResume(entry, r) {
    const bi = clamp(num(r && r.blockIdx, 0) | 0, 0, Math.max(0, entry.blocks.length - 1));
    const want = num(r && r.charOffset, 0);
    let ch = want - prefixChars(entry, bi);
    if (!(ch >= 0)) ch = 0;
    ch = Math.min(ch, blockText(entry.blocks[bi] || null).length);
    return { chapterId: entry.chapter.id, blockIdx: bi, charInBlock: ch | 0 };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Chrome
  // ─────────────────────────────────────────────────────────────────────────

  // The chapter the *anchor* lives in. In endless mode the IntersectionObserver
  // and the anchor can disagree for a frame around a boundary; anything derived
  // from the anchor (offsets, percentages) has to use the anchor's own chapter
  // or the persisted record contradicts itself.
  function anchorEntry() {
    return entryFor(state.anchor.chapterId) || currentEntry();
  }

  // How far through the chapter the reader is, as a fraction.
  //
  // The obvious measure — the character offset of the anchor — is wrong at the
  // end, and visibly so: the anchor is the character at the *top* of the
  // viewport, so when the chapter's last line is on screen the anchor is still
  // a full screenful short of the end. On a phone that caps a finished chapter
  // at ~88%. The bar could never fill, and `completed` (which gates advancing
  // to the next chapter on resume) could never fire.
  //
  // So measure the scroll position within the chapter's scrollable range, the
  // way a scrollbar does: 0 when the chapter's first line is at the top of the
  // viewport, 1 when its last line is at the bottom. The end mark is the last
  // *prose* block rather than the section box, so 100% means "you can see the
  // last line", not "you can see the next-chapter buttons".
  //
  // Returns null when the geometry cannot be trusted (not laid out yet, or the
  // chapter is a collapsed spacer); the caller falls back to the character
  // measure, which is a fine approximation everywhere except the last screen.
  function scrollPct(entry) {
    if (!entry || entry.collapsed || !entry.section || !dom.viewport || !dom.stage) return null;
    const vh = dom.viewport.clientHeight;
    if (!(vh > 0)) return null;

    const secRect = entry.section.getBoundingClientRect();
    if (!secRect.height) return null;

    // The readable band is the viewport minus the chrome insets. .nv-stage
    // carries exactly that padding, so at maximum scroll the last line comes to
    // rest on readBottom — measuring against the raw viewport edge instead would
    // leave the bar a footer's height short of full on every chapter.
    const cs = getComputedStyle(dom.stage);
    const padTop = parseFloat(cs.paddingTop) || 0;
    const padBottom = parseFloat(cs.paddingBottom) || 0;
    const readH = vh - padTop - padBottom;
    if (!(readH > 0)) return null;

    // The end of the prose, not the end of the section box.
    let endBottom = secRect.bottom;
    const els = entry.blockEls;
    if (els && els.length) {
      for (let i = els.length - 1; i >= 0; i--) {
        if (els[i]) { endBottom = els[i].getBoundingClientRect().bottom; break; }
      }
    }

    const span = (endBottom - secRect.top) - readH;
    // The whole chapter fits in one screen: there is nothing left to read.
    if (!(span > 0)) return 1;

    const readTop = dom.viewport.getBoundingClientRect().top + padTop;
    return clamp((readTop - secRect.top) / span, 0, 1);
  }

  function updateChrome() {
    if (!state.open) return;
    const entry = anchorEntry();
    const ch = entry ? entry.chapter : state.chapters[state.chIndex];

    // Assigning textContent replaces the text node even when the string is
    // identical, and this runs on every scroll frame.
    const titleText = (state.series && state.series.title) || 'Reading';
    if (dom.title.textContent !== titleText) dom.title.textContent = titleText;
    const subtitleText = chapterLabel(ch);
    if (dom.subtitle.textContent !== subtitleText) dom.subtitle.textContent = subtitleText;

    const idx = ch ? chapterIndexOf(ch.id) : -1;
    dom.prevCh.disabled = idx <= 0;
    dom.nextCh.disabled = idx < 0 || idx >= state.chapters.length - 1;

    // Progress within the current chapter. Paged mode counts pages because that
    // is the unit the reader can see; the scroll modes count characters.
    let pct, position;
    if (state.mode === 'paged') {
      pct = state.pageCount > 0 ? (state.page + 1) / state.pageCount : 0;
      position = 'Page ' + (state.page + 1) + ' / ' + state.pageCount;
    } else {
      const geo = scrollPct(entry);
      if (geo != null) {
        pct = geo;
      } else {
        const t = entry ? totalChars(entry) : 1;
        pct = entry ? clamp(charOffsetOf(entry, state.anchor) / t, 0, 1) : 0;
      }
      position = Math.round(pct * 100) + '%';
    }
    state.pct = pct;

    const words = entry ? entry.wordCount : 0;
    const left = Math.max(0, Math.round(words * (1 - pct)));
    const mins = left > 0 ? Math.max(1, Math.round(left / WPM)) : 0;

    // Visually three columns separated by flex gap; for a screen reader that is
    // one run-on string, so the labels and commas are supplied out-of-band.
    // .nv-sr-only is absolutely positioned, so it costs no flex gap.
    // Six nodes rebuilt per scroll frame, for three values that change at most
    // a hundred times a chapter. Rebuild only when one of them actually moved.
    const showProg = showProgressOn();
    const statusKey = idx + '/' + state.chapters.length + '|' + (showProg ? position + '|' + mins : '-');
    const pickerLabel = idx >= 0
      ? 'Chapter ' + (idx + 1) + ' of ' + state.chapters.length + ', choose a chapter'
      : 'Choose a chapter';
    if (dom.statusBtn.getAttribute('aria-label') !== pickerLabel) dom.statusBtn.setAttribute('aria-label', pickerLabel);
    if (dom.statusLine.dataset.k !== statusKey) {
      dom.statusLine.dataset.k = statusKey;
      dom.statusLine.textContent = '';
      if (idx >= 0) {
        dom.statusLine.append(
          el('span', 'nv-sr-only', 'Chapter '),
          el('span', null, (idx + 1) + ' / ' + state.chapters.length),
          el('span', 'nv-sr-only', ', ')
        );
      }
      if (!showProg && idx < 0) dom.statusLine.append(el('span', null, 'Chapters'));
      if (showProg) {
        dom.statusLine.append(
          el('b', null, position),
          el('span', 'nv-sr-only', ', '),
          el('span', null, mins > 0 ? mins + ' min left' : 'Finished')
        );
      }
    }

    dom.bar.style.setProperty('--nv-pct', String(round4(pct)));
    dom.bar.setAttribute('aria-valuenow', String(Math.round(pct * 100)));
  }

  function round4(n) { return Math.round(n * 10000) / 10000; }

  function chromeHidden() {
    return !!(dom.root && dom.root.classList.contains('nv-chrome-hidden'));
  }

  function toggleChrome(force) {
    const hide = force === undefined ? !chromeHidden() : !!force;
    dom.root.classList.toggle('nv-chrome-hidden', hide);
    liftChrome(true);
    // One call covers both directions: arming is a no-op while the chrome is
    // already away, and a countdown the moment it is back.
    armImmersive();
    voiceNotify('chrome', { hidden: hide });
  }

  // ── Chapter-end lift ──────────────────────────────────────────────────────
  //
  // In the scroll modes the chapter runs to the bottom of the screen: the
  // stage keeps only the safe area under the < | ◆ | > nav. Reserving the
  // footer's height there all the time left a dead band under every chapter.
  //
  // Instead .nv-lift, an empty block after the stage, is as tall as the chrome
  // covers while the chrome is up, and 0 while it is away. When the chrome
  // comes up near the end, the page also scrolls by exactly the part of the
  // nav the footer would cover, so the text looks pushed up by the footer.
  //
  // The footer, header and auto-scroll bar are moved by the same frame loop as
  // the spacer and the scroll, with the same curve. Left to their own CSS
  // transition they run on a different clock and visibly pull ahead of the
  // text. Paged mode keeps the CSS transition: nothing scrolls there.

  const LIFT_MS = 280;
  const LIFT_GAP = 8;   // px kept between the nav and the auto-scroll bar

  function liftDriven() { return !!(dom.lift && state.mode !== 'paged'); }

  // The spacer height the current chrome needs when it is shown. It is the
  // footer's own height, so at the end of a chapter the text travels exactly
  // as far as the footer does and the nav rests on the footer the way it
  // rested on the screen's bottom edge. The auto-scroll bar sits higher than
  // the footer, so with it open the spacer grows to clear the bar instead.
  function liftTarget() {
    if (!dom.footer || !dom.root) return 0;
    let h = dom.footer.offsetHeight;
    if (asBarOpen && dom.asBar && dom.asBar.offsetParent === dom.root) {
      const padB = parseFloat(getComputedStyle(dom.stage).paddingBottom) || 0;
      h = Math.max(h, dom.root.clientHeight - dom.asBar.offsetTop - padB + LIFT_GAP);
    }
    return Math.max(0, Math.round(h));
  }

  function liftEase(k) { return 1 - Math.pow(1 - k, 3); }

  // Place the chrome at `p` (0 hidden, 1 shown) without its CSS transition.
  function placeChrome(p) {
    const q = 1 - p;
    if (dom.header) {
      dom.header.style.transition = 'none';
      dom.header.style.transform = 'translate3d(0,' + (-q * dom.header.offsetHeight) + 'px,0)';
      dom.header.style.opacity = String(p);
    }
    if (dom.footer) {
      dom.footer.style.transition = 'none';
      dom.footer.style.transform = 'translate3d(0,' + (q * dom.footer.offsetHeight) + 'px,0)';
      dom.footer.style.opacity = String(p);
    }
    if (dom.asBar && asBarOpen) {
      dom.asBar.style.transition = 'none';
      dom.asBar.style.transform = 'translateX(-50%) translateY(' + (q * 100) + 'px)';
      dom.asBar.style.opacity = String(p);
    }
  }

  // Hand the chrome back to the stylesheet. The class already matches where
  // the loop left it, so dropping the inline values starts no transition.
  function releaseChrome() {
    [dom.header, dom.footer, dom.asBar].forEach(function (n) {
      if (!n) return;
      n.style.transform = '';
      n.style.opacity = '';
      n.style.transition = '';
    });
  }

  // Bring the spacer (and, when animating, the chrome) to match the current
  // chrome state. `animate` false snaps, for layout passes and mode changes.
  function liftChrome(animate) {
    if (!dom.lift) return;
    if (liftRaf) { cancelAnimationFrame(liftRaf); liftRaf = 0; }
    const shown = !chromeHidden();
    const p1 = shown ? 1 : 0;

    if (!liftDriven()) {
      dom.lift.style.height = '0px';
      releaseChrome();
      liftProg = p1;
      return;
    }

    const v = dom.viewport;
    const to = shown ? liftTarget() : 0;
    const from = dom.lift.offsetHeight;
    const p0 = liftProg < 0 ? p1 : liftProg;
    let reduce = false;
    try { reduce = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* old engines */ }

    // Opening near the end: scroll by the part of the nav the chrome would
    // cover. `dist` is how far the content's end (spacer excluded) is below
    // the screen's bottom edge.
    const dist = v.scrollHeight - v.scrollTop - v.clientHeight - from;
    const need = animate && to > from ? Math.max(0, Math.min(to - from, to - dist)) : 0;

    if (!animate || reduce || (from === to && p0 === p1)) {
      dom.lift.style.height = to + 'px';
      if (need) v.scrollTop += need;
      liftProg = p1;
      releaseChrome();
      return;
    }

    // Scroll is applied as deltas, so a finger or the auto-scroll loop writing
    // scrollTop at the same time is added to, not overwritten.
    const D = LIFT_MS * Math.max(Math.abs(p1 - p0), from === to ? 0 : 1);
    const t0 = performance.now();
    let applied = 0;

    const step = function (t) {
      liftRaf = 0;
      if (!state.open || !liftDriven()) { liftChrome(false); return; }
      const k = D > 0 ? Math.min(1, (t - t0) / D) : 1;
      const e = liftEase(k);
      liftProg = p0 + (p1 - p0) * e;
      placeChrome(liftProg);
      dom.lift.style.height = (from + (to - from) * e) + 'px';
      // Shrinking: the engine clamps scrollTop to the smaller range a frame
      // late, which shows as the text lagging the footer. Clamp it now.
      if (to < from) {
        const max = v.scrollHeight - v.clientHeight;
        if (v.scrollTop > max) v.scrollTop = max;
      }
      if (need) {
        const want = Math.round(need * e);
        if (want !== applied) { v.scrollTop += want - applied; applied = want; }
      }
      if (k < 1) liftRaf = requestAnimationFrame(step);
      else { liftProg = p1; releaseChrome(); }
    };
    placeChrome(p0);
    liftRaf = requestAnimationFrame(step);
  }

  // ── Immersive chrome on a desktop ────────────────────────────────────────

  // Every device auto-hides now; tuning() only decides how long the pause is.
  function readImmersive() { return true; }

  function readImmersiveIdleMs() {
    try {
      if (window.Platform && typeof window.Platform.tuning === 'function'
          && window.Platform.tuning().desktop) return IMMERSIVE_IDLE_MS;
    } catch (e) { /* tuning is advisory; fall through to the touch pause */ }
    return TOUCH_IDLE_MS;
  }

  // A finger on the chrome (a slider, a button, the progress bar) is someone
  // using it: start the pause over so it does not slide away under them.
  function onImmersiveDown() {
    if (!immersive || !state.open || chromeHidden()) return;
    armImmersive();
  }

  function cancelImmersive() { clearTimeout(immersiveTimer); immersiveTimer = 0; }

  function armImmersive() {
    cancelImmersive();
    if (!immersive || !state.open || chromeHidden()) return;
    immersiveTimer = setTimeout(function () {
      immersiveTimer = 0;
      if (!immersive || !state.open || chromeHidden()) return;
      // Something on screen still has a claim on the chrome. Re-arm rather than
      // give up, so it goes away by itself the moment the claim is dropped.
      if (chromeClaimed()) { armImmersive(); return; }
      toggleChrome(true);
    }, immersiveIdleMs);
  }

  // Who gets to keep the chrome up: a sheet that is open over it, keyboard
  // focus inside it, and a pointer resting in one of the reveal bands — which
  // is where someone aiming for a button holds it while they decide.
  function chromeClaimed() {
    if (immersiveAtEdge) return true;
    if (readerSheetVisible() || voiceSheetVisible() || pickerVisible()) return true;
    const a = document.activeElement;
    if (!a || a === document.body) return false;
    if (dom.header && dom.header.contains(a)) return true;
    if (dom.footer && dom.footer.contains(a)) return true;
    // The voice transport is chrome too (§2.14); it just lives outside both.
    return !!(a.closest && a.closest('#novel-screen .vc-bar, #novel-screen .nv-as-bar'));
  }

  // Deciding this needs the root's box, which is a layout read, and pointermove
  // fires far faster than anything that could move that box. So the decision is
  // batched into a frame — the same shape onScroll uses.
  function onImmersiveMove(e) {
    if (!immersive || !state.open) return;
    // A finger has the tap toggle already, and would reveal the chrome on
    // every page turn — the tap zones live inside the bands at the edges.
    if (e.pointerType === 'touch') return;
    immersiveY = e.clientY;
    if (immersiveRaf) return;
    immersiveRaf = requestAnimationFrame(function () {
      immersiveRaf = 0;
      if (!immersive || !state.open) return;
      const r = dom.root.getBoundingClientRect();
      // Hovering never brings the chrome back; a click does. Otherwise the
      // footer and the auto-scroll bar pop up over the chapter-end < | ◆ | >
      // the moment the mouse heads for it. Once the chrome is up, a pointer
      // resting in either band still keeps it there while aiming at a button.
      // The band is tracked even while hidden, so a click in it that brings
      // the chrome up keeps it up without the mouse having to move again.
      immersiveAtEdge =
        (immersiveY <= r.top + IMMERSIVE_TOP_PX || immersiveY >= r.bottom - IMMERSIVE_BOTTOM_PX);
      armImmersive();
    });
  }

  function onImmersiveLeave() {
    immersiveAtEdge = false;
    armImmersive();
  }

  function toast(msg, ms) {
    if (!dom.toast) return;
    dom.toast.textContent = String(msg);
    dom.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { dom.toast.hidden = true; }, ms || 2600);
  }

  // A toast carrying a single Undo action (preset delete, §2.6). Same element,
  // same timer slot — a later plain toast() simply overwrites it.
  function undoToast(msg, onUndo) {
    if (!dom.toast) return;
    dom.toast.textContent = '';
    dom.toast.appendChild(el('span', null, msg));
    const undo = el('button', 'nv-toast-undo', 'Undo');
    undo.type = 'button';
    undo.addEventListener('click', function () {
      clearTimeout(toastTimer);
      dom.toast.hidden = true;
      dom.toast.textContent = '';
      try { onUndo(); } catch (e) { /* undo is best-effort */ }
    });
    dom.toast.appendChild(undo);
    dom.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { dom.toast.hidden = true; }, 6000);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Position sync + progress persistence
  // ─────────────────────────────────────────────────────────────────────────

  // Called after the reader *moves*: turn a page, scroll, change chapter. The
  // anchor is re-derived from what is on screen, because what is on screen is
  // now the truth.
  function syncPosition(write) {
    if (!state.open) return;
    const a = captureAnchor();
    if (a) state.anchor = a;
    updateChrome();
    if (write !== false) scheduleProgress();
  }

  // Called after the *layout* changes underneath a stationary reader: font
  // size, mode, viewport, a late image. Deliberately does NOT re-capture.
  //
  // Re-deriving the anchor here would walk the reader backwards. Restoring puts
  // the anchored character somewhere *on* the new page, not exactly at its top,
  // so a fresh capture returns whatever block owns the top of that page —
  // usually the previous one. Four taps on "larger text" would then rewind four
  // blocks. The anchor is the reader's cursor; only the reader gets to move it.
  function settleLayout(anchor, write) {
    if (!state.open) return;
    stagePadCache = -1;   // font size, mode, viewport: the padding may have moved
    liftChrome(false);    // the chrome's height may have moved with them
    restoreAnchor(anchor);
    updateChrome();
    if (write !== false) scheduleProgress();
  }

  function scheduleProgress() {
    progressDirty = true;
    if (progressTimer) return;
    const wait = Math.max(0, PROGRESS_MS - (Date.now() - lastProgressAt));
    progressTimer = setTimeout(function () { progressTimer = 0; flushProgress(); }, wait);
  }

  function flushProgress() {
    if (progressTimer) { clearTimeout(progressTimer); progressTimer = 0; }
    if (!progressDirty || !state.open || !state.series || !window.Store) return;
    progressDirty = false;
    lastProgressAt = Date.now();

    const entry = anchorEntry();
    if (!entry) return;
    const ch = entry.chapter;
    const pct = clamp(state.pct, 0, 1);

    // Denormalized fields so "Continue reading" needs exactly one read (§3).
    const patch = {
      seriesTitle:  state.series.title || null,
      seriesType:   state.series.type || null,
      cover:        state.series.cover || null,
      chapterId:    ch.id,
      chapterNum:   ch.num != null ? ch.num : null,
      chapterTitle: ch.title || null,
      chapterCount: state.chapters.length,
      blockIdx:     state.anchor.blockIdx | 0,
      charOffset:   charOffsetOf(entry, state.anchor),
      pct:          round4(pct),
      completed:    pct >= 0.985,
    };
    try {
      const p = window.Store.putProgress(state.series.id, patch);
      if (p && typeof p.catch === 'function') p.catch(function () {});
    } catch (e) { /* progress is best-effort; never break reading over it */ }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Chapter loading
  // ─────────────────────────────────────────────────────────────────────────

  function chapterData(chapter, blocks, wordCount) {
    const list = Array.isArray(blocks) ? blocks : [];
    return {
      chapter: chapter,
      blocks: list,
      wordCount: Number.isFinite(wordCount) ? wordCount
        : list.reduce(function (n, b) { return n + countWords(blockText(b)); }, 0),
    };
  }

  function loadChapter(index) {
    const ch = state.chapters[index];
    if (!ch) return Promise.resolve(null);
    if (state.loaded.has(ch.id)) {
      // Cache hit — re-insert so Map order stays oldest-first, which is the
      // order pruneLoaded() walks when the cap is exceeded.
      const hit = state.loaded.get(ch.id);
      state.loaded.delete(ch.id);
      state.loaded.set(ch.id, hit);
      return Promise.resolve(hit);
    }
    if (state.pending.has(ch.id)) return state.pending.get(ch.id);
    if (typeof window.resolveChapterContent !== 'function') {
      return Promise.resolve(null);
    }
    const job = Promise.resolve()
      .then(function () { return window.resolveChapterContent(state.series, ch); })
      .then(function (file) {
        if (!file || !Array.isArray(file.blocks) || !file.blocks.length) return null;
        const data = chapterData(ch, file.blocks, file.wordCount);
        state.loaded.set(ch.id, data);
        pruneLoaded();
        return data;
      })
      .catch(function (err) {
        console.warn('[NovelReader] chapter load failed', err);
        return null;
      })
      .then(function (r) { state.pending.delete(ch.id); return r; });
    state.pending.set(ch.id, job);
    return job;
  }

  // ── state.loaded LRU ──────────────────────────────────────────────────────

  // Without a cap, a long endless-scroll session keeps every chapter's full
  // Block[] text in heap until close() — the module's biggest phone-memory
  // liability. The cap comes from Platform.tuning() (§9), read once per open()
  // so a session never changes budgets mid-flight; with no Platform (plain web,
  // test pages) the default is the mid-class row, i.e. exactly today's budget.
  function readMaxLoadedChapters() {
    try {
      if (window.Platform && typeof window.Platform.tuning === 'function') {
        const n = num(window.Platform.tuning().maxLoadedChapters, NaN);
        if (Number.isFinite(n) && n >= 1) return Math.floor(n);
      }
    } catch (e) { /* tuning is advisory; the default is current behavior */ }
    return MAX_LOADED_DEFAULT;
  }

  // Evict least-recently-loaded chapters over the cap. The DOM is not touched —
  // sections are applyWindow()'s business — and neither is anything the reader
  // could be looking at: the live window, the current chapter and the anchor's
  // chapter are all exempt, so the capture/offset code can keep assuming their
  // blocks exist. A collapsed spacer whose chapter is evicted also lets go of
  // its block array (the spacer renders from entry.height alone, so nothing on
  // screen changes); scrolling back into it goes through expandEntry's refill,
  // and re-resolution is cheap because resolveChapterContent is cache-first.
  function pruneLoaded() {
    if (state.loaded.size <= maxLoaded) return;

    const keep = new Set();
    if (state.anchor && state.anchor.chapterId != null) keep.add(state.anchor.chapterId);
    const cur = state.chapters[state.chIndex];
    if (cur) keep.add(cur.id);
    if (state.mode === 'infinite') {
      for (let i = state.chIndex - WINDOW_RADIUS; i <= state.chIndex + WINDOW_RADIUS; i++) {
        if (state.chapters[i]) keep.add(state.chapters[i].id);
      }
    }
    for (let i = 0; i < state.stack.length; i++) {
      if (!state.stack[i].collapsed) keep.add(state.stack[i].chapter.id);
    }

    const victims = [];
    let over = state.loaded.size - maxLoaded;
    state.loaded.forEach(function (data, id) {
      if (over > 0 && !keep.has(id)) { victims.push(id); over--; }
    });
    for (let i = 0; i < victims.length; i++) {
      state.loaded.delete(victims[i]);
      const e = entryFor(victims[i]);
      if (e && e.collapsed) { e.blocks = null; e.blockEls = []; e._chars = null; }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Navigation
  // ─────────────────────────────────────────────────────────────────────────

  function nextPage() {
    if (state.mode !== 'paged') { scrollByViewport(1); return; }
    if (state.page < state.pageCount - 1) { gotoPage(state.page + 1, true); return; }
    goChapter(1, 'start');
  }

  function prevPage() {
    if (state.mode !== 'paged') { scrollByViewport(-1); return; }
    if (state.page > 0) { gotoPage(state.page - 1, true); return; }
    goChapter(-1, 'end');
  }

  function scrollByViewport(dir) {
    const v = dom.viewport;
    const step = Math.max(120, v.clientHeight - stagePadTop() - 24);
    v.scrollTo({ top: v.scrollTop + dir * step, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }

  // `where` is 'start' | 'end' — which end of the new chapter to land on.
  function goChapter(delta, where) {
    const idx = state.chIndex + delta;
    if (idx < 0 || idx >= state.chapters.length) {
      toast(delta > 0 ? 'This is the last chapter.' : 'This is the first chapter.');
      return Promise.resolve(false);
    }
    flushProgress();
    return loadChapter(idx).then(function (data) {
      if (!data) {
        toast('Could not load that chapter.');
        return false;
      }
      state.chIndex = idx;
      const entry = makeEntry(data);
      state.stack = [entry];

      // Which end of the new chapter we land on is expressed as an anchor, not
      // as a page number or a scroll offset. That matters: paging backwards
      // into a chapter whose illustrations have not decoded yet would otherwise
      // pin us to "page 8 of 8", and then the reflow when they arrive — now
      // page 8 of 10 — would silently drop the reader two pages short of where
      // they asked to be. Anchored on the last block, the reflow keeps them
      // exactly where they meant to be.
      const lastIdx = Math.max(0, entry.blocks.length - 1);
      state.anchor = (where === 'end')
        ? {
            chapterId: entry.chapter.id,
            blockIdx: lastIdx,
            charInBlock: Math.max(0, blockText(entry.blocks[lastIdx] || null).length - 1),
          }
        : { chapterId: entry.chapter.id, blockIdx: 0, charInBlock: 0 };

      renderStack();
      state.page = 0;
      dom.viewport.scrollTop = 0;
      layout();
      settleLayout(state.anchor);
      if (state.mode === 'infinite') applyWindow();
      prefetchNeighbours();
      voiceNotify('chapter', { chapterId: entry.chapter.id });
      return true;
    });
  }

  // Reading forward is the common case, so the next chapter is warmed as soon
  // as the current one is on screen; going backwards is rarer but cheap.
  function prefetchNeighbours() {
    if (typeof window.resolveChapterContent !== 'function') return;
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(function () {
      prefetchTimer = 0;
      if (!state.open) return;
      loadChapter(state.chIndex + 1);
    }, 400);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Infinite mode
  // ─────────────────────────────────────────────────────────────────────────

  function teardownInfiniteObservers() {
    if (dividerIO) { dividerIO.disconnect(); dividerIO = null; }
    if (tailIO) { tailIO.disconnect(); tailIO = null; }
  }

  function observeInfinite() {
    teardownInfiniteObservers();
    if (typeof IntersectionObserver !== 'function') return;

    // Which chapter am I in? A thin band just below the header; whichever
    // divider is in it (or last left it upward) names the current chapter.
    dividerIO = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        const id = e.target.dataset.chapterId;
        const idx = chapterIndexOf(id);
        if (idx < 0) return;
        if (e.isIntersecting) { setCurrentChapter(idx); return; }
        const rb = e.rootBounds;
        if (!rb) return;
        // Left the band upwards → we are inside that chapter.
        // Left it downwards → we scrolled back above its start.
        if (e.boundingClientRect.top < rb.top) setCurrentChapter(idx);
        else if (idx > 0) setCurrentChapter(idx - 1);
      });
    }, { root: dom.viewport, rootMargin: '-8% 0px -84% 0px', threshold: 0 });

    state.stack.forEach(function (entry) { if (entry.divider) dividerIO.observe(entry.divider); });

    // Append-ahead. The 150% bottom margin is the "~1.5 viewports" budget.
    tailIO = new IntersectionObserver(function (entries) {
      if (entries.some(function (e) { return e.isIntersecting; })) appendNext();
    }, { root: dom.viewport, rootMargin: '0px 0px 150% 0px', threshold: 0 });
    tailIO.observe(dom.tail);
  }

  function setCurrentChapter(idx) {
    if (idx === state.chIndex) return;
    state.chIndex = idx;
    applyWindow();
    updateChrome();
    scheduleProgress();
    prefetchNeighbours();
  }

  function appendNext() {
    if (state.mode !== 'infinite' || state.appending || !state.open) return;
    const lastEntry = state.stack[state.stack.length - 1];
    if (!lastEntry) return;
    const lastIdx = chapterIndexOf(lastEntry.chapter.id);
    const nextIdx = lastIdx + 1;
    if (lastIdx < 0 || nextIdx >= state.chapters.length) return;

    state.appending = true;
    loadChapter(nextIdx).then(function (data) {
      state.appending = false;
      if (!data || state.mode !== 'infinite' || !state.open) return;
      if (entryFor(data.chapter.id)) return;             // raced with another append
      const entry = makeEntry(data);
      state.stack.push(entry);
      const sec = buildSection(entry, state.stack.length - 1);
      dom.doc.insertBefore(sec, dom.tail);               // never prepend (§4)
      if (dividerIO && entry.divider) dividerIO.observe(entry.divider);
      trimStackFront();
      applyWindow();
      updateChrome();
      // An IntersectionObserver only reports threshold *crossings*: moving the
      // tail further down while it stays inside the margin is silent. Re-observe
      // to force a fresh reading, so a chapter shorter than 1.5 viewports keeps
      // the chain going instead of stalling until the reader scrolls.
      if (tailIO) { tailIO.unobserve(dom.tail); tailIO.observe(dom.tail); }
    });
  }

  // Hard cap on DOM size. Dropping a section outright changes everything below
  // it, so the scroll position is corrected by exactly the height removed.
  function trimStackFront() {
    while (state.stack.length > MAX_STACK) {
      const gone = state.stack.shift();
      if (!gone || !gone.section) continue;
      const h = gone.section.offsetHeight;
      if (gone.divider && dividerIO) dividerIO.unobserve(gone.divider);
      gone.section.remove();
      dom.viewport.scrollTop = Math.max(0, dom.viewport.scrollTop - h);
    }
  }

  // Keep ~5 chapters live around the current one. Dropped ones become
  // fixed-height spacers so neither the scrollbar nor the reader's place moves.
  function applyWindow() {
    if (state.mode !== 'infinite') return;
    const cur = state.stack.findIndex(function (e) { return chapterIndexOf(e.chapter.id) === state.chIndex; });
    if (cur < 0) return;
    const lo = Math.max(0, cur - WINDOW_RADIUS);
    const hi = Math.min(state.stack.length - 1, cur + WINDOW_RADIUS);
    for (let i = 0; i < state.stack.length; i++) {
      const e = state.stack[i];
      const live = i >= lo && i <= hi;
      if (live && e.collapsed) expandEntry(e, i < cur);
      else if (!live && !e.collapsed) collapseEntry(e);
    }
  }

  function collapseEntry(entry) {
    if (entry.collapsed || !entry.section) return;
    // Freeze the height *before* emptying, so the page below does not lurch.
    const h = entry.section.offsetHeight;
    entry.height = h;
    entry.collapsed = true;
    entry.section.style.height = h + 'px';
    entry.section.classList.add('nv-collapsed');
    // The divider stays: it is both the visual marker and the observer target
    // that lets us notice the reader scrolling back into this chapter.
    emptySection(entry);
  }

  function expandEntry(entry, above) {
    if (!entry.collapsed || !entry.section) return;
    // The LRU let go of this chapter's blocks while it was a spacer. Re-resolve
    // them and come back through applyWindow, which re-decides expansion — and
    // the above/below compensation — against wherever the reader is by then.
    if (!Array.isArray(entry.blocks)) { refillEntry(entry); return; }
    const sec = entry.section;
    const before = sec.offsetHeight;
    entry.collapsed = false;
    emptySection(entry);
    fillSection(entry);
    sec.classList.remove('nv-collapsed');
    sec.style.height = '';
    const after = sec.offsetHeight;
    // Content that grows above the fold pushes the reader down; undo that.
    if (above && after !== before) {
      dom.viewport.scrollTop = Math.max(0, dom.viewport.scrollTop + (after - before));
      suppressSync(200);
    }
  }

  // Async half of expandEntry, for entries the LRU evicted. The spacer keeps
  // its frozen height while the chapter re-resolves, so nothing on screen moves
  // until the real section is swapped back in — at which point the normal
  // expandEntry scrollTop compensation applies. Failures leave the spacer in
  // place; the next window pass simply tries again.
  function refillEntry(entry) {
    if (entry.refilling) return;
    const idx = chapterIndexOf(entry.chapter.id);
    if (idx < 0) return;
    entry.refilling = true;
    loadChapter(idx).then(function (data) {
      entry.refilling = false;
      if (!data || !state.open) return;
      if (state.stack.indexOf(entry) === -1) return;   // stack rebuilt meanwhile
      entry.blocks = data.blocks;
      entry.wordCount = data.wordCount;
      entry._chars = null;
      applyWindow();
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Mode switching
  // ─────────────────────────────────────────────────────────────────────────

  function setTitlesHidden(on) {
    if (titlesHidden() === !!on) return;
    appSet(HIDE_TITLES_KEY, !!on);
    syncSheet();
    if (!state.open) return;
    // Headings and dividers are baked into the sections, so re-render them in
    // place and put the reader back on the same sentence.
    const anchor = currentAnchor();
    rebuildForMode(anchor);
    settleLayout(anchor);
    updateChrome();
  }

  function setMode(mode) {
    if (MODES.indexOf(mode) === -1 || mode === state.mode) return;
    const anchor = currentAnchor();
    flushProgress();
    state.mode = mode;
    state.prefs.mode = mode;
    storeSet(PREF_KEY.mode, mode);
    applyPrefs();
    syncSheet();
    rebuildForMode(anchor);
    settleLayout(anchor);
  }

  // Re-materialise the section stack for the new mode, then put the reader back
  // on the same sentence. Paged and single-chapter scroll hold exactly one
  // chapter; endless keeps a window centred on where the reader actually is.
  function rebuildForMode(anchor) {
    stopAutoscroll();
    syncAutoscrollUI();
    const anchorId = anchor && anchor.chapterId;
    const anchorIdx = anchorId != null ? chapterIndexOf(anchorId) : -1;
    if (anchorIdx >= 0) state.chIndex = anchorIdx;

    if (state.mode === 'infinite') {
      // Keep whatever we already have around the anchor; anything outside the
      // window is dropped rather than turned into a stale spacer, because we
      // are about to re-establish scroll position from the anchor anyway.
      // An evicted spacer (blocks gone to the LRU) is dropped too — it cannot
      // be filled synchronously here, and the append chain re-loads it the
      // same way it loads any chapter it does not have.
      const keep = state.stack.filter(function (e) {
        const i = chapterIndexOf(e.chapter.id);
        return i >= 0 && Math.abs(i - state.chIndex) <= WINDOW_RADIUS && Array.isArray(e.blocks);
      });
      keep.forEach(function (e) { e.collapsed = false; e.height = 0; });
      state.stack = keep.length ? keep : rebuildSingle();
    } else {
      state.stack = rebuildSingle();
    }

    dom.viewport.scrollTop = 0;
    state.page = 0;
    renderStack();
    layout();
    restoreAnchor(anchor);
    if (state.mode === 'infinite') applyWindow();
  }

  function rebuildSingle() {
    const ch = state.chapters[state.chIndex];
    const data = ch && state.loaded.get(ch.id);
    if (data) return [makeEntry(data)];
    // The fallback entry must still own its blocks — an evicted spacer at the
    // head of the stack cannot seed a single-chapter rebuild.
    const existing = state.stack[0];
    return existing && Array.isArray(existing.blocks)
      ? [makeEntry({ chapter: existing.chapter, blocks: existing.blocks, wordCount: existing.wordCount })]
      : [];
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Auto-scroll (ported from the image reader, js/reader.js)
  //
  // Scroll modes: smooth drifts at a fixed speed; jump moves ~70% of the
  // viewport every N seconds with the same cubic ease-out. Paged mode has
  // nothing to drift, so "jump" there is an automatic page turn every N seconds
  // through the reader's own nextPage (progress, chapter rollover and the page
  // animation pref all come along for free). What scrolls is dom.viewport.
  // Speed, style and interval persist in the app-level pref 'novel.autoscroll'.
  // Nothing here survives close(): stopAutoscroll() clears the frame and timer.
  //
  // The reader can scroll, swipe or turn pages by hand while it runs. That
  // holds it rather than stopping it: holdAutoscroll() parks the loop while a
  // finger or the mouse is dragging and while the page is still moving
  // (momentum included), then it carries on from wherever the reader left it.
  // ─────────────────────────────────────────────────────────────────────────

  const AS_KEY = 'novel.autoscroll';
  const AS_JUMP_LEVELS = [8, 6, 4, 3, 2, 1.5, 1, 0.75, 0.5];   // seconds between jumps
  const AS_SPEED_LEVELS = [0.15, 0.25, 0.4, 0.65, 1.0, 1.4, 2.0];
  const AS_DEFAULT_SPEED = 3;
  const AS_JUMP_MS = 250;
  const AS_END_PATIENCE_MS = 4000;  // endless: how long to wait for the next chapter
  // Quiet time after a manual scroll before it carries on. Short enough to
  // feel instant on release; still long enough to span the gaps in a wheel or
  // momentum stream, so it never writes scrollTop over an iOS glide (which
  // would stop the glide dead).
  const AS_RESUME_MS = 150;
  let asBarOpen = false;
  let asRunning = false;
  let asScrollMode = 'smooth';
  let asSpeedIdx = AS_DEFAULT_SPEED;
  let asJumpIdx = 3;
  let asRaf = 0;
  let asTimer = 0;
  let asLastT = 0;
  let asAcc = 0;
  let asJumping = false;
  let asJumpStartY = 0, asJumpTargetY = 0, asJumpStartT = 0;
  let asEndSince = 0;
  let asHolding = false;            // the reader has the page; the loop is parked
  let asGrabbed = false;            // …and a finger or button is still down
  let asHoldUntil = 0;

  function readAutoscrollPref() {
    const s = appGet(AS_KEY, null);
    if (!s || typeof s !== 'object') return;
    // Readers who saved the former +4 setting now get +3.
    if (Number.isInteger(s.speedIdx) && s.speedIdx >= 0) {
      asSpeedIdx = Math.min(s.speedIdx, AS_SPEED_LEVELS.length - 1);
    }
    if (Number.isInteger(s.jumpIdx) && s.jumpIdx >= 0 && s.jumpIdx < AS_JUMP_LEVELS.length) asJumpIdx = s.jumpIdx;
    if (s.mode === 'smooth' || s.mode === 'jump') asScrollMode = s.mode;
  }

  function saveAutoscroll() {
    appSet(AS_KEY, { speedIdx: asSpeedIdx, mode: asScrollMode, jumpIdx: asJumpIdx });
  }

  // Paged mode only has the timed behaviour, whatever style was last chosen.
  function asTimed() { return state.mode === 'paged' || asScrollMode === 'jump'; }

  function asSvg(size, fill, parts) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(size)); svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    if (fill) svg.setAttribute('fill', 'currentColor');
    else {
      svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2.5');
      svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
    }
    parts.forEach(function (p) {
      const n = document.createElementNS(SVG_NS, p[0]);
      Object.keys(p[1]).forEach(function (k) { n.setAttribute(k, p[1][k]); });
      svg.appendChild(n);
    });
    return svg;
  }
  function asLine(x1, y1, x2, y2) { return ['line', { x1: x1, y1: y1, x2: x2, y2: y2 }]; }

  function syncAutoscrollUI() {
    if (!dom.asBar) return;
    const timed = asTimed();
    const wasOpen = dom.root.classList.contains('nv-as-open');
    dom.root.classList.toggle('nv-as-open', asBarOpen);
    dom.asToggle.setAttribute('aria-pressed', String(asBarOpen));
    if (wasOpen !== asBarOpen) liftChrome(true);
    dom.asBar.classList.toggle('nv-as-paged', state.mode === 'paged');
    dom.asBar.classList.toggle('nv-as-jump', asScrollMode === 'jump');
    dom.asBar.classList.toggle('nv-as-voice', !!(window.NovelVoice && window.NovelVoice.isActive && window.NovelVoice.isActive()));

    // Mode button shows the style it is currently in, like the image reader.
    dom.asModeBtn.textContent = '';
    dom.asModeBtn.appendChild(asScrollMode === 'smooth'
      ? asSvg(18, false, [asLine(12, 5, 12, 19), ['polyline', { points: '19 12 12 19 5 12' }]])
      : asSvg(18, false, [asLine(12, 4, 12, 16), ['polyline', { points: '16 12 12 16 8 12' }], asLine(6, 20, 18, 20)]));
    dom.asModeBtn.setAttribute('aria-label', 'Scroll style: ' + (asScrollMode === 'smooth' ? 'smooth' : 'jump'));
    dom.asModeBtn.hidden = state.mode === 'paged';
    dom.asDivider.hidden = state.mode === 'paged';

    dom.asPlay.textContent = '';
    dom.asPlay.appendChild(asRunning
      ? asSvg(16, true, [['path', { d: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z' }]])
      : asSvg(16, true, [['path', { d: 'M5 3l14 9-14 9V3z' }]]));
    if (!asRunning) dom.asPlay.firstChild.style.transform = 'translateX(1px)';
    dom.asPlay.setAttribute('aria-label', asRunning ? 'Pause auto-scroll' : 'Start auto-scroll');
    const toggleLabel = dom.zMid.getAttribute('aria-label');
    dom.zPrev.setAttribute('aria-label', asRunning ? toggleLabel : 'Previous page');
    dom.zNext.setAttribute('aria-label', asRunning ? toggleLabel : 'Next page');

    // Speed label: dots-and-bars for smooth, seconds for the timed styles.
    const label = dom.asLabel;
    label.textContent = '';
    if (timed) {
      label.textContent = AS_JUMP_LEVELS[asJumpIdx] + 's';
    } else {
      const diff = asSpeedIdx - AS_DEFAULT_SPEED;
      if (diff === 0) label.textContent = '•';
      else {
        const count = Math.abs(diff), spacing = 5;
        const start = 12 - ((count - 1) * spacing / 2);
        const lines = [];
        for (let i = 0; i < count; i++) {
          const pos = start + i * spacing;
          lines.push(diff < 0 ? asLine(7, pos, 17, pos) : asLine(pos, 7, pos, 17));
        }
        const svg = asSvg(24, false, lines);
        svg.setAttribute('stroke-width', '2.5');
        svg.style.display = 'block';
        label.appendChild(svg);
      }
    }
    label.setAttribute('aria-label', timed
      ? 'Every ' + AS_JUMP_LEVELS[asJumpIdx] + ' seconds'
      : 'Speed ' + (asSpeedIdx + 1) + ' of ' + AS_SPEED_LEVELS.length);
  }

  function toggleAutoscrollBar() {
    asBarOpen = !asBarOpen;
    if (!asBarOpen) stopAutoscroll();
    syncAutoscrollUI();
  }

  function setAutoscrollMode(m) {
    asScrollMode = m;
    saveAutoscroll();
    if (asRunning) { stopAutoscrollLoops(); asLastT = 0; asJumping = false; asHolding = false; kickAutoscroll(); }
    syncAutoscrollUI();
  }

  function stepAutoscrollSpeed(dir) {
    if (asTimed()) asJumpIdx = clamp(asJumpIdx + dir, 0, AS_JUMP_LEVELS.length - 1);
    else asSpeedIdx = clamp(asSpeedIdx + dir, 0, AS_SPEED_LEVELS.length - 1);
    saveAutoscroll();
    // A pending wait holds the old interval; replace it so the change shows.
    if (asRunning && asTimed()) { stopAutoscrollLoops(); asJumping = false; asHolding = false; asLastT = 0; kickAutoscroll(); }
    syncAutoscrollUI();
  }

  function stopAutoscrollLoops() {
    asAcc = 0;
    dom.stage.style.transform = '';
    if (asRaf) { cancelAnimationFrame(asRaf); asRaf = 0; }
    if (asTimer) { clearTimeout(asTimer); asTimer = 0; }
  }

  function startAutoscroll() {
    if (asRunning || !state.open) return;
    if (window.NovelVoice && window.NovelVoice.isActive && window.NovelVoice.isActive()) {
      toast('Stop listening to use auto-scroll.');
      return;
    }
    asRunning = true; asLastT = 0; asAcc = 0; asJumping = false; asEndSince = 0;
    asHolding = false; asGrabbed = false;
    // Start unobstructed. Taps can show and hide the controls during playback.
    toggleChrome(true);
    kickAutoscroll();
    syncAutoscrollUI();
  }

  function stopAutoscroll() {
    if (!asRunning && !asRaf && !asTimer) return;
    const was = asRunning;
    asRunning = false;
    asJumping = false;
    asHolding = false;
    asGrabbed = false;
    stopAutoscrollLoops();
    if (was) syncAutoscrollUI();
  }

  // The reader moved the page by hand. Park the loop (dropping the sub-pixel
  // remainder, which is invisible under a moving page) and come back once
  // nothing has moved for AS_RESUME_MS. `grab` means a finger or button is down:
  // the hold then lasts until releaseAutoscroll(), however still it is.
  function holdAutoscroll(grab) {
    if (!asRunning) return;
    if (grab) asGrabbed = true;
    asHoldUntil = performance.now() + AS_RESUME_MS;
    if (asHolding) return;
    asHolding = true;
    asJumping = false;
    asEndSince = 0;
    stopAutoscrollLoops();
    waitToResume(AS_RESUME_MS);
  }

  function releaseAutoscroll() {
    if (!asGrabbed) return;
    asGrabbed = false;
    if (asHolding) asHoldUntil = performance.now() + AS_RESUME_MS;
  }

  // A timer, not a frame loop: nothing needs drawing while the reader drives.
  function waitToResume(ms) {
    clearTimeout(asTimer);
    asTimer = setTimeout(function () {
      asTimer = 0;
      if (!asRunning || !asHolding || !state.open) return;
      const left = asHoldUntil - performance.now();
      if (asGrabbed || left > 0) { waitToResume(asGrabbed ? AS_RESUME_MS : left); return; }
      asHolding = false;
      asLastT = 0;
      asAcc = 0;
      // Jump and paged mode restart their interval from here, so the first
      // automatic move never lands straight after the reader's own.
      kickAutoscroll();
    }, Math.max(16, ms));
  }

  function kickAutoscroll() {
    if (state.mode === 'paged') scheduleAutoTurn();
    else if (asScrollMode === 'jump') scheduleAutoJump();
    else asRaf = requestAnimationFrame(autoscrollStep);
  }

  // True when there is nothing further to scroll to. In endless mode the bottom
  // of the stack is not the end of the book while more chapters are still to be
  // appended, so wait a while for the observer to bring them in.
  function autoscrollAtEnd(now) {
    const v = dom.viewport;
    if (v.scrollTop + v.clientHeight < v.scrollHeight - 2) { asEndSince = 0; return false; }
    if (state.mode === 'infinite' && state.stack.length) {
      const last = state.stack[state.stack.length - 1];
      const i = chapterIndexOf(last.chapter.id);
      if (i >= 0 && i < state.chapters.length - 1) {
        if (!asEndSince) asEndSince = now;
        return now - asEndSince > AS_END_PATIENCE_MS;
      }
    }
    return true;
  }

  function autoscrollStep(ts) {
    asRaf = 0;
    if (!asRunning || asHolding || !state.open || document.hidden) return;
    if (window.NovelVoice && window.NovelVoice.isActive && window.NovelVoice.isActive()) { stopAutoscroll(); return; }
    const v = dom.viewport;
    if (!asLastT) asLastT = ts;

    if (asScrollMode === 'smooth') {
      // Avoid a catch-up jump after a long frame (e.g. chapter layout).
      const dt = Math.min(ts - asLastT, 1000 / 20);
      asLastT = ts;
      asAcc += (AS_SPEED_LEVELS[asSpeedIdx] / 16.6) * dt;

      // Keep native scrolling for chapter tracking and manual takeover.
      // Paint the fraction scrollTop can't represent on the text layer.
      // Measure actual travel since browsers round to different pixel grids.
      if (asAcc >= 1) {
        const before = v.scrollTop;
        v.scrollTop = before + Math.floor(asAcc);
        const moved = v.scrollTop - before;
        // At the bottom, wait for the next chapter without banking distance.
        asAcc = moved > 0 ? asAcc - moved : 0;
      }
      dom.stage.style.transform = 'translate3d(0,' + (-asAcc) + 'px,0)';
    } else if (asJumping) {
      const progress = Math.min((ts - asJumpStartT) / AS_JUMP_MS, 1);
      const ease = 1 - Math.pow(1 - progress, 3);
      v.scrollTop = asJumpStartY + (asJumpTargetY - asJumpStartY) * ease;
      if (progress >= 1) { asJumping = false; asLastT = ts; }
    } else {
      scheduleAutoJump();
      return;
    }

    if (autoscrollAtEnd(ts)) { stopAutoscroll(); return; }
    asRaf = requestAnimationFrame(autoscrollStep);
  }

  // The wait between jumps is a timer, not a frame loop, so a phone is not kept
  // awake watching a clock.
  function scheduleAutoJump() {
    clearTimeout(asTimer);
    asTimer = setTimeout(function () {
      asTimer = 0;
      if (!asRunning || !state.open || asScrollMode !== 'jump' || state.mode === 'paged') return;
      if (document.hidden) { stopAutoscroll(); return; }
      if (autoscrollAtEnd(performance.now())) { stopAutoscroll(); return; }
      const v = dom.viewport;
      asJumping = true;
      asJumpStartT = performance.now();
      asJumpStartY = v.scrollTop;
      asJumpTargetY = asJumpStartY + v.clientHeight * 0.70;
      asRaf = requestAnimationFrame(autoscrollStep);
    }, AS_JUMP_LEVELS[asJumpIdx] * 1000);
  }

  function scheduleAutoTurn() {
    clearTimeout(asTimer);
    asTimer = setTimeout(function () {
      asTimer = 0;
      if (!asRunning || !state.open || state.mode !== 'paged') return;
      if (document.hidden) { stopAutoscroll(); return; }
      if (window.NovelVoice && window.NovelVoice.isActive && window.NovelVoice.isActive()) { stopAutoscroll(); return; }
      if (state.page >= state.pageCount - 1 && state.chIndex >= state.chapters.length - 1) {
        stopAutoscroll();
        return;
      }
      nextPage();
      if (asRunning) scheduleAutoTurn();
    }, AS_JUMP_LEVELS[asJumpIdx] * 1000);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Input
  // ─────────────────────────────────────────────────────────────────────────

  // Split deliberately: everything below lives on `document`, `window` or an
  // observer, so it has to come back off in close(). Listeners on our own
  // elements would be harmless to leave, but keeping them here means there is
  // one list to audit rather than two.
  function wire() {
    if (wired) return;
    wired = true;

    // While pages turn automatically, a tap anywhere toggles the controls.
    on(dom.zones, 'click', function (e) {
      if (swallowClick()) return;
      if (asRunning || e.target === dom.zMid) toggleChrome();
      else if (e.target === dom.zPrev) prevPage();
      else if (e.target === dom.zNext) nextPage();
    });

    // Tapping the prose in the scroll modes toggles chrome, but only when it is
    // really a tap: not a text selection, not a control, not a link.
    on(dom.viewport, 'click', function (e) {
      if (state.mode === 'paged') return;
      if (e.target.closest('button, a, input, select, textarea')) return;
      const sel = window.getSelection && window.getSelection();
      if (sel && String(sel).length > 0) return;
      toggleChrome();
    });

    on(dom.back, 'click', function () { api.close(); });
    // Home (§2.11-C): full teardown — final progress flush included — then
    // hand the screen choice to the catalogue. Guarded; with Catalogue absent
    // (test pages, stripped builds) fall back the same way navigateAway does.
    on(dom.homeBtn, 'click', function () {
      api.close({ navigate: false });
      if (window.Catalogue && typeof window.Catalogue.goHome === 'function') window.Catalogue.goHome();
      else if (typeof window.showScreen === 'function') window.showScreen('home-screen');
    });
    on(dom.settingsBtn, 'click', function () {
      if (readerSheetVisible() && !voiceSheetVisible()) closeSheet();
      else openSheet();
    });
    if (dom.listenBtn) {
      on(dom.listenBtn, 'click', function () {
        if (window.NovelVoice && typeof window.NovelVoice.toggle === 'function') window.NovelVoice.toggle();
      });
    }
    on(dom.statusBtn, 'click', function () { openPicker(); });
    on(dom.pickerList, 'click', onPickerClick);
    on(dom.pickerClose, 'click', function () { closePicker(); });
    on(dom.pickerTitles, 'click', togglePickerTitles);
    on(dom.picker, 'click', function (e) { if (e.target === dom.picker) closePicker(); });
    on(window, 'or:prefs', function (ev) {
      const k = ev && ev.detail ? ev.detail.key : null;
      if (k === null || k === PROGRESS_KEY) applyProgressPref();
    });
    on(dom.scrim, 'click', function () {
      closeSheet();
      // Tapping the backdrop is the gesture people reach for when a sheet will
      // not go away, so it clears BOTH. The stacking that strands them has not
      // been reproduced, which is exactly why the escape has to work without
      // knowing what caused it.
      hideStrandedVoiceSheet();
      syncBackdropInert();
    });
    on(dom.prevCh, 'click', function () { goChapter(-1, 'start'); });
    on(dom.nextCh, 'click', function () { goChapter(1, 'start'); });

    // Keep focus inside the sheet while it is modal.
    on(dom.sheet, 'keydown', function (e) {
      if (e.key !== 'Tab') return;
      const focusable = dom.sheet.querySelectorAll('button:not([disabled]), [tabindex]:not([tabindex="-1"])');
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });

    on(document, 'keydown', onKeyDown);
    on(dom.viewport, 'scroll', onScroll, { passive: true });

    // Auto-scroll: its own controls, and the reader taking the page back.
    on(dom.asToggle, 'click', toggleAutoscrollBar);
    on(dom.asModeBtn, 'click', function () { setAutoscrollMode(asScrollMode === 'smooth' ? 'jump' : 'smooth'); });
    on(dom.asPlay, 'click', function () { asRunning ? stopAutoscroll() : startAutoscroll(); });
    on(dom.asFaster, 'click', function () { stepAutoscrollSpeed(1); });
    on(dom.asSlower, 'click', function () { stepAutoscrollSpeed(-1); });
    // Scrolling by hand while it runs holds it, and it carries on from the new
    // place once the page settles. A tap is not a scroll: it only toggles the
    // controls (see the click handlers above).
    const wheelHold = function () { holdAutoscroll(false); };
    on(dom.viewport, 'wheel', wheelHold, { passive: true });
    on(dom.zones, 'wheel', wheelHold, { passive: true });

    // Touch goes through touch events, not pointer events: a native pan
    // cancels the pointer stream as soon as the browser takes it over, while
    // touchmove and touchend keep coming for as long as the finger is down.
    let touching = null;
    on(dom.viewport, 'touchstart', function (e) {
      const t = e.touches && e.touches[0];
      touching = t ? { x: t.clientX, y: t.clientY, moved: false } : null;
    }, { passive: true });
    on(dom.viewport, 'touchmove', function (e) {
      const t = e.touches && e.touches[0];
      if (!touching || !t || !asRunning) return;
      if (!touching.moved && Math.hypot(t.clientX - touching.x, t.clientY - touching.y) < SWIPE_SLOP) return;
      touching.moved = true;
      holdAutoscroll(true);
    }, { passive: true });
    const touchEnd = function (e) {
      if (e.touches && e.touches.length) return;    // another finger is still down
      touching = null;
      releaseAutoscroll();
    };
    on(dom.viewport, 'touchend', touchEnd, { passive: true });
    on(dom.viewport, 'touchcancel', touchEnd, { passive: true });

    // Mouse and pen: a drag (the scrollbar, a text-drag) holds it the same way.
    let press = null;
    on(dom.viewport, 'pointerdown', function (e) {
      if (!asRunning) return;
      if (e.target.closest('button, a, input, select, textarea')) { stopAutoscroll(); return; }
      if (e.pointerType === 'touch') return;
      press = { id: e.pointerId, x: e.clientX, y: e.clientY };
    }, { passive: true });
    on(dom.viewport, 'pointermove', function (e) {
      if (!press || e.pointerId !== press.id || !e.buttons) return;
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < SWIPE_SLOP) return;
      press = null;
      holdAutoscroll(true);
    }, { passive: true });
    const pressEnd = function (e) {
      if (e.pointerType === 'touch') return;
      press = null;
      releaseAutoscroll();
    };
    on(dom.viewport, 'pointerup', pressEnd);
    on(dom.viewport, 'pointercancel', pressEnd);
    // A scrollbar drag can end outside the viewport.
    on(window, 'pointerup', pressEnd);
    on(document, 'visibilitychange', function () { if (document.hidden) stopAutoscroll(); });

    // Swipe / drag-to-turn.
    on(dom.zones, 'pointerdown', onPointerDown);
    on(dom.zones, 'pointermove', onPointerMove);
    on(dom.zones, 'pointerup', onPointerUp);
    on(dom.zones, 'pointercancel', onPointerUp);

    // Immersive chrome on a desktop. One listener on the root sees the zones
    // overlay, the prose and the chrome itself, whichever is under the pointer.
    on(dom.root, 'pointermove', onImmersiveMove, { passive: true });
    on(dom.root, 'pointerleave', onImmersiveLeave);
    on(dom.root, 'pointerdown', onImmersiveDown, { passive: true });

    on(document, 'visibilitychange', function () { if (document.hidden) flushProgress(); });
    on(window, 'pagehide', function () { flushProgress(); });

    if (typeof ResizeObserver === 'function') {
      resizeObs = new ResizeObserver(onResize);
      resizeObs.observe(dom.measure);
      disposers.push(function () { if (resizeObs) { resizeObs.disconnect(); resizeObs = null; } });
    } else {
      on(window, 'resize', onResize);
    }
  }

  function unwire() {
    while (disposers.length) {
      const d = disposers.pop();
      try { d(); } catch (e) { /* teardown must not throw */ }
    }
    wired = false;
  }

  const AS_NAV_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown',
    ' ', 'Spacebar', 'Home', 'End'];
  function onKeyDown(e) {
    if (!state.open) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (typeof e.key !== 'string') return;
    // A key that moves the page holds auto-scroll, like scrolling by hand.
    // Any other key is the reader taking over (Shift/Tab alone are neither).
    if (asRunning && e.key !== 'Shift' && e.key !== 'Tab') {
      if (AS_NAV_KEYS.indexOf(e.key) !== -1) holdAutoscroll(false);
      else stopAutoscroll();
    }

    switch (e.key) {
      case 'Escape':
        // Esc belongs to the browser while full screen: it leaves full screen
        // and must not also close the book (some browsers still deliver it).
        if (fullscreenApi() && fullscreenApi().active()) return;
        e.preventDefault();
        if (pickerVisible()) { closePicker(); return; }
        if (readerSheetVisible() || document.querySelector('#novel-screen .vc-sheet:not([hidden])')) {
          closeSheet();
          try { if (window.NovelVoice && window.NovelVoice.closeSheet) window.NovelVoice.closeSheet(); } catch (err) {}
          hideStrandedVoiceSheet();
          syncBackdropInert();
        } else api.close();
        return;
      case 'ArrowRight': case 'ArrowLeft':
        e.preventDefault();
        // While listening, Left and Right step the narration a phrase back or
        // on, like the dock's skip buttons; the page follows the voice.
        if (window.NovelVoice && window.NovelVoice.isActive && window.NovelVoice.isActive()
            && typeof window.NovelVoice.skip === 'function') {
          window.NovelVoice.skip(e.key === 'ArrowRight' ? 1 : -1);
          return;
        }
        e.key === 'ArrowRight' ? nextPage() : prevPage(); return;
      case 'PageDown':
        e.preventDefault(); nextPage(); return;
      case 'PageUp':
        e.preventDefault(); prevPage(); return;
      case ' ': case 'Spacebar':
        e.preventDefault();
        // While listening, Space is the play/pause key, as in any player.
        if (!e.shiftKey && window.NovelVoice && window.NovelVoice.isActive && window.NovelVoice.isActive()) {
          window.NovelVoice.togglePlay();
          return;
        }
        e.shiftKey ? prevPage() : nextPage(); return;
      case 'ArrowDown':
        if (state.mode === 'paged') { e.preventDefault(); nextPage(); }
        return;
      case 'ArrowUp':
        if (state.mode === 'paged') { e.preventDefault(); prevPage(); }
        return;
      case 'Home':
        e.preventDefault();
        if (state.mode === 'paged') gotoPage(0, false); else dom.viewport.scrollTop = 0;
        return;
      case 'End':
        e.preventDefault();
        if (state.mode === 'paged') gotoPage(state.pageCount - 1, false);
        else dom.viewport.scrollTop = dom.viewport.scrollHeight;
        return;
    }

    switch (e.key.toLowerCase()) {
      case '[': goChapter(-1, 'start'); e.preventDefault(); return;
      case ']': goChapter(1, 'start'); e.preventDefault(); return;
      case '+': case '=':
        setPref('fontSize', clamp(state.prefs.fontSize + FONT_STEP, FONT_MIN, FONT_MAX), true);
        e.preventDefault(); return;
      case '-': case '_':
        setPref('fontSize', clamp(state.prefs.fontSize - FONT_STEP, FONT_MIN, FONT_MAX), true);
        e.preventDefault(); return;
      case 's': readerSheetVisible() ? closeSheet() : openSheet(); e.preventDefault(); return;
      case 'h': toggleChrome(); e.preventDefault(); return;
      case 'f':
        if (fullscreenApi()) { fullscreenApi().toggle(); e.preventDefault(); }
        return;
      case '?': openSheet(); e.preventDefault(); return;
    }
  }

  function onScroll() {
    if (state.mode === 'paged') return;
    // While the reader drives, every scroll (momentum included) is theirs:
    // keep auto-scroll parked until the page has been still for a moment.
    if (asHolding) asHoldUntil = performance.now() + AS_RESUME_MS;
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(function () {
      scrollRaf = 0;
      if (syncSuppressed()) return;
      trackCurrentChapter();
      syncPosition();
    });
  }

  // dividerIO reports threshold *crossings* through a band 8% of the viewport
  // tall. Scroll faster than that band is deep — a flick, a scrollbar drag —
  // and the divider passes it without ever flipping isIntersecting, so the
  // observer stays silent and state.chIndex freezes. That is not cosmetic:
  // applyWindow() then never runs, so sections collapsed behind the reader are
  // never re-filled, and scrolling back lands in an unbounded blank region.
  // Geometry is the source of truth; the observer is just the cheap fast path.
  function trackCurrentChapter() {
    if (state.mode !== 'infinite' || !state.stack.length) return;
    const rootTop = dom.viewport.getBoundingClientRect().top;
    const band = rootTop + dom.viewport.clientHeight * 0.08;
    let best = -1;
    for (let i = 0; i < state.stack.length; i++) {
      const sec = state.stack[i].section;
      if (!sec) continue;
      // The last section whose top is at or above the band is the one being read.
      if (sec.getBoundingClientRect().top <= band) best = i; else break;
    }
    if (best < 0) best = 0;
    const idx = chapterIndexOf(state.stack[best].chapter.id);
    if (idx >= 0) setCurrentChapter(idx);
  }

  let resizeTimer = 0;
  let lastSize = '';
  function measureKey() {
    return dom.measure.clientWidth + 'x' + (state.mode === 'paged' ? dom.measure.clientHeight : '');
  }
  function onResize() {
    if (!state.open) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      if (!state.open) return;
      // In the scroll modes .nv-measure is as tall as the text, so its height
      // changes every time endless mode appends, collapses or refills a
      // chapter. None of that reflows what the reader is looking at, and
      // restoring the anchor for it snapped the page back to the start of the
      // anchored line: the hitch auto-scroll showed at every chapter append.
      // Only the width reflows prose there; paged mode needs both.
      const size = measureKey();
      if (size === lastSize) return;
      lastSize = size;
      // The anchor recorded before the resize is the honest one: the geometry
      // on screen right now is already wrong for the new box.
      const anchor = state.anchor;
      layout();
      settleLayout(anchor);
    }, 120);
  }

  // ── Drag-to-turn ────────────────────────────────────────────────────────

  let drag = null;

  // Capture is taken when a drag is RECOGNISED, not when the pointer goes down.
  // Capturing on pointerdown retargets the compatibility mouse events too, so
  // the `click` that follows was delivered to .nv-zones instead of the
  // .nv-zone-* child that owns the listener — which made every tap zone dead
  // under a mouse: clicking to turn a page, and clicking the middle to hide the
  // chrome, both did nothing on a desktop. Touch is unaffected either way: the
  // browser sets implicit capture for direct-manipulation pointers itself.
  function onPointerDown(e) {
    if (state.mode !== 'paged' || !state.open) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // Any selection that got through anyway (one made before switching to
    // paged, or by a WebView that ignores user-select) would be stranded: the
    // zones swallow the tap that normally dismisses it. Touching them clears it.
    clearSelection();
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, t0: (performance || Date).now(), active: false };
  }

  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x0;
    const dy = e.clientY - drag.y0;
    if (!drag.active) {
      if (Math.abs(dx) < SWIPE_SLOP || Math.abs(dx) <= Math.abs(dy)) return;
      holdAutoscroll(true);
      drag.active = true;
      // Now that this is a drag, hold the pointer: the rest of it must reach us
      // even if it leaves the overlay or the window.
      try { dom.zones.setPointerCapture(e.pointerId); } catch (err) {}
      dom.doc.classList.remove('nv-animate');
    }
    drag.dx = resist(dx);
    dom.doc.style.transform = 'translate3d(' + (-state.page * pageStep() + drag.dx) + 'px, 0, 0)';
  }

  // Dragging past the first or last page of the chapter still moves — it just
  // moves reluctantly, which is how a reader learns there is nothing there.
  function resist(dx) {
    const atStart = state.page === 0 && dx > 0;
    const atEnd = state.page >= state.pageCount - 1 && dx < 0;
    const boundary = atStart ? state.chIndex === 0 : (atEnd ? state.chIndex === state.chapters.length - 1 : false);
    if ((atStart || atEnd) && boundary) return dx * RUBBER;
    return dx;
  }

  function onPointerUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    try { dom.zones.releasePointerCapture(e.pointerId); } catch (err) {}
    if (!d.active) return;
    releaseAutoscroll();

    suppressClickUntil = Date.now() + 350;
    const dt = Math.max(1, (performance || Date).now() - d.t0);
    const velocity = Math.abs(d.dx) / dt;                       // px/ms
    const threshold = Math.min(96, Math.max(40, state.colW * 0.18));
    const flick = velocity > 0.5 && Math.abs(d.dx) > 24;

    if (d.dx < 0 && (Math.abs(d.dx) > threshold || flick)) nextPage();
    else if (d.dx > 0 && (Math.abs(d.dx) > threshold || flick)) prevPage();
    else setTranslate(-state.page * pageStep(), true);          // spring back
  }

  function clearSelection() {
    try {
      const sel = window.getSelection && window.getSelection();
      if (sel && sel.rangeCount && !sel.isCollapsed) sel.removeAllRanges();
    } catch (err) { /* nothing to clear */ }
  }

  function swallowClick() {
    if (Date.now() < suppressClickUntil) { suppressClickUntil = 0; return true; }
    return false;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Voice bridge — docs/ARCHITECTURE.md §2.14
  //
  // The one blessed surface novel-voice.js drives the reader through. It is a
  // set of closures rather than raw state so the voice module can never hold
  // a stale entry or mutate reader internals; and narration moves the view
  // through settleLayout — the same path a font change takes — so listening
  // writes progress exactly the way reading does.
  // ─────────────────────────────────────────────────────────────────────────

  let voiceBridgeObj = null;

  function voiceBridge() {
    if (voiceBridgeObj) return voiceBridgeObj;
    voiceBridgeObj = {
      state: function () { return api.state(); },

      // The canonical text function — shared so the two modules can never
      // disagree about offsets (§2.14: sentence ranges ARE anchors).
      blockText: blockText,

      /** Chapter content by id, if the reader has it (stack or LRU cache). */
      entry: function (chapterId) {
        const e = entryFor(chapterId);
        const hidden = function (c, blocks) {
          return titlesHidden() && blocks && openingTitleHeading(blocks[0], c) ? 0 : -1;
        };
        if (e) return { chapter: e.chapter, blocks: e.blocks, hiddenBlock: hidden(e.chapter, e.blocks) };
        const d = state.loaded.get(chapterId);
        return d ? { chapter: d.chapter, blocks: d.blocks, hiddenBlock: hidden(d.chapter, d.blocks) } : null;
      },

      /** Chapter content by id, loaded if the reader does not have it, without
          navigating. → Promise<same shape as entry(), or null>. Preparing a
          book for listening walks every chapter through this. */
      loadEntry: function (chapterId) {
        const i = chapterIndexOf(chapterId);
        if (i < 0) return Promise.resolve(null);
        return loadChapter(i).then(function (d) {
          const e = voiceBridgeObj.entry(chapterId);
          if (e || !d) return e;
          // Pruned from the LRU between load and here: the data is still good.
          return { chapter: d.chapter, blocks: d.blocks,
                   hiddenBlock: titlesHidden() && openingTitleHeading(d.blocks[0], d.chapter) ? 0 : -1 };
        });
      },

      /** The rendered block elements for a chapter, or null when not in the
          DOM (not stacked, or an endless-mode collapsed spacer). */
      entryEls: function (chapterId) {
        const e = entryFor(chapterId);
        return e && !e.collapsed && e.blockEls.length ? e.blockEls : null;
      },

      chapters: function () {
        return state.chapters.map(function (c) { return { id: c.id, num: c.num, title: c.title }; });
      },

      chapterIndex: function (chapterId) { return chapterIndexOf(chapterId); },

      chapterLabel: function (chapterId) {
        const i = chapterIndexOf(chapterId);
        return chapterLabel(i >= 0 ? state.chapters[i] : null);
      },

      seriesInfo: function () {
        if (!state.series) return null;
        // `lang` is the BOOK's language (EPUB dc:language, catalogue
        // Series.language), not the app's. The voice module needs it to rank
        // device voices and to segment sentences — narrating a Japanese import
        // with an English voice is the same bug as showing it in the wrong font.
        const ch = state.chapters[state.chIndex];
        return {
          id: state.series.id,
          title: state.series.title || '',
          cover: state.series.cover || null,
          lang: (ch && ch.lang) || state.series.language || null,
        };
      },

      /** Is this character on the current page / inside the readable band?
          Narration only turns the page when this says no — following should
          feel like the page keeping up, not twitching per sentence. */
      anchorVisible: function (anchor) {
        if (!state.open || !anchor) return false;
        const entry = entryFor(anchor.chapterId);
        if (!entry || entry.collapsed) return false;
        const node = entry.blockEls[anchor.blockIdx];
        if (!node) return false;
        const rect = rectAtChar(node, anchor.charInBlock) || node.getBoundingClientRect();
        if (!rect || (!rect.width && !rect.height)) return false;
        if (state.mode === 'paged') {
          const docRect = dom.doc.getBoundingClientRect();
          const x = rect.left - docRect.left;
          const start = state.page * pageStep();
          return x >= start - 1 && x < start + state.colW - 1;
        }
        const vr = dom.viewport.getBoundingClientRect();
        const cs = getComputedStyle(dom.stage);
        const top = vr.top + stagePadTop();
        const bottom = vr.bottom - (parseFloat(cs.paddingBottom) || 0);
        return rect.top >= top - 2 && rect.bottom <= bottom + 2;
      },

      /** Bring an anchor into view. A layout-style move (settleLayout), so it
          restores rather than re-captures, and persists progress. */
      reveal: function (anchor) {
        if (!state.open || !anchor || !entryFor(anchor.chapterId)) return false;
        settleLayout({
          chapterId: anchor.chapterId,
          blockIdx: anchor.blockIdx | 0,
          charInBlock: anchor.charInBlock | 0,
        });
        return true;
      },

      /** Real chapter navigation — the same goChapter a tap on the footer
          uses, loading included. → Promise<boolean>. */
      goChapter: function (delta) { return goChapter(delta > 0 ? 1 : -1, 'start'); },

      /** Voice chrome (bar/sheet/scrim) mounts inside the reader root so the
          theme tokens cascade to it. */
      mount: function (node) { if (dom.root && node) dom.root.appendChild(node); },

      toast: toast,

      /** Mirrors the session on the header button. */
      listenPressed: function (on) {
        if (dom.listenBtn) {
          dom.listenBtn.setAttribute('aria-pressed', String(!!on));
          dom.listenBtn.classList.toggle('nv-listen-on', !!on);
        }
      },

      /** One sheet at a time: the voice sheet closes this reader's settings
          sheet when it opens, and openSheet() below returns the favour. */
      syncBackdrop: function () { syncBackdropInert(); },

      closeSettingsSheet: function () {
        closeSheet();
        closePicker();
        // Belt and braces. closeSheet() returns early when it believes there
        // is nothing to close, and the whole reason the voice sheet is calling
        // is that it is about to cover this one — so the backdrop must come
        // back either way, or its sheet is up over a header that ignores taps.
        syncBackdropInert();
      },
    };
    return voiceBridgeObj;
  }

  // Fire-and-forget: a throwing voice module must never break a page turn.
  function voiceNotify(kind, info) {
    try {
      if (window.NovelVoice && typeof window.NovelVoice.readerEvent === 'function') {
        window.NovelVoice.readerEvent(kind, info || null, voiceBridge());
      }
    } catch (e) { /* narration is an accessory, reading is the product */ }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Public API — docs/ARCHITECTURE.md §4
  // ─────────────────────────────────────────────────────────────────────────

  function resetSession() {
    teardownInfiniteObservers();
    clearTimeout(imgSettleTimer);
    clearTimeout(resizeTimer);
    clearTimeout(prefetchTimer); prefetchTimer = 0;
    if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
    if (immersiveRaf) { cancelAnimationFrame(immersiveRaf); immersiveRaf = 0; }
    stagePadCache = -1;
    state.stack = [];
    state.loaded.clear();
    state.pending.clear();
    state.page = 0;
    state.pageCount = 1;
    state.pct = 0;
    state.appending = false;
    lastSize = '';
    drag = null;
    if (dom.doc) dom.doc.textContent = '';
  }

  const api = {
    /**
     * open({ series, chapter, blocks, resume })
     *   series  : Series   (§1.1)
     *   chapter : Chapter  (§1.1)
     *   blocks  : Block[]  (§1.3) — already resolved by the caller
     *   resume  : { blockIdx, charOffset, pct } | null
     * Returns a Promise that settles once any stored progress has been
     * consulted; the reader is on screen well before it resolves.
     */
    open: function (opts) {
      const o = opts || {};
      if (!o.series || !o.chapter) {
        console.warn('[NovelReader] open() needs a series and a chapter');
        return Promise.resolve(false);
      }
      ensureDom();
      syncListen();
      resetSession();
      wire();

      state.open = true;
      state.series = o.series;
      state.chapters = Array.isArray(o.series.chapters) && o.series.chapters.length
        ? o.series.chapters : [o.chapter];
      const idx = chapterIndexOf(o.chapter.id);
      state.chIndex = idx >= 0 ? idx : 0;
      if (idx < 0) state.chapters = [o.chapter];

      // Prefs are per-series and synchronous, so the first paint is already in
      // the right typeface — no flash of the previous book's settings.
      readPrefs();
      applyPrefs();
      // The §9 budget for this session, read exactly once — tuning() consumers
      // re-read at session start, never per frame.
      maxLoaded = readMaxLoadedChapters();
      // Same contract as the cap above: read once per session, never per frame.
      immersive = readImmersive();
      immersiveIdleMs = readImmersiveIdleMs();
      immersiveAtEdge = false;
      stopAutoscroll();
      asBarOpen = false;
      readAutoscrollPref();
      syncAutoscrollUI();
      closeSheet();
      closePicker();
      applyProgressPref();
      toggleChrome(false);

      const data = chapterData(o.chapter, o.blocks, o.chapter.wordCount);
      state.loaded.set(o.chapter.id, data);
      const entry = makeEntry(data);
      state.stack = [entry];
      state.anchor = { chapterId: entry.chapter.id, blockIdx: 0, charInBlock: 0 };

      renderStack();
      if (typeof window.showScreen === 'function') window.showScreen(SCREEN_ID);
      else dom.root.style.display = 'block';

      layout();
      dom.viewport.scrollTop = 0;
      lastSize = measureKey();

      // Establish the top-of-chapter position and paint the chrome first, so a
      // reader with no stored progress sees a finished screen immediately.
      syncPosition();
      prefetchNeighbours();
      voiceNotify('open');
      try { dom.root.focus({ preventScroll: true }); } catch (e) {}

      // Resume is a layout operation, not a reader move: settleLayout, never
      // syncPosition, or the restored cursor is immediately overwritten by
      // whatever block happens to own the top of the page it landed on.
      const applyResume = function (r) {
        if (!state.open || !r) return;
        const cur = entryFor(entry.chapter.id);
        if (!cur) return;
        if (state.mode === 'infinite') applyWindow();
        settleLayout(anchorFromResume(cur, r), false);
      };

      let settled;
      if (o.resume) { applyResume(o.resume); settled = Promise.resolve(); }
      else if (window.Store) {
        settled = Promise.resolve(window.Store.getProgress(o.series.id))
          .then(function (p) {
            // Only resume when the stored row is about *this* chapter.
            if (p && p.chapterId === o.chapter.id) applyResume(p);
          })
          .catch(function () {});
      } else settled = Promise.resolve();

      // Opening with a bundled face persisted means the first layout above ran
      // on fallback metrics. Re-settle once the file is in — after the resume
      // has landed, so it is the reader's real position that gets carried.
      return settled.then(function () {
        settleWhenFontLands(state.prefs.fontFamily);
        return true;
      });
    },

    /**
     * close({ navigate })
     * Tears down every observer, timer and listener this module installed and
     * flushes progress. `navigate` defaults to true, which hands control back
     * to Catalogue (§2.2 — feature modules never call showScreen to go back).
     */
    close: function (opts) {
      const navigate = !opts || opts.navigate !== false;
      if (!state.open) {
        if (navigate) navigateAway();
        return;
      }
      // Stop narration before anything is torn down — the voice module reads
      // the reader's state to clean up its highlight.
      voiceNotify('close');
      stopAutoscroll();
      asBarOpen = false;
      progressDirty = true;
      flushProgress();
      state.open = false;

      closeSheet();
      closePicker();
      resetSession();
      unwire();

      clearTimeout(toastTimer);
      clearTimeout(turnTimer);
      cancelImmersive();
      immersiveAtEdge = false;
      if (progressTimer) { clearTimeout(progressTimer); progressTimer = 0; }
      progressDirty = false;

      // The root element stays in the document (hidden) and stays registered:
      // it is one node, and re-registering a fresh one on every chapter would
      // grow reader.js's screen set without bound.
      if (dom.toast) dom.toast.hidden = true;
      if (dom.root) dom.root.style.display = 'none';
      state.series = null;
      state.chapters = [];

      if (navigate) navigateAway();
    },

    isOpen: function () { return !!state.open; },

    /** Read-only diagnostics. Used by test/novel-reader.test.html. */
    state: function () {
      return {
        open: state.open,
        mode: state.mode,
        page: state.page,
        pageCount: state.pageCount,
        pct: state.pct,
        seriesId: state.series ? state.series.id : null,
        chapterIndex: state.chIndex,
        chapterId: state.chapters[state.chIndex] ? state.chapters[state.chIndex].id : null,
        anchor: { chapterId: state.anchor.chapterId, blockIdx: state.anchor.blockIdx, charInBlock: state.anchor.charInBlock },
        sections: state.stack.map(function (e) { return e.chapter.id; }),
        collapsed: state.stack.filter(function (e) { return e.collapsed; }).map(function (e) { return e.chapter.id; }),
        loadedCount: state.loaded.size,
        loadedIds: Array.from(state.loaded.keys()),
        maxLoadedChapters: maxLoaded,
        chromeHidden: chromeHidden(),
        immersive: immersive,
        sheetOpen: sheetOpen,
        layoutCount: layoutCount,
        prefs: Object.assign({}, state.prefs),
      };
    },
  };

  function navigateAway() {
    if (window.Catalogue && typeof window.Catalogue.goBack === 'function') window.Catalogue.goBack();
    else if (typeof window.showScreen === 'function') window.showScreen('home-screen');
  }

  window.NovelReader = api;
})();
