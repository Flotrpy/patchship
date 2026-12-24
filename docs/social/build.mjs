// Builds docs/social/launch.html from the texts in docs/social/posts.
//
//   node docs/social/build.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name) =>
  readFileSync(join(here, "posts", name), "utf8")
    .replaceAll("\r\n", "\n")
    .trim();
/** Splits a file at its `## Name` headings. */
const sections = (name) =>
  Object.fromEntries(
    read(name)
      .split(/^## /m)
      .slice(1)
      .map((part) => {
        const [title, ...rest] = part.split("\n");
        return [title.trim(), rest.join("\n").trim()];
      }),
  );

const dev = read("dev.md");
const [, head, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(dev);
const field = (name) => new RegExp(`^${name}: "?(.*?)"?$`, "m").exec(head)[1];
const thread = Object.entries(sections("x.md"));
const news = sections("hacker-news.md");
const reddit = sections("reddit.md");
const images = JSON.parse(read("images.json"));

const toHtml = (text) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const block = (label, text, limit) => `
<section class="block" data-limit="${limit ?? ""}">
  <header><h3>${toHtml(label)}</h3><span class="count"></span><button type="button">Copy</button></header>
  <pre>${toHtml(text)}</pre>
</section>`;

const tabs = [
  [
    "DEV Community",
    "dev",
    `
    <ol><li>Open <a href="https://dev.to/new">dev.to/new</a>.</li><li>In the basic editor, paste "Everything with front matter". That is all you need.</li>
    <li>Or paste title, tags and body one by one.</li><li>Look at the preview, then change <code>published</code> to <code>true</code>.</li></ol>
    ${block("Title", field("title"))}${block("Tags", field("tags"))}${block("Body (Markdown)", body.trim())}${block("Everything with front matter", dev)}`,
  ],
  [
    "X thread",
    "x",
    thread
      .map(([title, text], i) => {
        const [, image] = /^\[image: (.+)\]\n/.exec(text) ?? [];
        return `${block(`${i + 1}/${thread.length} ${title}`, text.replace(/^\[image: .+\]\n/, ""), 280)}${image ? `<p class="note">Attach: ${toHtml(image)}</p>` : ""}`;
      })
      .join(""),
  ],
  ["Bluesky", "bluesky", block("Post", read("bluesky.md"), 300)],
  ["LinkedIn", "linkedin", block("Post", read("linkedin.md"), 3000)],
  [
    "Hacker News",
    "hacker-news",
    `<p class="note">Post the comment right after you submit.</p>${block("Title", news.Title, 80)}${block("URL", news.URL)}${block("First comment", news["First comment"])}`,
  ],
  [
    "Reddit",
    "reddit",
    `<p class="note">Check the subreddit's rules on self-promotion first. Many want you to take part before you post your own project.</p>${block(`Title for ${reddit.Subreddit}`, reddit.Title, 300)}${block("Body", reddit.Body)}`,
  ],
  [
    "Images and alt text",
    "images",
    `<table><thead><tr><th>File</th><th>Alt text</th><th></th></tr></thead><tbody>${images.map(({ file, alt }) => `<tr><td><code>${toHtml(file)}</code></td><td>${toHtml(alt)}</td><td><button type="button" data-copy="${toHtml(alt)}">Copy alt</button> <button type="button" data-copy="{{IMG}}/${toHtml(file)}">Copy URL</button></td></tr>`).join("")}</tbody></table>`,
  ],
];

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PatchShip launch posts</title>
<style>
:root { color-scheme: light dark; --back: #fff; --text: #1a1a1a; --soft: #5c5c5c; --line: #dcdcdc; --block: #f5f5f5; --good: #1a7f37; --bad: #c5221f }
@media (prefers-color-scheme: dark) { :root { --back: #121212; --text: #ececec; --soft: #a8a8a8; --line: #333; --block: #1c1c1c; --good: #4ac26b; --bad: #ff7b72 } }
* { box-sizing: border-box }
body { margin: 0 auto; max-width: 860px; padding: 32px 20px 80px; background: var(--back); color: var(--text); font: 16px/1.55 Inter, system-ui, sans-serif }
h1 { margin: 0; font-size: 26px } h3 { margin: 0; font-size: 14px }
a { color: inherit } .soft, .note { color: var(--soft) } .note { font-size: 14px }
label { display: block; margin-top: 24px; font-size: 14px }
input { width: 100%; margin: 6px 0 4px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 4px; background: var(--back); color: var(--text); font: inherit; font-size: 14px }
.tabs { display: flex; flex-wrap: wrap; gap: 4px 20px; margin: 28px 0 20px; border-bottom: 1px solid var(--line) }
.tabs button { padding: 8px 0; border: 0; border-bottom: 2px solid transparent; background: none; color: var(--soft); font: inherit; font-size: 14px; cursor: pointer }
.tabs button[aria-selected="true"] { border-color: var(--text); color: var(--text) }
.block { margin: 16px 0; border: 1px solid var(--line); border-radius: 4px; background: var(--block) }
.block header { display: flex; align-items: center; gap: 12px; padding: 8px 12px; border-bottom: 1px solid var(--line) }
.block h3 { flex: 1 } .count { color: var(--soft); font-size: 13px; font-variant-numeric: tabular-nums } .count.over { color: var(--bad); font-weight: 600 }
.block pre { margin: 0; max-height: 460px; overflow: auto; padding: 12px; font: 14px/1.55 Inter, system-ui, sans-serif; white-space: pre-wrap; overflow-wrap: anywhere }
main button, td button { padding: 4px 12px; border: 1px solid var(--line); border-radius: 4px; background: var(--back); color: var(--text); font: inherit; font-size: 13px; cursor: pointer; white-space: nowrap }
button.done { border-color: var(--good); color: var(--good) } button:focus-visible, input:focus-visible { outline: 2px solid var(--text); outline-offset: 2px }
table { width: 100%; border-collapse: collapse; font-size: 14px } th, td { padding: 8px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top }
</style>
</head>
<body>
<h1>PatchShip launch posts</h1>
<p class="soft">Copy and paste. Every number comes from a real run that is saved in the repository.</p>
<label for="base">Image base URL</label>
<input id="base" value="https://raw.githubusercontent.com/Flotrpy/patchship/main/assets" spellcheck="false">
<p class="note">Images work once the repository is public. Or leave this and drag the images into the editor.</p>
<div class="tabs" role="tablist">${tabs.map(([name, id]) => `<button type="button" role="tab" id="tab-${id}" aria-controls="${id}" data-tab="${id}">${name}</button>`).join("")}</div>
<main>${tabs.map(([, id, content]) => `<div role="tabpanel" id="${id}" aria-labelledby="tab-${id}" hidden>${content}</div>`).join("")}</main>
<script>
const base = document.getElementById("base");
const fill = (text) => text.replaceAll("{{IMG}}", base.value.replace(/\\/+$/, ""));
const copy = async (button, text) => {
  await navigator.clipboard.writeText(fill(text));
  const label = button.textContent;
  button.textContent = "Copied";
  button.classList.add("done");
  setTimeout(() => { button.textContent = label; button.classList.remove("done"); }, 1500);
};
for (const block of document.querySelectorAll(".block")) {
  const text = block.querySelector("pre").textContent;
  const count = block.querySelector(".count");
  const limit = Number(block.dataset.limit);
  const update = () => {
    const length = [...fill(text)].length;
    count.textContent = limit ? length + " / " + limit : length + " characters";
    count.classList.toggle("over", limit > 0 && length > limit);
  };
  update();
  base.addEventListener("input", update);
  const button = block.querySelector("button");
  button.addEventListener("click", () => copy(button, text));
}
for (const button of document.querySelectorAll("[data-copy]")) button.addEventListener("click", () => copy(button, button.dataset.copy));
const tabs = [...document.querySelectorAll("[data-tab]")];
const select = () => {
  const wanted = location.hash.slice(1);
  const id = tabs.some((tab) => tab.dataset.tab === wanted) ? wanted : tabs[0].dataset.tab;
  for (const tab of tabs) {
    const on = tab.dataset.tab === id;
    tab.setAttribute("aria-selected", on);
    document.getElementById(tab.dataset.tab).hidden = !on;
  }
};
for (const tab of tabs) tab.addEventListener("click", () => { history.replaceState(null, "", "#" + tab.dataset.tab); select(); });
addEventListener("hashchange", select);
select();
</script>
</body>
</html>
`;
writeFileSync(join(here, "launch.html"), html);
console.log("docs/social/launch.html");
