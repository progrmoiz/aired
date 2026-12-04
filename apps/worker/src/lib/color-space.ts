/**
 * Colour values for design tokens, in the grammar of Claude's design-system
 * tokens.json: hex (#rgb, #rgba, #rrggbb, #rrggbbaa), the CSS colour
 * functions rgb()/rgba()/hsl()/hsla()/oklch()/oklab()/lab()/lch()/color()
 * with plain numeric arguments, or an alias "{other-token}". No var(),
 * url(), color-mix() or named colours: a value is rebuilt from the numbers
 * and words it was parsed into, never passed through.
 *
 * Everything aired computes about a colour (contrast, light or dark, the
 * text colour on a button, the hex a Markdown deck draws with) needs sRGB,
 * so colorToHex converts every function to #rrggbb(aa), clipping colours
 * outside sRGB. The maths follows CSS Color 4 (its sample code's matrices).
 *
 * No imports: the dashboard keeps a copy (apps/dashboard/src/lib/color.ts),
 * and tests load it directly.
 */

/** Token names, as Claude's tokens.json allows them. */
export const COLOR_ALIAS_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const FUNCS = new Set(["rgb", "rgba", "hsl", "hsla", "lab", "lch", "oklab", "oklch", "color"]);
const SPACES = new Set(["srgb", "srgb-linear", "display-p3", "a98-rgb", "prophoto-rgb", "rec2020", "xyz", "xyz-d50", "xyz-d65"]);
const NUM = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d{1,3})?(%|deg|rad|grad|turn)?$/;

type Arg = { n: number; unit: "" | "%" | "deg" | "rad" | "grad" | "turn"; none: boolean };
type Parsed = { fn: string; space: string | null; ch: [Arg, Arg, Arg]; alpha: Arg | null; text: string };

/** A hex colour as lowercase #rrggbb or #rrggbbaa (alpha ff dropped), or null. */
export function hexValue(input: string): string | null {
  const v = input.trim().toLowerCase();
  if (v.length > 9 || v[0] !== "#") return null;
  const h = v.slice(1);
  if (!/^[0-9a-f]+$/.test(h)) return null;
  let full: string;
  if (h.length === 3 || h.length === 4) full = [...h].map((c) => c + c).join("");
  else if (h.length === 6 || h.length === 8) full = h;
  else return null;
  if (full.length === 8 && full.endsWith("ff")) full = full.slice(0, 6);
  return `#${full}`;
}

function parseArg(word: string): Arg | null {
  if (word === "none") return { n: 0, unit: "", none: true };
  if (word.length > 24 || !NUM.test(word)) return null;
  const m = /(%|deg|rad|grad|turn)$/.exec(word);
  const unit = (m?.[1] ?? "") as Arg["unit"];
  const n = Number.parseFloat(unit === "" ? word : word.slice(0, -unit.length));
  if (!Number.isFinite(n) || Math.abs(n) > 1e6) return null;
  return { n, unit, none: false };
}

/** A CSS colour function with plain numeric arguments, parsed; null for anything else. */
function parseFunction(input: string): Parsed | null {
  const v = input.trim().toLowerCase();
  if (v.length > 120) return null;
  const open = v.indexOf("(");
  if (open < 3 || !v.endsWith(")")) return null;
  const fn = v.slice(0, open).trim();
  if (!FUNCS.has(fn)) return null;
  const inner = v.slice(open + 1, -1);
  if (/[^a-z0-9.%+\-,/ \t\n]/.test(inner) || inner.includes("(")) return null;
  // Either the comma form (1, 2, 3[, a]) or the space form (1 2 3[ / a]).
  const commas = inner.includes(",");
  let words: string[];
  let alphaWord: string | null = null;
  if (commas) {
    if (inner.includes("/")) return null;
    words = inner.split(",").map((w) => w.trim());
    if (words.some((w) => w === "" || /\s/.test(w))) return null;
    if (words.length === 4) alphaWord = words.pop()!;
  } else {
    const slash = inner.split("/");
    if (slash.length > 2) return null;
    words = slash[0]!.trim().split(/\s+/).filter((w) => w !== "");
    if (slash.length === 2) {
      alphaWord = slash[1]!.trim();
      if (alphaWord === "" || /\s/.test(alphaWord)) return null;
    }
  }
  let space: string | null = null;
  if (fn === "color") {
    if (commas) return null;
    space = words.shift() ?? null;
    if (space === null || !SPACES.has(space)) return null;
  }
  if (words.length !== 3) return null;
  const ch = words.map(parseArg);
  if (ch.some((a) => a === null)) return null;
  const alpha = alphaWord === null ? null : parseArg(alphaWord);
  if (alphaWord !== null && (alpha === null || (alpha.unit !== "" && alpha.unit !== "%"))) return null;
  // Angles only where a hue goes.
  const hueAt = fn === "hsl" || fn === "hsla" ? 0 : fn === "lch" || fn === "oklch" ? 2 : -1;
  for (let i = 0; i < 3; i++) {
    const u = ch[i]!.unit;
    if (u !== "" && u !== "%" && i !== hueAt) return null;
    if (i === hueAt && u === "%") return null;
  }
  const sep = commas ? ", " : " ";
  const text = `${fn}(${space !== null ? space + " " : ""}${words.join(sep)}${alphaWord !== null ? (commas ? ", " : " / ") + alphaWord : ""})`;
  return { fn, space, ch: ch as [Arg, Arg, Arg], alpha, text };
}

/**
 * A token colour as stored: hex lowercased and expanded, a colour function
 * rebuilt in a tidy form (lowercase, one space between words), or an alias
 * "{name}". Null for anything else (named colours, var(), url(), color-mix()).
 */
export function colorValue(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const v = input.trim();
  if (v.startsWith("{")) {
    if (!v.endsWith("}")) return null;
    const name = v.slice(1, -1).trim().replace(/^--/, "");
    return COLOR_ALIAS_NAME.test(name) ? `{${name}}` : null;
  }
  if (v.startsWith("#")) return hexValue(v);
  return parseFunction(v)?.text ?? null;
}

/** The token an alias points at ("{brand-500}" → "brand-500"), or null when the value isn't an alias. */
export function aliasOf(value: string): string | null {
  return value.length > 2 && value.startsWith("{") && value.endsWith("}") ? value.slice(1, -1) : null;
}

// --- Conversion to sRGB -------------------------------------------------------------------

type Vec = [number, number, number];
type Mat = [Vec, Vec, Vec];

const mul = (m: Mat, v: Vec): Vec => [
  m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
  m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
  m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
];

const XYZ65_TO_LIN_SRGB: Mat = [
  [3.2409699419045226, -1.537383177570094, -0.4986107602930034],
  [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559],
  [0.05563007969699366, -0.20397695888897652, 1.0569715142428786],
];
const D50_TO_D65: Mat = [
  [0.955473421488075, -0.02309845494876471, 0.06325924320057072],
  [-0.0283697093338637, 1.0099953980813041, 0.021041441191917323],
  [0.012314014864481998, -0.020507649298898964, 1.330365926242124],
];
const LIN_P3_TO_XYZ65: Mat = [
  [0.4865709486482162, 0.26566769316909306, 0.1982172852343625],
  [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
  [0, 0.04511338185890264, 1.043944368900976],
];
const LIN_A98_TO_XYZ65: Mat = [
  [0.5766690429101305, 0.1855582379065463, 0.1882286462349947],
  [0.29734497525053605, 0.6273635662554661, 0.07529145849399788],
  [0.02703136138641234, 0.07068885253582723, 0.9913375368376388],
];
const LIN_PROPHOTO_TO_XYZ50: Mat = [
  [0.7977604896723027, 0.13518583717574031, 0.0313493495815248],
  [0.2880711282292934, 0.7118432178101014, 0.00008565396060525902],
  [0, 0, 0.8251046025104602],
];
const LIN_2020_TO_XYZ65: Mat = [
  [0.6369580483012914, 0.14461690358620832, 0.1688809751641721],
  [0.2627002120112671, 0.6779980715188708, 0.05930171646986196],
  [0, 0.028072693049087428, 1.060985057710791],
];
const D50_WHITE: Vec = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585];

const srgbToLinear = (c: number) => {
  const a = Math.abs(c);
  return a <= 0.04045 ? c / 12.92 : Math.sign(c) * ((a + 0.055) / 1.055) ** 2.4;
};
const linearToSrgb = (c: number) => {
  const a = Math.abs(c);
  return a > 0.0031308 ? Math.sign(c) * (1.055 * a ** (1 / 2.4) - 0.055) : 12.92 * c;
};

function labToXyz50(L: number, a: number, b: number): Vec {
  const k = 24389 / 27;
  const e = 216 / 24389;
  const f1 = (L + 16) / 116;
  const f0 = a / 500 + f1;
  const f2 = f1 - b / 200;
  const x = f0 ** 3 > e ? f0 ** 3 : (116 * f0 - 16) / k;
  const y = L > k * e ? ((L + 16) / 116) ** 3 : L / k;
  const z = f2 ** 3 > e ? f2 ** 3 : (116 * f2 - 16) / k;
  return [x * D50_WHITE[0], y * D50_WHITE[1], z * D50_WHITE[2]];
}

function oklabToLinSrgb(L: number, a: number, b: number): Vec {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** A hue in degrees from a number or an angle. */
function hue(a: Arg): number {
  if (a.none) return 0;
  const deg = a.unit === "rad" ? (a.n * 180) / Math.PI : a.unit === "grad" ? a.n * 0.9 : a.unit === "turn" ? a.n * 360 : a.n;
  return ((deg % 360) + 360) % 360;
}

/** A channel's number, with 100% meaning `full`. */
const pct = (a: Arg, full: number) => (a.none ? 0 : a.unit === "%" ? (a.n / 100) * full : a.n);

function hslToSrgb(h: number, s: number, l: number): Vec {
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

/** A parsed colour as gamma-encoded sRGB (unclipped) and alpha. */
function toSrgb(p: Parsed): { rgb: Vec; alpha: number } {
  const [a, b, c] = p.ch;
  const alpha = p.alpha === null ? 1 : Math.max(0, Math.min(1, pct(p.alpha, 1)));
  let rgb: Vec;
  switch (p.fn) {
    case "rgb":
    case "rgba":
      rgb = [pct(a, 255) / 255, pct(b, 255) / 255, pct(c, 255) / 255];
      break;
    case "hsl":
    case "hsla":
      rgb = hslToSrgb(hue(a), Math.max(0, pct(b, 100)) / 100, pct(c, 100) / 100);
      break;
    case "lab":
      rgb = mul(XYZ65_TO_LIN_SRGB, mul(D50_TO_D65, labToXyz50(pct(a, 100), pct(b, 125), pct(c, 125)))).map(linearToSrgb) as Vec;
      break;
    case "lch": {
      const C = Math.max(0, pct(b, 150));
      const H = (hue(c) * Math.PI) / 180;
      rgb = mul(XYZ65_TO_LIN_SRGB, mul(D50_TO_D65, labToXyz50(pct(a, 100), C * Math.cos(H), C * Math.sin(H)))).map(linearToSrgb) as Vec;
      break;
    }
    case "oklab":
      rgb = oklabToLinSrgb(pct(a, 1), pct(b, 0.4), pct(c, 0.4)).map(linearToSrgb) as Vec;
      break;
    case "oklch": {
      const C = Math.max(0, pct(b, 0.4));
      const H = (hue(c) * Math.PI) / 180;
      rgb = oklabToLinSrgb(pct(a, 1), C * Math.cos(H), C * Math.sin(H)).map(linearToSrgb) as Vec;
      break;
    }
    default: {
      // color(<space> r g b)
      const v: Vec = [pct(a, 1), pct(b, 1), pct(c, 1)];
      const space = p.space ?? "srgb";
      let xyz65: Vec | null = null;
      if (space === "srgb") { rgb = v; break; }
      if (space === "srgb-linear") { rgb = v.map(linearToSrgb) as Vec; break; }
      if (space === "display-p3") xyz65 = mul(LIN_P3_TO_XYZ65, v.map(srgbToLinear) as Vec);
      else if (space === "a98-rgb") xyz65 = mul(LIN_A98_TO_XYZ65, v.map((x) => Math.sign(x) * Math.abs(x) ** (563 / 256)) as Vec);
      else if (space === "prophoto-rgb") xyz65 = mul(D50_TO_D65, mul(LIN_PROPHOTO_TO_XYZ50, v.map((x) => (Math.abs(x) <= 16 / 512 ? x / 16 : Math.sign(x) * Math.abs(x) ** 1.8)) as Vec));
      else if (space === "rec2020") {
        const al = 1.09929682680944;
        const be = 0.018053968510807;
        xyz65 = mul(LIN_2020_TO_XYZ65, v.map((x) => (Math.abs(x) < be * 4.5 ? x / 4.5 : Math.sign(x) * ((Math.abs(x) + al - 1) / al) ** (1 / 0.45))) as Vec);
      } else if (space === "xyz-d50") xyz65 = mul(D50_TO_D65, v);
      else xyz65 = v; // xyz, xyz-d65
      rgb = mul(XYZ65_TO_LIN_SRGB, xyz65).map(linearToSrgb) as Vec;
    }
  }
  return { rgb, alpha };
}

const hex2 = (n: number) => Math.round(Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0)) * 255).toString(16).padStart(2, "0");

/**
 * A hex or functional colour as sRGB hex: #rrggbb, or #rrggbbaa when it has
 * alpha. Colours outside sRGB are clipped. Null for an alias (resolve it
 * first) or anything that isn't a colour.
 */
export function colorToHex(value: string): string | null {
  const v = value.trim();
  if (v.startsWith("#")) return hexValue(v);
  const p = parseFunction(v);
  if (p === null) return null;
  const { rgb, alpha } = toSrgb(p);
  const a = Math.round(alpha * 255);
  return `#${rgb.map(hex2).join("")}${a < 255 ? a.toString(16).padStart(2, "0") : ""}`;
}
