/* 写実表示: 国土地理院の航空写真＋標高(地形)＋空、建物を実際の外壁に近い色に。
 * SolarScene.enable(map, { base: "tiles/", before: "bld", hide: [レイヤID...], bldColor: 式 })
 * タイルは fetch_gsi.py が作る画像（8×8タイルを1枚にまとめたもの）から切り出す。無いズームは上位タイルを拡大して使う。
 */
(function () {
  let INDEX = null, BASE = "";
  // 8×8タイルをまとめた画像（fetch_gsi.py）。展開した画像は最近使った10枚だけ保持
  const atlases = new Map(), LRU = 10;
  const atlas = (kind, z, bx, by) => {
    const key = `${kind}/${z}/${bx}_${by}`;
    let p = atlases.get(key);
    if (p) { atlases.delete(key); atlases.set(key, p); return p; }
    p = fetch(`${BASE}${key}.${kind === "d" ? "png" : "webp"}`)
      .then(r => { if (!r.ok) throw new Error(key + " " + r.status); return r.blob(); })
      .then(b => createImageBitmap(b, { colorSpaceConversion: "none", premultiplyAlpha: "none" }));
    p.catch(() => atlases.delete(key));
    atlases.set(key, p);
    while (atlases.size > LRU) atlases.delete(atlases.keys().next().value);  // close()はしない（切り出し中の可能性）
    return p;
  };
  const masks = {};
  const has = (kind, z, x, y) => {
    const key = `${kind}${z}/${x >> 3}_${y >> 3}`;
    let m = masks[key];
    if (m === undefined) { const h = INDEX[kind][z]?.[`${x >> 3}_${y >> 3}`]; m = masks[key] = h ? BigInt("0x" + h) : 0n; }
    return ((m >> BigInt((x & 7) + (y & 7) * 8)) & 1n) === 1n;
  };
  const OPT = { premultiplyAlpha: "none", colorSpaceConversion: "none" };
  // 切り出したImageBitmapをそのまま返す（MapLibreは再デコード不要）。ワーカーへ転送されるので毎回新しく作る
  async function blankTile(kind) {
    const c = new OffscreenCanvas(256, 256), g = c.getContext("2d");
    if (kind === "d") { g.fillStyle = "rgb(128,0,0)"; g.fillRect(0, 0, 256, 256); }  // 標高0m
    return createImageBitmap(c, OPT);
  }
  async function getTile(kind, z, x, y) {
    // そのズームに無ければ上位のタイルを探して拡大
    for (let dz = 0; dz <= 10 && z - dz >= 0; dz++) {
      const pz = z - dz, px = x >> dz, py = y >> dz;
      if (!has(kind, pz, px, py)) continue;
      const bmp = await atlas(kind, pz, px >> 3, py >> 3);
      const n = 1 << dz, s = 256 / n;
      const sx = (px & 7) * 256 + (x - (px << dz)) * s, sy = (py & 7) * 256 + (y - (py << dz)) * s;
      if (dz === 0) return createImageBitmap(bmp, sx, sy, 256, 256, OPT);
      // 標高は値が混ざらないよう最近傍
      return createImageBitmap(bmp, sx, sy, s, s, { ...OPT, resizeWidth: 256, resizeHeight: 256,
        resizeQuality: kind === "d" ? "pixelated" : "high" });
    }
    return blankTile(kind);
  }

  const RAD = Math.PI / 180;
  // ---- 道路: 航空写真より細かく見えるよう、路面と区画線をベクターで描く ----
  // 車道の幅[m]（道路種別ごとの目安。OSM/Overtureに幅の情報がないため）
  const RW = { motorway: 14, trunk: 12, primary: 11, secondary: 9, tertiary: 7, residential: 5, living_street: 4, unclassified: 4.5, service: 3.5 };
  const rwExpr = ["match", ["get", "class"], ...Object.entries(RW).flat(), 0];
  const inClass = cs => ["match", ["get", "class"], cs, true, false];
  // 実寸[m]の線幅（ズームに比例）
  const meters = (e, lat) => {
    const k = 40075016.686 * Math.cos(lat * RAD) / 512;
    return ["interpolate", ["exponential", 2], ["zoom"], 12, ["/", e, k / 2 ** 12], 24, ["/", e, k / 2 ** 24]];
  };
  const RD_LAYERS = ["rd-tran", "rd-curb", "rd-surf", "rd-el", "rd-er", "rd-cy", "rd-cw"];
  const ASPHALT = "#55595d", LINE_W = "#e6e6e2", LINE_Y = "#e0a92a";
  // plateau_tran.py の道路面（差分整数）→ GeoJSON
  function decodeTran(d) {
    const [ox, oy] = d.o, q = d.q;
    return { type: "FeatureCollection", features: d.r.map(rings => ({ type: "Feature", properties: {}, geometry: { type: "Polygon",
      coordinates: rings.map(r => { let x = r[0], y = r[1]; const c = [[ox + x / q, oy + y / q]];
        for (let i = 2; i < r.length; i += 2) { x += r[i]; y += r[i + 1]; c.push([ox + x / q, oy + y / q]); }
        c.push(c[0]); return c; }) } })) };
  }
  // 道路中心線を4m間隔に分け、細かい折れ（デジタイズの揺れ）を前後8mの移動平均でならす（端は固定）
  const KXY = lat => [111320 * Math.cos(lat * RAD), 110540];
  function densify(ln) {
    const [KX, KY] = KXY(ln[0][1]), p = [ln[0]], s = [0], vs = [0];
    for (let i = 1; i < ln.length; i++) {
      const [x0, y0] = ln[i - 1], [x1, y1] = ln[i], L = Math.hypot((x1 - x0) * KX, (y1 - y0) * KY), n = Math.max(1, Math.round(L / 4));
      for (let k = 1; k <= n; k++) { p.push([x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n]); s.push(s[s.length - 1] + L / n); }
      vs.push(s[s.length - 1]);
    }
    return { p, s, vs };  // vs: 元の頂点の道のり
  }
  const smooth = p => p.length < 5 ? p : p.map((q, i) => {
    if (i < 2 || i > p.length - 3) return q;
    let sx = 0, sy = 0; for (let k = -2; k <= 2; k++) { sx += p[i + k][0]; sy += p[i + k][1]; }
    return [sx / 5, sy / 5];
  });
  // 路面用（そのまま）と区画線用（交差点の中では線を切る）の2つを作る
  function prepRoads(fc) {
    const feats = fc.features.filter(f => RW[f.properties?.class]);
    const lines = f => f.geometry.type === "LineString" ? [f.geometry.coordinates] : f.geometry.type === "MultiLineString" ? f.geometry.coordinates : [];
    const key = c => Math.round(c[0] * 1e6) + "," + Math.round(c[1] * 1e6);
    const deg = new Map(), wmax = new Map();
    for (const f of feats) for (const ln of lines(f)) ln.forEach((c, i) => {
      const k = key(c); deg.set(k, (deg.get(k) || 0) + (i === 0 || i === ln.length - 1 ? 1 : 2));
      wmax.set(k, Math.max(wmax.get(k) || 0, RW[f.properties.class]));
    });
    const surf = [], mark = [];
    for (const f of feats) {
      const sl = [], ml = [];
      for (const ln of lines(f)) {
        if (ln.length < 2) continue;
        const { p, s, vs } = densify(ln);
        sl.push(smooth(p));
        const cut = [];  // 交差点（3本以上が集まる点）の周り: 交わる道の幅の半分＋2m
        ln.forEach((c, i) => { const k = key(c); if (deg.get(k) >= 3) cut.push([vs[i], wmax.get(k) / 2 + 2]); });
        let run = [];
        p.forEach((q, i) => {
          if (cut.some(([s0, r]) => Math.abs(s[i] - s0) < r)) { if (run.length > 1) ml.push(smooth(run)); run = []; }
          else run.push(q);
        });
        if (run.length > 1) ml.push(smooth(run));
      }
      surf.push({ type: "Feature", properties: f.properties, geometry: { type: "MultiLineString", coordinates: sl } });
      if (ml.length) mark.push({ type: "Feature", properties: f.properties, geometry: { type: "MultiLineString", coordinates: ml } });
    }
    return { surf: { type: "FeatureCollection", features: surf }, mark: { type: "FeatureCollection", features: mark } };
  }
  let TRAN = null;
  async function addRoads(map, o) {
    if (!o.roads || map.getLayer("rd-el")) return;
    const lat = (INDEX.bbox[1] + INDEX.bbox[3]) / 2, M = e => meters(e, lat), b = o.before;
    if (!map.getSource("rd")) { const r = prepRoads(o.roads); map.addSource("rd", { type: "geojson", data: r.surf }); map.addSource("rd-mk", { type: "geojson", data: r.mark }); }
    const fade = ["interpolate", ["linear"], ["zoom"], 14, 0, 15.5, 0.9];
    if (o.tran) {
      // PLATEAUの道路面（測量に基づく実際の形）
      if (!TRAN) TRAN = decodeTran(await (await fetch(o.tran)).json());
      if (!map.getSource("rd-tran")) map.addSource("rd-tran", { type: "geojson", data: TRAN });
      map.addLayer({ id: "rd-tran", type: "fill", source: "rd-tran", minzoom: 14, paint: { "fill-color": ASPHALT, "fill-opacity": fade } }, b);
      map.addLayer({ id: "rd-curb", type: "line", source: "rd-tran", minzoom: 16, paint: { "line-color": "#a9a8a2", "line-width": M(0.25) } }, b);
    } else {
      map.addLayer({ id: "rd-surf", type: "line", source: "rd", minzoom: 14, filter: [">", rwExpr, 0],
        layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ASPHALT, "line-opacity": fade, "line-width": M(rwExpr) } }, b);
    }
    // 外側線（白実線）・中央線（幹線は黄色実線、それ以外の2車線道路は白破線）
    const edge = ["trunk", "primary", "secondary"], off = ["-", ["/", rwExpr, 2], 0.5];
    map.addLayer({ id: "rd-el", type: "line", source: "rd-mk", minzoom: 16, filter: inClass(edge),
      paint: { "line-color": LINE_W, "line-width": M(0.15), "line-offset": M(off) } }, b);
    map.addLayer({ id: "rd-er", type: "line", source: "rd-mk", minzoom: 16, filter: inClass(edge),
      paint: { "line-color": LINE_W, "line-width": M(0.15), "line-offset": M(["*", -1, off]) } }, b);
    map.addLayer({ id: "rd-cy", type: "line", source: "rd-mk", minzoom: 16, filter: inClass(["trunk", "primary"]),
      paint: { "line-color": LINE_Y, "line-width": M(0.15) } }, b);
    map.addLayer({ id: "rd-cw", type: "line", source: "rd-mk", minzoom: 16, filter: inClass(["secondary", "tertiary"]),
      paint: { "line-color": LINE_W, "line-width": M(0.15), "line-dasharray": [33, 33] } }, b);  // 5m引いて5m空ける
  }

  // ---- 樹木: 航空写真の緑から木を見つけて立体で置く（画面中心の周囲だけ） ----
  // 判定: 緑が赤・青より強い、きめが粗い（草地・水面は滑らか）、明るすぎない。道路・建物の上は除く
  const T = { list: [], at: null, busy: false, again: false, off: null };
  const TREE = { gr: 5, gb: 6, sd: 8.5, dark: false, R: 280, max: 2500 };
  const EMPTY = { type: "FeatureCollection", features: [] };
  const hash = (i, j, k) => { let h = (i * 374761393 + j * 668265263 + k * 2147483647) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
  function addTrees(map, o) {
    if (!map.getSource("trees")) map.addSource("trees", { type: "geojson", data: EMPTY });
    if (!map.getLayer("trees")) map.addLayer({ id: "trees", type: "fill-extrusion", source: "trees", minzoom: 15.5,
      paint: { "fill-extrusion-color": ["get", "c"], "fill-extrusion-height": ["get", "h"], "fill-extrusion-base": ["get", "b"], "fill-extrusion-vertical-gradient": true } });
    if (T.off) return;
    const h = () => genTrees(map, o);
    map.on("moveend", h); T.off = () => map.off("moveend", h);
    h();
  }
  // 木を置かない面（PLATEAUの道路面と建物）を500m格子で引けるようにする
  let PG = null;
  function polysIn(o, [x0, y0, x1, y1]) {
    if (!PG) {
      const items = [], add = rings => {
        let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
        for (const [x, y] of rings[0]) { if (x < a) a = x; if (x > c) c = x; if (y < b) b = y; if (y > d) d = y; }
        items.push({ rings, bb: [a, b, c, d] });
      };
      for (const f of [...(TRAN ? TRAN.features : []), ...(o.buildings || [])]) {
        const g = f.geometry;
        if (g.type === "Polygon") add(g.coordinates); else if (g.type === "MultiPolygon") g.coordinates.forEach(add);
      }
      const big = [], cells = new Map(), S = 0.005;
      for (const it of items) {
        const [a, b, c, d] = it.bb;
        if (c - a > 4 * S || d - b > 4 * S) { big.push(it); continue; }  // 道路網全体のような大きな面
        for (let i = Math.floor(a / S); i <= Math.floor(c / S); i++) for (let j = Math.floor(b / S); j <= Math.floor(d / S); j++) {
          const k = i * 100000 + j; let l = cells.get(k); if (!l) cells.set(k, l = []); l.push(it);
        }
      }
      PG = { big, cells, S };
    }
    const out = new Set(PG.big.filter(it => it.bb[0] < x1 && it.bb[2] > x0 && it.bb[1] < y1 && it.bb[3] > y0));
    for (let i = Math.floor(x0 / PG.S); i <= Math.floor(x1 / PG.S); i++) for (let j = Math.floor(y0 / PG.S); j <= Math.floor(y1 / PG.S); j++)
      for (const it of PG.cells.get(i * 100000 + j) || []) if (it.bb[0] < x1 && it.bb[2] > x0 && it.bb[1] < y1 && it.bb[3] > y0) out.add(it);
    return [...out].map(it => it.rings);
  }
  async function genTrees(map, o) {
    if (T.busy) { T.again = true; return; }
    const S = { ...TREE, ...o.tree }, c = map.getCenter();
    const KX = 111320 * Math.cos(c.lat * RAD), KY = 110540;
    if (map.getZoom() < 15.5) { if (T.at) { T.list = []; T.at = null; map.getSource("trees")?.setData(EMPTY); } return; }
    if (T.at && Math.hypot((c.lng - T.at[0]) * KX, (c.lat - T.at[1]) * KY) < S.R * 0.3) return;
    T.busy = true;
    try {
      const Z = 18, N = 2 ** Z, R = S.R;
      const mx = lng => (lng + 180) / 360 * N, my = lat => (1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2 * N;
      const tx0 = Math.floor(mx(c.lng - R / KX)), tx1 = Math.floor(mx(c.lng + R / KX));
      const ty0 = Math.floor(my(c.lat + R / KY)), ty1 = Math.floor(my(c.lat - R / KY));
      const W = (tx1 - tx0 + 1) * 256, H = (ty1 - ty0 + 1) * 256;
      const px = lng => (mx(lng) - tx0) * 256, py = lat => (my(lat) - ty0) * 256;
      const mpp = 40075016.686 * Math.cos(c.lat * RAD) / (256 * N);  // 1画素の長さ[m]
      const cv = new OffscreenCanvas(W, H), g = cv.getContext("2d", { willReadFrequently: true });
      const jobs = [];
      for (let x = tx0; x <= tx1; x++) for (let y = ty0; y <= ty1; y++)
        jobs.push(getTile("s", Z, x, y).then(b => { g.drawImage(b, (x - tx0) * 256, (y - ty0) * 256); b.close?.(); }));
      await Promise.all(jobs);
      // 木を置かない所（道路・建物）
      const mk = new OffscreenCanvas(W, H), m = mk.getContext("2d", { willReadFrequently: true });
      m.fillStyle = m.strokeStyle = "#fff"; m.lineCap = m.lineJoin = "round";
      const near = ([x, y]) => x > -300 && x < W + 300 && y > -300 && y < H + 300;
      const path = ring => { ring.forEach(([lng, lat], i) => i ? m.lineTo(px(lng), py(lat)) : m.moveTo(px(lng), py(lat))); };
      for (const f of o.roads?.features || []) {
        const w = RW[f.properties?.class]; if (!w) continue;
        const gm = f.geometry, lines = gm.type === "LineString" ? [gm.coordinates] : gm.type === "MultiLineString" ? gm.coordinates : [];
        for (const ln of lines) {
          if (!ln.some(p => near([px(p[0]), py(p[1])]))) continue;
          m.beginPath(); path(ln); m.lineWidth = (w + 2) / mpp; m.stroke();
        }
      }
      const box = [c.lng - (R + 50) / KX, c.lat - (R + 50) / KY, c.lng + (R + 50) / KX, c.lat + (R + 50) / KY];
      m.lineWidth = 2 / mpp;
      for (const rings of polysIn(o, box)) { m.beginPath(); rings.forEach(path); m.fill("evenodd"); m.stroke(); }
      const img = g.getImageData(0, 0, W, H).data, msk = m.getImageData(0, 0, W, H).data;
      // 8画素（約4m）ごとのセルで判定
      const C = 8, cw = W / C, ch = H / C, tree = new Uint8Array(cw * ch), col = new Float32Array(cw * ch * 3);
      for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) {
        let sr = 0, sg = 0, sb = 0, sl = 0, sl2 = 0, mm = 0;
        for (let v = 0; v < C; v++) for (let u = 0; u < C; u++) {
          const k = ((j * C + v) * W + i * C + u) * 4, r = img[k], gg = img[k + 1], bb = img[k + 2], L = (r + gg + bb) / 3;
          sr += r; sg += gg; sb += bb; sl += L; sl2 += L * L; if (msk[k] > 127) mm++;
        }
        const n = C * C, r = sr / n, gg = sg / n, bb = sb / n, L = sl / n, sd = Math.sqrt(Math.max(0, sl2 / n - L * L));
        const q = j * cw + i; col[q * 3] = r; col[q * 3 + 1] = gg; col[q * 3 + 2] = bb;
        if (mm > n * 0.25 || L < 8) continue;
        if ((gg - r > S.gr && gg - bb > S.gb && sd > S.sd && L < 170) || (S.dark && L < 85 && sd > 9 && gg >= r && gg - bb > 2)) tree[q] = 1;
      }
      // 孤立したセルを除き、林の中の穴を埋める
      const cnt = (i, j, rr) => { let s = 0; for (let v = -rr; v <= rr; v++) for (let u = -rr; u <= rr; u++) { const a = i + u, b = j + v; if ((u || v) && a >= 0 && b >= 0 && a < cw && b < ch) s += tree[b * cw + a] & 1; } return s; };
      for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) {
        const q = j * cw + i, n8 = cnt(i, j, 1);
        if (tree[q] && n8 >= 2) tree[q] |= 2; else if (!tree[q] && n8 >= 6) tree[q] |= 2;
      }
      for (let q = 0; q < tree.length; q++) tree[q] = tree[q] >> 1;
      const cand = [];
      const gi0 = tx0 * 256 / C, gj0 = ty0 * 256 / C;
      for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) {
        if (!tree[j * cw + i]) continue;
        const gi = gi0 + i, gj = gj0 + j, n24 = cnt(i, j, 2), forest = n24 >= 18;
        if (forest && (gi + gj) % 2) continue;  // 林は間引いて大きめの木にする
        const X = (tx0 + (i + 0.5 + (hash(gi, gj, 1) - 0.5) * 0.8) * C / 256) / N * 360 - 180;
        const Y = Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty0 + (j + 0.5 + (hash(gi, gj, 2) - 0.5) * 0.8) * C / 256) / N))) / RAD;
        const d = Math.hypot((X - c.lng) * KX, (Y - c.lat) * KY);
        if (d > R) continue;
        const u = hash(gi, gj, 3), cl = n24 >= 8;
        const h = forest ? 10 + u * 7 : cl ? 6 + u * 4 : 4.5 + u * 3.5;
        const r = forest ? 3.3 + u * 0.8 : cl ? 2.4 + u * 0.8 : 1.8 + u * 0.8;
        const q = (j * cw + i) * 3;
        cand.push({ x: X, y: Y, d, h, r, b: forest ? h * 0.3 : Math.min(2.5, h * 0.35), forest, c: [col[q], col[q + 1], col[q + 2]] });
      }
      cand.sort((a, b) => a.d - b.d);
      const list = cand.slice(0, S.max), F = [];
      const oct = (x, y, r) => { const p = []; for (let k = 0; k < 8; k++) { const a = (k + 0.5) * Math.PI / 4; p.push([x + Math.cos(a) * r / KX, y + Math.sin(a) * r / KY]); } p.push(p[0]); return { type: "Polygon", coordinates: [p] }; };
      const rgb = (c, k) => `rgb(${Math.round(Math.min(255, c[0] * 0.78 * k))},${Math.round(Math.min(255, c[1] * 0.92 * k))},${Math.round(Math.min(255, c[2] * 0.66 * k))})`;
      for (const t of list) {
        const z1 = t.b + (t.h - t.b) * 0.55, z2 = t.b + (t.h - t.b) * 0.85;
        if (!t.forest) F.push({ type: "Feature", properties: { c: "#5a4a3a", b: 0, h: t.b + 0.4 }, geometry: oct(t.x, t.y, 0.18) });
        F.push({ type: "Feature", properties: { c: rgb(t.c, 0.85), b: t.b, h: z1 }, geometry: oct(t.x, t.y, t.r) });
        F.push({ type: "Feature", properties: { c: rgb(t.c, 0.95), b: z1, h: z2 }, geometry: oct(t.x, t.y, t.r * 0.78) });
        F.push({ type: "Feature", properties: { c: rgb(t.c, 1.05), b: z2, h: t.h }, geometry: oct(t.x, t.y, t.r * 0.45) });
      }
      T.list = list.map(({ x, y, r, b, h }) => ({ x, y, r, b, h }));
      T.at = [c.lng, c.lat];
      map.getSource("trees")?.setData({ type: "FeatureCollection", features: F });
    } catch (e) { console.warn("trees", e); }
    finally {
      T.busy = false;
      if (T.again) { T.again = false; genTrees(map, o); }
    }
  }

  let registered = false;
  async function enable(map, o) {
    if (!INDEX) {
      BASE = o.base;
      INDEX = await (await fetch(BASE + "index.json")).json();
    }
    if (!registered) {
      maplibregl.addProtocol("gsi", async p => {
        const [, kind, z, x, y] = p.url.match(/^gsi:\/\/(\w)\/(\d+)\/(\d+)\/(\d+)/);
        return { data: await getTile(kind, +z, +x, +y) };
      });
      registered = true;
    }
    const [x0, y0, x1, y1] = INDEX.bbox;
    if (!map.getSource("photo")) {
      map.addSource("photo", { type: "raster", tiles: ["gsi://s/{z}/{x}/{y}"], tileSize: 256, minzoom: INDEX.photo.minzoom,
        maxzoom: INDEX.photo.maxzoom, bounds: [x0, y0, x1, y1], attribution: "国土地理院" });
      map.addSource("dem", { type: "raster-dem", tiles: ["gsi://d/{z}/{x}/{y}"], tileSize: 256, encoding: "terrarium",
        minzoom: 0, maxzoom: INDEX.dem.maxzoom });  // bounds・minzoomを付けると地形の高さ計算で例外になる（範囲外・低ズームは平らなタイルを返す）
    }
    if (!map.getLayer("photo")) map.addLayer({ id: "photo", type: "raster", source: "photo",
      paint: { "raster-fade-duration": 150, "raster-saturation": 0.05, "raster-contrast": 0.05 } }, o.before);
    await addRoads(map, o);
    addTrees(map, o);
    for (const id of o.hide || []) map.getLayer(id) && map.setLayoutProperty(id, "visibility", "none");
    // カメラのアニメーション中に地形を有効にするとMapLibreが例外で止まるため、止まってから
    if (map.isMoving()) await new Promise(r => map.once("moveend", r));
    map.setTerrain({ source: "dem", exaggeration: 1 });
    try {
      map.setSky({ "sky-color": "#78b4e6", "horizon-color": "#dcebf5", "fog-color": "#e6eef4",
        "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.6, "fog-ground-blend": 0.75, "atmosphere-blend": 0.8 });
    } catch (e) { /* 空の描画に対応しない版 */ }
    if (o.bldColor && map.getLayer(o.bld || "bld")) {
      map.setPaintProperty(o.bld || "bld", "fill-extrusion-color", o.bldColor);
      map.setPaintProperty(o.bld || "bld", "fill-extrusion-opacity", 1);
    }
    setSun(map, 0.9, 3.3);
  }
  function disable(map, o) {
    for (const id of ["photo", ...RD_LAYERS, "trees"]) if (map.getLayer(id)) map.removeLayer(id);
    T.off?.(); T.off = null; T.list = []; T.at = null;
    map.setTerrain(null);
    try { map.setSky({ "sky-color": "rgba(0,0,0,0)", "horizon-color": "rgba(0,0,0,0)", "fog-color": "rgba(0,0,0,0)", "atmosphere-blend": 0 }); } catch (e) {}
    for (const id of o.hide || []) map.getLayer(id) && map.setLayoutProperty(id, "visibility", "visible");
    map.setLight({ anchor: "viewport", position: [1.15, 210, 30], color: "#ffffff", intensity: 0.5 });
  }
  // 太陽の高度・方位[rad]に合わせて建物の照明を変える
  function setSun(map, alt, az) {
    const polar = Math.max(5, 90 - Math.max(0, alt) * 180 / Math.PI);
    const low = Math.max(0, Math.min(1, alt / 0.35));
    const col = `rgb(255,${Math.round(200 + 55 * low)},${Math.round(160 + 95 * low)})`;
    map.setLight({ anchor: "map", position: [1.5, az * 180 / Math.PI, polar], color: alt > 0 ? col : "#8090b0", intensity: alt > 0 ? 0.45 : 0.15 });
  }
  // 地面の標高[m]（地形が無い・未読込ならnull）
  const ground = (map, lng, lat) => map.getTerrain() ? map.queryTerrainElevation([lng, lat]) : null;

  // 建物の外壁色（実在の街並みに近い無彩色〜ベージュ）。構造と建物ごとの揺らぎで変える
  const WALLS = ["#d9d6cf", "#cfcac0", "#e4e1db", "#c9c4bb", "#dedad2", "#bdb8b0", "#e8e4dc", "#c4bfb5"];
  const WOOD = ["#b9a68f", "#c7b49b", "#a8977f", "#d0c2ad", "#9e8c76"];
  const wallExpr = woodTest => ["to-color", ["case", woodTest,
    ["at", ["%", ["to-number", ["id"], 0], WOOD.length], ["literal", WOOD]],
    ["at", ["%", ["to-number", ["id"], 0], WALLS.length], ["literal", WALLS]]]];

  window.SolarScene = { enable, disable, setSun, ground, wallExpr, trees: () => T.list };
})();
