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

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  var BUBBLE = "M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z";
  function bubble() {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "ico");
    var p = document.createElementNS(ns, "path");
    p.setAttribute("d", BUBBLE);
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "1.4");
    p.setAttribute("stroke-linejoin", "round");
    svg.appendChild(p);
    return svg;
  }
  var LABELS = { overview: "Overview", colors: "Colors", typography: "Typography", spacing: "Spacing", radius: "Corner radius", shadows: "Shadows", components: "Components", assets: "Assets", files: "Files" };
  function label(s) {
    if (LABELS[s]) return LABELS[s];
    var h = document.querySelector("section[id='" + String(s).replace(/[^A-Za-z0-9_.-]/g, "") + "'] > h2");
    if (h && h.textContent) return h.textContent;
    return String(s).replace(/^(tokens|doc)-/, "").replace(/[-_.]+/g, " ").replace(/^./, function (c) { return c.toUpperCase(); });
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
    // The section's own heading (not one inside the README), or the overview's line under the cover.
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
        b.appendChild(bubble());
        if (n > 0) b.appendChild(document.createTextNode(String(n)));
        b.setAttribute("aria-label", (n > 0 ? n + " open comment" + (n === 1 ? "" : "s") + " on " : "Comment on ") + (a.name || label(a.section)));
        b.addEventListener("click", function (ev) { ev.preventDefault(); compose({ section: a.section, name: a.name }); });
        // Beside the name it is about (a row's name, a component's title, a tile's caption), not after the whole row.
        var at = a.node.querySelector(".tok") || a.node.querySelector("figcaption") || a.node;
        at.appendChild(b);
      })(anchors[k]);
    }
  }

  // --- The comments panel ---------------------------------------------------------
  var list = document.getElementById("ds-threads");
  var bar = document.getElementById("ds-cm-bar");
  var panel = document.getElementById("comments");
  function day(iso) { return String(iso || "").slice(0, 10); }
  function meta(author, iso) {
    var m = el("div", "th-meta");
    m.appendChild(el("b", "", author && author.name ? author.name : "Someone"));
    var t = el("time", "", day(iso));
    t.setAttribute("datetime", iso || "");
    m.appendChild(t);
    return m;
  }
  function drawThreads() {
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
      if (t.anchor.name) { where.appendChild(document.createTextNode(" · ")); where.appendChild(el("span", "th-name", t.anchor.name)); }
      if (t.status === "resolved") { where.appendChild(document.createTextNode(" ")); where.appendChild(el("span", "chip", "Resolved")); }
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
        var rb = el("button", "", "Reply");
        rb.type = "button";
        rb.addEventListener("click", function () { compose(t.anchor, t.id, li); });
        acts.appendChild(rb);
      }
      if (cfg.canResolve) {
        var sb = el("button", "", t.status === "open" ? "Resolve" : "Reopen");
        sb.type = "button";
        sb.addEventListener("click", function () { send("resolve", { thread: t.id, resolved: t.status === "open" }).then(function (r) { if (r.ok) refresh(); }); });
        acts.appendChild(sb);
      }
      if (acts.childNodes.length) li.appendChild(acts);
      list.appendChild(li);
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
  // The open count in the header, the left menu and the panel's first line.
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
  var composer = null;
  function compose(anchor, threadId, after) {
    if (!cfg.canComment) return;
    if (composer) composer.remove();
    var f = el("form", "composer");
    f.noValidate = true;
    f.appendChild(el("div", "where", threadId ? "Reply" : "Comment on " + label(anchor.section) + (anchor.name ? " · " + anchor.name : "")));
    var ta = el("textarea");
    ta.rows = 3;
    ta.maxLength = 2000;
    ta.required = true;
    ta.setAttribute("aria-label", "Comment");
    ta.placeholder = threadId ? "Write a reply" : "Write a comment";
    f.appendChild(ta);
    var name = null, email = null;
    if (cfg.needsIdentity) {
      var row = el("div", "row");
      name = el("input"); name.placeholder = "Your name"; name.maxLength = 80; name.setAttribute("aria-label", "Your name"); name.autocomplete = "name";
      email = el("input"); email.type = "email"; email.placeholder = "Your email (only the owner sees it)"; email.maxLength = 254; email.setAttribute("aria-label", "Your email"); email.autocomplete = "email";
      row.appendChild(name); row.appendChild(email);
      f.appendChild(row);
    }
    var err = el("p", "err");
    err.setAttribute("role", "alert");
    f.appendChild(err);
    var row2 = el("div", "row");
    var ok = el("button", "btn", threadId ? "Reply" : "Comment"); ok.type = "submit";
    var cancel = el("button", "btn ghost", "Cancel"); cancel.type = "button";
    cancel.addEventListener("click", function () { f.remove(); composer = null; });
    row2.appendChild(ok); row2.appendChild(cancel);
    f.appendChild(row2);
    f.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var body = { body: ta.value };
      if (name && email) { body.name = name.value; body.email = email.value; }
      if (threadId) body.thread = threadId; else body.anchor = anchor;
      ok.disabled = true;
      send(threadId ? "reply" : "new", body).then(function (r) {
        ok.disabled = false;
        if (!r.ok) { var e = r.data && r.data.error; err.textContent = (e && e.message) || (typeof r.data.error === "string" ? r.data.error : "Couldn't save the comment. Try again."); return; }
        f.remove(); composer = null; filter = "open"; setFilter("open");
        refresh();
      });
    });
    if (after && after.parentNode) after.appendChild(f);
    else if (list && list.parentNode) list.parentNode.insertBefore(f, list);
    composer = f;
    if (!after && panel) panel.scrollIntoView({ block: "start" });
    ta.focus();
  }
  function setFilter(v) {
    filter = v;
    if (!bar) return;
    var bs = bar.querySelectorAll("[data-filter]");
    for (var i = 0; i < bs.length; i++) bs[i].className = bs[i].getAttribute("data-filter") === v ? "on" : "";
  }
  if (bar) {
    bar.hidden = false;
    var fb = bar.querySelectorAll("[data-filter]");
    for (var q = 0; q < fb.length; q++) fb[q].addEventListener("click", function (ev) { setFilter(ev.currentTarget.getAttribute("data-filter")); drawThreads(); });
    var nb = document.getElementById("ds-cm-new");
    if (nb) nb.addEventListener("click", function () { compose({ section: "overview", name: null }); });
  }
  drawThreads();
  drawPins();

  // --- Search ---------------------------------------------------------------------
  var box = document.getElementById("ds-search");
  var input = document.getElementById("ds-q");
  var results = document.getElementById("ds-results");
  var hits = [];
  var at = -1;
  function go(item) {
    if (!item) return;
    var target = null;
    var nodes = document.querySelectorAll("[data-ds-anchor]");
    for (var i = 0; i < nodes.length; i++) if (nodes[i].getAttribute("data-ds-anchor") === item.s + ":" + item.n) { target = nodes[i]; break; }
    if (!target) target = document.getElementById(item.s);
    if (!target) return;
    target.scrollIntoView({ block: "center" });
    var row = target.closest("tr, .type-row, .scale-row, .comp, figure, section") || target;
    row.classList.add("ds-hit");
    setTimeout(function () { row.classList.remove("ds-hit"); }, 1600);
    results.hidden = true;
  }
  function draw() {
    while (results.firstChild) results.removeChild(results.firstChild);
    hits.forEach(function (h, i) {
      var li = el("li");
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", i === at ? "true" : "false");
      var top = el("span", "");
      top.appendChild(el("b", "", h.n));
      top.appendChild(el("span", "k", "  " + h.k));
      li.appendChild(top);
      var sub = [h.v, h.u].filter(Boolean).join(" · ");
      if (sub) li.appendChild(el("span", "v", sub));
      li.addEventListener("mousedown", function (ev) { ev.preventDefault(); go(h); });
      results.appendChild(li);
    });
    results.hidden = hits.length === 0;
  }
  function search() {
    var q = input.value.trim().toLowerCase();
    at = -1;
    if (q === "") { hits = []; draw(); return; }
    var words = q.split(/\s+/);
    hits = index.filter(function (it) {
      var hay = [it.n, it.k, it.v, it.u, it.s].join(" ").toLowerCase();
      return words.every(function (w) { return hay.indexOf(w) !== -1; });
    }).slice(0, 30);
    if (hits.length === 0) {
      while (results.firstChild) results.removeChild(results.firstChild);
      results.appendChild(el("li", "v", "Nothing matches"));
      results.hidden = false;
      return;
    }
    draw();
  }
  if (box && input && results) {
    box.hidden = false;
    input.addEventListener("input", search);
    input.addEventListener("keydown", function (ev) {
      if (ev.key === "ArrowDown") { ev.preventDefault(); at = Math.min(hits.length - 1, at + 1); draw(); }
      else if (ev.key === "ArrowUp") { ev.preventDefault(); at = Math.max(0, at - 1); draw(); }
      else if (ev.key === "Enter") { ev.preventDefault(); go(hits[at < 0 ? 0 : at]); }
      else if (ev.key === "Escape") { input.value = ""; hits = []; draw(); input.blur(); }
    });
    input.addEventListener("blur", function () { setTimeout(function () { results.hidden = true; }, 150); });
    input.addEventListener("focus", function () { if (hits.length) results.hidden = false; });
  }
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "/" || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    var t = ev.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (!input) return;
    ev.preventDefault();
    input.focus();
  });

  // --- Ask your AI ----------------------------------------------------------------
  var copy = document.getElementById("ds-copy-prompt");
  if (copy && navigator.clipboard && typeof cfg.prompt === "string") {
    copy.hidden = false;
    copy.addEventListener("click", function () {
      navigator.clipboard.writeText(cfg.prompt).then(function () { copy.textContent = "Copied"; setTimeout(function () { copy.textContent = "Copy a prompt"; }, 1500); }, function () {});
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
