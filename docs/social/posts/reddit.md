## Subreddit

r/reactjs

## Title

I built an open-source tool that ships a saved React or Next.js component to your live site without a full redeploy

## Body

Small edits should not cost a full build or a deploy, so I made PatchShip: Save-to-live for the React and Next.js site you already have. No full redeploy.

You save, press Ctrl+R on the live site, and see it. It is built for React and Next.js. Rust and Go API handlers work too, and so do the usual web files. It is tested on Vercel, and on Cloudflare Workers for Vite sites.

**The part that may interest this subreddit: hydration.** A build plugin puts a boundary around each export of a "use client" module. A save compiles the changed modules, plus whatever imports them up to the next boundary. The new code uses the React instance and contexts that are already on the page. The root layout reads the version once and passes it down as context, so the server and the browser always agree. If the new code has not arrived yet, the boundary suspends and React keeps the server's HTML.

I test that with a production build in a real browser: props, state, new hooks, context shared between old and new components, next/link, next/image, CSS Modules and Tailwind. Any hydration error fails the test. The last case causes a mismatch on purpose, to prove that the test can fail.

**Numbers** (median, real site, 50 saves and 10 deploys each):

- Vite + React: 0.96 s from save to visible, 17.56 s with a full deploy
- Next.js 16.5.3: 0.61 s and 14.29 s

**What it cannot do:** server components, server actions, route handlers, new npm packages and environment variables need a normal deploy. The Pages Router is not supported. Visitors to Vite sites on Vercel can be about two seconds behind you.

MIT license, with all raw data: https://github.com/Flotrpy/patchship

What would break this in your app?
