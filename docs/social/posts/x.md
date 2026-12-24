## What it is

[image: demo.gif]
Small edits should not cost a full build or a deploy.

PatchShip: Save-to-live for the React and Next.js site you already have. No full redeploy.

Save, press Ctrl+R on the live site, see it. Rust and Go handlers too. Tested on Vercel and Cloudflare.

## How it works

It works out what a save reaches, builds only that, and puts the new files into your own host's storage. Then one write moves the live pointer.

It also covers the usual web files: JS, TS, HTML, CSS, JSON, Markdown, images and fonts.

## The numbers

Save to visible on the real site, median of 50 saves:

Vite + React: 0.96 s on Vercel, 0.52 s on Cloudflare
Next.js 16.5.3: 0.61 s

The same change with a full deploy, median of 10:

Vite + React: 17.56 s and 11.73 s
Next.js: 14.29 s

## What surprised me

A purged cache is not an empty cache. In my first design, 150 of 1,324 page loads still got the old page after a save.

Now your own browser sees a save at once. On Vercel, visitors to Vite sites follow within about 2 seconds.

## The catch

It is not for everything. Next.js server components, new npm packages and environment variables still need a normal deploy. PatchShip tells you why and prints the command.

Open source, MIT, with all raw data:
https://github.com/Flotrpy/patchship
