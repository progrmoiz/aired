import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { contentFor, type Content } from "./aired";
import { entryFor, packHtml } from "./pack";

export type FileContent = { content: Content; title: string; missing: string[]; path: string };

/** What to publish for a file or folder picked in Finder. Throws a plain-language error. */
export function readSelection(path: string): FileContent {
  const entry = entryFor(path);
  if (entry === null)
    throw new Error(`${basename(path)} has no index.html. Select an HTML file, or a folder with index.html in it.`);
  const name = basename(entry);
  if (/\.(md|markdown)$/i.test(name)) {
    return { content: { markdown: readFileSync(entry, "utf8") }, title: titleFrom(name), missing: [], path };
  }
  if (!/\.html?$/i.test(name)) throw new Error(`${name} isn't an HTML or Markdown file.`);
  const packed = packHtml(entry);
  const title =
    /<title[^>]*>([^<]{1,200})<\/title>/i.exec(packed.html)?.[1]?.trim() ||
    titleFrom(entry === path ? name : basename(path));
  return { content: contentFor(packed.html, name), title, missing: packed.missing, path };
}

export function titleFrom(fileName: string): string {
  return (
    fileName
      .replace(/\.(html?|md|markdown)$/i, "")
      .replace(/[-_]+/g, " ")
      .trim() || "Untitled"
  );
}
