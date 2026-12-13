// Loads js/novel-voice.js only while the `voice.enabled` pref is true (default
// false: read aloud is experimental and opt-in from Settings).
//
// novel-reader.js and the rest guard on window.NovelVoice, so "not loaded"
// means "off". Turning it off stops playback and hides window.NovelVoice (the
// parsed module is kept so turning it back on does not re-run the script); a
// reload drops it entirely. Public: window.VoiceLoader.{enabled, load, unload}.
(function () {
  'use strict';

  const SRC = './js/novel-voice.js';
  let parsed = null;     // the NovelVoice object, kept while switched off
  let loading = false;

  function enabled() {
    try { return window.Store.prefs.get('voice.enabled', false) === true; } catch (e) { return false; }
  }

  function announce() {
    try { window.dispatchEvent(new CustomEvent('or:voice', { detail: { enabled: !!window.NovelVoice } })); } catch (e) {}
  }

  function load() {
    if (window.NovelVoice) return;
    if (parsed) { window.NovelVoice = parsed; announce(); return; }
    if (loading) return;
    loading = true;
    const s = document.createElement('script');
    s.src = SRC;
    s.onload = function () { loading = false; parsed = window.NovelVoice || null; announce(); };
    s.onerror = function () { loading = false; };
    document.head.appendChild(s);
  }

  function unload() {
    const v = window.NovelVoice;
    if (!v) return;
    try { if (v.isActive && v.isActive()) v.toggle(); } catch (e) {}
    try { if (v.closeSheet) v.closeSheet(); } catch (e) {}
    parsed = v;
    try { delete window.NovelVoice; } catch (e) { window.NovelVoice = undefined; }
    announce();
  }

  window.VoiceLoader = { enabled: enabled, load: load, unload: unload };

  // Boot: while the parser is still going, document.write keeps novel-voice.js
  // ahead of novel-reader.js exactly as the old static tag did.
  if (enabled()) {
    if (document.readyState === 'loading') {
      document.write('<script src="' + SRC + '"><\/script>');
      parsed = null;
    } else {
      load();
    }
  }

  window.addEventListener('or:prefs', function (ev) {
    const key = ev && ev.detail ? ev.detail.key : null;
    if (key !== null && key !== 'voice.enabled') return;
    if (enabled()) load(); else unload();
  });
})();
