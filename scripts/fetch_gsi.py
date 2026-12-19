"""国土地理院タイル（シームレス空中写真・標高）を取得し、ビューア用のパックに詰める。
usage:
  python3 scripts/fetch_gsi.py <出力dir> --bbox xmin,ymin,xmax,ymax --bldg <建物ファイル...> [--roads 道路.geojson] [--z18min 20] [--cache DIR]

出力:
  <出力dir>/index.json         {"s":{z:{"bx_by":mask}}, "d":{...}, "photo":{...}, "dem":{...}, "bbox":[...]}
  <出力dir>/s/<z>/<bx>_<by>.webp  写真。8×8タイル(2048px)。maskはタイルの有無(16進、bit = tx + ty*8)
  <出力dir>/d/<z>/<bx>_<by>.png   標高（Terrarium形式）。同上
写真の範囲: z8-16 はbbox全域、z17 は建物のあるタイル、z18 は建物が --z18min 棟以上のタイルと車道が通るタイル（と、その親）。
z17以上は軽くシャープをかけて WebP q75、それ以下は q65。
標高: dem_png z9-14 をbbox全域。
出典: 国土地理院（シームレス空中写真、標高タイル）を加工して作成
"""
import argparse, io, json, math, os, ssl, sys, time, urllib.request, urllib.error
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from PIL import Image, ImageFilter

BASE = "https://cyberjapandata.gsi.go.jp/xyz"
CA = "/root/.ccr/ca-bundle.crt"
CTX = ssl.create_default_context(cafile=CA) if os.path.exists(CA) else None
PACK_MAX = 24 * 1024 * 1024

def tile(lon, lat, z):
    n = 2 ** z
    return int((lon + 180) / 360 * n), int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)

def tiles_in(bbox, z):
    x0, y0 = tile(bbox[0], bbox[3], z); x1, y1 = tile(bbox[2], bbox[1], z)
    return {(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)}

def bldg_points(paths):
    for p in paths:
        d = json.load(open(p))
        if "b" in d:  # plateau_bldg.py の軽量形式
            ox, oy = d["o"]; q = d["q"]
            for r in d["b"]:
                yield ox + r[6][0] / q, oy + r[6][1] / q
        else:         # GeoJSON
            for f in d["features"]:
                g = f["geometry"]; c = g["coordinates"]
                ring = c[0] if g["type"] == "Polygon" else c[0][0]
                yield ring[0][0], ring[0][1]

SKIP = {"footway", "path", "steps", "pedestrian", "cycleway", "bridleway", "track", "service", "unknown"}

def road_tiles(path, z, bbox):
    # 車道（走行シミュレーションで走る道）が通るタイル。15m間隔で点を打つ
    s = set()
    for f in json.load(open(path))["features"]:
        if f["properties"].get("class") in SKIP:
            continue
        g = f["geometry"]
        for ln in [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"] if g["type"] == "MultiLineString" else []:
            for (x0, y0), (x1, y1) in zip(ln, ln[1:]):
                n = max(1, int(math.hypot((x1 - x0) * 111320 * math.cos(math.radians(y0)), (y1 - y0) * 110540) / 15))
                for i in range(n + 1):
                    x, y = x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n
                    if bbox[0] <= x <= bbox[2] and bbox[1] <= y <= bbox[3]:
                        s.add(tile(x, y, z))
    return s

def get(url, path):
    if os.path.exists(path):
        return open(path, "rb").read() or None
    for i in range(4):
        try:
            b = urllib.request.urlopen(url, context=CTX, timeout=30).read()
            break
        except urllib.error.HTTPError as e:
            if e.code == 404:
                b = b""; break
            time.sleep(2 ** i)
        except Exception:
            time.sleep(2 ** i)
    else:
        raise RuntimeError("failed: " + url)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, "wb").write(b)
    time.sleep(0.15)  # 配信元への負荷を抑える
    return b or None

def photo(b):
    o = io.BytesIO()
    Image.open(io.BytesIO(b)).convert("RGB").save(o, "WEBP", quality=65, method=6)
    return o.getvalue()

def dem(b):
    # 地理院PNG標高(0.01m単位, 2^23=無効) → Terrarium (R*256+G+B/256-32768)
    a = np.asarray(Image.open(io.BytesIO(b)).convert("RGB")).astype(np.int64)
    x = (a[..., 0] << 16) + (a[..., 1] << 8) + a[..., 2]
    h = np.where(x < 2 ** 23, x, x - 2 ** 24) * 0.01
    h = np.where(x == 2 ** 23, 0.0, h)
    v = np.clip(h + 32768, 0, 65535.99)
    r = np.floor(v / 256); g = np.floor(v - r * 256); bb = np.floor((v - np.floor(v)) * 256)
    o = io.BytesIO()
    Image.fromarray(np.stack([r, g, bb], -1).astype(np.uint8)).save(o, "PNG", optimize=True)
    return o.getvalue()

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out"); ap.add_argument("--bbox", required=True)
    ap.add_argument("--bldg", nargs="+", required=True)
    ap.add_argument("--roads")
    ap.add_argument("--z18min", type=int, default=20)
    ap.add_argument("--cache", default=os.path.expanduser("~/.cache/gsi"))
    A = ap.parse_args()
    bbox = list(map(float, A.bbox.split(",")))
    m = 0.01
    bb = [bbox[0] - m, bbox[1] - m, bbox[2] + m, bbox[3] + m]

    pts = list(bldg_points(A.bldg))
    c17 = Counter(tile(x, y, 17) for x, y in pts)
    c18 = Counter(tile(x, y, 18) for x, y in pts)
    want = {z: tiles_in(bb, z) for z in range(8, 17)}
    want[18] = {t for t, n in c18.items() if n >= A.z18min}
    if A.roads:
        want[18] |= road_tiles(A.roads, 18, bb)
    want[17] = set(c17) | {(x >> 1, y >> 1) for x, y in want[18]}
    jobs = [("s", z, x, y) for z, ts in want.items() for x, y in ts]
    jobs += [("d", z, x, y) for z in range(9, 15) for x, y in tiles_in(bb, z)]
    print({z: len(ts) for z, ts in sorted(want.items())}, "dem", sum(1 for j in jobs if j[0] == "d"), file=sys.stderr)

    def work(j):
        k, z, x, y = j
        if k == "s":
            b = get(f"{BASE}/seamlessphoto/{z}/{x}/{y}.jpg", f"{A.cache}/s/{z}/{x}/{y}.jpg")
            return j, Image.open(io.BytesIO(b)).convert("RGB") if b else None
        b = get(f"{BASE}/dem_png/{z}/{x}/{y}.png", f"{A.cache}/d/{z}/{x}/{y}.png")
        return j, Image.open(io.BytesIO(dem(b))).convert("RGB") if b else None

    res = {}
    with ThreadPoolExecutor(4) as ex:
        for i, (j, data) in enumerate(ex.map(work, jobs)):
            if data:
                res[j] = data
            if i % 500 == 0:
                print(f"{i}/{len(jobs)}", file=sys.stderr)

    # 8×8タイルを1枚の画像(2048px)にまとめる（写真=WebP、標高=PNG）。配信できる形式・ファイル数にするため
    import shutil
    for k in ("s", "d"):
        shutil.rmtree(os.path.join(A.out, k), ignore_errors=True)
    for f in os.listdir(A.out) if os.path.isdir(A.out) else []:
        if f.endswith(".bin"):
            os.remove(os.path.join(A.out, f))
    blocks = {}
    for (k, z, x, y), img in res.items():
        blocks.setdefault((k, z, x >> 3, y >> 3), []).append((x & 7, y & 7, img))
    index = {"s": {}, "d": {}}
    total = 0
    for (k, z, bx, by), items in sorted(blocks.items()):
        atlas = Image.new("RGB", (2048, 2048), (128, 0, 0) if k == "d" else (96, 104, 96))
        mask = 0
        for tx, ty, img in items:
            atlas.paste(img, (tx * 256, ty * 256)); mask |= 1 << (tx + ty * 8)
        d = os.path.join(A.out, k, str(z)); os.makedirs(d, exist_ok=True)
        fn = os.path.join(d, f"{bx}_{by}." + ("png" if k == "d" else "webp"))
        if k == "d":
            atlas.save(fn, "PNG", optimize=True)
        else:
            if z >= 17:
                atlas = atlas.filter(ImageFilter.UnsharpMask(radius=1.2, percent=50, threshold=2))
            atlas.save(fn, "WEBP", quality=75 if z >= 17 else 65, method=6)
        total += os.path.getsize(fn)
        index[k].setdefault(str(z), {})[f"{bx}_{by}"] = format(mask, "x")  # 64bitを16進文字列で
    zs = lambda k: sorted(int(z) for z in index[k])
    index["photo"] = {"minzoom": zs("s")[0], "maxzoom": zs("s")[-1]}
    index["dem"] = {"minzoom": zs("d")[0], "maxzoom": zs("d")[-1], "encoding": "terrarium"}
    index["bbox"] = bb
    json.dump(index, open(os.path.join(A.out, "index.json"), "w"), separators=(",", ":"))
    print(f"atlases {len(blocks)}, {total / 1e6:.1f} MB, photo {sum(1 for j in res if j[0] == 's')}, dem {sum(1 for j in res if j[0] == 'd')}", file=sys.stderr)

if __name__ == "__main__":
    main()
