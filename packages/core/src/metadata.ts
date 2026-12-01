export type PageMetadata = {
  id: string;
  title: string | null;
  size: number;
  tokenHash: string;
  pin: string | null;
  reads: number | null;
  readCount: number;
  permanent: boolean;
  createdAt: string;
  expiresAt: string | null;
  ownerId: number | null;
  /** Source project this page was published from. Null for old records (pre-tagging),
   *  anonymous publishes, or MCP publishes without an explicit project. */
  project: string | null;
  /**
   * "people": only the emails and domains on the page's list may open it
   * (the worker's lib/access-list.ts). Absent or null: public, or PIN-only.
   * Copied from the D1 row whenever the record is rebuilt.
   */
  access?: "people" | null;
  /**
   * Viewers may download the page as a PDF (the worker's lib/pdf-export.ts).
   * Absent or false: only the owner can. Copied from the D1 row.
   */
  allowPdf?: boolean;
  /**
   * Other sites may show the page in a frame at /embed/<id> (the worker's
   * lib/embed.ts), when it's public. Absent (records from before the
   * setting) or true: on. Copied from the D1 row.
   */
  allowEmbed?: boolean;
  /**
   * Viewers may leave comments from the page's comment panel (the worker's
   * lib/comments.ts). Absent or false: off. Copied from the D1 row.
   */
  allowComments?: boolean;
  /**
   * The page may be installed as an app (the worker's lib/app-install.ts),
   * when it's public and in an account. Only true is on: absent (records
   * from before the setting) is off, as the owner never chose it. New pages
   * are published with true. Copied from the D1 row.
   */
  installable?: boolean;
  /**
   * The owner's custom thumbnail (the worker's lib/thumbnail.ts): an
   * uploaded image, or the screenshot taken at a chosen scroll position or
   * slide. Absent or null: the automatic screenshot. Copied from the D1 row.
   */
  thumb?: PageThumb | null;
  /**
   * Who published a team page (the worker's lib/workspace-access.ts). A team
   * page's ownerId is its workspace (a negative number); this is the person.
   * Absent on personal pages.
   */
  createdBy?: number | null;
  /**
   * The owner's closing tools (parseClosing below): Accept, book-a-call and the
   * lead gate. Absent or null: all off. Copied from the D1 row.
   */
  closing?: ClosingSettings | null;
};

/** A custom thumbnail. `v` changes with every change, for link-preview cache-busting. */
export type PageThumb =
  | { v: string; kind: "upload"; type: "image/png" | "image/jpeg" | "image/webp" }
  | { v: string; kind: "moment"; scroll: number; slide: number | null };

const THUMB_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

/** A stored thumbnail (KV record or D1 JSON), or null when absent or not one. */
export function parseThumb(value: unknown): PageThumb | null {
  let v: unknown = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o["v"] !== "string" || !/^[A-Za-z0-9]{1,16}$/.test(o["v"])) return null;
  if (o["kind"] === "upload" && typeof o["type"] === "string" && THUMB_TYPES.has(o["type"])) {
    return { v: o["v"], kind: "upload", type: o["type"] as "image/png" | "image/jpeg" | "image/webp" };
  }
  if (o["kind"] === "moment" && typeof o["scroll"] === "number" && Number.isInteger(o["scroll"]) && o["scroll"] >= 0) {
    const slide = typeof o["slide"] === "number" && Number.isInteger(o["slide"]) && o["slide"] >= 1 ? o["slide"] : null;
    return { v: o["v"], kind: "moment", scroll: o["scroll"], slide };
  }
  return null;
}

export function serializeMetadata(meta: PageMetadata): string {
  return JSON.stringify(meta);
}

export function parseMetadata(raw: string): PageMetadata | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj["id"] !== "string" ||
      typeof obj["size"] !== "number" ||
      typeof obj["tokenHash"] !== "string" ||
      typeof obj["readCount"] !== "number" ||
      typeof obj["permanent"] !== "boolean" ||
      typeof obj["createdAt"] !== "string"
    ) {
      return null;
    }
    return {
      id: obj["id"],
      title: typeof obj["title"] === "string" ? obj["title"] : null,
      size: obj["size"],
      tokenHash: obj["tokenHash"],
      pin: typeof obj["pin"] === "string" ? obj["pin"] : null,
      reads: typeof obj["reads"] === "number" ? obj["reads"] : null,
      readCount: obj["readCount"],
      permanent: obj["permanent"],
      createdAt: obj["createdAt"],
      expiresAt: typeof obj["expiresAt"] === "string" ? obj["expiresAt"] : null,
      ownerId: typeof obj["ownerId"] === "number" ? obj["ownerId"] : null,
      project: typeof obj["project"] === "string" ? obj["project"] : null,
      access: obj["access"] === "people" ? "people" : null,
      allowPdf: obj["allowPdf"] === true,
      allowEmbed: obj["allowEmbed"] !== false,
      allowComments: obj["allowComments"] === true,
      installable: obj["installable"] === true,
      thumb: parseThumb(obj["thumb"]),
      ...(typeof obj["createdBy"] === "number" ? { createdBy: obj["createdBy"] } : {}),
      closing: parseClosing(obj["closing"]),
    };
  } catch {
    return null;
  }
}

// --- Closing tools ---------------------------------------------------------------

/**
 * A page's closing tools (the worker's lib/closing.ts has the rules): an
 * "Accept" button with a typed signature, a book-a-call button, and "ask
 * for name and email before viewing". Stored as JSON on the D1 row and
 * copied into the KV record, so this parser is the one place that decides
 * what a stored value means. Anything it doesn't understand is off.
 */

export type ClosingAccept = {
  /** How many different people may accept (1 to CLOSING_SIGNERS_MAX). */
  signers: number;
  /** Show "Accepted by <name> on <date>" on the page once someone accepted. */
  show: boolean;
  /** The button's words. */
  label: string;
};

export type ClosingCta = {
  label: string;
  /** Always https:// (closingCtaUrl). */
  url: string;
};

export type ClosingLead = {
  /** Refuse webmail addresses (gmail.com, outlook.com, ...). */
  company: boolean;
};

export type ClosingSettings = {
  accept: ClosingAccept | null;
  cta: ClosingCta | null;
  lead: ClosingLead | null;
};

export const CLOSING_SIGNERS_MAX = 20;
export const CLOSING_LABEL_MAX = 40;
export const CLOSING_URL_MAX = 2000;
export const DEFAULT_ACCEPT_LABEL = "Accept proposal";

/** A label as stored: one line, no control characters, trimmed, 1 to CLOSING_LABEL_MAX characters. Null if none is left. */
export function closingLabel(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  if (s === "" || Array.from(s).length > CLOSING_LABEL_MAX) return null;
  return s;
}

/**
 * A book-a-call link as stored: an absolute https:// URL with a host and no
 * credentials, at most CLOSING_URL_MAX characters, in its normalised form.
 * Anything else (javascript:, data:, http:, relative, user:pass@) is null.
 */
export function closingCtaUrl(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const raw = v.trim();
  if (raw === "" || raw.length > CLOSING_URL_MAX || /[\u0000- \u007f-\u009f]/.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname === "" || u.username !== "" || u.password !== "") return null;
  if (!/^[a-z0-9.-]+$/i.test(u.hostname) || !u.hostname.includes(".")) return null;
  const out = u.toString();
  return out.length > CLOSING_URL_MAX ? null : out;
}

/** A stored value (KV record or D1 JSON text): the settings, or null when every tool is off or the value isn't one. */
export function parseClosing(value: unknown): ClosingSettings | null {
  let v: unknown = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  let accept: ClosingAccept | null = null;
  const a = o["accept"];
  if (typeof a === "object" && a !== null && !Array.isArray(a)) {
    const r = a as Record<string, unknown>;
    const signers = typeof r["signers"] === "number" && Number.isInteger(r["signers"]) && r["signers"] >= 1 && r["signers"] <= CLOSING_SIGNERS_MAX ? r["signers"] : 1;
    accept = { signers, show: r["show"] !== false, label: closingLabel(r["label"]) ?? DEFAULT_ACCEPT_LABEL };
  }
  let cta: ClosingCta | null = null;
  const c = o["cta"];
  if (typeof c === "object" && c !== null && !Array.isArray(c)) {
    const r = c as Record<string, unknown>;
    const label = closingLabel(r["label"]);
    const url = closingCtaUrl(r["url"]);
    if (label !== null && url !== null) cta = { label, url };
  }
  let lead: ClosingLead | null = null;
  const l = o["lead"];
  if (typeof l === "object" && l !== null && !Array.isArray(l)) {
    lead = { company: (l as Record<string, unknown>)["company"] === true };
  }
  if (accept === null && cta === null && lead === null) return null;
  return { accept, cta, lead };
}
