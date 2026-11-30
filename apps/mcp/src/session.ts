import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const DEFAULT_SESSION_ORIGIN = "https://aired.sh";

/**
 * Read the JWT from the aired CLI's session file (~/.config/aired/session.json),
 * so MCP publishes are attributed to the signed-in account instead of going up
 * anonymously (anonymous = 7-day expiry). Returns null if there's no usable
 * session — never throws; publishing falls back to anonymous.
 *
 * Only for the server the session was made on (its `apiOrigin`, saved by
 * `aired login`; sessions from before that are aired.sh's): a different
 * AIRED_API_URL never receives the session token.
 */
export function readCliSession(baseUrl = DEFAULT_SESSION_ORIGIN): string | null {
  try {
    const home = process.env["HOME"] ?? homedir();
    const raw = readFileSync(join(home, ".config", "aired", "session.json"), "utf-8");
    const parsed = JSON.parse(raw) as { session?: { jwt?: unknown; apiOrigin?: unknown } };
    const jwt = parsed.session?.jwt;
    if (typeof jwt !== "string") return null;
    const made = typeof parsed.session?.apiOrigin === "string" ? parsed.session.apiOrigin : DEFAULT_SESSION_ORIGIN;
    let target: string;
    try {
      target = new URL(baseUrl).origin;
    } catch {
      return null;
    }
    if (target !== made) return null;

    // Reject structurally invalid or expired tokens (mirrors the CLI's getSession).
    const segments = jwt.split(".");
    if (segments.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(segments[1]!, "base64url").toString("utf-8")) as {
      exp?: unknown;
    };
    if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) return null;

    return jwt;
  } catch {
    return null;
  }
}

/**
 * The workspace `aired workspace use` picked (~/.config/aired/workspace.json),
 * or AIRED_WORKSPACE. Null for personal. Never throws.
 */
export function readCliWorkspace(): string | null {
  const env = process.env["AIRED_WORKSPACE"]?.trim();
  if (env !== undefined && env !== "") return env;
  try {
    const home = process.env["HOME"] ?? homedir();
    const parsed = JSON.parse(readFileSync(join(home, ".config", "aired", "workspace.json"), "utf-8")) as { workspace?: { id?: unknown } };
    const id = parsed.workspace?.id;
    return typeof id === "string" && id !== "" && id !== "personal" ? id : null;
  } catch {
    return null;
  }
}
