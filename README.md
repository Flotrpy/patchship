<p align="center">
  <img src="assets/logo.gif" alt="The React, Next.js, Rust and Go logos bouncing around in a wide banner" width="100%">
</p>

# PatchShip

Save-to-live for the React and Next.js site you already have. No full redeploy.

[![CI](https://github.com/Flotrpy/patchship/actions/workflows/ci.yml/badge.svg)](https://github.com/Flotrpy/patchship/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![React](https://img.shields.io/badge/React-19-149eca?logo=react&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs)
![Rust](https://img.shields.io/badge/Rust-handlers-b7410e?logo=rust)
![Go](https://img.shields.io/badge/Go-handlers-00add8?logo=go&logoColor=white)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

You save a file, press Ctrl+R on your live site, and see the change. The site stays
on your own Vercel or Cloudflare account, at the same address.

## Why PatchShip

- **React and Next.js first.** Move a button, change its text or its Tailwind classes,
  and ship just that. It works with Vite + React and the Next.js App Router.
- **Rust and Go too.** API handlers written in Rust or Go update the same way.
- **And the usual web files.** JavaScript, TypeScript, HTML, CSS, JSON, Markdown,
  images and fonts that your code imports.

## Quick start

> **Not on npm yet.** The first release is being tested on Windows, macOS and Linux. Until
> then, you can [build it yourself](CONTRIBUTING.md).

You need a site on Vercel or Cloudflare Workers, and Node.js. Open a terminal in your project:

```bash
npx patchship connect
npx patchship live
```

`connect` shows every change before it makes one, and asks once. Your site then needs
one last normal deploy. After that, change something, save, and press Ctrl+R.

Step by step: [Vercel](docs/connect-vercel.md) · [Cloudflare](docs/connect-cloudflare.md) · [All hosts](docs/connect.md)

![Three saves on a real live site. After each one, the terminal prints a new version, and a reload shows the button moved or renamed.](assets/demo.gif)

*Real saves on a real site, recorded by [assets/demo.mjs](assets/demo.mjs).*

## What works where

| | Vercel | Cloudflare Workers | Netlify |
| --- | --- | --- | --- |
| Vite + React | Yes | Yes | Written, not yet tested on a real site |
| Next.js App Router, client components | Yes, Next.js 16 | No, Workers cannot run code that arrives later | Not yet |
| Next.js server components, server actions, route handlers | Needs a normal deploy | No | Not yet |
| Next.js Pages Router | No | No | No |
| Tailwind and CSS Modules | Yes | Yes | Not yet |
| Rust and Go handlers | Yes | No, for the same reason | Not yet |
| Existing Rust or Go servers | No | No | No |
| Undo, history, private preview | Yes | Yes | Not yet |
| When other visitors see a save | Next.js: at once. Vite: within about 2 seconds | At once | Not yet known |

These always need a normal deploy, and PatchShip tells you so with the reason and the
command to run: new or updated npm packages, environment variables, framework and host
config, server code, and files in `public/` that keep their name.

## Speed

<!-- speed:start -->
From pressing save until a reload of the live site shows the change, on free plans. The
host is Vercel unless the row says otherwise:

| | PatchShip, median | PatchShip, p95 | A full deploy, median |
| --- | --- | --- | --- |
| Vite + React on Cloudflare | 0.52 s (50 runs) | 0.60 s | 11.73 s (10 runs) |
| Vite + React | 0.96 s (50 runs) | 1.23 s | 17.56 s (10 runs) |
| Next.js App Router | 0.61 s (50 runs) | 0.87 s | 14.29 s (10 runs) |
| Rust handler | 1.50 s (50 runs) | 1.63 s | not measured |
| Go handler | 1.91 s (50 runs) | 2.10 s | not measured |

What it costs visitors (median; paint and JavaScript on a first visit with an empty cache):

| | First byte, with / without | Largest paint, with / without | JavaScript, with / without |
| --- | --- | --- | --- |
| Vite + React | 21 / 19 ms | 308 / 284 ms | 70 KB / 70 KB |
| Next.js App Router | 33 / 33 ms | 200 / 200 ms | 151 KB / 150 KB |

Does Rust make it faster? The same scan, hash and graph step, Rust / Node.js (median):

| Files | First scan | Start with a cache | One save |
| --- | --- | --- | --- |
| 100 | 70 / 110 ms | 53 / 44 ms | 4 / 6 ms |
| 1,000 | 274 / 840 ms | 162 / 191 ms | 6 / 7 ms |
| 10,000 | 2349 / 6841 ms | 1208 / 1256 ms | 30 / 18 ms |

So Rust helps with the first scan of a project. For a single save the difference is a few
milliseconds either way, and the build and the upload take most of the time.

Measured on 2026-12-24 on this laptop: 11th Gen Intel(R) Core(TM) i5-1155G7 @ 2.50GHz, 12 GB of memory, Windows 11, build 26300 and Node.js v24.13.1.
The [raw data](bench/results) has every single run. To repeat it, see [bench/](bench).
<!-- speed:end -->

## How it compares

Checked on 24 December 2026. All of these are good at what they do.

| Tool | What it does | Where PatchShip differs |
| --- | --- | --- |
| [Vercel instant static deployments](https://vercel.com/changelog/single-second-static-deployments-now-support-more-assets) | Deploys up to 100 static files in about a second. Sites with JavaScript, a framework or a Git push still go through a build. | Made for exactly those: React and Next.js projects |
| [Vercel Global Config](https://vercel.com/docs/global-config) (formerly Edge Config) | Changes values, such as feature flags, without a redeploy | Changes components, not only values |
| [boatramp](https://github.com/BoatRamp/BoatRamp) | A platform you host yourself, with content-addressed deploys and rollback | Works with the site and host you already have |
| [Val Town](https://docs.val.town/migration) | Code that is live about 100 ms after saving, on its own platform. It is winding down: apps stop on 10 January 2027. | Your code and site stay on your own account |

## How it works

```mermaid
flowchart LR
  save([You save]) --> find[Find what the change reaches]
  find --> build[Build only that]
  build --> check{Healthy?}
  check -- no --> keep[The live site stays as it was]
  check -- yes --> store[(Your host's own storage)]
  store --> pointer[Move the live pointer in one step]
  pointer --> reload([Ctrl+R shows it])
```

Old files stay for at least seven days, so a tab that was open before your save keeps
working. If the storage cannot be reached, visitors get your last normal deploy.
The reasons behind the design, with measurements, are in
[docs/decisions.md](docs/decisions.md).

## Commands

| Command | What it does |
| --- | --- |
| `patchship connect` | Connects this project to its site |
| `patchship live` | Ships each save to the live site. Asks once first |
| `patchship dev` | Ships each save to a private preview |
| `patchship push` | Ships the current changes once |
| `patchship undo` | Goes back to the version before |
| `patchship history` | Lists versions with their time and files |
| `patchship status` | Shows what is live. `--check` compares it with what visitors get |
| `patchship doctor` | Finds problems before they ship, and explains each fix |
| `patchship rotate-key` | Replaces the upload key |
| `patchship disconnect` | Removes PatchShip and leaves the normal site working |

## Good to know

- **Your own browser sees a save at once.** On Vite sites, other visitors follow within
  about two seconds, because Vercel's caches need that long. They always get one
  complete version, never a mix.
- **Free plans have limits, and PatchShip uses them.** On Vercel Hobby, each save uses
  about 2 of 2,000 free storage writes a month. PatchShip warns at 80%.
- **Live is not committed.** Your next normal deploy replaces what you saved live, so
  commit your work as usual.
- PatchShip limits what a handler can do, but it is not a sandbox for untrusted code.

## Security

Anyone with the upload key can change your site. It is kept in your system's keychain,
every upload is signed, and it is never printed. See [SECURITY.md](SECURITY.md) and the
[threat model](docs/security.md).

## Contributing

Bug reports and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)

PatchShip is an independent project and is not affiliated with or endorsed by Vercel,
Netlify, Cloudflare, Meta, the Rust Foundation or Google.
