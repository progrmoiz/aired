// No imports, so the worker's tests load it directly.

/**
 * Visitor text made safe for a terminal: control characters (ESC and
 * friends, C1 included) removed, so a comment can't move the cursor, recolour
 * the screen or rewrite the title; direction-flipping and zero-width
 * characters too, so it can't reorder or hide what's shown. Newlines go
 * when `keepLines` is false.
 */
export const clean = (s: string, keepLines = false): string =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(keepLines ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g : /[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
