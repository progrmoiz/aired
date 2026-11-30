/**
 * Editable PowerPoint slides: which slides are simple enough to become text
 * boxes, and where each piece of text sits. No imports, so tests load it
 * directly.
 *
 * LAYOUT_PROBE runs in the browser that draws the deck (lib/export-render.ts),
 * with one slide showing. A slide is "simple" when everything on it is text
 * in headings, paragraphs and list items on one flat background colour: no
 * images, SVG, canvas, tables, code blocks, form controls, boxes with their
 * own background or border, gradients, shadows, transforms, opacity,
 * columns, decorative ::before/::after content, nested blocks, or text
 * outside a block. Anything else is drawn as a picture, so a slide never
 * comes out wrong, only less editable.
 *
 * For a simple slide the probe reads, per block, the box the browser drew
 * it in and its type (size, line height, weight, style, colour, alignment,
 * letter spacing, font), list markers, and its runs of text with their own
 * bold, italic, underline, colour, size, font and link.
 *
 * What comes back was computed inside the page, which runs the deck's own
 * scripts, so parseSlideLayout treats it as untrusted: every number is
 * clamped, every colour must parse, strings are cut to size, only http(s)
 * and mailto links are kept, and anything unexpected makes the slide a
 * picture.
 */

export type Rgba = { hex: string; alpha: number };

export type TextRun = {
  text: string;
  br?: boolean;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: Rgba;
  /** px */
  size?: number;
  font?: string;
  href?: string | null;
};

export type Bullet = { kind: "char"; char: string } | { kind: "num"; scheme: string; start: number };

export type TextBlock = {
  /** The block's box on the 1280×720 slide, px. */
  x: number;
  y: number;
  w: number;
  h: number;
  align: "left" | "center" | "right" | "justify";
  fontPx: number;
  lineHeightPx: number;
  letterSpacingPx: number;
  bold: boolean;
  italic: boolean;
  color: Rgba;
  font: string;
  bullet: Bullet | null;
  runs: TextRun[];
};

export type SlideLayout = { simple: true; bg: Rgba | null; blocks: TextBlock[] } | { simple: false; why: string };

export const MAX_BLOCKS = 60;
export const MAX_RUNS = 200;
export const MAX_TEXT = 4000;

/**
 * The probe, as a function body to call with the slide number (1-based):
 * `(${LAYOUT_PROBE})(3)`. Plain ES5, as a string, so it runs in the page
 * (this Worker has no DOM types).
 */
export const LAYOUT_PROBE = `function(n){
var s=document.querySelector('[data-aired-slide="'+n+'"]');
if(!s)return {simple:false,why:"missing"};
var sr=s.getBoundingClientRect(),k=sr.width>0?sr.width/1280:1;
var BAD="img,svg,canvas,video,audio,iframe,object,embed,picture,table,pre,math,input,textarea,select,button,form,hr,progress,meter";
if(s.querySelector(BAD))return {simple:false,why:"media"};
var scs=getComputedStyle(s);
if(scs.backgroundImage!=="none")return {simple:false,why:"background"};
var bg=scs.backgroundColor;
var CLEAR=function(c){return !c||c==="transparent"||c==="rgba(0, 0, 0, 0)"};
var all=s.querySelectorAll("*");
if(all.length>400)return {simple:false,why:"size"};
function shown(e){return e.getClientRects().length>0&&getComputedStyle(e).visibility!=="hidden"}
function pseudo(e,p){var c=getComputedStyle(e,p).content;return c&&c!=="none"&&c!=="normal"&&c!=='""'}
var sides=["Top","Right","Bottom","Left"];
for(var i=0;i<all.length;i++){var e=all[i],cs=getComputedStyle(e);
if(cs.display==="none")continue;
if(cs.backgroundImage!=="none")return {simple:false,why:"background"};
if(!CLEAR(cs.backgroundColor)&&cs.backgroundColor!==bg)return {simple:false,why:"box"};
for(var j=0;j<4;j++){if(cs["border"+sides[j]+"Style"]!=="none"&&parseFloat(cs["border"+sides[j]+"Width"])>0)return {simple:false,why:"border"}}
if(cs.boxShadow!=="none")return {simple:false,why:"shadow"};
if(cs.transform!=="none"||cs.filter!=="none"||cs.opacity!=="1")return {simple:false,why:"effect"};
if(cs.columnCount!=="auto"||cs.writingMode!=="horizontal-tb")return {simple:false,why:"columns"};
if(pseudo(e,"::before")||pseudo(e,"::after"))return {simple:false,why:"decoration"};
}
var BLK="h1,h2,h3,h4,h5,h6,p,li";
var w=document.createTreeWalker(s,4,null),t;
while((t=w.nextNode())){if(!/\\S/.test(t.nodeValue))continue;var pe=t.parentElement;if(!pe||!shown(pe))continue;var b=pe.closest(BLK);if(!b||!s.contains(b))return {simple:false,why:"loose text"}}
var els=s.querySelectorAll(BLK),blocks=[];
if(els.length>60)return {simple:false,why:"size"};
function runs(node,out,pre){for(var c=node.firstChild;c;c=c.nextSibling){
if(c.nodeType===3){var el=c.parentElement,cs=getComputedStyle(el),tx=c.nodeValue;if(!/^pre/.test(cs.whiteSpace))tx=tx.replace(/\\s+/g," ");
if(cs.textTransform==="uppercase")tx=tx.toUpperCase();else if(cs.textTransform==="lowercase")tx=tx.toLowerCase();
if(tx==="")continue;if(out.length>=200)return;tx=tx.slice(0,4000);var a=el.closest("a");
out.push({text:tx,bold:parseInt(cs.fontWeight,10)>=600,italic:cs.fontStyle!=="normal",underline:/underline/.test(cs.textDecorationLine),color:cs.color,size:parseFloat(cs.fontSize),font:cs.fontFamily,href:a&&s.contains(a)?a.href:null})}
else if(c.nodeType===1){if(c.tagName==="BR"){out.push({br:true,text:""});continue}if(getComputedStyle(c).display==="none")continue;runs(c,out)}}}
for(var m=0;m<els.length;m++){var e2=els[m];if(!shown(e2))continue;if(e2.querySelector(BLK))return {simple:false,why:"nested"};
var r=e2.getBoundingClientRect(),cs2=getComputedStyle(e2),fs=parseFloat(cs2.fontSize),lh=cs2.lineHeight==="normal"?fs*1.2:parseFloat(cs2.lineHeight);
var out=[];runs(e2,out);if(!out.length)continue;
var list=null;if(e2.tagName==="LI"){var par=e2.parentElement,idx=1;if(par&&par.tagName==="OL"){idx=par.start||1;for(var q=par.firstElementChild;q&&q!==e2;q=q.nextElementSibling)if(q.tagName==="LI")idx++;if(e2.value)idx=e2.value}
list={type:cs2.listStyleType,n:idx,inside:cs2.listStylePosition==="inside"}}
blocks.push({x:(r.left-sr.left)/k,y:(r.top-sr.top)/k,w:r.width/k,h:r.height/k,align:cs2.textAlign,fs:fs,lh:lh,ls:cs2.letterSpacing==="normal"?0:parseFloat(cs2.letterSpacing),bold:parseInt(cs2.fontWeight,10)>=600,italic:cs2.fontStyle!=="normal",color:cs2.color,font:cs2.fontFamily,list:list,runs:out})}
return {simple:true,bg:bg,blocks:blocks};
}`;

const num = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);

/** A CSS colour as the browser gives it back (rgb()/rgba()), or null when it's something else. */
export function parseCssColor(v: unknown): Rgba | null {
  if (typeof v !== "string" || v.length > 64) return null;
  const m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v.trim());
  if (m === null) return null;
  const rgb = [m[1], m[2], m[3]].map(Number);
  if (rgb.some((x) => x > 255)) return null;
  const alpha = m[4] === undefined ? 1 : Number(m[4]);
  if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) return null;
  return { hex: rgb.map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase(), alpha };
}

const GENERIC: Record<string, string> = {
  "sans-serif": "Arial", "system-ui": "Arial", "-apple-system": "Arial", blinkmacsystemfont: "Arial", "ui-sans-serif": "Arial",
  serif: "Georgia", "ui-serif": "Georgia", monospace: "Courier New", "ui-monospace": "Courier New", cursive: "Arial", fantasy: "Arial",
};

/** The first family in a CSS font-family list, as a font name PowerPoint can look for. */
export function fontName(v: unknown): string {
  if (typeof v !== "string") return "Arial";
  const first = v.split(",")[0]!.trim().replace(/^["']|["']$/g, "").trim();
  const generic = GENERIC[first.toLowerCase()];
  if (generic !== undefined) return generic;
  return /^[\w .\-]{1,48}$/.test(first) ? first : "Arial";
}

/** Only links that open a web page or an email. */
export function safeHref(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 2000) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:" ? u.href : null;
  } catch {
    return null;
  }
}

const ROMAN: Record<string, string> = {
  decimal: "arabicPeriod", "decimal-leading-zero": "arabicPeriod", "lower-alpha": "alphaLcPeriod", "lower-latin": "alphaLcPeriod",
  "upper-alpha": "alphaUcPeriod", "upper-latin": "alphaUcPeriod", "lower-roman": "romanLcPeriod", "upper-roman": "romanUcPeriod",
};
const CHARS: Record<string, string> = { disc: "•", circle: "◦", square: "▪" };

function bullet(v: unknown): Bullet | null | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v !== "object") return undefined;
  const l = v as { type?: unknown; n?: unknown };
  const type = typeof l.type === "string" ? l.type : "";
  if (type === "none") return null;
  if (CHARS[type] !== undefined) return { kind: "char", char: CHARS[type]! };
  if (ROMAN[type] !== undefined) {
    const n = num(l.n, -10000, 10000);
    return { kind: "num", scheme: ROMAN[type]!, start: Math.max(1, Math.round(n ?? 1)) };
  }
  // Another marker (a string, an image, a counter style): close enough as a dot.
  return { kind: "char", char: "•" };
}

const ALIGNS = new Set(["left", "center", "right", "justify"]);
function align(v: unknown): TextBlock["align"] {
  if (v === "start" || v === "-webkit-left") return "left";
  if (v === "end" || v === "-webkit-right") return "right";
  if (v === "-webkit-center") return "center";
  return typeof v === "string" && ALIGNS.has(v) ? (v as TextBlock["align"]) : "left";
}

/** What LAYOUT_PROBE returned, made safe; anything off makes the slide a picture. */
export function parseSlideLayout(raw: unknown): SlideLayout {
  const no = (why: string): SlideLayout => ({ simple: false, why });
  if (typeof raw !== "object" || raw === null) return no("no layout");
  const r = raw as { simple?: unknown; why?: unknown; bg?: unknown; blocks?: unknown };
  if (r.simple !== true) return no(typeof r.why === "string" ? r.why.slice(0, 40) : "not simple");
  const bg = parseCssColor(r.bg);
  if (bg !== null && bg.alpha < 1) return no("background");
  if (!Array.isArray(r.blocks) || r.blocks.length > MAX_BLOCKS) return no("blocks");
  const blocks: TextBlock[] = [];
  let chars = 0;
  for (const b of r.blocks as unknown[]) {
    if (typeof b !== "object" || b === null) return no("block");
    const v = b as Record<string, unknown>;
    const x = num(v.x, -2000, 3000), y = num(v.y, -2000, 3000), w = num(v.w, 0, 3000), h = num(v.h, 0, 3000);
    const fs = num(v.fs, 1, 500), lh = num(v.lh, 0, 1500);
    if (x === null || y === null || w === null || h === null || fs === null || lh === null) return no("geometry");
    // Off the slide: the slide clips it, so leave it out.
    if (x >= 1280 || y >= 720 || x + w <= 0 || y + h <= 0) continue;
    const color = parseCssColor(v.color);
    if (color === null) return no("colour");
    const bl = bullet(v.list);
    if (bl === undefined) return no("list");
    if (!Array.isArray(v.runs) || v.runs.length > MAX_RUNS) return no("runs");
    const runs: TextRun[] = [];
    for (const x0 of v.runs as unknown[]) {
      if (typeof x0 !== "object" || x0 === null) return no("run");
      const run = x0 as Record<string, unknown>;
      if (run.br === true) {
        runs.push({ text: "", br: true });
        continue;
      }
      if (typeof run.text !== "string") return no("run");
      const c = parseCssColor(run.color);
      if (c === null) return no("colour");
      const size = num(run.size, 1, 500);
      chars += run.text.length;
      if (chars > MAX_TEXT * 4) return no("text");
      runs.push({
        text: run.text.slice(0, MAX_TEXT),
        bold: run.bold === true,
        italic: run.italic === true,
        underline: run.underline === true,
        color: c,
        ...(size !== null ? { size } : {}),
        font: fontName(run.font),
        href: safeHref(run.href),
      });
    }
    // Spaces at the ends of a block are layout, not text.
    const firstText = runs.findIndex((x1) => !x1.br);
    if (firstText !== -1) runs[firstText] = { ...runs[firstText]!, text: runs[firstText]!.text.replace(/^\s+/, "") };
    for (let i = runs.length - 1; i >= 0; i--) {
      if (runs[i]!.br) continue;
      runs[i] = { ...runs[i]!, text: runs[i]!.text.replace(/\s+$/, "") };
      break;
    }
    const kept = runs.filter((x1) => x1.br || x1.text !== "");
    if (!kept.some((x1) => !x1.br)) continue;
    blocks.push({
      x, y, w, h,
      align: align(v.align),
      fontPx: fs,
      lineHeightPx: lh > 0 ? lh : fs * 1.2,
      letterSpacingPx: num(v.ls, -50, 50) ?? 0,
      bold: v.bold === true,
      italic: v.italic === true,
      color,
      font: fontName(v.font),
      bullet: bl,
      runs: kept,
    });
  }
  return { simple: true, bg, blocks };
}
