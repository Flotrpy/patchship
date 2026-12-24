# Security

## Reporting a problem

Please do not open a public issue for a security problem. Use
[a private report](https://github.com/Flotrpy/patchship/security/advisories/new)
instead. You will get an answer within a week.

## What to protect

**The upload key.** Anyone who has it can change your live site and run code in your
handlers. PatchShip keeps it in your system's keychain and as a secret on your host. It is
never printed, never sent to a browser, and never sent over the network at all. Requests
are signed with it.

If it leaked, run `patchship rotate-key`. The old key stops working when the deploy at the
end is live. Then check `patchship history` for versions you do not know.

In CI, set `PATCHSHIP_KEY` as a secret of your CI system.

## More

The [threat model](docs/security.md) lists what PatchShip defends against, how, and what
it does not cover.
