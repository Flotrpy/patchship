# Decisions

Choices made while building PatchShip, with the reason for each. Newest last.

## 1. The name is PatchShip

`patchship` was free on npm and crates.io on 23 Dec 2026, and the only GitHub
repository with that name is this one.

## 2. SHA-256 for every hash

The gateway checks each file again before using it. It runs on three hosts, and
SHA-256 is the only fast hash that Web Crypto offers on all of them. Newer
processors have SHA instructions, so hashing is not the slow part of a save.

## 3. A save costs two store writes, not one per file

Checked on 23 Dec 2026: Vercel Hobby includes 2,000 Blob writes ("advanced
operations") and 10,000 Blob reads that miss the cache ("simple operations")
each month. Going over blocks Blob for 30 days.

A typical save changes a script, a stylesheet and the HTML. Uploading each one
plus a manifest and the pointer would use five writes, or about 400 saves a
month. PatchShip joins the changed files into one pack and writes the pointer
once, so a save uses two writes, or at most about 1,000 saves a month.

## 4. Visitors read a cache, the developer reads the store

Reading the pointer from Blob on every visit is always up to date, but it would
limit a Vercel Hobby site to 10,000 page views a month. Three designs were tried
on a real Hobby site on 23 Dec 2026, by saving again and again while 0 or 4
visitors kept loading the page, and watching for 2.5 seconds after each save.

| Design                     | Old answers after a save | Last old answer |
| -------------------------- | ------------------------ | --------------- |
| CDN copy, purged by tag    | 150 of 1,324             | about 2.5 s     |
| Runtime Cache, overwritten | 146 of 1,677             | about 1.8 s     |
| Blob, read directly        | 0 of 1,024               | none            |

Neither cache can promise that a save is visible at once. So:

- `patchship live` opens a signed link that sets a cookie in the developer's own
  browser. With it, page requests read the store and always show the newest
  save. Each of these visits costs one Blob read.
- Everyone else reads Runtime Cache (1 million free reads a month on Hobby) and
  gets a new version within about two seconds. They always get one complete
  version, because the files of older versions are kept.

The command line tool must say it this way and must not claim that every visitor
sees a save at once.

## 5. The parent version protects against lost saves and replays

Each push names the version it was built on. The gateway moves the pointer with
a conditional write and refuses the push if another save went live first. This
also stops a replayed request, because its parent is no longer the live version.
Timestamps and nonces are still checked first.

## 6. When in doubt, build

The dependency graph can miss unusual imports. A change outside the graph is
still built, and the build output is compared with the last one. The graph saves
work, but it is never the reason a change is reported as "nothing to ship".

## 7. The Rust toolchain on Windows

Releases and CI use the MSVC toolchain. Development on the GNU toolchain also
works, but needs `dlltool` and `as` from a MinGW package on the `PATH`.

## 8. Public addresses never read the store directly

A request with a random query string or an `Authorization` header skips Vercel's
CDN cache. If such a request reached Blob, a stranger could use up the free reads
and lock the store for 30 days. The gateway refuses them before it touches the
store. A request for an unknown file asks the caches a few times over about two
seconds and then answers 404. Only the signed developer cookie leads to a store
read.

## 9. Blob tags must be made strong before a conditional write

Vercel Blob compresses larger answers and then returns a weak tag (`W/"..."`).
A conditional write refuses that form. The adapter removes the prefix, and the
shared store tests now use pointers that are large enough to be compressed.

## 10. `vercel link` can connect the wrong Git repository

With `--yes`, `vercel link` looks for a Git repository in the folders above the
project and connects it without asking. In our first test it found an unrelated
one. `patchship connect` must check for this and must never connect a repository
by itself.

## 11. Rewrites use unnamed patterns

On Vercel, `/_patchship/:path*` adds `?path=...` to the address the function
sees. `/_patchship/(.*)` leaves it unchanged.

## 12. Next.js: the gate, and what it proved

Route B (App Router with server rendering) passed on 24 Dec 2026 with Next.js
16.5.3, Turbopack, React 19.3.1 and Microsoft Edge on Windows 11. The test is
`packages/next/test/gate.mjs`. It uses a production build and a real browser, and
any console, page or hydration error fails it. A deliberate mismatch at the end
proves that such an error would be seen.

It covers props, server-rendered children, state, new React hooks, context
shared between new and unchanged components, `next/link`, `next/image`, CSS
Modules, Tailwind, a slow script, a missing script and a broken script.

How it works:

- A loader prepares each module of the project at build time. Components
  exported from a `"use client"` module go through a small boundary.
- A save compiles the changed modules and everything that imports them, up to
  the next boundary. They use the React, contexts and packages of the page.
- The root layout decides the version once per page, so the server and the
  browser render the same one. If the code is not there yet, the boundary waits
  and React keeps the server's HTML on the screen.
- Pages stay static. A push renews them through a cache tag.

Not proved yet: webpack builds, and apps that use Cache Components.

A change needs a normal deploy when it reaches a server component, a server
action, a route handler, or when new code uses a package export that the same
component did not use before.

## 13. A missing patch must never stop a page from working

The first version waited for a script tag that the server had written. When that
script had already failed, the page waited forever and never became interactive.
The boundary now adds the script itself and stops waiting after ten seconds.

## 14. Next.js sites need no middleware

The first plan was to wrap `proxy.ts`. It is not needed. The root layout reads
the live version through a tagged cache, and a push renews that tag, so Next.js
renders each page once and the CDN serves it again. Visits cost no extra function
call, and an existing `proxy.ts` stays as it is.

Checked on a real Vercel Hobby site on 24 Dec 2026 with eight saves of the sample
app: the server's HTML was new after 0.83 s in the middle case and 2.2 s in the
slowest, which was the first save. For up to about 0.1 s afterwards, 5 answers
still had the old page. This is a first check, not the benchmark.

## 15. The deployed sources stay private

To know what changed since the last deploy, the site keeps a list of its source
files, their imports and their hashes. It is bundled into the server code and
only returned to signed requests, because file names can say a lot.

## 16. Going back is not a conflict

When `patchship undo` runs while `patchship live` is watching, the live version
moves back to one that this session already knows. The next save then goes
through. A version that the session has never seen means that somebody else saved,
and the save is refused.

## 17. How `connect` changes a project

- It works out every change first, shows the list, and asks once.
- Each edit can be repeated without effect and taken back exactly. The text from
  before is kept in `.patchship/before`, and `disconnect` uses it when the file was
  not edited since. Otherwise it removes only its own lines.
- A config it does not understand is left alone, with instructions. An existing
  `middleware.ts` is never replaced.
- It never passes `--yes` to `vercel link`, see decision 10.
- The upload key is saved in the system keychain under the host's project id, so a
  run that stopped halfway finds it again.

## 18. Removing things is always confirmed by a person

Vercel's tool asks before it removes a secret or a store, and refuses when no
person can answer. `patchship disconnect` passes that question on instead of
answering it. The secret is removed first, so a "no" leaves everything as it was.

## 19. Handlers run in our own small WASI layer

`node:wasi` is experimental and gives a program real file handles. The gateway
has its own layer instead, with input, output, time and random numbers, and no
file system or network at all. Each request runs in a worker thread, so one that
never ends can be stopped, and the memory limit is written into the module before
it is compiled. This limits mistakes. It is not a sandbox for untrusted code.

## 20. Handlers outlive a normal deploy

Hosts cannot compile Rust or Go for us. If a normal deploy replaced handlers as it
replaces pages, `/api/hello` would vanish until the next save. So the handlers of
the last live version keep answering after a deploy.

## 21. Standard Go instead of TinyGo

Measured on 24 Dec 2026 on Windows 11 with a Core i5-1155G7 laptop, for a handler that
reads and writes JSON. Three rebuilds after a one-line edit each:

| Compiler      | Rebuild                 | Size                           |
| ------------- | ----------------------- | ------------------------------ |
| Go 1.27.0     | 2.3 s                   | 4.4 MB, uploaded with gzip     |
| TinyGo 0.45.0 | about 60 s, then failed | none, it also needs `wasm-opt` |
| Rust 1.100.1  | 3.1 to 3.5 s            | 0.15 MB                        |

These times were taken while the computer was slow, and they were misleading. In the
benchmark later that day, with 50 saves each on a real site, a Rust handler was live after
1.50 s and a Go handler after 1.91 s in the middle case, including compiling and
uploading. The comparison with TinyGo still holds, because all three ran under the same
conditions.

## 22. Hosts can take a test for an attack

The page-load benchmark first sent 200 quick requests to two test sites. Vercel's automatic
protection then asked every program to prove that it is human, for about 20 minutes. The
protection was left alone and the test was slowed down. The same thing can happen to a
user who turns on Attack Mode, so the command recognizes that answer and explains it.

## 23. Cloudflare: always fresh, but no new code

A Durable Object with SQLite holds the pointer and the packs. It runs in one place, so every
visitor sees a save at once: 0 old answers in 12 checks right after a save, where Vercel's
caches needed up to two seconds.

Workers do not allow `eval` or compiling WebAssembly. So Next.js and handlers cannot be updated
live there, and the command refuses them.

Two settings that look right are wrong. With `not_found_handling`, Cloudflare answers a request
for a new script with the old page. And paths excluded from `run_worker_first` never reach the
Worker, not even when the file is missing. The Worker therefore runs first only for `/`, gets
everything that Cloudflare does not have, and answers unknown addresses itself.

This also showed that `status --check` only looked at the page. It passed a site whose scripts
were missing. It now loads the scripts too.

## 24. Netlify is written but not claimed

Its adapter passes the store tests against Netlify's local server, except for many saves at
once, which that server cannot show. Until it ran on a real site, the support table says so.
