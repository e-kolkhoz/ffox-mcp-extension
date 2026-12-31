# Spec: Firefox tab for the assistant

Version 0.6.1. Russian mirror: [SPEC.ru.md](SPEC.ru.md).

## 1. Principle

Maximum convenience at controlled risk. The product must be simple on
the outside (two checkboxes) and simple on the inside (small code that
can be read in an evening). We can always complicate later; we start
with the smallest thing that is still honest about its risks.

## 2. How it is used

- The user clicks the toolbar icon on the tab they want to share. The
  extension popup shows three checkboxes: reading, «Ассистент видит
  снимки страницы» (page screenshots) and «Ассистент сам управляет
  сайтом» (site management). Screenshots and management each depend
  on reading alone: ticking either one while reading is off enables
  reading with it but never the other; unticking either leaves the
  rest as it is; unticking reading ends everything. The screenshot
  checkbox carries a fixed warning that the picture shows the page
  as on the screen, hidden words included. It also shows when the assistant
  last read the page and warns when the helper program is not
  connected.
- The first time on each site Firefox itself asks for the site
  permission (`http://site/*`/`https://site/*`) and remembers it; it
  can be removed later in `about:addons`. The extension never removes
  that permission itself.
- While a tab is shared, a `ВКЛ` badge sits on its toolbar icon.
- Its page favicon is replaced too: an amber triangle with `!`
  while read-only, a red one while management is on, including on
  inactive tabs; the original icon is restored when access ends.
  It is just a page icon, not a browser security or activity
  indicator, needs no extra permission, and a site can overwrite its
  icon at any time. Disabling or reloading the extension can
  leave the mark until the page is refreshed; the grant itself
  is gone either way.
- Access lasts until the checkbox is cleared, the tab is closed, the
  tab leaves the site, Firefox restarts, the user picks «Отключить
  везде», or the Firefox site permission is removed. Reloads and
  navigation inside the same site keep access.

## 3. Access rules

- Off by default. Access means one tab plus one exact site (scheme,
  host and port — a different port is a different site).
- Reading, screenshots and management are separate checkboxes;
  screenshots and management each require reading to be on, and
  neither one implies the other. Screenshots change neither the
  badge nor the tab-icon mark.
- The popup only enables access for the site it displays: a stale
  popup left over from another site cannot grant it.
- An MCP call can never grant or widen access; it can only use a tab
  the user already shares.
- Grants live in memory only — Firefox restart drops everything.
- Private windows are not supported (`incognito: not_allowed`).

## 4. What the assistant gets

- The filtered markup of the current page: no scripts, styles,
  templates, comments, form values, `data-*` attributes, event
  handlers, link query strings and fragments, foreign markup
  (SVG/MathML), or editable content. Only the main document's light
  DOM — no iframes, no shadow roots. The filter is a privacy aid, not
  a security verdict.
- At most 512 KiB per snapshot (`truncated` flags the cut). Delivered
  in 32 KiB parts: a non-null `next` offset continues the same
  snapshot; after a navigation the cached snapshot is dropped and the
  client must read from the start again.
- `list_tabs` — the shared tabs: tab id, site, masked title, whether
  management is allowed (`control`; `clicks` is kept as a
  compatibility alias).
- `screenshot` — the visible part of the page as a JPEG image at
  most 1280 px wide (one corrected retry when the first capture is
  too wide or too heavy; otherwise a bounded error). Only what is on
  screen is captured; there is no full-page stitching. The image is
  the page exactly as rendered: hidden-word masking does not apply
  to it, so anything visible in the tab, secrets included, is
  visible in the image. Firefox only injects `tabs.captureTab` for
  extensions holding the literal `<all_urls>` permission, which this
  extension never requests, so capture goes through
  `captureVisibleTab`: only the active tab of its window can be
  captured (an inactive target is refused outright, never confused
  with the front tab), and Firefox ties the `activeTab` permission
  to the document — after a reload or same-site navigation the
  capture fails with a bounded error until the user clicks the
  toolbar button again. `tabs.captureTab` is still preferred when
  present. The exact-origin grant is rechecked before and after the
  asynchronous capture.
- The popup's «Что видит ассистент» shows the masked page markup
  locally — it sends nothing and renders no metadata.
- The extension never reads cookies, site storage, browsing history,
  network requests or the current values of form fields.

## 5. Hidden words («Скрытые слова»)

A local list of `what to hide -> replacement` (default `***`), edited
on a dedicated page opened from the popup. Literal, case-insensitive,
longest match first; one pass, so replacements are never re-masked;
matches do not cross element boundaries. Applied to page data, tab
titles, sites and button/link/field labels before anything leaves the
extension. Stored only in the extension's local `storage`. It is a
masking aid, not a guarantee: a word split by markup across several
elements, or spelled differently, is not replaced.

Successful `read_page`, `list_click_targets` and `list_fields`
results, and each `list_tabs` entry, also carry `replacements`: the
exact placeholder strings the matcher inserted into that response
scope (read: whole snapshot plus site, repeated identically on every
part; targets/fields: site plus labels; a tab entry: its site plus
title). `[]` without the flag means none were emitted. The list names
only user-chosen replacement text — never the original words — and
`replacements_truncated: true` means a used value was skipped because
the shared metadata budget ran out, not necessarily that one value
was oversized. It is informational, not proof that every occurrence
of the same-looking text was hidden.

## 6. Site management

Everything below needs the «Ассистент сам управляет сайтом» checkbox.
Read-only sharing never runs management actions.

- `list_click_targets` returns the visible enabled buttons and links
  of the shared tab as `{id, kind, label}` (at most 200).
- `list_fields` returns the visible fillable text fields as
  `{id, kind: "field", label}` (at most 200): `textarea` and `input`
  of types `text`/`search`/`email`/`tel`/`url`, excluding read-only,
  disabled, hidden and credential/card `autocomplete` fields. Labels
  come from `aria-label`, an associated `label`, placeholder/title/id
  — field values are never read or returned.
- `click` and `fill_field` act on an id from the latest list.
  `scroll` takes only a direction and needs no list — but any action,
  scrolling included, invalidates the whole list: the client must
  list again before the next `click`/`fill_field`. A field id cannot
  be clicked and vice versa.
- A changed, detached or disabled element makes the id stale —
  nothing happens. Re-enabling management invalidates older ids too.
- `fill_field(tab, target, text)` sets the text (up to 4096
  characters; empty clears) through the plain value assignment and
  dispatches `input` and `change`, as a real edit would — page
  handlers see them and may send data. Multiline text only in
  `textarea`; the field's `maxlength` is honored. The `input`/`change`
  events are synthetic — the extension never focuses, presses keys or
  submits a form; the site may ignore synthetic events and Firefox
  may normalize input.
- `scroll(tab, direction)` scrolls the page itself by about one
  screen (`down`/`up`), instantly, without waiting for lazy loading;
  `scrolled: false` means the position did not change. After
  scrolling the client re-reads — the site may have rendered more.
- Links open in the same tab (a `target=_blank` link is navigated in
  place, since a scripted click cannot open a new tab and the
  assistant must stay in the shared tab).
- After a click the extension waits for the page to finish loading
  (up to about 10 s) before answering; `fill_field` and `scroll`
  acknowledge at once and promise nothing about what the site did.
- No arbitrary URLs, selectors, script evaluation or markup edits.
  An action can submit data or place an order and cannot be undone
  by the extension; `clicked`/`filled` only mean the action was sent.
  The extension cannot guarantee that a deceptively labeled field is
  not sensitive.

## 7. MCP interface

- Transport: stdio, newline-delimited JSON-RPC 2.0; version
  negotiation over the known revisions; no Streamable HTTP or SSE.
- Tools: `list_tabs`, `read_page(tab, offset?)`, `screenshot(tab)`,
  `list_click_targets(tab)`, `click(tab, target)`,
  `list_fields(tab)`, `fill_field(tab, target, text)`,
  `scroll(tab, direction)`. All reject unknown or extra arguments;
  integers reject booleans. Argument types and limits are enforced
  inside the extension too — a direct bridge call cannot bypass them.
- Results are JSON in a single text content item; `isError` carries a
  short English message, never raw browser errors. The one exception
  is `screenshot`: a success is MCP image content (`type: image`,
  base64 JPEG), never text-wrapped, and the `screenshot` tool
  description itself warns that hidden words stay visible in the
  image and that only the visible part is captured.

## 8. Local transport and trust boundary

- Firefox extension <- Native Messaging -> the native host (a generic
  relay: any `{op, ...}` request gets an id and is forwarded; the
  extension enforces the rules) <- private per-user AF_UNIX socket in
  `$XDG_RUNTIME_DIR` (macOS: `~/Library/Application
  Support/firefox-tab-mcp`, Windows: `%LOCALAPPDATA%\firefox-tab-mcp`)
  -> the MCP stdio role <- the MCP client. Both roles are one Go
  binary (`native/`, stdlib only).
- Trust is limited to the OS user. No TCP, no HTTP, no cloud. Nothing
  logs page data, URLs or payloads.
- The manifest declares
  `browser_specific_settings.gecko.data_collection_permissions` as
  `required: ["websiteContent", "browsingActivity"]` (no `optional`
  key): Mozilla counts any data handled outside the add-on or the
  local browser as transmission, the native helper is outside both,
  and passing the shared page's content and its site onward is the
  add-on's single function — so the declaration is required even
  though nothing leaves the machine by itself. The per-tab opt-in
  stays the real enforcement, and on Firefox older than 140, where
  the built-in consent prompt does not exist, the extension's own
  explicit per-tab sharing flow with the «Что видит ассистент»
  preview serves as the custom consent experience.
- Fully open source and reproducible: `go run ./tools/build` produces
  a byte-identical XPI and one helper binary per OS/arch on every run
  (sorted inputs, normalized UTF-8/LF, ZIP_STORED, fixed timestamps;
  `CGO_ENABLED=0 -trimpath`, stripped build ids). The XPI contents are
  an explicit file allowlist; the helper is Go stdlib-only (>= 1.22).

## 9. Not included yet

Key automation, arbitrary navigation, script evaluation, page
editing, iframes and rich-text editors, cross-tab automation,
persistent grants, and a signed permanent package.

## 10. Verification

- Unit tests (`tests/node/`, `native/*_test.go`,
  `tools/build/*_test.go`): the extension and protocol logic run
  against a fake DOM and a fake browser — no Firefox, no network.
- Contract tests: real subprocesses, a temporary AF_UNIX socket and
  real Native Messaging framing — still no browser, profile or
  network.
- Live check (`python3 tests/live/run.py`, needs Firefox >= 138): the
  built extension is loaded into a throwaway headless Firefox with a
  clean profile and home; the scenario clicks the real toolbar button,
  the popup and Firefox's permission question with synthesized input,
  and exercises the whole path — grant, read, hidden words, field
  filling, scrolling, clicks, same-site and cross-site navigation,
  revocation. It never touches
  the user's profile: everything lives in a temporary directory that
  is removed afterwards.
