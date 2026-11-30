import { LocalStorage, getPreferenceValues } from "@raycast/api";
import type { Expiry, PublishResult } from "./aired";

/** A link published from this Mac. The update token stays in Raycast's encrypted local storage. */
export type SavedLink = {
  id: string;
  url: string;
  title: string;
  updateToken?: string;
  claimUrl?: string;
  expiresAt: string | null;
  createdAt: string;
  updatedAt?: string;
  /** The file or folder it came from, for "Update from file". */
  sourcePath?: string;
};

export type Prefs = { expiry?: Expiry; apiKey?: string };

export function prefs(): { expiry: Expiry; apiKey?: string } {
  const p = getPreferenceValues<Prefs>();
  const apiKey = (p.apiKey ?? "").trim() || undefined;
  // "Never" needs an account; without a key, fall back to 30 days.
  const expiry: Expiry = p.expiry === "permanent" && apiKey === undefined ? "2592000" : (p.expiry ?? "604800");
  return { expiry, apiKey };
}

const KEY = "links";

export async function loadLinks(): Promise<SavedLink[]> {
  const raw = await LocalStorage.getItem<string>(KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as SavedLink[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function saveLinks(list: SavedLink[]): Promise<void> {
  await LocalStorage.setItem(KEY, JSON.stringify(list.slice(0, 200)));
}

export async function rememberPublish(r: PublishResult, title: string, sourcePath?: string): Promise<void> {
  const list = await loadLinks();
  const now = new Date().toISOString();
  list.unshift({
    id: r.id,
    url: r.url,
    title,
    updateToken: r.update_token,
    claimUrl: r.claim_url,
    expiresAt: r.expiresAt ?? null,
    createdAt: now,
    sourcePath,
  });
  await saveLinks(list.filter((l, i, all) => all.findIndex((x) => x.id === l.id) === i));
}

export async function touchLink(id: string, patch: Partial<SavedLink>): Promise<void> {
  const list = await loadLinks();
  await saveLinks(list.map((l) => (l.id === id ? { ...l, ...patch } : l)));
}

export async function forgetLink(id: string): Promise<void> {
  await saveLinks((await loadLinks()).filter((l) => l.id !== id));
}
