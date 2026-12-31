# Notes for agents

Firefox extension plus a local helper that let an MCP client read —
and optionally manage (click, fill, scroll) — tabs the user
explicitly shares. The requirements
live in `SPEC.md` / `SPEC.ru.md`; keep both in sync.

## User preferences

- Talk to the user in Russian.
- The product must stay simple outside and inside: no extra UI steps,
  no speculative machinery. Prefer deleting code. Agree on a new
  capability before building it.
- UI text is Russian in plain words, no jargon (never "DOM", "origin"
  or "grant" in the interface).
- Make minimal changes; do not touch code that was not discussed.

## Commands

- Tests: `go test ./... -count=1`, `go vet ./...` and
  `node --test tests/node/` (the helper and build tool are Go in
  `native/` and `tools/build/`; Go >= 1.22, stdlib only).
- Live check in an isolated headless Firefox (never touches the user's
  browser or profile): `python3 tests/live/run.py`. Run it before
  handing a build to the user.
- Build: `go run ./tools/build` (writes `dist/`, byte-for-byte
  reproducible: the XPI plus `firefox-tab-mcp-<os>-<arch>` binaries
  for linux/darwin/windows x amd64/arm64). Register the helper once
  per user: `dist/firefox-tab-mcp-linux-amd64 install`.
- Go is not on the default PATH here: it lives in `~/.local/go/bin`
  (1.27.4, pinned for reproducible bytes — use `GOTOOLCHAIN=local`).
  Cross-compiled macOS/Windows binaries have not been run on real
  machines.

## Gotchas

- The user's Firefox loads the temporary add-on from
  `dist/firefox-tab-mcp.xpi`. Rebuild `dist/` only when a build is
  ready to hand over, then ask the user to load it again in
  `about:debugging`.
- When copying build artifacts, `firefox-tab-mcp.xpi` does NOT match
  the glob `firefox-tab-mcp-*` (no hyphen before `.xpi`). Copy it
  explicitly and always verify the XPI manifest contents afterwards.
- Never kill Firefox by name: the user's real browser is running. Kill
  only the PIDs you started.
- This machine's environment has an authenticated HTTP proxy; a test
  Firefox must be started without the proxy variables (see
  `tests/live/run.py`).
- The repository is public: never commit secrets, profiles or
  personal data; build artifacts live in releases, not in git.
