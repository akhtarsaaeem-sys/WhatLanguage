# WhatLanguage

WhatLanguage is a Chrome (Manifest V3) extension that automatically translates every web page you visit into a randomly chosen language from your enabled list. Reload a page (or reroll from the popup) and it picks again, avoiding recent languages when possible.

## Install

1. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder (`WhatLanguage`).
3. Reload any tabs that were already open so the content script attaches.
4. Visit a normal `http`/`https` page — it is translated automatically. Pin the extension to open its popup.

## Using it

- **Popup:** shows the current target language, translation progress, and segment count. It clearly distinguishes **Translating**, **Fully translated**, **Partially translated**, and **Translation failed** (with details for failed segments); reroll remains available even when some segments fail. From here you can reroll the language, switch between **Show original** and **Show translation**, toggle automatic translation on/off, quick-allow an excluded site, and open settings.
- **Settings:** enable/disable any of the 112 languages (search, Select all/Deselect all), managed in five browsing groups (European, Asian, Middle Eastern, African, Other). Groups are only for organizing the grid and never affect the odds: every enabled language has the same probability, and the previous language is avoided when more than one is enabled. Manage excluded websites (subdomains included), toggle dynamic-content translation and avoid-repeat, and pick a translation service.
- Everything is stored in `chrome.storage.local` and survives browser restarts.

## What gets translated

Headings, paragraphs, lists, navigation, buttons, links, nested inline elements, image `alt` text, placeholders, `aria-label`/`title` attributes, button input values, visible content inside `aria-hidden` wrappers, inline SVG text/`tspan`/`title`/`desc`, and open shadow DOM trees (including nested open shadow roots). Open shadow roots attached after page load are discovered too. Content added later by SPAs, infinite feeds, client-side navigation, dynamic DOM insertions, or attribute updates is picked up automatically while dynamic translation is enabled.

Left untouched on purpose: code blocks and inline code (`pre`, `code`, `kbd`, `samp`, `var`, common code editors), user-typed text (`textarea`, text inputs, `contenteditable`, `role=textbox`), URLs, email addresses, standalone handles/paths/versions/filenames, `hidden`/`inert` content, and `translate="no"`/`.notranslate`/`data-no-translate` content. Content inside hidden or inert containers is translated once it becomes visible, and already-translated content is restored to its original text when its container becomes hidden or marked no-translate. Existing DOM nodes are edited in place rather than wrapped, so layouts and event listeners are preserved.

## Translation services, speed and failures

WhatLanguage uses free, keyless public services — there is no paid API, account, or subscription:

- **Google Translate web endpoint** (`clients5.google.com`, unofficial): batched POST requests (up to 64 segments per batch), with a small bounded retry for empty slots. Used first in **Automatic** mode.
- **MyMemory** (`api.mymemory.translated.net`, free API): per-segment GET requests. Used as the fallback in **Automatic** mode, or directly if selected.

Translation starts early: content scripts run at `document_start`, translate content progressively as the HTML parser adds it, and cached segments are applied immediately. On a page with both cached and uncached text, cached segments update without waiting for the provider; only uncached segments wait for the network. Speed also comes from batching, a few concurrent batches, prioritizing visible/nearby page content first while still translating the whole page progressively, and a persistent local translation cache keyed by target language + original text. Cached translations are reused across tabs, sites, reloads, rerolls and Show translation/original toggles; only successful non-empty results are cached, bounded to 4000 entries / 600,000 characters. Provider traffic across all tabs is concurrency-limited so the free endpoints are not overloaded.

You can also force either service in Settings. If a service fails or hits its free quota, failed segments keep their original text instead of being shown as translated. Transient errors (network/timeout/rate limit/unavailable/bad response) get a small bounded number of retries with backoff; permanent errors stop immediately and are not retried. The popup reports **Partially translated** when some segments succeeded and **Translation failed** when none did; **Automatic** mode falls back to MyMemory when Google fails. MyMemory's anonymous quota is small, so Google is the practical default.

**Privacy:** page text (and only the text segments/attributes listed above) is sent to Google and/or MyMemory for translation, and successful translations are stored locally in the extension's cache. Do not use it on pages whose text must not leave your machine. The Google endpoint is an unofficial web endpoint, not a contracted API — it can change or be rate-limited at any time. This project is not affiliated with Google or MyMemory.

## Permissions

- `storage` — save settings locally and keep per-tab state in session storage.
- `activeTab` — popup actions on the tab you are viewing (e.g. reload, read its URL).
- Host permissions for the two translation endpoints only.
- Content scripts run on `http://*/*` and `https://*/*` (including frames) to read and translate page text.

## Notes and limits

- Works in current Chrome/Edge (Chromium 102+). It is not a Firefox add-on.
- Closed shadow roots, cross-origin iframes the browser blocks, and pages where Chrome forbids extensions (e.g. `chrome://`, the Chrome Web Store) are not translated; restricted pages show a clear notice.
- Translation of very large pages takes time; visible content is prioritized first, progress is shown live in the popup, and partial failures are reported honestly. Very dynamic sites may keep adding new text after the first pass; dynamic translation picks those up when enabled.
- On a first visit with no cached text, the remaining delay is mostly the translation service's own response time; WhatLanguage does not hide uncached text or block the page waiting for it.
- The random picker uses `crypto.getRandomValues` with unbiased rejection sampling so every enabled language has equal probability. The catalog groups are presentation-only.
- Machine translation is imperfect, brand names/proper nouns may remain in English, and the unofficial Google endpoint can occasionally rate-limit or return odd scripts.
