/* aired HTML viewer (/html-viewer): open a page in a sandboxed frame, in this
   browser only, then publish it with POST /api/publish when asked.

   - The frame is <iframe sandbox="allow-scripts" srcdoc>: no allow-same-origin,
     so the page's scripts run in an opaque origin and can't reach aired.sh.
   - Nothing is sent anywhere until "Get a link" (the page's own images and
     scripts from other sites load, as they would opening the file).
   - The relative-path check uses the same rule as the server
     (packages/core/src/validate.ts, hasRelativePaths): ./ and ../ paths are
     refused at publish, so they're called out first.
   - Site events (page "html-viewer", apps/worker/src/lib/site-event.ts):
     viewer_open, viewer_render (first page drawn), viewer_publish. */
(function () {
  "use strict";

  var root = document.getElementById("viewer");
  if (!root) return;

  var $ = function (id) { return document.getElementById(id); };
  var input = $("hv-input"), hint = $("hv-hint"), fileInput = $("hv-file");
  var pickBtn = $("hv-pick"), sampleBtn = $("hv-sample"), clearBtn = $("hv-clear"), nameEl = $("hv-name");
  var frame = $("hv-frame"), wrap = $("hv-wrap"), empty = $("hv-empty"), sizeEl = $("hv-size");
  var code = $("hv-code"), check = $("hv-check");
  var tabs = [$("hv-tab-preview"), $("hv-tab-source")];
  var panels = [$("hv-panel-preview"), $("hv-panel-source")];
  var widthBtns = Array.prototype.slice.call(root.querySelectorAll("[data-w]"));
  var form = $("hv-form"), ttl = $("hv-ttl"), pin = $("hv-pin"), submit = $("hv-submit");
  var errorEl = $("hv-error"), result = $("hv-result");
  var MAX_BYTES = 2 * 1024 * 1024;

  // ── Site events: page, item and day only ──
  function track(item) {
    try {
      fetch("/api/site-event", {
        method: "POST",
        keepalive: true,
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Aired-Request": "1" },
        body: JSON.stringify({ page: "html-viewer", item: item })
      }).catch(function () {});
    } catch (e) {}
  }
  track("viewer_open");
  var rendered = false;

  // ── Rendering ──
  // Relative files resolve against a host that doesn't exist, so the preview
  // shows them missing, as the published link will (instead of loading
  // whatever aired.sh has at that path). #links still scroll within the page.
  var PREVIEW_HEAD =
    '<base href="https://missing-file.invalid/">' +
    "<script>document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a[href^=\"#\"]');" +
    "if(!a)return;e.preventDefault();var id=decodeURIComponent(a.getAttribute('href').slice(1));" +
    "var t=id&&(document.getElementById(id)||document.getElementsByName(id)[0]);if(t)t.scrollIntoView();else if(!id)scrollTo(0,0);},true);<\/script>";

  function previewDoc(html) {
    if (/<base[\s>]/i.test(html)) return html; // the page sets its own
    var head = /<head(\s[^>]*)?>/i.exec(html);
    if (head) return html.slice(0, head.index + head[0].length) + PREVIEW_HEAD + html.slice(head.index + head[0].length);
    var doctype = /^\s*<!doctype[^>]*>/i.exec(html);
    if (doctype) return doctype[0] + PREVIEW_HEAD + html.slice(doctype[0].length);
    return PREVIEW_HEAD + html;
  }

  function bytes(s) { return new Blob([s]).size; }
  function human(n) { return n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(2) + " MB"; }

  // A new frame for each render: the old page's scripts and timers stop, and
  // some browsers don't redraw a frame whose srcdoc changes in place.
  function setFrame(doc) {
    var next = frame.cloneNode(false);
    next.srcdoc = doc;
    frame.replaceWith(next);
    frame = next;
  }

  function render() {
    var html = input.value;
    var has = html.trim().length > 0;
    hint.style.opacity = html.length ? "0" : "1";
    empty.hidden = has;
    clearBtn.hidden = !has;
    submit.disabled = !has || busy;
    setFrame(has ? previewDoc(html) : "");
    code.textContent = html;
    sizeEl.textContent = has ? human(bytes(html)) + (bytes(html) > MAX_BYTES ? " · over the 2 MB a link can hold" : "") : "";
    showCheck(has ? findPaths(html) : null);
    if (has && !rendered) { rendered = true; track("viewer_render"); }
  }

  var timer = null;
  input.addEventListener("input", function () {
    if (nameEl.textContent && !nameEl.dataset.edited) nameEl.dataset.edited = "1";
    clearTimeout(timer);
    timer = setTimeout(render, 300);
    hint.style.opacity = input.value.length ? "0" : "1";
  });

  // ── Files: pick, drop, sample ──
  function load(text, name) {
    input.value = text;
    nameEl.textContent = name || "";
    delete nameEl.dataset.edited;
    clearTimeout(timer);
    render();
  }

  function readFile(file) {
    if (!file) return;
    if (!/\.html?$/i.test(file.name) && file.type && file.type !== "text/html") {
      showError("That doesn't look like an HTML file. Choose a .html or .htm file.");
      return;
    }
    hideError();
    var reader = new FileReader();
    reader.onload = function () { load(String(reader.result), file.name); };
    reader.onerror = function () { showError("Couldn't read that file. Try choosing it again."); };
    reader.readAsText(file);
  }

  pickBtn.addEventListener("click", function () { fileInput.click(); });
  fileInput.addEventListener("change", function () { readFile(fileInput.files[0]); fileInput.value = ""; });

  var dropArea = root.querySelector(".paste-area");
  ["dragenter", "dragover"].forEach(function (t) {
    root.addEventListener(t, function (e) {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") < 0) return;
      e.preventDefault();
      dropArea.classList.add("drag-over");
    });
  });
  root.addEventListener("dragleave", function (e) { if (!root.contains(e.relatedTarget)) dropArea.classList.remove("drag-over"); });
  root.addEventListener("drop", function (e) {
    dropArea.classList.remove("drag-over");
    var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    e.preventDefault();
    readFile(file);
  });

  var SAMPLE = [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>Weekly sign-ups</title>",
    "<meta name=\"description\" content=\"Sign-ups by day, drawn by the page's own script.\">",
    "<style>",
    "  body { font: 15px/1.5 system-ui, sans-serif; margin: 0; padding: 32px; background: #f6f7f9; color: #1c1d21; }",
    "  .card { max-width: 560px; margin: 0 auto; background: #fff; border-radius: 12px; padding: 24px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }",
    "  h1 { font-size: 20px; margin: 0 0 4px; } p { margin: 0; color: #666; }",
    "  canvas { width: 100%; height: 200px; margin-top: 18px; }",
    "  button { margin-top: 14px; font: inherit; padding: 6px 12px; border-radius: 8px; border: 1px solid #ccd; background: #fff; cursor: pointer; }",
    "</style>",
    "</head>",
    "<body>",
    "<div class=\"card\">",
    "  <h1>Weekly sign-ups</h1>",
    "  <p id=\"status\">Waiting for JavaScript…</p>",
    "  <canvas id=\"chart\" width=\"1040\" height=\"400\"></canvas>",
    "  <button id=\"shuffle\">New numbers</button>",
    "</div>",
    "<script>",
    "  var c = document.getElementById('chart'), x = c.getContext('2d');",
    "  function draw() {",
    "    var days = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];",
    "    var v = days.map(function () { return 20 + Math.round(Math.random() * 80); });",
    "    x.clearRect(0, 0, c.width, c.height);",
    "    v.forEach(function (n, i) {",
    "      var w = c.width / 7, h = n / 100 * (c.height - 60);",
    "      x.fillStyle = '#5b7cfa'; x.fillRect(i * w + 18, c.height - 40 - h, w - 36, h);",
    "      x.fillStyle = '#666'; x.font = '26px system-ui'; x.fillText(days[i], i * w + 30, c.height - 8);",
    "    });",
    "    document.getElementById('status').textContent = 'JS ran at ' + new Date().toLocaleTimeString() + '. Total: ' + v.reduce(function (a, b) { return a + b; }) + ' sign-ups.';",
    "  }",
    "  document.getElementById('shuffle').onclick = draw;",
    "  draw();",
    "<\/script>",
    "</body>",
    "</html>",
    ""
  ].join("\n");
  sampleBtn.addEventListener("click", function () { hideError(); load(SAMPLE, "sample.html"); });

  clearBtn.addEventListener("click", function () {
    load("", "");
    hideResult();
    input.focus();
  });

  // ── Tabs: Preview / View source ──
  function selectTab(i, focus) {
    tabs.forEach(function (t, k) {
      t.setAttribute("aria-selected", String(k === i));
      t.tabIndex = k === i ? 0 : -1;
      panels[k].hidden = k !== i;
    });
    widthBtns.forEach(function (b) { b.disabled = i !== 0; });
    if (focus) tabs[i].focus();
  }
  tabs.forEach(function (t, i) {
    t.addEventListener("click", function () { selectTab(i, false); });
    t.addEventListener("keydown", function (e) {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); selectTab(i === 0 ? 1 : 0, true); }
      else if (e.key === "Home") { e.preventDefault(); selectTab(0, true); }
      else if (e.key === "End") { e.preventDefault(); selectTab(1, true); }
    });
  });

  // ── Width: desktop / tablet / phone ──
  var WIDTHS = { desktop: "100%", tablet: "768px", phone: "390px" };
  widthBtns.forEach(function (b) {
    b.addEventListener("click", function () {
      var w = b.getAttribute("data-w");
      wrap.style.setProperty("--hv-w", WIDTHS[w]);
      widthBtns.forEach(function (o) { o.setAttribute("aria-pressed", String(o === b)); });
    });
  });

  // ── Relative-path check ──
  // Refused at publish: the server's rule, verbatim (validate.ts).
  var REFUSED = /(?:src|href)\s*=\s*["'](?:\.\.?\/)[^"']*["']/gi;
  var SCHEME = /^[a-z][a-z0-9+.-]*:/i;

  function findPaths(html) {
    var refused = [], missing = [], seen = {};
    var m;
    REFUSED.lastIndex = 0;
    while ((m = REFUSED.exec(html)) !== null) {
      var v = m[0].replace(/^[^=]*=\s*["']/, "").replace(/["']$/, "");
      if (!seen[v]) { seen[v] = 1; refused.push(v); }
    }
    // Other files the page asks for that aren't inside it: no scheme, not
    // #anchors, not protocol-relative //host paths.
    try {
      var doc = new DOMParser().parseFromString(html, "text/html");
      if (!doc.querySelector("base[href]")) {
        doc.querySelectorAll("[src], link[href], a[href], area[href]").forEach(function (el) {
          var val = (el.getAttribute(el.hasAttribute("src") ? "src" : "href") || "").trim();
          if (!val || val.charAt(0) === "#" || val.slice(0, 2) === "//" || SCHEME.test(val) || seen[val]) return;
          seen[val] = 1;
          missing.push(val);
        });
      }
    } catch (e) {}
    return { refused: refused, missing: missing };
  }

  function listHtml(items) {
    var shown = items.slice(0, 8).map(function (v) { return "<li>" + esc(v) + "</li>"; }).join("");
    if (items.length > 8) shown += "<li>and " + (items.length - 8) + " more</li>";
    return "<ul>" + shown + "</ul>";
  }

  function showCheck(found) {
    if (!found || (!found.refused.length && !found.missing.length)) { check.hidden = true; check.innerHTML = ""; return; }
    var out = "";
    if (found.refused.length) {
      out += "<p><b>" + (found.refused.length === 1 ? "1 file is missing" : found.refused.length + " files are missing") +
        ", and aired can't publish this page as it is.</b> It points to files next to it, which aren't inside this one file:</p>" + listHtml(found.refused);
    }
    if (found.missing.length) {
      out += "<p><b>" + (found.refused.length ? "It also asks for" : "This page asks for") + " " +
        (found.missing.length === 1 ? "a file" : found.missing.length + " files") + " that " + (found.missing.length === 1 ? "isn't" : "aren't") +
        " inside it.</b> " + (found.missing.length === 1 ? "It" : "They") + " won't show here or on the link:</p>" + listHtml(found.missing);
    }
    out += "<p>To share a page with its CSS, scripts and images, publish the whole folder from a terminal: <code>npx aired ./folder</code> puts everything into one page. " +
      "Or ask the AI tool that made it for one self-contained HTML file.</p>";
    check.innerHTML = out;
    check.hidden = false;
  }

  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

  // ── Signed out: a link lasts 30 days at most and can't have a PIN ──
  // (the Worker enforces both: lib/free-limits.ts). The form says so up front.
  fetch("/api/me", { credentials: "same-origin" }).then(function (r) {
    if (r.status === 200) return;
    pin.value = "";
    pin.disabled = true;
    pin.placeholder = "sign in";
    pin.title = "A PIN needs an account (free). Sign in first.";
    pin.setAttribute("data-anon", "1");
    var never = ttl.querySelector('option[value="permanent"]');
    if (never) { never.disabled = true; never.textContent = "Never (sign in)"; }
    if (ttl.value === "604800" || ttl.value === "permanent") ttl.value = "2592000";
  }, function () {});

  // ── Get a link ──
  var busy = false;
  var current = null; // { id, url, token } of the link made in this tab

  function showError(msg) { errorEl.textContent = msg; errorEl.classList.remove("hidden"); }
  function hideError() { errorEl.textContent = ""; errorEl.classList.add("hidden"); }
  function hideResult() {
    result.hidden = true;
    current = null;
    ttl.disabled = false;
    pin.disabled = pin.getAttribute("data-anon") === "1";
    submit.textContent = "Get a link";
  }

  function friendlyError(res, data) {
    var err = data && data.error;
    var c = err && typeof err === "object" ? err.code : "";
    var message = err && typeof err === "object" ? err.message : err;
    if (res.status === 429 || c === "rate_limited") {
      var wait = Number(res.headers.get("Retry-After"));
      var when = wait > 0 ? (wait < 90 ? "in a minute" : "in about " + Math.ceil(wait / 60) + " minutes") : "a little later";
      return "You've made a lot of links from this network in the last hour. Try again " + when + ", or sign in to publish more.";
    }
    if (c === "invalid_html" && /relative/i.test(message || "")) {
      return "aired can't publish a page that points to ./ or ../ files next to it. Publish the folder with npx aired ./folder instead.";
    }
    if (res.status === 402 || c === "plan_limit") return message || "This page is over your plan's size limit.";
    return message || "Couldn't make the link (error " + res.status + "). Try again.";
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var html = input.value;
    if (!html.trim() || busy) return;
    hideError();
    if (bytes(html) > MAX_BYTES) { showError("This page is " + human(bytes(html)) + ". A link can hold 2 MB without an account; shrink the images or publish with the CLI."); return; }

    var updating = current !== null;
    var body = { html: html };
    if (updating) { body.id = current.id; body.update_token = current.token; }
    else {
      var p = pin.value.trim();
      if (p) body.pin = p;
      if (ttl.value === "permanent") body.permanent = true;
      else body.ttl = Number(ttl.value);
    }

    busy = true;
    submit.disabled = true;
    submit.textContent = updating ? "Updating…" : "Publishing…";
    fetch("/api/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Aired-Request": "1", "X-Aired-Source": "viewer", "X-Aired-From": window.airedCameFrom || "" },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (!res.ok || !data) { showError(friendlyError(res, data)); return; }
        if (!updating) {
          current = { id: data.id || idFrom(data.url), url: data.url, token: data.update_token || "", pinned: !!body.pin };
          ttl.disabled = true;
          pin.disabled = true;
          remember(data, html);
          track("viewer_publish");
        }
        showResult(data, html, updating);
      });
    }).catch(function () {
      showError("Couldn't reach aired. Check your connection and try again.");
    }).then(function () {
      busy = false;
      submit.disabled = !input.value.trim();
      submit.textContent = current ? "Update link" : "Get a link";
    });
  });

  function idFrom(url) {
    try { var m = new URL(url, location.href).pathname.match(/^\/p\/([^/]+)\/?$/); return m ? decodeURIComponent(m[1]) : ""; }
    catch (e) { return ""; }
  }

  function titleOf(html) {
    var m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    return m ? m[1].replace(/\s+/g, " ").trim().slice(0, 120) : "";
  }
  function descriptionOf(html) {
    try {
      var el = new DOMParser().parseFromString(html, "text/html").querySelector('meta[name="description" i]');
      var d = el ? (el.getAttribute("content") || "").replace(/\s+/g, " ").trim() : "";
      return d ? d.slice(0, 200) : "";
    } catch (e) { return ""; }
  }

  function showResult(data, html, updated) {
    var url = current.url;
    var link = $("hv-url");
    link.href = url;
    link.textContent = url.replace(/^https?:\/\//, "");
    $("hv-expiry").textContent = updated ? "Updated · same link" :
      data.expiresAt ? "Lasts until " + new Date(data.expiresAt).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) : "Never expires";

    // The card Slack, WhatsApp and iMessage draw: title, description, picture.
    var gated = current.pinned;
    $("hv-card-title").textContent = gated ? "PIN-protected page" : (titleOf(html) || "Untitled");
    $("hv-card-desc").textContent = (!gated && descriptionOf(html)) || "Shared with aired. Turn HTML into a link anyone can open.";
    var img = $("hv-card-img");
    var src = "/og/" + encodeURIComponent(current.id);
    img.src = src + "?t=" + Date.now();
    // The screenshot is drawn just after publishing; load it again shortly.
    setTimeout(function () { img.src = src + "?t=" + Date.now(); }, 6000);

    $("hv-token").textContent = current.token;
    $("hv-cli").textContent = "aired update " + current.id + " page.html";
    if (!updated) {
      // Signed out: the claim link adds the page to an account. Signed in, it's already there.
      var claim = $("hv-claim");
      claim.href = data.claim_url || "/dashboard";
      claim.textContent = data.claim_url ? "sign in free to keep it" : "It's in your dashboard";
    }

    result.hidden = false;
    if (!updated) {
      try {
        navigator.clipboard.writeText(url).then(function () { flash($("hv-copy"), "Copied"); }, function () {});
      } catch (e) {}
    }
    $("hv-status").textContent = updated ? "Link updated. It shows the new version now." : "Link ready and copied: " + url;
    result.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  // Signed-out publishes are kept in this browser (as on the home page), so
  // the dashboard can offer to add them to an account after sign-in.
  function remember(data, html) {
    var id = current.id, token = current.token;
    if (!id || !token) return;
    fetch("/api/me", { credentials: "same-origin" }).then(function (r) { return r.status === 200; }, function () { return false; }).then(function (signedIn) {
      if (signedIn) return;
      try {
        var list = [];
        try { var parsed = JSON.parse(localStorage.getItem("aired.pages") || "[]"); if (Array.isArray(parsed)) list = parsed; } catch (e) {}
        list = list.filter(function (p) { return p && p.id !== id; });
        list.unshift({ id: id, token: token, title: titleOf(html), url: data.url, createdAt: new Date().toISOString() });
        localStorage.setItem("aired.pages", JSON.stringify(list.slice(0, 200)));
      } catch (e) {}
    });
  }

  // ── Copy buttons ──
  function flash(btn, text) {
    var orig = btn.getAttribute("data-label") || btn.textContent;
    btn.setAttribute("data-label", orig);
    btn.textContent = text;
    btn.classList.add("copied");
    clearTimeout(btn._t);
    btn._t = setTimeout(function () { btn.textContent = orig; btn.classList.remove("copied"); }, 1800);
  }
  function copy(text, btn) {
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.left = "-9999px";
      document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); } catch (e) {}
      document.body.removeChild(ta);
      flash(btn, "Copied");
    }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { flash(btn, "Copied"); }, fallback);
    else fallback();
  }
  $("hv-copy").addEventListener("click", function () { if (current) copy(current.url, this); });
  $("hv-copy-token").addEventListener("click", function () { if (current) copy(current.token, this); });
  $("hv-new").addEventListener("click", function () {
    hideResult();
    pin.value = "";
    load("", "");
    input.focus();
  });

  render();
})();
