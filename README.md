# PLATEAU / OSM 3Dマップ

| 地域 | ビューア | 建物データ |
|---|---|---|
| 福島県大熊町 | `web/index.html` | Overture Maps（OSM建物ほか）。PLATEAU未整備のため。高さはほぼ無し |
| 和歌山市 | `web/wakayama/index.html` | PLATEAU 建築物モデル 2023年度（LOD1、実測高さ・用途・浸水想定） |

## 再生成

```
pip install pyarrow shapely lxml

# 大熊町（背景＋Overture建物）
python3 scripts/fetch_overture.py 大熊町 okuma web/data --bbox 140.8,37.3,141.1,37.5 --buildings

# 和歌山市: PLATEAU CityGMLを取得・変換（約940MB）
curl -o city.zip https://assets.cms.plateau.reearth.io/assets/33/e43850-ce18-4bcb-9a8b-88bf2eb8f2a3/30201_wakayama-shi_city_2023_citygml_2_op.zip
unzip -q city.zip 'udx/bldg/*' 'codelists/*' -d x
python3 scripts/plateau_bldg.py x/udx/bldg x/codelists web/wakayama/data 4
python3 scripts/fetch_overture.py 和歌山市 wakayama web/wakayama/data --bbox 134.95,34.1,135.35,34.35

cd web && python3 -m http.server   # http://localhost:8000/ , /wakayama/
```

- 町境はOverture（領海込み）を陸地ポリゴンで切り取ったもの
- 背景地図タイルは使わない（町境・陸地・土地被覆・道路のみ）

データ: 国土交通省 Project PLATEAU (CC BY 4.0), © OpenStreetMap contributors (ODbL), Overture Maps Foundation, Microsoft ML Buildings ほか
