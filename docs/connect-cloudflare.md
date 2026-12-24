# Connect a Cloudflare site

You do not need to know much about the terminal. Each step says what to type.

## What you need

- A **Vite + React** site that runs on **Cloudflare Workers** with static assets
- Its code on this computer, with a `wrangler.jsonc` that has a `name` and `assets.directory`
- [Node.js](https://nodejs.org) 22 or newer

Is your site on Cloudflare **Pages**? It has to move to Workers first. Cloudflare has
[a guide for that](https://developers.cloudflare.com/workers/static-assets/migration-guides/migrate-from-pages/).
PatchShip never moves a site by itself.

## Connect

1. **Open a terminal in your project's folder.** In VS Code: *Terminal → New Terminal*. The
   folder is the right one if it has a file named `package.json`.
2. Type this and press Enter:

   ```bash
   npx patchship connect
   ```

3. **Log in** when your browser opens. This is Cloudflare's own login. PatchShip asks only for
   what Workers need, and not for billing or email.
4. **Read the list** of files that PatchShip will add or change, then type `y`.
5. **Say yes to one last normal deploy.**

You are done when it says `Connected` with the address of your site. On our test site, all
of this took 28 seconds.

## Try it

1. Type `npx patchship live` and answer `y`. Your site opens in the browser.
2. Change something small in your code and save the file.
3. Go to your site and press **Ctrl+R** (**Cmd+R** on a Mac).

On Cloudflare, every visitor sees a save at once, not only you.

Commit your work as usual. Your next normal deploy replaces what you saved live.

## Undo

```bash
npx patchship undo
```

## Remove it

```bash
npx patchship disconnect
```

This puts your files back as they were, deletes the storage with your old saves, and runs a
normal deploy.

## If it doesn't work

Start with `npx patchship doctor`. It names the problem and the fix.

| What you see | What to do |
| --- | --- |
| `wrangler.jsonc could not be changed safely` | Your Worker has its own code, or the file has comments. See below. |
| `There is no wrangler.jsonc` | Your site is on Pages, or uses `wrangler.toml`. PatchShip needs `wrangler.jsonc`. |
| `The upload key was not accepted` | Another computer replaced the key. Run `npx patchship connect` again. |
| `This change needs a normal deploy` | Run the commands printed below it. |
| `The page is right, but its script does not load` | Run `npx patchship undo`. Then check that `not_found_handling` is not set in `wrangler.jsonc`. |

### A Worker with its own code

PatchShip does not change your Worker for you. Send page requests to it yourself:

```ts
import { createWorker } from "@patchship/gateway/cloudflare";
export { PatchShipStore } from "@patchship/gateway/cloudflare";

const patchship = createWorker({ singlePage: true });
// In your fetch handler, for everything that is not your own API:
return patchship.fetch(request, env, context);
```

It also needs the bindings `ASSETS`, `PATCHSHIP_STORE` and `PATCHSHIP_VERSION`.

## What it can't do on Cloudflare

- **Next.js.** Workers may not run code that arrives after the deploy, so new components
  cannot be rendered on the server.
- **Rust and Go handlers**, for the same reason: WebAssembly cannot be compiled there.
- Files in `public/` keep their address, so a changed one needs a normal deploy.

## Free limits

Checked on 24 December 2026 for the Workers Free plan. They count for your whole account.

| What | Free | What uses it |
| --- | --- | --- |
| Worker requests | 100,000 a day | About 1 for each page a visitor opens, and 1 for each new file |
| Durable Object requests | 100,000 a day | About 1 to 2 for each of those |
| Rows written | 100,000 a day | A few for each save |
| Stored data | 5 GB | Your saves of the last seven days |
| Time to answer | 10 ms of computing | One request |

Above the daily request limit, Cloudflare answers with an error until the next day, unless
you choose *Fail open* for the Worker's route in the dashboard.
