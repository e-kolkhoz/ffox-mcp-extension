// Build tool: deterministic XPI plus one helper binary per OS/arch.
//
//	go run ./tools/build [--out DIR]
//
// The XPI is a ZIP with fixed timestamps and byte-for-byte stable
// layout. Helper binaries are cross-compiled with CGO off and
// stripped build metadata.
package main

import (
	"bytes"
	"encoding/binary"
	"flag"
	"fmt"
	"hash/crc32"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"unicode/utf8"
)

const xpiName = "firefox-tab-mcp.xpi"

// Explicit payload allowlist: only these source files ship.
// Pairs are XPI entry name and source path relative to the repo root.
var xpiFiles = [][2]string{
	{"LICENSE", "LICENSE"},
	{"background.js", "extension/background.js"},
	{"clicks.js", "extension/clicks.js"},
	{"document.js", "extension/document.js"},
	{"icon.svg", "extension/icon.svg"},
	{"manifest.json", "extension/manifest.json"},
	{"mask.js", "extension/mask.js"},
	{"popup.html", "extension/popup.html"},
	{"popup.js", "extension/popup.js"},
	{"tab-icon.js", "extension/tab-icon.js"},
	{"words.html", "extension/words.html"},
	{"words.js", "extension/words.js"},
}

var targets = [][2]string{
	{"linux", "amd64"},
	{"linux", "arm64"},
	{"darwin", "amd64"},
	{"darwin", "arm64"},
	{"windows", "amd64"},
	{"windows", "arm64"},
}

func repoRoot() string {
	_, f, _, _ := runtime.Caller(0)
	return filepath.Dir(filepath.Dir(filepath.Dir(f)))
}

func normalizedBytes(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if !utf8.Valid(data) {
		return nil, fmt.Errorf("not UTF-8: %s", path)
	}
	data = bytes.ReplaceAll(data, []byte("\r\n"), []byte("\n"))
	data = bytes.ReplaceAll(data, []byte("\r"), []byte("\n"))
	return data, nil
}

// deterministicZIP writes the established byte-for-byte layout:
// local header + data, central directory, EOCD; ZIP_STORED, fixed
// 1980-01-01 date, create_system 3, mode 0644, no extras/descriptors.
func deterministicZIP(items [][2][]byte) []byte {
	const (
		dosTime = 0x0000
		dosDate = (0 << 9) | (1 << 5) | 1 // 1980-01-01
	)
	var out, central bytes.Buffer
	offsets := make([]uint32, len(items))
	for i, it := range items {
		name, data := it[0], it[1]
		crc := crc32.ChecksumIEEE(data)
		offsets[i] = uint32(out.Len())
		h := make([]byte, 30)
		binary.LittleEndian.PutUint32(h[0:], 0x04034b50)
		binary.LittleEndian.PutUint16(h[4:], 20) // version needed
		binary.LittleEndian.PutUint16(h[6:], 0)  // flags
		binary.LittleEndian.PutUint16(h[8:], 0)  // ZIP_STORED
		binary.LittleEndian.PutUint16(h[10:], dosTime)
		binary.LittleEndian.PutUint16(h[12:], dosDate)
		binary.LittleEndian.PutUint32(h[14:], crc)
		binary.LittleEndian.PutUint32(h[18:], uint32(len(data)))
		binary.LittleEndian.PutUint32(h[22:], uint32(len(data)))
		binary.LittleEndian.PutUint16(h[26:], uint16(len(name)))
		binary.LittleEndian.PutUint16(h[28:], 0) // extra len
		out.Write(h)
		out.Write(name)
		out.Write(data)
	}
	cdStart := out.Len()
	for i, it := range items {
		name, data := it[0], it[1]
		crc := crc32.ChecksumIEEE(data)
		c := make([]byte, 46)
		binary.LittleEndian.PutUint32(c[0:], 0x02014b50)
		binary.LittleEndian.PutUint16(c[4:], (3<<8)|20) // made by unix
		binary.LittleEndian.PutUint16(c[6:], 20)
		binary.LittleEndian.PutUint16(c[8:], 0)
		binary.LittleEndian.PutUint16(c[10:], 0)
		binary.LittleEndian.PutUint16(c[12:], dosTime)
		binary.LittleEndian.PutUint16(c[14:], dosDate)
		binary.LittleEndian.PutUint32(c[16:], crc)
		binary.LittleEndian.PutUint32(c[20:], uint32(len(data)))
		binary.LittleEndian.PutUint32(c[24:], uint32(len(data)))
		binary.LittleEndian.PutUint16(c[28:], uint16(len(name)))
		// extra/comment/disk/int-attr stay zero
		binary.LittleEndian.PutUint32(c[38:], (0o644&0xFFFF)<<16)
		binary.LittleEndian.PutUint32(c[42:], offsets[i])
		central.Write(c)
		central.Write(name)
	}
	out.Write(central.Bytes())
	e := make([]byte, 22)
	binary.LittleEndian.PutUint32(e[0:], 0x06054b50)
	binary.LittleEndian.PutUint16(e[8:], uint16(len(items)))
	binary.LittleEndian.PutUint16(e[10:], uint16(len(items)))
	binary.LittleEndian.PutUint32(e[12:], uint32(central.Len()))
	binary.LittleEndian.PutUint32(e[16:], uint32(cdStart))
	out.Write(e)
	return out.Bytes()
}

func collect(root string, files [][2]string) ([][2][]byte, error) {
	var items [][2][]byte
	for _, file := range files {
		name, rel := file[0], file[1]
		data, err := normalizedBytes(filepath.Join(root, rel))
		if err != nil {
			return nil, fmt.Errorf(
				"required build input missing or invalid: %s (%v)",
				rel, err)
		}
		items = append(items, [2][]byte{[]byte(name), data})
	}
	sort.Slice(items, func(i, j int) bool {
		return string(items[i][0]) < string(items[j][0])
	})
	return items, nil
}

func goBin() (string, error) {
	if p, err := exec.LookPath("go"); err == nil {
		return p, nil
	}
	home, _ := os.UserHomeDir()
	p := filepath.Join(home, ".local", "go", "bin", "go")
	if _, err := os.Stat(p); err == nil {
		return p, nil
	}
	return "", fmt.Errorf("go toolchain not found on PATH or ~/.local/go")
}

func buildHelpers(root, out string) error {
	gob, err := goBin()
	if err != nil {
		return err
	}
	for _, t := range targets {
		goos, goarch := t[0], t[1]
		name := fmt.Sprintf("firefox-tab-mcp-%s-%s", goos, goarch)
		if goos == "windows" {
			name += ".exe"
		}
		dst := filepath.Join(out, name)
		cmd := exec.Command(gob, "build", "-trimpath",
			"-buildvcs=false", "-ldflags", "-s -w -buildid=",
			"-o", dst, "./native")
		cmd.Dir = root
		cmd.Env = append(os.Environ(),
			"GOOS="+goos, "GOARCH="+goarch, "CGO_ENABLED=0",
			"GOTOOLCHAIN=local")
		if b, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("go build %s/%s: %v\n%s",
				goos, goarch, err, b)
		}
		if err := os.Chmod(dst, 0o755); err != nil {
			return err
		}
		fmt.Println("built", dst)
	}
	return nil
}

func build(out string) error {
	if err := os.MkdirAll(out, 0o755); err != nil {
		return err
	}
	root := repoRoot()
	items, err := collect(root, xpiFiles)
	if err != nil {
		return err
	}
	xpi := filepath.Join(out, xpiName)
	if err := os.WriteFile(xpi, deterministicZIP(items), 0o644); err != nil {
		return err
	}
	fmt.Println("built", xpi)
	return buildHelpers(root, out)
}

func main() {
	out := flag.String("out",
		filepath.Join(repoRoot(), "dist"), "output directory")
	flag.Parse()
	if err := build(*out); err != nil {
		fmt.Fprintln(os.Stderr, "build:", err)
		os.Exit(1)
	}
}
