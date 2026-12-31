// Native Messaging host role.
//
// Launched by Firefox (manifest type stdio) or manually via
// --native-host. Runs the AF_UNIX listener the MCP side connects to.
// For each bridge connection it accepts one bounded newline-delimited
// JSON request, forwards it to the extension as a Native Messaging
// frame (on stdout) with a generated id, waits for the correlated
// reply (on stdin) and writes back one JSON line. It never creates
// grants and never logs payloads.
package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"sync"
	"time"
)

// pendingReply is one in-flight request awaiting a correlated
// Native Messaging reply.
type pendingReply struct {
	done  chan struct{}
	reply map[string]any
}

type nativeHost struct {
	mu         sync.Mutex
	pending    map[string]*pendingReply
	outMu      sync.Mutex
	closing    bool
	browserEOF bool
	counter    int
	listener   net.Listener
	sockPath   string
	sockInfo   fs.FileInfo
	lock       *os.File
	once       sync.Once

	// test seams
	sendFrameFn func(map[string]json.RawMessage) error
	forwardFn   func(map[string]json.RawMessage) map[string]any
}

func newNativeHost() *nativeHost {
	h := &nativeHost{pending: map[string]*pendingReply{}}
	h.sendFrameFn = h.sendFrame
	h.forwardFn = h.forward
	return h
}

func (h *nativeHost) isClosing() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.closing
}

// requestStop flags the loops; cleanup() runs exactly once via once.
func (h *nativeHost) requestStop() {
	h.mu.Lock()
	h.closing = true
	h.mu.Unlock()
}

func (h *nativeHost) cleanup() {
	h.once.Do(func() {
		h.mu.Lock()
		h.closing = true
		h.mu.Unlock()
		if h.listener != nil {
			h.listener.Close()
		}
		h.mu.Lock()
		for _, p := range h.pending {
			p.reply = map[string]any{
				"ok": false, "error": "browser unavailable"}
			close(p.done)
		}
		h.pending = map[string]*pendingReply{}
		h.mu.Unlock()
		removeOurSocket(h.sockPath, h.sockInfo)
		h.sockPath = ""
		if h.lock != nil {
			h.lock.Close()
			h.lock = nil
		}
	})
}

// -- Firefox <-> host framing --------------------------------------

func readFrame(r *bufio.Reader) ([]byte, error) {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return nil, err
	}
	n := binary.NativeEndian.Uint32(hdr[:])
	if n > maxNMFrame {
		return nil, fmt.Errorf("oversized frame")
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		return nil, err
	}
	return body, nil
}

func (h *nativeHost) sendFrame(obj map[string]json.RawMessage) error {
	body := asciiJSON(obj)
	if len(body) > maxNMFrame {
		return fmt.Errorf("request frame too large")
	}
	var hdr [4]byte
	binary.NativeEndian.PutUint32(hdr[:], uint32(len(body)))
	h.outMu.Lock()
	defer h.outMu.Unlock()
	if _, err := os.Stdout.Write(hdr[:]); err != nil {
		return err
	}
	_, err := os.Stdout.Write(body)
	return err
}

func checkedReply(msg map[string]json.RawMessage) map[string]any {
	if string(bytes.TrimSpace(msg["ok"])) == "true" {
		if result, present := msg["result"]; present {
			return map[string]any{"ok": true, "result": result}
		}
	}
	if err, isStr := rawString(msg["error"]); isStr && err != "" {
		return map[string]any{"ok": false, "error": err}
	}
	return map[string]any{"ok": false, "error": "request failed"}
}

// stdinLoop reads NM replies from the browser until EOF or a broken
// frame, then stops the host.
func (h *nativeHost) stdinLoop() {
	r := bufio.NewReaderSize(os.Stdin, 64*1024)
	for !h.isClosing() {
		body, err := readFrame(r)
		if err != nil {
			break
		}
		var msg map[string]json.RawMessage
		if json.Unmarshal(body, &msg) != nil || msg == nil {
			continue // unparseable frame: drop
		}
		// Malformed reply ids are never matched; an integer id is
		// valid but can never match an "m<N>" key.
		key, isStr := rawString(msg["id"])
		if !isStr && !intToken(bytes.TrimSpace(msg["id"])) {
			continue
		}
		var p *pendingReply
		if isStr {
			h.mu.Lock()
			p = h.pending[key]
			delete(h.pending, key)
			h.mu.Unlock()
		}
		if p != nil {
			p.reply = checkedReply(msg)
			close(p.done)
		}
		// unmatched id: tardy or stray reply, drop quietly
	}
	h.mu.Lock()
	h.browserEOF = true
	h.mu.Unlock()
	h.requestStop()
	h.cleanup()
}

// -- bridge clients --------------------------------------------------

// validRequest: a dict with a bounded string op and no 'id' (the host
// owns request ids). Per-op rules live in Firefox.
func validRequest(obj map[string]json.RawMessage) bool {
	op, isStr := rawString(obj["op"])
	if !isStr || len(op) == 0 || len(op) > 64 {
		return false
	}
	_, hasID := obj["id"]
	return !hasID
}

func (h *nativeHost) forward(req map[string]json.RawMessage) map[string]any {
	h.mu.Lock()
	if h.browserEOF || h.closing {
		h.mu.Unlock()
		return map[string]any{"ok": false, "error": "browser unavailable"}
	}
	h.counter++
	mid := fmt.Sprintf("m%d", h.counter)
	p := &pendingReply{
		done: make(chan struct{}),
		reply: map[string]any{
			"ok": false, "error": "browser unavailable"},
	}
	h.pending[mid] = p
	h.mu.Unlock()

	frame := make(map[string]json.RawMessage, len(req)+1)
	for k, v := range req {
		frame[k] = v
	}
	frame["id"] = json.RawMessage(`"` + mid + `"`)
	if err := h.sendFrameFn(frame); err != nil {
		h.mu.Lock()
		delete(h.pending, mid)
		h.mu.Unlock()
		return map[string]any{"ok": false, "error": "browser unavailable"}
	}
	timer := time.NewTimer(ioTimeout)
	select {
	case <-p.done:
		timer.Stop()
		return p.reply
	case <-timer.C:
		h.mu.Lock()
		delete(h.pending, mid)
		h.mu.Unlock()
		return map[string]any{"ok": false, "error": "browser timed out"}
	}
}

func (h *nativeHost) serveConn(conn net.Conn) {
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(ioTimeout))
	line, err := readLine(bufio.NewReader(conn), maxRequestLine)
	if err == io.EOF {
		line, err = nil, nil
	}
	if err != nil {
		return // oversized line or I/O error: close quietly
	}
	reply := map[string]any{"ok": false, "error": "invalid request"}
	if line != nil {
		var req map[string]json.RawMessage
		if json.Unmarshal(line, &req) == nil && req != nil &&
			validRequest(req) {
			reply = h.forwardFn(req)
		}
	}
	body := asciiJSON(reply)
	if len(body) > maxReplyLine {
		body = asciiJSON(map[string]any{
			"ok": false, "error": "reply too large"})
	}
	conn.SetDeadline(time.Now().Add(ioTimeout))
	conn.Write(append(body, '\n'))
}

// -- setup -----------------------------------------------------------

func (h *nativeHost) setupListener(path string) error {
	if err := prepareSocketPath(path); err != nil {
		return err
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	st, err := socketIdentity(path)
	if err != nil {
		l.Close()
		return err
	}
	l.(*net.UnixListener).SetUnlinkOnClose(false)
	h.listener = l
	h.sockPath = path
	h.sockInfo = st
	return nil
}

func (h *nativeHost) acceptLoop() {
	for !h.isClosing() {
		conn, err := h.listener.Accept()
		if err != nil {
			return
		}
		go h.serveConn(conn)
	}
}

func (h *nativeHost) run() error {
	d, err := runtimeDir()
	if err != nil {
		return err
	}
	lock, err := acquireLock(d + string(os.PathSeparator) +
		lockBasename)
	if err != nil {
		return err
	}
	h.lock = lock
	if err := h.setupListener(d + string(os.PathSeparator) +
		socketBasename); err != nil {
		h.lock.Close()
		return err
	}
	go h.stdinLoop()
	h.acceptLoop()
	h.cleanup()
	return nil
}
