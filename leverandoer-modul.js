/* ================================================================
   leverandoer-modul.js  –  Leverandøroversigt til Danmarkskort
   ================================================================
   Gemmer/henter data i SharePoint via Cloudflare Worker.
   Afhænger af globale variabler fra script.js:
     • map            (Leaflet map-instans)
     • kommuneGeoJSON (kommuner.geojson, indlæst af script.js)
   ================================================================ */

// ── KONFIGURATION ────────────────────────────────────────────────
const LEV_SP_WORKER = "https://danmarkskort-sp.danmarkskortet.com"; // Cloudflare-reserve håndteres i script.js

// Leverandør-kategorier (eksterne firmaer)
const LEV_KATEGORIER = [
  { id: "u3500", navn: "Autoleverandør u. 3500 kg.", ikon: "🚗" },
  { id: "o3500", navn: "Autoleverandør o. 3500 kg.", ikon: "🚛" },
];

// Egne enheder-kategorier (Falcks egne biler/reddere)
// Kategorier loades dynamisk fra SharePoint ved login
// Fallback: hardkodede kategorier bruges indtil SharePoint svarer
let EGNE_KATEGORIER = [
  { id: "tma_vogn",    navn: "TMA",            ikon: "🚧", kraeverStation: true,  sortering: 1 },
  { id: "dyr_ko",      navn: "Ko",             ikon: "🐄", kraeverStation: false, sortering: 1,  foralderId: "dyr" },
  { id: "tavletrailer",navn: "Tavletrailer",   ikon: "🪧", kraeverStation: true,  sortering: 2 },
  { id: "dyr_hest",    navn: "Hest",           ikon: "🐴", kraeverStation: false, sortering: 2,  foralderId: "dyr" },
  { id: "dyr",         navn: "Dyreredning",    ikon: "🐾", kraeverStation: false, sortering: 3 },
  { id: "dyr_smaadyr", navn: "Smådyr",         ikon: "🐾", kraeverStation: false, sortering: 3,  foralderId: "dyr" },
  { id: "drift_hjem",  navn: "Drift fra hjem", ikon: "🏠", kraeverStation: false, sortering: 4 },
  { id: "mors",        navn: "Mors biler",     ikon: "🚌", kraeverStation: true,  sortering: 5 },
  { id: "liggende",    navn: "Liggende",       ikon: "🛏️", kraeverStation: true,  sortering: 6 },
  { id: "forflytning", navn: "Forflytning",    ikon: "🚑", kraeverStation: true,  sortering: 7 },
  { id: "vejrenser",   navn: "Vejrenser",      ikon: "🧹", kraeverStation: true,  sortering: 8 },
  { id: "skytter",     navn: "Skytter",        ikon: "🎯", kraeverStation: false, sortering: 9 },
  { id: "dyr_riffel",  navn: "Riffelskytter",  ikon: "🦌", kraeverStation: false, sortering: 10 },
  { id: "doede_dyr",   navn: "Døde dyr",       ikon: "☠️", kraeverStation: false, sortering: 99 },
];

// Sandt naar EGNE_KATEGORIER er hentet fra SharePoint. Er den falsk, koerer
// vi stadig paa fallback-listen i toppen af filen.
let _katFraSP = false;

// Load kategorier fra SharePoint og opdater lag
// stille = hent uden at bede om login hvis der ikke er en session.
// Bruges ved opstart, hvor kodedialogen først må komme når brugeren
// selv trykker Disp — ikke bare fordi kortet åbnes.
async function _katLoad(stille) {
  try {
    // Det stille kald er tidsbegrænset som /auth/me. Uden det ville et kald
    // der ikke svarer blive stående for evigt og blokere den der venter på det.
    const r = stille
      ? await _levFetchMedTimeout(LEV_SP_WORKER + "/kategorier",
          { credentials: "include" }, LEV_TIMEOUT_MS, "danmarkskort-sp/kategorier")
      : await _levSpFetch("/kategorier");
    if (!r.ok) return;
    const data = await r.json();
    if (!data.ok || !Array.isArray(data.kategorier) || !data.kategorier.length) return;
    EGNE_KATEGORIER = data.kategorier;
    _katFraSP = true;
    // Opret Leaflet-lag for nye kategorier der ikke allerede har et lag
    EGNE_KATEGORIER.forEach(k => {
      if (!_enhedKatLag[k.id]) _enhedKatLag[k.id] = L.layerGroup();
    });
  } catch(e) {
    console.warn("Kategorier: load fejlede, bruger fallback", e);
  }
}

// Kategorierne hentes ved opstart, men kræver en session. Har brugeren ikke
// været logget ind, giver kaldet 401, og lagvælgeren bygges fra fallback-
// listen — derfor manglede fx Døde dyr indtil siden blev genindlæst. Her
// henter vi dem så snart der ER en session, og kun én gang.
// _levBuildEnhedRows læser selv hvilke lag der ligger på kortet, så en
// genbygning ændrer ikke hvad brugeren har tændt.
async function _katSikrHentet() {
  if (_katFraSP) return;
  await _katLoad(true);
  if (_katFraSP) _levBuildEnhedRows();
}

// ── LEAFLET LAG ──────────────────────────────────────────────────
const _levKatLag = {};
LEV_KATEGORIER.forEach(k => { _levKatLag[k.id] = L.layerGroup(); });
var redigerLeverandoerLayer = L.layerGroup();
var levTilgaengeligLayer    = L.layerGroup();

const _enhedKatLag = {};
EGNE_KATEGORIER.forEach(k => { _enhedKatLag[k.id] = L.layerGroup(); });
var redigerEnhederLayer = L.layerGroup();

// ── STATE ────────────────────────────────────────────────────────
let _levData          = [];
let _levPostnrMap     = {};
let _levHighlights    = [];
let _levLoginProgress = false;
let _levLoaded        = false;
let _levTilgInterval  = null;

let _enhedData   = [];
let _enhedLoaded = false;

let _levLayerCtrl  = null; // Reference til Leaflet layer control (bruges til at afmarker checkboxes)
let _levAktivRolle = null; // Aktiv session-rolle: "admin" | "drift" | "read" | null

// Fælles debounce for gen-rendering af enhedslag. Én delt timer betyder at
// fjernelse+placering af en markør (placeMarkerAndZoom fjerner den gamle før
// den sætter den nye) smelter sammen til én rendering i stedet for to.
let _enhedRenderTimer = null;
function _enhedRenderDebounced(delay) {
  if (!_enhedLoaded) return;
  clearTimeout(_enhedRenderTimer);
  _enhedRenderTimer = setTimeout(function() {
    _enhedRenderTimer = null;
    _enhedRenderLag();
  }, delay || 200);
}

// ── PRIORITETSOMRÅDER ──────────────────
// Områderne ligger på stationen, opdelt per kategori. Nøglen "*" bruges af
// workerens fallback når nogen har tastet en flad liste direkte i SharePoint.
const PRIO_FARVER = { "1": "#27ae60", "2": "#f1c40f", "3": "#ff8fbf" };
const PRIO_NAVNE  = { "1": "1. prioritet", "2": "2. prioritet", "3": "3. prioritet" };

let _prioLag          = [];   // tegnede Leaflet-lag
let _prioAktivStation = null; // id på den station der vises lige nu
let _prioAktivKat     = null; // kategori-id visningen hører til
let _prioGeoCache     = {};   // postnummer -> GeoJSON-feature

// Kategorier der kan tildeles områder: kun dem der kører fra en station.
// Uden argument (stationsformular): alle kategorier der kører fra station.
// Med en enhed: kun dens egne kategorier, så man ikke skal forbi mors og
// TMA for at finde døde dyr.
function _prioKategorier(enhed) {
  if (!enhed) return EGNE_KATEGORIER.filter(k => k.kraeverStation === true);
  const kats = enhed.kategorier?.length ? enhed.kategorier
    : (enhed.kategori ? [enhed.kategori] : []);
  return EGNE_KATEGORIER.filter(k => kats.includes(k.id));
}

// Kategorilag der er tændt lige nu. stationerLayer tæller ikke med — den er
// ikke en kategori og må gerne være tændt samtidig.
function _prioAktiveKategorier() {
  return EGNE_KATEGORIER.filter(k =>
    _enhedKatLag[k.id] && map.hasLayer(_enhedKatLag[k.id]));
}

// Postnumre for én station, én kategori, ét niveau.
function _prioNumre(st, katId, niveau) {
  const saet = st?.prioPnr?.[String(niveau)];
  if (!saet) return [];
  const egne = Array.isArray(saet[katId]) ? saet[katId] : [];
  const alle = Array.isArray(saet["*"])   ? saet["*"]   : [];
  return [...new Set([...egne, ...alle])].map(String);
}

// Fritekst → liste af postnumre. "4700-4736, 4750 4760" udfoldes.
// Ingen validering mod rigtige postnumre — to stationer må gerne overlappe.
function _prioParseInput(txt) {
  const ud = [];
  String(txt || "").split(/[^0-9\-]+/).filter(Boolean).forEach(token => {
    const iv = token.match(/^(\d{4})-(\d{4})$/);
    if (iv) {
      let fra = parseInt(iv[1], 10), til = parseInt(iv[2], 10);
      if (fra > til) { const t = fra; fra = til; til = t; }
      // Loft på 1000 numre pr. interval, så en tastefejl ikke fylder feltet
      for (let n = fra; n <= til && n - fra < 1000; n++) {
        ud.push(String(n).padStart(4, "0"));
      }
      return;
    }
    if (/^\d{4}$/.test(token)) ud.push(token);
  });
  return [...new Set(ud)].sort();
}

// Blivende boks der viser hvilken station og hvilket lag fladerne hører til.
// Erstatter den tidligere toast, som forsvandt efter fire sekunder.
function _prioLegendVis(st, kat, niveauer) {
  let boks = document.getElementById("prioLegend");
  if (!boks) {
    boks = document.createElement("div");
    boks.id = "prioLegend";
    boks.style.cssText = "position:fixed;left:10px;bottom:42px;z-index:1200;"
      + "background:rgba(255,255,255,0.96);border:1px solid #cdd5df;border-radius:8px;"
      + "padding:8px 10px;font-size:12px;box-shadow:0 2px 8px rgba(0,0,0,0.18);"
      + "max-width:260px;line-height:1.6";
    document.body.appendChild(boks);
  }
  const raekker = niveauer.map(x =>
    `<div><span style="display:inline-block;width:11px;height:11px;border-radius:2px;`
    + `background:${PRIO_FARVER[x.niveau]};margin-right:6px;vertical-align:middle"></span>`
    + `${PRIO_NAVNE[x.niveau]}</div>`).join("");
  boks.innerHTML =
      `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">`
    + `<b>${kat.ikon} ${_esc(kat.navn)}</b>`
    + `<span id="prioLegendLuk" style="cursor:pointer;color:#8a97a5;font-weight:700">×</span></div>`
    + `<div style="color:#5a6b7b;margin-bottom:4px">🏠 ${_esc(st.navn)}</div>`
    + raekker;
  boks.style.display = "block";
  const luk = document.getElementById("prioLegendLuk");
  if (luk) luk.addEventListener("click", _prioRyd);
}

function _prioLegendSkjul() {
  const boks = document.getElementById("prioLegend");
  if (boks) boks.style.display = "none";
}

function _prioRyd() {
  _prioLegendSkjul();
  _prioLag.forEach(l => { try { map.removeLayer(l); } catch(e) {} });
  _prioLag = [];
  _prioAktivStation = null;
  _prioAktivKat     = null;
}

// Tegner én stations områder for den aktive kategori.
// Tager et stations-id eller et objekt med {id, navn, prioPnr} — det sidste
// bruges for leverandørdepoter (id "lev:<levId>:<adrId>").
async function _prioToggle(stationId, btn) {
  const st = (stationId && typeof stationId === "object") ? stationId
           : (_enhedData || []).find(e => e.id === stationId);
  if (st && typeof stationId === "object") stationId = st.id;
  // Samme station igen = sluk
  if (_prioAktivStation === stationId) { _prioRyd(); return; }

  if (!st) { alert("Stationen blev ikke fundet."); return; }

  const aktive = _prioAktiveKategorier();
  if (!aktive.length) {
    alert("Tænd først ét kategorilag — fx Mors biler — så systemet ved\nhvilken kategoris områder der skal vises.");
    return;
  }
  if (aktive.length > 1) {
    alert("Prioritetsområder kan kun vises med ét aktivt kategorilag.\n\n"
      + "Aktive lige nu: " + aktive.map(k => k.navn).join(", ")
      + "\n\nSluk de øvrige og prøv igen.");
    return;
  }

  const kat = aktive[0];
  const niveauer = ["1", "2", "3"]
    .map(n => ({ niveau: n, numre: _prioNumre(st, kat.id, n) }))
    .filter(x => x.numre.length);

  if (!niveauer.length) {
    alert("Der er ikke angivet prioritetsområder for " + kat.navn + "\npå " + st.navn + ".");
    return;
  }

  _prioRyd();
  _prioAktivStation = stationId;
  _prioAktivKat     = kat.id;

  // Hent kun den geometri vi ikke har i forvejen
  const mangler = [...new Set(niveauer.flatMap(x => x.numre))]
    .filter(nr => !_prioGeoCache[nr]);
  const btnTekst = btn ? btn.innerHTML : null;
  if (mangler.length && btn) {
    btn.disabled = true;
    btn.style.opacity = "0.6";
    btn.innerHTML = "⏳ Henter " + mangler.length + " postnumre…";
  }
  if (mangler.length) {
    if (typeof _dispHentGeometri !== "function") {
      alert("Kunne ikke hente postnummer-geometri (script.js ikke indlæst).");
      _prioRyd(); return;
    }
    try {
      const hentet = await _dispHentGeometri(mangler.map(n => parseInt(n, 10)));
      Object.keys(hentet || {}).forEach(nr => {
        _prioGeoCache[String(nr).padStart(4, "0")] = hentet[nr];
      });
    } catch(e) {
      alert("Kunne ikke hente postnummer-geometri: " + e.message);
      _prioRyd(); return;
    } finally {
      // Skjul en evt. toast fra disponeringsområderne
      if (typeof _dispToastSkjul === "function") _dispToastSkjul();
      if (btn) {
        btn.disabled = false;
        btn.style.opacity = "";
        if (btnTekst !== null) btn.innerHTML = btnTekst;
      }
    }
  }

  // Tegn 3 først, så 1 ligger øverst hvis et postnummer optræder flere gange
  let manglendeGeo = 0;
  niveauer.slice().reverse().forEach(({ niveau, numre }) => {
    const farve = PRIO_FARVER[niveau];
    numre.forEach(nr => {
      const feat = _prioGeoCache[nr];
      if (!feat) { manglendeGeo++; return; }
      const lag = L.geoJSON(feat, {
        style: { color: farve, weight: 1, fillColor: farve, fillOpacity: 0.35 },
        interactive: false
      }).addTo(map);
      _prioLag.push(lag);
    });
  });

  _prioLegendVis(st, kat, niveauer);
  if (manglendeGeo) {
    _dispToast(manglendeGeo + " postnumre mangler i postnumre.geojson", 4000);
  }
}

// ── BOOT ─────────────────────────────────────────────────────────
async function initLeverandoerModul() {
  // Postnummerfilen er ca. 1 MB komprimeret — hent den lidt efter, så
  // kortet og de andre lag kommer først. Den bruges først ved hover.
  setTimeout(_levLoadPostnrMap, 2000);
  _levBuildControl();
  _levBuildUI();
  // Vaerkstedslaget lægges i den almindelige lagvælger, ikke i Disp-panelet.
  // layerControl er defineret i script.js, som indlaeses foer denne fil.
  _vaerkInit();

  // Hent kategorier fra SharePoint ved opstart. Uden dette bygges
  // lagvælgeren fra den hårdkodede fallback-liste, og kategorier oprettet
  // senere dukker først op når admin-panelet åbnes.
  //
  // Bevidst UDEN await: /kategorier kræver session, og et hængende kald
  // ville ellers forsinke hooksene nedenfor med hele timeout-perioden.
  // Uden login giver kaldet 401, _katLoad beholder fallback, og kortet
  // virker som før.
  _katLoad(true)
    .then(() => _levBuildEnhedRows())
    .catch(e => console.warn("Kategorier ved opstart:", e));

  // Hook ind i placeMarkerAndZoom så afstande opdateres når ny adresse søges
  if (typeof placeMarkerAndZoom === "function") {
    const _orig = window.placeMarkerAndZoom;
    window.placeMarkerAndZoom = function() {
      const r = _orig.apply(this, arguments);
      _enhedRenderDebounced(150);
      return r;
    };
  }

  // Opdater afstande også ved direkte klik på kortet
  map.on("click", function() {
    _enhedRenderDebounced(300);
  });

  // Nulstil afstande når den søgte adresse fjernes. currentMarker sættes
  // til null otte forskellige steder i script.js (luk-knapper, ny søgning,
  // popupclose, "Behold markører" fra m.fl.), men alle kalder først
  // map.removeLayer(currentMarker). layerremove fyrer synkront FØR
  // nulstillingen, så sammenligningen nedenfor rammer stadig.
  map.on("layerremove", function(e) {
    // Guarden skal stå først: _enhedRenderLag() kalder selv clearLayers()
    // på lag der ligger på kortet, hvilket udløser layerremove pr. markør.
    if (typeof currentMarker === "undefined" || e.layer !== currentMarker) return;
    _enhedRenderDebounced(200);
  });

  // Slukkes det kategorilag prioritetsvisningen hører til, ryddes fladerne.
  // De ligger direkte på kortet og ville ellers blive hængende.
  map.on("layerremove", function(e) {
    if (!_prioAktivKat) return;
    if (e.layer === _enhedKatLag[_prioAktivKat]) _prioRyd();
  });

  // Tændes der et kategorilag mere, er visningen ikke længere entydig —
  // fladerne hører til én kategori. Ryd med besked frem for at lade dem
  // stå og se ud som om de gælder begge lag.
  // Tændes et kategorilag, skal nærmeste-markøren beregnes på ny. Uden
  // dette virkede den gule markering kun når adressen blev valgt EFTER laget.
  // e.layer er selve laggruppen her — de enkelte markører som
  // _enhedRenderLag lægger i gruppen matcher ikke, så der er ingen løkke.
  map.on("layeradd", function(e) {
    const erKatLag = EGNE_KATEGORIER.some(k => _enhedKatLag[k.id] === e.layer);
    if (erKatLag) _enhedRenderDebounced(150);
  });

  // Slukkes et kategorilag, skal stationspopup'erne bygges om — de viser
  // enhederne i alle tændte lag, og gruppen for det slukkede lag skal ud.
  // Som ovenfor er e.layer selve laggruppen, ikke de enkelte markører
  // clearLayers() fjerner, så der er ingen løkke.
  map.on("layerremove", function(e) {
    const erKatLag = EGNE_KATEGORIER.some(k => _enhedKatLag[k.id] === e.layer);
    if (erKatLag) _enhedRenderDebounced(150);
  });

  map.on("layeradd", function(e) {
    if (!_prioAktivKat) return;
    const ny = EGNE_KATEGORIER.find(k =>
      k.id !== _prioAktivKat && _enhedKatLag[k.id] === e.layer);
    if (!ny) return;
    _prioRyd();
    _dispToast("Prioritetsvisning ryddet — " + ny.navn
      + " blev tændt. Vis kun ét lag ad gangen.", 5000);
  });
}

// ── LEAFLET LAYER CONTROL ────────────────────────────────────────
function _levBuildControl() {
  // Custom HTML-panel erstatter L.control.layers
  // Ingen Leaflet hover-logik — fuld kontrol over åbn/luk
  const wrap = document.createElement('div');
  wrap.className = 'lev-disp-ctrl';

  const levRows = LEV_KATEGORIER.map(k =>
    `<label class="lev-disp-row"><input type="checkbox" data-lag="lev-${k.id}"> ${k.ikon} ${k.navn}</label>`
  ).join('');

  wrap.innerHTML = `
    <button class="lev-disp-toggle" id="levDispToggle">Disp</button>
    <div class="lev-disp-panel" id="levDispPanel">
      <div class="lev-disp-section">${levRows}
        <label class="lev-disp-row"><input type="checkbox" data-lag="tilgaengelig"> 🟢 Tilgængelige leverandører</label>
      </div>
      <div class="lev-disp-divider"></div>
      <div class="lev-disp-section" id="levDispEnhedRows"></div>
      <div class="lev-disp-divider"></div>
      <div class="lev-disp-section lev-disp-rediger">
        <button class="lev-disp-rediger-btn" id="levRedigerLev">✏️ Rediger leverandører</button>
        <button class="lev-disp-rediger-btn" id="levRedigerEnheder">✏️ Rediger egne enheder</button>
        <button class="lev-disp-rediger-btn" id="levRedigerVaerk">🔧 Rediger værksteder</button>
      </div>
      <div class="lev-disp-divider" id="levLogDivider" style="display:none"></div>
      <div class="lev-disp-section" id="levLogSektion" style="display:none">
        <button class="lev-disp-rediger-btn" id="levTilgLogBtn">📋 Tilgængelighedslog</button>
      </div>
      <div class="lev-disp-divider" id="levStatDivider" style="display:none"></div>
      <div class="lev-disp-section" id="levStatBoks" style="display:none"></div>
      <div class="lev-disp-divider"></div>
      <div class="lev-disp-section" style="text-align:right">
        <button id="levLogUd" style="background:none;border:none;color:#8a97a5;
          font-size:11.5px;cursor:pointer;padding:2px 4px">🚪 Log ud</button>
      </div>
    </div>
  `;
  map.getContainer().appendChild(wrap);
  _levBuildEnhedRows();

  const toggleBtn = document.getElementById('levDispToggle');
  const panel     = document.getElementById('levDispPanel');

  // Disp-knap: tjek session og åbn/luk panel
  // Session-tjekket har timeout — uden den kunne knappen hænge lydløst
  // hvis kaldet til workeren blev stående i "Pending"
  toggleBtn.addEventListener('click', async function (e) {
    e.stopPropagation();

    if (panel.classList.contains('lev-disp-panel-aaben')) {
      panel.classList.remove('lev-disp-panel-aaben');
      return;
    }
    if (toggleBtn.dataset.venter === '1') return;   // ignorér dobbeltklik

    toggleBtn.dataset.venter = '1';
    toggleBtn.style.opacity  = '0.5';
    toggleBtn.style.cursor   = 'wait';
    try {
      const me = await _levFetchMedTimeout(`${LEV_SP_WORKER}/auth/me`,
        { credentials: 'include' }, LEV_TIMEOUT_MS, 'danmarkskort-sp/auth/me');
      if (me.ok) {
        const meData = await me.json().catch(() => ({}));
        _levAktivRolle = meData.role || _levAktivRolle;
        _levVisAdminKnapper(_levAktivRolle);
        await _katSikrHentet();
        panel.classList.add('lev-disp-panel-aaben');
      } else {
        const ok = await _levEnsureDisponering();
        if (ok) {
          await _katSikrHentet();
          panel.classList.add('lev-disp-panel-aaben');
        }
      }
    } catch (err) {
      console.warn('Disp session-tjek fejlede:', err);
      _levDispBesked(err && err.erTimeout
        ? '⚠️ Ingen forbindelse til serveren — prøv igen'
        : '⚠️ Session-tjek fejlede — prøv igen');
    } finally {
      toggleBtn.dataset.venter = '';
      toggleBtn.style.opacity  = '';
      toggleBtn.style.cursor   = '';
    }
  });

  // Klik paa kortet lukker panelet (via Leaflet event — interfererer ikke med marker-placement)
  map.on('click', function () {
    panel.classList.remove('lev-disp-panel-aaben');
  });

  // Stop klik inde i panelet fra at boble op til kortet
  L.DomEvent.disableClickPropagation(panel);
  // Panelet kan scrolle naar det er hoejere end skaermen. Uden det her
  // ville musehjulet zoome kortet i stedet for at rulle i listen.
  L.DomEvent.disableScrollPropagation(panel);

  // Checkbox-handlers
  wrap.querySelectorAll('input[type=checkbox]').forEach(function (cb) {
    cb.addEventListener('change', async function () {
      const lag = cb.dataset.lag;
      let layer = null;
      if (lag === 'tilgaengelig')         layer = levTilgaengeligLayer;
      else if (lag.startsWith('lev-'))    layer = _levKatLag[lag.slice(4)];
      else if (lag.startsWith('enhed-'))  layer = _enhedKatLag[lag.slice(6)];
      if (!layer) return;

      if (cb.checked) {
        map.addLayer(layer);
        // Vis kun indikator når der faktisk skal hentes noget
        const skalHente =
          lag === 'tilgaengelig' ||
          (lag.startsWith('lev-')   && !_levLoaded) ||
          (lag.startsWith('enhed-') && !_enhedLoaded);
        if (skalHente) _levLagIndikator(cb, true);
        try {
          // Tilgængelige leverandører
          if (lag === 'tilgaengelig') {
            await _levTilgLoad();
            _levTilgInterval = setInterval(_levTilgLoad, 180_000);
          }
          // Leverandør-kategorier
          const erLevKat = lag.startsWith('lev-');
          if (erLevKat && !_levLoaded) await _levLoad();
          // Egne enheder
          const erEnhedKat = lag.startsWith('enhed-');
          if (erEnhedKat && !_enhedLoaded) {
            const ok = await _levEnsureDisponering();
            if (!ok) { map.removeLayer(layer); cb.checked = false; }
            // Leverandørvogne i kategorien kræver også leverandørdata
            else await Promise.all([_enhedLoad(), _levLoaded ? null : _levLoad()]);
          } else if (erEnhedKat && !_levLoaded) {
            _levLoad();
          }
        } finally {
          // finally sikrer at spinneren altid fjernes, også ved fejl
          if (skalHente) _levLagIndikator(cb, false);
        }
      } else {
        map.removeLayer(layer);
        // Stop tilgængelighedsinterval når laget fjernes
        if (lag === 'tilgaengelig') {
          clearInterval(_levTilgInterval);
          _levTilgInterval = null;
          levTilgaengeligLayer.clearLayers();
        }
      }
    });
  });

  // Log ud. Sessionscookien er httpOnly, saa den kan kun ryddes af
  // workeren. Bagefter nulstilles de data der kraevede login, og lagene
  // slukkes — ellers ville man kunne blive siddende med enheder paa
  // skaermen efter at have logget ud.
  document.getElementById('levLogUd').addEventListener('click', async function (e) {
    e.stopPropagation();
    try {
      await fetch(`${LEV_SP_WORKER}/auth/logout`, {
        method: 'POST', credentials: 'include'
      });
    } catch (err) {
      console.warn('Logout:', err);
    }

    _levAktivRolle = null;
    _levVisAdminKnapper(null);
    _levLoaded     = false;
    _enhedLoaded   = false;
    _levStatHentet = false;
    _levData   = null;
    _enhedData = null;

    // Sluk alle lag der kraever login, og ryd fluebenene
    panel.querySelectorAll('input[type="checkbox"][data-lag]').forEach(cb => {
      if (!cb.checked) return;
      const lag = cb.dataset.lag;
      let layer = null;
      if      (lag === 'tilgaengelig')   layer = levTilgaengeligLayer;
      else if (lag.startsWith('lev-'))   layer = _levKatLag[lag.slice(4)];
      else if (lag.startsWith('enhed-')) layer = _enhedKatLag[lag.slice(6)];
      if (layer && map.hasLayer(layer)) map.removeLayer(layer);
      if (layer) layer.clearLayers();
      cb.checked = false;
    });
    clearInterval(_levTilgInterval);
    _levTilgInterval = null;

    panel.classList.remove('lev-disp-panel-aaben');
    _levDispBesked('👋 Du er logget ud');
  });

  document.getElementById('levRedigerVaerk').addEventListener('click', async function (e) {
    e.stopPropagation();
    panel.classList.remove('lev-disp-panel-aaben');
    await _vaerkOpenAdmin();
  });

  document.getElementById('levTilgLogBtn').addEventListener('click', async function (e) {
    e.stopPropagation();
    panel.classList.remove('lev-disp-panel-aaben');
    await _tilgLogAaben();
  });

  // Rediger-knapper
  document.getElementById('levRedigerLev').addEventListener('click', async function (e) {
    e.stopPropagation();
    panel.classList.remove('lev-disp-panel-aaben');
    await _levOpenAdmin();
  });
  document.getElementById('levRedigerEnheder').addEventListener('click', async function (e) {
    e.stopPropagation();
    panel.classList.remove('lev-disp-panel-aaben');
    await _enhedOpenAdmin();
  });

  // Gem wrap som _levLayerCtrl (bruges af _levUncheckLayer)
  _levLayerCtrl = wrap;

}

// Overkategorier (fx Dyreredning) der er foldet ud. Listen genbygges bl.a.
// første gang et lag tændes (data hentes), og uden denne huskeliste foldede
// gruppen sig sammen igen. Kun klik på overkategorien ændrer den.
const _levDispAabneGrupper = new Set();

// Bygger/genbygger enhed-checkboxes i Disp-panelet
// Kaldes ved init og efter _katLoad() så nye kategorier vises
function _levBuildEnhedRows() {
  const container = document.getElementById('levDispEnhedRows');
  if (!container) return;

  // Gem hvilke lag der er aktivt tændt ved at tjekke Leaflet-kortets aktive lag
  const aktiveLag = new Set();
  if (typeof map !== 'undefined' && typeof _enhedKatLag !== 'undefined') {
    Object.entries(_enhedKatLag).forEach(([id, layer]) => {
      if (map.hasLayer(layer)) aktiveLag.add('enhed-' + id);
    });
  }

  // Sikr at alle kategorier har et Leaflet-lag
  EGNE_KATEGORIER.forEach(k => {
    if (!_enhedKatLag[k.id]) _enhedKatLag[k.id] = L.layerGroup();
  });

  // Byg hierarkisk HTML: forældrekategorier øverst, underkategorier indrykket
  const foraeldre = EGNE_KATEGORIER.filter(k => !k.foralderId);
  const boern     = EGNE_KATEGORIER.filter(k =>  k.foralderId);

  let html = '';
  foraeldre.forEach(k => {
    const under = boern.filter(b => b.foralderId === k.id);
    if (under.length) {
      const gruppeAaben = _levDispAabneGrupper.has(k.id);
      html += `<div class="lev-disp-gruppe">`;
      html += `<div class="lev-disp-row lev-disp-foraeld" data-gruppe="${k.id}" style="cursor:pointer;user-select:none">
        ${k.ikon} ${k.navn} <span class="disp-pil">${gruppeAaben ? '▾' : '▸'}</span>
      </div>`;
      html += `<div class="lev-disp-under" style="padding-left:14px;display:${gruppeAaben ? 'block' : 'none'}">`;
      under.forEach(b => {
        html += `<label class="lev-disp-row" style="font-size:12px">
          <input type="checkbox" data-lag="enhed-${b.id}" data-foraeld="${k.id}"${aktiveLag.has('enhed-'+b.id) ? ' checked' : ''}> ${b.ikon} ${b.navn}
        </label>`;
      });
      html += `</div></div>`;
    } else {
      html += `<label class="lev-disp-row"><input type="checkbox" data-lag="enhed-${k.id}"${aktiveLag.has('enhed-'+k.id) ? ' checked' : ''}> ${k.ikon} ${k.navn}</label>`;
    }
  });
  container.innerHTML = html;

  // Klik paa foraelder-div folder ud/ind
  container.querySelectorAll('.lev-disp-foraeld').forEach(function(div) {
    div.addEventListener('click', function() {
      const under = div.nextElementSibling;
      if (!under) return;
      const aaben = under.style.display !== 'none';
      under.style.display = aaben ? 'none' : 'block';
      const pil = div.querySelector('.disp-pil');
      if (pil) pil.textContent = aaben ? '▸' : '▾';
      if (aaben) _levDispAabneGrupper.delete(div.dataset.gruppe);
      else       _levDispAabneGrupper.add(div.dataset.gruppe);
    });
  });

  // Bind handlers
  container.querySelectorAll('input[type=checkbox]').forEach(function(cb) {
    cb.addEventListener('change', async function() {
      const lag = cb.dataset.lag;
      const layer = _enhedKatLag[lag.slice(6)];
      if (!layer) return;
      if (cb.checked) {
        map.addLayer(layer);
        if (!_enhedLoaded) {
          let aktivCb = cb;
          _levLagIndikator(aktivCb, true);
          try {
            const ok = await _levEnsureDisponering();
            if (!ok) { map.removeLayer(layer); cb.checked = false; return; }
            await _katLoad();
            // Genbyg Disp-panel men bevar det aktuelle lag på kortet
            const aktivtLagId = lag;
            _levLagIndikator(aktivCb, false);   // det gamle element forsvinder nu
            _levBuildEnhedRows();
            // Sikr at det lag vi netop aktiverede stadig er på kortet og checked
            if (!map.hasLayer(layer)) map.addLayer(layer);
            const genCheckbox = container.querySelector(`input[data-lag="${aktivtLagId}"]`);
            if (genCheckbox) {
              genCheckbox.checked = true;
              aktivCb = genCheckbox;            // flyt indikatoren til det nye element
              _levLagIndikator(aktivCb, true);
            }
            // Leverandørvogne med samme kategori (fx PF Biler's TMA) står også
            // på laget. De kræver leverandørdata, som ellers først blev hentet,
            // når et leverandørlag blev tændt eller Rediger leverandører åbnet.
            await Promise.all([_enhedLoad(), _levLoaded ? null : _levLoad()]);
          } finally {
            _levLagIndikator(aktivCb, false);
          }
        } else if (!_levLoaded) {
          // Egne enheder er allerede hentet (session findes) — hent kun
          // leverandørerne. _levLoad tegner laget igen, når de er kommet.
          _levLoad();
        }
      } else {
        map.removeLayer(layer);
      }
    });
  });
}



// ── INDIKATOR VED LAG-INDLÆSNING ────────────────────────────────
// Første gang et lag aktiveres hentes data fra SharePoint, og det kan
// tage et par sekunder. Uden en indikator ser det ud som om intet sker,
// og man kommer til at klikke igen.
function _levSpinnerCSS() {
  if (document.getElementById("levSpinnerStyle")) return;
  const st = document.createElement("style");
  st.id = "levSpinnerStyle";
  st.textContent =
    "@keyframes levSpin{to{transform:rotate(360deg)}}" +
    ".lev-lag-spinner{display:inline-block;width:11px;height:11px;margin-left:6px;" +
    "border:2px solid rgba(0,0,0,0.15);border-top-color:#2980b9;border-radius:50%;" +
    "vertical-align:-1px;animation:levSpin 0.7s linear infinite}";
  document.head.appendChild(st);
}

function _levLagIndikator(cb, aktiv) {
  try {
    if (!cb) return;
    const label = cb.closest("label") || cb.parentElement;
    if (!label) return;
    if (aktiv) {
      _levSpinnerCSS();
      if (!label.querySelector(".lev-lag-spinner")) {
        const sp = document.createElement("span");
        sp.className = "lev-lag-spinner";
        label.appendChild(sp);
      }
      label.style.opacity = "0.6";
      cb.disabled = true;
    } else {
      const sp = label.querySelector(".lev-lag-spinner");
      if (sp) sp.remove();
      label.style.opacity = "";
      cb.disabled = false;
    }
  } catch (e) {
    console.warn("_levLagIndikator:", e);
  }
}

// ── LAYER CONTROL HELPERS ───────────────────────────────────────
function _levUncheckLayer(layer) {
  if (!_levLayerCtrl) return;
  _levLayerCtrl.querySelectorAll('input[type=checkbox]').forEach(function (cb) {
    const lag = cb.dataset.lag;
    let l = null;
    if (lag === 'tilgaengelig')         l = levTilgaengeligLayer;
    else if (lag && lag.startsWith('lev-'))   l = _levKatLag[lag.slice(4)];
    else if (lag && lag.startsWith('enhed-')) l = _enhedKatLag[lag.slice(6)];
    if (l === layer) cb.checked = false;
  });
}

// ── SP AUTH ──────────────────────────────────────────────────────
// ── TIMEOUT + DIAGNOSTIK ─────────────────────────────────────────
// Bevidst en selvstaendig kopi af hjaelperen i script.js, saa
// leverandoer-modulet ikke bliver afhaengigt af at script.js er indlaest.
const LEV_TIMEOUT_MS = 8000;

async function _levFetchMedTimeout(url, opts, ms, etiket) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const t0    = performance.now();
  try {
    const resp = await fetch(url, Object.assign({}, opts || {}, { signal: ctrl.signal }));
    if (typeof _netLog === "function") _netLog(etiket, performance.now() - t0, "HTTP " + resp.status);
    return resp;
  } catch (e) {
    const varighed = performance.now() - t0;
    if (e.name === "AbortError") {
      if (typeof _netLog === "function") _netLog(etiket, varighed, "TIMEOUT efter " + ms + " ms");
      const fejl = new Error("Timeout mod " + etiket);
      fejl.erTimeout = true;
      throw fejl;
    }
    if (typeof _netLog === "function") _netLog(etiket, varighed, "FEJL: " + e.message);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Kort besked ved Disp-knappen naar noget gaar galt
function _levDispBesked(tekst) {
  try {
    let el = document.getElementById("levDispBesked");
    if (!el) {
      el = document.createElement("div");
      el.id = "levDispBesked";
      el.style.cssText = "position:fixed;top:12px;left:50%;transform:translateX(-50%);" +
        "background:rgba(192,57,43,0.95);color:#fff;padding:8px 18px;border-radius:8px;" +
        "z-index:10000;font-size:13px;box-shadow:0 2px 8px rgba(0,0,0,0.25);pointer-events:none;";
      document.body.appendChild(el);
    }
    el.textContent = tekst;
    el.style.display = "block";
    if (el._timer) clearTimeout(el._timer);
    el._timer = setTimeout(function () { el.style.display = "none"; }, 4000);
  } catch (e) { console.warn("_levDispBesked:", e); }
}

async function _levSpFetch(path, options) {
  const url  = LEV_SP_WORKER + path;
  const opts = Object.assign({}, options || {});
  opts.credentials = "include";
  if (!opts.headers) opts.headers = {};

  let resp = await fetch(url, opts);
  if (resp.status === 401) {
    const ok = await _levEnsureLogin();
    if (!ok) return resp;
    resp = await fetch(url, opts);
  }
  return resp;
}

// Drift-login: kraever rolle 'drift' eller 'admin' - bruges til redigering
async function _levEnsureDrift() {
  if (_levLoginProgress) return false;
  _levLoginProgress = true;
  try {
    const me = await fetch(`${LEV_SP_WORKER}/auth/me`, { credentials: "include" });
    if (me.ok) {
      const data = await me.json();
      _levAktivRolle = data.role || null;
      _levVisAdminKnapper(_levAktivRolle);
      if (data.role === "admin" || data.role === "drift") return true;
      // Har kun læse-session — bed om driftkoordinator-kode
    }
    const code = await _levSpoergKode("Redigering kræver driftkoordinatorkode");
    if (!code?.trim()) return false;
    const login = await fetch(`${LEV_SP_WORKER}/auth/login`, {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code.trim() })
    });
    if (!login.ok) {
      const err = await login.json().catch(() => ({}));
      if (err.error === "too_many_attempts") {
        alert("For mange fejlede forsøg — prøv igen om en time.");
      } else {
        alert("Forkert kode – prøv igen.");
      }
      return false;
    }
    const data = await login.json();
    if (data.role !== "admin" && data.role !== "drift") {
      alert("Denne kode giver ikke redigeringsadgang.");
      return false;
    }
    _levVelkomst(data.role);
    return true;
  } finally {
    _levLoginProgress = false;
  }
}
// Alias for bagudkompatibilitet
const _levEnsureLogin = _levEnsureDrift;

// Disponering-login: accepterer admin eller read-session
/***************************************************
 * Kodedialog med skjult indtastning.
 *
 * Browserens prompt() viser altid teksten i klartekst, hvilket gjorde
 * det muligt at aflure koden over skulderen. Derfor en egen dialog med
 * type="password" og mulighed for at vise koden bevidst.
 *
 * Returnerer koden, eller null hvis der annulleres.
 ***************************************************/
function _levSpoergKode(besked) {
  return new Promise(function(resolve) {
    var eksisterende = document.getElementById("levKodeOverlay");
    if (eksisterende) eksisterende.remove();

    var overlay = document.createElement("div");
    overlay.id = "levKodeOverlay";
    overlay.className = "lev-kode-overlay";
    overlay.innerHTML =
        '<div class="lev-kode-boks">'
      +   '<div class="lev-kode-hdr">\uD83D\uDD11 ' + _esc(besked) + '</div>'
      +   '<div class="lev-kode-felt">'
      +     '<input type="password" id="levKodeInput" autocomplete="off'
      +       '" placeholder="Adgangskode">'
      +     '<button type="button" id="levKodeVis" title="Vis kode">\uD83D\uDC41\uFE0F</button>'
      +   '</div>'
      +   '<div class="lev-kode-knapper">'
      +     '<button type="button" id="levKodeAnnuller">Annuller</button>'
      +     '<button type="button" id="levKodeOk" class="lev-kode-ok">Log ind</button>'
      +   '</div>'
      + '</div>';
    document.body.appendChild(overlay);

    var input = document.getElementById("levKodeInput");
    var lukket = false;
    function luk(svar) {
      if (lukket) return;
      lukket = true;
      overlay.remove();
      resolve(svar);
    }

    document.getElementById("levKodeOk").addEventListener("click", function() {
      luk(input.value);
    });
    document.getElementById("levKodeAnnuller").addEventListener("click", function() {
      luk(null);
    });
    document.getElementById("levKodeVis").addEventListener("click", function() {
      input.type = (input.type === "password") ? "text" : "password";
      input.focus();
    });
    input.addEventListener("keydown", function(e) {
      e.stopPropagation();   // kortets tastaturgenveje maa ikke reagere
      if (e.key === "Enter")  { e.preventDefault(); luk(input.value); }
      if (e.key === "Escape") { e.preventDefault(); luk(null); }
    });
    // Klik uden for boksen annullerer
    overlay.addEventListener("click", function(e) {
      if (e.target === overlay) luk(null);
    });

    setTimeout(function() { try { input.focus(); } catch (e) {} }, 40);
  });
}

async function _levEnsureDisponering() {
  if (_levLoginProgress) return false;
  _levLoginProgress = true;
  try {
    const me = await fetch(`${LEV_SP_WORKER}/auth/me`, { credentials: "include" });
    if (me.ok) {
      const meData = await me.json().catch(() => ({}));
      _levAktivRolle = meData.role || null;
      _levVisAdminKnapper(_levAktivRolle);
      return true; // enhver gyldig session
    }

    const code = await _levSpoergKode("Disponering kræver login");
    if (!code?.trim()) return false;
    const login = await fetch(`${LEV_SP_WORKER}/auth/login`, {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code.trim() })
    });
    if (!login.ok) {
      const err = await login.json().catch(() => ({}));
      if (err.error === "too_many_attempts") {
        alert("For mange fejlede forsøg — prøv igen om en time.");
      } else {
        alert("Forkert kode – prøv igen.");
      }
      return false;
    }
    // Velkomstbesked baseret paa rolle
    const loginData = await login.json().catch(() => ({}));
    _levVelkomst(loginData.role);
    return true;
  } finally {
    _levLoginProgress = false;
  }
}

/***************************************************
 * Knapper der kun må ses af administrator
 *
 * "Nyt sted" gemmer via GitHub API med et personligt token i
 * localStorage. Andre brugere har intet token, og gem fejlede
 * derfor lydløst. Knappen er nu skjult i HTML og vises kun her.
 ***************************************************/
// — BRUGSSTATISTIK —─────────────────
// Kun admin. Workeren tæller logins pr. døgn (dansk midnat) i KV.
let _levStatHentet = false;
let _levStatData   = null;   // seneste svar fra /stats — bruges af login-loggen

async function _levHentStat() {
  const boks = document.getElementById("levStatBoks");
  const del  = document.getElementById("levStatDivider");
  if (!boks) return;

  boks.style.display = "";
  if (del) del.style.display = "";
  boks.innerHTML = `<div style="font-size:11.5px;color:#8a97a5;padding:2px 0">⏳ Henter statistik…</div>`;

  try {
    const r = await _levFetchMedTimeout(`${LEV_SP_WORKER}/stats?dage=14`,
      { credentials: "include" }, LEV_TIMEOUT_MS, "danmarkskort-sp/stats");
    if (!r.ok) throw new Error("HTTP " + r.status);
    const data = await r.json();
    if (!data.ok) throw new Error(data.error || "ukendt fejl");
    _levStatData = data;
    _levStatVis(data);
    _levStatHentet = true;
  } catch (e) {
    boks.innerHTML = `<div style="font-size:11.5px;color:#c0392b;padding:2px 0">`
      + `⚠️ Statistik kunne ikke hentes</div>`;
    console.warn("Statistik:", e);
  }
}

function _levStatVis(data) {
  const boks = document.getElementById("levStatBoks");
  if (!boks) return;

  const dage  = data.dage || [];
  const idag  = data.idag || { logins: 0, roller: {} };
  const total = dage.reduce((s, d) => s + (d.logins || 0), 0);
  const top   = Math.max(1, ...dage.map(d => d.logins || 0));

  const rolleTekst = Object.keys(idag.roller || {})
    .map(r => `${r}: ${idag.roller[r]}`).join(" · ") || "ingen endnu";

  // Ældst til venstre, så i dag står yderst til højre
  const soejler = dage.slice().reverse().map(dg => {
    const h = Math.round(((dg.logins || 0) / top) * 22);
    const iDag = dg.dato === idag.dato;
    return `<div title="${dg.dato}: ${dg.logins || 0} logins"
      style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;height:24px">
      <div style="height:${Math.max(h, 1)}px;border-radius:2px 2px 0 0;
        background:${iDag ? "#27ae60" : "#9fb3c8"}"></div></div>`;
  }).join("");

  // Sammenfoldet som standard: én linje, så admin-panelet ikke bliver
  // længere end disponenternes. Klik folder ud; valget huskes.
  const aaben = localStorage.getItem("lev_stat_aaben") === "1";
  boks.innerHTML =
      `<div id="levStatHoved" style="font-size:11.5px;font-weight:700;color:#5a6a7a;cursor:pointer;`
    +   `display:flex;align-items:center;gap:6px;user-select:none" title="Fold ud / ind">`
    +   `<span style="flex:1">📊 Brug i dag · <span style="color:#27ae60">${idag.logins || 0}</span> logins`
    +   (idag.fejl ? ` <span style="color:#c0392b;font-weight:600">· ❌ ${idag.fejl}</span>` : "")
    +   `</span><span id="levStatPil" style="font-size:10px">${aaben ? "▾" : "▸"}</span></div>`
    + `<div id="levStatIndhold" style="display:${aaben ? "block" : "none"};margin-top:4px">`
    + `<div style="display:flex;align-items:baseline;gap:6px">`
    + `<span style="font-size:22px;font-weight:700;color:#27ae60">${idag.logins || 0}</span>`
    + `<span style="font-size:11px;color:#8a97a5">logins</span></div>`
    + `<div style="font-size:10.5px;color:#8a97a5;margin-bottom:6px">${_esc(rolleTekst)}</div>`
    + `<div style="display:flex;gap:2px;align-items:flex-end">${soejler}</div>`
    + `<div style="display:flex;justify-content:space-between;font-size:10px;color:#a8b4c0;margin-top:2px">`
    + `<span>14 dage siden</span><span>i dag</span></div>`
    + `<div style="font-size:10.5px;color:#8a97a5;margin-top:4px">`
    + `${total} logins over 14 døgn</div>`
    + `<div style="font-size:10px;color:#a8b4c0;margin-top:2px;line-height:1.4">`
    + `Døgn fra midnat dansk tid. Tæller logins, ikke personer.</div>`
    + `<div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px">`
    + `<button id="levStatLogBtn" style="font-size:11px;padding:3px 8px;cursor:pointer;border:1px solid #cdd5df;`
    +   `border-radius:4px;background:#f7f9fb;color:#2c3e50">📋 Vis log</button>`
    + (idag.fejl ? `<span style="font-size:10.5px;color:#c0392b">❌ ${idag.fejl} fejlede i dag</span>` : "")
    + `</div>`
    + `</div>`;   // slut levStatIndhold
  document.getElementById("levStatLogBtn")?.addEventListener("click", _levLoginLogVis);
  document.getElementById("levStatHoved")?.addEventListener("click", () => {
    const ind = document.getElementById("levStatIndhold");
    const vis = ind.style.display === "none";
    ind.style.display = vis ? "block" : "none";
    document.getElementById("levStatPil").textContent = vis ? "▾" : "▸";
    try { localStorage.setItem("lev_stat_aaben", vis ? "1" : "0"); } catch (e) {}
  });
}

// ── Login-log ────────────────────────────────────────────────────
// Tidspunkt og rolle for hvert login og hvert fejlet forsøg, de seneste
// 14 døgn. Kun admin (data kommer fra /stats). Ingen IP-adresser gemmes.
const _LEV_LOG_ROLLER = {
  admin:    { tekst: "Admin",             farve: "#8e44ad" },
  drift:    { tekst: "Driftkoordinator",  farve: "#2980b9" },
  read:     { tekst: "Disponent",         farve: "#27ae60" },
  fejl:     { tekst: "❌ Forkert kode",    farve: "#c0392b" },
  spaerret: { tekst: "⛔ Spærret – for mange forsøg", farve: "#c0392b" }
};

function _levLoginLogVis() {
  document.getElementById("levLoginLogOverlay")?.remove();
  const o = document.createElement("div");
  o.id = "levLoginLogOverlay";
  o.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:3000;"
    + "display:flex;align-items:center;justify-content:center;padding:16px";
  o.innerHTML = `
    <div style="background:#fff;border-radius:10px;width:100%;max-width:440px;max-height:80vh;
                display:flex;flex-direction:column;box-shadow:0 8px 30px rgba(0,0,0,.25)">
      <div style="display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid #e6eaee">
        <b style="flex:1;font-size:14px;color:#2c3e50">📋 Login-log – 14 døgn</b>
        <label style="font-size:11.5px;color:#5a6a7a;display:flex;gap:4px;align-items:center;cursor:pointer">
          <input type="checkbox" id="levLogKunFejl"> Kun fejlede</label>
        <button id="levLogOpdater" title="Opdater" style="border:none;background:none;cursor:pointer;font-size:14px">↻</button>
        <button id="levLogLuk" title="Luk" style="border:none;background:none;cursor:pointer;font-size:16px">✕</button>
      </div>
      <div id="levLogListe" style="overflow-y:auto;padding:6px 14px 12px;font-size:12.5px"></div>
      <div style="padding:8px 14px;border-top:1px solid #e6eaee;font-size:10.5px;color:#8a97a5;line-height:1.4">
        Dansk tid. Koderne er fælles pr. rolle, så loggen viser hvornår og hvilken rolle — ikke hvem.
      </div>
    </div>`;
  document.body.appendChild(o);

  const luk = () => o.remove();
  o.addEventListener("click", e => { if (e.target === o) luk(); });
  document.getElementById("levLogLuk").addEventListener("click", luk);
  document.getElementById("levLogKunFejl").addEventListener("change", _levLoginLogTegn);
  document.getElementById("levLogOpdater").addEventListener("click", async () => {
    document.getElementById("levLogListe").innerHTML =
      `<div style="color:#8a97a5;padding:8px 0">⏳ Henter…</div>`;
    await _levHentStat();
    _levLoginLogTegn();
  });
  _levLoginLogTegn();
}

function _levLoginLogTegn() {
  const liste = document.getElementById("levLogListe");
  if (!liste) return;
  const kunFejl = document.getElementById("levLogKunFejl")?.checked;
  const dage = (_levStatData && _levStatData.dage) || [];

  const html = dage.map(dg => {
    let linjer = (dg.log || []).slice()
      .sort((a, b) => String(b.t).localeCompare(String(a.t)));   // nyeste øverst
    if (kunFejl) linjer = linjer.filter(l => l.r === "fejl" || l.r === "spaerret");
    if (!linjer.length) return "";
    const datoTekst = new Date(dg.dato + "T12:00:00").toLocaleDateString("da-DK",
      { weekday: "long", day: "numeric", month: "long" });
    const raekker = linjer.map(l => {
      const rolle = _LEV_LOG_ROLLER[l.r] || { tekst: l.r, farve: "#5a6a7a" };
      const kl = new Date(l.t).toLocaleTimeString("da-DK",
        { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Europe/Copenhagen" });
      return `<div style="display:flex;gap:10px;padding:3px 0;border-bottom:1px solid #f3f5f7">
        <span style="font-variant-numeric:tabular-nums;color:#5a6a7a;min-width:62px">${_esc(kl)}</span>
        <span style="color:${rolle.farve};font-weight:600">${_esc(rolle.tekst)}</span>
      </div>`;
    }).join("");
    const fuld = dg.logFuld
      ? `<div style="font-size:10.5px;color:#c0392b;padding:3px 0">Loggen for dagen er fuld (500 linjer) — senere linjer er ikke gemt.</div>` : "";
    return `<div style="margin-top:8px">
      <div style="font-weight:700;color:#2c3e50;padding:4px 0;text-transform:capitalize">${_esc(datoTekst)}
        <span style="font-weight:400;color:#8a97a5;text-transform:none"> · ${dg.logins || 0} logins${
          dg.fejl ? `, ${dg.fejl} fejlede` : ""}</span></div>
      ${raekker}${fuld}
    </div>`;
  }).join("");

  liste.innerHTML = html || `<div style="color:#8a97a5;padding:10px 0">${
    kunFejl ? "Ingen fejlede forsøg i perioden." :
    "Ingen logins registreret endnu. Loggen starter fra nu — ældre dage har kun tallene."}</div>`;
}

function _levVisAdminKnapper(role) {
  try {
    const stjerne = document.getElementById("cpOpenBtn");
    if (stjerne) stjerne.style.display = (role === "admin") ? "" : "none";

    // Statistik er admin-only. Hentes første gang panelet åbnes,
    // så disponenter aldrig udløser kaldet.
    const boks = document.getElementById("levStatBoks");
    const del  = document.getElementById("levStatDivider");
    if (role === "admin") {
      if (!_levStatHentet) _levHentStat();
      else { if (boks) boks.style.display = ""; if (del) del.style.display = ""; }
    } else {
      if (boks) boks.style.display = "none";
      if (del)  del.style.display  = "none";
    }

    // Loggen indeholder historik og positioner og er derfor admin-only
    const logSek = document.getElementById("levLogSektion");
    const logDel = document.getElementById("levLogDivider");
    const visLog = (role === "admin") ? "" : "none";
    if (logSek) logSek.style.display = visLog;
    if (logDel) logDel.style.display = visLog;
  } catch (e) {
    console.warn("_levVisAdminKnapper:", e);
  }
}

// Velkomst-toast ved login
function _levVelkomst(role) {
  _levAktivRolle = role || null;
  _levVisAdminKnapper(_levAktivRolle);
  const beskeder = {
    admin:  "Velkommen, administrator 👋",
    drift:  "Velkommen, driftkoordinator 👋",
    read:   "Velkommen, disponent 👋"
  };
  const tekst = beskeder[role] || "Velkommen 👋";
  const toast = document.createElement('div');
  toast.textContent = tekst;
  toast.style.cssText = [
    "position:fixed","top:60px","left:50%","transform:translateX(-50%)",
    "background:#1a6fa3","color:#fff","padding:10px 22px",
    "border-radius:8px","font-size:15px","font-weight:600",
    "z-index:9999","pointer-events:none","box-shadow:0 2px 8px rgba(0,0,0,0.25)",
    "transition:opacity 0.4s"
  ].join(";");
  document.body.appendChild(toast);
  setTimeout(() => { toast.style.opacity = "0"; }, 2000);
  setTimeout(() => { toast.remove(); }, 2500);
}

// ── DATA LOADING ─────────────────────────────────────────────────
async function _levLoad() {
  try {
    // GET /leverandoerer kræver gyldig session (samme niveau som /enheder)
    const resp = await _levSpFetch("/leverandoerer");
    if (!resp || !resp.ok) { console.warn("Leverandørdata fejlede:", resp?.status); return; }
    const data = await resp.json();
    _levData   = data.leverandoerer || [];
    _levLoaded = true;
    _levBuildMarkers();
    // Leverandørvogne med kategori (fx TMA) står også på kategorilagene
    if (typeof _enhedRenderDebounced === "function") _enhedRenderDebounced(50);
  } catch (e) {
    console.warn("Leverandørmodul: load fejlede", e);
  }
}

// Postnummer → kommunekode, til at farve prioritetsområder.
// Kommer fra postnumre.geojson (fast fil, dannet fra DAGI), hvor hvert
// postnummer har "kommune" = den kommune der dækker mest af det.
// DAWA's /postnumre lukkede 1/10-2026.
async function _levLoadPostnrMap() {
  try {
    const g = (typeof hentPostnumreGeo === "function")
      ? await hentPostnumreGeo()
      : await (await fetch("postnumre.geojson")).json();
    _levPostnrMap = {};
    (g?.features || []).forEach(f => {
      const nr  = f.properties?.nr;
      const kom = f.properties?.kommune;
      if (nr && kom) _levPostnrMap[nr] = [kom];
    });
  } catch (e) { console.warn("Leverandørmodul: postnr-kort fejlede", e); }
}

// ── MARKØRER ─────────────────────────────────────────────────────
// Bindes både ved popupopen OG ved setPopupContent (klik -> fuld popup)
function _levBindPopupHandlers(el) {
  if (!el) return;
  _levBindUadKnapper(el);
  _levBindInfoRediger(el);
  el.querySelectorAll(".lev-prio-dep-btn").forEach(b => {
    if (b.dataset.handlerBound) return;
    b.dataset.handlerBound = "1";
    b.addEventListener("click", ev => {
      ev.stopPropagation();
      const lev = (_levData || []).find(l => String(l.id) === b.dataset.levid);
      const adr = lev && (lev.arbejdsAdresser || []).find(a => String(a.id) === b.dataset.adrid);
      if (!adr) { alert("Depotet blev ikke fundet."); return; }
      _prioToggle({ id: "lev:" + lev.id + ":" + adr.id,
                    navn: lev.navn + (adr.label ? " · " + adr.label : ""),
                    prioPnr: adr.prioPnr }, b);
    });
  });
  el.querySelectorAll(".lev-popup-vogn-hdr-click").forEach(hdr => {
    if (hdr.dataset.handlerBound) return;
    hdr.dataset.handlerBound = "1";
    hdr.addEventListener("click", () => {
      const detail = hdr.nextElementSibling;
      if (!detail) return;
      const open = detail.style.display !== "none";
      detail.style.display = open ? "none" : "block";
      hdr.classList.toggle("lev-popup-vogn-hdr-open", !open);
    });
  });
  el.querySelectorAll(".lev-popup-vogn-img-full").forEach(img => {
    if (img.dataset.handlerBound) return;
    img.dataset.handlerBound = "1";
    img.addEventListener("click", e => { e.stopPropagation(); _levLightbox(img.src, _levGalleriSrcs(img)); });
  });
  el.querySelectorAll(".lev-flyt-lev-vogn-btn").forEach(btn => {
    if (btn.dataset.handlerBound) return;
    btn.dataset.handlerBound = "1";
    btn.addEventListener("click", () => _levFlytVognDialog(btn.dataset.levid, btn.dataset.vognid, btn.dataset.fraadrid));
  });
}

// Flyt TMA-vogn fra ét depot til et andet inden for samme leverandør
async function _levFlytVognDialog(levId, vognId, fraAdrId) {
  const lev  = (_levData || []).find(l => l.id === levId);
  const vogn = (lev?.vogne || []).find(v => v.id === vognId);
  const fraAdr = (lev?.arbejdsAdresser || []).find(a => a.id === fraAdrId);
  if (!lev || !vogn || !fraAdr) { alert("Vogn eller depot ikke fundet."); return; }

  const destinationer = (lev.arbejdsAdresser || []).filter(a => a.id !== fraAdrId);
  if (!destinationer.length) { alert("Ingen andre depoter at flytte til."); return; }

  const valg = destinationer.map((a, i) => `${i}: ${a.label || a.vej || a.id}`).join("\n");
  const input = prompt(
    `Flyt vogn ${vogn.vognnummer || "?"} (${vogn.beskrivelse || ""}) fra:\n${fraAdr.label || fraAdr.vej}\n\nTil depot (indtast nummer):\n${valg}`
  );
  if (input === null || input.trim() === "") return;

  const idx = parseInt(input.trim());
  if (isNaN(idx) || idx < 0 || idx >= destinationer.length) { alert("Ugyldigt valg."); return; }

  const tilAdr = destinationer[idx];

  try {
    const r = await _levSpFetch("/leverandoerer/flytvogn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ levId: lev.id, vognId, tilAdrId: tilAdr.id })
    });
    if (!r.ok) throw new Error("Gem fejlede");
    await _levLoad();
    alert(`✅ Vogn ${vogn.vognnummer || "?"} flyttet til ${tilAdr.label || tilAdr.vej}`);
  } catch (e) {
    alert("Flyt fejlede: " + e.message);
  }
}

// Leverandører på samme adresse (21/12-2026): markørerne lå præcis oven på
// hinanden, så kun den øverste kunne ses. Adresser med samme koordinat
// (afrundet til ca. 1 m) får hver sin plads i en lille række/cirkel om
// punktet. Kun IKONET flyttes nogle pixels (via iconAnchor) — markørens
// position er stadig den rigtige adresse. Samme leverandør i begge
// kategorilag beholder samme plads, så de to lag stadig dækker hinanden.
function _levSammeStedNoegle(adr) {
  return Number(adr.lat).toFixed(5) + "," + Number(adr.lon).toFixed(5);
}

function _levSammeStedForskydning(i, n) {
  if (n < 2) return [0, 0];
  // Afstand så 22 px-ikoner ikke overlapper (korde >= 24 px)
  const r = Math.max(13, 12 / Math.sin(Math.PI / n));
  // To: side om side. Flere: cirkel startende foroven.
  const start = n === 2 ? Math.PI : -Math.PI / 2;
  const v = start + i * 2 * Math.PI / n;
  return [Math.round(r * Math.cos(v)), Math.round(r * Math.sin(v))];
}

function _levBuildMarkers() {
  LEV_KATEGORIER.forEach(k => _levKatLag[k.id].clearLayers());

  // Første gennemløb: find adresser der deler koordinat. Tæller kun
  // adresser der faktisk får en markør (samme betingelser som nedenfor).
  const _sted = new Map();   // nøgle -> antal adresser
  const _plads = new Map();  // adr-objekt -> index på stedet
  (_levData || []).filter(l => l.aktiv !== false).forEach(lev => {
    const kategorier = (lev.kategorier?.length ? lev.kategorier : (lev.kategori ? [lev.kategori] : []));
    if (!kategorier.length) return;
    (lev.arbejdsAdresser || []).forEach(adr => {
      if (!adr.lat || !adr.lon) return;
      const adrKategorier = (adr.kategorier?.length) ? adr.kategorier : kategorier;
      if (!adrKategorier.some(katId => _levKatLag[katId])) return;
      const k = _levSammeStedNoegle(adr);
      const i = _sted.get(k) || 0;
      _plads.set(adr, i);
      _sted.set(k, i + 1);
    });
  });

  (_levData || []).filter(l => l.aktiv !== false).forEach(lev => {
    // Støt både nyt (kategorier[]) og gammelt (kategori) format
    const kategorier = (lev.kategorier?.length ? lev.kategorier : (lev.kategori ? [lev.kategori] : []));
    if (!kategorier.length) return;

    (lev.arbejdsAdresser || []).forEach(adr => {
      if (!adr.lat || !adr.lon) return;

      // Brug adressens egne kategorier hvis sat, ellers arv fra leverandøren
      const adrKategorier = (adr.kategorier?.length) ? adr.kategorier : kategorier;

      // Ikonets forskydning hvis flere leverandører deler koordinaten
      const forskyd = _levSammeStedForskydning(
        _plads.get(adr) || 0, _sted.get(_levSammeStedNoegle(adr)) || 1);

      // Én markør per kategori-lag
      adrKategorier.forEach(katId => {
        const katLag = _levKatLag[katId];
        if (!katLag) return;

        let closeTimer = null;
        let isFullOpen = false;
        const marker = L.marker([adr.lat, adr.lon], { icon: _levIcon(lev, katId, adr, forskyd) })
          .bindPopup(_levMiniPopupHTML(lev, adr), { maxWidth: 280, className: "lev-leaflet-popup" })
          .on("mouseover", function () {
            if (isFullOpen) return;
            clearTimeout(closeTimer);
            this.setPopupContent(_levMiniPopupHTML(lev, adr));
            this.openPopup();
            _levHighlight(lev, adr);
          })
          .on("mouseout", function () {
            if (isFullOpen) return;
            const self = this;
            closeTimer = setTimeout(() => {
              self.closePopup();
              _levClearHighlights();
            }, 250);
          })
          .on("click", function () {
            clearTimeout(closeTimer);
            isFullOpen = true;
            this.setPopupContent(_levFullPopupHTML(lev, adr));
            this.openPopup();
            _levHighlight(lev, adr);
            // Bind handlers direkte efter setPopupContent — popupopen fyrer ikke ved content-skift
            const popup = this.getPopup();
            if (popup) setTimeout(() => _levBindPopupHandlers(popup.getElement(), closeTimer), 0);
          })
          .on("popupclose", function () {
            isFullOpen = false;
            _levClearHighlights();
          })
          .on("popupopen", function () {
            const el = this.getPopup().getElement();
            if (!el) return;
            el.addEventListener("mouseenter", () => clearTimeout(closeTimer));
            el.addEventListener("mouseleave", () => {
              if (isFullOpen) return;
              const self = this;
              closeTimer = setTimeout(() => {
                self.closePopup();
                _levClearHighlights();
              }, 250);
            });
            _levBindPopupHandlers(el, closeTimer);
          });

        katLag.addLayer(marker);
      });
    });
  });
}

// ── TILGÆNGELIGHED – LAG ─────────────────────────────────────────
async function _levTilgLoad() {
  try {
    const resp = await fetch(`${LEV_SP_WORKER}/tilgaengelig`);
    if (!resp.ok) { console.warn("Tilgængelighed: fejl", resp.status); return; }
    const data = await resp.json();
    const aktive = data.aktive || [];
    // Bruges til at lade en ledigmelding tilsidesaette arvet UAD
    _levTilgVognNumre = new Set(aktive
      .map(a => String(a.vognNr || "").trim().toLowerCase())
      .filter(Boolean));
    _levTilgKontakt = new Map(aktive
      .filter(a => a.kontaktTlf && a.vognNr)
      .map(a => [String(a.vognNr).trim().toLowerCase(), String(a.kontaktTlf)]));
    // Vogne på fast rytme, der har meldt fravær lige nu, vises grå — så man
    // kan se, hvorfor en vogn, der normalt står der, ikke er tilgængelig.
    // De tæller ikke som "meldt tilgængelig" (ovenfor).
    _levTilgBuildMarkers([...aktive, ...(data.iFravaer || []).map(r => ({ ...r, status: "fravaer" }))]);

    // Vis besked hvis ingen er tilgængelige
    if (aktive.length === 0) _levTilgToast("Ingen leverandører meldt tilgængelig");
  } catch (e) {
    console.warn("Tilgængelighed: load fejlede", e);
  }
}

function _levTilgToast(besked) {
  const eksisterende = document.getElementById("lev-tilg-toast");
  if (eksisterende) eksisterende.remove();

  const toast = document.createElement("div");
  toast.id = "lev-tilg-toast";
  toast.textContent = besked;
  toast.style.cssText = [
    "position:fixed", "bottom:60px", "left:50%", "transform:translateX(-50%)",
    "background:rgba(0,0,0,0.75)", "color:#fff", "padding:10px 20px",
    "border-radius:8px", "font-size:14px", "z-index:9999",
    "pointer-events:none", "white-space:nowrap",
    "transition:opacity 0.4s"
  ].join(";");
  document.body.appendChild(toast);
  setTimeout(() => { toast.style.opacity = "0"; }, 2500);
  setTimeout(() => { toast.remove(); }, 3000);
}

function _levTilgBuildMarkers(aktive) {
  levTilgaengeligLayer.clearLayers();

  // Gruppér alle records per unik position (lat/lon)
  const byPos = new Map();
  aktive.forEach(rec => {
    (rec.adresser || []).forEach(adr => {
      if (!adr.lat || !adr.lon) return;
      const key = `${parseFloat(adr.lat).toFixed(5)},${parseFloat(adr.lon).toFixed(5)}`;
      if (!byPos.has(key)) byPos.set(key, { lat: adr.lat, lon: adr.lon, label: adr.label, records: [] });
      byPos.get(key).records.push(rec);
    });
  });

  // Én markør per unik position
  byPos.forEach(({ lat, lon, label, records }) => {
    // En vogn vises allerede et halvt minut foer vagtstart, saa disponenten
    // kan vaelge at vente paa en naer ressource. Prikken er graa saa laenge
    // ALLE paa stedet er paa vej — er bare én klar, er den groen.
    const kunKommende = records.every(r => r.status === "kommende" || r.status === "fravaer");
    const farve = kunKommende ? "#95a5a6" : (records[0].levFarve || "#27ae60");
    const kat   = LEV_KATEGORIER.find(k => k.id === records[0].levKategori);
    const antal = records.length;

    // Byg én popup-række per tilgængelig vogn
    // kilde skelner mellem en aktiv melding fra vognmanden og en vogn der
    // er tilgaengelig efter sin faste rytme. Forskellen skal vaere synlig:
    // en melding er nogen der aktivt har sagt god for det lige nu, mens
    // rytmen er et skema — og skemaet kan vaere glemt at melde fra paa.
    // En plan-record har ingen fra/til, kun planTil, saa uden det her
    // ville der staa "? → ?".
    const vognRækker = records.map(rec => {
      const efterPlan = rec.kilde === "plan";
      const klok = _levTidMedDag;
      // Rytmens klokkeslæt er "16:30"; vis dem som resten af popuppen (16.30)
      const kl = t => String(t || "").replace(":", ".");
      // Hele vagten: start–slut. Plan har starterTil, en melding har til.
      const kommendeSlut = efterPlan ? kl(rec.starterTil) : (rec.til ? klok(rec.til) : "");
      const tid = rec.status === "fravaer"
        ? `🔴 <b>Meldt fra til ${_esc(klok(rec.fravaerTil))}</b>`
          + `${rec.planTil ? " · fast rytme til " + _esc(kl(rec.planTil)) : ""}`
          + `${rec.fravaerAarsag ? "<br><small>" + _esc(rec.fravaerAarsag) + "</small>" : ""}`
        : rec.status === "kommende"
        ? `🕐 <b>Møder om ${rec.starterOm} min</b>`
          + `${rec.starterKl ? " · kl. " + _esc(kl(rec.starterKl)) + (kommendeSlut ? "–" + _esc(kommendeSlut) : "") : ""}`
        : efterPlan
        ? `🔁 <b>Fast rytme</b>${rec.planTil ? " · på vagt til <b>" + _esc(rec.planTil) + "</b>" : ""}`
        : `⏰ <b>${klok(rec.fra)} → ${klok(rec.til)}</b>`;
      return `
        <div class="lev-popup-row">
          🚗 <b>Vogn ${_esc(rec.vognNr)}</b>${rec.vognReg ? " · " + _esc(rec.vognReg) : ""}
          ${rec.vognBesk ? "<br><small>" + _esc(rec.vognBesk) + "</small>" : ""}
          <br>${tid}
          ${rec.status === "fravaer"
            ? `<br><small style="color:#7f8c8d">Står normalt på kortet efter fast rytme – ikke tilgængelig nu</small>`
            : (efterPlan && !rec.bekraeftetIDag)
            ? `<br><small style="color:#7f8c8d">Efter fast plan – ikke bekræftet af vognmanden i dag</small>`
            : ""}
          ${(rec.kontaktTlf || rec.vognTlf) ? "<br>📞 " + _levTlfLink(rec.kontaktTlf || rec.vognTlf) : ""}
          ${rec.bemærkning ? "<br>💬 <i>" + _esc(rec.bemærkning) + "</i>" : ""}
        </div>`;
    }).join('<hr class="lev-hr">');

    const popupHTML = `
      <div class="lev-popup">
        <div class="lev-popup-top" style="border-left:4px solid ${_esc(farve)}">
          <b>${kunKommende ? "⚪" : "🟢"} ${_esc(records[0].levNavn)}</b>
          <span class="lev-popup-sub">${kat ? kat.ikon + " " + kat.navn : ""}${label ? " · " + _esc(label) : ""}</span>
        </div>
        ${vognRækker}
      </div>`;

    const icon = L.divIcon({
      className: "",
      html: `<div class="lev-marker-icon" style="background:${_esc(farve)};box-shadow:0 0 0 3px #fff,0 0 0 5px ${_esc(farve)}">`
        + `${antal > 1 ? antal : ""}${kunKommende ? "⚪" : "🟢"}</div>`,
      iconSize: [22, 22], iconAnchor: [11, 11], popupAnchor: [0, -14]
    });

    L.marker([lat, lon], { icon })
      .bindPopup(popupHTML, { maxWidth: 320, className: "lev-leaflet-popup" })
      .addTo(levTilgaengeligLayer);
  });
}

// forskyd = [dx, dy] i pixels (valgfri, se _levSammeStedForskydning).
// Uden forskyd er ikonet præcis som før.
function _levIcon(lev, katId, adr, forskyd) {
  const [dx, dy] = Array.isArray(forskyd) ? forskyd : [0, 0];
  const kat     = LEV_KATEGORIER.find(k => k.id === (katId || lev.kategorier?.[0] || lev.kategori));
  const initial = kat ? kat.ikon : (lev.navn || "?")[0].toUpperCase();
  // UAD slaar leverandoerens egen farve, saa det ses paa afstand.
  // Depotets markering taeller med, saa ét lukket depot bliver roedt
  // uden at resten af leverandoeren goer det.
  const uadStatus = _levUadStatus(lev, adr || null, null);
  const color   = uadStatus ? "#e74c3c" : (lev.farve || "#3498db");
  return L.divIcon({
    className:   "",
    html:        `<div class="lev-marker-icon" style="background:${color}"${uadStatus ? ' title="Ude af drift"' : ""}>${initial}</div>`,
    // iconAnchor flytter ikonet (dx, dy); popupAnchor er relativ til
    // ankeret og følger med, så popup'en åbner over det rigtige ikon.
    iconSize:    [22, 22], iconAnchor: [11 - dx, 11 - dy], popupAnchor: [dx, dy - 14]
  });
}

// Vigtig info om leverandoeren. Vises baade paa hovedadressen og alle
// depoter, og med gul stribe saa den ikke overses under udkald.
function _levInfoHTML(lev, redigerbar) {
  const t = String(lev?.info || "").trim();
  if (!redigerbar) {
    if (!t) return "";
    return `<div class="lev-popup-info">\u2139\uFE0F ${_esc(t).replace(/\r?\n/g, "<br>")}</div>`;
  }
  // Fuld popup: alle der er logget ind (også disponenter) kan rette infoen.
  // Workeren skriver kun dette ene felt.
  let rettet = "";
  if (t && lev.infoOpdateret) {
    const d = new Date(lev.infoOpdateret);
    if (!isNaN(d)) rettet = `<span style="display:block;font-size:10px;color:#8a6d00;margin-top:2px">Rettet ${
      d.toLocaleDateString("da-DK", { day: "numeric", month: "numeric" })} kl. ${
      d.toLocaleTimeString("da-DK", { hour: "2-digit", minute: "2-digit" })}</span>`;
  }
  return `<div class="lev-info-boks" data-levid="${_esc(lev.id)}">${
    t
      ? `<div class="lev-popup-info" style="display:flex;gap:6px;align-items:flex-start">
           <span style="flex:1">\u2139\uFE0F ${_esc(t).replace(/\r?\n/g, "<br>")}${rettet}</span>
           <button class="lev-info-rediger" title="Ret info"
             style="border:none;background:none;cursor:pointer;font-size:13px;padding:0 2px">✏️</button>
         </div>`
      : `<button class="lev-info-rediger"
           style="border:none;background:none;color:#2980b9;cursor:pointer;font-size:12px;padding:4px 8px">＋ Tilføj info</button>`
  }</div>`;
}

// Redigering af infoen direkte i popuppen
function _levBindInfoRediger(el) {
  el.querySelectorAll(".lev-info-rediger").forEach(btn => {
    if (btn.dataset.handlerBound) return;
    btn.dataset.handlerBound = "1";
    btn.addEventListener("click", e => {
      e.stopPropagation();
      const boks = btn.closest(".lev-info-boks");
      const lev  = (_levData || []).find(l => l.id === boks?.dataset.levid);
      if (!boks || !lev) return;
      boks.innerHTML = `
        <div class="lev-popup-info" style="display:block">
          <textarea class="lev-info-tekst" rows="3" maxlength="1000"
            style="width:100%;box-sizing:border-box;font-size:12px;padding:4px;border:1px solid #d4b106;border-radius:4px;resize:vertical"
            placeholder="fx midlertidigt vagtnummer eller særlige aftaler">${_esc(lev.info || "")}</textarea>
          <div style="display:flex;gap:6px;margin-top:4px;align-items:center">
            <button class="lev-info-gem" style="font-size:12px;padding:3px 10px;cursor:pointer">💾 Gem</button>
            <button class="lev-info-annuller" style="font-size:12px;padding:3px 10px;cursor:pointer">Annullér</button>
            <span class="lev-info-status" style="font-size:11px;color:#c0392b"></span>
          </div>
          <div style="font-size:10px;color:#8a6d00;margin-top:3px">Vises på alle leverandørens markører. Tom tekst fjerner infoen.</div>
        </div>`;
      const ta = boks.querySelector(".lev-info-tekst");
      // Tastetryk må ikke nå kortet (fx +/- der zoomer)
      L.DomEvent.on(ta, "keydown keypress keyup mousedown dblclick", L.DomEvent.stopPropagation);
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);

      const visIgen = () => {
        boks.outerHTML = _levInfoHTML(lev, true);
        const ny = document.querySelector(`.leaflet-popup .lev-info-boks[data-levid="${CSS.escape(lev.id)}"]`);
        if (ny) _levBindInfoRediger(ny.parentElement || ny);
      };
      boks.querySelector(".lev-info-annuller").addEventListener("click", ev => { ev.stopPropagation(); visIgen(); });
      boks.querySelector(".lev-info-gem").addEventListener("click", async ev => {
        ev.stopPropagation();
        const gemBtn = boks.querySelector(".lev-info-gem");
        const status = boks.querySelector(".lev-info-status");
        gemBtn.disabled = true; gemBtn.textContent = "⏳ Gemmer…"; status.textContent = "";
        try {
          const r = await _levSpFetch("/leverandoerer/info", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ levId: lev.id, info: ta.value })
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) throw new Error(data.error || "HTTP " + r.status);
          // Opdater den lokale kopi — alle leverandørens popups bygges ud fra den
          lev.info = data.info;
          lev.infoOpdateret = data.infoOpdateret;
          visIgen();
        } catch (err) {
          gemBtn.disabled = false; gemBtn.textContent = "💾 Gem";
          status.textContent = "Kunne ikke gemme: " + err.message;
        }
      });
    });
  });
}

// Mini popup (hover): kun navn, tlf, email
function _levMiniPopupHTML(lev, adr) {
  const c = lev.farve || "#3498db";
  let h = `<div class="lev-popup lev-popup-mini">
    <div class="lev-popup-top" style="border-left:4px solid ${c}">
      <b>${_esc(lev.navn)}</b>
      ${adr.label ? `<span class="lev-popup-sub">${_esc(adr.label)}</span>` : ""}
    </div>
    ${_levUadHTML(_levUadStatus(lev, adr, null))}
    ${_levInfoHTML(lev)}`;
  // Sorter: prioritet 1 (lavest tal) = vises foerst = hoejest prioritet
  const tlf = [...(lev.kontakt?.telefonnumre || [])].sort((a,b) => (a.prioritet||99)-(b.prioritet||99));
  tlf.forEach(t => {
    h += `<div class="lev-popup-row">📞 <a href="tel:${_esc('+45'+t.tlf.replace(/\s/g,'').replace(/^\+45/,''))}">${_esc(t.tlf)}</a>`;
    if (t.label) h += ` <span style="color:#aaa;font-size:11px">(${_esc(t.label)})</span>`;
    h += `</div>`;
  });
  if (lev.kontakt?.email)
    h += `<div class="lev-popup-row">✉️ <a href="mailto:${_esc(lev.kontakt.email)}">${_esc(lev.kontakt.email)}</a></div>`;
  h += _linksHTML(lev);
  if ((lev.vogne||[]).length)
    h += `<div class="lev-popup-klik-hint">Klik for vogne og detaljer →</div>`;
  h += `</div>`;
  return h;
}

// Fuld popup (klik): adresse, vogne med expand
function _levFullPopupHTML(lev, adr) {
  const c = lev.farve || "#3498db";
  let h = `<div class="lev-popup">
    <div class="lev-popup-top" style="border-left:4px solid ${c}">
      <b>${_esc(lev.navn)}</b>
      ${adr.label ? `<span class="lev-popup-sub">${_esc(adr.label)}</span>` : ""}
    </div>
    ${_levUadHTML(_levUadStatus(lev, adr, null))}
    ${_levInfoHTML(lev, true)}
    <div class="lev-popup-row">📍 ${_esc(adr.vej)}, ${_esc(adr.postnr)} ${_esc(adr.by)}</div>
    <div class="lev-uad-knapper">
      <button class="lev-uad-btn" data-uadlev="${_esc(lev.id)}"
        data-uadadr="${_esc(adr.id || "")}">🔴 Ude af drift…</button>
    </div>
    ${_prioDepotKnapHTML(lev, adr)}`;

  // Sorter: prioritet 1 = hoejest prioritet = vises foerst
  const tlf = [...(lev.kontakt?.telefonnumre || [])].sort((a,b) => (a.prioritet||99)-(b.prioritet||99));
  if (tlf.length) {
    h += `<hr class="lev-hr">`;
    tlf.forEach(t => {
      h += `<div class="lev-popup-row">📞 <a href="tel:${_esc('+45'+t.tlf.replace(/\s/g,'').replace(/^\+45/,''))}">${_esc(t.tlf)}</a>`;
      if (t.label) h += ` <span style="color:#aaa;font-size:11px">(${_esc(t.label)})</span>`;
      h += `</div>`;
    });
  }
  if (lev.kontakt?.email)
    h += `<div class="lev-popup-row">✉️ <a href="mailto:${_esc(lev.kontakt.email)}">${_esc(lev.kontakt.email)}</a></div>`;
  h += _linksHTML(lev);

  const alleVogne = lev.vogne || [];
  const vogne = alleVogne.filter(v =>
    !v.adresseIds?.length || v.adresseIds.includes(adr.id)
  );
  const erTmaLev = (lev.kategorier || []).includes("tma_vogn");
  // Alle roller maa flytte en TMA-vogn mellem leverandoerens depoter.
  // Kaldet gaar til /leverandoerer/flytvogn, som kun kan skrive
  // depottilknytningen — ikke resten af leverandoeren.
  const maaFlytLev = !!_levAktivRolle;
  if (vogne.length) {
    h += `<hr class="lev-hr"><div class="lev-popup-section-hdr">🚗 Vogne (${vogne.length})</div>`;
    vogne.forEach(v => {
      const billeder = _levVognBilleder(v);
      const harDetaljer = !!(billeder.length || v.reg || v.ladhøjde || v.totalLast || v.lastGrill || v.infoTekst);
      h += `<div class="lev-popup-vogn-row">`;
      h += `<div class="lev-popup-vogn-hdr${harDetaljer ? ' lev-popup-vogn-hdr-click' : ''}">`;
      h += `<span>🚗 <b>Vogn ${_esc(v.vognnummer || "?")}</b>`;
      if (v.beskrivelse) h += ` <span class="lev-popup-vogn-besk" style="font-weight:400;color:#555"> — ${_esc(v.beskrivelse)}</span>`;
      h += `</span>`;
      if (harDetaljer) h += `<span class="lev-popup-vogn-toggle">▶</span>`;
      h += `</div>`;
      // Arver fra depot og leverandoer, medmindre vognen har meldt sig ledig
      h += _levUadHTML(_levUadStatus(lev, adr, v));
      if (_levHarMeldtLedig(v)) {
        h += `<div class="lev-popup-ledig">🟢 Meldt tilgængelig</div>`;
        // Har redderen meldt sig med et andet nummer end vognens, står det her
        h += _levMeldtKontaktHTML(v);
      }
      // Telefonnummeret staar uden for det sammenklappelige, saa man kan
      // ringe uden at folde detaljerne ud foerst.
      if (v.telefon) {
        const tlfRen = String(v.telefon).replace(/\s/g, "").replace(/^\+45/, "");
        h += `<div class="lev-popup-vogn-tlf">📞 `
          + `<a href="tel:${_esc("+45" + tlfRen)}">${_esc(v.telefon)}</a></div>`;
      }
      if (harDetaljer) {
        h += `<div class="lev-popup-vogn-detail">`;
        if (billeder.length) h += `<img src="${_esc(_levBilledSrc(billeder[0]))}" class="lev-popup-vogn-img-full" alt="" onerror="this.style.display='none'" title="Klik for fuld størrelse">`;
        // Flere billeder: små miniaturer under det store (klik = fuld størrelse)
        if (billeder.length > 1) {
          h += `<div style="display:flex;flex-wrap:wrap;gap:4px;margin:-2px 0 6px">` +
            billeder.slice(1).map(b => `<img src="${_esc(_levBilledSrc(b))}" class="lev-popup-vogn-img-full" alt=""
              style="width:calc(33.3% - 3px);height:56px;max-height:none;margin:0" onerror="this.style.display='none'" title="Klik for fuld størrelse">`).join("") +
            `</div>`;
        }
        const specs = [];
        if (v.reg)       specs.push(`Reg.nr.: <b>${_esc(v.reg)}</b>`);
        if (v.ladhøjde) specs.push(`Ladhøjde: <b>${_esc(v.ladhøjde)}</b>`);
        if (v.totalLast) specs.push(`Total last: <b>${_esc(v.totalLast)}</b>`);
        if (v.lastGrill) specs.push(`Last grill: <b>${_esc(v.lastGrill)}</b>`);
        if (specs.length) h += `<div class="lev-popup-vogn-specs">${specs.join(' &nbsp;·&nbsp; ')}</div>`;
        if (v.infoTekst) h += `<div class="lev-popup-vogn-info">${_esc(v.infoTekst)}</div>`;
        h += `</div>`;
      }
      if (erTmaLev && maaFlytLev) {
        h += `<button class="lev-flyt-lev-vogn-btn"
          data-levid="${_esc(lev.id)}" data-vognid="${_esc(v.id)}" data-fraadrid="${_esc(adr.id)}"
          style="font-size:11px;padding:2px 6px;background:#e8f4fd;border:1px solid #2980b9;
                 border-radius:4px;cursor:pointer;color:#2980b9;margin-top:4px">
          🔄 Flyt vogn
        </button>`;
      }
      h += `</div>`;
    });
  }

  const pnr = (adr?.prioritetsPostnumre?.length)
    ? adr.prioritetsPostnumre : (lev.prioritetsPostnumre || []);
  if (pnr.length) {
    const vis = pnr.slice(0, 10).join(", ");
    const ekstra = pnr.length > 10 ? ` +${pnr.length - 10} mere` : "";
    h += `<hr class="lev-hr"><div class="lev-popup-prio">📮 Prioritet: ${vis}${ekstra}</div>`;
  }
  h += `</div>`;
  return h;
}

// ── HIGHLIGHT POSTNUMRE (via primær kommune) ──────────────────────
function _levHighlight(lev, adr) {
  _levClearHighlights();
  const pnr = (adr?.prioritetsPostnumre?.length)
    ? adr.prioritetsPostnumre
    : (lev.prioritetsPostnumre || []);
  if (!kommuneGeoJSON?.features || !pnr.length) return;

  const farve = lev.farve || "#3498db";

  // Brug kun den PRIMÆRE kommune per postnummer (størst overlap – index 0 fra API)
  const koder = new Set(
    pnr.flatMap(p => _levPostnrMap[String(p).trim()] || [])
  );
  if (!koder.size) return;

  kommuneGeoJSON.features.forEach(feat => {
    const kode = feat.properties?.kode;
    if (!kode || !koder.has(kode)) return;
    const lay = L.geoJSON(feat, {
      style: { color: farve, weight: 2, fillColor: farve, fillOpacity: 0.25 },
      interactive: false
    }).addTo(map);
    _levHighlights.push(lay);
  });
}

function _levClearHighlights() {
  _levHighlights.forEach(l => map.removeLayer(l));
  _levHighlights = [];
}

// ── ADMIN UI ─────────────────────────────────────────────────────
function _levBuildUI() {
  document.body.insertAdjacentHTML("beforeend", `
    <div id="levAdminPanel" class="lev-panel">
      <div class="lev-panel-hdr">
        <span id="levPanelTitle">🚛 Leverandørstyring</span>
        <button id="levPanelLuk" class="lev-panel-luk-btn" title="Luk panel">✕</button>
      </div>
      <div id="levPanelBody" class="lev-panel-body"></div>
    </div>`);
  document.getElementById("levPanelLuk").addEventListener("click", _levClosePanel);
}

async function _levOpenAdmin() {
  const ok = await _levEnsureLogin();
  if (!ok) return;
  if (!_levLoaded) await _levLoad();
  document.getElementById("levAdminPanel").classList.add("lev-panel-open");
  _levShowListe();
}

function _levClosePanel() {
  document.getElementById("levAdminPanel").classList.remove("lev-panel-open");
}

// ── LISTE ────────────────────────────────────────────────────────
function _levShowListe() {
  document.getElementById("levPanelTitle").textContent = "🚛 Leverandørstyring";
  const body = document.getElementById("levPanelBody");

  // Byg en række for én leverandør
  function _levRaekke(lev) {
    const kats = (lev.kategorier?.length ? lev.kategorier : (lev.kategori ? [lev.kategori] : []))
      .map(id => LEV_KATEGORIER.find(k => k.id === id)).filter(Boolean);
    const katTekst = kats.length ? kats.map(k => k.ikon + " " + k.navn).join(" + ") : "Ingen kategori";
    return `
      <div class="lev-list-row" data-id="${lev.id}">
        <span class="lev-list-dot" style="background:${lev.farve || '#aaa'}"></span>
        <div class="lev-list-info">
          <span class="lev-list-navn">${_esc(lev.navn || "Navnløs")}</span>
          <span class="lev-list-meta">
            ${katTekst} ·
            ${(lev.arbejdsAdresser || []).length} adr. ·
            ${(lev.vogne || []).length} vogne
            ${lev.aktiv === false ? " · <em style='color:#e74c3c'>inaktiv</em>" : ""}
          </span>
        </div>
        <span class="lev-list-arrow">›</span>
      </div>`;
  }

  // Filtrer og render listen
  function _levRenderFiltreret(soegeTekst) {
    const q = (soegeTekst || "").toLowerCase().trim();
    const data = _levData || [];
    const filtreret = q === "" ? data : data.filter(lev => {
      const kats = (lev.kategorier?.length ? lev.kategorier : (lev.kategori ? [lev.kategori] : []))
        .map(id => LEV_KATEGORIER.find(k => k.id === id)).filter(Boolean)
        .map(k => (k.navn + " " + k.ikon).toLowerCase()).join(" ");
      return (lev.navn || "").toLowerCase().includes(q)
        || kats.includes(q)
        || (lev.arbejdsAdresser || []).some(a =>
            (a.vej || "").toLowerCase().includes(q) ||
            (a.by  || "").toLowerCase().includes(q));
    });
    const rækker = filtreret.map(_levRaekke).join("")
      || `<p class="lev-empty">${q ? "Ingen leverandører matcher søgningen." : "Ingen leverandører endnu.<br>Klik \"+ Ny leverandør\" for at starte."}</p>`;
    document.getElementById("levListeContainer").innerHTML = rækker;
    body.querySelectorAll(".lev-list-row").forEach(row =>
      row.addEventListener("click", () => _levShowForm(row.dataset.id))
    );
  }

  body.innerHTML = `
    <div class="lev-list-toolbar">
      <button id="levNyBtn"      class="lev-btn-primary">+ Ny leverandør</button>
      <button id="levRefreshBtn" class="lev-btn-secondary">↻ Opdater</button>
      <input id="levSoeg" type="search" placeholder="Søg navn, kategori, adresse…"
        style="flex:1;min-width:0;padding:8px 8px;font-size:13px;border:1px solid #ccc;border-radius:7px">
    </div>
    <div id="levListeContainer" class="lev-list-container"></div>`;

  _levRenderFiltreret("");

  document.getElementById("levNyBtn").addEventListener("click", () => _levShowForm(null));
  document.getElementById("levRefreshBtn").addEventListener("click", async () => {
    const btn = document.getElementById("levRefreshBtn");
    btn.textContent = "⏳ Opdaterer...";
    btn.disabled = true;
    _levLoaded = false;
    await _levLoad();
    _levShowListe();
    const tid = new Date().toLocaleTimeString("da-DK", { hour: "2-digit", minute: "2-digit" });
    const nyBtn = document.getElementById("levRefreshBtn");
    if (nyBtn) {
      nyBtn.textContent = `✅ Opdateret ${tid}`;
      setTimeout(() => {
        const b = document.getElementById("levRefreshBtn");
        if (b) b.textContent = "↻ Opdater";
      }, 3000);
    }
  });
  document.getElementById("levSoeg").addEventListener("input", function () {
    _levRenderFiltreret(this.value);
  });
}

// ── FORMULAR ─────────────────────────────────────────────────────
function _levShowForm(id) {
  let lev  = id ? (_levData || []).find(l => l.id === id) : null;
  const isNy = !lev;
  if (isNy) {
    lev = {
      id: "lev-" + Date.now(), navn: "", farve: "#3498db", kategorier: [], kategori: "", aktiv: true,
      kontakt: { navn: "", email: "", telefonnumre: [] },
      fakturaAdresse: { vej: "", postnr: "", by: "" },
      arbejdsAdresser: [], vogne: [], prioritetsPostnumre: []
    };
  }

  document.getElementById("levPanelTitle").textContent = isNy ? "Ny leverandør" : _esc(lev.navn) || "Rediger";
  const body = document.getElementById("levPanelBody");

  const levKategorier = lev.kategorier?.length ? lev.kategorier : (lev.kategori ? [lev.kategori] : []);
  const katCheckboxes = LEV_KATEGORIER.map(k => `
    <label class="lev-kat-check-label">
      <input type="checkbox" name="lf-kat" value="${k.id}" ${levKategorier.includes(k.id) ? "checked" : ""}>
      ${k.ikon} ${_esc(k.navn)}
    </label>`).join("");

  body.innerHTML = `
    <div class="lev-form">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">
        <button class="lev-tilbage-btn" id="levTilbage" style="margin-bottom:0;white-space:nowrap">← Tilbage til liste</button>
        <div style="position:relative;flex:1;min-width:0">
          <input id="lf-vogn-soeg-top" type="search" placeholder="Søg vognnummer, beskrivelse, depot…"
            autocomplete="off"
            style="width:100%;box-sizing:border-box;padding:5px 9px;font-size:13px;border:1px solid #ccc;border-radius:6px">
          <div id="lf-vogn-soeg-liste" style="display:none;position:absolute;left:0;right:0;top:calc(100% + 2px);background:#fff;border:1px solid #ccc;border-radius:6px;box-shadow:0 3px 10px rgba(0,0,0,0.15);z-index:9999;max-height:260px;overflow-y:auto"></div>
        </div>
      </div>

      <fieldset class="lev-fs" data-section="basis">
        <legend>📋 Basisoplysninger</legend>
        <label>Firmanavn <input type="text" id="lf-navn" value="${_esc(lev.navn)}" placeholder="Firma ApS"></label>
        <div class="lev-form-label">Kategori(er)</div>
        <div id="lf-kategorier" class="lev-kat-checkboxes">${katCheckboxes}</div>
        <div class="lev-row lev-row-color">
          <label>Farve <input type="color" id="lf-farve" value="${_esc(lev.farve || '#3498db')}"></label>
          <label class="lev-check-label"><input type="checkbox" id="lf-aktiv" ${lev.aktiv !== false ? "checked" : ""}> Aktiv</label>
        </div>
        <label>🔑 Adgangskode til tilgaengelighed.html
          <div class="lev-row" style="gap:8px;margin-top:4px">
            <input type="text" id="lf-kode" value="${_esc(lev.kode || '')}" placeholder="Vælg en kode til leverandøren" style="flex:1">
            <button type="button" id="levGenKode" class="lev-btn-secondary" style="white-space:nowrap">🎲 Generer</button>
          </div>
        </label>
        <label>👑 Ejerkode <span style="font-weight:400;color:#aaa;font-size:11px">(valgfri — vognmandens oversigt over alle vogne)</span>
          <div class="lev-row" style="gap:8px;margin-top:4px">
            <input type="text" id="lf-ejerkode" value="${_esc(lev.ejerKode || '')}" placeholder="tom = den fælles kode giver oversigten" style="flex:1"
              data-har-ejerkode="${lev.ejerKode !== undefined ? '1' : ''}">
            <button type="button" id="levGenEjerKode" class="lev-btn-secondary" style="white-space:nowrap">🎲 Generer</button>
          </div>
        </label>
        <div style="margin-top:10px">
          <div class="lev-form-label">🔴 Ude af drift</div>
          <div id="lf-uad-status" class="lev-uad-status"></div>
          <button type="button" id="lf-uad-btn" class="lev-btn-secondary"
            style="margin-top:4px">Sæt / ændr UAD</button>
        </div>
        <label style="margin-top:8px">ℹ️ Vigtig info
          <textarea id="lf-info" class="lev-textarea" rows="3"
            placeholder="Vises på alle leverandørens markører — fx særlige aftaler eller begrænsninger">${_esc(lev.info || "")}</textarea>
        </label>
      </fieldset>

      <fieldset class="lev-fs" data-section="kontakt">
        <legend>👤 Kontakt</legend>
        <label>Kontaktperson <input type="text" id="lf-knavn" value="${_esc(lev.kontakt?.navn)}"></label>
        <label>Email <input type="email" id="lf-kemail" value="${_esc(lev.kontakt?.email)}" placeholder="kontakt@firma.dk"></label>
        <div class="lev-section-sub">📞 Telefonnumre (øverst = højst prioritet)</div>
        <div id="lf-telefoner"></div>
        <button type="button" id="levAddTlf" class="lev-btn-add">+ Tilføj telefonnummer</button>
        <div class="lev-section-sub" style="margin-top:8px">🔗 Links (fx hjemmeside)</div>
        <div id="lf-links"></div>
        <button type="button" id="lf-link-add" class="lev-btn-add">+ Tilføj link</button>
      </fieldset>

      <fieldset class="lev-fs" data-section="faktura">
        <legend>📄 Faktura-adresse</legend>
        <label>Vejnavn + nr. <input type="text" id="lf-fvej" value="${_esc(lev.fakturaAdresse?.vej)}"></label>
        <div class="lev-row">
          <label class="lev-label-postnr">Postnr. <input type="text" id="lf-fpostnr" value="${_esc(lev.fakturaAdresse?.postnr)}" placeholder="8000"></label>
          <label class="lev-label-by">By <input type="text" id="lf-fby" value="${_esc(lev.fakturaAdresse?.by)}"></label>
        </div>
      </fieldset>

      <fieldset class="lev-fs" data-section="adr">
        <legend>🏠 Depoter</legend>
        <p class="lev-hint">Hvert depot/udgangspunkt vises som markør på kortet.</p>
        <div id="lf-adresser"></div>
        <button type="button" id="levAddAdr" class="lev-btn-add">+ Tilføj adresse</button>
      </fieldset>

      <fieldset class="lev-fs" data-section="vogne">
        <legend>🚗 Vogne</legend>
        <div id="lf-vogne"></div>
        <button type="button" id="levAddVogn" class="lev-btn-add">+ Tilføj vogn</button>
      </fieldset>

      <div class="lev-form-footer">
        <button id="levGemBtn"  class="lev-btn-primary">💾 Gem</button>
        ${!isNy ? `<button id="levSletBtn" class="lev-btn-danger">🗑️ Slet</button>` : ""}
      </div>
    </div>`;

  // Fyld dynamiske sektioner
  const tlfDiv  = document.getElementById("lf-telefoner");
  const adrDiv  = document.getElementById("lf-adresser");
  const vognDiv = document.getElementById("lf-vogne");
  (lev.kontakt?.telefonnumre || []).forEach(t => _levAppendTlfRow(tlfDiv, t));
  (lev.arbejdsAdresser || []).forEach(a => _levAppendAdrRow(adrDiv, a));
  (lev.vogne || []).forEach(v => _levAppendVognRow(vognDiv, v, lev.arbejdsAdresser || []));

  // Søgefelt — autocomplete for både depoter og vogne
  (function() {
    const soegInput = document.getElementById("lf-vogn-soeg-top");
    const soegListe = document.getElementById("lf-vogn-soeg-liste");
    let aktivIndex = -1;
    let aktivItems = []; // { type, el, label, besk, depoter }

    function lukliste() {
      soegListe.style.display = "none";
      soegListe.innerHTML = "";
      aktivIndex = -1;
      aktivItems = [];
    }

    function vaelgElement(item) {
      item.el.scrollIntoView({ behavior: "smooth", block: "center" });
      item.el.style.transition = "box-shadow 0.2s";
      item.el.style.boxShadow = item.type === "depot" ? "0 0 0 3px #2980b9" : "0 0 0 3px #f0a500";
      setTimeout(() => { item.el.style.boxShadow = ""; }, 1800);
      soegInput.value = "";
      lukliste();
    }

    soegInput.addEventListener("input", function() {
      const ql = this.value.toLowerCase().trim();
      if (!ql) { lukliste(); return; }

      // Depoter: match på label eller by
      const depotItems = Array.from(document.querySelectorAll("#lf-adresser .lev-adr-row"))
        .map(row => ({
          type:  "depot",
          el:    row,
          label: (row.querySelector(".a-label")?.value || row.querySelector(".a-vej")?.value || "Depot").trim()
        }))
        .filter(d => d.label.toLowerCase().includes(ql));

      // Vogne: niveau 1 = vognnr/depot-label, niveau 2 = beskrivelse
      const vognPri1 = [], vognPri2 = [];
      Array.from(document.querySelectorAll("#lf-vogne .lev-vogn-row")).forEach(row => {
        const vognr  = (row.querySelector(".v-vognr")?.value || "").toLowerCase();
        const besk   = (row.querySelector(".v-besk")?.value  || "").toLowerCase();
        const dLabels = Array.from(row.querySelectorAll(".lev-vogn-depot-checks label"))
          .map(l => (l.dataset.depotNavn || l.textContent).trim().toLowerCase());
        const item = {
          type: "vogn", el: row,
          label: row.querySelector(".v-vognr")?.value || "?",
          besk:  row.querySelector(".v-besk")?.value  || "",
          depoter: Array.from(row.querySelectorAll(".lev-vogn-depot-checks label"))
            .map(l => (l.dataset.depotNavn || l.textContent).trim()).filter(Boolean)
        };
        if (vognr.includes(ql) || dLabels.some(d => d.includes(ql))) vognPri1.push(item);
        else if (besk.includes(ql)) vognPri2.push(item);
      });

      aktivItems = [...depotItems, ...vognPri1, ...vognPri2];
      aktivIndex = -1;

      if (!aktivItems.length) {
        soegListe.innerHTML = '<div style="padding:8px 12px;font-size:13px;color:#888">Ingen resultater</div>';
        soegListe.style.display = "block";
        return;
      }

      let html = "";
      if (depotItems.length) {
        html += '<div style="padding:3px 12px 2px;font-size:10px;font-weight:700;color:#2980b9;text-transform:uppercase;letter-spacing:.5px;background:#f0f7ff">🏠 Depoter</div>';
        depotItems.forEach((d, i) => {
          html += `<div class="lev-soeg-item" data-idx="${i}" style="padding:7px 12px;cursor:pointer;border-bottom:1px solid #f0f0f0;font-size:13px"><strong>🏠 ${_esc(d.label)}</strong></div>`;
        });
      }
      const vognItems = [...vognPri1, ...vognPri2];
      if (vognItems.length) {
        if (depotItems.length) html += '<div style="height:1px;background:#e0e0e0;margin:2px 0"></div>';
        html += '<div style="padding:3px 12px 2px;font-size:10px;font-weight:700;color:#888;text-transform:uppercase;letter-spacing:.5px">🚗 Vogne</div>';
        vognItems.forEach((v, i) => {
          const dt = v.depoter.length ? '<span style="color:#888;font-size:11px"> — ' + v.depoter.join(", ") + '</span>' : "";
          html += `<div class="lev-soeg-item" data-idx="${depotItems.length + i}" style="padding:7px 12px;cursor:pointer;border-bottom:1px solid #f0f0f0;font-size:13px"><strong>🚗 Vogn ${_esc(v.label)}</strong>${v.besk ? " — " + _esc(v.besk) : ""}${dt}</div>`;
        });
      }
      soegListe.innerHTML = html;
      soegListe.style.display = "block";

      soegListe.querySelectorAll(".lev-soeg-item").forEach((item, i) => {
        item.addEventListener("mousedown", e => { e.preventDefault(); if (aktivItems[i]) vaelgElement(aktivItems[i]); });
        item.addEventListener("mouseenter", () => {
          soegListe.querySelectorAll(".lev-soeg-item").forEach(el => el.style.background = "");
          item.style.background = "#f0f7ff"; aktivIndex = i;
        });
      });
    });

    soegInput.addEventListener("keydown", function(e) {
      const items = Array.from(soegListe.querySelectorAll(".lev-soeg-item"));
      if (!items.length) return;
      if (e.key === "ArrowDown")      { e.preventDefault(); aktivIndex = Math.min(aktivIndex + 1, items.length - 1); }
      else if (e.key === "ArrowUp")   { e.preventDefault(); aktivIndex = Math.max(aktivIndex - 1, 0); }
      else if (e.key === "Enter")     { e.preventDefault(); if (aktivIndex >= 0 && aktivItems[aktivIndex]) vaelgElement(aktivItems[aktivIndex]); return; }
      else if (e.key === "Escape")    { lukliste(); return; }
      else return;
      items.forEach(el => el.style.background = "");
      if (items[aktivIndex]) items[aktivIndex].style.background = "#f0f7ff";
    });

    document.addEventListener("click", function _soegLuk(e) {
      if (!soegInput.contains(e.target) && !soegListe.contains(e.target)) lukliste();
      if (!document.getElementById("lf-vogn-soeg-top")) document.removeEventListener("click", _soegLuk);
    });
  })();

  document.getElementById("levTilbage").addEventListener("click", _levShowListe);
  document.getElementById("levAddTlf") .addEventListener("click", () => _levAppendTlfRow(tlfDiv, {}));
  _linkBindRows("lf", lev);
  document.getElementById("levAddAdr") .addEventListener("click", () => _levAppendAdrRow(adrDiv, {}));
  document.getElementById("levAddVogn").addEventListener("click", () => {
    // Læs aktuelle depoter fra formularen (kan være ændret siden åbning)
    const aktuelleAdr = Array.from(document.querySelectorAll("#lf-adresser .lev-adr-row")).map(row => ({
      id:    row.dataset.id,
      label: row.querySelector(".a-label")?.value.trim() || row.querySelector(".a-vej")?.value.trim() || "Depot"
    }));
    _levAppendVognRow(vognDiv, {}, aktuelleAdr);
  });
  document.getElementById("levGemBtn") .addEventListener("click", () => _levGem(lev));
  document.getElementById("levSletBtn")?.addEventListener("click", () => _levSlet(lev.id));
  // UAD paa selve leverandoeren
  let _lfUad = lev.uad || null;
  const _lfVisUad = () => {
    const el = document.getElementById("lf-uad-status");
    if (!el) return;
    el.innerHTML = _lfUad
      ? `<span style="color:#c0392b;font-weight:600">🔴 UAD</span>`
        + (_lfUad.aarsag ? ` · ${_esc(_lfUad.aarsag)}` : "")
      : `<span style="color:#27ae60">✅ I drift</span>`;
  };
  _lfVisUad();
  const _lfUadBtn = document.getElementById("lf-uad-btn");
  if (_lfUadBtn) _lfUadBtn.addEventListener("click", async () => {
    const svar = await _uadVaelg("Leverandør: " + (lev.navn || "ny"), _lfUad);
    if (svar === undefined) return;   // annulleret
    _lfUad = svar;
    _lfVisUad();
  });
  window.__lfHentUad = () => _lfUad;

  document.getElementById("levGenKode").addEventListener("click", () => {
    document.getElementById("lf-kode").value = _levNyKode();
  });
  document.getElementById("levGenEjerKode").addEventListener("click", () => {
    const el = document.getElementById("lf-ejerkode");
    el.value = _levNyKode();
    el.dataset.harEjerkode = "1";
  });
}

// ── TELEFON-RÆKKER ───────────────────────────────────────────────
function _levAppendTlfRow(container, t = {}) {
  const div = document.createElement("div");
  div.className = "lev-tlf-row";
  div.innerHTML = `
    <div class="lev-row lev-tlf-inputs">
      <input type="text" class="t-label" value="${_esc(t.label)}" placeholder="Label (Primær, Vagt...)">
      <input type="tel"  class="t-tlf"   value="${_esc(t.tlf)}"   placeholder="Telefonnummer">
      <button type="button" class="lev-slet-row-btn" title="Fjern">✕</button>
    </div>`;
  container.appendChild(div);
  div.querySelector(".lev-slet-row-btn").addEventListener("click", () => div.remove());
}

// ── ADRESSE-RÆKKER ───────────────────────────────────────────────
function _levAppendAdrRow(container, a = {}) {
  const div = document.createElement("div");
  div.className = "lev-adr-row";
  div.dataset.id = a.id || "adr-" + Date.now();
  const adrPnr = (a.prioritetsPostnumre || []).join(", ");
  div.innerHTML = `
    <div class="lev-row lev-row-header">
      <label class="lev-label-grow">Navn/label <input type="text" class="a-label" value="${_esc(a.label)}" placeholder="f.eks. Nord-depot"></label>
      <button type="button" class="lev-slet-row-btn">✕</button>
    </div>
    <label>Vejnavn + nr. <input type="text" class="a-vej" value="${_esc(a.vej)}"></label>
    <div class="lev-row">
      <label class="lev-label-postnr">Postnr. <input type="text" class="a-postnr" value="${_esc(a.postnr)}" placeholder="8000"></label>
      <label class="lev-label-by">By <input type="text" class="a-by" value="${_esc(a.by)}"></label>
    </div>
    <div class="lev-row lev-coord-row">
      <label class="lev-label-coord">Lat. <input type="text" class="a-lat" value="${a.lat || ""}" placeholder="56.xxxx"></label>
      <label class="lev-label-coord">Lon. <input type="text" class="a-lon" value="${a.lon || ""}" placeholder="10.xxxx"></label>
      <button type="button" class="lev-geocode-btn">📍 Geocode</button>
    </div>
    <label class="lev-label-pnr">📮 Prioritetspostnumre for denne adresse
      <textarea class="a-pnr lev-textarea lev-textarea-sm" rows="2" placeholder="5000, 5200, 5210...">${_esc(adrPnr)}</textarea>
    </label>
    <div style="margin-top:6px">
      <div style="font-size:11.5px;font-weight:600;color:#5a6a7a;margin-bottom:4px">
        🚛️ Kører med <span style="font-weight:400;color:#aaa;font-size:11px">(tomt = arver fra leverandøren)</span>
      </div>
      <div class="a-kategorier" style="display:flex;flex-direction:column;gap:3px">
        ${LEV_KATEGORIER.map(k => `
          <label class="lev-kat-check-label" style="font-size:12px">
            <input type="checkbox" class="a-kat-check" value="${k.id}"
              ${(a.kategorier||[]).includes(k.id) ? "checked" : ""}>
            ${k.ikon} ${k.navn}
          </label>`).join("")}
      </div>
    </div>
    ${_levAdrEgneKatHTML(a)}
    ${_levAdrPrioHTML(a)}`;
  container.appendChild(div);
  div.querySelector(".lev-slet-row-btn").addEventListener("click", () => div.remove());
  _levAdrPrioBind(div, a);
  div.querySelector(".lev-geocode-btn").addEventListener("click", async (e) => {
    const btn    = e.currentTarget;
    const vej    = div.querySelector(".a-vej").value.trim();
    const postnr = div.querySelector(".a-postnr").value.trim();
    const by     = div.querySelector(".a-by").value.trim();
    if (!vej || !postnr) { alert("Udfyld vejnavn og postnr. inden geocoding"); return; }
    btn.textContent = "⏳"; btn.disabled = true;
    const coords = await _levGeocode(`${vej}, ${postnr} ${by}`);
    btn.disabled = false;
    if (coords) {
      div.querySelector(".a-lat").value = coords.lat.toFixed(6);
      div.querySelector(".a-lon").value = coords.lon.toFixed(6);
      btn.textContent = "✅ OK";
      setTimeout(() => btn.textContent = "📍 Geocode", 2500);
    } else {
      btn.textContent = "❌ Fejl";
      setTimeout(() => btn.textContent = "📍 Geocode", 2500);
      alert("Adressen ikke fundet – tjek vejnavn og postnr.");
    }
  });
}

// Kort resumé på den sammenfoldede linje, så man kan se hvad der er sat
// uden at folde ud: kategori-ikoner, 🔑 hvis vognkode, antal depoter.
function _levVognOpsaetResume(v, adresser) {
  const dele = [];
  const ikoner = (v.kategorier || [])
    .map(id => EGNE_KATEGORIER.find(k => k.id === id)?.ikon || "").filter(Boolean).join("");
  if (ikoner) dele.push(ikoner);
  if (String(v.vognKode || "").trim()) dele.push("🔑");
  const nDepot = (v.adresseIds || []).filter(id => (adresser || []).some(a => a.id === id)).length;
  if (nDepot) dele.push(nDepot === 1 ? "1 depot" : nDepot + " depoter");
  return dele.length ? ` <span style="font-weight:400;color:#8a97a5">· ${_esc(dele.join(" · "))}</span>` : "";
}

// Kategorier på et depot (fx Ko): hele depotet vises på kategorilaget,
// også når ingen bestemt vogn har kategorien. Samme liste som vognene.
function _levAdrEgneKatHTML(a) {
  const valgte = a.egneKategorier || [];
  const harBoern = id => EGNE_KATEGORIER.some(k => k.foralderId === id);
  const kats = EGNE_KATEGORIER.filter(k => !harBoern(k.id));
  if (!kats.length) return "";
  const resume = kats.filter(k => valgte.includes(k.id)).map(k => k.ikon + " " + k.navn).join(", ");
  return `<details style="margin-top:6px"${valgte.length ? " open" : ""}>
    <summary style="font-size:11.5px;font-weight:600;color:#5a6a7a;cursor:pointer">
      🏷️ Vises på kategori <span style="font-weight:400;color:#aaa;font-size:11px">(hele depotet — fx Ko)</span>
      ${resume ? `<span style="font-weight:400;color:#2c3e50"> · ${_esc(resume)}</span>` : ""}
    </summary>
    <div class="a-egnekategorier" style="display:flex;flex-direction:column;gap:3px;margin-top:4px">
      ${kats.map(k => `<label class="lev-kat-check-label" style="font-size:12px">
        <input type="checkbox" class="a-egnekat-check" value="${_esc(k.id)}" ${valgte.includes(k.id) ? "checked" : ""}>
        ${k.ikon} ${_esc(k.navn)}</label>`).join("")}
    </div>
  </details>`;
}

// Prioritetsområder pr. kategori på et depot — som på stationerne:
// vælg kategori, udfyld 1./2./3. prioritet med postnumre. Hele sættet
// holdes i rækkens data-prio, så man kan skifte kategori uden at gemme.
function _levAdrPrioKats() {
  const harBoern = id => EGNE_KATEGORIER.some(k => k.foralderId === id);
  return EGNE_KATEGORIER.filter(k => !harBoern(k.id));
}
function _levAdrPrioHTML(a) {
  if (!_levAdrPrioKats().length) return "";
  const p = a.prioPnr || {};
  const antal = ["1", "2", "3"].reduce((s, n) => s + Object.values(p[n] || {}).reduce((t, l) => t + (l || []).length, 0), 0);
  const felt = n => `<label style="font-size:11.5px;font-weight:600;color:#5a6a7a;display:block;margin-top:4px">
      <span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${PRIO_FARVER[n]};margin-right:5px"></span>${PRIO_NAVNE[n]}
      <textarea class="a-prio-p${n} lev-textarea lev-textarea-sm" rows="2" placeholder="fx 4700-4736, 4750"></textarea></label>`;
  return `<details style="margin-top:6px"${antal ? " open" : ""}>
    <summary style="font-size:11.5px;font-weight:600;color:#5a6a7a;cursor:pointer">
      🎨 Prioritetsområder pr. kategori <span style="font-weight:400;color:#aaa;font-size:11px">(som på stationerne)</span>
      ${antal ? `<span style="font-weight:400;color:#2c3e50"> · ${antal} postnumre</span>` : ""}
    </summary>
    <select class="a-prio-kat" style="width:100%;margin-top:4px;font-size:12px"></select>
    ${felt("1")}${felt("2")}${felt("3")}
    <div style="font-size:11px;color:#8a97a5;margin-top:2px">Postnumre adskilt af komma eller mellemrum. 4700-4736 udfoldes.</div>
  </details>`;
}
function _levAdrPrioBind(div, a) {
  const vaelger = div.querySelector(".a-prio-kat");
  if (!vaelger) return;
  const data = { "1": {}, "2": {}, "3": {} };
  ["1", "2", "3"].forEach(n => Object.keys((a.prioPnr || {})[n] || {}).forEach(k => {
    data[n][k] = ((a.prioPnr[n][k]) || []).map(String);
  }));
  const gem = () => { div.dataset.prio = JSON.stringify(data); };
  let aktivKat = null;
  const antalFor = id => ["1", "2", "3"].reduce((s, n) => s + ((data[n][id] || []).length), 0);
  const optioner = () => {
    vaelger.innerHTML = _levAdrPrioKats().map(k =>
      `<option value="${_esc(k.id)}" ${k.id === aktivKat ? "selected" : ""}>${k.ikon} ${_esc(k.navn)}`
      + `${antalFor(k.id) ? " ✓ (" + antalFor(k.id) + ")" : ""}</option>`).join("");
  };
  const vis = id => {
    aktivKat = id;
    ["1", "2", "3"].forEach(n => { div.querySelector(".a-prio-p" + n).value = (data[n][id] || []).join(", "); });
  };
  ["1", "2", "3"].forEach(n => {
    const felt = div.querySelector(".a-prio-p" + n);
    felt.addEventListener("change", () => {
      if (!aktivKat) return;
      const numre = _prioParseInput(felt.value);
      if (numre.length) data[n][aktivKat] = numre; else delete data[n][aktivKat];
      felt.value = numre.join(", ");
      gem(); optioner();
    });
  });
  vaelger.addEventListener("change", () => vis(vaelger.value));
  // Start på den første kategori med postnumre, ellers den første på listen
  const kats = _levAdrPrioKats();
  aktivKat = (kats.find(k => antalFor(k.id)) || kats[0] || {}).id || null;
  optioner();
  if (aktivKat) vis(aktivKat);
  gem();
}
function _levAdrPrioLaes(row) {
  try { return row.dataset.prio ? JSON.parse(row.dataset.prio) : undefined; }
  catch (e) { return undefined; }
}

// Kategorier på en leverandørvogn (TMA, Tavletrailer …). Samme liste som
// egne enheder, så vognen kommer med på kategorilaget. Overkategorier med
// underkategorier (fx Dyreredning) vælges via underkategorierne.
function _levVognKatHTML(v) {
  const valgte = v.kategorier || [];
  const harBoern = id => EGNE_KATEGORIER.some(k => k.foralderId === id);
  const kats = EGNE_KATEGORIER.filter(k => !harBoern(k.id));
  if (!kats.length) return "";
  return `<div style="margin:6px 0 2px">
    <div style="font-size:12px;font-weight:600;color:#2c3e50;margin-bottom:3px">🏷️ Vises på kategori
      <span style="font-weight:400;color:#aaa;font-size:11px">(valgfri — fx TMA)</span></div>
    <div class="v-kategorier" style="display:flex;flex-direction:column;gap:3px">
      ${kats.map(k => `<label style="font-size:12px;font-weight:400;display:flex;flex-direction:row;align-items:center;gap:6px;margin:0;cursor:pointer">
        <input type="checkbox" class="v-kat" value="${_esc(k.id)}" ${valgte.includes(k.id) ? "checked" : ""}>
        ${k.ikon} ${_esc(k.navn)}</label>`).join("")}
    </div>
  </div>`;
}

// Tilfældig kode uden tegn der kan forveksles (0/O, 1/l/i)
function _levNyKode() {
  const tegn = "abcdefghjkmnpqrstuvwxyz23456789";
  let kode = "";
  for (let i = 0; i < 8; i++) kode += tegn[Math.floor(Math.random() * tegn.length)];
  return kode;
}

// ── VOGN-RÆKKER ──────────────────────────────────────────────────
function _levAppendVognRow(container, v = {}, adresser = []) {
  const div = document.createElement("div");
  div.className = "lev-vogn-row";
  div.dataset.id        = v.id      || "vogn-" + Date.now();
  div.dataset.billeder  = JSON.stringify(_levVognBilleder(v));
  // Vognkoden sendes kun med ved gem, hvis den blev læst fra serveren
  // (eller er tastet nu) — så en ældre/afskåret visning ikke rydder den
  div.dataset.harVognKode = (v.vognKode !== undefined) ? "1" : "";
  const harDetaljer = !!(v.reg || v.ladhøjde || v.totalLast || v.lastGrill || v.infoTekst || v.billede);
  const depotChecks = adresser.length ? `
    <div class="lev-vogn-depoter">
      <div style="font-size:11.5px;font-weight:600;color:#5a6a7a;margin-top:8px;margin-bottom:4px">
        🏠 Kører fra depot <span style="font-weight:400;color:#aaa;font-size:11px">(tomt = alle depoter)</span>
      </div>
      <div class="lev-vogn-depot-checks" style="display:flex;flex-direction:column;gap:3px">
        ${adresser.map(a => `
          <label data-depot-navn="${a.label || a.vej || 'Depot'}" style="display:flex;flex-direction:row;align-items:center;gap:6px;font-size:12px;cursor:pointer;margin-top:0">
            <input type="checkbox" class="v-depot-check" value="${a.id}"
              ${(v.adresseIds||[]).includes(a.id) ? "checked" : ""}>
            ${a.label || a.vej || "Depot"}
          </label>`).join("")}
      </div>
    </div>` : "";
  div.innerHTML = `
    <div class="lev-row lev-row-header">
      <label class="lev-label-grow" style="font-weight:700;font-size:13px;color:#1a2a3a">
        Vognnummer
        <input type="text" class="v-vognr" value="${_esc(v.vognnummer)}" placeholder="f.eks. 6515" style="font-weight:700">
      </label>
      <button type="button" class="lev-slet-row-btn">✕</button>
    </div>
    <label>Kort beskrivelse
      <input type="text" class="v-besk" value="${_esc(v.beskrivelse)}" placeholder="Ladvogn – 5 kundepladser">
    </label>
    <label>📞 Telefon (vognens eget nummer)
      <input type="text" class="v-telefon" value="${_esc(v.telefon)}" placeholder="fx 20 12 34 56">
    </label>
    <button type="button" class="lev-vogn-toggle-btn lev-vogn-opsaet-btn">▸ Kategori, vognkode &amp; depot${_levVognOpsaetResume(v, adresser)}</button>
    <div class="lev-vogn-opsaet-wrap" style="display:none">
    ${_levVognKatHTML(v)}
    <label>🔑 Vognkode <span style="font-weight:400;color:#aaa;font-size:11px">(valgfri — så kan chaufføren kun se denne vogn)</span>
      <div class="lev-row" style="gap:8px;margin-top:4px">
        <input type="text" class="v-vognkode" value="${_esc(v.vognKode || "")}" placeholder="tom = leverandørens fælles kode" style="flex:1">
        <button type="button" class="lev-btn-secondary v-genkode" style="white-space:nowrap">🎲</button>
      </div>
    </label>
    ${depotChecks}
    </div>
    <button type="button" class="lev-vogn-toggle-btn lev-vogn-specs-btn">▸ Reg.nr. &amp; specifikationer${v.reg ? ` <span style="font-weight:400;color:#8a97a5">· ${_esc(v.reg)}</span>` : ""}</button>
    <div class="lev-vogn-specs-wrap" style="display:none">
      <label>Reg.nr.
        <input type="text" class="v-reg" value="${_esc(v.reg)}" placeholder="AB 12 345">
      </label>
      <div class="lev-row">
        <label style="flex:1">Ladhøjde
          <input type="text" class="v-ladhøjde" value="${_esc(v.ladhøjde)}" placeholder="f.eks. 2,4 m">
        </label>
        <label style="flex:1">Total last
          <input type="text" class="v-totalLast" value="${_esc(v.totalLast)}" placeholder="f.eks. 3500 kg">
        </label>
      </div>
      <label>Last grill
        <input type="text" class="v-lastGrill" value="${_esc(v.lastGrill)}" placeholder="f.eks. 750 kg">
      </label>
      <label>Info / bemærkninger
        <textarea class="v-infoTekst lev-textarea" rows="3" placeholder="Fritekst – særlige egenskaber, udstyr, begrænsninger...">${_esc(v.infoTekst)}</textarea>
      </label>
      <div class="lev-vogn-foto-wrap">
        <div class="lev-vogn-galleri" style="display:flex;flex-wrap:wrap;gap:6px"></div>
        <div class="lev-vogn-foto-btns">
          <label class="lev-btn-add lev-file-label" style="cursor:pointer">
            📷 Tilføj foto <input type="file" class="v-foto" accept="image/*" multiple style="display:none">
          </label>
          <span class="lev-vogn-foto-status" style="font-size:11px;color:#8a97a5"></span>
        </div>
      </div>
    </div>`;
  container.appendChild(div);

  // Begge sektioner er foldet ind som standard. Kun pilen skiftes, så
  // resuméet (fx reg.nr. eller valgte kategorier) bliver stående.
  const _fold = (knapKlasse, wrapKlasse) => {
    const btn  = div.querySelector(knapKlasse);
    const wrap = div.querySelector(wrapKlasse);
    if (!btn || !wrap) return;
    btn.addEventListener("click", () => {
      const open = wrap.style.display !== "none";
      wrap.style.display = open ? "none" : "block";
      btn.innerHTML = btn.innerHTML.replace(/^[▸▾]/, open ? "▸" : "▾");
    });
  };
  _fold(".lev-vogn-specs-btn",  ".lev-vogn-specs-wrap");
  _fold(".lev-vogn-opsaet-btn", ".lev-vogn-opsaet-wrap");

  div.querySelector(".lev-slet-row-btn").addEventListener("click", () => div.remove());
  div.querySelector(".v-genkode")?.addEventListener("click", () => {
    div.querySelector(".v-vognkode").value = _levNyKode();
    div.dataset.harVognKode = "1";
  });

  _levVognGalleri(div);

  _levBindFotoUpload(div, div.querySelector(".v-foto"), div.querySelector(".lev-vogn-foto-status"),
    () => div.querySelector(".v-reg").value.trim() || div.querySelector(".v-vognr").value.trim(), "vogn");
}

// Upload af et eller flere billeder til en boks med data-billeder og
// .lev-vogn-galleri (vognrække eller enhedsformular). Hvert billede får sit
// eget filnavn, så et nyt billede ikke overskriver det forrige i LevBilleder.
function _levBindFotoUpload(boks, input, status, navnFn, praefiks) {
  if (!boks || !input) return;
  input.addEventListener("change", async (e) => {
    const filer  = Array.from(e.target.files || []);
    e.target.value = "";
    if (!filer.length) return;
    const ledige = LEV_VOGN_MAX_BILLEDER - _levVognBillederIRow(boks).length;
    if (ledige <= 0) { alert(`Højst ${LEV_VOGN_MAX_BILLEDER} billeder`); return; }
    const valgte = filer.slice(0, ledige);
    let fejl = 0;
    for (let i = 0; i < valgte.length; i++) {
      if (status) { status.style.color = "#8a97a5"; status.textContent = `⏳ Uploader ${i + 1} af ${valgte.length}…`; }
      try {
        const b64  = await _levResizeB64(valgte[i]);
        const navn = String(navnFn() || praefiks).toLowerCase().replace(/[^a-z0-9æøå-]+/g, "");
        const filename = `${praefiks}-${navn}-${Date.now()}${i}.jpg`;
        const resp = await _levSpFetch("/leverandoerer/billeder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filename, base64: b64 })
        });
        const data = await resp.json();
        if (!data.ok || !data.url) throw new Error(data.error || "Upload fejlede");
        const liste = _levVognBillederIRow(boks);
        liste.push(data.url);
        boks.dataset.billeder = JSON.stringify(liste);
        _levVognGalleri(boks);
      } catch (err) {
        console.error("Billedupload fejl:", err);
        fejl++;
      }
    }
    if (status) {
      status.textContent = fejl ? `⚠️ ${fejl} billede(r) fejlede – prøv igen` : "✅ Husk at gemme";
      status.style.color = fejl ? "#e74c3c" : "#27ae60";
    }
    if (filer.length > valgte.length) alert(`Højst ${LEV_VOGN_MAX_BILLEDER} billeder – ${filer.length - valgte.length} blev ikke uploadet`);
  });
}

// ── VOGNBILLEDER (flere pr. vogn) ────────────────────────────────
// Ældre data har kun "billede"; nyere har også "billeder" (første = billede).
const LEV_VOGN_MAX_BILLEDER = 6;
function _levVognBilleder(v) {
  const liste = Array.isArray(v && v.billeder) && v.billeder.length ? v.billeder
              : (v && v.billede ? [v.billede] : []);
  return [...new Set(liste.map(b => String(b || "").trim()).filter(Boolean))];
}
function _levVognBillederIRow(div) {
  try { const a = JSON.parse(div.dataset.billeder || "[]"); return Array.isArray(a) ? a : []; }
  catch (e) { return []; }
}
// Tegner miniaturerne i formularen. Første billede er det, der vises stort
// i popuppen; ◀ flytter et billede frem, ✕ fjerner det.
function _levVognGalleri(div) {
  const wrap  = div.querySelector(".lev-vogn-galleri");
  if (!wrap) return;
  const liste = _levVognBillederIRow(div);
  if (!liste.length) {
    wrap.innerHTML = `<div class="lev-vogn-nofoto">Intet foto</div>`;
    return;
  }
  const knap = "position:absolute;top:2px;border:0;border-radius:3px;cursor:pointer;" +
               "font-size:11px;line-height:1;padding:2px 4px;background:rgba(0,0,0,.6);color:#fff";
  wrap.innerHTML = liste.map((u, i) => `
    <div style="position:relative" data-i="${i}">
      <img class="lev-vogn-thumb" src="${_esc(_levBilledSrc(u))}" alt="" onerror="this.style.opacity='.3'"
        ${i === 0 ? `style="outline:2px solid #27ae60;outline-offset:1px" title="Vises først"` : ""}>
      ${i > 0 ? `<button type="button" class="lev-vogn-foto-frem" title="Vis som første billede" style="${knap};left:2px">◀</button>` : ""}
      <button type="button" class="lev-vogn-foto-fjern" title="Fjern billede" style="${knap};right:2px">✕</button>
    </div>`).join("");
  wrap.querySelectorAll(".lev-vogn-foto-fjern").forEach(b => b.addEventListener("click", () => {
    const i = +b.parentElement.dataset.i, l = _levVognBillederIRow(div);
    l.splice(i, 1); div.dataset.billeder = JSON.stringify(l); _levVognGalleri(div);
  }));
  wrap.querySelectorAll(".lev-vogn-foto-frem").forEach(b => b.addEventListener("click", () => {
    const i = +b.parentElement.dataset.i, l = _levVognBillederIRow(div);
    l.unshift(l.splice(i, 1)[0]); div.dataset.billeder = JSON.stringify(l); _levVognGalleri(div);
  }));
}

// ── GEM ──────────────────────────────────────────────────────────
async function _levGem(template) {
  const navn = document.getElementById("lf-navn").value.trim();
  if (!navn) { alert("Firmanavn er påkrævet"); return; }

  // Koderne skal være forskellige. Er en vognkode = ejerkoden, ville
  // chaufføren få vognmandens adgang; er ejerkoden = den fælles kode,
  // ville alle med den fælles kode få oversigten.
  const _kFaelles = document.getElementById("lf-kode").value.trim();
  const _kEjer    = document.getElementById("lf-ejerkode")?.value.trim() || "";
  if (_kEjer && _kEjer === _kFaelles) {
    alert("Ejerkoden skal være forskellig fra den fælles kode."); return;
  }
  const _vognKoder = Array.from(document.querySelectorAll("#lf-vogne .v-vognkode"))
    .map(el => el.value.trim()).filter(Boolean);
  if (_vognKoder.some(k => k === _kEjer || k === _kFaelles)) {
    alert("En vognkode må ikke være den samme som ejerkoden eller den fælles kode."); return;
  }
  if (new Set(_vognKoder).size !== _vognKoder.length) {
    alert("To vogne har samme vognkode. Giv hver vogn sin egen kode."); return;
  }

  const btn = document.getElementById("levGemBtn");
  btn.textContent = "⏳ Gemmer..."; btn.disabled = true;

  try {
    const lev = {
      id:       template.id,
      navn,
      farve:    document.getElementById("lf-farve").value,
      kategorier: Array.from(document.querySelectorAll('#lf-kategorier input[name="lf-kat"]:checked')).map(el => el.value),
      aktiv:    document.getElementById("lf-aktiv").checked,
      kode:     document.getElementById("lf-kode").value.trim(),
      // Kun med, hvis den blev læst fra serveren eller er tastet nu
      ejerKode: (() => {
        const el = document.getElementById("lf-ejerkode");
        if (!el) return undefined;
        return (el.dataset.harEjerkode === "1" || el.value.trim()) ? el.value.trim() : undefined;
      })(),
      info:     document.getElementById("lf-info")?.value.trim() || "",
      uad:      (typeof window.__lfHentUad === "function") ? window.__lfHentUad() : (lev.uad || null),
      links:    _linkLaesRows("lf-links"),
      kontakt: {
        navn:         document.getElementById("lf-knavn").value.trim(),
        email:        document.getElementById("lf-kemail").value.trim(),
        telefonnumre: []
      },
      fakturaAdresse: {
        vej:    document.getElementById("lf-fvej").value.trim(),
        postnr: document.getElementById("lf-fpostnr").value.trim(),
        by:     document.getElementById("lf-fby").value.trim()
      },
      arbejdsAdresser: [],
      vogne: [],
      // Bevar eksisterende rod-niveau prioriteter (bagudkompatibilitet med ældre data)
      prioritetsPostnumre: template.prioritetsPostnumre || []
    };

    // Telefonnumre
    document.querySelectorAll("#lf-telefoner .lev-tlf-row").forEach((row, i) => {
      const tlf = row.querySelector(".t-tlf").value.trim();
      if (tlf) lev.kontakt.telefonnumre.push({
        label: row.querySelector(".t-label").value.trim() || `Telefon ${i + 1}`,
        tlf, prioritet: i + 1
      });
    });

    // Adresser (inkl. per-adresse prioritetspostnumre)
    document.querySelectorAll("#lf-adresser .lev-adr-row").forEach(row => {
      lev.arbejdsAdresser.push({
        id:                  row.dataset.id,
        label:               row.querySelector(".a-label").value.trim(),
        vej:                 row.querySelector(".a-vej").value.trim(),
        postnr:              row.querySelector(".a-postnr").value.trim(),
        by:                  row.querySelector(".a-by").value.trim(),
        lat:                 parseFloat(row.querySelector(".a-lat").value) || null,
        lon:                 parseFloat(row.querySelector(".a-lon").value) || null,
        prioritetsPostnumre: (row.querySelector(".a-pnr")?.value || "")
                               .split(/[\s,;]+/).map(s => s.trim()).filter(s => /^\d{4}$/.test(s)),
        kategorier:          Array.from(row.querySelectorAll(".a-kat-check:checked")).map(el => el.value),
        egneKategorier:      Array.from(row.querySelectorAll(".a-egnekat-check:checked")).map(el => el.value),
        prioPnr:             _levAdrPrioLaes(row)
      });
    });

    // Vogne
    document.querySelectorAll("#lf-vogne .lev-vogn-row").forEach(row => {
      lev.vogne.push({
        id:          row.dataset.id,
        reg:         row.querySelector(".v-reg")?.value.trim()       || "",
        telefon:     row.querySelector(".v-telefon")?.value.trim()   || "",
        beskrivelse: row.querySelector(".v-besk")?.value.trim()      || "",
        vognnummer:  row.querySelector(".v-vognr")?.value.trim()     || "",
        ladhøjde:   row.querySelector(".v-ladhøjde")?.value.trim()  || "",
        totalLast:   row.querySelector(".v-totalLast")?.value.trim() || "",
        lastGrill:   row.querySelector(".v-lastGrill")?.value.trim() || "",
        infoTekst:   row.querySelector(".v-infoTekst")?.value.trim() || "",
        kategorier:  Array.from(row.querySelectorAll(".v-kat:checked")).map(el => el.value),
        vognKode:    (() => {
          const el = row.querySelector(".v-vognkode");
          if (!el) return undefined;
          return (row.dataset.harVognKode === "1" || el.value.trim()) ? el.value.trim() : undefined;
        })(),
        billede:     _levVognBillederIRow(row)[0] || null,
        billeder:    _levVognBillederIRow(row),
        adresseIds:  Array.from(row.querySelectorAll(".v-depot-check:checked")).map(el => el.value)
      });
    });

    const resp = await _levSpFetch("/leverandoerer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ leverandoer: lev })
    });
    if (!resp.ok) throw new Error(await resp.text());
    const gemSvar = await resp.json().catch(() => ({}));
    if (gemSvar.advarsel) alert(gemSvar.advarsel);

    // Opdater lokal state
    if (!_levData) _levData = [];
    const idx = _levData.findIndex(l => l.id === lev.id);
    if (idx >= 0) _levData[idx] = lev;
    else          _levData.push(lev);

    _levBuildMarkers();
    _levShowListe();
  } catch (e) {
    console.error("Gem leverandør fejlede:", e);
    alert("Gem fejlede – tjek konsollen (F12)");
    btn.textContent = "💾 Gem"; btn.disabled = false;
  }
}

async function _levSlet(id) {
  if (!confirm("Er du sikker på at du vil slette denne leverandør?\nAlle adresser og vogne slettes også.")) return;
  try {
    const resp = await _levSpFetch(`/leverandoerer/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!resp.ok) throw new Error(await resp.text());
    _levData = (_levData || []).filter(l => l.id !== id);
    _levBuildMarkers();
    _levShowListe();
  } catch (e) {
    console.error("Slet fejlede:", e);
    alert("Slet fejlede – tjek konsollen (F12)");
  }
}

// ── GEOCODING / ADRESSESØGNING ───────────────────────────────────
// DAWA lukkede 1. oktober 2026. Adressesøgningen bruger nu Klimadatastyrelsens
// Adressevælger via hjælpefunktionerne i script.js (avSoeg, avDetaljer,
// _avKoordinater, _adrFelter), som indlæses før dette modul.
// Adressevælgerens søgesvar har ingen koordinater — de hentes først, når
// brugeren vælger et resultat (ét ekstra opslag).

async function _levGeocode(query) {
  try {
    const fund = (await avSoeg(query, 5)).filter(f => f.type !== "navngivenvejpostnummer");
    if (fund.length) {
      const k = _avKoordinater(await avDetaljer(fund[0].id, fund[0].type));
      if (k) return { lon: k.lon, lat: k.lat };
    }
  } catch (e) {
    console.error("Geocoding fejlede:", e);
  }
  return null;
}

// Detaljer på et valgt søgeresultat: koordinater + adressens dele.
// Returnerer null, hvis resultatet ikke har koordinater.
async function _levAdrValgt(id, type) {
  const data = await avDetaljer(id, type);
  const k = _avKoordinater(data);
  if (!k) return null;
  const f = _adrFelter(data);
  return { lat: k.lat, lon: k.lon, vejnavn: f.vejnavn, husnr: f.husnr,
           postnr: f.postnr, by: f.postnrnavn };
}

// Autocomplete på et adressefelt. Fælles for alle formularer i modulet.
//   input, liste : inputfeltet og <div>-listen under det
//   maks         : antal forslag
//   klasse       : CSS-klasse på listens elementer
//   onValgt(res) : kaldes med {tekst, lat, lon, vejnavn, husnr, postnr, by}
// Vælges en vej uden husnummer, sættes vejnavnet i feltet, så brugeren kan
// skrive husnummeret videre.
function _levBindAdrSoeg(input, liste, maks, klasse, onValgt) {
  let timer, seq = 0;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 3) { liste.style.display = "none"; return; }
    timer = setTimeout(async () => {
      const mit = ++seq;
      try {
        const items = await avSoeg(q, maks);
        if (mit !== seq) return;            // et nyere tastetryk har overhalet os
        if (!items.length) { liste.style.display = "none"; return; }
        liste.innerHTML = items.map((it, i) => {
          const erVej = it.type === "navngivenvejpostnummer";
          return `<div class="${klasse}" data-i="${i}"
            style="padding:6px 8px;cursor:pointer;border-bottom:1px solid #eee">${_esc(it.tekst)}${
              erVej ? ' <span style="color:#888;font-size:11px">— vej, skriv husnr.</span>' : ""}</div>`;
        }).join("");
        liste.style.display = "block";
        liste.querySelectorAll("." + klasse).forEach(div => {
          const it = items[Number(div.dataset.i)];
          div.addEventListener("mouseenter", () => div.style.background = "#f0f0f0");
          div.addEventListener("mouseleave", () => div.style.background = "");
          div.addEventListener("click", async () => {
            if (it.type === "navngivenvejpostnummer") {
              input.value = String(it.tekst).split(",")[0].trim() + " ";
              liste.style.display = "none";
              input.focus();
              input.dispatchEvent(new Event("input"));
              return;
            }
            div.textContent = "⏳ " + it.tekst;
            try {
              const res = await _levAdrValgt(it.id, it.type);
              if (!res) { div.textContent = "Ingen koordinater for denne adresse"; return; }
              input.value = it.tekst;
              liste.style.display = "none";
              onValgt({ tekst: it.tekst, ...res });
            } catch (e) {
              console.error("Adresseopslag fejlede:", e);
              div.textContent = "Kunne ikke hente adressen – prøv igen";
            }
          });
        });
      } catch (e) {
        console.error("Adressesøgning fejlede:", e);
        liste.style.display = "none";
      }
    }, 300);
  });
}

// ── BILLEDE RESIZE ───────────────────────────────────────────────
function _levResizeB64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = ev => {
      const img = new Image();
      img.onload = () => {
        const MAX   = 800;
        const scale = Math.min(1, MAX / Math.max(img.width, img.height));
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const c = Object.assign(document.createElement("canvas"), { width: w, height: h });
        c.getContext("2d").drawImage(img, 0, 0, w, h);
        resolve(c.toDataURL("image/jpeg", 0.78));
      };
      img.onerror = reject;
      img.src = ev.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// ── LIGHTBOX ─────────────────────────────────────────────────────
// Fuld størrelse. Med en liste af billeder kan man bladre med ‹ › eller
// piletasterne; Esc eller klik udenfor lukker.
function _levLightbox(src, liste) {
  let lb = document.getElementById("lev-lightbox");
  if (!lb) {
    const knap = "position:absolute;top:50%;transform:translateY(-50%);width:52px;height:52px;border:0;" +
                 "border-radius:50%;background:rgba(255,255,255,.18);color:#fff;font-size:34px;line-height:1;cursor:pointer";
    lb = document.createElement("div");
    lb.id = "lev-lightbox";
    lb.className = "lev-lightbox";
    lb.innerHTML = '<span class="lev-lightbox-luk" title="Luk">✕</span><img alt="">' +
      `<button type="button" class="lev-lb-forr" title="Forrige (←)" style="${knap};left:18px">‹</button>` +
      `<button type="button" class="lev-lb-naeste" title="Næste (→)" style="${knap};right:18px">›</button>` +
      '<div class="lev-lb-taeller" style="position:absolute;bottom:18px;left:50%;transform:translateX(-50%);' +
      'color:#fff;background:rgba(0,0,0,.55);padding:3px 12px;border-radius:12px;font-size:13px"></div>';
    const luk = () => { lb.style.display = "none"; };
    lb.addEventListener("click", luk);
    lb.querySelector(".lev-lb-forr").addEventListener("click", e => { e.stopPropagation(); _levLightboxGaa(-1); });
    lb.querySelector(".lev-lb-naeste").addEventListener("click", e => { e.stopPropagation(); _levLightboxGaa(1); });
    document.addEventListener("keydown", e => {
      if (lb.style.display !== "flex") return;
      if (e.key === "ArrowLeft")  _levLightboxGaa(-1);
      if (e.key === "ArrowRight") _levLightboxGaa(1);
      if (e.key === "Escape")     luk();
    });
    document.body.appendChild(lb);
  }
  const l = Array.isArray(liste) && liste.length ? liste : [src];
  lb._liste = l;
  lb._i = Math.max(0, l.indexOf(src));
  _levLightboxGaa(0);
  lb.style.display = "flex";
}
function _levLightboxGaa(skridt) {
  const lb = document.getElementById("lev-lightbox");
  if (!lb || !lb._liste) return;
  const n = lb._liste.length;
  lb._i = (lb._i + skridt + n) % n;
  lb.querySelector("img").src = lb._liste[lb._i];
  const flere = n > 1;
  lb.querySelector(".lev-lb-forr").style.display   = flere ? "" : "none";
  lb.querySelector(".lev-lb-naeste").style.display = flere ? "" : "none";
  const t = lb.querySelector(".lev-lb-taeller");
  t.style.display = flere ? "" : "none";
  t.textContent = `${lb._i + 1} / ${n}`;
}
// Alle billeder i samme popup-blok (vognens detaljer eller en enheds galleri)
function _levGalleriSrcs(img) {
  const boks = img.closest(".lev-popup-vogn-detail, .lev-galleri");
  return boks ? Array.from(boks.querySelectorAll(".lev-popup-vogn-img-full")).map(i => i.src) : [img.src];
}

// ── ENHEDER: DELTE KONTAKT-/POPUP-HJÆLPERE ───────────────────────
// Kun 8-cifrede danske numre bliver tel:-links. Alt andet (fx "Vagt 3"
// eller udenlandske numre) vises som ren tekst.
function _erDkTlf(v) {
  const t = String(v || "").replace(/[\s\-\.\(\)]/g, "");
  return /^(\+45)?\d{8}$/.test(t);
}

function _kontaktHTML(ikon, label, vaerdi) {
  const v = String(vaerdi || "").trim();
  if (!v) return "";
  const mrk = `<span style="color:#8a97a5;font-size:11px">${_esc(label)}</span>`;
  if (_erDkTlf(v)) {
    const tel = "+45" + v.replace(/[\s\-\.\(\)]/g, "").replace(/^\+45/, "");
    return `<div class="lev-popup-row">${ikon} ${mrk} <a href="tel:${_esc(tel)}">${_esc(v)}</a></div>`;
  }
  return `<div class="lev-popup-row">${ikon} ${mrk} ${_esc(v)}</div>`;
}

function _bemaerkHTML(v) {
  const t = String(v || "").trim();
  return t ? `<div class="lev-popup-row">💬 <em>${_esc(t).replace(/\r?\n/g, "<br>")}</em></div>` : "";
}

// Adresse i enhedspopup. Stationspopups skriver selv deres adresse ud — den
// her bruges for enheder der står på egen adresse (eksterne modtagere,
// reddere hjemmefra), hvor adressen ellers slet ikke blev vist.
function _adresseHTML(v) {
  const t = String(v || "").trim();
  return t ? `<div class="lev-popup-row">📍 ${_esc(t)}</div>` : "";
}

// Bemærkning der hører til stationen, men kun gælder én kategori — fx hvem
// der ringes til for morsvognen. Den ligger på stationen og følger derfor
// ikke med, når en vogn flyttes til en anden station.
function _katBemaerkHTML(st, katId) {
  if (!st || !katId) return "";
  const t = String(st.katBemærkning?.[katId] || "").trim();
  return t ? `<div class="lev-popup-row">💬 <em>${_esc(t).replace(/\r?\n/g, "<br>")}</em></div>` : "";
}

// Link til vejledning e.l. — vises kun når der faktisk er et link.
// Kun http/https accepteres, så javascript:-URL'er ikke kan smugles ind via
// SharePoint-feltet. target=_blank + rel=noopener, ellers erstattes kortet.
function _linkHTML(url, tekst) {
  const u = String(url || "").trim();
  if (!u || !/^https?:\/\//i.test(u)) return "";
  const t = String(tekst || "").trim() || "Åbn link";
  return `<div class="lev-popup-row">🔗 <a href="${_esc(u)}" target="_blank" rel="noopener noreferrer">${_esc(t)}</a></div>`;
}

// Flere links pr. enhed. Falder tilbage til det gamle enkeltfelt, så
// data der endnu ikke er gemt om, stadig vises.
function _linksHTML(e) {
  const liste = Array.isArray(e?.links) && e.links.length
    ? e.links
    : (e?.link ? [{ url: e.link, tekst: e.linkTekst }] : []);
  return liste.map(l => _linkHTML(l.url, l.tekst)).join("");
}

// Række i formularen. Følger samme mønster som telefonrækkerne.
function _linkAppendRow(container, l = {}) {
  const div = document.createElement("div");
  div.className = "lev-link-row";
  div.style.cssText = "display:flex;gap:4px;align-items:center;margin-bottom:4px";
  div.innerHTML = `
    <input type="text" class="l-url" value="${_esc(l.url || "")}" placeholder="https://..."
      style="flex:2;padding:6px;border:1px solid #cdd5df;border-radius:4px;font-size:12px">
    <input type="text" class="l-tekst" value="${_esc(l.tekst || "")}" placeholder="Linktekst"
      style="flex:1;padding:6px;border:1px solid #cdd5df;border-radius:4px;font-size:12px">
    <button type="button" class="lev-slet-row-btn" title="Fjern">✕</button>`;
  container.appendChild(div);
  div.querySelector(".lev-slet-row-btn").addEventListener("click", () => div.remove());
}

// Læser rækkerne. Tomme rækker og alt uden http(s) frasorteres.
function _linkLaesRows(containerId) {
  const c = document.getElementById(containerId);
  if (!c) return [];
  return Array.from(c.querySelectorAll(".lev-link-row")).map(r => {
    let url = r.querySelector(".l-url")?.value.trim() || "";
    // "www.firma.dk" eller "firma.dk" får https:// foran, så det ikke
    // forsvinder i stilhed ved gem
    if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url) && /^[^\s\/]+\.[a-z]{2,}(\/|$)/i.test(url)) url = "https://" + url;
    return { url, tekst: r.querySelector(".l-tekst")?.value.trim() || "" };
  }).filter(l => /^https?:\/\//i.test(l.url));
}

// Bygger rækkerne og knytter "tilføj"-knappen
function _linkBindRows(praefiks, obj) {
  const c = document.getElementById(praefiks + "-links");
  if (!c) return;
  c.innerHTML = "";
  const liste = Array.isArray(obj?.links) && obj.links.length
    ? obj.links
    : (obj?.link ? [{ url: obj.link, tekst: obj.linkTekst }] : []);
  liste.forEach(l => _linkAppendRow(c, l));
  if (!liste.length) _linkAppendRow(c, {});
  const knap = document.getElementById(praefiks + "-link-add");
  if (knap) knap.addEventListener("click", () => _linkAppendRow(c, {}));
}

// — DØDE DYR —────────────────────
// Falck-stationer markeres med fryser/kadaverboks. Eksterne steder (ADA,
// private modtagere) oprettes som enheder i kategorien "doede_dyr".
const DOEDE_DYR_KAT = "doede_dyr";

function _harDyrData(e) {
  return !!(e && (e.dyrFryser || e.dyrKadaver || e.dyrEkstern
    || String(e.dyrTekst || "").trim()));
}

// Kompakte mærkater — vises også når stationen åbnes i anden sammenhæng
function _dyrMaerkatHTML(e) {
  if (!e?.dyrFryser && !e?.dyrKadaver && !e?.dyrEkstern) return "";
  const dele = [];
  if (e.dyrFryser)  dele.push("🧊 Fryser");
  if (e.dyrKadaver) dele.push("📦 Kadaverboks");
  if (e.dyrEkstern) dele.push("📍 Ekstern modtager");
  return `<div class="lev-popup-row" style="color:#6c3483;font-weight:600">${dele.join(" · ")}</div>`;
}

// Fuld visning — kun i døde dyr-laget, ikke i den almindelige stationspopup
function _dyrFuldHTML(e) {
  if (!_harDyrData(e)) return "";
  const tekst = String(e.dyrTekst || "").trim();
  return _dyrMaerkatHTML(e)
    + (tekst ? `<div class="lev-popup-row" style="white-space:pre-wrap">${_esc(tekst)}</div>` : "")
    + (e.opdateret ? `<div class="lev-popup-row" style="font-size:11px;color:#8a97a5">`
        + `Opdateret ${_esc(String(e.opdateret).slice(0, 10))}</div>` : "");
}

// Knap i stationspopup. Vises kun hvis stationen faktisk har områder tastet
// ind — på en vilkårlig kategori, da vi ikke kender det aktive lag her.
function _prioKnapHTML(st) {
  if (!st?.prioPnr) return "";
  const harNoget = ["1", "2", "3"].some(n => {
    const s = st.prioPnr[n];
    return s && Object.keys(s).some(k => (s[k] || []).length);
  });
  if (!harNoget) return "";
  const aktiv = _prioAktivStation === st.id;
  return `<button class="lev-prio-btn" data-stationid="${_esc(st.id)}"
    style="font-size:11px;padding:3px 8px;margin-top:6px;border-radius:4px;cursor:pointer;
           background:${aktiv ? "#27ae60" : "#f0f4f8"};color:${aktiv ? "#fff" : "#2980b9"};
           border:1px solid ${aktiv ? "#27ae60" : "#2980b9"};font-weight:600">
    🎨 ${aktiv ? "Skjul" : "Vis"} prioritetsområde</button>`;
}

// Samme knap for et leverandørdepot (områderne ligger i adr.prioPnr)
function _prioDepotKnapHTML(lev, adr) {
  const p = adr && adr.prioPnr;
  const harNoget = p && ["1", "2", "3"].some(n => p[n] && Object.keys(p[n]).some(k => (p[n][k] || []).length));
  if (!harNoget) return "";
  const id = "lev:" + lev.id + ":" + adr.id;
  const aktiv = _prioAktivStation === id;
  return `<button class="lev-prio-dep-btn" data-levid="${_esc(lev.id)}" data-adrid="${_esc(adr.id)}"
    style="font-size:11px;padding:3px 8px;margin-top:6px;border-radius:4px;cursor:pointer;
           background:${aktiv ? "#27ae60" : "#f0f4f8"};color:${aktiv ? "#fff" : "#2980b9"};
           border:1px solid ${aktiv ? "#27ae60" : "#2980b9"};font-weight:600">
    🎨 ${aktiv ? "Skjul" : "Vis"} prioritetsområde</button>`;
}

// BucketPlan/SPX har ingen deep link — feltet er en opslags-dropdown og
// URL'en ændrer sig ikke ved søgning. Derfor kopieres mandskabsnummeret
// til udklipsholderen, og BucketPlan åbnes, så der kun mangler Ctrl+V.
const SPX_URL = "https://planning.falckcorp.com/bucketplan/";

// Kategorier hvor SPX-knappen giver mening: reddere der tilkaldes og
// derfor skal slås op i BucketPlan. "Drift fra hjem" er mønstret på
// forhånd og har ikke brug for opslaget — og køretøjskategorier som
// TMA og mors er slet ikke personer.
const SPX_KATEGORIER = ["skytter", "dyr_riffel", "dyr", "dyr_ko", "dyr_hest", "dyr_smaadyr"];

// Mandskabsnummer = de første fire cifre i navnet.
function _spxNummer(e) {
  if (!e || e.type === "station" || e.vognnummer) return null;
  const kats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
  if (!kats.some(k => SPX_KATEGORIER.includes(k))) return null;
  const m = String(e.navn || "").match(/^(\d{4})\b/);
  return m ? m[1] : null;
}

function _spxKnapHTML(e) {
  const nr = _spxNummer(e);
  if (!nr) return "";
  return `<button class="lev-spx-btn" data-mnr="${nr}"
    title="Kopiér ${nr} og åbn BucketPlan"
    style="font-size:11px;padding:2px 7px;border-radius:4px;cursor:pointer;
           background:#f0f4f8;color:#2980b9;border:1px solid #2980b9;font-weight:600;
           white-space:nowrap">📋 SPX</button>`;
}

async function _spxAaben(nr, btn) {
  let kopieret = false;
  try {
    await navigator.clipboard.writeText(nr);
    kopieret = true;
  } catch (err) {
    // Fallback hvis Clipboard API afvises af browser eller politik
    try {
      const ta = document.createElement("textarea");
      ta.value = nr;
      ta.style.cssText = "position:fixed;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      kopieret = document.execCommand("copy");
      document.body.removeChild(ta);
    } catch (e2) { /* opgiver — åbner alligevel */ }
  }

  if (btn) {
    const org = btn.innerHTML;
    btn.innerHTML = kopieret ? "✓ " + nr : "⚠️ " + nr;
    setTimeout(() => { btn.innerHTML = org; }, 2000);
  }

  // Fast vinduesnavn: samme fane genbruges i stedet for at samle dubletter
  window.open(SPX_URL, "bucketplan");
}

// Billeder i SharePoint-biblioteket LevBilleder vises gennem workeren,
// så alle kan se dem — også disponenter uden adgang til SharePoint-sitet.
// Selve adressen i SharePoint gemmes uændret; kun visningen omdirigeres.
// Andre adresser (fx et billede fra nettet) vises som de er.
function _levBilledSrc(url) {
  const u = String(url || "").trim();
  const m = u.match(/^https:\/\/[^/]+\.sharepoint\.com\/.*\/LevBilleder\/([^/?#]+)(?:[?#].*)?$/i);
  if (!m) return u;
  let fil = m[1];
  try { fil = decodeURIComponent(fil); } catch (e) { /* brug som den er */ }
  return `${LEV_SP_WORKER}/billede?f=${encodeURIComponent(fil)}`;
}

// Tager enten en enhed (billede + billeder) eller én adresse
function _fotoListe(x) {
  const l = (x && typeof x === "object") ? _levVognBilleder(x) : (x ? [String(x)] : []);
  return l.map(_levBilledSrc).filter(Boolean);
}
function _fotoHTML(x) {
  const l = _fotoListe(x);
  if (!l.length) return "";
  const sma = l.length > 1
    ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px">` + l.slice(1).map(u =>
        `<img src="${_esc(u)}" class="lev-popup-vogn-img-full" alt="" onerror="this.style.display='none'"
          style="width:calc(33.3% - 3px);height:56px;max-height:none;margin:0" title="Klik for fuld størrelse">`).join("") + `</div>`
    : "";
  return `<div class="lev-popup-row lev-galleri" style="display:block"><img src="${_esc(l[0])}" class="lev-popup-vogn-img-full"
      alt="" onerror="this.style.display='none'" title="Klik for fuld størrelse">${sma}</div>`;
}

function _fotoKnapHTML(x) {
  const l = _fotoListe(x);
  return l.length ? `<button type="button" class="lev-enhed-foto-btn" data-src="${_esc(l[0])}" data-srcs="${_esc(JSON.stringify(l))}"
      title="Vis foto${l.length > 1 ? ` (${l.length})` : ""}"
      style="font-size:11px;padding:2px 6px;background:#f0f4f8;border:1px solid #cdd5df;
             border-radius:4px;cursor:pointer">📷${l.length > 1 ? `<span style="font-size:10px"> ${l.length}</span>` : ""}</button>` : "";
}

// Stationens egne oplysninger — altid tydeligt adskilt fra enhedens
function _stationBlokHTML(st, katId) {
  if (!st) return "";
  const rk = _kontaktHTML("📞", "Omstilling", st.kontakt)
           + _kontaktHTML("📟", "Vagt/Tilkald", st.kontaktTilkald)
           + _bemaerkHTML(st.bemærkning)
           + _katBemaerkHTML(st, katId)
           + _linksHTML(st)
           + _dyrMaerkatHTML(st);
  return `<hr class="lev-hr">
    <div class="lev-popup-row" style="font-weight:600">🏠 ${_esc(st.navn)}</div>
    ${rk || `<div class="lev-popup-row" style="color:#8a97a5;font-size:11px">Ingen kontaktoplysninger på stationen</div>`}`;
}

// Én enhedsrække i en stationspopup — navn/knapper øverst, detaljer under
// visKatIkoner viser enhedens kategorier som små ikoner efter navnet. Bruges
// i stationspopups hvor flere kategorier står under hinanden, så man kan se
// at fx den samme redder både kører ko og hest.
function _enhedRaekkeHTML(e, hoejre, visKatIkoner) {
  const uad = _erUAD(e);
  const eKats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
  const katIkoner = visKatIkoner
    ? eKats.map(id => EGNE_KATEGORIER.find(k => k.id === id)?.ikon || "").filter(Boolean).join("")
    : "";
  const detaljer = _kontaktHTML("📞", "Bil", e.kontakt)
                 + _kontaktHTML("📟", "Vagt/Tilkald", e.kontaktTilkald)
                 + _bemaerkHTML(e.bemærkning)
                 + _linksHTML(e);
  return `<div style="padding:4px 6px;border-bottom:1px solid #f0f0f0;${uad ? "background:#fff0f0;border-radius:4px;" : ""}">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
      <span style="font-size:12px;color:${uad ? "#e74c3c" : "inherit"}">
        ${_esc(e.navn)}${e.vognnummer ? ` <span style="color:#888">(${_esc(e.vognnummer)})</span>` : ""}
        ${katIkoner ? ` <span style="font-size:11px" title="Kategorier">${katIkoner}</span>` : ""}
        ${uad ? _uadBadge(e) : ""}
      </span>
      <div style="display:flex;gap:4px;align-items:center">${_spxKnapHTML(e)}${_fotoKnapHTML(e)}${hoejre || ""}</div>
    </div>
    ${detaljer ? `<div style="margin-left:2px">${detaljer}</div>` : ""}
  </div>`;
}

// Fælles binding af knapper i enheds-/stationspopups
function _bindEnhedPopup(el) {
  if (!el) return;
  el.querySelectorAll(".lev-enhed-flyt-btn").forEach(b => {
    if (b.dataset.handlerBound) return;
    b.dataset.handlerBound = "1";
    b.addEventListener("click", () => _enhedFlytVognDialog(b.dataset.enhedid));
  });
  el.querySelectorAll(".lev-enhed-uad-btn").forEach(b => {
    if (b.dataset.handlerBound) return;
    b.dataset.handlerBound = "1";
    b.addEventListener("click", () => _enhedUADDialog(b.dataset.enhedid));
  });
  el.querySelectorAll(".lev-spx-btn").forEach(b => {
    if (b.dataset.handlerBound) return;
    b.dataset.handlerBound = "1";
    b.addEventListener("click", ev => {
      ev.stopPropagation();
      _spxAaben(b.dataset.mnr, b);
    });
  });

  el.querySelectorAll(".lev-prio-btn").forEach(b => {
    if (b.dataset.handlerBound) return;
    b.dataset.handlerBound = "1";
    b.addEventListener("click", ev => {
      ev.stopPropagation();
      _prioToggle(b.dataset.stationid, b);
    });
  });
  el.querySelectorAll(".lev-enhed-foto-btn").forEach(b => {
    if (b.dataset.handlerBound) return;
    b.dataset.handlerBound = "1";
    b.addEventListener("click", ev => {
      ev.stopPropagation();
      let l = [];
      try { l = JSON.parse(b.dataset.srcs || "[]"); } catch (e) { /* enkelt billede */ }
      _levLightbox(l[0] || b.dataset.src, l.length ? l : null);
    });
  });
  el.querySelectorAll(".lev-popup-vogn-img-full").forEach(img => {
    if (img.dataset.handlerBound) return;
    img.dataset.handlerBound = "1";
    img.addEventListener("click", ev => { ev.stopPropagation(); _levLightbox(img.src, _levGalleriSrcs(img)); });
  });
}

// ── ENHEDSFORMULAR: FOTO-UPLOAD ──────────────────────────────────
// Genbruger samme endpoint, resize-funktion og CSS-klasser som leverandørvogne
function _enhedBindFoto() {
  const boks = document.getElementById("ef-foto-boks");
  if (!boks) return;
  _levVognGalleri(boks);
  _levBindFotoUpload(boks, document.getElementById("ef-foto"), document.getElementById("ef-foto-status"),
    () => document.getElementById("ef-vognnummer")?.value.trim() || document.getElementById("ef-navn")?.value.trim() || "",
    "enhed");
}

// ── HJÆLPER ──────────────────────────────────────────────────────
function _esc(s) {
  return (s || "").toString()
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// ════════════════════════════════════════════════════════════════
// EGNE ENHEDER
// ════════════════════════════════════════════════════════════════

async function _enhedLoad() {
  try {
    const resp = await fetch(LEV_SP_WORKER + "/enheder", { credentials: "include" });
    if (resp.status === 401) {
      // Session udløbet — nulstil så næste lag-aktivering trigger login igen
      _enhedLoaded = false;
      console.warn("Egne enheder: session udløbet");
      return;
    }
    if (!resp.ok) { console.warn("Egne enheder fejlede:", resp.status); return; }
    const data = await resp.json();
    _enhedData   = data.enheder || [];
    _enhedLoaded = true;
    _enhedRenderLag();
  } catch (e) {
    console.warn("Egne enheder: load fejlede", e);
  }
}

// ── UAD HJÆLPEFUNKTIONER ─────────────────────────────────────────
/***************************************************
 * UAD paa leverandoerer, depoter og vogne
 *
 * En vogn er ude af drift hvis vognen selv, dens depot eller
 * leverandoeren er markeret. Aarsagen foelger med ned, saa popup'en
 * kan vise HVORFOR og ikke bare farve markoeren roed.
 *
 * Undtagelse: en vogn der aktivt har meldt sig tilgaengelig er i drift
 * uanset arven. At melde sig ledig er en nyere og staerkere handling
 * end en markering sat af nogen andre.
 ***************************************************/
let _levTilgVognNumre = new Set();   // vogne der har meldt sig ledige
let _levTilgKontakt   = new Map();   // vognnummer -> valgt kontaktnummer

// Returnerer null hvis i drift, ellers {uad, niveau, tekst}
function _levUadStatus(lev, adr, vogn) {
  if (vogn && _levHarMeldtLedig(vogn)) return null;

  if (vogn && _erUAD(vogn))  return { uad: vogn.uad, niveau: "vogn",  tekst: "Vognen" };
  if (adr  && _erUAD(adr))   return { uad: adr.uad,  niveau: "depot", tekst: "Depotet" };
  if (lev  && _erUAD(lev))   return { uad: lev.uad,  niveau: "lev",   tekst: "Leverandøren" };
  return null;
}

// Klokkeslæt med dag, når det ikke er i dag: "20.00", "søndag 20.00",
// og over en uge væk "søn. 2/11 20.00". Så kan man se, hvilken dag en
// tilgængelighed slutter, uden at vognmanden skal skrive det i bemærkningen.
function _levTidMedDag(iso) {
  if (!iso) return "?";
  const d = new Date(iso);
  if (isNaN(d)) return "?";
  const kl = d.toLocaleTimeString("da-DK", { hour: "2-digit", minute: "2-digit" });
  const nu = new Date();
  const dage = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate())
    - new Date(nu.getFullYear(), nu.getMonth(), nu.getDate())) / 86400000);
  if (dage === 0) return kl;
  if (Math.abs(dage) <= 6) return `${d.toLocaleDateString("da-DK", { weekday: "long" })} ${kl}`;
  return `${d.toLocaleDateString("da-DK", { weekday: "short" })} ${d.getDate()}/${d.getMonth() + 1} ${kl}`;
}

// Ring-link til et telefonnummer (danske numre får +45 i linket)
function _levTlfLink(tlf) {
  const ren = String(tlf || "").replace(/\s/g, "").replace(/^\+45/, "");
  if (!ren) return "";
  const href = ren.startsWith("+") ? ren : "+45" + ren;
  return `<a href="tel:${_esc(href)}">${_esc(tlf)}</a>`;
}

// Kontaktnummeret en vogn valgte, da den meldte sig tilgængelig
function _levMeldtKontakt(vogn) {
  const nr = String(vogn?.vognnummer || "").trim().toLowerCase();
  return (nr && _levTilgKontakt.get(nr)) || "";
}

// "Meldt med"-linje, kun når redderen valgte et andet nummer end vognens
function _levMeldtKontaktHTML(v) {
  const kontakt = _levMeldtKontakt(v);
  const sidste8 = t => String(t || "").replace(/\D/g, "").slice(-8);
  if (!kontakt || sidste8(kontakt) === sidste8(v?.telefon)) return "";
  return `<div class="lev-popup-vogn-tlf">📞 Meldt med: ${_levTlfLink(kontakt)}</div>`;
}

function _levHarMeldtLedig(vogn) {
  const nr = String(vogn?.vognnummer || "").trim().toLowerCase();
  return !!nr && _levTilgVognNumre.has(nr);
}

// Linje til popup, saa aarsagen er synlig
function _levUadHTML(status) {
  if (!status) return "";
  const u = status.uad || {};
  let naar = "";
  if (u.type === "tidsrum" && u.til) {
    try {
      naar = " til " + new Date(u.til).toLocaleString("da-DK",
        { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    } catch (e) {}
  }
  return `<div class="lev-popup-uad">🔴 <b>${_esc(status.tekst)} er UAD</b>${_esc(naar)}`
    + (u.aarsag ? `<br><span class="lev-popup-uad-aarsag">${_esc(u.aarsag)}</span>` : "")
    + `</div>`;
}

/***************************************************
 * UAD-dialog med niveauvalg
 *
 * Et enkelt valg af hvad der skal saettes ude af drift:
 *   Leverandoer  = hele firmaet, alle depoter og alle biler
 *   Depot        = dette depot og de biler der koerer derfra
 *   Bil          = kun den valgte bil, uafhaengigt af de oevrige
 *
 * Alle tre roller maa bruge den. Den skriver via /leverandoerer/uad,
 * som kun kan aendre Uad-feltet.
 ***************************************************/
function _levBindUadKnapper(rod) {
  (rod || document).querySelectorAll(".lev-uad-btn").forEach(b => {
    if (b.dataset.bundet) return;
    b.dataset.bundet = "1";
    b.addEventListener("click", ev => {
      ev.stopPropagation();
      const lev = (_levData || []).find(l => String(l.id) === b.dataset.uadlev);
      if (!lev) { alert("Leverandøren blev ikke fundet."); return; }
      const adr = (lev.arbejdsAdresser || [])
        .find(a => String(a.id) === b.dataset.uadadr) || null;
      _levUadDialog(lev, adr);
    });
  });
}

function _levUadDialog(lev, adr) {
  // Biler der hoerer til dette depot; ellers alle leverandoerens biler
  const vogne = (lev.vogne || []).filter(v => {
    if (!adr || !adr.id) return true;
    const ids = v.adresseIds || [];
    return !ids.length || ids.includes(adr.id);
  });

  const nu = new Date();
  const p2 = n => String(n).padStart(2, "0");
  const dato = `${nu.getFullYear()}-${p2(nu.getMonth()+1)}-${p2(nu.getDate())}`;
  const tid  = `${p2(nu.getHours())}:${p2(nu.getMinutes())}`;

  const o = document.createElement("div");
  o.className = "lev-uad-overlay";
  o.innerHTML = `
    <div class="lev-uad-boks">
      <div class="lev-uad-hdr">🔴 Ude af drift</div>

      <div class="lev-uad-label">Hvad skal sættes ude af drift?</div>
      <label class="lev-uad-valg">
        <input type="radio" name="ud-niveau" value="lev" checked>
        <span><b>Leverandør</b><br><small>${_esc(lev.navn || "")} — alle depoter og alle biler</small></span>
      </label>
      ${adr && adr.id ? `<label class="lev-uad-valg">
        <input type="radio" name="ud-niveau" value="depot">
        <span><b>Depot</b><br><small>${_esc(adr.label || adr.vej || "")} — og biler herfra</small></span>
      </label>` : ""}
      ${vogne.length ? `<label class="lev-uad-valg">
        <input type="radio" name="ud-niveau" value="vogn">
        <span><b>Bil</b><br><small>Kun den valgte bil</small></span>
      </label>
      <select id="ud-vogn" class="lev-uad-select" style="display:none">
        ${vogne.map(v => `<option value="${_esc(v.id)}">`
          + `${_esc(v.vognnummer || v.reg || "Bil")}`
          + `${v.beskrivelse ? " — " + _esc(v.beskrivelse) : ""}`
          + `${_erUAD(v) ? "  🔴 UAD" : ""}</option>`).join("")}
      </select>` : ""}

      <div id="ud-status" class="lev-uad-nu"></div>

      <div class="lev-uad-label" style="margin-top:12px">Hvor længe?</div>
      <label class="lev-uad-valg">
        <input type="radio" name="ud-type" value="manuel" checked>
        <span>Indtil den sættes i drift igen</span>
      </label>
      <label class="lev-uad-valg">
        <input type="radio" name="ud-type" value="tidsrum">
        <span>Bestemt tidsrum</span>
      </label>
      <div id="ud-felter" style="display:none;gap:6px;margin:6px 0 0">
        <input type="datetime-local" id="ud-fra" value="${dato}T${tid}">
        <input type="datetime-local" id="ud-til" value="${dato}T23:59">
      </div>

      <input type="text" id="ud-aarsag" class="lev-uad-aarsag"
        placeholder="Årsag — fx værksted, ferie, mandskab" maxlength="120">

      <div class="lev-uad-knaprk">
        <button id="ud-drift" class="lev-uad-drift" style="display:none">✅ Sæt i drift</button>
        <button id="ud-gem" class="lev-uad-gem">🔴 Sæt UAD</button>
        <button id="ud-annuller" class="lev-uad-annuller">Annuller</button>
      </div>
    </div>`;
  document.body.appendChild(o);

  const q = s => o.querySelector(s);
  const valgtNiveau = () => o.querySelector("input[name='ud-niveau']:checked").value;

  // Hvad er valgt lige nu, og er det allerede UAD?
  function maal() {
    const n = valgtNiveau();
    if (n === "lev")   return { type: "lev",   id: lev.id, obj: lev,
                                navn: lev.navn || "Leverandøren" };
    if (n === "depot") return { type: "depot", id: adr.id, obj: adr,
                                navn: adr.label || adr.vej || "Depotet" };
    const vid = q("#ud-vogn") ? q("#ud-vogn").value : null;
    const v = vogne.find(x => String(x.id) === String(vid));
    return { type: "vogn", id: vid, obj: v,
             navn: v ? (v.vognnummer || v.reg || "Bilen") : "Bilen" };
  }

  function opdater() {
    const m = maal();
    const erUad = m.obj ? _erUAD(m.obj) : false;
    if (q("#ud-vogn")) q("#ud-vogn").style.display = (valgtNiveau() === "vogn") ? "" : "none";
    q("#ud-drift").style.display = erUad ? "" : "none";
    q("#ud-status").innerHTML = erUad
      ? `<span class="lev-uad-nu-ude">🔴 ${_esc(m.navn)} er ude af drift`
        + (m.obj.uad && m.obj.uad.aarsag ? ` · ${_esc(m.obj.uad.aarsag)}` : "") + `</span>`
      : `<span class="lev-uad-nu-drift">✅ ${_esc(m.navn)} er i drift</span>`;
    if (erUad && m.obj.uad && m.obj.uad.aarsag) q("#ud-aarsag").value = m.obj.uad.aarsag;
  }

  o.querySelectorAll("input[name='ud-niveau']").forEach(r =>
    r.addEventListener("change", opdater));
  if (q("#ud-vogn")) q("#ud-vogn").addEventListener("change", opdater);
  o.querySelectorAll("input[name='ud-type']").forEach(r =>
    r.addEventListener("change", () => {
      const vis = o.querySelector("input[name='ud-type']:checked").value === "tidsrum";
      q("#ud-felter").style.display = vis ? "flex" : "none";
    }));
  opdater();

  const luk = () => o.remove();
  q("#ud-annuller").addEventListener("click", luk);
  o.addEventListener("click", e => { if (e.target === o) luk(); });

  async function gem(uad) {
    const m = maal();
    if (!m.id) { alert("Vælg hvad der skal sættes."); return; }
    const knapper = o.querySelectorAll("button");
    knapper.forEach(k => k.disabled = true);
    q("#ud-gem").textContent = "⏳ Gemmer…";
    try {
      const r = await _levSpFetch("/leverandoerer/uad", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: m.type, id: m.id, uad })
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      if (!data.ok) throw new Error(data.error || "ukendt fejl");
      luk();
      map.closePopup();
      await _levLoad();
    } catch (e) {
      alert("Kunne ikke gemme: " + e.message);
      knapper.forEach(k => k.disabled = false);
      q("#ud-gem").textContent = "🔴 Sæt UAD";
    }
  }

  q("#ud-drift").addEventListener("click", () => gem(null));
  q("#ud-gem").addEventListener("click", () => {
    const type   = o.querySelector("input[name='ud-type']:checked").value;
    const aarsag = q("#ud-aarsag").value.trim() || undefined;
    if (type === "manuel") { gem({ type: "manuel", aarsag }); return; }
    const fra = q("#ud-fra").value, til = q("#ud-til").value;
    if (!fra || !til) { alert("Udfyld både fra og til."); return; }
    if (new Date(til) <= new Date(fra)) { alert("Til skal være efter fra."); return; }
    gem({ type: "tidsrum", fra, til, aarsag });
  });
}


function _erUAD(e) {
  if (!e?.uad) return false;
  if (e.uad.type === "manuel") return true;
  if (e.uad.type === "tidsrum") {
    const nu = Date.now();
    return new Date(e.uad.fra).getTime() <= nu && nu <= new Date(e.uad.til).getTime();
  }
  return false;
}

function _uadBadge(e) {
  if (!e?.uad) return "";
  const aarsag = e.uad.aarsag ? ` — ${e.uad.aarsag}` : "";
  if (e.uad.type === "manuel")
    return `<span style="background:#e74c3c;color:#fff;border-radius:8px;padding:1px 6px;font-size:10px;margin-left:4px">UAD${aarsag}</span>`;
  if (e.uad.type === "tidsrum") {
    const til = new Date(e.uad.til);
    const hh  = String(til.getHours()).padStart(2,"0");
    const mm  = String(til.getMinutes()).padStart(2,"0");
    const dd  = til.toLocaleDateString("da-DK", {day:"numeric",month:"short"});
    return `<span style="background:#e67e22;color:#fff;border-radius:8px;padding:1px 6px;font-size:10px;margin-left:4px">UAD til ${dd} ${hh}:${mm}${aarsag}</span>`;
  }
  return "";
}

// ── UAD DIALOG ───────────────────────────────────────────────────
async function _enhedUADDialog(enhedId) {
  const enhed = (_enhedData || []).find(e => e.id === enhedId);
  if (!enhed) return;

  // Allerede UAD → tilbyd at sætte klar
  if (_erUAD(enhed)) {
    if (!confirm(`Sæt "${enhed.navn}" klar igen?`)) return;
    const opdateret = { ...enhed, uad: null };
    try {
      await _levSpFetch("/enheder", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(opdateret) });
      await _enhedLoad();
    } catch(err) { alert("Fejl: " + err.message); }
    return;
  }

  // Byg overlay-dialog
  const nu = new Date();
  const lokalDato = `${nu.getFullYear()}-${String(nu.getMonth()+1).padStart(2,"0")}-${String(nu.getDate()).padStart(2,"0")}`;
  const lokalTid  = `${String(nu.getHours()).padStart(2,"0")}:${String(nu.getMinutes()).padStart(2,"0")}`;

  const overlay = document.createElement("div");
  overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;display:flex;align-items:center;justify-content:center";
  overlay.innerHTML = `
    <div style="background:#fff;border-radius:12px;padding:24px;width:320px;box-shadow:0 8px 32px rgba(0,0,0,.2)">
      <div style="font-weight:700;font-size:15px;margin-bottom:4px">🔴 Sæt UAD</div>
      <div style="font-size:12px;color:#666;margin-bottom:16px">${_esc(enhed.navn)}</div>
      <div style="display:flex;flex-direction:column;gap:10px">
        <label style="display:flex;flex-direction:row;align-items:center;gap:8px;cursor:pointer;font-size:13px">
          <input type="radio" name="uad-type" value="manuel" checked> Manuel — forbliver UAD indtil du sætter klar
        </label>
        <label style="display:flex;flex-direction:row;align-items:center;gap:8px;cursor:pointer;font-size:13px">
          <input type="radio" name="uad-type" value="tidsrum"> Tidsrum
        </label>
        <div id="uad-tidsrum-felter" style="display:none;padding-left:24px;flex-direction:column;gap:6px">
          <label style="font-size:12px;font-weight:600;color:#5a6a7a">Fra
            <input type="datetime-local" id="uad-fra" value="${lokalDato}T${lokalTid}"
              style="width:100%;padding:6px;border:1px solid #cdd5df;border-radius:6px;font-size:12px;margin-top:2px">
          </label>
          <label style="font-size:12px;font-weight:600;color:#5a6a7a">Til
            <input type="datetime-local" id="uad-til"
              style="width:100%;padding:6px;border:1px solid #cdd5df;border-radius:6px;font-size:12px;margin-top:2px">
          </label>
        </div>
        <label style="font-size:12px;font-weight:600;color:#5a6a7a;margin-top:14px;display:block">Årsag (valgfri)
          <input type="text" id="uad-aarsag" placeholder="fx: service, havari, ferie..."
            style="width:100%;padding:7px;border:1px solid #cdd5df;border-radius:6px;font-size:12px;margin-top:4px;box-sizing:border-box">
        </label>
      </div>
      <div style="display:flex;gap:8px;margin-top:20px">
        <button id="uad-gem" style="flex:1;padding:10px;background:#e74c3c;color:#fff;border:none;border-radius:8px;font-size:13px;font-weight:700;cursor:pointer">🔴 Sæt UAD</button>
        <button id="uad-annuller" style="flex:1;padding:10px;background:#f5f7fa;border:1px solid #cdd5df;border-radius:8px;font-size:13px;cursor:pointer">Annuller</button>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  overlay.querySelectorAll("input[name='uad-type']").forEach(r => {
    r.addEventListener("change", () => {
      const vis = overlay.querySelector("input[name='uad-type']:checked").value === "tidsrum";
      overlay.querySelector("#uad-tidsrum-felter").style.display = vis ? "flex" : "none";
    });
  });

  overlay.querySelector("#uad-annuller").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", e => { if (e.target === overlay) overlay.remove(); });

  overlay.querySelector("#uad-gem").addEventListener("click", async () => {
    const type    = overlay.querySelector("input[name='uad-type']:checked").value;
    const aarsag  = overlay.querySelector("#uad-aarsag").value.trim() || undefined;
    let uad;
    if (type === "manuel") {
      uad = { type: "manuel", aarsag };
    } else {
      const fra = overlay.querySelector("#uad-fra").value;
      const til = overlay.querySelector("#uad-til").value;
      if (!fra || !til) { alert("Udfyld både fra og til."); return; }
      if (new Date(til) <= new Date(fra)) { alert("Til-tidspunkt skal være efter fra-tidspunkt."); return; }
      uad = { type: "tidsrum", fra, til, aarsag };
    }
    try {
      const opdateret = { ...enhed, uad };
      await _levSpFetch("/enheder", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(opdateret) });
      overlay.remove();
      await _enhedLoad();
    } catch(err) { alert("Fejl: " + err.message); }
  });
}

/***************************************************
 * Genbrugelig UAD-dialog
 *
 * Returnerer et Promise: UAD-objektet, null hvis der saettes i drift,
 * eller undefined hvis der annulleres. Den gemmer ikke selv - kalderen
 * bestemmer hvor vaerdien skal hen, saa den kan bruges paa baade
 * leverandoerer, depoter og vogne.
 ***************************************************/
function _uadVaelg(titel, nuvaerende) {
  return new Promise(resolve => {
    const nu = new Date();
    const p2 = n => String(n).padStart(2, "0");
    const dato = `${nu.getFullYear()}-${p2(nu.getMonth()+1)}-${p2(nu.getDate())}`;
    const tid  = `${p2(nu.getHours())}:${p2(nu.getMinutes())}`;
    const erUad = !!nuvaerende;

    const o = document.createElement("div");
    o.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:100001;"
      + "display:flex;align-items:center;justify-content:center";
    o.innerHTML = `
      <div style="background:#fff;border-radius:10px;padding:20px;width:340px;
                  max-width:calc(100vw - 32px);font-family:Arial,sans-serif">
        <div style="font-weight:700;font-size:15px;margin-bottom:12px">🔴 ${_esc(titel)}</div>
        ${erUad ? `<button id="uv-drift" style="width:100%;padding:10px;margin-bottom:12px;
          background:#27ae60;color:#fff;border:none;border-radius:8px;font-weight:700;
          cursor:pointer">✅ Sæt i drift igen</button>` : ""}
        <label class="lev-kat-check-label" style="font-size:13px">
          <input type="radio" name="uv-type" value="manuel" checked> Manuel — indtil du sætter klar
        </label>
        <label class="lev-kat-check-label" style="font-size:13px;margin-top:4px">
          <input type="radio" name="uv-type" value="tidsrum"> Tidsrum
        </label>
        <div id="uv-felter" style="display:none;gap:6px;margin-top:8px">
          <input type="datetime-local" id="uv-fra" value="${dato}T${tid}"
            style="flex:1;padding:7px;border:1px solid #cdd5df;border-radius:6px;font-size:12px">
          <input type="datetime-local" id="uv-til" value="${dato}T23:59"
            style="flex:1;padding:7px;border:1px solid #cdd5df;border-radius:6px;font-size:12px">
        </div>
        <input type="text" id="uv-aarsag" placeholder="Årsag (valgfri)"
          value="${_esc(nuvaerende && nuvaerende.aarsag || "")}"
          style="width:100%;padding:8px;margin-top:10px;border:1px solid #cdd5df;
                 border-radius:6px;font-size:13px">
        <div style="display:flex;gap:8px;margin-top:16px">
          <button id="uv-gem" style="flex:1;padding:10px;background:#e74c3c;color:#fff;
            border:none;border-radius:8px;font-weight:700;cursor:pointer">Sæt UAD</button>
          <button id="uv-annuller" style="flex:1;padding:10px;background:#f5f7fa;
            border:1px solid #cdd5df;border-radius:8px;cursor:pointer">Annuller</button>
        </div>
      </div>`;
    document.body.appendChild(o);

    let svaret = false;
    const luk = v => { if (svaret) return; svaret = true; o.remove(); resolve(v); };

    o.querySelectorAll("input[name='uv-type']").forEach(r =>
      r.addEventListener("change", () => {
        const vis = o.querySelector("input[name='uv-type']:checked").value === "tidsrum";
        o.querySelector("#uv-felter").style.display = vis ? "flex" : "none";
      }));

    const drift = o.querySelector("#uv-drift");
    if (drift) drift.addEventListener("click", () => luk(null));
    o.querySelector("#uv-annuller").addEventListener("click", () => luk(undefined));
    o.addEventListener("click", e => { if (e.target === o) luk(undefined); });

    o.querySelector("#uv-gem").addEventListener("click", () => {
      const type   = o.querySelector("input[name='uv-type']:checked").value;
      const aarsag = o.querySelector("#uv-aarsag").value.trim() || undefined;
      if (type === "manuel") { luk({ type: "manuel", aarsag }); return; }
      const fra = o.querySelector("#uv-fra").value;
      const til = o.querySelector("#uv-til").value;
      if (!fra || !til) { alert("Udfyld både fra og til."); return; }
      if (new Date(til) <= new Date(fra)) { alert("Til skal være efter fra."); return; }
      luk({ type: "tidsrum", fra, til, aarsag });
    });
  });
}


// ── HJÆLPEFUNKTION: Individuel enhed-markør (uden station) ───────
function _renderEnhedMarker(enhed, kat, maaFlytte) {
  if (enhed.lat == null || enhed.lon == null) return;
  const uad = _erUAD(enhed);
  const naermest = _naermesteIds.has(enhed.id);
  const bgFarve = uad ? "#e74c3c" : (naermest ? "#f1c40f" : "#2471a3");
  const markerPos = (typeof currentMarker !== "undefined" && currentMarker?.getLatLng)
    ? currentMarker.getLatLng() : null;
  const afstand = markerPos ? map.distance(markerPos, L.latLng(enhed.lat, enhed.lon)) / 1000 : null;
  const afstandTekst = afstand != null
    ? `<div style="font-size:11px;color:#888;margin-bottom:4px">📍 ${afstand.toFixed(1)} km fra søgt adresse</div>` : "";

  // Nærmeste får gul baggrund og en kraftigere kant, så den kan ses
  // også blandt mange markører i samme område.
  const icon = L.divIcon({
    className: "",
    html: `<div class="lev-marker-icon" style="background:${bgFarve};font-size:14px;width:28px;height:28px;line-height:28px${naermest && !uad ? ";box-shadow:0 0 0 3px #b7950b, 0 2px 6px rgba(0,0,0,0.4)" : ""}">${kat.ikon}</div>`,
    iconSize: [28,28], iconAnchor: [14,14], popupAnchor: [0,-16]
  });

  const kats = enhed.kategorier?.length ? enhed.kategorier : (enhed.kategori ? [enhed.kategori] : []);
  const kanFlyttes = kats.some(k => EGNE_KATEGORIER.find(kat => kat.id === k)?.kraeverStation === true);
  const flytBtn = maaFlytte && kanFlyttes
    ? `<button class="lev-enhed-flyt-btn" data-enhedid="${_esc(enhed.id)}"
         style="font-size:11px;padding:3px 8px;background:#e8f4fd;border:1px solid #2980b9;
                border-radius:4px;cursor:pointer;color:#2980b9;margin-top:6px">🔄 Flyt vogn</button>` : "";
  const uadBtn = maaFlytte
    ? `<button class="lev-enhed-uad-btn" data-enhedid="${_esc(enhed.id)}"
         style="font-size:11px;padding:3px 8px;
                background:${uad?"#27ae60":"#f5f5f5"};
                color:${uad?"#fff":"#333"};
                border:1px solid ${uad?"#27ae60":"#ccc"};
                border-radius:4px;cursor:pointer;font-weight:600;margin-top:6px">
         ${uad?"✅ Sæt i drift":"🔴 Sæt UAD"}</button>` : "";

  const stEnhed = enhed.stationId ? (_enhedData || []).find(s => s.id === enhed.stationId) : null;

  // zIndexOffset hører til markøren, ikke ikonet (stod før på ikonet og
  // virkede ikke). Nærmeste ligger øverst — også over stationer (500).
  const marker = L.marker([enhed.lat, enhed.lon], { icon, zIndexOffset: naermest ? 1000 : 0 });
  marker.bindPopup(`<div class="lev-popup">
    <div class="lev-popup-top" style="border-left:4px solid ${bgFarve}">
      <b>${_esc(enhed.navn)}</b>${uad ? _uadBadge(enhed) : ""}
      <span class="lev-popup-sub">${kat.ikon} ${kat.navn}</span>
    </div>
    ${naermest && !uad ? `<div class="lev-popup-row" style="color:#b7950b;font-weight:700">⭐ Nærmeste ${_esc(kat.navn)}</div>` : ""}
    ${afstandTekst}
    ${_adresseHTML(enhed.adresse)}
    ${enhed.vognnummer ? `<div class="lev-popup-row">🚗 ${_esc(enhed.vognnummer)}</div>` : ""}
    ${_kontaktHTML("📞", "Bil", enhed.kontakt)}
    ${_kontaktHTML("📟", "Vagt/Tilkald", enhed.kontaktTilkald)}
    ${_bemaerkHTML(enhed.bemærkning)}
    ${_linksHTML(enhed)}
    ${_dyrFuldHTML(enhed)}
    ${_fotoHTML(enhed)}
    ${_stationBlokHTML(stEnhed, kat.id)}
    ${_prioKnapHTML(enhed)}
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">${_spxKnapHTML(enhed)}${flytBtn}${uadBtn}</div>
  </div>`, { maxWidth: 300, className: "lev-leaflet-popup" });

  marker.on("popupopen", function() {
    _bindEnhedPopup(this.getPopup().getElement());
  });

  if (_enhedKatLag[kat.id]) _enhedKatLag[kat.id].addLayer(marker);
}

// Materiel på stationen: de kategorier stationen selv er markeret i.
// kunKats begrænser listen til bestemte kategori-id'er — kategorilagenes
// popups sender de tændte lag, så man ikke får ko-grejet at se i mors-laget.
// Udelades den, vises alle stationens kategorier.
// Kategoribemærkningen står her frem for nede i kategorigruppen, fordi den
// beskriver grejet og ikke en vagt.
function _materielHTML(st, kunKats) {
  const stKats = st?.kategorier?.length ? st.kategorier : (st?.kategori ? [st.kategori] : []);
  const kats = EGNE_KATEGORIER.filter(k => stKats.includes(k.id)
    && (!Array.isArray(kunKats) || kunKats.includes(k.id)));
  if (!kats.length) return "";
  return `<div class="lev-popup-row" style="color:#5a6a7a">🧰 Materiel på stationen</div>`
    + kats.map(k => {
        const bem = String(st.katBemærkning?.[k.id] || "").trim();
        return `<div style="font-size:12px;padding:1px 6px 1px 20px">${k.ikon} ${_esc(k.navn)}`
          + `${bem ? ` — <em>${_esc(bem).replace(/\r?\n/g, "<br>")}</em>` : ""}</div>`;
      }).join("");
}

// Flyt- og UAD-knapper til en enhedsrække i en stationspopup.
function _enhedPopupKnapper(e, maaFlytte) {
  if (!maaFlytte) return "";
  const uad = _erUAD(e);
  const eKats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
  const eKanFlyttes = eKats.some(k => EGNE_KATEGORIER.find(kat => kat.id === k)?.kraeverStation === true);
  const flytBtn = eKanFlyttes
    ? `<button class="lev-enhed-flyt-btn" data-enhedid="${_esc(e.id)}"
         style="font-size:11px;padding:2px 6px;background:#e8f4fd;border:1px solid #2980b9;
                border-radius:4px;cursor:pointer;color:#2980b9">🔄 Flyt</button>` : "";
  const uadBtn = `<button class="lev-enhed-uad-btn" data-enhedid="${_esc(e.id)}"
         style="font-size:11px;padding:2px 6px;
                background:${uad?"#27ae60":"#f5f5f5"};
                color:${uad?"#fff":"#333"};
                border:1px solid ${uad?"#27ae60":"#ccc"};
                border-radius:4px;cursor:pointer;font-weight:600">
         ${uad?"✅ Sæt i drift":"🔴 Sæt UAD"}</button>`;
  return flytBtn + uadBtn;
}

// ── HOVED RENDER-FUNKTION ────────────────────────────────────────
// Nærmeste redder pr. kategori, markeret gult når en adresse er valgt.
// Kun kategorier uden station (skytter, dyreredning, drift fra hjem) —
// biler under en station har allerede stationsvisningen.
let _naermesteIds = new Set();

function _beregnNaermeste(alleEnheder, markerPos) {
  const ud = new Set();
  if (!markerPos) return ud;

  EGNE_KATEGORIER.forEach(kat => {
    if (kat.kraeverStation === true) return;
    if (!_enhedKatLag[kat.id] || !map.hasLayer(_enhedKatLag[kat.id])) return;

    let bedst = null, bedstAfstand = Infinity;
    alleEnheder.forEach(e => {
      if (e.type === "station" || e.lat == null || e.lon == null) return;
      // UAD springes over — en enhed der ikke kan køre er ikke nærmeste ressource
      if (_erUAD(e)) return;
      const kats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
      if (!kats.includes(kat.id)) return;
      const afstand = map.distance(markerPos, L.latLng(e.lat, e.lon));
      if (afstand < bedstAfstand) { bedstAfstand = afstand; bedst = e; }
    });
    if (bedst) ud.add(bedst.id);
  });
  return ud;
}

function _enhedRenderLag() {
  EGNE_KATEGORIER.forEach(k => _enhedKatLag[k.id]?.clearLayers());
  if (typeof uadLayer !== "undefined") uadLayer.clearLayers();

  const alleEnheder = _enhedData || [];
  const markerPos = (typeof currentMarker !== "undefined" && currentMarker?.getLatLng)
    ? currentMarker.getLatLng() : null;
  // Admin og drift maa alt. Disponenter (rolle "read") maa flytte og
  // UAD-saette de vogne der hoerer til en station — TMA, tavletrailere,
  // morsvogne og saa videre. Reglen haenger paa kategoriens kraeverStation
  // og ikke paa en liste af navne, saa en ny kategori som fx organbiler
  // kommer med af sig selv, naar flaget saettes i SharePoint.
  const erDrift = _levAktivRolle === "admin" || _levAktivRolle === "drift";
  const erDisp  = _levAktivRolle === "read";
  const maaDisponereKat = kat => erDrift || (erDisp && kat?.kraeverStation === true);
  // Enheder kan ligge i flere kategorier: én stationsbunden er nok
  const maaDisponereEnhed = e => {
    if (erDrift) return true;
    if (!erDisp) return false;
    const kats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
    return kats.some(id => EGNE_KATEGORIER.find(k => k.id === id)?.kraeverStation === true);
  };
  _naermesteIds = _beregnNaermeste(alleEnheder, markerPos);

  // ── STATIONER LAG ─────────────────────────────────────────────
  if (typeof stationerLayer !== "undefined") {
    stationerLayer.clearLayers();
    alleEnheder.filter(e => e.type === "station" && e.lat != null && e.lon != null).forEach(st => {
      const afstand = markerPos ? map.distance(markerPos, L.latLng(st.lat, st.lon)) / 1000 : null;
      const afstandTekst = afstand != null
        ? `<div style="font-size:11px;color:#888;margin-bottom:4px">📍 ${afstand.toFixed(1)} km fra søgt adresse</div>` : "";

      // Tilknyttede enheder pr kategori
      const stEgneKats = st.kategorier?.length ? st.kategorier : (st.kategori ? [st.kategori] : []);
      const katGrupper = EGNE_KATEGORIER.map(kat => {
        const enheder = alleEnheder.filter(e => {
          if (e.type === "station" || e.stationId !== st.id) return false;
          const kats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
          return kats.includes(kat.id);
        });
        if (!enheder.length) return "";
        return `<div style="margin-top:6px">
          <div style="font-size:11px;font-weight:700;color:#5a6a7a">${kat.ikon} ${kat.navn}</div>
          ${stEgneKats.includes(kat.id) ? "" : _katBemaerkHTML(st, kat.id)}
          ${enheder.map(x => _enhedRaekkeHTML(
            x,
            _erUAD(x) ? "" : `<span style="color:#27ae60;font-size:11px">✓ Klar</span>`
          )).join("")}
        </div>`;
      }).join("");

      const icon = L.divIcon({
        className: "",
        html: `<div class="lev-marker-icon" style="background:#27ae60;font-size:14px;width:28px;height:28px;line-height:28px">🏠</div>`,
        iconSize: [28,28], iconAnchor: [14,14], popupAnchor: [0,-16]
      });

      const marker = L.marker([st.lat, st.lon], { icon });
      marker.bindPopup(`<div class="lev-popup">
        <div class="lev-popup-top" style="border-left:4px solid #27ae60">
          <b>${_esc(st.navn)}</b><span class="lev-popup-sub">🏠 Station</span>
        </div>
        ${afstandTekst}
        ${st.adresse ? `<div class="lev-popup-row">📍 ${_esc(st.adresse)}</div>` : ""}
        ${_kontaktHTML("📞", "Omstilling", st.kontakt)}
        ${_kontaktHTML("📟", "Vagt/Tilkald", st.kontaktTilkald)}
        ${_bemaerkHTML(st.bemærkning)}
        ${_dyrMaerkatHTML(st)}
        ${_prioKnapHTML(st)}
        ${_materielHTML(st)}
        ${katGrupper ? `<hr class="lev-hr"><div class="lev-popup-section-hdr">Tilknyttede enheder</div>${katGrupper}` : ""}
        ${_linksHTML(st)}
      </div>`, { maxWidth: 320, className: "lev-leaflet-popup" });
      marker.on("popupopen", function() {
        _bindEnhedPopup(this.getPopup().getElement());
      });
      stationerLayer.addLayer(marker);
    });
  }

  // ── DØDE DYR — stationer med fryser/kadaverboks ──────
  // Stationer hører ikke til kategorien, men skal vises i laget ved siden af
  // de eksterne modtagesteder. De får deres egen markør med fuld tekst;
  // den almindelige stationspopup viser kun mærkaterne.
  const dyrKat = EGNE_KATEGORIER.find(k => k.id === DOEDE_DYR_KAT);
  if (dyrKat && _enhedKatLag[DOEDE_DYR_KAT]) {
    alleEnheder.forEach(st => {
      if (st.type !== "station") return;
      if (!st.dyrFryser && !st.dyrKadaver && !st.dyrEkstern) return;
      if (st.lat == null || st.lon == null) return;

      const icon = L.divIcon({
        className: "",
        html: `<div class="lev-marker-icon" style="background:#6c3483;font-size:14px;width:28px;height:28px;line-height:28px">${dyrKat.ikon}</div>`,
        iconSize: [28,28], iconAnchor: [14,14], popupAnchor: [0,-16]
      });

      const marker = L.marker([st.lat, st.lon], { icon });
      marker.bindPopup(`<div class="lev-popup">
        <div class="lev-popup-top" style="border-left:4px solid #6c3483">
          <b>${_esc(st.navn)}</b>
          <span class="lev-popup-sub">${dyrKat.ikon} ${_esc(dyrKat.navn)}</span>
        </div>
        ${st.adresse ? `<div class="lev-popup-row">📍 ${_esc(st.adresse)}</div>` : ""}
        ${_dyrFuldHTML(st)}
        ${_katBemaerkHTML(st, DOEDE_DYR_KAT)}
        ${_kontaktHTML("📟", "Vagt/Tilkald", st.kontaktTilkald)}
        ${_prioKnapHTML(st)}
        ${_linksHTML(st)}
      </div>`, { maxWidth: 300, className: "lev-leaflet-popup" });

      marker.on("popupopen", function() {
        _bindEnhedPopup(this.getPopup().getElement());
      });

      _enhedKatLag[DOEDE_DYR_KAT].addLayer(marker);
    });
  }

  // ── ENHEDER — grupperet per station per kategori-lag ──────────
  EGNE_KATEGORIER.forEach(kat => {
    if (!_enhedKatLag[kat.id]) return;

    const maaFlytte = maaDisponereKat(kat);

    const enhederIKat = alleEnheder.filter(e => {
      if (e.type === "station") return false;
      const kats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
      return kats.includes(kat.id);
    });

    // En enhed med egne koordinater tegnes der hvor den faktisk står, også når
    // den hører til en station. Feltet hedder "Adresse (hvis afviger fra
    // station)", men indtil nu blev enheden alligevel samlet på stationens
    // punkt. Stationen står fortsat i enhedens popup.
    const egenPlacering = e => e.lat != null && e.lon != null;
    const medStation  = enhederIKat.filter(e => e.stationId && !egenPlacering(e));
    const udenStation = enhederIKat.filter(e => !e.stationId || egenPlacering(e));

    // Grupper på stationId
    const stationGrupper = new Map();
    medStation.forEach(e => {
      if (!stationGrupper.has(e.stationId)) stationGrupper.set(e.stationId, []);
      stationGrupper.get(e.stationId).push(e);
    });

    // Stationer der selv er markeret med kategorien — materiel eller kompetencer
    // der står på stationen uden folk koblet på. Har stationen både eget
    // materiel og enheder, er den allerede i kortet ovenfor og får ikke en ekstra.
    alleEnheder.forEach(st => {
      if (st.type !== "station") return;
      const stKats = st.kategorier?.length ? st.kategorier : (st.kategori ? [st.kategori] : []);
      if (!stKats.includes(kat.id)) return;
      // Døde dyr-blokken ovenfor tegner allerede stationer med fryser,
      // kadaverboks eller ekstern modtager. Uden dette ville de få to
      // markører oven i hinanden i samme lag.
      if (kat.id === DOEDE_DYR_KAT && (st.dyrFryser || st.dyrKadaver || st.dyrEkstern)) return;
      if (!stationGrupper.has(st.id)) stationGrupper.set(st.id, []);
    });

    // Én markør per station
    stationGrupper.forEach((enheder, stId) => {
      const st = alleEnheder.find(s => s.id === stId);
      if (!st || st.lat == null || st.lon == null) {
        enheder.forEach(e => _renderEnhedMarker(e, kat, maaFlytte));
        return;
      }

      // Stationens eget materiel i denne kategori, uafhængigt af enhederne
      const stKats = st.kategorier?.length ? st.kategorier : (st.kategori ? [st.kategori] : []);
      // Farven bygger på ALLE stationens enheder i kategorien — også dem med
      // egen adresse, som har deres egen markør. Det er de samme enheder, som
      // stationens popup viser, og stationsmarkøren ligger øverst (zIndexOffset).
      const tilknyttede = alleEnheder.filter(e => {
        if (e.type === "station" || e.stationId !== st.id) return false;
        const eKats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
        return eKats.includes(kat.id);
      });
      const harMateriel = stKats.includes(kat.id);
      const kunMateriel = !tilknyttede.length;

      const harUAD  = tilknyttede.some(e => _erUAD(e));
      // Bemærk length-tjekket: every() på en tom liste er sand, og uden det
      // ville en station med materiel og ingen enheder blive tegnet som UAD.
      const alleUAD = tilknyttede.length > 0 && tilknyttede.every(e => _erUAD(e));
      const blandtUAD = harUAD && !alleUAD; // Nogle UAD, nogle i drift
      // Grå når der kun er materiel, så den ikke forveksles med en køreklar enhed
      const bgFarve = kunMateriel ? "#7f8c8d"
        : alleUAD ? "#e74c3c" : harUAD ? "#e67e22" : "#2471a3"; // Bruges i popup border

      // Baggrund: grå = materiel på stationen, blå = enhed i drift, rød = UAD.
      // Både materiel og enheder: halvt grå / halvt enhedsfarve (tre felter
      // hvis enhederne er blandet i drift/UAD).
      const enhedFarve = alleUAD ? "#e74c3c" : "#2471a3";
      const bgStyle = kunMateriel ? "background:#7f8c8d"
        : (harMateriel && blandtUAD) ? "background:linear-gradient(135deg, #7f8c8d 34%, #2471a3 34% 67%, #e74c3c 67%)"
        : harMateriel ? `background:linear-gradient(135deg, #7f8c8d 50%, ${enhedFarve} 50%)`
        : blandtUAD   ? "background:linear-gradient(135deg, #2471a3 50%, #e74c3c 50%)"
        : `background:${enhedFarve}`;

      const afstand = markerPos ? map.distance(markerPos, L.latLng(st.lat, st.lon)) / 1000 : null;
      const afstandTekst = afstand != null
        ? `<div style="font-size:11px;color:#888;margin-bottom:4px">📍 ${afstand.toFixed(1)} km fra søgt adresse</div>` : "";

      const icon = L.divIcon({
        className: "",
        html: `<div class="lev-marker-icon" style="${bgStyle};font-size:14px;width:28px;height:28px;line-height:28px">${kat.ikon}</div>`,
        iconSize: [28,28], iconAnchor: [14,14], popupAnchor: [0,-16]
      });

      // Stationen står som markør i hvert tændt kategorilag, og markørerne
      // ligger oven på hinanden. Derfor viser popup'en enhederne i ALLE
      // tændte lag grupperet pr. kategori, så det er ligegyldigt hvilken af
      // dem man rammer. Markørens egen kategori er altid med, også hvis
      // laget netop er blevet slukket.
      const visKats = EGNE_KATEGORIER.filter(k =>
        k.id === kat.id || (_enhedKatLag[k.id] && map.hasLayer(_enhedKatLag[k.id])));

      const grupper = visKats.map(k => {
        const kEnheder = alleEnheder.filter(e => {
          if (e.type === "station" || e.stationId !== st.id) return false;
          const eKats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
          return eKats.includes(k.id);
        });
        // Bemærkningen står allerede i materiel-blokken for de kategorier
        // stationen selv er markeret i — vis den ikke to gange.
        const bem = stKats.includes(k.id) ? "" : _katBemaerkHTML(st, k.id);
        if (!kEnheder.length && !bem && k.id !== kat.id) return "";
        return `<div style="margin-top:6px">
          <div class="lev-popup-section-hdr">${k.ikon} ${_esc(k.navn)}</div>
          ${bem}
          ${kEnheder.length
            ? kEnheder.map(e => _enhedRaekkeHTML(e, _enhedPopupKnapper(e, maaFlytte), true)).join("")
            : `<div style="font-size:12px;color:#8a97a5;padding:2px 6px">Ingen enheder tilknyttet</div>`}
        </div>`;
      }).join("");

      // Stationen lægges over enheder med egen adresse samme sted (fx en
      // redder der bor ved stationen). Ellers rammer klikket redderens
      // markør, og stationen + materiel står nederst. Stationens popup
      // viser alle stationens enheder, også dem med egen adresse.
      // "Nærmeste" (1000) ligger stadig øverst.
      const marker = L.marker([st.lat, st.lon], { icon, zIndexOffset: 500 });
      marker.bindPopup(`<div class="lev-popup">
        <div class="lev-popup-top" style="border-left:4px solid ${bgFarve}">
          <b>${_esc(st.navn)}</b>${st.adresse ? `<span class="lev-popup-sub">📍 ${_esc(st.adresse)}</span>` : ""}
        </div>
        ${afstandTekst}
        ${_kontaktHTML("📞", "Omstilling", st.kontakt)}
        ${_kontaktHTML("📟", "Vagt/Tilkald", st.kontaktTilkald)}
        ${_bemaerkHTML(st.bemærkning)}
        ${_dyrMaerkatHTML(st)}
        ${_prioKnapHTML(st)}
        ${_materielHTML(st, visKats.map(k => k.id))}
        <hr class="lev-hr">${grupper}
        ${_linksHTML(st)}
      </div>`, { maxWidth: 340, className: "lev-leaflet-popup" });

      marker.on("popupopen", function() {
        _bindEnhedPopup(this.getPopup().getElement());
      });

      _enhedKatLag[kat.id].addLayer(marker);
    });

    // Individuelle markører (ingen station)
    udenStation.forEach(e => _renderEnhedMarker(e, kat, maaFlytte));

    // Leverandørvogne med denne kategori
    _levVognKatMarkers(kat, markerPos);
  });

  // ── UAD-LAG — alle UAD enheder samlet ────────────────────────
  if (typeof uadLayer !== "undefined") {
    alleEnheder.filter(e => e.type !== "station" && _erUAD(e) && e.lat != null && e.lon != null).forEach(e => {
      const kats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
      const foersteKat = EGNE_KATEGORIER.find(k => kats.includes(k.id));
      const ikon = foersteKat?.ikon || "📍";

      const icon = L.divIcon({
        className: "",
        html: `<div class="lev-marker-icon" style="background:#e74c3c;font-size:14px;width:28px;height:28px;line-height:28px">${ikon}</div>`,
        iconSize: [28,28], iconAnchor: [14,14], popupAnchor: [0,-16]
      });

      const stEnhedUad = e.stationId ? alleEnheder.find(s => s.id === e.stationId) : null;
      const uadBtn = maaDisponereEnhed(e)
        ? `<button class="lev-enhed-uad-btn" data-enhedid="${_esc(e.id)}"
             style="font-size:11px;padding:3px 8px;background:#27ae60;color:#fff;
                    border:none;border-radius:4px;cursor:pointer;font-weight:600;margin-top:6px">✅ Sæt i drift</button>` : "";

      const marker = L.marker([e.lat, e.lon], { icon });
      marker.bindPopup(`<div class="lev-popup">
        <div class="lev-popup-top" style="border-left:4px solid #e74c3c">
          <b>${_esc(e.navn)}</b>${_uadBadge(e)}
          <span class="lev-popup-sub">${ikon} ${foersteKat?.navn || ""}</span>
        </div>
        ${_adresseHTML(e.adresse)}
        ${e.vognnummer ? `<div class="lev-popup-row">🚗 ${_esc(e.vognnummer)}</div>` : ""}
        ${_kontaktHTML("📞", "Bil", e.kontakt)}
        ${_kontaktHTML("📟", "Vagt/Tilkald", e.kontaktTilkald)}
        ${_bemaerkHTML(e.bemærkning)}
        ${_linksHTML(e)}
        ${_spxKnapHTML(e) ? `<div style="margin-top:6px">${_spxKnapHTML(e)}</div>` : ""}
        ${_fotoHTML(e)}
        ${_stationBlokHTML(stEnhedUad, foersteKat?.id)}
        <div style="margin-top:6px">${uadBtn}</div>
      </div>`, { maxWidth: 300, className: "lev-leaflet-popup" });

      marker.on("popupopen", function() {
        _bindEnhedPopup(this.getPopup().getElement());
      });

      uadLayer.addLayer(marker);
    });
  }
}

// Leverandørvogne på et kategorilag (fx TMA). Én markør pr. depot med de
// vogne, der har kategorien. Popuppen er leverandørens egen — med UAD,
// "Meldt tilgængelig", telefon, Flyt vogn og "Vigtig info" — men viser
// kun vognene i kategorien. Markøren har leverandørens farve som kant,
// så den kan skelnes fra egne enheder.
function _levVognKatMarkers(kat, markerPos) {
  const lag = _enhedKatLag[kat.id];
  if (!lag || !Array.isArray(_levData)) return;

  _levData.forEach(lev => {
    if (lev.aktiv === false) return;
    const vogneIKat = (lev.vogne || []).filter(v => (v.kategorier || []).includes(kat.id));
    const depoterIKat = (lev.arbejdsAdresser || []).filter(a => (a.egneKategorier || []).includes(kat.id));
    if (!vogneIKat.length && !depoterIKat.length) return;

    (lev.arbejdsAdresser || []).forEach(adr => {
      if (adr.lat == null || adr.lon == null) return;
      // Samme regel som leverandørens popup: uden depot står vognen ved alle
      const vogneHer = vogneIKat.filter(v => !v.adresseIds?.length || v.adresseIds.includes(adr.id));
      // Depot med kategorien (uden bestemt vogn): hele depotet vises
      const helDepot = !vogneHer.length && (adr.egneKategorier || []).includes(kat.id);
      if (!vogneHer.length && !helDepot) return;

      const uad      = helDepot ? [!!_levUadStatus(lev, adr, null)]
                                : vogneHer.map(v => !!_levUadStatus(lev, adr, v));
      const alleUAD  = uad.every(Boolean);
      const blandet  = !alleUAD && uad.some(Boolean);
      const bg = blandet ? "background:linear-gradient(135deg, #2471a3 50%, #e74c3c 50%)"
               : `background:${alleUAD ? "#e74c3c" : "#2471a3"}`;
      const kant = lev.farve || "#3498db";

      const icon = L.divIcon({
        className: "",
        html: `<div class="lev-marker-icon" style="${bg};font-size:14px;width:28px;height:28px;line-height:24px;`
          + `box-sizing:border-box;border:3px solid ${_esc(kant)}" title="${_esc(lev.navn)}">${kat.ikon}</div>`,
        iconSize: [28, 28], iconAnchor: [14, 14], popupAnchor: [0, -16]
      });

      const afstand = markerPos ? map.distance(markerPos, L.latLng(adr.lat, adr.lon)) / 1000 : null;
      const marker = L.marker([adr.lat, adr.lon], { icon });
      // Bygges ved åbning, så UAD og info altid er aktuelle. Samme opbygning
      // som egne enheder (vognen øverst); leverandørens egne numre står kun
      // på leverandørlaget.
      // Hele depotet: leverandørens almindelige popup for depotet
      marker.bindPopup(() => helDepot ? _levFullPopupHTML(lev, adr)
                                      : _levVognKatPopupHTML(lev, adr, vogneHer, kat, afstand),
        { maxWidth: 300, className: "lev-leaflet-popup" });
      marker.on("popupopen", function() {
        _levBindPopupHandlers(this.getPopup().getElement());
      });
      lag.addLayer(marker);
    });
  });
}

// Popup for leverandørvogne på kategorilagene (TMA m.fl.). Bygget som egne
// enheders popup: vognnummer + beskrivelse øverst, kategori og leverandør som
// undertekst, afstand, depotets adresse, bilens nummer og knapperne.
// Flere vogne i samme kategori på samme depot listes under hinanden, som når
// en station har flere vogne. Knapperne bruger de eksisterende klasser, så
// _levBindPopupHandlers binder dem uændret (Ude af drift, Flyt vogn, ret info).
function _levVognKatPopupHTML(lev, adr, vogne, kat, afstand) {
  const kant = lev.farve || "#3498db";
  const vognNavn = v => [v.vognnummer, v.beskrivelse].map(s => String(s || "").trim())
    .filter(Boolean).join(" ") || "Vogn";
  const afstandTekst = afstand != null
    ? `<div style="font-size:11px;color:#888;margin-bottom:4px">📍 ${afstand.toFixed(1)} km fra søgt adresse</div>` : "";
  const adrLinje = adr.vej
    ? `<div class="lev-popup-row">📍 ${_esc(adr.vej)}, ${_esc(adr.postnr || "")} ${_esc(adr.by || "")}</div>` : "";
  // Vigtig info (fx midlertidigt vagtnummer) vises kun når der står noget
  const info = String(lev.info || "").trim() ? _levInfoHTML(lev, true) : "";
  const erTmaLev = (lev.kategorier || []).includes("tma_vogn");
  const maaFlyt  = !!_levAktivRolle && erTmaLev;

  const flytKnap = v => maaFlyt
    ? `<button class="lev-flyt-lev-vogn-btn" data-levid="${_esc(lev.id)}" data-vognid="${_esc(v.id)}"
         data-fraadrid="${_esc(adr.id)}"
         style="font-size:11px;padding:3px 8px;background:#e8f4fd;border:1px solid #2980b9;
                border-radius:4px;cursor:pointer;color:#2980b9;margin-top:6px">🔄 Flyt vogn</button>` : "";
  const uadKnap = `<button class="lev-uad-btn" data-uadlev="${_esc(lev.id)}" data-uadadr="${_esc(adr.id || "")}"
         style="font-size:11px;padding:3px 8px;background:#f5f5f5;color:#333;border:1px solid #ccc;
                border-radius:4px;cursor:pointer;font-weight:600;margin-top:6px">🔴 Ude af drift…</button>`;
  const vognStatus = v => _levUadHTML(_levUadStatus(lev, adr, v))
    + (_levHarMeldtLedig(v) ? `<div class="lev-popup-ledig">🟢 Meldt tilgængelig</div>` + _levMeldtKontaktHTML(v) : "");

  // Én vogn: som en egen enhed
  if (vogne.length === 1) {
    const v = vogne[0];
    return `<div class="lev-popup">
      <div class="lev-popup-top" style="border-left:4px solid ${_esc(kant)}">
        <b>${_esc(vognNavn(v))}</b>
        <span class="lev-popup-sub">${kat.ikon} ${_esc(kat.navn)} · ${_esc(lev.navn || "")}</span>
      </div>
      ${afstandTekst}
      ${vognStatus(v)}
      ${info}
      ${adrLinje}
      ${_kontaktHTML("📞", "Bil", v.telefon)}
      ${_linksHTML(lev)}
      ${v.infoTekst ? _bemaerkHTML(v.infoTekst) : ""}
      <div style="display:flex;gap:6px;flex-wrap:wrap">${flytKnap(v)}${uadKnap}${_prioDepotKnapHTML(lev, adr)}</div>
    </div>`;
  }

  // Flere vogne på samme depot: leverandør/depot øverst, vognene under hinanden
  const raekker = vogne.map(v => `<div style="padding:4px 6px;border-bottom:1px solid #f0f0f0">
      <div style="font-size:12px;font-weight:600">${_esc(vognNavn(v))}</div>
      ${vognStatus(v)}
      ${_kontaktHTML("📞", "Bil", v.telefon)}
      ${v.infoTekst ? _bemaerkHTML(v.infoTekst) : ""}
      ${flytKnap(v)}
    </div>`).join("");
  return `<div class="lev-popup">
    <div class="lev-popup-top" style="border-left:4px solid ${_esc(kant)}">
      <b>${_esc(lev.navn || "")}</b>
      <span class="lev-popup-sub">${kat.ikon} ${_esc(kat.navn)}${adr.label ? ` · ${_esc(adr.label)}` : ""}</span>
    </div>
    ${afstandTekst}
    ${info}
    ${adrLinje}
    ${_linksHTML(lev)}
    <hr class="lev-hr">${raekker}
    <div style="display:flex;gap:6px;flex-wrap:wrap">${uadKnap}${_prioDepotKnapHTML(lev, adr)}</div>
  </div>`;
}

// Flyt vogn (skift station) dialog — overlay med søgefelt
function _enhedFlytVognDialog(enhedId) {
  const enhed = (_enhedData || []).find(e => e.id === enhedId);
  if (!enhed) { alert("Enhed ikke fundet."); return; }

  const fraStation = enhed.stationId ? (_enhedData || []).find(s => s.id === enhed.stationId) : null;
  const destinationer = (_enhedData || []).filter(e => e.type === "station" && e.id !== enhed.stationId);
  if (!destinationer.length) { alert("Ingen andre stationer at flytte til."); return; }

  let valgtStation = null;

  const overlay = document.createElement("div");
  overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;display:flex;align-items:center;justify-content:center";

  function renderListe(q) {
    const filtreret = q
      ? destinationer.filter(s => (s.navn || "").toLowerCase().includes(q.toLowerCase()))
      : destinationer;
    return filtreret.map(s => `
      <div class="flyt-st-item" data-id="${_esc(s.id)}"
        style="padding:8px 12px;cursor:pointer;border-bottom:1px solid #f0f0f0;font-size:13px;
               display:flex;align-items:center;gap:8px">
        🏠 <span>${_esc(s.navn)}</span>
        ${s.adresse ? `<span style="font-size:11px;color:#888">${_esc(s.adresse)}</span>` : ""}
      </div>`).join("") || `<div style="padding:12px;color:#aaa;font-size:12px;text-align:center">Ingen stationer matcher</div>`;
  }

  overlay.innerHTML = `
    <div style="background:#fff;border-radius:12px;padding:24px;width:360px;max-height:80vh;
                display:flex;flex-direction:column;box-shadow:0 8px 32px rgba(0,0,0,.2)">
      <div style="font-weight:700;font-size:15px;margin-bottom:4px">🔄 Flyt vogn</div>
      <div style="font-size:12px;color:#666;margin-bottom:12px">
        <b>${_esc(enhed.navn)}</b> fra ${_esc(fraStation?.navn || "(ingen station)")}
      </div>
      <input id="flyt-soeg" type="search" placeholder="Søg station…"
        style="padding:8px 10px;border:1px solid #cdd5df;border-radius:7px;font-size:13px;margin-bottom:8px;outline:none">
      <div id="flyt-liste"
        style="overflow-y:auto;flex:1;border:1px solid #e0e6ef;border-radius:7px;max-height:300px">
        ${renderListe("")}
      </div>
      <div id="flyt-valgt" style="font-size:12px;color:#27ae60;min-height:18px;margin-top:8px;font-weight:600"></div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button id="flyt-gem" class="lev-btn-primary" disabled style="flex:1;opacity:.5">🔄 Flyt</button>
        <button id="flyt-annuller" class="lev-btn-secondary" style="flex:1">Annuller</button>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  const soegInput  = overlay.querySelector("#flyt-soeg");
  const liste      = overlay.querySelector("#flyt-liste");
  const valgtDiv   = overlay.querySelector("#flyt-valgt");
  const gemBtn     = overlay.querySelector("#flyt-gem");

  function bindItems() {
    liste.querySelectorAll(".flyt-st-item").forEach(item => {
      item.addEventListener("mouseenter", () => item.style.background = "#f0f4f8");
      item.addEventListener("mouseleave", () => item.style.background = valgtStation?.id === item.dataset.id ? "#e8f4fd" : "");
      item.addEventListener("click", () => {
        valgtStation = destinationer.find(s => s.id === item.dataset.id);
        liste.querySelectorAll(".flyt-st-item").forEach(i => i.style.background = "");
        item.style.background = "#e8f4fd";
        valgtDiv.textContent = "✅ Valgt: " + valgtStation.navn;
        gemBtn.disabled = false;
        gemBtn.style.opacity = "1";
      });
    });
  }
  bindItems();

  soegInput.addEventListener("input", () => {
    liste.innerHTML = renderListe(soegInput.value);
    valgtStation = null;
    valgtDiv.textContent = "";
    gemBtn.disabled = true; gemBtn.style.opacity = ".5";
    bindItems();
  });

  overlay.querySelector("#flyt-annuller").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", e => { if (e.target === overlay) overlay.remove(); });

  gemBtn.addEventListener("click", async () => {
    if (!valgtStation) return;
    gemBtn.disabled = true; gemBtn.textContent = "⏳ Gemmer...";
    try {
      const r = await _levSpFetch("/enheder", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...enhed, stationId: valgtStation.id })
      });
      if (!r.ok) throw new Error("Gem fejlede");
      overlay.remove();
      await _enhedLoad();
    } catch(err) {
      alert("Flyt fejlede: " + err.message);
      gemBtn.disabled = false; gemBtn.textContent = "🔄 Flyt";
    }
  });

  soegInput.focus();
}



let _enhedKeepAlive = null;

async function _enhedOpenAdmin() {
  const ok = await _levEnsureLogin();
  if (!ok) return;
  await _katLoad(); // Opdater kategorier fra SharePoint
  _levBuildEnhedRows(); // Opdater Disp-panel med nye kategorier
  await _enhedLoad();
  document.getElementById("levAdminPanel").classList.add("lev-panel-open");
  _enhedShowListe();

  // Keep-alive: ping worker hvert 60. sek for at holde sessionen aktiv
  // Bruger /auth/me — kræver ingen KV og returnerer blot session-status
  _enhedKeepAlive = setInterval(() => {
    fetch(LEV_SP_WORKER + "/auth/me", { credentials: "include" })
      .catch(err => console.debug("keepalive kunne ikke naa workeren:", err.message));
  }, 60_000);

  // Stop keep-alive når panelet lukkes - korrekt knap-ID er levPanelLuk
  const closeBtn = document.getElementById("levPanelLuk");
  if (closeBtn) {
    const _origClose = closeBtn.onclick;
    closeBtn.onclick = function() {
      clearInterval(_enhedKeepAlive);
      _enhedKeepAlive = null;
      if (_origClose) _origClose.apply(this, arguments);
    };
  }
}

// ══ TILGÆNGELIGHEDSLOG (admin) ═══════════════════════════════════
// Viser hvad der ligger i DK_Tilgaengelig, inklusive de udløbne. Vær
// opmærksom på at det er ÉN række pr. vogn: melder en vogn sig igen,
// overskrives den forrige. Det er altså seneste melding pr. vogn og
// ikke en fuld historik.
let _tilgLogData = [];

async function _tilgLogAaben() {
  const ok = await _levEnsureLogin();
  if (!ok) return;
  document.getElementById("levAdminPanel").classList.add("lev-panel-open");
  document.getElementById("levPanelTitle").textContent = "📋 Tilgængelighedslog";
  const body = document.getElementById("levPanelBody");
  body.innerHTML = `<div style="padding:16px;color:#8a97a5">Henter…</div>`;
  try {
    const r = await _levSpFetch("/tilgaengelig/log");
    const data = await r.json();
    if (!data.ok) throw new Error(data.error || r.status);
    _tilgLogData = data.log || [];
    _tilgLogRender("");
  } catch (e) {
    body.innerHTML = `<div style="padding:16px;color:#c0392b">`
      + `Kunne ikke hente loggen: ${_esc(String(e.message))}</div>`;
  }
}

function _tilgLogRender(filter) {
  const body = document.getElementById("levPanelBody");
  const f = String(filter || "").trim().toLowerCase();
  const raekker = _tilgLogData.filter(r => !f
    || String(r.vognNr).toLowerCase().includes(f)
    || String(r.vognReg).toLowerCase().includes(f)
    || String(r.levNavn).toLowerCase().includes(f));

  const nu = Date.now();
  const fmt = iso => iso
    ? new Date(iso).toLocaleString("da-DK",
        { day: "2-digit", month: "2-digit", year: "numeric",
          hour: "2-digit", minute: "2-digit" })
    : "?";

  body.innerHTML = `
    <div style="padding:10px 12px;border-bottom:1px solid #e3e8ee">
      <input id="tilgLogSoeg" type="text" placeholder="Søg vognnummer, reg.nr. eller leverandør"
        value="${_esc(filter || "")}"
        style="width:100%;padding:8px;border:1px solid #cdd5df;border-radius:6px;font-size:13px">
      <div style="font-size:11px;color:#8a97a5;margin-top:6px;line-height:1.5">
        ${raekker.length} af ${_tilgLogData.length} rækker. Én række pr. melding —
        melder en vogn sig igen, mens den er aktiv, rettes den samme række.
      </div>
    </div>
    ${raekker.length ? raekker.map(r => {
      const aktiv = r.til && new Date(r.til).getTime() > nu;
      // Slet kun for admin, og kun når workeren har sendt rækkens id med
      const slet = (_levAktivRolle === "admin" && r.id)
        ? `<button class="tilg-log-slet" data-id="${_esc(r.id)}" data-aktiv="${aktiv ? "1" : ""}"
             title="Slet rækken fra loggen" aria-label="Slet rækken fra loggen"
             style="border:none;background:none;cursor:pointer;font-size:14px;padding:0 2px;line-height:1">🗑️</button>`
        : "";
      return `<div style="padding:9px 12px;border-bottom:1px solid #eef2f6;font-size:13px">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <b>${_esc(r.vognNr)}</b>
          <span style="display:flex;gap:8px;align-items:center">
            <span style="font-size:11px;color:${aktiv ? "#27ae60" : "#8a97a5"}">
              ${aktiv ? "● Aktiv nu" : "udløbet"}</span>${slet}</span>
        </div>
        <div style="color:#5a6a7a">${_esc(r.levNavn)}${r.vognReg ? " · " + _esc(r.vognReg) : ""}</div>
        <div style="font-size:12px;margin-top:2px">⏰ ${_esc(fmt(r.fra))} → ${_esc(fmt(r.til))}</div>
        ${r.position ? `<div style="font-size:12px">📍 ${_esc(r.position)}</div>` : ""}
        ${r.kontaktTlf ? `<div style="font-size:12px">📞 ${_esc(r.kontaktTlf)}</div>` : ""}
        ${r.bemærkning ? `<div style="font-size:12px;color:#5a6a7a">💬 <i>${_esc(r.bemærkning)}</i></div>` : ""}
        <div style="font-size:11px;color:#8a97a5;margin-top:2px">Ændret ${_esc(fmt(r.opdateret))}</div>
      </div>`;
    }).join("") : `<div style="padding:16px;color:#8a97a5">Ingen rækker matcher.</div>`}
  `;

  body.querySelectorAll(".tilg-log-slet").forEach(btn => {
    btn.addEventListener("click", () => _tilgLogSlet(btn.dataset.id, btn.dataset.aktiv === "1", btn));
  });

  const soeg = document.getElementById("tilgLogSoeg");
  soeg.addEventListener("input", () => {
    const v = soeg.value;
    _tilgLogRender(v);
    const nyt = document.getElementById("tilgLogSoeg");
    nyt.focus();
    nyt.setSelectionRange(v.length, v.length);
  });
}


// Slet én række i tilgængelighedsloggen (kun admin — workeren tjekker
// selv rollen). En aktiv række er også vognens nuværende tilmelding, så
// den forsvinder fra kortet; derfor en ekstra advarsel.
async function _tilgLogSlet(id, aktiv, btn) {
  const r = _tilgLogData.find(x => String(x.id) === String(id));
  const navn = r ? `${r.vognNr}${r.levNavn ? " (" + r.levNavn + ")" : ""}` : "rækken";
  const tekst = aktiv
    ? `⚠️ ${navn} er AKTIV lige nu.\n\nSletter du rækken, forsvinder vognens tilmelding også fra kortet.\n\nSlet alligevel? Det kan ikke fortrydes.`
    : `Slet ${navn} fra loggen?\n\nDet kan ikke fortrydes.`;
  if (!confirm(tekst)) return;

  if (btn) { btn.disabled = true; btn.textContent = "⏳"; }
  try {
    const resp = await _levSpFetch("/tilgaengelig/log/" + encodeURIComponent(id), { method: "DELETE" });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 403) throw new Error("kun administrator kan slette i loggen");
    if (!resp.ok || !data.ok) throw new Error(data.error || "HTTP " + resp.status);

    _tilgLogData = _tilgLogData.filter(x => String(x.id) !== String(id));
    _tilgLogRender(document.getElementById("tilgLogSoeg")?.value || "");
    // Var rækken aktiv, skal laget med tilgængelige leverandører opdateres
    if (aktiv && typeof _levTilgLoad === "function" && map.hasLayer(levTilgaengeligLayer)) {
      _levTilgLoad();
    }
  } catch (e) {
    alert("Kunne ikke slette: " + e.message);
    if (btn) { btn.disabled = false; btn.textContent = "🗑️"; }
  }
}


// ══ VÆRKSTEDER UDEN FOR ÅBNINGSTID ═══════════════════════════════
// Laget ligger i den almindelige lagvælger, ikke under Disp, så AR kan
// bruge det uden login. GET er derfor ubeskyttet — men redigering
// kræver drift eller admin og foregår inde i Disp-panelet.
let _vaerkData  = [];
let _vaerkLayer = null;

function _vaerkInit() {
  if (_vaerkLayer) return;
  _vaerkLayer = L.layerGroup();
  if (typeof layerControl !== "undefined" && layerControl?.addOverlay) {
    layerControl.addOverlay(_vaerkLayer, "🔧 Værksteder uden for åbningstid");
  }
  // Hentes først når laget tændes, så AR ikke betaler for et lag de ikke bruger
  map.on("overlayadd", e => {
    if (e.layer === _vaerkLayer && !_vaerkData.length) _vaerkHent();
  });
}

async function _vaerkHent(stille) {
  try {
    const r = await _levFetchMedTimeout(`${LEV_SP_WORKER}/vaerksteder`,
      {}, LEV_TIMEOUT_MS, "danmarkskort-sp/vaerksteder");
    const data = await r.json();
    if (!data.ok) throw new Error(data.error || r.status);
    _vaerkData = data.vaerksteder || [];
    _vaerkRender();
    return true;
  } catch (e) {
    console.warn("Værksteder:", e);
    if (!stille) _levDispBesked("⚠️ Kunne ikke hente værksteder");
    return false;
  }
}

// ── Ugeskema og hjemmeside ───────────────────────────────────────
// Ugedagene har nøglerne 1=mandag … 7=søndag, ligesom i workeren.
const VK_DAGE = [["1", "Man"], ["2", "Tir"], ["3", "Ons"], ["4", "Tor"],
                 ["5", "Fre"], ["6", "Lør"], ["7", "Søn"]];

// "www.x.dk" -> "https://www.x.dk/". Tom streng er tilladt (intet link),
// null betyder ugyldig (fx javascript: eller et ord uden domæne).
function _vkNormUrl(raa) {
  let s = String(raa || "").trim();
  if (!s) return "";
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname.includes(".")) return null;
    return u.href.slice(0, 500);
  } catch (e) { return null; }
}

function _vkDagTekst(d) {
  if (!d) return "";
  if (d.status === "lukket") return "Lukket";
  if (d.status === "doegn")  return "Døgnåben";
  if (d.status === "aaben" && d.fra && d.til) return `${d.fra}–${d.til}`;
  return "";
}

function _vkHarUge(v) {
  return !!(v?.aabningUge && Object.keys(v.aabningUge).length);
}

// Ugeskemaet som lille tabel. Dagens linje er fremhævet.
function _vkUgeHTML(v) {
  if (!_vkHarUge(v)) return "";
  const iDag = String(((new Date().getDay() + 6) % 7) + 1);
  const raekker = VK_DAGE.filter(([k]) => v.aabningUge[k]).map(([k, navn]) => {
    const d = v.aabningUge[k];
    const fed = k === iDag ? "font-weight:700;background:#e6f4f5" : "";
    return `<tr style="${fed}">
      <td style="padding:1px 8px 1px 3px">${navn}</td>
      <td style="padding:1px 8px 1px 0;white-space:nowrap">${_esc(_vkDagTekst(d))}</td>
      <td style="padding:1px 3px 1px 0;color:#5a6a7a">${_esc(d.note || "")}</td>
    </tr>`;
  }).join("");
  return `<div class="lev-popup-row">🕐 <b style="font-size:12px">Åbningstider</b>
    <table style="border-collapse:collapse;margin:3px 0 0 18px;font-size:12px">${raekker}</table>
  </div>`;
}

function _vkHjemmesideHTML(v) {
  const url = v?.hjemmeside;
  if (!url) return "";
  let vis = url;
  try { vis = new URL(url).hostname.replace(/^www\./, ""); } catch (e) { /* vis hele */ }
  return `<div class="lev-popup-row">🌐 <a href="${_esc(url)}" target="_blank" rel="noopener noreferrer">${_esc(vis)}</a></div>`;
}

function _vkTopHTML(v, farve) {
  const adr = [v.vej, [v.postnr, v.by].filter(Boolean).join(" ")]
    .filter(Boolean).join(", ");
  return `<div class="lev-popup-top" style="border-left:4px solid ${farve}">
      <b>${_esc(v.navn)}</b>
      ${adr ? `<span class="lev-popup-sub">📍 ${_esc(adr)}</span>` : ""}
    </div>`;
}

function _vkBemaerkHTML(v, ikon) {
  return v.aabningstider
    ? `<div class="lev-popup-row">${ikon || "🕐"} ${_esc(v.aabningstider).replace(/\n/g, "<br>")}</div>` : "";
}

// Hover: navn, adresse, telefon og bemærkning
function _vkMiniHTML(v, farve) {
  const mere = _vkHarUge(v) || v.hjemmeside || v.beskrivelse;
  return `<div class="lev-popup lev-popup-mini">
    ${_vkTopHTML(v, farve)}
    ${_erUAD(v) ? _uadBadge(v) : ""}
    ${_kontaktHTML("📞", "Telefon", v.telefon1)}
    ${_kontaktHTML("📞", "Telefon 2", v.telefon2)}
    ${_vkBemaerkHTML(v)}
    ${mere ? `<div class="lev-popup-klik-hint">Klik for åbningstider og hjemmeside →</div>` : ""}
  </div>`;
}

// Klik: alt
function _vkFuldHTML(v, farve) {
  return `<div class="lev-popup">
    ${_vkTopHTML(v, farve)}
    ${_erUAD(v) ? _uadBadge(v) : ""}
    ${_kontaktHTML("📞", "Telefon", v.telefon1)}
    ${_kontaktHTML("📞", "Telefon 2", v.telefon2)}
    ${_vkUgeHTML(v)}
    ${_vkBemaerkHTML(v, _vkHarUge(v) ? "ℹ️" : "🕐")}
    ${_vkHjemmesideHTML(v)}
    ${v.beskrivelse
      ? `<div class="lev-popup-row" style="color:#5a6a7a">${_esc(v.beskrivelse).replace(/\n/g, "<br>")}</div>` : ""}
  </div>`;
}

function _vaerkRender() {
  if (!_vaerkLayer) return;
  _vaerkLayer.clearLayers();
  _vaerkData.forEach(v => {
    if (!v.lat || !v.lon) return;
    const uad   = _erUAD(v);
    // Petrol er valgt fordi den ikke bruges andre steder: groen er
    // tilgaengelig, blaa er stationer, orange er blandet UAD og Falck Ass,
    // lilla og graa er ogsaa taget. Roed ved UAD som alle andre lag.
    const farve = uad ? "#e74c3c" : "#00838f";
    const icon  = L.divIcon({
      className: "",
      html: `<div class="lev-marker-icon" style="background:${farve};`
          + `box-shadow:0 0 0 3px #fff,0 0 0 5px ${farve}">🔧</div>`,
      iconSize: [30, 30], iconAnchor: [15, 15]
    });
    // Hover viser den korte boks, klik den fulde. Samme mønster som
    // leverandørmarkørerne: man kan føre musen ind i hover-boksen og
    // klikke på telefonnummeret, uden at den lukker.
    let closeTimer = null;
    let fuldAaben  = false;
    const marker = L.marker([v.lat, v.lon], { icon })
      .bindPopup(_vkMiniHTML(v, farve), { maxWidth: 340, className: "lev-leaflet-popup" })
      .on("mouseover", function () {
        if (fuldAaben) return;
        clearTimeout(closeTimer);
        this.setPopupContent(_vkMiniHTML(v, farve));
        this.openPopup();
      })
      .on("mouseout", function () {
        if (fuldAaben) return;
        const self = this;
        closeTimer = setTimeout(() => self.closePopup(), 250);
      })
      .on("click", function () {
        clearTimeout(closeTimer);
        fuldAaben = true;
        this.setPopupContent(_vkFuldHTML(v, farve));
        this.openPopup();
      })
      .on("popupclose", function () {
        fuldAaben = false;
      })
      .on("popupopen", function () {
        const el = this.getPopup().getElement();
        if (!el || el._vkBundet) return;
        el._vkBundet = true;   // popup-elementet genbruges; bind kun én gang
        el.addEventListener("mouseenter", () => clearTimeout(closeTimer));
        el.addEventListener("mouseleave", () => {
          if (fuldAaben) return;
          closeTimer = setTimeout(() => marker.closePopup(), 250);
        });
      });
    marker.addTo(_vaerkLayer);
  });
}

// ── Redigering (drift og admin) ──────────────────────────────────
async function _vaerkOpenAdmin() {
  const ok = await _levEnsureLogin();
  if (!ok) return;
  if (!_vaerkData.length) await _vaerkHent(true);
  _vaerkSoegTekst = "";   // ny åbning = tom søgning (huskes kun inden for samme åbning)
  _vaerkShowListe();
}

// Søgning i værkstedslisten (24/12-2026). Teksten huskes, så den står der
// stadig, når listen tegnes igen (fx efter UAD-knappen).
let _vaerkSoegTekst = "";
function _vaerkSoegFilter(tekst) {
  _vaerkSoegTekst = tekst || "";
  const ord = _vaerkSoegTekst.toLowerCase().split(/\s+/).filter(Boolean);
  const raekker = document.querySelectorAll("#levPanelBody .vk-raekke");
  let vist = 0;
  raekker.forEach(el => {
    const hit = ord.every(o => el.dataset.soeg.includes(o));
    el.style.display = hit ? "flex" : "none";
    if (hit) vist++;
  });
  const info = document.getElementById("vkSoegInfo");
  if (info) info.textContent = ord.length ? `${vist} af ${raekker.length} værksteder` : "";
}

function _vaerkShowListe() {
  document.getElementById("levAdminPanel").classList.add("lev-panel-open");
  document.getElementById("levPanelTitle").textContent = "🔧 Værksteder";
  const body = document.getElementById("levPanelBody");
  body.innerHTML = `
    <div style="padding:10px 12px;border-bottom:1px solid #e3e8ee">
      <button id="vkNy" class="lev-btn-primary" style="width:100%">➕ Nyt værksted</button>
      ${_vaerkData.length ? `<input id="vkSoeg" type="search" placeholder="Søg navn, adresse, postnr, by, telefon…"
        value="${_esc(_vaerkSoegTekst)}" autocomplete="off"
        style="width:100%;box-sizing:border-box;margin-top:8px;padding:8px;font-size:13px;border:1px solid #ccc;border-radius:7px">
      <div id="vkSoegInfo" style="font-size:11px;color:#8a97a5;margin-top:4px"></div>` : ""}
    </div>
    ${_vaerkData.length ? _vaerkData.map(v => {
      const uad = _erUAD(v);
      const soeg = [v.navn, v.vej, v.postnr, v.by, v.telefon, v.hjemmeside]
        .filter(Boolean).join(" ").toLowerCase();
      return `<div class="vk-raekke" data-soeg="${_esc(soeg)}" style="padding:9px 12px;border-bottom:1px solid #eef2f6;
                display:flex;justify-content:space-between;align-items:center;gap:8px">
        <div style="min-width:0">
          <b>${_esc(v.navn)}</b>${uad ? ` <span style="color:#e74c3c;font-size:11px">UAD</span>` : ""}
          <div style="font-size:12px;color:#5a6a7a">
            ${_esc([v.vej, v.postnr, v.by].filter(Boolean).join(", "))}</div>
        </div>
        <div style="display:flex;gap:4px;flex-shrink:0">
          <button class="vk-uad" data-id="${_esc(v.id)}"
            style="font-size:11px;padding:3px 7px;border-radius:4px;cursor:pointer;
                   background:${uad ? "#27ae60" : "#f5f5f5"};color:${uad ? "#fff" : "#333"};
                   border:1px solid ${uad ? "#27ae60" : "#ccc"}">
            ${uad ? "✅ I drift" : "🔴 UAD"}</button>
          <button class="vk-ret" data-id="${_esc(v.id)}"
            style="font-size:11px;padding:3px 7px;border:1px solid #2980b9;border-radius:4px;
                   background:#e8f4fd;color:#2980b9;cursor:pointer">✏️</button>
        </div>
      </div>`;
    }).join("") : `<div style="padding:16px;color:#8a97a5">Ingen værksteder endnu.</div>`}
  `;

  document.getElementById("vkNy").addEventListener("click", () => _vaerkShowForm(null));
  const soegFelt = document.getElementById("vkSoeg");
  if (soegFelt) {
    soegFelt.addEventListener("input", () => _vaerkSoegFilter(soegFelt.value));
    _vaerkSoegFilter(soegFelt.value);
    soegFelt.focus();
  }
  body.querySelectorAll(".vk-ret").forEach(b => b.addEventListener("click", () =>
    _vaerkShowForm(_vaerkData.find(v => v.id === b.dataset.id) || null)));
  body.querySelectorAll(".vk-uad").forEach(b => b.addEventListener("click", async () => {
    const v = _vaerkData.find(x => x.id === b.dataset.id);
    if (!v) return;
    b.disabled = true;
    try {
      const r = await _levSpFetch("/vaerksteder/uad", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: v.id, uad: _erUAD(v) ? null : { type: "manuel" } })
      });
      const data = await r.json();
      if (!data.ok) throw new Error(data.error || r.status);
      await _vaerkHent(true);
      _vaerkShowListe();
    } catch (e) {
      alert("Kunne ikke ændre: " + e.message);
      b.disabled = false;
    }
  }));
}

function _vaerkShowForm(v) {
  document.getElementById("levPanelTitle").textContent =
    v ? "✏️ Rediger værksted" : "➕ Nyt værksted";
  const body = document.getElementById("levPanelBody");
  body.innerHTML = `
    <div class="lev-form">
      <button id="vkTilbage" class="lev-tilbage">← Tilbage til liste</button>
      <fieldset class="lev-fs">
        <legend>🔧 Værksted</legend>
        <label>Navn
          <input id="vk-navn" type="text" value="${_esc(v?.navn || "")}" placeholder="fx Autoværkstedet ApS">
        </label>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>📍 Adresse</legend>
        <label>Søg adresse
          <input id="vk-adr-sok" type="text" autocomplete="off"
            value="${_esc([v?.vej, v?.postnr, v?.by].filter(Boolean).join(", "))}"
            placeholder="Skriv adresse og vælg fra listen...">
        </label>
        <div id="vk-adr-liste" style="display:none;background:#fff;border:1px solid #ccc;
          border-radius:6px;max-height:180px;overflow-y:auto;margin-top:2px"></div>
        <div style="display:flex;gap:8px;margin-top:6px">
          <label style="flex:1">Lat.
            <input id="vk-lat" type="text" value="${v?.lat ?? ""}" placeholder="55.xxxx">
          </label>
          <label style="flex:1">Lon.
            <input id="vk-lon" type="text" value="${v?.lon ?? ""}" placeholder="10.xxxx">
          </label>
        </div>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>📞 Kontakt</legend>
        <label>Telefon 1
          <input id="vk-tlf1" type="text" value="${_esc(v?.telefon1 || "")}">
        </label>
        <label>Telefon 2
          <input id="vk-tlf2" type="text" value="${_esc(v?.telefon2 || "")}" placeholder="valgfri">
        </label>
        <label>Hjemmeside
          <input id="vk-hjemmeside" type="text" value="${_esc(v?.hjemmeside || "")}" placeholder="fx www.værksted.dk">
        </label>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>🕐 Åbningstider</legend>
        <div id="vk-uge">
          ${VK_DAGE.map(([k, navn]) => {
            const d  = v?.aabningUge?.[k] || {};
            const st = d.status || "";
            const aab = st === "aaben";
            return `<div class="vk-dag" data-dag="${k}"
                style="display:flex;gap:4px;align-items:center;margin:4px 0">
              <span style="width:28px;font-size:12px;font-weight:600;color:#1a2a3a">${navn}</span>
              <select class="vk-status" style="width:88px;font-size:12px;padding:4px 2px;border:1px solid #cdd5df;border-radius:6px">
                <option value=""${st === "" ? " selected" : ""}>—</option>
                <option value="aaben"${st === "aaben" ? " selected" : ""}>Åben</option>
                <option value="doegn"${st === "doegn" ? " selected" : ""}>Døgnåben</option>
                <option value="lukket"${st === "lukket" ? " selected" : ""}>Lukket</option>
              </select>
              <input type="time" class="vk-fra" value="${_esc(d.fra || "")}" ${aab ? "" : "disabled"}
                style="width:82px;font-size:12px;padding:3px;border:1px solid #cdd5df;border-radius:6px">
              <input type="time" class="vk-til" value="${_esc(d.til || "")}" ${aab ? "" : "disabled"}
                style="width:82px;font-size:12px;padding:3px;border:1px solid #cdd5df;border-radius:6px">
              <input type="text" class="vk-note" value="${_esc(d.note || "")}" maxlength="100"
                placeholder="fx frokost 12–13" style="flex:1;min-width:0;font-size:12px;padding:4px 6px">
            </div>`;
          }).join("")}
        </div>
        <button id="vk-kopier" type="button"
          style="margin-top:4px;font-size:11px;padding:3px 8px;border:1px solid #2980b9;border-radius:4px;
                 background:#e8f4fd;color:#2980b9;cursor:pointer">Kopiér mandag til tir–fre</button>
        <label>Bemærkning
          <textarea id="vk-aabning" class="lev-textarea" rows="2"
            placeholder="fx døgnåbent i weekenden, ring først">${_esc(v?.aabningstider || "")}</textarea>
        </label>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>💬 Beskrivelse</legend>
        <textarea id="vk-besk" class="lev-textarea" rows="3"
          placeholder="fx hvad de kan tage ind, og hvad der er aftalt">${_esc(v?.beskrivelse || "")}</textarea>
      </fieldset>
      <div class="lev-form-footer">
        <button id="vk-gem" class="lev-btn-primary">💾 Gem værksted</button>
        ${v ? `<button id="vk-slet" class="lev-btn-danger">🗑️ Slet</button>` : ""}
      </div>
      <div id="vk-status" style="font-size:12px;color:#27ae60;min-height:18px;padding:4px 0"></div>
    </div>`;

  // Adressesøgning — samme opsætning som stationsformularen
  const adrInput = document.getElementById("vk-adr-sok");
  const adrListe = document.getElementById("vk-adr-liste");
  _levBindAdrSoeg(adrInput, adrListe, 6, "vk-adr-item", res => {
    adrInput.dataset.vej    = [res.vejnavn, res.husnr].filter(Boolean).join(" ");
    adrInput.dataset.postnr = res.postnr;
    adrInput.dataset.by     = res.by;
    document.getElementById("vk-lat").value = res.lat.toFixed(6);
    document.getElementById("vk-lon").value = res.lon.toFixed(6);
  });

  // Fra/til er kun aktive når dagen står til "Åben". Skriver man et
  // klokkeslæt på en dag uden status, sættes den selv til "Åben".
  const ugeEl = document.getElementById("vk-uge");
  const opdaterDag = (raekke) => {
    const aab = raekke.querySelector(".vk-status").value === "aaben";
    raekke.querySelector(".vk-fra").disabled = !aab;
    raekke.querySelector(".vk-til").disabled = !aab;
  };
  ugeEl.querySelectorAll(".vk-dag").forEach(raekke => {
    raekke.querySelector(".vk-status").addEventListener("change", () => opdaterDag(raekke));
  });
  document.getElementById("vk-kopier").addEventListener("click", () => {
    const man = ugeEl.querySelector('.vk-dag[data-dag="1"]');
    ["2", "3", "4", "5"].forEach(k => {
      const r = ugeEl.querySelector(`.vk-dag[data-dag="${k}"]`);
      ["vk-status", "vk-fra", "vk-til", "vk-note"].forEach(c =>
        r.querySelector("." + c).value = man.querySelector("." + c).value);
      opdaterDag(r);
    });
  });

  // Læs ugeskemaet. Returnerer {uge} eller {fejl}.
  const laesUge = () => {
    const uge = {};
    for (const [k, navn] of VK_DAGE) {
      const r    = ugeEl.querySelector(`.vk-dag[data-dag="${k}"]`);
      const st   = r.querySelector(".vk-status").value;
      const fra  = r.querySelector(".vk-fra").value;
      const til  = r.querySelector(".vk-til").value;
      const note = r.querySelector(".vk-note").value.trim();
      const d = {};
      if (st === "aaben") {
        if (!fra || !til) return { fejl: `Udfyld fra og til for ${navn} — eller vælg Døgnåben/Lukket.` };
        d.status = "aaben"; d.fra = fra; d.til = til;
      } else if (st) {
        d.status = st;
      }
      if (note) d.note = note;
      if (Object.keys(d).length) uge[k] = d;
    }
    return { uge };
  };

  document.getElementById("vkTilbage").addEventListener("click", _vaerkShowListe);

  document.getElementById("vk-gem").addEventListener("click", async () => {
    const st   = document.getElementById("vk-status");
    const navn = document.getElementById("vk-navn").value.trim();
    const lat  = parseFloat(document.getElementById("vk-lat").value);
    const lon  = parseFloat(document.getElementById("vk-lon").value);
    if (!navn) { st.style.color = "#c0392b"; st.textContent = "Udfyld navn."; return; }
    if (!lat || !lon) {
      st.style.color = "#c0392b";
      st.textContent = "Vælg en adresse fra listen — uden koordinater kan værkstedet ikke vises.";
      return;
    }
    const ugeRes = laesUge();
    if (ugeRes.fejl) { st.style.color = "#c0392b"; st.textContent = ugeRes.fejl; return; }
    const hjemmeside = _vkNormUrl(document.getElementById("vk-hjemmeside").value);
    if (hjemmeside === null) {
      st.style.color = "#c0392b";
      st.textContent = "Hjemmesiden ser ikke ud som en webadresse (fx www.værksted.dk).";
      return;
    }
    // Er adressen ikke valgt om, bevares de gemte dele
    const vej    = adrInput.dataset.vej    ?? v?.vej    ?? "";
    const postnr = adrInput.dataset.postnr ?? v?.postnr ?? "";
    const by     = adrInput.dataset.by     ?? v?.by     ?? "";
    st.style.color = "#27ae60";
    st.textContent = "Gemmer...";
    try {
      const r = await _levSpFetch("/vaerksteder", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: v?.id, navn, vej, postnr, by, lat, lon,
          telefon1:      document.getElementById("vk-tlf1").value.trim(),
          telefon2:      document.getElementById("vk-tlf2").value.trim(),
          aabningstider: document.getElementById("vk-aabning").value.trim(),
          aabningUge:    ugeRes.uge,
          hjemmeside,
          beskrivelse:   document.getElementById("vk-besk").value.trim()
        })
      });
      const data = await r.json();
      if (!data.ok) throw new Error(data.error || r.status);
      await _vaerkHent(true);
      _vaerkShowListe();
    } catch (e) {
      st.style.color = "#c0392b";
      st.textContent = "Kunne ikke gemme: " + e.message;
    }
  });

  const sletBtn = document.getElementById("vk-slet");
  if (sletBtn) sletBtn.addEventListener("click", async () => {
    if (!confirm(`Slet ${v.navn}?`)) return;
    try {
      const r = await _levSpFetch(`/vaerksteder/${encodeURIComponent(v.id)}`, { method: "DELETE" });
      const data = await r.json();
      if (!data.ok) throw new Error(data.error || r.status);
      await _vaerkHent(true);
      _vaerkShowListe();
    } catch (e) {
      alert("Kunne ikke slette: " + e.message);
    }
  });
}

function _enhedShowListe() {
  document.getElementById("levPanelTitle").textContent = "📍 Egne enheder";
  const body = document.getElementById("levPanelBody");
  const _aabne = new Set();

  // Enhed-række — viser stationsnavn som undertekst
  function _enhedRaekke(e, stationer) {
    const uad = _erUAD(e);
    const st = stationer.find(s => s.id === e.stationId);
    const kats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
    // Vis underkategori-ikoner hvis enheden har underkategorier
    const underIkoner = kats.map(kid => {
      const k = EGNE_KATEGORIER.find(x => x.id === kid);
      return (k && k.foralderId) ? k.ikon : null;
    }).filter(Boolean).join(" ");
    const meta = [
      underIkoner || null,
      e.vognnummer ? e.vognnummer : null,
      st ? "🏠 " + st.navn : null,
      e.adresse && !st ? e.adresse : null
    ].filter(Boolean).join(" · ");
    return `
      <div class="lev-list-row" style="padding-left:20px;${uad ? "background:#fff5f5;" : ""}">
        <div class="lev-list-info">
          <span class="lev-list-navn" style="${uad ? "color:#e74c3c;" : ""}">${_esc(e.navn)}${uad ? " 🔴" : ""}</span>
          ${meta ? `<span class="lev-list-meta">${meta}</span>` : ""}
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0">
          <button class="lev-btn-secondary enhed-rediger-btn" data-id="${_esc(e.id)}" style="padding:4px 8px;font-size:12px">✏️</button>
          <button class="lev-btn-secondary enhed-slet-btn"   data-id="${_esc(e.id)}" style="padding:4px 8px;font-size:12px;color:#c0392b">🗑️</button>
        </div>
      </div>`;
  }

  function _enhedRenderAccordion(q) {
    q = (q || "").toLowerCase().trim();
    const data = _enhedData || [];
    const stationer = data.filter(e => e.type === "station");
    const alleEnheder = data.filter(e => e.type !== "station");
    let html = "";

    // ── Kategori-sektioner ───────────────────────────────────────────
    EGNE_KATEGORIER.forEach(kat => {
      const katOgBoern = new Set([kat.id, ...EGNE_KATEGORIER.filter(k => k.foralderId === kat.id).map(k => k.id)]);
      const enheder = alleEnheder.filter(e => {
        const kats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
        if (!kats.some(k => katOgBoern.has(k))) return false;
        if (!q) return true;
        const st = stationer.find(s => s.id === e.stationId);
        return (e.navn || "").toLowerCase().includes(q)
          || (e.vognnummer || "").toLowerCase().includes(q)
          || (e.kontakt || "").toLowerCase().includes(q)
          || (e.kontaktTilkald || "").toLowerCase().includes(q)
          || (st?.navn || "").toLowerCase().includes(q)
          || (e.adresse || "").toLowerCase().includes(q);
      });
      if (q && !enheder.length) return;

      const harUAD = enheder.some(e => _erUAD(e));
      const erAaben = _aabne.has(kat.id) || q;
      const pil = erAaben ? "▾" : "▸";

      html += `
        <div class="enhed-kat-header" data-katid="${_esc(kat.id)}"
          style="display:flex;align-items:center;justify-content:space-between;
                 padding:8px 12px;cursor:pointer;background:#f5f7fa;
                 border-bottom:1px solid #e0e6ef;user-select:none">
          <span style="font-weight:700;font-size:13px">
            ${kat.ikon} ${_esc(kat.navn)}
            ${harUAD ? `<span style="color:#e74c3c;font-size:11px;margin-left:4px">🔴 UAD</span>` : ""}
          </span>
          <span style="display:flex;align-items:center;gap:6px">
            ${enheder.length > 0
              ? `<span style="background:#2471a3;color:#fff;border-radius:10px;padding:1px 7px;font-size:11px">${enheder.length}</span>`
              : `<span style="color:#bbb;font-size:11px">ingen</span>`}
            <span style="font-size:11px;color:#888">${pil}</span>
          </span>
        </div>
        <div class="enhed-kat-body" data-katid="${_esc(kat.id)}"
          style="display:${erAaben ? "block" : "none"};border-bottom:2px solid #e0e6ef">
          ${enheder.length
            ? enheder.map(e => _enhedRaekke(e, stationer)).join("")
            : `<p class="lev-empty" style="margin:8px 20px;font-size:12px;color:#aaa">Ingen enheder i denne kategori</p>`}
        </div>`;
    });

    // ── Stationer-sektion ────────────────────────────────────────────
    const filtStationer = stationer.filter(st => {
      if (!q) return true;
      return (st.navn || "").toLowerCase().includes(q);
    });
    if (filtStationer.length > 0 || !q) {
      const erAaben = _aabne.has("__stationer__") || q;
      const pil = erAaben ? "▾" : "▸";
      html += `
        <div class="enhed-kat-header" data-katid="__stationer__"
          style="display:flex;align-items:center;justify-content:space-between;
                 padding:8px 12px;cursor:pointer;background:#f0f4f8;
                 border-bottom:1px solid #e0e6ef;user-select:none;margin-top:4px">
          <span style="font-weight:700;font-size:13px">🏠 Stationer</span>
          <span style="display:flex;align-items:center;gap:6px">
            ${filtStationer.length > 0
              ? `<span style="background:#27ae60;color:#fff;border-radius:10px;padding:1px 7px;font-size:11px">${filtStationer.length}</span>`
              : `<span style="color:#bbb;font-size:11px">ingen</span>`}
            <span style="font-size:11px;color:#888">${pil}</span>
          </span>
        </div>
        <div class="enhed-kat-body" data-katid="__stationer__"
          style="display:${erAaben ? "block" : "none"};border-bottom:2px solid #e0e6ef">
          ${filtStationer.length
            ? filtStationer.map(st => {
                const antalEnheder = alleEnheder.filter(e => e.stationId === st.id).length;
                const stEgne = st.kategorier?.length ? st.kategorier : (st.kategori ? [st.kategori] : []);
                const katIds = [...new Set([
                  ...alleEnheder
                    .filter(e => e.stationId === st.id)
                    .flatMap(e => e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : [])),
                  ...stEgne
                ])];
                const katIkoner = katIds.map(id => EGNE_KATEGORIER.find(k => k.id === id)?.ikon || "").filter(Boolean).join(" ");
                return `
                  <div class="lev-list-row" style="padding-left:12px">
                    <div class="lev-list-info">
                      <span class="lev-list-navn">🏠 ${_esc(st.navn)}</span>
                      <span class="lev-list-meta">${katIkoner}${st.adresse ? " · " + _esc(st.adresse) : ""}${antalEnheder ? " · " + antalEnheder + " enhed" + (antalEnheder !== 1 ? "er" : "") : ""}</span>
                    </div>
                    <div style="display:flex;gap:6px;flex-shrink:0">
                      <button class="lev-btn-secondary enhed-rediger-station-btn" data-id="${_esc(st.id)}" style="padding:4px 8px;font-size:12px">✏️</button>
                      <button class="lev-btn-secondary enhed-slet-btn" data-id="${_esc(st.id)}" style="padding:4px 8px;font-size:12px;color:#c0392b">🗑️</button>
                    </div>
                  </div>`;
              }).join("")
            : `<p class="lev-empty" style="margin:8px 12px;font-size:12px;color:#aaa">Ingen stationer oprettet</p>`}
        </div>`;
    }

    if (!html) html = `<p class="lev-empty" style="padding:16px;color:#aaa;font-size:13px">Ingen resultater</p>`;
    document.getElementById("enhedListeContainer").innerHTML = html;

    document.getElementById("enhedListeContainer").querySelectorAll(".enhed-kat-header").forEach(hdr => {
      hdr.addEventListener("click", e => {
        if (e.target.closest("button")) return;
        const kid  = hdr.dataset.katid;
        const bdy  = document.querySelector(`.enhed-kat-body[data-katid="${kid}"]`);
        const pil  = hdr.querySelector("span:last-child span:last-child");
        const aaben = bdy.style.display !== "none";
        bdy.style.display = aaben ? "none" : "block";
        if (pil) pil.textContent = aaben ? "▸" : "▾";
        if (aaben) _aabne.delete(kid); else _aabne.add(kid);
      });
    });
    document.getElementById("enhedListeContainer").querySelectorAll(".enhed-rediger-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        const enhed = _enhedData.find(e => e.id === btn.dataset.id);
        if (enhed) _enhedShowForm(enhed);
      });
    });
    document.getElementById("enhedListeContainer").querySelectorAll(".enhed-slet-btn").forEach(btn => {
      btn.addEventListener("click", () => _enhedSlet(btn.dataset.id));
    });
    document.getElementById("enhedListeContainer").querySelectorAll(".enhed-rediger-station-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        const st = _enhedData.find(e => e.id === btn.dataset.id);
        if (st) _enhedShowStationForm(st);
      });
    });
  }

    body.innerHTML = `
    <div class="lev-list-toolbar" style="flex-wrap:wrap;gap:6px">
      <button id="enhedNyStationBtn" class="lev-btn-secondary">+ Ny station</button>
      <button id="enhedNyBtn"        class="lev-btn-primary">+ Ny enhed</button>
      ${_levAktivRolle === "admin" ? `<button id="enhedNyKatBtn" class="lev-btn-secondary" style="color:#8e44ad;border-color:#8e44ad">⚙️ Kategorier</button>` : ""}
      <button id="enhedRefreshBtn"   class="lev-btn-secondary">↻ Opdater</button>
      <input id="enhedSoeg" type="search" placeholder="Søg navn, adresse…"
        style="flex:1;min-width:80px;padding:8px;font-size:13px;border:1px solid #ccc;border-radius:7px">
    </div>
    <div id="enhedListeContainer" class="lev-list-container" style="padding:0"></div>`;

  _enhedRenderAccordion("");

  document.getElementById("enhedSoeg").addEventListener("input", function() {
    _enhedRenderAccordion(this.value);
  });
  document.getElementById("enhedNyBtn").addEventListener("click", () => _enhedShowForm(null));
  document.getElementById("enhedNyStationBtn").addEventListener("click", () => _enhedShowStationForm(null));
  document.getElementById("enhedNyKatBtn")?.addEventListener("click", () => _katShowListe());
  document.getElementById("enhedRefreshBtn").addEventListener("click", async function() {
    const btn = this;
    btn.disabled = true; btn.textContent = "⏳ Opdaterer...";
    _enhedLoaded = false;
    await _enhedLoad();
    btn.textContent = "✅ Opdateret!";
    setTimeout(() => { _enhedShowListe(); }, 800);
  });
}

// ── Stationsformular ──────────────────────────────────────────────────────────
function _enhedShowStationForm(station) {
  document.getElementById("levPanelTitle").textContent = station ? "✏️ Rediger station" : "➕ Ny station";
  const body = document.getElementById("levPanelBody");
  // Stationens egne kategorier: materiel og kompetencer der står på stationen,
  // uden at der er en vogn eller en redder koblet på. De gør stationen synlig
  // i kategorilaget på linje med stationer der har enheder.
  const stValgteKat = station?.kategorier?.length ? station.kategorier
    : (station?.kategori ? [station.kategori] : []);
  const stKatCheckboxes = EGNE_KATEGORIER.map(k =>
    `<label style="display:flex;flex-direction:row;align-items:center;gap:8px;font-weight:400;cursor:pointer;margin-top:4px">
      <input type="checkbox" name="sf-kat" value="${k.id}" ${stValgteKat.includes(k.id) ? "checked" : ""}
        style="width:15px;height:15px;flex-shrink:0;margin:0">
      ${k.ikon} ${k.navn}
    </label>`
  ).join("");
  body.innerHTML = `
    <div class="lev-form">
      <button class="lev-tilbage-btn" id="efTilbage" style="margin-bottom:12px">← Tilbage til liste</button>
      <fieldset class="lev-fs">
        <legend>🏠 Station</legend>
        <label>Stationsnavn
          <input id="sf-navn" type="text" value="${_esc(station?.navn || "")}"
            placeholder="fx 102 Falck Næstved">
        </label>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>🧰 Materiel / kompetencer på stationen</legend>
        <div style="font-size:11px;color:#8a97a5;margin-bottom:4px;line-height:1.5">
          Sæt flueben i de kategorier stationen kan noget i, selv om der ikke er
          en vogn eller redder koblet på. Stationen bliver så synlig i de lag.
        </div>
        <div class="lev-kat-checkboxes">${stKatCheckboxes}</div>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>📍 Adresse</legend>
        <label>Søg adresse
          <input id="sf-adr-sok" type="text" value="${_esc(station?.adresse || "")}"
            placeholder="Skriv adresse og vælg fra listen..." autocomplete="off">
          <div id="sf-adr-liste" style="border:1px solid #ddd;border-radius:4px;background:#fff;max-height:140px;overflow-y:auto;display:none;font-size:12px"></div>
        </label>
        <input id="sf-lat" type="hidden" value="${station?.lat ?? ""}">
        <input id="sf-lon" type="hidden" value="${station?.lon ?? ""}">
        <div class="lev-row" style="margin-top:6px;gap:8px">
          <label class="lev-label-coord">Lat. <input id="sf-lat-vis" type="text" value="${station?.lat ?? ""}" placeholder="56.xxxx" style="font-size:12px"></label>
          <label class="lev-label-coord">Lon. <input id="sf-lon-vis" type="text" value="${station?.lon ?? ""}" placeholder="10.xxxx" style="font-size:12px"></label>
        </div>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>📞 Kontakt</legend>
        <label>Telefon (omstilling)
          <input id="sf-kontakt" type="text" value="${_esc(station?.kontakt || "")}" placeholder="fx 76 26 60 00">
        </label>
        <label style="margin-top:6px">Vagt / Tilkald
          <input id="sf-tilkald" type="text" value="${_esc(station?.kontaktTilkald || "")}" placeholder="nummeret der ringes til når en bil skal afsted">
        </label>
        <label>Bemærkning
          <input id="sf-bemaerk" type="text" value="${_esc(station?.bemærkning || "")}" placeholder="valgfri">
        </label>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>💬 Bemærkning pr. kategori</legend>
        <label>Kategori
          <select id="kbf-kat" style="padding:8px;border:1px solid #cdd5df;border-radius:6px;font-size:13px;width:100%;margin-top:4px"></select>
        </label>
        <div style="font-size:11px;color:#8a97a5;margin-top:6px;line-height:1.5">
          Teksten hører til stationen og vises kun i det valgte kategorilag.
          Den følger <b>ikke</b> med, hvis en vogn flyttes til en anden station —
          brug bemærkningen på vognen til det der hører til vognen selv.
        </div>
        <label style="margin-top:6px">Tekst
          <textarea id="kbf-tekst" class="lev-textarea" rows="3"
            placeholder="fx hvem der ringes til ved tilkald, og hvad backup er"></textarea>
        </label>
        <div id="kbf-info" style="font-size:11px;color:#8a97a5;min-height:14px;margin-top:4px"></div>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>🔗 Link</legend>
        <div id="sf-links"></div>
        <button type="button" id="sf-link-add" class="lev-btn-add">+ Tilføj link</button>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>☠️ Døde dyr</legend>
        <label class="lev-kat-check-label" style="font-size:12px">
          <input id="sf-fryser" type="checkbox" ${station?.dyrFryser ? "checked" : ""}>
          🧊 Fryser (råvildt og mindre dyr)
        </label>
        <label class="lev-kat-check-label" style="font-size:12px;margin-top:4px">
          <input id="sf-kadaver" type="checkbox" ${station?.dyrKadaver ? "checked" : ""}>
          📦 Kadaverboks (større dyr)
        </label>
        <label class="lev-kat-check-label" style="font-size:12px;margin-top:4px">
          <input id="sf-ekstern" type="checkbox" ${station?.dyrEkstern ? "checked" : ""}>
          📍 Ekstern modtager
        </label>
        <label style="margin-top:6px">Vejledende tekst
          <textarea id="sf-dyrtekst" class="lev-textarea" rows="3"
            placeholder="fx portkode, åbningstider, hvem der kontaktes">${_esc(station?.dyrTekst || "")}</textarea>
        </label>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>🎨 Prioritetsområder</legend>
        <label>Kategori
          <select id="pf-kat" style="padding:8px;border:1px solid #cdd5df;border-radius:6px;font-size:13px;width:100%;margin-top:4px"></select>
        </label>
        <div style="font-size:11px;color:#8a97a5;margin-top:6px;line-height:1.5">
          Postnumre adskilt af komma eller mellemrum. Intervaller udfoldes:
          <b>4700-4736</b> bliver til alle numre imellem.
        </div>
        <label style="margin-top:6px">🟢 1. prioritet
          <textarea id="pf-p1" class="lev-textarea" rows="3" placeholder="fx 4700-4736, 4750"></textarea>
        </label>
        <label style="margin-top:6px">🟡 2. prioritet
          <textarea id="pf-p2" class="lev-textarea" rows="2" placeholder="valgfri"></textarea>
        </label>
        <label style="margin-top:6px">🟣 3. prioritet
          <textarea id="pf-p3" class="lev-textarea" rows="2" placeholder="valgfri"></textarea>
        </label>
        <div id="pf-info" style="font-size:11px;color:#8a97a5;min-height:14px;margin-top:4px"></div>
      </fieldset>
      <div class="lev-form-footer">
        <button id="sf-gem" class="lev-btn-primary">💾 Gem station</button>
        ${station ? `<button id="sf-slet" class="lev-btn-danger">🗑️ Slet</button>` : ""}
      </div>
      <div id="sf-status" style="font-size:12px;color:#27ae60;min-height:18px;padding:4px 0"></div>
    </div>`;

  const adrInput = document.getElementById("sf-adr-sok");
  const adrListe = document.getElementById("sf-adr-liste");
  const latVis   = document.getElementById("sf-lat-vis");
  const lonVis   = document.getElementById("sf-lon-vis");
  const latHid   = document.getElementById("sf-lat");
  const lonHid   = document.getElementById("sf-lon");
  latVis.addEventListener("input", () => latHid.value = latVis.value);
  lonVis.addEventListener("input", () => lonHid.value = lonVis.value);
  _levBindAdrSoeg(adrInput, adrListe, 6, "ef-adr-item", res => {
    latHid.value = res.lat; lonHid.value = res.lon;
    latVis.value = res.lat.toFixed(6);
    lonVis.value = res.lon.toFixed(6);
  });
  _linkBindRows("sf", station);
  _prioFormBind(station);
  _katBemFormBind(station);

  document.getElementById("efTilbage").addEventListener("click", _enhedShowListe);
  document.getElementById("sf-gem").addEventListener("click", () => _enhedGemStation(station?.id || null));
  document.getElementById("sf-slet")?.addEventListener("click", () => _enhedSlet(station.id));
}

// Prioritetsfelterne i stationsformularen. Hele sættet holdes i _prioFormData
// mens du redigerer, så du kan skifte mellem kategorier uden at gemme imellem.
let _prioFormData = null;
let _prioFormKat  = null;

function _prioFormBind(station, erEnhed) {
  const vaelger = document.getElementById("pf-kat");
  if (!vaelger) return;
  // På en enhed følger listen de flueben der er sat i formularen lige nu —
  // ikke det der stod da formularen blev åbnet. Ellers ville en ny enhed
  // vise stationskategorierne, fordi den endnu ikke har nogen.
  const katListe = () => {
    if (!erEnhed) return _prioKategorier(null);
    const valgte = Array.from(document.querySelectorAll('input[name="ef-kat"]:checked'))
      .map(el => el.value);
    return EGNE_KATEGORIER.filter(k => valgte.includes(k.id));
  };

  // Dyb kopi, så annullering ikke ændrer det indlæste data
  _prioFormData = { "1": {}, "2": {}, "3": {} };
  ["1", "2", "3"].forEach(n => {
    const kilde = station?.prioPnr?.[n] || {};
    Object.keys(kilde).forEach(k => {
      _prioFormData[n][k] = (kilde[k] || []).map(String);
    });
  });
  _prioFormKat = null;

  function optioner() {
    return katListe().map(k => {
      const antal = ["1", "2", "3"]
        .reduce((s, n) => s + ((_prioFormData[n][k.id] || []).length), 0);
      return `<option value="${_esc(k.id)}" ${k.id === _prioFormKat ? "selected" : ""}>`
        + `${k.ikon} ${_esc(k.navn)}${antal ? " ✓ (" + antal + ")" : ""}</option>`;
    }).join("");
  }

  function visKat(katId) {
    _prioFormKat = katId;
    ["1", "2", "3"].forEach(n => {
      const felt = document.getElementById("pf-p" + n);
      if (felt) felt.value = (_prioFormData[n][katId] || []).join(", ");
    });
    const info = document.getElementById("pf-info");
    const kat  = EGNE_KATEGORIER.find(k => k.id === katId);
    if (info && kat) info.textContent = "Redigerer områder for " + kat.navn + ".";
  }

  // Eksponer genopbygning, så kategori-fluebenene kan kalde den
  _prioFormOpdaterVaelger = function() {
    const liste = katListe();
    if (!liste.length) {
      vaelger.innerHTML = `<option value="">Vælg først en kategori ovenfor</option>`;
      ["1", "2", "3"].forEach(n => {
        const felt = document.getElementById("pf-p" + n);
        if (felt) { felt.value = ""; felt.disabled = true; }
      });
      _prioFormKat = null;
      return;
    }
    ["1", "2", "3"].forEach(n => {
      const felt = document.getElementById("pf-p" + n);
      if (felt) felt.disabled = false;
    });
    const beholdt = liste.some(k => k.id === _prioFormKat) ? _prioFormKat : liste[0].id;
    _prioFormKat = beholdt;
    vaelger.innerHTML = optioner();
    vaelger.value = beholdt;
    visKat(beholdt);
  };

  vaelger.addEventListener("change", () => {
    _prioFormGem();          // gem den kategori vi forlader
    const ny = vaelger.value;
    vaelger.innerHTML = optioner();   // opdater fluebenene
    vaelger.value = ny;
    visKat(ny);
  });

  _prioFormOpdaterVaelger();   // fyld vælgeren fra start
}

// Genopbygger kategorivalget i enhedsformularen efter ændrede flueben.
// _prioFormData røres ikke, så allerede tastede områder bevares selv om
// en kategori midlertidigt fravaelges.
let _prioFormOpdaterVaelger = function() {};

// Skriver de tre tekstfelter tilbage i _prioFormData for den viste kategori
function _prioFormGem() {
  if (!_prioFormData || !_prioFormKat) return;
  ["1", "2", "3"].forEach(n => {
    const felt = document.getElementById("pf-p" + n);
    if (!felt) return;
    const numre = _prioParseInput(felt.value);
    if (numre.length) _prioFormData[n][_prioFormKat] = numre;
    else              delete _prioFormData[n][_prioFormKat];
  });
}

// ── BEMÆRKNING PR. KATEGORI (stationsformular) ────────────────
// Samme betjening som prioritetsområderne: én vælger og ét felt, hvor den
// viste kategori skrives tilbage i _katBemFormData inden vi skifter væk.
// Alle kategorier kan vælges — også dem der ikke kører fra en station,
// så døde dyr og drift fra hjem også kan få en tekst.
let _katBemFormData = {};
let _katBemFormKat  = null;

function _katBemFormBind(station) {
  const vaelger = document.getElementById("kbf-kat");
  const felt    = document.getElementById("kbf-tekst");
  if (!vaelger || !felt) return;

  // Kopi, så en afbrudt redigering ikke ændrer det indlæste data
  _katBemFormData = {};
  const kilde = station?.katBemærkning || {};
  Object.keys(kilde).forEach(k => {
    const t = String(kilde[k] || "").trim();
    if (t) _katBemFormData[k] = t;
  });
  _katBemFormKat = null;

  function optioner() {
    return EGNE_KATEGORIER.map(k =>
      `<option value="${_esc(k.id)}">${k.ikon} ${_esc(k.navn)}`
      + `${_katBemFormData[k.id] ? " ✓" : ""}</option>`
    ).join("");
  }

  function visKat(katId) {
    _katBemFormKat = katId;
    felt.value = _katBemFormData[katId] || "";
    const info = document.getElementById("kbf-info");
    const kat  = EGNE_KATEGORIER.find(k => k.id === katId);
    if (info) info.textContent = kat ? "Vises i laget " + kat.navn + "." : "";
  }

  vaelger.addEventListener("change", () => {
    _katBemFormGem();                 // gem den kategori vi forlader
    const ny = vaelger.value;
    vaelger.innerHTML = optioner();   // opdater fluebenene
    vaelger.value = ny;
    visKat(ny);
  });

  if (!EGNE_KATEGORIER.length) {
    vaelger.innerHTML = `<option value="">Ingen kategorier</option>`;
    felt.disabled = true;
    return;
  }
  felt.disabled = false;
  vaelger.innerHTML = optioner();
  vaelger.value = EGNE_KATEGORIER[0].id;
  visKat(EGNE_KATEGORIER[0].id);
}

// Skriver tekstfeltet tilbage i _katBemFormData for den viste kategori
function _katBemFormGem() {
  if (!_katBemFormKat) return;
  const felt = document.getElementById("kbf-tekst");
  if (!felt) return;
  const t = felt.value.trim();
  if (t) _katBemFormData[_katBemFormKat] = t;
  else   delete _katBemFormData[_katBemFormKat];
}

// ── Gem station ───────────────────────────────────────────────────────────────
async function _enhedGemStation(existingId) {
  const navn    = document.getElementById("sf-navn").value.trim();
  const adresse = document.getElementById("sf-adr-sok").value.trim();
  const lat     = parseFloat(document.getElementById("sf-lat").value) || null;
  const lon     = parseFloat(document.getElementById("sf-lon").value) || null;
  const kontakt = document.getElementById("sf-kontakt").value.trim();
  const tilkald = document.getElementById("sf-tilkald")?.value.trim() || "";
  const bemærk  = document.getElementById("sf-bemaerk").value.trim();
  const links     = _linkLaesRows("sf-links");
  const dyrFryser  = !!document.getElementById("sf-fryser")?.checked;
  const dyrKadaver = !!document.getElementById("sf-kadaver")?.checked;
  const dyrEkstern = !!document.getElementById("sf-ekstern")?.checked;
  const dyrTekst   = document.getElementById("sf-dyrtekst")?.value.trim() || "";
  const status  = document.getElementById("sf-status");
  _prioFormGem();  // få den viste kategori med inden vi sender
  const prioPnr = _prioFormData || undefined;
  _katBemFormGem();
  const katBemærkning = _katBemFormData || {};
  const kategorier = Array.from(document.querySelectorAll('input[name="sf-kat"]:checked'))
    .map(el => el.value);
  if (!navn) { status.style.color = "#c0392b"; status.textContent = "Stationsnavn er påkrævet."; return; }
  const gemBtn = document.getElementById("sf-gem");
  gemBtn.disabled = true; gemBtn.textContent = "⏳ Gemmer...";
  try {
    const resp = await _levSpFetch("/enheder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: existingId, type: "station", navn, lat, lon, adresse, kategorier,
        kontakt, kontaktTilkald: tilkald, bemærkning: bemærk, links, prioPnr,
        katBemærkning,
        dyrFryser, dyrKadaver, dyrEkstern, dyrTekst })
    });
    if (!resp.ok) throw new Error("Gem fejlede");
    status.style.color = "#27ae60"; status.textContent = "✅ Gemt!";
    await _enhedLoad();
    setTimeout(_enhedShowListe, 800);
  } catch(e) {
    status.style.color = "#c0392b"; status.textContent = "Fejl: " + e.message;
    gemBtn.disabled = false; gemBtn.textContent = "💾 Gem station";
  }
}

// ── Enhedsformular ────────────────────────────────────────────────────────────
function _enhedShowForm(enhed) {
  document.getElementById("levPanelTitle").textContent = enhed ? "✏️ Rediger enhed" : "➕ Ny enhed";
  const body = document.getElementById("levPanelBody");
  const valgteKat = enhed?.kategorier?.length ? enhed.kategorier : (enhed?.kategori ? [enhed.kategori] : []);
  const katCheckboxes = EGNE_KATEGORIER.map(k =>
    `<label style="display:flex;flex-direction:row;align-items:center;gap:8px;font-weight:400;cursor:pointer;margin-top:4px">
      <input type="checkbox" name="ef-kat" value="${k.id}" ${valgteKat.includes(k.id) ? "checked" : ""}
        style="width:15px;height:15px;flex-shrink:0;margin:0">
      ${k.ikon} ${k.navn}
    </label>`
  ).join("");
  const stationer = (_enhedData || []).filter(e => e.type === "station");
  const stationsOptions = stationer.map(s =>
    `<option value="${_esc(s.id)}" ${enhed?.stationId === s.id ? "selected" : ""}>${_esc(s.navn)}</option>`
  ).join("");

  body.innerHTML = `
    <div class="lev-form">
      <button class="lev-tilbage-btn" id="efTilbage" style="margin-bottom:12px">← Tilbage til liste</button>
      <fieldset class="lev-fs">
        <legend>📋 Basisoplysninger</legend>
        <label>Navn
          <input id="ef-navn" type="text" value="${_esc(enhed?.navn || "")}" placeholder="fx 8681 TMA Næstved">
        </label>
        <label style="margin-top:6px">Vognnummer
          <input id="ef-vognnummer" type="text" value="${_esc(enhed?.vognnummer || "")}" placeholder="fx 8681">
        </label>
        <div style="margin-top:8px">
          <div style="font-size:11.5px;font-weight:600;color:#5a6a7a;margin-bottom:4px">Station</div>
          <div style="display:flex;gap:6px;align-items:center">
            <select id="ef-stationid" style="flex:1;padding:8px;border:1px solid #cdd5df;border-radius:6px;font-size:13px">
              <option value="">— Ingen station —</option>
              ${stationsOptions}
            </select>
            <button type="button" id="ef-ny-station-btn"
              style="white-space:nowrap;padding:8px 10px;background:#f0f4f8;border:1px solid #cdd5df;
                     border-radius:6px;font-size:12px;cursor:pointer;color:#2471a3">+ Ny</button>
          </div>
          <div id="ef-ny-station-felt" style="display:none;margin-top:8px;padding:10px;background:#f8fafc;border:1px solid #cdd5df;border-radius:6px">
            <div style="font-size:12px;font-weight:600;color:#5a6a7a;margin-bottom:6px">🏠 Ny station</div>
            <input id="ef-ny-station-navn" type="text" placeholder="fx 423 Falck Fredericia"
              style="width:100%;padding:7px;border:1px solid #cdd5df;border-radius:6px;font-size:13px;box-sizing:border-box;margin-bottom:6px">
            <input id="ef-ny-station-adr" type="text" placeholder="Søg adresse..."
              style="width:100%;padding:7px;border:1px solid #cdd5df;border-radius:6px;font-size:12px;box-sizing:border-box" autocomplete="off">
            <div id="ef-ny-station-adr-liste" style="border:1px solid #ddd;border-radius:4px;background:#fff;max-height:120px;overflow-y:auto;display:none;font-size:12px"></div>
            <input id="ef-ny-station-lat" type="hidden">
            <input id="ef-ny-station-lon" type="hidden">
            <div id="ef-ny-station-adr-valgt" style="font-size:11px;color:#27ae60;min-height:14px;margin-top:3px"></div>
            <div style="display:flex;gap:6px;margin-top:6px">
              <button type="button" id="ef-ny-station-gem"
                style="flex:1;padding:7px;background:#27ae60;color:#fff;border:none;border-radius:6px;font-size:12px;cursor:pointer">Opret</button>
              <button type="button" id="ef-ny-station-annuller"
                style="padding:7px 10px;background:#f5f7fa;border:1px solid #cdd5df;border-radius:6px;font-size:12px;cursor:pointer">✕</button>
            </div>
          </div>
        </div>
        <div class="lev-form-label" style="margin-top:10px">Kategorier / kompetencer</div>
        <div style="display:flex;flex-direction:column;gap:2px;padding:8px;border:1px solid #ccc;border-radius:6px;font-size:13px">
          ${katCheckboxes}
        </div>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>📍 Adresse (hvis afviger fra station)</legend>
        <label>Søg adresse
          <input id="ef-adr-sok" type="text" value="${_esc(enhed?.adresse || "")}"
            placeholder="Skriv adresse og vælg fra listen..." autocomplete="off">
          <div id="ef-adr-liste" style="border:1px solid #ddd;border-radius:4px;background:#fff;max-height:140px;overflow-y:auto;display:none;font-size:12px"></div>
        </label>
        <input id="ef-lat" type="hidden" value="${enhed?.lat ?? ""}">
        <input id="ef-lon" type="hidden" value="${enhed?.lon ?? ""}">
        <div class="lev-row" style="margin-top:6px;gap:8px">
          <label class="lev-label-coord">Lat. <input id="ef-lat-vis" type="text" value="${enhed?.lat ?? ""}" placeholder="56.xxxx" style="font-size:12px"></label>
          <label class="lev-label-coord">Lon. <input id="ef-lon-vis" type="text" value="${enhed?.lon ?? ""}" placeholder="10.xxxx" style="font-size:12px"></label>
        </div>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>📞 Kontakt</legend>
        <label>Telefon (bilens)
          <input id="ef-kontakt" type="text" value="${_esc(enhed?.kontakt || "")}" placeholder="fx 76 26 60 00">
        </label>
        <label style="margin-top:6px">Vagt / Tilkald
          <input id="ef-tilkald" type="text" value="${_esc(enhed?.kontaktTilkald || "")}" placeholder="ofte et andet nummer end bilens">
        </label>
        <label>Bemærkning
          <input id="ef-bemaerk" type="text" value="${_esc(enhed?.bemærkning || "")}" placeholder="valgfri">
        </label>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>🔗 Link</legend>
        <div id="ef-links"></div>
        <button type="button" id="ef-link-add" class="lev-btn-add">+ Tilføj link</button>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>☠️ Døde dyr</legend>
        <label class="lev-kat-check-label" style="font-size:12px">
          <input id="ef-fryser" type="checkbox" ${enhed?.dyrFryser ? "checked" : ""}>
          🧊 Fryser (råvildt og mindre dyr)
        </label>
        <label class="lev-kat-check-label" style="font-size:12px;margin-top:4px">
          <input id="ef-kadaver" type="checkbox" ${enhed?.dyrKadaver ? "checked" : ""}>
          📦 Kadaverboks (større dyr)
        </label>
        <label class="lev-kat-check-label" style="font-size:12px;margin-top:4px">
          <input id="ef-ekstern" type="checkbox" ${enhed?.dyrEkstern ? "checked" : ""}>
          📍 Ekstern modtager
        </label>
        <label style="margin-top:6px">Vejledende tekst
          <textarea id="ef-dyrtekst" class="lev-textarea" rows="3"
            placeholder="fx portkode, åbningstider, hvem der kontaktes">${_esc(enhed?.dyrTekst || "")}</textarea>
        </label>
      </fieldset>
      <fieldset class="lev-fs">
        <legend>🎨 Prioritetsområder</legend>
        <label>Kategori
          <select id="pf-kat" style="padding:8px;border:1px solid #cdd5df;border-radius:6px;font-size:13px;width:100%;margin-top:4px"></select>
        </label>
        <div style="font-size:11px;color:#8a97a5;margin-top:6px;line-height:1.5">
          Postnumre adskilt af komma eller mellemrum. Intervaller udfoldes:
          <b>4700-4736</b> bliver til alle numre imellem.
        </div>
        <label style="margin-top:6px">🟢 1. prioritet
          <textarea id="pf-p1" class="lev-textarea" rows="3" placeholder="fx 4700-4736, 4750"></textarea>
        </label>
        <label style="margin-top:6px">🟡 2. prioritet
          <textarea id="pf-p2" class="lev-textarea" rows="2" placeholder="valgfri"></textarea>
        </label>
        <label style="margin-top:6px">🟣 3. prioritet
          <textarea id="pf-p3" class="lev-textarea" rows="2" placeholder="valgfri"></textarea>
        </label>
        <div id="pf-info" style="font-size:11px;color:#8a97a5;min-height:14px;margin-top:4px"></div>
      </fieldset>
      <fieldset class="lev-fs" id="ef-foto-boks" data-billeder="${_esc(JSON.stringify(_levVognBilleder(enhed || {})))}">
        <legend>📷 Foto</legend>
        <div class="lev-vogn-foto-wrap">
          <div class="lev-vogn-galleri" style="display:flex;flex-wrap:wrap;gap:6px"></div>
          <div class="lev-vogn-foto-btns">
            <label class="lev-btn-add lev-file-label" style="cursor:pointer">
              📷 Tilføj foto <input type="file" id="ef-foto" accept="image/*" multiple style="display:none">
            </label>
          </div>
        </div>
        <div id="ef-foto-status" style="font-size:11px;color:#8a97a5;min-height:14px;margin-top:4px"></div>
      </fieldset>
      <div class="lev-form-footer">
        <button id="ef-gem" class="lev-btn-primary">💾 Gem</button>
        ${enhed ? `<button id="ef-slet" class="lev-btn-danger">🗑️ Slet</button>` : ""}
      </div>
      <div id="ef-status" style="font-size:12px;color:#27ae60;min-height:18px;padding:4px 0"></div>
    </div>`;

  _enhedBindFoto();

  const adrInput = document.getElementById("ef-adr-sok");
  const adrListe = document.getElementById("ef-adr-liste");
  const latVis   = document.getElementById("ef-lat-vis");
  const lonVis   = document.getElementById("ef-lon-vis");
  const latHid   = document.getElementById("ef-lat");
  const lonHid   = document.getElementById("ef-lon");
  latVis.addEventListener("input", () => latHid.value = latVis.value);
  lonVis.addEventListener("input", () => lonHid.value = lonVis.value);
  _levBindAdrSoeg(adrInput, adrListe, 6, "ef-adr-item", res => {
    latHid.value = res.lat; lonHid.value = res.lon;
    latVis.value = res.lat.toFixed(6);
    lonVis.value = res.lon.toFixed(6);
  });

  const nyStationBtn      = document.getElementById("ef-ny-station-btn");
  const nyStationFelt     = document.getElementById("ef-ny-station-felt");
  const nyStationNavn     = document.getElementById("ef-ny-station-navn");
  const nyStationGem      = document.getElementById("ef-ny-station-gem");
  const nyStationAnnuller = document.getElementById("ef-ny-station-annuller");
  const stationSelect     = document.getElementById("ef-stationid");

  // Autofyld adresse og koordinater fra valgt station
  stationSelect.addEventListener("change", () => {
    const st = (_enhedData || []).find(s => s.id === stationSelect.value);
    if (!st) return;
    if (st.adresse) document.getElementById("ef-adr-sok").value = st.adresse;
    if (st.lat != null) {
      document.getElementById("ef-lat").value     = st.lat;
      document.getElementById("ef-lat-vis").value = Number(st.lat).toFixed(6);
    }
    if (st.lon != null) {
      document.getElementById("ef-lon").value     = st.lon;
      document.getElementById("ef-lon-vis").value = Number(st.lon).toFixed(6);
    }
  });

  // DAWA-søgning til ny station
  const nyStationAdrInput  = document.getElementById("ef-ny-station-adr");
  const nyStationAdrListe  = document.getElementById("ef-ny-station-adr-liste");
  const nyStationLatHid    = document.getElementById("ef-ny-station-lat");
  const nyStationLonHid    = document.getElementById("ef-ny-station-lon");
  const nyStationAdrValgt  = document.getElementById("ef-ny-station-adr-valgt");
  _levBindAdrSoeg(nyStationAdrInput, nyStationAdrListe, 5, "ef-adr-item", res => {
    nyStationLatHid.value = res.lat;
    nyStationLonHid.value = res.lon;
    nyStationAdrValgt.textContent = "✅ " + res.tekst;
  });

  nyStationBtn.addEventListener("click", () => {
    nyStationFelt.style.display = "block";
    nyStationNavn.focus();
  });
  nyStationAnnuller.addEventListener("click", () => {
    nyStationFelt.style.display = "none";
    nyStationNavn.value = "";
    nyStationAdrInput.value = "";
    nyStationLatHid.value = ""; nyStationLonHid.value = "";
    nyStationAdrValgt.textContent = "";
  });
  nyStationGem.addEventListener("click", async () => {
    const stNavn = nyStationNavn.value.trim();
    const stAdr  = nyStationAdrInput.value.trim();
    const stLat  = parseFloat(nyStationLatHid.value) || null;
    const stLon  = parseFloat(nyStationLonHid.value) || null;
    if (!stNavn) { nyStationNavn.focus(); return; }
    nyStationGem.disabled = true; nyStationGem.textContent = "⏳";
    try {
      const resp = await _levSpFetch("/enheder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "station", navn: stNavn, adresse: stAdr, lat: stLat, lon: stLon })
      });
      if (!resp.ok) throw new Error("Fejl");
      await _enhedLoad();
      const nyStation = (_enhedData || []).find(e => e.type === "station" && e.navn === stNavn);
      if (nyStation) {
        const opt = document.createElement("option");
        opt.value = nyStation.id; opt.textContent = nyStation.navn; opt.selected = true;
        stationSelect.appendChild(opt);
        // Autofyld enhedens adresse fra den nye station
        if (stAdr) document.getElementById("ef-adr-sok").value = stAdr;
        if (stLat) { document.getElementById("ef-lat").value = stLat; document.getElementById("ef-lat-vis").value = stLat.toFixed(6); }
        if (stLon) { document.getElementById("ef-lon").value = stLon; document.getElementById("ef-lon-vis").value = stLon.toFixed(6); }
      }
      nyStationFelt.style.display = "none";
      nyStationNavn.value = ""; nyStationAdrInput.value = "";
      nyStationLatHid.value = ""; nyStationLonHid.value = "";
      nyStationAdrValgt.textContent = "";
      nyStationGem.disabled = false; nyStationGem.textContent = "Opret";
    } catch(e) {
      alert("Kunne ikke oprette station: " + e.message);
      nyStationGem.disabled = false; nyStationGem.textContent = "Opret";
    }
  });

  document.getElementById("efTilbage").addEventListener("click", _enhedShowListe);
  _linkBindRows("ef", enhed);
  _prioFormBind(enhed, true);

  // Skifter man kategori, skal prioritetsvælgeren følge med
  document.querySelectorAll('input[name="ef-kat"]').forEach(cb => {
    cb.addEventListener("change", () => {
      _prioFormGem();          // behold det tastede for den viste kategori
      _prioFormOpdaterVaelger();
    });
  });

  document.getElementById("ef-gem").addEventListener("click", () => _enhedGem(enhed?.id || null));
  document.getElementById("ef-slet")?.addEventListener("click", () => _enhedSlet(enhed.id));
}

// ── Gem enhed ─────────────────────────────────────────────────────────────────
async function _enhedGem(existingId) {
  const navn       = document.getElementById("ef-navn").value.trim();
  const vognnummer = document.getElementById("ef-vognnummer")?.value.trim() || null;
  const stationId  = document.getElementById("ef-stationid")?.value.trim() || null;
  const kategorier = Array.from(document.querySelectorAll('input[name="ef-kat"]:checked')).map(el => el.value);
  const adresse    = document.getElementById("ef-adr-sok").value.trim();
  const lat        = parseFloat(document.getElementById("ef-lat").value) || null;
  const lon        = parseFloat(document.getElementById("ef-lon").value) || null;
  const kontakt    = document.getElementById("ef-kontakt").value.trim();
  const tilkald    = document.getElementById("ef-tilkald")?.value.trim() || "";
  // Fotos: første billede vises først; hele listen gemmes
  const billeder   = _levVognBillederIRow(document.getElementById("ef-foto-boks") || document.createElement("div"));
  const billede    = billeder[0] || "";
  const bemærk     = document.getElementById("ef-bemaerk").value.trim();
  const links      = _linkLaesRows("ef-links");
  const dyrFryser  = !!document.getElementById("ef-fryser")?.checked;
  const dyrKadaver = !!document.getElementById("ef-kadaver")?.checked;
  const dyrEkstern = !!document.getElementById("ef-ekstern")?.checked;
  const dyrTekst   = document.getElementById("ef-dyrtekst")?.value.trim() || "";
  _prioFormGem();
  const prioPnr    = _prioFormData || undefined;
  const status     = document.getElementById("ef-status");

  if (!navn) { status.style.color = "#c0392b"; status.textContent = "Navn er påkrævet."; return; }
  if (!kategorier.length) { status.style.color = "#c0392b"; status.textContent = "Vælg mindst én kategori."; return; }
  // Tjek om nogen valgt kategori kræver station (styres af SharePoint-data)
  const kraeverStation = kategorier.some(k =>
    (EGNE_KATEGORIER.find(kat => kat.id === k)?.kraeverStation === true)
  );
  if (kraeverStation && !stationId) { status.style.color = "#c0392b"; status.textContent = "Denne kategori kræver en station — vælg eller opret en."; return; }

  if (!existingId && _enhedData?.length) {
    const dup = _enhedData.filter(e => e.type !== "station" && (e.navn || "").toLowerCase() === navn.toLowerCase());
    if (dup.length && !confirm(`"${navn}" findes allerede.\n\nVil du oprette den alligevel?`)) return;
  }

  const gemBtn = document.getElementById("ef-gem");
  gemBtn.disabled = true; gemBtn.textContent = "⏳ Gemmer...";
  try {
    const resp = await _levSpFetch("/enheder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: existingId, navn,
        vognnummer: vognnummer || undefined,
        stationId:  stationId  || undefined,
        kategorier,
        // Bevar eksisterende koordinater hvis ingen nye er indtastet
        lat:      lat  != null ? lat  : (existingId ? undefined : null),
        lon:      lon  != null ? lon  : (existingId ? undefined : null),
        adresse:  adresse || (existingId ? undefined : ""),
        kontakt,
        kontaktTilkald: tilkald,
        billede,
        // Kun når fotoboksen findes, så andre gem-veje ikke rydder billederne
        ...(document.getElementById("ef-foto-boks") ? { billeder } : {}),
        bemærkning: bemærk,
        links,
        dyrFryser, dyrKadaver, dyrEkstern, dyrTekst, prioPnr
      })
    });
    if (!resp.ok) throw new Error("Gem fejlede");
    const gemSvar = await resp.clone().json().catch(() => ({}));
    if (gemSvar.advarsel) alert(gemSvar.advarsel);
    status.style.color = "#27ae60"; status.textContent = "✅ Gemt!";
    await _enhedLoad();
    setTimeout(_enhedShowListe, 800);
  } catch(e) {
    status.style.color = "#c0392b"; status.textContent = "Fejl: " + e.message;
    gemBtn.disabled = false; gemBtn.textContent = "💾 Gem";
  }
}

// ── Bagudkompatibel vogn-række (bruges ikke aktivt i ny formular) ─────────────
function _enhedAppendVognRow(container, v = {}) {
  const div = document.createElement("div");
  div.className = "lev-vogn-row";
  div.dataset.id = v.id || "evogn-" + Date.now();
  div.innerHTML = `<div class="lev-row lev-row-header">
    <label class="lev-label-grow" style="font-weight:700;font-size:13px">
      Vognnummer <input type="text" class="ev-nummer" value="${_esc(v.nummer || v.vognnummer || "")}" placeholder="fx 7088" style="font-weight:700">
    </label>
    <button type="button" class="lev-slet-row-btn">✕</button>
  </div>`;
  container.appendChild(div);
  div.querySelector(".lev-slet-row-btn").addEventListener("click", () => div.remove());
}

async function _enhedSlet(id) {
  if (!confirm("Slet denne station? Alle vogne slettes også.")) return;
  try {
    const resp = await _levSpFetch(`/enheder/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!resp.ok) throw new Error("Slet fejlede");
    await _enhedLoad();
    _enhedShowListe();
  } catch(e) {
    alert("Fejl ved sletning: " + e.message);
  }
}
// ── KATEGORI ADMIN ────────────────────────────────────────────────────────────
function _katShowListe() {
  document.getElementById("levPanelTitle").textContent = "⚙️ Kategorier";
  const body = document.getElementById("levPanelBody");

  function _katRaekke(k) {
    return `
      <div class="lev-list-row">
        <div class="lev-list-info">
          <span class="lev-list-navn">${k.ikon || "?"} ${_esc(k.navn)}</span>
          <span class="lev-list-meta">${k.kraeverStation ? "🏠 Kræver station" : "📍 Hjemadresse"} · sortering: ${k.sortering ?? "?"}</span>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0">
          <button class="lev-btn-secondary kat-rediger-btn" data-id="${_esc(k.id)}" style="padding:4px 8px;font-size:12px">✏️</button>
          <button class="lev-btn-secondary kat-slet-btn"   data-id="${_esc(k.id)}" style="padding:4px 8px;font-size:12px;color:#c0392b">🗑️</button>
        </div>
      </div>`;
  }

  body.innerHTML = `
    <div class="lev-list-toolbar" style="flex-wrap:wrap;gap:6px">
      <button id="katTilbage"  class="lev-btn-secondary">← Tilbage</button>
      <button id="katNyBtn"    class="lev-btn-primary">+ Ny kategori</button>
    </div>
    <div id="katListeContainer" class="lev-list-container" style="padding:0">
      ${EGNE_KATEGORIER.map(_katRaekke).join("")}
    </div>`;

  document.getElementById("katTilbage").addEventListener("click", _enhedShowListe);
  document.getElementById("katNyBtn").addEventListener("click", () => _katShowForm(null));

  body.querySelectorAll(".kat-rediger-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const kat = EGNE_KATEGORIER.find(k => k.id === btn.dataset.id);
      if (kat) _katShowForm(kat);
    });
  });
  body.querySelectorAll(".kat-slet-btn").forEach(btn => {
    btn.addEventListener("click", () => _katSlet(btn.dataset.id));
  });
}

function _katShowForm(kat) {
  document.getElementById("levPanelTitle").textContent = kat ? "✏️ Rediger kategori" : "➕ Ny kategori";
  const body = document.getElementById("levPanelBody");

  body.innerHTML = `
    <div class="lev-form">
      <button class="lev-tilbage-btn" id="katTilbage2" style="margin-bottom:12px">← Tilbage til kategorier</button>
      <fieldset class="lev-fs">
        <legend>⚙️ Kategori</legend>
        <label>ID (unikt, ingen mellemrum)
          <input id="kat-id" type="text" value="${_esc(kat?.id || "")}"
            placeholder="fx tma_vogn" ${kat ? "readonly style=\"background:#f5f7fa;color:#888\"" : ""}>
        </label>
        <label style="margin-top:6px">Tilhører kategori (valgfri — udfyld hvis dette er en underkategori)
          <select id="kat-foraeld" style="padding:8px;border:1px solid #cdd5df;border-radius:6px;font-size:13px;width:100%;margin-top:4px">
            <option value="">— Ingen (selvstændig kategori) —</option>
            ${EGNE_KATEGORIER.filter(k => !k.foralderId && k.id !== kat?.id).map(k =>
              `<option value="${_esc(k.id)}" ${kat?.foralderId === k.id ? "selected" : ""}>${k.ikon} ${_esc(k.navn)}</option>`
            ).join("")}
          </select>
        </label>
        <label style="margin-top:6px">Visningsnavn
          <input id="kat-navn" type="text" value="${_esc(kat?.navn || "")}" placeholder="fx TMA vogn">
        </label>
        <label style="margin-top:6px">Ikon (emoji)
          <input id="kat-ikon" type="text" value="${_esc(kat?.ikon || "")}" placeholder="fx 🚧" style="font-size:20px;width:60px">
        </label>
        <label style="margin-top:6px">Sortering (lavest vises først)
          <input id="kat-sortering" type="number" value="${kat?.sortering ?? ""}" placeholder="fx 10" style="width:80px">
        </label>
        <div style="margin-top:12px">
          <div style="font-size:11.5px;font-weight:600;color:#5a6a7a;margin-bottom:8px">Tilknytning</div>
          <label style="display:flex;flex-direction:row;align-items:center;gap:10px;cursor:pointer;font-size:13px">
            <input type="radio" name="kat-type" value="station" ${kat?.kraeverStation !== false ? "checked" : ""}
              style="width:15px;height:15px">
            🏠 Kræver station — enheden kører fra en fast station (fx TMA, morsvogn)
          </label>
          <label style="display:flex;flex-direction:row;align-items:center;gap:10px;cursor:pointer;font-size:13px;margin-top:8px">
            <input type="radio" name="kat-type" value="adresse" ${kat?.kraeverStation === false ? "checked" : ""}
              style="width:15px;height:15px">
            📍 Hjemadresse — enheden kører fra sin egen adresse (fx skytte, dyreredning)
          </label>
        </div>
      </fieldset>
      <div class="lev-form-footer">
        <button id="kat-gem" class="lev-btn-primary">💾 Gem kategori</button>
        ${kat ? `<button id="kat-slet" class="lev-btn-danger">🗑️ Slet</button>` : ""}
      </div>
      <div id="kat-status" style="font-size:12px;color:#27ae60;min-height:18px;padding:4px 0"></div>
    </div>`;

  document.getElementById("katTilbage2").addEventListener("click", _katShowListe);
  document.getElementById("kat-gem").addEventListener("click", () => _katGem(kat?.id || null));
  document.getElementById("kat-slet")?.addEventListener("click", () => _katSlet(kat.id));
}

async function _katGem(existingId) {
  const id         = existingId || document.getElementById("kat-id").value.trim().replace(/\s+/g, "_").toLowerCase();
  const navn       = document.getElementById("kat-navn").value.trim();
  const ikon       = document.getElementById("kat-ikon").value.trim();
  const sortering  = parseInt(document.getElementById("kat-sortering").value) || 99;
  const foralderId = document.getElementById("kat-foraeld")?.value.trim() || undefined;
  const kraeverStation = document.querySelector('input[name="kat-type"]:checked')?.value === "station";
  const status     = document.getElementById("kat-status");

  if (!id)   { status.style.color = "#c0392b"; status.textContent = "ID er påkrævet."; return; }
  if (!navn) { status.style.color = "#c0392b"; status.textContent = "Navn er påkrævet."; return; }
  if (!ikon) { status.style.color = "#c0392b"; status.textContent = "Vælg et ikon (emoji)."; return; }

  const gemBtn = document.getElementById("kat-gem");
  gemBtn.disabled = true; gemBtn.textContent = "⏳ Gemmer...";

  try {
    const r = await _levSpFetch("/kategorier", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, navn, ikon, kraeverStation, aktiv: true, sortering, foralderId })
    });
    if (!r.ok) throw new Error("Gem fejlede");
    status.style.color = "#27ae60"; status.textContent = "✅ Gemt!";
    await _katLoad(); // Opdater EGNE_KATEGORIER
    _levBuildEnhedRows(); // Ny kategori skal med i lagvælgeren med det samme
    setTimeout(_katShowListe, 800);
  } catch(e) {
    status.style.color = "#c0392b"; status.textContent = "Fejl: " + e.message;
    gemBtn.disabled = false; gemBtn.textContent = "💾 Gem kategori";
  }
}

async function _katSlet(katId) {
  const kat = EGNE_KATEGORIER.find(k => k.id === katId);
  if (!kat) return;

  // Tjek om der er enheder med denne kategori
  const iBrug = (_enhedData || []).filter(e => {
    const kats = e.kategorier?.length ? e.kategorier : (e.kategori ? [e.kategori] : []);
    return kats.includes(katId);
  });
  if (iBrug.length) {
    alert(`Kan ikke slette "${kat.navn}" — ${iBrug.length} enhed(er) bruger denne kategori.\n\nFlyt eller slet enhederne først.`);
    return;
  }

  if (!confirm(`Slet kategorien "${kat.navn}"?\n\nDette kan ikke fortrydes.`)) return;

  try {
    const r = await _levSpFetch(`/kategorier/${encodeURIComponent(katId)}`, { method: "DELETE" });
    if (!r.ok) throw new Error("Slet fejlede");
    await _katLoad();
    _katShowListe();
  } catch(e) {
    alert("Fejl ved sletning: " + e.message);
  }
}
