# netpro-url

## netpro-url — Proxy vulnerability scanner extension

Fully local offline-first browser extension (Chrome / Brave / Firefox) for IP/port link tracking and SVG badges on search results.

- Storage: 100% local via IndexedDB (`webextension-polyfill`) — zero external calls or telemetry.
- Private IP filtering (toggleable, not silent).
- Import/export JSON/CSV backups with CSV Formula Injection protection.
- `INVALIDATE_CACHE`, LRU cache cap 1000 entries, batch match >500 hosts.

## Quick Summary — v0.1.1

- Interactive Google SVG badges (click to toggle details panel, Escape/outside close).
- Full RTL support (host/port chips `dir="ltr"` + `unicode-bidi: isolate`, search `plaintext`, organized popup actions row).
- Cairo Arabic/Latin fonts bundled (`fonts/cairo-*.woff2`).
- Export JSON/CSV backups, strict import validation, clear records with confirm dialog.
- Package outputs: `releases/netpro-url-chromium.zip`, `releases/netpro-url-firefox.xpi`.
- Verification: 175 unit tests passed (7 files), `npm run typecheck`/lint clean, no `.pem` in builds/releases.
- No `innerHTML`/`outerHTML`/`insertAdjacentHTML` anywhere in source code.

## Documentation by language

| Language | Documentation |
|---|---|
| English | [`README.en.md`](README.en.md) |
| Arabic | [`README.ar.md`](README.ar.md) |

## Quick start

```powershell
npm install
npm run typecheck
npm run lint
npm test
npm run build          # builds dist/chromium and dist/firefox
npm run package:zip    # releases/netpro-url-chromium.zip
npm run package:xpi    # releases/netpro-url-firefox.xpi
```

See [`README.en.md`](README.en.md) or [`README.ar.md`](README.ar.md) for full build, packaging, distribution, and RTL details.
