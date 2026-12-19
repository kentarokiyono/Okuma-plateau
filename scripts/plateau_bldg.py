"""PLATEAU CityGML(建築物)を軽量JSONに変換。
usage: python3 scripts/plateau_bldg.py <udx/bldgのディレクトリ> <codelistsディレクトリ> <出力ディレクトリ> [分割数]

出力 bldg_N.json:
  {"o":[lon0,lat0], "q":1e6, "b":[[用途, 高さ×10, 階数, 構造, 洪水深×10, 津波深×10, 環0, 環1...], ...]}
  環 = [x0,y0,dx1,dy1,...] (原点からの1e-6度単位の整数、2点目以降は差分)
  未設定は -1。
meta.json: コード表と件数。
"""
import glob, json, os, re, sys
from lxml import etree

NS = {
    "gml": "http://www.opengis.net/gml",
    "bldg": "http://www.opengis.net/citygml/building/2.0",
    "uro": "https://www.geospatial.jp/iur/uro/3.1",
}
Q = 1_000_000

def codelist(path):
    s = open(path, encoding="utf-8").read()
    return {n: d for d, n in re.findall(r"<gml:description>(.*?)</gml:description>\s*<gml:name>(.*?)</gml:name>", s)}

def num(el, xp):
    v = el.findtext(xp, namespaces=NS)
    try:
        f = float(v)
        return f if f >= 0 else None
    except (TypeError, ValueError):
        return None

def rings_of(poly):
    out = []
    for lr in poly.iterfind(".//gml:LinearRing", NS):
        v = list(map(float, lr.findtext("gml:posList", namespaces=NS).split()))
        pts = [(v[i + 1], v[i]) for i in range(0, len(v), 3)]  # lat,lon,h -> lon,lat
        out.append(pts)
    return out

def footprint(b):
    for tag in ("bldg:lod0RoofEdge", "bldg:lod0FootPrint"):
        polys = b.findall(f"{tag}//gml:Polygon", NS)
        if polys:
            return [rings_of(p) for p in polys]
    # lod1Solidの底面(最小z)
    best, bz = None, None
    for p in b.findall("bldg:lod1Solid//gml:Polygon", NS):
        v = list(map(float, p.findtext(".//gml:posList", namespaces=NS).split()))
        zs = v[2::3]
        if max(zs) - min(zs) < 0.01 and (bz is None or zs[0] < bz):
            best, bz = p, zs[0]
    return [rings_of(best)] if best is not None else []

def main(src, cl, out, parts=4):
    usage = codelist(os.path.join(cl, "Building_usage.xml"))
    struct = codelist(os.path.join(cl, "BuildingDetailAttribute_buildingStructureOrgType.xml"))
    ucodes, scodes = sorted(usage), sorted(struct)
    recs = []
    for fn in sorted(glob.glob(os.path.join(src, "*.gml"))):
        for _, b in etree.iterparse(fn, tag="{%s}Building" % NS["bldg"], huge_tree=True):
            u = b.findtext("bldg:usage", namespaces=NS)
            st = b.findtext(".//uro:buildingStructureOrgType", namespaces=NS)
            h = num(b, "bldg:measuredHeight")
            s = num(b, "bldg:storeysAboveGround")
            fd = max([num(r, "uro:depth") or 0 for r in b.iterfind(".//uro:RiverFloodingRiskAttribute", NS)
                      if r.findtext("uro:scale", namespaces=NS) == "2"] or [-1])
            td = max([num(r, "uro:depth") or 0 for r in b.iterfind(".//uro:TsunamiRiskAttribute", NS)] or [-1])
            for poly in footprint(b):
                recs.append((ucodes.index(u) if u in usage else -1, h, s,
                             scodes.index(st) if st in struct else -1, fd, td, poly))
            b.clear()
            while b.getprevious() is not None:
                del b.getparent()[0]
        print(fn, len(recs), file=sys.stderr)

    xs = [p[0] for r in recs for p in r[6][0]]
    ys = [p[1] for r in recs for p in r[6][0]]
    o = [round(min(xs), 4), round(min(ys), 4)]
    recs.sort(key=lambda r: (r[6][0][0][1], r[6][0][0][0]))  # 南→北に並べ、分割ファイルを帯状に
    enc = lambda v, k=10: -1 if v is None or v < 0 else round(v * k)
    rows = []
    for u, h, s, st, fd, td, poly in recs:
        row = [u, enc(h), enc(s, 1), st, enc(fd), enc(td)]
        for ring in poly:
            q = [(round((x - o[0]) * Q), round((y - o[1]) * Q)) for x, y in ring]
            if q[0] == q[-1]:
                q = q[:-1]
            flat = [q[0][0], q[0][1]]
            for (ax, ay), (bx, by) in zip(q, q[1:]):
                flat += [bx - ax, by - ay]
            row.append(flat)
        rows.append(row)

    os.makedirs(out, exist_ok=True)
    n = len(rows)
    size = -(-n // parts)
    for i in range(parts):
        with open(os.path.join(out, f"bldg_{i}.json"), "w") as fp:
            json.dump({"o": o, "q": Q, "b": rows[i * size:(i + 1) * size]}, fp, separators=(",", ":"))
    meta = {"count": n, "parts": parts, "bbox": [min(xs), min(ys), max(xs), max(ys)],
            "usage": [usage[c] for c in ucodes], "structure": [struct[c] for c in scodes]}
    json.dump(meta, open(os.path.join(out, "meta.json"), "w"), ensure_ascii=False)
    print("buildings", n, file=sys.stderr)

if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3], *(int(a) for a in sys.argv[4:5]))
