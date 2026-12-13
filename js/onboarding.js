// Offline Reader — first-run setup. Owns window.Onboarding.
//
// Replaces the first-run focus sheet in settings.js (which stays in that file,
// unshown, as a fallback when this module is absent). Each step is a
// full-screen page. The book-opening animation and the page-turn animation
// are retired (ANIMATE below); their code and CSS stay for a later revisit.
//
//   Onboarding.open()    start the setup (also what Settings > Run setup again calls)
//   Onboarding.isDone()  true once `app.onboarded` is set, or an older install
//                        already has an `app.focus`
//   Onboarding.maybeOffer()  open() unless done; settings.js's first-run hook
//
// Install page: shown unless already running as an app (native or home
// screen); detects iPhone vs Android, and offers Chrome's install prompt.
// Prefs written: app.focus, app.theme, novel.mode, novel.fontFamily,
// novel.fontSize, app.onboarded.
// Load order: after settings.js (it reads window.AppSettings at call time),
// before catalogue.js. Everything is built with createElement and textContent;
// the only markup strings are the static SVG constants below.
(function () {
  'use strict';

  const FOCUS_VALUES = ['books', 'comics', 'both'];
  const TURN_MS = 450;
  const OPEN_MS = 2550;
  const CLOSE_MS = 1900;
  // Retired: the opening book, the closing book and the page turns. Flip to
  // true to bring them back (the stage, keyframes and turn classes are intact).
  const ANIMATE = false;
  // Recomputed in open(): the install page is left out inside the installed app.
  let STEPS = 6;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const DIAMOND = '<path d="M12 2 L22 12 L12 22 L2 12 Z"/>';
  const ORNAMENT = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' + DIAMOND + '</svg>';

  // ── Helpers ───────────────────────────────────────────────────────────────

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function svgFrom(markup, cls) {
    const wrap = document.createElement('div');
    wrap.innerHTML = markup; // static constants only
    const s = wrap.firstChild;
    if (cls) s.setAttribute('class', cls);
    return s;
  }

  function prefGet(key, fallback) {
    try { if (window.Store && window.Store.prefs) return window.Store.prefs.get(key, fallback); }
    catch (e) { /* prefs down: defaults carry it */ }
    return fallback;
  }
  function prefSet(key, value) {
    try { if (window.Store && window.Store.prefs) window.Store.prefs.set(key, value); }
    catch (e) { /* not worth throwing over */ }
  }

  function reducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
    catch (e) { return false; }
  }
  function animateTurns() {
    return ANIMATE && !reducedMotion() && prefGet('reader.pageAnimation', true) !== false;
  }

  function isDone() {
    if (prefGet('app.onboarded', false) === true) return true;
    // Older installs chose a focus in the sheet this replaces.
    return FOCUS_VALUES.indexOf(prefGet('app.focus', null)) !== -1;
  }

  // Books and Web novels are the prose side; Comics the image side.
  function focusFor(sel) {
    const comics = sel.comics;
    const prose = sel.books || sel.web;
    if (comics && !prose) return 'comics';
    if (prose && !comics) return 'books';
    return 'both';
  }

  function selFromFocus(v) {
    if (v === 'comics') return { books: false, comics: true, web: false };
    if (v === 'books') return { books: true, comics: false, web: true };
    if (v === 'both') return { books: true, comics: true, web: true };
    return { books: false, comics: false, web: false };
  }

  // ── State ─────────────────────────────────────────────────────────────────

  let ui = null;           // { root, pages, stage, page }
  let step = 0;
  let busy = false;
  let touched = false;     // did the reader answer the focus question this run
  let sel = { books: false, comics: false, web: false };
  let inerted = [];
  let lastFocus = null;
  let offered = false;

  // ── Pages ─────────────────────────────────────────────────────────────────

  function head(title) {
    const h = el('h1', 'ob-h', title);
    h.tabIndex = -1;
    return h;
  }
  function ornament() {
    const d = el('div', 'ob-orn');
    d.setAttribute('aria-hidden', 'true');
    d.appendChild(svgFrom(ORNAMENT));
    return d;
  }

  function stepDots(n) {
    const wrap = el('div', 'ob-steps');
    wrap.setAttribute('role', 'img');
    wrap.setAttribute('aria-label', 'Step ' + (n + 1) + ' of ' + STEPS);
    for (let i = 0; i < STEPS; i++) {
      const s = svgFrom('<svg viewBox="0 0 24 24" fill="currentColor">' + DIAMOND + '</svg>');
      if (i === n) s.setAttribute('class', 'ob-on');
      else s.style.opacity = i < n ? '0.7' : '0.3';
      wrap.appendChild(s);
    }
    return wrap;
  }

  function choiceBtn(title, sub) {
    const b = el('button', 'ob-choice');
    b.type = 'button';
    b.appendChild(svgFrom('<svg viewBox="0 0 24 24" aria-hidden="true">' + DIAMOND + '</svg>', 'ob-mark'));
    const t = el('span');
    t.appendChild(el('span', 'ob-choice-t', title));
    if (sub) t.appendChild(el('span', 'ob-choice-s', sub));
    b.appendChild(t);
    return b;
  }

  function pageFocus() {
    const main = el('div', 'ob-main');
    main.appendChild(head('What do you read?'));
    main.appendChild(ornament());
    main.appendChild(el('p', 'ob-lede', 'Pick any that apply. This sets which tab opens first.'));
    const list = el('div', 'ob-choices');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', 'What you read');
    [['books', 'Books', 'EPUB and TXT'],
     ['comics', 'Comics', 'Manga, manhwa, CBZ'],
     ['web', 'Web novels', 'Chapters from links you paste']].forEach(function (c) {
      const b = choiceBtn(c[1], c[2]);
      b.dataset.value = c[0];
      b.setAttribute('aria-pressed', String(!!sel[c[0]]));
      b.addEventListener('click', function () {
        sel[c[0]] = !sel[c[0]];
        touched = true;
        b.setAttribute('aria-pressed', String(sel[c[0]]));
      });
      list.appendChild(b);
    });
    main.appendChild(list);
    return main;
  }

  function swatchList() {
    const S = window.AppSettings;
    const all = (S && S.themeSwatches) ? S.themeSwatches() : [];
    return all.filter(function (t) { return t[5] || t[0] === 'sepia-dark'; });
  }

  function currentTheme() {
    const S = window.AppSettings;
    if (S && typeof S.currentTheme === 'function') return S.currentTheme();
    return prefGet('app.theme', 'dark');
  }

  function pageTheme() {
    const main = el('div', 'ob-main');
    main.appendChild(head('Pick a look.'));
    main.appendChild(ornament());
    main.appendChild(el('p', 'ob-lede', 'This page changes as you choose.'));
    const grid = el('div', 'ob-swatches');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', 'App theme');
    const buttons = swatchList().map(function (t) {
      const b = el('button', 'ob-swatch');
      b.type = 'button';
      b.dataset.value = t[0];
      b.title = t[1];
      b.style.background = t[2];
      b.style.color = t[3];
      b.appendChild(el('span', 'ob-swatch-aa', 'Aa'));
      b.appendChild(el('span', 'ob-swatch-name', t[1]));
      b.addEventListener('click', function () { prefSet('app.theme', t[0]); sync(); });
      grid.appendChild(b);
      return b;
    });
    function sync() {
      const now = currentTheme();
      buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.value === now)); });
    }
    sync();
    main.appendChild(grid);
    return main;
  }

  function pageTurns() {
    const main = el('div', 'ob-main');
    main.appendChild(head('Page turns.'));
    main.appendChild(ornament());
    main.appendChild(el('p', 'ob-lede', 'How pages move when you read a book.'));
    const seg = el('div', 'ob-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Page turns');
    const anim = choiceBtn('Animated');
    const inst = choiceBtn('Instant');
    anim.dataset.value = 'animated';
    inst.dataset.value = 'instant';
    seg.appendChild(anim); seg.appendChild(inst);
    main.appendChild(seg);

    const preview = el('div', 'ob-preview');
    preview.setAttribute('aria-hidden', 'true');
    const mini = el('div', 'ob-mini');
    const under = el('div', 'ob-mini-leaf');
    const top = el('div', 'ob-mini-leaf ob-mini-top');
    for (let i = 0; i < 7; i++) { under.appendChild(el('i')); top.appendChild(el('i')); }
    mini.appendChild(under); mini.appendChild(top);
    preview.appendChild(mini);
    main.appendChild(preview);

    function sync() {
      const on = prefGet('reader.pageAnimation', true) !== false;
      anim.setAttribute('aria-pressed', String(on));
      inst.setAttribute('aria-pressed', String(!on));
    }
    function flip() {
      top.classList.remove('ob-flip');
      if (reducedMotion()) return;
      void top.offsetWidth;
      top.classList.add('ob-flip');
    }
    anim.addEventListener('click', function () { prefSet('reader.pageAnimation', true); sync(); flip(); });
    inst.addEventListener('click', function () { prefSet('reader.pageAnimation', false); sync(); });
    sync();
    return main;
  }


  // ── Reading mode and typeface ─────────────────────────────────────────────
  // Values and bounds mirror js/novel-reader.js (MODES, FONTS, FONT_MIN/MAX,
  // DEFAULTS). The comic reader keeps its mode per series, with no shared
  // pref, so only the novel keys are written.

  const MODE_CHOICES = [
    ['paged', 'Paged', 'Turn pages like a book',
      '<svg viewBox="0 0 32 24" aria-hidden="true"><rect x="3" y="3" width="11" height="18" rx="1.5"/><rect x="18" y="3" width="11" height="18" rx="1.5"/></svg>'],
    ['chapter', 'Scroll', 'One chapter at a time, scroll down',
      '<svg viewBox="0 0 32 24" aria-hidden="true"><rect x="9" y="2" width="14" height="20" rx="1.5"/><path d="M16 8 V16 M13 13 L16 16 L19 13"/></svg>'],
    ['infinite', 'Endless', 'Chapters flow into each other',
      '<svg viewBox="0 0 32 24" aria-hidden="true"><path d="M9 8 V4.5 A1.5 1.5 0 0 1 10.5 3 H21.5 A1.5 1.5 0 0 1 23 4.5 V8 M9 11 H23 M9 16 H23 M9 21 H23 M9 13.5 V19.5 M23 13.5 V19.5"/></svg>'],
  ];
  const MODE_VALUES = MODE_CHOICES.map(function (c) { return c[0]; });

  function pageMode() {
    const main = el('div', 'ob-main');
    main.appendChild(head('How do you like to read?'));
    main.appendChild(ornament());
    main.appendChild(el('p', 'ob-lede', 'This is how novels open. You can change it while reading.'));
    const list = el('div', 'ob-choices');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', 'Reading mode');
    let cur = prefGet('novel.mode', 'paged');
    if (MODE_VALUES.indexOf(cur) === -1) cur = 'paged';
    const buttons = MODE_CHOICES.map(function (c) {
      const b = choiceBtn(c[1], c[2]);
      b.dataset.value = c[0];
      b.appendChild(svgFrom(c[3], 'ob-pic'));
      b.addEventListener('click', function () { cur = c[0]; prefSet('novel.mode', cur); sync(); });
      list.appendChild(b);
      return b;
    });
    function sync() {
      buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.value === cur)); });
    }
    sync();
    main.appendChild(list);
    return main;
  }

  const FONT_CHOICES = [
    ['serif', 'Serif'], ['sans', 'Sans'], ['mono', 'Mono'],
    ['literata', 'Literata'], ['atkinson', 'Atkinson Hyperlegible'], ['dyslexic', 'OpenDyslexic'],
  ];
  const FONT_DEFAULT = 'serif';
  const SIZE_MIN = 14, SIZE_MAX = 32, SIZE_DEFAULT = 19;

  // Original text, two pages. Page 1 opens with a chapter heading.
  const SAMPLE = [
    { h: 'Chapter One: The Lamp at Harrow Quay', p: [
      'The ferry came in late that evening, riding low on a grey tide, and only three of us stepped onto the quay. A lamp hung from an iron arm above the ticket hut, swaying a little, though I could feel no wind.',
      'Mara was the last off. She stood a moment with her bag against her chest and looked up at the lamp as if it had spoken to her. Then she laughed, short and embarrassed, and asked me which way to the inn.',
      'I pointed along the wall. The cobbles shone wet, and somewhere behind the warehouses a bell rang the hour twice, as it always did when it had forgotten itself.',
      'We walked in silence. The fishing boats were drawn up in a row along the slipway, their names painted in white on blue: Patience, Good Hope, Little Wren. Nets hung drying from a rail, stiff with salt, and a cat watched us from the top of a barrel without bothering to move.',
      'At the corner Mara stopped again. "Do you hear that?" she asked. I listened, and heard only the water working at the stones, patient and endless, the way it had worked at them for a thousand years before either of us arrived.',
    ] },
    { h: null, p: [
      'The inn kept its fire burning all year, and its keeper kept a ledger no one else was allowed to read. He wrote our names in it without looking up, then slid two keys across the counter with a nod that meant supper was over.',
      'Upstairs, the room smelled of cedar and old rain. Mara set her bag on the bed, opened the shutters, and leaned out into the dark. Far down the harbour, a single light answered the lamp on the quay.',
      '"Someone is waiting for us," she said. I did not argue. In my experience, the people who wait at the end of a long road are rarely the ones who sent for you, but they are almost always the ones who know why.',
      'We ate bread and cold mutton by the window while the fire below settled into a low red glow. Neither of us mentioned the lamp again, but every so often Mara glanced toward the harbour, and every time she did, the far light was still there.',
      'Near midnight it went out. A moment later, so did ours, though no hand had touched it, and the only sound left in the room was the slow tick of the rain beginning again against the glass.',
    ] },
  ];

  function pageType() {
    const main = el('div', 'ob-main ob-main-type');
    main.appendChild(head('Pick a typeface and size.'));
    main.appendChild(ornament());

    let face = prefGet('novel.fontFamily', FONT_DEFAULT);
    if (!FONT_CHOICES.some(function (c) { return c[0] === face; })) face = FONT_DEFAULT;
    let size = Math.round(Number(prefGet('novel.fontSize', SIZE_DEFAULT)));
    if (!isFinite(size)) size = SIZE_DEFAULT;
    size = Math.min(SIZE_MAX, Math.max(SIZE_MIN, size));

    const faces = el('div', 'ob-faces');
    faces.setAttribute('role', 'group');
    faces.setAttribute('aria-label', 'Typeface');
    const faceBtns = FONT_CHOICES.map(function (c) {
      const b = el('button', 'ob-face', c[1]);
      b.type = 'button';
      b.dataset.value = c[0];
      b.dataset.font = c[0];
      b.addEventListener('click', function () { face = c[0]; prefSet('novel.fontFamily', face); sync(); });
      faces.appendChild(b);
      return b;
    });
    main.appendChild(faces);

    const stepper = el('div', 'ob-size');
    stepper.setAttribute('role', 'group');
    stepper.setAttribute('aria-label', 'Text size');
    const dec = el('button', 'ob-size-btn ob-size-dec', 'A-');
    const inc = el('button', 'ob-size-btn ob-size-inc', 'A+');
    dec.type = 'button'; inc.type = 'button';
    dec.setAttribute('aria-label', 'Smaller text');
    inc.setAttribute('aria-label', 'Larger text');
    const readout = el('span', 'ob-size-val');
    readout.setAttribute('aria-live', 'polite');
    function bump(d) {
      size = Math.min(SIZE_MAX, Math.max(SIZE_MIN, size + d));
      prefSet('novel.fontSize', size);
      sync();
    }
    dec.addEventListener('click', function () { bump(-1); });
    inc.addEventListener('click', function () { bump(1); });
    stepper.appendChild(dec); stepper.appendChild(readout); stepper.appendChild(inc);
    main.appendChild(stepper);

    // The sample: a scroll-snap strip of two pages.
    const sample = el('div', 'ob-sample');
    sample.dataset.font = face;
    const strip = el('div', 'ob-strip');
    strip.tabIndex = 0;
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-roledescription', 'carousel');
    strip.setAttribute('aria-label', 'Sample pages. Swipe or use the arrow keys.');
    const pages = SAMPLE.map(function (pg, i) {
      const d = el('div', 'ob-sp');
      d.dataset.index = String(i);
      d.setAttribute('role', 'group');
      d.setAttribute('aria-label', 'Page ' + (i + 1) + ' of ' + SAMPLE.length);
      if (pg.h) d.appendChild(el('h2', 'ob-sp-h', pg.h));
      pg.p.forEach(function (t) { d.appendChild(el('p', 'ob-sp-p', t)); });
      strip.appendChild(d);
      return d;
    });
    sample.appendChild(strip);
    main.appendChild(sample);

    const dots = el('div', 'ob-dots');
    dots.setAttribute('role', 'group');
    dots.setAttribute('aria-label', 'Sample page');
    const dotBtns = SAMPLE.map(function (_, i) {
      const b = el('button', 'ob-dot');
      b.type = 'button';
      b.dataset.index = String(i);
      b.setAttribute('aria-label', 'Page ' + (i + 1) + ' of ' + SAMPLE.length);
      b.appendChild(el('span', 'ob-dot-n', (i + 1) + ' / ' + SAMPLE.length));
      b.addEventListener('click', function () { show(i); });
      dots.appendChild(b);
      return b;
    });
    main.appendChild(dots);

    let idx = 0;
    function mark(i) {
      idx = i;
      dotBtns.forEach(function (b, j) { b.setAttribute('aria-current', j === i ? 'true' : 'false'); });
    }
    function show(i) {
      i = Math.min(SAMPLE.length - 1, Math.max(0, i));
      mark(i);
      const x = pages[i].offsetLeft - strip.offsetLeft;
      try { strip.scrollTo({ left: x, behavior: reducedMotion() ? 'auto' : 'smooth' }); }
      catch (e) { strip.scrollLeft = x; }
    }
    strip.addEventListener('scroll', function () {
      const w = strip.clientWidth || 1;
      const i = Math.min(SAMPLE.length - 1, Math.max(0, Math.round(strip.scrollLeft / w)));
      if (i !== idx) mark(i);
    }, { passive: true });
    strip.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); show(idx + 1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); show(idx - 1); }
    });

    function sync() {
      sample.dataset.font = face;
      sample.style.setProperty('--ob-fs', size + 'px');
      faceBtns.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.value === face)); });
      readout.textContent = size + ' px';
      dec.disabled = size <= SIZE_MIN;
      inc.disabled = size >= SIZE_MAX;
    }
    sync();
    mark(0);
    return main;
  }

  // A simplified drawing of the home screen, showing the real two-step path to
  // importing: the My Library tab (step 1; on a phone it sits past the edge of
  // the tab row), then the accent "+ Add series" button that only that tab's
  // toolbar shows (step 2; catalogue.js hides it on every other tab). Colors
  // are theme variables, so it repaints live with the theme picked on page 2.
  const MOCK = [
    '<svg class="ob-mock" viewBox="0 0 320 226" role="img" aria-label="The home screen: step 1, the My Library tab; step 2, the Add series button">',
    '<rect x="0.5" y="0.5" width="319" height="225" rx="14" fill="var(--bg)" stroke="var(--border)"/>',
    // header: logo diamond + search bar
    '<g transform="translate(14 14) scale(0.0547)" fill="var(--accent)">',
    '<path d="M256 112 L400 256 L256 400 L112 256 Z" opacity="0.8"/>',
    '<path d="M256 144 L368 256 L256 368 L144 256 Z" fill="var(--bg)"/>',
    '<path d="M256 176 L336 256 L256 336 L176 256 Z"/></g>',
    '<rect x="52" y="14" width="254" height="28" rx="14" fill="var(--text)" fill-opacity="0.08"/>',
    '<circle cx="68" cy="28" r="4.5" fill="none" stroke="var(--muted)" stroke-width="1.5"/>',
    '<path d="M71.5 31.5 L75 35" stroke="var(--muted)" stroke-width="1.5" stroke-linecap="round"/>',
    '<rect x="82" y="25" width="58" height="6" rx="3" fill="var(--muted)" fill-opacity="0.5"/>',
    // tab chips
    '<g font-size="9" font-weight="600" fill="var(--muted)" text-anchor="middle">',
    '<rect x="14" y="54" width="34" height="22" rx="7" fill="var(--text)" fill-opacity="0.08" stroke="var(--border)"/><text x="31" y="68">All</text>',
    '<rect x="54" y="54" width="48" height="22" rx="7" fill="var(--text)" fill-opacity="0.08" stroke="var(--border)"/><text x="78" y="68">Manga</text>',
    '<rect x="108" y="54" width="54" height="22" rx="7" fill="var(--text)" fill-opacity="0.08" stroke="var(--border)"/><text x="135" y="68">Manhwa</text>',
    '<rect x="226" y="54" width="80" height="22" rx="7" fill="var(--accent)" fill-opacity="0.16" stroke="var(--accent)"/><text x="266" y="68" fill="var(--text)">My Library</text>',
    '</g>',
    '<g fill="var(--muted)" fill-opacity="0.6"><circle cx="186" cy="65" r="1.6"/><circle cx="194" cy="65" r="1.6"/><circle cx="202" cy="65" r="1.6"/></g>',
    // toolbar row (My Library's): Goals, Settings, Add series, view switch
    '<rect x="14" y="98" width="40" height="6" rx="3" fill="var(--muted)" fill-opacity="0.5"/>',
    '<rect x="120" y="90" width="34" height="22" rx="7" fill="var(--text)" fill-opacity="0.08" stroke="var(--border)"/>',
    '<rect x="160" y="90" width="34" height="22" rx="7" fill="var(--text)" fill-opacity="0.08" stroke="var(--border)"/>',
    '<g class="ob-add">',
    '<rect x="200" y="90" width="78" height="22" rx="7" fill="var(--accent)"/>',
    '<path d="M213 101 H221 M217 97 V105" stroke="var(--bg)" stroke-width="1.8" stroke-linecap="round"/>',
    '<text x="227" y="104.6" font-size="9" font-weight="700" fill="var(--bg)">Add series</text></g>',
    '<rect x="284" y="90" width="22" height="22" rx="7" fill="var(--text)" fill-opacity="0.08" stroke="var(--border)"/>',
    // rings + step numbers
    '<g fill="none" stroke="var(--accent)" stroke-width="2">',
    '<rect x="221" y="49" width="90" height="32" rx="11"/>',
    '<rect x="195" y="85" width="88" height="32" rx="11"/></g>',
    '<g font-size="9" font-weight="700" text-anchor="middle">',
    '<circle cx="221" cy="49" r="8" fill="var(--accent)"/><text x="221" y="52.2" fill="var(--bg)">1</text>',
    '<circle cx="195" cy="85" r="8" fill="var(--accent)"/><text x="195" y="88.2" fill="var(--bg)">2</text></g>',
    // cover cards
    '<g fill="var(--text)" fill-opacity="0.08" stroke="var(--border)">',
    '<rect x="14" y="128" width="90" height="84" rx="8"/><rect x="115" y="128" width="90" height="84" rx="8"/><rect x="216" y="128" width="90" height="84" rx="8"/></g>',
    '<g fill="var(--accent)" fill-opacity="0.35"><path d="M59 152 L69 162 L59 172 L49 162 Z"/><path d="M160 152 L170 162 L160 172 L150 162 Z"/><path d="M261 152 L271 162 L261 172 L251 162 Z"/></g>',
    '<g fill="var(--muted)" fill-opacity="0.5"><rect x="24" y="190" width="52" height="5" rx="2.5"/><rect x="125" y="190" width="44" height="5" rx="2.5"/><rect x="226" y="190" width="56" height="5" rx="2.5"/></g>',
    '</svg>',
  ].join('');

  function pageAdd() {
    const main = el('div', 'ob-main');
    main.appendChild(head('Adding your own stuff.'));
    main.appendChild(ornament());
    main.appendChild(svgFrom(MOCK));
    main.appendChild(el('p', 'ob-copy',
      '1. Swipe the tabs to My Library. 2. Tap Add series. Pick an EPUB, CBZ, ZIP or TXT from your device, or paste a link to a series.'));
    return main;
  }

  // ── Install (add to home screen) ──────────────────────────────────────────

  // Chrome / Edge on Android and desktop hand us a real install prompt. Keep
  // it so the install page can offer a one-tap button.
  let installPrompt = null;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    installPrompt = e;
  });
  window.addEventListener('appinstalled', function () { installPrompt = null; });

  function installOS() {
    const ua = navigator.userAgent || '';
    // iPadOS reports itself as a Mac; the touch points give it away.
    if (/iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ios';
    if (/Android/i.test(ua)) return 'android';
    return 'desktop';
  }

  // Already running as an app: the native build, or a home-screen install.
  function alreadyInstalled() {
    if (window.Platform && window.Platform.isNative) return true;
    try { if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) return true; }
    catch (e) { /* old engines */ }
    return navigator.standalone === true;
  }

  // Ring + numbered badge, the same marks as the home-screen mock.
  function ringMarks(rings) {
    return '<g fill="none" stroke="var(--accent)" stroke-width="2">' +
      rings.map(function (r) { return '<rect x="' + r[0] + '" y="' + r[1] + '" width="' + r[2] + '" height="' + r[3] + '" rx="' + (r[4] || 10) + '"/>'; }).join('') +
      '</g><g font-size="9" font-weight="700" text-anchor="middle">' +
      rings.map(function (r, i) { return '<circle cx="' + r[0] + '" cy="' + r[1] + '" r="8" fill="var(--accent)"/><text x="' + r[0] + '" y="' + (r[1] + 3.2) + '" fill="var(--bg)">' + (i + 1) + '</text>'; }).join('') +
      '</g>';
  }

  const LOGO_MINI = function (x, y, scale) {
    return '<g transform="translate(' + x + ' ' + y + ') scale(' + scale + ')" fill="var(--accent)">' +
      '<path d="M256 112 L400 256 L256 400 L112 256 Z" opacity="0.8"/>' +
      '<path d="M256 144 L368 256 L256 368 L144 256 Z" fill="var(--bg)"/>' +
      '<path d="M256 176 L336 256 L256 336 L176 256 Z"/></g>';
  };

  // Page content lines inside a phone screen.
  function phoneLines(x, y, n) {
    let out = '<g fill="var(--muted)" fill-opacity="0.35">';
    const widths = [96, 110, 84, 104, 70, 100, 90];
    for (let i = 0; i < n; i++) out += '<rect x="' + x + '" y="' + (y + i * 13) + '" width="' + widths[i % widths.length] + '" height="5" rx="2.5"/>';
    return out + '</g>';
  }

  // iPhone: Safari's Share button, then "Add to Home Screen" in the sheet.
  const MOCK_IOS = [
    '<svg class="ob-mock ob-mock-install" viewBox="0 0 320 210" role="img" aria-label="iPhone Safari: step 1, the Share button at the bottom; step 2, Add to Home Screen in the share sheet">',
    // phone
    '<rect x="8.5" y="4.5" width="140" height="201" rx="20" fill="var(--bg)" stroke="var(--border)"/>',
    '<rect x="58" y="12" width="40" height="9" rx="4.5" fill="var(--text)" fill-opacity="0.85"/>',
    LOGO_MINI(20, 30, 0.045),
    '<rect x="46" y="38" width="60" height="6" rx="3" fill="var(--text)" fill-opacity="0.45"/>',
    phoneLines(22, 62, 6),
    // address bar + toolbar
    '<rect x="20" y="148" width="116" height="18" rx="9" fill="var(--text)" fill-opacity="0.08"/>',
    '<rect x="52" y="154.5" width="52" height="5" rx="2.5" fill="var(--muted)" fill-opacity="0.6"/>',
    '<g stroke="var(--text)" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round" opacity="0.8">',
    '<path d="M30 180 L25 185 L30 190"/>',
    '<path d="M50 180 L55 185 L50 190" opacity="0.4"/>',
    // share: square with an up arrow
    '<path d="M73 181 H70 V193 H86 V181 H83"/><path d="M78 176 V187 M74 180 L78 176 L82 180"/>',
    '<path d="M100 178 h9 a2 2 0 0 1 2 2 v11 a2 2 0 0 1 -2 2 h-9 z M105 178 v15"/>',
    '<rect x="123" y="179" width="12" height="12" rx="2.5"/>',
    '</g>',
    // arrow between panels
    '<path d="M156 105 L164 105 M160 101 L164 105 L160 109" stroke="var(--muted)" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
    // share sheet
    '<rect x="172.5" y="40.5" width="139" height="165" rx="16" fill="var(--text)" fill-opacity="0.06" stroke="var(--border)"/>',
    '<rect x="226" y="47" width="32" height="4" rx="2" fill="var(--muted)" fill-opacity="0.5"/>',
    '<g font-size="9.5" fill="var(--text)">',
    '<rect x="182" y="60" width="120" height="26" rx="8" fill="var(--bg)"/><text x="192" y="76.5">Copy</text>',
    '<rect x="182" y="90" width="120" height="26" rx="8" fill="var(--bg)"/><text x="192" y="106.5">Add to Reading List</text>',
    '<rect x="182" y="120" width="120" height="26" rx="8" fill="var(--bg)"/><text x="192" y="136.5" font-weight="700" font-size="9">Add to Home Screen</text>',
    '<rect x="182" y="150" width="120" height="26" rx="8" fill="var(--bg)"/><text x="192" y="166.5">Find on Page</text>',
    '</g>',
    '<g stroke="var(--text)" stroke-width="1.4" fill="none" stroke-linecap="round" opacity="0.8">',
    '<rect x="288" y="127.5" width="10" height="10" rx="2.5"/><path d="M293 130 v5 M290.5 132.5 h5"/></g>',
    ringMarks([[64, 172, 28, 26], [178, 116, 128, 34]]),
    '</svg>',
  ].join('');

  // Android: Chrome's three-dot menu, then "Add to Home screen" / "Install app".
  const MOCK_ANDROID = [
    '<svg class="ob-mock ob-mock-install" viewBox="0 0 320 210" role="img" aria-label="Android Chrome: step 1, the three-dot menu at the top right; step 2, Add to Home screen or Install app">',
    '<rect x="8.5" y="4.5" width="140" height="201" rx="20" fill="var(--bg)" stroke="var(--border)"/>',
    '<circle cx="78" cy="13" r="3" fill="var(--text)" fill-opacity="0.85"/>',
    // address bar with the menu
    '<rect x="18" y="24" width="98" height="20" rx="10" fill="var(--text)" fill-opacity="0.08"/>',
    '<rect x="30" y="31.5" width="56" height="5" rx="2.5" fill="var(--muted)" fill-opacity="0.6"/>',
    '<g fill="var(--text)" fill-opacity="0.85"><circle cx="133" cy="28" r="1.8"/><circle cx="133" cy="34" r="1.8"/><circle cx="133" cy="40" r="1.8"/></g>',
    LOGO_MINI(20, 54, 0.045),
    '<rect x="46" y="62" width="60" height="6" rx="3" fill="var(--text)" fill-opacity="0.45"/>',
    phoneLines(22, 88, 7),
    '<rect x="56" y="194" width="44" height="4" rx="2" fill="var(--text)" fill-opacity="0.35"/>',
    '<path d="M156 105 L164 105 M160 101 L164 105 L160 109" stroke="var(--muted)" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
    // menu
    '<rect x="172.5" y="14.5" width="139" height="184" rx="14" fill="var(--bg)" stroke="var(--border)"/>',
    '<g font-size="9.5" fill="var(--text)">',
    '<text x="186" y="40">New tab</text>',
    '<text x="186" y="66">History</text>',
    '<text x="186" y="92">Downloads</text>',
    '<text x="186" y="118">Bookmarks</text>',
    '<text x="200" y="148" font-weight="700">Add to Home screen</text>',
    '<text x="186" y="182">Settings</text>',
    '</g>',
    '<g stroke="var(--text)" stroke-width="1.4" fill="none" stroke-linecap="round" stroke-linejoin="round" opacity="0.8">',
    '<rect x="186" y="139" width="8" height="13" rx="1.8"/><path d="M190 142.5 v5 M187.5 145 h5"/></g>',
    ringMarks([[125, 21, 16, 26, 8], [180, 130, 126, 28]]),
    '</svg>',
  ].join('');

  const INSTALL_STEPS = {
    ios: [
      ['Open this page in ', 'Safari', ' and tap ', 'Share', ' (the square with an arrow). On newer iPhones it sits inside the ', '•••', ' menu.'],
      ['Scroll down and tap ', 'Add to Home Screen', '.'],
      ['Tap ', 'Add', '. The diamond icon lands on your home screen.'],
    ],
    android: [
      ['In ', 'Chrome', ', tap the ', '⋮', ' menu at the top right.'],
      ['Tap ', 'Add to Home screen', ' (some phones say ', 'Install app', ').'],
      ['Tap ', 'Install', '. The diamond icon lands on your home screen.'],
    ],
  };

  function stepsList(os) {
    const ol = el('ol', 'ob-install-steps');
    INSTALL_STEPS[os].forEach(function (parts) {
      const li = el('li');
      // Odd parts are the words to look for on screen.
      parts.forEach(function (t, i) { li.appendChild(i % 2 ? el('strong', null, t) : document.createTextNode(t)); });
      ol.appendChild(li);
    });
    return ol;
  }

  function pageInstall() {
    const main = el('div', 'ob-main ob-main-install');
    main.appendChild(head('Put it on your home screen.'));
    main.appendChild(ornament());
    const detected = installOS();
    main.appendChild(el('p', 'ob-lede', detected === 'desktop'
      ? 'On your phone, open this site and follow these steps. It then opens full screen like an app and keeps your library offline.'
      : 'It then opens full screen like an app, with its own icon, and keeps your library offline.'));

    if (installPrompt) {
      const now = el('button', 'ob-btn ob-install-now', 'Install now');
      now.type = 'button';
      now.addEventListener('click', function () {
        const p = installPrompt;
        if (!p) return;
        installPrompt = null;
        try {
          p.prompt();
          Promise.resolve(p.userChoice).then(function (c) {
            if (c && c.outcome === 'accepted') now.textContent = 'Installed';
            now.disabled = true;
          }, function () {});
        } catch (e) { now.disabled = true; }
      });
      main.appendChild(now);
    }

    let os = detected === 'android' ? 'android' : 'ios';
    const seg = el('div', 'ob-seg ob-os');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Phone');
    const panel = el('div', 'ob-install-panel');
    const buttons = [['ios', 'iPhone'], ['android', 'Android']].map(function (c) {
      const b = choiceBtn(c[1]);
      b.dataset.value = c[0];
      b.addEventListener('click', function () { os = c[0]; render(); });
      seg.appendChild(b);
      return b;
    });
    function render() {
      buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.value === os)); });
      panel.textContent = '';
      panel.appendChild(svgFrom(os === 'ios' ? MOCK_IOS : MOCK_ANDROID));
      panel.appendChild(stepsList(os));
    }
    main.appendChild(seg);
    main.appendChild(panel);
    render();
    return main;
  }

  function pageDone() {
    const main = el('div', 'ob-main');
    main.appendChild(head('You’re set.'));
    main.appendChild(ornament());
    main.appendChild(el('p', 'ob-copy', 'Change any of this later in Settings.'));
    return main;
  }

  // pageTurns is retired with the animations; it stays defined for a revisit.
  const ALL_BUILDERS = [pageFocus, pageTheme, pageMode, pageType, pageAdd, pageInstall, pageDone];
  let BUILDERS = ALL_BUILDERS;
  function planSteps() {
    BUILDERS = alreadyInstalled()
      ? ALL_BUILDERS.filter(function (b) { return b !== pageInstall; })
      : ALL_BUILDERS;
    STEPS = BUILDERS.length;
  }

  function buildPage(n) {
    const page = el('section', 'ob-page');
    page.dataset.step = String(n);
    const top = el('div', 'ob-top');
    top.appendChild(stepDots(n));
    const skip = el('button', 'ob-link ob-skip', 'Skip');
    skip.type = 'button';
    skip.addEventListener('click', function () { finish(true); });
    top.appendChild(skip);
    page.appendChild(top);
    page.appendChild(BUILDERS[n]());

    const nav = el('div', 'ob-nav');
    if (n > 0) {
      const back = el('button', 'ob-link ob-back', 'Back');
      back.type = 'button';
      back.addEventListener('click', function () { go(n - 1); });
      nav.appendChild(back);
    } else {
      nav.appendChild(el('span', 'ob-spacer'));
    }
    const last = n === STEPS - 1;
    const next = el('button', 'ob-btn ob-next', last ? 'Start reading' : 'Next');
    next.type = 'button';
    next.addEventListener('click', function () { if (last) finish(false); else go(n + 1); });
    nav.appendChild(next);
    page.appendChild(nav);
    return page;
  }

  function focusHeading(page) {
    const h = page.querySelector('.ob-h');
    if (h) { try { h.focus({ preventScroll: true }); } catch (e) {} }
  }

  // ── Turning ───────────────────────────────────────────────────────────────

  function go(n) {
    if (!ui || busy || n < 0 || n >= STEPS || n === step) return;
    const old = ui.page;
    const fwd = n > step;
    const next = buildPage(n);
    step = n;
    ui.page = next;
    if (!animateTurns()) {
      ui.pages.replaceChild(next, old);
      focusHeading(next);
      return;
    }
    busy = true;
    old.inert = true;
    if (fwd) {
      next.classList.add('ob-under');
      ui.pages.insertBefore(next, old);
      old.classList.add('ob-out');
    } else {
      next.classList.add('ob-in');
      ui.pages.appendChild(next);
      old.classList.add('ob-under');
    }
    focusHeading(next);
    setTimeout(function () {
      if (old.parentNode) old.parentNode.removeChild(old);
      next.classList.remove('ob-under', 'ob-in');
      busy = false;
    }, TURN_MS + 30);
  }

  // ── Open / close ──────────────────────────────────────────────────────────

  const COVER_EMBLEM = '<svg viewBox="0 0 512 512" fill="currentColor" aria-hidden="true">' +
    '<path d="M256 112 L400 256 L256 400 L112 256 Z" opacity="0.8"/>' +
    '<path d="M256 144 L368 256 L256 368 L144 256 Z" fill="var(--bg, #0a0a0a)"/>' +
    '<path d="M256 176 L336 256 L256 336 L176 256 Z"/></svg>';

  function buildStage() {
    const stage = el('div', 'ob-stage');
    stage.setAttribute('aria-hidden', 'true');
    const rise = el('div', 'ob-rise');
    const slide = el('div', 'ob-slide');
    const zoom = el('div', 'ob-zoom');
    const box = el('div', 'ob-bookbox');
    box.appendChild(el('div', 'ob-bk-page'));
    const cover = el('div', 'ob-cover');
    const front = el('div', 'ob-cover-front');
    front.appendChild(svgFrom(COVER_EMBLEM));
    cover.appendChild(front);
    const back = el('div', 'ob-cover-back');
    back.appendChild(svgFrom(ORNAMENT));
    cover.appendChild(back);
    box.appendChild(cover);
    zoom.appendChild(box);
    slide.appendChild(zoom);
    rise.appendChild(slide);
    stage.appendChild(rise);
    return stage;
  }

  // How far the closed book must scale so its page covers the viewport.
  function setFill(root) {
    const probe = root.querySelector('.ob-rise');
    // offsetWidth/Height ignore transforms, so mid-rise scale does not matter.
    const w = probe ? probe.offsetWidth : 150;
    const h = probe ? probe.offsetHeight : 210;
    const vw = window.innerWidth, vh = window.innerHeight;
    root.style.setProperty('--ob-fill', String(Math.max(vw / w, vh / h) * 1.04));
  }

  function setInert(on, root) {
    if (on) {
      inerted = [];
      Array.prototype.forEach.call(document.body.children, function (n) {
        if (n === root || n.tagName === 'SCRIPT') return;
        if (!n.inert) { n.inert = true; inerted.push(n); }
      });
    } else {
      inerted.forEach(function (n) { n.inert = false; });
      inerted = [];
    }
  }

  function onKey(e) {
    if (!ui) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finish(true);
    } else if (e.key === 'Tab') {
      // Keep Tab inside the dialog.
      const items = Array.prototype.filter.call(
        ui.page.querySelectorAll('button'), function (b) { return !b.disabled; });
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }

  function open() {
    if (ui) return;
    lastFocus = document.activeElement;
    const reduced = !ANIMATE || reducedMotion();
    planSteps();
    step = 0;
    busy = false;
    touched = false;
    const existing = prefGet('app.focus', null);
    sel = FOCUS_VALUES.indexOf(existing) !== -1 && prefGet('app.onboarded', false) === true
      ? selFromFocus(existing) : { books: false, comics: false, web: false };

    const root = el('div', 'ob-root');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'Setup');
    root.appendChild(el('div', 'ob-backdrop'));
    const pages = el('div', 'ob-pages');
    const first = buildPage(0);
    pages.appendChild(first);
    ui = { root: root, pages: pages, page: first };

    if (reduced) {
      root.dataset.phase = 'page';
    } else {
      root.dataset.phase = 'open';
      root.appendChild(buildStage());
    }
    root.appendChild(pages);
    document.body.appendChild(root);
    setInert(true, root);
    window.addEventListener('keydown', onKey, true);

    if (reduced) { focusHeading(first); return; }
    setFill(root);
    busy = true;
    setTimeout(function () {
      if (!ui || ui.root !== root) return;
      root.dataset.phase = 'page';
      busy = false;
      focusHeading(ui.page);
    }, OPEN_MS);
  }

  function finish(skipped) {
    if (!ui) return;
    const root = ui.root;
    if (root.dataset.closing) return;
    // Answer the focus question: what was picked, else keep an earlier choice,
    // else 'both'.
    if (touched) prefSet('app.focus', focusFor(sel));
    else if (FOCUS_VALUES.indexOf(prefGet('app.focus', null)) === -1) prefSet('app.focus', 'both');
    prefSet('app.onboarded', true);
    root.dataset.closing = '1';
    window.removeEventListener('keydown', onKey, true);

    function teardown() {
      if (root.parentNode) root.parentNode.removeChild(root);
      setInert(false);
      ui = null;
      if (lastFocus && document.contains(lastFocus)) { try { lastFocus.focus(); } catch (e) {} }
      lastFocus = null;
    }
    if (!ANIMATE || reducedMotion() || skipped) { teardown(); return; }
    setFill(root);
    if (!root.querySelector('.ob-stage')) root.insertBefore(buildStage(), root.querySelector('.ob-pages'));
    root.dataset.phase = 'close';
    setTimeout(teardown, CLOSE_MS);
  }

  function maybeOffer() {
    if (offered || ui || isDone()) return false;
    offered = true;
    open();
    return true;
  }

  window.Onboarding = { open: open, isDone: isDone, maybeOffer: maybeOffer };
})();
