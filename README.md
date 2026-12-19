# PLATEAU / OSM 3Dマップ

| 地域 | ビューア | 建物データ |
|---|---|---|
| 福島県大熊町 | `web/index.html` | Overture Maps（OSM建物ほか）。PLATEAU未整備のため。高さはほぼ無し |
| 和歌山市 | `web/wakayama/index.html` | PLATEAU 建築物モデル 2023年度（LOD1、実測高さ・用途・浸水想定） |

## ソーラーカー走行モード（`web/drive.js`、両ビューア共通）

- 車両: 和歌山大学ソーラーカー YATA 61 の公開値（[kentarokiyono/energy-management](https://github.com/kentarokiyono/energy-management) の `js/data.js`・`js/physics.js`・`js/data/vehicle-public.js`）
  - 270kg、Cd 0.12×1.00m²、Crr 0.004(1+0.003v)、パネル4m²×24%×MPPT 98%、電池3027Wh（OCV曲線 75〜107.5V）
  - インホイールDCブラシレスモーターの等価回路（kt 4.3、巻線0.12Ω、鉄損、コントローラ損失）、回生（強度0.5、効率0.92）、補機35W
  - 車体形状は公開用の外形（長さ方向21断面）を箱の積み重ねで近似
- 道路網（Overture）をグラフ化し、車が道路に沿って走る。↑加速 ↓回生ブレーキ ←→次の分岐で曲がる C クルーズ
- 太陽位置（日付・時刻JST・緯度経度）＋晴天日射モデル（Meinel）×天気係数、セル温度補正で発電量を計算
- 影: 車から太陽方向へ光線を伸ばし、建物の高さ（＋地形の標高）・木・山と照合（影の中は散乱光のみ、木陰は直達光2割）
- 勾配: 国土地理院の標高から進行方向±15mで計算
- 前提: 一方通行・信号なし、上限60km/h

## 写実表示（`web/scene.js`）

- 国土地理院 シームレス空中写真（z18まで）と標高タイル（z14、Terrarium形式に変換）を `scripts/fetch_gsi.py` でパック化し同梱
  - z8-16は全域、z17は建物のあるタイル、z18は建物密集タイルと車道が通るタイル。無いズームは上位タイルを拡大
  - 8×8タイルを1枚の画像（WebP/PNG）にまとめ、表示範囲の分だけ読み込む。z17以上は軽くシャープをかける
- 地形・空・太陽の向きに合わせた照明、建物は外壁色の目安で着色
- 道路: 路面と区画線（外側線・中央線）をベクターで描く。和歌山はPLATEAU道路モデル（LOD1）の道路面、大熊は道路種別ごとの幅の目安。交差点の中は線を切る
- 樹木: 画面中心の周囲280mで航空写真から木を検出（緑の強さ・きめ・明るさ、道路と建物の上は除外）し、樹冠を立体で置く。林は高め、単木は低め。高さは推定で実測ではない

## 再生成

```
pip install pyarrow shapely lxml pillow numpy

# 大熊町（背景＋Overture建物）
python3 scripts/fetch_overture.py 大熊町 okuma web/data --bbox 140.8,37.3,141.1,37.5 --buildings

# 和歌山市: PLATEAU CityGMLを取得・変換（約940MB）
curl -o city.zip https://assets.cms.plateau.reearth.io/assets/33/e43850-ce18-4bcb-9a8b-88bf2eb8f2a3/30201_wakayama-shi_city_2023_citygml_2_op.zip
unzip -q city.zip 'udx/bldg/*' 'udx/tran/*' 'codelists/*' -d x
python3 scripts/plateau_bldg.py x/udx/bldg x/codelists web/wakayama/data 4
python3 scripts/plateau_tran.py x/udx/tran web/wakayama/data/tran.json
python3 scripts/fetch_overture.py 和歌山市 wakayama web/wakayama/data --bbox 134.95,34.1,135.35,34.35

# 航空写真・標高（国土地理院、約17,000タイル。配信元への負荷を抑えるため4並列・待ち時間あり）
python3 scripts/fetch_gsi.py web/tiles --bbox 140.8537,37.3727,141.0428,37.4340 --bldg web/data/okuma_buildings.geojson --roads web/data/okuma_roads.geojson --z18min 5
python3 scripts/fetch_gsi.py web/wakayama/tiles --bbox 135.0013,34.1509,135.3134,34.3117 --bldg web/wakayama/data/bldg_*.json --roads web/wakayama/data/wakayama_roads.geojson --z18min 20

cd web && python3 -m http.server   # http://localhost:8000/ , /wakayama/
```

- 町境はOverture（領海込み）を陸地ポリゴンで切り取ったもの
- 背景地図タイルは使わない（町境・陸地・土地被覆・道路のみ）

データ: 国土交通省 Project PLATEAU (CC BY 4.0), 国土地理院（シームレス空中写真・標高タイルを加工）, © OpenStreetMap contributors (ODbL), Overture Maps Foundation, Microsoft ML Buildings ほか
