/* Œil v2 — interface : caméra, boucle, cadres, réglages, accueil, PWA. Utilise window.OeilRecog et window.OeilVoice. */
(() => {
"use strict";
const $ = id => document.getElementById(id);
const R = () => window.OeilRecog, V = () => window.OeilVoice;
const root = document.documentElement;
const RM = matchMedia("(prefers-reduced-motion: reduce)");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = (n, d = 1) => n.toFixed(d).replace(".", ",");
const safe = (fn, ...a) => { try { return fn && fn(...a); } catch (e) { console.warn(e); } };

/* ---------- Préférences propres à l'interface ---------- */
const PKEY = "oeil-ui";
let prefs = { frames: true, big: false, theme: "auto" };
try { Object.assign(prefs, JSON.parse(localStorage.getItem(PKEY) || "{}")); } catch (e) {}
const savePrefs = () => { try { localStorage.setItem(PKEY, JSON.stringify(prefs)); } catch (e) {} };
function applyPrefs() {
  root.dataset.theme = prefs.theme;
  root.classList.toggle("big", !!prefs.big);
  const light = prefs.theme === "light" || (prefs.theme === "auto" && matchMedia("(prefers-color-scheme: light)").matches);
  document.querySelector('meta[name=theme-color]').content = light ? "#f3eee2" : "#12100c";
}
applyPrefs();
matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", applyPrefs);

/* ---------- Diaphragme à sept lamelles (SVG) ---------- */
const NS = "http://www.w3.org/2000/svg";
function irisInit(svg) {
  let s = '<circle class="bl" r="44"/>';
  for (let i = 0; i < 36; i++) { const a = i * Math.PI / 18, l = i % 3 ? 45.5 : 44; s += `<line class="tk" x1="${(Math.cos(a) * l).toFixed(1)}" y1="${(Math.sin(a) * l).toFixed(1)}" x2="${(Math.cos(a) * 48).toFixed(1)}" y2="${(Math.sin(a) * 48).toFixed(1)}"/>`; }
  s += '<path class="pu"/><path class="ed"/><circle class="gl" r="0"/><circle class="bez" r="44"/>';
  svg.innerHTML = s;
  svg._pu = svg.querySelector(".pu"); svg._ed = svg.querySelector(".ed"); svg._gl = svg.querySelector(".gl");
  irisSet(svg, +(svg.dataset.ap || 20));
}
function irisSet(svg, r) {
  if (!svg._pu) return;
  const n = 7, Rr = 44, rot = .35 + (r / 40) * .7, v = [];
  for (let i = 0; i < n; i++) { const a = i * 2 * Math.PI / n + rot; v.push([Math.cos(a) * r, Math.sin(a) * r]); }
  let pu = "M" + v.map(p => p[0].toFixed(2) + " " + p[1].toFixed(2)).join("L") + "Z", ed = "";
  for (let i = 0; i < n; i++) {
    const a = v[i], b = v[(i + 1) % n]; let dx = b[0] - a[0], dy = b[1] - a[1]; const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
    const vd = b[0] * dx + b[1] * dy, t = -vd + Math.sqrt(Math.max(0, vd * vd - (b[0] * b[0] + b[1] * b[1]) + Rr * Rr));
    ed += `M${a[0].toFixed(2)} ${a[1].toFixed(2)}L${(b[0] + dx * t).toFixed(2)} ${(b[1] + dy * t).toFixed(2)}`;
  }
  svg._pu.setAttribute("d", pu); svg._ed.setAttribute("d", ed);
  svg._gl.setAttribute("r", Math.max(0, r * .28).toFixed(2)); svg._gl.setAttribute("cx", (-r * .22).toFixed(2)); svg._gl.setAttribute("cy", (-r * .22).toFixed(2));
}
document.querySelectorAll("svg.iris").forEach(irisInit);
const bigIris = $("bigIris"), hudIris = $("hudIris");

/* ---------- État ---------- */
const v = $("v"), c = $("c"), ctx = c.getContext("2d");
let stream = null, facing = "environment", started = false, userPaused = false, hiddenPaused = false;
let initPromise = null, info = null, loopToken = 0, analyzing = false, lastMs = 0, fps = 0, lastDone = 0, errors = 0;
const tracks = new Map();

/* ---------- Accueil, progression, erreurs ---------- */
const go = $("go"), goLabel = $("goLabel"), err = $("err");
function setProgress(p, label) {
  p = Math.max(0, Math.min(100, Math.round(+p || 0)));
  $("prog").hidden = false;
  $("progFill").style.width = p + "%";
  $("progPct").textContent = p + "\u202f%";
  $("progBar").setAttribute("aria-valuenow", p);
  if (label) { $("progLabel").textContent = label; $("progBar").setAttribute("aria-valuetext", label + ", " + p + " %"); }
  irisSet(bigIris, 8 + p * .3);
}
function explain(e) {
  const n = e && e.name, m = (e && e.message) || String(e || "");
  if (n === "NotAllowedError" || n === "SecurityError") return ["Accès à la caméra refusé.", "Autorisez la caméra pour ce site dans les réglages du navigateur, puis réessayez."];
  if (n === "NotFoundError" || n === "OverconstrainedError") return ["Aucune caméra trouvée.", "Branchez ou activez une caméra, puis réessayez."];
  if (n === "NotReadableError" || n === "AbortError") return ["La caméra est occupée.", "Fermez l'application qui l'utilise, puis réessayez."];
  if (/réseau|network|fetch|failed/i.test(m)) return ["Téléchargement impossible.", (m && !/^failed to fetch$/i.test(m) ? m + " " : "") + "Vérifiez la connexion : elle n'est nécessaire qu'au premier lancement."];
  return ["Le démarrage a échoué.", m || "Erreur inconnue."];
}
function showError(e) {
  const [t, d] = explain(e);
  err.innerHTML = ""; err.append(t); const s = document.createElement("small"); s.textContent = d; err.append(s);
  err.hidden = false; go.disabled = false; goLabel.textContent = "Réessayer";
  go.setAttribute("aria-label", "Réessayer le démarrage");
}

go.addEventListener("click", () => {
  safe(V()?.unlock?.bind(V())); // synchrone, dans le geste : déverrouille la voix sur iOS / Android
  start();
});
async function start() {
  if (go.disabled) return;
  go.disabled = true; err.hidden = true; goLabel.textContent = "Préparation…";
  try {
    if (!window.OeilRecog || !window.OeilVoice) throw new Error("Fichiers de l'application incomplets. Rechargez la page.");
    if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error("Caméra indisponible : ouvrez la page en HTTPS dans Chrome ou Safari."), { name: "X" });
    if (!initPromise) {
      setProgress(0, "Téléchargement du moteur");
      initPromise = R().init({ onProgress: (p, l) => setProgress(p, l) }).catch(e => { initPromise = null; throw e; });
    }
    goLabel.textContent = "Ouverture de la caméra…";
    await openCam();
    goLabel.textContent = "Chargement du modèle…";
    info = await initPromise;
    setProgress(100, "Prêt");
    enterCamera();
  } catch (e) { console.error(e); showError(e); }
}
function enterCamera() {
  const w = $("welcome");
  $("cam").hidden = false; started = true;
  w.classList.add("leaving");
  setTimeout(() => w.remove(), RM.matches ? 0 : 450);
  meter();
  $("describe").focus({ preventScroll: true });
  safe(() => V().say("Prêt. Touchez l'écran pour une description.", { priority: 2 }));
  requestAnimationFrame(render);
  loop();
}

/* ---------- Caméra ---------- */
async function openCam() {
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  v.srcObject = stream;
  stream.getVideoTracks().forEach(t => t.addEventListener("ended", () => { if (started && !document.hidden) recoverCam(); }));
  await v.play().catch(() => {});
  const real = stream.getVideoTracks()[0]?.getSettings?.().facingMode;
  v.classList.toggle("mirror", (real || facing) === "user");
  safe(() => { const r = R(); if (r) { if (r.setOptions) r.setOptions({ mirror: (real || facing) === "user" }); else r.mirror = (real || facing) === "user"; } });
  $("flip").setAttribute("aria-label", facing === "user" ? "Passer à la caméra arrière" : "Passer à la caméra avant");
}
async function recoverCam() {
  note("Caméra interrompue. Reconnexion…");
  for (let i = 0; i < 5; i++) { try { await openCam(); note(""); return; } catch (e) { await sleep(1500); } }
  note("La caméra ne répond plus. Touchez Caméra pour réessayer.");
}
$("flip").addEventListener("click", async () => {
  const prev = facing; facing = facing === "user" ? "environment" : "user";
  tracks.clear(); safe(() => R().reset());
  try { await openCam(); sub(facing === "user" ? "Caméra avant." : "Caméra arrière.", true); }
  catch (e) { facing = prev; note("Impossible de changer de caméra."); try { await openCam(); } catch (e2) {} }
});

/* ---------- Boucle d'analyse (ne meurt jamais) ---------- */
async function loop() {
  const me = ++loopToken;
  while (me === loopToken) {
    if (userPaused || hiddenPaused || v.readyState < 2 || !v.videoWidth) { analyzing = false; state(); await sleep(250); continue; }
    try {
      analyzing = true; state();
      const res = await R().detect(v);
      if (me !== loopToken) break;
      if (!userPaused && !hiddenPaused && res) {
        ingest(res);
        const sc = safe(() => R().scene());
        try { V().update(res, sc); } catch (e) { console.warn("voix", e); }
        lastMs = res.ms || 0;
        const now = performance.now();
        if (lastDone) fps = fps ? fps * .7 + 300 / (now - lastDone) : 1000 / (now - lastDone);
        lastDone = now; meter();
      }
      if (errors) { errors = 0; note(""); }
    } catch (e) {
      errors++; analyzing = false; state(); console.error(e);
      note("Analyse interrompue (" + ((e && e.message) || e) + "). Nouvelle tentative…");
      await sleep(Math.min(5000, 600 * errors));
    }
    await new Promise(r => requestAnimationFrame(() => r()));
  }
}
function meter() {
  const be = (info && info.backend) || R()?.backend || "—";
  const wide = innerWidth >= 600;
  $("meter").textContent = be + " · " + (fps ? fmt(fps) : "–") + " img/s" + (lastMs && wide ? " · " + Math.round(lastMs) + " ms" : "");
  $("meter").setAttribute("aria-label", "Moteur " + be + ", " + (fps ? fmt(fps) : "–") + " images par seconde");
}
function state() {
  const t = userPaused ? "En pause" : hiddenPaused ? "En veille" : analyzing ? "Analyse" : "Caméra…";
  const el = $("state"); if (el.textContent !== t) el.textContent = t;
}
let noteT = 0;
function note(t) { const n = $("note"); clearTimeout(noteT); n.textContent = t; n.hidden = !t; if (t && !/tentative|Reconnexion/.test(t)) noteT = setTimeout(() => n.hidden = true, 6000); }

/* ---------- Suivi d'affichage : interpolation + apparitions ---------- */
function ingest(res) {
  const now = performance.now(), seen = new Set();
  for (const o of res.objects || []) {
    if (!o || !o.bbox) continue;
    seen.add(o.track);
    let t = tracks.get(o.track);
    if (!t) { t = { b: o.bbox.slice(), a: 0, born: o.isNew ? now : now - 2000 }; tracks.set(o.track, t); }
    if (o.isNew) t.born = now;
    t.o = o; t.tb = o.bbox; t.gone = false;
  }
  for (const [id, t] of tracks) if (!seen.has(id)) t.gone = true;
  for (const g of res.gone || []) { const t = tracks.get(g.track); if (t) t.gone = true; }
}

let lastFrame = performance.now();
function render(now) {
  requestAnimationFrame(render);
  const dt = Math.min(100, now - lastFrame); lastFrame = now;
  const pulse = !userPaused && !hiddenPaused && analyzing && !RM.matches;
  irisSet(hudIris, pulse ? 21 + Math.sin(now / 420) * 9 : userPaused ? 8 : 22);
  if (document.hidden) return;
  const W = c.clientWidth, H = c.clientHeight, dpr = Math.min(3, devicePixelRatio || 1);
  if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  const vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !prefs.frames) return;
  const s = Math.max(W / vw, H / vh), ox = (W - vw * s) / 2, oy = (H - vh * s) / 2, mir = v.classList.contains("mirror");
  const k = RM.matches ? 1 : 1 - Math.exp(-dt / 110);
  const list = [];
  for (const [id, t] of tracks) {
    if (t.tb) for (let i = 0; i < 4; i++) t.b[i] += (t.tb[i] - t.b[i]) * k;
    t.a += ((t.gone ? 0 : 1) - t.a) * (RM.matches ? 1 : 1 - Math.exp(-dt / (t.gone ? 260 : 140)));
    if (t.gone && t.a < .03) { tracks.delete(id); continue; }
    list.push(t);
  }
  for (const t of list) {
    let [x, y, w, h] = t.b; x = ox + x * s; y = oy + y * s; w *= s; h *= s;
    if (mir) x = W - x - w;
    t.sc = [x, y, w, h];
  }
  // Étiquettes : les plus prioritaires choisissent leur place d'abord, les autres évitent les chevauchements
  placed.length = 0;
  list.sort((a, b) => (b.o.priority || 0) - (a.o.priority || 0) || (b.o.score || 0) - (a.o.score || 0));
  for (const t of list) t.lab = placeLabel(t);
  list.sort((a, b) => (a.o.priority || 0) - (b.o.priority || 0));
  for (const t of list) drawFrame(t, t.sc[0], t.sc[1], t.sc[2], t.sc[3], now);
}
const css = n => getComputedStyle(root).getPropertyValue(n).trim();
let palette = null, palTheme = "";
function pal() {
  const key = root.dataset.theme + matchMedia("(prefers-color-scheme: light)").matches;
  if (!palette || key !== palTheme) { palTheme = key; palette = { acc: css("--accent") || "#ffc400" }; }
  return palette;
}
const placed = [];
function labelSize(t) {
  const o = t.o, p = o.priority | 0, big = prefs.big ? 1.2 : 1;
  const name = (o.fr && o.fr.s) || o.en || "objet", extra = o.near && p >= 2 ? "PROCHE" : "";
  const fs = Math.round((p >= 3 ? 18 : p === 2 ? 16 : 14) * big);
  ctx.font = `500 ${fs}px "Atkinson Hyperlegible Next", system-ui, sans-serif`;
  let wd = ctx.measureText(name).width + 18;
  if (extra) { ctx.font = `400 ${Math.round(fs * .72)}px "Atkinson Hyperlegible Mono", monospace`; wd += ctx.measureText(extra).width + 10; }
  return [wd, fs + 12];
}
function placeLabel(t) {
  const [x, y, w, h] = t.sc, p = t.o.priority | 0, [pw, ph] = labelSize(t), W = c.clientWidth;
  const floor = (subBox.getBoundingClientRect().top || c.clientHeight) - ph - 6;
  const lx0 = Math.max(4, Math.min(x, W - pw - 4));
  const cands = [[lx0, y - ph - 3], [lx0, y + 4], [lx0, y + ph + 8], [lx0, y + h - ph - 4], [Math.max(4, Math.min(x + w - pw, W - pw - 4)), y + 4]];
  for (let [lx, ly] of cands) {
    if (ly < 60) continue;
    if (ly > floor) ly = floor;
    if (ly < 60) continue;
    const r = [lx - 2, ly - 2, pw + 4, ph + 4];
    if (!placed.some(q => r[0] < q[0] + q[2] && q[0] < r[0] + r[2] && r[1] < q[1] + q[3] && q[1] < r[1] + r[3])) { placed.push(r); return [lx, ly]; }
  }
  return null; // pas de place : le cadre reste, l'étiquette est omise (la voix et « Décrire » la donnent)
}
function drawFrame(t, x, y, w, h, now) {
  const o = t.o, p = o.priority | 0, P = pal(), big = prefs.big ? 1.2 : 1;
  const age = Math.min(1, (now - t.born) / 520), e = RM.matches ? 1 : 1 - Math.pow(1 - age, 3);
  const off = (1 - e) * 18, alpha = t.a * (RM.matches ? 1 : .25 + .75 * e);
  const lw = p >= 3 ? 2.25 : p === 2 ? 1.6 : 1.1, col = p >= 2 ? P.acc : "#f3ede0";
  const L = Math.max(10, Math.min(p >= 3 ? 30 : 22, w / 3, h / 3));
  ctx.save(); ctx.globalAlpha = alpha; ctx.lineCap = "square"; ctx.lineJoin = "miter";
  const X = x - off, Y = y - off, Wd = w + off * 2, Ht = h + off * 2;
  const corners = () => {
    ctx.beginPath();
    ctx.moveTo(X, Y + L); ctx.lineTo(X, Y); ctx.lineTo(X + L, Y);
    ctx.moveTo(X + Wd - L, Y); ctx.lineTo(X + Wd, Y); ctx.lineTo(X + Wd, Y + L);
    ctx.moveTo(X + Wd, Y + Ht - L); ctx.lineTo(X + Wd, Y + Ht); ctx.lineTo(X + Wd - L, Y + Ht);
    ctx.moveTo(X + L, Y + Ht); ctx.lineTo(X, Y + Ht); ctx.lineTo(X, Y + Ht - L);
  };
  // halo sombre pour rester lisible sur une image claire
  corners(); ctx.strokeStyle = "rgba(10,8,5,.55)"; ctx.lineWidth = lw + 1.6; ctx.stroke();
  ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.stroke();
  if (p >= 3) { ctx.setLineDash([1, 5]); ctx.lineWidth = 1; ctx.strokeRect(X, Y, Wd, Ht); ctx.setLineDash([]); }
  // onde d'apparition
  if (age < 1 && !RM.matches) { const g = age * 26; ctx.globalAlpha = t.a * (1 - age) * .9; ctx.strokeStyle = P.acc; ctx.lineWidth = 1; ctx.strokeRect(x - g, y - g, w + g * 2, h + g * 2); ctx.globalAlpha = alpha; }
  // étiquette
  const name = (o.fr && o.fr.s) || o.en || "objet";
  const txt = name.charAt(0).toUpperCase() + name.slice(1), extra = o.near && p >= 2 ? "proche" : "";
  const fs = Math.round((p >= 3 ? 18 : p === 2 ? 16 : 14) * big);
  ctx.font = `500 ${fs}px "Atkinson Hyperlegible Next", system-ui, sans-serif`;
  const tw = ctx.measureText(txt).width;
  ctx.font = `400 ${Math.round(fs * .72)}px "Atkinson Hyperlegible Mono", monospace`;
  const ew = extra ? ctx.measureText(extra.toUpperCase()).width + 10 : 0;
  const ph = fs + 12, pw = tw + ew + 18;
  if (!t.lab) { ctx.restore(); return; }
  const lx = t.lab[0], ly = t.lab[1];
  ctx.fillStyle = p >= 3 ? P.acc : "rgba(18,16,12,.86)";
  rr(lx, ly, pw, ph, 6); ctx.fill();
  ctx.fillStyle = p >= 3 ? "#12100c" : p === 2 ? P.acc : "#f3ede0";
  ctx.textBaseline = "middle";
  ctx.font = `500 ${fs}px "Atkinson Hyperlegible Next", system-ui, sans-serif`;
  ctx.fillText(txt, lx + 9, ly + ph / 2 + 1);
  if (extra) { ctx.font = `400 ${Math.round(fs * .72)}px "Atkinson Hyperlegible Mono", monospace`; ctx.globalAlpha = alpha * .85; ctx.fillText(extra.toUpperCase(), lx + 9 + tw + 10, ly + ph / 2 + 1); }
  ctx.restore();
}
function rr(x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

/* ---------- Sous-titre de la voix ---------- */
const subBox = $("sub"), subText = $("subText");
let subT = 0;
function sub(text, hint) {
  if (!text) return;
  subText.textContent = hint ? text : "« " + String(text).replace(/[.\s]+$/, "") + " »";
  subText.classList.toggle("hint-t", !!hint); subText.classList.toggle("long", !hint && String(text).length > 70);
  subBox.classList.remove("stale", "fresh"); void subBox.offsetWidth; subBox.classList.add("fresh");
  clearTimeout(subT); subT = setTimeout(() => subBox.classList.add("stale"), 7000);
}
function hookVoice() { if (window.OeilVoice) OeilVoice.onSpeak = text => sub(text); }
hookVoice();

/* ---------- Commandes ---------- */
function describe() {
  try { V().describe(R().scene()); }
  catch (e) { console.warn(e); sub("Description indisponible pour l'instant.", true); }
}
$("describe").addEventListener("click", describe);
$("tap").addEventListener("click", describe);

const MODES = ["auto", "nouveautes", "silence"];
const MODE_TXT = { auto: ["Auto", "automatique", "Annonce les nouveautés et rappelle la scène de temps en temps."], nouveautes: ["Nouveautés", "nouveautés seulement", "Ne parle que lorsqu'un objet apparaît."], silence: ["Silence", "silence", "Ne parle que si vous touchez Décrire."] };
function setMode(m, announce) {
  if (!MODES.includes(m)) m = "auto";
  safe(() => V().setSettings({ mode: m }));
  const b = $("mode"); b.dataset.m = m; $("modeLabel").textContent = MODE_TXT[m][0];
  b.setAttribute("aria-label", "Mode voix : " + MODE_TXT[m][1] + ". Toucher pour changer.");
  document.querySelectorAll('input[name=mode]').forEach(i => i.checked = i.value === m);
  $("modeHelp").textContent = MODE_TXT[m][2];
  if (announce) {
    if (m === "silence") { safe(() => (window.OeilVoice && OeilVoice.stop) ? OeilVoice.stop() : speechSynthesis.cancel()); sub("Voix coupée. Décrire parle toujours.", true); }
    else safe(() => V().say(m === "auto" ? "Mode automatique." : "Nouveautés seulement.", { priority: 3, interrupt: true }));
  }
}
$("mode").addEventListener("click", () => setMode(MODES[(MODES.indexOf($("mode").dataset.m) + 1) % 3], true));

function setPaused(p) {
  userPaused = p;
  const b = $("pause"); b.setAttribute("aria-pressed", p); $("pauseLabel").textContent = p ? "Reprendre" : "Pause";
  $("veil").hidden = !p;
  if (p) { v.pause(); safe(() => (window.OeilVoice && OeilVoice.stop) ? OeilVoice.stop() : speechSynthesis.cancel()); sub("En pause.", true); } else { v.play().catch(() => {}); sub("Analyse reprise.", true); }
  state();
}
$("pause").addEventListener("click", () => setPaused(!userPaused));

/* Pause automatique quand l'onglet est caché */
document.addEventListener("visibilitychange", async () => {
  if (!started) return;
  if (document.hidden) { hiddenPaused = true; v.pause(); safe(() => (window.OeilVoice && OeilVoice.stop) ? OeilVoice.stop() : speechSynthesis.cancel()); }
  else {
    hiddenPaused = false;
    const live = stream && stream.getVideoTracks().some(t => t.readyState === "live");
    if (!live) await recoverCam(); else if (!userPaused) v.play().catch(() => {});
  }
  state();
});

/* ---------- Réglages ---------- */
const dlg = $("settings");
function fillVoices() {
  const sel = $("voiceSel"), cur = V()?.settings?.voiceURI || "";
  let list = []; try { list = V().voices() || []; } catch (e) {}
  sel.innerHTML = "";
  const o0 = new Option("Automatique (meilleure voix française)", ""); sel.add(o0);
  for (const x of list) sel.add(new Option(x.name + (x.lang ? " — " + x.lang : "") + (x.localService === false ? " (en ligne)" : ""), x.voiceURI));
  sel.value = list.some(x => x.voiceURI === cur) ? cur : "";
}
function syncSettings() {
  const s = (V() && V().settings) || {};
  setMode(s.mode || "auto");
  const r = +s.rate || 1; $("rate").value = r; $("rateOut").textContent = fmt(r) + "×";
  $("spatial").checked = !!s.spatial; $("earcons").checked = !!s.earcons; $("haptics").checked = !!s.haptics;
  $("frames").checked = !!prefs.frames; $("big").checked = !!prefs.big;
  document.querySelectorAll('input[name=theme]').forEach(i => i.checked = i.value === prefs.theme);
  fillVoices();
  const be = (info && info.backend) || R()?.backend, cl = info && info.classes;
  $("about").textContent = (be ? "Moteur " + be + " · " : "") + (cl ? cl.toLocaleString("fr-FR") + " sortes d'objets · " : "") + "Tout est calculé sur l'appareil. Aucune image n'est envoyée.";
}
$("openSettings").addEventListener("click", () => { syncSettings(); dlg.showModal(); });
dlg.addEventListener("close", () => $("openSettings").focus());
dlg.addEventListener("click", e => { if (e.target === dlg) dlg.close(); }); // toucher le fond ferme
document.querySelectorAll('input[name=mode]').forEach(i => i.addEventListener("change", () => setMode(i.value, true)));
$("rate").addEventListener("input", e => { const r = +e.target.value; $("rateOut").textContent = fmt(r) + "×"; safe(() => V().setSettings({ rate: r })); });
$("rate").addEventListener("change", () => safe(() => V().say("Voici le débit choisi.", { priority: 3, interrupt: true })));
$("voiceSel").addEventListener("change", e => { safe(() => V().setSettings({ voiceURI: e.target.value })); safe(() => V().say("Bonjour, je suis la voix choisie.", { priority: 3, interrupt: true })); });
for (const k of ["spatial", "earcons", "haptics"]) $(k).addEventListener("change", e => safe(() => V().setSettings({ [k]: e.target.checked })));
$("frames").addEventListener("change", e => { prefs.frames = e.target.checked; savePrefs(); });
$("big").addEventListener("change", e => { prefs.big = e.target.checked; savePrefs(); applyPrefs(); });
document.querySelectorAll('input[name=theme]').forEach(i => i.addEventListener("change", () => { prefs.theme = i.value; savePrefs(); applyPrefs(); palette = null; }));
if (window.speechSynthesis) speechSynthesis.addEventListener?.("voiceschanged", () => { if (dlg.open) fillVoices(); });
setMode((V() && V().settings && V().settings.mode) || "auto");

/* ---------- Redimensionnement / orientation ---------- */
addEventListener("resize", () => { palette = null; });

/* ---------- Installation (PWA) ---------- */
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
const standalone = matchMedia("(display-mode: standalone)").matches || matchMedia("(display-mode: fullscreen)").matches || navigator.standalone;
let deferred = null;
addEventListener("beforeinstallprompt", e => { e.preventDefault(); deferred = e; if (!standalone && $("install")) $("install").hidden = false; });
$("install").addEventListener("click", async () => { if (!deferred) return; deferred.prompt(); try { await deferred.userChoice; } catch (e) {} deferred = null; $("install").hidden = true; });
addEventListener("appinstalled", () => { const b = $("install"); if (b) b.hidden = true; });
if (!standalone && /iphone|ipad|ipod/i.test(navigator.userAgent)) $("ios").hidden = false;

/* Diaphragme d'accueil : respiration lente au repos */
(function idle(t) {
  if (!bigIris.isConnected) return;
  if (!go.disabled && !RM.matches) irisSet(bigIris, 14 + Math.sin(t / 900) * 3);
  requestAnimationFrame(idle);
})(0);
window.__oeilUI = { tracks, prefs, sub };
})();
