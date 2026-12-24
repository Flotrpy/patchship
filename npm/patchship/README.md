# PatchShip

Save-to-live for the React and Next.js site you already have. No full redeploy.

[![CI](https://github.com/Flotrpy/patchship/actions/workflows/ci.yml/badge.svg)](https://github.com/Flotrpy/patchship/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/Flotrpy/patchship/blob/main/LICENSE)
![React](https://img.shields.io/badge/React-19-149eca?logo=react&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs)
![Rust](https://img.shields.io/badge/Rust-handlers-b7410e?logo=rust)
![Go](https://img.shields.io/badge/Go-handlers-00add8?logo=go&logoColor=white)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/Flotrpy/patchship/blob/main/CONTRIBUTING.md)

You save a file, press Ctrl+R on your live site, and see the change. The site stays
on your own Vercel account, at the same address.

## Why PatchShip

- **React and Next.js first.** Move a button, change its text or its Tailwind classes,
  and ship just that. It works with Vite + React and the Next.js App Router.
- **Rust and Go too.** API handlers written in Rust or Go update the same way.
- **And the usual web files.** JavaScript, TypeScript, HTML, CSS, JSON, Markdown,
  images and fonts that your code imports.

## Quick start

You need a site on Vercel and Node.js. Open a terminal in your project:

```bash
npx patchship connect
npx patchship live
```

`connect` shows every change before it makes one, and asks once. Your site then needs
one last normal deploy. After that, change something, save, and press Ctrl+R.

Step by step: [Vercel](https://github.com/Flotrpy/patchship/blob/main/docs/connect-vercel.md) · [What about Netlify and Cloudflare?](https://github.com/Flotrpy/patchship/blob/main/docs/connect.md)


