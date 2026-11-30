import {
  Action,
  ActionPanel,
  Alert,
  Color,
  confirmAlert,
  getSelectedFinderItems,
  Icon,
  Keyboard,
  List,
  showToast,
  Toast,
} from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import { expiryLabel, pageInfo, remove, update, type PageInfo } from "./lib/aired";
import { readSelection } from "./lib/content";
import { forgetLink, loadLinks, prefs, touchLink, type SavedLink } from "./lib/links";

type Row = SavedLink & { info: PageInfo | null; gone: boolean };

async function loadRows(): Promise<Row[]> {
  const links = await loadLinks();
  return Promise.all(
    links.map(async (l) => {
      try {
        const info = await pageInfo(l.id, fetch);
        return { ...l, info, gone: info === null };
      } catch {
        return { ...l, info: null, gone: false };
      }
    }),
  );
}

export default function Command() {
  const { data, isLoading, revalidate } = useCachedPromise(loadRows, [], { keepPreviousData: true });
  const rows = data ?? [];
  const live = rows.filter((r) => !r.gone);
  const gone = rows.filter((r) => r.gone);

  async function updateFrom(row: Row, path: string | undefined) {
    const toast = await showToast({ style: Toast.Style.Animated, title: "Updating…" });
    try {
      let target = path;
      if (target === undefined) {
        const sel = await getSelectedFinderItems().catch(() => []);
        target = sel[0]?.path;
      }
      if (target === undefined) throw new Error("Select the new version of the file in Finder first.");
      const file = readSelection(target);
      await update(row.id, file.content, { updateToken: row.updateToken, apiKey: prefs().apiKey }, fetch);
      await touchLink(row.id, { updatedAt: new Date().toISOString(), sourcePath: target });
      toast.style = Toast.Style.Success;
      toast.title = "Updated · same link";
      toast.message = file.missing.length > 0 ? `${file.missing.length} file(s) missing from the page` : row.url;
      revalidate();
    } catch (err) {
      toast.style = Toast.Style.Failure;
      toast.title = "Couldn't update";
      toast.message = err instanceof Error ? err.message : String(err);
    }
  }

  async function del(row: Row) {
    const ok = await confirmAlert({
      title: "Delete this link?",
      message: `${row.url} will stop working for everyone. This can't be undone.`,
      primaryAction: { title: "Delete", style: Alert.ActionStyle.Destructive },
    });
    if (!ok) return;
    try {
      await remove(row.id, { updateToken: row.updateToken, apiKey: prefs().apiKey }, fetch);
      await forgetLink(row.id);
      await showToast({ style: Toast.Style.Success, title: "Deleted" });
      revalidate();
    } catch (err) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Couldn't delete",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function item(row: Row) {
    const views = row.info?.readCount ?? 0;
    const accessories: List.Item.Accessory[] = row.gone
      ? [{ tag: { value: "expired or deleted", color: Color.SecondaryText } }]
      : [
          { text: `${views} view${views === 1 ? "" : "s"}`, icon: Icon.Eye },
          { text: expiryLabel(row.info?.expiresAt ?? row.expiresAt) },
        ];
    return (
      <List.Item
        key={row.id}
        title={row.info?.title ?? row.title}
        subtitle={row.url.replace(/^https?:\/\//, "")}
        icon={row.gone ? Icon.XMarkCircle : Icon.Link}
        accessories={accessories}
        actions={
          <ActionPanel>
            {!row.gone && <Action.CopyToClipboard title="Copy Link" content={row.url} />}
            {!row.gone && <Action.OpenInBrowser url={row.url} />}
            {!row.gone && row.sourcePath && (
              <Action
                title="Update from Original File"
                icon={Icon.ArrowClockwise}
                shortcut={{ modifiers: ["cmd"], key: "u" }}
                onAction={() => updateFrom(row, row.sourcePath)}
              />
            )}
            {!row.gone && (
              <Action
                title="Update from Selected Finder File"
                icon={Icon.Finder}
                shortcut={{ modifiers: ["cmd", "shift"], key: "u" }}
                onAction={() => updateFrom(row, undefined)}
              />
            )}
            {!row.gone && row.claimUrl && (
              <Action.OpenInBrowser title="Add to My Account" icon={Icon.Person} url={row.claimUrl} />
            )}
            <Action
              title="Refresh Views"
              icon={Icon.RotateClockwise}
              shortcut={Keyboard.Shortcut.Common.Refresh}
              onAction={revalidate}
            />
            {!row.gone && (
              <Action
                title="Delete Link"
                icon={Icon.Trash}
                style={Action.Style.Destructive}
                shortcut={{ modifiers: ["ctrl"], key: "x" }}
                onAction={() => del(row)}
              />
            )}
            <Action
              title="Remove from This List"
              icon={Icon.MinusCircle}
              onAction={async () => {
                await forgetLink(row.id);
                revalidate();
              }}
            />
          </ActionPanel>
        }
      />
    );
  }

  return (
    <List isLoading={isLoading} searchBarPlaceholder="Search your aired links">
      <List.EmptyView
        icon={Icon.Link}
        title="No links yet"
        description="Run Publish Selected File or Publish Clipboard HTML, and your links show up here with their views."
      />
      <List.Section title="Live" subtitle={String(live.length)}>
        {live.map(item)}
      </List.Section>
      {gone.length > 0 && <List.Section title="Expired or deleted">{gone.map(item)}</List.Section>}
    </List>
  );
}
