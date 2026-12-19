# 大熊町 3Dマップ

福島県大熊町の建物を立体表示するWebビューア。大熊町にはPLATEAUデータが無いため、Overture Maps（OSM建物ほか）を使用。

- `scripts/fetch_overture.py` : Overture Maps（S3）から町境・森林/水域・道路・建物を抽出し `web/data/*.geojson` に出力
- `web/index.html` : MapLibre GLによる3D表示（背景タイルなし）

```
pip install pyarrow shapely
python3 scripts/fetch_overture.py
cd web && python3 -m http.server   # http://localhost:8000
```

注意: 建物の高さ情報はほぼ無い（既定6m、画面で変更可）。町境はOverture町域（領海込み）を陸地ポリゴンで切り取ったもの。

データ: © OpenStreetMap contributors (ODbL), Overture Maps Foundation, Microsoft ML Buildings ほか
