/**
 * The brand book's one script (GET /ds/assets/book.js, routes/design-systems.ts),
 * allowed by the page's per-response nonce (lib/design-book-people.ts
 * bookCsp). It never evaluates text, never writes HTML from data (every
 * name, value and comment goes in with textContent), and fetches only this
 * book's comment endpoints, which the CSP also limits it to.
 *
 * What it does:
 *   - Search: filters the JSON index the page carries by name, value and
 *     usage, and jumps to the match. "/" focuses it; arrows and Enter pick;
 *     Escape clears.
 *   - Comment pins: one on each section heading and on each named thing
 *     (an element with data-anchor, else each `.tok`), with its open count.
 *   - The comments panel: filter (open, resolved, all), new comment, reply,
 *     resolve and reopen, drawn again from the server's answer each time.
 *   - "Copy a prompt" in the Ask your AI menu.
 */
export const BOOK_JS = String.raw`(function () {
  "use strict";
  function readJson(id) {
    var el = document.getElementById(id);
    if (!el) return null;
    try { return JSON.parse(el.textContent || "null"); } catch (err) { return null; }
  }
  var cfg = readJson("ds-config") || {};
  var index = readJson("ds-index") || [];
  var threads = Array.isArray(cfg.threads) ? cfg.threads : [];
  var filter = "open";
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  // Icons come from the page's <template id="ds-icons"> (lib/book-icons.ts): cloned, never built from text.
  var iconTpl = document.getElementById("ds-icons");
  function icon(name, cls) {
    var src = iconTpl && iconTpl.content ? iconTpl.content.querySelector('[data-i="' + name + '"]') : null;
    if (!src) return document.createTextNode("");
    var c = src.cloneNode(true);
    c.removeAttribute("data-i");
    if (cls) c.setAttribute("class", "ico " + cls);
    return c;
  }
  var LABELS = { overview: "Overview", colors: "Colors", typography: "Typography", spacing: "Spacing", radius: "Corner radius", shadows: "Shadows", components: "Components", assets: "Assets", files: "Files" };
  function label(s) {
    if (LABELS[s]) return LABELS[s];
    var h = document.querySelector("section[id='" + String(s).replace(/[^A-Za-z0-9_.-]/g, "") + "'] > h2");
    if (h && h.firstChild && h.firstChild.textContent) return h.firstChild.textContent.trim();
    return String(s).replace(/^(tokens|doc)-/, "").replace(/[-_.]+/g, " ").replace(/^./, function (c) { return c.toUpperCase(); });
  }
  function scrollToNode(node, block) {
    node.scrollIntoView({ block: block || "center", behavior: reduce ? "auto" : "smooth" });
  }

  // --- A small toast ---------------------------------------------------------------
  var toastEl = null, toastTimer = 0;
  function toast(text, linkText, href) {
    if (!toastEl) {
      toastEl = el("div", "ds-toast");
      toastEl.setAttribute("role", "status");
      toastEl.setAttribute("data-hidden", "");
      document.body.appendChild(toastEl);
    }
    while (toastEl.firstChild) toastEl.removeChild(toastEl.firstChild);
    toastEl.appendChild(icon("check"));
    toastEl.appendChild(el("span", "", text));
    if (linkText && href) { var a = el("a", "", linkText); a.href = href; toastEl.appendChild(a); }
    // Next frame, so the entrance transition runs from the hidden state.
    requestAnimationFrame(function () { toastEl.removeAttribute("data-hidden"); });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.setAttribute("data-hidden", ""); }, 3200);
  }

  // --- Anchors: every section and named thing the book shows -------------------------
  var anchors = [];
  function nameOf(node) {
    if (node.getAttribute("data-anchor")) return node.getAttribute("data-anchor");
    for (var i = 0; i < node.childNodes.length; i++) {
      var c = node.childNodes[i];
      if (c.nodeType === 3 && c.textContent.trim() !== "") return c.textContent.trim();
    }
    return (node.textContent || "").trim();
  }
  var sections = document.querySelectorAll("main section[id]");
  for (var i = 0; i < sections.length; i++) {
    var sec = sections[i];
    if (sec.id === "comments") continue;
    var h2 = sec.querySelector(":scope > h2") || (sec.id === "overview" ? sec.querySelector(":scope > .meta") : null);
    if (h2) anchors.push({ section: sec.id, name: null, node: h2 });
    var named = sec.querySelectorAll("[data-anchor], .tok:not(.readme .tok)");
    var seen = {};
    for (var j = 0; j < named.length; j++) {
      var node = named[j];
      if (node.closest("[data-anchor]") && node.closest("[data-anchor]") !== node) continue;
      var nm = nameOf(node).slice(0, 80);
      if (nm === "" || seen[nm]) continue;
      seen[nm] = true;
      node.setAttribute("data-ds-anchor", sec.id + ":" + nm);
      anchors.push({ section: sec.id, name: nm, node: node });
    }
  }
  function openCount(section, name) {
    var n = 0;
    for (var i = 0; i < threads.length; i++) {
      var t = threads[i];
      if (t.status === "open" && t.anchor && t.anchor.section === section && (t.anchor.name || null) === (name || null)) n++;
    }
    return n;
  }
  function drawPins() {
    var old = document.querySelectorAll(".pin");
    for (var i = 0; i < old.length; i++) old[i].remove();
    for (var k = 0; k < anchors.length; k++) {
      (function (a) {
        var n = openCount(a.section, a.name);
        if (!cfg.canComment && n === 0) return;
        var b = el("button", "pin" + (n > 0 ? " has" : ""));
        b.type = "button";
        b.appendChild(icon(n > 0 ? "message" : "message-plus"));
        if (n > 0) b.appendChild(el("span", "", String(n)));
        b.setAttribute("aria-label", (n > 0 ? n + " open comment" + (n === 1 ? "" : "s") + " on " : "Comment on ") + (a.name || label(a.section)));
        b.setAttribute("aria-expanded", "false");
        b.addEventListener("click", function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          // With open comments the pin shows them; otherwise it starts one, right here.
          if (n > 0) { filter = "open"; setFilter("open"); drawThreads(a); var p = document.getElementById("comments"); if (p) scrollToNode(p, "start"); return; }
          if (composer && composer._btn === b) { closeComposer(); return; }
          compose({ section: a.section, name: a.name }, null, null, b);
        });
        var at = a.node.querySelector(".tok") || a.node.querySelector("figcaption") || a.node;
        at.appendChild(b);
      })(anchors[k]);
    }
  }

  // --- The comments panel ---------------------------------------------------------
  var list = document.getElementById("ds-threads");
  var bar = document.getElementById("ds-cm-bar");
  function day(iso) {
    var d = new Date(iso || "");
    if (isNaN(d.getTime())) return String(iso || "").slice(0, 10);
    try { return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }); } catch (e) { return String(iso).slice(0, 10); }
  }
  function meta(author, iso) {
    var m = el("div", "th-meta");
    var who = author && author.name ? author.name : "Someone";
    m.appendChild(el("span", "avatar", who.trim().charAt(0).toUpperCase() || "?"));
    m.appendChild(el("b", "", who));
    var t = el("time", "", day(iso));
    t.setAttribute("datetime", iso || "");
    m.appendChild(t);
    return m;
  }
  function drawThreads(only) {
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    var shown = threads.filter(function (t) { return filter === "all" || t.status === filter; });
    if (shown.length === 0) {
      var none = el("li", "empty");
      none.appendChild(el("b", "", filter === "resolved" ? "No resolved comments" : filter === "open" && threads.length > 0 ? "No open comments" : "No comments yet"));
      none.appendChild(el("span", "", filter === "resolved" ? "Resolved comments show up here." : cfg.canComment ? "Hover over any colour, type style, component or asset and press its comment button, or start one about the whole book." : "Comments people leave on this book show up here."));
      list.appendChild(none);
    }
    shown.forEach(function (t) {
      var li = el("li", "thread" + (t.status === "resolved" ? " resolved" : ""));
      var where = el("div", "th-where");
      var a = el("a", "", label(t.anchor.section));
      a.href = "#" + t.anchor.section;
      where.appendChild(a);
      if (t.anchor.name) { where.appendChild(icon("chevron-right")); where.appendChild(el("span", "th-name", t.anchor.name)); }
      if (t.status === "resolved") where.appendChild(el("span", "chip", "Resolved"));
      li.appendChild(where);
      li.appendChild(meta(t.author, t.created_at));
      li.appendChild(el("p", "", t.body));
      if (t.replies && t.replies.length) {
        var ol = el("ol", "replies");
        t.replies.forEach(function (r) {
          var rl = el("li", "reply");
          rl.appendChild(meta(r.author, r.created_at));
          rl.appendChild(el("p", "", r.body));
          ol.appendChild(rl);
        });
        li.appendChild(ol);
      }
      var acts = el("div", "th-actions");
      if (cfg.canComment) {
        var rb = el("button");
        rb.type = "button";
        rb.appendChild(icon("corner-down-left"));
        rb.appendChild(el("span", "", "Reply"));
        rb.addEventListener("click", function () { compose(t.anchor, t.id, li); });
        acts.appendChild(rb);
      }
      if (cfg.canResolve) {
        var sb = el("button");
        sb.type = "button";
        sb.appendChild(icon(t.status === "open" ? "check" : "corner-down-left"));
        sb.appendChild(el("span", "", t.status === "open" ? "Resolve" : "Reopen"));
        sb.addEventListener("click", function () {
          sb.disabled = true;
          send("resolve", { thread: t.id, resolved: t.status === "open" }).then(function (r) {
            sb.disabled = false;
            if (r.ok) { refresh(); toast(t.status === "open" ? "Resolved" : "Reopened"); }
          });
        });
        acts.appendChild(sb);
      }
      if (acts.childNodes.length) li.appendChild(acts);
      list.appendChild(li);
      if (only && t.anchor.section === only.section && (t.anchor.name || null) === (only.name || null)) li.classList.add("ds-hit");
    });
  }
  function send(path, body) {
    return fetch(cfg.base + "/" + path, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Aired-Request": "1" }, body: JSON.stringify(body) })
      .then(function (res) { return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, data: data || {} }; }); })
      .catch(function () { return { ok: false, data: { error: { message: "Couldn't reach aired. Check your connection and try again." } } }; });
  }
  function refresh() {
    return fetch(cfg.base + "/list", { credentials: "same-origin" })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) { if (data && Array.isArray(data.threads)) { threads = data.threads; drawThreads(); drawPins(); drawCounts(); } })
      .catch(function () {});
  }
  function drawCounts() {
    var open = threads.filter(function (t) { return t.status === "open"; }).length;
    var btn = document.getElementById("ds-comments-btn");
    if (btn) {
      var c = btn.querySelector(".count");
      if (open > 0 && !c) { c = el("span", "count"); btn.appendChild(c); }
      if (c) { if (open > 0) c.textContent = String(open); else c.remove(); }
    }
    var lede = document.getElementById("ds-cm-lede");
    if (lede) lede.textContent = open + " open · " + (threads.length - open) + " resolved.";
  }

  // The composer: a small card next to the pin that opened it, or in the panel for "New comment" and replies.
  var composer = null;
  function closeComposer() {
    if (!composer) return;
    if (composer._btn) { composer._btn.setAttribute("aria-expanded", "false"); try { composer._btn.focus({ preventScroll: true }); } catch (e) {} }
    composer.remove();
    composer = null;
  }
  function place(f, btn) {
    var r = btn.getBoundingClientRect();
    var w = Math.min(340, document.documentElement.clientWidth - 24);
    var left = Math.max(12, Math.min(r.left + window.scrollX - 8, window.scrollX + document.documentElement.clientWidth - w - 12));
    var below = window.innerHeight - r.bottom > 240 || r.top < 260;
    f.style.left = left + "px";
    f.style.top = (below ? r.bottom + window.scrollY + 8 : r.top + window.scrollY - 8) + "px";
    if (!below) f.style.transform = "translateY(-100%)";
    f.style.setProperty("--origin", (below ? "top " : "bottom ") + (r.left + window.scrollX - left + r.width / 2) + "px");
  }
  function compose(anchor, threadId, after, btn) {
    if (!cfg.canComment) return;
    closeComposer();
    var f = el("form", "composer" + (btn ? " pop" : ""));
    f.noValidate = true;
    f.setAttribute("aria-label", threadId ? "Reply" : "New comment");
    var where = el("div", "where");
    if (threadId) where.appendChild(el("span", "", "Reply"));
    else {
      where.appendChild(icon("message-plus"));
      where.appendChild(el("span", "", label(anchor.section)));
      if (anchor.name) { where.appendChild(icon("chevron-right")); where.appendChild(el("b", "", anchor.name)); }
    }
    f.appendChild(where);
    var ta = el("textarea");
    ta.rows = 3;
    ta.maxLength = 2000;
    ta.required = true;
    ta.setAttribute("aria-label", threadId ? "Reply" : "Comment");
    ta.placeholder = threadId ? "Write a reply" : "What should change, or what's unclear?";
    f.appendChild(ta);
    var name = null, email = null;
    if (cfg.needsIdentity) {
      var row = el("div", "row");
      name = el("input"); name.placeholder = "Your name"; name.maxLength = 80; name.setAttribute("aria-label", "Your name"); name.autocomplete = "name";
      email = el("input"); email.type = "email"; email.placeholder = "Email (only the owner sees it)"; email.maxLength = 254; email.setAttribute("aria-label", "Your email"); email.autocomplete = "email";
      row.appendChild(name); row.appendChild(email);
      f.appendChild(row);
    }
    var err = el("p", "err");
    err.setAttribute("role", "alert");
    f.appendChild(err);
    var acts = el("div", "actions");
    var ok = el("button", "btn primary", threadId ? "Reply" : "Comment"); ok.type = "submit";
    var cancel = el("button", "btn", "Cancel"); cancel.type = "button";
    cancel.addEventListener("click", closeComposer);
    acts.appendChild(ok); acts.appendChild(cancel);
    var mac = /Mac|iPhone|iPad/.test(navigator.platform || "");
    acts.appendChild(el("span", "hint", (mac ? "⌘" : "Ctrl") + " ↵ to send"));
    f.appendChild(acts);
    ta.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); f.requestSubmit ? f.requestSubmit() : ok.click(); }
    });
    f.addEventListener("keydown", function (ev) { if (ev.key === "Escape") { ev.preventDefault(); closeComposer(); } });
    f.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (ta.value.trim() === "") { err.textContent = "Write something first."; ta.focus(); return; }
      var body = { body: ta.value };
      if (name && email) { body.name = name.value; body.email = email.value; }
      if (threadId) body.thread = threadId; else body.anchor = anchor;
      ok.disabled = true; ok.textContent = "Sending…";
      send(threadId ? "reply" : "new", body).then(function (r) {
        ok.disabled = false; ok.textContent = threadId ? "Reply" : "Comment";
        if (!r.ok) { var e = r.data && r.data.error; err.textContent = (e && e.message) || (typeof r.data.error === "string" ? r.data.error : "Couldn't save the comment. Try again."); return; }
        var fromPin = !!btn;
        closeComposer();
        setFilter("open");
        refresh();
        toast(threadId ? "Reply added" : "Comment added", fromPin ? "View" : null, "#comments");
      });
    });
    if (btn) {
      document.body.appendChild(f);
      place(f, btn);
      f._btn = btn;
      btn.setAttribute("aria-expanded", "true");
    } else if (after && after.parentNode) after.appendChild(f);
    else if (list && list.parentNode) list.parentNode.insertBefore(f, list);
    composer = f;
    try { ta.focus({ preventScroll: true }); } catch (e) { ta.focus(); }
  }
  // A click outside an open pop-up composer closes it (an empty one only, so a half-written comment isn't lost).
  document.addEventListener("mousedown", function (ev) {
    if (!composer || !composer._btn) return;
    if (composer.contains(ev.target) || composer._btn.contains(ev.target)) return;
    var ta = composer.querySelector("textarea");
    if (ta && ta.value.trim() !== "") return;
    closeComposer();
  });
  window.addEventListener("resize", function () { if (composer && composer._btn) place(composer, composer._btn); });

  function setFilter(v) {
    filter = v;
    if (!bar) return;
    var bs = bar.querySelectorAll("[data-filter]");
    for (var i = 0; i < bs.length; i++) {
      var on = bs[i].getAttribute("data-filter") === v;
      bs[i].className = on ? "on" : "";
      bs[i].setAttribute("aria-pressed", on ? "true" : "false");
    }
  }
  if (bar) {
    bar.hidden = false;
    var fb = bar.querySelectorAll("[data-filter]");
    for (var q = 0; q < fb.length; q++) fb[q].addEventListener("click", function (ev) { setFilter(ev.currentTarget.getAttribute("data-filter")); drawThreads(); });
    var nb = document.getElementById("ds-cm-new");
    if (nb) nb.addEventListener("click", function () { compose({ section: "overview", name: null }); });
  }
  setFilter("open");
  drawThreads();
  drawPins();

  // --- Search ---------------------------------------------------------------------
  var box = document.getElementById("ds-search");
  var input = document.getElementById("ds-q");
  var pop = document.getElementById("ds-pop");
  var results = document.getElementById("ds-results");
  var clearBtn = document.getElementById("ds-q-clear");
  var hits = [];
  var at = 0;
  var words = [];
  var KIND_ICON = { "Font family": "type", Font: "type", Component: "component", Asset: "image", Spacing: "ruler", "Corner radius": "ruler", Section: "file" };
  // The first colour value in an index entry: a hex or a colour function (rgb(), oklch() …); not an alias.
  function hexOf(v) {
    var m = /^\s*(#[0-9a-fA-F]{3,8}|[a-z]{3,5}\([^)]{1,80}\))/.exec(String(v || ""));
    return m ? m[1] : null;
  }
  function visual(h) {
    var v = el("span", "r-vis");
    var hex = h.k === "Colour" || h.k === "Color" ? hexOf(h.v) : null;
    if (hex) { v.style.background = hex; if (v.style.background) { v.classList.add("sw"); return v; } }
    if (h.s === "typography" || h.k === "Type style") { v.textContent = "Aa"; return v; }
    v.appendChild(icon(KIND_ICON[h.k] || (h.s === "components" ? "component" : h.s === "assets" ? "image" : /^doc-/.test(h.s) ? "file" : "hash")));
    return v;
  }
  function withMarks(text) {
    var frag = document.createDocumentFragment();
    var low = text.toLowerCase();
    var w = words.filter(function (x) { return x && low.indexOf(x) !== -1; })[0];
    if (!w) { frag.appendChild(document.createTextNode(text)); return frag; }
    var i = low.indexOf(w);
    frag.appendChild(document.createTextNode(text.slice(0, i)));
    frag.appendChild(el("mark", "", text.slice(i, i + w.length)));
    frag.appendChild(document.createTextNode(text.slice(i + w.length)));
    return frag;
  }
  function openPop(on) {
    if (!pop) return;
    pop.hidden = !on;
    input.setAttribute("aria-expanded", on ? "true" : "false");
  }
  function go(item) {
    if (!item) return;
    var target = null;
    var nodes = document.querySelectorAll("[data-ds-anchor]");
    for (var i = 0; i < nodes.length; i++) if (nodes[i].getAttribute("data-ds-anchor") === item.s + ":" + item.n) { target = nodes[i]; break; }
    if (!target) target = document.getElementById(item.s);
    if (!target) return;
    openPop(false);
    input.blur();
    scrollToNode(target, "center");
    var row = target.closest("tr, .type-row, .scale-row, .comp, figure, .font-card") || target;
    row.classList.remove("ds-hit");
    void row.offsetWidth;
    row.classList.add("ds-hit");
    setTimeout(function () { row.classList.remove("ds-hit"); }, 1700);
  }
  function draw() {
    while (results.firstChild) results.removeChild(results.firstChild);
    if (hits.length === 0) {
      var none = el("li", "none", "No matches for “" + input.value.trim() + "”");
      results.appendChild(none);
      input.removeAttribute("aria-activedescendant");
      return;
    }
    hits.forEach(function (h, i) {
      var li = el("li");
      li.id = "ds-r-" + i;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", i === at ? "true" : "false");
      li.appendChild(visual(h));
      var nm = el("span", "r-name");
      nm.appendChild(withMarks(h.n));
      li.appendChild(nm);
      li.appendChild(el("span", "r-kind", String(h.k || "").charAt(0).toUpperCase() + String(h.k || "").slice(1)));
      var sub = [h.v, h.u].filter(Boolean).join(" · ");
      li.appendChild(el("span", "r-sub", sub || label(h.s)));
      li.addEventListener("mousedown", function (ev) { ev.preventDefault(); go(h); });
      li.addEventListener("mousemove", function () { if (at !== i) { at = i; mark(); } });
      results.appendChild(li);
    });
    mark();
  }
  function mark() {
    var lis = results.querySelectorAll("li[role=option]");
    for (var i = 0; i < lis.length; i++) lis[i].setAttribute("aria-selected", i === at ? "true" : "false");
    if (lis[at]) { input.setAttribute("aria-activedescendant", lis[at].id); lis[at].scrollIntoView({ block: "nearest" }); }
  }
  function search() {
    var q = input.value.trim().toLowerCase();
    if (clearBtn) clearBtn.hidden = input.value === "";
    at = 0;
    if (q === "") { hits = []; openPop(false); return; }
    words = q.split(/\s+/);
    var scored = [];
    for (var i = 0; i < index.length; i++) {
      var it = index[i];
      var name = String(it.n || "").toLowerCase();
      var hay = [it.n, it.k, it.v, it.u, it.s].join(" ").toLowerCase();
      if (!words.every(function (w) { return hay.indexOf(w) !== -1; })) continue;
      // Names that start with the query first, then names that contain it, then everything else.
      var score = name.indexOf(words[0]) === 0 ? 0 : name.indexOf(words[0]) !== -1 ? 1 : 2;
      scored.push({ it: it, score: score, i: i });
    }
    scored.sort(function (a, b) { return a.score - b.score || a.i - b.i; });
    hits = scored.slice(0, 40).map(function (x) { return x.it; });
    draw();
    openPop(true);
  }
  if (box && input && results && pop) {
    box.hidden = false;
    input.addEventListener("input", search);
    input.addEventListener("keydown", function (ev) {
      if (ev.key === "ArrowDown") { ev.preventDefault(); if (!hits.length) return; at = (at + 1) % hits.length; mark(); }
      else if (ev.key === "ArrowUp") { ev.preventDefault(); if (!hits.length) return; at = (at - 1 + hits.length) % hits.length; mark(); }
      else if (ev.key === "Enter") { ev.preventDefault(); go(hits[at]); }
      else if (ev.key === "Escape") { ev.preventDefault(); if (input.value !== "") { input.value = ""; search(); } else input.blur(); }
    });
    input.addEventListener("blur", function () { setTimeout(function () { openPop(false); }, 120); });
    input.addEventListener("focus", function () { if (input.value.trim() !== "") { search(); } });
    if (clearBtn) clearBtn.addEventListener("click", function () { input.value = ""; search(); input.focus(); });
  }
  document.addEventListener("keydown", function (ev) {
    var t = ev.target;
    var typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    if (ev.key === "Escape" && composer && !composer.contains(t)) { closeComposer(); return; }
    if (ev.key === "Escape" && ask && ask.open) { ask.open = false; var s = ask.querySelector("summary"); if (s) s.focus(); return; }
    if (ev.key !== "/" || ev.metaKey || ev.ctrlKey || ev.altKey || typing || !input) return;
    ev.preventDefault();
    input.focus();
    input.select();
  });

  // --- The left menu follows the section you're reading ------------------------------
  var links = document.querySelectorAll(".links a[href^='#']");
  var byId = {};
  for (var li2 = 0; li2 < links.length; li2++) byId[links[li2].getAttribute("href").slice(1)] = links[li2];
  var current = null;
  function setCurrent(id) {
    if (id === current || !byId[id]) return;
    if (current && byId[current]) { byId[current].classList.remove("on"); byId[current].removeAttribute("aria-current"); }
    current = id;
    var a = byId[id];
    a.classList.add("on");
    a.setAttribute("aria-current", "location");
    // On phones the menu is one scrolling row: keep the current item in view.
    var row = a.parentElement;
    if (row && row.scrollWidth > row.clientWidth + 4) {
      var x = a.offsetLeft - row.clientWidth / 2 + a.offsetWidth / 2;
      row.scrollTo({ left: Math.max(0, x), behavior: reduce ? "auto" : "smooth" });
    }
  }
  // The current section is the last one whose top has passed just under the header.
  var watched = document.querySelectorAll("main section[id]");
  var ticking = false;
  function track() {
    ticking = false;
    var pick = watched.length ? watched[0].id : null;
    for (var w = 0; w < watched.length; w++) {
      if (watched[w].getBoundingClientRect().top <= Math.min(200, window.innerHeight * 0.3)) pick = watched[w].id; else break;
    }
    // At the very bottom, the last section counts even if its top never reaches the line.
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 32 && watched.length) pick = watched[watched.length - 1].id;
    if (pick) setCurrent(pick);
  }
  if (links.length) {
    window.addEventListener("scroll", function () { if (!ticking) { ticking = true; requestAnimationFrame(track); } }, { passive: true });
    track();
  }

  // --- Switching theme keeps your place ---------------------------------------------
  var pills = document.querySelectorAll(".themes a.pill");
  for (var pi = 0; pi < pills.length; pi++) pills[pi].addEventListener("click", function (ev) {
    if (!current) return;
    var href = ev.currentTarget.getAttribute("href") || "";
    ev.currentTarget.setAttribute("href", href.split("#")[0] + "#" + current);
  });

  // --- Ask your AI ----------------------------------------------------------------
  var ask = document.getElementById("ds-ask");
  if (ask) document.addEventListener("mousedown", function (ev) { if (ask.open && !ask.contains(ev.target)) ask.open = false; });
  var copy = document.getElementById("ds-copy-prompt");
  if (copy && navigator.clipboard && typeof cfg.prompt === "string") {
    copy.hidden = false;
    var copyLabel = copy.querySelector("span");
    var copyTimer = 0;
    copy.addEventListener("click", function () {
      navigator.clipboard.writeText(cfg.prompt).then(function () {
        var old = copy.querySelector("svg");
        if (old) copy.replaceChild(icon("check"), old);
        copy.classList.add("done");
        if (copyLabel) copyLabel.textContent = "Copied. Paste it into your AI";
        clearTimeout(copyTimer);
        copyTimer = setTimeout(function () {
          var now = copy.querySelector("svg");
          if (now) copy.replaceChild(icon("copy"), now);
          copy.classList.remove("done");
          if (copyLabel) copyLabel.textContent = "Copy the prompt";
        }, 1800);
      }, function () {});
    });
  }
})();
`;

/** A short stamp of BOOK_JS, put in the script's address so a new script isn't held back by the browser's one-hour cache. */
export const BOOK_JS_VERSION: string = (() => {
  let h = 5381;
  for (let i = 0; i < BOOK_JS.length; i++) h = ((h * 33) ^ BOOK_JS.charCodeAt(i)) >>> 0;
  return h.toString(36);
})();
