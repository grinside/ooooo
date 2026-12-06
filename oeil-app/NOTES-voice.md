# Œil v2 — module Voix (voice.js) : compte rendu

## API (conforme à CONTRACT.md)
`unlock()`, `update(result, scene)`, `describe(scene)`, `say(text, {priority, interrupt})`, `settings`, `setSettings(partial)`,
`voices()`, `onSpeak`, `speaking`. Ajouts sans conflit avec le contrat :
- `update`, `describe` et `say` renvoient le texte mis en file d'attente (ou `null`).
- `stop()` coupe la parole et vide la file.
- `onVoicesChanged(list)` et l'événement `window` « oeilvoiceschanged » quand les voix arrivent (getVoices() est vide au départ).
- `voices()` → `[{voiceURI, name, lang, local, default, recommended, score, label}]`, triées de la meilleure à la moins bonne, uniquement des voix françaises.
- `_lang`, `_state`, `_setClock` et `_resetVariants` servent aux tests uniquement.
- Réglages enregistrés dans localStorage sous `oeil.voice.v2` (dans un try/catch). Valeurs par défaut : `auto`, débit 1,1, spatial, earcons et vibrations activés.

## Choix
- **Langue** : articles un/une/des, le/la/l'/les. L'élision tient compte du h muet et du h aspiré (« l'homme », « le hibou », « l'haltère », « le haut-parleur »). Les nombres sont écrits en lettres en orthographe traditionnelle, avec le féminin (« vingt et une personnes », « quatre-vingts », « deux cents »). Les mots qui n'existent qu'au pluriel sont gérés (« des lunettes de soleil »). Les participes s'accordent (« Les deux personnes sont parties »).
- **Regroupement** : en ligne quand c'est court (« Une personne devant vous et une chaise à gauche. »). Ce qui compte (personnes, véhicules, animaux) passe en premier. Quand une zone contient plusieurs objets, on passe à une phrase par zone (« À gauche, une personne et un vélo. Devant vous, deux voitures. »). Au plus 4 éléments par phrase et 6 par résumé, puis « Et trois autres objets. ». Fusions : « de chaque côté », « un peu partout ». On dit « une autre personne » quand une personne est déjà là.
- **Mode auto** : on annonce quand la scène change vraiment. Le calcul pondère les objets de priorité ≥ 2, ignore le décor et les simples changements de zone, et attend ≥ 2 images stables et ≥ 0,6 s. Petit changement : phrase courte (« Nouveau : un chien à droite. », « Le chien est parti. »). Grand changement : nouveau résumé. Si plus rien n'est reconnu : « Je ne reconnais plus rien. » (dit une seule fois).
- **Mode nouveautés** : seulement les apparitions et disparitions de priorité ≥ 2. Une disparition n'est annoncée que si l'objet avait été annoncé. Un objet fixe « n'est plus en vue », un être ou un véhicule « est parti ». Un changement d'identifiant (même nom disparu puis réapparu dans la même zone) est ignoré.
- **Mode silence** : aucune parole automatique. Mode discret : des earcons spatialisés pour les apparitions importantes, une alerte sonore et une vibration pour un objet de priorité 3 proche. `say()` et `describe()` parlent toujours.
- **Alerte** : quand un objet de priorité 3 devient proche, on interrompt (cancel(), puis 90 ms d'attente avant speak()) avec « Attention, vélo proche à gauche. ». Une seule alerte par piste tant qu'elle reste proche, avec 8 s de délai par piste. L'objet signalé n'est pas répété dans le résumé suivant.
- **Anti-répétition et file** : chaque piste n'est annoncée qu'une fois. Il faut au moins 2,8 s entre deux débuts d'annonce automatique et 0,7 s après la fin d'une phrase. La file est classée par priorité. Un nouveau résumé remplace l'ancien, et les annonces automatiques de plus de 5 s sont jetées.
- **Earcons (Web Audio)** : nouveau = deux notes montantes, parti = deux notes descendantes, alerte = trois bips, résumé = une note douce. Panoramique stéréo −0,85 / 0 / +0,85 selon la zone (si `spatial`). Le son est joué juste avant la phrase.
- **Vibrations** : gauche = une impulsion courte, devant = une impulsion longue, droite = deux impulsions courtes.
- **Voix** : on prend la meilleure voix française dans cet ordre : Premium, puis Enhanced, Neural ou Natural, puis Google, puis les noms connus (Amélie, Thomas, Audrey, Denise…), puis les voix locales, puis fr-FR. Les voix Compact et eSpeak et les voix fantaisie sont pénalisées. Les voix non françaises sont exclues.
- **Pièges des navigateurs** :
  - voiceschanged, plus une interrogation répétée pour Safari ;
  - texte découpé en morceaux de 150 caractères maximum (Chrome Android) ;
  - pause/resume toutes les 10 s pour les morceaux longs sur ordinateur ;
  - référence gardée sur l'énoncé, sinon Chrome perd onend ;
  - chien de garde si onend ne vient jamais ;
  - délai après cancel() ;
  - unlock() synchrone : énoncé silencieux et tampon Web Audio muet ;
  - onglet caché ou pagehide : tout s'arrête et la file est vidée ;
  - moteur absent ou en erreur : le rythme des sous-titres est conservé.

## Tests
- `node tests-voice/lang.test.js` : 111 cas (nombres, genres, pluriels, élision, zones, résumés, nouveautés, disparitions, alertes, description, découpage, choix de voix). Tous passent.
- `python3 tests-voice/run_browser.py fake` et `python3 tests-voice/run_browser.py` (avec la vraie speechSynthesis espionnée) : scénario apparition → stabilité → nouveauté → disparition → phrase longue interrompue par un vélo proche → mode nouveautés → mode silence → description. 12/12 dans les deux cas.
- `python3 tests-voice/run_edge.py` : entrées invalides sans exception, débit borné, persistance, liste des voix, découpage, say en silence, onglet caché. 8/8.
- `python3 tests-voice/run_integration.py` : la vraie v2 (recog.js, ui.js, fausse caméra), avec la première version du regroupement. Le résultat a conduit au regroupement « Un peu partout, … » ; la version finale n'a pas été repassée dans ce test.
- Page manuelle : http://localhost:8765/v2/tests-voice/ (`?fake=1` pour la synthèse simulée).

## Limites
- Chromium sans interface n'a pas de moteur vocal (synthesis-failed). Le rendu sonore réel, iOS et Chrome Android n'ont pas été testés sur appareil.
- Les genres et pluriels viennent des libellés : une erreur dans labels.json passe dans la phrase. Le h aspiré et les mots qui n'existent qu'au pluriel passent par des heuristiques.
- On ne peut pas spatialiser la voix elle-même (Web Speech) : seuls les earcons sont panoramiqués.
- Une scène qui oscille (comptes instables) peut produire quelques nouveautés et disparitions. C'est atténué par le délai minimal entre annonces et par le suivi côté recog.
