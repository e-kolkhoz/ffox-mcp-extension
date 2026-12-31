#!/usr/bin/env python3
"""Live check against a real, isolated Firefox. Stdlib only.

Builds the extension and the helper, then launches a throwaway
headless Firefox with a fresh profile, HOME and XDG_RUNTIME_DIR under
a temporary root, loads the extension temporarily via Marionette and
drives the real toolbar popup, permission question and pages with
synthesized input. The user's own Firefox, profile and home are never
touched: every artifact lives under the temporary root, which is
removed at the end.

Needs firefox >= 138 on PATH, python3 >= 3.10 and the Go toolchain
(PATH or ~/.local/go/bin). Prints 'ok <name>' for each check and
'LIVE OK' at the end; exits non-zero on the first failure.
"""

import base64
import http.server
import json
import os
import queue
import platform
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent.parent
EXT_ID = 'firefox-tab-mcp@e-kolkhoz.github.io'
# Firefox builds the toolbar widget id from the extension id:
# lowercased, every char outside [a-z0-9_-] becomes '_', plus '-BAP'.
BUTTON_ID = re.sub(r'[^a-z0-9_-]', '_', EXT_ID.lower()) + '-BAP'

HIDDEN_WORD = 'Секретное'
REPLACEMENT = 'МЕТКА-ЗАМЕНЫ'
VISIBLE_A = 'ВИДИМЫЙ-ТЕКСТ-A'
VISIBLE_B = 'ВИДИМЫЙ-ТЕКСТ-B'
VISIBLE_TWO = 'СТРАНИЦА-ДВА-MARKER'
CLICKED_TEXT = 'КНОПКА-НАЖАТА-XYZ'
SCRIPT_MARKER = 'SCRIPT-MARKER-XYZ'
HIDDEN_VALUE = 'HIDDEN-VALUE-XYZ'
TYPED_VALUE = 'TYPED-VALUE-XYZ'
QUERY_MARKER = 'QUERY-MARKER-XYZ'
FIELD_SECRET = 'FIELD-SECRET-XYZ'
FILL_TEXT = 'Тест-текст-42'
A_ICON = ('data:image/svg+xml,'
  '%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22%3E'
  '%3Crect width=%2216%22 height=%2216%22 fill=%22%2322aa44%22/%3E%3C/svg%3E')
DEFAULT_ICON = 'defaultFavicon.svg'   # tail of the built-in icon url
FILLED_MARK = 'ПОЛЕ-ЗАПОЛНЕНО-XYZ'
LAZY_MARK = 'ЛЕНИВЫЙ-БЛОК-XYZ'

# The popup <browser> of the OPEN panel only: a stale element left by
# a previous popup must never be picked.
POPUP_EXPR = ( "Array.from(document.querySelectorAll("
    "'browser.webextension-popup-browser'))"
    ".find(b => b.closest('panel') &&"
    " b.closest('panel').state === 'open') || null")

_procs = []          # processes/servers started by this script


def fail(msg):
    print('FAIL ' + str(msg), flush=True)
    raise SystemExit(1)


def ok(name):
    print('ok ' + name, flush=True)


def check(cond, what):
    if not cond:
        fail(what)


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    return port


def wait_true(fn, what, timeout=20.0, step=0.15):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(step)
    fail('timeout waiting for ' + what)


def wait_tab(mn, pred, what):
    specs = tab_specs(mn)
    end = time.time() + 20
    while time.time() < end:
        for i, s in enumerate(specs):
            if pred(s):
                return i
        time.sleep(0.15)
        specs = tab_specs(mn)
    fail(what + ': tabs=' + str(specs))


# ------------------------------------------------------------------ http


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def start_site(directory):
    srv = http.server.ThreadingHTTPServer( ('127.0.0.1', 0),
        lambda *a, **kw: QuietHandler(*a, directory=str(directory), **kw))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    _procs.append(srv)
    return srv.server_address[1]


def page(title, body, head_extra=''):
    return ('<!doctype html><html><head><meta charset="utf-8">'
            + head_extra + '<title>' + title + '</title></head><body>'
            + body + '</body></html>\n')


def write_site(root, port_b):
    a = root / 'site' / 'a'
    b = root / 'site' / 'b'
    a.mkdir(parents=True)
    b.mkdir(parents=True)
    to_b = ('<a href="http://127.0.0.1:' + str(port_b) +
            '/">на сайт Б</a>')
    (a / 'index.html').write_text( page('Site A ' + HIDDEN_WORD,
             '<link rel="icon" href="' + A_ICON + '">'
             '<script>var m = "' + SCRIPT_MARKER + '";</script>'
             '<h1>' + VISIBLE_A + '</h1>'
             '<p>Слово ' + HIDDEN_WORD +
             ' есть в тексте и в заголовке.</p>'
             '<input type="hidden" value="' + HIDDEN_VALUE + '">'
             '<input type="text" value="' + TYPED_VALUE + '">'
             '<label for="s1">Поле ' + HIDDEN_WORD + '</label>'
             '<input type="search" id="s1" '
             'value="' + FIELD_SECRET + '">'
             '<input type="password" id="pw1" value="pw-secret">'
             '<div id="fout"></div>'
             '<div style="height:3000px"></div>'
             '<button id="b1">кнопка-раз</button>'
             '<div id="out">ещё не нажато</div>'
             '<a href="/two.html?secret=' + QUERY_MARKER + '" '
             'target="_blank">на вторую страницу</a>' + to_b +
             "<script>document.getElementById('b1')"
             ".addEventListener('click', function () {"
             "document.getElementById('out').textContent = '" +
             CLICKED_TEXT + "'; });"
             "var s1 = document.getElementById('s1'),"
             "    fout = document.getElementById('fout'), seenIn = 0;"
             "s1.addEventListener('input', function (e) {"
             "  if (e.bubbles && s1.value === " + json.dumps(FILL_TEXT) +
             ") seenIn = 1; });"
             "s1.addEventListener('change', function (e) {"
             "  if (e.bubbles && seenIn && s1.value === " +
             json.dumps(FILL_TEXT) +
             ") fout.textContent = '" + FILLED_MARK + "'; });"
             "var lazyDone = 0;"
             "window.addEventListener('scroll', function () {"
             "  if (lazyDone || !window.scrollY) return;"
             "  lazyDone = 1;"
             "  setTimeout(function () {"
             "    var d = document.createElement('div');"
             "    d.textContent = '" + LAZY_MARK + "';"
             "    document.body.appendChild(d); }, 150); });"
             "</script>"), encoding='utf-8')
    (a / 'two.html').write_text( page('A вторая', '<h1>' + VISIBLE_TWO + '</h1>' + to_b),
        encoding='utf-8')
    (b / 'index.html').write_text( page('Site B', '<h1>' + VISIBLE_B + '</h1>'), encoding='utf-8')


# ------------------------------------------------------------ marionette


class Marionette:
    """Minimal protocol-v3 client: frames are '<len>:<json>'; the
    server greets first; commands are [0, id, name, params]."""

    def __init__(self, port, timeout=90):
        self.s = socket.create_connection(('127.0.0.1', port), timeout=timeout)
        self.buf = b''
        self.n = 0
        self.hello = self._recv()

    def _recv(self):
        while b':' not in self.buf:
            chunk = self.s.recv(65536)
            if not chunk:
                raise RuntimeError('marionette closed')
            self.buf += chunk
        head, _, rest = self.buf.partition(b':')
        length = int(head)
        while len(rest) < length:
            chunk = self.s.recv(65536)
            if not chunk:
                raise RuntimeError('marionette closed')
            rest += chunk
        self.buf = rest[length:]
        return json.loads(rest[:length])

    def cmd(self, name, params=None):
        self.n += 1
        body = json.dumps([0, self.n, name, params or {}]).encode()
        self.s.sendall(str(len(body)).encode() + b':' + body)
        while True:
            msg = self._recv()
            if msg[0] == 1 and msg[1] == self.n:
                if msg[2]:
                    raise RuntimeError( name + ': ' + json.dumps(msg[2])[:2000])
                return msg[3]

    def context(self, value):
        self.cmd('Marionette:SetContext', {'value': value})

    def js(self, script):
        """Sync chrome script. Marionette treats `script` as a function
        body: it needs `return` for a value."""
        r = self.cmd('WebDriver:ExecuteScript', {'script': script, 'args': []})
        return r.get('value') if isinstance(r, dict) else r

    def js_async(self, script):
        r = self.cmd('WebDriver:ExecuteAsyncScript', {'script': script, 'args': []})
        return r.get('value') if isinstance(r, dict) else r


# ------------------------------------------------------------------- mcp


class Mcp:
    """Newline-delimited JSON-RPC stdio client for the --mcp role."""

    def __init__(self, helper, env, errlog):
        self.p = subprocess.Popen( [str(helper), '--mcp'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(errlog, 'wb'), env=env)
        _procs.append(self.p)
        self.q = queue.Queue()
        self.n = 0
        threading.Thread(target=self._reader, daemon=True).start()
        r = self._req('initialize', {
            'protocolVersion': '2025-06-18', 'capabilities': {},
            'clientInfo': {'name': 'ftm-live', 'version': '0'}})
        check('serverInfo' in (r.get('result') or {}), 'mcp initialize failed: ' + json.dumps(r))
        self._send({'jsonrpc': '2.0', 'method': 'notifications/initialized'})

    def _reader(self):
        for line in self.p.stdout:
            self.q.put(line)

    def _send(self, obj):
        self.p.stdin.write(json.dumps(obj).encode() + b'\n')
        self.p.stdin.flush()

    def _req(self, method, params):
        self.n += 1
        self._send({'jsonrpc': '2.0', 'id': self.n, 'method': method, 'params': params})
        while True:
            try:
                msg = json.loads(self.q.get(timeout=45))
            except queue.Empty:
                fail('mcp reply timeout for ' + method)
            if msg.get('id') == self.n:
                return msg

    def call(self, name, args=None):
        r = self._req('tools/call', {'name': name, 'arguments': args or {}})
        res = r.get('result') or {}
        item = (res.get('content') or [{}])[0]
        if res.get('isError'):
            return 'err', item.get('text', '')
        if item.get('type') == 'image':
            return 'img', item
        text = item.get('text', '')
        try:
            return 'ok', json.loads(text)
        except ValueError:
            return 'ok', text


# -------------------------------------------------------- chrome helpers


_msg_n = [0]


def frame_call(mn, browser_expr, body, attempts=3):
    """Run `body` (a JS function `(content, done)`) as a frame script in
    the given remote <browser>; returns the value passed to done().

    The script goes out with allowDelayedLoad=true, so one that arrives
    before the remote frame is up still runs when the frame comes up;
    a Marionette 'script timeout' means it never ran and is retried.
    Non-ASCII must never sit inside a frame-script body (data:-URI
    scripts decode as Latin-1), so Cyrillic values are substituted via
    json.dumps(\\uXXXX) placeholders inside `body`."""
    for _ in range(attempts):
        _msg_n[0] += 1
        name = 'ftm-live-%d' % _msg_n[0]
        fs = ('(function(){var done=function(v){'
              'sendAsyncMessage(%s,{v:v});};'
              'try{(%s)(content,done);}catch(e){'
              'done({__err:String((e&&e.stack)||e)});}})()'
              % (json.dumps(name), body))
        script = ('var done = arguments[arguments.length-1];'
            'var br = (%s);'
            'if (!br) { done({__err:"no browser element"}); }'
            'else {'
            '  var mm = br.messageManager;'
            '  var lis = function(m) {'
            '    mm.removeMessageListener(%s, lis);'
            '    done(m.data && "v" in m.data ? m.data.v : null);};'
            '  mm.addMessageListener(%s, lis);'
            "  mm.loadFrameScript('data:,'+"
            '    encodeURIComponent(%s), true);}'
            % (browser_expr, json.dumps(name), json.dumps(name), json.dumps(fs)))
        try:
            r = mn.js_async(script)
        except RuntimeError as e:
            if 'script timeout' not in str(e):
                raise
            r = {'__err': str(e)}
        except (TimeoutError, OSError) as e:
            r = {'__err': str(e)}  # frame not up yet; retry
        if not isinstance(r, dict) or '__err' not in r:
            return r
        last = r['__err']
    fail('frame script undelivered: ' + str(last))


def popup_call(mn, body):
    return frame_call(mn, POPUP_EXPR, body)


def popup_click(mn, selector):
    """Fire-and-forget real click inside the popup (a click that may
    close the popup could never send a reply back; callers wait for
    the effect instead). Synthesized input counts as user input, so
    permissions.request() from the checkbox handler works."""
    fs = ('(function(){var el=content.document.querySelector(%s);'
          'if(!el)return;var r=el.getBoundingClientRect();'
          'var x=r.left+r.width/2,y=r.top+r.height/2;'
          'content.windowUtils.sendMouseEvent("mousedown",x,y,0,1,0);'
          'content.windowUtils.sendMouseEvent("mouseup",x,y,0,1,0);})()'
          % json.dumps(selector))
    mn.js('var br=(%s);'
          'if(!br) throw new Error("no popup");'
          "br.messageManager.loadFrameScript('data:,'+"
          'encodeURIComponent(%s), true);"sent"'
          % (POPUP_EXPR, json.dumps(fs)))


POPUP_STATE = ('(c, done) => {'
    '  const d = c.document, g = i => d.getElementById(i);'
    '  let n = 0;'
    '  const poll = () => {'
    "    const r = g('read'), k = g('control');"
    '    if (!r || (r.disabled && n < 160)) {'
    '      n++; return c.setTimeout(poll, 50); }'
    "    done({site: g('site').textContent, read: r.checked,"
    '      readDisabled: r.disabled, control: k.checked,'
    '      controlDisabled: k.disabled,'
    "      shot: g('shot') ? g('shot').checked : null,"
    "      shotDisabled: g('shot') ? g('shot').disabled : null,"
    "      shotNote: g('shotNote') ? g('shotNote').textContent : '',"
    "      helperHidden: g('helper').hidden,"
    "      helperText: g('helper').textContent,"
    "      lastHidden: g('last').hidden,"
    "      lastText: g('last').textContent,"
    "      version: g('version').textContent}); };"
    '  poll(); }')


def popup_open(mn):
    return bool(mn.js('return !!(%s)' % POPUP_EXPR))


def open_popup(mn):
    """Real click on the toolbar button; wait for the popup browser.
    An already-open popup is closed first: its state was rendered for
    the tab as it was then and cannot be reused."""
    if popup_open(mn):
        mn.js('var p = document.getElementById('
              '"customizationui-widget-panel");'
              'if (p && p.state !== "closed") p.hidePopup();"done"')
        end = time.time() + 5
        while popup_open(mn) and time.time() < end:
            time.sleep(0.1)
    mn.js('var btn = document.getElementById(%s);'
          'if (!btn) throw new Error("no toolbar button");'
          'var r = btn.getBoundingClientRect();'
          'var x = r.left + r.width / 2, y = r.top + r.height / 2;'
          "window.windowUtils.sendMouseEvent('mousedown', x, y, 0, 1, 0);"
          "window.windowUtils.sendMouseEvent('mouseup', x, y, 0, 1, 0);"
          '"clicked"' % json.dumps(BUTTON_ID))
    wait_true(lambda: popup_open(mn), 'popup to open', timeout=25)


def badge(mn):
    return mn.js('var b = document.getElementById(%s);'
                 'return b ? (b.getAttribute("badge") || "") : null'
                 % json.dumps(BUTTON_ID))


def tab_icon(mn, i):
    """(icon url, tab-strip image width) for gBrowser.tabs[i]."""
    return mn.js('var t = gBrowser.tabs[%d];'
        'var img = t.querySelector(".tab-icon-image");'
        'var r = img ? img.getBoundingClientRect() : null;'
        'var ic = gBrowser.getIcon ? gBrowser.getIcon(t)'
        '                        : t.getAttribute("image");'
        'return {icon: ic || "", w: r ? r.width : 0}' % i)


def wait_icon(mn, i, pred, what):
    return wait_true(
        lambda: (lambda v: v if pred(v['icon']) else None)(
            tab_icon(mn, i)), what)


def pn_state(mn):
    return mn.js('return (typeof PopupNotifications === "undefined" || '
                 '!PopupNotifications.panel) ? "none" : '
                 'PopupNotifications.panel.state')


def tab_specs(mn):
    return mn.js('return Array.from(gBrowser.tabs,'
                 ' t => t.linkedBrowser.currentURI.spec)')


def screenshot(mn):
    """Best-effort popup PNG to /tmp/ftm-live-popup.png (optional)."""
    for _ in range(2):
        try:
            data = mn.js_async( 'var done = arguments[arguments.length-1];'
                'var br = (%s);'
                'if (!br) { done(null); return; }'
                'var wg = br.browsingContext.currentWindowGlobal;'
                'wg.drawSnapshot(new DOMRect(0,0,340,420), 1,'
                '  "rgb(255,255,255)", true).then(function(bm) {'
                '  var c = document.createElementNS('
                '    "http://www.w3.org/1999/xhtml", "canvas");'
                '  c.width = bm.width; c.height = bm.height;'
                '  c.getContext("2d").drawImage(bm, 0, 0);'
                '  done(c.toDataURL("image/png"));'
                '}).catch(function() { done(null); });'
                % POPUP_EXPR)
            if isinstance(data, str) and \
                    data.startswith('data:image/png'):
                Path('/tmp/ftm-live-popup.png').write_bytes(
                    base64.b64decode(data.split(',', 1)[1]))
                return
        except Exception:
            pass
        time.sleep(0.3)


def jpeg_dims(data):
    """(width, height) from the SOF marker of a jpeg, or None."""
    i = 2
    while i + 9 < len(data):
        if data[i] != 0xFF:
            i += 1
            continue
        m = data[i + 1]
        if m in (0xC0, 0xC1, 0xC2):
            return ((data[i + 7] << 8) | data[i + 8],
                    (data[i + 5] << 8) | data[i + 6])
        if m in (0xD8, 0x01) or 0xD0 <= m <= 0xD7:
            i += 2
            continue
        ln = (data[i + 2] << 8) | data[i + 3]
        if ln < 2:
            return None
        i += 2 + ln
    return None


def must(pair, what):
    st_, v = pair
    check(st_ == 'ok', what + ': ' + str(v)[:200])
    return v


def click_target(mcp, tab_id, label):
    """Fresh target list, then click the target labelled `label`."""
    st_, res = mcp.call('list_click_targets', {'tab': tab_id})
    check(st_ == 'ok', 'list_click_targets failed: ' + str(res))
    t = {x['label']: x for x in res['targets']}.get(label)
    check(t, 'target %r missing: %s' % (label, res['targets']))
    return mcp.call('click', {'tab': tab_id, 'target': t['id']})


def wait_flag(mn, flag):
    return wait_true(lambda: (lambda s: s if s[flag] else None)(
        popup_call(mn, POPUP_STATE)), flag + ' applied')


# ------------------------------------------------------------------ main


def main():
    firefox = shutil.which('firefox')
    check(firefox, 'firefox not found on PATH')

    root = Path(tempfile.mkdtemp(prefix='ftm-live-'))
    try:
        home = root / 'home'
        run = root / 'run'
        profile = root / 'profile'
        dist = root / 'dist'
        for d in (home, run, profile, dist):
            d.mkdir(parents=True)
        run.chmod(0o700)

        go = shutil.which('go') or (
            Path.home() / '.local' / 'go' / 'bin' / 'go')
        go = str(go) if go and Path(str(go)).exists() else None
        check(go, 'go toolchain not found (PATH or ~/.local/go/bin)')
        go_env = dict(os.environ, PATH=os.pathsep.join(
            [str(Path(go).parent), os.environ.get('PATH', '')]),
            GOTOOLCHAIN='local')
        subprocess.run([go, 'run', './tools/build',
            '--out', str(dist)],
            check=True, capture_output=True, text=True,
            cwd=REPO, env=go_env)
        goos = {'linux': 'linux', 'darwin': 'darwin',
                'win32': 'windows'}[sys.platform]
        goarch = {'x86_64': 'amd64', 'amd64': 'amd64',
                  'aarch64': 'arm64',
                  'arm64': 'arm64'}[platform.machine().lower()]
        helper = dist / ('firefox-tab-mcp-%s-%s' % (goos, goarch))
        if sys.platform == 'win32':
            helper = helper.with_suffix('.exe')
        xpi = dist / 'firefox-tab-mcp.xpi'
        with zipfile.ZipFile(xpi) as z:
            ext_version = json.loads(
                z.read('manifest.json'))['version']
        subprocess.run([str(helper), 'install'],
            check=True, capture_output=True, text=True,
            env=dict(os.environ, HOME=str(home),
                     LOCALAPPDATA=str(home / 'la')))
        ok('build+register')

        port_b = start_site(root / 'site' / 'b')
        write_site(root, port_b)       # cross-site links need port B
        port_a = start_site(root / 'site' / 'a')
        origin_a = 'http://127.0.0.1:%d' % port_a

        mn_port = free_port()
        (profile / 'user.js').write_text(''.join('user_pref("%s", %s);\n' % kv for kv in [
                ('marionette.port', mn_port), ('network.proxy.type', 0),
                ('browser.shell.checkDefaultBrowser', 'false'),
                ('browser.startup.homepage_override.mstone', '"ignore"'),
                ('browser.aboutwelcome.enabled', 'false'),
                ('datareporting.policy.dataSubmissionEnabled', 'false'),
                ('app.update.disabledForTesting', 'true'),
                ('browser.sessionstore.resume_from_crash', 'false'), ('browser.startup.page', 0),
                ('browser.sessionstore.enabled', 'false'), ('extensions.update.enabled', 'false'),
                ('browser.newtabpage.enabled', 'false'), ]), encoding='utf-8')

        # This machine has an authenticated proxy; Firefox must not
        # inherit it (a modal proxy-auth prompt hangs Marionette).
        ff_env = dict(os.environ)
        for k in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
                  'http_proxy', 'https_proxy', 'all_proxy'):
            ff_env.pop(k, None)
        ff_env.update(HOME=str(home), XDG_RUNTIME_DIR=str(run), MOZ_HEADLESS='1')
        ff_log = open(root / 'firefox.log', 'wb')
        ff = subprocess.Popen( [firefox, '--headless', '--no-remote', '--new-instance',
             '--profile', str(profile), '--marionette', '--remote-allow-system-access'],
            env=ff_env, stdout=ff_log, stderr=subprocess.STDOUT)
        _procs.append(ff)

        def connect():
            try:
                return Marionette(mn_port, timeout=20)
            except OSError:
                return None
        mn = wait_true(connect, 'marionette', timeout=40)
        mn.cmd('WebDriver:NewSession', {})
        # A frame script that never runs should cost 10 s, not 30.
        mn.cmd('WebDriver:SetTimeouts', {'script': 10000})
        mn.context('chrome')
        mn.cmd('Addon:Install', {'path': str(xpi), 'temporary': True})
        ok('firefox+addon')

        # The extension's background page connects the native helper,
        # which binds the bridge socket; the MCP role joins it through
        # the same private runtime dir.
        mcp = Mcp(helper, dict(os.environ, XDG_RUNTIME_DIR=str(run)), root / 'mcp.err')
        wait_true(lambda: mcp.call('list_tabs') == ('ok', []), 'bridge to come up', timeout=25)
        ok('empty-list')

        mn.context('content')
        mn.cmd('WebDriver:Navigate', {'url': origin_a + '/'})
        mn.context('chrome')
        open_popup(mn)
        st = popup_call(mn, POPUP_STATE)
        host_a = '127.0.0.1:%d' % port_a
        check(st['site'] == host_a, 'popup site: got %r want %r' % (st['site'], host_a))
        check(not st['read'] and not st['control'], 'boxes checked early')
        check(not st['readDisabled'] and not st['controlDisabled'], 'boxes still disabled')
        check(st['helperHidden'], 'helper warning visible: ' + st['helperText'])
        check(st['version'] == 'Версия ' + ext_version,
              'popup version: got %r want %r'
              % (st['version'], 'Версия ' + ext_version))
        ok('popup-state')

        popup_click(mn, '#read')
        # The popup closes itself; Firefox's site-permission question
        # stays open and must be accepted.
        wait_true(lambda: pn_state(mn) == 'open', 'permission question')
        check(not popup_open(mn), 'popup did not close on request')
        mn.js('PopupNotifications.panel.firstElementChild'
              '.button.click(); "accepted"')
        wait_true(lambda: badge(mn) == 'ВКЛ', 'badge ВКЛ')
        ok('grant-badge')

        # Tab favicon marker: amber while the grant is on, including on
        # a nonselected tab; a plain tab of the same site keeps its own.
        site_i = wait_tab(mn, lambda s: s.startswith(origin_a),
                          'site A tab')
        ic = wait_icon(mn, site_i, lambda i: 'f59e0b' in i,
                       'amber icon after grant')
        check(ic['w'] > 0, 'tab icon not visible: ' + str(ic))
        mn.js('gBrowser.addTab(%s, {triggeringPrincipal:'
              'Services.scriptSecurityManager.getSystemPrincipal()});'
              '"added"' % json.dumps(origin_a + '/'))
        other_i = wait_true(
            lambda: (lambda idx: idx[0] if idx else None)(
                [i2 for i2, sp in enumerate(tab_specs(mn))
                 if i2 != site_i and sp.startswith(origin_a)]),
            'second site A tab')
        wait_icon(mn, other_i, lambda i: '22aa44' in i,
                  'original icon on ungranted tab')
        mn.js('gBrowser.selectedTab = gBrowser.tabs[%d]; "sel"'
              % other_i)
        ic = tab_icon(mn, site_i)
        check('f59e0b' in ic['icon'] and ic['w'] > 0,
              'mark lost on nonselected tab: ' + str(ic))
        mn.js('gBrowser.removeTab(gBrowser.tabs[%d]);'
              'gBrowser.selectedTab = gBrowser.tabs[%d]; "done"'
              % (other_i, site_i))

        open_popup(mn)
        popup_click(mn, '#read')
        wait_icon(mn, site_i, lambda i: '22aa44' in i,
                  'original icon after revoke')
        popup_click(mn, '#read')
        wait_icon(mn, site_i, lambda i: 'f59e0b' in i,
                  'amber icon after regrant')
        ok('tab-icon')

        tabs = must(mcp.call('list_tabs'), 'list_tabs')
        check(len(tabs) == 1, 'list_tabs: ' + str(tabs))
        tab = tabs[0]
        check(tab['site'] == origin_a, 'tab site ' + str(tab['site']))
        check(HIDDEN_WORD in tab['title'], 'tab title ' + str(tab))
        check(tab['clicks'] is False and tab['control'] is False,
              'control flags ' + str(tab))
        tab_id = tab['tab']
        ok('list-tabs')

        html = ''
        while True:
            page = must(mcp.call( 'read_page', {'tab': tab_id, 'offset': len(html)}),
                'read_page')
            html += page['html']
            if not page.get('next'):
                break
        check(VISIBLE_A in html, 'visible marker missing')
        for bad in (SCRIPT_MARKER, HIDDEN_VALUE, TYPED_VALUE,
                        FIELD_SECRET, QUERY_MARKER):
            check(bad not in html, 'filter leaked ' + bad)
        ok('read-page')

        # Reopen: read is checked, the last-read line is shown, and the
        # assistant's view renders filtered markup.
        open_popup(mn)
        st = popup_call(mn, POPUP_STATE)
        check(st['read'] and not st['control'], 'popup after grant: ' + str(st))
        check(not st['lastHidden'] and
              st['lastText'].startswith('Ассистент читал страницу в'),
              'last-read line: ' + repr(st['lastText']))
        seen = popup_call(mn, ( '(c, done) => {'
            '  const d = c.document;'
            "  d.getElementById('seen').open = true;"
            '  let n = 0;'
            '  const poll = () => {'
            "    const t = d.getElementById('seenOut').textContent;"
            '    if (t || ++n > 100) return done(t || {__err:"empty"});'
            '    c.setTimeout(poll, 60);};'
            '  c.setTimeout(poll, 80);}'))
        check(VISIBLE_A in seen, 'preview missing marker')
        markup = popup_call(mn, ( '(c, done) => {'
            '  const d = c.document;'
            "  const cb = d.getElementById('seenHtml');"
            '  cb.checked = true;'
            "  cb.dispatchEvent(new c.Event('change'));"
            "  done(d.getElementById('seenOut').textContent);}"))
        check('<' in markup, 'markup view has no tags')
        ok('preview')

        # Hidden words through the real UI: open words.html from the
        # popup, fill a row, let it save, close the tab.
        popup_click(mn, '#words')
        i = wait_tab(mn, lambda s: s.endswith('/words.html'), 'words tab')
        fill = ( '(c, done) => {'
            '  const d = c.document;'
            "  const f = d.querySelector('#rows .row .from'),"
            "        t = d.querySelector('#rows .row .to');"
            '  f.value = %s; t.value = %s;'
            "  const ev = () => new c.Event('change', {bubbles:true});"
            '  f.dispatchEvent(ev()); t.dispatchEvent(ev());'
            '  let n = 0;'
            '  const poll = () => {'
            "    if (d.getElementById('status').textContent === %s)"
            "        return done('saved');"
            '    if (++n > 400) return done({__err:"not saved"});'
            '    c.setTimeout(poll, 50);};'
            '  poll();}'
            % (json.dumps(HIDDEN_WORD), json.dumps(REPLACEMENT), json.dumps('Сохранено')))
        r = frame_call(mn, 'gBrowser.tabs[%d].linkedBrowser' % i, fill)
        check(r == 'saved', 'words save failed: ' + json.dumps(r, ensure_ascii=False))
        site_i = wait_tab(mn, lambda s: s.startswith(origin_a), 'site tab')
        mn.js('gBrowser.removeTab(gBrowser.tabs[%d]);'
              'gBrowser.selectedTab = gBrowser.tabs[%d]; "done"'
              % (i, site_i))
        ok('words-saved')

        page = must(mcp.call('read_page', {'tab': tab_id}), 'read_page')
        check(REPLACEMENT in page['html'] and
              HIDDEN_WORD not in page['html'], 'masking in html failed: ' + str(page)[:200])
        # MCP results name only emitted placeholders, never originals
        check(page.get('replacements') == [REPLACEMENT],
              'read replacements: ' + str(page))
        tabs = must(mcp.call('list_tabs'), 'list_tabs')
        check(len(tabs) == 1 and
              REPLACEMENT in tabs[0]['title'] and
              HIDDEN_WORD not in tabs[0]['title'], 'title not masked: ' + str(tabs))
        check(tabs[0].get('replacements') == [REPLACEMENT],
              'tab replacements: ' + str(tabs[0]))
        blob = json.dumps({'read': page, 'tabs': tabs},
                          ensure_ascii=False)
        check(HIDDEN_WORD not in blob, 'original word leaked: ' + blob[:300])
        ok('masking')

        st_, err = mcp.call('list_click_targets', {'tab': tab_id})
        check(st_ == 'err' and 'Clicking is not allowed' in err,
              'targets before clicks: ' + str(err))
        for name, args in (
            ('list_fields', {'tab': tab_id}),
            ('fill_field', {'tab': tab_id, 'target': 'x',
                            'text': 'y'}),
            ('scroll', {'tab': tab_id, 'direction': 'down'})):
            st_, err = mcp.call(name, args)
            check(st_ == 'err' and 'not allowed' in err,
                  name + ' allowed under read-only: ' + str(err))
        ok('manage-refused')

        open_popup(mn)
        st = popup_call(mn, POPUP_STATE)
        check(st['shot'] is False and st['shotDisabled'] is False,
              'shot box initial: ' + str(st))
        check('скрытые слова' in st['shotNote'],
              'shot warning missing: ' + repr(st['shotNote']))
        st_, err = mcp.call('screenshot', {'tab': tab_id})
        check(st_ == 'err' and 'Screenshots are not allowed' in err,
              'screenshot allowed without the box: ' + str(err))

        popup_click(mn, '#shot')
        wait_true(lambda: (lambda s: s if s['shot'] else None)(
            popup_call(mn, POPUP_STATE)), 'shot applied')
        check(badge(mn) == 'ВКЛ', 'badge changed by shot: ' + str(badge(mn)))
        st_, img = mcp.call('screenshot', {'tab': tab_id})
        check(st_ == 'img',
              'screenshot did not return image content: ' + str(img)[:150])
        check(img.get('mimeType') == 'image/jpeg',
              'mimeType: ' + str(img.get('mimeType')))
        check('text' not in img, 'image item carries text')
        raw = base64.b64decode(img['data'])
        check(raw[:2] == b'\xff\xd8', 'not a jpeg: ' + raw[:8].hex())
        dims = jpeg_dims(raw)
        check(dims is not None and 100 < dims[0] <= 1280 and dims[1] > 50,
              'odd jpeg dims: ' + str(dims))
        check(len(img['data']) <= 700 * 1024,
              'shot base64 too long: %d' % len(img['data']))
        print('  shot jpeg %sx%s, %d bytes' % (dims[0], dims[1], len(raw)))
        ok('screenshot')

        # Another tab in front: the shared one cannot be captured.
        mn.js('window.__ftmX = gBrowser.addTab("about:blank",'
              ' {triggeringPrincipal:'
              'Services.scriptSecurityManager.getSystemPrincipal()});'
              ' gBrowser.selectedTab = window.__ftmX;'
              ' gBrowser.selectedBrowser.focus(); "t"')
        time.sleep(0.8)
        st_, err = mcp.call('screenshot', {'tab': tab_id})
        check(st_ == 'err' and err == 'Only the active tab can be captured.',
              'inactive capture: ' + str(err))
        mn.js('gBrowser.removeTab(window.__ftmX);'
              ' window.__ftmX = null;'
              ' gBrowser.selectedTab = gBrowser.tabs[0]; "x"')
        time.sleep(0.8)
        st_, img = mcp.call('screenshot', {'tab': tab_id})
        check(st_ == 'img', 'capture after reactivating: ' + str(img)[:150])
        ok('screenshot-inactive')

        # Reload keeps the grant but Firefox drops the activeTab
        # permission with the old document: capture must fail until
        # the user clicks the toolbar button again.
        mn.js('gBrowser.selectedTab.linkedBrowser.reload(); "r"')
        time.sleep(2.0)
        st_, err = mcp.call('screenshot', {'tab': tab_id})
        check(st_ == 'err' and err == 'Cannot capture this tab right now.',
              'capture after reload: ' + str(err))
        open_popup(mn)
        popup_call(mn, POPUP_STATE)
        st_, img = mcp.call('screenshot', {'tab': tab_id})
        check(st_ == 'img',
              'capture after reopening the popup: ' + str(img)[:150])
        ok('screenshot-reload')

        # Reading off takes screenshots with it.
        st_, img = mcp.call('screenshot', {'tab': tab_id})
        popup_click(mn, '#read')
        wait_true(lambda: (lambda s: s if not s['read'] else None)(
            popup_call(mn, POPUP_STATE)), 'read off')
        st_2, err = mcp.call('screenshot', {'tab': tab_id})
        check(st_2 == 'err' and 'No access' in err,
              'screenshot after read off: ' + str(err))
        st = popup_call(mn, POPUP_STATE)
        check(st['shot'] is False, 'shot box still on after read off')
        popup_click(mn, '#read')
        wait_true(lambda: (lambda s: s if s['read'] else None)(
            popup_call(mn, POPUP_STATE)), 'read back on')
        st = popup_call(mn, POPUP_STATE)
        check(st['shot'] is False,
              'screenshots re-enabled with read: ' + str(st))
        ok('screenshot-revoke')

        open_popup(mn)
        popup_call(mn, POPUP_STATE)      # wait for enabled boxes
        popup_click(mn, '#control')
        # The site permission is already held: no Firefox question, the
        # popup stays open with both boxes checked.
        time.sleep(0.4)
        check(pn_state(mn) != 'open', 'unexpected permission question')
        st = wait_true( lambda: (lambda s: s if s['read'] and s['control']
                     else None)(popup_call(mn, POPUP_STATE)), 'control applied')
        check(badge(mn) == 'ВКЛ', 'badge lost: ' + str(badge(mn)))
        screenshot(mn)
        wait_icon(mn, site_i, lambda i: 'dc2626' in i,
                  'red icon while managing')
        ok('control-enabled')

        res = must(mcp.call('list_fields', {'tab': tab_id}), 'list_fields')
        fields = res['targets']
        check(json.dumps(res, ensure_ascii=False).find(FIELD_SECRET) < 0,
              'field value leaked: ' + str(res))
        # The text input (no label -> 'field') and the search input;
        # the password and hidden inputs must not appear.
        check(sorted(t['label'] for t in fields) ==
              sorted(['field', 'Поле ' + REPLACEMENT]),
              'field list: ' + str(fields))
        check(all(t['kind'] == 'field' for t in fields),
              'field kinds: ' + str(fields))
        s1 = [t for t in fields if t['label'] == 'Поле ' + REPLACEMENT]
        s1 = s1[0]
        check(res.get('replacements') == [REPLACEMENT],
              'field replacements: ' + str(res))
        check(HIDDEN_WORD not in
              json.dumps(res, ensure_ascii=False),
              'original word leaked via fields: ' + str(res))
        ok('fields')

        res = must(mcp.call('fill_field', {'tab': tab_id,
            'target': s1['id'], 'text': FILL_TEXT}), 'fill_field')
        check(res.get('filled') is True, 'fill failed: ' + str(res))
        page = must(mcp.call('read_page', {'tab': tab_id}), 'read_page')
        check(FILLED_MARK in page['html'],
              'input/change events did not run: ' + page['html'][:300])
        check(FILL_TEXT not in page['html'] and
              FIELD_SECRET not in page['html'],
              'field value leaked into read')
        check(LAZY_MARK not in page['html'],
              'lazy marker rendered without scrolling')
        ok('fill')

        st_, res = mcp.call('scroll', {'tab': tab_id,
                                       'direction': 'down'})
        check(st_ == 'ok' and res.get('scrolled') is True,
              'scroll down: ' + str(res))
        # A fresh offset-0 read re-injects each time; just wait for the
        # lazy block the scroll triggered.
        def lazy_seen():
            st_, r = mcp.call('read_page', {'tab': tab_id})
            return (st_ == 'ok' and LAZY_MARK in r['html']) or None
        wait_true(lazy_seen, 'lazy marker after scroll')
        st_, res = mcp.call('scroll', {'tab': tab_id, 'direction': 'up'})
        check(st_ == 'ok' and res.get('scrolled') is True,
              'scroll up: ' + str(res))
        st_, res = mcp.call('scroll', {'tab': tab_id, 'direction': 'up'})
        check(st_ == 'ok' and res.get('scrolled') is False,
              'scroll boundary: ' + str(res))
        ok('scroll')

        # A fresh, unconsumed field id right before the toggle.
        res = must(mcp.call('list_fields', {'tab': tab_id}),
                   'list_fields before toggle')
        fresh_id = [t for t in res['targets']
                    if t['label'] == 'Поле ' + REPLACEMENT][0]['id']

        # Management off: reading still works, actions are refused.
        popup_click(mn, '#control')
        wait_true( lambda: (lambda s: s if not s['control'] else None)(
            popup_call(mn, POPUP_STATE)), 'control off')
        wait_icon(mn, site_i, lambda i: 'f59e0b' in i,
                  'amber icon after control off')
        st_, err = mcp.call('fill_field', {'tab': tab_id,
            'target': fresh_id, 'text': 'z'})
        check(st_ == 'err' and 'not allowed' in err,
              'fill after control off: ' + str(err))
        st_, err = mcp.call('scroll', {'tab': tab_id, 'direction': 'down'})
        check(st_ == 'err' and 'not allowed' in err,
              'scroll after control off: ' + str(err))
        page = must(mcp.call('read_page', {'tab': tab_id}),
                    'read after control off')
        check(VISIBLE_A in page['html'], 'read broke after control off')
        popup_click(mn, '#control')
        wait_true( lambda: (lambda s: s if s['control'] else None)(
            popup_call(mn, POPUP_STATE)), 'control back on')
        # The generation rotated: ids from before are dead.
        st_, err = mcp.call('fill_field', {'tab': tab_id,
            'target': fresh_id, 'text': 'z'})
        check(st_ == 'err' and 'no longer valid' in err,
              'old field id still valid: ' + str(err))
        wait_icon(mn, site_i, lambda i: 'dc2626' in i,
                  'red icon after control on')
        ok('control-toggle')

        res = must(mcp.call('list_click_targets', {'tab': tab_id}), 'list_click_targets')
        by_label = {t['label']: t for t in res['targets']}
        btn = by_label.get('кнопка-раз')
        check(btn and btn['kind'] == 'button', 'button target missing: ' + str(res['targets']))
        check('на вторую страницу' in by_label and
              'на сайт Б' in by_label, 'link targets missing: ' + str(res['targets']))
        ok('targets')

        res = must(mcp.call('click', {'tab': tab_id, 'target': btn['id']}),
                   'click')
        check(res.get('clicked') is True, 'click failed: ' + str(res))
        page = must(mcp.call('read_page', {'tab': tab_id}), 'read_page')
        check(CLICKED_TEXT in page['html'], 'button click had no effect')
        st_, err = mcp.call('click', {'tab': tab_id, 'target': btn['id']})
        check(st_ == 'err' and 'no longer valid' in err, 'stale id accepted: ' + str(err))
        ok('click-stale')

        res = must(click_target(mcp, tab_id, 'на вторую страницу'), 'link click')
        check(res.get('clicked') is True, 'link click failed: ' + str(res))
        # The click waits for navigation: the very next read sees the
        # second page, with no sleep in between.
        page = must(mcp.call('read_page', {'tab': tab_id}), 'read_page after nav')
        check(VISIBLE_TWO in page['html'], 'nav not settled: ' + page['html'][:200])
        check(page.get('replacements') == [],
              'replacements survived same-site nav: ' + str(page))
        tabs = must(mcp.call('list_tabs'), 'list_tabs')
        check(len(tabs) == 1 and tabs[0]['tab'] == tab_id,
              'tab lost after same-site nav: ' + str(tabs))
        check(badge(mn) == 'ВКЛ', 'badge lost after nav')
        wait_icon(mn, site_i, lambda i: 'dc2626' in i,
                  'red icon in the new same-site document')
        ok('same-site-nav')

        res = must(click_target(mcp, tab_id, 'на сайт Б'), 'site B click')
        tabs = must(mcp.call('list_tabs'), 'list_tabs')
        check(tabs == [], 'grant kept on other site: ' + str(tabs))
        check(badge(mn) == '', 'badge not cleared')
        ic = wait_icon(mn, site_i,
            lambda i: 'f59e0b' not in i and 'dc2626' not in i,
            'marker gone on foreign site')
        check(DEFAULT_ICON in ic['icon'] or ic['icon'] == '',
              'unexpected icon on site B: ' + str(ic))
        ok('cross-site-drop')

        open_popup(mn)
        st = popup_call(mn, POPUP_STATE)
        check(st['site'] == '127.0.0.1:%d' % port_b, 'popup site B: got %r ports A=%d B=%d tabs=%s'
              % (st['site'], port_a, port_b, tab_specs(mn)))
        popup_click(mn, '#read')
        time.sleep(0.4)
        check(pn_state(mn) != 'open', 'permission asked again on site B')
        st = wait_flag(mn, 'read')
        wait_icon(mn, site_i, lambda i: 'f59e0b' in i,
                  'amber icon on site B')
        page = must(mcp.call('read_page', {'tab': tab_id}), 'read_page on B')
        check(VISIBLE_B in page['html'], 'read_page on B failed: ' + str(page))
        popup_click(mn, '#read')
        # Wait until the untick is applied (a read racing the drop
        # would return 'was turned off' instead of 'No access').
        wait_true( lambda: (lambda s: s if not s['read'] else None)(
                popup_call(mn, POPUP_STATE)), 'read off on B')
        st_, err = mcp.call('read_page', {'tab': tab_id})
        check(st_ == 'err' and 'No access to this tab' in err,
              'still readable after untick: ' + str(err))
        ic = wait_icon(mn, site_i,
            lambda i: 'f59e0b' not in i and 'dc2626' not in i,
            'marker removed after revoke')
        check(DEFAULT_ICON in ic['icon'] or ic['icon'] == '',
              'built-in default not restored: ' + str(ic))
        ok('regrant-revoke')

        errors = mn.js( 'var host = WebExtensionPolicy.getByID(%s)'
            '.mozExtensionHostname;'
            'var out = [];'
            'for (const m of Services.console.getMessageArray()) {'
            '  try {'
            '    var src = m.sourceName || "";'
            '    if ((m.flags !== undefined) &&'
            '        (m.flags & Ci.nsIScriptError.errorFlag) &&'
            '        src.indexOf("moz-extension://" + host) === 0) {'
            '      out.push(src + " :: " +'
            '          (m.errorMessage || m.message || ""));'
            '    } } catch (e) {} }'
            'return out' % json.dumps(EXT_ID))
        check(not errors, 'extension console errors: ' + str(errors))
        ok('console-clean')
        print('LIVE OK', flush=True)
        return 0
    finally:
        cleanup(root)


def cleanup(root):
    for p in _procs:
        try:
            if hasattr(p, 'terminate'):
                p.terminate()
            else:
                p.shutdown()
        except Exception:
            pass
    for p in _procs:
        try:
            if hasattr(p, 'wait'):
                p.wait(timeout=10)
        except Exception:
            try:
                p.kill()
            except Exception:
                pass
    # The native helper is a child of the test Firefox and leaves the
    # last: gone when its bridge socket disappears.
    sock = root / 'run' / 'firefox-tab-mcp.sock'
    end = time.time() + 5
    while sock.exists() and time.time() < end:
        time.sleep(0.1)
    shutil.rmtree(root, ignore_errors=True)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
