/**
 * Who owns a design system and everything stored with it: an account
 * (owner_id) or a team workspace (workspace_id, the workspace's numeric id
 * as text). Every table that holds a system's things (brand_kits, its files,
 * components, versions) has both columns, exactly one set, and every scoped
 * query goes through ownerCol/ownerVal so a team's rows and a person's
 * never mix. No runtime imports: every design system module can use it.
 */

export type KitOwner = { kind: "user"; id: number } | { kind: "workspace"; id: number };

/** The column that holds this owner, and the value it holds (workspace ids are stored as text). */
export const ownerCol = (o: KitOwner): "owner_id" | "workspace_id" => (o.kind === "user" ? "owner_id" : "workspace_id");
export const ownerVal = (o: KitOwner): number | string => (o.kind === "user" ? o.id : String(o.id));
/** The (owner_id, workspace_id) pair a new row stores. */
export const ownerPair = (o: KitOwner): [number | null, string | null] => (o.kind === "user" ? [o.id, null] : [null, String(o.id)]);
/** The owner a stored row belongs to. */
export function ownerOfRow(r: { owner_id: number | null; workspace_id: string | null }): KitOwner {
  if (r.owner_id !== null) return { kind: "user", id: r.owner_id };
  return { kind: "workspace", id: Number(r.workspace_id) };
}
export const sameOwner = (a: KitOwner, b: KitOwner): boolean => a.kind === b.kind && a.id === b.id;
/** The id getEntitlements reads this owner's plan by: an account's id, or minus a workspace's. */
export const planIdOf = (o: KitOwner): number => (o.kind === "user" ? o.id : -o.id);
/** A short tag for R2 custom metadata. */
export const ownerTag = (o: KitOwner): string => (o.kind === "user" ? String(o.id) : `ws_${o.id}`);
