// Shared constants and helpers for the local bridge.
//
// Trust is limited to the OS user: the bridge is a single AF_UNIX
// socket inside a private runtime directory. No TCP, no HTTP, no
// cloud relay. Diagnostics go to stderr only and never carry page
// data, URLs or payloads.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"time"
	"unicode/utf8"
)

const extensionID = "firefox-tab-mcp@e-kolkhoz.github.io"
const hostName = "firefox_tab_mcp"
const socketBasename = "firefox-tab-mcp.sock"
const lockBasename = "firefox-tab-mcp.lock"

const maxRequestLine = 64 * 1024
const maxReplyLine = 1024 * 1024
const maxNMFrame = 1024 * 1024
const maxStdinLine = 256 * 1024
const maxID = 256

var ioTimeout = envDuration("FTM_IO_TIMEOUT", 30)
var connectTimeout = envDuration("FTM_CONNECT_TIMEOUT", 5)

func envDuration(name string, def float64) time.Duration {
	v, err := strconv.ParseFloat(os.Getenv(name), 64)
	if err != nil {
		return time.Duration(def * float64(time.Second))
	}
	return time.Duration(v * float64(time.Second))
}

func eprint(args ...any) {
	fmt.Fprintln(os.Stderr, args...)
}

func socketPath() (string, error) {
	d, err := runtimeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(d, socketBasename), nil
}

var errLineTooLong = errors.New("line too long")

// readLine returns one line without its trailing newline, or nil on
// EOF. More than limit bytes without a newline is an error, matching
// the readline(limit+1) cap used by the protocol.
func readLine(r *bufio.Reader, limit int) ([]byte, error) {
	var buf []byte
	for {
		b, err := r.ReadByte()
		if err != nil {
			if err == io.EOF && len(buf) > 0 {
				break
			}
			return nil, err
		}
		buf = append(buf, b)
		if b == '\n' || len(buf) > limit {
			break
		}
	}
	if len(buf) > limit {
		return nil, errLineTooLong
	}
	return bytes.TrimRight(buf, "\n"), nil
}

// drainLine consumes the rest of an oversized line.
func drainLine(r *bufio.Reader) {
	for {
		b, err := r.ReadByte()
		if err != nil || b == '\n' {
			return
		}
	}
}

// asciiBytes escapes every non-ASCII rune in raw JSON text as \uXXXX
// with surrogate pairs above the BMP (ensure_ascii style).
func asciiBytes(raw []byte) []byte {
	var out bytes.Buffer
	out.Grow(len(raw))
	for _, r := range string(raw) {
		switch {
		case r < utf8.RuneSelf:
			out.WriteRune(r)
		case r <= 0xFFFF:
			fmt.Fprintf(&out, `\u%04x`, r)
		default:
			r -= 0x10000
			fmt.Fprintf(&out, `\u%04x\u%04x`,
				0xD800+(r>>10), 0xDC00+(r&0x3FF))
		}
	}
	return out.Bytes()
}

// asciiJSON marshals compact ASCII-only JSON.
func asciiJSON(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return asciiBytes(bytes.TrimRight(buf.Bytes(), "\n"))
}

// intToken reports whether raw is a bare JSON integer (-?digits only;
// 1.0 and 1e2 are not ints), the JSON int vs float split.
func intToken(raw []byte) bool {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 {
		return false
	}
	if t[0] == '-' {
		t = t[1:]
	}
	if len(t) == 0 {
		return false
	}
	for _, c := range t {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}
