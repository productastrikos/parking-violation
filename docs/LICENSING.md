# Park Patrol — subscription keys

The guard app (SUNMI / Android) runs on a **subscription**. Each device shows
its end date in **Settings → Subscription**; a customer extends it by pasting a
**subscription key** that Astrikos issues. Everything works **offline** — no
licence server, no internet.

## How it protects the product

A key is a short token `PPL1.<data>.<signature>` **signed with Astrikos's
private key** (ECDSA P-256). The app carries only the matching **public** key
(`src/guard/offline/licenseKey.ts`), so it can *check* a key but never *make*
one. Without the private key nobody can forge a key or push the date out — that
is the real, unbreakable guarantee.

What the app enforces with a verified key:

- **Before the end date** — normal use. A banner counts down in the last 30 days.
- **After the end date** — **new fines are paused**, and record details are
  hidden behind "Subscribe to see more". **Nothing is deleted:** tickets already
  on the device still hand over to the laptop by USB cable, so no data is ever
  stuck.

Resistance: the stored key is re-verified from scratch on every launch (editing
it in storage fails the signature check), and a clock high-water mark stops
someone winding the device clock back to dodge expiry. A determined person could
still *patch the app itself* — no on-device check can prevent that — but they
still cannot mint or extend a valid key, which is what matters commercially. A
fresh install is licensed until a **built-in trial date** (`DEFAULT_EXPIRY` in
`src/guard/offline/license.ts`) so the app is usable before the first key.

> One key works on **all** of a customer's devices (the chosen model). Issue one
> key per customer per renewal.

## Issuing keys (Astrikos only)

The signing key lives in `licensing/park-patrol-license.key.json` — **git-ignored,
never shipped**. Create it once:

```bash
node scripts/license-key.mjs init
```

This prints the **public** key; paste it into `src/guard/offline/licenseKey.ts`
and rebuild the app. **Back up `licensing/` somewhere safe** — if the private key
is lost, no new keys can ever be made, and if it leaks, anyone can mint keys
(then run `init` again to rotate and rebuild).

Issue a key that runs until a date (end of that day, UTC):

```bash
node scripts/license-key.mjs issue 2027-01-31 "Abu Dhabi — 25 devices"
```

Give the printed `PPL1.…` string to the customer; they paste it in
**Settings → Subscription → Activate key**. Every issued key is logged in
`licensing/issued-keys.log`. Check any key with
`node scripts/license-key.mjs verify PPL1.…`.

## Changing the trial date or rules

- Trial end date: `DEFAULT_EXPIRY` in `src/guard/offline/license.ts`.
- Warning window (default 30 days): `WARN_DAYS` in the same file.
- What expiry blocks: `newFine()` (new fines) and `SubscribeToSee` (hidden
  details) in `src/guard/GuardApp.tsx`.

## Tests

`npm run test:license` builds the app, mints real keys, and checks: a fresh
install is active on the trial date; a genuine key activates and sets its date;
a past-date key reads as expired; a forged or garbled key is rejected and never
changes the stored state.
