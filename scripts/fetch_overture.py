"""Overture Mapsから大熊町の町境・建物・道路を抽出しGeoJSON出力。
usage: python3 scripts/fetch_overture.py
"""
import json, os, sys, time
import pyarrow.dataset as ds, pyarrow.compute as pc, pyarrow.fs as pafs
import shapely
from shapely.geometry import mapping
from shapely.prepared import prep as _prep

RELEASE = "2026-12-16.0"
ROOT = f"overturemaps-us-west-2/release/{RELEASE}"
OUT = os.path.join(os.path.dirname(__file__), "..", "web", "data")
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
rows = read("divisions", "division_area", (140.8, 37.3, 141.1, 37.5),
            ["id", "names", "subtype", "country", "geometry"])
okuma = [r for r in rows if r["country"] == "JP" and (r["names"] or {}).get("primary") == "大熊町"]
if not okuma:
    sys.exit("大熊町の町境が見つからない: " + str({(r['names'] or {}).get('primary') for r in rows}))
area = shapely.union_all([shapely.from_wkb(r["geometry"]) for r in okuma])
bbox = area.bounds
# 町境は領海を含むため、陸地ポリゴン(1度タイル)で切り取る
rows = read("base", "land", bbox, ["subtype", "class", "geometry"])
land = shapely.union_all([shapely.from_wkb(r["geometry"]) for r in rows
                          if r["subtype"] == "land" and r["class"] == "land"])
area = shapely.make_valid(area.intersection(land))
area = max(getattr(area, "geoms", [area]), key=lambda g: g.area) if area.geom_type != "Polygon" else area
write("okuma_boundary.geojson", [{"type": "Feature", "properties": {"name": "大熊町"},
                                  "geometry": mapping(rnd(area))}])
bbox = area.bounds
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
write("okuma_cover.geojson", cover)

# 2. 建物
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
write("okuma_buildings.geojson", feats)

# 3. 道路
rows = read("transportation", "segment", bbox, ["id", "names", "subtype", "class", "geometry"])
feats = []
for r in rows:
    if r["subtype"] != "road":
        continue
    g = shapely.from_wkb(r["geometry"])
    if not prep.intersects(g):
        continue
    feats.append({"type": "Feature", "geometry": mapping(rnd(g)), "properties": {
        "name": (r["names"] or {}).get("primary"), "class": r["class"]}})
write("okuma_roads.geojson", feats)
