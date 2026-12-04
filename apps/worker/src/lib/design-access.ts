import type { Context } from "hono";
import type { AppBindings } from "../types.js";
import { actingWorkspace, keyWorkspaceOf, ssoBlocks } from "./workspace-access.ts";
import { activeRole, type Workspace } from "./workspace-store.ts";
import { teamPlanEnabled } from "./entitlements.ts";
import type { MemberRole } from "./workspace-roles.ts";
import type { DesignSystem, KitOwner } from "./brand-store.ts";
import { invitedRole, levelFor, type SystemLevel } from "./design-people.ts";

/**
 * Whose design systems a request works with, and what the caller may do to
 * one (lib/design-people.ts has the rules). Team workspaces own systems the
 * way they own pages (lib/workspace-access.ts): a team API key acts in its
 * team; a session names a team with X-Aired-Workspace (the dashboard's
 * switcher, `aired workspace use`, the MCP tools' `workspace` argument).
 */

type C = Context<AppBindings>;

export type DesignActor = {
  /** Where new systems go and whose list and default a request sees. */
  owner: KitOwner;
  userId: number;
  /** The caller's level on that owner's systems: admin for their own; their role's for a team's. */
  level: SystemLevel;
  workspace: Workspace | null;
  role: MemberRole | null;
};

/** The acting owner: the signed-in person, or the team the request acts in. Null when signed out. */
export async function designActor(c: C): Promise<DesignActor | Response | null> {
  const user = c.get("user");
  if (user === null || user === undefined) return null;
  const acting = await actingWorkspace(c);
  if (acting instanceof Response) return acting;
  if (acting.kind === "personal") return { owner: { kind: "user", id: user.id }, userId: user.id, level: "admin", workspace: null, role: null };
  const role = acting.role;
  const level: SystemLevel = role === "owner" || role === "admin" ? "admin" : role === "member" ? "edit" : "view";
  return { owner: { kind: "workspace", id: acting.workspace.id }, userId: user.id, level, workspace: acting.workspace, role };
}

/** The owner a publish with `brand` should read systems from: the acting team's, else the person's. */
export async function publishKitOwner(c: C, userId: number): Promise<KitOwner> {
  try {
    const acting = await actingWorkspace(c);
    if (!(acting instanceof Response) && acting.kind === "team") return { kind: "workspace", id: acting.workspace.id };
  } catch {
    // A workspace lookup that fails publishes with the person's own systems, as before teams.
  }
  return { kind: "user", id: userId };
}

/**
 * The signed-in caller's level on a system, from live data on every call: a
 * team's membership (and its "require SSO" rule) and the invite list. Null
 * when signed out or with no access. Throws on a D1 error: callers fail closed.
 */
export async function systemLevel(c: C, system: DesignSystem): Promise<SystemLevel | null> {
  const user = c.get("user");
  if (user === null || user === undefined) return null;
  const keyWorkspace = keyWorkspaceOf(c);
  let teamRole: MemberRole | null = null;
  if (system.owner.kind === "workspace" && teamPlanEnabled(c.env)) {
    teamRole = await activeRole(c.env.DB, system.owner.id, user.id);
    if (teamRole !== null && keyWorkspace === undefined && (await ssoBlocks(c.env, system.owner.id, teamRole, c.get("ssoOrg") ?? null, user.id))) teamRole = null;
  }
  const invited = system.share === "people" || system.share === "link" ? await invitedRole(c.env.DB, system.id, user.email) : null;
  return levelFor({ system, userId: user.id, ...(keyWorkspace !== undefined ? { keyWorkspace } : {}), teamRole, invited });
}
