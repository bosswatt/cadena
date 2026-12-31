# Apex

Apex is a neural network trained for OCR on screenshots. It has an input layer, two hidden layers of 256 and 128 neurons, and an output layer. That comes to about 220,000 parameters.

## What it does

It looks at one character at a time. Each character is cut out of the screenshot and scaled into a 24×28 pixel window so capital letters are always 14 pixels tall and sit on the same baseline row. It also gets one extra input saying whether the line contains lowercase letters, which helps it tell, for example, a capital O from a lowercase o. It then picks one of 118 answers: upper- and lowercase letters, digits, punctuation, symbols like ™, €, ±, arrows, checkmarks and stars, plus a "not a character" option for anything it shouldn't read.

## Why it can be so small

The network does only the easy part. The hand-written code around it does the hard work: finding lines of text, separating characters, normalizing their size and position, and choosing where to split letters that touch, by trying different cut points and keeping whichever reading scores best. It also uses the network's confidence across a whole word to settle look-alikes such as I, l and 1. With everything that carefully prepared, recognizing clean screen fonts is a much easier problem than general OCR.

The weights are stored as 8-bit integers with a scale factor for each neuron, a compression trick that keeps quality while cutting size to a quarter. End result is about 220 KB of data, encoded as text and pasted straight into the HTML, and unpacked once when the page loads.

# CADENA

**A zero-dependency toolkit for giving cloud LLM sessions physical control of any computer and alt display enabled phones**

An LLM running in a container can't touch a desktop: no DOM, no accessibility tree, no browser API. CADENA closes that gap with pixels in, USB out: a screenshot is taken on the target machine, LINCE reads it into a manifest of clickable zones, and the coordinates are sent back through the KVM's HID endpoint as real mouse and keyboard events. The target machine sees a normal user.

The entire existing ecosystem of Tailscale + LLM projects involves tunneling *to* the LLM - deploying it on a server, wrapping it in Tailscale, reaching it remotely. CADENA builds it **outbound**: from inside the container, onto the operator's own network, through a KVM, into a physical device.

### Reach — any screen is an API

Every walled-garden ecosystem that deliberately offers no programmatic interface becomes accessible at the pixel level.  Agents can now use:

- **Bluetooth-locked with no export systems**
- **Locked-down Windows machines and ports**
- **Any mobile application with no web equivalent**
- **Forums and platforms that actively block bot traffic** 

### Voice — identity and autonomy

The phone number serves as an identity root for modern digital infrastructure. It receives 2FA codes, holds logged-in sessions, gets push notifications for auth approvals. Every service that trusts "the person holding this phone" now may include LLM's in that trust boundary as a legitimate holder of the credential, **authorized by the operator.**

This collapses the single largest source of friction in multi-step autonomous workflows: authentication gates. Every login prompt, every "verify it's you" challenge, every "click the link we sent" step is currently a full stop that requires the operator to return and manually intervene. With a TOTP app on the phone, the LLM can self-authenticate within the boundary the **operator defined.**

## What's in the repo

| File | What it is |
|---|---|
| `cadena-lince-r3.html` | LINCE engine r3 — screen reader, runs in browser or as a Node module. |
| `lince.html` | Standalone LINCE — drop a screenshot, get zones. Browser UI for manual analysis. |
| `cadena-grid-r1.html` | Grid overlay tool — visual coordinate reference for calibrating click targets. |
| `CADENA KVM-LLM Recipe.txt` | Tested setup recipe on LLM side for Tailscale + headless Chromium + KVMD |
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

[Unlicense](https://unlicense.org) — public domain.

---

Scott Leonard · Boss Watt LLC · 2026
