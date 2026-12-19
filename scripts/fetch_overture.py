"""Overture Mapsから市町村の町境・陸地・土地被覆・道路(・建物)を抽出しGeoJSON出力。
usage:
  python3 scripts/fetch_overture.py 大熊町 okuma web/data --bbox 140.8,37.3,141.1,37.5 --buildings
  python3 scripts/fetch_overture.py 和歌山市 wakayama web/wakayama/data --bbox 134.95,34.1,135.35,34.35
"""
import argparse, json, os, sys, time
import pyarrow.dataset as ds, pyarrow.compute as pc, pyarrow.fs as pafs
import shapely
from shapely.geometry import mapping
from shapely.prepared import prep as _prep

RELEASE = "2026-12-16.0"
ROOT = f"overturemaps-us-west-2/release/{RELEASE}"
ap = argparse.ArgumentParser()
ap.add_argument("name"); ap.add_argument("prefix"); ap.add_argument("out")
ap.add_argument("--bbox", required=True, help="町境検索範囲 xmin,ymin,xmax,ymax")
ap.add_argument("--buildings", action="store_true", help="Overture建物も出力")
A = ap.parse_args()
OUT, P = A.out, A.prefix
os.makedirs(OUT, exist_ok=True)
SKIP_ROADS = {"footway", "path", "steps", "pedestrian", "cycleway", "bridleway", "track", "service", "unknown"}
proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
ca = "/root/.ccr/ca-bundle.crt"
s3 = pafs.S3FileSystem(anonymous=True, region="us-west-2",
                       proxy_options=proxy or None,
                       tls_ca_file_path=ca if os.path.exists(ca) else None)

def read(theme, typ, bbox, cols):
    xmin, ymin, xmax, ymax = bbox
    d = ds.dataset(f"{ROOT}/theme={theme}/type={typ}", filesystem=s3, format="parquet")
    f = ((pc.field("bbox", "xmin") < xmax) & (pc.field("bbox", "xmax") > xmin) &
         (pc.field("bbox", "ymin") < ymax) & (pc.field("bbox", "ymax") > ymin))
    t0 = time.time()
    tbl = d.to_table(columns=cols, filter=f)
    print(f"{typ}: {tbl.num_rows} rows ({time.time()-t0:.0f}s)", file=sys.stderr)
    return tbl.to_pylist()

def write(name, feats):
    p = os.path.join(OUT, name)
    with open(p, "w") as fp:
        json.dump({"type": "FeatureCollection", "features": feats}, fp, ensure_ascii=False, separators=(",", ":"))
    print(f"{p}: {len(feats)} features, {os.path.getsize(p)/1e6:.1f} MB", file=sys.stderr)

def rnd(g):  # 座標を7桁(約1cm)に丸める
    return shapely.set_precision(g, 1e-7)

# 1. 町境
rows = read("divisions", "division_area", tuple(map(float, A.bbox.split(","))),
            ["id", "names", "subtype", "country", "geometry"])
hit = [r for r in rows if r["country"] == "JP" and (r["names"] or {}).get("primary") == A.name]
if not hit:
    sys.exit(f"{A.name}の境界が見つからない: " + str({(r['names'] or {}).get('primary') for r in rows}))
area = shapely.union_all([shapely.from_wkb(r["geometry"]) for r in hit])
bbox = area.bounds
# 町境は領海を含むため、陸地ポリゴン(1度タイル)で切り取る
rows = read("base", "land", bbox, ["subtype", "class", "geometry"])
land = shapely.union_all([shapely.from_wkb(r["geometry"]) for r in rows
                          if r["subtype"] == "land" and r["class"] == "land"])
area = shapely.make_valid(area.intersection(land))
# 0.001km²未満の破片を除去(島は残す)
area = shapely.union_all([g for g in getattr(area, "geoms", [area])
                          if g.geom_type == "Polygon" and g.area > 1e-7])
write(f"{P}_boundary.geojson", [{"type": "Feature", "properties": {"name": A.name},
                                 "geometry": mapping(rnd(area))}])
bbox = area.bounds
# 周辺の陸地(海との区別用)。表示範囲を少し広げて切り取る
view = shapely.box(bbox[0] - .05, bbox[1] - .05, bbox[2] + .05, bbox[3] + .05)
write(f"{P}_land.geojson", [{"type": "Feature", "properties": {},
                              "geometry": mapping(shapely.set_precision(land.intersection(view), 1e-6))}])
prep = _prep(area)

# 1b. 背景: 森林・草地・農地、水域
cover = []
for r in rows:
    if r["subtype"] in ("forest", "grass", "shrub", "wetland") :
        g = shapely.from_wkb(r["geometry"])
        if g.geom_type in ("Polygon", "MultiPolygon") and prep.intersects(g):
            g = g.intersection(area)
            if not g.is_empty:
                cover.append({"type": "Feature", "geometry": mapping(rnd(g)), "properties": {"kind": r["subtype"]}})
rows = read("base", "land_use", bbox, ["subtype", "class", "geometry"])
for r in rows:
    if r["subtype"] in ("agriculture",):
        g = shapely.from_wkb(r["geometry"])
        if g.geom_type in ("Polygon", "MultiPolygon") and prep.intersects(g):
            g = g.intersection(area)
            if not g.is_empty:
                cover.append({"type": "Feature", "geometry": mapping(rnd(g)), "properties": {"kind": "farm"}})
rows = read("base", "water", bbox, ["subtype", "class", "geometry"])
for r in rows:
    g = shapely.from_wkb(r["geometry"])
    if prep.intersects(g):
        g = g.intersection(area)
        if not g.is_empty:
            cover.append({"type": "Feature", "geometry": mapping(rnd(g)),
                          "properties": {"kind": "water_line" if "Line" in g.geom_type else "water"}})
write(f"{P}_cover.geojson", cover)

# 2. 建物
if A.buildings:
    rows = read("buildings", "building", bbox,
                ["id", "names", "class", "subtype", "height", "num_floors", "sources", "geometry"])
    feats = []
    for r in rows:
        g = shapely.from_wkb(r["geometry"])
        if not prep.intersects(g.representative_point()):
            continue
        src = sorted({s["dataset"] for s in (r["sources"] or [])})
        h, nf = r["height"], r["num_floors"]
        if h:      hs, hh = "height", h
        elif nf:   hs, hh = "floors", nf * 3.0
        else:      hs, hh = "default", 6.0
        feats.append({"type": "Feature", "geometry": mapping(rnd(g)), "properties": {
            "name": (r["names"] or {}).get("primary"), "class": r["class"], "subtype": r["subtype"],
            "height": round(hh, 1), "h_src": hs, "floors": nf, "src": ",".join(src)}})
    write(f"{P}_buildings.geojson", feats)

# 3. 道路
rows = read("transportation", "segment", bbox, ["id", "names", "subtype", "class", "geometry"])
feats = []
for r in rows:
    if r["subtype"] != "road" or r["class"] in SKIP_ROADS:
        continue
    g = shapely.from_wkb(r["geometry"])
    if not prep.intersects(g):
        continue
    feats.append({"type": "Feature", "geometry": mapping(rnd(g)), "properties": {
        "name": (r["names"] or {}).get("primary"), "class": r["class"]}})
write(f"{P}_roads.geojson", feats)
