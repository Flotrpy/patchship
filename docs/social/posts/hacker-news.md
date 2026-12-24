## Title

Show HN: PatchShip – Save-to-live for React and Next.js without a full redeploy

## URL

https://github.com/Flotrpy/patchship

## First comment

PatchShip: Save-to-live for the React and Next.js site you already have. No full redeploy.

I wanted small edits to stop costing a full build and a deploy. You save, press Ctrl+R on the live site, and see the change. It is built for React and Next.js, Rust and Go API handlers update the same way, and it covers the usual web files. It is tested on Vercel and, for Vite sites, Cloudflare Workers.

How it works: a Rust command finds what a save reaches and builds only that. New files go to your own host's storage, and one conditional write moves a pointer. For Next.js, a build plugin puts a boundary around client components. The root layout picks the version once per page, so the server and the browser render the same one. Pages stay static.

Median from save to visible on a real site, 50 saves each: Vite + React 0.96 s, Next.js 16.5.3 0.61 s. The same change with "vercel deploy --prod", 10 runs each: 17.56 s and 14.29 s. Rust and Go handlers take 1.50 s and 1.91 s, mostly compiling. All raw runs are in bench/results.

Caveats: Next.js server components, server actions, new packages and environment variables still need a normal deploy. On Vite sites on Vercel, visitors other than you can be about two seconds behind, because neither of Vercel's caches I tried updates everywhere at once. The numbers come from one computer and small apps. What you save live is not committed, and your next deploy replaces it.

I would especially like to hear where the Next.js part breaks on real apps.
