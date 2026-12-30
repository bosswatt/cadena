# CADENA

**The chain.** A zero-dependency toolkit for giving cloud LLM sessions physical control of real computers through hardware KVM devices.

An LLM running in a container can't touch a desktop — no DOM, no accessibility tree, no browser API. CADENA closes that gap with pixels in, USB out: a screenshot is taken on the target machine, LINCE reads it into a manifest of clickable zones, and the coordinates are sent back through the KVM's HID endpoint as real mouse and keyboard events. The target machine sees a normal user. No agent framework, no browser automation, no bot detection surface.

```
┌─────────────────┐     ┌──────────────┐     ┌─────────────────┐
│  LLM session    │     │   KVM device  │     │  Target machine │
│  (container)    │────▶│  (PiKVM /     │────▶│  (any OS, any   │
│                 │◀────│   GL-KVM)     │◀────│   resolution)   │
│  cadena-r4.js   │     │  USB HID out  │     │  screenshots in │
│  client side    │     │  video in     │     │                 │
└─────────────────┘     └──────────────┘     └─────────────────┘
        │                                            │
        │            Tailscale tailnet               │
        └────────────────────────────────────────────┘
```

## What's in the repo

| File | What it is |
|---|---|
| `cadena-r4.js` | The chain itself — server and client in one file. Node 18+, no dependencies. |
| `cadena-lince-r3.html` | LINCE engine r3 — screen reader, runs in browser or as a Node module. |
| `cadena-lince-r4.html` | LINCE engine r4. |
| `cadena-lince-r5-1.html` | LINCE engine r5.1 — latest rev. Watched-folder mode with seq counter, full manifest pipeline. |
| `lince.html` | Standalone LINCE — drop a screenshot, get zones. Browser UI for manual analysis. |
| `lince-reloaded.html` | LINCE (reloaded) — updated standalone with the same analysis engine. |
| `cadena-grid-r1.html` | Grid overlay tool — visual coordinate reference for calibrating click targets. |
| `CADENA KVM-LLM Recipe.txt` | Tested setup recipe: Tailscale + headless Chromium + KVMD, with the coordinate math explained. |
| `LICENSE.txt` | Unlicense (public domain). |

## How the chain works

### 1. The server watches for screenshots

Run the server on the box whose screen is being controlled:

```bash
node cadena-r4.js serve C:\Users\you\Pictures\Screenshots
```

It watches the folder for new PNGs/JPEGs, runs each through LINCE's analysis engine, and writes manifests:
- A `.txt` and `.json` per screenshot (human-readable and structured)
- `lince-latest.txt` and `lince-latest.json` (fixed names — the signal the client polls)
- An HTTP server on port 7890 so the client can reach them over the network

### 2. The client drives the target

From wherever the LLM has a shell:

```bash
# Take a screenshot and read what's on screen
node cadena-r4.js look

# Click zone #37 from the manifest
node cadena-r4.js click 37

# Click by text — fuzzy-matched against all zones
node cadena-r4.js click "Log In"

# Type text (ASCII, US keymap)
node cadena-r4.js type Hello, world

# Press key combos
node cadena-r4.js key ctrl+l
node cadena-r4.js key win+r

# Scroll
node cadena-r4.js scroll down 3

# Check connectivity
node cadena-r4.js status
```

The loop: `look` → read the manifest → decide → `click` / `type` / `key` → `look` again.

### 3. The coordinate math

KVMD uses center-origin signed 16-bit coordinates: `(0,0)` is screen center, `(-32768,-32768)` is top-left, `(32767,32767)` is bottom-right.

LINCE outputs coordinates in the frame the model sees (e.g. 1456×819 pixels).

The conversion:

```
to_x = (lince_x / frame_w - 0.5) × 65535
to_y = (lince_y / frame_h - 0.5) × 65535
```

Frame dimensions cancel out — works for any resolution, any DPI scaling factor.

## LINCE — the screen reader

LINCE is a four-stage image analysis engine built into a single HTML file that doubles as a Node module:

1. **Plates and ink** — color segmentation, background detection, component extraction
2. **Print** — ink components grouped into chains (text on a baseline), then lines, then readable units
3. **The reader** — a small neural network classifies each glyph window; decoding produces text
4. **Zones** — text becomes phrases; a phrase on a small plate becomes a button; drawn shapes become icons; everything gets a click coordinate

No external model runs at analysis time. The network weights are baked into the file as base64. It reads a raw screenshot and returns structured zones with text, bounding boxes, types (button, field, icon, label), and pointer coordinates in whatever space the caller asks for.

### LINCE as a browser tool

Open any `lince*.html` or `cadena-lince*.html` in a browser. Drop a screenshot or point it at a folder (WATCH mode) and it shows the zones overlaid on the image with a text manifest.

### LINCE as a Node module

```javascript
const LINCE = require('./cadena-lince-r5-1.html');

const buf = fs.readFileSync('screenshot.png');
const img = LINCE.decodeImage(buf);
const result = LINCE.analyze(img.data, img.width, img.height, {});
const manifest = LINCE.manifest(result, { space: 'kvmd' });
```

The `serve` command in `cadena-r4.js` loads LINCE this way — no browser needed on the server.

## Configuration

All settings via flags or environment variables:

| Flag | Env var | What |
|---|---|---|
| `--kvm URL` | `CADENA_KVM` | The KVM device (e.g. `https://100.104.4.113`) |
| `--user U` | `CADENA_USER` | KVM username (default: `admin`) |
| `--pass P` | `CADENA_PASS` | KVM password (default: `admin`) |
| `--shots URL` | `CADENA_SHOTS` | Where the server is (e.g. `http://box:7890`) |
| `--proxy URL` | `CADENA_PROXY` | Tailscale proxy (e.g. `socks5://localhost:1055`) |
| `--insecure` | `CADENA_INSECURE=1` | Accept the KVM's self-signed certificate |
| `--timeout S` | `CADENA_TIMEOUT` | How long `look` waits for a manifest (default: 30) |

Use `node --env-file=cadena.env cadena-r4.js ...` to load from a file.

## Network setup

The tested path uses **Tailscale** to bridge the container and the target machine onto one tailnet. Inside a container without TUN access, Tailscale runs in userspace mode with a SOCKS5 proxy:

```bash
tailscaled --tun=userspace-networking \
  --socks5-server=localhost:1055 \
  --outbound-http-proxy-listen=localhost:1056 \
  --state=/tmp/tailscale-state &

tailscale up
```

The client uses `--proxy socks5://localhost:1055` to route through it. The KVM's self-signed cert is handled by `--insecure`.

## Tested hardware

- **KVM:** GL-RMQ1 (GL-KVM), PiKVM — any KVMD-compatible device with absolute mouse mode
- **Target:** Windows 11 (3840×2160, 200% scaling) — coordinate normalization means DPI scaling doesn't matter
- **Network:** Tailscale tailnet, SOCKS5 proxy for container egress

## Client commands

| Command | What it does |
|---|---|
| `look` | Win+PrintScreen → wait for manifest → print zones |
| `last` | Print the latest manifest again (no new screenshot) |
| `click <what>` | Click a zone number, pixel coords, kvmd coords, or text |
| `move <what>` | Move the pointer without clicking |
| `type <text>` | Type text on the target |
| `key <combo>` | Press key combos (`ctrl+l`, `win+r`, `alt+f4`) |
| `scroll <up\|down> [N]` | Scroll the wheel |
| `find <text>` | Search the manifest for text, best match first |
| `png [file]` | Download the latest screenshot |
| `shot` | Press Win+PrintScreen without waiting |
| `status` | Check KVM and server reachability |
| `raw <METHOD> <path>` | Raw KVMD API call |
| `serve <folder>` | Run the server (LINCE + HTTP, watches for screenshots) |

## License

[Unlicense](https://unlicense.org) — public domain. Do whatever you want with it.

---

Scott Leonard · Boss Watt LLC · 2026
