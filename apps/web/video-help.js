/* Video help: the "Now send it" demo episodes. Markup comes from
   apps/worker/scripts/video-help.ts; the episodes from /videos.json.
   - A player (.vh-play) swaps its thumbnail for the youtube-nocookie player
     when clicked. Nothing is requested from YouTube before that click.
   - Copy (.vh-copy) copies the Try-it sentence beside it.
   - A link with data-vh="N" opens episode N in a pop-up (a modal <dialog>:
     Esc closes it, and focus stays inside while it's open). With scripts
     off, or with a modifier key, it's a plain link to YouTube.
   - Anything with data-vh-live is removed until its episode is public. The
     inline gate after each region already did this before paint; this is
     the same check for anything it missed. */
(function () {
  var GRACE = 10 * 60 * 1000; // as GRACE_MS in video-help.ts
  var OUT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';
  var CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';

  function isLive(t) { return !t || Date.now() >= Date.parse(t) + GRACE; }
  document.querySelectorAll("[data-vh-live]").forEach(function (e) {
    if (!isLive(e.getAttribute("data-vh-live"))) e.remove();
  });

  function player(id, title) {
    var f = document.createElement("iframe");
    f.src = "https://www.youtube-nocookie.com/embed/" + encodeURIComponent(id) + "?autoplay=1&rel=0&playsinline=1";
    f.title = title;
    f.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
    f.allowFullscreen = true;
    // YouTube's player won't start without a referrer.
    f.referrerPolicy = "strict-origin-when-cross-origin";
    return f;
  }

  function play(btn) {
    var f = player(btn.getAttribute("data-vh-id"), btn.getAttribute("data-vh-title"));
    btn.parentNode.appendChild(f);
    btn.remove();
    f.focus();
  }

  var status;
  function say(text) {
    if (!status) {
      status = document.createElement("span");
      status.className = "vh-sr";
      status.setAttribute("role", "status");
      document.body.appendChild(status);
    }
    status.textContent = "";
    setTimeout(function () { status.textContent = text; }, 50);
  }

  function copy(btn) {
    var text = btn.parentNode.querySelector(".vh-q").textContent;
    var done = function () {
      btn.textContent = "Copied";
      btn.classList.add("copied");
      say("Copied the prompt");
      clearTimeout(btn._t);
      btn._t = setTimeout(function () { btn.textContent = "Copy"; btn.classList.remove("copied"); }, 1800);
    };
    var fallback = function () {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch (_) { /* nothing else to try */ }
      ta.remove();
      done();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  }

  // The episodes, fetched once, the first time a pop-up link is pointed at or used.
  var episodes;
  function load() {
    if (!episodes) {
      episodes = fetch("/videos.json").then(function (r) {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      }).then(function (d) {
        var by = {};
        d.episodes.forEach(function (e) { by[e.ep] = e; });
        return by;
      });
      episodes.catch(function () { episodes = null; });
    }
    return episodes;
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  var dlg, opener;
  function dialog() {
    if (dlg) return dlg;
    dlg = el("dialog", "vhd");
    dlg.setAttribute("aria-labelledby", "vhd-t");
    var head = el("div", "vhd-head");
    var t = el("h2", "vhd-t");
    t.id = "vhd-t";
    var x = el("button", "vhd-x");
    x.type = "button";
    x.setAttribute("aria-label", "Close");
    x.innerHTML = CLOSE;
    x.addEventListener("click", function () { dlg.close(); });
    head.append(t, x);
    dlg.append(head, el("div", "vh-media"), el("div", "vh-cap"));
    // A click on the backdrop lands on the dialog itself.
    dlg.addEventListener("click", function (ev) { if (ev.target === dlg) dlg.close(); });
    dlg.addEventListener("close", function () {
      dlg.querySelector(".vh-media").textContent = ""; // stops the video
      if (opener && opener.isConnected) opener.focus();
    });
    document.body.appendChild(dlg);
    return dlg;
  }

  function show(e) {
    var d = dialog();
    d.querySelector(".vhd-t").textContent = e.title;
    var media = d.querySelector(".vh-media");
    media.textContent = "";
    var img = el("img");
    img.src = "/img/demos/ep" + e.ep + "-960.webp";
    img.alt = "";
    media.append(img, player(e.id, e.title));

    var cap = d.querySelector(".vh-cap");
    cap.textContent = "";
    var tr = el("div", "vh-try");
    tr.append(el("span", "vh-k", e.tryIn ? "Try it in " + e.tryIn : "Try it"), el("q", "vh-q", e.try));
    if (e.copy) {
      var c = el("button", "vh-copy", "Copy");
      c.type = "button";
      c.setAttribute("aria-label", "Copy the prompt");
      tr.append(c);
    }
    var meta = el("p", "vh-meta");
    var guide = e.guides[0];
    if (guide && location.pathname.replace(/\.html$/, "") !== "/" + guide) {
      var g = el("a", "vh-guide", "Read the guide →");
      g.href = "/" + guide;
      meta.append(g);
    } else {
      meta.append(el("span", "vh-t", e.pro ? "Part of aired Pro" : ""));
    }
    var yt = el("a", "vh-yt", "Watch on YouTube");
    yt.href = "https://www.youtube.com/watch?v=" + e.id;
    yt.target = "_blank";
    yt.rel = "noopener";
    yt.insertAdjacentHTML("beforeend", OUT);
    meta.append(yt);
    cap.append(tr, meta);

    if (!d.open) d.showModal();
    d.querySelector(".vhd-x").focus();
  }

  function open(trigger) {
    opener = trigger;
    load().then(function (by) {
      var e = by[trigger.getAttribute("data-vh")];
      if (e && isLive(e.live)) show(e);
    }, function () {
      location.href = trigger.href; // can't read the episodes: fall back to YouTube
    });
  }

  document.addEventListener("click", function (ev) {
    var t = ev.target.closest && ev.target.closest(".vh-play, .vh-copy, a[data-vh]");
    if (!t) return;
    if (t.classList.contains("vh-play")) play(t);
    else if (t.classList.contains("vh-copy")) copy(t);
    else if (!(ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button)) {
      ev.preventDefault();
      open(t);
    }
  });

  function warm(ev) {
    if (ev.target.closest && ev.target.closest("a[data-vh]")) load();
  }
  document.addEventListener("pointerover", warm, { passive: true });
  document.addEventListener("focusin", warm);

  // The home page loads this file on the first interaction; a pop-up link clicked before that waits here.
  window.vhReady = true;
  if (window.vhPending) { open(window.vhPending); window.vhPending = null; }
})();
