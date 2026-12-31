// Entry point for the single helper binary.
//
//	helper --mcp            MCP stdio role (launch via your MCP client)
//	helper --native-host    native host role (manual/test launch)
//	helper install          register this binary with Firefox
//	helper <manifest path> [extension id]
//	                        the arguments Firefox passes on native launch
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
)

func main() {
	args := os.Args[1:]
	if len(args) > 0 {
		switch args[0] {
		case "--mcp":
			os.Exit(runMCP())
		case "--native-host":
			os.Exit(runHost())
		case "install":
			os.Exit(runInstall())
		}
	}
	if len(args) > 0 {
		// Firefox launches the app as: app <manifest> <extension id>
		manifest := args[0]
		var extID string
		if len(args) > 1 {
			extID = args[1]
		}
		if strings.HasSuffix(manifest, ".json") || extID != "" {
			if extID != "" && extID != extensionID {
				eprint("native host: unexpected extension id")
				os.Exit(3)
			}
			os.Exit(runHost())
		}
	}
	eprint("usage: " + filepath.Base(os.Args[0]) +
		" --mcp | --native-host | install | " +
		"<manifest path> [extension id]")
	os.Exit(2)
}

func runMCP() int {
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() { <-sig; os.Exit(0) }()
	defer signal.Stop(sig)
	s := &mcpServer{out: bufio.NewWriter(os.Stdout)}
	return s.run()
}

func runHost() int {
	h := newNativeHost()
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sig
		// Runs the same once-guarded cleanup the normal exit uses.
		h.cleanup()
	}()
	defer signal.Stop(sig)
	if err := h.run(); err != nil {
		eprint("native host:", err)
		return 3
	}
	return 0
}

// manifestContent is the registration manifest: indented JSON,
// sorted keys, ASCII-only, trailing newline.
func manifestContent(artifact string) []byte {
	payload := map[string]any{
		"name":               hostName,
		"description":        "Local bridge between Firefox and the MCP stdio role",
		"path":               artifact,
		"type":               "stdio",
		"allowed_extensions": []string{extensionID},
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	_ = enc.Encode(payload)
	return append(asciiBytes(bytes.TrimRight(buf.Bytes(), "\n")), '\n')
}

// runInstall registers THIS executable for the current user: resolve
// symlinks, write the manifest atomically, refuse symlinks, report.
func runInstall() int {
	exe, err := os.Executable()
	if err != nil {
		eprint(err)
		return 4
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	if abs, err := filepath.Abs(exe); err == nil {
		exe = abs
	}
	dir, err := manifestDir()
	if err != nil {
		eprint(err)
		return 4
	}
	target := filepath.Join(dir, hostName+".json")
	content := manifestContent(exe)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		eprint(err)
		return 4
	}
	if st, err := os.Lstat(target); err == nil &&
		st.Mode()&fs.ModeSymlink != 0 {
		eprint("refusing to touch symlink:", target)
		return 5
	}
	if data, err := os.ReadFile(target); err == nil &&
		bytes.Equal(data, content) {
		fmt.Println("already registered:", target)
		return 0
	}
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, content, 0o644); err != nil {
		eprint(err)
		return 4
	}
	if err := os.Rename(tmp, target); err != nil {
		eprint(err)
		return 4
	}
	if err := registerNative(target); err != nil {
		eprint(err)
		return 4
	}
	fmt.Println("registered:", target)
	return 0
}
