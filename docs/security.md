# Threat model

What could go wrong, what stops it, and which test shows that.

| Threat | What stops it | Test |
| --- | --- | --- |
| Someone uploads without the key | Each request has an HMAC-SHA256 signature over the method, host, address, time, nonce and body hash | `wrong keys, old requests and replays are refused` |
| Someone sends a recorded request again | Requests are only good for five minutes, each nonce works once, and each push names the version it replaces | the same test |
| Someone changes a request on its way | The signature covers the exact body and address | `a signature is only good for the exact body and address` |
| A file is damaged in the upload or the store | Every file is checked against its SHA-256 hash when it arrives and again before it is sent out | `an upload that was cut off anywhere is refused` |
| A file name leads outside of the version (`../`) | Paths are checked in the command and again in the gateway | `unsafe paths, sizes and versions in an upload are refused` |
| A very large or "zip bomb" upload | The size is limited before and while unpacking | the same test, and `unzip` in `pack.ts` |
| Two saves at the same moment | The pointer only moves if it still has the expected value | `of many saves at once, exactly one wins`, also run against real Vercel Blob |
| A stranger uses up your free storage reads | Public addresses only read caches. Requests that would skip the cache are refused first | `strangers cannot make the gateway read the store without the cache` |
| A stranger opens your private preview | The link is signed, works for five minutes, and gives a cookie that is bound to your site | `old, foreign and made-up links or cookies do nothing` |
| The key shows up in logs | Its type hides the secret, and errors never contain it | `debug output never shows the secret` |
| A handler never ends or uses all memory | It runs in its own thread that can be stopped, with a memory limit written into the module | `handler.test.ts` |
| A handler reads your secrets | It only gets the variables that you list in `patchship.json` | `a handler sees only the variables that are listed` |
| PatchShip or its store is down | Visitors get the last normal deploy | `with the store offline, visitors get the last full deploy` |
| Someone learns your file names | The list of Next.js sources is bundled into the server code and only sent to signed requests | checked by hand on a live site |

## What this does not cover

- **A computer that is taken over.** Whoever controls it has the keychain.
- **Untrusted handler code.** The limits stop mistakes. They are not a sandbox to run other
  people's code in.
- **Your host account.** Whoever can log in to it can change the site anyway.
- **What you ship.** PatchShip checks that a page has all of its files. It does not review
  your code.
