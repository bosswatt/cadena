#!/usr/bin/env node
/* CADENA r4 - the chain. Two halves in one file, no dependencies, Node 18+.

   THE SERVER (runs on the box with the screen):
     node cadena-r4.js serve C:\Users\you\Pictures\Screenshots
   Watches the folder for new screenshots, runs each through LINCE's engine, writes .txt and .json manifests
   beside them and as lince-latest.txt/.json, and serves the whole folder over HTTP. No browser needed.
   Replaces both the LINCE browser WATCH and tailscale serve --set-path in one process.

   THE CLIENT (runs wherever the model has a shell):
     node cadena-r4.js look  ->  read the zones  ->  node cadena-r4.js click 37  ->  node cadena-r4.js look  ->  ...
   One command per link in the chain. The model reads what LINCE saw and decides which zone; the client does the rest.
   Works from inside a container through tailscaled's userspace proxy (SOCKS5 or HTTP CONNECT).                          */
'use strict';
const http = require('http'), net = require('net'), tls = require('tls'), fs = require('fs'), path = require('path');

const REV = 'r4';
const HELP = [
  'CADENA ' + REV + ' - the chain. Two halves: a server on the box, a client wherever the model runs. No dependencies, Node 18+.',
  '',
  'SERVER — run on the box whose screen is being read:',
  '  serve <folder> [--port N] [--lince FILE]',
  '                        watch the screenshot folder, run each new image through LINCE, serve manifests over HTTP.',
  '                        --port sets the HTTP port (default 7890). --lince points at the LINCE engine file',
  '                        (default: cadena-lince*.html next to this script). Ctrl+C to stop.',
  '                        The client points --shots at this: http://box:7890 or via Tailscale.',
  '',
  'CLIENT — one command per link in the chain:',
  '  look [--png FILE] [--no-shot] [--json]   press Win+PrintScreen on the target, wait for the manifest, print it.',
  '  last [--json]                            the latest manifest again, without a new screenshot',
  '  click <what> [--right|--middle] [--double] [--hold MS]',
  '                                           <what>: a zone number (37), frame pixels (148,82), pointer units (kvmd:1234,-5678), or text ("Log In")',
  '  move <what>                              the pointer there, no click',
  '  type <text...>                           type on the target (ASCII, US keymap; a newline is Enter)',
  '  key <combo> [<combo>...]                 press keys: enter, esc, tab, ctrl+l, win+r, alt+f4, shift+tab, f5, a, 1 ... or raw names (KeyA, MetaLeft)',
  '  scroll <up|down> [N]                     N notches of the wheel at the pointer (default 1)',
  '  find <text>                              where is this text in the latest manifest? best match first, with what to click',
  '  png [FILE]                               fetch the latest screenshot (default: its own name)',
  '  shot                                     press Win+PrintScreen and return at once',
  '  status                                   can the KVM be reached, is its HID online, what is the latest manifest',
  '  raw <METHOD> <path> [body]               any KVMD call, e.g.  raw POST /api/hid/events/send_mouse_wheel?delta_x=0&delta_y=-5',
  '',
  'where things are (a flag, or the environment; node --env-file=cadena.env cadena-r4.js ... reads a file of KEY=VALUE lines):',
  '  --kvm URL        CADENA_KVM        the KVM (KVMD: PiKVM, GL-KVM), e.g. https://100.104.4.113',
  '  --user U         CADENA_USER       its user (default admin)',
  '  --pass P         CADENA_PASS       its password (default admin)',
  '  --shots URL      CADENA_SHOTS      where the server is, e.g. http://box:7890 or https://box.tailnet.ts.net/shots',
  '  --proxy URL      CADENA_PROXY      socks5://localhost:1055 or http://localhost:1055 - tailscaled\'s userspace proxy; needed inside a container',
  '  --insecure       CADENA_INSECURE=1 accept the KVM\'s self-signed certificate',
  '  --timeout S      CADENA_TIMEOUT    how long look waits for the manifest (default 30)',
  '  --wake KVMD      CADENA_WAKE       kvmd:X,Y of the LINCE browser\'s taskbar button (r3 compat; not needed with serve)',
  '                   CADENA_WHEEL      one notch of the wheel (default 5); CADENA_WHEEL_SIGN=-1 if scroll goes the wrong way',
  '',
  'exit status: 0 ok, 1 nothing found or nothing arrived in time, 2 bad input or no way to reach something.'
].join('\n');

/* ---- what was said: a command, its words, and flags ---- */
const a = process.argv.slice(2), words = [], F = {};
const FLAGV = { kvm: 1, user: 1, pass: 1, shots: 1, proxy: 1, timeout: 1, hold: 1, png: 1, wake: 1, lince: 1, port: 1 };     /* flags that take a value; --png may also stand alone */
for (let i = 0; i < a.length; i++) {
  const k = a[i];
  if (k === '--help' || k === '-h') { console.log(HELP); process.exit(0); }
  if (k.slice(0, 2) === '--') {
    const name = k.slice(2);
    const eq = name.indexOf('=');
    if (eq >= 0) { F[name.slice(0, eq)] = name.slice(eq + 1); continue; }
    if (FLAGV[name] && i + 1 < a.length && !(name === 'png' && a[i + 1].slice(0, 2) === '--')) { F[name] = a[++i]; continue; }
    F[name] = true; continue;
  }
  words.push(k);
}
const cmd = words.shift();
const env = process.env;
const cfg = {
  kvm: str(F.kvm || env.CADENA_KVM).replace(/\/+$/, ''),
  user: str(F.user || env.CADENA_USER || 'admin'),
  pass: str(F.pass || env.CADENA_PASS || 'admin'),
  shots: str(F.shots || env.CADENA_SHOTS).replace(/\/+$/, ''),
  proxy: str(F.proxy || env.CADENA_PROXY),
  insecure: !!(F.insecure || /^(1|true|yes)$/i.test(env.CADENA_INSECURE || '')),
  timeout: +(F.timeout || env.CADENA_TIMEOUT || 30) || 30,
  wheel: Math.max(1, Math.round(+(env.CADENA_WHEEL || 5) || 5)),
  wheelSign: +(env.CADENA_WHEEL_SIGN || 1) < 0 ? -1 : 1,
  wake: str(F.wake || env.CADENA_WAKE)             /* kvmd:X,Y of the LINCE window's taskbar button — click it after Win+PrintScreen to unthrottle Chrome */
};
function str(v) { return v == null || v === true ? '' : String(v); }
class Fail extends Error { constructor(code, msg) { super(msg); this.code = code; } }
function die(code, msg) { throw new Fail(code, msg); }      /* ends the command; the message is printed once, at the end, after stdout has drained */
function note(msg) { if (!F.quiet) console.error('cadena: ' + msg); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

/* ---- a socket to a host, straight or through tailscaled's proxy ---- */
const SOCKS_ERR = { 1: 'general failure', 2: 'not allowed', 3: 'network unreachable', 4: 'host unreachable', 5: 'connection refused', 6: 'TTL expired', 7: 'command not supported', 8: 'address type not supported' };
function connectVia(host, port) {
  if (!cfg.proxy) return new Promise((ok, no) => { const s = net.connect(port, host); s.once('connect', () => ok(s)); s.once('error', no); });
  let p; try { p = new URL(cfg.proxy); } catch (e) { throw new Error('proxy wants socks5://host:port or http://host:port, not ' + cfg.proxy); }
  if (/^socks5?h?:$/.test(p.protocol)) return socks5(p.hostname, +p.port || 1080, host, port);
  if (p.protocol === 'http:') return httpConnect(p.hostname, +p.port || 8080, host, port);
  throw new Error('proxy wants socks5://host:port or http://host:port, not ' + cfg.proxy);
}
function socks5(ph, pp, host, port) {
  return new Promise((ok, no) => {
    const s = net.connect(pp, ph); let buf = Buffer.alloc(0), stage = 0;
    const fail = (m) => { s.destroy(); no(new Error(m)); };
    s.once('error', (e) => no(new Error('proxy ' + ph + ':' + pp + ': ' + e.message)));
    s.once('connect', () => s.write(Buffer.from([5, 1, 0])));
    s.on('data', function onData(d) {
      buf = Buffer.concat([buf, d]);
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail('socks5 proxy refused the connection (method ' + buf[1] + ')');
        buf = buf.subarray(2); stage = 1;
        const h = Buffer.from(host, 'utf8');
        s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([port >> 8, port & 255])]));
        if (!buf.length) return;
      }
      if (buf.length < 5) return;
      if (buf[0] !== 5) return fail('bad socks5 reply');
      if (buf[1] !== 0) return fail('socks5 could not reach ' + host + ':' + port + ': ' + (SOCKS_ERR[buf[1]] || buf[1]));
      const n = buf[3] === 1 ? 4 : buf[3] === 4 ? 16 : buf[3] === 3 ? 1 + buf[4] : -1;
      if (n < 0) return fail('bad socks5 reply');
      if (buf.length < 4 + n + 2) return;
      s.removeListener('data', onData);
      const rest = buf.subarray(4 + n + 2); if (rest.length) s.unshift(rest);
      ok(s);
    });
  });
}
function httpConnect(ph, pp, host, port) {
  return new Promise((ok, no) => {
    const s = net.connect(pp, ph); let buf = '';
    s.once('error', (e) => no(new Error('proxy ' + ph + ':' + pp + ': ' + e.message)));
    s.once('connect', () => s.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n\r\n'));
    s.on('data', function onData(d) {
      buf += d.toString('latin1');
      const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
      s.removeListener('data', onData);
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(buf);
      if (!m || m[1] !== '200') { s.destroy(); return no(new Error('proxy refused CONNECT ' + host + ':' + port + ': ' + buf.split('\r\n')[0])); }
      const rest = Buffer.from(buf.slice(i + 4), 'latin1'); if (rest.length) s.unshift(rest);
      ok(s);
    });
  });
}

/* ---- one HTTP request, by hand, so the proxy and the KVM's own certificate are both ours to handle ---- */
async function request(url, method, o) {
  o = o || {};
  const x = new URL(url), secure = x.protocol === 'https:', port = +x.port || (secure ? 443 : 80);
  let sock = await connectVia(x.hostname, port);
  if (secure) sock = await new Promise((ok, no) => {
    const t = tls.connect({ socket: sock, servername: net.isIP(x.hostname) ? undefined : x.hostname, rejectUnauthorized: !(o.insecure) });
    t.once('secureConnect', () => ok(t));
    t.once('error', (e) => no(new Error(/self[- ]signed|unable to verify|certificate/i.test(e.message) ? e.message + ' (its own certificate? add --insecure or CADENA_INSECURE=1)' : e.message)));
  });
  return new Promise((ok, no) => {
    const headers = Object.assign({}, o.headers || {});
    if (o.body != null) headers['Content-Length'] = Buffer.byteLength(o.body);
    const req = http.request({ method: method, host: x.hostname, port: port, path: x.pathname + x.search, headers: headers, createConnection: () => sock, timeout: o.timeout || 20000 }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('no answer in ' + Math.round((o.timeout || 20000) / 1000) + ' s')));
    req.on('error', no);
    if (o.body != null) req.write(o.body);
    req.end();
  });
}

/* ---- the KVM: KVMD's HID endpoints, query parameters and basic auth ---- */
function needKvm() { if (!cfg.kvm) die(2, 'where is the KVM? --kvm https://100.x.y.z or CADENA_KVM'); }
function kvmHeaders() {
  return { Authorization: 'Basic ' + Buffer.from(cfg.user + ':' + cfg.pass).toString('base64'), 'X-KVMD-User': cfg.user, 'X-KVMD-Passwd': cfg.pass };
}
async function kvm(method, p, body) {
  needKvm();
  let r;
  try { r = await request(cfg.kvm + p, method, { headers: kvmHeaders(), body: body, insecure: cfg.insecure }); }
  catch (e) { die(2, 'cannot reach the KVM at ' + cfg.kvm + ': ' + e.message + (cfg.proxy ? '' : ' (inside a container: --proxy socks5://localhost:1055)')); }
  let j = null; try { j = JSON.parse(r.body.toString('utf8')); } catch (e) {}
  if (r.status === 401 || r.status === 403) die(2, 'the KVM refused the user/password (' + r.status + ')');
  if (r.status !== 200 || !j || j.ok === false) die(2, 'KVM ' + method + ' ' + p + ' -> ' + r.status + (j && j.result && j.result.error ? ' ' + j.result.error + (j.result.error_msg ? ': ' + j.result.error_msg : '') : ''));
  return j.result;
}
const hid = {
  key: (code, down) => kvm('POST', '/api/hid/events/send_key?key=' + encodeURIComponent(code) + '&state=' + (down ? 'true' : 'false')),
  move: (x, y) => kvm('POST', '/api/hid/events/send_mouse_move?to_x=' + x + '&to_y=' + y),
  button: (b, down) => kvm('POST', '/api/hid/events/send_mouse_button?button=' + b + '&state=' + (down ? 'true' : 'false')),
  wheel: (dx, dy) => kvm('POST', '/api/hid/events/send_mouse_wheel?delta_x=' + dx + '&delta_y=' + dy),
  print: (text) => kvm('POST', '/api/hid/print?limit=0', text)
};
const GAP = 30;        /* ms between HID events: the KVM queues them, the target gets them in order */

/* ---- keys: the names a web KeyboardEvent.code uses, which is what KVMD takes ---- */
const KEYS = {
  ctrl: 'ControlLeft', control: 'ControlLeft', shift: 'ShiftLeft', alt: 'AltLeft', win: 'MetaLeft', meta: 'MetaLeft', cmd: 'MetaLeft', super: 'MetaLeft', altgr: 'AltRight',
  enter: 'Enter', return: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'Space', backspace: 'Backspace', bs: 'Backspace', delete: 'Delete', del: 'Delete', insert: 'Insert', ins: 'Insert',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', home: 'Home', end: 'End', pgup: 'PageUp', pageup: 'PageUp', pgdn: 'PageDown', pagedown: 'PageDown',
  prtscn: 'PrintScreen', prtsc: 'PrintScreen', printscreen: 'PrintScreen', capslock: 'CapsLock', numlock: 'NumLock', scrolllock: 'ScrollLock', pause: 'Pause', menu: 'ContextMenu', context: 'ContextMenu', app: 'ContextMenu',
  '-': 'Minus', minus: 'Minus', '=': 'Equal', equal: 'Equal', plus: 'Equal', ',': 'Comma', comma: 'Comma', '.': 'Period', period: 'Period', dot: 'Period', '/': 'Slash', slash: 'Slash',
  ';': 'Semicolon', semicolon: 'Semicolon', "'": 'Quote', quote: 'Quote', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', backslash: 'Backslash', '`': 'Backquote', backquote: 'Backquote', tilde: 'Backquote'
};
function keyCode(t) {
  const s = t.toLowerCase();
  if (KEYS[s]) return KEYS[s];
  if (/^[a-z]$/.test(s)) return 'Key' + s.toUpperCase();
  if (/^[0-9]$/.test(s)) return 'Digit' + s;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(s)) return 'F' + s.slice(1);
  if (/^[A-Z][A-Za-z0-9]+$/.test(t)) return t;                    /* a raw code name, as KVMD spells it */
  throw new Error('unknown key ' + JSON.stringify(t) + ' (try enter, esc, ctrl+l, win+r, f5, a, 1, or a raw name like KeyA)');
}
async function combo(spec) {
  const parts = spec.split('+').filter(Boolean).map(keyCode);
  if (!parts.length) throw new Error('empty key');
  for (let i = 0; i < parts.length; i++) { await hid.key(parts[i], true); await sleep(GAP); }
  for (let i = parts.length - 1; i >= 0; i--) { await hid.key(parts[i], false); await sleep(GAP); }
  return parts.join('+');
}
/* Win+PrintScreen needs a longer hold than the 30 ms combo gap: Windows doesn't register the
   capture unless the modifier is down for ~150-200 ms before PrintScreen fires. */
async function shot() {
  await hid.key('MetaLeft', true); await sleep(180);
  await hid.key('PrintScreen', true); await sleep(180);
  await hid.key('PrintScreen', false); await sleep(60);
  await hid.key('MetaLeft', false); await sleep(GAP);
}

/* ---- the served folder: LINCE's lince-latest.json and .txt, and the screenshot they came from ---- */
function needShots() { if (!cfg.shots) die(2, 'where is the screenshot folder served? --shots https://box.tailnet.ts.net/shots or CADENA_SHOTS'); }
async function fetchShots(name, soft) {
  needShots();
  let r;
  try { r = await request(cfg.shots + '/' + name, 'GET', { insecure: cfg.insecure, timeout: 30000 }); }
  catch (e) { die(2, 'cannot reach ' + cfg.shots + ': ' + e.message + (cfg.proxy ? '' : ' (inside a container: --proxy socks5://localhost:1055)')); }
  if (r.status === 404 && soft) return null;
  if (r.status !== 200) die(2, cfg.shots + '/' + name + ' -> ' + r.status + (r.status === 404 ? ' (is LINCE watching the folder, and is this the folder being served?)' : ''));
  return r.body;
}
async function latestJSON(soft) {
  const b = await fetchShots('lince-latest.json', soft);
  if (!b) return null;
  try { return JSON.parse(b.toString('utf8')); } catch (e) { return soft ? null : die(2, 'lince-latest.json is not JSON (caught it mid-write? try again)'); }
}
const latestTXT = () => fetchShots('lince-latest.txt').then((b) => b.toString('utf8'));
/* what tells one manifest from the next: seq is the counter (r5.1+); source and ms catch r4 files without one */
function stamp(j) { return j ? [j.seq != null ? j.seq : '', j.source || '', JSON.stringify(j.ms || null)].join('|') : ''; }
function needLatest() { return latestJSON(true).then((j) => { if (!j) die(1, 'no manifest yet at ' + cfg.shots + '/lince-latest.json - run  cadena look  first'); return j; }); }
async function savePng(j, file) {
  if (!j.source) die(1, 'the latest manifest does not say which screenshot it came from (LINCE r5 does) - give the file name: cadena png "Screenshot (16).png"');
  const out = file && file !== true ? file : path.basename(j.source);
  fs.writeFileSync(out, await fetchShots(encodeURIComponent(j.source)));
  return out;
}

/* ---- from what LINCE said to what the KVM takes ---- */
function unit(u, v) { return [clamp(Math.round(u * 65535 - 32768), -32768, 32767), clamp(Math.round(v * 65535 - 32768), -32768, 32767)]; }
function frameToKvmd(j, x, y) {
  const fw = j.frame && j.frame.w, fh = j.frame && j.frame.h;
  if (!(fw > 0 && fh > 0)) die(2, 'the manifest names no frame size');
  return unit((x + 0.5) / fw, (y + 0.5) / fh);
}
/* a zone's own send, when the manifest was written for the KVM; otherwise its frame point, scaled */
function sendOf(j, z) {
  const k = j.pointer && j.pointer.kind, s = z.send;
  if (s && k === 'kvmd') return [s[0], s[1]];
  if (s && k === 'u16') return [s[0] - 32768, s[1] - 32768];
  if (s && k === 'norm') return unit(s[0], s[1]);
  if (s && k === 'px' && j.pointer.w > 0) return unit((s[0] + 0.5) / j.pointer.w, (s[1] + 0.5) / j.pointer.h);
  return frameToKvmd(j, z.x, z.y);
}
function labelOf(z) { return z.text != null ? JSON.stringify(z.text) : ((z.colorName ? z.colorName + ' ' + z.color : '') + (z.near ? ' (' + z.near + ')' : '')).trim() || '-'; }
function zoneLine(z, p) { return '#' + z.id + ' ' + z.type + ' ' + z.x + ',' + z.y + ' ' + z.w + 'x' + z.h + ' kvmd:' + p[0] + ',' + p[1] + ' ' + labelOf(z); }

/* where is this text? zones by their print, then the tightest run of words inside a longer phrase (each word has its own point) */
function squash(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, ''); }
function lev(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let prev = [], cur = [];
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) { cur[0] = i; for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1)); const t = prev; prev = cur; cur = t; }
  return prev[n];
}
function find(j, query) {
  const q = squash(query), out = [];
  if (!q) return out;
  for (const z of j.zones || []) {
    if (z.text == null) continue;
    const whole = squash(z.text), conf = z.conf == null ? 1 : z.conf;
    let best = null;
    if (whole === q) best = { score: 1, point: sendOf(j, z), text: z.text };
    else {
      const ws = z.words && z.words.length > 1 ? z.words : null;
      if (ws) {
        for (let s = 0; s < ws.length; s++) {
          let run = '';
          for (let e = s; e < ws.length; e++) {
            run += squash(ws[e].t);
            if (run.length > q.length + 6) break;
            let sc = 0;
            if (run === q) sc = 0.98;
            else if (run.indexOf(q) >= 0) sc = 0.9 * q.length / run.length;
            else if (Math.abs(run.length - q.length) <= 2 && q.length >= 4) { const d = lev(run, q); if (d <= Math.max(1, Math.floor(q.length / 5))) sc = 0.8 - 0.1 * d; }
            if (sc > 0 && (!best || sc > best.score)) {
              const A = ws[s], B = ws[e];                                                      /* the run's middle: between its first and last word */
              const pa = A.send && j.pointer && j.pointer.kind === 'kvmd' ? A.send : frameToKvmd(j, A.x, A.y), pb = B.send && j.pointer && j.pointer.kind === 'kvmd' ? B.send : frameToKvmd(j, B.x, B.y);
              best = { score: sc, point: [Math.round((pa[0] + pb[0]) / 2), Math.round((pa[1] + pb[1]) / 2)], text: ws.slice(s, e + 1).map((w) => w.t).join(' ') };
            }
          }
        }
      }
      if (!best) {
        if (whole.indexOf(q) >= 0) best = { score: 0.5 * q.length / whole.length, point: sendOf(j, z), text: z.text };
        else if (Math.abs(whole.length - q.length) <= 2 && q.length >= 4) { const d = lev(whole, q); if (d <= Math.max(1, Math.floor(q.length / 5))) best = { score: 0.8 - 0.1 * d, point: sendOf(j, z), text: z.text }; }
      }
    }
    if (!best) continue;
    /* the whole of a button or a field is the thing to click, not just its letters */
    if ((z.type === 'button' || z.type === 'field') && best.text === z.text) best.point = sendOf(j, z);
    out.push({ zone: z, score: Math.round(best.score * (0.5 + 0.5 * conf) * 100) / 100, point: best.point, text: best.text });
  }
  out.sort((p, q2) => (q2.score - p.score) || (p.zone.id - q2.zone.id));
  return out;
}

/* what to click: a zone number, frame pixels, kvmd units, or text to find */
async function resolve(what) {
  if (what == null) die(2, 'click what? a zone number, X,Y frame pixels, kvmd:X,Y, or text');
  let m;
  if ((m = /^\s*kvmd:\s*(-?\d+)\s*,\s*(-?\d+)\s*$/i.exec(what))) return { point: [clamp(+m[1], -32768, 32767), clamp(+m[2], -32768, 32767)], what: 'kvmd ' + m[1] + ',' + m[2] };
  if ((m = /^\s*#?(\d+)\s*$/.exec(what))) {
    const j = await needLatest(), id = +m[1], z = (j.zones || []).filter((q) => q.id === id)[0];
    if (!z) die(1, 'no zone ' + id + ' in the latest manifest (' + (j.zones || []).length + ' zones' + (j.source ? ', from ' + j.source : '') + ')');
    return { point: sendOf(j, z), what: '#' + z.id + ' ' + z.type + ' ' + labelOf(z) + ' at ' + z.x + ',' + z.y };
  }
  if ((m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(what))) {
    const j = await needLatest();
    return { point: frameToKvmd(j, +m[1], +m[2]), what: 'frame ' + m[1] + ',' + m[2] + ' of ' + j.frame.w + 'x' + j.frame.h };
  }
  const j = await needLatest(), hits = find(j, what);
  if (!hits.length) die(1, 'no zone reads ' + JSON.stringify(what) + ' in the latest manifest' + (j.source ? ' (' + j.source + ')' : '') + ' - look at the manifest and click a number');
  const h = hits[0];
  return { point: h.point, what: JSON.stringify(h.text) + ' (#' + h.zone.id + ' ' + h.zone.type + ', score ' + h.score + (hits.length > 1 ? ', next #' + hits[1].zone.id + ' at ' + hits[1].score : '') + ')' };
}

/* ---- the commands ---- */
async function cmdLook() {
  needShots();
  const before = stamp(await latestJSON(true));
  const t0 = Date.now();
  if (!F['no-shot']) { await shot(); note('Win+PrintScreen sent'); }
  /* Chrome throttles a background window's timers. The wake click brings LINCE's window to front
     so it processes the screenshot instantly; then a second click on the same taskbar button
     minimizes it again, putting whatever the model is working on back in front. The screenshot
     was taken before either click, so the manifest describes the screen as it was. */
  const wm = cfg.wake ? /^\s*kvmd:\s*(-?\d+)\s*,\s*(-?\d+)\s*$/i.exec(cfg.wake) : null;
  async function wakeClick() { if (!wm) return; await hid.move(+wm[1], +wm[2]); await sleep(60); await hid.button('left', true); await sleep(60); await hid.button('left', false); }
  if (wm && !F['no-shot']) { await sleep(300); await wakeClick(); note('wake: LINCE to front'); }
  let j = null;
  for (;;) {
    await sleep(400);
    j = await latestJSON(true);
    if (j && stamp(j) !== before) break;
    if (Date.now() - t0 > cfg.timeout * 1000) die(1, 'waited ' + cfg.timeout + ' s and no new manifest appeared at ' + cfg.shots + '/lince-latest.json - is the LINCE page open and watching that folder, and is the folder being served? (a tab hidden for more than 5 minutes may be throttled by Chrome)');
  }
  /* LINCE processed it — now minimize its window so the working screen is back in front.
     Win+Down minimizes the focused window (which is LINCE, since the wake click just raised it).
     A second taskbar click would toggle, which is unreliable. */
  if (wm && !F['no-shot']) { await combo('win+down'); await sleep(200); note('wake: LINCE minimized'); }
  const txt = await latestTXT();
  let png = null;
  if (F.png) png = await savePng(j, F.png);
  if (F.json) console.log(JSON.stringify(j)); else process.stdout.write(txt.endsWith('\n') ? txt : txt + '\n');
  note((j.source || 'manifest') + ' in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s, ' + (j.zones || []).length + ' zones' + (png ? ', screenshot saved as ' + png : ''));
}
async function cmdLast() {
  const j = await needLatest();
  if (F.json) console.log(JSON.stringify(j)); else { const t = await latestTXT(); process.stdout.write(t.endsWith('\n') ? t : t + '\n'); }
}
async function cmdClick(move) {
  const t = await resolve(words[0]);
  await hid.move(t.point[0], t.point[1]); await sleep(80);
  if (!move) {
    const b = F.right ? 'right' : F.middle ? 'middle' : 'left', n = F.double ? 2 : 1, hold = Math.max(20, +F.hold || 60);
    for (let i = 0; i < n; i++) { await hid.button(b, true); await sleep(hold); await hid.button(b, false); if (i + 1 < n) await sleep(90); }
    console.log((n === 2 ? 'double-clicked ' : b === 'left' ? 'clicked ' : b + '-clicked ') + t.what + ' -> kvmd ' + t.point[0] + ',' + t.point[1]);
  } else console.log('moved to ' + t.what + ' -> kvmd ' + t.point[0] + ',' + t.point[1]);
}
async function cmdType() {
  const text = words.join(' ');
  if (!text) die(2, 'type what?');
  await hid.print(text);
  console.log('typed ' + text.length + ' characters');
}
async function cmdKey() {
  if (!words.length) die(2, 'press what? e.g. key enter, key ctrl+l, key win+r');
  const done = [];
  for (const w of words) { try { done.push(await combo(w)); } catch (e) { die(2, e.message); } await sleep(GAP); }
  console.log('pressed ' + done.join('  '));
}
async function cmdScroll() {
  const dir = (words[0] || '').toLowerCase(), n = Math.max(1, Math.round(+words[1] || 1));
  if (dir !== 'up' && dir !== 'down') die(2, 'scroll up or down, then how many notches');
  const dy = (dir === 'down' ? -1 : 1) * cfg.wheelSign * cfg.wheel;
  for (let i = 0; i < n; i++) { await hid.wheel(0, dy); await sleep(GAP); }
  console.log('scrolled ' + dir + ' ' + n + (n === 1 ? ' notch' : ' notches') + ' (delta_y ' + dy + ' each; CADENA_WHEEL_SIGN=-1 if it went the other way)');
}
async function cmdFind() {
  const q = words.join(' ');
  if (!q) die(2, 'find what?');
  const j = await needLatest(), hits = find(j, q);
  if (!hits.length) die(1, 'no zone reads ' + JSON.stringify(q) + (j.source ? ' in ' + j.source : ''));
  if (F.json) { console.log(JSON.stringify(hits.map((h) => ({ id: h.zone.id, type: h.zone.type, score: h.score, text: h.text, kvmd: h.point, x: h.zone.x, y: h.zone.y })))); return; }
  for (const h of hits.slice(0, 8)) console.log(h.score.toFixed(2) + ' ' + zoneLine(h.zone, h.point) + (h.text !== h.zone.text ? '   match ' + JSON.stringify(h.text) + ' at kvmd:' + h.point[0] + ',' + h.point[1] : ''));
}
async function cmdPng() {
  const j = await needLatest();
  if (words[0] && !j.source) { fs.writeFileSync(words[0], await fetchShots(encodeURIComponent(words[0]))); console.log('saved ' + words[0]); return; }
  console.log('saved ' + await savePng(j, words[0]));
}
async function cmdStatus() {
  let lines = [];
  if (cfg.kvm) {
    try {
      const r = await request(cfg.kvm + '/api/auth/check', 'GET', { headers: kvmHeaders(), insecure: cfg.insecure });
      lines.push('KVM ' + cfg.kvm + ': ' + (r.status === 200 ? 'reachable, user accepted' : r.status === 401 || r.status === 403 ? 'reachable, user/password REFUSED (' + r.status + ')' : 'answered ' + r.status));
      if (r.status === 200) {
        try {
          const h = await kvm('GET', '/api/hid'), say = (v) => v === true ? 'online' : v === false ? 'OFFLINE' : 'state unknown';
          lines.push('  HID: ' + say(h.online) + (h.keyboard ? ', keyboard ' + say(h.keyboard.online) : '') + (h.mouse ? ', mouse ' + say(h.mouse.online) + (h.mouse.absolute === true ? ' absolute' : h.mouse.absolute === false ? ' RELATIVE - clicks will land wrong' : '') : ''));
        } catch (e) { lines.push('  HID: /api/hid gave no state (' + e.message + ')'); }
      }
    } catch (e) { lines.push('KVM ' + cfg.kvm + ': cannot reach - ' + e.message); }
  } else lines.push('KVM: not set (--kvm or CADENA_KVM)');
  if (cfg.shots) {
    try {
      const j = await latestJSON(true);
      lines.push('shots ' + cfg.shots + ': ' + (j ? 'reachable, latest ' + (j.source || 'manifest') + (j.at ? ' read ' + j.at : '') + ', ' + (j.zones || []).length + ' zones, pointer ' + (j.pointer ? j.pointer.kind : '?') + ', frame ' + (j.frame ? j.frame.w + 'x' + j.frame.h + ' ' + j.frame.how : '?') : 'reachable, no lince-latest.json yet'));
    } catch (e) { lines.push('shots ' + cfg.shots + ': cannot reach - ' + e.message); }
  } else lines.push('shots: not set (--shots or CADENA_SHOTS)');
  lines.push('proxy: ' + (cfg.proxy || 'none'));
  console.log(lines.join('\n'));
}
async function cmdRaw() {
  const method = (words[0] || '').toUpperCase(), p = words[1];
  if (!method || !p || p[0] !== '/') die(2, 'raw <GET|POST> </api/...> [body]');
  console.log(JSON.stringify(await kvm(method, p, words.slice(2).join(' ') || undefined)));
}

/* ---- serve: watch a folder, process screenshots through LINCE, serve manifests over HTTP ---- */
async function cmdServe() {
  const dir = words[0];
  if (!dir) die(2, 'serve <folder> — the folder screenshots land in, e.g.  serve C:\\Users\\you\\Pictures\\Screenshots');
  const absDir = path.resolve(dir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) die(2, 'not a folder: ' + absDir);
  const port = +(F.port || 7890) || 7890;

  /* find the LINCE engine: --lince flag, or cadena-lince*.html next to this script */
  let lincePath = str(F.lince);
  if (!lincePath) {
    const here = path.dirname(fs.realpathSync(process.argv[1]));
    const candidates = fs.readdirSync(here).filter((f) => /^cadena-lince.*\.html$/i.test(f)).sort();
    if (candidates.length) lincePath = path.join(here, candidates[candidates.length - 1]);     /* latest rev */
  }
  if (!lincePath) die(2, 'cannot find the LINCE engine. Put cadena-lince-r*.html next to this script, or use --lince <path>');
  const LINCE = require(path.resolve(lincePath));
  if (!LINCE || !LINCE.analyze) die(2, lincePath + ' loaded but has no analyze() — is it a LINCE file?');
  console.error('cadena serve: LINCE ' + (LINCE.rev || '?') + ' loaded from ' + lincePath);

  /* the seq counter carries on from what is already in the folder */
  let seq = 0;
  const latestJsonPath = path.join(absDir, 'lince-latest.json');
  try { const j = JSON.parse(fs.readFileSync(latestJsonPath, 'utf8')); if (Number.isInteger(j.seq) && j.seq > 0) seq = j.seq; } catch (e) {}
  console.error('cadena serve: watching ' + absDir + ', seq starts at ' + seq + ', port ' + port);

  /* track what is already in the folder so we only process new arrivals */
  const seen = {};
  const isShot = (name) => /\.(png|jpe?g)$/i.test(name) && !name.startsWith('.');
  const stem = (name) => name.replace(/\.[^.]+$/, '');
  try { for (const f of fs.readdirSync(absDir)) if (isShot(f)) seen[f] = true; } catch (e) {}

  /* process one screenshot: decode → analyze → write manifests */
  function processOne(name) {
    const filePath = path.join(absDir, name);
    let buf;
    try { buf = fs.readFileSync(filePath); } catch (e) { console.error('cadena serve: cannot read ' + name + ': ' + e.message); return; }
    if (buf.length < 100) return;     /* too small to be a real image */

    let img;
    try { img = LINCE.decodeImage(buf); } catch (e) { console.error('cadena serve: cannot decode ' + name + ': ' + e.message); return; }
    const data = img.data.byteOffset % 4 ? new Uint8Array(img.data) : img.data;

    const t0 = Date.now();
    const res = LINCE.analyze(data, img.width, img.height, {});
    const ms = Date.now() - t0;

    seq++;
    const now = new Date().toISOString();
    const opts = { space: 'kvmd', recipe: true, stamp: { seq: seq, source: name, time: now } };
    const txt = LINCE.manifest(res, opts);
    const json = JSON.stringify(LINCE.toJSON(res, opts), null, 1);

    /* write order: per-file pair first, then fixed-name pair, JSON last (the signal) */
    try {
      fs.writeFileSync(path.join(absDir, stem(name) + '.txt'), txt);
      fs.writeFileSync(path.join(absDir, stem(name) + '.json'), json);
      fs.writeFileSync(path.join(absDir, 'lince-latest.txt'), txt);
      fs.writeFileSync(latestJsonPath, json);
    } catch (e) { console.error('cadena serve: cannot write manifests for ' + name + ': ' + e.message); return; }

    console.error('cadena serve: seq ' + seq + ' | ' + name + ' | ' + img.width + 'x' + img.height + ' | ' + res.zones.length + ' zones | ' + ms + ' ms');
  }

  /* poll the folder every 500 ms for new images — same rhythm as the browser WATCH */
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    try {
      const files = fs.readdirSync(absDir);
      for (const f of files) {
        if (!isShot(f) || seen[f]) continue;
        /* a file still being written: its mtime is very recent. Wait for it. */
        try {
          const st = fs.statSync(path.join(absDir, f));
          if (Date.now() - st.mtimeMs < 400) continue;
        } catch (e) { continue; }
        seen[f] = true;
        processOne(f);
        busy = false;
        return;     /* one per tick, so the next tick finds the next */
      }
    } catch (e) { /* folder gone? next tick will try again */ }
    busy = false;
  };
  const timer = setInterval(tick, 500);

  /* HTTP server: serve the folder's files and a directory listing */
  const MIME = { '.txt': 'text/plain', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.html': 'text/html' };
  const server = http.createServer((req, res) => {
    const u = decodeURIComponent((req.url || '/').split('?')[0]);
    if (u === '/' || u === '') {
      /* directory listing — same shape as tailscale serve's, so cadena's client doesn't care which one */
      try {
        const files = fs.readdirSync(absDir).sort();
        const links = files.map((f) => '<a href="' + encodeURIComponent(f) + '">' + f.replace(/</g, '&lt;') + '</a>').join('\n');
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><pre>\n' + links + '\n</pre></body></html>\n');
      } catch (e) { res.writeHead(500); res.end('cannot list folder'); }
      return;
    }
    const name = u.replace(/^\/+/, '');
    if (name.includes('..') || name.includes('/') || name.includes('\\')) { res.writeHead(400); res.end('bad path'); return; }
    const filePath = path.join(absDir, name);
    let buf;
    try { buf = fs.readFileSync(filePath); } catch (e) { res.writeHead(404); res.end('not found'); return; }
    const ext = path.extname(name).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
    res.end(buf);
  });

  server.listen(port, '0.0.0.0', () => {
    console.error('cadena serve: listening on http://0.0.0.0:' + port + '/');
    console.error('cadena serve: a client reaches this with --shots http://<this-machine>:' + port);
    console.error('cadena serve: Ctrl+C to stop');
  });

  /* stay alive until killed */
  process.on('SIGINT', () => { clearInterval(timer); server.close(); console.error('\ncadena serve: stopped at seq ' + seq); process.exit(0); });
  process.on('SIGTERM', () => { clearInterval(timer); server.close(); process.exit(0); });
  await new Promise(() => {});     /* never resolves — the server runs until killed */
}

const CMDS = { look: cmdLook, last: cmdLast, click: () => cmdClick(false), move: () => cmdClick(true), type: cmdType, key: cmdKey, scroll: cmdScroll, find: cmdFind, png: cmdPng,
  shot: async () => { await shot(); console.log('pressed Win+PrintScreen'); }, status: cmdStatus, raw: cmdRaw, serve: cmdServe };
function finish(code, msg) { process.exitCode = code; if (msg) process.stderr.write('cadena: ' + msg + '\n', () => process.exit(code)); }
if (!cmd) { console.log(HELP); process.exitCode = 2; }
else if (!CMDS[cmd]) finish(2, 'unknown command ' + JSON.stringify(cmd) + ' (try --help)');
else CMDS[cmd]().then(() => { process.exitCode = 0; }, (e) => finish(e instanceof Fail ? e.code : 2, e && e.message ? e.message : String(e)));
