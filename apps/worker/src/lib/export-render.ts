import puppeteer from "@cloudflare/puppeteer";
import { siteFilesFor, type SiteFiles } from "./site-store.ts";
import { contentTypeOf } from "./site-files.ts";
import type { Browser } from "@cloudflare/puppeteer";
import { siteOrigin } from "./origin.ts";
import { blockAfterError, renderOrigin, setBlocked, BUDGET_ROW } from "./og-shot.ts";
import { BrowserUnavailable, laneGate, reserveLaneTime, settleLaneTime } from "./browser-budget.ts";
import { PDF_BUDGET_ROW, PDF_LOAD_TIMEOUT_MS, pdfLane, type PdfCallerTier } from "./pdf-export.ts";
import { blockedHosts, serveStoredPage, sleep, withTimeout, type BrowserPage, type PdfEnv } from "./og-render.ts";
import { MAX_LAYOUT_FILE_BYTES, MAX_PROBE_BYTES, VIEWPORTS, maxFullHeightCss, type Scale, type Width } from "./export-formats.ts";
import { LAYOUT_PROBE, parseSlideLayout, type SlideLayout } from "./slide-layout.ts";

/**
 * The browser work for image exports (rules in export-formats.ts): a PNG
 * of a page, and a deck's slides one by one (PNGs, and where each simple
 * slide's text sits, for editable PowerPoint).
 *
 * As for PDFs (og-render.ts renderPdf): the stored HTML, served at the
 * page's own URL with the viewer's sandbox CSP and shim, every request to
 * aired.sh blocked and the tab kept from navigating away, so no view is
 * counted and nothing outside the page can be drawn. Time comes out of the
 * PDFs' lane of the browser budget and the caller's share of it; a run is
 * charged its longest possible time before the browser starts and settled
 * to the real time after.
 */

type Caller = { key: string; tier: PdfCallerTier };

/** Run `work` in a browser, within the budget and `timeoutMs`. Throws BrowserUnavailable when the browser can't run now. */
async function withBrowser<T>(env: PdfEnv, id: string, caller: Caller, timeoutMs: number, work: (browser: Browser, origin: string, extraHosts: string[]) => Promise<T>): Promise<T> {
  if (env.BROWSER === undefined) throw new BrowserUnavailable("no_browser", null);
  const lane = pdfLane(env, caller.tier);
  await laneGate(env.DB, lane, caller.key, Date.now());
  let reserved: number;
  try {
    reserved = await reserveLaneTime(env.DB, lane, caller.key, timeoutMs + 5_000, Date.now());
  } catch (err) {
    console.error("export budget write failed", { err: String(err) });
    throw new BrowserUnavailable("storage", 30);
  }
  const started = Date.now();
  const settle = () =>
    settleLaneTime(env.DB, lane, caller.key, reserved, Date.now() - started, Date.now()).catch((err) =>
      console.error("export budget write failed", { err: String(err) }),
    );
  let browser: Browser;
  try {
    browser = await puppeteer.launch(env.BROWSER);
  } catch (err) {
    await settle();
    const until = blockAfterError(String(err), Date.now());
    const daily = /time limit exceeded/i.test(String(err));
    if (until !== null) await setBlocked(env.DB, until, daily ? BUDGET_ROW : PDF_BUDGET_ROW).catch(() => {});
    console.log({ event: "export_skipped", id, reason: daily ? "daily_limit" : until !== null ? "limit" : "launch", err: String(err) });
    const wait = until !== null ? Math.max(1, Math.ceil((until - Date.now()) / 1000)) : 60;
    throw new BrowserUnavailable(daily ? "budget" : "busy", wait);
  }
  try {
    return await withTimeout(work(browser, renderOrigin(siteOrigin(env)), blockedHosts(env)), timeoutMs);
  } finally {
    await browser.close().catch(() => {});
    await settle();
  }
}

async function open(page: BrowserPage, origin: string, id: string, html: string, extraHosts: string[], files: SiteFiles | null = null): Promise<void> {
  const url = await serveStoredPage(page, origin, id, html, undefined, extraHosts, files);
  // A page that asks for less motion is drawn without it.
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]).catch(() => {});
  // A slow image or font shouldn't cost the image: draw what loaded.
  await page.goto(url, { waitUntil: "load", timeout: PDF_LOAD_TIMEOUT_MS }).catch(() => {});
  await page.evaluate("Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2000))]).then(() => true)").catch(() => {});
  await sleep(300);
}

export type PagePngOptions = { width: Width; full: boolean; scale: Scale };

/** A PNG of a page: its first screen, or the whole page up to maxFullHeightCss. */
export async function renderPagePng(env: PdfEnv, id: string, html: string, opts: PagePngOptions, caller: Caller, timeoutMs: number): Promise<Uint8Array> {
  // A multi-file site's files load beside its page (lib/site-store.ts).
  const files = await siteFilesFor(env.PAGES_BUCKET, id, contentTypeOf).catch(() => null);
  return withBrowser(env, id, caller, timeoutMs, async (browser, origin, extraHosts) => {
    const page = await browser.newPage();
    try {
      const vp = VIEWPORTS[opts.width];
      await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: opts.scale, isMobile: vp.isMobile, hasTouch: vp.hasTouch });
      await open(page, origin, id, html, extraHosts, files);
      if (!opts.full) return (await page.screenshot({ type: "png" })) as Uint8Array;
      const tall = Number(await page.evaluate("Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)").catch(() => vp.height));
      const height = Math.max(vp.height, Math.min(Number.isFinite(tall) ? Math.ceil(tall) : vp.height, maxFullHeightCss(vp.width, opts.scale)));
      return (await page.screenshot({ type: "png", clip: { x: 0, y: 0, width: vp.width, height }, captureBeyondViewport: true })) as Uint8Array;
    } finally {
      await page.close().catch(() => {});
    }
  });
}

/** Show slide n through the deck's own viewer (its #/n), and wait for its images and two frames. */
const SHOW_SLIDE = (n: number) => `new Promise(function(done){
var n=${n},t0=Date.now();location.hash="#/"+n;
function el(){return document.querySelector('[data-aired-slide="'+n+'"]')}
(function wait(){var e=el();if(e&&!e.classList.contains("aired-off")){var imgs=e.querySelectorAll("img"),ps=[];
Array.prototype.forEach.call(imgs,function(i){if(!i.complete)ps.push(new Promise(function(r){i.addEventListener("load",r);i.addEventListener("error",r)}))});
Promise.race([Promise.all(ps),new Promise(function(r){setTimeout(r,1500)})]).then(function(){requestAnimationFrame(function(){requestAnimationFrame(function(){done(true)})})})}
else if(Date.now()-t0>1500)done(false);else setTimeout(wait,16)})()})`;

/**
 * Run the layout probe in an isolated world: it shares the page's DOM but
 * not its JavaScript, so the deck's scripts can't swap getComputedStyle or
 * a prototype to feed it something else. Whatever comes back over this
 * size is dropped (the slide becomes a picture). Null when it can't run.
 */
async function probeLayout(page: BrowserPage, world: { cdp: CdpSession; contextId: number } | null, n: number): Promise<unknown> {
  if (world === null) return null;
  try {
    const r = (await world.cdp.send("Runtime.evaluate", { expression: `(${LAYOUT_PROBE})(${n})`, contextId: world.contextId, returnByValue: true, awaitPromise: true })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
    if (r.exceptionDetails !== undefined || r.result === undefined) return null;
    const value = r.result.value ?? null;
    return JSON.stringify(value).length > MAX_PROBE_BYTES ? null : value;
  } catch {
    return null;
  }
}

type CdpSession = { send(method: string, params?: Record<string, unknown>): Promise<unknown> };

async function isolatedWorld(page: BrowserPage): Promise<{ cdp: CdpSession; contextId: number } | null> {
  try {
    const cdp = (await page.createCDPSession()) as unknown as CdpSession;
    const tree = (await cdp.send("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
    const world = (await cdp.send("Page.createIsolatedWorld", { frameId: tree.frameTree.frame.id, worldName: "aired-export-probe" })) as { executionContextId: number };
    return { cdp, contextId: world.executionContextId };
  } catch (err) {
    console.log({ event: "export_probe_unavailable", err: String(err) });
    return null;
  }
}

export type DeckRun = {
  scale: Scale;
  /** How many slides the deck has. */
  total: number;
  /** Slides that need an image (1-based). With layout, slides that turn out not simple are added, unless kept already. */
  shoot: Set<number>;
  /** Slides whose image is kept already. */
  have: Set<number>;
  /** Read every slide's layout (editable PowerPoint). */
  layout: boolean;
  /** Each image as it's taken: kept in R2 at once, so a deck never sits in memory. */
  onShot: (n: number, png: Uint8Array) => Promise<void>;
};

/**
 * Draw a deck's slides at 1280×720 (at 1x or 2x), one at a time. Returns
 * what the layout probe said for each slide, as it said it (null for
 * slides not read): the caller keeps it and checks it with
 * parseSlideLayout on every read.
 */
export async function renderDeck(env: PdfEnv, id: string, html: string, run: DeckRun, caller: Caller, timeoutMs: number): Promise<unknown[]> {
  const files = await siteFilesFor(env.PAGES_BUCKET, id, contentTypeOf).catch(() => null);
  return withBrowser(env, id, caller, timeoutMs, async (browser, origin, extraHosts) => {
    const page = await browser.newPage();
    const raw: unknown[] = Array.from({ length: run.total }, () => null);
    // Every layout kept must fit in one layout.json, so it's always cached:
    // once the slides read so far fill it (less room for the nulls and
    // commas of the rest), later slides are pictures.
    let layoutBytes = 2 + run.total * 5;
    try {
      await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: run.scale });
      await open(page, origin, id, html, extraHosts, files);
      const world = run.layout ? await isolatedWorld(page) : null;
      for (let n = 1; n <= run.total; n++) {
        const wantShot = run.shoot.has(n);
        if (!wantShot && !run.layout) continue;
        const shown = await page.evaluate(SHOW_SLIDE(n)).catch(() => false);
        if (shown !== true) throw new Error(`slide ${n} didn't show`);
        let layout: SlideLayout | null = null;
        if (run.layout) {
          const probed = await probeLayout(page, world, n);
          const size = probed === null ? 0 : JSON.stringify(probed).length;
          if (probed !== null && layoutBytes + size <= MAX_LAYOUT_FILE_BYTES) {
            raw[n - 1] = probed;
            layoutBytes += size;
          }
          layout = parseSlideLayout(raw[n - 1]);
        }
        if (wantShot || (layout !== null && !layout.simple && !run.have.has(n))) {
          await run.onShot(n, (await page.screenshot({ type: "png" })) as Uint8Array);
        }
      }
      return raw;
    } finally {
      await page.close().catch(() => {});
    }
  });
}
