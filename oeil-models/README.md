# Œil – modèle de reconnaissance

- `yoloe-pf.onnx` : YOLOE-11s sans liste imposée (4 585 types d'objets), export ONNX avec NMS intégrée, poids stockés en fp16 (calcul en fp32).
- `labels.json` : noms anglais d'origine, traduction française (singulier, pluriel, genre) et marqueur objet concret / concept abstrait.
- `build.py` : script qui produit ces deux fichiers.

Utilisé par l'application web Œil (reconnaissance d'objets par la caméra avec annonce vocale, 100 % locale).
Modèle sous licence AGPL-3.0 (Ultralytics).
