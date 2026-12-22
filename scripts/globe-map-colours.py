# Usage: python3 scripts/globe-map-colours.py DATA_DIR public [world | tiles | <row>_<col>]
#
# Builds the Network globe in the owner's map colours (chosen 2026-12-22,
# "your map colours, with terrain"): cyan sea that lightens over shallow water
# and along coasts, mint land that turns cream where the ground is dry and white
# where it is permanent ice, towns a shade darker than the ground.
#
# DATA_DIR (not committed; public-domain sources, downloaded 2026-12-22):
#   ne_10m_land.geojson, ne_10m_lakes.geojson  Natural Earth 1:10m
#       (github.com/nvkelso/natural-earth-vector, geojson/)
#   bmng-dec-21600.jpg  NASA Blue Marble Next Generation with topography and
#       bathymetry, December, 21600 x 10800
#       (world.topo.bathy.200412.3x21600x10800.jpg, assets.science.nasa.gov)
#
# Coastlines and lakes are drawn from the vectors at each level's own size
# (2x supersampled, then reduced), so edges are sharp at every zoom:
#   earth-night-artium-v9.jpg     4096 x 2048
#   earth-night-artium-hd-v9.jpg  8192 x 4096
#   globe-tiles/v7/<row>_<col>-night.jpg  2048 px per 15 degrees (the land squares in v4/index.json)
# Ground and sea depth come from the NASA photo at its full 60 px per degree for
# the tiles. Every field is computed with a margin and placed by latitude and
# longitude, so neighbouring tiles and the world maps join without a seam.
# Town areas come from the Mix B pictures (v8 maps, v6 tiles: amber = town).
# JPEGs keep full colour resolution (4:4:4): sea and land differ mostly in hue,
# and the usual 4:2:0 would smear every coastline.
import json, math, os, sys
import numpy as np
from PIL import Image, ImageDraw

Image.MAX_IMAGE_PIXELS = None
DATA, PUB = sys.argv[1], sys.argv[2]
ONLY = sys.argv[3] if len(sys.argv) > 3 else "all"
Q = 92

def hx(c):
    c = c.lstrip("#"); return np.array([int(c[i:i + 2], 16) for i in (0, 2, 4)], np.float32) / 255

GREEN, SEMI, CREAM, ICE = hx("#BDECB9"), hx("#D7EDB9"), hx("#F9F5DA"), hx("#F2F5F7")
DEEP, SHELF = hx("#5CC9F2"), hx("#A3E1F8")
COAST_SIGMA_DEG = 0.12      # width of the lighter water along every coast

# ---- vectors ---------------------------------------------------------------
def load_rings(path):
    out = []   # (outer ring, [holes], bbox)
    for f in json.load(open(path))["features"]:
        g = f["geometry"]
        polys = g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]
        for p in polys:
            rings = [np.asarray(r, np.float64)[:, :2] for r in p]
            o = rings[0]
            out.append((o, rings[1:], (o[:, 0].min(), o[:, 1].min(), o[:, 0].max(), o[:, 1].max())))
    return out

LAND = load_rings(f"{DATA}/ne_10m_land.geojson")
LAKES = load_rings(f"{DATA}/ne_10m_lakes.geojson")

def raster(lon_min, lat_max, ppd, w, h, ss=2):
    """Land (1) / water (0) over a lat/lng box, anti-aliased, float32 w x h."""
    W, H = w * ss, h * ss
    k = ppd * ss
    lon_max, lat_min = lon_min + w / ppd, lat_max - h / ppd
    im = Image.new("L", (W, H), 0)
    dr = ImageDraw.Draw(im)
    def draw(polys, fill, hole_fill):
        for outer, holes, (x0, y0, x1, y1) in polys:
            if y1 < lat_min or y0 > lat_max:
                continue
            for shift in (-360.0, 0.0, 360.0):
                if x1 + shift < lon_min or x0 + shift > lon_max:
                    continue
                def px(r):
                    a = np.empty_like(r)
                    a[:, 0] = (r[:, 0] + shift - lon_min) * k
                    a[:, 1] = (lat_max - r[:, 1]) * k
                    return a.ravel().tolist()
                if len(outer) >= 3:
                    dr.polygon(px(outer), fill=fill)
                for hole in holes:
                    if len(hole) >= 3:
                        dr.polygon(px(hole), fill=hole_fill)
    draw(LAND, 255, 0)
    draw(LAKES, 0, 255)       # lakes cut out of the land; their islands put back
    if ss > 1:
        im = im.reduce(ss)
    return np.asarray(im).astype(np.float32) / 255

# ---- smooth helpers ----------------------------------------------------------
def gblur(a, sigma, wrap=False):
    if sigma <= 0:
        return a
    r = max(1, int(3 * sigma + 0.5))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2); k /= k.sum()
    if wrap:
        p = np.concatenate([a[:, -r:], a, a[:, :r]], axis=1)
    else:
        p = np.concatenate([np.repeat(a[:, :1], r, 1), a, np.repeat(a[:, -1:], r, 1)], axis=1)
    a = sum(k[i] * p[:, i:i + a.shape[1]] for i in range(2 * r + 1))
    p = np.concatenate([np.repeat(a[:1], r, 0), a, np.repeat(a[-1:], r, 0)], axis=0)
    return sum(k[i] * p[i:i + a.shape[0]] for i in range(2 * r + 1)).astype(np.float32)

# ---- ground and depth from the NASA photo ----------------------------------
BMNG = Image.open(f"{DATA}/bmng-dec-21600.jpg")
BMNG.draft("RGB", BMNG.size)

# Greenland (its ice is permanent): the largest land polygon lying wholly
# between 75W and 10W that reaches past 80N.
GREENLAND = max((p for p in LAND if p[2][0] > -75 and p[2][2] < -10 and p[2][3] > 80),
                key=lambda p: (p[2][2] - p[2][0]) * (p[2][3] - p[2][1]))

def greenland(lon_min, lat_max, ppd, w, h):
    x0, y0, x1, y1 = GREENLAND[2]
    if lat_max < y0 or lat_max - h / ppd > y1 or lon_min > x1 or lon_min + w / ppd < x0:
        return np.zeros((h, w), np.float32)
    im = Image.new("L", (w, h), 0)
    o = GREENLAND[0]
    pts = np.empty_like(o); pts[:, 0] = (o[:, 0] - lon_min) * ppd; pts[:, 1] = (lat_max - o[:, 1]) * ppd
    ImageDraw.Draw(im).polygon(pts.ravel().tolist(), fill=255)
    return np.asarray(im).astype(np.float32) / 255

def fields(rgb, lon_min, lat_max, ppd, blur, wrap):
    """dry / ice / shallow over an RGB crop whose top-left pixel corner is (lon_min, lat_max)."""
    R, G, B = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    s = R + G + B + 1e-4
    L = 0.299 * R + 0.587 * G + 0.114 * B
    h, w = R.shape
    lat = (lat_max - (np.arange(h, dtype=np.float32) + 0.5) / ppd)[:, None]
    lon = (lon_min + (np.arange(w, dtype=np.float32) + 0.5) / ppd)[None, :]
    lon = (lon + 180) % 360 - 180
    # December photo: northern snow is seasonal, so white counts as ice only on
    # Antarctica, Greenland (not Iceland) and the high Arctic islands.
    permanent = np.maximum.reduce([
        (lat < -60).astype(np.float32) * np.ones_like(lon),           # Antarctica
        np.clip((lat - 72) / 8, 0, 1) * np.ones_like(lon),             # high Arctic islands, faded in
        greenland(lon_min, lat_max, ppd, w, h),                        # Greenland's own outline
    ])
    # Dry ground = bright bare earth with a reddish cast. Brightness decides:
    # December farmland and bare forest are as reddish as a desert but dark
    # (eastern US ~0.23 against the Sahara ~0.63, US Southwest ~0.36). Seasonal
    # snow (white, outside the permanent ice) is not dryness.
    redness = (R - G) / s
    snow = np.clip((L - 0.50) / 0.20, 0, 1) * np.clip(1 - (rgb.max(-1) - rgb.min(-1)) / 0.20, 0, 1) * (1 - permanent)
    dry = np.clip((L - 0.27) / 0.15, 0, 1) * np.clip((redness + 0.01) / 0.05, 0, 1) * (1 - snow)
    ice = np.clip((L - 0.55) / 0.2, 0, 1) * np.clip(1 - (rgb.max(-1) - rgb.min(-1)) / 0.25, 0, 1) * permanent
    shallow = np.clip((B - 0.30) / 0.35, 0, 1)
    return {k: gblur(v.astype(np.float32), blur, wrap) for k, v in (("dry", dry), ("ice", ice), ("shallow", shallow))}

def fields_region(lon0, lat_top, deg_w, deg_h, w, h):
    """Fields for a tile, from the full-size photo, with a margin, resampled smoothly to w x h."""
    SW, SH = BMNG.size
    ppd = SW / 360
    m = 12
    x0, y0 = (lon0 + 180) * ppd, (90 - lat_top) * ppd
    x1, y1 = x0 + deg_w * ppd, y0 + deg_h * ppd
    cx0, cy0 = max(0, int(x0) - m), max(0, int(y0) - m)
    cx1, cy1 = min(SW, int(math.ceil(x1)) + m), min(SH, int(math.ceil(y1)) + m)
    rgb = np.asarray(BMNG.crop((cx0, cy0, cx1, cy1)).convert("RGB")).astype(np.float32) / 255
    f = fields(rgb, cx0 / ppd - 180, 90 - cy0 / ppd, ppd, 2.5, False)
    box = (x0 - cx0, y0 - cy0, x1 - cx0, y1 - cy0)
    return {k: np.clip(np.asarray(Image.fromarray(v).resize((w, h), Image.BICUBIC, box=box)), 0, 1) for k, v in f.items()}

def fields_world(w, h):
    src = BMNG.resize((w, h), Image.LANCZOS) if BMNG.size != (w, h) else BMNG
    rgb = np.asarray(src.convert("RGB")).astype(np.float32) / 255
    return fields(rgb, -180, 90, w / 360, 1.0, True)

# ---- compose ---------------------------------------------------------------
def compose(land, coast, f, town):
    d = f["dry"][..., None]
    ground = np.where(d < 0.5, GREEN + (SEMI - GREEN) * (d / 0.5), SEMI + (CREAM - SEMI) * ((d - 0.5) / 0.5))
    ground = ground + (ICE - ground) * f["ice"][..., None]
    ground = ground * (1 - 0.05 * town * land)[..., None]
    sea = DEEP + (SHELF - DEEP) * np.clip(f["shallow"] * 0.75 + coast * 0.35, 0, 1)[..., None]
    out = sea * (1 - land[..., None]) + ground * land[..., None]
    return Image.fromarray((np.clip(out, 0, 1) * 255 + 0.5).astype(np.uint8))

def towns(mixb):
    a = np.asarray(mixb.convert("RGB")).astype(np.float32)
    return np.clip(((a.max(-1) - a.min(-1)) - 22) / 40, 0, 1)

def save(img, path):
    img.save(path, quality=Q, subsampling=0, optimize=True)
    return os.path.getsize(path)

def build_world(mixb_name, out_name, w, h, ss):
    ppd = w / 360
    sig = COAST_SIGMA_DEG * ppd
    pad = int(4 * sig) + 2
    land = raster(-180 - pad / ppd, 90, ppd, w + 2 * pad, h, ss)
    coast = gblur(land, sig)[:, pad:pad + w]
    land = land[:, pad:pad + w]
    coast = np.clip(coast - land, 0, 1) * (1 - land)
    town = towns(Image.open(f"{PUB}/{mixb_name}").resize((w, h), Image.LANCZOS))
    n = save(compose(land, coast, fields_world(w, h), town), f"{PUB}/{out_name}")
    print(out_name, w, "x", h, round(n / 1e6, 2), "MB", flush=True)

def build_tile(name, deg, size):
    row, col = map(int, name.split("_"))
    lon0, lat_top = -180 + col * deg, 90 - row * deg
    ppd = size / deg
    sig = COAST_SIGMA_DEG * ppd
    pad = int(4 * sig) + 2
    land = raster(lon0 - pad / ppd, lat_top + pad / ppd, ppd, size + 2 * pad, size + 2 * pad, 2)
    coast = gblur(land, sig)[pad:pad + size, pad:pad + size]
    land = land[pad:pad + size, pad:pad + size]
    coast = np.clip(coast - land, 0, 1) * (1 - land)
    town = towns(Image.open(f"{PUB}/globe-tiles/v6/{name}-night.jpg"))
    return save(compose(land, coast, fields_region(lon0, lat_top, deg, deg, size, size), town),
                f"{PUB}/globe-tiles/v7/{name}-night.jpg")

if __name__ == "__main__":
    if ONLY in ("all", "world"):
        build_world("earth-night-artium-v8.jpg", "earth-night-artium-v9.jpg", 4096, 2048, 4)
        build_world("earth-night-artium-hd-v8.jpg", "earth-night-artium-hd-v9.jpg", 8192, 4096, 2)
    if ONLY not in ("world",):
        idx = json.load(open(f"{PUB}/globe-tiles/v4/index.json"))
        os.makedirs(f"{PUB}/globe-tiles/v7", exist_ok=True)
        names = idx["tiles"] if ONLY in ("all", "tiles") else ONLY.split(",")
        total = 0
        for i, name in enumerate(names):
            total += build_tile(name, idx["deg"], idx["px"])
            if (i + 1) % 10 == 0:
                print(f"tiles {i + 1}/{len(names)}", flush=True)
        print("tiles", len(names), round(total / 1e6, 1), "MB", flush=True)
