# Connect a Vercel site

You do not need to know much about the terminal. Each step says what to type.

## What you need

- A site that is already on Vercel, made with **Vite + React** or the **Next.js App
  Router** (Next.js 16)
- Its code on this computer
- [Node.js](https://nodejs.org) 22 or newer
- For Rust or Go handlers only: [Rust](https://rustup.rs) or [Go](https://go.dev/dl)

Vercel's free Hobby plan is for personal, non-commercial use. PatchShip does not change
that.

## Connect

1. **Open a terminal in your project's folder.** In VS Code: *Terminal → New Terminal*. The
   folder is the right one if it has a file named `package.json`.
2. Type this and press Enter:

   ```bash
   npx patchship connect
   ```

3. **Log in** when your browser opens. This is Vercel's own login. PatchShip never sees
   your password or login token.
4. **Choose your site** when Vercel asks which project the folder belongs to.
   If it offers to connect a Git repository, only say yes if it names the right one.
5. **Read the list** of files that PatchShip will add or change, then type `y`.
6. **Say yes to one last normal deploy.** It prepares your site for live saves.

You are done when it says `Connected` with the address of your site.

## Try it

1. Type `npx patchship live` and answer `y`. Your site opens in the browser.
2. Change something small in your code, for example the text of a button.
3. Save the file. The terminal prints a line that starts with `live`.
4. Go to your site and press **Ctrl+R** (**Cmd+R** on a Mac).

Want to look at a change before your visitors do? Use `npx patchship dev` instead.

Commit your work as usual. Your next normal deploy replaces what you saved live.

## Undo

```bash
npx patchship undo
```

This brings back the version before. Run it again to go back further, down to your last
normal deploy.

## Remove it

```bash
npx patchship disconnect
```

This takes PatchShip out of your files and runs a normal deploy. Vercel asks you to
confirm that the secret may be removed.

## If it doesn't work

Start with `npx patchship doctor`. It names the problem and the fix.

| What you see | What to do |
| --- | --- |
| `There is no package.json here` | You are in the wrong folder. Open the terminal in your project's folder. |
| `The upload key was not accepted` | Another computer replaced the key. Run `npx patchship connect` again. |
| `This change needs a normal deploy` | Run the command printed below it. Packages, variables and server code cannot go live by saving. |
| `Vercel's protection against attacks is blocking programs` | Wait a few minutes. If you turned on *Attack Mode* under *Firewall*, PatchShip cannot save while it is on. |
| `Another save went live first` | Somebody else saved. Get their changes, then save again. |
| `The live site uses variables that are missing on this computer` | Add the named variables to a file called `.env.production.local`. Their values are in Vercel under *Settings → Environment Variables*. |

## What it can't do on Vercel

- Next.js server components, server actions and route handlers need a normal deploy.
- The Next.js Pages Router is not supported.
- Files in `public/` keep their address, so a changed one needs a normal deploy. Images
  that your code imports are fine.
- On Vite sites, visitors other than you can get the version before for about two seconds.

## Free limits

Checked on 24 December 2026 for the Hobby plan. They count for your whole account.

| What | Free each month | What uses it |
| --- | --- | --- |
| Storage writes | 2,000 | About 2 for each save, so at most about 1,000 saves |
| Storage reads that miss the cache | 10,000 | On Vite sites: your own page loads while your browser has the developer cookie |
| Runtime Cache reads | 1,000,000 | On Vite sites: about 1 for each page a visitor opens |
| Function calls | 1,000,000 | On Vite sites: about 1 for each page a visitor opens |
| Deploys | 100 a day | None. A save is not a deploy |

If the storage goes over its limit, Vercel blocks it for up to 30 days. Your site then
shows its last normal deploy. PatchShip warns you at 80% of the writes. It cannot see your
reads, so look at *Usage* in your Vercel dashboard from time to time.
