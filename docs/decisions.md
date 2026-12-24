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

## 4. Visits should not each cost a store read

Reading the pointer from Blob with `useCache: false` on every visit would limit
a Hobby site to 10,000 page views a month. The plan is to serve the pointer from
the host's own CDN cache with a cache tag, and purge that tag when a version
goes live. Vercel documents global purges in about 300 ms. This has to be
measured on a real site before it is relied on. If the purge fails, the push
must report it and must not claim the change is live.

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
