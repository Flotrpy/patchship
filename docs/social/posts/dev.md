---
title: "I moved a button on my live site in under a second, and then the caches lied to me"
published: false
tags: react, nextjs, rust, webdev
cover_image: {{IMG}}/logo.gif
---

**PatchShip: Save-to-live for the React and Next.js site you already have. No full redeploy.**

It is built for React and Next.js. You save a file, press Ctrl+R on your live site, and see the change. API handlers in Rust and Go update the same way. It also covers the usual web files: JavaScript, TypeScript, HTML, CSS, JSON, Markdown, images and fonts. It is tested on Vercel and Cloudflare Workers.

Code, data and every result: https://github.com/Flotrpy/patchship

![A button moves on a live site after each save, with the output of patchship live below it]({{IMG}}/demo.gif)

## The idea

Small edits should not cost a full build or a deploy. On my test site, moving one button meant a full `vercel deploy --prod`, and that took 17.56 s in the middle case. On hosts where deploys use up credits, the same button also costs money.

I gave myself three rules: no budget at all, the site stays where it is, and no number that I did not measure.

## How it works

- A watcher written in Rust sees the save and works out what it reaches.
- Only that is built. New files go to the storage of your own host.
- A check makes sure that each changed page has all of its files.
- One write moves a pointer to the new version. The next reload shows it.

If the storage cannot be reached, visitors get your last normal deploy. Old files stay for at least seven days.

Next.js was the hard part. A build plugin puts a small boundary around each client component. A save compiles the changed components, and they use the React that is already on the page. The root layout picks the version once, so the server and the browser always render the same one. Pages stay static.

## First results

From pressing save until a reload of the real site shows the change, on free plans. The host is Vercel unless the row says otherwise:

| | PatchShip, median | PatchShip, p95 | Full deploy, median |
| --- | --- | --- | --- |
| Vite + React | 0.96 s | 1.23 s | 17.56 s |
| Vite + React on Cloudflare | 0.52 s | 0.60 s | 11.73 s |
| Next.js App Router | 0.61 s | 0.87 s | 14.29 s |
| Rust handler | 1.50 s | 1.63 s | not measured |
| Go handler | 1.91 s | 2.10 s | not measured |

That is 50 saves for each row and 10 deploys for each of the first three. My goals were 1 second for Vite and 2 seconds for the rest. All four met them in the middle case. At p95, Vite and Go were a little over.

I also asked whether Rust makes the tool faster at all, so I wrote the same scan in Node.js with the same parser. On 10,000 files, the first scan took 2.35 s in Rust and 6.84 s in Node.js. With a warm cache it was 1.21 s against 1.26 s. For one saved file it was 30 ms against 18 ms, so there Node.js was quicker. Rust helps once, at the start.

## What it found

**A deploy can break tabs that are already open.** If an open page loads a part of itself later, under its old file name, and the host has forgotten that file, the click does nothing. My test does this on purpose: open a tab, ship three versions, click. Without old files it fails. With them it works.

**Free storage has a sharp edge.** Vercel's free plan includes 10,000 uncached Blob reads a month, and going over can block the store for 30 days. A design that reads it on each visit would be gone after 10,000 page views.

## Where it went wrong

1. **The cache purge that was not instant.** My first design kept the live version in the CDN and cleared it after each save. Under load, 150 of 1,324 page loads still got the old page, up to about 2.5 seconds later. I had been ready to call it instant.
2. **The second cache was no better.** Vercel's Runtime Cache gave 146 old pages in 1,677 loads. In the end, my own browser gets a signed cookie and reads the storage directly: 0 of 1,024. Other visitors to Vite sites on Vercel are up to about two seconds behind, and the tool says so. On Cloudflare, everybody sees a save at once.
3. **The second save always failed.** Blob marks the tag of a compressed file as weak, and a conditional write refuses that form. My local tests used files too small to be compressed.
4. **The page that waited forever.** In Next.js, if the script with the new code was missing, the page never became usable. Now it gives up and shows the deployed version.
5. **The test that passed until I ran it twice.** Two builds of the same code shared an id, so the second one picked up the live version of the first.

## What I'd tell myself at the start

- Run the test twice in a row. The second run finds different bugs.
- Keep visitors on the site while you measure. A quiet site hides stale caches.
- Break something on purpose, to see that the test can fail.
- Read the free limits before the architecture, not after.
- "Purged" does not mean "gone everywhere".

## Honest limits

- It works on Vercel, and for Vite sites on Cloudflare Workers. Workers cannot run code that arrives later, so Next.js and handlers are out there. Netlify is written but not tested on a real site.
- Next.js server components, server actions and route handlers still need a normal deploy. So do new npm packages, environment variables and config. PatchShip names the reason and prints the command.
- All times are from one computer, one network and small sample apps. A large app builds more slowly.
- One of the ten Next.js deploys took 30.68 s. I kept it in the data. Three sets were spoiled when my computer went to sleep, so I measured those again from the start and wrote that down.
- The limits on handlers stop mistakes. They are not a sandbox for code you do not trust.
- Versions tested: Next.js 16.5.3, React 19.3.1, Vite 8.4.5, Rust 1.100.1, Go 1.27.0, Node.js 24.13.1, Windows 11.

## Try it

You need a site on Vercel or Cloudflare Workers, and Node.js.

```bash
npx patchship connect
npx patchship live
```

`connect` shows every change before it makes one. `npx patchship disconnect` takes it all out again.

If it breaks on your project, please open an issue. That is the most useful thing you can do for it right now.
