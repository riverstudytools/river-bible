/* River embed: Bible and Church Fathers references on any web page, linked to
   River and previewed in a popup.

     <script src="https://earlychristianbible.org/embed.js" defer></script>

   Found automatically in the page's text:
     Bible references with a chapter and verse   John 3:16, 1 Cor 13:4-7, Ps 23:1
     Fathers citations with a section number      Irenaeus, Against Heresies 3.3.2,
                                                  AH 3.3.2, Didache 8.2, Eusebius, Church History 3.39.16
   Marked by hand (always linked, whatever the wording):
     <span data-river="John 3:16">the verse</span>
     <a data-river="Barnabas 4.14" data-river-quote="Many are called, but few are chosen">Barnabas</a>
       data-river-quote: words to highlight in the popup and in River
   Links to River itself (?r=… or ?m=fathers&d=…) get the popup too.

   Options, on the <script> tag:
     data-translation="BSB"     Bible translation for popups and links (default HFB)
     data-auto="bible"          what to find automatically: "bible fathers" (default), "bible",
                                "fathers" or "none"
     data-scope="article, .notes"  only look inside these elements (default: the whole page)
   Leave text alone with class="river-skip" or data-river-skip on any element.

   For pages that build their own popups:
     River.ready                    a Promise, resolved once the parser is loaded
     River.scan(element)            find references in content added later
     River.link(ref, {quote})       River's address for a reference
     River.preview(ref, {quote, kind, max})
                                    Promise of { kind, title, source, html, excerpt, text, url } or null:
                                    html is the popup's body, excerpt just the passage (Fathers: cut to
                                    about `max` characters around the quote, default 900) with the quote
                                    in <mark>; both are safe to insert. text is the whole passage, plain.
                                    kind 'bible' or 'fathers' skips guessing which it is.
*/
(function () {
  'use strict';
  if (window.River && window.River.version) return;   // loaded twice

  var script = document.currentScript;
  var origin = script ? new URL(script.src, location.href).origin : 'https://earlychristianbible.org';
  var opt = function (name, dflt) { var v = script && script.getAttribute('data-' + name); return v == null || v === '' ? dflt : v; };
  var TRANSLATION = opt('translation', 'HFB');
  var AUTO = opt('auto', 'bible fathers').toLowerCase();
  var AUTO_BIBLE = AUTO.indexOf('bible') >= 0, AUTO_FATHERS = AUTO.indexOf('fathers') >= 0;
  var SCOPE = opt('scope', '');
  var SKIP = 'a, button, script, style, noscript, textarea, input, select, code, pre, svg, math, [contenteditable], .river-skip, [data-river-skip], [data-river]';

  /* ---------------------------------------------------------------- loading */

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = resolve; s.onerror = function () { reject(new Error('could not load ' + src)); };
      document.head.appendChild(s);
    });
  }
  var refsReady = window.RiverRefs ? Promise.resolve() : loadScript(origin + '/bible-refs.js');

  var cache = {};
  function getJson(path) {
    if (!cache[path]) {
      cache[path] = fetch(origin + path).then(function (r) { return r.json(); }).then(function (j) {
        if (!j.ok) throw new Error(j.error || 'request failed');
        return j;
      });
      cache[path].catch(function () { delete cache[path]; });
    }
    return cache[path];
  }
  function moduleOp(op, args) {
    return getJson('/api/m/fathers/' + op + '?a=' + encodeURIComponent(JSON.stringify(args || {})))
      .then(function (j) { return j.result; });
  }

  /* ---------------------------------------------------------------- references */

  // Like River's own share links: readable, with spaces as + and : , left alone.
  function enc(s) { return encodeURIComponent(s).replace(/%20/g, '+').replace(/%3A/gi, ':').replace(/%2C/gi, ','); }

  function bibleRefs(text) {
    var R = window.RiverRefs;
    var r = R && R.parseReferenceList(String(text).replace(/(\d)[a-z]\b/g, '$1'));
    // River's parser takes any word as a book (for apocrypha it has no name for);
    // here only known books count, so "Barnabas 4.14" stays a Fathers citation.
    var known = r && r.refs.every(function (x) { return R.resolveCanonicalBook(x.book) === x.book; });
    return known && r.refs.length && !r.badParts.length ? r.refs : null;
  }
  // 'bible' or 'fathers' for a hand-marked reference.
  function kindOf(ref) { return bibleRefs(ref) ? 'bible' : 'fathers'; }

  function link(ref, o) {
    o = o || {};
    var kind = o.kind || kindOf(ref);
    if (kind === 'bible') return origin + '/?t=' + enc(o.translation || TRANSLATION) + '&r=' + enc(ref);
    return origin + '/?m=fathers&d=' + enc(ref) + (o.quote ? '&q=' + enc(o.quote) : '');
  }

  /* ---------------------------------------------------------------- previews */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function refLabel(r) {
    var R = window.RiverRefs, name = R.bookChapterLabel(r.book);
    var cs = Math.floor(r.startKey / 1000), vs = r.startKey % 1000, ce = Math.floor(r.endKey / 1000), ve = r.endKey % 1000;
    if (vs === 1 && ve === 999) return name + ' ' + cs + (ce !== cs ? '–' + ce : '');
    if (cs === ce) return name + ' ' + cs + ':' + vs + (ve !== vs ? '–' + ve : '');
    return name + ' ' + cs + ':' + vs + '–' + ce + ':' + ve;
  }

  // text with the words of `quote` wrapped in <mark>, as HTML. Matching
  // ignores case, accents, punctuation and spacing, like River's q=.
  function highlight(text, quote) {
    if (!quote) return esc(text);
    var norm = function (ch) { return ch.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); };
    var want = '';
    for (var ch of quote) want += norm(ch);
    var flat = '', at = [];
    for (var i = 0; i < text.length; i++) { var c = norm(text[i]); for (var k = 0; k < c.length; k++) { flat += c[k]; at.push(i); } }
    var tries = [want];
    if (want.length >= 30) { var n = Math.round(want.length * 2 / 3); tries.push(want.slice(0, n), want.slice(want.length - n)); }
    for (var t = 0; t < tries.length; t++) {
      var p = want.length >= 4 ? flat.indexOf(tries[t]) : -1;
      if (p < 0) continue;
      var a = at[p], b = at[p + tries[t].length - 1] + 1;
      return esc(text.slice(0, a)) + '<mark>' + esc(text.slice(a, b)) + '</mark>' + esc(text.slice(b));
    }
    return esc(text);
  }
  // A long passage cut down around the highlighted words (or from the start).
  function excerpt(text, quote, max) {
    if (text.length <= max) return text;
    var html = highlight(text, quote), m = html.indexOf('<mark>');
    if (m < 0) return text.slice(0, max).replace(/\s+\S*$/, '') + ' …';
    // Work on the plain text: find where the mark falls in it.
    var before = html.slice(0, m).replace(/&(amp|lt|gt|quot|#39);/g, 'x').length;
    var start = Math.max(0, before - Math.round(max / 3));
    var cut = text.slice(start, start + max);
    if (start > 0) cut = '… ' + cut.replace(/^\S*\s+/, '');
    if (start + max < text.length) cut = cut.replace(/\s+\S*$/, '') + ' …';
    return cut;
  }

  function previewBible(ref, o) {
    var t = o.translation || TRANSLATION;
    return getJson('/api/passage?t=' + enc(t) + '&r=' + enc(ref)).then(function (j) {
      var parts = [], plain = [], title = [];
      j.passages.forEach(function (p) {
        title.push(refLabel(p.ref));
        if (p.error) { parts.push('<p class="note">' + esc(p.error) + '</p>'); return; }
        var lastCh = null;
        var body = p.verses.map(function (v) {
          var num = v.chapter !== lastCh && lastCh !== null ? v.chapter + ':' + v.verse : String(v.verse);
          lastCh = v.chapter;
          plain.push(v.text);
          return '<sup>' + esc(num) + '</sup>' + highlight(v.text, o.quote);
        }).join(' ');
        if (j.passages.length > 1) parts.push('<p class="sub">' + esc(refLabel(p.ref)) + '</p>');
        parts.push('<p>' + body + '</p>');
        if (p.numbered) parts.push('<p class="note">Numbered ' + esc(p.numbered.chapter + ':' + p.numbered.verse) + ' in ' + esc(j.translation.code) + ' (' + esc(p.numbered.versification) + ' numbering)' + (p.approximate ? ', approximately' : '') + '.</p>');
      });
      if (j.truncated) parts.push('<p class="note">Only the first verses are shown.</p>');
      return {
        kind: 'bible', title: title.join('; '), source: j.translation.name,
        html: parts.join(''), excerpt: parts.filter(function (h) { return h.indexOf('<p>') === 0; }).join(''), text: plain.join(' '), url: link(ref, { kind: 'bible', translation: t })
      };
    });
  }

  function previewFathers(ref, o) {
    return moduleOp('resolve', { ref: ref, maxChars: 4000 }).then(function (r) {
      if (!r || r.error || !r.passages || !r.passages.length) return null;
      var p = r.passages[0];
      var text = excerpt(p.text, o.quote, o.max || 900);
      var scan = (p.scan_urls && p.scan_urls[0]) || (r.scan_urls && r.scan_urls[0] && r.scan_urls[0].url);
      return {
        kind: 'fathers', title: r.reference, source: r.pages, excerpt: highlight(text, o.quote),
        html: '<p>' + highlight(text, o.quote) + '</p>' +
          (scan ? '<p class="note"><a href="' + esc(scan) + '" target="_blank" rel="noopener">Page scan (' + esc(r.pages) + ')</a></p>' : ''),
        text: p.text, url: link(ref, { kind: 'fathers', quote: o.quote }), pages: r.pages, scan: scan
      };
    });
  }

  function preview(ref, o) {
    o = o || {};
    return refsReady.then(function () {
      return (o.kind || kindOf(ref)) === 'bible' ? previewBible(ref, o) : previewFathers(ref, o);
    });
  }

  /* ---------------------------------------------------------------- finding references in text */

  var fathersRe = null;   // built from the module's citation names, once
  function fathersPattern() {
    if (fathersRe) return fathersRe;
    fathersRe = moduleOp('citationNames').then(function (names) {
      var bookAliases = window.RiverRefs.BOOK_ALIAS_LOOKUP;
      var words = function (alias) {
        return alias.split(' ').map(function (w) { return w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('[\\s.,]*');
      };
      var byLength = function (a, b) { return b.length - a.length; };
      var works = names.works.filter(function (w) { return w.length >= 2 && !bookAliases[w.replace(/\s+/g, '')]; }).sort(byLength);
      var authors = names.authors.map(function (a) { return a.alias; }).filter(function (a) { return a.length >= 3; }).sort(byLength);
      var dflt = names.authors.filter(function (a) { return a.byDefault && a.alias.length >= 4; }).map(function (a) { return a.alias; }).sort(byLength);
      var num = '((?:\\d{1,4}|[IVXLC]{1,6})(?:\\.(?:\\d{1,4}|[ivxlcIVXLC]{1,6}))*)(?![\\p{L}\\p{N}:])';
      var src =
        '(?<![\\p{L}\\p{N}])(?:' +
          // [Author, ] [To the | Epistle to the | Ad] Work 3.3.2
          '(?:(?:' + authors.map(words).join('|') + ')[,.]?\\s+)?' +
          '(?:(?:the\\s+)?(?:epistle|letter)\\s+to\\s+the\\s+|to\\s+the\\s+|ad\\s+)?' +
          '(' + works.map(words).join('|') + ')\\.?,?\\s+' + num +
        '|' +
          // Author 3.3.2 (an author with one main work)
          '(' + dflt.map(words).join('|') + ')[,.]?\\s+(\\d{1,4}\\.\\d{1,4}(?:\\.\\d{1,4})*)(?![\\p{L}\\p{N}:])' +
        ')';
      return new RegExp(src, 'giu');
    });
    return fathersRe;
  }

  // Every match in one string: [{start, end, text, kind}], earliest first, not overlapping.
  function findIn(text, fre) {
    var found = [];
    if (AUTO_BIBLE) {
      var bre = new RegExp(window.RiverRefs.VERSE_REF_RE.source, 'g'), m;
      while ((m = bre.exec(text))) {
        var lead = m[0].length - m[0].replace(/^\s+/, '').length;
        var t = m[0].slice(lead);
        if (bibleRefs(t)) found.push({ start: m.index + lead, end: m.index + m[0].length, text: t, kind: 'bible' });
      }
    }
    if (fre) {
      fre.lastIndex = 0;
      while ((m = fre.exec(text))) {
        var work = m[1], n = m[2] || m[4];
        // A short alias ("ep", "hom") only with a section number that has a dot.
        if (work && work.replace(/[\s.,]/g, '').length < 5 && n.indexOf('.') < 0) continue;
        found.push({ start: m.index, end: m.index + m[0].length, text: m[0].replace(/[\s,]+$/, ''), kind: 'fathers' });
      }
    }
    found.sort(function (a, b) { return a.start - b.start || b.end - a.end; });
    var out = [], last = 0;
    found.forEach(function (f) { if (f.start >= last) { out.push(f); last = f.end; } });
    return out;
  }

  var checked = {};   // Fathers citation -> Promise<bool>: does it resolve?
  function resolves(ref) {
    if (!(ref in checked)) {
      checked[ref] = moduleOp('resolve', { ref: ref, maxChars: 1000 })
        .then(function (r) { return !!(r && !r.error && r.passages && r.passages.length); }, function () { return false; });
    }
    return checked[ref];
  }

  function makeLink(f) {
    var a = document.createElement('a');
    a.className = 'river-ref';
    a.href = link(f.text, { kind: f.kind });
    a.target = '_blank';
    a.rel = 'noopener';
    a.setAttribute('data-river', f.text);
    a.setAttribute('data-river-kind', f.kind);
    a.textContent = f.text;
    return a;
  }

  function scanText(root, fre) {
    var nodes = [];
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        if (!n.data || n.data.length < 5 || !/\d/.test(n.data)) return NodeFilter.FILTER_REJECT;
        return n.parentElement && n.parentElement.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      }
    });
    for (var n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
    nodes.forEach(function (node) {
      var found = findIn(node.data, fre);
      if (!found.length) return;
      var frag = document.createDocumentFragment(), pos = 0;
      found.forEach(function (f) {
        frag.appendChild(document.createTextNode(node.data.slice(pos, f.start)));
        var a = makeLink(f);
        frag.appendChild(a);
        pos = f.end;
        // A Fathers match that the module can't resolve wasn't a citation after all.
        if (f.kind === 'fathers') resolves(f.text).then(function (ok) { if (!ok && a.parentNode) a.replaceWith(document.createTextNode(a.textContent)); });
      });
      frag.appendChild(document.createTextNode(node.data.slice(pos)));
      node.replaceWith(frag);
    });
  }

  // Hand-marked references and links to River: make them links (if they
  // aren't), and remember what they point at.
  function prepareMarked(root) {
    var els = root.querySelectorAll('[data-river], a[href^="' + origin + '/?"]');
    Array.prototype.forEach.call(els, function (el) {
      if (el.hasAttribute('data-river-kind')) return;
      var ref = el.getAttribute('data-river'), kind;
      if (!ref) {
        var u = new URL(el.href), q = u.searchParams;
        if (q.get('m') === 'fathers' && q.get('d')) { ref = q.get('d'); kind = 'fathers'; if (q.get('q') && !el.hasAttribute('data-river-quote')) el.setAttribute('data-river-quote', q.get('q')); }
        else if (q.get('r')) { ref = q.get('r'); kind = 'bible'; if (q.get('t')) el.setAttribute('data-river-translation', q.get('t')); }
        else return;
        el.setAttribute('data-river', ref);
      }
      kind = kind || kindOf(ref);
      el.setAttribute('data-river-kind', kind);
      if (el.tagName !== 'A' && !el.querySelector('a') && !el.closest('a')) {
        el.setAttribute('tabindex', '0');
        el.setAttribute('role', 'link');
        el.classList.add('river-ref');
      } else if (el.tagName === 'A' && !el.getAttribute('href')) {
        el.href = link(ref, { kind: kind, quote: el.getAttribute('data-river-quote') });
      }
    });
  }

  function scan(root) {
    root = root || document.body;
    return refsReady.then(function () {
      prepareMarked(root);
      if (!AUTO_BIBLE && !AUTO_FATHERS) return;
      var roots = SCOPE ? Array.prototype.slice.call(root.querySelectorAll(SCOPE)) : [root];
      if (SCOPE && root.matches && root.matches(SCOPE)) roots = [root];
      var fp = AUTO_FATHERS ? fathersPattern().catch(function () { return null; }) : Promise.resolve(null);
      return fp.then(function (fre) { roots.forEach(function (r) { scanText(r, fre); }); });
    });
  }

  /* ---------------------------------------------------------------- the popup */

  var host, shadow, box, current = null, showTimer = 0, hideTimer = 0, seq = 0;
  var CSS =
    ':host{all:initial}' +
    '.box{position:fixed;z-index:2147483000;max-width:min(440px,calc(100vw - 16px));max-height:min(60vh,420px);overflow:auto;' +
      'background:#fff;color:#1d1f24;border:1px solid #d5d7dc;border-radius:8px;box-shadow:0 8px 28px rgba(0,0,0,.18);' +
      'font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:10px 14px 8px;opacity:0;transition:opacity .12s;pointer-events:none}' +
    '.box.on{opacity:1;pointer-events:auto}' +
    '.hd{font-weight:600;margin:0 0 2px}.src{color:#5d626d;font-size:12px;margin:0 0 6px}' +
    'p{margin:0 0 8px}sup{color:#5d626d;font-size:10px;margin-right:2px}.sub{font-weight:600;margin-top:6px}' +
    '.note{color:#5d626d;font-size:12px}mark{background:#ffe68a;color:inherit;border-radius:2px}' +
    'a{color:#1a5fb4}.ft{border-top:1px solid #e6e7ea;padding-top:6px;margin-top:4px;font-size:12px;display:flex;justify-content:space-between;gap:8px}' +
    '@media (prefers-color-scheme:dark){.box{background:#1f2228;color:#e9eaee;border-color:#3a3e47}.src,.note,sup{color:#a2a7b2}' +
      'mark{background:#7a6400}a{color:#78aeed}.ft{border-color:#3a3e47}}';

  function ensureBox() {
    if (box) return;
    host = document.createElement('div');
    host.setAttribute('data-river-skip', '');
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>' + CSS + '</style><div class="box" role="tooltip"></div>';
    box = shadow.querySelector('.box');
    box.addEventListener('mouseenter', function () { clearTimeout(hideTimer); });
    box.addEventListener('mouseleave', scheduleHide);
    document.body.appendChild(host);
  }

  function place(el) {
    var r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
    var left = Math.max(8, Math.min(innerWidth - b.width - 8, r.left));
    var top = r.bottom + 6;
    if (top + b.height > innerHeight - 8 && r.top - b.height - 6 > 8) top = r.top - b.height - 6;
    box.style.left = left + 'px';
    box.style.top = Math.max(8, top) + 'px';
  }

  function show(el) {
    ensureBox();
    clearTimeout(hideTimer);
    if (current === el && box.classList.contains('on')) return;
    current = el;
    var my = ++seq;
    var ref = el.getAttribute('data-river');
    var o = { kind: el.getAttribute('data-river-kind'), quote: el.getAttribute('data-river-quote') || '',
              translation: el.getAttribute('data-river-translation') || undefined };
    box.innerHTML = '<p class="hd">' + esc(ref) + '</p><p class="note">Loading…</p>';
    box.classList.add('on');
    place(el);
    preview(ref, o).then(function (p) {
      if (my !== seq) return;
      if (!p) { box.innerHTML = '<p class="hd">' + esc(ref) + '</p><p class="note">Not found.</p>'; place(el); return; }
      box.innerHTML = '<p class="hd">' + esc(p.title) + '</p>' + (p.source ? '<p class="src">' + esc(p.source) + '</p>' : '') + p.html +
        '<div class="ft"><span>River</span><a href="' + esc(p.url) + '" target="_blank" rel="noopener">Open in River →</a></div>';
      place(el);
    }, function (err) {
      if (my !== seq) return;
      box.innerHTML = '<p class="hd">' + esc(ref) + '</p><p class="note">Couldn’t load: ' + esc(err.message || err) + '</p>';
      place(el);
    });
  }
  function hide() { if (box) box.classList.remove('on'); current = null; seq++; }
  function scheduleHide() { clearTimeout(showTimer); clearTimeout(hideTimer); hideTimer = setTimeout(hide, 250); }

  function refEl(e) { return e.target && e.target.closest ? e.target.closest('[data-river-kind]') : null; }
  document.addEventListener('mouseover', function (e) {
    var el = refEl(e);
    if (!el) return;
    clearTimeout(hideTimer); clearTimeout(showTimer);
    showTimer = setTimeout(function () { show(el); }, 200);
  });
  document.addEventListener('mouseout', function (e) {
    var el = refEl(e);
    if (el && !(e.relatedTarget && el.contains(e.relatedTarget))) scheduleHide();
  });
  document.addEventListener('focusin', function (e) { var el = refEl(e); if (el) show(el); });
  document.addEventListener('focusout', function (e) { if (refEl(e)) scheduleHide(); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') hide();
    var el = refEl(e);
    if (el && e.key === 'Enter' && el.tagName !== 'A') window.open(link(el.getAttribute('data-river'), { kind: el.getAttribute('data-river-kind'), quote: el.getAttribute('data-river-quote') }), '_blank', 'noopener');
  });
  // Touch: the first tap shows the popup, a second tap follows the link.
  document.addEventListener('click', function (e) {
    var el = refEl(e);
    if (!el) { if (box && !host.contains(e.target)) hide(); return; }
    var touch = e.pointerType === 'touch' || (window.matchMedia && matchMedia('(hover: none)').matches);
    if (touch && current !== el) { e.preventDefault(); show(el); return; }
    if (el.tagName !== 'A' && !el.closest('a')) window.open(link(el.getAttribute('data-river'), { kind: el.getAttribute('data-river-kind'), quote: el.getAttribute('data-river-quote') }), '_blank', 'noopener');
  });
  addEventListener('scroll', function () { if (current && box) place(current); }, { passive: true });

  window.River = { version: 1, origin: origin, ready: refsReady, scan: scan, link: link, preview: preview };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { scan(); });
  else scan();
})();
