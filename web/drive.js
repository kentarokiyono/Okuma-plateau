/* ソーラーカー走行シミュレーション（MapLibre上で道路網を走り、発電・消費を計算）
 * SolarDrive.start({ map, roads, buildings, height, center, before })
 *   roads: GeoJSON FeatureCollection(LineString/MultiLineString, properties.class)
 *   buildings: Feature配列(Polygon)、height(f) → m
 *   center: [lng, lat] 出発地点の目安
 *   before: 軌跡レイヤを挿入する前のレイヤID
 */
(function () {
  const RAD = Math.PI / 180, G = 9.81, RHO = 1.2;
  const SKIP = new Set(["footway", "path", "steps", "pedestrian", "cycleway", "bridleway", "track", "service", "unknown"]);

  // 車両プリセット（一般的な目安値）
  const CARS = {
    challenger: { name: "大会車（1人乗り）", mass: 250, cda: 0.10, crr: 0.006, area: 4.0, eff: 0.24, cap: 5000, pmax: 5000, eta: 0.92, regen: 0.6, aux: 30, L: 4.5, W: 1.8, H: 1.1 },
    cruiser: { name: "クルーザー（4人乗り）", mass: 650, cda: 0.25, crr: 0.008, area: 5.0, eff: 0.23, cap: 15000, pmax: 10000, eta: 0.9, regen: 0.6, aux: 80, L: 5.0, W: 1.9, H: 1.3 },
  };
  // 天気: 直達光・散乱光の倍率（晴天比）
  const SKY = { clear: ["快晴", 1, 1], thin: ["薄曇り", 0.5, 1.8], cloudy: ["曇り", 0, 2.5] };
  const VMAX = 60 / 3.6;

  // 太陽位置（SunCalcと同じ近似式）。返り値: 高度・方位(北から時計回り)[rad]
  function sun(date, lng, lat) {
    const d = date.valueOf() / 864e5 - 0.5 + 2440588 - 2451545;
    const M = RAD * (357.5291 + 0.98560028 * d);
    const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    const L = M + C + RAD * 102.9372 + Math.PI, e = RAD * 23.4397;
    const dec = Math.asin(Math.sin(e) * Math.sin(L));
    const ra = Math.atan2(Math.sin(L) * Math.cos(e), Math.cos(L));
    const H = RAD * (280.16 + 360.9856235 * d) + RAD * lng - ra, phi = RAD * lat;
    const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
    const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi)) + Math.PI;
    return { alt, az };
  }
  // 晴天日射（Meinelモデル＋Kasten-Young大気路程）。dni: 法線面直達、dhi: 水平面散乱 [W/m²]
  function clearSky(alt) {
    if (alt <= 0) return { dni: 0, dhi: 0 };
    const deg = alt / RAD, am = 1 / (Math.sin(alt) + 0.50572 * (deg + 6.07995) ** -1.6364);
    const dni = 1361 * 0.7 ** (am ** 0.678);
    return { dni, dhi: 0.1 * dni };
  }

  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad2 = n => String(n).padStart(2, "0");
  // 時刻は日本時間(JST)固定。clockはUTCミリ秒、表示・入力はJSTで扱う
  const JST = 9 * 3600e3;
  const jst = ms => new Date(ms + JST);  // getUTC*でJSTの値を読む
  const fromJst = (y, m, d, hh, mm) => Date.UTC(y, m - 1, d, hh, mm) - JST;
  const jstDate = ms => { const d = jst(ms); return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; };

  const CSS = `
#sd-hud{position:absolute;left:12px;bottom:12px;width:320px;max-height:calc(100% - 24px);overflow:auto;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:10px;padding:12px 14px;font-size:13px;backdrop-filter:blur(6px)}
#sd-hud header{all:unset;display:flex;align-items:center;gap:8px}#sd-hud h3{margin:0;font-size:15px;flex:1}
#sd-hud button,#sd-hud select,#sd-hud input{font:inherit;font-size:16px;color:var(--ink);background:transparent;border:1px solid var(--line);border-radius:8px;min-height:36px;padding:0 8px}
#sd-hud .set{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:6px;margin:8px 0}
#sd-hud .big{display:flex;gap:16px;align-items:end;margin:6px 0}
#sd-hud .big b{font:600 34px/1 Outfit,sans-serif}#sd-hud .big small{color:var(--sub)}
#sd-bat{flex:1}#sd-bat div{height:10px;border-radius:5px;background:var(--line);overflow:hidden}#sd-bat i{display:block;height:100%;background:var(--acc)}
#sd-hud dl{display:grid;grid-template-columns:auto minmax(0,1fr) auto minmax(0,1fr);gap:2px 8px;margin:6px 0}#sd-hud dt{color:var(--sub)}#sd-hud dd{margin:0;font-variant-numeric:tabular-nums}
#sd-spark{width:100%;height:56px;display:block}
#sd-hud .key{color:var(--sub);margin:6px 0 0}#sd-hud .lg i{display:inline-block;width:10px;height:3px;vertical-align:middle;margin:0 4px 0 8px}
#sd-shade{font-weight:600}
#sd-pad{position:absolute;right:12px;bottom:12px;display:grid;grid-template-columns:repeat(3,56px);grid-template-rows:repeat(2,56px);gap:6px}
#sd-pad button{border:1px solid var(--line);border-radius:12px;background:var(--panel);color:var(--ink);font-size:20px;touch-action:none;user-select:none}
#sd-pad button.on{background:var(--acc);color:#10223a}
#sd-pad [data-k=up]{grid-column:2}#sd-pad [data-k=left]{grid-column:1;grid-row:2}#sd-pad [data-k=down]{grid-column:2;grid-row:2}#sd-pad [data-k=right]{grid-column:3;grid-row:2}
@media(max-width:640px){#sd-hud{left:8px;right:8px;top:8px;bottom:auto;width:auto;max-height:45%}#sd-pad{right:8px;bottom:8px}}
`;

  function start(o) {
    const { map } = o;
    const [lng0, lat0] = o.center;
    const KX = 111320 * Math.cos(lat0 * RAD), KY = 110540;
    const toM = (x, y) => [(x - lng0) * KX, (y - lat0) * KY];
    const toLL = (x, y) => [lng0 + x / KX, lat0 + y / KY];

    // ---- 道路グラフ ----
    const idx = new Map(), X = [], Y = [], nb = [];
    const node = c => {
      const k = Math.round(c[0] * 1e6) + "," + Math.round(c[1] * 1e6);
      let i = idx.get(k);
      if (i === undefined) { i = X.length; idx.set(k, i); const [x, y] = toM(c[0], c[1]); X.push(x); Y.push(y); nb.push([]); }
      return i;
    };
    for (const f of o.roads.features) {
      if (SKIP.has(f.properties?.class)) continue;
      const g = f.geometry, lines = g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : [];
      for (const ln of lines) for (let i = 1; i < ln.length; i++) {
        const a = node(ln[i - 1]), b = node(ln[i]);
        if (a !== b && !nb[a].includes(b)) { nb[a].push(b); nb[b].push(a); }
      }
    }
    // 最大連結成分から出発
    const comp = new Int32Array(X.length).fill(-1);
    let best = -1, bestN = 0;
    for (let s = 0, c = 0; s < X.length; s++) {
      if (comp[s] >= 0) continue;
      let n = 0; const st = [s]; comp[s] = c;
      while (st.length) { const u = st.pop(); n++; for (const v of nb[u]) if (comp[v] < 0) { comp[v] = c; st.push(v); } }
      if (n > bestN) { bestN = n; best = c; }
      c++;
    }
    let a0 = -1, dmin = Infinity;
    for (let i = 0; i < X.length; i++) if (comp[i] === best) { const d = X[i] ** 2 + Y[i] ** 2; if (d < dmin) { dmin = d; a0 = i; } }
    if (a0 < 0) return null;

    // ---- 建物の影判定用グリッド ----
    const CELL = 40, grid = new Map(), B = [];
    let maxH = 0;
    for (const f of o.buildings) {
      const h = o.height(f);
      if (!(h > 0)) continue;
      const ring = f.geometry.coordinates[0], p = new Float64Array(ring.length * 2);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      ring.forEach((c, i) => { const [x, y] = toM(c[0], c[1]); p[2 * i] = x; p[2 * i + 1] = y; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; });
      const id = B.length; B.push({ p, h, x0, y0, x1, y1 });
      if (h > maxH) maxH = h;
      for (let gx = Math.floor(x0 / CELL); gx <= Math.floor(x1 / CELL); gx++)
        for (let gy = Math.floor(y0 / CELL); gy <= Math.floor(y1 / CELL); gy++) {
          const k = gx * 100003 + gy; let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(id);
        }
    }
    const inPoly = (p, x, y) => {
      let c = false;
      for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
        const xi = p[i], yi = p[i + 1], xj = p[j], yj = p[j + 1];
        if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
      }
      return c;
    };
    // 車から太陽方向へ光線を伸ばし、遮る建物を探す
    function shadedBy(x, y, alt, az, z0) {
      const t = Math.tan(alt), dx = Math.sin(az), dy = Math.cos(az);
      const dmax = Math.min(600, (maxH - z0) / t);
      for (let d = 1; d <= dmax; d += 2) {
        const px = x + dx * d, py = y + dy * d, z = z0 + d * t;
        const a = grid.get(Math.floor(px / CELL) * 100003 + Math.floor(py / CELL));
        if (!a) continue;
        for (const id of a) {
          const b = B[id];
          if (b.h > z && px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1 && inPoly(b.p, px, py)) return b;
        }
      }
      return null;
    }

    // ---- 状態 ----
    const today = jstDate(Date.now()).split("-").map(Number);
    const S = {
      car: CARS.challenger, sky: "clear",
      clock: fromJst(today[0], today[1], today[2], 12, 0),
      a: a0, b: nb[a0][0], s: 0, v: 0, heading: 0, camB: 0,
      E: CARS.challenger.cap * 0.8, dist: 0, whSolar: 0, whMotor: 0, whRegen: 0, tSun: 0, tAll: 0,
      keys: { up: 0, down: 0, left: 0, right: 0 }, intent: 0,
      pSolar: 0, pMotor: 0, shade: false, sunPos: { alt: 0, az: 0 }, hist: [], trail: [], lastTrail: null,
      follow: true, run: true, t: performance.now(), shadeT: 0, histT: 0, trailT: 0,
    };
    const len = (a, b) => Math.hypot(X[b] - X[a], Y[b] - Y[a]);
    const brg = (a, b) => Math.atan2(X[b] - X[a], Y[b] - Y[a]) / RAD;
    const angDiff = (p, q) => { let d = ((q - p) % 360 + 540) % 360 - 180; return Math.abs(d); };

    function nextEdge() {
      const prev = S.a, at = S.b;
      let cand = nb[at].filter(n => n !== prev);
      if (!cand.length) { S.v *= 0.3; cand = [prev]; }  // 行き止まり → Uターン
      let pick = cand[0];
      if (cand.length > 1) {
        const want = brg(prev, at) + S.intent * 90;
        pick = cand.reduce((m, c) => angDiff(want, brg(at, c)) < angDiff(want, brg(at, m)) ? c : m);
        if (!S.keys.left && !S.keys.right) S.intent = 0;
      }
      S.a = at; S.b = pick;
    }

    // ---- UI ----
    if (!document.getElementById("sd-css")) {
      const st = document.createElement("style"); st.id = "sd-css"; st.textContent = CSS; document.head.append(st);
    }
    const host = map.getContainer().parentElement;
    const hud = document.createElement("div"); hud.id = "sd-hud";
    hud.innerHTML = `
<header><h3>ソーラーカー走行</h3><button type="button" id="sd-cam">俯瞰</button><button type="button" id="sd-exit">終了</button></header>
<div class="set">
  <input type="date" id="sd-date" aria-label="日付" value="${jstDate(S.clock)}">
  <input type="time" id="sd-time" aria-label="時刻（日本時間）" value="12:00">
  <select id="sd-sky" aria-label="天気">${Object.entries(SKY).map(([k, v]) => `<option value="${k}">${v[0]}</option>`).join("")}</select>
  <select id="sd-car" aria-label="車両">${Object.entries(CARS).map(([k, v]) => `<option value="${k}">${v.name}</option>`).join("")}</select>
</div>
<div class="big"><div><b id="sd-v">0</b> <small>km/h</small></div><div id="sd-bat"><small>バッテリー <span id="sd-soc"></span></small><div><i id="sd-bar"></i></div></div></div>
<div id="sd-shade"></div>
<dl>
  <dt>発電</dt><dd id="sd-ps"></dd><dt>消費</dt><dd id="sd-pm"></dd>
  <dt>太陽高度</dt><dd id="sd-alt"></dd><dt>方位</dt><dd id="sd-az"></dd>
  <dt>走行</dt><dd id="sd-dist"></dd><dt>日なた率</dt><dd id="sd-sunr"></dd>
  <dt>累計発電</dt><dd id="sd-ws"></dd><dt>累計消費</dt><dd id="sd-wm"></dd>
</dl>
<canvas id="sd-spark" aria-label="直近2分の発電と消費"></canvas>
<div class="key lg"><i style="background:#ff7a1a"></i>発電<i style="background:#4fb3e8"></i>消費（直近2分）</div>
<p class="key">↑加速 ↓ブレーキ（回生） ←→次の分岐で曲がる。道は平坦・一方通行なし・制限60km/hとして計算。日射は晴天モデル×天気係数の簡易推定。</p>
<p class="key" id="sd-spec"></p>`;
    const padEl = document.createElement("div"); padEl.id = "sd-pad";
    padEl.innerHTML = `<button type="button" data-k="up" aria-label="加速">▲</button><button type="button" data-k="left" aria-label="左折">◀</button><button type="button" data-k="down" aria-label="ブレーキ">▼</button><button type="button" data-k="right" aria-label="右折">▶</button>`;
    host.append(hud, padEl);
    const $ = id => document.getElementById(id);
    const spec = () => {
      const c = S.car;
      $("sd-spec").textContent = `車両想定: ${c.mass}kg、CdA ${c.cda}m²、Crr ${c.crr}、パネル ${c.area}m²×効率${c.eff * 100}%、電池 ${c.cap / 1000}kWh、モーター ${c.pmax / 1000}kW、回生効率${c.regen * 100}%`;
    };
    spec();
    const setClock = () => {
      const [y, m, d] = $("sd-date").value.split("-").map(Number), [hh, mm] = ($("sd-time").value || "12:00").split(":").map(Number);
      if (y) S.clock = fromJst(y, m, d, hh, mm);
    };
    $("sd-date").addEventListener("change", setClock);
    $("sd-time").addEventListener("change", setClock);
    $("sd-sky").addEventListener("change", e => S.sky = e.target.value);
    $("sd-car").addEventListener("change", e => { const soc = S.E / S.car.cap; S.car = CARS[e.target.value]; S.E = soc * S.car.cap; spec(); });
    $("sd-cam").addEventListener("click", e => { S.follow = !S.follow; e.target.textContent = S.follow ? "俯瞰" : "追従"; });

    const KEYMAP = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
    const setKey = (k, on) => {
      S.keys[k] = on ? 1 : 0;
      if (on && k === "left") S.intent = -1;
      if (on && k === "right") S.intent = 1;
      padEl.querySelector(`[data-k=${k}]`)?.classList.toggle("on", !!on || (k === "left" && S.intent < 0) || (k === "right" && S.intent > 0));
    };
    const kd = e => { const k = KEYMAP[e.key]; if (k && !/INPUT|SELECT/.test(e.target.tagName)) { e.preventDefault(); setKey(k, 1); } };
    const ku = e => { const k = KEYMAP[e.key]; if (k) setKey(k, 0); };
    addEventListener("keydown", kd); addEventListener("keyup", ku);
    for (const b of padEl.children) {
      const k = b.dataset.k;
      b.addEventListener("pointerdown", e => { e.preventDefault(); b.setPointerCapture(e.pointerId); setKey(k, 1); });
      for (const ev of ["pointerup", "pointercancel"]) b.addEventListener(ev, () => setKey(k, 0));
    }

    // ---- 地図レイヤ ----
    const hidden = [...host.querySelectorAll("aside")];
    hidden.forEach(el => el.hidden = true);
    const handlers = ["dragPan", "dragRotate", "scrollZoom", "touchZoomRotate", "doubleClickZoom", "keyboard"];
    handlers.forEach(h => map[h].disable());
    map.addSource("sd-car", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addSource("sd-trail", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({ id: "sd-trail", type: "line", source: "sd-trail", layout: { "line-cap": "round" },
      paint: { "line-color": ["case", ["get", "sun"], "#ff7a1a", "#5b6b7d"], "line-width": ["interpolate", ["linear"], ["zoom"], 13, 2, 18, 8] } }, o.before);
    map.addLayer({ id: "sd-car", type: "fill-extrusion", source: "sd-car",
      paint: { "fill-extrusion-color": ["get", "c"], "fill-extrusion-height": ["get", "h"], "fill-extrusion-base": ["get", "b"] } });

    const rect = (cx, cy, hd, l0, l1, w) => {
      const s = Math.sin(hd * RAD), c = Math.cos(hd * RAD);
      const pt = (f, r) => toLL(cx + s * f + c * r, cy + c * f - s * r);
      const p = [pt(l1, -w), pt(l1, w), pt(l0, w), pt(l0, -w)];
      return { type: "Polygon", coordinates: [[...p, p[0]]] };
    };

    // ---- ループ ----
    let raf;
    function frame(t) {
      const dt = Math.min(0.1, (t - S.t) / 1000); S.t = t;
      const c = S.car;
      S.clock += dt * 1000;

      // 発電
      S.shadeT -= dt;
      const L = S.s / len(S.a, S.b);
      const x = X[S.a] + (X[S.b] - X[S.a]) * L, y = Y[S.a] + (Y[S.b] - Y[S.a]) * L;
      if (S.shadeT <= 0) {
        S.shadeT = 0.2;
        const [lng, lat] = toLL(x, y);
        S.sunPos = sun(new Date(S.clock), lng, lat);
        S.shade = S.sunPos.alt > 0 && !!shadedBy(x, y, S.sunPos.alt, S.sunPos.az, c.H);
      }
      const cs = clearSky(S.sunPos.alt), sk = SKY[S.sky];
      const gh = (S.shade ? 0 : cs.dni * sk[1] * Math.sin(Math.max(0, S.sunPos.alt))) + cs.dhi * sk[2];
      S.pSolar = gh * c.area * c.eff * 0.9;

      // 走行
      const v = S.v, empty = S.E <= 0;
      const fRes = 0.5 * RHO * c.cda * v * v + (v > 0.01 ? c.crr * c.mass * G : 0);
      // 上限速度では走行抵抗とつり合う分だけ出力（クルーズ）
      const fDrive = S.keys.up && !empty ? Math.min(c.pmax / Math.max(v, 2), c.mass * 1.5, fRes + c.mass * (VMAX - v) / Math.max(dt, 1e-3)) : 0;
      const fBrake = S.keys.down ? c.mass * 3 : 0;
      const a = (fDrive - fRes - fBrake) / c.mass;
      S.v = Math.max(0, Math.min(VMAX, v + a * dt));
      const pDrive = fDrive * S.v / c.eta;
      const pRegen = Math.min(fBrake * S.v, c.pmax) * c.regen;
      S.pMotor = pDrive + c.aux - pRegen;
      S.E = Math.max(0, Math.min(c.cap, S.E + (S.pSolar - S.pMotor) * dt / 3600));
      S.whSolar += S.pSolar * dt / 3600; S.whMotor += (pDrive + c.aux) * dt / 3600; S.whRegen += pRegen * dt / 3600;

      // 移動
      const step = S.v * dt;
      S.s += step; S.dist += step;
      let guard = 0;
      while (S.s >= len(S.a, S.b) && guard++ < 50) { S.s -= len(S.a, S.b); nextEdge(); }
      if (S.v > 0.5) { S.tAll += dt; if (!S.shade && S.sunPos.alt > 0) S.tSun += dt; }

      const L2 = S.s / len(S.a, S.b);
      const cx = X[S.a] + (X[S.b] - X[S.a]) * L2, cy = Y[S.a] + (Y[S.b] - Y[S.a]) * L2;
      const hd = brg(S.a, S.b);
      S.heading = hd;
      map.getSource("sd-car").setData({ type: "FeatureCollection", features: [
        { type: "Feature", properties: { c: "#1d3557", h: c.H * 0.7, b: 0.25 }, geometry: rect(cx, cy, hd, -c.L / 2, c.L / 2, c.W / 2) },
        { type: "Feature", properties: { c: "#ff7a1a", h: c.H, b: c.H * 0.7 }, geometry: rect(cx, cy, hd, 0, c.L * 0.25, c.W * 0.2) },
      ] });

      // 軌跡（10mごと、日なた/日陰で色分け）
      S.trailT -= dt;
      const here = toLL(cx, cy);
      if (!S.lastTrail) S.lastTrail = here;
      if (S.trailT <= 0) {
        S.trailT = 0.5;
        const [px, py] = toM(...S.lastTrail);
        if (Math.hypot(cx - px, cy - py) > 10) {
          S.trail.push({ type: "Feature", properties: { sun: !S.shade && S.sunPos.alt > 0 }, geometry: { type: "LineString", coordinates: [S.lastTrail, here] } });
          if (S.trail.length > 5000) S.trail.shift();
          S.lastTrail = here;
          map.getSource("sd-trail").setData({ type: "FeatureCollection", features: S.trail });
        }
      }

      // カメラ
      let db = ((hd - S.camB) % 360 + 540) % 360 - 180;
      S.camB += db * Math.min(1, dt * 2.5);
      map.jumpTo(S.follow ? { center: here, bearing: S.camB, pitch: 72, zoom: 19.6 } : { center: here, bearing: S.camB, pitch: 50, zoom: 16.5 });

      // 表示
      S.histT -= dt;
      if (S.histT <= 0) { S.histT = 1; S.hist.push([S.pSolar, Math.max(0, S.pMotor)]); if (S.hist.length > 120) S.hist.shift(); spark(); }
      hudUpdate();
      raf = requestAnimationFrame(frame);
    }

    const W = w => Math.abs(w) >= 1000 ? (w / 1000).toFixed(2) + " kW" : Math.round(w) + " W";
    const WH = w => w >= 1000 ? (w / 1000).toFixed(2) + " kWh" : Math.round(w) + " Wh";
    const DIRS = ["北", "北東", "東", "南東", "南", "南西", "西", "北西"];
    function hudUpdate() {
      const c = S.car, soc = S.E / c.cap;
      $("sd-v").textContent = Math.round(S.v * 3.6);
      $("sd-soc").textContent = `${(soc * 100).toFixed(1)}%（${WH(S.E)}）`;
      $("sd-bar").style.width = (soc * 100).toFixed(1) + "%";
      $("sd-ps").textContent = W(S.pSolar);
      $("sd-pm").textContent = W(S.pMotor);
      $("sd-alt").textContent = (S.sunPos.alt / RAD).toFixed(1) + "°";
      $("sd-az").textContent = DIRS[Math.round(S.sunPos.az / RAD / 45) % 8];
      $("sd-dist").textContent = (S.dist / 1000).toFixed(2) + " km";
      $("sd-sunr").textContent = S.tAll > 1 ? Math.round(100 * S.tSun / S.tAll) + "%" : "—";
      $("sd-ws").textContent = WH(S.whSolar);
      $("sd-wm").textContent = WH(S.whMotor - S.whRegen);
      const net = S.pSolar - S.pMotor;
      const state = S.sunPos.alt <= 0 ? "夜間（発電なし）" : S.shade ? "建物の影" : "日なた";
      const jt = jst(S.clock), tm = `${pad2(jt.getUTCHours())}:${pad2(jt.getUTCMinutes())}`;
      const turn = S.intent < 0 ? " ／ 次の分岐: 左" : S.intent > 0 ? " ／ 次の分岐: 右" : "";
      $("sd-shade").textContent = `${tm} ${state} ／ 収支 ${net >= 0 ? "+" : ""}${W(net)}${S.E <= 0 ? " ／ 電池切れ" : ""}${turn}`;
    }
    function spark() {
      const cv = $("sd-spark"), w = cv.clientWidth, h = cv.clientHeight, dpr = devicePixelRatio || 1;
      if (cv.width !== w * dpr) { cv.width = w * dpr; cv.height = h * dpr; }
      const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
      const mx = Math.max(500, ...S.hist.flat());
      for (const [i, col] of [[0, "#ff7a1a"], [1, "#4fb3e8"]]) {
        g.beginPath(); g.strokeStyle = col; g.lineWidth = 2;
        S.hist.forEach((p, j) => { const px = w * j / 119, py = h - 2 - (h - 4) * p[i] / mx; j ? g.lineTo(px, py) : g.moveTo(px, py); });
        g.stroke();
      }
    }

    function stop() {
      cancelAnimationFrame(raf);
      removeEventListener("keydown", kd); removeEventListener("keyup", ku);
      hud.remove(); padEl.remove();
      for (const id of ["sd-car", "sd-trail"]) { map.removeLayer(id); map.removeSource(id); }
      handlers.forEach(h => map[h].enable());
      hidden.forEach(el => el.hidden = false);
      map.easeTo({ pitch: 55, zoom: 15, duration: 600 });
    }
    $("sd-exit").addEventListener("click", stop);
    raf = requestAnimationFrame(t => { S.t = t; frame(t); });
    return { stop, state: S };
  }

  window.SolarDrive = { start, sun, clearSky };
})();
