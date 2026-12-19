"""PLATEAU CityGML(道路 tran LOD1)の道路面を軽量JSONに変換。
usage: python3 scripts/plateau_tran.py <udx/tranのディレクトリ> <出力ファイル>

出力: {"o":[lon0,lat0], "q":1e6, "r":[[外周, 穴...], ...]}
  環 = [x0,y0,dx1,dy1,...] (原点からの1e-6度単位の整数、2点目以降は差分)
隣り合う道路面は結合し（境目に線が出ないように）、0.15m程度で単純化する。
"""
import glob, json, os, sys
from lxml import etree
from shapely.geometry import Polygon
from shapely.ops import unary_union

GML = "{http://www.opengis.net/gml}"
Q = 1_000_000
TOL = 1.5e-6  # 約0.15m

def ring_xy(el):
    v = el.findtext(f"{GML}posList").split()
    pts = [(float(v[i + 1]), float(v[i])) for i in range(0, len(v), 3)]  # lat lon h → lon lat
    return pts

def main(src, out):
    polys = []
    for fn in sorted(glob.glob(os.path.join(src, "*.gml"))):
        for _, el in etree.iterparse(fn, tag=f"{GML}Polygon"):
            ext = el.find(f"{GML}exterior/{GML}LinearRing")
            if ext is None:
                el.clear(); continue
            holes = [ring_xy(r) for r in el.findall(f"{GML}interior/{GML}LinearRing")]
            p = Polygon(ring_xy(ext), [h for h in holes if len(h) >= 4])
            el.clear()
            if not p.is_valid:
                p = p.buffer(0)
            polys.append(p)
    u = unary_union([p.buffer(2e-7) for p in polys])  # 約2cm広げて隙間をふさいでから結合
    polys = [g.simplify(TOL, preserve_topology=True) for g in getattr(u, "geoms", [u]) if g.geom_type == "Polygon"]
    polys = [g for g in polys if g.area > 0]
    xs = [g.bounds for g in polys]
    o = [round(min(b[0] for b in xs), 4), round(min(b[1] for b in xs), 4)]
    rows = []
    for g in polys:
        rings = []
        for ring in [g.exterior, *g.interiors]:
            q = [(round((x - o[0]) * Q), round((y - o[1]) * Q)) for x, y in ring.coords]
            if q[0] == q[-1]:
                q = q[:-1]
            if len(q) < 3:
                continue
            flat = [q[0][0], q[0][1]]
            for (ax, ay), (bx, by) in zip(q, q[1:]):
                flat += [bx - ax, by - ay]
            rings.append(flat)
        if rings:
            rows.append(rings)
    with open(out, "w") as fp:
        json.dump({"o": o, "q": Q, "r": rows}, fp, separators=(",", ":"))
    print(len(rows), "polygons", os.path.getsize(out) // 1024, "KB")

if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
