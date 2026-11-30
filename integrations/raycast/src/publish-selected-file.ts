import { Clipboard, getSelectedFinderItems, showHUD, showToast, Toast } from "@raycast/api";
import { publish } from "./lib/aired";
import { readSelection } from "./lib/content";
import { prefs, rememberPublish } from "./lib/links";

export default async function Command() {
  let paths: string[];
  try {
    paths = (await getSelectedFinderItems()).map((i) => i.path);
  } catch {
    await showToast({
      style: Toast.Style.Failure,
      title: "Select a file in Finder first",
      message: "Finder needs to be the front window, with an HTML file or a folder selected.",
    });
    return;
  }
  if (paths.length === 0) {
    await showToast({ style: Toast.Style.Failure, title: "Nothing selected in Finder" });
    return;
  }
  if (paths.length > 1) {
    await showToast({
      style: Toast.Style.Failure,
      title: "Select one file or folder",
      message: "aired publishes one page at a time.",
    });
    return;
  }

  const toast = await showToast({ style: Toast.Style.Animated, title: "Publishing…" });
  try {
    const file = readSelection(paths[0]);
    const { expiry, apiKey } = prefs();
    const result = await publish(file.content, { expiry, apiKey, title: file.title }, fetch);
    await rememberPublish(result, file.title, file.path);
    await Clipboard.copy(result.url);
    if (file.missing.length > 0) {
      toast.style = Toast.Style.Success;
      toast.title = "Link copied, but some files are missing";
      toast.message = `${file.missing.slice(0, 3).join(", ")}${file.missing.length > 3 ? "…" : ""} won't show. For a whole site, use npx aired ./folder.`;
      return;
    }
    await toast.hide();
    await showHUD(`Link copied · ${result.url.replace(/^https?:\/\//, "")}`);
  } catch (err) {
    toast.style = Toast.Style.Failure;
    toast.title = "Couldn't publish";
    toast.message = err instanceof Error ? err.message : String(err);
  }
}
