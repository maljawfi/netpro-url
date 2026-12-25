# AGENTS.md — netpro-url

## Scope & Boundaries
- Target browsers: Chrome, Brave (`dist/chromium`, MV3) and Firefox (`dist/firefox`) from a single TypeScript codebase using `webextension-polyfill`.
- Allowed edit areas: `manifests/`, `src/`, `tests/`, `package.json`, `tsconfig.json`, and build configs. Do not add unrelated backend services or cloud telemetry.
- Matching rule: Index by `hostname` (IPv4, IPv6 normalized without brackets, or domain). Distinguish exact port match (`✓ تمت الزيارة (:84)`) vs same host on a different port (`⚠ نفس الـ IP (زُرت سابقاً: :84)`).
- Incognito / Private mode: Respect `incognito` settings in manifests and keep manual browser-toggle instructions accurate; never claim automatic bypass of user privacy settings.

## Local Storage Standards
- Zero external network calls for tracking or matching; 100% local persistence via `IndexedDB` (with safe fallback/schema checks).
- Guard `webNavigation.onCommitted` to `frameId === 0` and `http:`/`https:` schemes only.
- Private/loopback IP filtering (`127.0.0.1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, link-local) must be configurable via a toggle rather than hardcoded silently.
- Validate imported JSON backups strictly (schema, types, bounds) and reject malformed payloads without throwing unhandled exceptions.

## Content & UI Standards
- No `innerHTML`, `outerHTML`, or `insertAdjacentHTML` in source code; build all SVG icons with `createElementNS` only. No CDN references or external telemetry.
- Content scripts must be idempotent, debounced via `MutationObserver`, and XSS-safe with untrusted URLs.
- Local fonts (Cairo) only; no remote font imports.

## Build & Packaging Artifacts
- Build outputs: `dist/chromium` and `dist/firefox` (each contains `manifest.json`, `background/`, `content/`, `popup/`, `fonts/`, and `icons/`).
- Distribution artifacts: `releases/netpro-url-chromium.zip`, `releases/netpro-url-firefox.xpi`, and optional `SHA256SUMS.txt`.
- Manual pages: `README.ar.md` (Arabic) and `README.en.md` (English). `README.md` is a short landing page linking to both.

## Verification Gates (Blocking)
- Typecheck & lint: zero errors on all touched files.
- Build: both `dist/chromium` and `dist/firefox` must compile cleanly with valid `manifest.json`.
- Tests: unit tests must pass (minimum 70% coverage on changed logic files), explicitly covering `http://15.161.185.20:84/` vs `http://15.161.185.20:8787/v1`, IPv6 hosts, and private-IP filters.
- Content script safety: idempotent markers (`data-ip-tracker-marked`), debounced `MutationObserver`, no XSS via `innerHTML` with untrusted URLs.
- Final report must list: changed files, summary, exact verification commands & outputs, docs/manual steps, and remaining risks. No vague claims like "worked locally".
