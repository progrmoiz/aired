import type { ZipEntry, ZipLazy } from "./zip.ts";
import type { SlideLayout, TextBlock, TextRun } from "./slide-layout.ts";

/**
 * PowerPoint files (.pptx) for decks, written as plain Office Open XML: a
 * ZIP package (lib/zip.ts) of small XML parts and the slide images. No
 * library: the parts a 16:9 deck needs are a few kilobytes of XML, and
 * this adds nothing to the Worker's bundle. Imports types only, so tests
 * load it directly.
 *
 * Each slide is one of:
 *   - a picture: the slide as a PNG, edge to edge. Always looks right.
 *   - text: for a slide simple enough (headings, paragraphs and lists on a
 *     plain background, lib/slide-layout.ts), a text box per block at the
 *     place, size, colour and weight the browser drew it, so it can be
 *     edited in PowerPoint, Keynote or Google Slides.
 * "Picture slides" makes every slide a picture; "editable" makes the
 * simple ones text and keeps the rest as pictures.
 *
 * Speaker notes, when asked for (the signed-in owner only), go on each
 * slide's notes page, where PowerPoint's presenter view shows them.
 *
 * The slide is 1280×720 CSS pixels, which at 96 dpi is exactly
 * PowerPoint's 13.333 × 7.5 inch widescreen (12,192,000 × 6,858,000 EMU).
 */

export const EMU_PER_PX = 9525;
export const SLIDE_CX = 1280 * EMU_PER_PX;
export const SLIDE_CY = 720 * EMU_PER_PX;

/** A slide image: bytes in hand, or an R2 object whose size and CRC are known. */
export type PptxImage = { data: Uint8Array } | Omit<ZipLazy, "name">;

export type PptxSlide = {
  /** The slide as a PNG: the picture, or null when the slide is text. */
  image: PptxImage | null;
  /** The slide as text boxes (editable), when image is null. */
  layout: Extract<SlideLayout, { simple: true }> | null;
  /** For the picture's alt text and the slide's name. */
  title: string | null;
  /** Speaker notes, or null for none. */
  notes: string | null;
};

export type PptxInput = {
  title: string;
  slides: PptxSlide[];
  /** "Made with aired" in the corner of text slides (picture slides have it in the image). */
  footer: string | null;
  /** ISO time for docProps/core.xml; fixed in tests. */
  createdAt: string;
};

const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const CT = "application/vnd.openxmlformats-officedocument.presentationml";
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const PNS = `xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"`;

/** Text for XML: escaped, and without characters XML 1.0 can't hold. */
export function xmlText(s: string): string {
  return s
    .replace(/[^\x09\x0A\x0D\x20-퟿-�\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const enc = new TextEncoder();
const part = (name: string, xml: string): ZipEntry => ({ name, data: enc.encode(HEAD + xml) });

function rels(list: Array<{ id: string; type: string; target: string; external?: boolean }>): string {
  return `<Relationships xmlns="${NS_REL}">${list
    .map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${xmlText(r.target)}"${r.external ? ' TargetMode="External"' : ""}/>`)
    .join("")}</Relationships>`;
}

const GROUP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const CLR_MAP = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';

function theme(name: string): string {
  const clr = (tag: string, hex: string) => `<a:${tag}><a:srgbClr val="${hex}"/></a:${tag}>`;
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const ln = (w: number) => `<a:ln w="${w}" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>`;
  const font = '<a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/>';
  return (
    `<a:theme xmlns:a="${NS_A}" name="${name}"><a:themeElements>` +
    `<a:clrScheme name="aired">${clr("dk1", "000000")}${clr("lt1", "FFFFFF")}${clr("dk2", "16161A")}${clr("lt2", "EDEDEF")}` +
    `${clr("accent1", "7C6AEF")}${clr("accent2", "3B82F6")}${clr("accent3", "10B981")}${clr("accent4", "F59E0B")}${clr("accent5", "EF4444")}${clr("accent6", "64748B")}` +
    `${clr("hlink", "6D5CE0")}${clr("folHlink", "55555C")}</a:clrScheme>` +
    `<a:fontScheme name="aired"><a:majorFont>${font}</a:majorFont><a:minorFont>${font}</a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="aired"><a:fillStyleLst>${fill}${fill}${fill}</a:fillStyleLst>` +
    `<a:lnStyleLst>${ln(6350)}${ln(12700)}${ln(19050)}</a:lnStyleLst>` +
    `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
    `<a:bgFillStyleLst>${fill}${fill}${fill}</a:bgFillStyleLst></a:fmtScheme>` +
    `</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`
  );
}

const SLIDE_MASTER =
  `<p:sldMaster ${PNS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GROUP}</p:spTree></p:cSld>` +
  `${CLR_MAP}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
  `<p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="4400"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="2800"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`;

const SLIDE_LAYOUT = `<p:sldLayout ${PNS} type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${GROUP}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;

const NOTES_MASTER =
  `<p:notesMaster ${PNS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GROUP}` +
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr>` +
  `<p:spPr><a:xfrm><a:off x="381000" y="685800"/><a:ext cx="6096000" cy="3429000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="12700"><a:solidFill><a:prstClr val="black"/></a:solidFill></a:ln></p:spPr></p:sp>` +
  `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr>` +
  `<p:spPr><a:xfrm><a:off x="685800" y="4400550"/><a:ext cx="5486400" cy="3600450"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
  `<p:txBody><a:bodyPr vert="horz" lIns="91440" tIns="45720" rIns="91440" bIns="45720" rtlCol="0"/><a:lstStyle/><a:p><a:pPr lvl="0"/><a:r><a:rPr lang="en-US"/><a:t>Notes</a:t></a:r></a:p></p:txBody></p:sp>` +
  `</p:spTree></p:cSld>${CLR_MAP}` +
  `<p:notesStyle><a:lvl1pPr marL="0" algn="l" rtl="0"><a:defRPr sz="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl1pPr></p:notesStyle></p:notesMaster>`;

const px = (v: number): number => Math.round(v * EMU_PER_PX);

/** Colour as DrawingML: hex plus alpha when it isn't opaque. */
function color(hex: string, alpha = 1): string {
  return `<a:srgbClr val="${hex}">${alpha < 1 ? `<a:alpha val="${Math.round(Math.max(0, alpha) * 100000)}"/>` : ""}</a:srgbClr>`;
}

type Links = { add(href: string): string };

function runProps(r: TextRun, block: TextBlock, links: Links, tag = "a:rPr"): string {
  const sizePx = r.size ?? block.fontPx;
  const attrs = [
    'lang="en-US"',
    `sz="${Math.max(100, Math.min(400000, Math.round(sizePx * 75)))}"`,
    (r.bold ?? block.bold) ? 'b="1"' : 'b="0"',
    (r.italic ?? block.italic) ? 'i="1"' : "",
    r.underline ? 'u="sng"' : "",
    block.letterSpacingPx !== 0 ? `spc="${Math.round(Math.max(-4000, Math.min(4000, block.letterSpacingPx * 75)))}"` : "",
    'dirty="0"',
  ].filter((a) => a !== "");
  const c = r.color ?? block.color;
  const font = r.font ?? block.font;
  const link = r.href ? `<a:hlinkClick r:id="${links.add(r.href)}"/>` : "";
  return `<${tag} ${attrs.join(" ")}><a:solidFill>${color(c.hex, c.alpha)}</a:solidFill><a:latin typeface="${xmlText(font)}"/><a:cs typeface="${xmlText(font)}"/>${link}</${tag}>`;
}

const ALIGN: Record<TextBlock["align"], string> = { left: "l", center: "ctr", right: "r", justify: "just" };

function bulletXml(block: TextBlock): string {
  const b = block.bullet;
  if (b === null) return "<a:buNone/>";
  if (b.kind === "char") return `<a:buFont typeface="Arial"/><a:buChar char="${xmlText(b.char)}"/>`;
  return `<a:buAutoNum type="${b.scheme}" startAt="${b.start}"/>`;
}

/** One text box: a block as the browser laid it out, a little wider so a different font's widths don't rewrap it. */
function textBox(block: TextBlock, shapeId: number, links: Links): string {
  const indent = block.bullet !== null ? Math.max(block.fontPx * 1.2, 18) : 0;
  let x = block.x - indent;
  let w = block.w + indent;
  const slack = Math.min(w * 0.05, 40);
  if (block.align === "center") x -= slack / 2;
  else if (block.align === "right") x -= slack;
  w += slack;
  x = Math.max(0, x);
  w = Math.max(1, Math.min(w, 1280 - x));
  const h = Math.max(1, Math.min(block.h, 720 - Math.max(0, block.y)));
  const pPr =
    `<a:pPr algn="${ALIGN[block.align]}"${indent > 0 ? ` marL="${px(indent)}" indent="${-px(indent)}"` : ""}>` +
    `<a:lnSpc><a:spcPts val="${Math.max(100, Math.min(158400, Math.round(block.lineHeightPx * 75)))}"/></a:lnSpc>${bulletXml(block)}</a:pPr>`;
  const body = block.runs
    .map((r) => (r.br ? `<a:br>${runProps(r, block, links)}</a:br>` : `<a:r>${runProps(r, block, links)}<a:t>${xmlText(r.text)}</a:t></a:r>`))
    .join("");
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${shapeId}" name="Text ${shapeId - 1}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${px(x)}" y="${px(Math.max(0, block.y))}"/><a:ext cx="${px(w)}" cy="${px(h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="t"><a:noAutofit/></a:bodyPr><a:lstStyle/>` +
    `<a:p>${pPr}${body}${runProps({ text: "" }, block, { add: () => "" }, "a:endParaRPr")}</a:p></p:txBody></p:sp>`
  );
}

function footerBox(text: string, shapeId: number, dark: boolean): string {
  const c = dark ? "D4D4D8" : "55555C";
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${shapeId}" name="Made with aired"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${px(980)}" y="${px(688)}"/><a:ext cx="${px(284)}" cy="${px(22)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="b"><a:noAutofit/></a:bodyPr><a:lstStyle/>` +
    `<a:p><a:pPr algn="r"/><a:r><a:rPr lang="en-US" sz="900" dirty="0"><a:solidFill><a:srgbClr val="${c}"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>${xmlText(text)}</a:t></a:r></a:p></p:txBody></p:sp>`
  );
}

/** Whether a colour is dark enough that the corner line should be light. */
function isDark(hex: string): boolean {
  const n = parseInt(hex, 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 110;
}

function slideXml(s: PptxSlide, index: number, input: PptxInput, links: Links): string {
  const name = xmlText(s.title ?? `Slide ${index + 1}`);
  let bg = "";
  let shapes = "";
  if (s.image !== null) {
    shapes =
      `<p:pic><p:nvPicPr><p:cNvPr id="2" name="Slide ${index + 1}" descr="${name}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
      `<p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
      `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${SLIDE_CX}" cy="${SLIDE_CY}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
  } else if (s.layout !== null) {
    const bgHex = s.layout.bg?.hex ?? "FFFFFF";
    bg = `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`;
    shapes = s.layout.blocks.map((b, i) => textBox(b, i + 2, links)).join("");
    if (input.footer !== null) shapes += footerBox(input.footer, s.layout.blocks.length + 2, isDark(bgHex));
  }
  return `<p:sld ${PNS}><p:cSld name="${name}">${bg}<p:spTree>${GROUP}${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function notesXml(text: string): string {
  const paras = text
    .split(/\r?\n/)
    .map((line) => (line === "" ? '<a:p><a:endParaRPr lang="en-US" dirty="0"/></a:p>' : `<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${xmlText(line)}</a:t></a:r></a:p>`))
    .join("");
  return (
    `<p:notes ${PNS}><p:cSld><p:spTree>${GROUP}` +
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>` +
    `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp>` +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`
  );
}

/** The package's parts, [Content_Types].xml first, ready for lib/zip.ts. */
export function pptxEntries(input: PptxInput): ZipEntry[] {
  if (input.slides.length === 0) throw new Error("a presentation needs a slide");
  const n = input.slides.length;
  const withNotes = input.slides.some((s) => s.notes !== null && s.notes.trim() !== "");
  const entries: ZipEntry[] = [];
  const media: ZipEntry[] = [];

  const overrides = [
    ["/ppt/presentation.xml", `${CT}.presentation.main+xml`],
    ["/ppt/slideMasters/slideMaster1.xml", `${CT}.slideMaster+xml`],
    ["/ppt/slideLayouts/slideLayout1.xml", `${CT}.slideLayout+xml`],
    ["/ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"],
    ["/ppt/presProps.xml", `${CT}.presProps+xml`],
    ["/ppt/viewProps.xml", `${CT}.viewProps+xml`],
    ["/ppt/tableStyles.xml", `${CT}.tableStyles+xml`],
    ["/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"],
    ["/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"],
    ...input.slides.map((_, i) => [`/ppt/slides/slide${i + 1}.xml`, `${CT}.slide+xml`]),
    ...(withNotes
      ? [
          ["/ppt/notesMasters/notesMaster1.xml", `${CT}.notesMaster+xml`],
          ["/ppt/theme/theme2.xml", "application/vnd.openxmlformats-officedocument.theme+xml"],
          ...input.slides.flatMap((s, i) => (s.notes !== null && s.notes.trim() !== "" ? [[`/ppt/notesSlides/notesSlide${i + 1}.xml`, `${CT}.notesSlide+xml`]] : [])),
        ]
      : []),
  ];
  entries.push(
    part(
      "[Content_Types].xml",
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>` +
        overrides.map(([p, t]) => `<Override PartName="${p}" ContentType="${t}"/>`).join("") +
        `</Types>`,
    ),
  );
  entries.push(
    part(
      "_rels/.rels",
      rels([
        { id: "rId1", type: `${REL}/officeDocument`, target: "ppt/presentation.xml" },
        { id: "rId2", type: "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", target: "docProps/core.xml" },
        { id: "rId3", type: `${REL}/extended-properties`, target: "docProps/app.xml" },
      ]),
    ),
  );
  const title = xmlText(input.title);
  entries.push(
    part(
      "docProps/core.xml",
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
        `<dc:title>${title}</dc:title><dc:creator>aired</dc:creator>` +
        `<dcterms:created xsi:type="dcterms:W3CDTF">${xmlText(input.createdAt)}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${xmlText(input.createdAt)}</dcterms:modified></cp:coreProperties>`,
    ),
  );
  entries.push(
    part(
      "docProps/app.xml",
      `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">` +
        `<Application>aired</Application><PresentationFormat>Widescreen</PresentationFormat><Slides>${n}</Slides><Notes>${input.slides.filter((s) => s.notes !== null && s.notes.trim() !== "").length}</Notes></Properties>`,
    ),
  );

  // presentation.xml: rId1 the master, rId2.. the slides, then the rest.
  const presRels = [
    { id: "rId1", type: `${REL}/slideMaster`, target: "slideMasters/slideMaster1.xml" },
    ...input.slides.map((_, i) => ({ id: `rId${i + 2}`, type: `${REL}/slide`, target: `slides/slide${i + 1}.xml` })),
    { id: `rId${n + 2}`, type: `${REL}/presProps`, target: "presProps.xml" },
    { id: `rId${n + 3}`, type: `${REL}/viewProps`, target: "viewProps.xml" },
    { id: `rId${n + 4}`, type: `${REL}/theme`, target: "theme/theme1.xml" },
    { id: `rId${n + 5}`, type: `${REL}/tableStyles`, target: "tableStyles.xml" },
    ...(withNotes ? [{ id: `rId${n + 6}`, type: `${REL}/notesMaster`, target: "notesMasters/notesMaster1.xml" }] : []),
  ];
  entries.push(
    part(
      "ppt/presentation.xml",
      `<p:presentation ${PNS} saveSubsetFonts="1">` +
        `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
        (withNotes ? `<p:notesMasterIdLst><p:notesMasterId r:id="rId${n + 6}"/></p:notesMasterIdLst>` : "") +
        `<p:sldIdLst>${input.slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join("")}</p:sldIdLst>` +
        `<p:sldSz cx="${SLIDE_CX}" cy="${SLIDE_CY}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    ),
  );
  entries.push(part("ppt/_rels/presentation.xml.rels", rels(presRels)));
  entries.push(part("ppt/presProps.xml", `<p:presentationPr ${PNS}/>`));
  entries.push(part("ppt/viewProps.xml", `<p:viewPr ${PNS}><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`));
  entries.push(part("ppt/tableStyles.xml", `<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`));
  entries.push(part("ppt/theme/theme1.xml", theme("aired")));
  entries.push(part("ppt/slideMasters/slideMaster1.xml", SLIDE_MASTER));
  entries.push(
    part(
      "ppt/slideMasters/_rels/slideMaster1.xml.rels",
      rels([
        { id: "rId1", type: `${REL}/slideLayout`, target: "../slideLayouts/slideLayout1.xml" },
        { id: "rId2", type: `${REL}/theme`, target: "../theme/theme1.xml" },
      ]),
    ),
  );
  entries.push(part("ppt/slideLayouts/slideLayout1.xml", SLIDE_LAYOUT));
  entries.push(part("ppt/slideLayouts/_rels/slideLayout1.xml.rels", rels([{ id: "rId1", type: `${REL}/slideMaster`, target: "../slideMasters/slideMaster1.xml" }])));
  if (withNotes) {
    entries.push(part("ppt/theme/theme2.xml", theme("aired notes")));
    entries.push(part("ppt/notesMasters/notesMaster1.xml", NOTES_MASTER));
    entries.push(part("ppt/notesMasters/_rels/notesMaster1.xml.rels", rels([{ id: "rId1", type: `${REL}/theme`, target: "../theme/theme2.xml" }])));
  }

  let imageN = 0;
  input.slides.forEach((s, i) => {
    const slideRels: Array<{ id: string; type: string; target: string; external?: boolean }> = [
      { id: "rId1", type: `${REL}/slideLayout`, target: "../slideLayouts/slideLayout1.xml" },
    ];
    if (s.image !== null) {
      imageN++;
      const name = `ppt/media/image${imageN}.png`;
      media.push("data" in s.image ? { name, data: s.image.data } : { name, ...s.image });
      slideRels.push({ id: "rId2", type: `${REL}/image`, target: `../media/image${imageN}.png` });
    }
    const hasNotes = s.notes !== null && s.notes.trim() !== "";
    if (hasNotes) slideRels.push({ id: "rId3", type: `${REL}/notesSlide`, target: `../notesSlides/notesSlide${i + 1}.xml` });
    // Hyperlinks in text: one relationship per distinct URL.
    const linkIds = new Map<string, string>();
    const links: Links = {
      add(href) {
        let id = linkIds.get(href);
        if (id === undefined) {
          id = `rIdL${linkIds.size + 1}`;
          linkIds.set(href, id);
          slideRels.push({ id, type: `${REL}/hyperlink`, target: href, external: true });
        }
        return id;
      },
    };
    entries.push(part(`ppt/slides/slide${i + 1}.xml`, slideXml(s, i, input, links)));
    entries.push(part(`ppt/slides/_rels/slide${i + 1}.xml.rels`, rels(slideRels)));
    if (hasNotes) {
      entries.push(part(`ppt/notesSlides/notesSlide${i + 1}.xml`, notesXml(s.notes!)));
      entries.push(
        part(
          `ppt/notesSlides/_rels/notesSlide${i + 1}.xml.rels`,
          rels([
            { id: "rId1", type: `${REL}/notesMaster`, target: "../notesMasters/notesMaster1.xml" },
            { id: "rId2", type: `${REL}/slide`, target: `../slides/slide${i + 1}.xml` },
          ]),
        ),
      );
    }
  });
  // The images last: the XML parts are small, so they reach the reader first.
  return [...entries, ...media];
}
