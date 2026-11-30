import { Clipboard, showHUD, showToast, Toast } from "@raycast/api";
import { contentFor, publish } from "./lib/aired";
import { prefs, rememberPublish } from "./lib/links";

export default async function Command() {
  const text = (await Clipboard.readText())?.trim() ?? "";
  if (text === "") {
    await showToast({
      style: Toast.Style.Failure,
      title: "Your clipboard is empty",
      message: "Copy the HTML first, for example with Copy code in Claude or ChatGPT.",
    });
    return;
  }
  if (text.length < 20 || !/[<#*\-|>]/.test(text)) {
    await showToast({ style: Toast.Style.Failure, title: "That doesn't look like HTML or Markdown" });
    return;
  }

  const toast = await showToast({ style: Toast.Style.Animated, title: "Publishing…" });
  try {
    const content = contentFor(text);
    const title =
      /<title[^>]*>([^<]{1,200})<\/title>/i.exec(text)?.[1]?.trim() ||
      /^#\s+(.{1,200})$/m.exec(text)?.[1]?.trim() ||
      "From clipboard";
    const { expiry, apiKey } = prefs();
    const result = await publish(content, { expiry, apiKey, title }, fetch);
    await rememberPublish(result, title);
    await Clipboard.copy(result.url);
    await toast.hide();
    await showHUD(`Link copied · ${result.url.replace(/^https?:\/\//, "")}`);
  } catch (err) {
    toast.style = Toast.Style.Failure;
    toast.title = "Couldn't publish";
    toast.message = err instanceof Error ? err.message : String(err);
  }
}
