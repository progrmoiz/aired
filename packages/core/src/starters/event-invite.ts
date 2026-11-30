export const EVENT_INVITE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>You're invited · Northwind Studio winter open house</title>
<style>
  /* var(--brand-…, fallback): published with brand, these take the account's design system; without it, the fallbacks give aired's own light and dark. */
  :root { --bg: var(--brand-background, #ffffff); --text: var(--brand-text, #111113); --muted: var(--brand-muted, #52525b); --line: var(--brand-border, #e4e4e7); --soft: var(--brand-surface, #f4f4f5); --accent: var(--brand-primary, #4338ca); --on-accent: var(--brand-on-primary, #ffffff); --r: var(--brand-radius, 8px); --good: color-mix(in srgb, #15803d 60%, var(--text)); --bad: color-mix(in srgb, #b91c1c 60%, var(--text)); color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root:not(:has(#aired-brand)) { --bg: #0a0a0b; --text: #ededef; --muted: #a1a1a6; --line: #26262a; --soft: #141416; --accent: var(--brand-primary, #a5b4fc); --on-accent: var(--brand-on-primary, #0a0a0b); color-scheme: dark; } }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.6 var(--brand-font-body, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); }
  h1, h2, h3 { font-family: var(--brand-font-heading, inherit); letter-spacing: -0.02em; line-height: 1.15; margin: 0; }
  a { color: inherit; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  main { max-width: 1040px; margin: 0 auto; padding: 48px 20px 96px; }
  .top { display: flex; gap: 20px; align-items: center; margin-bottom: 40px; }
  .date { flex: none; width: 84px; text-align: center; border: 1px solid var(--line); border-radius: calc(var(--r) * 1.5); overflow: hidden; }
  .date span { display: block; background: var(--accent); color: var(--on-accent); font-size: 13px; font-weight: 700; letter-spacing: 0.1em; padding: 4px 0; }
  .date b { display: block; font-size: 36px; line-height: 1.3; }
  .eyebrow { font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 0 0 6px; }
  h1 { font-size: clamp(30px, 6vw, 50px); letter-spacing: -0.035em; line-height: 1.05; }
  .layout { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr); gap: 48px; align-items: start; }
  .lede { font-size: 19px; color: var(--muted); margin: 0 0 28px; }
  .facts { list-style: none; padding: 0; margin: 0 0 32px; display: grid; gap: 14px; }
  .facts li { display: flex; gap: 14px; align-items: flex-start; }
  .facts svg { flex: none; width: 22px; height: 22px; color: var(--accent); margin-top: 2px; }
  .facts b { display: block; }
  .facts span { color: var(--muted); }
  h2 { font-size: 22px; margin: 0 0 14px; }
  .agenda { list-style: none; padding: 0; margin: 0 0 28px; border-top: 1px solid var(--line); }
  .agenda li { display: grid; grid-template-columns: 88px 1fr; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--line); }
  .agenda time { font-weight: 600; font-variant-numeric: tabular-nums; }
  .btn { display: inline-flex; align-items: center; gap: 8px; font: inherit; font-weight: 600; text-decoration: none; padding: 11px 18px; border-radius: var(--r); border: 1px solid var(--line); background: transparent; color: var(--text); cursor: pointer; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); width: 100%; justify-content: center; }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .card { border: 1px solid var(--line); border-radius: calc(var(--r) * 2); padding: clamp(20px, 4vw, 28px); background: var(--soft); position: sticky; top: 20px; }
  form { display: grid; gap: 16px; }
  label, legend { font-weight: 600; font-size: 15px; display: block; margin-bottom: 6px; }
  .hint { font-weight: 400; color: var(--muted); }
  input[type=text], input[type=email], input[type=number], textarea { width: 100%; font: inherit; color: var(--text); background: var(--bg); border: 1px solid var(--line); border-radius: var(--r); padding: 10px 12px; }
  input:focus-visible, textarea:focus-visible { border-color: var(--accent); }
  textarea { min-height: 72px; resize: vertical; }
  fieldset { border: 0; padding: 0; margin: 0; }
  .choices { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  .choices label { margin: 0; font-weight: 500; display: flex; align-items: center; justify-content: center; gap: 8px; padding: 10px 8px; border: 1px solid var(--line); border-radius: var(--r); background: var(--bg); cursor: pointer; text-align: center; }
  .choices input { accent-color: var(--accent); margin: 0; }
  .choices label:has(input:checked) { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
  .choices label:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
  .status { margin: 14px 0 0; font-size: 15px; min-height: 1.6em; }
  .status.ok { color: var(--good); font-weight: 600; }
  .status.error { color: var(--bad); font-weight: 600; }
  .status.warn { color: var(--text); background: var(--bg); border: 1px dashed var(--line); border-radius: var(--r); padding: 10px 12px; }
  .replied { display: grid; gap: 12px; }
  .notice { font-size: 13px; color: var(--muted); margin: 14px 0 0; }
  @media (max-width: 760px) { .layout { grid-template-columns: 1fr; gap: 36px; } .card { position: static; } }
  @media (max-width: 340px) { .choices { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<main>
  <div class="top">
    <div class="date" aria-hidden="true"><span>DEC</span><b>17</b></div>
    <div><p class="eyebrow">You're invited</p><h1>Northwind Studio winter open house</h1></div>
  </div>

  <div class="layout">
    <div>
      <p class="lede">Come and see what we've been working on this year. Drinks, a few short demos and good company. Bring a friend.</p>
      <ul class="facts">
        <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg><div><b>Thursday 17 December 2026</b><span>6:00 pm to 9:00 pm</span></div></li>
        <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s7-6.2 7-12a7 7 0 0 0-14 0c0 5.8 7 12 7 12z"/><circle cx="12" cy="10" r="2.5"/></svg><div><b>Northwind Studio</b><span>12 Example Street, Springfield</span></div></li>
        <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg><div><b>Hosted by the Northwind team</b><span>Questions? <a href="mailto:hello@northwind.example">hello@northwind.example</a></span></div></li>
      </ul>

      <h2>Agenda</h2>
      <ol class="agenda">
        <li><time>6:00 pm</time><span>Doors open, drinks and snacks</span></li>
        <li><time>6:45 pm</time><span>Welcome and a look back at the year</span></li>
        <li><time>7:15 pm</time><span>Three short project demos</span></li>
        <li><time>8:00 pm</time><span>Music, mingling and more food</span></li>
      </ol>

      <a class="btn" id="ics" href="#" download="northwind-open-house.ics"><span aria-hidden="true">+</span> Add to calendar</a>
    </div>

    <aside class="card" aria-labelledby="rsvp-title">
      <div class="replied" id="replied" hidden>
        <h2 id="replied-title" tabindex="-1">Thanks for replying</h2>
        <p id="replied-text"></p>
        <button class="btn" type="button" id="change">Change my reply</button>
      </div>

      <form id="rsvp-form" aria-labelledby="rsvp-title">
        <h2 id="rsvp-title">RSVP</h2>
        <div><label for="f-name">Your name</label><input type="text" id="f-name" name="name" autocomplete="name" required maxlength="100"></div>
        <div><label for="f-email">Email</label><input type="email" id="f-email" name="email" autocomplete="email" required maxlength="200"></div>
        <fieldset>
          <legend>Can you come?</legend>
          <div class="choices">
            <label><input type="radio" name="attending" value="yes" required> Yes</label>
            <label><input type="radio" name="attending" value="maybe"> Maybe</label>
            <label><input type="radio" name="attending" value="no"> No</label>
          </div>
        </fieldset>
        <div><label for="f-guests">Guests you're bringing <span class="hint">(0 to 4)</span></label><input type="number" id="f-guests" name="guests" min="0" max="4" step="1" value="0" inputmode="numeric"></div>
        <div><label for="f-diet">Dietary needs <span class="hint">(optional)</span></label><textarea id="f-diet" name="dietary" maxlength="300" placeholder="Vegetarian, allergies, anything we should know"></textarea></div>
        <button class="btn primary" type="submit">Send my reply</button>
      </form>

      <p class="status" id="rsvp-status" role="status" aria-live="polite"></p>
      <p class="notice" data-aired-notice></p>
    </aside>
  </div>
</main>

<script>
(function () {
  // The event, used for the calendar file. Times are local to the venue (YYYYMMDDTHHMMSS).
  var EVENT = {
    title: "Northwind Studio winter open house",
    start: "20261217T180000",
    end: "20261217T210000",
    location: "Northwind Studio, 12 Example Street, Springfield",
    details: "Drinks, demos and good company. Hosted by the Northwind team.",
    file: "northwind-open-house.ics"
  };
  var LABELS = { yes: "Yes, you'll be there", maybe: "Maybe", no: "You can't make it" };
  var ERRORS = {
    rate_limited: "Too many tries in a row. Wait a minute, then send it again.",
    closed: "RSVPs for this event are closed now.",
    limit: "This invite can't take more replies right now. The host has been told.",
    too_large: "That reply is too long. Shorten the dietary note and try again.",
    invalid_record: "Something in the form isn't right. Check it and try again.",
    sign_in_required: "RSVPs aren't switched on yet: the host needs to publish this page from their aired account.",
    expired: "This page has been open a while. Refresh it and try again.",
    unavailable: "RSVPs are briefly unavailable. Try again in a minute."
  };

  var form = document.getElementById("rsvp-form");
  var status = document.getElementById("rsvp-status");
  var replied = document.getElementById("replied");
  var repliedText = document.getElementById("replied-text");
  var submit = form.querySelector("button[type=submit]");
  var field = function (n) { return form.elements.namedItem(n); };

  // Add to calendar: an .ics file built here, as a data: URL.
  var bs = String.fromCharCode(92);
  var ics = function (s) { return String(s).split(bs).join(bs + bs).split(";").join(bs + ";").split(",").join(bs + ","); };
  var stamp = new Date().toISOString().split("-").join("").split(":").join("").slice(0, 15) + "Z";
  var lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//aired//Event invite//EN", "BEGIN:VEVENT",
    "UID:" + EVENT.start + "-" + EVENT.file, "DTSTAMP:" + stamp, "DTSTART:" + EVENT.start, "DTEND:" + EVENT.end,
    "SUMMARY:" + ics(EVENT.title), "LOCATION:" + ics(EVENT.location), "DESCRIPTION:" + ics(EVENT.details),
    "END:VEVENT", "END:VCALENDAR"];
  var cal = document.getElementById("ics");
  cal.href = "data:text/calendar;charset=utf-8," + encodeURIComponent(lines.join(String.fromCharCode(13, 10)));
  cal.setAttribute("download", EVENT.file);

  function say(msg, kind) { status.textContent = msg; status.className = "status" + (kind ? " " + kind : ""); }
  function describe(d) {
    var s = LABELS[d.attending] || String(d.attending || "");
    var g = Number(d.guests) || 0;
    if (d.attending !== "no" && g > 0) s += ", with " + g + (g === 1 ? " guest" : " guests");
    return s;
  }
  function showReplied(d) {
    repliedText.textContent = "You replied: " + describe(d) + ".";
    form.hidden = true;
    replied.hidden = false;
  }
  function fill(d) {
    field("name").value = d.name || "";
    field("email").value = d.email || "";
    if (d.attending) field("attending").value = d.attending;
    field("guests").value = Number(d.guests) || 0;
    field("dietary").value = d.dietary || "";
  }

  document.getElementById("change").addEventListener("click", function () {
    replied.hidden = true;
    form.hidden = false;
    say("");
    field("name").focus();
  });

  var ready = typeof window.aired !== "undefined" && window.aired && window.aired.collect;
  if (!ready) {
    say("RSVPs work once this page is published on aired.", "warn");
    submit.disabled = true;
  } else {
    var notice = document.querySelector("[data-aired-notice]");
    if (aired.collect.notice) notice.textContent = aired.collect.notice;
    aired.collect.mine().then(function (entries) {
      var mine = null;
      for (var i = 0; i < (entries || []).length; i++) if (entries[i].key === "rsvp") mine = entries[i];
      if (mine && mine.data) { fill(mine.data); showReplied(mine.data); }
    }).catch(function (err) {
      if (err && ERRORS[err.code]) say(ERRORS[err.code], "warn");
    });
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (!ready) { say("RSVPs work once this page is published on aired.", "warn"); return; }
    var rec = {
      name: field("name").value.trim(),
      email: field("email").value.trim(),
      attending: field("attending").value,
      guests: Math.max(0, Math.min(4, Math.round(Number(field("guests").value) || 0))),
      dietary: field("dietary").value.trim()
    };
    if (rec.attending === "no") rec.guests = 0;
    submit.disabled = true;
    say("Sending your reply…");
    aired.collect.save(rec, { key: "rsvp" }).then(function () {
      showReplied(rec);
      say("Saved. Thanks, " + rec.name.split(" ")[0] + "!", "ok");
      document.getElementById("replied-title").focus();
    }).catch(function (err) {
      say((err && ERRORS[err.code]) || "Your reply didn't send. Check your connection and try again.", "error");
    }).then(function () { submit.disabled = false; });
  });
})();
</script>
</body>
</html>
`;
