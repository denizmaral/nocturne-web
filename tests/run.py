"""End-to-end tests in a real Gecko browser (Zen or Firefox), headless.

Each test page is loaded twice: without the extension (the original look) and with it.
Every text run must come out as the dark version of its original colours (same engine as
color.js), keep readable contrast, and images must be untouched.

    python3 tests/run.py [path/to/zen-or-firefox]
"""
import json, os, sys, time, zipfile
from selenium import webdriver
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.common.by import By

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import server

BROWSER = sys.argv[1] if len(sys.argv) > 1 else "/Applications/Zen.app/Contents/MacOS/zen"
PAGES = {"latency": 2.5, "shadow": 2.5, "scheme": 1.5, "classes": 1.5, "vars": 1.5, "cross": 2.0, "inline": 1.5, "dark": 1.5, "dynamic": 3.5, "csp": 1.5, "blend": 7.0, "blendgrid": 3.5, "blendlate": 3.0}
COLLECT = open(os.path.join(HERE, "collect.js")).read()
COLOR_JS = open(os.path.join(ROOT, "src", "color.js")).read()

def build_xpi():
    path = os.path.join(HERE, ".build", "nocturne-web-test.xpi")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with zipfile.ZipFile(path, "w") as z:
        for top in ["manifest.json", "src", "popup", "icons"]:
            full = os.path.join(ROOT, top)
            if os.path.isfile(full): z.write(full, top)
            else:
                for d, _, files in os.walk(full):
                    for f in files: z.write(os.path.join(d, f), os.path.relpath(os.path.join(d, f), ROOT))
    return path

def collect_all(with_extension):
    o = Options(); o.binary_location = BROWSER; o.add_argument("-headless")
    d = webdriver.Firefox(options=o)
    d.set_window_size(1000, 900)
    try:
        if with_extension: d.install_addon(build_xpi(), temporary=True); time.sleep(0.5)
        out = {}
        for page, wait in PAGES.items():
            d.get(f"http://127.0.0.1:8001/{page}.html"); time.sleep(wait)
            out[page] = d.execute_script(COLLECT)
            if page in BLEND_PHOTOS: out[page]["pixels"] = photo_pixels(d, BLEND_PHOTOS[page])
        expected = None
        if with_extension:
            d.get("http://127.0.0.1:8001/classes.html")
            out["_adjust"] = d.execute_script(COLOR_JS + """
              const {Color} = globalThis.NocturneColor;
              const f = (c, role) => { const x = new Color(c[0]/255, c[1]/255, c[2]/255, c[3]).adjusted(role); return [...x.bytes, x.a]; };
              const pages = arguments[0], res = {};
              for (const [p, data] of Object.entries(pages)) res[p] = data.runs.map(r => ({fg: f(r.fg, 'text'), bg: r.bg && f(r.bg, 'bg')}));
              res._icon = arguments[1] && f(arguments[1], 'text');
              res._boxes = Object.fromEntries(Object.entries(arguments[2]).map(([k, c]) => [k, c && f(c, 'bg')]));
              return res;""", BEFORE, BEFORE["inline"]["icon"], BEFORE["blend"]["blend"])
        return out
    finally:
        d.quit()

def png_rgb(data):
    """Decodes an 8-bit RGB or RGBA PNG (what Gecko's screenshots are) into rows of (r, g, b)."""
    import struct, zlib
    pos, idat = 8, b""
    while pos < len(data):
        n, kind = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + n]; pos += 12 + n
        if kind == b"IHDR": w, h, _, ctype = struct.unpack(">IIBB", body[:10])
        elif kind == b"IDAT": idat += body
    bpp = {2: 3, 6: 4}[ctype]; raw = zlib.decompress(idat); stride = w * bpp
    rows, prev, i = [], bytearray(stride), 0
    for _ in range(h):
        f, line = raw[i], bytearray(raw[i + 1:i + 1 + stride]); i += 1 + stride
        for x in range(stride):
            a = line[x - bpp] if x >= bpp else 0; b = prev[x]; c = prev[x - bpp] if x >= bpp else 0
            if f == 1: line[x] = (line[x] + a) & 255
            elif f == 2: line[x] = (line[x] + b) & 255
            elif f == 3: line[x] = (line[x] + (a + b) // 2) & 255
            elif f == 4:
                p = a + b - c; pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append([tuple(line[x:x + 3]) for x in range(0, stride, bpp)]); prev = line
    return rows

# Blend pages: what each photo looks like on screen, at its corner (the photo's white) and centre (#334).
BLEND_PHOTOS = {"blend": ["photo%d" % i for i in range(1, 21) if i not in (13, 19)] + ["swatch", "swatch2", "swatch3"], "blendlate": ["photo13"]}
def photo_pixels(d, ids):
    out = {}
    for pid in ids:
        rows = png_rgb(d.find_element(By.ID, pid).screenshot_as_png)
        out[pid] = {"corner": list(rows[1][1]), "centre": list(rows[len(rows) // 2][len(rows[0]) // 2])}
    return out

def close(a, b, tol=3): return a is not None and b is not None and all(abs(x - y) <= tol for x, y in zip(a[:3], b[:3]))

def lum(c):
    f = lambda v: v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
    r, g, b = (x / 255 for x in c[:3]); return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)

def contrast(a, b):
    x, y = lum(a), lum(b); return (max(x, y) + 0.05) / (min(x, y) + 0.05)

server.start()
BEFORE = collect_all(False)
AFTER = collect_all(True)
ADJ = AFTER.pop("_adjust")
failures = 0
for page in PAGES:
    b, a, issues = BEFORE[page], AFTER[page], []
    if page == "scheme":
        # Forced light colour schemes must end up dark (light-dark() and system colours).
        for r in a["runs"]:
            if lum(r["bg"]) > 0.05 or lum(r["fg"]) < 0.5: issues.append(f"'{r['t']}': still light (bg {r['bg'][:3]}, fg {r['fg'][:3]})")
    elif page == "dark":
        if a["gate"]: issues.append("already-dark page was darkened")
        if [r["fg"] for r in a["runs"]] != [r["fg"] for r in b["runs"]]: issues.append("already-dark page colours changed")
    else:
        if not a["gate"]: issues.append("gate attribute not set")
        if len(a["runs"]) != len(b["runs"]): issues.append(f"run count {len(a['runs'])} vs {len(b['runs'])}")
        for rb, ra, exp in zip(b["runs"], a["runs"], ADJ[page]):
            t = ra["t"]
            if rb["image"]:
                if not close(ra["fg"], rb["fg"], 0): issues.append(f"'{t}': text on an image background changed {rb['fg']} -> {ra['fg']}")
                continue
            if not close(ra["bg"], exp["bg"]): issues.append(f"'{t}': bg {ra['bg'][:3]} expected {exp['bg'][:3]} (was {rb['bg'][:3]})")
            if not rb["link"] and not close(ra["fg"], exp["fg"]): issues.append(f"'{t}': fg {ra['fg'][:3]} expected {exp['fg'][:3]} (was {rb['fg'][:3]})")
            cb, ca = contrast(rb["fg"], rb["bg"]), contrast(ra["fg"], ra["bg"])
            if ca < 4.5 and ca < cb - 0.5: issues.append(f"'{t}': contrast {cb:.1f} -> {ca:.1f}")
    if a.get("placeholder"): issues.append("placeholder still present after start")
    if page == "latency":
        if a["frames"] not in ("0", "1"): issues.append(f"insertRule content took {a['frames']} frames to turn dark (want 0-1)")
    if page == "inline":
        if not close(a["icon"], ADJ["_icon"]): issues.append(f"icon fill {a['icon']} expected {ADJ['_icon']}")
        if a["art"] != b["art"]: issues.append("multi-colour SVG illustration was recoloured")
    if page == "classes" and a["photoFilter"] not in (None, "none"): issues.append("image has a filter")
    if page == "blend":
        # What the user sees: a darkening-blended photo on a box we darkened shows its own white
        # and its own colours, whether its box turns white (the photo fills it, no text) or the
        # blend is dropped (padded tile, two photos, gradient, text card). On a box the site made
        # dark itself it looks as before. When the page stops blending, the overrides stop too.
        px, x, want = a["pixels"], a["blend"], ADJ["_boxes"]
        white, photo = [255, 255, 255], [0x33, 0x33, 0x44]
        for pid in ["photo%d" % i for i in (1, 2, 4, 5, 7, 9, 10, 11, 12, 14, 15, 20)] + ["swatch", "swatch2", "swatch3"]:
            if not close(px[pid]["corner"], white): issues.append(f"{pid}: its white shows as {px[pid]['corner']} on screen")
            if not close(px[pid]["centre"], photo): issues.append(f"{pid}: its colour shows as {px[pid]['centre']}, want #334")
        for pid in ("photo3", "photo6", "photo8", "photo16"):
            if not close(px[pid]["corner"], b["pixels"][pid]["corner"]): issues.append(f"{pid}: on a box we left alone, changed {b['pixels'][pid]['corner']} -> {px[pid]['corner']}")
        for box in ("frame", "frame2", "frame3", "lateBox", "frameDuo"):
            if not close(x[box], white): issues.append(f"{box}: box filled by a blended photo is {x[box] and x[box][:3]}, want white")
        for box in ("tile", "pair", "card", "card2", "card3", "frame4", "frameBurn", "frameText"):
            if not close(x[box], want[box]): issues.append(f"{box}: {x[box] and x[box][:3]}, want its dark version {want[box][:3]}")
        for box in ("brand", "native", "own", "frameOwn"):
            if not close(x[box], b["blend"][box]): issues.append(f"{box}: a box we left alone changed {b['blend'][box]} -> {x[box]}")
        if "gradient" not in (a["gradImage"] or ""): issues.append(f"grad: lost its gradient ({a['gradImage']})")
        # Documented limits (darkenedByUs): a box the site makes dark by an overriding rule or a var()
        # counts as ours, so its photo is shown on white instead of crushed. If provenance becomes
        # exact, these change on purpose; if it gets looser or stricter by accident, they catch it.
        for box, pid in (("ownOverride", "photo17"), ("vbox", "photo18")):
            if not close(x[box], white): issues.append(f"{box} (documented limit): box {x[box] and x[box][:3]}, expected white")
            if not close(px[pid]["corner"], white) or not close(px[pid]["centre"], photo): issues.append(f"{pid} (documented limit): photo shows {px[pid]}, expected visible")
    if page == "blendlate":
        # A stylesheet added later makes the box one we darken: fixed when it is copied, before the 5 s poll.
        px, white = a["pixels"]["photo13"], [255, 255, 255]
        if not close(px["corner"], white) or not close(px["centre"], [0x33, 0x33, 0x44]): issues.append(f"photo13 shows {px} 1.5 s after the stylesheet that made its box ours")
        if not close(a["blend"]["lateSheet"], white): issues.append(f"lateSheet: {a['blend']['lateSheet']}, want white")
    if page == "blendgrid":
        # 400 blended photos added in one task: all fixed, and the work before the next task (our
        # check runs there, before paint) costs less than one frame at 60 Hz more than without us.
        if a["gridWhite"] != 400: issues.append(f"{a['gridWhite']} of 400 photo boxes kept white")
        extra = float(a["addMs"] or "nan") - float(b["addMs"] or "nan")
        if not extra < 1000 / 60: issues.append(f"adding 400 blended photos took {extra:.1f} ms longer with the extension (want under one frame)")
    failures += bool(issues)
    print(("PASS " if not issues else "FAIL ") + page + "".join("\n   " + i for i in issues))
print("ALL PASS" if not failures else f"{failures} page(s) failed")
sys.exit(1 if failures else 0)
