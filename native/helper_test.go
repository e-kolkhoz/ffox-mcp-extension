// Tests for the helper: in-process protocol cases plus subprocess
// contract checks over real pipes, a real AF_UNIX socket and real
// Native Messaging framing (4-byte native-order lengths).
package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var helperBin string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "ftm-helper-test")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(dir)
	helperBin = filepath.Join(dir, "helper")
	cmd := exec.Command("go", "build", "-o", helperBin, ".")
	cmd.Env = append(os.Environ(), "GOTOOLCHAIN=local")
	if out, err := cmd.CombinedOutput(); err != nil {
		panic(string(out))
	}
	os.Exit(m.Run())
}

// -- helpers ---------------------------------------------------------

type hostEnv struct {
	t    *testing.T
	rt   string
	env  []string
	sock string
}

func newHostEnv(t *testing.T) *hostEnv {
	t.Helper()
	rt := filepath.Join(t.TempDir(), "rt")
	if err := os.MkdirAll(rt, 0o700); err != nil {
		t.Fatal(err)
	}
	env := append(os.Environ(),
		"XDG_RUNTIME_DIR="+rt, "FTM_IO_TIMEOUT=3")
	return &hostEnv{t: t, rt: rt, env: env,
		sock: filepath.Join(rt, socketBasename)}
}

// proc wraps a spawned helper: Wait runs exactly once in a monitor
// goroutine; everyone else watches done.
type proc struct {
	cmd    *exec.Cmd
	inW    *os.File // helper stdin (NM replies / JSON-RPC reqs)
	outR   *os.File // helper stdout (NM frames / JSON-RPC lines)
	outBuf *bufio.Reader
	errR   *os.File
	done   chan error
}

// spawn starts the helper; stdin/stdout/stderr are real pipes.
func (e *hostEnv) spawn(t *testing.T, args ...string) *proc {
	t.Helper()
	inR, inW, _ := os.Pipe()
	outR, outW, _ := os.Pipe()
	errR, errW, _ := os.Pipe()
	cmd := exec.Command(helperBin, args...)
	cmd.Env = e.env
	cmd.Stdin = inR
	cmd.Stdout = outW
	cmd.Stderr = errW
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	inR.Close()
	outW.Close()
	errW.Close()
	p := &proc{cmd: cmd, inW: inW, outR: outR, errR: errR,
		done: make(chan error, 1)}
	go func() { p.done <- cmd.Wait() }()
	return p
}

// waitSock polls until the host socket exists or the process dies.
func (e *hostEnv) waitSock(t *testing.T, p *proc) {
	t.Helper()
	end := time.Now().Add(10 * time.Second)
	for time.Now().Before(end) {
		if _, err := os.Stat(e.sock); err == nil {
			return
		}
		select {
		case err := <-p.done:
			out, _ := io.ReadAll(p.errR)
			t.Fatalf("host exited early: %v: %s", err, out)
		default:
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("socket never appeared")
}

func readExact(r *os.File, n int) []byte {
	buf := make([]byte, n)
	r.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, err := io.ReadFull(r, buf); err != nil {
		panic(err)
	}
	return buf
}

// readNM reads one Native Messaging frame as JSON.
func readNM(t *testing.T, r *os.File) map[string]any {
	t.Helper()
	hdr := readExact(r, 4)
	n := binary.NativeEndian.Uint32(hdr)
	body := readExact(r, int(n))
	var msg map[string]any
	if err := json.Unmarshal(body, &msg); err != nil {
		t.Fatal(err)
	}
	return msg
}

func writeNM(t *testing.T, w *os.File, obj any) {
	t.Helper()
	body, _ := json.Marshal(obj)
	var hdr [4]byte
	binary.NativeEndian.PutUint32(hdr[:], uint32(len(body)))
	if _, err := w.Write(hdr[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(body); err != nil {
		t.Fatal(err)
	}
}

// sockRPC sends one request line and parses the reply line.
func sockRPC(t *testing.T, path string, req string) map[string]any {
	t.Helper()
	c, err := net.DialTimeout("unix", path, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := c.Write([]byte(req + "\n")); err != nil {
		t.Fatal(err)
	}
	line, err := readLine(bufio.NewReader(c), maxReplyLine)
	if err != nil {
		t.Fatal(err)
	}
	var reply map[string]any
	if err := json.Unmarshal(line, &reply); err != nil {
		t.Fatal(err)
	}
	return reply
}

func stopHost(t *testing.T, p *proc) {
	t.Helper()
	p.inW.Close()
	select {
	case <-p.done:
	case <-time.After(10 * time.Second):
		p.cmd.Process.Kill()
		t.Fatal("host did not exit on stdin EOF")
	}
}

// cleanupHost stops the host first, then drains stdout and closes the
// pipes; order matters: a live host keeps the stdout pipe open.
func cleanupHost(t *testing.T, p *proc) {
	t.Helper()
	stopHost(t, p)
	io.Copy(io.Discard, p.outR)
	p.outR.Close()
	p.errR.Close()
}

func drainAll(r *os.File) string {
	r.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
	out, _ := io.ReadAll(r)
	return string(out)
}

// -- in-process MCP server plumbing -----------------------------------

// runLines feeds strings through handle and returns parsed replies.
func runLines(s *mcpServer, lines []string) []map[string]any {
	var buf bytes.Buffer
	s.out = bufio.NewWriter(&buf)
	for _, l := range lines {
		s.handle([]byte(l))
	}
	s.out.Flush()
	var out []map[string]any
	for _, l := range strings.Split(
		strings.TrimRight(buf.String(), "\n"), "\n") {
		var m map[string]any
		_ = json.Unmarshal([]byte(l), &m)
		out = append(out, m)
	}
	return out
}

func rpc(method string, id any, params any) string {
	m := map[string]any{"jsonrpc": "2.0", "id": id, "method": method}
	if params != nil {
		m["params"] = params
	}
	b, _ := json.Marshal(m)
	return string(b)
}

func initializedServer() *mcpServer {
	s := &mcpServer{}
	runLines(s, []string{
		rpc("initialize", 1,
			map[string]any{"protocolVersion": "2025-06-18"}),
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
	})
	return s
}

// -- protocol edge cases (test_protocol.py) ------------------------------

func TestNotificationBeforeInitializeAuthorizesNothing(t *testing.T) {
	s := &mcpServer{}
	runLines(s, []string{
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`})
	out := runLines(s, []string{rpc("tools/list", 7, nil)})
	if out[0]["error"].(map[string]any)["code"] != float64(-32002) {
		t.Fatalf("want -32002, got %v", out[0])
	}
}

func TestMalformedIDsRejected(t *testing.T) {
	s := &mcpServer{}
	for _, bad := range []string{
		`true`, `false`, `null`, `[]`, `{}`, `1.5`, `1.0`,
		`"` + strings.Repeat("x", 257) + `"`,
	} {
		out := runLines(s, []string{
			`{"jsonrpc":"2.0","id":` + bad + `,"method":"ping"}`})
		if out[0]["error"].(map[string]any)["code"] !=
			float64(-32600) || out[0]["id"] != nil {
			t.Fatalf("bad id %s accepted: %v", bad, out[0])
		}
	}
	for _, good := range []string{`"abc"`, `42`} {
		out := runLines(s, []string{
			`{"jsonrpc":"2.0","id":` + good + `,"method":"ping"}`})
		want := any(float64(42))
		if good[0] == '"' {
			want = any("abc")
		}
		if out[0]["id"] != want {
			t.Fatalf("id %s not echoed: %v", good, out[0])
		}
		if res, ok := out[0]["result"].(map[string]any); !ok ||
			len(res) != 0 {
			t.Fatalf("ping result: %v", out[0])
		}
	}
}

func TestInitializeParamValidation(t *testing.T) {
	for _, bad := range []string{`"not-a-dict"`, `5`, `null`} {
		s := &mcpServer{}
		out := runLines(s, []string{
			`{"jsonrpc":"2.0","id":1,"method":"initialize","params":` +
				bad + `}`})
		if out[0]["error"].(map[string]any)["code"] !=
			float64(-32602) {
			t.Fatalf("params %s: %v", bad, out[0])
		}
	}
	for _, badPV := range []string{`""`, `123`, `null`} {
		s := &mcpServer{}
		out := runLines(s, []string{
			`{"jsonrpc":"2.0","id":1,"method":"initialize","params":` +
				`{"protocolVersion":` + badPV + `}}`})
		if out[0]["error"].(map[string]any)["code"] !=
			float64(-32602) {
			t.Fatalf("protocolVersion %s: %v", badPV, out[0])
		}
	}
	s := &mcpServer{}
	out := runLines(s, []string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`})
	if out[0]["error"].(map[string]any)["code"] != float64(-32602) {
		t.Fatalf("missing protocolVersion: %v", out[0])
	}
	// a failed initialize must NOT count as seen
	out = runLines(s, []string{
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		rpc("tools/list", 9, nil)})
	if out[0]["error"].(map[string]any)["code"] != float64(-32002) {
		t.Fatalf("failed init authorized: %v", out[0])
	}
}

func TestDeepJSONIsParseErrorNotCrash(t *testing.T) {
	s := &mcpServer{}
	deep := strings.Repeat("[", 100000) + strings.Repeat("]", 100000)
	out := runLines(s, []string{deep})
	if out[0]["error"].(map[string]any)["code"] != float64(-32700) {
		t.Fatalf("want -32700, got %v", out[0])
	}
}

func TestWrongJSONRPCNeverEchoesBadID(t *testing.T) {
	s := &mcpServer{}
	out := runLines(s, []string{
		`{"jsonrpc":"1.9","id":{"evil":"x"},"method":"ping"}`})
	if out[0]["error"].(map[string]any)["code"] != float64(-32600) ||
		out[0]["id"] != nil {
		t.Fatalf("bad id echoed: %v", out[0])
	}
}

// stubBridge installs a fake bridge and returns the captured requests.
func stubBridge(t *testing.T) *[]map[string]json.RawMessage {
	t.Helper()
	seen := &[]map[string]json.RawMessage{}
	old := bridgeCall
	bridgeCall = func(req map[string]json.RawMessage) (
		map[string]json.RawMessage, error) {
		*seen = append(*seen, req)
		return map[string]json.RawMessage{
			"ok":     json.RawMessage("true"),
			"result": json.RawMessage("{}"),
		}, nil
	}
	t.Cleanup(func() { bridgeCall = old })
	return seen
}

func rawEq(t *testing.T, raw json.RawMessage, want string) {
	t.Helper()
	if string(raw) != want {
		t.Fatalf("raw %s != %s", raw, want)
	}
}

func TestClickToolsDispatchAndParams(t *testing.T) {
	s := initializedServer()
	seen := stubBridge(t)
	out := runLines(s, []string{rpc("tools/call", 3, map[string]any{
		"name":      "click",
		"arguments": map[string]any{"tab": 7, "target": "b:0"}})})
	if out[0]["result"] == nil {
		t.Fatalf("want result: %v", out[0])
	}
	rawEq(t, (*seen)[0]["op"], `"click"`)
	rawEq(t, (*seen)[0]["tab"], `7`)
	rawEq(t, (*seen)[0]["target"], `"b:0"`)
	out = runLines(s, []string{rpc("tools/call", 4, map[string]any{
		"name":      "list_click_targets",
		"arguments": map[string]any{"tab": 7}})})
	rawEq(t, (*seen)[1]["op"], `"targets"`)
	n := len(*seen)
	bad := []string{
		`{"tab":7,"target":"t","x":1}`,
		`{"tab":7}`,
		`{"target":"t"}`,
		`{"tab":7,"target":""}`,
		`{"tab":7,"target":3}`,
		`{"tab":true,"target":"t"}`,
		`{"tab":"x","target":"t"}`,
	}
	for _, b := range bad {
		out = runLines(s, []string{
			`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":` +
				`{"name":"click","arguments":` + b + `}}`})
		if out[0]["error"].(map[string]any)["code"] !=
			float64(-32602) {
			t.Fatalf("args %s accepted: %v", b, out[0])
		}
	}
	out = runLines(s, []string{
		`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":` +
			`{"name":"list_click_targets","arguments":` +
			`{"tab":7,"x":1}}}`})
	if out[0]["error"].(map[string]any)["code"] != float64(-32602) {
		t.Fatalf("extra arg accepted: %v", out[0])
	}
	if len(*seen) != n {
		t.Fatal("rejected args reached the bridge")
	}
}

func TestReadPageParamValidation(t *testing.T) {
	s := initializedServer()
	seen := stubBridge(t)
	runLines(s, []string{rpc("tools/call", 3, map[string]any{
		"name": "read_page", "arguments": map[string]any{"tab": 7}})})
	rawEq(t, (*seen)[0]["op"], `"read"`)
	rawEq(t, (*seen)[0]["tab"], `7`)
	runLines(s, []string{rpc("tools/call", 4, map[string]any{
		"name": "read_page",
		"arguments": map[string]any{
			"tab": 7, "offset": 40}})})
	rawEq(t, (*seen)[1]["offset"], `40`)
	for _, bad := range []string{
		`{"tab":7,"offset":null}`,
		`{"tab":7,"offset":-1}`,
		`{"tab":7,"offset":1.5}`,
		`{"tab":7,"offset":true}`,
		`{"tab":"x"}`,
		`{"tab":true}`,
		`{"tab":7,"x":1}`,
		`{}`,
	} {
		out := runLines(s, []string{
			`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":` +
				`{"name":"read_page","arguments":` + bad + `}}`})
		if out[0]["error"].(map[string]any)["code"] !=
			float64(-32602) {
			t.Fatalf("args %s accepted: %v", bad, out[0])
		}
	}
}

func TestStdoutIsASCIIAndUnicodeSafe(t *testing.T) {
	s := initializedServer()
	html := strings.Repeat(`<p>café 😀 "q" \ slash</p>`, 50)
	result := `{"origin":"https://a.test","snapshotId":"s","html":` +
		strconvQuote(html) +
		`,"nextCursor":null,"truncated":false,"warnings":[]}`
	old := bridgeCall
	bridgeCall = func(req map[string]json.RawMessage) (
		map[string]json.RawMessage, error) {
		return map[string]json.RawMessage{
			"ok":     json.RawMessage("true"),
			"result": json.RawMessage(result),
		}, nil
	}
	defer func() { bridgeCall = old }()
	out := runLines(s, []string{rpc("tools/call", 3, map[string]any{
		"name":      "read_page",
		"arguments": map[string]any{"tab": 7}})})
	text := out[0]["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	for _, r := range text {
		if r > 127 {
			t.Fatal("non-ASCII byte on stdout")
		}
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(text), &payload); err != nil {
		t.Fatal(err)
	}
	if payload["html"] != html {
		t.Fatal("unicode payload mangled")
	}
}

func strconvQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// -- bridge envelope (test_protocol.py BridgeEnvelopeTests) --------------

func TestRequestValidation(t *testing.T) {
	mk := func(raw string) map[string]json.RawMessage {
		var m map[string]json.RawMessage
		if json.Unmarshal([]byte(raw), &m) != nil {
			return nil
		}
		return m
	}
	for _, ok := range []string{
		`{"op":"list"}`,
		`{"op":"read","tab":1,"offset":9}`,
		`{"op":"anything","x":1,"y":"z"}`,
	} {
		if !validRequest(mk(ok)) {
			t.Fatalf("valid request rejected: %s", ok)
		}
	}
	if !validRequest(mk(`{"op":"` + strings.Repeat("x", 64) + `"}`)) {
		t.Fatal("64-char op rejected")
	}
	for _, bad := range []string{
		`{"op":"` + strings.Repeat("x", 65) + `"}`,
		`{"op":""}`,
		`{"op":7}`,
		`{"op":"read","id":1}`,
		`{}`,
	} {
		if validRequest(mk(bad)) {
			t.Fatalf("invalid request accepted: %s", bad)
		}
	}
	if validRequest(nil) {
		t.Fatal("non-dict accepted")
	}
}

func TestForwardRelaysAllFieldsAndMintsID(t *testing.T) {
	h := newNativeHost()
	var frames []map[string]json.RawMessage
	h.sendFrameFn = func(f map[string]json.RawMessage) error {
		frames = append(frames, f)
		h.mu.Lock()
		p := h.pending[string(bytes.Trim(
			f["id"], `"`))]
		h.mu.Unlock()
		p.reply = map[string]any{"ok": true,
			"result": json.RawMessage("{}")}
		close(p.done)
		return nil
	}
	mk := func(raw string) map[string]json.RawMessage {
		var m map[string]json.RawMessage
		_ = json.Unmarshal([]byte(raw), &m)
		return m
	}
	reply := h.forward(mk(`{"op":"click","tab":7,"target":"b:0"}`))
	if reply["ok"] != true {
		t.Fatalf("reply: %v", reply)
	}
	rawEq(t, frames[0]["id"], `"m1"`)
	rawEq(t, frames[0]["op"], `"click"`)
	rawEq(t, frames[0]["tab"], `7`)
	rawEq(t, frames[0]["target"], `"b:0"`)
	h.forward(mk(`{"op":"read","tab":7,"offset":3}`))
	rawEq(t, frames[1]["id"], `"m2"`)
	rawEq(t, frames[1]["op"], `"read"`)
	rawEq(t, frames[1]["offset"], `3`)
}

// -- bridge subprocess contract (test_bridge.py BridgeTests) -------------

func TestListForwardAndReply(t *testing.T) {
	e := newHostEnv(t)
	p := e.spawn(t, "--native-host")
	e.waitSock(t, p)
	defer cleanupHost(t, p)

	c, err := net.DialTimeout("unix", e.sock, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	c.Write([]byte(`{"op":"list"}` + "\n"))
	req := readNM(t, p.outR)
	if req["op"] != "list" || req["id"] == nil {
		t.Fatalf("frame: %v", req)
	}
	writeNM(t, p.inW, map[string]any{
		"id": req["id"], "ok": true,
		"result": []any{map[string]any{
			"grantId": "g1", "origin": "https://a.test"}},
	})
	line, err := readLine(bufio.NewReader(c), maxReplyLine)
	if err != nil {
		t.Fatal(err)
	}
	var reply map[string]any
	json.Unmarshal(line, &reply)
	if reply["ok"] != true {
		t.Fatalf("reply: %v", reply)
	}
	if _, has := reply["id"]; has {
		t.Fatal("reply leaked the minted id")
	}
	res := reply["result"].([]any)
	if res[0].(map[string]any)["origin"] != "https://a.test" {
		t.Fatalf("result: %v", res)
	}
}

func TestReadForwardFields(t *testing.T) {
	e := newHostEnv(t)
	p := e.spawn(t, "--native-host")
	e.waitSock(t, p)
	defer cleanupHost(t, p)

	c, _ := net.DialTimeout("unix", e.sock, 5*time.Second)
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	c.Write([]byte(`{"op":"read","tab":7,"offset":42}` + "\n"))
	req := readNM(t, p.outR)
	if req["op"] != "read" || req["tab"] != float64(7) ||
		req["offset"] != float64(42) {
		t.Fatalf("frame: %v", req)
	}
	writeNM(t, p.inW, map[string]any{
		"id": req["id"], "ok": false, "error": "denied"})
	line, _ := readLine(bufio.NewReader(c), maxReplyLine)
	var reply map[string]any
	json.Unmarshal(line, &reply)
	if reply["ok"] != false || reply["error"] != "denied" {
		t.Fatalf("reply: %v", reply)
	}
}

func TestMalformedRequestsNotForwarded(t *testing.T) {
	e := newHostEnv(t)
	p := e.spawn(t, "--native-host")
	e.waitSock(t, p)
	defer cleanupHost(t, p)

	if r := sockRPC(t, e.sock, `{"op":7}`); r["ok"] != false {
		t.Fatalf("op non-string: %v", r)
	}
	if r := sockRPC(t, e.sock, `{"op":"read","id":1}`); r["ok"] != false {
		t.Fatalf("id in request: %v", r)
	}
	if r := sockRPC(t, e.sock, `not-json`); r["ok"] != false {
		t.Fatalf("garbage line: %v", r)
	}
	// a valid request still works afterwards
	c, _ := net.DialTimeout("unix", e.sock, 5*time.Second)
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	c.Write([]byte(`{"op":"list"}` + "\n"))
	req := readNM(t, p.outR)
	writeNM(t, p.inW, map[string]any{
		"id": req["id"], "ok": true, "result": []any{}})
	line, _ := readLine(bufio.NewReader(c), maxReplyLine)
	var reply map[string]any
	json.Unmarshal(line, &reply)
	if reply["ok"] != true {
		t.Fatalf("host wedged: %v", reply)
	}
}

func TestTardyReplyIDIsDropped(t *testing.T) {
	e := newHostEnv(t)
	p := e.spawn(t, "--native-host")
	e.waitSock(t, p)
	defer cleanupHost(t, p)

	c, _ := net.DialTimeout("unix", e.sock, 5*time.Second)
	defer c.Close()
	c.Write([]byte(`{"op":"list"}` + "\n"))
	req := readNM(t, p.outR)
	writeNM(t, p.inW, map[string]any{
		"id": "not-the-id", "ok": true, "result": "x"})
	c.SetReadDeadline(time.Now().Add(1 * time.Second))
	one := make([]byte, 1)
	if n, err := c.Read(one); n > 0 || err == nil {
		t.Fatal("stale-id reply leaked to client")
	}
	writeNM(t, p.inW, map[string]any{
		"id": req["id"], "ok": true, "result": []any{}})
	c.SetReadDeadline(time.Now().Add(10 * time.Second))
	line, _ := readLine(bufio.NewReader(c), maxReplyLine)
	var reply map[string]any
	json.Unmarshal(line, &reply)
	if reply["ok"] != true {
		t.Fatalf("reply: %v", reply)
	}
}

func TestBrowserTimeoutReply(t *testing.T) {
	e := newHostEnv(t)
	p := e.spawn(t, "--native-host")
	e.waitSock(t, p)
	defer cleanupHost(t, p)

	r := sockRPC(t, e.sock, `{"op":"list"}`)
	if r["ok"] != false ||
		!strings.Contains(r["error"].(string), "timed out") {
		t.Fatalf("want timed out, got %v", r)
	}
}

func TestStdinEOFCleansSocketAndExits(t *testing.T) {
	e := newHostEnv(t)
	p := e.spawn(t, "--native-host")
	e.waitSock(t, p)
	go io.Copy(io.Discard, p.outR)
	defer p.outR.Close()
	p.inW.Close()
	select {
	case err := <-p.done:
		if err != nil {
			t.Fatalf("host exit: %v", err)
		}
	case <-time.After(10 * time.Second):
		p.cmd.Process.Kill()
		t.Fatal("host did not exit on stdin EOF")
	}
	if _, err := os.Stat(e.sock); !os.IsNotExist(err) {
		t.Fatal("stale socket left behind")
	}
	errOut := drainAll(p.errR)
	if strings.Contains(errOut, "http") {
		t.Fatalf("stderr: %s", errOut)
	}
}

func TestSecondInstanceRefusedByLock(t *testing.T) {
	e := newHostEnv(t)
	p := e.spawn(t, "--native-host")
	e.waitSock(t, p)
	defer cleanupHost(t, p)

	second := exec.Command(helperBin, "--native-host")
	second.Env = e.env
	var stderr bytes.Buffer
	second.Stderr = &stderr
	if err := second.Run(); err == nil {
		t.Fatal("second instance accepted")
	}
	if !strings.Contains(stderr.String(), "active") {
		t.Fatalf("stderr: %s", stderr.String())
	}
}

// -- MCP subprocess contract (test_mcp.py) --------------------------------

func spawnMCP(t *testing.T, e *hostEnv) *proc {
	t.Helper()
	p := e.spawn(t, "--mcp")
	t.Cleanup(func() {
		p.inW.Close()
		select {
		case <-p.done:
		case <-time.After(10 * time.Second):
			p.cmd.Process.Kill()
		}
		io.Copy(io.Discard, p.outR)
		p.outR.Close()
		p.errR.Close()
	})
	p.outBuf = bufio.NewReaderSize(p.outR, 4*1024*1024)
	return p
}

func mcpRPC(t *testing.T, p *proc,
	obj map[string]any) map[string]any {
	t.Helper()
	b, _ := json.Marshal(obj)
	if _, err := p.inW.Write(append(b, '\n')); err != nil {
		t.Fatal(err)
	}
	return mcpRead(t, p.outBuf)
}

func mcpNote(t *testing.T, p *proc, obj map[string]any) {
	t.Helper()
	b, _ := json.Marshal(obj)
	p.inW.Write(append(b, '\n'))
}

func initMCP(t *testing.T, p *proc,
	rev string) map[string]any {
	t.Helper()
	r := mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "initialize",
		"params": map[string]any{"protocolVersion": rev}})
	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "method": "notifications/initialized"})
	return r
}

var supportedTest = []string{
	"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"}

func TestInitializeAllSupportedRevisions(t *testing.T) {
	e := newHostEnv(t)
	for _, rev := range supportedTest {
		p := spawnMCP(t, e)
		r := mcpRPC(t, p, map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "initialize",
			"params": map[string]any{"protocolVersion": rev}})
		res := r["result"].(map[string]any)
		if res["protocolVersion"] != rev {
			t.Fatalf("rev %s: %v", rev, r)
		}
		if _, ok := res["capabilities"].(map[string]any)["tools"]; !ok {
			t.Fatalf("capabilities: %v", res)
		}
	}
}

func TestUnsupportedRevisionFallsBackToLatest(t *testing.T) {
	e := newHostEnv(t)
	p := spawnMCP(t, e)
	r := mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "initialize",
		"params": map[string]any{"protocolVersion": "1999-01-01"}})
	if r["result"].(map[string]any)["protocolVersion"] != "2025-11-25" {
		t.Fatalf("negotiated: %v", r)
	}
}

func TestInitializeRequiresProtocolVersion(t *testing.T) {
	e := newHostEnv(t)
	p := spawnMCP(t, e)
	r := mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "initialize",
		"params": map[string]any{}})
	if r["error"].(map[string]any)["code"] != float64(-32602) {
		t.Fatalf("r: %v", r)
	}
}

func TestGatingToolsBeforeInitialized(t *testing.T) {
	e := newHostEnv(t)
	p := spawnMCP(t, e)
	mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "initialize",
		"params": map[string]any{"protocolVersion": "2025-11-25"}})
	r := mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
	if r["error"].(map[string]any)["code"] != float64(-32002) {
		t.Fatalf("tools before init: %v", r)
	}
	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "method": "notifications/initialized"})
	r = mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/list"})
	toolsList := r["result"].(map[string]any)["tools"].([]any)
	names := make([]string, len(toolsList))
	byName := map[string]map[string]any{}
	for i, tl := range toolsList {
		tm := tl.(map[string]any)
		names[i] = tm["name"].(string)
		byName[names[i]] = tm
	}
	want := []string{"list_tabs", "read_page", "screenshot",
		"list_click_targets", "click", "list_fields", "fill_field", "scroll"}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Fatalf("tools: %v", names)
	}
	fill := byName["fill_field"]["inputSchema"].(map[string]any)
	props := fill["properties"].(map[string]any)
	if props["text"].(map[string]any)["maxLength"] != float64(4096) ||
		props["target"].(map[string]any)["maxLength"] != float64(512) {
		t.Fatalf("fill schema: %v", props)
	}
	reqd := fill["required"].([]any)
	got := map[string]bool{}
	for _, x := range reqd {
		got[x.(string)] = true
	}
	for _, k := range []string{"tab", "target", "text"} {
		if !got[k] {
			t.Fatalf("required: %v", reqd)
		}
	}
	sc := byName["scroll"]["inputSchema"].(map[string]any)
	en := sc["properties"].(map[string]any)["direction"].(map[string]any)["enum"].([]any)
	if en[0] != "up" || en[1] != "down" {
		t.Fatalf("scroll enum: %v", en)
	}
}

func TestPingAndErrors(t *testing.T) {
	e := newHostEnv(t)
	p := spawnMCP(t, e)
	initMCP(t, p, "2025-11-25")
	r := mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 9, "method": "ping"})
	if res, ok := r["result"].(map[string]any); !ok || len(res) != 0 {
		t.Fatalf("ping: %v", r)
	}
	r = mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 10, "method": "vendor/extra"})
	if r["error"].(map[string]any)["code"] != float64(-32601) {
		t.Fatalf("unknown method: %v", r)
	}
	r = mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 11, "method": "tools/call",
		"params": map[string]any{"name": "read_page",
			"arguments": map[string]any{}}})
	if r["error"].(map[string]any)["code"] != float64(-32602) {
		t.Fatalf("missing tab: %v", r)
	}
	r = mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 12, "method": "tools/call",
		"params": map[string]any{"name": "read_page",
			"arguments": map[string]any{"tab": 1, "evil": 1}}})
	if r["error"].(map[string]any)["code"] != float64(-32602) {
		t.Fatalf("extra arg: %v", r)
	}
	r = mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 13, "method": "tools/call",
		"params": map[string]any{"name": "nope",
			"arguments": map[string]any{}}})
	if r["error"].(map[string]any)["code"] != float64(-32602) {
		t.Fatalf("unknown tool: %v", r)
	}
	p.inW.Write([]byte("{broken json\n"))
	line, _ := readLine(p.outBuf, maxReplyLine)
	var m map[string]any
	json.Unmarshal(line, &m)
	if m["error"].(map[string]any)["code"] != float64(-32700) {
		t.Fatalf("broken json: %v", m)
	}
}

func TestToolsCallWithNoBrowserIsIsError(t *testing.T) {
	e := newHostEnv(t)
	p := spawnMCP(t, e)
	initMCP(t, p, "2025-11-25")
	r := mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 5, "method": "tools/call",
		"params": map[string]any{"name": "list_tabs",
			"arguments": map[string]any{}}})
	res := r["result"].(map[string]any)
	if res["isError"] != true || !strings.Contains(
		res["content"].([]any)[0].(map[string]any)["text"].(string),
		"unavailable") {
		t.Fatalf("want isError unavailable: %v", res)
	}
}

func TestOversizedStdinLineRejectedAndResynced(t *testing.T) {
	e := newHostEnv(t)
	p := spawnMCP(t, e)
	initMCP(t, p, "2025-11-25")
	payload := `{"jsonrpc":"2.0","id":1,"method":"ping","pad":"` +
		strings.Repeat("x", maxStdinLine+100) + `"}`
	p.inW.Write([]byte(payload + "\n"))
	p.inW.Write([]byte(rpc("ping", 2, nil) + "\n"))
	line, err := readLine(p.outBuf, maxReplyLine)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	json.Unmarshal(line, &m)
	if m["error"].(map[string]any)["code"] != float64(-32600) {
		t.Fatalf("oversized: %v", m)
	}
	line, err = readLine(p.outBuf, maxReplyLine)
	if err != nil {
		t.Fatal(err)
	}
	json.Unmarshal(line, &m)
	if m["id"] != float64(2) || m["result"] == nil {
		t.Fatalf("resync failed: %v", m)
	}
}

func startHostWait(t *testing.T, e *hostEnv) *proc {
	t.Helper()
	p := e.spawn(t, "--native-host")
	e.waitSock(t, p)
	return p
}

func TestEndToEndThroughNativeHost(t *testing.T) {
	e := newHostEnv(t)
	host := startHostWait(t, e)
	defer cleanupHost(t, host)
	p := spawnMCP(t, e)
	initMCP(t, p, "2025-11-25")

	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 20, "method": "tools/call",
		"params": map[string]any{"name": "list_tabs",
			"arguments": map[string]any{}}})
	req := readNM(t, host.outR)
	if req["op"] != "list" {
		t.Fatalf("frame: %v", req)
	}
	writeNM(t, host.inW, map[string]any{
		"id": req["id"], "ok": true,
		"result": []any{map[string]any{"tab": 7, "site": "a.test"}}})
	r := mcpRead(t, p.outBuf)
	payload := contentJSON(t, r)
	if payload.([]any)[0].(map[string]any)["site"] != "a.test" {
		t.Fatalf("payload: %v", payload)
	}

	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 21, "method": "tools/call",
		"params": map[string]any{"name": "read_page",
			"arguments": map[string]any{"tab": 7}}})
	req = readNM(t, host.outR)
	if req["op"] != "read" || req["tab"] != float64(7) {
		t.Fatalf("frame: %v", req)
	}
	odd := "M☃\"<>MARK" // odd placeholder, verbatim
	writeNM(t, host.inW, map[string]any{
		"id": req["id"], "ok": true,
		"result": map[string]any{
			"site": "a.test", "html": "<p>SECRET_DOM_MARKER</p>",
			"next": nil, "truncated": false,
			"replacements":           []any{odd},
			"replacements_truncated": true}})
	r = mcpRead(t, p.outBuf)
	m := contentJSON(t, r).(map[string]any)
	if m["html"] != "<p>SECRET_DOM_MARKER</p>" ||
		m["replacements_truncated"] != true ||
		m["replacements"].([]any)[0] != odd {
		t.Fatalf("payload: %v", m)
	}
	errText := drainAll(host.errR)
	if strings.Contains(errText, "SECRET_DOM_MARKER") ||
		strings.Contains(errText, odd) {
		t.Fatalf("stderr leaked: %s", errText)
	}

	// denied read -> isError, generic text only
	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 22, "method": "tools/call",
		"params": map[string]any{"name": "read_page",
			"arguments": map[string]any{"tab": 7, "offset": 99}}})
	req = readNM(t, host.outR)
	if req["offset"] != float64(99) {
		t.Fatalf("frame: %v", req)
	}
	writeNM(t, host.inW, map[string]any{
		"id": req["id"], "ok": false, "error": "changed"})
	r = mcpRead(t, p.outBuf)
	res := r["result"].(map[string]any)
	if res["isError"] != true ||
		res["content"].([]any)[0].(map[string]any)["text"] != "changed" {
		t.Fatalf("denied: %v", res)
	}
}

func TestLargeUnicodeReplySurvivesEscaping(t *testing.T) {
	e := newHostEnv(t)
	host := startHostWait(t, e)
	defer cleanupHost(t, host)
	p := spawnMCP(t, e)
	initMCP(t, p, "2025-11-25")

	html := strings.Repeat("é\"<>&", 7000) // ~35 KiB, escape-heavy
	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 30, "method": "tools/call",
		"params": map[string]any{"name": "read_page",
			"arguments": map[string]any{"tab": 7}}})
	req := readNM(t, host.outR)
	writeNM(t, host.inW, map[string]any{
		"id": req["id"], "ok": true,
		"result": map[string]any{
			"site": "a.test", "html": html, "next": 32768,
			"truncated": false}})
	r := mcpRead(t, p.outBuf)
	text := r["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	var m map[string]any
	if err := json.Unmarshal([]byte(text), &m); err != nil {
		t.Fatal(err)
	}
	if m["html"] != html {
		t.Fatal("unicode html mangled")
	}
	if len(text) <= 64*1024 {
		t.Fatal("reply exceeded the old 64 KiB cap only")
	}
}

func TestStderrHasNoPayloadLeakage(t *testing.T) {
	e := newHostEnv(t)
	p := spawnMCP(t, e)
	initMCP(t, p, "2025-11-25")
	mcpRPC(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": "read_page",
			"arguments": map[string]any{
				"tab": "https://leak.test/x"}}})
	if errText := drainAll(p.errR); strings.Contains(
		errText, "leak.test") {
		t.Fatalf("stderr leaked: %s", errText)
	}
}

func TestBadArgsRejected(t *testing.T) {
	e := newHostEnv(t)
	p := spawnMCP(t, e)
	initMCP(t, p, "2025-11-25")
	call := func(mid int, name string, args string) map[string]any {
		p.inW.Write([]byte(
			`{"jsonrpc":"2.0","id":` + itoa(mid) +
				`,"method":"tools/call","params":{"name":"` + name +
				`","arguments":` + args + `}}` + "\n"))
		return mcpRead(t, p.outBuf)
	}
	bad := [][2]string{
		{"fill_field", `{"tab":7,"target":"x"}`},
		{"fill_field", `{"tab":7,"target":"x","text":3}`},
		{"fill_field", `{"tab":7,"target":"x","text":"` +
			strings.Repeat("y", 4097) + `"}`},
		{"fill_field", `{"tab":7,"target":"","text":"y"}`},
		{"fill_field", `{"tab":7,"target":"` +
			strings.Repeat("x", 513) + `","text":"y"}`},
		{"fill_field", `{"tab":true,"target":"x","text":"y"}`},
		{"fill_field", `{"tab":7,"target":"x","text":"y","evil":1}`},
		{"scroll", `{"tab":7}`},
		{"scroll", `{"tab":7,"direction":"left"}`},
		{"scroll", `{"tab":7,"direction":"down","extra":1}`},
		{"scroll", `{"tab":"7","direction":"up"}`},
		{"list_fields", `{"tab":7,"target":"x"}`},
		{"list_fields", `{}`},
	}
	for i, b := range bad {
		r := call(100+i, b[0], b[1])
		if r["error"].(map[string]any)["code"] != float64(-32602) {
			t.Fatalf("%s %s accepted: %v", b[0], b[1], r)
		}
	}
	// 4096 code points pass (a surrogate pair counts once)
	r := call(200, "fill_field", `{"tab":7,"target":"x","text":"`+
		strings.Repeat("\U0001F600", 4096)+`"}`)
	if r["error"] != nil {
		t.Fatalf("4096-codepoint text rejected: %v", r)
	}
	if r["result"].(map[string]any)["isError"] != true {
		t.Fatalf("no browser: %v", r) // validated, forwarded, failed
	}
}

func TestExactBridgeRequestAndAck(t *testing.T) {
	e := newHostEnv(t)
	host := startHostWait(t, e)
	defer cleanupHost(t, host)
	p := spawnMCP(t, e)
	initMCP(t, p, "2025-11-25")

	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": "list_fields",
			"arguments": map[string]any{"tab": 7}}})
	req := readNM(t, host.outR)
	if req["op"] != "fields" || req["tab"] != float64(7) {
		t.Fatalf("frame: %v", req)
	}
	writeNM(t, host.inW, map[string]any{
		"id": req["id"], "ok": true,
		"result": map[string]any{
			"site": "a.test",
			"targets": []any{map[string]any{
				"id": "b:0", "kind": "field", "label": "Name"}},
			"truncated": false}})
	r := mcpRead(t, p.outBuf)
	pl := contentJSON(t, r).(map[string]any)
	if pl["targets"].([]any)[0].(map[string]any)["kind"] != "field" {
		t.Fatalf("payload: %v", pl)
	}

	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/call",
		"params": map[string]any{"name": "fill_field",
			"arguments": map[string]any{
				"tab": 7, "target": "b:0", "text": "hi"}}})
	req = readNM(t, host.outR)
	if req["op"] != "fill" || req["target"] != "b:0" ||
		req["text"] != "hi" {
		t.Fatalf("frame: %v", req)
	}
	writeNM(t, host.inW, map[string]any{
		"id": req["id"], "ok": true,
		"result": map[string]any{"filled": true}})
	r = mcpRead(t, p.outBuf)
	pl = contentJSON(t, r).(map[string]any)
	if pl["filled"] != true {
		t.Fatalf("payload: %v", pl)
	}

	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{"name": "scroll",
			"arguments": map[string]any{
				"tab": 7, "direction": "down"}}})
	req = readNM(t, host.outR)
	if req["op"] != "scroll" || req["direction"] != "down" {
		t.Fatalf("frame: %v", req)
	}
	writeNM(t, host.inW, map[string]any{
		"id": req["id"], "ok": true,
		"result": map[string]any{"scrolled": false}})
	r = mcpRead(t, p.outBuf)
	pl = contentJSON(t, r).(map[string]any)
	if pl["scrolled"] != false {
		t.Fatalf("payload: %v", pl)
	}
}

func TestScreenshotImageContent(t *testing.T) {
	e := newHostEnv(t)
	host := startHostWait(t, e)
	defer cleanupHost(t, host)
	p := spawnMCP(t, e)
	initMCP(t, p, "2025-11-25")

	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": "screenshot",
			"arguments": map[string]any{"tab": 7}}})
	req := readNM(t, host.outR)
	if req["op"] != "screenshot" || req["tab"] != float64(7) {
		t.Fatalf("frame: %v", req)
	}
	writeNM(t, host.inW, map[string]any{
		"id": req["id"], "ok": true,
		"result": map[string]any{
			"image": "AAAA", "mimeType": "image/jpeg",
			"width": 100, "height": 50}})
	r := mcpRead(t, p.outBuf)
	content := r["result"].(map[string]any)["content"].([]any)
	item := content[0].(map[string]any)
	if item["type"] != "image" || item["data"] != "AAAA" ||
		item["mimeType"] != "image/jpeg" {
		t.Fatalf("image content: %v", item)
	}
	if _, has := item["text"]; has {
		t.Fatalf("image item must not carry text: %v", item)
	}
	if r["result"].(map[string]any)["isError"] == true {
		t.Fatalf("success marked error: %v", r)
	}

	// failure stays a text error
	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/call",
		"params": map[string]any{"name": "screenshot",
			"arguments": map[string]any{"tab": 7}}})
	req = readNM(t, host.outR)
	writeNM(t, host.inW, map[string]any{
		"id": req["id"], "ok": false,
		"error": "Only the active tab can be captured."})
	r = mcpRead(t, p.outBuf)
	res := r["result"].(map[string]any)
	if res["isError"] != true {
		t.Fatalf("error not marked: %v", r)
	}
	item = res["content"].([]any)[0].(map[string]any)
	if item["type"] != "text" ||
		item["text"] != "Only the active tab can be captured." {
		t.Fatalf("error content: %v", item)
	}

	// malformed image result falls back to text json
	mcpNote(t, p, map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{"name": "screenshot",
			"arguments": map[string]any{"tab": 7}}})
	req = readNM(t, host.outR)
	writeNM(t, host.inW, map[string]any{
		"id": req["id"], "ok": true,
		"result": map[string]any{"mimeType": "image/jpeg"}})
	r = mcpRead(t, p.outBuf)
	item = mcpReadItems(r)[0]
	if item["type"] != "text" {
		t.Fatalf("malformed result must fall back to text: %v", item)
	}
}

func mcpReadItems(r map[string]any) []map[string]any {
	var out []map[string]any
	for _, c := range r["result"].(map[string]any)["content"].([]any) {
		out = append(out, c.(map[string]any))
	}
	return out
}

func mcpRead(t *testing.T, out *bufio.Reader) map[string]any {
	t.Helper()
	line, err := readLine(out, maxReplyLine)
	if err != nil || line == nil {
		t.Fatalf("mcp reply read: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(line, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func contentJSON(t *testing.T, r map[string]any) any {
	t.Helper()
	text := r["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	var v any
	if err := json.Unmarshal([]byte(text), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func itoa(i int) string {
	b, _ := json.Marshal(i)
	return string(b)
}
