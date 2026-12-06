/* Œil v2 — voice.js — window.OeilVoice
 * Annonces vocales en français : phrases naturelles (articles, élision, accords,
 * nombres en lettres), logique d'annonce (auto / nouveautés / silence), anti-répétition
 * par piste, alertes prioritaires, sons courts spatialisés (Web Audio), vibrations,
 * choix de la meilleure voix française et contournement des pièges des navigateurs.
 * Script classique, sans dépendance. Aucune exception ne doit remonter à l'appelant.
 */
(function (root) {
  "use strict";

  var HAS_WIN = typeof window !== "undefined";
  var NAV = typeof navigator !== "undefined" ? navigator : null;
  var DOC = typeof document !== "undefined" ? document : null;
  function synth() { try { return HAS_WIN && window.speechSynthesis ? window.speechSynthesis : null; } catch (e) { return null; } }
  var clock = function () { return Date.now(); };
  function now() { return clock(); }
  function safe(fn) { return function () { try { return fn.apply(this, arguments); } catch (e) { try { console.warn("[OeilVoice]", e); } catch (_) {} } }; }

  /* ======================================================================
   * 1. LANGUE FRANÇAISE
   * ==================================================================== */
  var UNITS = ["zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix",
    "onze", "douze", "treize", "quatorze", "quinze", "seize", "dix-sept", "dix-huit", "dix-neuf"];
  var TENS = ["", "", "vingt", "trente", "quarante", "cinquante", "soixante"];

  function below100(n) {
    if (n < 20) return UNITS[n];
    if (n < 70) {
      var t = Math.floor(n / 10), u = n % 10;
      return TENS[t] + (u === 0 ? "" : u === 1 ? " et un" : "-" + UNITS[u]);
    }
    if (n < 80) return n === 71 ? "soixante et onze" : "soixante-" + UNITS[n - 60];
    if (n === 80) return "quatre-vingts";
    return "quatre-vingt-" + UNITS[n - 80];
  }
  function below1000(n, final) {
    var h = Math.floor(n / 100), r = n % 100, s;
    if (h === 0) return below100(r);
    s = h === 1 ? "cent" : UNITS[h] + " cent" + (r === 0 && final ? "s" : "");
    if (r) s += " " + below100(r);
    else if (!final && h > 1) s = UNITS[h] + " cent";
    return s;
  }
  /** Nombre en lettres (orthographe traditionnelle). g="f" accorde « un » en « une ». */
  function numberWords(n, g) {
    n = Math.floor(Math.abs(Number(n) || 0));
    if (n >= 1e6) return String(n);
    var s;
    if (n < 1000) s = below1000(n, true);
    else {
      var k = Math.floor(n / 1000), r = n % 1000;
      s = (k === 1 ? "mille" : below1000(k, false) + " mille").replace(/quatre-vingts mille/, "quatre-vingt mille");
      if (r) s += " " + below1000(r, true);
    }
    if (g === "f") s = s.replace(/(^|[ -])un$/, "$1une");
    return s;
  }

  // h aspiré (pas d'élision : « le hibou ») — préfixes et mots exacts
  var H_ASPIRE_PREFIX = ["hach", "haie", "haill", "hall", "hamac", "hamburg", "hameau", "hamster", "hanche",
    "hand", "hangar", "hanneton", "hareng", "haricot", "harnais", "harpe", "hasard", "hauss", "haut", "havre",
    "hayon", "hérisson", "héron", "hêtre", "hibou", "hiboux", "hippie", "hobby", "hockey", "homard", "hongr",
    "honte", "hoquet", "hors", "hotte", "hot-dog", "hotdog", "houblon", "houle", "houppe", "housse", "houx",
    "hublot", "huée", "huit", "hurl", "hussard", "hutte", "harfang", "harengs", "hard", "hippy", "hit", "hockeyeur"];
  var H_ASPIRE_EXACT = ["héros", "halte", "hall", "hâte", "haine", "halo", "hache", "huche", "huppe", "hune", "hutte"];
  var VOWEL_EXCEPT = ["onze", "ouistiti", "oui", "uhlan", "ouate"];
  function firstWord(s) { return String(s || "").trim().toLowerCase().split(/[ ]/)[0]; }
  /** Vrai si le mot commence par un son voyelle (élision : l', d'). */
  function elides(s) {
    var w = firstWord(s);
    if (!w) return false;
    var c = w.charAt(0);
    if (VOWEL_EXCEPT.indexOf(w) >= 0) return false;
    if ("aeiouàâäéèêëîïôöùûüœæ".indexOf(c) >= 0) return true;
    if (c === "h") {
      if (/^haltér/.test(w)) return true;
      if (H_ASPIRE_EXACT.indexOf(w) >= 0) return false;
      for (var i = 0; i < H_ASPIRE_PREFIX.length; i++) if (w.indexOf(H_ASPIRE_PREFIX[i]) === 0) return false;
      return true;
    }
    return false;
  }
  /** Mot employé seulement au pluriel (lunettes, toilettes, algues…). */
  function pluralOnly(fr) {
    if (!fr || fr.s !== fr.p) return false;
    var w = firstWord(fr.s);
    return w.indexOf("-") < 0 && w.length > 4 && /(es|ts)$/.test(w);
  }
  /** Normalise un nom au format du contrat {s,p,g} (accepte aussi [s,p,g] ou une chaîne). */
  function normFr(fr) {
    if (!fr) return { s: "objet", p: "objets", g: "m" };
    if (Array.isArray(fr)) fr = { s: fr[0], p: fr[1], g: fr[2] };
    if (typeof fr === "string") fr = { s: fr, p: fr, g: "m" };
    var s = String(fr.s || fr.p || "objet").trim();
    var p = String(fr.p || "").trim();
    if (!p) p = /[sxz]$/.test(s) ? s : s + "s";
    return { s: s, p: p, g: fr.g === "f" ? "f" : "m" };
  }
  /** Groupe nominal. mode : "indef" (un, une, deux…), "def" (le, la, l', les deux…), "bare". */
  function np(frIn, n, mode, other) {
    var fr = normFr(frIn), f = fr.g === "f", po = pluralOnly(fr);
    n = Math.max(1, Math.floor(n || 1));
    mode = mode || "indef";
    if (mode === "bare") return n === 1 ? fr.s : numberWords(n, fr.g) + " " + fr.p;
    if (mode === "def") {
      if (n === 1) {
        if (po) return "les " + fr.p;
        return elides(fr.s) ? "l'" + fr.s : (f ? "la " : "le ") + fr.s;
      }
      return "les " + numberWords(n, fr.g) + " " + fr.p;
    }
    if (n === 1) {
      if (po) return (other ? "d'autres " : "des ") + fr.p;
      if (other) return (f ? "une autre " : "un autre ") + fr.s;
      return (f ? "une " : "un ") + fr.s;
    }
    return numberWords(n, fr.g) + (other ? " autres " : " ") + fr.p;
  }
  /** Accord d'un adjectif / participe régulier (parti, proche, visible…). */
  function agree(base, g, plural) {
    var s = base;
    if (g === "f" && !/e$/.test(s)) s += "e";
    if (plural && !/[sx]$/.test(s)) s += "s";
    return s;
  }
  function listJoin(parts) {
    parts = parts.filter(Boolean);
    if (parts.length <= 1) return parts[0] || "";
    return parts.slice(0, -1).join(", ") + " et " + parts[parts.length - 1];
  }
  function cap(s) { s = String(s || ""); return s.charAt(0).toUpperCase() + s.slice(1); }
  function sentence(s) { s = cap(String(s || "").trim()); if (!s) return ""; return /[.!?…]$/.test(s) ? s : s + "."; }

  var ZONE_ORDER = ["gauche", "centre", "droite"];
  var ZONE_WORDS = { gauche: "à gauche", centre: "devant vous", droite: "à droite" };
  function normZone(z) {
    z = String(z || "").toLowerCase();
    if (z === "left" || z === "g") return "gauche";
    if (z === "right" || z === "d") return "droite";
    if (z === "gauche" || z === "droite") return z;
    return "centre";
  }
  function zoneList(zones) {
    var set = {};
    (Array.isArray(zones) ? zones : [zones]).forEach(function (z) { if (z != null) set[normZone(z)] = 1; });
    return ZONE_ORDER.filter(function (z) { return set[z]; });
  }
  function zoneWords(zones) {
    var zs = zoneList(zones);
    if (!zs.length) return "";
    if (zs.length === 3) return "un peu partout";
    return listJoin(zs.map(function (z) { return ZONE_WORDS[z]; }));
  }

  var HUMANS = ["personne", "homme", "femme", "enfant", "garçon", "fille", "bébé", "piéton", "piétonne",
    "cycliste", "adulte", "passant", "passante", "adolescent", "adolescente", "joueur", "joueuse", "policier",
    "policière", "bambin", "nourrisson", "écolier", "écolière", "touriste", "vieil homme", "vieille femme"];
  // obstacles fixes (priorité 3 mais immobiles) : on dit « n'est plus en vue », jamais « est parti »
  var STATIC_OBSTACLES = ["escalier", "escalator", "porte", "portail", "poteau", "barrière", "cône de signalisation",
    "bordure de trottoir", "trou", "marche", "mur", "pilier", "borne", "plot", "arbre", "lampadaire", "colonne", "grille"];
  function isMobile(fr, priority) { return (priority | 0) >= 3 && STATIC_OBSTACLES.indexOf(normFr(fr).s.toLowerCase()) < 0; }
  function isHuman(fr) { var s = normFr(fr).s.toLowerCase(); return HUMANS.indexOf(s) >= 0; }

  // Variantes tournantes (déterministes, sans fantaisie)
  var variantCounters = {};
  function variant(key, n) { var c = variantCounters[key] || 0; variantCounters[key] = c + 1; return c % n; }

  /* ---------- Items : regroupement des objets par nom et par zone ---------- */
  function labelKey(fr) { return normFr(fr).s.toLowerCase(); }

  /** Objets suivis -> items {fr,count,zones,near,priority,eachSide}, un item par (nom, zone),
   *  fusionnés en « un peu partout » (3 zones) ou « de chaque côté » (gauche = droite). */
  function groupObjects(objects) {
    var by = {}, order = [];
    (objects || []).forEach(function (o) {
      if (!o || !o.fr) return;
      var k = labelKey(o.fr), z = normZone(o.zone);
      if (!by[k]) { by[k] = { fr: normFr(o.fr), zones: {} }; order.push(k); }
      var e = by[k].zones[z] || (by[k].zones[z] = { count: 0, near: false, priority: 0 });
      e.count++; e.near = e.near || !!o.near; e.priority = Math.max(e.priority, o.priority | 0);
    });
    var items = [];
    order.forEach(function (k) {
      var L = by[k], zs = ZONE_ORDER.filter(function (z) { return L.zones[z]; });
      var tot = 0, near = false, pr = 0;
      zs.forEach(function (z) { tot += L.zones[z].count; near = near || L.zones[z].near; pr = Math.max(pr, L.zones[z].priority); });
      if (zs.length === 3) {
        items.push({ fr: L.fr, count: tot, zones: zs, near: near, priority: pr });
      } else if (zs.length === 2 && zs[0] === "gauche" && zs[1] === "droite" && L.zones.gauche.count === L.zones.droite.count) {
        items.push({ fr: L.fr, count: L.zones.gauche.count, zones: zs, near: near, priority: pr, eachSide: true });
      } else {
        zs.forEach(function (z) { var e = L.zones[z]; items.push({ fr: L.fr, count: e.count, zones: [z], near: e.near, priority: e.priority }); });
      }
    });
    return items;
  }
  function normItems(items) {
    return (items || []).filter(function (it) { return it && it.fr; }).map(function (it) {
      return { fr: normFr(it.fr), count: Math.max(1, it.count | 0 || 1), zones: zoneList(it.zones || it.zone || []),
        near: !!it.near, priority: it.priority | 0, eachSide: !!it.eachSide };
    });
  }
  function importance(a, b) {
    return (b.priority - a.priority) || ((b.near ? 1 : 0) - (a.near ? 1 : 0)) || (b.count - a.count);
  }
  function zoneRank(it) { return (it.eachSide || it.zones.length !== 1) ? -1 : ZONE_ORDER.indexOf(it.zones[0]); }
  function itemNP(it) { return np(it.fr, it.count, "indef") + (it.near ? " tout près" : ""); }
  function itemWithZone(it) {
    if (it.eachSide) return itemNP(it) + " de chaque côté";
    var z = zoneWords(it.zones);
    return itemNP(it) + (z ? " " + z : "");
  }
  function othersSentence(rest) {
    if (rest <= 0) return "";
    return rest === 1 ? "Et un autre objet." : "Et " + numberWords(rest, "m") + " autres objets.";
  }
  /** Phrases « par zone » : « À gauche, une personne et un vélo. Devant vous, deux voitures. » */
  function zoneSentences(sel, maxPer) {
    var out = [];
    // objets répartis sur plusieurs zones, regroupés par expression : « Un peu partout, six personnes et trois vélos. »
    var multi = sel.filter(function (it) { return zoneRank(it) < 0; }), byZ = {}, zorder = [];
    multi.forEach(function (it) {
      var zw = it.eachSide ? "de chaque côté" : zoneWords(it.zones);
      if (!byZ[zw]) { byZ[zw] = []; zorder.push(zw); }
      byZ[zw].push(it);
    });
    zorder.forEach(function (zw) {
      var grp = byZ[zw];
      if (grp.length === 1) { out.push(sentence(itemWithZone(grp[0]))); return; }
      for (var i = 0; i < grp.length; i += maxPer)
        out.push(sentence((i === 0 ? cap(zw) : "Toujours " + zw) + ", " + listJoin(grp.slice(i, i + maxPer).map(itemNP))));
    });
    ZONE_ORDER.forEach(function (z) {
      var inZone = sel.filter(function (it) { return zoneRank(it) >= 0 && it.zones[0] === z; });
      for (var j = 0; j < inZone.length; j += maxPer) {
        var head = j === 0 ? cap(ZONE_WORDS[z]) : "Toujours " + ZONE_WORDS[z];
        out.push(sentence(head + ", " + listJoin(inZone.slice(j, j + maxPer).map(itemNP))));
      }
    });
    return out;
  }
  /** Résumé court d'une scène. opts : {max:6, prefix:true} */
  function summarize(items, opts) {
    opts = opts || {};
    var max = opts.max || 6, maxPer = 4;
    items = normItems(items).sort(importance);
    if (!items.length) return "";
    var sel = items.slice(0, max), rest = 0;
    items.slice(max).forEach(function (it) { rest += it.eachSide ? it.count * 2 : it.count; });
    sel = sel.map(function (it, i) { it._i = i; return it; })
      .sort(function (a, b) { return (zoneRank(a) - zoneRank(b)) || (a._i - b._i); });
    var perZone = {};
    sel.forEach(function (it) { var r = zoneRank(it); if (r >= 0) perZone[r] = (perZone[r] || 0) + 1; });
    var crowded = Object.keys(perZone).some(function (k) { return perZone[k] > 1; });
    var text;
    if (sel.length <= maxPer && !crowded) {
      // forme en ligne : ce qui compte (personnes, véhicules…) d'abord, chacun dans l'ordre gauche → droite
      var tier = function (it) { return it.priority >= 2 ? 0 : 1; };
      var inline = sel.slice().sort(function (a, b) { return (tier(a) - tier(b)) || (zoneRank(a) - zoneRank(b)) || (a._i - b._i); });
      var body = listJoin(inline.map(itemWithZone));
      var pre = opts.prefix === false ? 0 : variant("summary", 3);
      text = sentence((pre === 1 ? "je vois " : pre === 2 ? "il y a " : "") + body);
    } else {
      text = zoneSentences(sel, maxPer).join(" ");
    }
    var o = othersSentence(rest);
    return o ? text + " " + o : text;
  }
  /** Phrase de contexte (scene.context : chaîne, {fr}, {s,p,g}, [s,p,g] ou tableau de ceux-ci). */
  function contextSentence(ctx) {
    if (ctx == null || ctx === "") return "";
    if (Array.isArray(ctx) && ctx.length && typeof ctx[0] !== "string") ctx = ctx[0];
    if (Array.isArray(ctx) && ctx.length === 3 && (ctx[2] === "m" || ctx[2] === "f")) ctx = { s: ctx[0], p: ctx[1], g: ctx[2] };
    else if (Array.isArray(ctx)) ctx = ctx[0];
    if (typeof ctx === "string") {
      var t = ctx.trim();
      if (!t) return "";
      if (/[.!?]$/.test(t) || /^(il|elle|on|je|vous|c'est|nous)\b/i.test(t)) return sentence(t);
      if (/^(un|une|des|le|la|les|l')[ ']/i.test(t)) return sentence("on dirait " + t);
      return sentence("Contexte : " + t);
    }
    var fr = ctx.fr || (ctx.s ? ctx : null);
    if (!fr) return ctx.label ? contextSentence(String(ctx.label)) : "";
    var g = normFr(fr);
    return sentence("on dirait " + np(g, 1, "indef"));
  }
  /** Description complète : contexte, personnes, puis le reste par zone. */
  function describeText(scene, fallbackObjects) {
    scene = scene || {};
    var items = Array.isArray(scene.items) && scene.items.length ? normItems(scene.items)
      : (fallbackObjects && fallbackObjects.length ? normItems(groupObjects(fallbackObjects)) : []);
    var out = [], ctx = contextSentence(scene.context);
    if (ctx) out.push(ctx);
    if (!items.length) { out.push("Je ne reconnais rien pour l'instant."); return out.join(" "); }
    items.sort(importance);
    var max = 12, sel = items.slice(0, max), rest = 0;
    items.slice(max).forEach(function (it) { rest += it.eachSide ? it.count * 2 : it.count; });
    var people = sel.filter(function (it) { return isHuman(it.fr); });
    var things = sel.filter(function (it) { return !isHuman(it.fr); })
      .map(function (it, i) { it._i = i; return it; })
      .sort(function (a, b) { return (zoneRank(a) - zoneRank(b)) || (a._i - b._i); });
    if (people.length) {
      people.sort(function (a, b) { return (zoneRank(a) - zoneRank(b)) || importance(a, b); });
      for (var i = 0; i < people.length; i += 4)
        out.push(sentence((i === 0 ? "je vois " : "aussi ") + listJoin(people.slice(i, i + 4).map(itemWithZone))));
    }
    if (things.length) {
      if (!people.length && things.length <= 3 && things.every(function (it) { return zoneRank(it) >= 0; }) &&
          new Set(things.map(zoneRank)).size === things.length)
        out.push(sentence("je vois " + listJoin(things.map(itemWithZone))));
      else out = out.concat(zoneSentences(things, 4));
    }
    var o = othersSentence(rest);
    if (o) out.push(o);
    return out.join(" ");
  }
  /** « Nouveau : un chien à droite. » ; entries = [{fr,count,zone,near,other}] */
  function newText(entries) {
    entries = entries.filter(Boolean);
    if (!entries.length) return "";
    var parts = entries.map(function (e) {
      var z = e.eachSide ? "de chaque côté" : zoneWords(e.zones || e.zone);
      return { np: np(e.fr, e.count, "indef", e.other) + (e.near ? " tout près" : ""), z: z, n: e.count };
    });
    if (parts.length === 1 && variant("new", 2) === 1) {
      var p = parts[0], plural = p.n > 1 || pluralOnly(normFr(entries[0].fr));
      return sentence(p.np + (plural ? " viennent d'apparaître" : " vient d'apparaître") + (p.z ? " " + p.z : ""));
    }
    return "Nouveau : " + listJoin(parts.map(function (p) { return p.np + (p.z ? " " + p.z : ""); })) + ".";
  }
  /** « La voiture est partie. » ; entries = [{fr,count,remaining,mobile}] */
  function goneText(entries) {
    entries = entries.filter(Boolean);
    if (!entries.length) return "";
    var out = [];
    [true, false].forEach(function (mobile) {
      var grp = entries.filter(function (e) { return !!e.mobile === mobile; });
      if (!grp.length) return;
      var plural = grp.length > 1 || grp[0].count > 1 || pluralOnly(normFr(grp[0].fr));
      var g = grp.every(function (e) { return normFr(e.fr).g === "f"; }) ? "f" : "m";
      var subj = listJoin(grp.map(function (e) { return np(e.fr, e.count, e.remaining > 0 ? "indef" : "def"); }));
      var v;
      if (mobile) v = variant("gone-m", 3) === 2 ? (plural ? " ne sont plus là" : " n'est plus là")
        : (plural ? " sont " : " est ") + agree("parti", g, plural);
      else v = variant("gone-s", 2) === 1 ? (plural ? " ne sont plus " : " n'est plus ") + agree("visible", g, plural)
        : (plural ? " ne sont plus en vue" : " n'est plus en vue");
      out.push(sentence(subj + v));
    });
    return out.join(" ");
  }
  /** « Attention, vélo proche à gauche. » ; entries = [{fr,count,zone}] */
  function dangerText(entries) {
    entries = entries.filter(Boolean);
    if (!entries.length) return "";
    return "Attention, " + listJoin(entries.map(function (e) {
      var fr = normFr(e.fr), n = e.count || 1, plural = n > 1 || pluralOnly(fr);
      var z = zoneWords(e.zones || e.zone);
      return np(fr, n, "bare") + " " + agree("proche", fr.g, plural) + (z ? " " + z : "");
    })) + ".";
  }

  /* ======================================================================
   * 2. RÉGLAGES (persistés)
   * ==================================================================== */
  var STORE_KEY = "oeil.voice.v2";
  var DEFAULTS = { mode: "auto", rate: 1.1, voiceURI: "", spatial: true, earcons: true, haptics: true };
  var settings = {};
  Object.keys(DEFAULTS).forEach(function (k) { settings[k] = DEFAULTS[k]; });
  function sanitize(p) {
    var o = {};
    if (!p || typeof p !== "object") return o;
    if (p.mode === "auto" || p.mode === "nouveautes" || p.mode === "silence") o.mode = p.mode;
    if (p.mode === "nouveautés") o.mode = "nouveautes";
    if (p.rate != null && isFinite(+p.rate)) o.rate = Math.min(1.6, Math.max(0.8, +p.rate));
    if (typeof p.voiceURI === "string") o.voiceURI = p.voiceURI;
    ["spatial", "earcons", "haptics"].forEach(function (k) { if (typeof p[k] === "boolean") o[k] = p[k]; });
    return o;
  }
  function load() {
    try {
      var raw = HAS_WIN && window.localStorage ? window.localStorage.getItem(STORE_KEY) : null;
      if (raw) { var s = sanitize(JSON.parse(raw)); Object.keys(s).forEach(function (k) { settings[k] = s[k]; }); }
    } catch (e) {}
  }
  function save() {
    try { if (HAS_WIN && window.localStorage) window.localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (e) {}
  }

  /* ======================================================================
   * 3. VOIX : choix de la meilleure voix française
   * ==================================================================== */
  var GOOD_NAMES = /(amélie|amelie|thomas|audrey|aurélie|aurelie|marie|hortense|julie|denise|henri|eloise|éloïse|vivienne|remy|rémy|celeste|céleste|claude|jacqueline|virginie|paul|sylvie|antoine|jean|charlotte|alain|brigitte|coralie|jérôme|jerome|yves|chantal|nicolas)/i;
  function voiceScore(v) {
    var lang = String(v.lang || "").toLowerCase().replace("_", "-"), name = String(v.name || "");
    if (lang.indexOf("fr") !== 0) return -1;
    var s = 10;
    if (lang === "fr-fr") s += 6; else if (/fr-(be|ch|ca)/.test(lang)) s += 3;
    if (/premium/i.test(name)) s += 9;
    if (/enhanced|améliorée|amelioree|neural|natural|naturel/i.test(name)) s += 7;
    if (/google/i.test(name)) s += 5;
    if (GOOD_NAMES.test(name)) s += 3;
    if (v.localService) s += 3;
    if (/compact|espeak|e-speak|mbrola|pico/i.test(name)) s -= 6;
    if (/(grandma|grandpa|eddy|flo|reed|rocko|sandy|shelley|bad news|bells|boing|bubbles|cellos|jester|organ|superstar|trinoids|whisper|wobble|zarvox|albert|bahh)/i.test(name)) s -= 12;
    if (v["default"]) s += 1;
    return s;
  }
  var voiceCache = [];
  function refreshVoices() {
    var S = synth(), all = [];
    try { all = S && S.getVoices ? S.getVoices() || [] : []; } catch (e) { all = []; }
    voiceCache = Array.prototype.slice.call(all).filter(function (v) { return voiceScore(v) >= 0; })
      .sort(function (a, b) { return voiceScore(b) - voiceScore(a); });
    return voiceCache;
  }
  function pickVoice() {
    if (!voiceCache.length) refreshVoices();
    if (settings.voiceURI) {
      for (var i = 0; i < voiceCache.length; i++) if (voiceCache[i].voiceURI === settings.voiceURI) return voiceCache[i];
    }
    return voiceCache[0] || null;
  }
  function voicesPublic() {
    refreshVoices();
    var best = voiceCache[0];
    return voiceCache.map(function (v) {
      var label = String(v.name || "").replace(/\s*\((fr|french|français)[^)]*\)\s*/ig, " ").trim() || v.name;
      return { voiceURI: v.voiceURI, name: v.name, lang: v.lang, local: !!v.localService,
        "default": !!v["default"], recommended: v === best, score: voiceScore(v),
        label: label + " — " + v.lang + (v.localService ? "" : " (en ligne)") };
    });
  }

  /* ======================================================================
   * 4. SONS COURTS (earcons) et VIBRATIONS
   * ==================================================================== */
  var actx = null;
  function audioCtx(create) {
    try {
      if (!actx && create) {
        var AC = HAS_WIN && (window.AudioContext || window.webkitAudioContext);
        if (AC) actx = new AC();
      }
      return actx;
    } catch (e) { return null; }
  }
  var PAN = { gauche: -0.85, centre: 0, droite: 0.85 };
  var EARCONS = {
    nouveau: { notes: [[660, 0, 0.07], [880, 0.08, 0.09]], type: "sine", gain: 0.2 },
    parti: { notes: [[700, 0, 0.07], [470, 0.08, 0.1]], type: "sine", gain: 0.16 },
    alerte: { notes: [[1050, 0, 0.06], [1050, 0.09, 0.06], [1050, 0.18, 0.08]], type: "triangle", gain: 0.3 },
    resume: { notes: [[523, 0, 0.06]], type: "sine", gain: 0.12 }
  };
  /** Joue un son court, panoramiqué selon la zone. Retourne sa durée en ms (0 si rien). */
  function playEarcon(kind, zone) {
    try {
      if (!settings.earcons) return 0;
      var c = audioCtx(false), def = EARCONS[kind];
      if (!c || !def || c.state === "closed") return 0;
      if (c.state === "suspended" && c.resume) { try { c.resume(); } catch (e) {} }
      var t0 = c.currentTime + 0.02, out = c.destination, end = 0;
      var pan = settings.spatial ? (PAN[normZone(zone)] || 0) : 0;
      if (pan && c.createStereoPanner) { var p = c.createStereoPanner(); p.pan.value = pan; p.connect(c.destination); out = p; }
      def.notes.forEach(function (n) {
        var o = c.createOscillator(), g = c.createGain();
        o.type = def.type; o.frequency.value = n[0];
        g.gain.setValueAtTime(0.0001, t0 + n[1]);
        g.gain.exponentialRampToValueAtTime(def.gain, t0 + n[1] + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + n[1] + n[2]);
        o.connect(g); g.connect(out);
        o.start(t0 + n[1]); o.stop(t0 + n[1] + n[2] + 0.02);
        end = Math.max(end, n[1] + n[2]);
      });
      return Math.round(end * 1000) + 60;
    } catch (e) { return 0; }
  }
  /** Vibration : gauche = une impulsion courte, devant = une longue, droite = deux courtes. */
  var HAPTIC = { gauche: [90], centre: [260], droite: [90, 80, 90] };
  function vibrate(zone) {
    try { if (settings.haptics && NAV && typeof NAV.vibrate === "function") NAV.vibrate(HAPTIC[normZone(zone)] || [200]); } catch (e) {}
  }

  /* ======================================================================
   * 5. MOTEUR DE PAROLE : file de priorité, découpage, chien de garde
   * ==================================================================== */
  var queue = [];          // messages en attente {text, chunks, priority, kind, created, earcon, zone}
  var cur = null;          // message en cours
  var token = 0;           // invalide les rappels d'énoncés annulés
  var curUtter = null;     // garde une référence (Chrome libère sinon l'énoncé et perd onend)
  var watchdog = null, pumpTimer = null, keepAlive = null;
  var lastStart = 0, lastEnd = 0, lastCancel = 0;
  var hidden = false;
  var IS_ANDROID = NAV ? /android/i.test(NAV.userAgent || "") : false;
  var STALE_MS = { auto: 5000, nouveautes: 5000, danger: 3000 };

  /** Découpe en morceaux courts (Chrome Android coupe les longues phrases, Chrome bureau s'arrête vers 15 s). */
  function chunkText(text, maxLen) {
    maxLen = maxLen || 150;
    var sentences = String(text).match(/[^.!?…]+[.!?…]*\s*/g) || [String(text)];
    var chunks = [], buf = "";
    sentences.forEach(function (s) {
      s = s.trim(); if (!s) return;
      if (s.length > maxLen) {
        if (buf) { chunks.push(buf); buf = ""; }
        var parts = s.split(/,\s+/), b2 = "";
        parts.forEach(function (p, i) {
          var piece = p + (i < parts.length - 1 ? "," : "");
          if (b2 && (b2 + " " + piece).length > maxLen) { chunks.push(b2); b2 = piece; }
          else b2 = b2 ? b2 + " " + piece : piece;
        });
        if (b2) chunks.push(b2);
        return;
      }
      if (buf && (buf + " " + s).length > maxLen) { chunks.push(buf); buf = s; }
      else buf = buf ? buf + " " + s : s;
    });
    if (buf) chunks.push(buf);
    return chunks;
  }
  function notify(text) { try { if (typeof api.onSpeak === "function") api.onSpeak(text); } catch (e) {} }
  function clearTimers() {
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
  }
  function schedulePump(ms) {
    if (pumpTimer) clearTimeout(pumpTimer);
    pumpTimer = setTimeout(function () { pumpTimer = null; pump(); }, Math.max(0, ms || 0));
  }
  function enqueue(msg) {
    msg.text = String(msg.text || "").trim();
    if (!msg.text) return false;
    msg.created = now();
    msg.priority = Math.max(0, Math.min(3, msg.priority | 0));
    msg.chunks = chunkText(msg.text);
    msg.idx = 0;
    // un résumé remplace un résumé plus ancien encore en attente ; même texte = doublon
    queue = queue.filter(function (m) {
      if (m.text === msg.text) return false;
      if (msg.kind === m.kind && (msg.kind === "auto" || msg.kind === "describe" || msg.kind === "danger")) return false;
      return true;
    });
    if (cur && cur.text === msg.text && !msg.interrupt) return false;
    if (msg.interrupt || (cur && msg.priority >= 3 && cur.priority < 3)) {
      queue.unshift(msg);
      stopCurrent();
      schedulePump(90); // délai après cancel() : Safari / Chrome bloquent sinon le speak() suivant
    } else {
      queue.push(msg);
      queue.sort(function (a, b) { return (b.priority - a.priority) || (a.created - b.created); });
      if (queue.length > 6) queue.length = 6;
      if (!cur) schedulePump(0);
    }
    return true;
  }
  function stopCurrent() {
    token++;
    clearTimers();
    var had = !!cur;
    cur = null; curUtter = null;
    var S = synth();
    try { if (S && (had || S.speaking || S.pending)) { S.cancel(); lastCancel = now(); } } catch (e) {}
    api.speaking = false;
  }
  function stopAll() { queue = []; stopCurrent(); }
  function pump() {
    try {
      if (cur || hidden) return;
      var t = now();
      queue = queue.filter(function (m) { return !STALE_MS[m.kind] || t - m.created < STALE_MS[m.kind]; });
      if (!queue.length) return;
      var wait = 90 - (t - lastCancel);
      if (wait > 0) { schedulePump(wait); return; }
      cur = queue.shift();
      var my = ++token, msg = cur;
      notify(msg.text);
      lastStart = t;
      api.speaking = true;
      var pre = 0;
      if (msg.earcon) pre = playEarcon(msg.earcon, msg.zone);
      if (msg.vibrate) vibrate(msg.zone);
      if (pre) setTimeout(function () { if (my === token) speakChunk(msg, my); }, pre);
      else speakChunk(msg, my);
    } catch (e) { cur = null; api.speaking = false; }
  }
  function estimateMs(text) { return (String(text).length * 75) / (settings.rate || 1) + 400; }
  function finishChunk(msg, my) {
    if (my !== token) return;
    clearTimers();
    msg.idx++;
    if (msg.idx < msg.chunks.length && !hidden) { speakChunk(msg, my); return; }
    cur = null; curUtter = null; api.speaking = false; lastEnd = now();
    schedulePump(250);
  }
  function speakChunk(msg, my) {
    if (my !== token) return;
    var text = msg.chunks[msg.idx], S = synth();
    var U = HAS_WIN ? window.SpeechSynthesisUtterance : null;
    if (!S || !U) { // pas de synthèse : on garde le rythme pour les sous-titres
      watchdog = setTimeout(function () { finishChunk(msg, my); }, estimateMs(text));
      return;
    }
    try {
      var u = new U(text), v = pickVoice();
      u.lang = v && v.lang ? v.lang : "fr-FR";
      if (v) { try { u.voice = v; } catch (e) {} }
      u.rate = settings.rate; u.pitch = 1; u.volume = 1;
      u.onend = function () { finishChunk(msg, my); };
      u.onerror = function (ev) {
        if (my !== token) return;
        var err = ev && ev.error;
        if (err === "not-allowed") { msg.idx = msg.chunks.length; } // pas encore déverrouillé
        if (err && err !== "interrupted" && err !== "canceled" && err !== "not-allowed") {
          // moteur absent ou en échec : on garde le rythme (sous-titres lisibles, pas de rafale)
          clearTimers();
          var left = estimateMs(text) - (now() - startedAt);
          watchdog = setTimeout(function () { finishChunk(msg, my); }, Math.max(0, left));
          return;
        }
        finishChunk(msg, my);
      };
      curUtter = u;
      var startedAt = now();
      if (S.paused && S.resume) { try { S.resume(); } catch (e) {} }
      S.speak(u);
      // chien de garde : certains navigateurs n'émettent jamais onend
      watchdog = setTimeout(function () {
        if (my !== token) return;
        try { if (S.speaking) { S.cancel(); lastCancel = now(); } } catch (e) {}
        finishChunk(msg, my);
      }, estimateMs(text) * 2 + 3000);
      // Chrome bureau : relance périodique pour éviter l'arrêt silencieux des longs énoncés
      if (!IS_ANDROID && text.length > 100) {
        keepAlive = setInterval(function () {
          try { if (my === token && S.speaking && !S.paused) { S.pause(); S.resume(); } } catch (e) {}
        }, 10000);
      }
    } catch (e) { finishChunk(msg, my); }
  }

  /* ======================================================================
   * 6. LOGIQUE D'ANNONCE
   * ==================================================================== */
  var tracks = new Map();      // track -> {fr, zone, near, priority, announced, dangerAt, wasNear, lastSeen}
  var pendingNew = new Map();  // track -> objet apparu, pas encore annoncé
  var pendingGone = [];        // [{track, fr, priority, zone}]
  var told = null;             // comptes par nom au dernier résumé / delta annoncé
  var lastSummaryAt = 0, lastAutoAt = 0, lastDangerAt = 0;
  var sig = "", sigSince = 0, sigUpdates = 0;
  var lastObjects = [], lastScene = null, lastUpdateAt = 0, saidEmpty = true;
  var MIN_GAP = 2800, AFTER_END = 700;

  function countsOf(objects, minPr) {
    var c = {};
    objects.forEach(function (o) { if ((o.priority | 0) >= minPr) { var k = labelKey(o.fr); c[k] = (c[k] || 0) + 1; } });
    return c;
  }
  var labelPriority = {};   // priorité connue de chaque nom (y compris ceux qui viennent de disparaître)
  function priorityOf(objects) {
    objects.forEach(function (o) { var k = labelKey(o.fr); labelPriority[k] = Math.max(labelPriority[k] || 0, o.priority | 0); });
    return labelPriority;
  }
  function changeScore(a, b, pr) {
    var keys = {}, s = 0;
    Object.keys(a || {}).forEach(function (k) { keys[k] = 1; });
    Object.keys(b || {}).forEach(function (k) { keys[k] = 1; });
    Object.keys(keys).forEach(function (k) {
      var d = Math.abs(((a || {})[k] || 0) - ((b || {})[k] || 0));
      if (d) s += Math.min(d, 3) * ((pr[k] | 0) >= 2 ? 2 : 1);
    });
    return s;
  }
  function objectsFrom(result, scene) {
    if (result && Array.isArray(result.objects)) return result.objects.filter(function (o) { return o && o.fr; });
    if (scene && Array.isArray(scene.items)) { // pas d'objets : on reconstruit à partir du résumé
      var objs = [];
      scene.items.forEach(function (it, i) {
        var zs = zoneList(it.zones || []); if (!zs.length) zs = ["centre"];
        for (var n = 0; n < Math.max(1, it.count | 0); n++) objs.push({ track: "s" + i + "_" + n, fr: it.fr, zone: zs[n % zs.length], near: !!it.near, priority: it.priority | 0 });
      });
      return objs;
    }
    return [];
  }
  function canSpeakAuto(t) {
    return !cur && !queue.length && t - lastStart >= MIN_GAP && t - lastEnd >= AFTER_END;
  }
  function visibleCount(label, exceptTracks) {
    var n = 0;
    lastObjects.forEach(function (o) { if (labelKey(o.fr) === label && !(exceptTracks && exceptTracks.has(o.track))) n++; });
    return n;
  }
  /** Construit le texte des nouveautés / disparitions en attente (et les consomme). */
  function flushDelta(minPr) {
    var news = [], gones = [];
    pendingNew.forEach(function (o, tr) {
      var T = tracks.get(tr);
      if (!T || T.announced) return;
      if ((o.priority | 0) >= minPr) news.push(o);
    });
    pendingGone.forEach(function (g) { if ((g.priority | 0) >= minPr) gones.push(g); });
    // changement d'identifiant (même nom disparu + apparu) : on n'annonce ni l'un ni l'autre
    gones = gones.filter(function (g) {
      var k = labelKey(g.fr);
      for (var i = 0; i < news.length; i++) if (labelKey(news[i].fr) === k && normZone(news[i].zone) === normZone(g.zone)) {
        var tn = tracks.get(news[i].track); if (tn) tn.announced = true;
        news.splice(i, 1); return false;
      }
      return true;
    });
    pendingNew.clear(); pendingGone = [];
    news.forEach(function (o) { var T = tracks.get(o.track); if (T) T.announced = true; });
    if (!news.length && !gones.length) return null;
    // nouveautés : regroupées par (nom, zone), « un autre » si le même nom était déjà annoncé
    var newTracks = new Set(news.map(function (o) { return o.track; }));
    var groups = {}, gorder = [];
    news.forEach(function (o) {
      var k = labelKey(o.fr) + "|" + normZone(o.zone);
      if (!groups[k]) { groups[k] = { fr: o.fr, count: 0, zone: normZone(o.zone), near: false, priority: 0 }; gorder.push(k); }
      groups[k].count++; groups[k].near = groups[k].near || !!o.near; groups[k].priority = Math.max(groups[k].priority, o.priority | 0);
    });
    var newEntries = gorder.map(function (k) {
      var g = groups[k]; g.other = visibleCount(labelKey(g.fr), newTracks) > 0; return g;
    }).sort(importance).slice(0, 4);
    var gg = {}, gorder2 = [];
    gones.forEach(function (g) {
      var k = labelKey(g.fr);
      if (!gg[k]) { gg[k] = { fr: g.fr, count: 0, mobile: isMobile(g.fr, g.priority), remaining: visibleCount(k) }; gorder2.push(k); }
      gg[k].count++;
    });
    var goneEntries = gorder2.map(function (k) { return gg[k]; }).slice(0, 4);
    var text = [newText(newEntries), goneText(goneEntries)].filter(Boolean).join(" ");
    var zone = newEntries[0] ? newEntries[0].zone : (gones[0] ? gones[0].zone : "centre");
    return { text: text, earcon: newEntries.length ? "nouveau" : "parti", zone: zone };
  }

  var update = safe(function (result, scene) {
    var t = now();
    lastUpdateAt = t;
    var objects = objectsFrom(result, scene);
    lastObjects = objects;
    if (scene) lastScene = scene;
    var mode = settings.mode, seen = new Set();

    // --- mémoire des pistes
    objects.forEach(function (o) {
      var id = o.track != null ? o.track : labelKey(o.fr) + "@" + normZone(o.zone);
      o.track = id; seen.add(id);
      var T = tracks.get(id);
      if (!T) {
        T = { fr: normFr(o.fr), announced: false, dangerAt: 0, wasNear: false, firstSeen: t };
        tracks.set(id, T);
        if (o.isNew !== false) pendingNew.set(id, o);
      } else if (o.isNew && !T.announced) pendingNew.set(id, o);
      T.zone = normZone(o.zone); T.priority = o.priority | 0; T.lastSeen = t; T.fr = normFr(o.fr);
    });
    (result && Array.isArray(result.gone) ? result.gone : []).forEach(function (g) {
      if (!g) return;
      var T = tracks.get(g.track);
      if (pendingNew.has(g.track)) { pendingNew.delete(g.track); tracks.delete(g.track); return; }
      if (T && T.announced) pendingGone.push({ track: g.track, fr: g.fr || T.fr, priority: T.priority, zone: T.zone });
      tracks.delete(g.track);
    });
    tracks.forEach(function (T, id) { if (!seen.has(id) && t - (T.lastSeen || 0) > 30000) tracks.delete(id); });

    // --- alerte : objet prioritaire (3) proche, nouveau ou qui vient de s'approcher
    var dangers = [];
    objects.forEach(function (o) {
      var T = tracks.get(o.track);
      var near = !!o.near && (o.priority | 0) >= 3;
      if (near && (!T.wasNear) && t - T.dangerAt > 8000) { dangers.push(o); T.dangerAt = t; }
      T.wasNear = !!o.near;
    });
    if (dangers.length && t - lastDangerAt > 1500) {
      lastDangerAt = t;
      dangers.forEach(function (o) {
        var T = tracks.get(o.track), k = labelKey(o.fr);
        if (!T.announced && told) told[k] = (told[k] || 0) + 1; // déjà dit : pas de résumé redondant ensuite
        T.announced = true; pendingNew.delete(o.track);
      });
      var dg = {}, dorder = [];
      dangers.forEach(function (o) {
        var k = labelKey(o.fr) + "|" + normZone(o.zone);
        if (!dg[k]) { dg[k] = { fr: o.fr, count: 0, zone: normZone(o.zone) }; dorder.push(k); }
        dg[k].count++;
      });
      var dEntries = dorder.map(function (k) { return dg[k]; }).slice(0, 3);
      if (mode === "silence") { playEarcon("alerte", dEntries[0].zone); vibrate(dEntries[0].zone); }
      else enqueue({ text: dangerText(dEntries), priority: 3, kind: "danger", interrupt: !(cur && cur.priority >= 3),
        earcon: "alerte", vibrate: true, zone: dEntries[0].zone });
    } else if (dangers.length) {
      dangers.forEach(function (o) { tracks.get(o.track).dangerAt = 0; tracks.get(o.track).wasNear = false; });
    }

    if (mode === "silence") {
      // mode discret : un son court (spatialisé) pour chaque apparition importante, sans parole
      var firstNew = null;
      pendingNew.forEach(function (o, id) { var T = tracks.get(id); if (T && (o.priority | 0) >= 2 && !firstNew) firstNew = o; if (T) T.announced = true; });
      if (firstNew && t - lastAutoAt > 1200) { lastAutoAt = t; playEarcon("nouveau", firstNew.zone); }
      pendingNew.clear(); pendingGone = [];
      told = countsOf(objects, 1);
      return null;
    }

    if (mode === "nouveautes") {
      if (!canSpeakAuto(t)) return null;
      var d = flushDelta(2);
      if (d && d.text) {
        lastAutoAt = t;
        enqueue({ text: d.text, priority: 2, kind: "nouveautes", earcon: d.earcon, zone: d.zone });
        return d.text;
      }
      return null;
    }

    // --- mode auto : résumé quand la scène change vraiment (stable ~1 s), sinon nouveautés courtes
    var counts = countsOf(objects, 1), pr = priorityOf(objects);
    var key = Object.keys(counts).sort().map(function (k) { return k + ":" + counts[k]; }).join("|");
    if (key !== sig) { sig = key; sigSince = t; sigUpdates = 1; } else sigUpdates++;
    var stable = sigUpdates >= 2 && t - sigSince >= 600;
    if (!stable || !canSpeakAuto(t)) return null;
    var base = told || {};
    var score = changeScore(base, counts, pr);
    var first = told === null;
    if (!first && score < 2) return null;
    if (first && !objects.length) return null;
    var units = 0;
    pendingNew.forEach(function (o) { if ((o.priority | 0) >= 1) units++; });
    pendingGone.forEach(function (g) { if ((g.priority | 0) >= 1) units++; });
    var text, earcon = "resume", zone = "centre";
    if (!first && units > 0 && units <= 2 && t - lastSummaryAt < 60000 && objects.length) {
      var dd = flushDelta(1);
      if (!dd || !dd.text) { told = counts; return null; }
      text = dd.text; earcon = dd.earcon; zone = dd.zone;
    } else {
      if (!objects.length) {
        if (saidEmpty) { told = counts; return null; }
        text = variant("empty", 2) ? "Plus rien de reconnu." : "Je ne reconnais plus rien.";
        saidEmpty = true;
      } else {
        var items = scene && Array.isArray(scene.items) && scene.items.length && !(result && result.objects)
          ? scene.items : groupObjects(objects);
        text = summarize(items, { max: 6 });
        saidEmpty = false;
      }
      pendingNew.clear(); pendingGone = [];
      tracks.forEach(function (T) { T.announced = true; });
      lastSummaryAt = t;
    }
    told = counts; lastAutoAt = t;
    if (objects.length) saidEmpty = false;
    enqueue({ text: text, priority: 1, kind: "auto", earcon: earcon, zone: zone });
    return text;
  });

  var describe = safe(function (scene) {
    var objs = now() - lastUpdateAt < 3000 ? lastObjects : [];
    var text = describeText(scene || lastScene || {}, objs);
    tracks.forEach(function (T) { T.announced = true; });
    pendingNew.clear(); pendingGone = [];
    if (lastObjects.length) told = countsOf(lastObjects, 1);
    enqueue({ text: text, priority: 2, kind: "describe", interrupt: true });
    return text;
  });

  var say = safe(function (text, opts) {
    opts = opts || {};
    var p = opts.priority == null ? 2 : opts.priority | 0;
    enqueue({ text: text, priority: p, kind: "say", interrupt: !!opts.interrupt });
    return String(text || "");
  });

  /** À appeler de façon SYNCHRONE dans le geste utilisateur (iOS / Android). */
  var unlock = safe(function () {
    var S = synth();
    if (S && HAS_WIN && window.SpeechSynthesisUtterance && !api._unlocked) {
      try {
        var u = new window.SpeechSynthesisUtterance(" ");
        u.volume = 0; u.rate = 1; u.lang = "fr-FR";
        var v = pickVoice(); if (v) { try { u.voice = v; } catch (e) {} }
        S.speak(u);
      } catch (e) {}
      api._unlocked = true;
    }
    if (S && S.paused && S.resume) { try { S.resume(); } catch (e) {} }
    var c = audioCtx(true);
    if (c) {
      try { if (c.state === "suspended" && c.resume) c.resume(); } catch (e) {}
      try { // un tampon silencieux débloque la sortie audio iOS
        var b = c.createBuffer(1, 1, 22050), s = c.createBufferSource();
        s.buffer = b; s.connect(c.destination); s.start(0);
      } catch (e) {}
    }
    refreshVoices();
  });

  var setSettings = safe(function (partial) {
    var s = sanitize(partial), prevMode = settings.mode;
    Object.keys(s).forEach(function (k) { settings[k] = s[k]; });
    save();
    if (s.mode && s.mode !== prevMode) {
      // on oublie les annonces automatiques en attente ; la suite repart de la scène courante
      queue = queue.filter(function (m) { return m.kind !== "auto" && m.kind !== "nouveautes"; });
      if (cur && (cur.kind === "auto" || cur.kind === "nouveautes")) { stopCurrent(); schedulePump(90); }
      pendingNew.clear(); pendingGone = [];
      tracks.forEach(function (T) { T.announced = true; });
      told = lastObjects.length ? countsOf(lastObjects, 1) : null;
    }
    return settings;
  });

  var api = {
    settings: settings,
    speaking: false,
    onSpeak: null,
    onVoicesChanged: null,
    unlock: unlock,
    update: update,
    describe: describe,
    say: say,
    setSettings: setSettings,
    voices: safe(function () { return voicesPublic(); }),
    stop: safe(function () { stopAll(); }),
    /* outils internes, exposés pour les tests */
    _lang: { numberWords: numberWords, np: np, elides: elides, pluralOnly: pluralOnly, listJoin: listJoin,
      zoneWords: zoneWords, groupObjects: groupObjects, summarize: summarize, describeText: describeText,
      newText: newText, goneText: goneText, dangerText: dangerText, contextSentence: contextSentence,
      chunkText: chunkText, agree: agree, voiceScore: voiceScore, isMobile: isMobile },
    _setClock: function (fn) { clock = typeof fn === "function" ? fn : function () { return Date.now(); }; },
    _resetVariants: function () { variantCounters = {}; },
    _state: function () { return { queue: queue.map(function (m) { return m.text; }), cur: cur && cur.text, told: told, tracks: tracks.size }; }
  };

  /* ======================================================================
   * 7. INITIALISATION NAVIGATEUR
   * ==================================================================== */
  load();
  (function initBrowser() {
    try {
      var S = synth();
      if (S) {
        var onV = function () {
          refreshVoices();
          try { if (typeof api.onVoicesChanged === "function") api.onVoicesChanged(voicesPublic()); } catch (e) {}
          try { window.dispatchEvent(new Event("oeilvoiceschanged")); } catch (e) {}
        };
        if (S.addEventListener) S.addEventListener("voiceschanged", onV);
        else S.onvoiceschanged = onV;
        refreshVoices();
        // Safari n'émet pas toujours voiceschanged : on interroge quelques fois
        var tries = 0, poll = setInterval(function () {
          tries++;
          var before = voiceCache.length; refreshVoices();
          if (voiceCache.length !== before) onV();
          if (voiceCache.length || tries > 12) clearInterval(poll);
        }, 300);
      }
      if (DOC && DOC.addEventListener) {
        DOC.addEventListener("visibilitychange", function () {
          hidden = DOC.visibilityState === "hidden";
          if (hidden) stopAll();
        });
      }
      if (HAS_WIN && window.addEventListener) window.addEventListener("pagehide", function () { stopAll(); });
    } catch (e) {}
  })();

  root.OeilVoice = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
