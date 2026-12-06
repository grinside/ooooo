# Œil v2 — notes du module Reconnaissance (`recog.js`)

## API (conforme à CONTRACT.md) + ajouts non cassants
- `init({ onProgress(pct, label), worker?: bool, tiling?: bool, modelBase?: string })` -> `{ backend: "CPU×N", classes: 4585 }`.
  En cas d'échec, la promesse est rejetée avec un message en français ; un nouvel appel à `init` relance tout (bouton « Réessayer »).
- `detect(source)` -> `{ ms, objects, gone }` exactement comme le contrat. Rejette (message français) seulement si rien n'est prêt ou si l'analyse échoue aussi sur le fil principal. Appels concurrents : sérialisés.
- `scene()` -> `{ key, items, context }`. **Ajout** : `context` = lieux reconnus (ex. `[{en:"crossroad", fr:{s:"carrefour",…}, score:0.36}]`), jamais mélangés aux objets.
- `reset()`, `backend`.
- Ajouts : `OeilRecog.mirror` (mettre `true` pour la caméra frontale affichée en miroir : inverse gauche/droite), `setOptions({ tiling, mirror })`, `stats` (`lastMs`, `avgMs`, `inferMs`, `prepMs`, `postMs`, `pass`), `inWorker`, `workerError`.
- Changement de taille de la source (autre caméra, rotation) : remise à zéro automatique du suivi.

## Ce qui améliore la reconnaissance
1. **Mosaïque (tuiles)** : une image 16:9 collée dans 640×640 perd la moitié de l'entrée et divise la résolution par 2. On alterne : image entière → tuile carrée gauche → image entière → tuile carrée droite (haut/bas en portrait, 4 quarts pour une image carrée). Chaque appel `detect` ne fait toujours **qu'une** inférence. Les tuiles voient les petits objets lointains (feux, panneaux, voitures au fond, piétons) ; les boîtes coupées par un bord interne de tuile sont écartées, l'image entière couvre les gros objets proches. Les absences ne sont comptées que dans les passes qui « voient » réellement l'objet.
2. **Familles de synonymes** (≈ 50 familles : personne, voiture, vélo, moto, bus, camion, panneau, feu tricolore, escalier, porte, poteau, cône, chien…) + règle de tête de groupe nominal (« police car » → voiture, « golden retriever » → chien). Libellé affiché = nom générique sûr ; spécifique seulement s'il domine (enfant, bébé, taxi, panneau stop).
3. **Fusion** : NMS inter-classes (même famille IoU ≥ 0,45 ou inclusion ≥ 0,8 ; familles différentes IoU ≥ 0,72, sauf deux familles prioritaires différentes, ex. personne/vélo). Parties d'objets absorbées (roue de vélo dans un vélo, flèche dans un panneau).
4. **Suivi** : appariement glouton par IoU sur boîte prédite (filtre alpha-bêta, vitesse bornée), repli sur la distance des centres (1 image/s), confirmation après 2 apparitions (1 si score ≥ 0,72), disparition après 3 absences « visibles », vote de classe pondéré et amorti avec hystérésis (×1,25), fusion des pistes doublons, EMA des scores.
5. **Seuils** : 0,30 pour les familles fréquentes, 0,42 pour les autres libellés (rares), 0,45 pour le décor ; hystérésis (une piste existante se nourrit dès 0,72 × seuil) ; seuil adaptatif par libellé (+0,03 à chaque fausse alerte, plafonné à +0,15, redescend avec le temps). Concepts abstraits (`obj=0`), événements/fictions (« tournament », « ultraman »…), boîtes minuscules filtrés. Grandes boîtes de lieu → `scene().context`.
6. **Priorité** : 3 personnes/véhicules/animaux/obstacles (escalier, porte, poteau, barrière, cône, trou, bordure), 2 repères (feu, panneau, passage piéton, banc, chaise, poubelle…), 1 objets, 0 décor. `zone` par tiers horizontaux, `near` = surface > 15 % ou bas de l'image, ou personne > 60 % de la hauteur.

## Performance
- Inférence dans un **Web Worker** créé depuis un Blob ; ORT `ort.wasm.min.js` récupéré par `fetch` CORS (donc mis en cache par le service worker → hors ligne) puis `importScripts`. Pré-traitement dans le worker (`createImageBitmap` + `OffscreenCanvas`), sinon sur le fil principal avec tampons alternés transférés. Repli automatique sur le fil principal si le worker échoue (à l'init ou en cours de route).
- Tampons réutilisés, table de conversion 1/255, passe à blanc pendant l'init.

## Mesures (Chromium headless, 2 cœurs, fausse caméra city.y4m 1280×720)
- Init (modèle en cache local) : ≈ 5,2 s. Inférence : 1,4 à 2,5 s par image (prétraitement 6–15 ms, post-traitement ≤ 11 ms).
- Fluidité : avec le worker, l'interface continue de s'afficher (plus grand écart entre deux images d'affichage : 20–85 ms) ; sur le fil principal, aucune image d'affichage pendant toute l'inférence (≈ 1,5 s figée).
- Scène stable après 4–6 images : 6 personnes, 5 voitures, 3 vélos, 3 à 6 panneaux, 1 feu tricolore, 1 sac ; **aucun doublon** (vélo+cycle, voiture de famille+voiture de police) ; identifiants et libellés identiques sur les 4+ dernières images ; contexte « carrefour », « route ».
- v1 sur la même image : « tournoi, voiture de famille, voiture de sport, 2 sauveteurs, 2 vélos, cycle, motard de montagne, boîte aux lettres, sac de messager, 1 personne » (voir `tests-recog/reference.compare.js`).

## Tests
- `node tests-recog/tracker.test.js` : 23 cas synthétiques (fusion, suivi, croisement, mouvement rapide, absences, tuiles, hystérésis, contexte, planification).
- `node tests-recog/pipeline.test.js [notile]` : rejoue les sorties réelles du modèle (`city_raw.json`, produites par `dump.py`) dans toute la chaîne.
- `python3 tests-recog/run.py "n=12"` (options `worker=0`, `tiling=0`, `base=…`) : test Playwright de bout en bout sur `http://localhost:8765/v2/tests-recog/` (modèle local via le lien symbolique `tests-recog/model`).

## Limites
- La scène de test est une photo fixe : le suivi en mouvement n'est validé que sur des cas synthétiques.
- Le modèle ne sort rien sous 0,25 et confond parfois feu tricolore et « warning sign » (compté comme panneau).
- Avec la mosaïque, un petit objet vu seulement en tuile est rafraîchi une image sur quatre (disparition annoncée jusqu'à ~9 images plus tard). `setOptions({tiling:false})` revient au comportement image entière.
- Les familles couvrent les catégories fréquentes en extérieur et intérieur ; les autres libellés restent en famille singleton (traduction de labels.json, parfois approximative).
- Pour l'agent Interface : dessiner `bbox` en pixels de la vidéo ; mettre `OeilRecog.mirror = true` en caméra frontale.
- Pour l'agent Interface : le service worker met en cache `ort.wasm.min.js` + `ort-wasm-simd-threaded.{mjs,wasm}` (et non plus la variante webgpu/jsep).
