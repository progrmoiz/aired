// No imports, so the worker's tests load it directly.

/**
 * Visitor text made safe for a terminal: control characters (ESC and
 * friends, C1 included) removed, so a comment can't move the cursor, recolour
 * the screen or rewrite the title. Newlines go when `keepLines` is false.
 */
// eslint-disable-next-line no-control-regex
export const clean = (s: string, keepLines = false): string => s.replace(keepLines ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g : /[\u0000-\u001f\u007f-\u009f]/g, '')
