# Benchmarks

Every run is saved in `results/`, also the slow ones, with the computer, the commit and the
versions. The tables in the main README are made from these files by
`scripts/speed-table.mjs`.

| What                                   | How to repeat it                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| A. Save to live, against a full deploy | `node bench/save-to-live.mjs vite <connected folder> --deploys 10`, also with `next`, `rust` and `go` |
| B. Rust against Node.js                | `cargo build --release -p patchship-core --example index_bench`, then `node bench/index.mjs`          |
| C. What it costs visitors              | `node bench/page-load.mjs vite <site with PatchShip> <same site without>`                             |

A and C need real sites. Each save uses about two writes of your host's free storage, so 50
saves use about 100. Keep the computer awake: closing the lid spoils a run.

## Runs that were replaced

On 24 December 2026, the computer went to sleep during the Next.js, Rust and Go runs of A.
Connections broke and two runs stopped. Those three sets were measured again from the
start. The deploys of the interrupted Next.js set took 15.4, 14.8, 14.6, 13.3, 20.0, 14.4,
107.0, 13.4, 13.8 and 14.1 seconds.
