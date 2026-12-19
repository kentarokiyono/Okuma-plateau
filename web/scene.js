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
    if (map.getLayer("photo")) map.removeLayer("photo");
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

  window.SolarScene = { enable, disable, setSun, ground, wallExpr };
})();
