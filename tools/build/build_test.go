// Build tests: deterministic archives, the binary set and the install
// lifecycle, all under temporary dirs -- never the real HOME or
// runtime dir.
package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

func buildDir(t *testing.T, name string) string {
	t.Helper()
	out := filepath.Join(t.TempDir(), name)
	if err := build(out); err != nil {
		t.Fatalf("build: %v", err)
	}
	return out
}

var binaryNames = []string{
	"firefox-tab-mcp-linux-amd64",
	"firefox-tab-mcp-linux-arm64",
	"firefox-tab-mcp-darwin-amd64",
	"firefox-tab-mcp-darwin-arm64",
	"firefox-tab-mcp-windows-amd64.exe",
	"firefox-tab-mcp-windows-arm64.exe",
}

func TestTwoBuildsAreByteIdentical(t *testing.T) {
	d1 := buildDir(t, "b1")
	d2 := buildDir(t, "b2")
	for _, name := range append(
		[]string{xpiName}, binaryNames...) {
		b1, err := os.ReadFile(filepath.Join(d1, name))
		if err != nil {
			t.Fatal(err)
		}
		b2, err := os.ReadFile(filepath.Join(d2, name))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(b1, b2) {
			t.Fatalf("%s differs between builds", name)
		}
	}
}

func TestXPILayout(t *testing.T) {
	d := buildDir(t, "x")
	r, err := zip.OpenReader(filepath.Join(d, xpiName))
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	var names []string
	for _, f := range r.File {
		names = append(names, f.Name)
		if f.Method != zip.Store {
			t.Fatalf("%s not stored", f.Name)
		}
		if f.Modified.Year() != 1980 || f.Modified.Month() != 1 ||
			f.Modified.Day() != 1 {
			t.Fatalf("%s timestamp %v", f.Name, f.Modified)
		}
	}
	want := []string{
		"LICENSE", "background.js", "clicks.js", "document.js",
		"icon.svg", "manifest.json", "mask.js", "popup.html", "popup.js",
		"tab-icon.js", "words.html", "words.js"}
	if len(names) != len(want) {
		t.Fatalf("names: %v", names)
	}
	for i := range want {
		if names[i] != want[i] {
			t.Fatalf("names: %v", names)
		}
	}
	for _, f := range r.File {
		if f.Name != "manifest.json" {
			continue
		}
		rc, _ := f.Open()
		var m map[string]any
		if err := json.NewDecoder(rc).Decode(&m); err != nil {
			t.Fatal(err)
		}
		rc.Close()
		if m["manifest_version"] != float64(2) {
			t.Fatalf("manifest_version: %v", m)
		}
		id := m["browser_specific_settings"].(map[string]any)["gecko"].(map[string]any)["id"]
		if id != "firefox-tab-mcp@e-kolkhoz.github.io" {
			t.Fatalf("gecko id: %v", id)
		}
	}
}

func TestHelperBinariesBuilt(t *testing.T) {
	d := buildDir(t, "z")
	for _, name := range binaryNames {
		st, err := os.Stat(filepath.Join(d, name))
		if err != nil {
			t.Fatal(err)
		}
		if st.Mode()&0o111 == 0 {
			t.Fatalf("%s not executable", name)
		}
		if st.Size() == 0 {
			t.Fatalf("%s empty", name)
		}
	}
}

func helperForHost(t *testing.T, d string) string {
	t.Helper()
	name := "firefox-tab-mcp-" + runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	p := filepath.Join(d, name)
	if _, err := os.Stat(p); err != nil {
		t.Fatalf("no binary for host: %s", p)
	}
	return p
}

func TestInstallLifecycle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("install runs reg.exe on windows")
	}
	d := buildDir(t, "z")
	bin := helperForHost(t, d)
	home := t.TempDir()
	env := append(os.Environ(), "HOME="+home,
		"LOCALAPPDATA="+filepath.Join(home, "la"))
	install := func() (string, string, error) {
		var stdout, stderr bytes.Buffer
		cmd := exec.Command(bin, "install")
		cmd.Env = env
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		err := cmd.Run()
		return stdout.String(), stderr.String(), err
	}
	out, _, err := install()
	if err != nil {
		t.Fatalf("install: %v", err)
	}
	target := filepath.Join(home, ".mozilla", "native-messaging-hosts",
		"firefox_tab_mcp.json")
	if runtime.GOOS == "darwin" {
		target = filepath.Join(home, "Library",
			"Application Support", "Mozilla",
			"NativeMessagingHosts", "firefox_tab_mcp.json")
	}
	data, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if json.Unmarshal(data, &m) != nil {
		t.Fatal("manifest not JSON")
	}
	if m["name"] != "firefox_tab_mcp" || m["type"] != "stdio" {
		t.Fatalf("manifest: %s", data)
	}
	ext := m["allowed_extensions"].([]any)
	if len(ext) != 1 || ext[0] != "firefox-tab-mcp@e-kolkhoz.github.io" {
		t.Fatalf("allowed_extensions: %v", ext)
	}
	resolved, _ := filepath.EvalSymlinks(bin)
	abs, _ := filepath.Abs(resolved)
	if m["path"] != abs {
		t.Fatalf("path %v != %s", m["path"], abs)
	}
	if !bytes.HasSuffix(data, []byte("}\n")) {
		t.Fatal("manifest missing trailing newline")
	}
	_ = out

	// idempotent rerun
	out, _, err = install()
	if err != nil || !bytes.Contains(
		[]byte(out), []byte("already")) {
		t.Fatalf("idempotent rerun: %v %q", err, out)
	}

	// a different regular file is replaced (upgrade path)
	if err := os.WriteFile(target,
		[]byte(`{"changed": true}`), 0o644); err != nil {
		t.Fatal(err)
	}
	out, _, err = install()
	if err != nil {
		t.Fatalf("replace failed: %v", err)
	}
	data, _ = os.ReadFile(target)
	var m2 map[string]any
	if json.Unmarshal(data, &m2) != nil || m2["changed"] != nil {
		t.Fatal("different file not replaced")
	}
}

func TestInstallRefusesSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("install runs reg.exe on windows")
	}
	d := buildDir(t, "z")
	bin := helperForHost(t, d)
	home := t.TempDir()
	dir := filepath.Join(home, ".mozilla", "native-messaging-hosts")
	if runtime.GOOS == "darwin" {
		dir = filepath.Join(home, "Library", "Application Support",
			"Mozilla", "NativeMessagingHosts")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "firefox_tab_mcp.json")
	decoy := filepath.Join(home, "decoy.json")
	if err := os.WriteFile(decoy, []byte(`{"decoy": 1}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(decoy, target); err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd := exec.Command(bin, "install")
	cmd.Env = append(os.Environ(), "HOME="+home,
		"LOCALAPPDATA="+filepath.Join(home, "la"))
	cmd.Stderr = &stderr
	if err := cmd.Run(); err == nil {
		t.Fatal("symlink accepted")
	}
	st, err := os.Lstat(target)
	if err != nil || st.Mode()&os.ModeSymlink == 0 {
		t.Fatal("symlink not left intact")
	}
	data, _ := os.ReadFile(decoy)
	if string(data) != `{"decoy": 1}` {
		t.Fatal("decoy touched")
	}
}
