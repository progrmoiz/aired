import { test } from "node:test";
import assert from "node:assert/strict";

const {
  can, canInvite, canChangeMember, effectiveLevel, levelCap, levelFor, atLeast, shareAllowed, teamMonthlyCents, seatLimit, isEditorRole,
} = await import("../src/lib/workspace-roles.ts");
type Role = import("../src/lib/workspace-roles.ts").Role;
type MemberRole = import("../src/lib/workspace-roles.ts").MemberRole;
type Permission = import("../src/lib/workspace-roles.ts").Permission;
type Grant = import("../src/lib/workspace-roles.ts").Grant;

const ROLES: Role[] = ["owner", "admin", "member", "viewer", "guest"];

// The master plan's "Workspace roles" table, written out permission by permission.
const TABLE: Record<Permission, Role[]> = {
  "workspace.billing": ["owner"],
  "workspace.delete": ["owner"],
  "workspace.settings": ["owner", "admin"],
  "members.list": ["owner", "admin", "member", "viewer"],
  "members.invite": ["owner", "admin", "member"],
  "members.manage": ["owner", "admin"],
  "groups.manage": ["owner", "admin"],
  "audit.read": ["owner", "admin"],
  "tokens.manage_all": ["owner", "admin"],
  "pages.create": ["owner", "admin", "member"],
  "pages.manage_all": ["owner", "admin"],
  "pages.view_workspace": ["owner", "admin", "member", "viewer"],
  "domains.manage": ["owner"],
  "sso.manage": ["owner"],
};

test("every role × permission matches the decided table", () => {
  for (const [perm, allowed] of Object.entries(TABLE) as Array<[Permission, Role[]]>) {
    for (const role of ROLES) assert.equal(can(role, perm), allowed.includes(role), `${role} ${perm}`);
    assert.equal(can(null, perm), false, `nobody ${perm}`);
  }
  // Guests can't see the member list; viewers and guests are free seats.
  assert.equal(can("guest", "members.list"), false);
  assert.deepEqual(ROLES.filter(isEditorRole), ["owner", "admin", "member"]);
});

test("invites: nobody invites above their own role, Owners only by promotion, Viewers never", () => {
  const expect: Record<Role, MemberRole[]> = {
    owner: ["admin", "member", "viewer"],
    admin: ["admin", "member", "viewer"],
    member: ["member", "viewer"],
    viewer: [],
    guest: [],
  };
  for (const actor of ROLES) {
    for (const role of ["owner", "admin", "member", "viewer"] as MemberRole[]) {
      assert.equal(canInvite(actor, role), expect[actor].includes(role), `${actor} invites ${role}`);
    }
  }
  assert.equal(canInvite(null, "viewer"), false);
});

test("member changes: the guardrails, for every actor and target role", () => {
  const roles: MemberRole[] = ["owner", "admin", "member", "viewer"];
  const change = (actorRole: Role, targetRole: MemberRole, to: MemberRole | "remove", opts: { self?: boolean; primary?: boolean } = {}) =>
    canChangeMember({
      actorId: 1,
      actorRole,
      targetId: opts.self ? 1 : 2,
      targetRole,
      primaryOwnerId: opts.primary ? (opts.self ? 1 : 2) : 99,
      change: to === "remove" ? { kind: "remove" } : { kind: "role", to },
    }).ok;
  for (const target of roles) {
    for (const to of [...roles, "remove" as const]) {
      // Owners can change anyone but the primary owner.
      assert.equal(change("owner", target, to), true, `owner: ${target} → ${to}`);
      assert.equal(change("owner", target, to, { primary: true }), false, `owner: primary ${target} → ${to}`);
      // Admins: never Owners, and never to Owner.
      assert.equal(change("admin", target, to), target !== "owner" && to !== "owner", `admin: ${target} → ${to}`);
      // Members, Viewers and guests can't change members at all.
      for (const actor of ["member", "viewer", "guest"] as Role[]) assert.equal(change(actor, target, to), false, `${actor}: ${target} → ${to}`);
      // Nobody changes their own role here (another Owner or Admin must).
      assert.equal(change("owner", target, to, { self: true }), false, `self ${target} → ${to}`);
    }
  }
});

const TEAM_PAGE = { ownerId: -7, workspaceId: 7, createdBy: 10 };
const level = (role: MemberRole | null, grants: Grant[] = [], o: { userId?: number; email?: string | null; groups?: number[]; page?: typeof TEAM_PAGE } = {}) =>
  effectiveLevel({ page: o.page ?? TEAM_PAGE, userId: o.userId ?? 20, email: o.email ?? null, role, groupIds: o.groups ?? [], grants, now: 1000 });

test("team page levels: Owners and Admins always Full; the publisher Full while an editor", () => {
  assert.equal(level("owner"), "full");
  assert.equal(level("admin"), "full");
  assert.equal(level("member"), null, "a Member sees nothing that isn't shared with them");
  assert.equal(level("viewer"), null);
  assert.equal(level(null), null, "a stranger sees nothing");
  assert.equal(level("member", [], { userId: 10 }), "full", "the publisher");
  assert.equal(level("viewer", [], { userId: 10 }), "comment", "a publisher demoted to Viewer is capped");
  assert.equal(level(null, [], { userId: 10 }), null, "a publisher who left has nothing");
});

test("team page levels: shares to the workspace, groups and people, capped by role", () => {
  const ws: Grant = { type: "workspace", grantee: "7", level: "edit", expiresAt: null };
  const grp: Grant = { type: "group", grantee: "3", level: "full", expiresAt: null };
  const usr: Grant = { type: "user", grantee: "20", level: "comment", expiresAt: null };
  const otherWs: Grant = { type: "workspace", grantee: "8", level: "full", expiresAt: null };
  assert.equal(level("member", [ws]), "edit");
  assert.equal(level("viewer", [ws]), "comment", "viewers are capped at Can comment");
  assert.equal(level(null, [ws]), null, "the workspace share doesn't reach non-members");
  assert.equal(level("member", [otherWs]), null, "another workspace's share counts for nothing");
  assert.equal(level("member", [grp]), null, "not in the group");
  assert.equal(level("member", [grp], { groups: [3] }), "full");
  assert.equal(level("viewer", [grp], { groups: [3] }), "comment");
  assert.equal(level("member", [usr]), "comment");
  assert.equal(level("member", [usr, ws]), "edit", "the best share wins");
  assert.equal(level(null, [usr]), "comment", "a share by name to a non-member makes a guest");
  assert.equal(level(null, [{ ...usr, level: "full" }]), "comment", "guests are capped at Can comment");
  assert.equal(level("member", [{ ...ws, expiresAt: 999 }]), null, "an expired share counts for nothing");
});

test("guests by email, and personal pages", () => {
  const g: Grant = { type: "email", grantee: "dana@client.com", level: "view", expiresAt: 2000 };
  assert.equal(level(null, [g], { email: "Dana@Client.com" }), "view");
  assert.equal(level(null, [g], { email: "eve@client.com" }), null);
  assert.equal(level(null, [{ ...g, expiresAt: 500 }], { email: "dana@client.com" }), null, "expired");
  const personal = { ownerId: 5, workspaceId: null, createdBy: null };
  assert.equal(effectiveLevel({ page: personal, userId: 5, email: null, role: null, groupIds: [], grants: [], now: 1 }), "full");
  assert.equal(effectiveLevel({ page: personal, userId: 6, email: null, role: null, groupIds: [], grants: [], now: 1 }), null);
  assert.equal(effectiveLevel({ page: personal, userId: 6, email: null, role: null, groupIds: [], grants: [{ type: "user", grantee: "6", level: "full", expiresAt: null }], now: 1 }), "comment");
  // Anonymous pages are for their update token only.
  assert.equal(effectiveLevel({ page: { ownerId: null, workspaceId: null, createdBy: null }, userId: 5, email: null, role: null, groupIds: [], grants: [], now: 1 }), null);
});

test("page actions need the decided levels", () => {
  const table: Record<string, string[]> = {
    view: ["open"],
    comment: ["open", "comment"],
    edit: ["open", "comment", "edit", "rename"],
    full: ["open", "comment", "edit", "rename", "share", "link_settings", "delete", "move", "transfer"],
  };
  const actions = ["open", "comment", "edit", "rename", "share", "link_settings", "delete", "move", "transfer"] as const;
  for (const [lvl, allowed] of Object.entries(table)) {
    for (const a of actions) assert.equal(atLeast(lvl as never, levelFor(a)), allowed.includes(a), `${lvl} ${a}`);
  }
  for (const a of actions) assert.equal(atLeast(null, levelFor(a)), false);
  assert.deepEqual(ROLES.map(levelCap), ["full", "full", "full", "comment", "comment"]);
});

test("sharing: Full access to share, and never above the grantee's cap", () => {
  assert.equal(shareAllowed("full", "edit", "full").ok, true);
  assert.equal(shareAllowed("edit", "view", "full").ok, false);
  assert.equal(shareAllowed(null, "view", "full").ok, false);
  assert.equal(shareAllowed("full", "edit", "comment").ok, false);
  assert.equal(shareAllowed("full", "comment", "comment").ok, true);
});

test("Team price: $49/$39 flat for 5 editors, +$10/$8 each after", () => {
  assert.equal(teamMonthlyCents(1, "month"), 4900);
  assert.equal(teamMonthlyCents(5, "month"), 4900);
  assert.equal(teamMonthlyCents(6, "month"), 5900);
  assert.equal(teamMonthlyCents(5, "year"), 3900);
  assert.equal(teamMonthlyCents(8, "year"), 3900 + 3 * 800);
  assert.equal(seatLimit(0), 5);
  assert.equal(seatLimit(3), 8);
  assert.equal(seatLimit(-2), 5);
});
