/* ソーラーカー走行シミュレーション（MapLibre上で道路網を走り、発電・消費を計算）
 * SolarDrive.start({ map, roads, buildings, height, center, before })
 *   roads: GeoJSON FeatureCollection(LineString/MultiLineString, properties.class)
 *   buildings: Feature配列(Polygon)、height(f) → m
 *   center: [lng, lat] 出発地点の目安
 *   before: 軌跡レイヤを挿入する前のレイヤID
 *
 * 車両: 和歌山大学ソーラーカー YATA 61 の公開値（kentarokiyono/energy-management の
 *   js/data.js・js/physics.js・js/data/vehicle-public.js）。実車の非公開諸元ではない。
 */
(function () {
  const RAD = Math.PI / 180, G = 9.81;
  const SKIP = new Set(["footway", "path", "steps", "pedestrian", "cycleway", "bridleway", "track", "service", "unknown"]);

  // ---- YATA 61（公開値） ----
  const V = {
    name: "YATA 61（和歌山大学・公開値）",
    massDry: 190, massDriver: 68, mRot: 8,
    Cd: 0.12, frontal: 1.0, Crr: 0.004,
    arrayArea: 4.0, cellEff: 0.24, mpptEff: 0.98, gamma: 0.004,
    batteryWh: 3027, vFull: 107.5, vEmpty: 75.0,
    motorMaxA: 48, regenStrength: 0.5, regenEff: 0.92, auxW: 35,
    kt: 4.3, noLoadRpm: 900, motorVnom: 96, tireR: 0.26, rWinding: 0.12, ironK1: 0.13, ironK2: 0.00135, ctrlW: 6,
    brakeMu: 0.55,
  };
  V.mass = V.massDry + V.massDriver + Math.max(0, 80 - V.massDriver);  // 体重80kg未満はバラストで補う
  // 車体の形（vehicle-public.js の YATA_PUBLIC_BODY）
  const BODY = { L: 5.76, wheels: [[0.0, 1.34, 0.26, 0.1], [-0.42, -1.32, 0.26, 0.1], [0.42, -1.32, 0.26, 0.1]], orangeU: 0.03,
    canopy: { x: 2.12, len: 1.72, w: 0.36, top: 1.08 },
    halfW: [0.04, 0.24, 0.38, 0.5, 0.58, 0.66, 0.72, 0.74, 0.76, 0.78, 0.78, 0.78, 0.78, 0.78, 0.78, 0.78, 0.78, 0.78, 0.78, 0.78, 0.78],
    hullW: [0.02, 0.2, 0.36, 0.46, 0.54, 0.56, 0.58, 0.56, 0.54, 0.5, 0.48, 0.44, 0.42, 0.38, 0.34, 0.3, 0.28, 0.24, 0.2, 0.14, 0.12],
    zPanel: [0.44, 0.52, 0.58, 0.64, 0.7, 0.72, 0.72, 0.72, 0.72, 0.72, 0.72, 0.72, 0.72, 0.72, 0.72, 0.72, 0.72, 0.7, 0.68, 0.66, 0.62],
    zHull: [0.4, 0.46, 0.5, 0.56, 0.6, 0.62, 0.64, 0.64, 0.64, 0.64, 0.64, 0.64, 0.64, 0.62, 0.62, 0.62, 0.62, 0.62, 0.6, 0.6, 0.6],
    zBell: [0.4, 0.32, 0.26, 0.2, 0.16, 0.12, 0.12, 0.16, 0.16, 0.16, 0.16, 0.16, 0.16, 0.16, 0.14, 0.14, 0.2, 0.28, 0.36, 0.44, 0.5] };

  // 電池の開放電圧（正規化OCV曲線）
  const OCV = [[0, 0], [0.05, 0.19], [0.1, 0.292], [0.2, 0.397], [0.3, 0.467], [0.4, 0.521], [0.5, 0.569], [0.6, 0.631], [0.7, 0.707], [0.8, 0.797], [0.9, 0.892], [1, 1]];
  const ocv = soc => { soc = Math.max(0, Math.min(1, soc)); for (let i = 1; i < OCV.length; i++) { const [s1, f1] = OCV[i]; if (soc <= s1) { const [s0, f0] = OCV[i - 1]; return f0 + (f1 - f0) * (soc - s0) / (s1 - s0); } } return 1; };
  const VOC = soc => V.vEmpty + (V.vFull - V.vEmpty) * ocv(soc);
  const KE = V.motorVnom / (V.noLoadRpm / 60 * 2 * Math.PI * V.tireR);  // 逆起電力 E = KE·v
  // インホイールDCブラシレスモーター（等価回路）。I: 直流電流指令[A]
  function motor(I, v, soc) {
    const Vb = VOC(soc), E = KE * Math.max(0, v), R = V.rWinding;
    const P0 = I > 0.05 ? V.ctrlW : 0, Pin = Math.max(0, Vb * I * 0.99 - P0);
    let Iph = Pin > 0 ? (-E + Math.sqrt(E * E + 4 * R * Pin)) / (2 * R) : 0;
    Iph = Math.min(Iph, 2 * V.motorMaxA, Math.max(0, (Vb - E) / R));
    const F = V.kt * Iph;
    return { F, P: Iph > 0 ? F * Math.max(0, v) + Iph * Iph * R + P0 + 0.01 * Vb * I : 0 };
  }
  // 回生。cmd: 0〜1
  function regen(cmd, v) {
    const E = KE * Math.max(0, v), R = V.rWinding;
    const Ir = Math.min(cmd * V.regenStrength * V.motorMaxA, Math.max(0, E / R * 0.5));
    return { F: V.kt * Ir, P: Math.max(0, (E - Ir * R) * Ir * V.regenEff - (Ir > 0.5 ? V.ctrlW : 0)) };
  }
  const ironW = v => { const w = Math.max(0, v) / V.tireR; return V.ironK1 * w + V.ironK2 * w * w; };

  // 天気: 直達光・散乱光の倍率（晴天比）
  const SKY = { clear: ["快晴", 1, 1], thin: ["薄曇り", 0.5, 1.8], cloudy: ["曇り", 0, 2.5] };
  const VMAX = 60 / 3.6;
  // 月別の平均気温の目安[°C]（和歌山・福島浜通りの平年値をならした値）
  const TAVG = [6, 7, 10, 15, 19, 23, 27, 28, 24, 19, 13, 8];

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

  const pad2 = n => String(n).padStart(2, "0");
  // 時刻は日本時間(JST)固定。clockはUTCミリ秒、表示・入力はJSTで扱う
  const JST = 9 * 3600e3;
  const jst = ms => new Date(ms + JST);
  const fromJst = (y, m, d, hh, mm) => Date.UTC(y, m - 1, d, hh, mm) - JST;
  const jstDate = ms => { const d = jst(ms); return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; };

  const CSS = `
#sd-hud{position:absolute;left:12px;bottom:12px;width:330px;max-height:calc(100% - 24px);overflow:auto;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:10px;padding:12px 14px;font-size:13px;backdrop-filter:blur(6px)}
#sd-hud header{all:unset;display:flex;align-items:center;gap:8px}#sd-hud h3{margin:0;font-size:15px;flex:1}
#sd-hud button,#sd-hud select,#sd-hud input{font:inherit;font-size:16px;color:var(--ink);background:transparent;border:1px solid var(--line);border-radius:8px;min-height:36px;padding:0 8px;min-width:0;width:100%}
#sd-hud header button{width:auto}
#sd-hud .set{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:6px;margin:8px 0}
#sd-hud .set label{display:flex;align-items:center;gap:6px;min-height:0;font-size:13px;color:var(--sub)}#sd-hud .set label input{width:5em}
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
#sd-pad [data-k=up]{grid-column:2}#sd-pad [data-k=cruise]{grid-column:3;grid-row:1;font-size:14px}#sd-pad [data-k=left]{grid-column:1;grid-row:2}#sd-pad [data-k=down]{grid-column:2;grid-row:2}#sd-pad [data-k=right]{grid-column:3;grid-row:2}
@media(max-width:640px){#sd-hud{left:8px;right:8px;top:8px;bottom:auto;width:auto;max-height:42%}#sd-pad{right:8px;bottom:8px}}
`;

  function start(o) {
    const { map } = o;
    const [lng0, lat0] = o.center;
    const KX = 111320 * Math.cos(lat0 * RAD), KY = 110540;
    const toM = (x, y) => [(x - lng0) * KX, (y - lat0) * KY];
    const toLL = (x, y) => [lng0 + x / KX, lat0 + y / KY];
    const groundAt = (x, y) => (window.SolarScene && map.getTerrain()) ? map.queryTerrainElevation(toLL(x, y)) : null;

    // ---- 道路グラフ ----
    const idx = new Map(), X = [], Y = [], nb = [], major = new Set();
    const MAJOR = new Set(["motorway", "trunk", "primary", "secondary", "tertiary"]);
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
        if (MAJOR.has(f.properties?.class)) { major.add(a); major.add(b); }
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
    // 出発点: 中心に近い幹線道路上の点（無ければ任意の道路）
    for (const onlyMajor of [true, false]) {
      for (let i = 0; i < X.length; i++) if (comp[i] === best && (!onlyMajor || major.has(i))) { const d = X[i] ** 2 + Y[i] ** 2; if (d < dmin) { dmin = d; a0 = i; } }
      if (a0 >= 0) break;
    }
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
    // 車から太陽方向へ光線を伸ばし、遮る建物・木・山を探す。返り値: "bldg" | "tree" | "terrain" | null
    function shadedBy(x, y, alt, az, zCar) {
      const t = Math.tan(alt), dx = Math.sin(az), dy = Math.cos(az);
      const g0 = groundAt(x, y), base = g0 ?? 0, z0 = base + zCar;
      const dmax = Math.min(600, (maxH + 30) / t);
      for (let d = 1; d <= dmax; d += 2) {
        const px = x + dx * d, py = y + dy * d, z = z0 + d * t;
        const a = grid.get(Math.floor(px / CELL) * 100003 + Math.floor(py / CELL));
        if (!a) continue;
        let gnd = null;
        for (const id of a) {
          const b = B[id];
          if (!(px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1)) continue;
          if (gnd === null) gnd = g0 === null ? 0 : (groundAt(px, py) ?? base);
          if (gnd + b.h > z && inPoly(b.p, px, py)) return "bldg";
        }
      }
      // 木（航空写真から置いた木。樹冠を円柱で近似、地面の高さは車と同じとみなす）
      for (const tr of window.SolarScene?.trees?.() || []) {
        const ex = (tr.x - lng0) * KX - x, ey = (tr.y - lat0) * KY - y, d = ex * dx + ey * dy;
        if (d <= 0 || d > 60 || Math.abs(ex * dy - ey * dx) > tr.r * 0.85) continue;
        const z = zCar + d * t;
        if (z > tr.b && z < tr.h) return "tree";
      }
      if (g0 !== null) for (let d = 30; d <= 5000; d += d < 500 ? 25 : 60) {
        const g = groundAt(x + dx * d, y + dy * d);
        if (g !== null && g > z0 + d * t) return "terrain";
      }
      return null;
    }

    // ---- 状態 ----
    const today = jstDate(Date.now()).split("-").map(Number);
    const S = {
      sky: "clear", tamb: TAVG[today[1] - 1],
      clock: fromJst(today[0], today[1], today[2], 12, 0),
      a: a0, b: nb[a0].find(n => major.has(n)) ?? nb[a0][0], s: 0, v: 0, camB: null,
      E: V.batteryWh * 0.8, dist: 0, whSolar: 0, whMotor: 0, whRegen: 0, tSun: 0, tAll: 0, climb: 0,
      keys: { up: 0, down: 0, left: 0, right: 0 }, intent: 0, cruise: 0, cInt: 0,
      pSolar: 0, pMotor: 0, shade: null, sunPos: { alt: 0, az: 0 }, grade: 0, elev: null, hist: [], trail: [], lastTrail: null,
      follow: true, t: performance.now(), shadeT: 0, histT: 0, trailT: 0, gradeT: 0, lightT: 0,
    };
    const len = (a, b) => Math.hypot(X[b] - X[a], Y[b] - Y[a]);
    const brg = (a, b) => Math.atan2(X[b] - X[a], Y[b] - Y[a]) / RAD;
    const angDiff = (p, q) => Math.abs(((q - p) % 360 + 540) % 360 - 180);
    S.camB = brg(S.a, S.b);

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
<header><h3>YATA 61 で走行</h3><button type="button" id="sd-cam">俯瞰</button><button type="button" id="sd-exit">終了</button></header>
<div class="set">
  <input type="date" id="sd-date" aria-label="日付" value="${jstDate(S.clock)}">
  <input type="time" id="sd-time" aria-label="時刻（日本時間）" value="12:00">
  <select id="sd-sky" aria-label="天気">${Object.entries(SKY).map(([k, v]) => `<option value="${k}">${v[0]}</option>`).join("")}</select>
  <label>気温<input type="number" id="sd-temp" min="-10" max="40" step="1" value="${S.tamb}">°C</label>
</div>
<div class="big"><div><b id="sd-v">0</b> <small>km/h</small></div><div id="sd-bat"><small>バッテリー <span id="sd-soc"></span></small><div><i id="sd-bar"></i></div></div></div>
<div id="sd-shade"></div>
<dl>
  <dt>発電</dt><dd id="sd-ps"></dd><dt>消費</dt><dd id="sd-pm"></dd>
  <dt>太陽高度</dt><dd id="sd-alt"></dd><dt>方位</dt><dd id="sd-az"></dd>
  <dt>勾配</dt><dd id="sd-gr"></dd><dt>標高</dt><dd id="sd-el"></dd>
  <dt>走行</dt><dd id="sd-dist"></dd><dt>日なた率</dt><dd id="sd-sunr"></dd>
  <dt>累計発電</dt><dd id="sd-ws"></dd><dt>正味消費</dt><dd id="sd-wm"></dd>
</dl>
<canvas id="sd-spark" aria-label="直近2分の発電と消費"></canvas>
<div class="key lg"><i style="background:#ff7a1a"></i>発電<i style="background:#4fb3e8"></i>消費（直近2分）</div>
<p class="key">↑加速 ↓回生ブレーキ ←→次の分岐で曲がる C クルーズ（今の速度を保つ）。一方通行・信号なし、上限60km/h。日射は晴天モデル×天気係数の簡易推定。木は航空写真の緑から推定して置いたもの（木陰では直達光2割）。勾配は国土地理院の標高から。</p>
<p class="key">車両: ${V.name}。${V.mass}kg、Cd ${V.Cd}×${V.frontal}m²、Crr ${V.Crr}、パネル ${V.arrayArea}m²×${V.cellEff * 100}%、電池 ${V.batteryWh}Wh、インホイールモーター ${V.motorMaxA}A、補機 ${V.auxW}W。出典: kentarokiyono/energy-management</p>`;
    const padEl = document.createElement("div"); padEl.id = "sd-pad";
    padEl.innerHTML = `<button type="button" data-k="up" aria-label="加速">▲</button><button type="button" data-k="cruise" aria-label="クルーズ">C</button><button type="button" data-k="left" aria-label="左折">◀</button><button type="button" data-k="down" aria-label="ブレーキ">▼</button><button type="button" data-k="right" aria-label="右折">▶</button>`;
    host.append(hud, padEl);
    const $ = id => document.getElementById(id);
    const setClock = () => {
      const [y, m, d] = $("sd-date").value.split("-").map(Number), [hh, mm] = ($("sd-time").value || "12:00").split(":").map(Number);
      if (y) S.clock = fromJst(y, m, d, hh, mm);
      S.shadeT = 0; S.lightT = 0;
    };
    $("sd-date").addEventListener("change", () => { setClock(); const m = +$("sd-date").value.split("-")[1]; if (m) { S.tamb = TAVG[m - 1]; $("sd-temp").value = S.tamb; } });
    $("sd-time").addEventListener("change", setClock);
    $("sd-sky").addEventListener("change", e => S.sky = e.target.value);
    $("sd-temp").addEventListener("change", e => { const t = +e.target.value; if (Number.isFinite(t)) S.tamb = t; });
    $("sd-cam").addEventListener("click", e => { S.follow = !S.follow; e.target.textContent = S.follow ? "俯瞰" : "追従"; });

    const setCruise = on => { S.cruise = on ? Math.max(S.v, 10 / 3.6) : 0; S.cInt = 0; padEl.querySelector("[data-k=cruise]").classList.toggle("on", !!S.cruise); };
    const KEYMAP = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
    const setKey = (k, on) => {
      if (k === "cruise") { if (on) setCruise(!S.cruise); return; }
      S.keys[k] = on ? 1 : 0;
      if (on && k === "down") setCruise(false);
      if (on && k === "left") S.intent = -1;
      if (on && k === "right") S.intent = 1;
      padEl.querySelector(`[data-k=${k}]`)?.classList.toggle("on", !!on || (k === "left" && S.intent < 0) || (k === "right" && S.intent > 0));
    };
    const typing = e => /INPUT|SELECT/.test(e.target.tagName);
    const kd = e => {
      if (typing(e)) return;
      const k = KEYMAP[e.key];
      if (k) { e.preventDefault(); setKey(k, 1); }
      else if ((e.key === "c" || e.key === "C") && !e.repeat) setKey("cruise", 1);
    };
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
      paint: { "line-color": ["case", ["get", "sun"], "#ff7a1a", "#5b6b7d"], "line-opacity": 0.8, "line-width": ["interpolate", ["linear"], ["zoom"], 13, 2, 19, 5] } }, o.before);
    map.addLayer({ id: "sd-car", type: "fill-extrusion", source: "sd-car",
      paint: { "fill-extrusion-color": ["get", "c"], "fill-extrusion-height": ["get", "h"], "fill-extrusion-base": ["get", "b"], "fill-extrusion-vertical-gradient": false } });

    // 車体: 公開用の外形（長さ方向21断面）を細い箱の積み重ねで近似
    const N = BODY.halfW.length - 1, Lc = BODY.L;
    const poly = (pts, cx, cy, hd) => {
      const s = Math.sin(hd * RAD), c = Math.cos(hd * RAD);
      const p = pts.map(([f, r]) => toLL(cx + s * f + c * r, cy + c * f - s * r));
      return { type: "Polygon", coordinates: [[...p, p[0]]] };
    };
    const fAt = u => Lc / 2 - u * Lc;  // 鼻先 u=0 → 前方 +L/2
    function carFeatures(cx, cy, hd) {
      const F = [], add = (c, b, h, pts) => F.push({ type: "Feature", properties: { c, b, h }, geometry: poly(pts, cx, cy, hd) });
      const box = (f0, f1, w0, w1) => [[f0, -w0], [f0, w0], [f1, w1], [f1, -w1]];
      for (let i = 0; i < N; i++) {
        const f0 = fAt(i / N), f1 = fAt((i + 1) / N), A = BODY;
        const zp = (A.zPanel[i] + A.zPanel[i + 1]) / 2, zh = (A.zHull[i] + A.zHull[i + 1]) / 2, zb = (A.zBell[i] + A.zBell[i + 1]) / 2;
        const nose = i / N < 0.06;
        add(nose ? "#e2560a" : "#e8eaee", zb, zh, box(f0, f1, A.hullW[i], A.hullW[i + 1]));             // 胴体（白）
        add(nose ? "#e2560a" : "#e8eaee", zh, zp - 0.05, box(f0, f1, A.halfW[i], A.halfW[i + 1]));      // デッキ側面（白）
        add("#e2560a", zp - 0.05, zp - 0.02, box(f0, f1, A.halfW[i], A.halfW[i + 1]));                  // 上縁（オレンジ）
        add(nose ? "#a63a06" : "#16202c", zp - 0.02, zp, box(f0, f1, A.halfW[i] - 0.015, A.halfW[i + 1] - 0.015));  // 太陽電池
      }
      const cn = BODY.canopy, cf0 = Lc / 2 - cn.x, cf1 = cf0 - cn.len;
      add("#08090b", 0.68, cn.top, [[cf0, -0.05], [cf0, 0.05], [cf0 - 0.35, cn.w], [cf1, cn.w * 0.6], [cf1, -cn.w * 0.6], [cf0 - 0.35, -cn.w]]);
      for (const [lat, lon, r, w] of BODY.wheels)
        add("#101216", 0, 2 * r, [[lon + r, lat - w / 2], [lon + r, lat + w / 2], [lon - r, lat + w / 2], [lon - r, lat - w / 2]]);
      return F;
    }

    // ---- ループ ----
    let raf;
    function frame(t) {
      const dt = Math.min(0.1, (t - S.t) / 1000); S.t = t;
      S.clock += dt * 1000;
      const Lr = S.s / len(S.a, S.b);
      const x = X[S.a] + (X[S.b] - X[S.a]) * Lr, y = Y[S.a] + (Y[S.b] - Y[S.a]) * Lr;
      const hd = brg(S.a, S.b);

      // 勾配（進行方向±15mの標高差、なめらかに）
      S.gradeT -= dt;
      if (S.gradeT <= 0) {
        S.gradeT = 0.25;
        const s = Math.sin(hd * RAD), c = Math.cos(hd * RAD);
        const e0 = groundAt(x - s * 15, y - c * 15), e1 = groundAt(x + s * 15, y + c * 15);
        const ge = groundAt(x, y);
        S.elev = ge === null ? null : ge + (map.transform?.elevation || 0);  // queryTerrainElevationは画面中心の標高との差を返す
        const g = e0 !== null && e1 !== null ? Math.max(-0.15, Math.min(0.15, (e1 - e0) / 30)) : 0;
        S.grade += (g - S.grade) * 0.4;
      }

      // 発電
      S.shadeT -= dt;
      if (S.shadeT <= 0) {
        S.shadeT = 0.2;
        const [lng, lat] = toLL(x, y);
        S.sunPos = sun(new Date(S.clock), lng, lat);
        S.shade = S.sunPos.alt > 0 ? shadedBy(x, y, S.sunPos.alt, S.sunPos.az, 0.72) : null;
      }
      S.lightT -= dt;
      if (S.lightT <= 0 && window.SolarScene) { S.lightT = 5; SolarScene.setSun(map, S.sunPos.alt, S.sunPos.az); }
      const cs = clearSky(S.sunPos.alt), sk = SKY[S.sky];
      const direct = S.shade === "tree" ? 0.2 : S.shade ? 0 : 1;  // 木の葉の隙間から2割程度届く
      const gh = direct * cs.dni * sk[1] * Math.sin(Math.max(0, S.sunPos.alt)) + cs.dhi * sk[2];
      const tCell = S.tamb + gh * (0.92 - V.cellEff) / (20 + 2 * S.v);   // 走行風で冷える
      S.pSolar = gh * V.arrayArea * V.cellEff * V.mpptEff * (1 - V.gamma * (tCell - 25));

      // 走行（YATA 61 のモデル）
      const v = S.v, soc = S.E / V.batteryWh, empty = S.E <= 0;
      const rho = 101325 / (287.05 * (S.tamb + 273.15));
      const th = Math.atan(S.grade);
      const fAero = 0.5 * rho * V.Cd * V.frontal * v * v;
      const fRoll = v > 0.05 ? V.Crr * (1 + 0.003 * v) * V.mass * G * Math.cos(th) : 0;
      const fIron = v > 0.05 ? ironW(v) / Math.max(v, 0.5) : 0;
      const fGrade = V.mass * G * Math.sin(th);
      let I = 0;
      if (!empty) {
        if (S.keys.up) I = V.motorMaxA;
        else if (S.cruise) {
          const e = S.cruise - v;
          S.cInt = Math.max(0, Math.min(V.motorMaxA, S.cInt + e * 4 * dt));
          I = Math.max(0, Math.min(V.motorMaxA, e * 25 + S.cInt));
        }
      }
      const mo = motor(I, v, soc);
      let fDrive = mo.F, pDrive = mo.P;
      if (v >= VMAX - 0.01 && fDrive > fAero + fRoll + fIron + fGrade) {   // 上限速度では釣り合う分だけ
        const k = Math.max(0, fAero + fRoll + fIron + fGrade) / fDrive; fDrive *= k; pDrive *= k;
      }
      const rg = S.keys.down ? regen(1, v) : { F: 0, P: 0 };
      const fFric = S.keys.down && v > 0.05 ? (v < 3 ? V.brakeMu * G * V.mass * 0.5 : 0.15 * G * V.mass) : 0;  // 回生で足りない分の機械ブレーキ
      const a = (fDrive - fAero - fRoll - fIron - fGrade - rg.F - fFric) / (V.mass + V.mRot);
      S.v = Math.max(0, Math.min(VMAX, v + a * dt));
      if (S.v === 0 && fGrade < 0 && !S.keys.down) S.v = Math.min(VMAX, -fGrade / V.mass * dt);  // 下り坂で動き出す
      S.pMotor = pDrive + V.auxW - rg.P;
      S.E = Math.max(0, Math.min(V.batteryWh, S.E + (S.pSolar - S.pMotor) * dt / 3600));
      S.whSolar += S.pSolar * dt / 3600; S.whMotor += (pDrive + V.auxW) * dt / 3600; S.whRegen += rg.P * dt / 3600;

      // 移動
      const step = S.v * dt;
      S.s += step; S.dist += step; S.climb += Math.max(0, step * S.grade);
      let guard = 0;
      while (S.s >= len(S.a, S.b) && guard++ < 50) { S.s -= len(S.a, S.b); nextEdge(); }
      if (S.v > 0.5) { S.tAll += dt; if (!S.shade && S.sunPos.alt > 0) S.tSun += dt; }

      const L2 = S.s / len(S.a, S.b);
      const cx = X[S.a] + (X[S.b] - X[S.a]) * L2, cy = Y[S.a] + (Y[S.b] - Y[S.a]) * L2;
      const hd2 = brg(S.a, S.b);
      map.getSource("sd-car").setData({ type: "FeatureCollection", features: carFeatures(cx, cy, hd2) });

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

      // カメラ（車の後ろから）
      const db = ((hd2 - S.camB) % 360 + 540) % 360 - 180;
      S.camB += db * Math.min(1, dt * 2.5);
      const H = map.getContainer().clientHeight;
      map.jumpTo(S.follow
        ? { center: here, bearing: S.camB, pitch: 68, zoom: 20.6, padding: { top: H * 0.4, bottom: 0, left: 0, right: 0 } }
        : { center: here, bearing: S.camB, pitch: 55, zoom: 16.8, padding: { top: 0, bottom: 0, left: 0, right: 0 } });

      // 表示
      S.histT -= dt;
      if (S.histT <= 0) { S.histT = 1; S.hist.push([S.pSolar, Math.max(0, S.pMotor)]); if (S.hist.length > 120) S.hist.shift(); spark(); }
      hudUpdate();
      raf = requestAnimationFrame(frame);
    }

    const W = w => Math.abs(w) >= 1000 ? (w / 1000).toFixed(2) + " kW" : Math.round(w) + " W";
    const WH = w => Math.abs(w) >= 1000 ? (w / 1000).toFixed(2) + " kWh" : Math.round(w) + " Wh";
    const DIRS = ["北", "北東", "東", "南東", "南", "南西", "西", "北西"];
    function hudUpdate() {
      const soc = S.E / V.batteryWh;
      $("sd-v").textContent = Math.round(S.v * 3.6);
      $("sd-soc").textContent = `${(soc * 100).toFixed(1)}%（${WH(S.E)}・${VOC(soc).toFixed(1)}V）`;
      $("sd-bar").style.width = (soc * 100).toFixed(1) + "%";
      $("sd-ps").textContent = W(S.pSolar);
      $("sd-pm").textContent = W(S.pMotor);
      $("sd-alt").textContent = (S.sunPos.alt / RAD).toFixed(1) + "°";
      $("sd-az").textContent = DIRS[Math.round(S.sunPos.az / RAD / 45) % 8];
      $("sd-gr").textContent = (S.grade * 100).toFixed(1) + "%";
      $("sd-el").textContent = S.elev == null ? "—" : S.elev.toFixed(0) + " m";
      $("sd-dist").textContent = (S.dist / 1000).toFixed(2) + " km";
      $("sd-sunr").textContent = S.tAll > 1 ? Math.round(100 * S.tSun / S.tAll) + "%" : "—";
      $("sd-ws").textContent = WH(S.whSolar);
      $("sd-wm").textContent = WH(S.whMotor - S.whRegen);
      const net = S.pSolar - S.pMotor;
      const state = S.sunPos.alt <= 0 ? "夜間（発電なし）" : S.shade === "bldg" ? "建物の影" : S.shade === "tree" ? "木の影" : S.shade === "terrain" ? "山の影" : "日なた";
      const jt = jst(S.clock), tm = `${pad2(jt.getUTCHours())}:${pad2(jt.getUTCMinutes())}`;
      const turn = S.intent < 0 ? " ／ 次の分岐: 左" : S.intent > 0 ? " ／ 次の分岐: 右" : "";
      const cr = S.cruise ? ` ／ クルーズ ${Math.round(S.cruise * 3.6)}km/h` : "";
      $("sd-shade").textContent = `${tm} ${state} ／ 収支 ${net >= 0 ? "+" : ""}${W(net)}${S.E <= 0 ? " ／ 電池切れ" : ""}${cr}${turn}`;
    }
    function spark() {
      const cv = $("sd-spark"), w = cv.clientWidth, h = cv.clientHeight, dpr = devicePixelRatio || 1;
      if (!w) return;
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
      map.easeTo({ pitch: 55, zoom: 15, padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 600 });
      o.onStop?.();
    }
    $("sd-exit").addEventListener("click", stop);
    raf = requestAnimationFrame(t => { S.t = t; frame(t); });
    return { stop, state: S };
  }

  window.SolarDrive = { start, sun, clearSky, motor, regen, V };
})();
