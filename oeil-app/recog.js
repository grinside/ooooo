/* Œil v2 — module Reconnaissance (window.OeilRecog)
 * YOLOE-11s « sans liste » (4 585 classes), ONNX Runtime Web (wasm), dans un Web Worker si possible.
 * Améliorations par rapport à la v1 :
 *  - mosaïque : alternance image entière / tuiles carrées à pleine résolution (petits objets lointains)
 *  - familles de synonymes (vélo/cycle, personne/homme/piéton…), fusion inter-classes des boîtes
 *  - suivi d'objets (IoU + appariement glouton, prédiction de mouvement), vote de classe, lissage EMA
 *  - seuils par famille + seuil adaptatif par libellé (fausses alertes), libellés « contexte » (rue, pièce…)
 *  - priorité 0..3, zone gauche/centre/droite, proximité
 * Script classique (pas de module ES). Fonctions pures exposées dans OeilRecog._pure pour les tests.
 */
(function (root) {
"use strict";

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------
const S = 640;                       // côté d'entrée du modèle
const GRAY = 0x72 / 255;             // fond gris du letterbox
const DEFAULT_BASE = "https://raw.githubusercontent.com/grinside/ooooo/main/oeil-models/";
const ORT_VER = "1.22.0";
const ORT_CDNS = [
  "https://cdn.jsdelivr.net/npm/onnxruntime-web@" + ORT_VER + "/dist/",
  "https://unpkg.com/onnxruntime-web@" + ORT_VER + "/dist/",
  "https://cdnjs.cloudflare.com/ajax/libs/onnxruntime-web/" + ORT_VER + "/"
];
const MODEL_SIZE_HINT = 23205112;

const CFG = {
  rawMin: 0.25,          // score minimal lu dans la sortie (le modèle ne sort rien en dessous)
  thFamily: 0.30,        // seuil de création de piste pour les familles connues (fréquentes)
  thOther: 0.42,         // seuil pour les autres libellés (classes rares : plus exigeant)
  thDecor: 0.45,         // seuil pour le décor
  keepRatio: 0.72,       // hystérésis : une piste existante se nourrit de détections >= th*keepRatio
  faStep: 0.03, faMax: 0.15,   // seuil adaptatif : +0,03 par fausse alerte, plafonné à +0,15
  minSideFrac: 0.018,    // boîte minuscule : plus petit côté < 1,8 % du petit côté de l'image
  minAreaFrac: 0.0006,
  contextAreaFrac: 0.55, // libellé non prioritaire couvrant > 55 % de l'image => contexte
  mergeSameIoU: 0.45, mergeSameContain: 0.8, mergeOtherIoU: 0.72,
  confirmHits: 2, fastConfirmScore: 0.72,
  maxMissConfirmed: 3, maxMissTentative: 1,
  hardMissFrames: 4,     // sans mosaïque ; avec mosaïque = période * 2 + 1
  boxAlpha: 0.55, scoreAlpha: 0.4, voteDecay: 0.85, switchRatio: 1.25,
  trackMergeIoU: 0.6
};

// ---------------------------------------------------------------------------------------------
// Familles de synonymes : [clé, [sing, plur, genre], priorité, seuil|0, "membres|…", "spécifiques|…"]
// Priorité : 3 = personne / véhicule / animal / obstacle, 2 = repère utile, 1 = objet, 0 = décor
// ---------------------------------------------------------------------------------------------
const FAMILIES = [
  ["person", ["personne", "personnes", "f"], 3, 0.30,
    "person|people|man|woman|boy|girl|child|kid|toddler|baby|teenager|pedestrian|lady|gentleman|guy|senior|adult|" +
    "biker|mountain biker|cyclist|bicyclist|motorcyclist|motorcycle racer|rider|skateboarder|skater|runner|jogger|hiker|" +
    "tourist|commuter|shopper|passenger|worker|construction worker|police officer|policeman|officer|soldier|rescuer|" +
    "engineer|fireman|firefighter|student|college student|customer|client|spectator|participant|player|driver|bus driver|" +
    "truck driver|businessman|business woman|squad|father|mother|daughter|son|grandfather|grandmother|grandparent|" +
    "neighbor|volunteer|street vendor|vendor|protester|waiter|doctor|nurse|teacher|athlete|competitor|climber|" +
    "rock climber|skier|snowboarder|surfer|swimmer|dancer|singer|musician|actor|technician|electrician|plumber|farmer|" +
    "gardener|photographer|journalist|referee|cowboy|sailor|fisherman|carpenter|welder|builder|miner|equestrian|golfer|" +
    "tennis player|football player|basketball player|baseball player|rugby player|volleyball player|hockey player|" +
    "street artist|explorer|mountaineer|paratrooper|delivery man|courier|postman|patient|leader|manager|partner|" +
    "fashion girl|flower girl|model|bodybuilder|wrestler|boxer|martial artist|figure skater|entertainer|magician|" +
    "commander|soldier|security guard|guard|cleaner|chef|cook|baker|butcher|barber|tailor|painter|artist|preacher|" +
    "professor|scientist|researcher|lawyer|politician|president|minister|director|designer|writer|author|" +
    "flight attendant|bartender|teen|elderly|old man|old woman|young man|young woman|human|crowd member",
    "child|kid|toddler|baby"],
  ["car", ["voiture", "voitures", "f"], 3, 0.30,
    "car|sedan|suv|coupe|convertible|family car|sports car|police car|race car|muscle car|jeep|minivan|taxi|wagon|" +
    "vehicle|motor vehicle|land vehicle|emergency vehicle|automobile make|automobile|hatchback|limousine|cab|" +
    "station wagon|compact car|electric car|classic car|vintage car|antique car", "taxi"],
  ["van", ["camionnette", "camionnettes", "f"], 3, 0.32, "van|police van|delivery van|camper van|camper", ""],
  ["bus", ["bus", "bus", "m"], 3, 0.30, "bus|city bus|decker bus|double decker|minibus|school bus|tour bus|trolleybus|trolley|coach", ""],
  ["truck", ["camion", "camions", "m"], 3, 0.30,
    "truck|lorry|garbage truck|fire truck|food truck|monster truck|tow truck|trailer truck|pickup truck|dump truck|semi truck|pickup", ""],
  ["train", ["train", "trains", "m"], 3, 0.32,
    "train|passenger train|bullet train|steam train|steam locomotive|locomotive|subway|tram|tramway|streetcar|light rail", ""],
  ["bicycle", ["vélo", "vélos", "m"], 3, 0.30, "bicycle|cycle|bike|mountain bike|road bike|tricycle|bmx|stationary bicycle", ""],
  ["motorcycle", ["moto", "motos", "f"], 3, 0.30, "motorcycle|motorbike|moped|dirt bike|scooter|motor scooter|vespa", ""],
  ["wheelchair", ["fauteuil roulant", "fauteuils roulants", "m"], 3, 0.35, "wheelchair|mobility scooter", ""],
  ["stroller", ["poussette", "poussettes", "f"], 3, 0.35, "stroller|pram|baby carriage|pushchair|baby stroller", ""],
  ["dog", ["chien", "chiens", "m"], 3, 0.32,
    "dog|puppy|german shepherd|beagle|Border collie|bulldog|French bulldog|chihuahua|sheepdog|dalmatian|doberman|" +
    "golden retriever|guard dog|husky|labrador|police dog|pomeranian|poodle|pug|retriever|rottweiler|schnauzer|street dog|cocker", ""],
  ["cat", ["chat", "chats", "m"], 3, 0.32, "cat|kitten|persian cat|kitty|tabby cat", ""],
  ["bird", ["oiseau", "oiseaux", "m"], 3, 0.34,
    "bird|pigeon|sparrow|crow|gull|seagull|seabird|blackbird|bluebird|water bird|hummingbird|parrot|owl|barn owl|eagle|bald eagle", ""],
  ["horse", ["cheval", "chevaux", "m"], 3, 0.32, "horse|pony|stallion|mare|foal", ""],
  ["cow", ["vache", "vaches", "f"], 3, 0.34, "cow|cattle|horned cow|ox|bull", ""],
  ["sheep", ["mouton", "moutons", "m"], 3, 0.34, "sheep|black sheep|lamb", ""],
  ["chicken", ["poule", "poules", "f"], 3, 0.36, "chicken|hen|rooster", ""],
  ["traffic light", ["feu tricolore", "feux tricolores", "m"], 2, 0.30,
    "traffic light|stop light|traffic signal|signal|pedestrian light", ""],
  ["sign", ["panneau", "panneaux", "m"], 2, 0.30,
    "sign|traffic sign|road sign|street sign|warning sign|parking sign|speed limit sign|signage|signpost|direction sign|" +
    "stop sign|no parking sign|arrow sign", "stop sign"],
  ["crosswalk", ["passage piéton", "passages piétons", "m"], 2, 0.38, "crosswalk|zebra crossing|pedestrian crossing", ""],
  ["stairs", ["escalier", "escaliers", "m"], 3, 0.32, "stairs|stair|staircase|step|steps|stairway|stairwell", ""],
  ["escalator", ["escalator", "escalators", "m"], 3, 0.35, "escalator|moving walkway", ""],
  ["elevator", ["ascenseur", "ascenseurs", "m"], 2, 0.38, "elevator|elevator door|elevator car|lift", ""],
  ["door", ["porte", "portes", "f"], 3, 0.35,
    "door|glass door|screen door|garage door|bathroom door|barn door|front door|doorway|sliding door|revolving door", ""],
  ["gate", ["portail", "portails", "m"], 3, 0.38, "gate|turnstile", ""],
  ["pole", ["poteau", "poteaux", "m"], 3, 0.36, "pole|post|telegraph pole|utility pole|flag pole|bollard", ""],
  ["street light", ["lampadaire", "lampadaires", "m"], 2, 0.36, "street light|street lamp|lamp post|lamppost", ""],
  ["barrier", ["barrière", "barrières", "f"], 3, 0.36, "barrier|guardrail|roadblock|barricade", ""],
  ["fence", ["clôture", "clôtures", "f"], 2, 0.40, "fence|railing|handrail", ""],
  ["traffic cone", ["cône de signalisation", "cônes de signalisation", "m"], 3, 0.33, "traffic cone|cone", ""],
  ["curb", ["bordure de trottoir", "bordures de trottoir", "f"], 3, 0.40, "curb|kerb", ""],
  ["hole", ["trou", "trous", "m"], 3, 0.40, "hole|pothole", ""],
  ["manhole", ["plaque d'égout", "plaques d'égout", "f"], 1, 0.40, "manhole|manhole cover", ""],
  ["puddle", ["flaque d'eau", "flaques d'eau", "f"], 2, 0.40, "puddle", ""],
  ["bench", ["banc", "bancs", "m"], 2, 0.34, "bench|park bench", ""],
  ["chair", ["chaise", "chaises", "f"], 2, 0.34, "chair|folding chair|office chair|dining chair|stool", ""],
  ["armchair", ["fauteuil", "fauteuils", "m"], 2, 0.36, "armchair|couch|sofa", ""],
  ["table", ["table", "tables", "f"], 2, 0.34, "table|dining table|coffee table|desk|kitchen table|picnic table", ""],
  ["trash", ["poubelle", "poubelles", "f"], 2, 0.36,
    "bin|trash can|garbage can|dustbin|waste container|wastebasket|garbage bin|recycling bin|trash bin", ""],
  ["fire hydrant", ["bouche d'incendie", "bouches d'incendie", "f"], 2, 0.36, "fire hydrant|hydrant", ""],
  ["parking meter", ["parcmètre", "parcmètres", "m"], 1, 0.38, "parking meter", ""],
  ["helmet", ["casque", "casques", "m"], 1, 0.36, "helmet|bicycle helmet|motorcycle helmet|crash helmet", ""],
  ["bag", ["sac", "sacs", "m"], 1, 0.38,
    "bag|messenger bag|shoulder bag|tote bag|shopping bag|plastic bag|paper bag|feedbag|delivery bag", ""],
  ["backpack", ["sac à dos", "sacs à dos", "m"], 1, 0.36, "backpack|rucksack|school bag", ""],
  ["handbag", ["sac à main", "sacs à main", "m"], 1, 0.36, "handbag|purse|clutch bag", ""],
  ["cell phone", ["téléphone", "téléphones", "m"], 1, 0.36, "cell phone|mobile phone|phone|smartphone|telephone", ""],
  ["tree", ["arbre", "arbres", "m"], 0, 0.40, "tree|palm tree|oak tree|pine tree|fir tree|birch tree", ""],
  ["building", ["bâtiment", "bâtiments", "m"], 0, 0.42, "building|apartment|skyscraper|office building|apartment building|tower block", ""],
  ["window", ["fenêtre", "fenêtres", "f"], 0, 0.42, "window|shop window|car window", ""]
];

// Têtes de groupes nominaux qui rattachent un libellé composé à une famille (« xxx car » -> car)
const HEAD = { car: "car", truck: "truck", bus: "bus", train: "train", bicycle: "bicycle", bike: "bicycle",
  dog: "dog", cat: "cat", bird: "bird", tree: "tree", sign: "sign", door: "door", chair: "chair", table: "table",
  bag: "bag", helmet: "helmet", motorcycle: "motorcycle", stairs: "stairs", staircase: "stairs", fence: "fence",
  bench: "bench", building: "building", window: "window", horse: "horse", van: "van" };
const HEAD_EXCLUDE = new Set(["cable car", "toy car", "model car", "elevator car", "balance car", "cabin car", "train car",
  "hot dog", "chili dog", "corn dog", "cat tree", "shoe tree", "car door", "car window", "dirt bike", "bus interior",
  "car interior", "train interior", "tea bag", "sleeping bag", "punching bag", "bean bag", "air bag", "airbag",
  "christmas tree", "family tree", "bird feeder", "bird cage", "dog house", "dog bed", "cat food", "dog food",
  "trolley bus", "tea table", "table lamp", "table tennis", "window blind", "window frame", "store sign", "neon sign"]);

// Libellés à ignorer (événements, fictions, activités, artefacts) même si obj=1
const IGNORE = new Set(("tournament|bike ride|horse ride|boat ride|race|ride|match|game|event|accident|disaster|cheer|" +
  "deliver|enter|go for|see|offer|order|twist|horror|thunder|summer|winter|easter|engagement|management|government|" +
  "3D CG rendering|ultraman|batman|joker|monster|cartoon character|comic book character|strawman|superhero|gladiator|" +
  "warrior|scene|street scene|picture|photo|image|illustration|cartoon|drawing|logo|text|number|color|design|" +
  "interior design|highlight|daylight|evening light|morning light|moonlight|twilight|shadow|reflection|close-up|" +
  "selfie|portrait|outdoor|indoor|underwater|transport|traffic|traffic jam|commute|cycling|biking|driving|walking|" +
  "running|sport|leisure|tourism|travel|vacation|holiday|party|celebration|ceremony|parade|festival|competition|" +
  "championship|race track|dirt track|track").split("|"));
// Libellés de contexte (lieu / ambiance) : exposés par scene().context, jamais comme objets
const CONTEXT_RE = /(^| )(street|road|city|town|village|room|sky|landscape|view|interior|exterior|area|highway|park|beach|forest|field|kitchen|bedroom|bathroom|office|classroom|restaurant|shop|store|market|alley|avenue|lane|downtown|neighborhood|square|plaza|sidewalk|pavement|parking lot|garden|yard|lawn|backyard|courtyard|terrace|corridor|hallway|lobby|station|platform|airport|harbor|port|mall|supermarket|library|church|stadium|playground|bike lane|nightview|night view|cityscape|skyline|railroad|train track|desert road|asphalt road|dirt road|country lane|crosswalk area|crossroad|intersection)$/i;
const CONTEXT_FR = { "street": ["rue", "rues", "f"], "road": ["route", "routes", "f"], "city street": ["rue", "rues", "f"],
  "city": ["ville", "villes", "f"], "room": ["pièce", "pièces", "f"], "sidewalk": ["trottoir", "trottoirs", "m"],
  "pavement": ["trottoir", "trottoirs", "m"], "bike lane": ["piste cyclable", "pistes cyclables", "f"],
  "parking lot": ["parking", "parkings", "m"], "desert road": ["route", "routes", "f"], "asphalt road": ["route", "routes", "f"],
  "pedestrian street": ["rue piétonne", "rues piétonnes", "f"], "shopping street": ["rue commerçante", "rues commerçantes", "f"],
  "downtown": ["centre-ville", "centres-villes", "m"], "living room": ["salon", "salons", "m"], "crossroad": ["carrefour", "carrefours", "m"], "intersection": ["carrefour", "carrefours", "m"] };

// Animaux et décor hors familles (pour la priorité)
const ANIMALS = new Set(("animal|pet|livestock|pig|monkey|bear|brown bear|polar bear|fox|wolf|lion|mountain lion|tiger|" +
  "bengal tiger|elephant|baby elephant|giraffe|zebra|camel|deer|roe deer|reindeer|rabbit|squirrel|ground squirrel|rat|" +
  "snake|lizard|goose|duck|mallard duck|wood duck|donkey|mule|goat|guinea pig|hamster|bobcat|sea lion|chimpanzee|" +
  "insect|bee|wasp|spider|garden spider|mosquito|fly|butterfly|dragonfly").split("|"));
const DECOR = new Set(("plant|houseplant|potted plant|flower|grass|cloud|wall|ceiling|floor|painting|poster|curtain|lamp|" +
  "banner|graffiti|sky|tile|carpet|rug|wallpaper|shelf|bookshelf|mirror|frame|picture frame|vase|decor|home decor|" +
  "ornament|chandelier|light|bush|shrub|hedge|leaf|branch|flower pot|pot|billboard|advertisement|roof|balcony|facade|" +
  "brick|stone|rock|sand|snow|water|sea|river|lake|mountain|hill|sun|shade|tent|umbrella|awning|flag|pennant|lantern").split("|"));

// Dictionnaire soigné (COCO) repris de la v1 : prioritaire sur la traduction automatique de labels.json
const FR_NICE = {bicycle:["vélo","vélos","m"],car:["voiture","voitures","f"],motorcycle:["moto","motos","f"],airplane:["avion","avions","m"],bus:["bus","bus","m"],train:["train","trains","m"],truck:["camion","camions","m"],boat:["bateau","bateaux","m"],"traffic light":["feu tricolore","feux tricolores","m"],"fire hydrant":["bouche d'incendie","bouches d'incendie","f"],"stop sign":["panneau stop","panneaux stop","m"],"parking meter":["parcmètre","parcmètres","m"],bench:["banc","bancs","m"],bird:["oiseau","oiseaux","m"],cat:["chat","chats","m"],dog:["chien","chiens","m"],horse:["cheval","chevaux","m"],sheep:["mouton","moutons","m"],cow:["vache","vaches","f"],elephant:["éléphant","éléphants","m"],bear:["ours","ours","m"],zebra:["zèbre","zèbres","m"],giraffe:["girafe","girafes","f"],backpack:["sac à dos","sacs à dos","m"],umbrella:["parapluie","parapluies","m"],handbag:["sac à main","sacs à main","m"],tie:["cravate","cravates","f"],suitcase:["valise","valises","f"],frisbee:["frisbee","frisbees","m"],skis:["paire de skis","paires de skis","f"],snowboard:["snowboard","snowboards","m"],"sports ball":["ballon","ballons","m"],ball:["ballon","ballons","m"],kite:["cerf-volant","cerfs-volants","m"],"baseball bat":["batte","battes","f"],"baseball glove":["gant de baseball","gants de baseball","m"],skateboard:["skateboard","skateboards","m"],surfboard:["planche de surf","planches de surf","f"],"tennis racket":["raquette","raquettes","f"],bottle:["bouteille","bouteilles","f"],"wine glass":["verre à vin","verres à vin","m"],cup:["tasse","tasses","f"],fork:["fourchette","fourchettes","f"],knife:["couteau","couteaux","m"],spoon:["cuillère","cuillères","f"],bowl:["bol","bols","m"],banana:["banane","bananes","f"],apple:["pomme","pommes","f"],sandwich:["sandwich","sandwichs","m"],orange:["orange","oranges","f"],broccoli:["brocoli","brocolis","m"],carrot:["carotte","carottes","f"],"hot dog":["hot-dog","hot-dogs","m"],pizza:["pizza","pizzas","f"],donut:["beignet","beignets","m"],cake:["gâteau","gâteaux","m"],chair:["chaise","chaises","f"],couch:["canapé","canapés","m"],"potted plant":["plante en pot","plantes en pot","f"],bed:["lit","lits","m"],"dining table":["table","tables","f"],toilet:["toilettes","toilettes","f"],tv:["télévision","télévisions","f"],television:["télévision","télévisions","f"],laptop:["ordinateur portable","ordinateurs portables","m"],mouse:["souris","souris","f"],remote:["télécommande","télécommandes","f"],keyboard:["clavier","claviers","m"],"cell phone":["téléphone","téléphones","m"],microwave:["micro-ondes","micro-ondes","m"],oven:["four","fours","m"],toaster:["grille-pain","grille-pain","m"],sink:["évier","éviers","m"],refrigerator:["réfrigérateur","réfrigérateurs","m"],book:["livre","livres","m"],clock:["horloge","horloges","f"],vase:["vase","vases","m"],scissors:["paire de ciseaux","paires de ciseaux","f"],"teddy bear":["ours en peluche","ours en peluche","m"],"hair drier":["sèche-cheveux","sèche-cheveux","m"],toothbrush:["brosse à dents","brosses à dents","f"],
  child:["enfant","enfants","m"],kid:["enfant","enfants","m"],toddler:["enfant en bas âge","enfants en bas âge","m"],baby:["bébé","bébés","m"],taxi:["taxi","taxis","m"],
  "license plate":["plaque d'immatriculation","plaques d'immatriculation","f"],arrow:["flèche","flèches","f"],mailbox:["boîte aux lettres","boîtes aux lettres","f"]};

// Index des familles
const FAM = new Map();       // clé -> info
const MEMBER = new Map();    // libellé (minuscules) -> clé de famille
for (const [key, frv, prio, th, members, spec] of FAMILIES) {
  const info = { key, fr: frv, prio, th: th || CFG.thFamily, specifics: new Set(spec ? spec.split("|") : []) };
  FAM.set(key, info);
  for (const m of members.split("|")) if (!MEMBER.has(m.toLowerCase())) MEMBER.set(m.toLowerCase(), key);
}

// Famille d'un libellé anglais : clé de famille connue, ou le libellé lui-même (famille singleton)
const famCache = new Map();
function familyOf(label) {
  if (famCache.has(label)) return famCache.get(label);
  const l = String(label).toLowerCase();
  let k = MEMBER.get(l);
  if (!k && !HEAD_EXCLUDE.has(l) && l.indexOf(" ") > 0) {
    const w = l.split(" "), last = w[w.length - 1], last2 = w.slice(-2).join(" ");
    k = MEMBER.get(last2) || HEAD[last] || null;
  }
  const r = k || label;
  famCache.set(label, r);
  return r;
}
function isContextLabel(label) { return CONTEXT_RE.test(label) && !MEMBER.has(String(label).toLowerCase()); }
function isIgnored(label) { return IGNORE.has(label) || IGNORE.has(String(label).toLowerCase()); }
function famInfo(key) {
  const f = FAM.get(key);
  if (f) return f;
  const l = String(key).toLowerCase();
  const prio = ANIMALS.has(l) ? 3 : DECOR.has(l) ? 0 : 1;
  return { key, fr: null, prio, th: prio === 0 ? CFG.thDecor : prio === 3 ? CFG.thFamily + 0.04 : CFG.thOther, specifics: null, singleton: true };
}

// ---------------------------------------------------------------------------------------------
// Libellés (labels.json) et traduction
// ---------------------------------------------------------------------------------------------
let LABELS = [], FRL = [], OBJ = [], IDX = new Map();
function setLabels(L) {
  LABELS = L.en || []; FRL = L.fr || []; OBJ = L.obj || [];
  IDX = new Map(); LABELS.forEach((n, i) => IDX.set(n, i));
}
function frTriple(label) {
  if (FR_NICE[label]) return FR_NICE[label];
  const i = IDX.get(label);
  if (i !== undefined && FRL[i] && FRL[i][0]) return FRL[i];
  return [label, label, "m"];
}
function frObj(t) { return { s: t[0], p: t[1] || t[0], g: t[2] === "f" ? "f" : "m" }; }
// Libellé affiché d'une piste : nom canonique de la famille, ou un spécifique sûr (enfant, taxi…)
function displayFr(famKey, label) {
  const f = FAM.get(famKey);
  if (f) {
    if (label && label !== famKey && f.specifics.has(label)) return frObj(frTriple(label));
    return frObj(f.fr);
  }
  return frObj(frTriple(famKey));
}

// ---------------------------------------------------------------------------------------------
// Géométrie
// ---------------------------------------------------------------------------------------------
function area(b) { return Math.max(0, b[2]) * Math.max(0, b[3]); }
function inter(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  return Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
}
function iou(a, b) { const i = inter(a, b), u = area(a) + area(b) - i; return u > 0 ? i / u : 0; }
function containment(a, b) { const m = Math.min(area(a), area(b)); return m > 0 ? inter(a, b) / m : 0; }

// ---------------------------------------------------------------------------------------------
// Décodage de la sortie [N,38] -> détections en pixels de la source
// pass = { rect:[sx,sy,sw,sh], scale, kind:"full"|"tile", inner:{l,t,r,b} bords internes de tuile }
// ---------------------------------------------------------------------------------------------
function decode(o, N, ST, pass, W, H, faBump) {
  const dets = [], context = [];
  const minSide = CFG.minSideFrac * Math.min(W, H), minArea = CFG.minAreaFrac * W * H;
  const [sx, sy] = pass.rect, sc = pass.scale, edge = 4 / sc;
  for (let k = 0; k < N; k++) {
    const b = k * ST, score = o[b + 4];
    if (!(score >= CFG.rawMin)) continue;
    const cls = o[b + 5] | 0, label = LABELS[cls];
    if (label === undefined || isIgnored(label)) continue;
    const fam = familyOf(label);
    if (OBJ[cls] === 0 && !FAM.has(fam)) continue;          // concept abstrait, sauf membre explicite d'une famille
    let x1 = o[b] / sc + sx, y1 = o[b + 1] / sc + sy, x2 = o[b + 2] / sc + sx, y2 = o[b + 3] / sc + sy;
    if (isContextLabel(label)) { context.push({ label, score }); continue; }
    // boîte coupée par un bord interne de tuile : on laisse l'autre passe la voir entière
    if (pass.inner && ((pass.inner.l && x1 <= pass.inner.l + edge) || (pass.inner.r && x2 >= pass.inner.r - edge) ||
        (pass.inner.t && y1 <= pass.inner.t + edge) || (pass.inner.b && y2 >= pass.inner.b - edge))) continue;
    x1 = Math.max(0, x1); y1 = Math.max(0, y1); x2 = Math.min(W, x2); y2 = Math.min(H, y2);
    const w = x2 - x1, h = y2 - y1;
    if (w <= 0 || h <= 0) continue;
    const info = famInfo(fam);
    const box = [x1, y1, w, h];
    if (info.prio < 2 && w * h > CFG.contextAreaFrac * W * H) {
      context.push({ label, score }); continue;
    }
    if (Math.min(w, h) < minSide || w * h < minArea) continue;
    const th = info.th + (faBump ? faBump(label) : 0);
    if (score < th * CFG.keepRatio) continue;
    dets.push({ label, fam, score, box, strong: score >= th, weight: score * (info.singleton ? 0.8 : 1) });
  }
  return { dets, context };
}

// ---------------------------------------------------------------------------------------------
// Fusion des doublons / synonymes dans une même image (NMS inter-classes + regroupement de familles)
// ---------------------------------------------------------------------------------------------
function mergeDetections(dets) {
  const sorted = dets.slice().sort((a, b) => b.score - a.score);
  const clusters = [];
  for (const d of sorted) {
    let target = null;
    for (const c of clusters) {
      const i = iou(c.box, d.box);
      if (c.fams.has(d.fam) || famOfCluster(c) === d.fam) {
        const ar = Math.min(area(c.box), area(d.box)) / Math.max(area(c.box), area(d.box));
        if (i >= CFG.mergeSameIoU || (containment(c.box, d.box) >= CFG.mergeSameContain && ar >= 0.5)) { target = c; break; }
      } else if (i >= CFG.mergeOtherIoU) {
        // deux familles prioritaires différentes (personne / vélo) ne se fondent pas
        const pa = famInfo(famOfCluster(c)).prio, pb = famInfo(d.fam).prio;
        if (pa === 3 && pb === 3) continue;
        target = c; break;
      }
    }
    if (!target) {
      clusters.push({ box: d.box.slice(), score: d.score, strong: d.strong, fams: new Map([[d.fam, { w: d.weight, labels: new Map([[d.label, d.weight]]) }]]), n: 1 });
    } else {
      const f = target.fams.get(d.fam) || { w: 0, labels: new Map() };
      f.w += d.weight; f.labels.set(d.label, (f.labels.get(d.label) || 0) + d.weight);
      target.fams.set(d.fam, f); target.n++;
      target.strong = target.strong || d.strong;
      // boîte : moyenne pondérée avec la boîte maîtresse si elles se recouvrent bien
      if (iou(target.box, d.box) > 0.6) {
        const wa = target.score, wb = d.score * 0.5, s = wa + wb;
        for (let j = 0; j < 4; j++) target.box[j] = (target.box[j] * wa + d.box[j] * wb) / s;
      }
    }
  }
  for (const c of clusters) c.fam = famOfCluster(c);
  return absorbParts(clusters);
}
// Parties d'objets (« bicycle wheel » dans un vélo, flèche dessinée dans un panneau) : absorbées par le contenant
function partOwner(label) {
  const w = String(label).toLowerCase().split(" ");
  if (w.length < 2) return null;
  return MEMBER.get(w[0]) || HEAD[w[0]] || MEMBER.get(w.slice(0, 2).join(" ")) || null;
}
const INSIDE_SIGN = new Set(["arrow", "number", "letter", "symbol", "icon", "logo", "text", "license plate", "sticker", "graffiti"]);
function absorbParts(clusters) {
  const out = [];
  for (const c of clusters) {
    let absorbed = false;
    const info = famInfo(c.fam);
    if (info.prio < 3) {
      for (const d of clusters) {
        if (d === c || containment(c.box, d.box) < 0.85 || area(d.box) <= area(c.box)) continue;
        let isPart = false;
        for (const [, fv] of c.fams) for (const [l] of fv.labels) {
          const ow = partOwner(l);
          if (ow && ow === d.fam && ow !== c.fam) isPart = true;
          if ((d.fam === "sign" || d.fam === "traffic light") && (INSIDE_SIGN.has(l) || info.singleton)) isPart = true;
        }
        if (isPart) { absorbed = true; break; }
      }
    }
    if (!absorbed) out.push(c);
  }
  return out;
}
function famOfCluster(c) {
  let best = null, bw = -1;
  for (const [k, v] of c.fams) { const w = v.w * (FAM.has(k) ? 1.25 : 1); if (w > bw) { bw = w; best = k; } }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Suivi d'objets
// ---------------------------------------------------------------------------------------------
function Tracker(opts) {
  this.opts = Object.assign({}, CFG, opts || {});
  this.reset();
}
Tracker.prototype.reset = function () {
  this.tracks = []; this.nextId = 1; this.frame = 0; this.fa = new Map();
};
Tracker.prototype.faBump = function (label) {
  const n = this.fa.get(label) || 0; return Math.min(this.opts.faMax, n * this.opts.faStep);
};
Tracker.prototype._predict = function (t) {
  const dt = this.frame - t.lastSeen;
  const k = Math.min(dt, 3);
  return [t.box[0] + t.vx * k, t.box[1] + t.vy * k, t.box[2], t.box[3]];
};
// clusters : sortie de mergeDetections ; pass : { kind, rect } ; W,H : taille source ; hardMiss : frames
Tracker.prototype.update = function (clusters, pass, W, H, hardMiss) {
  const o = this.opts;
  this.frame++;
  const fr = this.frame;
  const tracks = this.tracks;
  // 1) appariement glouton sur un score IoU (+ bonus de famille compatible)
  const pairs = [];
  const pred = tracks.map(t => this._predict(t));
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i], pb = pred[i];
    for (let j = 0; j < clusters.length; j++) {
      const c = clusters[j];
      const compat = c.fams.has(t.fam) || c.fam === t.fam;
      let s = iou(pb, c.box);
      if (s < 0.2 && compat) {
        // repli sur la distance des centres (mouvement rapide à 1 image/s)
        const dx = (pb[0] + pb[2] / 2) - (c.box[0] + c.box[2] / 2), dy = (pb[1] + pb[3] / 2) - (c.box[1] + c.box[3] / 2);
        const dist = Math.hypot(dx, dy), gate = 0.75 * Math.max(pb[2], pb[3]);
        const ar = area(c.box) / Math.max(1, area(pb));
        if (dist < gate && ar > 0.5 && ar < 2) s = 0.2 * (1 - dist / gate) + 0.01;
      }
      const minS = compat ? 0.01 : 0.5;
      if (s >= minS && (compat || s >= 0.5)) pairs.push([s + (compat ? 0.3 : 0), i, j]);
    }
  }
  pairs.sort((a, b) => b[0] - a[0]);
  const tUsed = new Uint8Array(tracks.length), cUsed = new Uint8Array(clusters.length);
  for (const [, i, j] of pairs) {
    if (tUsed[i] || cUsed[j]) continue;
    tUsed[i] = 1; cUsed[j] = 1;
    this._hit(tracks[i], clusters[j], pass);
  }
  // 2) nouvelles pistes (seulement pour les détections assez sûres)
  for (let j = 0; j < clusters.length; j++) {
    if (cUsed[j] || !clusters[j].strong) continue;
    const c = clusters[j];
    const t = { id: this.nextId++, box: c.box.slice(), vx: 0, vy: 0, score: c.score, votes: new Map(), fam: c.fam,
      label: c.fam, hits: 0, miss: 0, born: fr, lastSeen: fr, confirmed: false, confirmedAt: 0, fullHits: 0, labelsSeen: new Set() };
    this._hit(t, c, pass, true);
    tracks.push(t);
  }
  // 3) absences : ne compte que si la piste était visible par cette passe
  const gone = [];
  const keep = [];
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (t.lastSeen !== fr) {
      let eligible;
      if (pass.kind === "full") eligible = t.fullHits > 0;
      else eligible = inter(t.box, pass.rect) >= 0.98 * area(t.box);
      if (eligible) { t.miss++; t.score *= 0.85; }
      t.vx *= 0.8; t.vy *= 0.8;
    }
    const maxMiss = t.confirmed ? o.maxMissConfirmed : o.maxMissTentative;
    const dead = t.miss >= maxMiss || fr - t.lastSeen > hardMiss;
    if (dead) {
      if (t.confirmed) gone.push({ track: t.id, fr: displayFr(t.fam, t.label) });
      else for (const l of t.labelsSeen) this.fa.set(l, (this.fa.get(l) || 0) + 1);   // fausse alerte
      continue;
    }
    keep.push(t);
  }
  // 4) confirmation
  for (const t of keep) {
    if (t.confirmed) continue;
    const th = famInfo(t.fam).th + this.faBump(t.label);
    if ((t.hits >= o.confirmHits && t.score >= th * 0.9) || (t.hits >= 1 && t.score >= Math.max(o.fastConfirmScore, th + 0.25))) {
      t.confirmed = true; t.confirmedAt = fr;
      for (const l of t.labelsSeen) { const n = this.fa.get(l); if (n) this.fa.set(l, n - 1); }
    }
  }
  // 5) fusion de pistes confirmées très recouvrantes de même famille (doublons résiduels)
  keep.sort((a, b) => a.id - b.id);
  const final = [];
  for (const t of keep) {
    const dup = final.find(u => u.fam === t.fam && (iou(u.box, t.box) >= o.trackMergeIoU || (containment(u.box, t.box) > 0.9 && iou(u.box, t.box) > 0.4)));
    if (dup && (t.confirmed === dup.confirmed || dup.confirmed)) {
      for (const [k, v] of t.votes) dup.votes.set(k, (dup.votes.get(k) || 0) + v * 0.5);
      continue;   // la plus ancienne absorbe la plus récente, sans annonce de disparition
    }
    final.push(t);
  }
  this.tracks = final;
  // décroissance des fausses alertes (le seuil adaptatif redescend avec le temps)
  if (fr % 30 === 0) for (const [k, v] of this.fa) { const n = v * 0.8; if (n < 0.5) this.fa.delete(k); else this.fa.set(k, n); }
  return { tracks: final.filter(t => t.confirmed), gone };
};
Tracker.prototype._hit = function (t, c, pass, isNew) {
  const o = this.opts, fr = this.frame;
  // vote de classe (décroissant), famille affichée avec hystérésis
  for (const [k, v] of t.votes) t.votes.set(k, v * o.voteDecay);
  let labelVotes = t.labelVotes || (t.labelVotes = new Map());
  for (const [k, v] of labelVotes) labelVotes.set(k, v * o.voteDecay);
  // une tuile ne revient qu'une fois par cycle : son vote compte autant que les passes entières cumulées
  const vw = pass.voteW || 1;
  for (const [fam, fv] of c.fams) {
    t.votes.set(fam, (t.votes.get(fam) || 0) + vw * fv.w * (FAM.has(fam) ? 1.25 : 1));
    for (const [l, w] of fv.labels) { labelVotes.set(l, (labelVotes.get(l) || 0) + vw * w); t.labelsSeen.add(l); }
  }
  let best = t.fam, bw = t.votes.get(t.fam) || 0;
  for (const [k, v] of t.votes) if (v > bw * o.switchRatio) { best = k; bw = v; }
  t.fam = best;
  // libellé dans la famille : spécifique sûr seulement s'il domine nettement
  const f = FAM.get(t.fam);
  let lbl = t.fam;
  if (f && f.specifics.size) {
    let tot = 0, top = null, tw = 0;
    for (const [l, w] of labelVotes) if (familyOf(l) === t.fam) { tot += w; if (w > tw) { tw = w; top = l; } }
    if (top && f.specifics.has(top) && tw >= 0.55 * tot) lbl = top;
  }
  t.label = lbl;
  // score de la famille retenue dans ce cluster (lissé)
  const fv = c.fams.get(t.fam);
  let cs = c.score;
  if (fv) { let m = 0; for (const [l] of fv.labels) m = Math.max(m, fv.labels.get(l) / (FAM.has(t.fam) ? 1 : 0.8)); cs = Math.min(1, Math.max(m, 0)); }
  if (isNew) t.score = cs; else t.score = t.score * (1 - o.scoreAlpha) + cs * o.scoreAlpha;
  // boîte : EMA + vitesse
  if (isNew) t.box = c.box.slice();
  else {
    // filtre alpha-bêta : on part de la position prédite, corrigée par la mesure
    const dt = Math.max(1, fr - t.lastSeen);
    const pb = this._predict(t);
    const a = o.boxAlpha;
    const nb = [0, 1, 2, 3].map(j => pb[j] * (1 - a) + c.box[j] * a);
    const rx = (c.box[0] + c.box[2] / 2) - (pb[0] + pb[2] / 2), ry = (c.box[1] + c.box[3] / 2) - (pb[1] + pb[3] / 2);
    t.vx += 0.5 * rx / dt; t.vy += 0.5 * ry / dt;
    const vmax = 0.5 * Math.max(t.box[2], t.box[3]);
    t.vx = Math.max(-vmax, Math.min(vmax, t.vx)); t.vy = Math.max(-vmax, Math.min(vmax, t.vy));
    t.box = nb;
  }
  t.hits++; t.miss = 0; t.lastSeen = fr;
  if (pass.kind === "full") t.fullHits++;
};

// ---------------------------------------------------------------------------------------------
// Mise en forme du résultat (zone, proximité, priorité) et scène
// ---------------------------------------------------------------------------------------------
function describeTrack(t, W, H, frame, mirror) {
  const [x, y, w, h] = t.box;
  const cx = (x + w / 2) / W;
  let zone = cx < 1 / 3 ? "gauche" : cx > 2 / 3 ? "droite" : "centre";
  if (mirror && zone !== "centre") zone = zone === "gauche" ? "droite" : "gauche";
  const a = (w * h) / (W * H);
  const near = a > 0.15 || (y + h >= 0.92 * H && a > 0.04) || (t.fam === "person" && h > 0.6 * H);
  const info = famInfo(t.fam);
  return {
    track: t.id, en: t.label, fr: displayFr(t.fam, t.label),
    score: Math.round(t.score * 100) / 100,
    bbox: [Math.round(x), Math.round(y), Math.round(w), Math.round(h)],
    zone, near, priority: info.prio, isNew: t.confirmedAt === frame, age: frame - t.confirmedAt
  };
}
const ZORDER = { gauche: 0, centre: 1, droite: 2 };
function buildScene(objects, contextList) {
  const g = new Map();
  for (const o of objects) {
    const k = o.fr.s;
    let it = g.get(k);
    if (!it) { it = { fr: o.fr, count: 0, zones: [], near: false, priority: o.priority }; g.set(k, it); }
    it.count++; if (it.zones.indexOf(o.zone) < 0) it.zones.push(o.zone);
    it.near = it.near || o.near; it.priority = Math.max(it.priority, o.priority);
  }
  const items = [...g.values()];
  for (const it of items) it.zones.sort((a, b) => ZORDER[a] - ZORDER[b]);
  items.sort((a, b) => b.priority - a.priority || b.count - a.count || (a.fr.s < b.fr.s ? -1 : 1));
  const key = items.map(i => i.fr.s + ":" + i.count).join("|");
  return { key, items, context: contextList || [] };
}

// Contexte (lieu) lissé dans le temps
function ContextMemory() { this.m = new Map(); }
ContextMemory.prototype.update = function (list) {
  for (const [k, v] of this.m) { v.s *= 0.9; if (v.s < 0.1) this.m.delete(k); }
  for (const c of list) {
    const key = familyContextKey(c.label);
    if (!key) continue;
    const v = this.m.get(key) || { s: 0, n: 0 };
    v.s = Math.max(v.s, c.score); v.n++; this.m.set(key, v);
  }
};
ContextMemory.prototype.list = function () {
  // au moins 2 observations, score lissé >= 0,3 ; libellés traduits identiques regroupés (route / desert road…)
  const out = [], seen = new Set();
  for (const [en, v] of [...this.m.entries()].sort((a, b) => b[1].s - a[1].s)) {
    if (v.n < 2 || v.s < (v.shown ? 0.2 : 0.3)) { v.shown = false; continue; }
    v.shown = true;
    const f = frObj(CONTEXT_FR[en] || frTriple(en));
    if (seen.has(f.s)) continue; seen.add(f.s);
    out.push({ en, fr: f, score: Math.round(v.s * 100) / 100 });
    if (out.length >= 3) break;
  }
  return out;
};
function familyContextKey(label) {
  if (isIgnored(label) && !CONTEXT_RE.test(label)) return null;
  if (!CONTEXT_RE.test(label)) return null;            // grandes boîtes génériques : pas de nom de lieu
  if (/^(city street|street scene)$/.test(label)) return "street";
  return label;
}

// ---------------------------------------------------------------------------------------------
// Planification des passes : image entière, puis tuiles carrées à pleine résolution
// ---------------------------------------------------------------------------------------------
function makeSchedule(W, H, tiling) {
  const full = { kind: "full", rect: [0, 0, W, H] };
  if (!tiling) return [full];
  const r = Math.max(W, H) / Math.min(W, H), tiles = [];
  if (r >= 1.3) {
    const s = Math.min(W, H);
    if (W >= H) { tiles.push([0, 0, s, s]); tiles.push([W - s, 0, s, s]); }
    else { tiles.push([0, 0, s, s]); tiles.push([0, H - s, s, s]); }
  } else {
    const w = Math.ceil(W * 0.56), h = Math.ceil(H * 0.56);
    tiles.push([0, 0, w, h], [W - w, 0, w, h], [0, H - h, w, h], [W - w, H - h, w, h]);
  }
  const seq = [];
  for (const t of tiles) {
    const inner = { l: t[0] > 0 ? t[0] : 0, t: t[1] > 0 ? t[1] : 0, r: t[0] + t[2] < W ? t[0] + t[2] : 0, b: t[1] + t[3] < H ? t[1] + t[3] : 0 };
    seq.push(full, { kind: "tile", rect: t, inner, voteW: tiles.length });
  }
  return seq;
}
function passScale(p) { return S / Math.max(p.rect[2], p.rect[3]); }

// ---------------------------------------------------------------------------------------------
// Chargement : ONNX Runtime, libellés, modèle (Cache API « oeil-models »)
// ---------------------------------------------------------------------------------------------
function withTimeout(p, ms, msg) {
  let to;
  return Promise.race([p, new Promise((_, rej) => { to = setTimeout(() => rej(new Error(msg || "Délai dépassé.")), ms); })])
    .finally(() => clearTimeout(to));
}
function loadScript(src) {
  return new Promise((ok, ko) => {
    const el = document.createElement("script"); el.src = src; el.crossOrigin = "anonymous";
    el.onload = ok; el.onerror = () => { el.remove(); ko(new Error(src)); };
    document.head.appendChild(el);
  });
}
let ORT_BASE = "";
async function loadOrtMain() {
  if (root.ort && root.ort.InferenceSession) { ORT_BASE = ORT_BASE || ORT_CDNS[0]; return; }
  const fails = [];
  for (const base of ORT_CDNS) {
    try { await withTimeout(loadScript(base + "ort.wasm.min.js"), 20000); if (root.ort) { ORT_BASE = base; return; } }
    catch (e) { fails.push(new URL(base).host); }
  }
  throw new Error("Moteur de calcul introuvable (" + fails.join(", ") + "). Vérifiez la connexion pour le premier lancement.");
}
async function cachedFetch(url, onProgress, sizeHint) {
  let cache = null;
  try { cache = await caches.open("oeil-models"); const hit = await cache.match(url); if (hit) { const b = new Uint8Array(await hit.arrayBuffer()); if (b.length > 0) return b; } } catch (e) { /* Cache API absente */ }
  let r;
  try { r = await fetch(url); } catch (e) { throw new Error("Téléchargement impossible : vérifiez la connexion Internet pour le premier lancement."); }
  if (!r.ok) throw new Error("Téléchargement impossible (erreur " + r.status + ").");
  let buf;
  if (r.body && r.body.getReader && onProgress) {
    const total = +r.headers.get("content-length") || sizeHint || 0, reader = r.body.getReader(), chunks = []; let got = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; if (total) onProgress(Math.min(99, Math.round(got / total * 100))); }
    buf = new Uint8Array(got); let o = 0; for (const ch of chunks) { buf.set(ch, o); o += ch.length; }
  } else buf = new Uint8Array(await r.arrayBuffer());
  try { cache && await cache.put(url, new Response(buf.slice())); } catch (e) { /* quota : tant pis */ }
  return buf;
}

// ---------------------------------------------------------------------------------------------
// Web Worker d'inférence (créé depuis un Blob)
// ---------------------------------------------------------------------------------------------
const WORKER_SRC = `
"use strict";
let session=null, input=null, cv=null, cx=null, S=640, GRAY=${GRAY};
const lut=new Float32Array(256); for(let i=0;i<256;i++) lut[i]=i/255;
function prep(bmp, rect){
  const sc=S/Math.max(rect[2],rect[3]);
  cx.fillStyle="#727272"; cx.fillRect(0,0,S,S);
  cx.drawImage(bmp, rect[0],rect[1],rect[2],rect[3], 0,0, Math.round(rect[2]*sc), Math.round(rect[3]*sc));
  const d=cx.getImageData(0,0,S,S).data, A=S*S;
  for(let i=0,j=0;i<A;i++,j+=4){ input[i]=lut[d[j]]; input[i+A]=lut[d[j+1]]; input[i+2*A]=lut[d[j+2]]; }
}
self.onmessage=async(e)=>{
  const m=e.data;
  try{
    if(m.type==="init"){
      let ok=false, fails=[];
      // fetch (CORS) plutôt qu'importScripts direct : la réponse est mise en cache par le service worker (hors ligne)
      for(const base of m.bases){
        try{
          const r=await fetch(base+"ort.wasm.min.js",{mode:"cors"}); if(!r.ok) throw new Error(r.status);
          const u=URL.createObjectURL(new Blob([await r.text()],{type:"text/javascript"}));
          try{ importScripts(u); } finally { URL.revokeObjectURL(u); }
          if(self.ort){ ok=true; self.__base=base; break; }
        }catch(err){ fails.push(base); }
      }
      if(!ok) throw new Error("ORT introuvable ("+fails.join(", ")+")");
      ort.env.wasm.wasmPaths=self.__base; ort.env.wasm.numThreads=m.threads; ort.env.wasm.proxy=false;
      session=await ort.InferenceSession.create(new Uint8Array(m.bytes),{executionProviders:["wasm"],graphOptimizationLevel:"all"});
      input=new Float32Array(3*S*S);
      let canPrep=false;
      try{ cv=new OffscreenCanvas(S,S); cx=cv.getContext("2d",{willReadFrequently:true}); canPrep=!!cx; }catch(err){ canPrep=false; }
      input.fill(GRAY);
      const t0=performance.now();
      const r=await session.run({images:new ort.Tensor("float32",input,[1,3,S,S])});
      const d=r.output0.data; if(!d||!d.length) throw new Error("sortie vide");
      self.postMessage({type:"ready", prep:canPrep, warm:performance.now()-t0, base:self.__base, threads:ort.env.wasm.numThreads});
      return;
    }
    if(m.type==="run"){
      const t0=performance.now();
      let buf;
      if(m.bitmap){ prep(m.bitmap,m.rect); m.bitmap.close&&m.bitmap.close(); buf=input; }
      else buf=new Float32Array(m.input);
      const t1=performance.now();
      const r=await session.run({images:new ort.Tensor("float32",buf,[1,3,S,S])});
      const t2=performance.now();
      const T=r.output0, out=new Float32Array(T.data);
      const msg={type:"out", id:m.id, data:out, dims:T.dims, prepMs:t1-t0, inferMs:t2-t1};
      const tr=[out.buffer]; if(!m.bitmap){ msg.input=buf.buffer; tr.push(buf.buffer); }
      self.postMessage(msg, tr);
    }
  }catch(err){ self.postMessage({type:"error", id:m.id, msg:String(err&&err.message||err)}); }
};`;

function WorkerEngine() { this.w = null; this.pending = new Map(); this.seq = 0; this.prep = false; this.dead = false; }
WorkerEngine.prototype.init = function (bytes, threads, timeoutMs) {
  return new Promise((ok, ko) => {
    let url;
    try {
      url = URL.createObjectURL(new Blob([WORKER_SRC], { type: "text/javascript" }));
      this.w = new Worker(url);
    } catch (e) { ko(new Error("Worker indisponible : " + (e.message || e))); return; }
    const to = setTimeout(() => { ko(new Error("Le worker ne répond pas.")); this.terminate(); }, timeoutMs);
    this.w.onerror = (e) => {
      if (e && e.preventDefault) e.preventDefault();
      clearTimeout(to);
      const err = new Error("Erreur du worker : " + ((e && e.message) || "inconnue"));
      this.dead = true; ko(err); this._failAll(err);
    };
    this.w.onmessageerror = () => { this._failAll(new Error("Message illisible du worker.")); };
    this.w.onmessage = (e) => {
      const m = e.data;
      if (m.type === "ready") { clearTimeout(to); this.prep = m.prep; this.threads = m.threads; this.warm = m.warm; try { URL.revokeObjectURL(url); } catch (x) {} ok(m); return; }
      if (m.type === "error" && m.id === undefined) { clearTimeout(to); ko(new Error(m.msg)); return; }
      const p = this.pending.get(m.id); if (!p) return;
      this.pending.delete(m.id);
      if (m.type === "error") p.ko(new Error(m.msg)); else p.ok(m);
    };
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.w.postMessage({ type: "init", bases: ORT_CDNS, bytes: copy, threads }, [copy]);
  });
};
WorkerEngine.prototype._failAll = function (err) { for (const [, p] of this.pending) p.ko(err); this.pending.clear(); };
WorkerEngine.prototype.run = function (msg, transfer, timeoutMs) {
  if (this.dead || !this.w) return Promise.reject(new Error("Worker arrêté."));
  const id = ++this.seq; msg.id = id; msg.type = "run";
  return withTimeout(new Promise((ok, ko) => { this.pending.set(id, { ok, ko }); this.w.postMessage(msg, transfer); }),
    timeoutMs, "L'analyse de l'image a pris trop de temps.");
};
WorkerEngine.prototype.terminate = function () { try { this.w && this.w.terminate(); } catch (e) {} this.dead = true; this.w = null; };

// ---------------------------------------------------------------------------------------------
// État et API publique
// ---------------------------------------------------------------------------------------------
const state = {
  ready: false, initPromise: null, session: null, engine: null, inWorker: false, threads: 1,
  bytes: null, tracker: new Tracker(), ctx: new ContextMemory(), sched: [], schedI: 0, W: 0, H: 0,
  canvas: null, cctx: null, inputs: null, inputTurn: 0, busy: null, lastObjects: [], lastScene: { key: "", items: [], context: [] },
  tiling: true, stats: { frames: 0, avgMs: 0, lastMs: 0, inferMs: 0, prepMs: 0, postMs: 0 }
};

function prepMain(source, rect, out) {
  if (!state.canvas) {
    try { state.canvas = new OffscreenCanvas(S, S); state.cctx = state.canvas.getContext("2d", { willReadFrequently: true }); } catch (e) { state.canvas = null; }
    if (!state.cctx) { state.canvas = document.createElement("canvas"); state.canvas.width = state.canvas.height = S; state.cctx = state.canvas.getContext("2d", { willReadFrequently: true }); }
    state.lut = new Float32Array(256); for (let i = 0; i < 256; i++) state.lut[i] = i / 255;
  }
  const c = state.cctx, sc = S / Math.max(rect[2], rect[3]), lut = state.lut;
  c.fillStyle = "#727272"; c.fillRect(0, 0, S, S);
  c.drawImage(source, rect[0], rect[1], rect[2], rect[3], 0, 0, Math.round(rect[2] * sc), Math.round(rect[3] * sc));
  const d = c.getImageData(0, 0, S, S).data, A = S * S;
  for (let i = 0, j = 0; i < A; i++, j += 4) { out[i] = lut[d[j]]; out[i + A] = lut[d[j + 1]]; out[i + 2 * A] = lut[d[j + 2]]; }
}

function sourceSize(src) {
  if (!src) return [0, 0];
  if (src.videoWidth !== undefined) return [src.videoWidth | 0, src.videoHeight | 0];
  if (src.naturalWidth !== undefined) return [src.naturalWidth | 0, src.naturalHeight | 0];
  return [src.width | 0, src.height | 0];
}

async function runInference(source, pass) {
  const rect = pass.rect;
  if (state.inWorker && state.engine && !state.engine.dead) {
    try {
      if (state.engine.prep && typeof createImageBitmap === "function") {
        let bmp = null;
        try { bmp = await createImageBitmap(source); } catch (e) { bmp = null; }
        if (bmp) {
          const m = await state.engine.run({ bitmap: bmp, rect }, [bmp], 60000);
          return { data: m.data, dims: m.dims, inferMs: m.inferMs, prepMs: m.prepMs };
        }
      }
      // repli : pré-traitement ici, tampons alternés transférés au worker
      const t0 = performance.now();
      const buf = state.inputs[state.inputTurn] && state.inputs[state.inputTurn].byteLength ? state.inputs[state.inputTurn] : new Float32Array(3 * S * S);
      prepMain(source, rect, buf);
      const prepMs = performance.now() - t0;
      const m = await state.engine.run({ input: buf.buffer, rect }, [buf.buffer], 60000);
      state.inputs[state.inputTurn] = new Float32Array(m.input); state.inputTurn ^= 1;
      return { data: m.data, dims: m.dims, inferMs: m.inferMs, prepMs };
    } catch (e) {
      // le worker a échoué : bascule définitive sur le fil principal
      console.warn("OeilRecog : worker abandonné, calcul sur le fil principal.", e);
      state.engine && state.engine.terminate(); state.inWorker = false;
      await ensureMainSession();
    }
  }
  const t0 = performance.now();
  const buf = state.inputs[0] && state.inputs[0].byteLength ? state.inputs[0] : (state.inputs[0] = new Float32Array(3 * S * S));
  prepMain(source, rect, buf);
  const t1 = performance.now();
  const out = await state.session.run({ images: new root.ort.Tensor("float32", buf, [1, 3, S, S]) });
  const t2 = performance.now();
  return { data: out.output0.data, dims: out.output0.dims, inferMs: t2 - t1, prepMs: t1 - t0 };
}

async function ensureMainSession() {
  if (state.session) return;
  await loadOrtMain();
  const ort = root.ort;
  ort.env.wasm.wasmPaths = ORT_BASE;
  ort.env.wasm.numThreads = state.threads;
  try {
    state.session = await ort.InferenceSession.create(state.bytes, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
  } catch (e) {
    throw new Error("Impossible de préparer le modèle sur ce téléphone (" + (e.message || e) + ").");
  }
}

const api = {
  backend: "",
  classes: 0,
  inWorker: false,
  mirror: false,          // vrai pour la caméra frontale affichée en miroir : inverse gauche/droite
  stats: state.stats,

  init(opts) {
    if (state.initPromise) return state.initPromise;
    opts = opts || {};
    const prog = (p, l) => { try { opts.onProgress && opts.onProgress(p, l); } catch (e) {} };
    state.tiling = opts.tiling !== false;
    state.initPromise = (async () => {
      const base = opts.modelBase || root.OEIL_MODEL_BASE || DEFAULT_BASE;
      const isolated = !!root.crossOriginIsolated;
      state.threads = isolated ? Math.min(4, (root.navigator && navigator.hardwareConcurrency) || 2) : 1;
      prog(0, "Chargement des libellés…");
      let L;
      try { L = JSON.parse(new TextDecoder().decode(await cachedFetch(base + "labels.json"))); }
      catch (e) { throw new Error("Libellés introuvables : " + (e.message || e)); }
      setLabels(L);
      api.classes = LABELS.length;
      prog(1, "Téléchargement du modèle…");
      state.bytes = await cachedFetch(base + "yoloe-pf.onnx", p => prog(p, "Téléchargement du modèle " + p + " %"), MODEL_SIZE_HINT);
      prog(99, "Préparation du modèle…");
      // 1) Web Worker (n'immobilise pas l'interface), 2) repli sur le fil principal
      let workerErr = null;
      if (opts.worker !== false && typeof Worker !== "undefined" && typeof Blob !== "undefined") {
        const eng = new WorkerEngine();
        try {
          await eng.init(state.bytes, state.threads, 120000);
          state.engine = eng; state.inWorker = true; state.inputs = [new Float32Array(3 * S * S), new Float32Array(3 * S * S)];
        } catch (e) { workerErr = e; eng.terminate(); console.warn("OeilRecog : worker indisponible, repli sur le fil principal.", e); }
      }
      if (!state.inWorker) {
        state.inputs = [new Float32Array(3 * S * S)];
        await ensureMainSession();
        try {   // première passe à blanc (compilation) pour que la première vraie image soit rapide
          const warm = new Float32Array(3 * S * S).fill(GRAY);
          await state.session.run({ images: new root.ort.Tensor("float32", warm, [1, 3, S, S]) });
        } catch (e) { throw new Error("Le modèle ne fonctionne pas sur cet appareil (" + (e.message || e) + ")."); }
      }
      api.inWorker = state.inWorker;
      api.backend = "CPU×" + state.threads;
      api.workerError = workerErr ? String(workerErr.message || workerErr) : "";
      state.ready = true;
      prog(100, "Prêt");
      return { backend: api.backend, classes: api.classes };
    })();
    state.initPromise.catch(() => { state.initPromise = null; });   // permet « Réessayer »
    return state.initPromise;
  },

  async detect(source) {
    if (!state.ready) throw new Error("La reconnaissance n'est pas encore prête.");
    // une seule analyse à la fois : on attend la précédente
    while (state.busy) { try { await state.busy; } catch (e) {} }
    let release; state.busy = new Promise(r => (release = r));
    try {
      const t0 = performance.now();
      const [W, H] = sourceSize(source);
      if (!W || !H) return { ms: 0, objects: state.lastObjects, gone: [] };
      if (W !== state.W || H !== state.H) {          // nouvelle caméra / rotation : on repart de zéro
        state.W = W; state.H = H; state.tracker.reset(); state.ctx = new ContextMemory();
        state.sched = makeSchedule(W, H, state.tiling); state.schedI = 0;
      }
      const pass = state.sched[state.schedI % state.sched.length]; state.schedI++;
      pass.scale = passScale(pass);
      let r;
      try { r = await runInference(source, pass); }
      catch (e) { throw new Error("Analyse de l'image impossible : " + (e.message || e)); }
      const t1 = performance.now();
      const dims = r.dims, N = dims[1], ST = dims[2];
      const tr = state.tracker;
      const { dets, context } = decode(r.data, N, ST, pass, W, H, l => tr.faBump(l));
      const clusters = mergeDetections(dets);
      const hard = state.sched.length > 1 ? state.sched.length * 2 + 1 : CFG.hardMissFrames;
      const res = tr.update(clusters, pass, W, H, hard);
      state.ctx.update(context);
      const objects = res.tracks.map(t => describeTrack(t, W, H, tr.frame, api.mirror))
        .sort((a, b) => b.priority - a.priority || b.score - a.score);
      state.lastObjects = objects;
      state.lastScene = buildScene(objects, state.ctx.list());
      const ms = Math.round(performance.now() - t0);
      const st = state.stats;
      st.frames++; st.lastMs = ms; st.inferMs = Math.round(r.inferMs); st.prepMs = Math.round(r.prepMs || 0);
      st.postMs = Math.round(performance.now() - t1); st.avgMs = st.avgMs ? Math.round(st.avgMs * 0.8 + ms * 0.2) : ms;
      st.pass = pass.kind; st.raw = dets.length; st.clusters = clusters.length;
      return { ms, objects, gone: res.gone };
    } finally { state.busy = null; release(); }
  },

  scene() { return state.lastScene; },

  reset() {
    state.tracker.reset(); state.ctx = new ContextMemory(); state.schedI = 0; state.W = state.H = 0;
    state.lastObjects = []; state.lastScene = { key: "", items: [], context: [] };
  },

  setOptions(o) { if (o && "tiling" in o) { state.tiling = !!o.tiling; state.W = state.H = 0; } if (o && "mirror" in o) api.mirror = !!o.mirror; },

  // Fonctions pures, pour les tests
  _pure: { iou, containment, absorbParts, partOwner, familyOf, famInfo, displayFr, decode, mergeDetections, Tracker, describeTrack, buildScene,
    makeSchedule, setLabels, isContextLabel, isIgnored, ContextMemory, CFG, FAMILIES }
};

root.OeilRecog = api;
if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
