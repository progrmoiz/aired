// Design system tokens in Claude's grammar, and past it: colour functions
// and aliases, per-theme spacing/radius/shadow, other families (opacity,
// z-index, motion), Claude's type groups and families, any Google font, the
// shared name space, imports (DTCG, Tailwind v4) and an exact round trip.
import "./helpers/worker-loader.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { assertLinear } from "./helpers/growth.ts";

const C = await import("../src/lib/color-space.ts");
const D = await import("../src/lib/design-system.ts");
const I = await import("../src/lib/design-import.ts");
const { bookHtml } = await import("../src/lib/design-book.ts");

type Json = Record<string, any>;

const ok = (r: ReturnType<typeof D.applyTokens>) => {
  assert.ok(r.ok, JSON.stringify(r));
  if (!r.ok) throw new Error("not ok");
  return r.tokens;
};

// --- Colours ------------------------------------------------------------------------

test("colour functions convert to sRGB hex: known values for every function and colour space", () => {
  const red: Array<[string, string]> = [
    ["oklch(0.628 0.2577 29.23)", "#ff0000"],
    ["oklch(62.8% 0.2577 29.23)", "#ff0000"],
    ["oklab(0.628 0.2249 0.1258)", "#ff0000"],
    ["lab(54.29 80.82 69.91)", "#ff0000"],
    ["lch(54.29 106.84 40.85)", "#ff0000"],
    ["color(display-p3 0.9175 0.2003 0.1386)", "#ff0000"],
    ["color(srgb 1 0 0)", "#ff0000"],
    ["rgb(255 0 0)", "#ff0000"],
    ["rgb(100% 0% 0%)", "#ff0000"],
    ["hsl(0 100% 50%)", "#ff0000"],
    ["hsl(0deg, 100%, 50%)", "#ff0000"],
  ];
  for (const [v, hex] of red) assert.equal(C.colorToHex(v), hex, v);
  const more: Array<[string, string]> = [
    ["hsl(120 100% 50%)", "#00ff00"],
    ["hsl(0.5turn 50% 50%)", "#40bfbf"],
    ["hsla(210, 50%, 40%, 0.5)", "#33669980"],
    ["rgb(10 20 30 / 50%)", "#0a141e80"],
    ["rgba(0,0,0,.2)", "#00000033"],
    ["oklch(1 0 0)", "#ffffff"],
    ["oklch(0 0 0)", "#000000"],
    ["lab(100 0 0)", "#ffffff"],
    ["lch(0 0 0)", "#000000"],
    ["color(xyz-d65 0.9505 1 1.089)", "#ffffff"],
    ["color(xyz-d50 0.9643 1 0.8251)", "#ffffff"],
    ["color(a98-rgb 1 1 1)", "#ffffff"],
    ["color(prophoto-rgb 1 1 1)", "#ffffff"],
    ["color(rec2020 1 1 1)", "#ffffff"],
    ["color(srgb-linear 0.5 0.5 0.5)", "#bcbcbc"],
    ["color(display-p3 1 0 0)", "#ff0000"],
    ["oklch(0.7 0.15 250 / 0.25)", "#4ba3f740"],
  ];
  for (const [v, hex] of more) assert.equal(C.colorToHex(v), hex, v);
  // Tidy forms: lowercase, single spaces, the comma or space syntax kept.
  assert.equal(C.colorValue("  OKLCH( 0.7   0.15 250 ) "), "oklch(0.7 0.15 250)");
  assert.equal(C.colorValue("rgba(0,0,0,.2)"), "rgba(0, 0, 0, .2)");
  assert.equal(C.colorValue("#ABC"), "#aabbcc");
  assert.equal(C.colorValue("{brand.500}"), "{brand.500}");
  assert.equal(C.colorValue("{--brand}"), "{brand}");
  for (const bad of ["red", "transparent", "currentColor", "var(--x)", "rgb(var(--r) 0 0)", "url(x)", "color-mix(in srgb, red, blue)", "rgb(1 2)", "rgb(1 2 3 4)", "rgb(1, 2 3)",
    "rgb(1 2 3 / 4 / 5)", "hsl(10% 50% 50%)", "oklch(50% 0.1 20%)", "color(foo 1 1 1)", "color(srgb 1, 1, 1)", "rgb(1 2 3) x", "rgb(1 2 3);color:red", "{x y}", "{}", "{a}}", "#12345", "rgb(1e999 0 0)", "rgb(1 2 3 / 1deg)"]) {
    assert.equal(C.colorValue(bad), null, bad);
  }
});

test("aliases: \"{other}\" per theme; missing, self, cycles and chains over 16 are refused (or dropped when lenient)", () => {
  const base = D.defaultTokens("A");
  const t = ok(D.applyTokens(base, {
    colors: [
      { name: "background", value: { light: "#ffffff", dark: "#000000" } },
      { name: "brand-500", value: { light: "oklch(0.55 0.2 265)", dark: "oklch(0.75 0.15 265)" } },
      { name: "primary", value: "{brand-500}" },
      { name: "link", value: { light: "{primary}", dark: "hsl(40 90% 60%)" } },
    ],
  }));
  assert.deepEqual(t.colors.find((c) => c.name === "primary")!.value, { light: "{brand-500}", dark: "{brand-500}" });
  // colorIn follows the alias in the theme it's read in.
  assert.equal(D.colorIn(t, "primary", "light"), C.colorToHex("oklch(0.55 0.2 265)"));
  assert.equal(D.colorIn(t, "primary", "dark"), C.colorToHex("oklch(0.75 0.15 265)"));
  assert.equal(D.colorIn(t, "link", "dark"), C.colorToHex("hsl(40 90% 60%)"));
  // The brand kit shape and Markdown renderers get hex.
  assert.match(D.settingsFor(t, "dark").colors.primary, /^#[0-9a-f]{6}$/);
  for (const [colors, why] of [
    [[{ name: "a", value: "{missing}" }], /isn't a colour here/],
    [[{ name: "a", value: "{a}" }], /points at itself/],
    [[{ name: "a", value: "{b}" }, { name: "b", value: "{a}" }], /loop/],
  ] as const) {
    const r = D.applyTokens(base, { colors });
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.error : "", why);
  }
  const chain = (n: number) => [{ name: "c0", value: "#123456" }, ...Array.from({ length: n }, (_, i) => ({ name: `c${i + 1}`, value: `{c${i}}` }))];
  assert.ok(D.applyTokens(base, { colors: chain(16) }).ok, "16 deep is fine");
  assert.equal(D.applyTokens(base, { colors: chain(17) }).ok, false, "17 deep is refused");
  // Lenient (a stored system, an import): only the bad value goes; a later theme falls back to the first theme's value.
  const len = D.applyTokens(base, { colors: [{ name: "x", value: "#111111" }, { name: "self", value: "{self}" }, { name: "half", value: { light: "{x}", dark: "{nope}" } }, { name: "via", value: "{self}" }] }, { lenient: true });
  const lt = ok(len);
  assert.deepEqual(lt.colors.map((c) => c.name), ["x", "half"]);
  assert.deepEqual(lt.colors[1]!.value, { light: "{x}", dark: "{x}" });
  assert.ok(len.ok && len.warnings.some((w) => /self in light points at itself/.test(w)));
});

test("contrast follows aliases and converts functional colours, in every theme; on-<x> colours are checked on <x>", () => {
  const t = ok(D.applyTokens(D.defaultTokens(), {
    colors: [
      { name: "background", value: { light: "oklch(1 0 0)", dark: "oklch(0.15 0 0)" } },
      { name: "ink", value: { light: "oklch(0.2 0 0)", dark: "{ink-dark}" } },
      { name: "ink-dark", value: "rgb(240 240 240)" },
      { name: "accent", value: "hsl(40 90% 60%)" },
      { name: "on-accent", value: "#ffffff" },
    ],
    roles: { text: "ink" },
  }));
  const report = D.contrastReport(t);
  const ink = report.filter((c) => c.fg === "ink");
  assert.deepEqual(ink.map((c) => c.theme).sort(), ["dark", "light"]);
  assert.ok(ink.every((c) => c.pass && c.ratio > 10), JSON.stringify(ink));
  const onAccent = report.filter((c) => c.fg === "on-accent" && c.bg === "accent");
  assert.equal(onAccent.length, 2, "checked in both themes");
  assert.ok(onAccent.every((c) => !c.pass), "white on a light amber fails");
  assert.ok(D.swatchContrast(t, "ink", "dark") > 10);
});

// --- Per-theme lengths and shadows, other families ---------------------------------

test("spacing, radius and shadows may change per theme; one value is every theme's; tokens.css declares each in its theme", () => {
  const t = ok(D.applyTokens(D.defaultTokens(), {
    spacing: [{ name: "gutter", value: { light: 16, dark: "1.25rem" } }, { name: "same", value: { light: 8, dark: 8 } }],
    radii: [{ name: "card", value: { dark: "16px" } }],
    shadows: [{ name: "pop", value: { light: "0 4px 12px 0 #00000026", dark: "0 4px 12px 0 rgb(0 0 0 / 60%)" } }],
  }));
  assert.deepEqual(t.spacing[0]!.value, { light: 16, dark: "1.25rem" });
  assert.equal(t.spacing[1]!.value, 8, "the same in every theme collapses to one value");
  assert.equal(t.radii[0]!.value, "16px", "a first theme left out borrows the later one's (Claude's rule)");
  const css = D.tokensCss(t);
  assert.match(css, /:root,\[data-theme="light"\]\{[^}]*--gutter:16px/);
  assert.match(css, /\[data-theme="dark"\]\{[^}]*--gutter:1\.25rem/);
  assert.match(css, /\[data-theme="dark"\]\{[^}]*--pop:0 4px 12px 0 rgb\(0 0 0 \/ 60%\)/);
  // A third theme starts from the first theme's values; removing a theme keeps the rest.
  const three = ok(D.applyTokens(t, { themes: [{ id: "light" }, { id: "dark" }, { id: "dim" }] }));
  assert.deepEqual(three.spacing[0]!.value, { light: 16, dark: "1.25rem", dim: 16 });
  const one = ok(D.applyTokens(three, { themes: [{ id: "dark" }] }));
  assert.equal(one.spacing[0]!.value, "1.25rem");
  for (const bad of [{ light: "16px;}" }, "1e3px", "10vw", { light: 16, dark: "calc(1px)" }]) assert.equal(D.applyTokens(t, { spacing: [{ name: "x", value: bad }] }).ok, false, JSON.stringify(bad));
});

test("other token families (opacity, zIndex, motion …): plain safe CSS values, up to 12 families of 60, each a section", () => {
  const t = ok(D.applyTokens(D.defaultTokens(), {
    extras: [
      { key: "opacity", note: "Fades", tokens: [{ name: "muted", value: 0.6, usage: "Disabled" }, { name: "half", value: "50%" }] },
      { key: "zIndex", tokens: [{ name: "z-modal", value: 100 }] },
      { key: "motion", tokens: [{ name: "fast", value: "120ms" }, { name: "out", value: "cubic-bezier(0.2, 0, 0, 1)" }] },
    ],
  }));
  assert.deepEqual(t.extras.map((f) => f.key), ["opacity", "zIndex", "motion"]);
  assert.equal(D.extraTitle("zIndex"), "Z index");
  assert.equal(D.extraTitle("font_feature"), "Font feature");
  const css = D.tokensCss(t);
  assert.match(css, /--muted:0\.6;/);
  assert.match(css, /--out:cubic-bezier\(0\.2, 0, 0, 1\)/);
  for (const bad of ["url(x)", "var(--x)", "red;}body{", "a{b}", "calc((1px)", "1px)", '"x"', "x".repeat(201), "image(x)", "expression(x)"]) {
    assert.equal(D.applyTokens(t, { extras: [{ key: "opacity", tokens: [{ name: "x", value: bad }] }] }).ok, false, bad);
  }
  for (const key of ["color", "spacing", "1abc", "__proto__", "a b", "meta"]) assert.equal(D.applyTokens(t, { extras: [{ key, tokens: [] }] }).ok, false, key);
  assert.equal(D.applyTokens(t, { extras: Array.from({ length: 13 }, (_, i) => ({ key: `f${i}`, tokens: [] })) }).ok, false);
  assert.equal(D.applyTokens(t, { extras: [{ key: "opacity", tokens: Array.from({ length: 61 }, (_, i) => ({ name: `o${i}`, value: 0.5 })) }] }).ok, false);
  // Claude's top-level {tokens} key replaces just that family.
  const merged = ok(D.applyTokens(t, { zIndex: { tokens: [{ name: "z-top", value: 999 }] } }));
  assert.deepEqual(merged.extras.map((f) => [f.key, f.tokens.map((x) => x.name)]), [["opacity", ["muted", "half"]], ["zIndex", ["z-top"]], ["motion", ["fast", "out"]]]);
});

// --- Type ---------------------------------------------------------------------------

test("type styles in Claude's grammar: lengths, weights (normal/bold, ranges), line heights, letter spacing, italic, optical size, sample, family keys", () => {
  const t = ok(D.applyTokens(D.defaultTokens(), {
    families: { sans: '"Brand Sans", system-ui, sans-serif', serif: '"Fraunces", Georgia, serif' },
    fontFiles: [{ family: "Brand Sans", file: "BrandSans.woff2", weight: "300 800", style: "normal", features: '"ss01" 1', unicodeRange: "U+0-FF" }],
    fonts: { heading: "serif", body: "sans" },
    type: [
      { name: "Display", group: "Marketing", family: "serif", size: "3rem", weight: "bold", lineHeight: 1.05, letterSpacing: "-0.02em", fontStyle: "italic", opticalSize: 48, sample: "Brand books for agents" },
      { name: "body", group: "Text", family: "sans", size: 16, weight: "300 800", lineHeight: "24px", letterSpacing: -0.01 },
      { name: "caption", group: "Text", family: "Noto Sans JP", size: "87.5%", weight: "normal" },
    ],
  }));
  const [display, body, caption] = t.type;
  assert.deepEqual([display!.name, display!.weight, display!.fontStyle, display!.opticalSize, display!.sample], ["Display", 700, "italic", 48, "Brand books for agents"]);
  assert.equal(body!.letterSpacing, "-0.01em", "aired's list form: a plain number is em");
  assert.equal(body!.weight, "300 800");
  assert.deepEqual([caption!.family, caption!.weight], ["Noto Sans JP", 400]);
  assert.equal(t.fontFiles[0]!.file, "fonts/BrandSans.woff2");
  const css = D.tokensCss(t);
  assert.match(css, /--font-sans:"Brand Sans", system-ui, sans-serif/);
  assert.match(css, /--font-heading:"Fraunces", Georgia, serif/);
  assert.match(css, /\.Display,\.ds-text-Display\{[^}]*font-style:italic;font-variation-settings:'opsz' 48\}/);
  // A plain line height stays a multiple of the font size; a length stays a length.
  assert.match(css, /--text-Display-line-height:1\.05;/);
  assert.match(css, /--text-body-line-height:24px;/);
  assert.match(D.typeCss(t, "doc"), /body\{[^}]*line-height:24px/);
  // Google Fonts: the uploaded family is never asked for; a family off aired's list gets its own link.
  const hrefs = D.systemFontsHrefs(t);
  assert.ok(!hrefs.some((h) => h.includes("Brand")), hrefs.join(" "));
  assert.ok(hrefs.some((h) => h === "https://fonts.googleapis.com/css2?family=Noto+Sans+JP&display=swap"), hrefs.join(" "));
  assert.ok(hrefs.some((h) => h.includes("family=Fraunces:wght@400;700")));
  // Claude's object form: groups give the family, and a plain letter-spacing number is px.
  const c = ok(D.applyTokens(D.defaultTokens(), { type: { families: { sans: "Inter, sans-serif" }, groups: [{ name: "G", family: "sans", styles: [{ name: "a", fontSize: 12, letterSpacing: 1 }] }] } }));
  assert.deepEqual([c.type[0]!.family, c.type[0]!.letterSpacing, c.type[0]!.group], ["sans", "1px", "G"]);
  // Bad values, refused with the style's name.
  for (const bad of [{ size: "12vw" }, { weight: 0 }, { weight: "800 300" }, { lineHeight: 12 }, { letterSpacing: "1ch" }, { fontStyle: "oblique" }, { opticalSize: "big" }, { family: "x;y" }]) {
    const r = D.applyTokens(t, { type: [{ name: "h1", family: "Inter", size: 20, ...bad }] });
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.match(!r.ok ? r.error : "", /^h1: /);
  }
  for (const stack of ['"Inter", sans-serif; color: red', "Inter, url(x)", '"Inter, sans-serif', "a{b}", "x\\66", "<b>"]) assert.equal(D.applyTokens(t, { families: { bad: stack } }).ok, false, stack);
  assert.equal(D.applyTokens(t, { type: Array.from({ length: 13 }, (_, i) => ({ name: `s${i}`, group: `g${i}`, family: "Inter", size: 12 })) }).ok, false, "13 groups");
  assert.ok(D.applyTokens(t, { type: Array.from({ length: 80 }, (_, i) => ({ name: `s${i}`, family: "Inter", size: 12 })) }).ok, "80 styles");
  assert.equal(D.applyTokens(t, { type: Array.from({ length: 81 }, (_, i) => ({ name: `s${i}`, family: "Inter", size: 12 })) }).ok, false, "81 styles");
});

// --- Names --------------------------------------------------------------------------

test("names: Claude's rule with case kept, one name space across families, '.' escaped in CSS, nothing that can leave a variable or a class", () => {
  const t = ok(D.applyTokens(D.defaultTokens(), { colors: [{ name: "Brand.Blue_500", value: "#123456" }], spacing: [{ name: "space-0.5", value: 2 }] }));
  assert.equal(t.colors[0]!.name, "Brand.Blue_500");
  const css = D.tokensCss(t);
  assert.match(css, /--Brand\\\.Blue_500:#123456/);
  assert.match(css, /--space-0\\\.5:2px/);
  // The same name in two families is refused, naming both.
  const clash = D.applyTokens(t, { radii: [{ name: "Brand.Blue_500", value: 4 }] });
  assert.equal(clash.ok, false);
  assert.match(!clash.ok ? clash.error : "", /Brand\.Blue_500 is in both colors and radii/);
  // Crafted names lose everything but [A-Za-z0-9_.-]: no braces, semicolons, quotes or markup reach tokens.css.
  const evil = ok(D.applyTokens(D.defaultTokens(), {
    colors: [{ name: 'x;}body{background:url(//e.co)}/*', value: "#fff" }, { name: '"><script>', value: "#000" }],
    type: [{ name: "a{}", family: "Inter", size: 12 }],
    extras: [{ key: "opacity", tokens: [{ name: "o}{", value: 0.5 }] }],
  }));
  const css2 = D.tokensCss(evil);
  assert.ok(!css2.includes("<") && !css2.includes("url(") && !css2.includes("/*x"), css2.slice(0, 200));
  assert.equal(css2.split("{").length, css2.split("}").length, "braces balanced");
  assert.deepEqual(evil.colors.slice(0, 2).map((c) => c.name), ["xbodybackgroundurl-e.co-", "script"]);
});

test("a system stored before this grammar reads the same: numbers keep their meaning; radius and shadow names that now clash are renamed, not lost", () => {
  const old = {
    v: 2, name: "Old", footer: null, density: "comfortable", radius: 8, fonts: { heading: "Inter", body: "Inter", mono: "JetBrains Mono" },
    themes: [{ id: "light", name: "Light" }, { id: "dark", name: "Dark" }],
    colors: [{ name: "background", group: "Surfaces", value: { light: "#ffffff", dark: "#0b0b0d" }, usage: "" }, { name: "text", group: "Text", value: { light: "#111113", dark: "#ededef" }, usage: "" }],
    roles: { primary: null, accent: null, background: "background", text: "text" },
    type: [{ name: "h1", group: "Headings", family: "Inter", size: 34, weight: 700, lineHeight: 1.2, letterSpacing: -0.015, usage: "" }],
    spacing: [{ name: "space-1", value: 4, usage: "" }],
    radii: [{ name: "sm", value: 4, usage: "" }, { name: "md", value: 8, usage: "" }],
    shadows: [{ name: "sm", value: "0 1px 2px 0 #0000001a", usage: "" }, { name: "md", value: "0 8px 24px -8px #00000033", usage: "" }],
  };
  const t = D.parseTokens(JSON.stringify(old));
  assert.equal(t.type[0]!.letterSpacing, "-0.015em");
  assert.equal(t.type[0]!.size, 34);
  assert.deepEqual(t.radii.map((r) => r.name), ["sm", "md"]);
  assert.deepEqual(t.shadows.map((r) => r.name), ["shadow-sm", "shadow-md"]);
  assert.deepEqual([t.families, t.fontFiles, t.extras], [[], [], []]);
  const css = D.tokensCss(t);
  // The variables pages already use still resolve: --radius-sm (prefixed) and --shadow-sm (the renamed token's own name).
  assert.match(css, /--radius-sm:4px/);
  assert.match(css, /--shadow-sm:0 1px 2px 0 #0000001a/);
  assert.match(css, /--text-h1-letter-spacing:-0\.015em/);
  // Stored again and read back: the same.
  assert.deepEqual(D.parseTokens(JSON.stringify(t)), t);
});

// --- Groups -------------------------------------------------------------------------

test("colour groups: a token's group first, else a name stem shared by two or more (bg-000, bg-100 → bg), else Colours", () => {
  const groups = D.colorGroups({ colors: ["bg-000", "bg-100", "text-1", "lonely", "brand.500", "brand.600"].map((name) => ({ name, group: "", value: {}, usage: "" })).concat([{ name: "x", group: "Brand", value: {}, usage: "" }]) });
  assert.deepEqual(groups.map((g) => [g.name, g.fromStem, g.colors.map((c) => c.name)]), [
    ["bg", true, ["bg-000", "bg-100"]],
    ["Colours", false, ["text-1", "lonely"]],
    ["brand", true, ["brand.500", "brand.600"]],
    ["Brand", false, ["x"]],
  ]);
});

// --- tokens.json --------------------------------------------------------------------

const CLAUDE_SAMPLE = {
  meta: { name: "Larkspur" },
  color: {
    themes: [{ id: "midnight", name: "Midnight" }, { id: "daylight", name: "Daylight" }],
    tokens: [
      { name: "bg-000", value: { midnight: "#0a0a0b", daylight: "#f7f7f8" }, usage: "Page background." },
      { name: "bg-100", value: { midnight: "#151518", daylight: "#ffffff" }, usage: "Cards." },
      { name: "text-1", value: { midnight: "#ededef", daylight: "#111113" }, usage: "Body text." },
      { name: "brand-500", value: "oklch(0.62 0.19 260)", usage: "The brand colour." },
      { name: "link", value: "{brand-500}", usage: "Links." },
      { name: "accent", value: { midnight: "hsl(40 90% 60%)", daylight: "{brand-500}" } },
    ],
  },
  type: {
    fonts: [{ family: "Larkspur Sans", file: "fonts/LarkspurSans.woff2", weight: "300 800", style: "normal" }],
    families: { sans: '"Larkspur Sans", system-ui, sans-serif', serif: '"Fraunces", Georgia, serif', mono: "ui-monospace, monospace" },
    groups: [
      {
        name: "Marketing",
        family: "sans",
        styles: [
          { name: "display", fontSize: "44px", lineHeight: 1.05, fontWeight: 700, letterSpacing: "-0.02em", sample: "Brand books for agents", usage: "Cover titles." },
          { name: "lede", fontSize: 20, lineHeight: "28px", fontWeight: "300 800", letterSpacing: "0", fontStyle: "italic", opticalSize: 32, family: "serif", usage: "Intros." },
        ],
      },
      { name: "Code", family: "mono", styles: [{ name: "code", fontSize: "0.875rem", lineHeight: 1.5, fontWeight: 400, letterSpacing: "0" }] },
    ],
  },
  spacing: { note: "A 4px grid.", tokens: [{ name: "space-1", value: "4px", usage: "Tight gaps." }, { name: "space-1.5", value: "0.375rem" }, { name: "space-2", value: 8 }] },
  radius: { tokens: [{ name: "radius-card", value: { midnight: "16px", daylight: "12px" }, usage: "Cards." }] },
  shadow: { tokens: [{ name: "shadow-pop", value: { midnight: "0 8px 24px -8px #000000b3", daylight: "0 8px 24px -8px rgba(0, 0, 0, 0.2)" } }] },
  opacity: { note: "Fades.", tokens: [{ name: "muted", value: 0.6, usage: "Disabled things." }] },
  zIndex: { tokens: [{ name: "z-modal", value: 100 }] },
};

test("tokens.json round trip: a Claude Design System's file comes back out exactly, in Claude's grammar", () => {
  const change = D.changeFromTokensJson(structuredClone(CLAUDE_SAMPLE));
  assert.ok(change !== null);
  const t = ok(D.applyTokens(D.defaultTokens("x"), change!));
  assert.equal(t.name, "Larkspur");
  assert.deepEqual(t.themes.map((th) => th.id), ["midnight", "daylight"]);
  assert.deepEqual([t.fonts.heading, t.fonts.body, t.fonts.mono], ["sans", "sans", "mono"]);
  const out = D.tokensJson(t, { slug: "larkspur" }) as Json;
  assert.equal(out.meta.generator, "aired");
  const { meta: _a, ...body } = out;
  const { meta: _b, ...want } = CLAUDE_SAMPLE;
  assert.deepEqual(body, want);
  // Twice round: still the same.
  const again = ok(D.applyTokens(D.defaultTokens("y"), D.changeFromTokensJson(JSON.parse(JSON.stringify(out)))!));
  assert.deepEqual(again, t);
});

test("tokens.json round trip: aired's own system goes out in Claude's grammar and comes back the same, settings and all", () => {
  const start = ok(D.applyTokens(D.defaultTokens("Acme"), { fonts: { heading: "Fraunces" }, colors: [...D.defaultTokens().colors, { name: "link", group: "Brand", value: "{primary}", usage: "Links." }] }));
  const file = JSON.parse(JSON.stringify(D.tokensJson(start, { slug: "acme" }))) as Json;
  assert.ok(file.color.themes && Array.isArray(file.color.tokens), "Claude's color family");
  assert.ok(Array.isArray(file.type.groups) && typeof file.type.families === "object", "Claude's type family");
  assert.ok(file.motion && Array.isArray(file.motion.tokens), "other families are top-level {tokens}");
  assert.ok(file.color.tokens.every((c: Json) => Object.keys(c).every((k) => ["name", "value", "usage"].includes(k))), "colour tokens are {name, value, usage} only");
  const back = ok(D.applyTokens(D.defaultTokens("other"), D.changeFromTokensJson(file)!));
  assert.deepEqual(back, start);
});

// --- Imports ------------------------------------------------------------------------

test("import a stylesheet: Tailwind v4 @theme, theme selectors, var() colours as aliases, functional colours kept, lengths as written, other families", () => {
  const css = `
@theme {
  --color-brand-500: oklch(0.62 0.19 260);
  --color-ink: #111113;
  --color-paper: #ffffff;
  --color-link: var(--color-brand-500);
  --font-sans: "Geist", ui-sans-serif, system-ui, sans-serif;
  --font-mono: "Geist Mono", ui-monospace, monospace;
  --text-xl: 1.25rem;
  --text-xl--line-height: 1.75rem;
  --radius-lg: 0.5rem;
  --spacing-4: 1rem;
  --shadow-md: 0 4px 6px -1px rgb(0 0 0 / 0.1);
  --opacity-muted: 0.6;
  --z-modal: 100;
  --duration-fast: 120ms;
  --ease-out: cubic-bezier(0, 0, 0.2, 1);
  --width-content: calc(100% - 2rem);
}
.dark { --color-ink: #ededef; --color-paper: #0a0a0b; }
[data-theme="sepia"] { --color-paper: #f4ecd8; }
@media (prefers-color-scheme: dark) { :root { --color-ink: #ededef; } }
`;
  const { change } = I.importCss(css);
  assert.deepEqual((change.themes as Json[]).map((t) => t.id), ["light", "dark", "sepia"]);
  const colors = change.colors as Json[];
  assert.equal(colors.find((c) => c.name === "color-brand-500")!.value.light, "oklch(0.62 0.19 260)");
  assert.deepEqual(colors.find((c) => c.name === "color-link")!.value, { light: "{color-brand-500}", dark: "{color-brand-500}", sepia: "{color-brand-500}" });
  assert.deepEqual(colors.find((c) => c.name === "color-paper")!.value, { light: "#ffffff", dark: "#0a0a0b", sepia: "#f4ecd8" });
  assert.deepEqual(change.families, { sans: '"Geist", ui-sans-serif, system-ui, sans-serif', mono: '"Geist Mono", ui-monospace, monospace' });
  assert.deepEqual((change.fonts as Json).body, "Geist");
  assert.deepEqual(change.radii, [{ name: "radius-lg", value: "0.5rem", usage: "" }]);
  assert.deepEqual(change.spacing, [{ name: "spacing-4", value: "1rem", usage: "" }]);
  const xl = (change.type as Json[]).find((s) => s.name === "text-xl")!;
  assert.deepEqual([xl.size, xl.lineHeight], ["1.25rem", "1.75rem"]);
  assert.deepEqual((change.extras as Json[]).map((f) => [f.key, f.tokens.map((x: Json) => x.value)]), [["opacity", [0.6]], ["zIndex", [100]], ["motion", ["120ms", "cubic-bezier(0, 0, 0.2, 1)"]]]);
  const t = ok(D.applyTokens(D.defaultTokens(), change, { lenient: true }));
  assert.equal(D.colorIn(t, "color-link", "dark"), C.colorToHex("oklch(0.62 0.19 260)"));
});

test("import W3C / DTCG design tokens: $value maps become lists, references become aliases, themes from the top level", () => {
  const dtcg = {
    light: {
      color: { $type: "color", brand: { 500: { $value: "#4f46e5", $description: "Brand" } }, bg: { $value: "#ffffff" }, text: { $value: "#111113" }, link: { $value: "{color.brand.500}" } },
      space: { $type: "dimension", sm: { $value: "8px" }, md: { $value: { value: 16, unit: "px" } } },
      radius: { card: { $type: "dimension", $value: "12px" } },
      shadow: { pop: { $type: "shadow", $value: { color: "#00000033", offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px" } } },
      font: { sans: { $type: "fontFamily", $value: ["Inter", "system-ui", "sans-serif"] } },
      type: { body: { $type: "typography", $value: { fontFamily: "{font.sans}", fontSize: "16px", fontWeight: 400, lineHeight: 1.5, letterSpacing: "0px" } } },
      motion: { fast: { $type: "duration", $value: "120ms" }, out: { $type: "cubicBezier", $value: [0.2, 0, 0, 1] } },
    },
    dark: { color: { $type: "color", brand: { 500: { $value: "#8b83ff" } }, bg: { $value: "#0b0b0d" }, text: { $value: "#ededef" }, link: { $value: "{color.brand.500}" } } },
  };
  const change = I.tokensJsonChange(dtcg)!;
  assert.deepEqual((change.themes as Json[]).map((t) => t.id), ["light", "dark"]);
  const colors = change.colors as Json[];
  assert.deepEqual(colors.find((c) => c.name === "color-brand-500")!.value, { light: "#4f46e5", dark: "#8b83ff" });
  assert.deepEqual(colors.find((c) => c.name === "color-link")!.value, { light: "{color-brand-500}", dark: "{color-brand-500}" });
  assert.deepEqual(change.spacing, [{ name: "space-sm", value: "8px", usage: "" }, { name: "space-md", value: 16, usage: "" }]);
  assert.deepEqual(change.families, { sans: "Inter, system-ui, sans-serif" });
  assert.equal((change.type as Json[])[0]!.family, "sans");
  const t = ok(D.applyTokens(D.defaultTokens(), change, { lenient: true }));
  assert.equal(t.shadows[0]!.value, "0px 4px 12px 0px #00000033");
  assert.deepEqual(t.extras.find((f) => f.key === "motion")!.tokens.map((x) => x.value), ["120ms", "cubic-bezier(0.2, 0, 0, 1)"]);
  assert.equal(D.colorIn(t, "color-link", "dark"), "#8b83ff");
  // A Claude file and aired's older export still go through changeFromTokensJson.
  assert.ok(I.tokensJsonChange(CLAUDE_SAMPLE) !== null);
});

// --- The brand book -----------------------------------------------------------------

test("the brand book draws every family per theme: group dividers, aliases resolved, real-size type with its sample, a section per other family", () => {
  const change = D.changeFromTokensJson(structuredClone(CLAUDE_SAMPLE))!;
  const t = ok(D.applyTokens(D.defaultTokens("x"), change));
  const html = bookHtml({ key: "k", slug: "larkspur", tokens: t, readme: "# Hi", components: [], logo: { light: null, dark: null }, systemId: "s1", isDefault: false, owner: true, share: "private", updatedAt: Date.now() });
  assert.ok(!/<script/i.test(html));
  assert.match(html, /<h3 class="ghead">bg <span class="sub">grouped by name<\/span>/);
  assert.match(html, /<code>\{brand-500\}<\/code> <span class="sub">→ #[0-9a-f]{6}<\/span>/);
  assert.match(html, /class="type-sample" style="font-family:&quot;Larkspur Sans&quot;, system-ui, sans-serif;font-size:44px;[^"]*">Brand books for agents</);
  assert.match(html, /<h2>Opacity <span class="h-n">\d+<\/span><\/h2><p class="lede">Fades\.<\/p>/);
  assert.match(html, /<h2>Z index <span class="h-n">\d+<\/span><\/h2>/);
  assert.match(html, /href="#tokens-zIndex"><svg[^>]*>[^]*?<\/svg><span>Z index</);
  assert.match(html, /<span class="op"><span style="opacity:0\.6">/);
  assert.match(html, /<section id="radius"><h2>Corner radius <span class="h-n">\d+<\/span><\/h2><p class="lede">These change with the theme\.<\/p>/);
  assert.match(html, /<span class="cs-theme">Midnight<\/span>[^]*?<span class="cs-theme">Daylight/);
  // A contrast badge on text colours in every theme.
  const textRow = html.slice(html.indexOf('data-anchor="text-1"'), html.indexOf("</article>", html.indexOf('data-anchor="text-1"')));
  assert.equal(textRow.split('class="cs-cr ').length - 1, 2);
});

// --- Limits and timing --------------------------------------------------------------

test("limits reach Claude's: 8 themes, 600 colours, 80 type styles, 60 tokens a family, 12 families", () => {
  const base = D.defaultTokens();
  const colors = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `c${i}`, value: "#123456" }));
  assert.ok(D.applyTokens(base, { colors: colors(600) }).ok);
  assert.equal(D.applyTokens(base, { colors: colors(601) }).ok, false);
  assert.ok(D.applyTokens(base, { spacing: Array.from({ length: 60 }, (_, i) => ({ name: `s${i}`, value: i })) }).ok);
  assert.equal(D.applyTokens(base, { spacing: Array.from({ length: 61 }, (_, i) => ({ name: `s${i}`, value: i })) }).ok, false);
  assert.equal(D.DS_LIMITS.themes, 8);
  assert.equal(D.DS_LIMITS.typeStyles, 80);
  assert.equal(D.DS_LIMITS.extraFamilies, 12);
});

test("timing: alias chains, colour functions, shadows and other values stay linear on crafted input", async () => {
  const chainy = (k: number) => Array.from({ length: k }, (_, i) => ({ name: `c${i}`, value: i % 16 === 0 ? "#123456" : `{c${i - 1}}` }));
  await assertLinear("alias chains", (k) => chainy(k), (colors) => D.applyTokens(D.defaultTokens(), { colors }, { lenient: true }), { sizes: [150, 600] });
  // A colour where every alias points at a colour that drops: dropped tokens are resolved again, but each pass is linear and short.
  await assertLinear("colour functions", (k) => `rgb(${"1 ".repeat(k)})`, (v) => { C.colorValue(v); C.colorToHex(v); }, { sizes: [8000, 32000] });
  await assertLinear("shadows and plain values", (k) => "(".repeat(k), (v) => { D.parseShadow(v + "0 1px #000"); D.extraValue(v); D.familyStack(v.replace(/\(/g, '"')); }, { sizes: [8000, 32000] });
});
