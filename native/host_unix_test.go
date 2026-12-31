//go:build unix

// OS-level edge cases without a spawned host: real sockets, flock and
// inodes, all under a temporary directory.
package main

import (
	"bufio"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestReplyLineCapViaSocketpair(t *testing.T) {
	// a reply that would exceed MAX_REPLY_LINE becomes a safe error
	h := newNativeHost()
	huge := map[string]any{"ok": true,
		"result": string(make([]byte, maxReplyLine))}
	if len(asciiJSON(huge)) <= maxReplyLine {
		t.Fatal("fixture too small")
	}
	a, b := net.Pipe()
	defer a.Close()
	h.forwardFn = func(map[string]json.RawMessage) map[string]any {
		return huge
	}
	done := make(chan struct{})
	go func() { h.serveConn(b); close(done) }()
	if _, err := a.Write([]byte(`{"op":"list"}` + "\n")); err != nil {
		t.Fatal(err)
	}
	line, err := readLine(bufio.NewReader(a), maxReplyLine+64)
	if err != nil {
		t.Fatal(err)
	}
	var reply map[string]any
	if json.Unmarshal(line, &reply) != nil {
		t.Fatal("bad reply line")
	}
	if reply["ok"] != false || reply["error"] != "reply too large" {
		t.Fatalf("reply: %v", reply)
	}
	<-done
	b.Close()
}

func TestLockRefusesSymlink(t *testing.T) {
	d := t.TempDir()
	real := filepath.Join(d, "real.lock")
	if err := os.WriteFile(real, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(d, lockBasename)
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	if _, err := acquireLock(link); err == nil {
		t.Fatal("symlinked lock accepted")
	}
	data, _ := os.ReadFile(real)
	if string(data) != "x" {
		t.Fatal("symlink target touched")
	}
}

func TestLockAcquiresOwnedFile(t *testing.T) {
	d := t.TempDir()
	f, err := acquireLock(filepath.Join(d, lockBasename))
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
}

func TestSetupListenerRefusesNonSocket(t *testing.T) {
	d := t.TempDir()
	path := filepath.Join(d, socketBasename)
	if err := os.WriteFile(path, []byte("not a socket"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := newNativeHost()
	if err := h.setupListener(path); err == nil {
		t.Fatal("non-socket path accepted")
	}
}

func TestCleanupRemovesOnlyOwnInode(t *testing.T) {
	d := t.TempDir()
	path := filepath.Join(d, socketBasename)
	h := newNativeHost()
	if err := h.setupListener(path); err != nil {
		t.Fatal(err)
	}
	// replace path content: cleanup must leave the impostor alone
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("impostor"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.cleanup()
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "impostor" {
		t.Fatal("impostor removed")
	}
}

func TestCleanupRemovesOwnSocket(t *testing.T) {
	d := t.TempDir()
	path := filepath.Join(d, socketBasename)
	h := newNativeHost()
	if err := h.setupListener(path); err != nil {
		t.Fatal(err)
	}
	h.cleanup()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("socket left behind")
	}
}
