# Œil v2 — contrat entre les trois modules

Application web mobile (PWA) : caméra en direct -> reconnaissance d'objets 100 % locale -> annonce vocale en français.
Version actuelle fonctionnelle (référence, à lire) : /home/claude/vision/index.html (+ sw.js, manifest.webmanifest).
Hébergement final : Vercel, en-têtes COOP same-origin + COEP require-corp (donc toute ressource externe doit être servie avec CORS ou CORP ; Google Fonts, jsDelivr, unpkg, cdnjs, raw.githubusercontent.com sont OK).
Aucune autre ressource externe. Aucun appel réseau vers une IA en ligne. Tout le texte visible et parlé en français impeccable.

Dossier de travail commun : /home/claude/vision/v2/  — chaque agent n'écrit QUE ses fichiers.
- recog.js  -> agent Reconnaissance (global window.OeilRecog)
- voice.js  -> agent Voix          (global window.OeilVoice)
- index.html (+ éventuellement ui.css / ui.js) -> agent Interface
Scripts classiques (pas de modules ES), chargés par index.html dans l'ordre : recog.js, voice.js, puis le code UI.

## window.OeilRecog
- `await OeilRecog.init({ onProgress(pct, label) })` -> `{ backend: "CPU×4" | ..., classes: 4585 }`
  Charge ONNX Runtime (repli jsDelivr -> unpkg -> cdnjs), les libellés et le modèle
  (https://raw.githubusercontent.com/grinside/ooooo/main/oeil-models/yoloe-pf.onnx + labels.json), avec cache Cache API "oeil-models".
- `await OeilRecog.detect(source)` où source = HTMLVideoElement (ou canvas/ImageBitmap). Retourne :
  ```
  { ms: 840,                         // durée d'inférence
    objects: [ {                     // objets suivis, stabilisés (après tracking)
      track: 12,                     // identifiant stable dans le temps
      en: "bicycle",
      fr: { s: "vélo", p: "vélos", g: "m" },   // singulier, pluriel, genre ("m"|"f")
      score: 0.71,                   // confiance lissée 0..1
      bbox: [x, y, w, h],            // en pixels de la source (videoWidth/videoHeight)
      zone: "gauche" | "centre" | "droite",
      near: true,                    // proche (grande surface / bas de l'image)
      priority: 0..3,                // 3 = personne/véhicule/animal/obstacle, 0 = décor
      isNew: true,                   // apparu (confirmé) à cette image
      age: 7                         // nombre d'images depuis confirmation
    } ],
    gone: [ {track, fr} ]            // objets confirmés qui viennent de disparaître
  }
  ```
- `OeilRecog.scene()` -> résumé stable courant : `{ key: "…", items: [ { fr, count, zones: ["gauche",…], near: bool, priority } ] }` trié par priorité puis nombre.
- `OeilRecog.reset()` (changement de caméra), `OeilRecog.backend` (chaîne).

## window.OeilVoice
- `OeilVoice.unlock()` — à appeler de façon SYNCHRONE dans le geste utilisateur (déverrouille synthèse vocale + Web Audio sur iOS/Android).
- `OeilVoice.update(result, scene)` — appelée après chaque `detect()` ; décide seule quoi dire (nouveautés, priorité, anti-répétition).
- `OeilVoice.describe(scene)` — description complète immédiate (bouton « Décrire »).
- `OeilVoice.say(text, { priority: 0..3, interrupt: bool })`.
- `OeilVoice.settings` objet { mode: "auto"|"nouveautes"|"silence", rate: 0.8..1.6, voiceURI, spatial: bool, earcons: bool, haptics: bool }, `OeilVoice.setSettings(partial)` (persisté en localStorage, try/catch), `OeilVoice.voices()` -> liste des voix françaises disponibles.
- `OeilVoice.onSpeak = (text) => {}` — rappel pour que l'interface affiche ce qui est dit (sous-titre).
- `OeilVoice.speaking` (bool).

## Interface (index.html)
Possède la caméra, la boucle (detect -> draw -> voice.update), le dessin des cadres, les réglages, l'écran de démarrage, l'installation PWA, l'accessibilité.
Doit continuer de s'enregistrer au service worker "/sw.js" et au manifeste "/manifest.webmanifest" (l'agent n'a pas à les modifier ; il peut proposer des changements dans un fichier NOTES-ui.md).

## Test local commun
- Serveur avec COOP/COEP déjà lancé : http://localhost:8765/ sert /home/claude/vision (donc la v2 est à http://localhost:8765/v2/). S'il ne tourne pas : `python3 /tmp/srv.py &`.
- Navigateur de test : Playwright Python + Chromium installés. Fausse caméra : `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream --use-file-for-fake-video-capture=/home/claude/test/city.y4m` (photo de rue). Exemples de scripts : /home/claude/test/tspeak.py (journalise speechSynthesis.speak), /home/claude/test/tgpu.py.
- Le modèle et les libellés sont aussi en local : /home/claude/space/public/yoloe-pf.onnx et labels.json (format labels.json : {en:[…4585], fr:[[s,p,g],…], obj:[1|0,…]}).
- Le calcul tourne à ~1 image/s sur 2 cœurs ici : prévoir des tests patients.
