# netpro-url

A fully local (Chrome / Brave / Firefox) browser extension that tracks visited hosts and ports, shows matching badges before clicking search results, and stores everything in IndexedDB — no external network or telemetry.

## Build & Test

```powershell
npm install
npm run typecheck
npm run lint
npm test
npm run build          # builds dist/chromium and dist/firefox
```

Outputs:
- `dist/chromium/` — Chrome/Brave (Manifest V3, background service worker, incognito: "split").
- `dist/firefox/` — Firefox (Manifest V3, background scripts, incognito: "spanning").

## Distribution Packages

| Format | Path | Use |
|---|---|---|
| Unpacked load | `dist/chromium` / `dist/firefox` | Manual dev/test via Load unpacked / Temporary Add-on |
| ZIP | `releases/netpro-url-chromium.zip` | Chrome Web Store or institutional/local distribution for Chrome/Brave |
| XPI | `releases/netpro-url-firefox.xpi` | Install/sign via AMO or Firefox Developer Edition/Nightly with `xpinstall.signatures.required=false` for testing only |

Each distribution archive contains the browser folder root directly (`manifest.json` at the archive root, not inside a subfolder).

## Commands

```powershell
npm run package:zip    # zips dist/chromium → releases/netpro-url-chromium.zip
npm run package:xpi    # xpi's dist/firefox → releases/netpro-url-firefox.xpi
npm run package:crx    # creates signed .crx locally when CHROME_BIN + PRIVATE_KEY_PATH set
npm run package:all    # full build then .zip/.xpi, adds .crx automatically if PRIVATE_KEY_PATH is set
```

- `package:crx` requires Chrome/Brave binary (via `CHROME_BIN` or default path like `C:\Program Files\Google\Chrome\Application\chrome.exe`) and a private key file `PRIVATE_KEY_PATH`. Without either it fails clearly and creates nothing.
- `package:all` attempts `.crx` when `PRIVATE_KEY_PATH` is unset and reports failure instead of producing a fake one.

Example PowerShell:

```powershell
$env:CHROME_BIN = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$env:PRIVATE_KEY_PATH = "C:\keys\netpro-url.pem"
npm run package:crx
```

## Signing & Distribution Notes

- The unsigned AMO `.xpi` may be rejected by Firefox in official Release/Beta; sign with `web-ext sign` or use Firefox Developer Edition/Nightly with `xpinstall.signatures.required=false` for testing only.
- A locally signed `.crx` with a personal key may need Enterprise/Developer policies (`ExtensionInstallForcelist`, etc.) to install on Chrome/Brave; it does **not** work for public distribution without a developer account.
- Keep the private key out of the repo; `.gitignore` excludes `releases/`, `*.pem`, `*.crx`, and node_modules.

## Manual Installation & Window Settings

- **Chrome / Brave**: `chrome://extensions` → Developer mode → Load unpacked → `dist/chromium` (or drag/save the package per your policy). Then Details → **Allow in Incognito** manually.
- **Firefox**: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `dist/firefox/manifest.json`. Then `about:addons` → Addon → Manage → **Run in Private Windows → Allow** manually.
- Extension cannot bypass privacy settings automatically; manual enablement is mandatory.
- With `incognito: "split"` in Chromium the hidden browsing context uses separate storage from normal windows (expected); in Firefox with `incognito: "spanning"` sharing is enabled after permission is granted.

## Architecture

- All data (visit records, settings, quick filters) lives in `IndexedDB` via `webextension-polyfill`; zero external calls.
- Private‑IP filtering (`127.0.0.1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, link-local) is configurable through a toggle, not hardcoded.
- Import JSON backups are validated strictly (schema, types, bounds); malformed payloads are rejected without throwing unhandled exceptions.
- LRU cache (`src/shared/lru.ts`, cap 1000 entries) updates/evicts on writes, import, and clear; sends `INVALIDATE_CACHE` messages.
- Search injector collects links/badges, debounced MutationObserver, and renders result lists up to 200 items; supports Google, Bing, DuckDuckGo, Brave, Shodan, ZoomEye, Censys, FOFA batches >500 hosts over idle cycles without loss.

## SVG Icons (Google Interactive)

- Safe icons built entirely with `createElementNS` (no innerHTML, insertAdjacentHTML, CDN).
- Chips: all → circle (cx 8,cy 8 r6), multi-port → two circles (5,8 r2 & 11,8 r2), private → rect (3,4 w10 h8 rx2 + line), each with aria-hidden.
- Action buttons: export JSON / CSV / import JSON rendered as compact SVGs (rect + lines/polyline).
- Icons respect `dir="auto"`, light/dark contrast, and click/keyboard handlers opening details panel.

## RTL Improvements in Popup

- Search placeholder uses clean RTL phrasing; `unicode-bidi: plaintext`.
- Filter chips, actions row, separator, stats line, and port badges render left-to-right correctly.
- Hostname and port chips (`:3000`, `:443`) isolated: `dir="ltr"` + `style.unicodeBidi="isolate"`.
- Copy button centered, shrink disabled.
- Local badge ("محلي بالكامل") adapts to dark/light theme via CSS variables.

## Screenshots

### Google search results with interactive SVG badges

![Google search results showing injected green SVG visit badges next to result links](<Screenshots/Screenshot 2026-12-25 193128.png>)

Google results page (dark mode): green interactive SVG badges appear next to result links, indicating previously visited hosts; clicking a badge opens the details view.

### Visit badges on search results (ports shown)

![Search results page showing "تمت الزيارة" badge with ports :3002 and :8443 next to result links](<Screenshots/Screenshot 2026-12-25 193352.png>)

Search results page showing the visit-status badge ("تمت الزيارة") with the port number next to the result links, preserving RTL/LTR direction isolation.

## Search (IP / Port / URL)

- Query by IP fragment, exact port (`:84`, `port:84`, `84`), IPv6 brackets `[2001:db8::1]`, or full URL/path.
- `filterRecords(records, query)` sorts by lastVisited desc, applies quick filter (multi-port, private, all), returns matches.
- Results show host, ports, visit count, paths; empty state "لا توجد نتائج مطابقة".

## Export / Import (JSON / CSV)

- `exportBackupJson` → downloadable `netpro-url-YYYY-MM-DD.json`.
- `exportBackupCsv` → tab-separated rows; escapes CSV formula injection (`escapeCsvCell`).
- `importJsonText` parses JSON, validates schema/type/bounds, runs `importRecords`, reports imported/rejected.
- File input limited to 5 MiB; non-array payloads rejected gracefully.

## Building Chromium / Firefox

```bash
npm run build:chromium   # dist/chromium
npm run build:firefox     # dist/firefox
```
Both produce manifest.json, background/index.js/content/search-injector.js/popup/*, fonts, popup assets, and icon files.

## Verification Gates

- `npm run typecheck` → zero errors.
- `npm run lint` → zero errors.
- `npm test` → 175 passed across 7 test files (170+ coverage on changed logic).
- No `*.pem` in `dist/` or `releases/`.
- No `innerHTML`/`outerHTML`/`insertAdjacentHTML` in source TS files.

## Releases

- `releases/netpro-url-chromium.zip` (13 files, ~111 KB)
- `releases/netpro-url-firefox.xpi` (13 files, ~112 KB)
- Optional `SHA256SUMS.txt`:
  ```
  sha256sum releases/netpro-url-chromium.zip
  sha256sum releases/netpro-url-firefox.xpi
  ```

## Signing & Crx

- Signed `.crx` requires `CHROME_BIN` + `PRIVATE_KEY_PATH`; otherwise skipped gracefully.

## Quick Summary (v0.1.1)

An offline-first, lightweight, 100% local Chrome/Firefox extension with interactive Google SVG icons, full RTL support, IP/port/URL search, organized export/import with Formula Injection protection, bundled Cairo fonts, and both Manifest V3 builds plus packaged ZIP/XPI distributions. 175 unit tests pass; zero external network calls or telemetry.
