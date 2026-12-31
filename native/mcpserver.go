// MCP role: newline-delimited JSON-RPC 2.0 over stdio.
//
// stdout is reserved for protocol messages; diagnostics go to stderr
// and never contain page data, URLs or request payloads. Each
// tools/call opens one short-lived connection to the native host's
// private socket. All JSON on the wire is ASCII-escaped so every
// consumer is safe.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"net"
	"os"
	"strconv"
	"time"
	"unicode/utf8"
)

var supportedRevisions = []string{
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
	"2024-11-05",
}

var serverInfo = map[string]any{
	"name":    "firefox-tab-mcp",
	"version": "0.6.1",
}

const (
	eParse   = -32700
	eInvalid = -32600
	eMethod  = -32601
	eParams  = -32602
	eNotInit = -32002
)

const replacementNote = " Do not treat these placeholders as actual" +
	" names or identifiers. If an original is needed, say it was hidden" +
	" rather than guessing. Identical text can also occur naturally." +
	" \"replacements_truncated\": true means the list is incomplete."

var tools = []any{
	map[string]any{
		"name": "list_tabs",
		"description": "List the browser tabs the user has shared with" +
			" you: tab id, site, page title and whether managing the" +
			" page is allowed (\"control\"). Sharing is controlled only" +
			" by the user in the Firefox extension." +
			" Each tab lists its inserted placeholders in" +
			" \"replacements\"." + replacementNote,
		"inputSchema": map[string]any{
			"type":                 "object",
			"properties":           map[string]any{},
			"additionalProperties": false,
		},
	},
	map[string]any{
		"name": "read_page",
		"description": "Read the current page of a shared tab as" +
			" filtered HTML (scripts, styles, form values and link" +
			" query strings are removed). Long pages come in parts:" +
			" when the result has a non-null 'next', call again with" +
			" offset=next. Words the user chose to hide are replaced" +
			" with placeholders." +
			" \"replacements\" lists placeholders inserted in the" +
			" whole snapshot, including its site, and repeats with" +
			" each part." + replacementNote,
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"tab":    map[string]any{"type": "integer"},
				"offset": map[string]any{"type": "integer", "minimum": 0},
			},
			"required":             []any{"tab"},
			"additionalProperties": false,
		},
	},
	map[string]any{
		"name": "screenshot",
		"description": "Take a screenshot of the visible part of a" +
			" shared tab's page as a JPEG image. Only what is on" +
			" screen right now is captured; scroll first if you" +
			" need another part. The image shows the page exactly" +
			" as on the screen: words the user chose to hide are" +
			" NOT replaced in it, so anything visible in the tab," +
			" including secrets, is visible in the image. Works" +
			" only when the user has allowed screenshots for that" +
			" tab, and usually only while the tab is active.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"tab": map[string]any{"type": "integer"},
			},
			"required":             []any{"tab"},
			"additionalProperties": false,
		},
	},
	map[string]any{
		"name": "list_click_targets",
		"description": "List the visible buttons and links of a" +
			" shared tab as {id, kind, label}. Works only when the" +
			" user has allowed the assistant to manage that tab." +
			" \"replacements\" lists placeholders inserted in the" +
			" site and labels." + replacementNote,
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"tab": map[string]any{"type": "integer"},
			},
			"required":             []any{"tab"},
			"additionalProperties": false,
		},
	},
	map[string]any{
		"name": "click",
		"description": "Click one target by id from the most recent" +
			" list_click_targets result of that tab. Each click" +
			" invalidates the list: list again before the next" +
			" click, and read the page to see what changed. Links" +
			" open in the same tab. A click may submit data or" +
			" change things on the site; clicked=true only means" +
			" the click was sent.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"tab": map[string]any{"type": "integer"},
				"target": map[string]any{
					"type":      "string",
					"minLength": 1,
					"maxLength": 512,
				},
			},
			"required":             []any{"tab", "target"},
			"additionalProperties": false,
		},
	},
	map[string]any{
		"name": "list_fields",
		"description": "List the fillable text fields of a shared tab" +
			" as {id, kind, label}. Works only when the user has" +
			" allowed the assistant to manage that tab. Field values" +
			" are never read or returned." +
			" \"replacements\" lists placeholders inserted in the" +
			" site and labels." + replacementNote,
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"tab": map[string]any{"type": "integer"},
			},
			"required":             []any{"tab"},
			"additionalProperties": false,
		},
	},
	map[string]any{
		"name": "fill_field",
		"description": "Fill one text field by id from the most" +
			" recent list_fields result of that tab. Each fill" +
			" invalidates the list: list again before the next" +
			" fill, and read the page to see what changed. The text" +
			" replaces the field content literally (empty clears" +
			" it); no keys are pressed, but the page sees input and" +
			" change events and its handlers may run and send data." +
			" filled=true only means the text was set.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"tab": map[string]any{"type": "integer"},
				"target": map[string]any{
					"type":      "string",
					"minLength": 1,
					"maxLength": 512,
				},
				"text": map[string]any{
					"type":      "string",
					"maxLength": 4096,
				},
			},
			"required":             []any{"tab", "target", "text"},
			"additionalProperties": false,
		},
	},
	map[string]any{
		"name": "scroll",
		"description": "Scroll the shared tab one screen up or down" +
			" in the page itself, so the site can render more" +
			" content. Needs no target list, but invalidates the" +
			" current one. scrolled=false means the page did not" +
			" move. Read the page afterwards to see what appeared.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"tab": map[string]any{"type": "integer"},
				"direction": map[string]any{
					"type": "string",
					"enum": []any{"up", "down"},
				},
			},
			"required":             []any{"tab", "direction"},
			"additionalProperties": false,
		},
	},
}

// name -> (required checks, optional checks, bridge op)
type toolSpec struct {
	required map[string]func(json.RawMessage) bool
	optional map[string]func(json.RawMessage) bool
	op       string
}

func rawString(raw json.RawMessage) (string, bool) {
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

func isInt(raw json.RawMessage) bool { return intToken(raw) }

func isOffset(raw json.RawMessage) bool {
	t := bytes.TrimSpace(raw)
	if !intToken(t) {
		return false
	}
	v, err := strconv.ParseInt(string(t), 10, 64)
	return err == nil && v >= 0
}

func isTarget(raw json.RawMessage) bool {
	s, ok := rawString(raw)
	return ok && utf8.RuneCountInString(s) > 0 &&
		utf8.RuneCountInString(s) <= 512
}

func isText(raw json.RawMessage) bool {
	s, ok := rawString(raw)
	return ok && utf8.RuneCountInString(s) <= 4096
}

func isDirection(raw json.RawMessage) bool {
	s, ok := rawString(raw)
	return ok && (s == "up" || s == "down")
}

var toolCalls = map[string]toolSpec{
	"list_tabs": {nil, nil, "list"},
	"read_page": {
		map[string]func(json.RawMessage) bool{"tab": isInt},
		map[string]func(json.RawMessage) bool{"offset": isOffset},
		"read",
	},
	"screenshot": {
		map[string]func(json.RawMessage) bool{"tab": isInt},
		nil, "screenshot",
	},
	"list_click_targets": {
		map[string]func(json.RawMessage) bool{"tab": isInt},
		nil, "targets",
	},
	"click": {
		map[string]func(json.RawMessage) bool{
			"tab": isInt, "target": isTarget},
		nil, "click",
	},
	"list_fields": {
		map[string]func(json.RawMessage) bool{"tab": isInt},
		nil, "fields",
	},
	"fill_field": {
		map[string]func(json.RawMessage) bool{
			"tab": isInt, "target": isTarget, "text": isText},
		nil, "fill",
	},
	"scroll": {
		map[string]func(json.RawMessage) bool{
			"tab": isInt, "direction": isDirection},
		nil, "scroll",
	},
}

var errBridge = errors.New("bridge unavailable")

var bridgeCall = realBridgeCall

// realBridgeCall: one bounded request/reply on the private socket.
func realBridgeCall(req map[string]json.RawMessage) (map[string]json.RawMessage, error) {
	sp, err := socketPath()
	if err != nil {
		return nil, errBridge
	}
	conn, err := net.DialTimeout("unix", sp, connectTimeout)
	if err != nil {
		return nil, errBridge
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(ioTimeout))
	if _, err := conn.Write(append(asciiJSON(req), '\n')); err != nil {
		return nil, errBridge
	}
	line, err := readLine(bufio.NewReader(conn), maxReplyLine)
	if err != nil || line == nil {
		return nil, errBridge
	}
	var reply map[string]json.RawMessage
	if json.Unmarshal(line, &reply) != nil || reply == nil {
		return nil, errBridge
	}
	return reply, nil
}

type mcpServer struct {
	initialized    bool
	seenInitialize bool
	out            *bufio.Writer
}

var nullID = json.RawMessage("null")

func (s *mcpServer) send(obj any) {
	s.out.Write(asciiJSON(obj))
	s.out.WriteByte('\n')
	s.out.Flush()
}

func (s *mcpServer) result(id json.RawMessage, result any) {
	s.send(map[string]any{
		"jsonrpc": "2.0", "id": id, "result": result})
}

func (s *mcpServer) sendError(id json.RawMessage, code int, message string) {
	s.send(map[string]any{
		"jsonrpc": "2.0", "id": id,
		"error": map[string]any{"code": code, "message": message}})
}

// validID: JSON-RPC ids are strings 1..256 code points or bare ints —
// never bool, null, float or container; echoed back verbatim.
func validID(raw json.RawMessage) bool {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 {
		return false
	}
	if t[0] == '"' {
		s, ok := rawString(t)
		n := utf8.RuneCountInString(s)
		return ok && n > 0 && n <= maxID
	}
	return intToken(t)
}

func asObject(raw json.RawMessage) (map[string]json.RawMessage, bool) {
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return nil, false
	}
	return m, true
}

func (s *mcpServer) handle(line []byte) {
	var probe any
	if err := json.Unmarshal(line, &probe); err != nil {
		s.sendError(nullID, eParse, "Parse error")
		return
	}
	if _, ok := probe.(map[string]any); !ok {
		s.sendError(nullID, eInvalid, "Invalid Request")
		return
	}
	var msg map[string]json.RawMessage
	_ = json.Unmarshal(line, &msg)
	var ver string
	if json.Unmarshal(msg["jsonrpc"], &ver) != nil || ver != "2.0" {
		// never echo an id that is itself malformed
		id := nullID
		if validID(msg["id"]) {
			id = msg["id"]
		}
		s.sendError(id, eInvalid, "Invalid Request")
		return
	}
	_, hasID := msg["id"]
	var method string
	rawM, ok := msg["method"]
	if !ok || json.Unmarshal(rawM, &method) != nil {
		if hasID {
			s.sendError(msg["id"], eInvalid, "Invalid Request")
		}
		return
	}
	if !hasID {
		s.notification(method)
		return
	}
	if !validID(msg["id"]) {
		s.sendError(nullID, eInvalid, "Invalid Request")
		return
	}
	s.request(msg["id"], method, msg["params"])
}

func (s *mcpServer) notification(method string) {
	// The initialized notification only counts after a successful
	// initialize; it cannot authorize anything by itself.
	if method == "notifications/initialized" && s.seenInitialize {
		s.initialized = true
	}
}

func (s *mcpServer) request(id json.RawMessage, method string,
	params json.RawMessage) {
	switch method {
	case "ping":
		s.result(id, map[string]any{})
		return
	case "initialize":
		if s.seenInitialize {
			s.sendError(id, eInvalid, "Already initialized")
			return
		}
		s.initialize(id, params)
		return
	}
	if !s.initialized {
		s.sendError(id, eNotInit, "Not initialized")
		return
	}
	switch method {
	case "tools/list":
		s.result(id, map[string]any{"tools": tools})
	case "tools/call":
		s.toolsCall(id, params)
	default:
		s.sendError(id, eMethod, "Method not found")
	}
}

func (s *mcpServer) initialize(id json.RawMessage,
	rawParams json.RawMessage) {
	params, ok := asObject(rawParams)
	if !ok {
		s.sendError(id, eParams, "Invalid params")
		return
	}
	requested, ok := rawString(params["protocolVersion"])
	if !ok || requested == "" {
		s.sendError(id, eParams, "Invalid params")
		return
	}
	negotiated := supportedRevisions[0]
	for _, r := range supportedRevisions {
		if requested == r {
			negotiated = r
			break
		}
	}
	s.seenInitialize = true
	s.result(id, map[string]any{
		"protocolVersion": negotiated,
		"capabilities":    map[string]any{"tools": map[string]any{}},
		"serverInfo":      serverInfo,
	})
}

func (s *mcpServer) toolsCall(id json.RawMessage,
	rawParams json.RawMessage) {
	params, ok := asObject(rawParams)
	if !ok {
		s.sendError(id, eParams, "Invalid params")
		return
	}
	name, ok := rawString(params["name"])
	if !ok {
		s.sendError(id, eParams, "Invalid params")
		return
	}
	rawArgs := params["arguments"]
	if len(bytes.TrimSpace(rawArgs)) == 0 ||
		string(bytes.TrimSpace(rawArgs)) == "null" {
		rawArgs = json.RawMessage("{}")
	}
	args, ok := asObject(rawArgs)
	if !ok {
		s.sendError(id, eParams, "Invalid params")
		return
	}
	spec, ok := toolCalls[name]
	if !ok {
		s.sendError(id, eParams, "Unknown tool")
		return
	}
	for k, v := range args {
		check := spec.required[k]
		if check == nil {
			check = spec.optional[k]
		}
		if check == nil || !check(v) {
			s.sendError(id, eParams, "Invalid params")
			return
		}
	}
	for k, check := range spec.required {
		v, has := args[k]
		if !has || !check(v) {
			s.sendError(id, eParams, "Invalid params")
			return
		}
	}
	req := map[string]json.RawMessage{
		"op": json.RawMessage(`"` + spec.op + `"`),
	}
	for k, v := range args {
		req[k] = v
	}
	s.callBridgeTool(id, req)
}

// imageResult picks the screenshot fields out of a bridge result;
// anything malformed falls back to the plain text wrapping.
func imageResult(raw json.RawMessage) (string, string, bool) {
	obj, ok := asObject(raw)
	if !ok {
		return "", "", false
	}
	img, ok := rawString(obj["image"])
	if !ok || img == "" {
		return "", "", false
	}
	mime, ok := rawString(obj["mimeType"])
	if !ok || mime == "" {
		return "", "", false
	}
	return img, mime, true
}

func (s *mcpServer) callBridgeTool(id json.RawMessage,
	req map[string]json.RawMessage) {
	reply, err := bridgeCall(req)
	if err != nil {
		s.result(id, map[string]any{
			"isError": true,
			"content": []any{map[string]any{
				"type": "text",
				"text": "Browser bridge unavailable"}},
		})
		return
	}
	if string(bytes.TrimSpace(reply["ok"])) == "true" {
		if result, ok := reply["result"]; ok {
			if op, _ := rawString(req["op"]); op == "screenshot" {
				if img, mime, yes := imageResult(result); yes {
					s.result(id, map[string]any{
						"content": []any{map[string]any{
							"type":     "image",
							"data":     img,
							"mimeType": mime}},
					})
					return
				}
			}
			s.result(id, map[string]any{
				"content": []any{map[string]any{
					"type": "text",
					"text": string(asciiJSON(result))}},
			})
			return
		}
	}
	errStr, _ := rawString(reply["error"])
	if errStr == "" {
		errStr = "Request failed"
	}
	s.result(id, map[string]any{
		"isError": true,
		"content": []any{map[string]any{
			"type": "text", "text": errStr}},
	})
}

// run reads newline-delimited JSON-RPC until stdin ends; oversized
// lines are drained and rejected, resyncing at the next newline.
func (s *mcpServer) run() int {
	r := bufio.NewReader(os.Stdin)
	for {
		line, err := readLine(r, maxStdinLine)
		if err == errLineTooLong {
			drainLine(r)
			s.sendError(nullID, eInvalid, "Invalid Request")
			continue
		}
		if err != nil || line == nil {
			return 0
		}
		if !utf8.Valid(line) {
			s.sendError(nullID, eParse, "Parse error")
			continue
		}
		s.handle(line)
	}
}
