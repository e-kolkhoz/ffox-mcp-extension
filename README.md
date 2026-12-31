# Firefox Tab for the Assistant (MCP)

Let a local MCP client read the filtered markup of a Firefox tab the
user explicitly shares, and — optionally — manage it: click its
buttons and links, fill text fields and scroll the page.
Draft release: temporary, self-built extension; in-memory grants only.
See `SPEC.md` ([Russian](SPEC.ru.md)) for the full requirements.
Русский пользовательский гид — [README.ru.md](README.ru.md), как
публиковать — [PUBLISHING.ru.md](PUBLISHING.ru.md).
License: [MIT](LICENSE).

## Status

Automated coverage is all local: Node `vm`-based fake-DOM and
fake-browser unit tests, in-process Go protocol edge-case tests,
subprocess contract checks over a real `$XDG_RUNTIME_DIR` AF_UNIX
socket and real Native Messaging framing (these use only a temporary
runtime dir and no browser, profile, or network), plus a live
end-to-end check that drives a real, isolated headless Firefox with a
throwaway profile and home.

## Layout

- `extension/` — MV2 extension: persistent background (`background.js`),
  page filter (`document.js`), management actions (`clicks.js`), word
  masking (`mask.js`), the tab favicon marker (`tab-icon.js`),
  the toolbar popup (`popup.html`/`popup.js`) and
  the hidden-words page (`words.html`/`words.js`).
- `native/` — Go sources (stdlib only, >= 1.22) for the single local
  helper: `--mcp` stdio role, `--native-host` Native Messaging role
  (a generic relay) and `install`.
- `tools/build/` — the deterministic build tool (`go run ./tools/build`).
- `tests/` — Go tests live next to the code; `tests/node/` — Node
  test files; `tests/live/` — the isolated-Firefox live check.

## Build

```
go run ./tools/build                    # writes dist/
# byte-for-byte reproducible:
go run ./tools/build --out /tmp/b2
cmp dist/firefox-tab-mcp.xpi /tmp/b2/firefox-tab-mcp.xpi
cmp dist/firefox-tab-mcp-linux-amd64 /tmp/b2/firefox-tab-mcp-linux-amd64
```

Build inputs are an explicit allowlist: `LICENSE` (repo root),
`manifest.json`, `background.js`, `document.js`, `clicks.js`, `mask.js`,
`tab-icon.js`, `popup.html`, `popup.js`, `words.html`, `words.js`,
`icon.svg` (extension) plus the Go sources in `native/`. No
dependencies, no network. Building needs Go >= 1.22 and produces one
helper binary per OS/arch: `firefox-tab-mcp-<os>-<arch>` for
linux/darwin/windows x amd64/arm64 (`.exe` on Windows). Runtime needs
only the matching binary and Firefox >=138 — no interpreter.
The macOS and Windows binaries are cross-compiled and have not yet
been run on real machines.

## Install

1. Native host (once, per user):

   ```
   dist/firefox-tab-mcp-linux-amd64 install
   ```

   This writes `firefox_tab_mcp.json` pointing at the absolute path of
   that very binary (symlinks resolved) into the per-user manifest
   directory: `~/.mozilla/native-messaging-hosts/` on Linux,
   `~/Library/Application Support/Mozilla/NativeMessagingHosts/` on
   macOS, `%LOCALAPPDATA%\firefox-tab-mcp\` plus an HKCU registry
   entry on Windows. Re-running prints `already registered` for
   identical content, replaces a different manifest and refuses to
   touch a symlink. **If you move or delete `dist/`, the old manifest
   still points at the stale path — inspect the file above, remove or
   update it yourself, then re-run `install` from the new location.**
2. Extension (temporary, per session):
   `about:debugging` -> **This Firefox** -> **Load Temporary Add-on**
   -> pick `dist/firefox-tab-mcp.xpi` (or `extension/manifest.json`
   when developing from source). To reload after edits:
   about:debugging -> the extension -> **Reload**. Nothing survives a
   browser restart; grants are in-memory only.

## Use

The popup UI is in Russian; the labels below match it exactly.

1. Open a normal http(s) page and click the extension's toolbar button
   (**Вкладка для ассистента**). If the icon is not pinned, find it in
   the Firefox extensions menu (the puzzle icon at the top right) and
   pin it. Service pages the extension cannot read show
   «Эту страницу читать нельзя.».
2. Tick **Ассистент читает эту вкладку**. The first time on each site,
   Firefox itself asks for the site permission and remembers it
   (`about:addons` can remove it later). The toolbar badge shows
   **ВКЛ**, and the tab icon becomes an amber triangle with `!`.
3. Tick **Ассистент видит снимки страницы** if the assistant may
   take screenshots of the visible page area. The fixed warning under
   it is literal: the picture shows the page as on the screen, hidden
   words included. Screenshots change neither the badge nor the tab
   icon. See the `screenshot` tool notes below for the front-tab and
   reload limits.
4. Tick **Ассистент сам управляет сайтом** if the assistant may
   manage the page (the warning «Может нажимать, заполнять поля и
   прокручивать. Действия могут отправить данные или оформить
   заказ.» is displayed under it). The badge turns amber, the tab
   icon becomes a red triangle with `!`, and the tooltip says the
   assistant may read and manage the site.
5. «Что видит ассистент» expands to the exact data the client would
   get — it sends nothing. «Скрытые слова» opens the word-masking
   page. «Отключить везде» drops every open access. When the helper
   is unreachable, a warning line appears («Нет связи с
   программой-помощником.» or «Firefox не нашёл программу-помощник…»
   with the `install` hint); the popup retries the connection
   automatically on every open.
6. Ask your MCP client to use the page. Reads and actions happen
   only on MCP requests while access is on.

Access ends when the checkbox is cleared, the tab closes or leaves
the site (scheme+host+port), Firefox restarts, «Отключить везде» is
used, or the Firefox site permission is removed. Reloads and
navigation inside the same site keep it.

## MCP client configuration

Launch the local stdio role; any MCP client that can run a local
server over stdio works:

```json
{
  "mcpServers": {
    "firefox-tab": {
      "command": "/ABSOLUTE/PATH/dist/firefox-tab-mcp-linux-amd64",
      "args": ["--mcp"]
    }
  }
}
```

(Or `go run /ABSOLUTE/PATH/native --mcp` when running from source.)

Tools: `list_tabs`, `read_page(tab, offset?)`, `screenshot(tab)`,
`list_click_targets(tab)`, `click(tab, target)`, `list_fields(tab)`,
`fill_field(tab, target, text)`, `scroll(tab, direction)`.
`screenshot` returns MCP image content: a JPEG of the visible part of
the page, at most 1280 px wide. The image is the page exactly as on
the screen — hidden-word masking does not apply to it. Capture needs
the «Ассистент видит снимки страницы» checkbox and works only for the
front tab; after a reload or navigation it fails until the user
clicks the toolbar button again (Firefox ties the activeTab capture
permission to the document, and `tabs.captureTab` exists only for
`<all_urls>` extensions, which this one never is).
`read_page`, `list_click_targets`, `list_fields` and each `list_tabs`
entry also return `replacements`: the exact placeholder strings the
«Скрытые слова» rules inserted (`[]` without the flag if none;
`replacements_truncated: true` if a used value did not fit the
metadata budget). For `read_page` the list covers the whole snapshot
and repeats on every chunk. It lists what was emitted, never the
hidden originals.
Supported/tested
protocol revisions: `2025-11-25`, `2025-06-18`, `2025-03-26`,
`2024-11-05`. Streamable HTTP and SSE are out of scope.

## Limits

- Temporary add-on only: nothing is signed or published; reload it per
  session via about:debugging.
- Grants are in-memory: restart, tab close, navigation to a different
  site (including a port change), losing the Firefox site permission,
  or «Отключить везде» ends them.
- One snapshot per grant, max 512 KiB (flagged `truncated`), served
  to MCP in 32 KiB parts continued by `offset`; after a navigation
  the client reads from the start again.
- The filter removes scripts, styles, handlers, `data-*`, form
  values, foreign markup, editable content and link queries/fragments,
  but it is not a security verdict: secrets can remain in text, ids
  or paths. Check «Что видит ассистент» before sharing.
- «Скрытые слова» masks literals case-insensitively (longest first)
  in page data, titles, sites and labels; it is a masking aid, not a
  guarantee.
- `click`/`fill_field` need an id from the latest list; `scroll`
  needs none, but any action consumes the listed batch — the next
  `click`/`fill_field` needs a fresh list. Field values are never
  read; fills run page `input`/`change` handlers. An action can
  submit data or place an order and cannot be undone by the
  extension.
- The bridge trusts only the OS user: an AF_UNIX socket at
  `$XDG_RUNTIME_DIR/firefox-tab-mcp.sock` (private runtime dir;
  macOS: `~/Library/Application Support/firefox-tab-mcp/`,
  Windows: `%LOCALAPPDATA%\firefox-tab-mcp\`), guarded by a file
  lock. No TCP, HTTP listener, or cloud relay.
- Local transport is not local inference: your MCP client may forward
  tool results to its model provider.
- No telemetry, no runtime downloads, no silent installs.

## Verify

Tests (no browser, no network; the subprocess contract checks use a
temporary AF_UNIX socket and real Native Messaging framing only):

```
go test ./... -count=1
go vet ./...
node --test tests/node/
```

Live check in a real, isolated Firefox (needs Firefox >= 138 on PATH;
runs headless with a throwaway profile, home and runtime dir, and
never touches your own browser or profile):

```
python3 tests/live/run.py
```

Smoke test without a browser: `dist/firefox-tab-mcp-linux-amd64 --mcp`
answers `initialize` and `tools/list` with Firefox down; `tools/call`
returns a tool `isError` saying the bridge is unavailable.
`dist/firefox-tab-mcp-linux-amd64 --native-host` runs the host role
manually for socket-level checks.

## Support

If the project is useful to you:
[![Boosty — support](https://img.shields.io/badge/Boosty-support-orange)](https://boosty.to/e-kolkhoz)
— https://boosty.to/e-kolkhoz
