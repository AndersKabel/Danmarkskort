/***************************************************
 * EPSG:25832 => WGS84
 ***************************************************/
proj4.defs("EPSG:25832", "+proj=utm +zone=32 +ellps=GRS80 +datum=ETRS89 +units=m +no_defs");

// Proxy til VD-reference m.m. — egen server (Cloudflare er reserve, se nedenfor)
const VD_PROXY = "https://vd-proxy.danmarkskortet.com";

// ── Egen server med Cloudflare som reserve (15/12-2026) ──────────
// Kortet bruger nu vores egen server (*.danmarkskortet.com, fast IP).
// Svarer den ikke (netværksfejl), prøves samme kald automatisk på den
// gamle Cloudflare-adresse, og den nye springes over i 5 minutter.
// Gælder alle fetch-kald til de tre proxyer — også fra leverandoer-modul.js.
(function () {
  if (window.__proxyReserveAktiv) return;
  window.__proxyReserveAktiv = true;
  const RESERVE = {
    "https://vd-proxy.danmarkskortet.com":        "https://vd-proxy.danmarkskortet.workers.dev",
    "https://bbr-proxy.danmarkskortet.com":       "https://bbr-proxy.danmarkskortet.workers.dev",
    "https://danmarkskort-sp.danmarkskortet.com": "https://danmarkskort-sp.danmarkskortet.workers.dev",
  };
  const PAUSE_MS = 5 * 60 * 1000;
  const nedeTil = {};
  const origFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input
              : (input instanceof URL ? input.href : null);
    const base = url && Object.keys(RESERVE).find(b => url === b || url.startsWith(b + "/") || url.startsWith(b + "?"));
    if (!base) return origFetch(input, init);
    const reserveUrl = RESERVE[base] + url.slice(base.length);
    if (nedeTil[base] && Date.now() < nedeTil[base]) return origFetch(reserveUrl, init);
    try {
      return await origFetch(url, init);
    } catch (e) {
      if (e && e.name === "AbortError") throw e;   // timeout/afbrudt af kalderen — ikke serverfejl
      nedeTil[base] = Date.now() + PAUSE_MS;
      console.warn("[proxy] Egen server svarer ikke — bruger Cloudflare i 5 min:", base);
      return origFetch(reserveUrl, init);
    }
  };
})();

/*
 * OpenRouteService integration
 *
 * For at tilføje ruteplanlægning baseret på OpenStreetMap-data har vi
 * integreret OpenRouteService (ORS). ORS tilbyder en gratis plan med
 * 2.000 ruteopslag pr. dag og 40 pr. minut. Før du kan
 * anvende tjenesten skal du oprette en gratis konto og hente en API-nøgle.
 * Nøglen ligger IKKE i denne fil. Den er en miljøvariabel (ORS_API_KEY)
 * på vd-proxy-workeren i Cloudflare, og kaldene går gennem /ors/*.
 * Læg aldrig nøglen tilbage her — alt i frontend-JavaScript er offentligt.
 */

// ORS kaldes gennem vd-proxy. Nøglen ligger som miljøvariabel i
// Cloudflare og når aldrig browseren.
const ORS_PROXY = VD_PROXY + "/ors";

// Lag til at vise ruter fra ORS. Tilføjes til overlayMaps senere.
var routeLayer = L.layerGroup();

/**
 * Udtræk et repræsentativt punkt fra en vejgeometri
 * (beholdt som hjælper hvis du senere vil lave ruter ud fra vej-geometrier)
 */
function getRepresentativeCoordinate(geometry) {
  if (!geometry || !Array.isArray(geometry.coordinates)) return null;
  let coords = geometry.coordinates;
  let firstLine = Array.isArray(coords[0]) ? coords[0] : null;
  if (!firstLine || firstLine.length === 0) return null;
  let firstCoord = firstLine[0];
  if (!firstCoord || firstCoord.length < 2) return null;
  let x = firstCoord[0];
  let y = firstCoord[1];
  if (Math.abs(x) > 90 || Math.abs(y) > 90) {
    let [lat, lon] = convertToWGS84(x, y);
    return [lat, lon];
  }
  return [firstCoord[1], firstCoord[0]];
}

/**
 * Hjælper: opdater "Start"-knappen med ORS-remaining
 */
function updateORSQuotaIndicator(remaining, limit) {
  const btn = document.getElementById("planRouteBtn");
  if (!btn) return;

  // Gem original tekst første gang
  if (!btn.dataset.baseText) {
    btn.dataset.baseText = btn.textContent.trim() || "Start";
  }
  const baseText = btn.dataset.baseText;

  if (remaining == null) {
    // Hvis vi ikke kan læse headeren, rør ikke ved teksten
    return;
  }

  const rem = parseInt(remaining, 10);
  if (isNaN(rem)) return;

  // Opdater knaptekst og tooltip
  btn.textContent = `${baseText} (${rem})`;
  if (limit != null) {
    const lim = parseInt(limit, 10);
    if (!isNaN(lim)) {
      btn.title = `ORS Directions: ${rem}/${lim} kald tilbage i denne periode`;
    } else {
      btn.title = `ORS Directions: ${rem} kald tilbage i denne periode`;
    }
  } else {
    btn.title = `ORS Directions: ${rem} kald tilbage i denne periode`;
  }
}
/**
 * Hjælper: opdater Udland/Geocode-tæller ved søgefeltet
 * Bruges af ORS Geocode Search / Reverse.
 */
function updateORSGeocodeQuotaIndicator(remaining, limit, reset) {
  const span = document.getElementById("orsGeocodeQuota");
  if (!span) return;

  // Vis kun tælleren, når Udland-checkboxen er slået til
  if (typeof foreignSearchToggle !== "undefined" && foreignSearchToggle && !foreignSearchToggle.checked) {
    span.style.display = "none";
    return;
  }

  if (remaining == null) {
    // Hvis vi ikke kan læse headeren, ryd teksten
    span.textContent = "";
    span.title = "";
    return;
  }

  const rem = parseInt(remaining, 10);
  const lim = limit != null ? parseInt(limit, 10) : null;
  if (isNaN(rem)) return;

  // Sørg for at tælleren er synlig, når vi har gyldige data
  span.style.display = "inline";

  // Kun tal – ingen "Geo"
  if (!isNaN(lim) && lim > 0) {
    span.textContent = `${rem}/${lim}`;
  } else {
    span.textContent = `${rem}`;
  }

  let tooltip = "OpenRouteService geocoding – resterende kald i denne periode";
  if (!isNaN(lim) && lim > 0) {
    tooltip += `: ${rem}/${lim}`;
  } else {
    tooltip += `: ${rem}`;
  }

  // Forsøg at udlede hvornår kvoten fornyes ud fra x-ratelimit-reset (hvis eksisterer)
  if (reset != null) {
    const resetNum = parseInt(reset, 10);
    if (!isNaN(resetNum) && resetNum > 0) {
      let resetDate;
      if (resetNum > 1e12) {
        // Millisekund Unix-timestamp
        resetDate = new Date(resetNum);
      } else if (resetNum > 1e9) {
        // Sekund Unix-timestamp
        resetDate = new Date(resetNum * 1000);
      } else {
        // Antal sekunder fra nu
        resetDate = new Date(Date.now() + resetNum * 1000);
      }
      const hh = String(resetDate.getHours()).padStart(2, "0");
      const mm = String(resetDate.getMinutes()).padStart(2, "0");
      tooltip += ` (fornyes ca. kl. ${hh}:${mm})`;
    }
  }

  span.title = tooltip;
}

/**
 * Hjælper: opdater Udland-tæller (geocode) ved søgefeltet
 * Bruger ORS' egne rate-limit headers, når de er tilgængelige.
 */
function updateORSGeocodeIndicator(remaining, limit, reset) {
  const el = document.getElementById("orsGeocodeQuota");
  if (!el) return;

  if (remaining == null) {
    el.textContent = "";
    el.title = "";
    return;
  }

  const rem = parseInt(remaining, 10);
  const lim = limit != null ? parseInt(limit, 10) : null;

  if (isNaN(rem)) {
    el.textContent = "";
    el.title = "";
    return;
  }

  if (!isNaN(lim)) {
    el.textContent = `${rem}/${lim}`;
    el.title = `ORS Geocode: ${rem}/${lim} kald tilbage i denne periode`;
  } else {
    el.textContent = `${rem}`;
    el.title = `ORS Geocode: ${rem} kald tilbage i denne periode`;
  }

  // Valgfrit: vis hvornår kvoten nulstilles, hvis ORS sender en reset-header
  if (reset != null && reset !== "") {
    const resetNum = parseInt(reset, 10);
    if (!isNaN(resetNum)) {
      const resetDate = new Date(resetNum * 1000);
      el.title += `\nNulstilles ca.: ${resetDate.toLocaleString()}`;
    }
  }
}

/**
 * Hjælper: kald ORS Directions API som GeoJSON
 * coordinates: array af [lon, lat]
 * profile: fx "driving-car", "cycling-regular"
 * preference: fx "fastest", "shortest", "recommended"
 * Returnerer { coords: [ [lon,lat], ... ], distance, duration }
 */
async function requestORSRoute(coordsArray, profile, preference) {
  const usedProfile =
    profile ||
    (document.getElementById("routeProfile")?.value || "driving-car");

  const url = `${ORS_PROXY}/directions/${usedProfile}`;

  const bodyObj = { coordinates: coordsArray };
  if (preference) {
    bodyObj.preference = preference;
  } else {
    const prefSel = document.getElementById("routePreference");
    if (prefSel && prefSel.value) {
      bodyObj.preference = prefSel.value;
    }
  }

  const headers = {
    "Accept": "application/json, application/geo+json, application/gpx+xml, img/png; charset=utf-8",
    "Content-Type": "application/json; charset=utf-8"
  };

  const body = JSON.stringify(bodyObj);

  const resp = await fetch(url, {
    method: "POST",
    headers: headers,
    body: body
  });

  // Forsøg at læse rate-limit headers til tæller på "Start"
  try {
    const remaining = resp.headers.get("x-ratelimit-remaining");
    const limit = resp.headers.get("x-ratelimit-limit");
    if (remaining != null) {
      updateORSQuotaIndicator(remaining, limit);
    }
  } catch (e) {
    console.warn("Kunne ikke læse ORS rate-limit headers:", e);
  }

  if (!resp.ok) {
    throw new Error(`ORS-fejl: ${resp.status} ${resp.statusText}`);
  }

  const data = await resp.json();
  if (!data.features || data.features.length === 0) {
    throw new Error("ORS returnerede ingen rute.");
  }

  const feature = data.features[0];
  const geom = feature.geometry;
  if (!geom || !Array.isArray(geom.coordinates)) {
    throw new Error("ORS returnerede ukendt geometri.");
  }

  const props = feature.properties || {};
  let distance = 0;
  let duration = 0;

  if (Array.isArray(props.segments) && props.segments.length > 0) {
    props.segments.forEach(seg => {
      if (typeof seg.distance === "number") distance += seg.distance;
      if (typeof seg.duration === "number") duration += seg.duration;
    });
  } else if (props.summary) {
    if (typeof props.summary.distance === "number") distance = props.summary.distance;
    if (typeof props.summary.duration === "number") duration = props.summary.duration;
  }

  return {
    coords: geom.coordinates, // [lon,lat]
    distance: distance,
    duration: duration
  };
}

/**
 * Hjælper: ORS geocoding (første resultat) til rute-felter
 */
/***************************************************
 * Adresselabel for udenlandske ORS/Pelias-resultater — ÉT sted
 *
 * Pelias' eget `label` udelader postnummeret og giver fx
 * "Osterstraße 2, Handewitt, SH, Germany". Vi bygger derfor selv
 * strengen i samme format som de danske: vej husnr, postnr by, land.
 * p.label bruges kun som reserve når felterne ikke rækker.
 *
 * Bruges BÅDE i søgeresultatlisten og i infoboksen — hold dem samlet
 * her, så de to visninger ikke kan komme ud af trit.
 ***************************************************/
function _udlandLabel(p) {
  const o = p || {};
  const vejnavn = o.street || o.name || "";
  const husnr   = o.housenumber || "";
  const postnr  = o.postalcode || "";
  const by      = o.locality || o.region || o.country || "";
  const land    = (o.country && o.country !== by) ? o.country : "";
  const eget = [
    `${vejnavn} ${husnr}`.trim(),
    `${postnr} ${by}`.trim(),
    land
  ].filter(Boolean).join(", ").replace(/\s+/g, " ").trim();
  return (vejnavn && postnr) ? eget : (o.label || eget);
}

async function geocodeORSFirst(text) {
  try {
    const url = `${ORS_PROXY}/geocode/search?text=${encodeURIComponent(text)}&size=1`;
    const resp = await fetch(url);
    if (!resp.ok) {
      console.error("ORS geocode fejl:", resp.status, resp.statusText);
      return null;
    }

    try {
      const remaining = resp.headers.get("x-ratelimit-remaining");
      const limit = resp.headers.get("x-ratelimit-limit");
      const reset = resp.headers.get("x-ratelimit-reset");
      if (remaining != null) {
        updateORSGeocodeIndicator(remaining, limit, reset);
      }
    } catch (e) {
      console.warn("Kunne ikke læse ORS geocode rate-limit headers (geocodeORSFirst):", e);
    }

    const data = await resp.json();
    if (!data.features || data.features.length === 0) return null;
    const feat = data.features[0];
    const coords = feat.geometry && feat.geometry.coordinates;
    if (!coords || coords.length < 2) return null;
    const lon = coords[0];
    const lat = coords[1];
    return [lat, lon];
  } catch (err) {
    console.error("Fejl i geocodeORSFirst:", err);
    return null;
  }
}

/**
 * Hjælper: ORS geocoding til søgelisten (kun udenlandske adresser)
 */
/**
 * Hjælper: ORS geocoding til søgelisten (kun udenlandske adresser)
 */
async function geocodeORSForSearch(query) {
  try {
    const url = `${ORS_PROXY}/geocode/search?text=${encodeURIComponent(query)}&size=5`;
    const resp = await fetch(url);

    // Opdater geocode-tæller ud fra headers (hvis de findes)
    try {
      const remaining = resp.headers.get("x-ratelimit-remaining");
      const limit = resp.headers.get("x-ratelimit-limit");
      const reset = resp.headers.get("x-ratelimit-reset");
      if (remaining != null) {
        updateORSGeocodeQuotaIndicator(remaining, limit, reset);
      }
    } catch (e) {
      console.warn("Kunne ikke læse ORS geocode rate-limit headers (search):", e);
    }

    if (!resp.ok) {
      console.error("ORS geocode (search) fejl:", resp.status, resp.statusText);
      return [];
    }
    const data = await resp.json();
    if (!data.features || data.features.length === 0) return [];

    return data.features
      .filter(feat => {
        const p = feat.properties || {};
        const country = (p.country || p.country_a || "").toString().toLowerCase();
        return country && !["danmark", "denmark", "dk", "dnk"].includes(country);
      })
      .map(feat => {
        const p = feat.properties || {};
        const coords = feat.geometry && feat.geometry.coordinates;
        const lon = coords?.[0];
        const lat = coords?.[1];
        let label = _udlandLabel(p);
        return {
          type: "ors_foreign",
          label,
          lat,
          lon,
          feature: feat
        };
      });
  } catch (err) {
    console.error("Fejl i geocodeORSForSearch:", err);
    return [];
  }
}

/**
 * Hjælper: ORS reverse geocoding (til klik i udlandet)
 */
/**
 * Hjælper: ORS reverse geocoding (til klik i udlandet)
 */
async function reverseGeocodeORS(lat, lon) {
  try {
    const url = `${ORS_PROXY}/geocode/reverse?point.lat=${lat}&point.lon=${lon}&size=1`;
    const resp = await fetch(url);

    // Opdater geocode-tæller ud fra headers (hvis de findes)
    try {
      const remaining = resp.headers.get("x-ratelimit-remaining");
      const limit = resp.headers.get("x-ratelimit-limit");
      const reset = resp.headers.get("x-ratelimit-reset");
      if (remaining != null) {
        updateORSGeocodeQuotaIndicator(remaining, limit, reset);
      }
    } catch (e) {
      console.warn("Kunne ikke læse ORS geocode rate-limit headers (reverse):", e);
    }

    if (!resp.ok) {
      console.error("ORS reverse geocode fejl:", resp.status, resp.statusText);
      return null;
    }
    const data = await resp.json();
    if (!data.features || data.features.length === 0) return null;
    return data.features[0];
  } catch (err) {
    console.error("Fejl i reverseGeocodeORS:", err);
    return null;
  }
}

/**
 * Hjælper: er koordinat i DK (ca. bounding box)
 */
function isInDenmark(lat, lon) {
  return lat >= 54.3 && lat <= 58.0 && lon >= 7.5 && lon <= 15.5;
}
function isInDenmarkByPolygon(lat, lon) {
  if (!kommuneGeoJSON || !kommuneGeoJSON.features) {
    // Fallback til simpel bounding box, hvis kommunedata ikke er klar endnu
    return isInDenmark(lat, lon);
  }
  try {
    var point = turf.point([lon, lat]);
    for (var i = 0; i < kommuneGeoJSON.features.length; i++) {
      var feat = kommuneGeoJSON.features[i];
      if (turf.booleanPointInPolygon(point, feat)) {
        return true;
      }
    }
    return false;
  } catch (e) {
    console.error("Fejl i isInDenmarkByPolygon:", e);
    return isInDenmark(lat, lon);
  }
}

/**
 * Hjælper: find koordinater (lat,lon) for en adresse-tekst
 * Bruger evt. allerede gemte koordinater, ellers Dataforsyningen
 * og falder tilbage til ORS geocoding for udenlandske adresser.
 */
async function resolveRouteCoord(text, cachedCoord) {
  if (cachedCoord && Array.isArray(cachedCoord) && cachedCoord.length === 2) {
    return cachedCoord;
  }
  if (!text || text.trim().length === 0) return null;

  try {
    // Adressevælgeren (DAWA lukkede 1/10-2026). Adresser foretrækkes frem
    // for veje, når der er skrevet noget uden at vælge fra listen.
    const fund = await avSoeg(text, 5);
    // Reservesøgningen (DAR) bruges kun, når adressen er entydig — ellers ORS
    const valgt = (fund[0]?.reserve && !fund[0].entydig) ? null
      : fund.find(f => f.type !== "navngivenvejpostnummer") || fund[0];
    const coord = valgt ? await _avRuteKoord(valgt) : null;
    if (coord) return coord;

    // Fald tilbage til ORS, hvis Adressevælgeren ikke finder noget
    const orsCoord = await geocodeORSFirst(text);
    if (orsCoord) return orsCoord;
    return null;
  } catch (err) {
    console.error("Fejl i resolveRouteCoord:", err);
    // Sidste fallback: ORS
    const orsCoord = await geocodeORSFirst(text);
    if (orsCoord) return orsCoord;
    return null;
  }
}

/**
 * Planlæg rute ud fra rute-felterne (Fra / Til / Via)
 * Bruger OpenRouteService og tegner ruten på routeLayer.
 */
async function planRouteORS() {
  try {
    const fromText = routeFromInput ? routeFromInput.value.trim() : "";
    const toText   = routeToInput   ? routeToInput.value.trim()   : "";
    const viaText  = routeViaInput  ? routeViaInput.value.trim()  : "";

    if (!fromText || !toText) {
      alert("Angiv både 'Fra' og 'Til' adresse.");
      return;
    }

    const fromCoord = await resolveRouteCoord(fromText, routeFromCoord);
    const toCoord   = await resolveRouteCoord(toText, routeToCoord);
    let viaCoord    = null;
    if (viaText) {
      viaCoord = await resolveRouteCoord(viaText, routeViaCoord);
    }

    if (!fromCoord || !toCoord) {
      alert("Kunne ikke finde koordinater for en eller flere adresser.");
      return;
    }

    // Koordinater i ORS-format [lon, lat]
    const coordsArray = [];
    coordsArray.push([fromCoord[1], fromCoord[0]]);
    if (viaCoord) coordsArray.push([viaCoord[1], viaCoord[0]]);
    coordsArray.push([toCoord[1], toCoord[0]]);

    // Profil + præference fra dropdowns
    const profileSel = document.getElementById("routeProfile");
    const prefSel    = document.getElementById("routePreference");
    const profile    = profileSel ? profileSel.value : "driving-car";
    const preference = prefSel ? prefSel.value : "recommended";

    const routeInfo = await requestORSRoute(coordsArray, profile, preference);

    // Tegn ruten
    routeLayer.clearLayers();
    const latLngs = routeInfo.coords.map(c => [c[1], c[0]]);
    const poly = L.polyline(latLngs, {
      color: "blue",
      weight: 5,
      opacity: 1.7
    }).addTo(routeLayer);

    if (!map.hasLayer(routeLayer)) {
      routeLayer.addTo(map);
    }
    map.fitBounds(poly.getBounds());

    const routeSummaryEl = document.getElementById("routeSummary");
    if (routeSummaryEl) {
      let parts = [];
      if (routeInfo.distance != null) {
        const km = routeInfo.distance / 1000;
        parts.push(`Længde: ${km.toFixed(1)} km`);
      }
      if (routeInfo.duration != null) {
        const min = Math.round(routeInfo.duration / 60);
        parts.push(`Tid: ca. ${min} min`);
      }
      routeSummaryEl.textContent = parts.join(" | ");
    }
  } catch (err) {
    console.error("ORS ruteplanlægningsfejl:", err);
    alert("Der opstod en fejl ved beregning af ruten. Se konsollen (F12) for detaljer.");
  }
}

function convertToWGS84(x, y) {
  let result = proj4("EPSG:25832", "EPSG:4326", [x, y]);
  console.log("convertToWGS84 output:", result);
  return [result[1], result[0]];
}
// ── Custom Places ─────────────────────────────────────────────────
// Indlæses fra repo-filen "CustomPlaces.json" (hvis den findes)
// + lokalt gemte steder i localStorage
var customPlaces = [];

function _cpLoadLocal() {
  try {
    const raw = localStorage.getItem("customPlaces");
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}

function _cpSaveLocal(places) {
  localStorage.setItem("customPlaces", JSON.stringify(places));
}

// Tilføj et custom place (kaldes fra søgeresultat-UI)
// ── Custom Places: gem direkte til GitHub ────────────────────────
// Repo-info udledes automatisk fra URL (f.eks. anderskabel.github.io/Danmarkskort/)
const _cpOwner = window.location.hostname.split(".")[0];
const _cpRepo  = window.location.pathname.split("/").filter(Boolean)[0] || "Danmarkskort";
const _cpFile  = "CustomPlaces.json";
const _cpApi   = `https://api.github.com/repos/${_cpOwner}/${_cpRepo}/contents/${_cpFile}`;

function _cpGetToken() {
  let t = localStorage.getItem("gh_cp_token");
  if (!t) {
    t = prompt(
      "Første gang: indtast et GitHub Personal Access Token\n" +
      "(github.com → Settings → Developer settings → Fine-grained tokens\n" +
      " → Contents: Read and write på " + _cpRepo + ")"
    );
    if (t) localStorage.setItem("gh_cp_token", t.trim());
  }
  return t ? t.trim() : null;
}

async function _cpSaveToRepo(place) {
  const token = _cpGetToken();
  if (!token) return false;

  const headers = {
    "Authorization": "token " + token,
    "Accept": "application/vnd.github.v3+json",
    "Content-Type": "application/json"
  };

  try {
    // Hent nuværende fil + SHA
    const getResp = await fetch(_cpApi, { headers });
    let sha = null;
    let existing = [];

    if (getResp.ok) {
      const info = await getResp.json();
      sha = info.sha;
      // GitHub returnerer base64 – decode korrekt (UTF-8)
      const bytes = Uint8Array.from(atob(info.content.replace(/\n/g, "")), c => c.charCodeAt(0));
      existing = JSON.parse(new TextDecoder().decode(bytes));
    } else if (getResp.status === 401) {
      localStorage.removeItem("gh_cp_token");
      alert("Ugyldigt token — prøv igen.");
      return false;
    }

    // Tjek for dubletter på navn
    if (existing.some(p => p.navn?.toLowerCase() === place.navn?.toLowerCase())) {
      alert(`"${place.navn}" findes allerede i CustomPlaces.json.`);
      return false;
    }

    // Tilføj nyt sted (bevar template-poster)
    existing.push(place);

    // Encode til base64 (UTF-8 sikker)
    const json    = JSON.stringify(existing, null, 2);
    const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(json)));

    const putResp = await fetch(_cpApi, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        message: `Tilføj sted: ${place.navn}`,
        content: encoded,
        ...(sha ? { sha } : {})
      })
    });

    if (!putResp.ok) {
      const err = await putResp.json();
      if (putResp.status === 401) localStorage.removeItem("gh_cp_token");
      alert("Fejl ved gem: " + (err.message || putResp.status));
      return false;
    }

    return true;
  } catch (e) {
    console.error("GitHub API fejl:", e);
    alert("Netværksfejl — stedet blev ikke gemt.");
    return false;
  }
}

function addCustomPlace(place) {
  // Sæt coords så placeMarkerAndZoom virker ved søgning
  if (!place.coords && place.lat && place.lon) {
    place.coords = [place.lat, place.lon];
  }
  customPlaces = customPlaces.filter(p => p.navn !== place.navn);
  customPlaces.push(place);
  localStorage.removeItem("customPlaces");
  console.log(`✅ Custom place tilføjet i hukommelse: "${place.navn}"`);
}

// Eksportér alle gemte steder som JSON (download)
function exportCustomPlaces() {
  const all = [...customPlaces];
  const local = _cpLoadLocal();
  // Merge: tilføj lokale der ikke allerede er i all
  local.forEach(lp => {
    if (!all.some(p => p.lat === lp.lat && p.lon === lp.lon)) all.push(lp);
  });
  const json = JSON.stringify(all, null, 2);
  const blob = new Blob([json], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "CustomPlaces.json";
  a.click();
}

// Hent fra repo-fil (hvis den findes) og merge med lokale
fetch("CustomPlaces.json")
  .then(response => {
    if (!response.ok) {
      console.warn("CustomPlaces.json ikke fundet (HTTP " + response.status + ")");
      return null;
    }
    return response.text(); // Hent som tekst først så vi kan fange parse-fejl
  })
  .then(text => {
    if (!text) { customPlaces = _cpLoadLocal(); return; }
    let data;
    try {
      data = JSON.parse(text);
    } catch(parseErr) {
      console.error("❌ CustomPlaces.json er ugyldig JSON:", parseErr.message);
      console.error("Fil-indhold (første 200 tegn):", text.slice(0, 200));
      customPlaces = _cpLoadLocal();
      return;
    }
    if (!Array.isArray(data)) { console.error("CustomPlaces.json er ikke et array:", typeof data); return; }
    const fromFile = data.filter(p => !p.template && !p.isTemplate).map(p => {
      if (typeof p.lat === "number" && typeof p.lon === "number") p.coords = [p.lat, p.lon];
      return p;
    });
    const local = _cpLoadLocal();
    const extra = local.filter(lp => !fromFile.some(fp =>
      fp.navn?.toLowerCase() === lp.navn?.toLowerCase() ||
      (Math.abs(fp.lat - lp.lat) < 0.001 && Math.abs(fp.lon - lp.lon) < 0.001)
    ));
    customPlaces = [...fromFile, ...extra];
    console.log("✅ Custom places loadet:", customPlaces.map(p => p.navn));
  })
  .catch(err => console.warn("CustomPlaces netværksfejl:", err.message));

/***************************************************
 * Statsveje (km-pæle og motorvejspunkter fra Excel)
 ***************************************************/
var statsveje = [];
var currentStatsvejLine = null; // Linje mellem fra/til koordinater for strækning

fetch("Statsveje")
  .then(function(response) { return response.json(); })
  .then(function(data) {
    if (!Array.isArray(data)) { console.error("Statsveje er ikke et array"); return; }
    statsveje = data.filter(p => !p.template).map(p => {
      if (typeof p.lat === "number" && typeof p.lon === "number") p.coords = [p.lat, p.lon];
      return p;
    });
    console.log("Statsveje indlæst:", statsveje.length, "poster");
  })
  .catch(err => console.warn("Statsveje ikke fundet:", err.message));

/***************************************************
 * Km-pæle (alle statsveje, fra "KM pæle på alle Statsveje")
 * Søg fx "MTV M11 Ø 79", "M11 Ø 79", "m14 s 35/8 f2".
 * KmPaele.json hentes først, når man søger på et vejnummer (Mxx).
 * Række: [søgenøgle, forkortelse, vejtype, vejkategori, lat, lon]
 ***************************************************/
var kmPaele = null;          // null = ikke hentet endnu
var kmPaeleHentes = null;    // Promise mens filen hentes

function hentKmPaele() {
  if (kmPaele) return Promise.resolve(kmPaele);
  if (!kmPaeleHentes) {
    kmPaeleHentes = fetch("KmPaele.json")
      .then(function(r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function(data) {
        kmPaele = Array.isArray(data) ? data : [];
        console.log("Km-pæle indlæst:", kmPaele.length, "poster");
        return kmPaele;
      })
      .catch(function(err) {
        console.warn("KmPaele.json ikke fundet:", err.message);
        kmPaeleHentes = null;   // prøv igen ved næste søgning
        return [];
      });
  }
  return kmPaeleHentes;
}

function _kmNorm(s) {
  return String(s || "").toUpperCase().replace(/\s+/g, " ").trim().replace(/^MTV /, "");
}

// Returnerer søgeresultater i samme form som "statsvej", så liste, markør
// og infoboks (renderStatsvejFromStatsvejsObj) virker som for Statsveje.
function soegKmPaele(query) {
  var q = _kmNorm(query).replace(/(\d)\/0(?=\s|$)/, "$1");   // "79/0" = "79"
  if (!/^M\d+( |$)/.test(q)) return Promise.resolve([]);
  var vej = q.split(" ")[0];
  return hentKmPaele().then(function(rows) {
    var exact = [], variant = [], prefix = [];
    for (var i = 0; i < rows.length; i++) {
      var k = rows[i][0];
      if (k.split(" ")[0] !== vej) continue;                              // kun samme vejnummer (M1 ≠ M11)
      if (k === q) exact.push(rows[i]);
      else if (k.indexOf(q + " ") === 0) variant.push(rows[i]);            // fx samme km på en rampe (F6)
      else if (k.indexOf(q) === 0 || _kmNorm(rows[i][1]).indexOf(q) === 0) prefix.push(rows[i]);
    }
    return exact.concat(variant, prefix).slice(0, 30).map(function(r) {
      var data = { navn: r[1], type: r[2], vejkategori: r[3], lat: r[4], lon: r[5], coords: [r[4], r[5]] };
      return { type: "statsvej", navn: r[1], adresse: "", coords: data.coords, data: data };
    });
  });
}

/***************************************************
 * Eva.Net-boks (Anders 04.12.2026)
 * Ved klik på en statsvej vises den nærmeste km-pæl fra KmPaele.json
 * (samme vej, højst 150 m væk) i en lille boks under VD's oplysninger:
 * Eva.Net-forkortelse (maks. 30 tegn), vejtype og vejkategori.
 ***************************************************/
var _evaToken = 0;          // nyeste klik vinder (gamle svar ignoreres)
var _kmPaeleVej = null;     // vejnummer -> rækker (bygges første gang)

(function _evaStil() {
  var st = document.createElement("style");
  st.textContent =
    ".evanet-boks{display:none;margin-top:6px;padding:5px 7px;border:1px solid #c9d3de;border-radius:4px;background:#f4f7fb;}" +
    ".evanet-snurre{display:inline-block;width:12px;height:12px;margin-right:6px;vertical-align:-2px;border:2px solid #c9d3de;border-top-color:#2980b9;border-radius:50%;animation:evanetSnurre .8s linear infinite;}" +
    "@keyframes evanetSnurre{to{transform:rotate(360deg)}}" +
    ".evanet-top{display:flex;align-items:flex-start;gap:6px;}" +
    ".evanet-top>span{flex:1;}" +
    ".evanet-kopier{flex:none;font-size:11px;padding:1px 6px;border:1px solid #9fb3c8;border-radius:3px;background:#fff;cursor:pointer;white-space:nowrap;}" +
    ".evanet-kopier:hover{background:#e6eef7;}";
  document.head.appendChild(st);
})();

function _evaBoks() {
  var el = document.getElementById("evanetInfo");
  if (!el) {
    var lower = document.querySelector("#statsvejInfoBox .info-lower-box");
    if (!lower) return null;
    el = document.createElement("div");
    el.id = "evanetInfo";
    el.className = "evanet-boks";
    lower.appendChild(el);
  }
  return el;
}

// Eva.Net kender kun hele km endnu: "MTV M12 V 13/7 F5 TILK 2 M4" -> "MTV M12 V 13"
function evaNetKopiTekst(navn) {
  var m = String(navn || "").match(/^((?:MTV )?\S+ \S+ \d+)(?:\/\d+)?(?:\s|$)/);
  if (m) return m[1];
  var t = String(navn || "").split(" ");                 // ingen km (fx Øresund-ramper): vej + retning
  return t.slice(0, t[0] === "MTV" ? 3 : 2).join(" ");
}

function rydEvaNetBoks() {
  _evaToken++;
  var el = document.getElementById("evanetInfo");
  if (el) { el.innerHTML = ""; el.style.display = "none"; }
}

// Forgrening ud fra søgenøglen, fx "M14 N 34/6 F12" -> "F12"; uden F = "F0"
function _kmForgrening(k) {
  var t = k.split(" ");
  for (var i = 2; i < t.length; i++) if (/^F\d+[A-Z]?$/.test(t[i])) return t[i];
  return "F0";
}

function visEvaNetBoks(admNr, lat, lon, forgrening) {
  var token = ++_evaToken;
  var el = _evaBoks();
  if (!el) return;
  if (admNr == null || String(admNr).trim() === "" || lat == null || lon == null) {
    el.innerHTML = ""; el.style.display = "none"; return;
  }
  var vej = "M" + String(admNr).trim();
  if (!kmPaele) {   // første gang: filen hentes – vis snurre-cirkel
    el.innerHTML = '<span class="evanet-snurre"></span>Henter Eva.Net …';
    el.style.display = "block";
  }
  hentKmPaele().then(function(rows) {
    if (token !== _evaToken) return;
    if (!_kmPaeleVej && rows.length) {
      _kmPaeleVej = new Map();
      rows.forEach(function(r) {
        var v = r[0].split(" ")[0];
        if (!_kmPaeleVej.has(v)) _kmPaeleVej.set(v, []);
        _kmPaeleVej.get(v).push(r);
      });
    }
    var liste = (_kmPaeleVej && _kmPaeleVej.get(vej)) || [];
    var cosLat = Math.cos(lat * Math.PI / 180);
    // Nærmeste km-pæl; findes VD's forgrening (fx F12) inden for 150 m, bruges den først
    function naermeste(kunF) {
      var b = null, bd = Infinity;
      for (var i = 0; i < liste.length; i++) {
        if (kunF && _kmForgrening(liste[i][0]) !== kunF) continue;
        var dy = (liste[i][4] - lat) * 111320, dx = (liste[i][5] - lon) * 111320 * cosLat;
        var d = dx * dx + dy * dy;
        if (d < bd) { bd = d; b = liste[i]; }
      }
      return (b && Math.sqrt(bd) <= 150) ? b : null;
    }
    var vdF = (forgrening != null && String(forgrening).trim() !== "") ? "F" + String(forgrening).trim().toUpperCase() : null;
    var best = (vdF && naermeste(vdF)) || naermeste(null);
    if (!best) { el.innerHTML = ""; el.style.display = "none"; return; }
    var kopi = evaNetKopiTekst(best[1]);
    var h = '<div class="evanet-top"><span><strong>Eva.Net:</strong> ' + (best[6] || best[1]) + '</span>' +
            '<button type="button" class="evanet-kopier" title="Kopierer: ' + kopi + '">Kopier til Eva.Net</button></div>';
    var linjer = [];
    if (best[2]) linjer.push("<strong>Vejtype:</strong> " + best[2]);
    if (best[3]) linjer.push("<strong>Vejkategori:</strong> " + best[3]);
    h += linjer.join("<br>");
    el.innerHTML = h;
    el.style.display = "block";
    var knap = el.querySelector(".evanet-kopier");
    if (knap) knap.addEventListener("click", function(ev) {
      ev.stopPropagation();
      copyToClipboard(kopi);
      showCopyPopup("Kopieret: " + kopi);
    });
  });
}

function clearStatsvejLine() {
  if (currentStatsvejLine && map.hasLayer(currentStatsvejLine)) {
    map.removeLayer(currentStatsvejLine);
  }
  currentStatsvejLine = null;
}

function findNearbyStatsveje(lat, lon) {
  if (!statsveje || statsveje.length === 0) return [];
  var clickLL = L.latLng(lat, lon);
  var steps = [50, 100, 200, 500];
  var sorted = statsveje
    .map(p => {
      if (typeof p.lat !== "number" || typeof p.lon !== "number") return null;
      return { place: p, dist: map.distance(clickLL, L.latLng(p.lat, p.lon)) };
    })
    .filter(Boolean)
    .sort((a, b) => a.dist - b.dist);
  for (var r of steps) {
    var within = sorted.filter(e => e.dist <= r);
    if (within.length > 0) {
      var best = within.filter(e => Math.abs(e.dist - within[0].dist) <= 5);
      return best;
    }
  }
  return [];
}

function renderStatsvejFromStatsvejsObj(statsObj) {
  var el  = document.getElementById("statsvejInfo");
  var box = document.getElementById("statsvejInfoBox");
  rydEvaNetBoks();
  if (!el || !box || !statsObj) return;

  var navn      = statsObj.navn        || "";
  var admNr     = statsObj.admNummer   || statsObj.adm_nr   || "";
  var forgrening= statsObj.forgrening  || "";
  var ruteNr    = statsObj.ruteNr      || statsObj.rute_nr  || "";
  var type      = statsObj.type        || statsObj.vejtype  || "";
  var suppl     = statsObj.supplAdresse|| "";
  var vejkat    = statsObj.vejkategori || "";
  var spor      = statsObj.antalSpor   || "";
  var noed      = statsObj.noedspor    || "";
  var respHverd = statsObj.responsHverdage || "";
  var respOevr  = statsObj.responsOevrig   || "";
  var km        = statsObj.kmPael      || statsObj.km_pæl   || "";
  var bemærk    = statsObj["bemærkninger"] || "";

  var html = "";
  if (navn)      html += `<strong>${navn}</strong><br>`;
  if (admNr)     html += `<strong>Adm. nr.:</strong> ${admNr}<br>`;
  if (forgrening)html += `<strong>Forgrening:</strong> ${forgrening}<br>`;
  if (ruteNr)    html += `<strong>Rute nr.:</strong> ${ruteNr}<br>`;
  if (type)      html += `<strong>Vejtype:</strong> ${type}<br>`;
  if (suppl)     html += `<strong>Suppl. adresse:</strong> ${suppl}<br>`;
  if (vejkat)    html += `<strong>Vejkategori:</strong> ${vejkat}<br>`;
  if (spor)      html += `<strong>Antal spor:</strong> ${spor}<br>`;
  if (noed)      html += `<strong>Nødspor:</strong> ${noed}<br>`;
  if (respHverd) html += `<strong>Respons hverdage 6-18:</strong> ${respHverd}<br>`;
  if (respOevr)  html += `<strong>Respons øvrig tid:</strong> ${respOevr}<br>`;
  if (km)        html += `<strong>Km:</strong> ${km}<br>`;
  if (bemærk)    html += `<strong>Bemærkninger:</strong> ${bemærk}<br>`;

  el.innerHTML = html;
  box.style.display = html ? "block" : "none";
}

/***************************************************
 * Hjælpefunktion til at kopiere tekst til clipboard
 ***************************************************/
function copyToClipboard(str) {
  let finalStr = str.replace(/\\n/g, "\n");
  navigator.clipboard.writeText(finalStr)
    .then(() => {
      console.log("Copied to clipboard:", finalStr);
    })
    .catch(err => {
      console.error("Could not copy text:", err);
    });
}

/***************************************************
 * Funktion til visning af kopieret popup
 ***************************************************/
function showCopyPopup(message) {
  let popup = document.createElement('div');
  popup.textContent = message;
  popup.style.position = "fixed";
  popup.style.top = "20px";
  popup.style.left = "50%";
  popup.style.transform = "translateX(-50%)";
  popup.style.background = "rgba(0,0,0,0.7)";
  popup.style.color = "white";
  popup.style.padding = "10px 15px";
  popup.style.borderRadius = "5px";
  popup.style.zIndex = "1000";
  document.body.appendChild(popup);
  setTimeout(function() {
    if (popup.parentElement) {
      popup.parentElement.removeChild(popup);
    }
  }, 1500);
}

/***************************************************
 * Funktion til beregning af sorteringsprioritet
 ***************************************************/
// Matcher søgeteksten et Adressevælger-resultat? Hvert ord i søgningen skal
// være starten af et ord i resultatet ("odderbæk 12" passer på "Odderbækvej 12,
// 7323 Give"). Store/små bogstaver og tegnsætning ignoreres, og å/aa regnes ens.
function _avMatcherTekst(query, tekst) {
  const norm = s => String(s || "").toLocaleLowerCase("da-DK")
    .replace(/å/g, "aa").replace(/[.,;:()\-\/]/g, " ").split(/\s+/).filter(Boolean);
  const ord = norm(tekst);
  return norm(query).every(q => ord.some(o => o.startsWith(q)));
}

function getSortPriority(item, query) {
  let text = "";
  if (item.type === "adresse") {
    text = item.tekst || "";
  } else if (item.type === "stednavn") {
    text = item.navn || "";
  } else if (item.type === "strandpost") {
    text = item.tekst || "";
  } else if (item.type === "navngivenvej") {
    text = item.navn || "";
  } else if (item.type === "custom") {
    text = item.navn || "";
  } else if (item.type === "statsvej") {
    text = item.navn || "";
  } else if (item.type === "ors_foreign") {
    text = item.label || "";
  }
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();

  if (lowerText === lowerQuery) {
    return 0;
  } else if (lowerText.startsWith(lowerQuery)) {
    return 1;
  } else if (lowerText.includes(lowerQuery)) {
    return 2;
  } else {
    return 3;
  }
}

function debounce(fn, delay) {
  let timeoutId;
  return function(...args) {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
    const context = this;
    timeoutId = setTimeout(function() {
      fn.apply(context, args);
    }, delay);
  };
}

/***************************************************
 * Funktioner til automatisk dataopdatering (24 timer)
 ***************************************************/
function getLastUpdated() {
  return localStorage.getItem("strandposterLastUpdated");
}

function setLastUpdated() {
  localStorage.setItem("strandposterLastUpdated", Date.now());
}

function shouldUpdateData() {
  const lastUpdated = getLastUpdated();
  if (!lastUpdated) {
    return true;
  }
  return Date.now() - parseInt(lastUpdated, 10) > 86400000;
}

/***************************************************
 * Opret Leaflet-kort og lag
 ***************************************************/
var map = L.map('map', {
  center: [56, 10],
  zoom: 7,
  zoomControl: false
});

var osmLayer = L.tileLayer(
  'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
  {
    maxZoom: 19,
    attribution: '© <a href="om.html" target="_blank" title="Om Danmarkskort — funktioner og datakilder"><img src="billeder/bykabel-logo.svg" alt="" style="width:14px;height:14px;vertical-align:-2px;margin-right:3px;border:0">ByKabel</a> | © OpenStreetMap contributors, © Styrelsen for Dataforsyning og Infrastruktur, © CVR API'
  }
).addTo(map);

// CVF vejklassifikation — tilvalgslag i layer-kontrollen
// Viser vejkategorier med CVF's farver: rød = motorvej, orange = øvrige statsveje osv.
var cvfVejeLayer = L.tileLayer.wms("https://geocloud.vd.dk/CVF/wms", {
  layers: "CVF:veje",
  format: "image/png",
  transparent: true,
  version: "1.1.1",
  opacity: 0.7,
  attribution: "© Vejdirektoratet CVF"
});

// Satellit: GeoDanmark ortofoto (foraar) fra Datafordeleren via vd-proxy,
// som har DAF-noeglen og cacher fliserne. Dataforsyningens WMS
// (api.dataforsyningen.dk/orto_foraar_DAF) er lukket under migreringen
// 26/11-30/11-2026 og kan evt. tages i brug igen bagefter.
var ortofotoLayer = L.tileLayer(`${VD_PROXY}/orto/{z}/{x}/{y}.jpg`, {
  minZoom: 5,
  maxZoom: 21,
  maxNativeZoom: 20,
  bounds: [[54.4, 7.5], [58.0, 15.7]],
  attribution: "Ortofoto © GeoDanmark / Klimadatastyrelsen via Datafordeleren"
});

/***************************************************
 * Vejrlag – OpenWeatherMap tiles
 * Kræver egen API-nøgle fra https://openweathermap.org/api
 ***************************************************/
// ── Vejrlag ──────────────────────────────────────────────────────
// RainViewer: gratis nedbørsradar, ingen API-nøgle, opdateret hvert 10. min
var rainViewerLayer = null;
var rainViewerTimestamp = null;

async function initRainViewer() {
  try {
    const resp = await fetch("https://api.rainviewer.com/public/weather-maps.json");
    const data = await resp.json();
    const frames = data.radar?.past || [];
    if (!frames.length) return;
    const latest = frames[frames.length - 1];
    rainViewerTimestamp = latest.time;
    rainViewerLayer = L.tileLayer(
      `https://tilecache.rainviewer.com${latest.path}/512/{z}/{x}/{y}/4/1_1.png`,
      { opacity: 0.7, attribution: "Nedbørsradar © RainViewer", tileSize: 512, zoomOffset: -1 }
    );
    // Opdater hvert 10. min automatisk
    setInterval(async () => {
      try {
        const r2 = await fetch("https://api.rainviewer.com/public/weather-maps.json");
        const d2 = await r2.json();
        const f2 = d2.radar?.past || [];
        if (!f2.length) return;
        const last = f2[f2.length - 1];
        if (last.time === rainViewerTimestamp) return;
        rainViewerTimestamp = last.time;
        if (map.hasLayer(rainViewerLayer)) {
          const newLayer = L.tileLayer(
            `https://tilecache.rainviewer.com${last.path}/512/{z}/{x}/{y}/4/1_1.png`,
            { opacity: 0.7, attribution: "Nedbørsradar © RainViewer", tileSize: 512, zoomOffset: -1 }
          );
          map.addLayer(newLayer);
          map.removeLayer(rainViewerLayer);
          rainViewerLayer = newLayer;
        }
      } catch(e) {}
    }, 10 * 60 * 1000);
    console.log("✅ RainViewer nedbørsradar klar");
  } catch(err) {
    console.warn("RainViewer kunne ikke initialiseres:", err.message);
  }
}
initRainViewer();

// OWM temperatur (stadig nyttig som supplement)
const OWM_API_KEY = "71886b99dfc71fdd19c9825cf0b995c1";
var weatherTempLayer = null;
var weatherPrecipLayer = null;
var weatherRainLayer = null;
if (OWM_API_KEY && OWM_API_KEY.trim() !== "") {
  weatherTempLayer = L.tileLayer(
    `https://tile.openweathermap.org/map/temp_new/{z}/{x}/{y}.png?appid=${OWM_API_KEY}`,
    { opacity: 0.5, attribution: "Temperatur © OpenWeatherMap" }
  );
}

// ── DMI Temperatur ───────────────────────────────────────────────
// Nyt DMI API (dec 2025) — ingen API-nøgle nødvendig!
// Gammelt endpoint (dmigw.govcloud.dk) pensioneres 30. juni 2026

var dmiTempLayer    = L.layerGroup();
var dmiTempInterval = null;

async function loadDmiTemperatur() {
  try {
    // Nyt gratis endpoint uden API-nøgle
    const url = "https://opendataapi.dmi.dk/v2/metObs/collections/observation/items" +
      "?parameterId=temp_dry&period=latest-hour&limit=300";
    const resp = await fetch(url);
    if (!resp.ok) { console.warn("DMI API fejlede:", resp.status); return; }
    const data = await resp.json();

    dmiTempLayer.clearLayers();
    (data.features || []).forEach(f => {
      const temp = f.properties?.value;
      if (temp == null) return;
      const [lon, lat] = f.geometry.coordinates;
      const t = Math.round(temp * 10) / 10;
      const color = t < 0   ? "#6fb3f7" :
                    t < 5   ? "#a8d8ea" :
                    t < 10  ? "#b8e4a1" :
                    t < 15  ? "#f7e27a" :
                    t < 20  ? "#f4a147" : "#e84040";

      const label = `${t > 0 ? "+" : ""}${t}°C`;
      L.marker([lat, lon], {
        icon: L.divIcon({
          className: "",
          html: `<div class="dmi-temp-box" style="background:${color}">${label}</div>`,
          iconAnchor: [24, 12]
        })
      })
      .addTo(dmiTempLayer);
    });
    console.log(`✅ DMI temperatur opdateret: ${(data.features||[]).length} stationer`);
  } catch(e) {
    console.warn("DMI temperatur fejl:", e.message);
  }
}

// ── Live Trafik (VD GeoJSON) ─────────────────────────────────────
// Data hentes fra VDs eget trafikkort via vd-proxy (CORS fix)
// Ingen API-nøgle nødvendig — samme data som trafikkort.vejdirektoratet.dk
// ── VD Vejarbejder ───────────────────────────────────────────────
var vdTrafikLayer    = L.layerGroup();
var vdTrafikInterval = null;
var matrikelLayer    = L.layerGroup();

const VD_VEJARBEJDE_FILER = [
  { file: "current-blocking-roadwork.line.json", ikon: "🚫", label: "Spærring",            color: "#c0392b", weight: 5 },
  { file: "current-blocking-roadwork.area.json", ikon: "🚫", label: "Spærring (område)",   color: "#c0392b", weight: 3 },
  { file: "current-roadwork.line.json",          ikon: "🚧", label: "Vejarbejde",          color: "#e67e22", weight: 4 },
  { file: "current-queue.line.json",             ikon: "🚗", label: "Kø/Trængsel",         color: "#e74c3c", weight: 5 },
  { file: "future-blocking-roadwork.line.json",  ikon: "📅", label: "Kommende spærring",   color: "#8e44ad", weight: 4 },
  { file: "future-roadwork.line.json",           ikon: "📅", label: "Kommende vejarbejde", color: "#9b59b6", weight: 3 },
];

// ── VD Advarsler ─────────────────────────────────────────────────
var vdAdvarselLayer    = L.layerGroup();
var vdAdvarselInterval = null;

// Filnavne som Vejdirektoratets eget trafikkort (trafikinfo.dk) henter dem
// — set i F12 11/10-2026. Tomme filer er normalt: de fyldes kun når der er
// en aktuel melding af den type.
const VD_ADVARSEL_FILER = [
  // Hændelser — point-filer i 25832/ undermappe
  { file: "25832/current-other-traffic-announcements.point.json",       ikon: "⚠️", label: "Hændelse",     color: "#e74c3c" },
  { file: "25832/current-events.point.json",                            ikon: "🔔", label: "Begivenhed",   color: "#e67e22" },
  { file: "25832/current-blocking-events.point.json",                   ikon: "🚫", label: "Blokering",    color: "#c0392b" },
  { file: "25832/current-roadblocks.point.json",                        ikon: "⛔", label: "Vejspærring",  color: "#922b21" },
  { file: "25832/current-strong-wind-traffic-announcements.point.json", ikon: "💨", label: "Kraftig vind", color: "#16a085" },
  { file: "25832/current-slippery-road.point.json",                     ikon: "🧊", label: "Glat vej",     color: "#3498db" },
  { file: "25832/current-ice-snow.point.json",                          ikon: "❄️", label: "Is/sne",       color: "#2980b9" },
  { file: "25832/current-winther-road.point.json",                      ikon: "🌨️", label: "Vinterføre",   color: "#5dade2" },
  // DMI advarsler — i /geojson/ rodmappen
  { file: "dmi-warnings.json",                                          ikon: "🌩", label: "DMI Advarsel", color: "#8e44ad" },
];

async function _fetchVdFil(file) {
  const resp = await fetch(`${VD_PROXY}/trafik/${file}`);
  if (!resp.ok) throw new Error(`${file}: HTTP ${resp.status}`);
  return resp.json();
}

function _vdEsc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// VD's beskrivelser er HTML. Før blev alle koder bare fjernet, så linjer
// løb sammen ("Sønder BorupPersoner på vejen"). Her bliver <br>, </p> og
// </div> til linjeskift, og &amp; o.l. bliver til tegn igen.
function _vdTekst(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const _vdSand = v => v === true || v === "true";

// Popup til VD-meldinger (advarsler og vejarbejder). Viser alle de felter
// VD sender: tidsrum, retning, status, hvem der har meldt og hvornår den
// sidst er rettet. Teksten vises i fuld længde (scroll ved lange tekster).
function _vdPopupHTML(p, ikon, label) {
  const titel = String(p.title || p.Title || p.name || label);
  const hoved = String(p.header || "").trim();
  const vej   = p.road || p.Road || p.vejnavn || "";
  const fra   = p.beginPeriod || p.startDate || p.StartDate || "";
  const til   = p.endPeriod   || p.endDate   || p.EndDate   || "";
  const retning   = String(p.direction || "").trim();
  const meldtAf   = String(p.kommune || "").trim();
  const opdateret = p.lastModified || "";

  // Linjer i beskrivelsen, der blot gentager titel/overskrift (eller en del
  // af overskriften, fx vejstrækningen), springes over
  const titelLav = titel.trim().toLowerCase(), hovedLav = hoved.toLowerCase();
  const tekst = _vdTekst(p.description || p.Description || p.text || "")
    .split("\n").filter(l => {
      const x = l.trim().toLowerCase();
      return x && x !== titelLav && !(hovedLav && hovedLav.includes(x));
    }).join("\n").trim();

  const status = [];
  if (_vdSand(p.suspended))   status.push("⏸️ Midlertidigt ophævet");
  if (_vdSand(p.overrunning)) status.push("⌛ Overskrider planlagt sluttid");
  if (_vdSand(p.future))      status.push("📅 Kommende");

  const r = [];
  r.push(`<strong>${ikon} ${_vdEsc(titel)}</strong>`);
  if (hoved && hoved.toLowerCase() !== titel.trim().toLowerCase())
    r.push(`<div style="margin-top:2px">${_vdEsc(hoved)}</div>`);
  if (status.length) r.push(`<div style="margin-top:3px;font-weight:600;color:#b9770e">${status.join(" · ")}</div>`);
  if (vej) r.push(`<div>📍 ${_vdEsc(vej)}</div>`);
  if (fra || til) r.push(`<div>⏰ ${_vdEsc(fra)}${til ? ` – ${_vdEsc(til)}` : ""}</div>`);
  if (retning) r.push(`<div>➡️ Retning: ${_vdEsc(retning)}</div>`);
  if (tekst) r.push(`<div style="margin-top:4px;font-size:12px;white-space:pre-line;max-height:180px;overflow-y:auto">${_vdEsc(tekst)}</div>`);
  const kilde = [meldtAf ? `Meldt af ${_vdEsc(meldtAf)}` : "", opdateret ? `opdateret ${_vdEsc(opdateret)}` : ""]
    .filter(Boolean).join(" · ");
  if (kilde) r.push(`<div style="margin-top:4px;font-size:11px;color:#888">${kilde}</div>`);
  return `<div style="max-width:300px">${r.join("")}</div>`;
}

// Rundt ikon med emoji — så typen kan ses på kortet uden at åbne popup'en.
// Suspenderede meldinger vises halvt gennemsigtige.
function _vdIkon(ikon, color, svag) {
  return L.divIcon({
    className: "",
    html: `<div style="width:26px;height:26px;border-radius:50%;background:${color};border:2px solid #fff;`
      + `box-shadow:0 1px 4px rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;`
      + `font-size:14px;line-height:1;${svag ? "opacity:.5;" : ""}">${ikon}</div>`,
    iconSize: [26, 26], iconAnchor: [13, 13], popupAnchor: [0, -14]
  });
}

function _buildVdGeoJSON(data, ikon, label, color, targetLayer, needs25832 = false) {
  if (!data?.features?.length) return 0;
  const geoOptions = {
    style: { color, weight: 4, opacity: 0.8 },
    pointToLayer: (f, latlng) => L.marker(latlng, {
      icon: _vdIkon(ikon, color, _vdSand(f.properties?.suspended)),
      title: String(f.properties?.title || label)
    }),
    onEachFeature: (f, lyr) => {
      lyr.bindPopup(_vdPopupHTML(f.properties || {}, ikon, label), { maxWidth: 320 });
    }
  };
  // Filer i /25832/-mappen har koordinater i EPSG:25832 — transformer til WGS84
  if (needs25832) {
    geoOptions.coordsToLatLng = function(coords) {
      const [lon, lat] = proj4("EPSG:25832", "EPSG:4326", [coords[0], coords[1]]);
      return L.latLng(lat, lon);
    };
  }
  L.geoJSON(data, geoOptions).addTo(targetLayer);
  return data.features.length;
}

// Filerne hentes samtidig og tegnes først når alle er kommet, så laget ikke
// står tomt eller blinker under opdateringen. Er laget slået fra imens,
// tegnes intet.
async function _vdIndlaesLag(filer, maalLag, navn) {
  const tmp = L.layerGroup();
  const svar = await Promise.allSettled(filer.map(x => _fetchVdFil(x.file)));
  let total = 0;
  svar.forEach((s, i) => {
    const { file, ikon, label, color } = filer[i];
    if (s.status === "fulfilled") {
      total += _buildVdGeoJSON(s.value, ikon, label, color, tmp, file.startsWith("25832/"));
    } else {
      console.warn(`${navn} ${file}:`, s.reason?.message || s.reason);
    }
  });
  if (!map.hasLayer(maalLag)) return;
  maalLag.clearLayers();
  tmp.eachLayer(l => maalLag.addLayer(l));
  console.log(`✅ ${navn}: ${total} elementer`);
}

async function loadVdTrafik() {
  await _vdIndlaesLag(VD_VEJARBEJDE_FILER, vdTrafikLayer, "VD Vejarbejder");
}

async function loadVdAdvarsler() {
  await _vdIndlaesLag(VD_ADVARSEL_FILER, vdAdvarselLayer, "VD Advarsler");
}

// ── Vind (DMI) og Vind (VD) ──────────────────────────────────────
// To lag i lagvælgeren, som deler hentning og afspiller.
// DMI: middelvind (10 min) + vindstød + retning fra DMI's målestationer.
// VD:  vindhastighed + retning fra Vejdirektoratets vejrstationer, bl.a.
//      ved broer. VD sender ikke vindstød.
var vindLayer    = L.layerGroup();   // DMI
var vindInterval = null;
var vindVdLayer    = L.layerGroup(); // Vejdirektoratet
var vindVdInterval = null;
let _dmiStationNavne = null;

const _VIND_RETNING = { N:0, NNE:22.5, NE:45, ENE:67.5, E:90, ESE:112.5, SE:135, SSE:157.5,
  S:180, SSW:202.5, SW:225, WSW:247.5, W:270, WNW:292.5, NW:315, NNW:337.5 };
const _VIND_DANSK = ["N","NNØ","NØ","ØNØ","Ø","ØSØ","SØ","SSØ","S","SSV","SV","VSV","V","VNV","NV","NNV"];

// Farve efter den kraftigste værdi (stød hvis kendt): kuling 14, hård
// kuling 17, storm 24,5 m/s
function _vindFarve(ms) {
  if (ms == null) return { bg: "#d5d8dc", fg: "#333" };
  if (ms >= 24.5) return { bg: "#6c3483", fg: "#fff" };
  if (ms >= 17)   return { bg: "#e74c3c", fg: "#fff" };
  if (ms >= 14)   return { bg: "#f39c12", fg: "#000" };
  if (ms >= 8)    return { bg: "#f7dc6f", fg: "#000" };
  return { bg: "#eaf2f8", fg: "#000" };
}

function _klokkeslaet(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  return d.toLocaleString("da-DK", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

const _TIMER_GAMMEL = 3;   // målinger ældre end 3 timer vises grå
function _erGammel(iso) {
  const d = new Date(iso);
  return isNaN(d) || (Date.now() - d.getTime()) > _TIMER_GAMMEL * 3600 * 1000;
}

// Pil i vindens retning (fra-retning + 180°)
function _vindPil(grader) {
  if (grader == null || isNaN(grader)) return "";
  return `<span style="display:inline-block;font-size:13px;font-weight:700;transform:rotate(${(Number(grader) + 180) % 360}deg)">↑</span> `;
}

function _vindMarker(lat, lon, tekst, farve, popup, svag) {
  return L.marker([lat, lon], {
    icon: L.divIcon({
      className: "",
      html: `<div style="background:${farve.bg};color:${farve.fg};border:1px solid rgba(0,0,0,.35);border-radius:10px;`
        + `padding:1px 6px;font:600 11px/16px sans-serif;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,.3);`
        + `${svag ? "opacity:.55;" : ""}">${tekst}</div>`,
      iconSize: null, iconAnchor: [20, 9]
    })
  }).bindPopup(popup);
}

async function _hentDmiStationNavne() {
  if (_dmiStationNavne) return _dmiStationNavne;
  const m = {};
  try {
    const nu = new Date().toISOString();
    const r = await fetch("https://opendataapi.dmi.dk/v2/metObs/collections/station/items"
      + `?status=Active&datetime=${encodeURIComponent(nu)}&bbox=7,54,16,58&limit=2000`);
    if (r.ok) {
      const d = await r.json();
      (d.features || []).forEach(f => {
        const p = f.properties || {};
        if (p.stationId && p.name) m[p.stationId] = p.name;
      });
    }
  } catch (e) { /* navne er nice-to-have — stations-id vises i stedet */ }
  _dmiStationNavne = m;
  return m;
}

// Nyeste måling pr. station for én parameter
async function _hentDmiSeneste(parameterId) {
  const r = await fetch("https://opendataapi.dmi.dk/v2/metObs/collections/observation/items"
    + `?parameterId=${parameterId}&period=latest-hour&bbox=7,54,16,58&limit=5000`);
  if (!r.ok) throw new Error(`DMI ${parameterId}: HTTP ${r.status}`);
  const d = await r.json();
  const ud = {};
  (d.features || []).forEach(f => {
    const p = f.properties || {};
    if (p.value == null || !p.stationId) return;
    const gl = ud[p.stationId];
    if (!gl || String(p.observed) > String(gl.observed)) {
      ud[p.stationId] = { value: p.value, observed: p.observed, coords: f.geometry?.coordinates };
    }
  });
  return ud;
}

// Hvilke kilder der vises, følger de to lag i lagvælgeren
const _vindKilder = {
  get dmi() { return map.hasLayer(vindLayer); },
  get vd()  { return map.hasLayer(vindVdLayer); },
};

// del: "dmi" eller "vd" henter kun den ene (hvert lag har sin egen
// automatiske opdatering), uden del hentes begge tændte lag.
async function loadVind(del) {
  if (_vindHist.aktiv) return;   // afspilleren viser et ældre tidspunkt — ikke overskriv
  const medDmi = _vindKilder.dmi && del !== "vd";
  const medVd  = _vindKilder.vd  && del !== "dmi";
  if (!medDmi && !medVd) return;
  const tmp = L.layerGroup(), tmpVd = L.layerGroup();
  // En slået fra kilde hentes slet ikke
  const tom = Promise.resolve({});
  const [middel, stoed, retning, navne, vd] = await Promise.allSettled([
    medDmi ? _hentDmiSeneste("wind_speed") : tom,
    medDmi ? _hentDmiSeneste("wind_max")   : tom,
    medDmi ? _hentDmiSeneste("wind_dir")   : tom,
    medDmi ? _hentDmiStationNavne()        : tom,
    medVd  ? _fetchVdFil("25832/wind-speeds.point.json") : tom
  ]);
  const M = middel.status === "fulfilled" ? middel.value : {};
  const S = stoed.status  === "fulfilled" ? stoed.value  : {};
  const R = retning.status === "fulfilled" ? retning.value : {};
  const N = navne.status  === "fulfilled" ? navne.value  : {};
  [middel, stoed, retning, vd].forEach(x => {
    if (x.status === "rejected") console.warn("Vind:", x.reason?.message || x.reason);
  });

  // DMI
  let antalDmi = 0;
  new Set([...Object.keys(M), ...Object.keys(S)]).forEach(id => {
    const m = M[id], s = S[id], rr = R[id];
    const c = (m || s).coords;
    if (!c) return;
    const mid = m ? Math.round(m.value) : null;
    const st  = s ? Math.round(s.value) : null;
    const grader = rr ? rr.value : null;
    const tid = (m || s).observed;
    const gammel = _erGammel(tid);
    const farve = gammel ? _vindFarve(null) : _vindFarve(st ?? mid);
    const tekst = _vindPil(grader) + (mid ?? "–") + (st != null ? ` (${st})` : "");
    const retTekst = grader != null ? `fra ${_VIND_DANSK[Math.round(grader / 22.5) % 16]} (${Math.round(grader)}°)` : "";
    const popup = `<strong>💨 ${_vdEsc(N[id] || "DMI-station " + id)}</strong>`
      + (mid != null ? `<br>Middelvind: <b>${m.value.toFixed(1)} m/s</b>` : "")
      + (st  != null ? `<br>Vindstød: <b>${s.value.toFixed(1)} m/s</b>` : "")
      + (retTekst ? `<br>Retning: ${retTekst}` : "")
      + `<br><span style="font-size:11px;color:#888">Målt ${_klokkeslaet(tid)} · Kilde: DMI</span>`
      + (gammel ? `<br><span style="color:#b9770e">⚠️ Målingen er over ${_TIMER_GAMMEL} timer gammel</span>` : "");
    _vindMarker(c[1], c[0], tekst, farve, popup, gammel).addTo(tmp);
    antalDmi++;
  });

  // VD
  let antalVd = 0;
  if (vd.status === "fulfilled") {
    (vd.value?.features || []).forEach(f => {
      const p = f.properties || {};
      const c = f.geometry?.coordinates;
      if (!c || p.windSpeed == null || p.windSpeed === "") return;
      const [lon, lat] = proj4("EPSG:25832", "EPSG:4326", [c[0], c[1]]);
      const ms = Number(p.windSpeed);
      const grader = _VIND_RETNING[String(p.windDirection || "").toUpperCase()];
      const gammel = _erGammel(p.measurementTime);
      const farve = gammel ? _vindFarve(null) : _vindFarve(ms);
      const popup = `<strong>💨 Vejdirektoratets vejrstation</strong>`
        + `<br>Vindhastighed: <b>${_vdEsc(p.windSpeed)} m/s</b>`
        + (p.windDirectionDanish ? `<br>Retning: fra ${_vdEsc(p.windDirectionDanish)}` : "")
        + `<br><span style="font-size:11px;color:#888">Målt ${_klokkeslaet(p.measurementTime)} · Kilde: Vejdirektoratet (ingen vindstød)</span>`
        + (gammel ? `<br><span style="color:#b9770e">⚠️ Målingen er over ${_TIMER_GAMMEL} timer gammel</span>` : "");
      _vindMarker(lat, lon, _vindPil(grader) + Math.round(ms), farve, popup, gammel).addTo(tmpVd);
      antalVd++;
    });
  }

  if (_vindHist.aktiv) return;
  if (medDmi && map.hasLayer(vindLayer)) {
    vindLayer.clearLayers();
    tmp.eachLayer(l => vindLayer.addLayer(l));
  }
  if (medVd && map.hasLayer(vindVdLayer)) {
    vindVdLayer.clearLayers();
    tmpVd.eachLayer(l => vindVdLayer.addLayer(l));
  }
  console.log(`✅ Vind: ${antalDmi} DMI + ${antalVd} VD stationer`);
}

// ── Vind-afspiller: de seneste 12/24 timer ───────────────────────
// DMI gemmer selv sine målinger, så de hentes for hvert tidspunkt, først
// når man trykker afspil. VD's stationer viser kun "nu" — dem gemmer
// vd-proxy hver halve time i 48 timer (/vind/historik).
// Mens afspilleren viser et ældre tidspunkt, springer loadVind over, så
// den automatiske opdatering ikke overskriver billedet. "Nu" går tilbage.
const _vindHist = {
  aktiv: false, tider: [], idx: 0, timer: null,
  timerSpan: 12, trinMin: 30,
  dmi: new Map(),      // "param|iso" -> { stationId: { value, coords } }
  vd: null,            // { snaps: [...] } fra vd-proxy
  henter: null, el: null,
  afspilId: 0,         // tæller op ved hvert start/stop — se afspil-knappen
  starter: false,      // true mens en afspilning venter på data
};

function _vindTidTekst(d) {
  const kl = d.toLocaleTimeString("da-DK", { hour: "2-digit", minute: "2-digit" });
  const iDag = new Date().toDateString() === d.toDateString();
  return iDag ? `i dag ${kl}` : `${d.toLocaleDateString("da-DK", { weekday: "long" })} ${kl}`;
}

// Tidspunkterne i afspilningen. Sidste tidspunkt ligger et kvarter
// tilbage, så DMI's målinger er nået frem.
function _vindTider() {
  const trin = _vindHist.trinMin * 60000;
  const slut = Math.floor((Date.now() - 15 * 60000) / trin) * trin;
  const antal = Math.round(_vindHist.timerSpan * 60 / _vindHist.trinMin);
  return Array.from({ length: antal + 1 }, (_, i) => new Date(slut - (antal - i) * trin));
}

// DMI: målinger fra 10 minutter op til tidspunktet, nyeste pr. station
async function _vindHentDmi(param, tid) {
  const noegle = param + "|" + tid.toISOString();
  if (_vindHist.dmi.has(noegle)) return _vindHist.dmi.get(noegle);
  const fra = new Date(tid.getTime() - 10 * 60000).toISOString();
  const r = await fetch("https://opendataapi.dmi.dk/v2/metObs/collections/observation/items"
    + `?parameterId=${param}&datetime=${encodeURIComponent(fra + "/" + tid.toISOString())}`
    + "&bbox=7,54,16,58&limit=3000");
  if (!r.ok) throw new Error(`DMI ${param}: HTTP ${r.status}`);
  const d = await r.json();
  const ud = {};
  (d.features || []).forEach(f => {
    const p = f.properties || {};
    if (p.value == null || !p.stationId) return;
    const gl = ud[p.stationId];
    if (!gl || String(p.observed) > String(gl.observed)) {
      ud[p.stationId] = { value: p.value, observed: p.observed, coords: f.geometry?.coordinates };
    }
  });
  _vindHist.dmi.set(noegle, ud);
  return ud;
}

// Henter alt til afspilningen. Højst 6 kald ad gangen hos DMI.
async function _vindHentHistorik() {
  const tider = _vindHist.tider;
  const opgaver = [];
  tider.forEach(t => ["wind_speed", "wind_max", "wind_dir"].forEach(p => opgaver.push([p, t])));
  let faerdige = 0, fejl = 0;
  const status = () => _vindAfspillerHenter(`⏳ Henter ${faerdige} af ${opgaver.length}…`);
  status();
  const vdP = fetch(`${VD_PROXY}/vind/historik`).then(r => r.ok ? r.json() : { snaps: [] })
    .catch(() => ({ snaps: [] }));
  let i = 0;
  const arbejder = async () => {
    while (i < opgaver.length) {
      const [p, t] = opgaver[i++];
      try { await _vindHentDmi(p, t); } catch (e) { fejl++; }
      faerdige++;
      if (faerdige % 6 === 0) status();
    }
  };
  await Promise.all(Array.from({ length: 6 }, arbejder));
  _vindHist.vd = await vdP;
  await _hentDmiStationNavne().catch(() => {});
  if (fejl) console.warn(`Vind-afspiller: ${fejl} af ${opgaver.length} DMI-opslag fejlede`);
  _vindAfspillerStatus(fejl === opgaver.length ? "DMI kunne ikke nås" : "");
}

// Tegner ét tidspunkt. En station uden måling præcis her (fx en der kun
// måler hver time) beholder sin forrige måling, hvis den er under 1 time gammel.
function _vindTegnFrame(idx) {
  const tid = _vindHist.tider[idx];
  if (!tid || (!map.hasLayer(vindLayer) && !map.hasLayer(vindVdLayer))) return;
  const hent = param => {
    const ud = {};
    for (let j = idx; j >= 0; j--) {
      const t = _vindHist.tider[j];
      if (tid - t > 60 * 60000) break;
      const d = _vindHist.dmi.get(param + "|" + t.toISOString()) || {};
      Object.keys(d).forEach(id => { if (!ud[id]) ud[id] = d[id]; });
    }
    return ud;
  };
  const M = _vindKilder.dmi ? hent("wind_speed") : {};
  const S = _vindKilder.dmi ? hent("wind_max")   : {};
  const R = _vindKilder.dmi ? hent("wind_dir")   : {};
  const N = _dmiStationNavne || {};
  const lag = L.layerGroup(), lagVd = L.layerGroup();
  const tidTekst = _vindTidTekst(tid);

  new Set([...Object.keys(M), ...Object.keys(S)]).forEach(id => {
    const m = M[id], s = S[id], rr = R[id];
    const c = (m || s).coords;
    if (!c) return;
    const mid = m ? Math.round(m.value) : null;
    const st  = s ? Math.round(s.value) : null;
    const grader = rr ? rr.value : null;
    const popup = `<strong>💨 ${_vdEsc(N[id] || "DMI-station " + id)}</strong>`
      + (m ? `<br>Middelvind: <b>${m.value.toFixed(1)} m/s</b>` : "")
      + (s ? `<br>Vindstød: <b>${s.value.toFixed(1)} m/s</b>` : "")
      + (grader != null ? `<br>Retning: fra ${_VIND_DANSK[Math.round(grader / 22.5) % 16]} (${Math.round(grader)}°)` : "")
      + `<br><span style="font-size:11px;color:#888">Afspilning · ${_vdEsc(tidTekst)} · Kilde: DMI</span>`;
    _vindMarker(c[1], c[0], _vindPil(grader) + (mid ?? "–") + (st != null ? ` (${st})` : ""),
      _vindFarve(st ?? mid), popup, false).addTo(lag);
  });

  // VD: øjebliksbilledet nærmest tidspunktet (højst 20 min fra)
  const snap = (_vindHist.vd?.snaps || []).reduce((bedst, sn) => {
    const af = Math.abs(Date.parse(sn.t) - tid);
    return af <= 20 * 60000 && (!bedst || af < bedst.af) ? { sn, af } : bedst;
  }, null)?.sn;
  if (snap && _vindKilder.vd) {
    Object.entries(snap.m || {}).forEach(([xy, [ms, ret]]) => {
      const [x, y] = xy.split(",").map(Number);
      const [lon, lat] = proj4("EPSG:25832", "EPSG:4326", [x, y]);
      const grader = _VIND_RETNING[String(ret || "").toUpperCase()];
      const popup = `<strong>💨 Vejdirektoratets vejrstation</strong>`
        + `<br>Vindhastighed: <b>${ms} m/s</b>`
        + `<br><span style="font-size:11px;color:#888">Afspilning · ${_vdEsc(tidTekst)} · Kilde: Vejdirektoratet</span>`;
      _vindMarker(lat, lon, _vindPil(grader) + Math.round(ms), _vindFarve(ms), popup, false).addTo(lagVd);
    });
  }

  vindLayer.clearLayers();
  vindVdLayer.clearLayers();
  if (map.hasLayer(vindLayer))   lag.eachLayer(l => vindLayer.addLayer(l));
  if (map.hasLayer(vindVdLayer)) lagVd.eachLayer(l => vindVdLayer.addLayer(l));
  _vindHist.idx = idx;
  const el = _vindHist.el;
  if (el) {
    el.querySelector(".vind-tid").value = idx;
    el.querySelector(".vind-tid").style.opacity = "";
    el.querySelector(".vind-tidtekst").textContent = tidTekst;
    el.querySelector(".vind-tidtekst").style.color = "";
  }
}

// Mens der hentes, står fremdriften lige ved siden af tidslinjen (hvor
// tidspunktet ellers står), og tidslinjen er dæmpet — så man kan se, at
// der sker noget. Tidspunktet skrives igen, når første billede tegnes.
function _vindAfspillerHenter(tekst) {
  const el = _vindHist.el;
  if (!el) return;
  const t = el.querySelector(".vind-tidtekst");
  t.textContent = tekst;
  t.style.color = "#b45309";
  el.querySelector(".vind-tid").style.opacity = ".4";
}

function _vindAfspillerStatus(tekst) {
  const s = _vindHist.el?.querySelector(".vind-status");
  if (s) s.textContent = tekst;
}

function _vindStop() {
  _vindHist.afspilId++;   // en afspilning, der stadig venter på data, starter ikke
  _vindHist.starter = false;
  if (_vindHist.timer) { clearInterval(_vindHist.timer); _vindHist.timer = null; }
  const k = _vindHist.el?.querySelector(".vind-afspil");
  if (k) k.textContent = "▶";
}

// Går over i afspilning: henter (kun første gang pr. tidsrum) og viser idx
async function _vindGaaTil(idx) {
  if (!_vindHist.aktiv) {
    _vindHist.aktiv = true;
    _vindHist.tider = _vindTider();
    const slider = _vindHist.el.querySelector(".vind-tid");
    slider.max = _vindHist.tider.length - 1;
    if (idx == null) idx = 0;
  }
  if (!_vindHist.henter) _vindHist.henter = _vindHentHistorik();
  _vindHist.el.classList.add("henter");
  await _vindHist.henter;
  _vindHist.el.classList.remove("henter");
  if (!_vindHist.aktiv) return;   // "Nu" blev trykket mens der blev hentet
  _vindTegnFrame(Math.max(0, Math.min(idx ?? _vindHist.idx, _vindHist.tider.length - 1)));
}

function _vindNu() {
  _vindStop();
  _vindHist.aktiv = false;
  _vindHist.henter = null;
  if (_vindHist.el) {
    _vindHist.el.querySelector(".vind-tidtekst").textContent = "Nu (live)";
    _vindHist.el.querySelector(".vind-tidtekst").style.color = "";
    _vindHist.el.querySelector(".vind-tid").style.opacity = "";
    const sl = _vindHist.el.querySelector(".vind-tid");
    sl.value = sl.max;
    _vindAfspillerStatus("");
  }
  if (map.hasLayer(vindLayer) || map.hasLayer(vindVdLayer)) loadVind();
}

function _vindAfspillerOpret() {
  if (_vindHist.el) return _vindHist.el;
  const el = document.createElement("div");
  el.className = "vind-afspiller";
  el.style.cssText = "position:absolute;left:50%;bottom:56px;transform:translateX(-50%);z-index:800;"
    + "background:#fff;border-radius:10px;box-shadow:0 1px 6px rgba(0,0,0,.3);padding:6px 10px;"
    + "display:none;align-items:center;gap:8px;font:13px sans-serif;width:max-content;max-width:calc(100% - 30px);flex-wrap:wrap";
  el.innerHTML = `
    <b style="white-space:nowrap" title="Afspiller vindmålingerne fra DMI og Vejdirektoratet">💨 Vind</b>
    <button type="button" class="vind-afspil" title="Afspil vinden de seneste timer"
      style="font-size:15px;width:32px;height:28px;cursor:pointer;border:1px solid #ccc;border-radius:6px;background:#f5f7fa">▶</button>
    <input type="range" class="vind-tid" min="0" max="24" value="24" style="width:220px;max-width:40vw">
    <span class="vind-tidtekst" style="min-width:150px;font-weight:600">Nu (live)</span>
    <span class="vind-status" style="font-size:11px;color:#b45309"></span>
    <select class="vind-span" title="Hvor langt tilbage">
      <option value="12">12 t</option><option value="24">24 t</option></select>
    <select class="vind-trin" title="Tid mellem billederne">
      <option value="30">30 min</option><option value="60">60 min</option></select>
    <button type="button" class="vind-nu" title="Tilbage til live"
      style="cursor:pointer;border:1px solid #ccc;border-radius:6px;background:#f5f7fa;padding:3px 8px">Nu</button>`;
  L.DomEvent.disableClickPropagation(el);
  L.DomEvent.disableScrollPropagation(el);
  map.getContainer().appendChild(el);
  _vindHist.el = el;

  el.querySelector(".vind-afspil").addEventListener("click", async () => {
    // Kører den, eller venter den på data: stop. Et ekstra klik mens der
    // hentes, startede før en afspilning nr. 2, som pause ikke kunne stoppe.
    if (_vindHist.timer || _vindHist.starter) { _vindHist.starter = false; _vindStop(); return; }
    const mitId = ++_vindHist.afspilId;
    _vindHist.starter = true;
    el.querySelector(".vind-afspil").textContent = "⏸";
    // Fra live eller slutningen: start forfra
    const start = (!_vindHist.aktiv || _vindHist.idx >= _vindHist.tider.length - 1) ? 0 : _vindHist.idx;
    await _vindGaaTil(start);
    if (mitId !== _vindHist.afspilId || !_vindHist.aktiv) return;   // stoppet imens
    _vindHist.starter = false;
    if (_vindHist.timer) clearInterval(_vindHist.timer);
    _vindHist.timer = setInterval(() => {
      if (_vindHist.idx >= _vindHist.tider.length - 1) { _vindStop(); return; }
      _vindTegnFrame(_vindHist.idx + 1);
    }, 800);
  });
  el.querySelector(".vind-tid").addEventListener("input", e => {
    _vindStop();
    _vindGaaTil(Number(e.target.value));
  });
  // Nyt tidsrum eller trin: tilbage til live, så næste afspilning henter forfra
  el.querySelector(".vind-span").addEventListener("change", e => {
    _vindHist.timerSpan = Number(e.target.value); _vindNu();
  });
  el.querySelector(".vind-trin").addEventListener("change", e => {
    _vindHist.trinMin = Number(e.target.value); _vindNu();
  });
  el.querySelector(".vind-nu").addEventListener("click", _vindNu);
  return el;
}

// Afspilleren vises, når mindst ét af de to vindlag er tændt
map.on("overlayadd", e => {
  if (e.layer !== vindLayer && e.layer !== vindVdLayer) return;
  _vindAfspillerOpret().style.display = "flex";
  if (_vindHist.aktiv) _vindTegnFrame(_vindHist.idx);   // vis samme tidspunkt
});
map.on("overlayremove", e => {
  if (e.layer !== vindLayer && e.layer !== vindVdLayer) return;
  if (map.hasLayer(vindLayer) || map.hasLayer(vindVdLayer)) return;
  _vindNu();
  if (_vindHist.el) _vindHist.el.style.display = "none";
  _vindHist.dmi.clear();
});

// ── Lyn (DMI) ────────────────────────────────────────────────────
// Lynnedslag den seneste time. Nyere nedslag står kraftigere end ældre.
var lynLayer    = L.layerGroup();
var lynInterval = null;

// Kort besked når laget tændes, så et tomt kort ikke ligner en fejl
function _lynBesked(tekst) {
  const t = document.createElement("div");
  t.textContent = tekst;
  t.style.cssText = "position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#2c3e50;color:#fff;"
    + "padding:10px 22px;border-radius:8px;z-index:9999;font-size:14px;box-shadow:0 2px 8px rgba(0,0,0,.2);";
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 4000);
}

async function loadLyn(visBesked) {
  const tmp = L.layerGroup();
  try {
    const r = await fetch("https://opendataapi.dmi.dk/v2/lightningdata/collections/observation/items"
      + "?period=latest-hour&bbox=7,54,16,58&limit=10000");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    (d.features || []).forEach(f => {
      const c = f.geometry?.coordinates;
      const p = f.properties || {};
      if (!c) return;
      const min = Math.max(0, Math.round((Date.now() - new Date(p.observed).getTime()) / 60000));
      const opacity = min <= 10 ? 1 : min <= 30 ? 0.7 : 0.4;
      L.marker([c[1], c[0]], {
        icon: L.divIcon({
          className: "",
          html: `<div style="font-size:${min <= 10 ? 18 : 14}px;line-height:1;opacity:${opacity};`
            + `text-shadow:0 0 2px #fff,0 0 2px #fff">⚡</div>`,
          iconSize: [18, 18], iconAnchor: [9, 9]
        })
      }).bindPopup(
        `<strong>⚡ Lynnedslag</strong><br>${_klokkeslaet(p.observed)} (${min} min siden)`
        + (p.amp != null ? `<br>Styrke: ${Math.abs(p.amp)} kA` : "")
        + (p.strokes ? `<br>Antal udladninger: ${p.strokes}` : "")
        + `<br><span style="font-size:11px;color:#888">Kilde: DMI</span>`
      ).addTo(tmp);
    });
  } catch (e) {
    console.warn("DMI lyn fejl:", e.message);
    if (visBesked) _lynBesked("⚡ Lyndata fra DMI kunne ikke hentes lige nu");
    return;
  }
  if (!map.hasLayer(lynLayer)) return;
  lynLayer.clearLayers();
  tmp.eachLayer(l => lynLayer.addLayer(l));
  if (visBesked) {
    const n = tmp.getLayers().length;
    _lynBesked(n ? `⚡ ${n} lynnedslag den seneste time` : "⚡ Ingen lynnedslag i Danmark den seneste time");
  }
  console.log(`✅ DMI lyn: ${tmp.getLayers().length} nedslag seneste time`);
}

// ── Vejtemperatur / glatføre (VD) ────────────────────────────────
// Vejdirektoratets vejrstationer: luft-, vejbane- og dugpunktstemperatur.
// Glatførerisiko: vejbanen er ved/under frysepunktet OG ikke varmere end
// dugpunktet (så kan fugt sætte sig som rim/is). VD opdaterer kun filen i
// vintersæsonen — gamle målinger vises grå med en advarsel.
var vejTempLayer    = L.layerGroup();
var vejTempInterval = null;

async function loadVejTemp() {
  const tmp = L.layerGroup();
  let nyeste = null;
  try {
    const d = await _fetchVdFil("25832/temperatures.point.json");
    (d.features || []).forEach(f => {
      const p = f.properties || {};
      const c = f.geometry?.coordinates;
      if (!c) return;
      const vej  = p.roadSurfaceTemperature != null && p.roadSurfaceTemperature !== "" ? Number(p.roadSurfaceTemperature) : null;
      const luft = p.airTemperature != null && p.airTemperature !== "" ? Number(p.airTemperature) : null;
      const dug  = p.dewPointTemperature != null && p.dewPointTemperature !== "" ? Number(p.dewPointTemperature) : null;
      if (vej == null && luft == null) return;
      if (!nyeste || String(p.measurementTime) > nyeste) nyeste = String(p.measurementTime);
      const gammel = _erGammel(p.measurementTime);

      let farve, status;
      if (gammel)                                      { farve = { bg: "#d5d8dc", fg: "#333" }; status = ""; }
      else if (vej != null && vej <= 1 && dug != null && vej <= dug) { farve = { bg: "#c0392b", fg: "#fff" }; status = "⚠️ Glatførerisiko (vejbane ≤ dugpunkt og ved frysepunktet)"; }
      else if (vej != null && vej <= 0)                { farve = { bg: "#2e86c1", fg: "#fff" }; status = "❄️ Vejbanen er under frysepunktet"; }
      else if (vej != null && vej <= 2)                { farve = { bg: "#aed6f1", fg: "#000" }; status = "Tæt på frysepunktet"; }
      else                                             { farve = { bg: "#eafaf1", fg: "#000" }; status = ""; }

      const vis = vej != null ? vej : luft;
      const tekst = `${vis > 0 ? "+" : ""}${vis}°${vej == null ? " (luft)" : ""}`;
      const [lon, lat] = proj4("EPSG:25832", "EPSG:4326", [c[0], c[1]]);
      const popup = `<strong>🌡 Vejdirektoratets vejrstation</strong>`
        + (status ? `<br><b style="color:${farve.bg === "#c0392b" ? "#c0392b" : "#1f618d"}">${status}</b>` : "")
        + (vej  != null ? `<br>Vejbane: <b>${vej} °C</b>` : "")
        + (luft != null ? `<br>Luft: ${luft} °C` : "")
        + (dug  != null ? `<br>Dugpunkt: ${dug} °C` : "")
        + (p.relativeHumidity ? `<br>Luftfugtighed: ${_vdEsc(p.relativeHumidity)} %` : "")
        + `<br><span style="font-size:11px;color:#888">Målt ${_klokkeslaet(p.measurementTime)} · Kilde: Vejdirektoratet</span>`
        + (gammel ? `<br><span style="color:#b9770e">⚠️ Målingen er over ${_TIMER_GAMMEL} timer gammel — VD opdaterer formentlig kun i vintersæsonen</span>` : "");
      _vindMarker(lat, lon, tekst, farve, popup, gammel).addTo(tmp);
    });
  } catch (e) {
    console.warn("VD vejtemperatur fejl:", e.message);
    return;
  }
  if (!map.hasLayer(vejTempLayer)) return;
  vejTempLayer.clearLayers();
  tmp.eachLayer(l => vejTempLayer.addLayer(l));
  if (nyeste && _erGammel(nyeste)) {
    console.warn(`VD vejtemperatur: nyeste måling er fra ${nyeste} — data opdateres ikke lige nu`);
  }
  console.log(`✅ VD vejtemperatur: ${tmp.getLayers().length} stationer`);
}

// ── Ladestandere (live) — Monta og Eco-Movement (AFIR) ───────────
// Lokationer: ladestandere.json i repoet (GitHub Action'en "Opdater
// ladestandere" henter dem fra Monta og Eco-Movement via vd-proxy hver
// 6. time). Ladesteder fra Eco-Movement har kilde: "eco", Montas har ingen.
// Live-status: vd-proxy /lade/status for de nærmeste ladepunkter (højst 20),
// opdateres hvert 2. minut mens laget er tændt.
// Bruger samme radius som afstandsknapperne (10/25/50/100 km), ellers 25 km.
// Det gamle lag "Ladestandere" (Open Charge Map) er uændret.
var ladeLiveLayer = L.layerGroup();
let _ladeData = null, _ladeHentes = null, _ladeInterval = null, _ladeSeq = 0;
let _ladeKunHurtig = false, _ladePanel = null, _ladeTimer = null, _ladeSoeg = "";
const LADE_MAKS_STATUS = 20;   // de nærmeste ladepunkter; flere giver lang ventetid hos Monta

const LADE_STATUS = {
  available:    { tekst: "Ledig",        farve: "#16a34a" },
  occupied:     { tekst: "Optaget",      farve: "#f59e0b" },
  reserved:     { tekst: "Reserveret",   farve: "#f59e0b" },
  outOfService: { tekst: "Ude af drift", farve: "#dc2626" },
  unknown:      { tekst: "Ukendt",       farve: "#64748b" },   // mørk grå — skal kunne ses på kortet
};
// Monta staver fx "iec62196T2Combo" — opslag uden hensyn til store/små bogstaver
const LADE_STIK = {
  iec62196t2: "Type 2", iec62196t2combo: "CCS", chademo: "CHAdeMO",
  iec62196t1: "Type 1", iec62196t1combo: "CCS1", domesticf: "Schuko",
  domestic_f: "Schuko", teslas: "Tesla", teslar: "Tesla",
};
const _ladeStikNavn = t => LADE_STIK[String(t || "").toLowerCase()] || "";

function _ladeHentData() {
  if (_ladeData) return Promise.resolve(_ladeData);
  if (!_ladeHentes) {
    // ?v= skifter hver time, så en ny fil fra Action'en slår igennem
    _ladeHentes = fetch("ladestandere.json?v=" + Math.floor(Date.now() / 3600000))
      .then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(d => { _ladeData = d; return d; })
      .finally(() => { _ladeHentes = null; });
  }
  return _ladeHentes;
}

// Samlet status for et ladested: ledig hvis ét punkt er ledigt
// Kun en rigtig status tæller som "kendt" — "unknown" (fx fejl ved opslag) gør ikke
const _ladeKendt = (status, evse) => {
  const s = status[evse]?.status;
  return !!s && s !== "unknown";
};

function _ladeStedStatus(sted, status) {
  const s = sted.punkter.map(p => status[p.evse]?.status).filter(x => x && x !== "unknown");
  if (!s.length) return "unknown";
  if (s.includes("available")) return "available";
  if (s.includes("occupied") || s.includes("reserved")) return "occupied";
  if (s.every(x => x === "outOfService")) return "outOfService";
  return "unknown";
}

function _ladeMaksKw(sted) {
  return Math.max(0, ...sted.punkter.map(p => p.kw || 0));
}

function _ladePopup(sted, status) {
  const punkter = sted.punkter.map(p => {
    const st = LADE_STATUS[status[p.evse]?.status] || null;
    const stik = [...new Set(p.stik.map(x => _ladeStikNavn(x.type)).filter(Boolean))].join(" / ") || "Stik ukendt";
    const pris = status[p.evse]?.pris ?? p.pris;
    return `<div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;padding:2px 0;border-bottom:1px solid #f0f0f0">
      <span>${_vdEsc(stik)}${p.kw ? ` · <b>${p.kw} kW</b>` : ""}${pris ? ` · ${pris.toFixed(2).replace(".", ",")} kr./kWh` : ""}</span>
      <span style="white-space:nowrap;color:${st ? st.farve : "#9ca3af"};font-weight:600">${st ? st.tekst : "–"}</span>
    </div>`;
  }).join("");
  const harStatus = sted.punkter.some(p => _ladeKendt(status, p.evse));
  const blevSpurgt = sted.punkter.some(p => status[p.evse]);
  return `<div style="min-width:220px;max-width:300px">
    <strong>🔌 ${_vdEsc(sted.navn || "Ladested")}</strong>
    ${sted.adresse ? `<div>📍 ${_vdEsc(sted.adresse)}</div>` : ""}
    ${sted.operatoer ? `<div>Operatør: ${_vdEsc(sted.operatoer)}</div>` : ""}
    <div style="color:#666;font-size:12px">${sted.afst.toFixed(1).replace(".", ",")} km fra søgt adresse</div>
    <div style="margin-top:5px;max-height:180px;overflow-y:auto">${punkter}</div>
    ${harStatus ? "" : `<div style="font-size:11px;color:#888;margin-top:3px">${blevSpurgt
      ? "Live-status kunne ikke hentes for denne lader lige nu"
      : `Live-status hentes kun for de nærmeste ${LADE_MAKS_STATUS} ladepunkter`}</div>`}
    <div style="font-size:11px;color:#888;margin-top:4px">Kilde: ${sted.kilde === "eco" ? "Eco-Movement" : "Monta"} (AFIR) · CC BY 4.0</div>
  </div>`;
}

function _ladePanelOpret() {
  if (_ladePanel) return;
  _ladePanel = L.control({ position: "bottomleft" });
  _ladePanel.onAdd = function () {
    const d = L.DomUtil.create("div", "lade-panel");
    d.style.cssText = "background:#fff;border-radius:8px;box-shadow:0 1px 6px rgba(0,0,0,.3);padding:8px 10px;"
      + "width:290px;max-width:calc(100vw - 30px);max-height:42vh;overflow-y:auto;font-size:13px;line-height:1.35";
    L.DomEvent.disableClickPropagation(d);
    L.DomEvent.disableScrollPropagation(d);
    d.innerHTML = '<div class="lade-panel-indhold">Henter ladere…</div>';
    d.addEventListener("change", e => {
      if (e.target && e.target.id === "ladeKunHurtig") { _ladeKunHurtig = e.target.checked; loadLadeLive(); }
    });
    // Søg på operatør eller navn — venter et øjeblik, mens der tastes
    let soegTimer = null;
    d.addEventListener("input", e => {
      if (!e.target || e.target.id !== "ladeSoeg") return;
      _ladeSoeg = e.target.value;
      clearTimeout(soegTimer);
      soegTimer = setTimeout(loadLadeLive, 300);
    });
    d.addEventListener("click", e => {
      const knap = e.target.closest("[data-lade-id]");
      if (knap) {
        const m = ladeLiveLayer.getLayers().find(l => l.options.ladeId === knap.dataset.ladeId);
        if (m) { map.setView(m.getLatLng(), Math.max(map.getZoom(), 15)); m.openPopup(); }
      }
      if (e.target.closest(".lade-opdater")) loadLadeLive();
      const op = e.target.closest("[data-lade-op]");
      if (op) { _ladeSoeg = op.dataset.ladeOp; loadLadeLive(); }
    });
    return d;
  };
  _ladePanel.addTo(map);
}

function _ladePanelVis(html) {
  _ladePanelOpret();
  const el = _ladePanel.getContainer().querySelector(".lade-panel-indhold");
  if (!el) return;
  // Søgefeltet må ikke miste fokus/markør, mens der tastes: gem og genskab
  const aktiv = document.activeElement && document.activeElement.id === "ladeSoeg";
  const pos = aktiv ? document.activeElement.selectionStart : null;
  el.innerHTML = html;
  if (aktiv) {
    const f = el.querySelector("#ladeSoeg");
    if (f) { f.focus(); try { f.setSelectionRange(pos, pos); } catch (e) {} }
  }
}

function _ladeTegn(steder, status, data, km, operatoerer) {
  ladeLiveLayer.clearLayers();
  steder.forEach(sted => {
    const st = _ladeStedStatus(sted, status);
    const kw = _ladeMaksKw(sted);
    const r = kw >= 150 ? 12 : kw >= 50 ? 10 : kw >= 22 ? 7 : 6;
    const farve = LADE_STATUS[st].farve;
    L.circleMarker([sted.lat, sted.lon], {
      radius: r, color: st === "unknown" ? "#1f2937" : "#fff", weight: 2, fillColor: farve, fillOpacity: 0.95, ladeId: sted.id,
    }).bindPopup(() => _ladePopup(sted, status), { maxWidth: 320 }).addTo(ladeLiveLayer);
  });

  const top = steder.slice(0, 12).map(sted => {
    const st = _ladeStedStatus(sted, status);
    const ialt = sted.punkter.length;
    const ledige = sted.punkter.filter(p => status[p.evse]?.status === "available").length;
    const harStatus = sted.punkter.some(p => _ladeKendt(status, p.evse));
    return `<div data-lade-id="${_vdEsc(sted.id)}" style="cursor:pointer;padding:4px 2px;border-bottom:1px solid #eee;display:flex;gap:6px;align-items:flex-start">
      <span style="flex-shrink:0;width:10px;height:10px;border-radius:50%;margin-top:4px;background:${LADE_STATUS[st].farve}"></span>
      <span style="flex:1;min-width:0">
        <b>${_vdEsc(sted.navn || "Ladested")}</b> <span style="color:#666">· ${_ladeMaksKw(sted)} kW</span><br>
        <span style="color:#666;font-size:12px">${sted.afst.toFixed(1).replace(".", ",")} km · ${_vdEsc(sted.operatoer || "")}${harStatus ? ` · ${ledige}/${ialt} ledige` : (sted.punkter.some(p => status[p.evse]) ? " · status ukendt" : "")}</span>
      </span>
    </div>`;
  }).join("");

  const opd = data.opdateret ? new Date(data.opdateret).toLocaleString("da-DK", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
  _ladePanelVis(`
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
      <b>🔌 Nærmeste ladere (≤ ${km} km)</b>
      <span class="lade-opdater" title="Opdater" style="cursor:pointer;font-size:15px">↻</span>
    </div>
    <input type="search" id="ladeSoeg" value="${_vdEsc(_ladeSoeg)}" placeholder="Søg operatør eller navn (fx Norlys)"
      style="width:100%;box-sizing:border-box;padding:4px 6px;font-size:12px;border:1px solid #ccc;border-radius:4px;margin-bottom:4px">
    ${!_ladeSoeg && operatoerer && operatoerer.length > 1 ? `<div style="font-size:11px;margin-bottom:4px;line-height:1.6">${
      operatoerer.slice(0, 8).map(([navn, n]) => `<span data-lade-op="${_vdEsc(navn)}" title="Vis kun ${_vdEsc(navn)}"
        style="cursor:pointer;display:inline-block;background:#eef2f7;border-radius:10px;padding:0 7px;margin:0 3px 2px 0">${_vdEsc(navn)} (${n})</span>`).join("")}</div>` : ""}
    <label style="display:flex;align-items:center;gap:5px;font-size:12px;margin-bottom:4px;cursor:pointer">
      <input type="checkbox" id="ladeKunHurtig" ${_ladeKunHurtig ? "checked" : ""}> Kun hurtiglader (≥ 50 kW)
    </label>
    ${top || `<div style="color:#666">${_ladeSoeg ? `Ingen ladere matcher "${_vdEsc(_ladeSoeg)}" inden for ${km} km.` : "Ingen ladere inden for radius. Vælg en større radius (25/50/100 km)."}</div>`}
    ${steder.length > 12 ? `<div style="font-size:12px;color:#666;margin-top:3px">+ ${steder.length - 12} flere på kortet</div>` : ""}
    <div style="font-size:11px;color:#888;margin-top:6px;line-height:1.3">
      Kilde: Monta og Eco-Movement (AFIR) – bl.a. Norlys, EWII, NRGi, Uno-X, Clever, IONITY og Lidl.
      Live-status for de nærmeste ${LADE_MAKS_STATUS} ladepunkter.${opd ? ` Steder opdateret ${opd}.` : ""}
    </div>`);
}

async function loadLadeLive() {
  const seq = ++_ladeSeq;
  const c = (typeof currentMarker !== "undefined" && currentMarker?.getLatLng) ? currentMarker.getLatLng() : null;
  if (!c) {
    ladeLiveLayer.clearLayers();
    _ladePanelVis("🔌 Søg en adresse eller klik på kortet — så vises de nærmeste ladere med live-status.");
    return;
  }
  const km = Math.round((selectedRadius || 25000) / 1000);
  let data;
  try {
    data = await _ladeHentData();
  } catch (e) {
    _ladePanelVis("🔌 Ladedata kunne ikke hentes lige nu (" + _vdEsc(e.message) + ").");
    return;
  }
  if (seq !== _ladeSeq || !map.hasLayer(ladeLiveLayer)) return;

  let steder = (data.steder || [])
    .filter(s => !/oph[øo]rt|nedlagt/i.test(s.navn || ""))   // operatøren har markeret dem som ophørt
    .map(s => ({ ...s, afst: map.distance(c, L.latLng(s.lat, s.lon)) / 1000 }))
    .filter(s => s.afst <= km);
  // Operatører i området (før søgning), flest først — vises som genveje
  const tael = {};
  steder.forEach(s => { if (s.operatoer) tael[s.operatoer] = (tael[s.operatoer] || 0) + 1; });
  const operatoerer = Object.entries(tael).sort((a, b) => b[1] - a[1]);
  const q = _ladeSoeg.trim().toLowerCase();
  if (q) steder = steder.filter(s => (s.operatoer + " " + s.navn + " " + s.adresse).toLowerCase().includes(q));
  if (_ladeKunHurtig) steder = steder.filter(s => _ladeMaksKw(s) >= 50);
  steder.sort((a, b) => a.afst - b.afst);

  _ladeTegn(steder, {}, data, km, operatoerer);   // tegn med det samme, status kommer bagefter

  // Statusopslag går til hver sin kilde: evse= Monta, eco= Eco-Movement
  const evse = [], eco = [];
  for (const s of steder) {
    for (const p of s.punkter) {
      if (p.evse && evse.length + eco.length < LADE_MAKS_STATUS) (s.kilde === "eco" ? eco : evse).push(p.evse);
    }
    if (evse.length + eco.length >= LADE_MAKS_STATUS) break;
  }
  if (!evse.length && !eco.length) return;
  let status = {};
  try {
    const qs = [evse.length ? "evse=" + encodeURIComponent(evse.join(",")) : "",
                eco.length  ? "eco="  + encodeURIComponent(eco.join(","))  : ""].filter(Boolean).join("&");
    const r = await fetch(`${VD_PROXY}/lade/status?${qs}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
    status = j.status || {};
    const fejl = Object.entries(status).filter(([, v]) => v.fejl);
    if (fejl.length) console.warn(`Ladestatus: ${fejl.length} af ${Object.keys(status).length} opslag fejlede, fx ${fejl[0][0]}: ${fejl[0][1].fejl}`);
  } catch (e) {
    console.warn("Ladestatus kunne ikke hentes:", e.message);
  }
  if (seq !== _ladeSeq || !map.hasLayer(ladeLiveLayer)) return;
  _ladeTegn(steder, status, data, km, operatoerer);
}

// Ny søgning, klik på kortet eller ny radius: hent igen (kun når laget er tændt)
function _ladeOpdaterSnart(ms) {
  if (!map.hasLayer(ladeLiveLayer)) return;
  clearTimeout(_ladeTimer);
  _ladeTimer = setTimeout(loadLadeLive, ms);
}
map.on("click", () => _ladeOpdaterSnart(800));
["btn10", "btn25", "btn50", "btn100"].forEach(id => {
  const b = document.getElementById(id);
  if (b) b.addEventListener("click", () => _ladeOpdaterSnart(100));
});
if (typeof placeMarkerAndZoom === "function") {
  const _origPlaceLade = window.placeMarkerAndZoom;
  window.placeMarkerAndZoom = function () {
    const r = _origPlaceLade.apply(this, arguments);
    _ladeOpdaterSnart(300);
    return r;
  };
}

map.on("overlayadd", function (e) {
  if (e.layer !== ladeLiveLayer) return;
  _ladePanelOpret();
  loadLadeLive();
  if (!_ladeInterval) _ladeInterval = setInterval(loadLadeLive, 2 * 60 * 1000);
});
map.on("overlayremove", function (e) {
  if (e.layer !== ladeLiveLayer) return;
  if (_ladeInterval) { clearInterval(_ladeInterval); _ladeInterval = null; }
  clearTimeout(_ladeTimer);
  _ladeSeq++;
  ladeLiveLayer.clearLayers();
  if (_ladePanel) { _ladePanel.remove(); _ladePanel = null; }
});

// Start lag-indlæsning ved overlayadd
function _startDmiInterval() {
  loadDmiTemperatur();
  if (!dmiTempInterval) dmiTempInterval = setInterval(loadDmiTemperatur, 10 * 60 * 1000);
}
function _startVdInterval() {
  loadVdTrafik();
  if (!vdTrafikInterval) vdTrafikInterval = setInterval(loadVdTrafik, 5 * 60 * 1000);
}
function _startVdAdvarselInterval() {
  loadVdAdvarsler();
  if (!vdAdvarselInterval) vdAdvarselInterval = setInterval(loadVdAdvarsler, 5 * 60 * 1000);
}

// Vind, lyn og vejtemperatur: egne handlere, så de eksisterende
// overlayadd/overlayremove-kæder ikke røres
const _vejrLag = [
  { lag: () => vindLayer,    load: () => loadVind("dmi"), ms: 10 * 60 * 1000, iv: () => vindInterval,    set: v => { vindInterval = v; } },
  { lag: () => vindVdLayer,  load: () => loadVind("vd"),  ms: 10 * 60 * 1000, iv: () => vindVdInterval,  set: v => { vindVdInterval = v; } },
  { lag: () => lynLayer,     load: (f) => loadLyn(f),   ms:  2 * 60 * 1000, iv: () => lynInterval,     set: v => { lynInterval = v; } },
  { lag: () => vejTempLayer, load: () => loadVejTemp(), ms: 10 * 60 * 1000, iv: () => vejTempInterval, set: v => { vejTempInterval = v; } },
];
map.on("overlayadd", function(e) {
  const x = _vejrLag.find(v => v.lag() === e.layer);
  if (!x) return;
  x.load(true);                               // true = første hentning (lyn viser besked)
  if (!x.iv()) x.set(setInterval(() => x.load(false), x.ms));
});
map.on("overlayremove", function(e) {
  const x = _vejrLag.find(v => v.lag() === e.layer);
  if (!x) return;
  if (x.iv()) { clearInterval(x.iv()); x.set(null); }
  x.lag().clearLayers();
});

var redningsnrLayer = L.tileLayer.wms("https://kort.strandnr.dk/geoserver/nobc/ows", {
  layers: "Redningsnummer",
  format: "image/png",
  transparent: true,
  version: "1.3.0",
  attribution: "Data: redningsnummer.dk"
});

var rutenummerLayer = L.tileLayer.wms("https://geocloud.vd.dk/VM/wms", {
  layers: "rutenummereret-vejnet",
  format: "image/png",
  transparent: true,
  version: "1.3.0",
  attribution: "© Vejdirektoratet"
});

// Km-markeringer på statsvejnettet fra VD GeoCloud (VM WMS)
// Bruges som visuelt hjælpelag — især nyttigt når VD's referencing-API er nede
var kmMaerkerLayer = L.tileLayer.wms("https://geocloud.vd.dk/VM/wms", {
  layers: "km_maerker_vd",
  format: "image/png",
  transparent: true,
  version: "1.1.1",
  opacity: 0.85,
  attribution: "© Vejdirektoratet"
});

// Rastepladser til store køretøjer (modulvogntog) — nyttigt til reddere der holder pause
var rastepladserLayer = L.tileLayer.wms("https://geocloud.vd.dk/VM/wms", {
  layers: "rastepladser",
  format: "image/png",
  transparent: true,
  version: "1.1.1",
  opacity: 0.9,
  attribution: "© Vejdirektoratet"
});

// Frakørsler på statsvejnettet fra VD GeoCloud
var frakorslerLayer = L.tileLayer.wms("https://geocloud.vd.dk/VM/wms", {
  layers: "frakorsler",
  format: "image/png",
  transparent: true,
  version: "1.1.1",
  opacity: 0.9,
  attribution: "© Vejdirektoratet"
});

/***************************************************
 * Falck Ass-lag
 ***************************************************/
var falckAssLayer = L.geoJSON(null, {
  onEachFeature: function(feature, layer) {
    // Stationsdata (FalckStationer_data.json) har felterne name, address og id.
    // "tekst" bevares som reserve, hvis filen engang får det felt.
    const p = feature.properties || {};
    const e = s => String(s).replace(/[&<>"']/g,
      c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const navn    = p.name || p.tekst || "Falck Ass";
    const adresse = p.address || "";
    const nr      = p.id != null ? String(p.id).trim() : "";
    // "Ved Lunden 9, 3700 Rønne" vises som to linjer: vej og postnr/by
    const adrLinjer = adresse.split(",").map(x => x.trim()).filter(Boolean);
    layer.bindPopup("<strong>" + (nr ? e(nr) + " " : "") + e(navn) + "</strong>"
      + adrLinjer.map(x => "<br>" + e(x)).join(""));
  },
  style: function() {
    return { color: "orange" };
  }
});

fetch("FalckStationer_data.json")
  .then(response => response.json())
  .then(data => {
    falckAssLayer.addData(data);
    console.log("Falck Ass data loaded", data);
  })
  .catch(err => console.error("Fejl ved hentning af Falck Ass data:", err));

/***************************************************
 * Kommunegrænser
 ***************************************************/
var kommunegrænserLayer = L.geoJSON(null, {
  style: function() {
    return {
      color: "#3388ff",
      weight: 2,
      fillOpacity: 0
    };
  }
});
var kommuneGeoJSON = null;

// Kommune- og postnummergrænser ligger som faste filer i repo'et.
// DAWA lukkede 1/10-2026, og Datafordelerens grænser er 34 MB / 21 MB i
// fuld opløsning (de forenklede udgaver er tomme). Filerne er dannet fra
// DAGI, forenklet til ca. 25 m og har DAWA's feltnavne (kode/navn, nr/navn).
// Postnumrene har desuden "kommune" = den kommune der dækker mest af dem.
fetch("kommuner.geojson")
  .then(response => {
    if (!response.ok) throw new Error("kommuner.geojson HTTP " + response.status);
    return response.json();
  })
  .then(data => {
    kommunegrænserLayer.addData(data);
    kommuneGeoJSON = data;
    console.log("Kommunegrænser indlæst:", (data.features || []).length, "kommuner");
  })
  .catch(err => console.error("Fejl ved hentning af kommunegrænser:", err));

// Postnummergrænser — hentes første gang nogen beder om dem og deles
// derefter (disponeringsområder og leverandørmodulet).
var _postnumreGeoP = null;
function hentPostnumreGeo() {
  if (!_postnumreGeoP) {
    _postnumreGeoP = fetch("postnumre.geojson")
      .then(r => {
        if (!r.ok) throw new Error("postnumre.geojson HTTP " + r.status);
        return r.json();
      })
      .catch(err => { _postnumreGeoP = null; throw err; });
  }
  return _postnumreGeoP;
}

// Stednavne i søgelisten (24/12-2026): Bifrost giver kun kommune, ikke
// postnummer. Postnummeret findes her ud fra stednavnets punkt og
// postnumre.geojson (punkt-i-flade, ingen ekstra netværkskald). Ligger
// punktet uden for alle postnumre (fx på vand), vises kommunen fra Bifrost.
var _stedPostnrGeo = null;      // sættes når postnumre.geojson er hentet
var _stedPostnrBbox = null;     // [minX,minY,maxX,maxY] pr. postnummer, bygges én gang
function _postnrVedPunkt(lat, lon) {
  var feats = _stedPostnrGeo && _stedPostnrGeo.features;
  if (!feats || typeof turf === "undefined") return null;
  if (!_stedPostnrBbox) _stedPostnrBbox = feats.map(function(f) {
    try { return turf.bbox(f); } catch (e) { return null; }
  });
  var pt = turf.point([lon, lat]);
  for (var i = 0; i < feats.length; i++) {
    var b = _stedPostnrBbox[i];
    if (!b || lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
    try { if (turf.booleanPointInPolygon(pt, feats[i])) return feats[i].properties || null; } catch (e) {}
  }
  return null;
}
function _stednavnUndertekst(point, kommuner) {
  try {
    var k = point && point.coordinates;
    if (k && k.length >= 2) {
      var ll = proj4("EPSG:25832", "EPSG:4326", [Number(k[0]), Number(k[1])]);
      var p = _postnrVedPunkt(ll[1], ll[0]);
      if (p && p.nr) return p.nr + " " + (p.navn || "");
    }
  } catch (e) { console.warn("Stednavn postnummer:", e); }
  var kn = (Array.isArray(kommuner) ? kommuner : []).map(function(x) { return x && x.kommune; }).filter(Boolean);
  return kn.length ? kn.join(" / ") + " Kommune" : "";
}


/***************************************************
 * Disponeringsområder (postnumre)
 * Viser 5 disponeringsområder som farvede flader med grå navne.
 * Geometri hentes fra DAWA ved første aktivering af laget.
 * BEMÆRK: fladerne er interactive:false, så kortklik (adresseopslag)
 * stadig virker uhindret under laget.
 ***************************************************/
var dispOmrLayer   = L.layerGroup();
var _dispRenderer  = L.canvas({ padding: 0.5 });
var _dispIndlaest  = false;
var _dispIndlaeser = false;

function _dispToast(tekst, ms) {
  try {
    var t = document.getElementById("dispOmrToast");
    if (!t) {
      t = document.createElement("div");
      t.id = "dispOmrToast";
      t.style.cssText = "position:fixed;bottom:24px;left:50%;transform:translateX(-50%);" +
                        "background:rgba(44,62,80,0.94);color:#fff;padding:9px 20px;border-radius:8px;" +
                        "z-index:9999;font-size:14px;box-shadow:0 2px 8px rgba(0,0,0,0.25);pointer-events:none;";
      document.body.appendChild(t);
    }
    t.textContent = tekst;
    t.style.display = "block";
    if (t._dispTimer) clearTimeout(t._dispTimer);
    if (ms) t._dispTimer = setTimeout(function() { t.style.display = "none"; }, ms);
  } catch (e) {
    console.warn("Disponeringsområder (toast):", e);
  }
}

function _dispToastSkjul() {
  var t = document.getElementById("dispOmrToast");
  if (t) t.style.display = "none";
}

/**
 * Henter postnummer-geometri fra den faste fil postnumre.geojson
 * (klippet til land, ligesom DAWA's landpostnumre var).
 * Returnerer { nr: feature } for de ønskede numre.
 */
function _dispHentGeometri(nrListe) {
  var oenskes = {};
  nrListe.forEach(function(nr) { oenskes[nr] = true; });
  return hentPostnumreGeo().then(function(g) {
    var samlet = {};
    ((g && g.features) || []).forEach(function(f) {
      var nr = parseInt(f.properties && f.properties.nr, 10);
      if (!isNaN(nr) && oenskes[nr]) samlet[nr] = f;
    });
    return samlet;
  });
}

function _dispByg() {
  if (_dispIndlaest || _dispIndlaeser) return;
  _dispIndlaeser = true;
  _dispToast("Henter disponeringsområder …");

  fetch("disponeringsomraader.json")
    .then(function(r) {
      if (!r.ok) throw new Error("disponeringsomraader.json HTTP " + r.status);
      return r.json();
    })
    .then(function(data) {
      var omr = (data && data.omraader) || [];
      var alle = [];
      omr.forEach(function(o) {
        (o.postnumre || []).forEach(function(p) {
          // Tyske postnumre (24937/24983) findes ikke i de danske data – springes over
          if (p >= 1000 && p <= 9999 && alle.indexOf(p) === -1) alle.push(p);
        });
      });
      return _dispHentGeometri(alle).then(function(geo) {
        return { omr: omr, geo: geo };
      });
    })
    .then(function(res) {
      dispOmrLayer.clearLayers();
      var manglende = 0;

      res.omr.forEach(function(o) {
        var feats = [];
        (o.postnumre || []).forEach(function(p) {
          if (res.geo[p]) feats.push(res.geo[p]);
          else if (p >= 1000 && p <= 9999) manglende++;
        });

        if (feats.length) {
          // Ens streg- og fyldfarve = ingen synlige postnummergrænser inde i området
          L.geoJSON({ type: "FeatureCollection", features: feats }, {
            renderer: _dispRenderer,
            interactive: false,
            style: {
              color: o.farve,
              weight: 1,
              opacity: 0.30,
              fillColor: o.farve,
              fillOpacity: 0.22
            }
          }).addTo(dispOmrLayer);
        }

        if (o.label && o.label.length === 2) {
          L.marker([o.label[0], o.label[1]], {
            interactive: false,
            keyboard: false,
            icon: L.divIcon({
              className: "",
              iconSize: [0, 0],
              iconAnchor: [0, 0],
              html: '<div style="position:absolute;left:0;top:0;transform:translate(-50%,-50%);' +
                    'white-space:nowrap;pointer-events:none;font-size:15px;font-weight:600;' +
                    'letter-spacing:0.5px;color:#6b6b6b;' +
                    'text-shadow:0 0 3px #fff,0 0 3px #fff,0 0 3px #fff,0 0 4px #fff;">' +
                    (o.navn || "") + '</div>'
            })
          }).addTo(dispOmrLayer);
        }
      });

      _dispIndlaest  = true;
      _dispIndlaeser = false;
      _dispToast(manglende
        ? "Disponeringsområder vist (" + manglende + " postnumre uden geometri)"
        : "Disponeringsområder vist", 2500);
      console.log("Disponeringsområder tegnet. Postnumre uden geometri:", manglende);
    })
    .catch(function(err) {
      _dispIndlaeser = false;
      console.error("Fejl ved indlæsning af disponeringsområder:", err);
      _dispToast("Kunne ikke hente disponeringsområder", 4000);
    });
}

// Egne handlere – rører ikke de eksisterende overlayadd/overlayremove-kæder
map.on("overlayadd", function(e) {
  if (e.layer === dispOmrLayer) _dispByg();
});
map.on("overlayremove", function(e) {
  if (e.layer === dispOmrLayer) _dispToastSkjul();
});

/***************************************************
 * Lagkontrol / overlays
 ***************************************************/
var dbSmsLayer     = L.layerGroup();
var dbJournalLayer = L.layerGroup();
var border25Layer  = L.layerGroup();
var chargeMapLayer = L.layerGroup();

// NYT: lag til at samle ekstra markører, når "Behold markører" er slået til
var keepMarkersLayer   = L.layerGroup();
var keepMarkersEnabled = false;

// Global reference til "seneste" markør (bruges bl.a. til radius)
var currentMarker;

// Global position for seneste valgte punkt (adressesøgning eller klik)
// Bruges bl.a. af matrikel-laget til at vide hvor det skal slå op
var currentLat = null;
var currentLon = null;

var originalBorderCoords = [];
fetch("dansk-tysk-grænse.geojson")
  .then(r => r.json())
  .then(g => {
    originalBorderCoords = g.features[0].geometry.coordinates;
    var offsetCoords = originalBorderCoords.map(function(coord) {
      var lon = coord[0], lat = coord[1];
      var [x, y] = proj4("EPSG:4326", "EPSG:25832", [lon, lat]);
      y -= 25000;
      var [lon2, lat2] = proj4("EPSG:25832", "EPSG:4326", [x, y]);
      return [lat2, lon2];
    });
    L.polyline(offsetCoords, {
      color: 'red',
      weight: 2,
      dashArray: '5,5'
    }).addTo(border25Layer);
  })
  .catch(err => console.warn("Kunne ikke indlæse dansk-tysk grænse:", err.message));

fetch("svensk-grænse.geojson")
  .then(r => r.json())
  .then(g => {
    var coords = g.features[0].geometry.coordinates;
    var swOffset = coords.map(function(coord) {
      var lon = coord[0], lat = coord[1];
      var [x, y] = proj4("EPSG:4326", "EPSG:25832", [lon, lat]);
      y += 25000;
      var [lon2, lat2] = proj4("EPSG:25832", "EPSG:4326", [x, y]);
      return [lat2, lon2];
    });
    L.polyline(swOffset, {
      color: 'red',
      weight: 2,
      dashArray: '5,5'
    }).addTo(border25Layer);
  })
  .catch(err => console.warn("Kunne ikke indlæse svensk grænse:", err.message));

const baseMaps = {
  "OpenStreetMap": osmLayer,
  "Satellit": ortofotoLayer
};

const overlayMaps = {
  "Strandposter": redningsnrLayer,
  "Falck Ass": falckAssLayer,
  "Kommunegrænser": kommunegrænserLayer,
  "Disponeringsområder": dispOmrLayer,
  "DB SMS kort": dbSmsLayer,
  "DB Journal": dbJournalLayer,
  "25 km grænse": border25Layer,
  //"Ladestandere": chargeMapLayer,
  "Rutenummereret vejnet": rutenummerLayer,
  "🛣️ CVF vejklassifikation": cvfVejeLayer,
  // NYT: overlay til at beholde markører
  "Behold markører": keepMarkersLayer
};
// Tilføj vejrlag, hvis API-nøgle er sat
// RainViewer tilføjes når det er loadet (async)
// Temperatur (OWM) er fjernet – bruges ikke
overlayMaps["📍 Km-markeringer (VD)"] = kmMaerkerLayer;
  overlayMaps["🅿️ Rastepladser (store køretøjer)"] = rastepladserLayer;
  overlayMaps["🔀 Frakørsler (statsveje)"] = frakorslerLayer;
  overlayMaps["🌡 Temperatur (DMI)"] = dmiTempLayer;
overlayMaps["🚧 Vejarbejder (VD)"] = vdTrafikLayer;
overlayMaps["⚠️ Advarsler (VD)"] = vdAdvarselLayer;
overlayMaps["💨 Vind (DMI)"] = vindLayer;
overlayMaps["💨 Vind (VD)"] = vindVdLayer;
overlayMaps["⚡ Lyn (DMI)"] = lynLayer;
overlayMaps["🧊 Vejtemperatur (VD)"] = vejTempLayer;
overlayMaps["🔌 Ladestandere (live)"] = ladeLiveLayer;
/***************************************************
 * Beskyttede arealer (fredninger, §3, Natura 2000 m.m.)
 *
 * Data fra Miljøstyrelsen / Danmarks Miljøportal via Vejdirektoratets
 * kortserver kort.vd.dk (ArcGIS, CORS åben for kortet).
 * 1) Laget "🛡️ Beskyttede arealer" viser fladerne (export-billeder pr. flise).
 * 2) Matrikel-popuppen får en linje om hvad der ligger på eller op til
 *    matriklen (_paragrafTjek): først selve fladen (skærer/rører), dernæst
 *    skellet + 5 m for de temaer der ikke ramte.
 ***************************************************/
const PARA_URL    = "https://kort.vd.dk/server/rest/services/Grunddata";
const PARA_SKEL_M = 5;
const PARA_TEMAER = [
  { navn: "Fredning",                       tj: "Fredede_områder",              lag: 2, felt: "fred_navn" },
  { navn: "Bekendtgørelsesfredning",        tj: "Fredede_områder",              lag: 1 },
  { navn: "Fredning (forslag)",             tj: "Fredede_områder",              lag: 3, felt: "fred_navn" },
  { navn: "Natur-/vildtreservat",           tj: "Fredede_områder",              lag: 4, felt: "res_tnavn" },
  { navn: "§3 beskyttet natur",             tj: "Beskyttet_natur",              lag: 4, felt: "natyp_navn" },
  { navn: "§3 beskyttet vandløb",           tj: "Beskyttet_natur",              lag: 5 },
  { navn: "Natura 2000 (habitat)",          tj: "Natura_2000_områder",          lag: 2, felt: "objektnavn" },
  { navn: "Natura 2000 (fugle)",            tj: "Natura_2000_områder",          lag: 1, felt: "objektnavn" },
  { navn: "Fredet fortidsminde",            tj: "Fredede_fortidsminder",        lag: 8, felt: "anlaegstype" },
  { navn: "Fortidsmindebeskyttelseslinje",  tj: "Fredede_fortidsminder",        lag: 7, felt: "anlaegstype" },
  { navn: "Fredskov",                       tj: "Fredskov",                     lag: 2 },
  { navn: "Strandbeskyttelse",              tj: "Strandbeskyttelse",            lag: 2 },
  { navn: "Klitfredning",                   tj: "Klitfredning",                 lag: 2 },
  { navn: "Skovbyggelinje",                 tj: "Skovbyggelinjer",              lag: 1 },
  { navn: "Søbeskyttelseslinje",            tj: "Søbeskyttelseslinjer",         lag: 1 },
  { navn: "Åbeskyttelseslinje",             tj: "Åbeskyttelseslinjer",          lag: 1 },
  { navn: "Kirkebyggelinje",                tj: "Kirkebyggelinjer",             lag: 1 },
  { navn: "Beskyttet sten- og jorddige",    tj: "Beskyttede_sten_og_jorddiger", lag: 2 },
  { navn: "Fredet bygning",                 tj: "Fredede_bygninger",            lag: 3, felt: "adresse" },
];

// Ét opslag i ét tema. Uden navnefelt tælles blot antal.
async function _paraHent(tema, geom, geomType, medAfstand) {
  const p = new URLSearchParams({
    geometry: JSON.stringify(geom), geometryType: geomType, inSR: "25832",
    spatialRel: "esriSpatialRelIntersects", returnGeometry: "false", f: "json"
  });
  if (tema.felt) { p.set("outFields", tema.felt); p.set("resultRecordCount", "50"); }
  else p.set("returnCountOnly", "true");
  if (medAfstand) { p.set("distance", String(PARA_SKEL_M)); p.set("units", "esriSRUnit_Meter"); }
  const r = await fetch(`${PARA_URL}/${encodeURIComponent(tema.tj)}/MapServer/${tema.lag}/query`,
                        { method: "POST", body: p });
  const d = await r.json();
  if (!r.ok || d.error) throw new Error("kort.vd.dk " + (d.error ? d.error.code : r.status));
  if (!tema.felt) return { n: d.count || 0, navne: [] };
  const navne = [...new Set((d.features || [])
    .map(f => String((f.attributes || {})[tema.felt] || "").trim()).filter(Boolean))];
  return { n: (d.features || []).length, navne };
}

// Tjekker alle temaer for et jordstykke (MAT-geometrien er i EPSG:25832)
async function _paragrafTjek(js) {
  const rings = [];
  ((js.lodfladeRepraesentationJordstykke || {}).nodes || []).forEach(n => {
    const g = n && n.geometri && n.geometri.wkt ? wellknown.parse(n.geometri.wkt) : null;
    if (!g) return;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
    polys.forEach(poly => poly.forEach(ring =>
      rings.push(ring.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100]))));
  });
  if (!rings.length) return null;
  const sr = { wkid: 25832 };
  const svar = await Promise.all(PARA_TEMAER.map(async t => {
    try {
      const paa = await _paraHent(t, { rings, spatialReference: sr }, "esriGeometryPolygon", false);
      if (paa.n) return { t, hvor: "paa", navne: paa.navne };
      const ved = await _paraHent(t, { paths: rings, spatialReference: sr }, "esriGeometryPolyline", true);
      if (ved.n) return { t, hvor: "ved", navne: ved.navne };
      return null;
    } catch (e) {
      console.warn("Beskyttelsestjek fejlede for", t.navn, e);
      return { t, fejl: true };
    }
  }));
  return svar.filter(Boolean);
}

function _paraHtml(res) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  let h = `<hr style="margin:4px 0"><strong>🛡️ Beskyttelse</strong><br>`;
  if (!res) return h + `<span style="color:#888">Kunne ikke tjekkes</span>`;
  const fund = res.filter(r => !r.fejl), fejl = res.filter(r => r.fejl);
  if (!fund.length) h += `<span style="color:#27ae60">Ingen fredning, §3, Natura 2000, bygge-/beskyttelseslinjer m.m. på eller op til matriklen</span>`;
  fund.forEach(r => {
    const navne = r.navne.length ? ": " + esc(r.navne.slice(0, 4).join(", ")) + (r.navne.length > 4 ? " …" : "") : "";
    const hvor  = r.hvor === "ved" ? ` <span style="color:#888">(op til skel, &lt; ${PARA_SKEL_M} m)</span>` : "";
    h += `• <strong>${esc(r.t.navn)}</strong>${navne}${hvor}<br>`;
  });
  if (fejl.length) h += `<span style="color:#888;font-size:11px">Ikke tjekket: ${esc(fejl.map(r => r.t.navn).join(", "))}</span>`;
  return h;
}
var _paraSeq = 0;

// Viser fladerne fra en ArcGIS MapServer som fliser (export pr. 256 px flise)
var _ArcExportLag = L.TileLayer.extend({
  getTileUrl: function (c) {
    const ts = this.getTileSize();
    const nw = L.CRS.EPSG3857.project(this._map.unproject([c.x * ts.x, c.y * ts.y], c.z));
    const se = L.CRS.EPSG3857.project(this._map.unproject([(c.x + 1) * ts.x, (c.y + 1) * ts.y], c.z));
    return `${this._url}/export?bbox=${nw.x},${se.y},${se.x},${nw.y}&bboxSR=3857&imageSR=3857` +
           `&size=${ts.x},${ts.y}&dpi=96&format=png32&transparent=true&layers=show:${this.options.vis}&f=image`;
  }
});
function _paraLag(tj, vis) {
  return new _ArcExportLag(`${PARA_URL}/${encodeURIComponent(tj)}/MapServer`,
    { vis, opacity: 0.55, minZoom: 12, maxZoom: 21, attribution: "Beskyttede arealer: MST / Danmarks Miljøportal" });
}
var beskyttetLayer = L.layerGroup([
  _paraLag("Natura_2000_områder", "2,1"),
  _paraLag("Fredede_områder", "2,1,4"),
  _paraLag("Strandbeskyttelse", "2"),
  _paraLag("Klitfredning", "2"),
  _paraLag("Fredskov", "2"),
  _paraLag("Beskyttet_natur", "4,5"),
  _paraLag("Fredede_fortidsminder", "7,8"),
]);
overlayMaps["🛡️ Beskyttede arealer"] = beskyttetLayer;
overlayMaps["📐 Matrikel"] = matrikelLayer;

// Venter på at RainViewer-laget bliver klar. Uden en øvre grænse ville
// timeren køre for evigt (2 gange i sekundet) hvis RainViewer aldrig svarer
// — fx hvis api.rainviewer.com er blokeret. 60 forsøg = 30 sekunder.
let _rvForsoeg = 0;
const _rvInterval = setInterval(() => {
  if (rainViewerLayer) {
    clearInterval(_rvInterval);
    overlayMaps["🌧 Nedbørsradar"] = rainViewerLayer;
    if (typeof layerControl !== "undefined") {
      layerControl.addOverlay(rainViewerLayer, "🌧 Nedbørsradar");
    }
    return;
  }
  if (++_rvForsoeg >= 60) {
    clearInterval(_rvInterval);
    console.warn("Nedbørsradar blev ikke klar inden for 30 sek. — laget vises ikke");
  }
}, 500);
const layerControl = L.control.layers(baseMaps, overlayMaps, { position: 'topright' }).addTo(map);

// ── Km-markerings forklaring ──────────────────────────────────────
// Vises kun når "Km-markeringer (VD)"-laget er aktivt
const kmForklaringCtrl = L.control({ position: "bottomleft" });
kmForklaringCtrl.onAdd = function() {
  const div = L.DomUtil.create("div", "");
  div.style.cssText = [
    "background:rgba(255,255,255,0.93)",
    "border:1px solid #c0392b",
    "border-radius:6px",
    "padding:8px 11px",
    "font-size:12px",
    "line-height:1.6",
    "max-width:230px",
    "box-shadow:0 2px 6px rgba(0,0,0,0.18)"
  ].join(";");
  div.innerHTML = [
    "<strong style='color:#c0392b'>📍 Km-markeringer — format</strong>",
    "<hr style='margin:4px 0;border-color:#eee'>",
    "<code style='font-size:11px'>60 - 0 140/0000</code>",
    "<table style='margin-top:4px;font-size:11px;border-collapse:collapse'>",
    "  <tr><td style='color:#888;padding-right:6px'>60</td><td>Vejnummer</td></tr>",
    "  <tr><td style='color:#888;padding-right:6px'>0</td><td>Forgrening (0 = hovedstrækning)</td></tr>",
    "  <tr><td style='color:#888;padding-right:6px'>140</td><td>Km-mærke</td></tr>",
    "  <tr><td style='color:#888;padding-right:6px'>/0000</td><td>Meter (0 = præcis ved pælen)</td></tr>",
    "</table>"
  ].join("");
  return div;
};

map.on("overlayadd", function(e) {
  if (e.layer === kmMaerkerLayer) {
    kmForklaringCtrl.addTo(map);
    // Flyt boksen op så den ikke dækker kommunekode-baren i bunden
    const el = kmForklaringCtrl.getContainer();
    if (el) el.style.marginBottom = "28px";
  }
});
map.on("overlayremove", function(e) {
  if (e.layer === kmMaerkerLayer) kmForklaringCtrl.remove();
});
layerControl.getContainer().classList.add("main-ar-ctrl");

// ── Lagvælger: åbn/luk ved klik, ligesom Disp ────────────────────
// Leaflet åbner listen, når musen er over den, og lukker den, når musen
// forlader den. Det er bøvlet, når der er travlt. Nu: klik på lag-ikonet
// åbner, klik igen lukker. Klik på kortet lukker også (Leaflets egen
// opførsel, uændret — samme som Disp-panelet).
(function () {
  const ctrl   = layerControl;
  const boks   = ctrl.getContainer();
  const ikon   = boks.querySelector(".leaflet-control-layers-toggle");
  // Fjern Leaflets mus-over/mus-ud (registreret i _initLayout med ctrl som kontekst)
  L.DomEvent.off(boks, { mouseenter: ctrl._expandSafely, mouseleave: ctrl.collapse }, ctrl);
  // Fanger klikket på ikonet, før Leaflets egen handler (som kun kan åbne).
  boks.addEventListener("click", function (e) {
    if (!ikon || !ikon.contains(e.target)) return;
    if (boks.classList.contains("leaflet-control-layers-expanded")) {
      e.preventDefault();
      e.stopPropagation();
      ctrl.collapse();
    } else {
      // Den åbne liste dækker Disp-panelet — luk det, så de ikke ligger oven i hinanden
      const disp = document.getElementById("levDispPanel");
      if (disp) disp.classList.remove("lev-disp-panel-aaben");
    }
  }, true);
})();

// ── Lagvælger: grupper der kan foldes ud/ind ─────────────────────
// Lagene samles i grupper (Vejr, Trafik …). Leaflets egne rækker og
// flueben flyttes blot ind i grupperne, så tænd/sluk virker præcis som før.
// Leaflet bygger listen forfra, hver gang et lag tilføjes (fx Nedbørsradar
// og Værksteder, som kommer lidt efter opstart) — derfor lægges
// grupperingen på igen efter hver opbygning.
// Lag der ikke står i en gruppe (fx Værksteder) står løst øverst, så et nyt
// lag aldrig forsvinder. "Behold markører" er en indstilling og står nederst.
const LAG_GRUPPER = [
  { id: "vejr",    navn: "🌦️ Vejr",               lag: ["🌧 Nedbørsradar", "🌡 Temperatur (DMI)", "💨 Vind (DMI)", "💨 Vind (VD)", "🧊 Vejtemperatur (VD)", "⚡ Lyn (DMI)"] },
  { id: "trafik",  navn: "🚦 Trafik (live)",       lag: ["⚠️ Advarsler (VD)", "🚧 Vejarbejder (VD)"] },
  { id: "veje",    navn: "🛣️ Veje",                lag: ["📍 Km-markeringer (VD)", "Rutenummereret vejnet", "🛣️ CVF vejklassifikation", "🅿️ Rastepladser (store køretøjer)", "🔀 Frakørsler (statsveje)"] },
  { id: "omraade", navn: "🗺️ Grænser og områder",  lag: ["Kommunegrænser", "Disponeringsområder", "25 km grænse", "📐 Matrikel", "🛡️ Beskyttede arealer"] },
  { id: "steder",  navn: "📍 Steder",              lag: ["Strandposter", "Falck Ass", "🔌 Ladestandere (live)", "Ladestandere"] },
  { id: "links",   navn: "🔗 Links",               lag: ["DB SMS kort", "DB Journal"] },
];
const LAG_NEDERST = ["Behold markører"];
// Korte forklaringer under et lag i listen
const LAG_HJAELP = {
  "⚡ Lyn (DMI)": "Viser lynnedslag fra den seneste time. Tomt = ingen lyn.",
  "🔌 Ladestandere (live)": "Nærmeste ladere med live-status omkring søgt adresse.",
  "Ladestandere": "Ældre kilde (Open Charge Map). Kræver valgt radius.",
  "🛡️ Beskyttede arealer": "Fredninger, §3-natur. Vises fra zoom 12.",
};

(function () {
  const ctrl = layerControl;
  const NOEGLE = "lagGrupperAabne";
  let aabne = new Set();
  try { aabne = new Set(JSON.parse(localStorage.getItem(NOEGLE) || "[]")); } catch (e) {}
  const gemAabne = () => { try { localStorage.setItem(NOEGLE, JSON.stringify([...aabne])); } catch (e) {} };

  if (!document.getElementById("lagGruppeStyle")) {
    const st = document.createElement("style");
    st.id = "lagGruppeStyle";
    st.textContent =
      ".lag-gruppe-hoved{cursor:pointer;user-select:none;font-weight:600;padding:3px 0;display:flex;align-items:center;gap:4px}" +
      ".lag-gruppe-hoved:hover{color:#1f618d}" +
      ".lag-gruppe-pil{display:inline-block;width:10px;font-size:10px;color:#777}" +
      ".lag-gruppe-antal{font-weight:400;color:#1f618d}" +
      ".lag-gruppe-indhold{padding-left:14px}" +
      ".lag-hjaelp{font-size:11px;color:#888;margin:-2px 0 3px 22px;line-height:1.3}" +
      ".lag-adskiller{border-top:1px solid #ddd;margin:5px 0}";
    document.head.appendChild(st);
  }

  // Navnet på et lag, ud fra rækkens flueben (Leaflet sætter layerId)
  function navnFor(label) {
    const inp = label.querySelector("input.leaflet-control-layers-selector");
    if (!inp) return null;
    const obj = ctrl._layers.find(o => L.Util.stamp(o.layer) === inp.layerId);
    return obj ? obj.name : null;
  }

  function opdaterAntal() {
    ctrl._overlaysList.querySelectorAll(".lag-gruppe").forEach(g => {
      const n = g.querySelectorAll(".lag-gruppe-indhold input:checked").length;
      const span = g.querySelector(".lag-gruppe-antal");
      if (span) span.textContent = n ? ` (${n})` : "";
    });
  }

  function grupper() {
    const liste = ctrl._overlaysList;
    if (!liste) return;
    const labels = [...liste.querySelectorAll(":scope > label")];
    if (!labels.length) return;
    const efterNavn = new Map();
    labels.forEach(l => { const n = navnFor(l); if (n) efterNavn.set(n, l); });

    const brugt = new Set();
    const frag = document.createDocumentFragment();

    // Løse lag (ikke i en gruppe) øverst — fx Værksteder
    const graensede = new Set([...LAG_GRUPPER.flatMap(g => g.lag), ...LAG_NEDERST]);
    labels.forEach(l => {
      const n = navnFor(l);
      if (n && !graensede.has(n)) { frag.appendChild(l); brugt.add(l); }
    });
    if (brugt.size) {
      const sep = document.createElement("div");
      sep.className = "lag-adskiller";
      frag.appendChild(sep);
    }

    LAG_GRUPPER.forEach(g => {
      const rækker = g.lag.map(n => efterNavn.get(n)).filter(Boolean);
      if (!rækker.length) return;
      const aaben = aabne.has(g.id);
      const boks = document.createElement("div");
      boks.className = "lag-gruppe";
      boks.dataset.gruppe = g.id;
      const hoved = document.createElement("div");
      hoved.className = "lag-gruppe-hoved";
      hoved.innerHTML = `<span class="lag-gruppe-pil">${aaben ? "▾" : "▸"}</span>${g.navn}<span class="lag-gruppe-antal"></span>`;
      const indhold = document.createElement("div");
      indhold.className = "lag-gruppe-indhold";
      indhold.style.display = aaben ? "block" : "none";
      rækker.forEach(l => {
        indhold.appendChild(l); brugt.add(l);
        const hj = LAG_HJAELP[navnFor(l)];
        if (hj) {
          const d = document.createElement("div");
          d.className = "lag-hjaelp";
          d.textContent = hj;
          indhold.appendChild(d);
        }
      });
      hoved.addEventListener("click", function (e) {
        e.preventDefault(); e.stopPropagation();
        const nu = indhold.style.display === "none";
        indhold.style.display = nu ? "block" : "none";
        hoved.querySelector(".lag-gruppe-pil").textContent = nu ? "▾" : "▸";
        if (nu) aabne.add(g.id); else aabne.delete(g.id);
        gemAabne();
      });
      boks.appendChild(hoved);
      boks.appendChild(indhold);
      frag.appendChild(boks);
    });

    // Indstillinger nederst
    const nederst = labels.filter(l => LAG_NEDERST.includes(navnFor(l)) && !brugt.has(l));
    if (nederst.length) {
      const sep = document.createElement("div");
      sep.className = "lag-adskiller";
      frag.appendChild(sep);
      nederst.forEach(l => { frag.appendChild(l); brugt.add(l); });
    }
    // Sikkerhedsnet: rækker der ikke er placeret (burde ikke ske)
    labels.forEach(l => { if (!brugt.has(l)) frag.appendChild(l); });

    liste.appendChild(frag);
    opdaterAntal();
  }

  const origUpdate = ctrl._update;
  ctrl._update = function () {
    const r = origUpdate.apply(this, arguments);
    try { grupper(); } catch (e) { console.warn("Lag-grupper:", e); }
    return r;
  };
  // Antal tændte lag opdateres når et flueben ændres
  ctrl._overlaysList.addEventListener("change", opdaterAntal);
  ctrl._update();
})();

// ── Custom Place knap ────────────────────────────────────────────
document.getElementById("cpOpenBtn").addEventListener("click", _cpOpenModal);

// ── Custom Place modal-logik ──────────────────────────────────────
let _cpPickMode = false;

function _cpOpenModal() {
  document.getElementById("cpModal").style.display = "flex";
  document.getElementById("cpError").style.display = "none";
  document.getElementById("cpPickHint").style.display = "none";
}

document.getElementById("cpModalClose").addEventListener("click", _cpCloseModal);
const _cpClose2 = document.getElementById("cpModalClose2");
if (_cpClose2) _cpClose2.addEventListener("click", _cpCloseModal);
const _cpHintCancel = document.getElementById("cpMapHintCancel");
if (_cpHintCancel) _cpHintCancel.addEventListener("click", function() { _cpSetPickMode(false); });
document.getElementById("cpModal").addEventListener("click", function(e) {
  if (e.target === this) _cpCloseModal();
});

function _cpCloseModal() {
  _cpPickMode = false;
  document.getElementById("cpModal").style.display    = "none";
  const hint = document.getElementById("cpMapHint");
  if (hint) hint.style.display = "none";
  map.getContainer().style.cursor = "";
}

// Klik-på-kort til koordinater
document.getElementById("cpPickBtn").addEventListener("click", function() {
  _cpSetPickMode(!_cpPickMode);
});

function _cpSetPickMode(on) {
  _cpPickMode = on;
  document.getElementById("cpModal").style.display = on ? "none" : "flex";
  const hint = document.getElementById("cpMapHint");
  if (hint) hint.style.display = on ? "block" : "none";
  map.getContainer().style.cursor = on ? "crosshair" : "";
}

map.on("click", function(e) {
  if (!_cpPickMode) return;
  document.getElementById("cpLat").value = e.latlng.lat.toFixed(6);
  document.getElementById("cpLon").value = e.latlng.lng.toFixed(6);
  _cpSetPickMode(false); // Viser modal + skjuler hint
});

// Gem sted
document.getElementById("cpGem").addEventListener("click", async function() {
  const navn     = document.getElementById("cpNavn").value.trim();
  const kategori = document.getElementById("cpKategori").value;
  const lat      = parseFloat(document.getElementById("cpLat").value);
  const lon      = parseFloat(document.getElementById("cpLon").value);
  const errEl    = document.getElementById("cpError");

  if (!navn) { errEl.textContent = "Navn er påkrævet."; errEl.style.display = "block"; return; }
  if (isNaN(lat) || isNaN(lon)) { errEl.textContent = "Koordinater mangler — brug 📍 Klik på kort."; errEl.style.display = "block"; return; }
  errEl.style.display = "none";

  const place = {
    id: navn.toLowerCase().replace(/[^a-z0-9æøå]/g, "_") + "_" + Date.now(),
    kategori, navn, kortnavn: navn, lat, lon, adresse: ""
  };

  const gemBtn = document.getElementById("cpGem");
  gemBtn.textContent = "⏳ Gemmer…";
  gemBtn.disabled = true;

  const ok = await _cpSaveToRepo(place);
  gemBtn.textContent = "⭐ Gem sted";
  gemBtn.disabled = false;

  if (ok) {
    addCustomPlace(place);
    ["cpNavn","cpLat","cpLon"].forEach(id => document.getElementById(id).value = "");
    document.getElementById("cpKategori").value = "sevaerdighed";
    _cpCloseModal();
    const toast = document.createElement("div");
    toast.textContent = `✅ "${place.navn}" er gemt i repo'et`;
    toast.style.cssText = "position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#27ae60;color:#fff;padding:10px 22px;border-radius:8px;z-index:9999;font-size:14px;box-shadow:0 2px 8px rgba(0,0,0,.2);";
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3500);
  }
});



map.on('overlayadd', function(e) {
  if (e.layer === dbSmsLayer) {
    window.open('https://kort.dyrenesbeskyttelse.dk/db/dvc.nsf/kort', '_blank');
    // setTimeout: undgår Leaflet bug hvor sync removeLayer forstyrrer layer control state
    setTimeout(() => map.removeLayer(dbSmsLayer), 50);
  } else if (e.layer === dbJournalLayer) {
    window.open('https://dvc.dyrenesbeskyttelse.dk/db/dvc.nsf/Efter%20journalnr?OpenView', '_blank');
    setTimeout(() => map.removeLayer(dbJournalLayer), 50);
  } else if (e.name === "Strandposter" || e.layer === redningsnrLayer) {
    if (allStrandposter.length === 0) fetchAllStrandposter();
  } else if (e.layer === dmiTempLayer) {
    _startDmiInterval();
  } else if (e.layer === vdTrafikLayer) {
    _startVdInterval();
  } else if (e.layer === vdAdvarselLayer) {
    _startVdAdvarselInterval();
  } else if (e.layer === chargeMapLayer) {
    // currentMarker og selectedRadius nulstilles ikke sammen — en ny
    // søgning rydder markøren men lader radius stå. Derfor tjekkes begge.
    if (!selectedRadius || !currentMarker) {
      alert(!currentMarker
        ? "Vælg en adresse eller klik på kortet først"
        : "Vælg radius først");
      chargeMapLayer.clearLayers();
      map.removeLayer(chargeMapLayer);
      return;
    }

    chargeMapLayer.clearLayers();
    const center = currentMarker.getLatLng();
    const lat = center.lat, lon = center.lng;
    const distKm = selectedRadius / 1000;

    fetch(
      'https://api.openchargemap.io/v3/poi/?output=json' +
      '&countrycode=DK' +
      '&maxresults=10000' +
      `&latitude=${lat}` +
      `&longitude=${lon}` +
      `&distance=${distKm}` +
      `&distanceunit=KM` +
      '&key=3c33b286-7067-426b-8e46-a727dd12f6f3'
    )
    .then(r => r.json())
    .then(data => {
      data.forEach(point => {
        const lat = point.AddressInfo?.Latitude;
        const lon = point.AddressInfo?.Longitude;
        if (lat && lon && currentMarker &&
            map.distance(currentMarker.getLatLng(), L.latLng(lat, lon)) <= selectedRadius) {
          // Farve baseret på status
          const isOp = point.StatusType?.IsOperational;
          const markerColor = isOp === true ? '#22c55e' : isOp === false ? '#ef4444' : '#9ca3af';

          // Størrelse baseret på max kW blandt stik
          const maxKw = (point.Connections || []).reduce((mx, c) => Math.max(mx, c.PowerKW || 0), 0);
          const markerRadius = maxKw >= 150 ? 13 : maxKw >= 50 ? 10 : maxKw >= 22 ? 8 : 6;

          // Popup-indhold
          const pNavn    = point.AddressInfo?.Title || 'Ukendt';
          const pAdresse = [point.AddressInfo?.AddressLine1, point.AddressInfo?.Postcode, point.AddressInfo?.Town].filter(Boolean).join(', ');
          const pOp      = point.OperatorInfo?.Title || 'Ukendt operatør';
          const pStatus  = point.StatusType?.Title  || 'Ukendt';
          const pFarve   = isOp === true ? 'green' : isOp === false ? 'red' : 'gray';
          const pPris    = point.UsageCost || 'Ikke oplyst';
          const pAdgang  = point.UsageType?.Title || '';

          const stikLinjer = (point.Connections || []).map(c => {
            const stikType   = c.ConnectionType?.Title?.trim() || '?';
            const kw         = c.PowerKW != null ? `${c.PowerKW} kW` : '';
            const stikIkon   = c.StatusType?.IsOperational === true ? '🟢' : c.StatusType?.IsOperational === false ? '🔴' : '⚪';
            const antal      = c.Quantity && c.Quantity > 1 ? ` ×${c.Quantity}` : '';
            return `${stikIkon} ${stikType}${antal}${kw ? ' – ' + kw : ''}`;
          }).join('<br>');

          const popupHtml = `
            <strong>${pNavn}</strong><br>
            ${pAdresse}<br>
            <span style="color:${pFarve}">● ${pStatus}</span><br>
            <strong>Operatør:</strong> ${pOp}<br>
            ${stikLinjer ? '<strong>Stik:</strong><br>' + stikLinjer + '<br>' : ''}
            <strong>Pris:</strong> ${pPris}<br>
            ${pAdgang ? '<em>' + pAdgang + '</em>' : ''}
          `.trim();

          L.circleMarker([lat, lon], {
            radius: markerRadius,
            color: markerColor,
            fillColor: markerColor,
            fillOpacity: 0.85,
            weight: 1.5
          })
          .bindPopup(popupHtml)
          .addTo(chargeMapLayer);
        }
      });
    })
    .catch(err => console.error('Fejl ved hentning af ladestandere:', err));
  } else if (e.layer === keepMarkersLayer) {
    // Når "Behold markører" slås til, går vi i multi-markør-tilstand
    keepMarkersEnabled = true;

    // Hvis der allerede findes en aktuel markør, flyttes den over i laget
    if (currentMarker) {
      if (map.hasLayer(currentMarker)) {
        map.removeLayer(currentMarker);
      }
      keepMarkersLayer.addLayer(currentMarker);
    }
  } else if (e.layer === matrikelLayer) {
    // Når matrikel-laget slås til: vis matrikel for seneste kendte position
    if (currentLat !== null && currentLon !== null) {
      visMatrikel(currentLat, currentLon);
    }
  }
});

// Når overlayet "Behold markører" slås FRA, rydder vi alle ekstra markører
map.on('overlayremove', function(e) {
  if (e.layer === keepMarkersLayer) {
    keepMarkersEnabled = false;
    keepMarkersLayer.clearLayers();
    if (currentMarker && map.hasLayer(currentMarker)) {
      map.removeLayer(currentMarker);
    }
    currentMarker = null;
  } else if (e.layer === dmiTempLayer) {
    if (dmiTempInterval) { clearInterval(dmiTempInterval); dmiTempInterval = null; }
    dmiTempLayer.clearLayers();
  } else if (e.layer === vdTrafikLayer) {
    if (vdTrafikInterval) { clearInterval(vdTrafikInterval); vdTrafikInterval = null; }
    vdTrafikLayer.clearLayers();
  } else if (e.layer === vdAdvarselLayer) {
    if (vdAdvarselInterval) { clearInterval(vdAdvarselInterval); vdAdvarselInterval = null; }
    vdAdvarselLayer.clearLayers();
  } else if (e.layer === matrikelLayer) {
    matrikelLayer.clearLayers();
  }
});

L.control.zoom({ position: 'bottomright' }).addTo(map);

/***************************************************
 * Kommune­data hentet fra "Kommuner.xlsx"
 ***************************************************/
let kommuneInfo = {};

fetch("kommunedata.json")
  .then(r => r.json())
  .then(data => {
    kommuneInfo = data;
    console.log("Kommunedata indlæst:", kommuneInfo);
  })
  .catch(err => console.error("Fejl ved hentning af kommunedata:", err));

/***************************************************
 * Nulstil / sæt koordinatboks
 ***************************************************/
function resetCoordinateBox() {
  const coordinateBox = document.getElementById("coordinateBox");
  coordinateBox.textContent = "";
  coordinateBox.style.display = "none";
}

function setCoordinateBox(lat, lon) {
  // Gem position globalt så matrikel-laget kan bruge den
  currentLat = lat;
  currentLon = lon;

  const coordinateBox = document.getElementById("coordinateBox");
  let latFixed = lat.toFixed(6);
  let lonFixed = lon.toFixed(6);
  coordinateBox.innerHTML = `
    Koordinater: 
    <span id="latVal">${latFixed}</span>, 
    <span id="lonVal">${lonFixed}</span>
  `;
  coordinateBox.style.display = "block";
  const latSpan = document.getElementById("latVal");
  const lonSpan = document.getElementById("lonVal");
  function handleCoordClick() {
    latSpan.style.color = "red";
    lonSpan.style.color = "red";
    const coordsToCopy = `${latFixed},${lonFixed}`;
    navigator.clipboard.writeText(coordsToCopy)
      .then(() => {
        console.log("Copied coords:", coordsToCopy);
      })
      .catch(err => console.error("Could not copy coords:", err));
    setTimeout(() => {
      latSpan.style.color = "";
      lonSpan.style.color = "";
    }, 1000);
  }
  latSpan.addEventListener("click", handleCoordClick);
  lonSpan.addEventListener("click", handleCoordClick);
}

/***************************************************
 * Hjælper: opret/opdater "aktuel markør"
 * Respekterer keepMarkersEnabled / keepMarkersLayer
 ***************************************************/
function createSelectionMarker(lat, lon) {
  if (!keepMarkersEnabled) {
    // Normal tilstand: kun én markør – fjern den gamle
    if (currentMarker && map.hasLayer(currentMarker)) {
      map.removeLayer(currentMarker);
    }
    currentMarker = L.marker([lat, lon]).addTo(map);
  } else {
    // Multi-markør-tilstand: behold alle markører i keepMarkersLayer
    const m = L.marker([lat, lon]);
    keepMarkersLayer.addLayer(m);
    currentMarker = m;
  }
  return currentMarker;
}

/***************************************************
 * visMatrikel – tegn alle jordstykker for en position
 * Bruges fra både map.on('click') og overlayadd
 * Kæde: koordinat → jordstykke → BFE → alle jordstykker på ejendommen
 ***************************************************/
// Ejerforholdskoder fra BBR (kodeliste 102 Ejerforhold), samlet i tre grupper.
// 10 privatperson, 20 alment boligselskab, 30 selskab, 40 forening/selvejende
// institution (bl.a. kirker), 50/60 kommune, 70 region, 80 staten, 90 andet.
// Ukendt kode giver tom streng — så vises linjen slet ikke frem for at gaette.
const EJERFORHOLD_TEKST = {
  "10": "Privat",       "20": "Privat",      "30": "Privat",
  "40": "Privat",       "90": "Privat",
  "50": "Kommunal",     "60": "Kommunal",
  "70": "Region/stat",  "80": "Region/stat"
};

// Et vejlitra er et udskilt offentligt vejareal — ikke en matrikel.
// Formatet er tallet 7000 efterfulgt af 1-3 bogstaver og er entydigt,
// så det kan afgøres lokalt uden API-kald.
function erVejlitra(matrikelnr) {
  return /^7000[a-zæøå]{1,3}$/i.test(String(matrikelnr || "").trim());
}

// Slår ejerforhold op via bbr-proxy. Legitimationsoplysningerne til
// Datafordeleren ligger som secrets i Workeren og forlader den aldrig.
async function hentEjerforhold(bfeNummer) {
  if (!bfeNummer) return "";
  try {
    const r = await fetch(
      "https://bbr-proxy.danmarkskortet.com/ejendomsrelation"
      + `?format=JSON&BFENummer=${encodeURIComponent(bfeNummer)}`
    );
    if (!r.ok) return "";
    const liste = await r.json();
    const kode = (Array.isArray(liste) && liste.length)
      ? String(liste[0].ejendommensEjerforholdskode || "").trim() : "";
    return EJERFORHOLD_TEKST[kode] || "";
  } catch (e) {
    console.warn("Ejerforhold-opslag fejl:", e);
    return "";
  }
}

// ── Matrikel fra Matriklen (MAT) via Datafordeleren ──────────────
// DAWA's /jordstykker og /adgangsadresser lukkede 1/10-2026. Nu:
//   1) MAT_Lodflade under klikket -> jordstykket med matrikelnr, areal,
//      ejerlav, kommune, ejendom (BFE) og adresserne PÅ jordstykket
//      (DAR_Husnummer.jordstykke — ikke nærmeste adresse til et punkt)
//   2) Alle jordstykker på samme samlede faste ejendom, med flader
// Geometrien kommer i UTM32 og omregnes til kortets koordinater.
const MAT_JS_FELTER = `
  id_lokalId matrikelnummer registreretAreal samletFastEjendomLokalId
  jordstykkeLiggerIEjerlav { ejerlavsnavn ejerlavskode }
  jordstykkeLiggerIMatrikelKommune { kommunenavn }
  jordstykkeSamlesISamletFastEjendom { nodes { BFEnummer } }
  lodfladeRepraesentationJordstykke { nodes { geometri { wkt } } }`;

// GeoJSON-geometri i UTM32 -> WGS84 [lon, lat]
function _utmGeoTilWgs(geo) {
  const om = c => (typeof c[0] === "number")
    ? (r => [r[0], r[1]])(proj4("EPSG:25832", "EPSG:4326", [c[0], c[1]]))
    : c.map(om);
  return { type: geo.type, coordinates: om(geo.coordinates) };
}

// Jordstykkets flade(r) som én GeoJSON-feature
function _matFeature(js) {
  const geos = ((js.lodfladeRepraesentationJordstykke || {}).nodes || [])
    .map(n => n && n.geometri && n.geometri.wkt ? wellknown.parse(n.geometri.wkt) : null)
    .filter(Boolean)
    .map(_utmGeoTilWgs);
  if (!geos.length) return null;
  const polys = [];
  geos.forEach(g => {
    if (g.type === "Polygon") polys.push(g.coordinates);
    else if (g.type === "MultiPolygon") g.coordinates.forEach(p => polys.push(p));
  });
  return { type: "Feature", properties: {},
           geometry: polys.length === 1 ? { type: "Polygon", coordinates: polys[0] }
                                        : { type: "MultiPolygon", coordinates: polys } };
}

function _matTekster(js) {
  return {
    matrikelnr: js.matrikelnummer || "?",
    ejerlav:    (js.jordstykkeLiggerIEjerlav && js.jordstykkeLiggerIEjerlav.ejerlavsnavn) || "?",
    // MAT skriver "Vejle Kommune"; popuppen har selv "Kommune:" foran
    kommune:    ((js.jordstykkeLiggerIMatrikelKommune && js.jordstykkeLiggerIMatrikelKommune.kommunenavn) || "")
                  .replace(/\s+Kommune$/i, ""),
    areal:      js.registreretAreal
                  ? `${Math.round(js.registreretAreal).toLocaleString("da-DK")} m²` : ""
  };
}

async function visMatrikel(lat, lon) {
  matrikelLayer.clearLayers();

  try {
    const nu = new Date().toISOString();
    const [x, y] = proj4("EPSG:4326", "EPSG:25832", [lon, lat]);

    // Trin 1: jordstykket under koordinatet, med adresserne på det
    const d1 = await _dafQuery("flexibleCurrent", `query($t: DafDateTime!, $p: String!) {
      MAT_Lodflade(first: 1, virkningstid: $t,
        where: { geometri: { contains: { wkt: $p, crs: 25832 } } }) {
        nodes { lodfladeRepraesentationJordstykke { nodes {
          ${MAT_JS_FELTER}
          id_lokalId_22_Husnummer_jordstykke_ref { nodes { adgangsadressebetegnelse status } }
        } } }
      }
    }`, { t: nu, p: `POINT(${x} ${y})` });
    const js = d1?.MAT_Lodflade?.nodes?.[0]?.lodfladeRepraesentationJordstykke?.nodes?.[0];
    if (!js) return;

    const matrikelStyle = {
      color: "#e67e22", weight: 2.5,
      fillColor: "#e67e22", fillOpacity: 0.15
    };

    function popupHtml(matrikelnr, ejerlav, kommune, areal, bfe, adresseStr, ejerforhold) {
      const bfeHtml = bfe
        ? `<hr style="margin:4px 0"><span style="color:#888;font-size:11px">Ejendomsnr: ${bfe}</span>` : "";
      return `<strong>📐 Matrikel</strong><br>` +
        `Matrikelnr: <strong>${matrikelnr}</strong><br>` +
        `Ejerlav: ${ejerlav}<br>` +
        (kommune ? `Kommune: ${kommune}<br>` : "") +
        (areal   ? `Areal: ${areal}<br>`    : "") +
        (adresseStr ? `📬 ${adresseStr}<br>` : "") +
        (ejerforhold ? `Ejerforhold: <strong>${ejerforhold}</strong><br>` : "") +
        bfeHtml;
    }

    const t   = _matTekster(js);
    const bfe = String(js.jordstykkeSamlesISamletFastEjendom?.nodes?.[0]?.BFEnummer
                       || js.samletFastEjendomLokalId || "");
    // Adresser hvis adgangspunkt ligger på jordstykket. Kun gældende/foreløbige.
    const adresseStr = (js.id_lokalId_22_Husnummer_jordstykke_ref?.nodes || [])
      .filter(h => h && (h.status === "2" || h.status === "3") && h.adgangsadressebetegnelse)
      .map(h => h.adgangsadressebetegnelse)
      .join("<br>📬 ");

    // Trin 2: alle jordstykker på samme ejendom
    let alle = [];
    if (js.samletFastEjendomLokalId) {
      try {
        const d2 = await _dafQuery("flexibleCurrent", `query($t: DafDateTime!, $s: String!) {
          MAT_Jordstykke(first: 200, virkningstid: $t,
            where: { samletFastEjendomLokalId: { eq: $s } }) {
            nodes { ${MAT_JS_FELTER} }
          }
        }`, { t: nu, s: String(js.samletFastEjendomLokalId) });
        alle = d2?.MAT_Jordstykke?.nodes || [];
      } catch (e) {
        console.warn("Matrikel: ejendommens øvrige jordstykker kunne ikke hentes:", e);
      }
    }
    if (!alle.some(a => a.id_lokalId === js.id_lokalId)) alle.push(js);
    console.log(`Matrikel BFE ${bfe}: ${alle.length} jordstykke(r)`);

    // Tegn alle jordstykker – husk hvilket lag der hører til det klikkede
    let klikketLayer = null;
    alle.forEach(a => {
      const f = _matFeature(a);
      if (!f) return;
      const ta = _matTekster(a);
      const lag = L.geoJSON(f, { style: matrikelStyle })
        .bindPopup(popupHtml(ta.matrikelnr, ta.ejerlav, ta.kommune, ta.areal, bfe, ""))
        .addTo(matrikelLayer);
      if (a.id_lokalId === js.id_lokalId) klikketLayer = lag;
    });

    // Det klikkede jordstykke får adresser og ejerforhold i popuppen.
    // Vejarealer (litra 7000x) har hverken brugbar ejer eller egne adresser:
    // adgangspunkter fra naboejendomme kan ligge på vejarealet.
    const ejerforhold = erVejlitra(js.matrikelnummer)
      ? "Offentlig vej"
      : await hentEjerforhold(bfe);
    const adresser = erVejlitra(js.matrikelnummer) ? "" : adresseStr;
    const maalLayer = klikketLayer || matrikelLayer.getLayers()[0];
    if (maalLayer) {
      const grundHtml = popupHtml(t.matrikelnr, t.ejerlav, t.kommune, t.areal, bfe, adresser, ejerforhold);
      maalLayer.setPopupContent(grundHtml +
        `<hr style="margin:4px 0"><span style="color:#888">🛡️ Tjekker fredning og beskyttet natur…</span>`);
      // Beskyttede arealer på/op til matriklen – et nyere klik vinder
      const minTur = ++_paraSeq;
      const para = await _paragrafTjek(js).catch(e => { console.warn("Beskyttelsestjek:", e); return null; });
      if (minTur === _paraSeq && matrikelLayer.hasLayer(maalLayer)) {
        maalLayer.setPopupContent(grundHtml + _paraHtml(para));
      }
    }
  } catch(e) {
    console.warn("Matrikel lookup fejl:", e);
  }
}

var allStrandposter = [];
var strandposterReady = false;
function fetchAllStrandposter() {
  const localUrl = "Strandposter";
  console.log("Henter alle strandposter fra lokal fil:", localUrl);
  return fetch(localUrl)
    .then(resp => resp.json())
    .then(geojson => {
      if (geojson.features) {
        allStrandposter = geojson.features;
        strandposterReady = true;
        console.log("Alle strandposter hentet fra lokal fil:", allStrandposter);
        setLastUpdated();
      } else {
        console.warn("Ingen strandposter modtaget fra lokal fil.");
      }
    })
    .catch(err => {
      console.error("Fejl ved hentning af lokal strandposter-fil:", err);
    });
}
// Strandposter-logik håndteres i overlayadd-handleren ovenfor

/***************************************************
 * Strandposter på kortet: hover og klik
 *
 * Laget "Strandposter" er et WMS-billede, så kortet ved ikke selv hvor
 * posterne er. Vi bruger i stedet filen med alle poster (allStrandposter),
 * som hentes når laget tændes, og finder den nærmeste post inden for få
 * pixels af musen. Kun aktivt når laget er tændt og der er zoomet ind.
 ***************************************************/
var STRANDPOST_HIT_PX   = 12;   // hvor tæt musen skal være på posten
var STRANDPOST_MIN_ZOOM = 12;   // længere ude er posterne for tætte
var _strandpostTip    = null;
var _strandpostCursor = false;
var _strandpostRaf    = null;

// Postens position i WGS84 [lat, lon] — beregnes én gang pr. post.
// proj4 direkte frem for convertToWGS84, som logger hvert kald.
function _strandpostLL(f) {
  if (!f._ll) {
    const c = f && f.geometry && f.geometry.coordinates;
    if (!c) return null;
    if (c[0] > 90 || c[1] > 90) {
      const r = proj4("EPSG:25832", "EPSG:4326", [c[0], c[1]]);
      f._ll = [r[1], r[0]];
    } else {
      f._ll = [c[1], c[0]];
    }
  }
  return f._ll;
}

// Den nærmeste post ved et punkt, i samme form som søgeresultaterne
// (så handleStrandpostClick kan bruges uændret) — ellers null.
function _strandpostVed(latlng) {
  if (!map.hasLayer(redningsnrLayer) || !strandposterReady) return null;
  if (map.getZoom() < STRANDPOST_MIN_ZOOM) return null;
  if (_cpPickMode || window._maalAktiv) return null;   // andre værktøjer bruger klikket
  const p0 = map.latLngToContainerPoint(latlng);
  const udsnit = map.getBounds().pad(0.05);
  let bedst = null, bedstAfst = STRANDPOST_HIT_PX;
  for (let i = 0; i < allStrandposter.length; i++) {
    const f  = allStrandposter[i];
    const ll = _strandpostLL(f);
    if (!ll || !udsnit.contains(ll)) continue;
    const afst = p0.distanceTo(map.latLngToContainerPoint(ll));
    if (afst <= bedstAfst) { bedstAfst = afst; bedst = { f, ll }; }
  }
  if (!bedst) return null;
  const rednr = (bedst.f.properties && bedst.f.properties.StrandNr) || "";
  return {
    type: "strandpost",
    tekst: `Redningsnummer: ${rednr}`,
    rednr: rednr,
    lat: bedst.ll[0],
    lon: bedst.ll[1],
    feature: bedst.f
  };
}

function _strandpostSkjulHover() {
  if (_strandpostTip && map.hasLayer(_strandpostTip)) map.removeLayer(_strandpostTip);
  // Nulstil kun markøren hvis det er os der har sat den
  if (_strandpostCursor) {
    if (map.getContainer().style.cursor === "pointer") map.getContainer().style.cursor = "";
    _strandpostCursor = false;
  }
}

map.on("mousemove", function(e) {
  if (_strandpostRaf) return;          // højst én test pr. skærmopdatering
  const latlng = e.latlng;
  _strandpostRaf = requestAnimationFrame(function() {
    _strandpostRaf = null;
    const post = _strandpostVed(latlng);
    if (!post) { _strandpostSkjulHover(); return; }
    if (!_strandpostTip) {
      _strandpostTip = L.tooltip({ direction: "top", offset: [0, -8], opacity: 0.95 });
    }
    _strandpostTip.setLatLng([post.lat, post.lon]).setContent(post.rednr);
    if (!map.hasLayer(_strandpostTip)) _strandpostTip.addTo(map);
    map.getContainer().style.cursor = "pointer";
    _strandpostCursor = true;
  });
});
map.on("mouseout", _strandpostSkjulHover);
map.on("overlayremove", function(e) {
  if (e.layer === redningsnrLayer) _strandpostSkjulHover();
});

/***************************************************
 * Klik på kort => reverse geocoding
 ***************************************************/
map.on('click', function(e) {
  if (_cpPickMode) return; // Koordinat-valg aktiv

  // Klik på en strandpost (kun når laget er tændt): vis postens popup med
  // nærmeste adresse i stedet for det almindelige adresseopslag
  const post = _strandpostVed(e.latlng);
  if (post) {
    _strandpostSkjulHover();
    handleStrandpostClick(post, resultsList, { udenZoom: true });
    return;
  }

  let lat = e.latlng.lat;
  let lon = e.latlng.lng;

  // Brug fælles helper, så den respekterer "Behold markører"
  createSelectionMarker(lat, lon);

  setCoordinateBox(lat, lon);

  // ── Matrikel-opslag (kun hvis laget er aktivt) ───────────────
  if (map.hasLayer(matrikelLayer)) {
    visMatrikel(lat, lon);
  }

  if (isInDenmarkByPolygon(lat, lon)) {
    // DK: Dataforsyningen
    let revUrl = `${VD_PROXY}/daf/reverse?x=${lon}&y=${lat}`;
    fetch(revUrl)
      .then(r => r.json())
      .then(data => {
        updateInfoBox(data, lat, lon);
        fillRouteFieldsFromClick(data, lat, lon);
      })
      .catch(err => console.error("Reverse geocoding fejl:", err));
  } else {
    // Udland ELLER vand/bro: ORS reverse geocoding
    reverseGeocodeORS(lat, lon)
      .then(feature => {
        if (!feature) return;

        updateInfoBoxForeign(feature, lat, lon);

        const p = feature.properties || {};
        const norm = {
          vejnavn: p.street || p.name || "",
          husnr: p.housenumber || "",
          postnr: p.postalcode || "",
          postnrnavn: p.locality || p.region || p.country || ""
        };
        fillRouteFieldsFromClick(norm, lat, lon);
      })
      .catch(err => console.error("ORS reverse geocoding fejl:", err));

    // Tjek statsvej også her — dækker broer og küstnare over vand
    // som isInDenmarkByPolygon() ikke genkender som DK
    checkForStatsvej(lat, lon).then(sd => visStatsvejBox(sd, lat, lon));
  }
});

/***************************************************
 * updateInfoBox for danske adresser
 ***************************************************/
/***************************************************
 * Adressefelter fra DAWA — ÉT sted i hele kodebasen
 *
 * DAWA leverer adresser i flere former:
 *   /adresser/{id}         → nested:  adgangsadresse.vejstykke.navn
 *   /adgangsadresser/{id}  → nested:  vejstykke.navn
 *   ?struktur=flad|mini    → fladt:   vejnavn
 *
 * HVORFOR Eva.Net/Notes bliver ved med at gå i stykker:
 * adressen på skærmen bruger `adressebetegnelse`, som findes i ALLE
 * former og derfor altid ser rigtig ud. Kopiformaterne læste derimod
 * enkeltfelter direkte, og de skifter navn og placering når man
 * skifter endpoint. Fejlen er dermed usynlig i kortet — man opdager
 * den først når nogen indsætter adressen i Eva.Net.
 *
 * REGEL: læs aldrig DAWA-felter direkte i kopifunktioner.
 * Gå altid gennem _adrFelter(), så nye datastrukturer kun skal
 * håndteres ét sted.
 ***************************************************/
/***************************************************
 * ADRESSEVÆLGEREN
 *
 * DAWA lukkede 1. oktober 2026. Klimadatastyrelsens Adressevælger
 * erstatter adressesøgningen, men er ikke en 1:1-erstatning:
 *   - Søgesvaret indeholder IKKE koordinater. De skal hentes med et
 *     ekstra opslag på det valgte resultat.
 *   - Koordinaterne er i EPSG:25832 (UTM32), ikke WGS84.
 *   - Husnumre og adresser ligger på hver sit endpoint.
 * Funktionerne her oversætter til det format resten af koden bruger.
 *
 * Token: Adressevælgeren har endnu ingen brugerstyring, så alle sender
 * den fælles token. Når brugerstyring kommer (ventet omkring årsskiftet
 * 2026/27), skal den skiftes ud med vores egen.
 ***************************************************/
const AV_BASE  = "https://adressevaelger.dk";
const AV_TOKEN = "adressevaelger123";

function _avSti(type) {
  if (type === "husnummer")               return "husnumre";
  if (type === "navngivenvejpostnummer")  return "navngivenvejpostnumre";
  return "adresser";
}

// ── Reserve når Adressevælgeren er nede (2/1-2027) ───────────────
// Svarer Adressevælgeren ikke (nedbrud, timeout eller afvist token), søges
// der i stedet i DAR via vd-proxy, og Adressevælgeren springes over i 1
// minut, så hvert tastetryk ikke først skal vente på en fejl. Derefter
// prøves den igen af sig selv. Virker den, er alt som før.
//   _avTilstand: "ok" | "reserve" | "nede" — bruges til beskeden i søgelisten
const AV_PAUSE_MS   = 60 * 1000;
const AV_TIMEOUT_MS = 8000;
let _avNedeTil  = 0;
let _avTilstand = "ok";

const _avErNede = () => Date.now() < _avNedeTil;

function _avMarkerNede(aarsag) {
  _avNedeTil = Date.now() + AV_PAUSE_MS;
  console.warn("[adresser] Adressevælgeren svarer ikke — bruger DAR i 1 min:", aarsag);
  const fejl = new Error("Adressevælger nede: " + aarsag);
  fejl.avNede = true;
  return fejl;
}

// Selve kaldet til Adressevælgeren. Fejl med avNede = true betyder, at
// tjenesten er nede — andre fejl (fx ugyldig søgning) gives videre som før.
async function _avKald(url) {
  if (_avErNede()) {
    const fejl = new Error("Adressevælger nede (pause)");
    fejl.avNede = true;
    throw fejl;
  }
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AV_TIMEOUT_MS);
  try {
    let r, data;
    try {
      r = await fetch(url, { signal: ctrl.signal });
      if (r.ok) data = await r.json();
    } catch (e) {
      // Ved nedbrud mangler CORS-headeren, så browseren giver en TypeError
      throw _avMarkerNede(e.name === "AbortError" ? "timeout" : e.message);
    }
    if (r.status >= 500 || [401, 403, 429].includes(r.status)) throw _avMarkerNede("HTTP " + r.status);
    if (!r.ok) throw new Error("Adressevælger: " + r.status);
    if (data.status === "fejl") {
      const besked = data.beskrivelse || "ukendt fejl";
      if (/token/i.test(besked)) throw _avMarkerNede(besked);
      throw new Error(besked);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// Søgning. Returnerer [{tekst, id, type}] — uden koordinater.
// Er Adressevælgeren nede, kommer resultaterne fra DAR (reserve: true).
async function avSoeg(query, maksimum) {
  try {
    const fund = await _avSoegPrimaer(query, maksimum);
    _avTilstand = "ok";
    return fund;
  } catch (e) {
    if (!e.avNede) throw e;
    try {
      const fund = await _darReserveSoeg(query, maksimum || 20);
      _avTilstand = "reserve";
      return fund;
    } catch (e2) {
      _avTilstand = "nede";
      console.error("[adresser] Reservesøgning i DAR fejlede også:", e2);
      throw e;
    }
  }
}

// Kun Adressevælgeren, uden reserve (bruges af Find X, som selv søger i DAR)
async function _avSoegPrimaer(query, maksimum) {
  const q = String(query || "").trim();
  // Adressevælgeren afviser søgninger over 73 tegn
  if (!q || q.length > 73) return [];
  const url = `${AV_BASE}/adresser/soeg?tekst=${encodeURIComponent(q)}`
            + `&token=${AV_TOKEN}&maksimum=${maksimum || 20}`;
  const data = await _avKald(url);
  return (data.fund || []).map(f => ({
    tekst: f.titel, id: f.id, type: f.type
  }));
}

// Detaljer på ét resultat. Returnerer det rå svar — _adrFelter og
// _avKoordinater forstår begge indpakninger.
async function avDetaljer(id, type) {
  // Resultater fra reservesøgningen slås op i DAR, også hvis
  // Adressevælgeren er kommet op igen i mellemtiden
  if (String(id).startsWith("dar:")) return _darReserveDetaljer(id);
  return _avKald(`${AV_BASE}/${_avSti(type)}/${encodeURIComponent(id)}?token=${AV_TOKEN}`);
}

// Deler en søgetekst op: "Vestergade 12A, 7100 Vejle" ->
// { navn: "Vestergade", nr: "12A", postnr: "7100", by: "vejle" }
function _darDelSoegning(query) {
  let s = String(query || "").trim().replace(/\s+/g, " ");
  let postnr = "", by = "", nr = "";
  const p = s.match(/^(.*?)[\s,]+(\d{4})(?:\s+([^\d,]+))?$/);
  if (p) { s = p[1].replace(/[\s,]+$/, ""); postnr = p[2]; by = (p[3] || "").trim(); }
  const dele = s.split(",").map(x => x.trim());
  let navn = dele[0];
  // Uden postnummer kan byen stå efter et komma: "Vestergade 12, Vejle"
  if (!postnr && dele.length > 1) {
    const sidst = dele[dele.length - 1];
    if (/^\p{L}[^\d]{2,}$/u.test(sidst)) by = sidst;
  }
  const h = navn.match(/^(.+)\s(\d{1,3})\s?(\p{L})?(?:\s+(.*))?$/u);
  if (h) {
    navn = h[1];
    nr   = h[2] + (h[3] || "").toUpperCase();
    if (!postnr && !by && h[4] && /^\p{L}[^\d]{2,}$/u.test(h[4])) by = h[4];   // "Vestergade 12 Vejle"
  }
  by = by.replace(/\s+Kommune$/i, "").toLocaleLowerCase("da-DK");
  return { navn, nr, postnr, by };
}

// Kommuner (koder) som postnummeret/byen hører til — fra postnumre.geojson
async function _darKommunerFor(postnr, by) {
  const ud = new Set();
  if (!postnr && !by) return ud;
  try {
    const g = await hentPostnumreGeo();
    (g.features || []).forEach(f => {
      const pr = f.properties || {};
      const navn = String(pr.navn || "").toLocaleLowerCase("da-DK");
      if (postnr ? String(pr.nr) === postnr : navn.startsWith(by)) ud.add(pr.kommune);
    });
  } catch (e) { /* uden filen sorteres der bare ikke efter kommune */ }
  return ud;
}

// Veje i DAR. Findes der veje med præcis det skrevne navn, og er der også
// skrevet husnummer, postnummer eller by, bruges kun dem. Veje i den
// skrevne by/postnummer kommer først (og er alene, når der er nogen).
async function _darReserveVeje(del) {
  const find = async navn => {
    const nu = new Date().toISOString();
    const svar = await Promise.all(_vejVarianter(navn).map(s =>
      _dafQuery("DAR", `query($t: DafDateTime, $s: String!) {
        DAR_NavngivenVej(first: 500, virkningstid: $t, registreringstid: $t,
          where: { vejnavn: { startsWith: $s }, status: { in: ["2","3"] } }) {
          nodes { id_lokalId vejnavn administreresAfKommune }
        }
      }`, { t: nu, s })));
    const unikke = new Map();
    svar.forEach(d => (d?.DAR_NavngivenVej?.nodes || [])
      .forEach(n => { if (n.vejnavn) unikke.set(n.id_lokalId, n); }));
    return [...unikke.values()];
  };
  let { navn, nr, postnr, by } = del;
  let veje = await find(navn);
  // "Vestergade Vejle": intet fund på det hele — prøv sidste ord som by
  if (!veje.length && !nr && !postnr && !by && /\s/.test(navn)) {
    const i = navn.lastIndexOf(" ");
    by   = navn.slice(i + 1).toLocaleLowerCase("da-DK");
    navn = navn.slice(0, i);
    veje = await find(navn);
  }
  const lav = s => String(s).toLocaleLowerCase("da-DK");
  const praecis = veje.filter(v => lav(v.vejnavn) === lav(navn));
  if (praecis.length && (nr || postnr || by)) veje = praecis;

  const kommuner = await _darKommunerFor(postnr, by);
  const iKommune = veje.filter(v => kommuner.has(v.administreresAfKommune));
  veje.sort((a, b) =>
    (kommuner.has(b.administreresAfKommune) - kommuner.has(a.administreresAfKommune))
    || ((lav(b.vejnavn) === lav(navn)) - (lav(a.vejnavn) === lav(navn)))
    || a.vejnavn.localeCompare(b.vejnavn, "da"));
  return { veje, iKommune, by };
}

// Husnumre på en eller flere veje
async function _darReserveHusnumre(veje, nr) {
  const nu = new Date().toISOString();
  const felter = `adgangspunkt husnummertekst vejmidte adgangsadressebetegnelse
        husnummerHoererTilNavngivenVej { vejnavn }
        husnummerHoererTilIPostnummer { postnr navn }`;
  // Få veje: "1" finder også 10, 12 … mens der skrives. Mange veje: kun
  // nummeret selv og dets bogstaver (12, 12A, 12B …), så intet skæres af.
  const faa  = veje.length <= 3;
  const numre = /\p{L}$/u.test(nr) ? [nr]
    : [nr, ..."ABCDEFGHIJKLMNOPQRSTUVWXYZÆØÅ"].map((b, i) => i ? nr + b : nr);
  const bidder = [];
  for (let i = 0; i < Math.min(veje.length, 500); i += 100) {
    bidder.push(veje.slice(i, i + 100).map(v => v.id_lokalId));
  }
  try {
    const svar = await Promise.all(bidder.map(ids => _dafQuery("flexibleCurrent",
      `query($t: DafDateTime!, $v: [String!]${faa ? ", $n: String!" : ", $n: [String!]"}) {
        DAR_Husnummer(first: 1000, virkningstid: $t,
          where: { navngivenVej: { in: $v }, status: { in: ["2","3"] },
                   husnummertekst: { ${faa ? "startsWith" : "in"}: $n } }) {
          nodes { ${felter} }
        }
      }`, { t: nu, v: ids, n: faa ? nr : numre })));
    return svar.flatMap(d => d?.DAR_Husnummer?.nodes || []);
  } catch (e) {
    // Nødvej: én vej ad gangen (samme forespørgsel som vd-proxy bruger)
    console.warn("[adresser] Samlet husnummeropslag fejlede — slår vejene op enkeltvis:", e.message);
    const svar = await Promise.all(veje.slice(0, 15).map(v => _dafQuery("flexibleCurrent",
      `query($t: DafDateTime!, $v: String!) {
        DAR_Husnummer(first: 1000, virkningstid: $t,
          where: { navngivenVej: { eq: $v }, status: { in: ["2","3"] } }) {
          nodes { ${felter} }
        }
      }`, { t: nu, v: v.id_lokalId })));
    return svar.flatMap(d => d?.DAR_Husnummer?.nodes || [])
      .filter(h => faa ? String(h.husnummertekst).startsWith(nr) : numre.includes(h.husnummertekst));
  }
}

const _darReserveCache = new Map();   // id -> husnummer eller vej fra søgningen

// Samme returformat som avSoeg: [{tekst, id, type}]. Derudover reserve: true
// og entydig (false når adressen findes i flere byer — bruges af ruten).
async function _darReserveSoeg(query, maks) {
  const q = String(query || "").trim();
  if (q.length < 2 || q.length > 100) return [];
  const del = _darDelSoegning(q);
  if (del.navn.length < 2) return [];
  const { veje, iKommune, by } = await _darReserveVeje(del);
  if (!veje.length) return [];
  if (_darReserveCache.size > 5000) _darReserveCache.clear();

  if (!del.nr) {
    // Kun vejnavn: en linje pr. vej med kommunen efter komma
    const kom   = await _kommuneNavne();
    const liste = iKommune.length ? veje.filter(v => iKommune.includes(v)) : veje;
    return liste.slice(0, maks).map(v => {
      const id = "dar:vej:" + v.id_lokalId;
      _darReserveCache.set(id, v);
      const k = kom[v.administreresAfKommune];
      return { tekst: v.vejnavn + (k ? `, ${k} Kommune` : ""), id,
               type: "navngivenvejpostnummer", reserve: true, entydig: liste.length === 1 };
    });
  }

  let hus = (await _darReserveHusnumre(veje, del.nr)).filter(h => h.adgangspunkt && h.adgangsadressebetegnelse);
  const pnr = h => h.husnummerHoererTilIPostnummer || {};
  if (del.postnr) {
    // Hel adresse: kun det skrevne postnummer og nummer (evt. med bogstav).
    // Ellers kunne "12" stille og roligt blive til "120".
    const rigtig = new RegExp("^" + del.nr + "\\p{L}?$", "u");
    hus = hus.filter(h => String(pnr(h).postnr) === del.postnr && rigtig.test(h.husnummertekst));
  } else if (by) {
    hus = hus.filter(h => String(pnr(h).navn || "").toLocaleLowerCase("da-DK").startsWith(by));
  }
  const tal = h => parseInt(h.husnummertekst, 10) || 0;
  hus.sort((a, b) =>
    ((b.husnummertekst === del.nr) - (a.husnummertekst === del.nr))
    || (tal(a) - tal(b))
    || a.husnummertekst.localeCompare(b.husnummertekst, "da")
    || String(pnr(a).postnr).localeCompare(String(pnr(b).postnr)));
  const praecise = hus.filter(h => h.husnummertekst === del.nr);
  const set = new Set();
  return hus.filter(h => !set.has(h.adgangsadressebetegnelse) && set.add(h.adgangsadressebetegnelse))
    .slice(0, maks).map(h => {
      const id = `dar:hus:${h.adgangspunkt}:${h.husnummertekst}`;
      _darReserveCache.set(id, h);
      return { tekst: h.adgangsadressebetegnelse, id, type: "husnummer",
               reserve: true, entydig: praecise.length === 1 };
    });
}

// Detaljer på et reserve-resultat i Adressevælgerens format, så
// _avKoordinater, _adrFelter og _avRuteKoord virker uændret.
async function _darReserveDetaljer(id) {
  const n = _darReserveCache.get(id);
  if (!n) throw new Error("Reserve-resultatet er udløbet — søg igen");

  if (String(id).startsWith("dar:vej:")) {
    const geometri = await _hentVejGeometri({ kilde: "dar", id: n.id_lokalId });
    // Postnummer ud fra punktet midt på vejen (samme punkt som markøren)
    let postnr = "", postdistrikt = "";
    try {
      const linjer = geometri?.coordinates || [];
      const l = linjer.reduce((a, b) => (b.length > a.length ? b : a), []);
      const m = l[Math.floor(l.length / 2)];
      if (m) {
        const pkt = turf.point(proj4("EPSG:25832", "EPSG:4326", [Number(m[0]), Number(m[1])]));
        const f = ((await hentPostnumreGeo()).features || [])
          .find(x => turf.booleanPointInPolygon(pkt, x));
        if (f) { postnr = f.properties.nr || ""; postdistrikt = f.properties.navn || ""; }
      }
    } catch (e) { console.warn("[adresser] Postnummer for vejen kunne ikke findes:", e); }
    return { navngivenvejpostnummer: { vejnavn: n.vejnavn, postnr, postdistrikt, geometri } };
  }

  const d = await _dafQuery("DAR", `query($t: DafDateTime, $ids: [String!]) {
    DAR_Adressepunkt(first: 1, virkningstid: $t, registreringstid: $t,
      where: { id_lokalId: { in: $ids } }) { nodes { id_lokalId position { wkt } } }
  }`, { t: new Date().toISOString(), ids: [n.adgangspunkt] });
  const m = String(d?.DAR_Adressepunkt?.nodes?.[0]?.position?.wkt || "")
    .match(/(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/);
  const vm = String(n.vejmidte || "").split("-");   // "kommunekode-vejkode-…"
  const pn = n.husnummerHoererTilIPostnummer || {};
  return { husnummer: {
    vejnavn: n.husnummerHoererTilNavngivenVej?.vejnavn || "",
    husnummertekst: n.husnummertekst,
    adgangsadressebetegnelse: n.adgangsadressebetegnelse,
    postnummer: { postnr: pn.postnr || "", navn: pn.navn || "" },
    navngivenvejkommunedel: { kommune: vm[0] || "", vejkode: vm[1] || "" },
    adgangspunkt: { koordinater: m ? { x: Number(m[1]), y: Number(m[2]) } : null }
  } };
}

// Trækker lat/lon ud af et Adressevælger-svar og omregner fra UTM32.
function _avKoordinater(data) {
  const h = data?.husnummer || data?.adresse?.husnummer;
  const k = h?.adgangspunkt?.koordinater;
  if (!k || k.x == null || k.y == null) return null;
  const [lon, lat] = proj4("EPSG:25832", "EPSG:4326", [Number(k.x), Number(k.y)]);
  return { lat, lon };
}

function _adrFelter(data) {
  const d = data || {};

  // Adressevælger-format: felterne ligger under husnummer, enten direkte
  // eller inde i en adresse. De to svar har samme indre struktur.
  const h = d.husnummer || d.adresse?.husnummer;
  if (h) {
    return {
      vejnavn:     h.vejnavn                        || "",
      husnr:       h.husnummertekst                 || "",
      postnr:      h.postnummer?.postnr             || "",
      postnrnavn:  h.postnummer?.navn               || "",
      vejkode:     h.navngivenvejkommunedel?.vejkode || "",
      kommunekode: h.navngivenvejkommunedel?.kommune || "",
      betegnelse:  d.adresse?.adressebetegnelse
                   || h.adgangsadressebetegnelse     || ""
    };
  }

  const a = d.adgangsadresse || d;
  return {
    vejnavn:     a.vejnavn     || a.vejstykke?.navn  || "",
    husnr:       a.husnr       || "",
    postnr:      a.postnr      || a.postnummer?.nr   || "",
    postnrnavn:  a.postnrnavn  || a.postnummer?.navn || "",
    vejkode:     a.vejkode     || a.vejstykke?.kode  || "",
    kommunekode: a.kommunekode || a.kommune?.kode    || "",
    betegnelse:  a.adressebetegnelse || d.adressebetegnelse || ""
  };
}

function _evaFormat(f) {
  return `${f.vejnavn},${f.husnr},${f.postnr}`;
}

function _notesFormat(f) {
  return `${f.vejnavn} ${f.husnr}, ${f.postnr} ${f.postnrnavn}`.replace(/\s+/g, " ").trim();
}

// Tæller, så et senere opslag i infoboksen ikke overskrives af et ældre,
// der svarer sent (bruges kun til at udfylde manglende kommune-/vejkode).
let _infoBoxSeq = 0;

// Vejkode for en navngiven vej ved et punkt (WGS84). Bruges når data ikke
// selv har vejkoden — fx vejresultater fra Adressevælgeren, hvis detalje
// kun har vejnavn, postnr og geometri. Samme to DAR-forespørgsler som
// Find X (navn + rumligt filter) og vd-proxy (NavngivenVejKommunedel).
// Returnerer { vejkode, kommunekode } eller null.
async function _vejkodeVedPunkt(vejnavn, lat, lon, kommunekode) {
  if (!vejnavn || lat == null || lon == null) return null;
  const nu = new Date().toISOString();
  const [x, y] = proj4("EPSG:4326", "EPSG:25832", [Number(lon), Number(lat)]);
  const b = 50;
  const kasse = `POLYGON((${x-b} ${y-b},${x+b} ${y-b},${x+b} ${y+b},${x-b} ${y+b},${x-b} ${y-b}))`;
  const d = await _dafQuery("DAR", `query($t: DafDateTime, $n: String!, $w: String!) {
    DAR_NavngivenVej(first: 5, virkningstid: $t, registreringstid: $t,
      where: { vejnavn: { eq: $n }, status: { in: ["2","3"] },
               vejnavnebeliggenhed_vejnavnelinje: { intersects: { wkt: $w, crs: 25832 } } }) {
      nodes { id_lokalId administreresAfKommune }
    }
  }`, { t: nu, n: vejnavn, w: kasse });
  const veje = d?.DAR_NavngivenVej?.nodes || [];
  if (!veje.length) return null;
  const vej = veje.find(v => kommunekode && v.administreresAfKommune === kommunekode) || veje[0];

  // Kommunedelen findes pr. kommune. Prøv punktets kommune først, ellers
  // den kommune der administrerer vejen.
  const kandidater = [...new Set([kommunekode, vej.administreresAfKommune].filter(Boolean))];
  for (const k of kandidater) {
    const kd = await _dafQuery("DAR", `query($t: DafDateTime, $v: String!, $k: String!) {
      DAR_NavngivenVejKommunedel(first: 1, virkningstid: $t, registreringstid: $t,
        where: { navngivenVej: { eq: $v }, kommune: { eq: $k } }) {
        nodes { vejkode }
      }
    }`, { t: nu, v: vej.id_lokalId, k });
    const vejkode = kd?.DAR_NavngivenVejKommunedel?.nodes?.[0]?.vejkode;
    if (vejkode) return { vejkode, kommunekode: k };
  }
  return null;
}

async function updateInfoBox(data, lat, lon) {
  const mitInfoOpslag = ++_infoBoxSeq;
  _altAdrLag.clearLayers();
  const streetviewLink = document.getElementById("streetviewLink");
  const addressEl      = document.getElementById("address");
  const extraInfoEl    = document.getElementById("extra-info");
  const skråfotoLink   = document.getElementById("skraafotoLink");
  const overlay        = document.getElementById("kommuneOverlay");
  
  let adresseStr, vejkode, kommunekode;
  let evaFormat, notesFormat;
  
  const f = _adrFelter(data);
  evaFormat   = _evaFormat(f);
  notesFormat = _notesFormat(f);
  vejkode     = f.vejkode     || "?";
  kommunekode = f.kommunekode || "?";
  adresseStr  = f.betegnelse ||
    `${f.vejnavn || "?"} ${f.husnr}, ${f.postnr || "?"} ${f.postnrnavn}`.replace(/\s+/g, " ").trim();

  // /daf/reverse fandt ingen adresse inden for 300 m: vis vej/kommune
  // frem for "Vejnavn , ?" eller "? , ?"
  if (data && data.kilde === "vej" && f.vejnavn) {
    adresseStr = data.kommunenavn ? `${f.vejnavn}, ${data.kommunenavn} Kommune` : f.vejnavn;
  } else if (data && data.kilde === "ingen") {
    adresseStr = data.kommunenavn
      ? `Ingen adresse i nærheden (${data.kommunenavn} Kommune)`
      : "Ingen adresse i nærheden";
  }
  
  streetviewLink.href = `https://www.google.com/maps?q=&layer=c&cbll=${lat},${lon}`;
  addressEl.textContent = adresseStr;

  extraInfoEl.innerHTML = "";
  extraInfoEl.insertAdjacentHTML(
    "beforeend",
    `
    <a href="#" title="Kopier til Eva.net" onclick="(function(el){ el.style.color='red'; copyToClipboard('${evaFormat}'); showCopyPopup('Kopieret'); setTimeout(function(){ el.style.color=''; },1000); })(this); return false;">Eva.Net</a>
    &nbsp;
    <a href="#" title="Kopier til Notes" onclick="(function(el){ el.style.color='red'; copyToClipboard('${notesFormat}'); showCopyPopup('Kopieret'); setTimeout(function(){ el.style.color=''; },1000); })(this); return false;">Notes</a>`
  );
  
  skråfotoLink.href = `https://skraafoto.dataforsyningen.dk/?search=${encodeURIComponent(adresseStr)}`;
  skråfotoLink.style.display = "inline";
  skråfotoLink.onclick = function(e) {
    e.preventDefault();
    copyToClipboard(adresseStr);
    let msg = document.createElement("div");
    msg.textContent = "Adressen er kopieret til udklipsholder.";
    msg.style.position = "fixed";
    msg.style.top = "20px";
    msg.style.left = "50%";
    msg.style.transform = "translateX(-50%)";
    msg.style.background = "rgba(0,0,0,0.7)";
    msg.style.color = "white";
    msg.style.padding = "10px 15px";
    msg.style.borderRadius = "5px";
    msg.style.zIndex = "1000";
    document.body.appendChild(msg);
    setTimeout(function() {
      document.body.removeChild(msg);
      window.open(skråfotoLink.href, '_blank');
    }, 1000);
  };

  overlay.textContent = `Kommunekode: ${kommunekode} | Vejkode: ${vejkode}`;
  overlay.style.display = "block";

  if (resultsList) resultsList.innerHTML = "";
  if (vej1List)    vej1List.innerHTML    = "";
  if (vej2List)    vej2List.innerHTML    = "";

  // Kommunenavn og politikreds. Svar fra /daf/reverse (har feltet "kilde")
  // indeholder dem allerede. Data fra Adressevælgeren (valgt søgeresultat)
  // har dem ikke — så hentes de fra /daf/reverse paa punktet, parallelt med
  // statsvej-kaldet, som det gamle DAWA /kommuner-kald gjorde.
  const fraDafReverse = !!(data && typeof data.kilde === "string");
  const dafSupplPromise = (fraDafReverse || lat == null || lon == null)
    ? Promise.resolve(fraDafReverse ? data : null)
    : fetch(`${VD_PROXY}/daf/reverse?x=${lon}&y=${lat}`)
        .then(r => (r.ok ? r.json() : null))
        .catch(() => null);

  // Statsvej-data hentes og vises via fælles funktion
  // (visStatsvejBox kaldes også fra click-handler for broer/vand uden dansk adresse)
  const statsvejData = await checkForStatsvej(lat, lon);
  visStatsvejBox(statsvejData, lat, lon);
  document.getElementById("infoBox").style.display = "block";
  
  // Kommuneinfo – bruger dafSupplPromise som allerede er startet parallelt med statsvej-kaldet
  const dafSuppl = await dafSupplPromise;

  // Manglende kommune-/vejkode (fx vejresultater uden husnummer): udfyld fra
  // /daf/reverse og — hvis vejkoden ikke hører til samme vej — fra DAR.
  // Kører i baggrunden, så kommuneinfo og politikreds ikke venter på den.
  if (overlay && (kommunekode === "?" || vejkode === "?")) {
    (async () => {
      let k2 = kommunekode !== "?" ? kommunekode : (dafSuppl?.kommunekode || "?");
      let v2 = vejkode;
      if (v2 === "?" && dafSuppl?.vejkode && dafSuppl.vejnavn && dafSuppl.vejnavn === f.vejnavn) {
        v2 = dafSuppl.vejkode;
      }
      if (v2 === "?" && f.vejnavn) {
        try {
          const r = await _vejkodeVedPunkt(f.vejnavn, lat, lon, k2 !== "?" ? k2 : "");
          if (r) {
            v2 = r.vejkode;
            if (k2 === "?") k2 = r.kommunekode;
          }
        } catch (e) {
          console.warn("Vejkode kunne ikke slås op i DAR:", e);
        }
      }
      if (mitInfoOpslag !== _infoBoxSeq) return;   // et nyere opslag har taget over
      if (k2 !== kommunekode || v2 !== vejkode) {
        overlay.textContent = `Kommunekode: ${k2} | Vejkode: ${v2}`;
      }
    })();
  }
  try {
    const kommunenavn = (dafSuppl && dafSuppl.kommunenavn) || "";
    if (kommunenavn && kommuneInfo[kommunenavn]) {
      let info      = kommuneInfo[kommunenavn];
      let doedeDyr  = info["Døde dyr"];
      let gaderVeje = info["Gader og veje"];
      let link      = info.gemLink;
      if (link) {
        extraInfoEl.innerHTML += `<br><span style="font-size:16px;">Kommune: <a href="${link}" target="_blank">${kommunenavn}</a> | Døde dyr: ${doedeDyr} | Gader og veje: ${gaderVeje}</span>`;
      } else {
        extraInfoEl.innerHTML += `<br><span style="font-size:16px;">Kommune: ${kommunenavn} | Døde dyr: ${doedeDyr} | Gader og veje: ${gaderVeje}</span>`;
      }
    }
  } catch (e) {
    console.error("Kunne ikke vise kommuneinfo:", e);
  }
  
  const politikredsNavn = data.politikredsnavn
    ?? data.adgangsadresse?.politikredsnavn
    ?? dafSuppl?.politikredsnavn
    ?? null;
  const politikredsKode = data.politikredskode
    ?? data.adgangsadresse?.politikredskode
    ?? dafSuppl?.politikredskode
    ?? null;
  if (politikredsNavn || politikredsKode) {
    const polititekst = politikredsKode ? `${politikredsNavn || ""} (${politikredsKode})` : `${politikredsNavn}`;
    extraInfoEl.innerHTML += `<br><span style="font-size:16px;">Politikreds: ${polititekst}</span>`;
  }

  // Ingen adresse inden for 300 m: vis nærmeste adresse på samme vej og
  // nærmeste adresse i det hele taget, så man selv kan vælge den bedste.
  if (fraDafReverse && (data.kilde === "vej" || data.kilde === "ingen") && lat != null && lon != null) {
    // Paa motorvej vises kun adresser paa selve motorvejen — en adresse ved
    // siden af har ingen forbindelse til det punkt, der er klikket paa.
    const paaMotorvej = /motorvej/i.test(String(statsvejData?.VEJTYPE ?? statsvejData?.vejtype ?? ""));
    _visAlternativeAdresser(lat, lon, mitInfoOpslag, data.vejnavn || "", paaMotorvej);
  }

  // Adresse fundet, men et stykke fra klikket: rød prik på selve adressen,
  // så man kan se hvor den ligger. Tæt på (under 30 m) er markøren nok.
  if (fraDafReverse && data.kilde === "adresse" && Array.isArray(data.adresse_utm)
      && Number(data.afstand_m) >= ADR_PRIK_MIN_M && mitInfoOpslag === _infoBoxSeq) {
    try {
      const [aLon, aLat] = proj4("EPSG:25832", "EPSG:4326", data.adresse_utm);
      const navn = String(data.betegnelse || "").replace(/</g, "&lt;");
      L.circleMarker([aLat, aLon], { radius: 8, color: "#b71c1c", weight: 3, fillColor: "#e53935", fillOpacity: 0.9 })
        .bindTooltip(navn)
        .bindPopup(`<b>${navn}</b><br>${_altAfstand(Number(data.afstand_m))} fra klikket`)
        .addTo(_altAdrLag);
    } catch (e) {
      console.warn("Adresseprik:", e);
    }
  }
}
const ADR_PRIK_MIN_M = 30;

/***************************************************
 * Nærmeste adresser, når klikket ikke er ved en adresse
 * /daf/reverse?alt=1 giver naermestePaaVej (samme vej) og naermeste (uanset vej).
 ***************************************************/
const _altAdrLag = L.layerGroup().addTo(map);
let _altAdr = [];

// Naar infoboksen lukkes (krydset, ny soegning osv.), fjernes de roede prikker
// ogsaa. Boksen skjules mange steder i koden, saa der lyttes paa selve boksen.
(function () {
  const boks = document.getElementById("infoBox");
  if (!boks || typeof MutationObserver === "undefined") return;
  new MutationObserver(() => {
    if (boks.style.display === "none") _altAdrLag.clearLayers();
  }).observe(boks, { attributes: true, attributeFilter: ["style"] });
})();

function _altAfstand(m) {
  return m >= 1000 ? (m / 1000).toFixed(1).replace(".", ",") + " km" : m + " m";
}

async function _visAlternativeAdresser(lat, lon, seq, vejnavn, kunPaaVej) {
  const el = document.getElementById("extra-info");
  if (!el) return;
  // Øverst i extra-info = lige under vejnavnet, før vejens egne Eva.Net/Notes-links
  el.insertAdjacentHTML("afterbegin",
    `<div id="alt-adresser" style="font-size:16px;line-height:1.3em;margin:2px 0 10px"><span style="color:#888">⏳ Finder nærmeste adresser…</span></div>`);
  let d = null;
  try {
    const r = await fetch(`${VD_PROXY}/daf/reverse?x=${lon}&y=${lat}&alt=1`);
    d = r.ok ? await r.json() : null;
  } catch (e) {
    console.warn("Nærmeste adresser:", e);
  }
  if (seq !== _infoBoxSeq) return;               // et nyere klik har taget over
  const holder = document.getElementById("alt-adresser");
  if (!holder) return;

  _altAdr = [];
  if (d?.naermestePaaVej) _altAdr.push({ titel: `Nærmeste på ${d.vejnavn || vejnavn}`, a: d.naermestePaaVej });
  if (!kunPaaVej && d?.naermeste && d.naermeste.betegnelse !== d?.naermestePaaVej?.betegnelse) {
    _altAdr.push({ titel: "Nærmeste adresse", a: d.naermeste });
  }
  if (!_altAdr.length) {
    holder.innerHTML = `<span style="color:#888">${!d ? "Nærmeste adresse kunne ikke hentes" : kunPaaVej ? "Ingen adresse fundet på motorvejen" : "Ingen adresse inden for 5 km"}</span>`;
    return;
  }
  const esc = s => String(s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // Inline onclick: extra-info opdateres af og til med innerHTML +=,
  // som ville fjerne lyttere sat med addEventListener.
  holder.innerHTML = _altAdr.map((x, i) => `
    <div style="margin-top:4px">📍 <b>${esc(x.titel)}:</b> ${esc(x.a.betegnelse)}
      <span style="color:#888">(${_altAfstand(x.a.afstand_m)})</span><br>
      <a href="#" onclick="_altVis(${i});return false;">Vis på kort</a> ·
      <a href="#" title="Kopier til Eva.net" onclick="_altKopi(${i},'eva',this);return false;">Eva.Net</a> ·
      <a href="#" title="Kopier til Notes" onclick="_altKopi(${i},'notes',this);return false;">Notes</a>
    </div>`).join("");
  _altTegn();
}

// Sætter en rød prik på kortet for hver alternativ adresse (uden at flytte kortet),
// så man kan se, hvor den ligger i forhold til det punkt, man har klikket på.
let _altMarkers = [];
function _altTegn() {
  _altAdrLag.clearLayers();
  _altMarkers = _altAdr.map(x => {
    if (!x.a || !x.a.utm) return null;
    const [lon, lat] = proj4("EPSG:25832", "EPSG:4326", x.a.utm);
    const navn = String(x.a.betegnelse || "").replace(/</g, "&lt;");
    return L.circleMarker([lat, lon], { radius: 8, color: "#b71c1c", weight: 3, fillColor: "#e53935", fillOpacity: 0.9 })
      .bindTooltip(navn)
      .bindPopup(`<b>${navn}</b><br>${_altAfstand(x.a.afstand_m)} fra klikket`)
      .addTo(_altAdrLag);
  });
}

function _altVis(i) {
  const x = _altAdr[i];
  if (!x || !x.a.utm) return;
  if (!_altMarkers[i] || !_altAdrLag.hasLayer(_altMarkers[i])) _altTegn();
  const mk = _altMarkers[i];
  if (!mk) return;
  map.panTo(mk.getLatLng());
  mk.openPopup();
}

function _altKopi(i, format, el) {
  const x = _altAdr[i];
  if (!x) return;
  copyToClipboard(format === "eva" ? _evaFormat(x.a) : _notesFormat(x.a));
  showCopyPopup("Kopieret");
  if (el) { el.style.color = "red"; setTimeout(() => { el.style.color = ""; }, 1000); }
}

/***************************************************
 * updateInfoBoxForeign – ORS-adresser i udlandet
 ***************************************************/
function updateInfoBoxForeign(feature, lat, lon) {
  const streetviewLink = document.getElementById("streetviewLink");
  const addressEl      = document.getElementById("address");
  const extraInfoEl    = document.getElementById("extra-info");
  const skråfotoLink   = document.getElementById("skraafotoLink");
  const overlay        = document.getElementById("kommuneOverlay");
  const statsvejInfoEl = document.getElementById("statsvejInfo");
  const statsvejBox    = document.getElementById("statsvejInfoBox");

  _altAdrLag.clearLayers();
  const p = feature.properties || {};
  const vejnavn = p.street || p.name || "";
  const husnr   = p.housenumber || "";
  const postnr  = p.postalcode || "";
  const by      = p.locality || p.region || p.country || "";

  const label = _udlandLabel(p);

  const evaFormat   = `${vejnavn},${husnr},${postnr}`;
  const notesFormat = `${vejnavn} ${husnr}, ${postnr} ${by}`;

  streetviewLink.href = `https://www.google.com/maps?q=&layer=c&cbll=${lat},${lon}`;
  addressEl.textContent = label;

  extraInfoEl.innerHTML = `
    <a href="#" title="Kopier til Eva.net" onclick="(function(el){ el.style.color='red'; copyToClipboard('${evaFormat}'); showCopyPopup('Kopieret'); setTimeout(function(){ el.style.color=''; },1000); })(this); return false;">Eva.Net</a>
    &nbsp;
    <a href="#" title="Kopier til Notes" onclick="(function(el){ el.style.color='red'; copyToClipboard('${notesFormat}'); showCopyPopup('Kopieret'); setTimeout(function(){ el.style.color=''; },1000); })(this); return false;">Notes</a>
  `;

  // Ingen skråfoto / kommune i udlandet
  // (statsvej håndteres af visStatsvejBox — også for broer over vand)
  skråfotoLink.style.display = "none";
  overlay.style.display = "none";

  document.getElementById("infoBox").style.display = "block";

  if (resultsList) resultsList.innerHTML = "";
  if (vej1List)    vej1List.innerHTML    = "";
  if (vej2List)    vej2List.innerHTML    = "";
}

/***************************************************
 * Søgefelter og lister
 ***************************************************/
var searchInput  = document.getElementById("search");
var clearBtn     = document.getElementById("clearSearch");
var resultsList  = document.getElementById("results");
var vej1Input    = document.getElementById("vej1");
var vej2Input    = document.getElementById("vej2");
var vej1List     = document.getElementById("results-vej1");
var vej2List     = document.getElementById("results-vej2");

// Checkbox til at styre udenlandsk søgning
var foreignSearchToggle =
  document.getElementById("enableForeignSearch") ||
  document.getElementById("foreignSearchToggle") ||
  document.getElementById("foreignSearch");

var orsGeocodeQuotaSpan = document.getElementById("orsGeocodeQuota");

// NYT: lille infoboks når "Udland" vælges
var foreignInfoBox   = document.getElementById("foreignInfoBox");
var foreignInfoClose = document.getElementById("foreignInfoClose");

// Initiel visning af quota-tekst og infoboks
if (orsGeocodeQuotaSpan) {
  orsGeocodeQuotaSpan.style.display =
    (foreignSearchToggle && foreignSearchToggle.checked) ? "inline" : "none";
}
if (foreignInfoBox) {
  foreignInfoBox.style.display =
    (foreignSearchToggle && foreignSearchToggle.checked) ? "block" : "none";
}

// Når man slår "Udland" til/fra
if (foreignSearchToggle) {
  foreignSearchToggle.addEventListener("change", function () {
    if (orsGeocodeQuotaSpan) {
      orsGeocodeQuotaSpan.style.display = this.checked ? "inline" : "none";
    }
    if (foreignInfoBox) {
      foreignInfoBox.style.display = this.checked ? "block" : "none";
    }
  });
}

// Luk-kryds i infoboksen
if (foreignInfoClose && foreignInfoBox) {
  foreignInfoClose.addEventListener("click", function () {
    foreignInfoBox.style.display = "none";
  });
}

// Rute-felter
var routeFromInput = document.getElementById("routeFrom");
var routeToInput   = document.getElementById("routeTo");
var routeViaInput  = document.getElementById("routeVia");
var routeFromList  = document.getElementById("results-route-from");
var routeToList    = document.getElementById("results-route-to");
var routeViaList   = document.getElementById("results-route-via");

// Koordinater til rute
var routeFromCoord = null;
var routeToCoord   = null;
var routeViaCoord  = null;

function addClearButton(inputElement, listElement) {
  let btn = document.createElement("span");
  btn.innerHTML = "&times;";
  btn.classList.add("clear-button");
  inputElement.parentElement.appendChild(btn);

  // Vis/skjul krydset afhængigt af om der står noget i feltet
  inputElement.addEventListener("input", function () {
    btn.style.display = inputElement.value.length > 0 ? "inline" : "none";
  });

  // Klik på kryds = ryd felt, resultatliste, bokse og markør
  btn.addEventListener("click", function () {
    inputElement.value = "";
    listElement.innerHTML = "";
    listElement.style.display = "none";
    btn.style.display = "none";
    resetCoordinateBox();

    // Skjul info-bokse og kommune-overlay
    document.getElementById("infoBox").style.display = "none";
    document.getElementById("statsvejInfoBox").style.display = "none";
    document.getElementById("kommuneOverlay").style.display = "none";

    // Fjern markør – med respekt for "Behold markører"
    if (!keepMarkersEnabled && currentMarker) {
      map.removeLayer(currentMarker);
      currentMarker = null;
    }
  });

  // Backspace: når feltet er ved at blive tomt (0 tegn efter tast),
  // rydder vi resultater, bokse og markør – uden ekstra tryk
  inputElement.addEventListener("keydown", function (e) {
    if (e.key === "Backspace") {
      const currentLength = inputElement.value.length; // længde før tegnet slettes
      if (currentLength <= 1) {
        listElement.innerHTML = "";
        listElement.style.display = "none";
        resetCoordinateBox();

        document.getElementById("infoBox").style.display = "none";
        document.getElementById("statsvejInfoBox").style.display = "none";
        document.getElementById("kommuneOverlay").style.display = "none";

        if (!keepMarkersEnabled && currentMarker) {
          map.removeLayer(currentMarker);
          currentMarker = null;
        }
      }
    }
  });

  btn.style.display = "none";
}

addClearButton(vej1Input, vej1List);
addClearButton(vej2Input, vej2List);
// Clear-knapper til rute-felter
if (routeFromInput && routeFromList) addClearButton(routeFromInput, routeFromList);
if (routeToInput && routeToList)     addClearButton(routeToInput, routeToList);
if (routeViaInput && routeViaList)   addClearButton(routeViaInput, routeViaList);

/***************************************************
 * Globale arrays til piletaster
 ***************************************************/
var searchItems = [];
var searchCurrentIndex = -1;
var vej1Items = [];
var vej1CurrentIndex = -1;
var vej2Items = [];
var vej2CurrentIndex = -1;

// Piletaster til rute-felter
var routeFromItems = [];
var routeFromIndex = -1;
var routeToItems   = [];
var routeToIndex   = -1;
var routeViaItems  = [];
var routeViaIndex  = -1;

/***************************************************
 * Route-panel toggling
 ***************************************************/
var routePanel = document.getElementById("routePanel");
var routeToggleBtn = document.getElementById("routeToggleBtn");
if (routeToggleBtn && routePanel) {
  routeToggleBtn.addEventListener("click", function() {
    routePanel.classList.toggle("hidden");
  });
}

/***************************************************
 * Hjælper: udfyld rute-felter ved klik på kort
 ***************************************************/
function fillRouteFieldsFromClick(data, lat, lon) {
  if (!routePanel || routePanel.classList.contains("hidden")) return;

  const vejnavn = data?.adgangsadresse?.vejnavn || data.vejnavn || "";
  const husnr   = data?.adgangsadresse?.husnr   || data.husnr   || "";
  const postnr  = data?.adgangsadresse?.postnr  || data.postnr  || "";
  const postnavn = data?.adgangsadresse?.postnrnavn || data.postnrnavn || "";

  if (!vejnavn && !postnr && !postnavn) return;

  const addrText = `${vejnavn} ${husnr}, ${postnr} ${postnavn}`.trim();

  if (routeFromInput && !routeFromInput.value) {
    routeFromInput.value = addrText;
    routeFromCoord = [lat, lon];
  } else if (routeToInput && !routeToInput.value) {
    routeToInput.value = addrText;
    routeToCoord = [lat, lon];
  } else if (routeViaInput) {
    routeViaInput.value = addrText;
    routeViaCoord = [lat, lon];
  }
}

/***************************************************
 * Hoved-søg (#search) => doSearch
 ***************************************************/
const debouncedMainSearch = debounce(function(queryText) {
  // Feltet kan være tømt eller ændret i de 350 ms (backspace, ×, markér+slet).
  // Så er søgningen forældet og må ikke åbne listen igen.
  if (searchInput.value.trim() !== queryText) return;
  doSearch(queryText, resultsList);
}, 350);
searchInput.addEventListener("input", function() {
  // Ny søgning: skjul info-bokse, marker mv.
  document.getElementById("infoBox").style.display = "none";
  document.getElementById("statsvejInfoBox").style.display = "none";
  if (!keepMarkersEnabled && currentMarker) {
    map.removeLayer(currentMarker);
    currentMarker = null;
  }
  resetCoordinateBox();

  const txt = searchInput.value.trim();

  // Hvis brugeren skriver koordinater "lat, lon"
  const coordRegex = /^(-?\d+(?:\.\d+))\s*,\s*(-?\d+(?:\.\d+))$/;
  if (coordRegex.test(txt)) {
    const match = txt.match(coordRegex);
    const latNum = parseFloat(match[1]);
    const lonNum = parseFloat(match[2]);
    let revUrl = `${VD_PROXY}/daf/reverse?x=${lonNum}&y=${latNum}`;
    fetch(revUrl)
      .then(r => r.json())
      .then(data => {
        resultsList.innerHTML = "";
        resultsList.style.display = "none";
        placeMarkerAndZoom(
          [latNum, lonNum],
          `Koordinater: ${latNum.toFixed(5)}, ${lonNum.toFixed(5)}`
        );
        setCoordinateBox(latNum, lonNum);
        updateInfoBox(data, latNum, lonNum);
      })
      .catch(err => console.error("Reverse geocoding fejl:", err));
    return;
  }

  // Tomt felt => ryd alt
  if (txt.length === 0) {
    clearBtn.style.display = "none";
    resultsList.innerHTML = "";
    resultsList.style.display = "none";
    document.getElementById("infoBox").style.display = "none";
    searchItems = [];
    return;
  }

  // Hvis Strandposter-laget er aktivt, laver vi en lokal søgning
  // uden debounce og uden min. længde
  if (map.hasLayer(redningsnrLayer)) {
    quickStrandSearch(txt);
  }

  // For at skåne eksterne API'er beholder vi stadig
  // min. 3 tegn + debounce for de almindelige søgninger
  if (txt.length < 3) {
    clearBtn.style.display = "inline";
    // Den gamle liste hører til en længere tekst — luk den. Er Strandposter-
    // laget tændt, har quickStrandSearch ovenfor allerede overtaget listen.
    if (!map.hasLayer(redningsnrLayer)) {
      resultsList.innerHTML = "";
      resultsList.style.display = "none";
      searchItems = [];
      searchCurrentIndex = -1;
    }
    return;
  }

  clearBtn.style.display = "inline";
  debouncedMainSearch(txt);
});
  
searchInput.addEventListener("keydown", function(e) {
  if (e.key === "ArrowDown") {
    if (searchItems.length === 0) return;
    e.preventDefault();
    searchCurrentIndex = (searchCurrentIndex + 1) % searchItems.length;
    highlightSearchItem();
  } else if (e.key === "ArrowUp") {
    if (searchItems.length === 0) return;
    e.preventDefault();
    searchCurrentIndex = (searchCurrentIndex + searchItems.length - 1) % searchItems.length;
    highlightSearchItem();
  } else if (e.key === "Enter") {
    if (searchItems.length === 0) return;
    e.preventDefault();
    const idx = searchCurrentIndex >= 0 ? searchCurrentIndex : 0;
    const target = searchItems[idx];
    if (target) {
      // Click handler sidder på span (labelSpan) inde i li'en
      const span = target.querySelector("span");
      if (span) span.click(); else target.click();
    }
  } else if (e.key === "Backspace") {
    // Når feltet bliver tømt med backspace, skal resultatliste, markør og infobokse væk
    const currentLength = searchInput.value.length; // længde før tegnet slettes
    if (currentLength <= 1) {
      resultsList.innerHTML = "";
      resultsList.style.display = "none";
      searchItems = [];
      searchCurrentIndex = -1;

      document.getElementById("infoBox").style.display = "none";
      document.getElementById("statsvejInfoBox").style.display = "none";
      document.getElementById("kommuneOverlay").style.display = "none";
      resetCoordinateBox();

      if (!keepMarkersEnabled && currentMarker) {
        map.removeLayer(currentMarker);
        currentMarker = null;
      }
    }
  }
});

function highlightSearchItem() {
  searchItems.forEach(li => li.classList.remove("highlight"));
  if (searchCurrentIndex >= 0 && searchCurrentIndex < searchItems.length) {
    searchItems[searchCurrentIndex].classList.add("highlight");
  }
}

clearBtn.addEventListener("click", function() {
  searchInput.value = "";
  clearBtn.style.display = "none";
  document.getElementById("infoBox").style.display = "none";
  document.getElementById("statsvejInfoBox").style.display = "none";
  clearStatsvejLine();
  resetCoordinateBox();
  resetInfoBox();
  searchInput.focus();
  if (!keepMarkersEnabled && currentMarker) {
    map.removeLayer(currentMarker);
    currentMarker = null;
  }
  resultsList.innerHTML = "";
  resultsList.style.display = "none";
  document.getElementById("kommuneOverlay").style.display = "none";
});

/***************************************************
 * Vej1 / Vej2
 ***************************************************/
const debouncedVej1Search = debounce(function(searchText) {
  if (vej1Input.value.trim() !== searchText) return;   // feltet er ændret/tømt
  doSearchRoad(searchText, vej1List, vej1Input, "vej1");
}, 350);

const debouncedVej2Search = debounce(function(searchText) {
  if (vej2Input.value.trim() !== searchText) return;   // feltet er ændret/tømt
  doSearchRoad(searchText, vej2List, vej2Input, "vej2");
}, 350);
vej1Input.addEventListener("input", function() {
  const txt = vej1Input.value.trim();
  if (txt.length < 3) {
    vej1List.innerHTML = "";
    vej1List.style.display = "none";
    vej1Items = [];
    return;
  }
  debouncedVej1Search(txt);
});

vej1Input.addEventListener("keydown", function(e) {
  if (e.key === "Backspace") {
    document.getElementById("infoBox").style.display = "none";
  }
  if (vej1Items.length === 0) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    vej1CurrentIndex = (vej1CurrentIndex + 1) % vej1Items.length;
    highlightVej1Item();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    vej1CurrentIndex = (vej1CurrentIndex + vej1Items.length - 1) % vej1Items.length;
    highlightVej1Item();
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (vej1CurrentIndex >= 0) {
      vej1Items[vej1CurrentIndex].click();
    }
  }
});
function highlightVej1Item() {
  vej1Items.forEach(li => li.classList.remove("highlight"));
  if (vej1CurrentIndex >= 0 && vej1CurrentIndex < vej1Items.length) {
    vej1Items[vej1CurrentIndex].classList.add("highlight");
  }
}

vej2Input.addEventListener("input", function() {
  const txt = vej2Input.value.trim();
  if (txt.length < 3) {
    vej2List.innerHTML = "";
    vej2List.style.display = "none";
    vej2Items = [];
    return;
  }
  debouncedVej2Search(txt);
});
vej2Input.addEventListener("keydown", function(e) {
  document.getElementById("infoBox").style.display = "none";
  if (vej2Items.length === 0) {
    if (e.key === "Backspace" && vej2Input.value.length === 0) {
      resetCoordinateBox();
      vej2List.innerHTML = "";
      vej2List.style.display = "none";
    }
    return;
  }
  if (e.key === "ArrowDown") {
    e.preventDefault();
    vej2CurrentIndex = (vej2CurrentIndex + 1) % vej2Items.length;
    highlightVej2Item();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    vej2CurrentIndex = (vej2CurrentIndex + vej2Items.length - 1) % vej2Items.length;
    highlightVej2Item();
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (vej2CurrentIndex >= 0) {
      vej2Items[vej2CurrentIndex].click();
    }
  } else if (e.key === "Backspace") {
    if (vej2Input.value.length === 0) {
      resetCoordinateBox();
      vej2List.innerHTML = "";
      vej2List.style.display = "none";
    }
  }
});
function highlightVej2Item() {
  vej2Items.forEach(li => li.classList.remove("highlight"));
  if (vej2CurrentIndex >= 0 && vej2CurrentIndex < vej2Items.length) {
    vej2Items[vej2CurrentIndex].classList.add("highlight");
  }
}

function resetInfoBox() {
  _altAdrLag.clearLayers();
  document.getElementById("extra-info").textContent = "";
  document.getElementById("skraafotoLink").style.display = "none";
}

vej1Input.parentElement.querySelector(".clear-button").addEventListener("click", function() {
  vej1Input.value = "";
  vej1List.innerHTML = "";
  vej1List.style.display = "none";
  document.getElementById("infoBox").style.display = "none";
  resetCoordinateBox();
});

vej2Input.parentElement.querySelector(".clear-button").addEventListener("click", function() {
  vej2Input.value = "";
  vej2List.innerHTML = "";
  vej2List.style.display = "none";
  document.getElementById("infoBox").style.display = "none";
  resetCoordinateBox();
});

/***************************************************
 * Rute-felter: søgning i Adressevælgeren
 * (DAWA's autocomplete lukkede 1/10-2026)
 ***************************************************/

// Koordinater [lat, lon] for et søgeresultat fra Adressevælgeren.
// Adresser: adgangspunktet. Veje: et punkt midt på vejens forløb i
// postnummeret, så man også kan lave en rute til en vej uden husnummer.
async function _avRuteKoord(f) {
  const det = await avDetaljer(f.id, f.type);
  if (f.type === "navngivenvejpostnummer") {
    const g = det?.navngivenvejpostnummer?.geometri;
    const linjer = !g ? [] : g.type === "LineString" ? [g.coordinates] : (g.coordinates || []);
    const linje = linjer.reduce((a, b) => (b.length > a.length ? b : a), []);
    const p = linje[Math.floor(linje.length / 2)];
    if (!p) return null;
    const [lon, lat] = proj4("EPSG:25832", "EPSG:4326", [Number(p[0]), Number(p[1])]);
    return [lat, lon];
  }
  const k = _avKoordinater(det);
  return k ? [k.lat, k.lon] : null;
}

const _ruteSoegSeq = { from: 0, to: 0, via: 0 };

function doRouteSearch(query, listElement, type) {
  const mit = ++_ruteSoegSeq[type];
  avSoeg(query, 10)
    .then(data => {
      if (mit !== _ruteSoegSeq[type]) return;   // et nyere tastetryk har overhalet os
      const rInput = type === "from" ? routeFromInput : type === "to" ? routeToInput : routeViaInput;
      if (rInput && rInput.value.trim() !== query) return;   // feltet er tømt/ændret (fx ×)
      listElement.innerHTML = "";

      let itemsArray;
      if (type === "from") {
        routeFromItems = [];
        routeFromIndex = -1;
        itemsArray = routeFromItems;
      } else if (type === "to") {
        routeToItems = [];
        routeToIndex = -1;
        itemsArray = routeToItems;
      } else {
        routeViaItems = [];
        routeViaIndex = -1;
        itemsArray = routeViaItems;
      }

      data.forEach(item => {
        let li = document.createElement("li");
        li.textContent = item.type === "navngivenvejpostnummer"
          ? item.tekst + " (vej)" : item.tekst;
        li.addEventListener("click", function() {
          selectRouteSuggestion(item, type, listElement);
        });
        listElement.appendChild(li);
        itemsArray.push(li);
      });
      listElement.style.display = data.length > 0 ? "block" : "none";
    })
    .catch(err => console.error("Fejl i doRouteSearch:", err));
}

function selectRouteSuggestion(item, type, listElement) {
  const input = type === "from" ? routeFromInput : type === "to" ? routeToInput : routeViaInput;
  input.value = item.tekst || "";
  listElement.innerHTML = "";
  listElement.style.display = "none";

  if (!item || !item.id) {
    console.error("Intet id for rute-forslag");
    return;
  }
  // Koordinaterne hentes i baggrunden. Trykkes der Start før de er
  // kommet, slår planRouteORS selv teksten op (resolveRouteCoord).
  _avRuteKoord(item)
    .then(coord => {
      if (!coord) return;
      if (type === "from") {
        routeFromCoord = coord;
      } else if (type === "to") {
        routeToCoord = coord;
      } else {
        routeViaCoord = coord;
      }
    })
    .catch(err => console.error("Fejl i selectRouteSuggestion:", err));
}

function highlightRouteItem(type) {
  let items, idx;
  if (type === "from") {
    items = routeFromItems;
    idx = routeFromIndex;
  } else if (type === "to") {
    items = routeToItems;
    idx = routeToIndex;
  } else {
    items = routeViaItems;
    idx = routeViaIndex;
  }
  if (!items) return;
  items.forEach(li => li.classList.remove("highlight"));
  if (idx >= 0 && idx < items.length) {
    items[idx].classList.add("highlight");
  }
}

function setupRouteInputHandlers(inputElement, listElement, type) {
  if (!inputElement || !listElement) return;

  const debouncedRouteSearch = debounce(function(searchText) {
    if (inputElement.value.trim() !== searchText) return;   // feltet er ændret/tømt
    doRouteSearch(searchText, listElement, type);
  }, 350);

  inputElement.addEventListener("input", function() {
    const txt = inputElement.value.trim();
    if (txt.length < 3) {
      listElement.innerHTML = "";
      listElement.style.display = "none";
      if (type === "from") {
        routeFromItems = [];
        routeFromIndex = -1;
        routeFromCoord = null;
      } else if (type === "to") {
        routeToItems = [];
        routeToIndex = -1;
        routeToCoord = null;
      } else {
        routeViaItems = [];
        routeViaIndex = -1;
        routeViaCoord = null;
      }
      return;
    }
    debouncedRouteSearch(txt);
  });

  inputElement.addEventListener("keydown", function(e) {
    let items;
    if (type === "from") {
      items = routeFromItems;
    } else if (type === "to") {
      items = routeToItems;
    } else {
      items = routeViaItems;
    }
    if (!items || items.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (type === "from") {
        routeFromIndex = (routeFromIndex + 1) % items.length;
      } else if (type === "to") {
        routeToIndex = (routeToIndex + 1) % items.length;
      } else {
        routeViaIndex = (routeViaIndex + 1) % items.length;
      }
      highlightRouteItem(type);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (type === "from") {
        routeFromIndex = (routeFromIndex + items.length - 1) % items.length;
      } else if (type === "to") {
        routeToIndex = (routeToIndex + items.length - 1) % items.length;
      } else {
        routeViaIndex = (routeViaIndex + items.length - 1) % items.length;
      }
      highlightRouteItem(type);
    } else if (e.key === "Enter") {
      e.preventDefault();
      let idx;
      if (type === "from") idx = routeFromIndex;
      else if (type === "to") idx = routeToIndex;
      else idx = routeViaIndex;

      if (idx >= 0 && idx < items.length) {
        items[idx].click();
      }
    }
  });
}

setupRouteInputHandlers(routeFromInput, routeFromList, "from");
setupRouteInputHandlers(routeToInput,   routeToList,   "to");
setupRouteInputHandlers(routeViaInput,  routeViaList,  "via");

/***************************************************
 * Globale variabler til at gemme valgte veje (Find X)
 ***************************************************/
var selectedRoad1 = null;
var selectedRoad2 = null;

/***************************************************
 * doSearchRoad => bruges af vej1/vej2 (Find X)
 *
 * DAWA lukkede 1/10-2026, og Datafordelerens REST (vejens forløb) 30/6.
 * Nu:
 *  - Listen: Adressevælgeren (veje med adresser) som "Vejnavn (postnr by)",
 *    uanset store/små bogstaver. Et vejnavn er entydigt pr. postnummer.
 *  - Veje helt uden adresser (fx nye omfartsveje) findes kun i DAR og
 *    tilføjes listen med "(ingen adresser, kommune)".
 *  - Vejens forløb hentes ved klik fra DAR for HELE vejen. Adressevælgerens
 *    egen geometri dækker kun stykket i ét postnummer — en motorvej kendes
 *    fx kun i de postnumre hvor der ligger adresser langs den.
 ***************************************************/
const _vejSoegSeq = { vej1: 0, vej2: 0 };

// Et GraphQL-kald til Datafordeleren via vd-proxy
async function _dafQuery(register, query, variables) {
  const r = await fetch(`${VD_PROXY}/daf/query?register=${register}&version=v3`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables })
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || (j.errors && j.errors.length)) {
    throw new Error((j && j.errors && j.errors[0] && j.errors[0].message) || ("HTTP " + r.status));
  }
  return j.data;
}

// DAR's startsWith skelner mellem store og små bogstaver. Vi søger derfor
// på det skrevne, med stort begyndelsesbogstav og med stort på hvert ord.
function _vejVarianter(q) {
  const s = String(q || "").trim().replace(/\s+/g, " ");
  if (!s) return [];
  const stort = s.charAt(0).toLocaleUpperCase("da-DK") + s.slice(1);
  const titel = s.toLocaleLowerCase("da-DK")
    .replace(/(^|[\s\-.])(\p{L})/gu, (m, a, b) => a + b.toLocaleUpperCase("da-DK"));
  return [...new Set([s, stort, titel])];
}

async function _darVejSoeg(q) {
  const nu = new Date().toISOString();
  const svar = await Promise.all(_vejVarianter(q).map(s =>
    _dafQuery("DAR", `query($t: DafDateTime, $s: String!) {
      DAR_NavngivenVej(first: 15, virkningstid: $t, registreringstid: $t,
        where: { vejnavn: { startsWith: $s }, status: { in: ["2","3"] } }) {
        nodes { id_lokalId vejnavn administreresAfKommune }
      }
    }`, { t: nu, s }).catch(() => null)));
  const unikke = new Map();
  svar.forEach(d => (d?.DAR_NavngivenVej?.nodes || [])
    .forEach(n => unikke.set(n.id_lokalId, n)));
  return [...unikke.values()];
}

// Kommunenavne (kode -> navn) hentes én gang, kun til veje uden adresser
let _kommuneNavneP = null;
function _kommuneNavne() {
  if (!_kommuneNavneP) {
    _kommuneNavneP = _dafQuery("flexibleCurrent", `query($t: DafDateTime!) {
        DAGI_Kommuneinddeling(first: 200, virkningstid: $t) { nodes { kommunekode navn } }
      }`, { t: new Date().toISOString() })
      .then(d => Object.fromEntries((d?.DAGI_Kommuneinddeling?.nodes || [])
        .map(k => [k.kommunekode, k.navn])))
      .catch(() => { _kommuneNavneP = null; return {}; });
  }
  return _kommuneNavneP;
}

// WKT -> {type:"MultiLineString", coordinates} (Find X forventer MultiLineString)
function _tilMultiLinje(geo) {
  if (!geo) return null;
  if (geo.type === "MultiLineString") return { type: "MultiLineString", coordinates: geo.coordinates };
  if (geo.type === "LineString") return { type: "MultiLineString", coordinates: [geo.coordinates] };
  return null;
}

// Hele vejens forløb fra DAR (UTM32, samme som før)
async function _hentVejGeometri(item) {
  const nu = new Date().toISOString();
  const felter = "vejnavn vejnavnebeliggenhed_vejnavnelinje { wkt }";

  if (item.kilde === "dar") {
    const d = await _dafQuery("DAR", `query($t: DafDateTime, $id: String!) {
      DAR_NavngivenVej(first: 1, virkningstid: $t, registreringstid: $t,
        where: { id_lokalId: { eq: $id } }) { nodes { ${felter} } }
    }`, { t: nu, id: item.id });
    const wkt = d?.DAR_NavngivenVej?.nodes?.[0]?.vejnavnebeliggenhed_vejnavnelinje?.wkt;
    return wkt ? _tilMultiLinje(wellknown.parse(wkt)) : null;
  }

  // Vej fundet via en adresse (brugeren skrev postnummer/by): adressens
  // detaljer peger direkte på DAR-vejen, så hele forløbet hentes derfra
  if (item.kilde === "avadr") {
    const ad  = await avDetaljer(item.id, item.type);
    const vid = (ad?.husnummer || ad?.adresse?.husnummer)?.navngivenvej?.id_lokalid;
    if (!vid) return null;
    return _hentVejGeometri({ kilde: "dar", id: vid });
  }

  // Adressevælger: find DAR-vejen med samme navn, der ligger hvor
  // Adressevælgerens stykke ligger, og brug hele dens forløb
  const det = await avDetaljer(item.id, item.type);
  const v = det?.navngivenvejpostnummer || {};
  const avGeo = _tilMultiLinje(v.geometri);
  const p = avGeo?.coordinates?.[0]?.[Math.floor((avGeo.coordinates[0].length - 1) / 2)];
  if (p && v.vejnavn) {
    const b = 200;
    const kasse = `POLYGON((${p[0]-b} ${p[1]-b},${p[0]+b} ${p[1]-b},${p[0]+b} ${p[1]+b},${p[0]-b} ${p[1]+b},${p[0]-b} ${p[1]-b}))`;
    try {
      const d = await _dafQuery("DAR", `query($t: DafDateTime, $n: String!, $w: String!) {
        DAR_NavngivenVej(first: 5, virkningstid: $t, registreringstid: $t,
          where: { vejnavn: { eq: $n }, status: { in: ["2","3"] },
                   vejnavnebeliggenhed_vejnavnelinje: { intersects: { wkt: $w, crs: 25832 } } }) {
          nodes { ${felter} }
        }
      }`, { t: nu, n: v.vejnavn, w: kasse });
      const wkt = d?.DAR_NavngivenVej?.nodes?.[0]?.vejnavnebeliggenhed_vejnavnelinje?.wkt;
      const hel = wkt ? _tilMultiLinje(wellknown.parse(wkt)) : null;
      if (hel) return hel;
    } catch (e) {
      console.warn("Hele vejens forløb kunne ikke hentes fra DAR — bruger postnummer-stykket:", e);
    }
  }
  // Reserve: stykket i det valgte postnummer
  return avGeo;
}

function doSearchRoad(query, listElement, inputField, which) {
  const mit = ++_vejSoegSeq[which];
  // Skriver man postnummer efter vejnavnet ("Mellemvej 4792"), opfatter
  // Adressevælgeren tallet som husnummer og sender kun adresser. Derfor søges
  // der også på vejnavnet alene, og listen filtreres bagefter på det skrevne.
  const harTal  = /\d/.test(query);
  const navnDel = query.replace(/\s+\S*\d.*$/, "").trim();
  let   avNede  = false;
  const avFejl  = err => {
    if (err.avNede) avNede = true;
    else console.error("Vejsøgning (Adressevælger):", err);
    return [];
  };
  Promise.all([
    _avSoegPrimaer(query, 20).catch(avFejl),
    _darVejSoeg(query).catch(err => { console.error("Vejsøgning (DAR):", err); return []; }),
    (harTal && navnDel && navnDel !== query) ? _avSoegPrimaer(navnDel, 20).catch(avFejl) : Promise.resolve([])
  ]).then(async ([av, dar, avNavn]) => {
    if (mit !== _vejSoegSeq[which]) return;   // et nyere tastetryk har overhalet os
    if (inputField.value.trim() !== query) return; // feltet er tømt/ændret (fx ×)

    // Adressevælgerens titel er "Kirkevej 2630 Taastrup"
    const set = new Set();
    let items = [...av, ...avNavn].filter(f => f.type === "navngivenvejpostnummer").map(f => {
      const m = String(f.tekst).match(/^(.*?)\s+(\d{4})\s+(.+)$/);
      return {
        kilde: "av", id: f.id, type: f.type,
        vejnavn: m ? m[1] : f.tekst,
        noegle:  m ? `${m[1].toLowerCase()}|${m[2]}` : f.id,
        tekst:   m ? `${m[1]} (${m[2]} ${m[3]})` : f.tekst
      };
    }).filter(i => !set.has(i.noegle) && set.add(i.noegle));

    // Adressevælgeren sender højst ca. 40 veje. Vejene bag de adresser, den
    // også sender ("Mellemvej 2, Lerbæk, 4792 Askeby"), tilføjes, så vejen i
    // det skrevne postnummer kommer med, selv om den ikke var blandt de 40.
    av.filter(f => f.type === "adresse" || f.type === "husnummer").forEach(f => {
      const m = String(f.tekst).match(/^(.*?)\s+\d+[A-Za-zÆØÅæøå]?\s*,.*?(\d{4})\s+([^,]+)$/);
      if (!m) return;
      const noegle = `${m[1].toLowerCase()}|${m[2]}`;
      if (set.has(noegle)) return;
      set.add(noegle);
      items.push({ kilde: "avadr", id: f.id, type: f.type, vejnavn: m[1],
                   noegle, tekst: `${m[1]} (${m[2]} ${m[3]})` });
    });
    // Med tal i søgningen vises kun veje, hvor tallet passer (postnummeret)
    if (harTal) items = items.filter(i => _avMatcherTekst(query, i.tekst));
    else        items = items.filter(i => i.kilde !== "avadr" || _avMatcherTekst(query, i.tekst));

    // Adressevælgeren nede: alle veje kommer fra DAR med kommunenavn
    if (avNede) {
      try {
        const res = await avSoeg(navnDel && harTal ? query.replace(/\s+\d{1,3}\p{L}?(?=\s|,|$)/u, "") : query, 40);
        if (mit !== _vejSoegSeq[which] || inputField.value.trim() !== query) return;
        items = res.filter(f => f.type === "navngivenvejpostnummer" && f.reserve).map(f => {
          const m = f.tekst.match(/^(.*), (.+)$/);
          return { kilde: "dar", id: f.id.replace("dar:vej:", ""), vejnavn: m ? m[1] : f.tekst,
                   tekst: m ? `${m[1]} (${m[2]})` : f.tekst };
        });
        dar = [];
      } catch (e) { /* DAR-listen ovenfor bruges */ }
    }

    // Veje uden adresser: DAR-veje hvis navn ikke er i Adressevælgerens liste
    const avNavne = new Set(items.map(i => i.vejnavn.toLowerCase()));
    const kunDar  = dar.filter(n => n.vejnavn && !avNavne.has(n.vejnavn.toLowerCase()));
    if (kunDar.length) {
      const kom = await _kommuneNavne();
      if (mit !== _vejSoegSeq[which] || inputField.value.trim() !== query) return;
      kunDar.forEach(n => {
        const k = kom[n.administreresAfKommune];
        items.push({
          kilde: "dar", id: n.id_lokalId, vejnavn: n.vejnavn,
          tekst: avNede ? n.vejnavn + (k ? ` (${k} Kommune)` : "")
                        : `${n.vejnavn} (ingen adresser${k ? ", " + k : ""})`
        });
      });
    }

    listElement.innerHTML = "";
    if (which === "vej1") { vej1Items = []; vej1CurrentIndex = -1; }
    else                  { vej2Items = []; vej2CurrentIndex = -1; }

    items.forEach(item => {
      const li = document.createElement("li");
      li.textContent = item.tekst;
      li.addEventListener("click", function() {
        inputField.value = item.vejnavn;
        listElement.innerHTML = "";
        listElement.style.display = "none";
        // Forløbet hentes i baggrunden; Find X venter på det
        const valg = { vejnavn: item.vejnavn, kommunekode: "", vejkode: "", geometry: null };
        valg.geometryPromise = _hentVejGeometri(item)
          .then(g => { valg.geometry = g; return g; })
          .catch(err => { console.error("Vejens forløb kunne ikke hentes:", err); return null; });
        if (inputField.id === "vej1") selectedRoad1 = valg;
        else if (inputField.id === "vej2") selectedRoad2 = valg;
      });
      listElement.appendChild(li);
      if (which === "vej1") vej1Items.push(li);
      else                  vej2Items.push(li);
    });
    listElement.style.display = items.length > 0 ? "block" : "none";
  });
}

/***************************************************
 * doSearchStrandposter => klient-side søgning
 ***************************************************/
function doSearchStrandposter(query) {
  query = query.toLowerCase();
  return new Promise((resolve) => {
    function filterAndMap() {
      let results = allStrandposter.filter(feature => {
        let rednr = (feature.properties.StrandNr || "").toLowerCase();
        return rednr.indexOf(query) !== -1;
      }).map(feature => {
        let rednr = feature.properties.StrandNr;
        let tekst = `Redningsnummer: ${rednr}`;
        let coords = feature.geometry.coordinates;
        let lat, lon;
        if (coords[0] > 90 || coords[1] > 90) {
          let converted = convertToWGS84(coords[0], coords[1]);
          lat = converted[0];
          lon = converted[1];
        } else {
          lon = coords[0];
          lat = coords[1];
        }
        return {
          type: "strandpost",
          tekst: tekst,
          lat: lat,
          lon: lon,
          feature: feature
        };
      });
      resolve(results);
    }
    if (allStrandposter.length === 0) {
      fetchAllStrandposter().then(filterAndMap).catch(err => {
        console.error("Fejl ved hentning af strandposter:", err);
        resolve([]);
      });
    } else {
      filterAndMap();
    }
  });
}

/***************************************************
 * Hurtig søgning kun i strandposter (uden debounce)
 * Bruges når "Strandposter"-laget er tændt
 ***************************************************/
function handleStrandpostClick(obj, listElement, opts) {
  setCoordinateBox(obj.lat, obj.lon);
  placeMarkerAndZoom([obj.lat, obj.lon], obj.tekst, !!(opts && opts.udenZoom));

  listElement.innerHTML = "";
  listElement.style.display = "none";

  let marker = currentMarker;
  // Redningsnumre står ofte på stranden langt fra huse. DAWA gav altid den
  // nærmeste adresse; /daf/reverse søger derfor her op til 5 km ud (maks),
  // og afstanden vises, når adressen ikke ligger lige ved posten.
  let revUrl = `${VD_PROXY}/daf/reverse?x=${obj.lon}&y=${obj.lat}&maks=5000`;

  fetch(revUrl)
    .then(r => r.json())
    .then(revData => {
      const vejnavn     = revData?.adgangsadresse?.vejnavn     || revData?.vejnavn || "?";
      const husnr       = revData?.adgangsadresse?.husnr       || revData?.husnr   || "";
      const postnr      = revData?.adgangsadresse?.postnr      || revData?.postnr  || "?";
      const postnrnavn  = revData?.adgangsadresse?.postnrnavn  || revData?.postnrnavn || "";
      let adresseStr    = `${vejnavn} ${husnr}, ${postnr} ${postnrnavn}`;
      if (revData?.kilde === "adresse" && revData.afstand_m > 100) {
        const afst = revData.afstand_m >= 1000
          ? (revData.afstand_m / 1000).toFixed(1).replace(".", ",") + " km"
          : revData.afstand_m + " m";
        adresseStr = `Nærmeste adresse (ca. ${afst}):<br>${adresseStr}`;
      } else if (revData?.kilde === "vej") {
        adresseStr = `${vejnavn}${revData.kommunenavn ? ", " + revData.kommunenavn + " Kommune" : ""}<br>(ingen adresse inden for 5 km)`;
      } else if (revData?.kilde === "ingen") {
        adresseStr = "Ingen adresse inden for 5 km";
      } else if (revData?.error) {
        adresseStr = "Adresseopslag fejlede — prøv igen";
      }
      const _f          = _adrFelter(revData);
      const evaFormat   = _evaFormat(_f);
      const notesFormat = _notesFormat(_f);

      if (marker) {
        marker.bindPopup(`
          <strong>${obj.tekst}</strong><br>
          ${adresseStr}<br>
          <a href="#" title="Kopier til Eva.net" onclick="(function(el){ el.style.color='red'; copyToClipboard('${evaFormat}'); showCopyPopup('Kopieret'); setTimeout(function(){ el.style.color=''; },1000); })(this); return false;">Eva.Net</a>
          &nbsp;
          <a href="#" title="Kopier til Notes" onclick="(function(el){ el.style.color='red'; copyToClipboard('${notesFormat}'); showCopyPopup('Kopieret'); setTimeout(function(){ el.style.color=''; },1000); })(this); return false;">Notes</a>
        `).openPopup();

        marker.on("popupclose", function () {
          map.removeLayer(marker);
          currentMarker = null;
          document.getElementById("infoBox").style.display = "none";
          document.getElementById("statsvejInfoBox").style.display = "none";
          resetCoordinateBox();
          resultsList.innerHTML = "";
          resultsList.style.display = "none";
        });
      }
    })
    .catch(err => {
      console.error("Reverse geocoding for strandpost fejlede:", err);
      if (marker) {
        marker.bindPopup(`<strong>${obj.tekst}</strong><br>(Reverse geocoding fejlede)`).openPopup();
      }
    });
}

function quickStrandSearch(query) {
  // Skal kun bruges når Strandposter-laget er aktivt
  if (!map.hasLayer(redningsnrLayer)) return;

  doSearchStrandposter(query)
    .then(strandResults => {
      if (searchInput.value.trim() !== query) return;   // feltet er ændret/tømt
      resultsList.innerHTML = "";
      searchItems = [];
      searchCurrentIndex = -1;

      strandResults.forEach(obj => {
        const li = document.createElement("li");
        li.innerHTML = `🛟 ${obj.tekst}`;
        li.addEventListener("click", function() {
          handleStrandpostClick(obj, resultsList);
        });
        resultsList.appendChild(li);
        searchItems.push(li);
      });

      resultsList.style.display = strandResults.length > 0 ? "block" : "none";
    })
    .catch(err => {
      console.error("Fejl i quickStrandSearch:", err);
    });
}

/***************************************************
 * doSearch => kombinerer adresser, stednavne, specialsteder,
 * navngivne veje, strandposter og udenlandske ORS-adresser
 ***************************************************/
// Stednavne-søgningen — Danske Stednavne via Bifrost (vd-proxy /stednavne,
// nøglen BIFROST_KEY ligger i workeren). false = intet kald.
const STEDNAVNE_AKTIV = true;

function doSearch(query, listElement) {
  console.log("doSearch:", JSON.stringify(query), "| customPlaces:", customPlaces.length, customPlaces.map(p=>p.navn));
  // GSearch (api.dataforsyningen.dk/rest/gsearch) lukkede 26/11-2026 — nu Bifrost via vd-proxy
  let stedUrl = `${VD_PROXY}/stednavne?q=${encodeURIComponent(query)}&limit=20`;
  // DAWA's /navngivneveje lukkede 1/10-2026. Veje kommer nu med i
  // Adressevælgerens resultater (addrPromise), så der hentes ikke længere
  // en separat vejliste her.

  // Strandposter (kun når laget er tændt og data er klar)
  let strandPromiseBase = (map.hasLayer(redningsnrLayer) && strandposterReady)
    ? doSearchStrandposter(query)
    : Promise.resolve([]);
  
  // Evt. egne special-steder
  let lowerQuery = query.toLowerCase();
  let customResults = customPlaces
    .filter(function(p) {
      let navnMatch     = p.navn && p.navn.toLowerCase().includes(lowerQuery);
      let adresseMatch  = p.adresse && p.adresse.toLowerCase().includes(lowerQuery);
      let kortnavnMatch = p.kortnavn && p.kortnavn.toLowerCase().includes(lowerQuery);
      return navnMatch || adresseMatch || kortnavnMatch;
    })
    .map(function(p) {
      return {
        type: "custom",
        navn: p.navn || "",
        adresse: p.adresse || "",
        coords: p.coords,
        data: p
      };
    });

  // Statsveje (km-pæle fra Excel)
  let statsvejsResults = statsveje
    .filter(function(p) {
      let navnMatch  = p.navn && p.navn.toLowerCase().includes(lowerQuery);
      let adrMatch   = p.adresse && p.adresse.toLowerCase().includes(lowerQuery);
      let forkMatch  = p.adresseForkortelse && p.adresseForkortelse.toLowerCase().includes(lowerQuery);
      return navnMatch || adrMatch || forkMatch;
    })
    .map(function(p) {
      return {
        type: "statsvej",
        navn: p.navn || "",
        adresse: p.adresse || "",
        coords: p.coords,
        data: p
      };
    });

  // Vis custom places ØJEBLIKKELIGT (inden DAWA svarer)
  if (customResults.length > 0) {
    listElement.innerHTML = "";
    searchItems = [];
    customResults.forEach(function(obj) {
      let li = document.createElement("li");
      li.style.cssText = "display:flex;align-items:center;gap:6px;";
      let labelSpan = document.createElement("span");
      labelSpan.style.flex = "1";
      let extra = obj.adresse ? " – " + obj.adresse : "";
      labelSpan.innerHTML = `⭐ ${obj.navn}${extra}`;
      labelSpan.addEventListener("click", function() {
        searchInput.value = obj.navn;
        listElement.innerHTML = "";
        listElement.style.display = "none";
        searchItems = [];
        if (obj.coords) {
          let [lat, lon] = obj.coords;
          placeMarkerAndZoom([lat, lon], obj.navn);
        }
      });
      li.appendChild(labelSpan);
      listElement.appendChild(li);
      searchItems.push(li);
    });
    listElement.style.display = "block";
  }

  // Udlands-tilstand styres af checkboxen (Udland)
  const foreignToggleEl =
    foreignSearchToggle ||
    document.getElementById("enableForeignSearch") ||
    document.getElementById("foreignSearchToggle") ||
    document.getElementById("foreignSearch");
  const foreignOnly = !!(foreignToggleEl && foreignToggleEl.checked);

  // Promises til de forskellige datakilder
  let addrPromise;
  let stedPromise;
  let roadPromise;
  let strandPromise;
  let orsPromise;
  // Km-pæle (kun dansk søgning)
  let kmPromise = foreignOnly ? Promise.resolve([]) : soegKmPaele(query).catch(() => []);

  if (foreignOnly) {
    // Når "Udland" er slået til:
    //  - ingen Dataforsyningen-søgninger
    //  - kun ORS (udenlandske adresser)
    addrPromise   = Promise.resolve([]);
    stedPromise   = Promise.resolve({});
    roadPromise   = Promise.resolve([]);
    strandPromise = Promise.resolve([]);
    orsPromise    = geocodeORSForSearch(query);
  } else {
    // Normal tilstand: kun danske kilder, ingen ORS
    addrPromise = avSoeg(query, 50)
      .catch(err => { console.error("Adresser fejl:", err); return []; });

    // Stednavne fra Bifrost via vd-proxy. Fejler opslaget, vises bare ingen
    // stednavne — adresser og veje kommer stadig. STEDNAVNE_AKTIV = false slår fra.
    stedPromise = !STEDNAVNE_AKTIV ? Promise.resolve({}) : fetch(stedUrl)
      .then(r => r.json().then(j => {
        if (!r.ok) console.warn("Stednavne (Bifrost):", j?.error || r.status);
        return r.ok ? j : {};
      }))
      // Postnummerfladerne (postnumre.geojson) hentes samtidig, så hvert
      // stednavn kan vises med postnummer. Svaret (j) sendes uændret videre.
      // Venter højst 1,5 s på filen første gang; ellers vises kommunen i stedet.
      .then(j => _stedPostnrGeo ? j : Promise.race([
        hentPostnumreGeo().then(g => { _stedPostnrGeo = g; return j; }, () => j),
        new Promise(ok => setTimeout(() => ok(j), 1500))
      ]))
      .catch(err => { console.error("Stednavne fejl:", err); return {}; });

    roadPromise = Promise.resolve([]);

    strandPromise = strandPromiseBase;

    // ORS skal ikke kaldes, når Udland ikke er valgt
    orsPromise = Promise.resolve([]);
  }

  Promise.all([
    addrPromise,
    stedPromise,
    roadPromise,
    strandPromise,
    orsPromise,
    kmPromise
  ])
  .then(([addrData, stedData, roadData, strandData, orsData, kmData]) => {
    // Svaret kom efter at feltet blev tømt eller ændret: forældet, vis det ikke
    if (searchInput.value.trim() !== query) return;
    listElement.innerHTML = "";
    searchItems = [];
    searchCurrentIndex = -1;

    // Adresser (Adressevælgeren). avSoeg har allerede oversat til
    // {tekst, id, type}. avType gemmes, fordi husnumre og adresser skal
    // hentes fra hvert sit endpoint når brugeren vælger.
    let addrResults = (Array.isArray(addrData) ? addrData : []).map(item => ({
      type: "adresse",
      tekst: item.tekst,
      adresseId: item.id || null,
      avType: item.type || "adresse"
    }));
    // Adressevælgeren søger "fuzzy" for at tåle stavefejl, så "odderbækvej"
    // også giver fx "Årbækvej". Findes der resultater, som faktisk matcher det
    // skrevne, vises kun dem. Matcher intet (stavefejl), vises alle som før.
    {
      const praecise = addrResults.filter(r => _avMatcherTekst(query, r.tekst));
      if (praecise.length) addrResults = praecise;
    }

    // Stednavne — efterfiltrer: behold kun hvis søgeord faktisk er substring af navnet
    // (DAWA's API laver fuzzy-matching som returnerer irrelevante resultater)
    let stedResults = [];
    if (stedData) {
      let raw = [];
      if (Array.isArray(stedData.matches)) {
        // Bifrost: point i EPSG:25832 — placeMarkerAndZoom omregner selv
        raw = stedData.matches.map(m => {
          const c = m.components || {};
          const navn = m.result || c.stednavn || "";
          const type = String(c.type || "").trim();
          return {
            type: "stednavn",
            navn: type && !navn.toLowerCase().includes(type.toLowerCase()) ? `${navn} (${type})` : navn,
            bbox: null,
            geometry: m.point || null,
            // Postnummer (eller kommune) vises i listen, så ens navne kan skelnes
            undertekst: _stednavnUndertekst(m.point, c.kommuner)
          };
        }).filter(r => r.geometry && Array.isArray(r.geometry.coordinates));
      } else if (Array.isArray(stedData.results)) {
        raw = stedData.results.map(result => ({
          type: "stednavn",
          navn: result.visningstekst || result.navn,
          bbox: result.bbox || null,
          geometry: result.geometry
        }));
      } else if (Array.isArray(stedData)) {
        raw = stedData.map(result => ({
          type: "stednavn",
          navn: result.visningstekst || result.skrivemaade_officiel,
          bbox: result.bbox || null,
          geometry: result.geometri
        }));
      }
      const lq = query.toLowerCase();
      stedResults = raw.filter(r => r.navn && r.navn.toLowerCase().includes(lq));
    }

    // Navngivne veje — efterfiltrer på samme måde
    let roadResults = (Array.isArray(roadData) ? roadData : [])
      .map(item => ({
        type: "navngivenvej",
        navn: item.navn || item.adresseringsnavn || "",
        id: item.id,
        visualCenter: item.visueltcenter,
        bbox: item.bbox,
        postnumre: item.postnumre || []
      }))
      .filter(r => r.navn && r.navn.toLowerCase().includes(query.toLowerCase()));

    // Udenlandske adresser fra ORS
    let orsResults = (Array.isArray(orsData) ? orsData : []).map(o => o);

    // Samlet liste
    let combined;
    if (foreignOnly) {
      // Når "Udland" er slået til: KUN udenlandske adresser
      combined = [
        ...orsResults
      ];
    } else {
      // Normal tilstand: danske kilder + evt. egne steder + statsveje
      combined = [
        ...addrResults,
        ...stedResults,
        ...roadResults,
        ...(strandData || []),
        ...customResults,
        ...statsvejsResults,
        ...(kmData || []),
        ...orsResults
      ];
    }

    // Sortering — to niveauer:
    // 1. Type-prioritet: statsvej → stednavn/vej/custom → adresse/strandpost → ors
    // 2. Matchkvalitet inden for samme type (0=præcist, 1=starter med, 2=indeholder)
    function getTypePriority(item) {
      if (item.type === "statsvej")                                    return 0;
      if (item.type === "stednavn" || item.type === "navngivenvej" || item.type === "custom") return 1;
      if (item.type === "adresse" || item.type === "strandpost")       return 2;
      if (item.type === "ors_foreign")                                 return 3;
      return 4;
    }
    combined.sort((a, b) => {
      const typeDiff = getTypePriority(a) - getTypePriority(b);
      if (typeDiff !== 0) return typeDiff;
      return getSortPriority(a, query) - getSortPriority(b, query);
    });

    // Besked når Adressevælgeren er nede. Linjen kan ikke vælges og er ikke
    // med i searchItems, så piletaster og Enter virker som før.
    const avBesked = foreignOnly ? ""
      : _avTilstand === "reserve" ? "⚠️ Adressevælgeren er nede – bruger reservesøgning. Skriv vej, nr. og postnr. Etage/dør vises ikke."
      : _avTilstand === "nede"    ? "⚠️ Adressesøgning er midlertidigt nede. Klik evt. på kortet for at finde adressen."
      : "";
    if (avBesked) {
      const li = document.createElement("li");
      li.className = "av-besked";
      li.textContent = avBesked;
      li.style.cssText = "background:#fff4e0;color:#8a5a00;font-size:12px;line-height:1.3;cursor:default;";
      listElement.appendChild(li);
    }

    // Byg liste-elementer
    combined.forEach(obj => {
      let li = document.createElement("li");
      li.style.display = "flex";
      li.style.alignItems = "center";
      li.style.justifyContent = "space-between";
      li.style.gap = "6px";

      let labelSpan = document.createElement("span");
      labelSpan.style.flex = "1";

      if (obj.type === "strandpost") {
        labelSpan.innerHTML = `🛟 ${obj.tekst}`;
      } else if (obj.type === "adresse") {
        // Adressevælgeren leverer også veje uden husnummer
        const ikon = obj.avType === "navngivenvejpostnummer" ? "🛤️" : "🏠";
        labelSpan.innerHTML = `${ikon} ${obj.tekst}`;
      } else if (obj.type === "navngivenvej") {
        const pnrTekst = (obj.postnumre || []).map(p => p.nr + " " + p.navn).join(" · ");
        labelSpan.innerHTML = `🛤️ ${obj.navn}${pnrTekst ? ` <span style="color:#888;font-size:11px">(${pnrTekst})</span>` : ""}`;
      } else if (obj.type === "stednavn") {
        labelSpan.innerHTML = `📍 ${obj.navn}${obj.undertekst ? ` <span style="color:#888;font-size:11px">(${obj.undertekst})</span>` : ""}`;
      } else if (obj.type === "custom") {
        let extra = obj.adresse ? " – " + obj.adresse : "";
        labelSpan.innerHTML = `⭐ ${obj.navn}${extra}`;
      } else if (obj.type === "statsvej") {
        let subtitle = "";
        if (obj.data && obj.data.vejkategori) {
          subtitle += `<span style="color:#2980b9;font-weight:600;">Vejkat. ${obj.data.vejkategori}</span>`;
        }
        if (obj.adresse) subtitle += (subtitle ? " · " : "") + obj.adresse;
        if (obj.data && obj.data["bemærkninger"]) {
          subtitle += (subtitle ? " · " : "") + `<span style="color:#e67e22;font-weight:600;">${obj.data["bemærkninger"]}</span>`;
        }
        labelSpan.innerHTML = `🛣️ ${obj.navn}`
          + (subtitle ? `<br><span style="color:#888;font-size:11px;padding-left:20px;">${subtitle}</span>` : "");
      } else if (obj.type === "ors_foreign") {
        labelSpan.innerHTML = `🌍 ${obj.label}`;
      }
      li.appendChild(labelSpan);

      labelSpan.addEventListener("click", function() {
                if (obj.type === "adresse" && obj.adresseId && obj.avType === "navngivenvejpostnummer") {
          // Vej uden husnummer: Adressevælgeren har ingen adgangspunkt, men
          // vejens forløb i postnummeret. Markøren sættes midt på vejen, og
          // kortet zoomer, så hele vejstykket kan ses.
          avDetaljer(obj.adresseId, obj.avType)
            .then(det => {
              const v = det?.navngivenvejpostnummer || {};
              const g = v.geometri;
              const linjer = !g ? [] : g.type === "LineString" ? [g.coordinates] : (g.coordinates || []);
              const tilLatLng = p => {
                const [lon, lat] = proj4("EPSG:25832", "EPSG:4326", [Number(p[0]), Number(p[1])]);
                return [lat, lon];
              };
              const alle = linjer.flat().map(tilLatLng);
              const laengste = linjer.reduce((a, b) => (b.length > a.length ? b : a), []);
              const midt = laengste.length ? tilLatLng(laengste[Math.floor(laengste.length / 2)]) : null;
              if (!midt) {
                console.error("Intet vejforløb i Adressevælger-svar:", det);
                return;
              }
              const [lat, lon] = midt;
              setCoordinateBox(lat, lon);
              placeMarkerAndZoom([lat, lon], obj.tekst, true);
              if (alle.length > 1) map.fitBounds(L.latLngBounds(alle), { padding: [40, 40], maxZoom: 16 });
              else map.setView([lat, lon], 16);

              // Infoboksen: vejnavn og postnummer herfra. Kommune og
              // politikreds henter updateInfoBox selv (/daf/reverse) ud fra
              // punktet, fordi data ikke har feltet "kilde".
              updateInfoBox({
                vejnavn: v.vejnavn || "",
                husnr: "",
                postnr: v.postnr || "",
                postnrnavn: v.postdistrikt || "",
                adressebetegnelse: [v.vejnavn, [v.postnr, v.postdistrikt].filter(Boolean).join(" ")]
                  .filter(Boolean).join(", ")
              }, lat, lon);

              resultsList.innerHTML = "";
              resultsList.style.display = "none";
              vej1List.innerHTML = "";
              vej2List.innerHTML = "";
            })
            .catch(err => console.error("Fejl ved opslag af vej:", err));
        } else if (obj.type === "adresse" && obj.adresseId) {
          // Adressevælgeren leverer ikke koordinater i søgesvaret, så de
          // hentes her på det valgte resultat og omregnes fra UTM32.
          avDetaljer(obj.adresseId, obj.avType)
            .then(addressData => {
              const k = _avKoordinater(addressData);
              if (!k) {
                console.error("Ingen koordinater i Adressevælger-svar:", addressData);
                return;
              }
              const lon = k.lon;
              const lat = k.lat;

              // Markør og zoom sættes STRAKS
              setCoordinateBox(lat, lon);
              placeMarkerAndZoom([lat, lon], obj.tekst);

              // updateInfoBox bruger adresseData direkte — ingen ekstra fetch
              updateInfoBox(addressData, lat, lon);

              resultsList.innerHTML = "";
              resultsList.style.display = "none";
              vej1List.innerHTML = "";
              vej2List.innerHTML = "";
            })
            .catch(err => console.error("Fejl i /adresser/{id}:", err));
        } else if (obj.type === "stednavn" && obj.bbox && obj.bbox.coordinates && obj.bbox.coordinates[0] && obj.bbox.coordinates[0].length > 0) {
          let [x, y] = obj.bbox.coordinates[0][0];
          placeMarkerAndZoom([x, y], obj.navn);
          listElement.innerHTML = "";
          listElement.style.display = "none";
        } else if (obj.type === "stednavn" && obj.geometry && obj.geometry.coordinates) {
          let coordsArr = Array.isArray(obj.geometry.coordinates[0])
                          ? obj.geometry.coordinates[0]
                          : obj.geometry.coordinates;
          placeMarkerAndZoom(coordsArr, obj.navn);
          listElement.innerHTML = "";
          listElement.style.display = "none"; 
                } else if (obj.type === "strandpost") {
          handleStrandpostClick(obj, listElement);
        } else if (obj.type === "custom") {
          let [lat, lon] = obj.coords;
          setCoordinateBox(lat, lon);
          placeMarkerAndZoom([lat, lon], obj.navn);
          let revUrl = `${VD_PROXY}/daf/reverse?x=${lon}&y=${lat}`;
          fetch(revUrl)
            .then(r => r.json())
            .then(revData => {
              updateInfoBox(revData, lat, lon);
            })
            .catch(err => console.error("Reverse geocoding fejl for specialsted:", err));
          listElement.innerHTML = "";
          listElement.style.display = "none";
        } else if (obj.type === "statsvej") {
          let coordsStats = obj.coords;
          if (!coordsStats || coordsStats.length < 2) return;
          let lat = coordsStats[0];
          let lon = coordsStats[1];

          // Ryd evt. tidligere statsvej-linje
          clearStatsvejLine();

          // Vis Excel-data med det samme
          renderStatsvejFromStatsvejsObj(obj.data);

          // Strækning med begge koordinater: tegn linje og fit bounds
          if (obj.data && obj.data.tilLat && obj.data.tilLon) {
            var fraLL = L.latLng(lat, lon);
            var tilLL = L.latLng(obj.data.tilLat, obj.data.tilLon);
            currentStatsvejLine = L.polyline([fraLL, tilLL], {
              color: "#2980b9",
              weight: 4,
              opacity: 0.9
            }).addTo(map);
            map.fitBounds(L.latLngBounds(fraLL, tilLL), { padding: [60, 60] });
            createSelectionMarker(lat, lon);
            setCoordinateBox(lat, lon);
            document.getElementById("infoBox").style.display = "block";
          } else {
            setCoordinateBox(lat, lon);
            placeMarkerAndZoom([lat, lon], obj.navn);
          }

          let revUrl = `${VD_PROXY}/daf/reverse?x=${lon}&y=${lat}`;
          fetch(revUrl)
            .then(r => r.json())
            .then(revData => {
              updateInfoBox(revData, lat, lon);
              // Genvis egne data (updateInfoBox kan overskrive statsvejInfoBox)
              renderStatsvejFromStatsvejsObj(obj.data);
            })
            .catch(err => console.error("Reverse geocoding fejl for statsvej:", err));
          listElement.innerHTML = "";
          listElement.style.display = "none";
        } else if (obj.type === "navngivenvej") {
          let lat, lon;
          if (Array.isArray(obj.visualCenter) && obj.visualCenter.length === 2) {
            lon = obj.visualCenter[0];
            lat = obj.visualCenter[1];
          } else if (Array.isArray(obj.bbox) && obj.bbox.length === 4) {
            const [minLon, minLat, maxLon, maxLat] = obj.bbox;
            lon = (minLon + maxLon) / 2;
            lat = (minLat + maxLat) / 2;
          } else {
            return;
          }
          setCoordinateBox(lat, lon);
          placeMarkerAndZoom([lat, lon], obj.navn);
          let revUrl = `${VD_PROXY}/daf/reverse?x=${lon}&y=${lat}`;
          fetch(revUrl)
            .then(r => r.json())
            .then(revData => {
              updateInfoBox(revData, lat, lon);
            })
            .catch(err => console.error("Reverse geocoding fejl for navngiven vej:", err));
          listElement.innerHTML = "";
          listElement.style.display = "none";
        } else if (obj.type === "ors_foreign") {
          // Udenlandsk adresse fra ORS
          const lat = obj.lat;
          const lon = obj.lon;
          setCoordinateBox(lat, lon);
          placeMarkerAndZoom([lat, lon], obj.label);
          updateInfoBoxForeign(obj.feature, lat, lon);

          // Udfyld rute-felter
          const p = obj.feature.properties || {};
          const norm = {
            vejnavn: p.street || p.name || "",
            husnr: p.housenumber || "",
            postnr: p.postalcode || "",
            postnrnavn: p.locality || p.region || p.country || ""
          };
          fillRouteFieldsFromClick(norm, lat, lon);

          listElement.innerHTML = "";
          listElement.style.display = "none";
        }
      });

      listElement.appendChild(li);
      searchItems.push(li);
    });

    listElement.style.display = (combined.length > 0 || avBesked) ? "block" : "none";
  })
  .catch(err => console.error("Fejl i doSearch:", err));
}

/***************************************************
 * placeMarkerAndZoom – bruger createSelectionMarker
 ***************************************************/
function placeMarkerAndZoom(coords, displayText, udenZoom) {
  if (coords[0] > 90 || coords[1] > 90) {
    let converted = convertToWGS84(coords[0], coords[1]);
    coords = converted;
  }
  let lat = coords[0], lon = coords[1];

  // Brug fælles helper, så den respekterer "Behold markører"
  createSelectionMarker(lat, lon);

  // udenZoom: klik direkte på kortet (fx på en strandpost) — brugeren har
  // selv valgt udsnittet, så det skal ikke flyttes
  if (!udenZoom) map.setView([lat, lon], 16);
  document.getElementById("address").textContent = displayText;
  const streetviewLink = document.getElementById("streetviewLink");
  streetviewLink.href = `https://www.google.com/maps?q=&layer=c&cbll=${lat},${lon}`;
  document.getElementById("infoBox").style.display = "block";
}

// ── Statsvej-cache og abort-controller ───────────────────────────
/***************************************************
 * visStatsvejBox - vis statsvej-info-boksen
 * Kaldes fra updateInfoBox (DK) OG fra map click-handler (broer over vand)
 ***************************************************/
function visStatsvejBox(statsvejData, lat, lon) {
  const statsvejInfoEl = document.getElementById("statsvejInfo");
  if (!statsvejInfoEl) return;

  const admNr      = statsvejData?.ADM_NR       ?? statsvejData?.adm_nr       ?? null;
  const forgrening = statsvejData?.FORGRENING   ?? statsvejData?.forgrening   ?? null;
  const betegnelse = statsvejData?.BETEGNELSE   ?? statsvejData?.betegnelse   ?? null;
  const bestyrer   = statsvejData?.BESTYRER     ?? statsvejData?.bestyrer     ?? null;
  const vejtype    = statsvejData?.VEJTYPE      ?? statsvejData?.vejtype      ?? null;
  const vejstatus  = statsvejData?.VEJSTATUS    ?? statsvejData?.vejstatus    ?? statsvejData?.VEJ_STATUS ?? statsvejData?.status ?? null;
  const vejmynd    = statsvejData?.VEJMYNDIGHED ?? statsvejData?.vejmyndighed ?? statsvejData?.VEJMYND    ?? statsvejData?.vejmynd ?? null;

  const hasStatsvej  = admNr != null || forgrening != null
    || (betegnelse && String(betegnelse).trim() !== "")
    || (vejtype    && String(vejtype).trim()    !== "");
  const showStatsBox = hasStatsvej || vejstatus || vejmynd;

  if (showStatsBox) {
    let html = "";
    if (hasStatsvej) {
      html += `<strong>Administrativt nummer:</strong> ${admNr || "Ukendt"}<br>`;
      html += `<strong>Forgrening:</strong> ${forgrening || "Ukendt"}<br>`;
      html += `<strong>Vejnavn:</strong> ${betegnelse || "Ukendt"}<br>`;
      html += `<strong>Bestyrer:</strong> ${bestyrer || "Ukendt"}<br>`;
      html += `<strong>Vejtype:</strong> ${vejtype || "Ukendt"}`;
    }
    if (vejstatus) html += `<br><strong>Vejstatus:</strong> ${vejstatus}`;
    if (vejmynd)   html += `<br><strong>Vejmyndighed:</strong> ${vejmynd}`;
    statsvejInfoEl.innerHTML = html;

    if (hasStatsvej) {
      document.getElementById("statsvejInfoBox").style.display = "block";
      visEvaNetBoks(admNr, lat, lon, forgrening);
      getKmAtPoint(lat, lon, statsvejData).then(kmText => {
        if (kmText === "__VD_NEDE__") {
          statsvejInfoEl.innerHTML += `<br><span style="color:#e67e22;font-size:11px">⚠️ Km-pæle utilgængelige — VD's API er midlertidigt nede<br>Brug kortlaget 📍 <em>Km-markeringer (VD)</em> som alternativ</span>`;
        } else if (kmText) {
          statsvejInfoEl.innerHTML += `<br><strong>Km:</strong> ${kmText}`;
        }
      });
    }
  } else {
    statsvejInfoEl.innerHTML = "";
    document.getElementById("statsvejInfoBox").style.display = "none";
  }
  if (!hasStatsvej) rydEvaNetBoks();
}

// Manuelle vejstrækninger — bruges som fallback når CVF WMS returnerer tomt
// (fx nye broer hvor CVF-geometrien endnu ikke dækker fuldt ud)
// Koordinater i EPSG:25832 (UTM32N). Tilføj nye strækninger efter samme mønster.
const MANUELLE_VEJSTRÆKNINGER = [
  {
    navn: "Den nye Storstrømsbro",
    // Bounding box dækker hele broens længde + 200m margin
    // Geometri fra CVF: fra (683312, 6092451) til (684781, 6098167)
    bbox: { minX: 683112, maxX: 684981, minY: 6092251, maxY: 6098367 },
    data: {
      ADM_NR: 700, FORGRENING: 0,
      BETEGNELSE: "Den nye Storstrømsbro",
      BESTYRER: "Vejdirektoratet",
      VEJTYPE: "Øvrige veje",
      VEJSTATUS: "Offentlig",
      VEJMYNDIGHED: "Vejdirektoratet"
    }
  }
  // Tilføj flere strækninger her om nødvendigt
];

const _statsvejCache     = new Map();
let   _statsvejAbortCtrl = null;

/***************************************************
 * checkForStatsvej
 ***************************************************/
async function checkForStatsvej(lat, lon) {
  // Cache — samme ~100m-område returnerer øjeblikkeligt
  const cacheKey = `${lat.toFixed(4)},${lon.toFixed(4)}`;  // toFixed(4) = ~11m granularitet
  if (_statsvejCache.has(cacheKey)) return _statsvejCache.get(cacheKey);

  // 150ms debounce -- undgaar abort ved hurtigt dobbeltklik (fix C)
  if (_statsvejAbortCtrl) _statsvejAbortCtrl.abort();
  _statsvejAbortCtrl = new AbortController();
  const signal = _statsvejAbortCtrl.signal;

  try {
    await new Promise((res, rej) => {
      const t = setTimeout(res, 150);
      signal.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('Aborted','AbortError')); });
    });

    const [utmX, utmY] = proj4("EPSG:4326", "EPSG:25832", [lon, lat]);

    // Eskalerende buffer: start med lille buffer som VD (~20m) for høj pixel-præcision.
    // Hvis ingen features returneres, prøv større buffer (60m, 120m).
    // Lille buffer = WMS pixel-nærhed er præcis -> rigtig forgrening på motorveje.
    // Stor buffer = nødvendig for veje med stor CVF-offset (fx Storstrømsbroen).
    // Opslaget går gennem vd-proxy: geocloud.vd.dk holdt op med at tillade
    // opslag direkte fra browseren (CORS) 2/11-2026. Svarer proxyen ikke,
    // prøves den direkte adresse som reserve.
    const cvfBbox = buf => `${utmX - buf},${utmY - buf},${utmX + buf},${utmY + buf}`;
    const cvfDirekte = buf => 'https://geocloud.vd.dk/CVF/wms?' +
        'SERVICE=WMS&VERSION=1.1.1&REQUEST=GetFeatureInfo&' +
        'INFO_FORMAT=application/json&FEATURE_COUNT=200&' +
        'TRANSPARENT=true&LAYERS=CVF:veje&QUERY_LAYERS=CVF:veje&' +
        'SRS=EPSG:25832&WIDTH=101&HEIGHT=101&' +
        `BBOX=${cvfBbox(buf)}&X=50&Y=50`;
    const cvfHent = async buf => {
      try {
        const r = await fetch(`${VD_PROXY}/cvf?bbox=${cvfBbox(buf)}`, { signal });
        if (r.ok) return r;
      } catch (e) {
        if (e.name === "AbortError") throw e;
      }
      return fetch(cvfDirekte(buf), { signal });
    };

    // Bufferen bestemmer både udsnittets størrelse og pixelopløsningen, og dermed
    // hvor langt fra klikpunktet CVF accepterer et match. Ved buf=120 svarer én
    // pixel til ~2,4 m, hvilket giver en reel tolerance på under 15 m.
    //
    // CVF's linje følger ikke midten mellem to kørebaner. På Vestmotorvejen ved
    // Halsskov ligger den langs den nordlige bane, så et klik på den sydlige
    // ligger ~26 m fra geometrien og faldt helt igennem. Fjerde trin dækker det.
    //
    // Trinnene prøves i stigende orden og stopper ved første træf, så den
    // nærmeste vej vinder — den store buffer bruges kun når de små er tomme.
    let textData = '';
    for (const buf of [20, 60, 120, 250]) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const response = await cvfHent(buf);
      textData = await response.text();
      // Stop ved første buffer der giver features
      try {
        const probe = JSON.parse(textData);
        if (probe.features?.length > 0) break;
      } catch(e) {
        if (textData.startsWith('Results')) break; // gammelt tekstformat
      }
      textData = ''; // nulstil så næste buffer forsøges
    }

    if (!textData || !textData.trim()) return {};

    // Gammelt tekstformat (fallback)
    if (textData.startsWith("Results")) {
      return parseTextResponse(textData);
    }

    const jsonData = JSON.parse(textData);
    if (jsonData.features?.length > 0) {
      // CVF's WMS vælger selv den nærmeste feature via pixel-nærhed i GetFeatureInfo.
      // features[0] er derfor altid den mest relevante — ingen sortering nødvendig.
      const props = jsonData.features[0].properties || {};
      const result = {
        ...props,
        ADM_NR:       props.ADM_NR       ?? props.adm_nr       ?? null,
        FORGRENING:   props.FORGRENING   ?? props.forgrening   ?? null,
        BETEGNELSE:   props.BETEGNELSE   ?? props.betegnelse   ?? null,
        BESTYRER:     props.BESTYRER     ?? props.bestyrer     ?? null,
        VEJTYPE:      props.VEJTYPE      ?? props.vejtype      ?? null,
        BESKRIVELSE:  props.BESKRIVELSE  ?? props.beskrivelse  ?? null,
        VEJSTATUS:    props.VEJSTATUS    ?? props.vejstatus    ?? props.VEJ_STATUS ?? props.status ?? null,
        VEJMYNDIGHED: props.VEJMYNDIGHED ?? props.vejmyndighed ?? props.VEJMYND   ?? props.vejmynd ?? null,
      };
      if (!signal.aborted) {
        _statsvejCache.set(cacheKey, result);
        setTimeout(() => _statsvejCache.delete(cacheKey), 5 * 60 * 1000);
      }
      return result;
    }

    // WMS returnerede tomt — tjek manuelle vejstrækninger som fallback
    for (const vej of MANUELLE_VEJSTRÆKNINGER) {
      const b = vej.bbox;
      if (utmX >= b.minX && utmX <= b.maxX && utmY >= b.minY && utmY <= b.maxY) {
        if (!signal.aborted) {
          _statsvejCache.set(cacheKey, vej.data);
          setTimeout(() => _statsvejCache.delete(cacheKey), 5 * 60 * 1000);
        }
        return vej.data;
      }
    }
    return {};
  } catch (error) {
    if (error.name !== "AbortError") console.error("Fejl ved hentning af vejdata:", error);
    return {};
  }
}
function parseTextResponse(text) {
  let lines = text.split("\n");
  let data = {};
  lines.forEach(line => {
    let parts = line.split(" = ");
    if (parts.length === 2) {
      let key = parts[0].trim();
      let value = parts[1].trim();
      data[key] = value;
    }
  });
  return data;
}

/***************************************************
 * Netvaerks-diagnostik og timeout
 * Kald til Cloudflare-workers kan haenge i "Pending" paa
 * Falcks net. Uden timeout venter fetch i det uendelige,
 * og brugeren faar hverken data eller fejlbesked.
 * Log aflaeses i konsollen ved at skrive:  __netLog
 ***************************************************/
const VD_TIMEOUT_MS = 8000;

if (!window.__netLog) window.__netLog = [];

function _netLog(etiket, ms, resultat) {
  try {
    window.__netLog.push({
      tid: new Date().toLocaleTimeString("da-DK"),
      endpoint: etiket,
      ms: Math.round(ms),
      resultat: resultat
    });
    if (window.__netLog.length > 100) window.__netLog.shift();
  } catch (e) { /* diagnostik maa aldrig vaelte noget */ }
}

async function _fetchMedTimeout(url, opts, ms, etiket) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const t0    = performance.now();
  try {
    const resp = await fetch(url, Object.assign({}, opts || {}, { signal: ctrl.signal }));
    _netLog(etiket, performance.now() - t0, "HTTP " + resp.status);
    return resp;
  } catch (e) {
    const varighed = performance.now() - t0;
    if (e.name === "AbortError") {
      _netLog(etiket, varighed, "TIMEOUT efter " + ms + " ms");
      const fejl = new Error("Timeout mod " + etiket);
      fejl.erTimeout = true;
      throw fejl;
    }
    _netLog(etiket, varighed, "FEJL: " + e.message);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/***************************************************
 * getKmAtPoint – henter km via Cloudflare-worker
 * Genbruger allerede hentede statsvej-data, hvis de er sendt med
 ***************************************************/
async function getKmAtPoint(lat, lon, statsvejData = null) {
  try {
    const stats = statsvejData || await checkForStatsvej(lat, lon);
    if (!stats) return "";

    const roadNumber = stats?.ADM_NR   ?? stats?.adm_nr   ?? null;
    const roadPart   = stats?.FORGRENING ?? stats?.forgrening ?? 0;
    if (!roadNumber) return "";

    const [x, y] = proj4("EPSG:4326", "EPSG:25832", [lon, lat]);

    // roadPart=0 giver 404 fra VD's API — udelad parameteren når forgrening er 0
    const url = `${VD_PROXY}/reference` +
      `?geometry=POINT(${x}%20${y})` +
      `&roadNumber=${roadNumber}` +
      (roadPart ? `&roadPart=${roadPart}` : "");

    const resp = await _fetchMedTimeout(url, { cache: "no-store" },
      VD_TIMEOUT_MS, "vd-proxy/reference");
    if (!resp.ok) return "__VD_NEDE__";

    // VD svarer OK med en tom body for veje uden km-reference (fx
    // kommuneveje, som CVF:veje også indeholder). Det er ikke en fejl —
    // der er bare ingen km at vise. Tidligere fejlede resp.json() her og
    // gav en SyntaxError i konsollen ved hvert klik.
    const tekst = await resp.text();
    if (!tekst || !tekst.trim()) return "";
    let data;
    try {
      data = JSON.parse(tekst);
    } catch (e) {
      console.warn("getKmAtPoint: svar fra VD er ikke JSON:", tekst.slice(0, 120));
      return "";
    }

    // kmtText kan ligge på flere steder afhængig af vejtype/forgrening
    const kmtText =
      data?.from?.kmtText ??                            // toplevel (vej 13, forgrening 0)
      data?.properties?.from?.kmtText ??               // toplevel properties (vej 60, forgrening 6)
      data?.features?.[0]?.properties?.from?.kmtText ?? // inde i features-array
      data?.features?.[0]?.from?.kmtText ??
      null;
    if (kmtText) return String(kmtText);

    // Beregn fra km + m hvis kmtText mod forventning mangler
    const from = data?.from ?? data?.features?.[0]?.properties?.from ?? null;
    if (from?.km != null && from?.m != null) {
      return `${from.km}/${String(from.m).padStart(4, "0")}`;
    }
    return "";
  } catch (e) {
    // Timeout behandles som "VD nede", saa disponenten faar besked
    // i stedet for en tom infoboks
    if (e && e.erTimeout) {
      console.warn("getKmAtPoint: timeout mod VD-proxy efter", VD_TIMEOUT_MS, "ms");
      return "__VD_NEDE__";
    }
    console.error("getKmAtPoint fejl:", e);
    return "";
  }
}

/***************************************************
 * Statsvej / info-bokse close-knapper
 ***************************************************/
const statsvejInfoBox = document.getElementById("statsvejInfoBox");
const statsvejCloseBtn = document.getElementById("statsvejCloseBtn");
statsvejCloseBtn.addEventListener("click", function() {
  statsvejInfoBox.style.display = "none";
  document.getElementById("infoBox").style.display = "none";
  resetCoordinateBox();
  if (!keepMarkersEnabled && currentMarker) {
    map.removeLayer(currentMarker);
    currentMarker = null;
  }
});
const infoCloseBtn = document.getElementById("infoCloseBtn");
infoCloseBtn.addEventListener("click", function() {
  document.getElementById("infoBox").style.display = "none";
  document.getElementById("statsvejInfoBox").style.display = "none";
  if (!keepMarkersEnabled && currentMarker) {
    map.removeLayer(currentMarker);
    currentMarker = null;
  }
  resetCoordinateBox();
  resultsList.innerHTML = "";
  resultsList.style.display = "none";
  document.getElementById("kommuneOverlay").style.display = "none";
});

/***************************************************
 * "Find X"-knap => find intersection med Turf.js
 ***************************************************/
document.getElementById("findKrydsBtn").addEventListener("click", async function() {
  if (!selectedRoad1 || !selectedRoad2) {
    alert("Vælg venligst to veje først.");
    return;
  }
  // Vejenes forløb hentes når de vælges — vent hvis det ikke er kommet endnu
  await Promise.all([selectedRoad1.geometryPromise, selectedRoad2.geometryPromise]);
  if (!selectedRoad1.geometry || !selectedRoad2.geometry) {
    alert("Geometri ikke tilgængelig for en eller begge veje.");
    return;
  }
  let line1 = turf.multiLineString(selectedRoad1.geometry.coordinates);
  let line2 = turf.multiLineString(selectedRoad2.geometry.coordinates);
  let intersection = turf.lineIntersect(line1, line2);
  if (intersection.features.length === 0) {
    alert("De valgte veje krydser ikke hinanden.");
  } else {
    let latLngs = [];
    for (let i = 0; i < intersection.features.length; i++) {
      let feat = intersection.features[i];
      let coords = feat.geometry.coordinates;
      let [wgsLon, wgsLat] = proj4("EPSG:25832", "EPSG:4326", [coords[0], coords[1]]);
      latLngs.push([wgsLat, wgsLon]);
      let revUrl = `${VD_PROXY}/daf/reverse?x=${wgsLon}&y=${wgsLat}`;
      let marker = L.marker([wgsLat, wgsLon]).addTo(map);
      try {
        let resp = await fetch(revUrl);
        let revData = await resp.json();
        let addressStr = `${revData.vejnavn || "Ukendt"} ${revData.husnr || ""}, ${revData.postnr || "?"} ${revData.postnrnavn || ""}`;
        let _f = _adrFelter(revData);
        let evaFormat = _evaFormat(_f);
        let notesFormat = _notesFormat(_f);
        marker.bindPopup(`
          ${addressStr}<br>
          <a href="#" title="Kopier til Eva.net" onclick="(function(el){ el.style.color='red'; copyToClipboard('${evaFormat}'); showCopyPopup('Kopieret'); setTimeout(function(){ el.style.color=''; },1000); })(this); return false;">Eva.Net</a>
          &nbsp;
          <a href="#" title="Kopier til Notes" onclick="(function(el){ el.style.color='red'; copyToClipboard('${notesFormat}'); showCopyPopup('Kopieret'); setTimeout(function(){ el.style.color=''; },1000); })(this); return false;">Notes</a>
        `).openPopup();
      } catch (err) {
        console.error("Reverse geocoding fejl ved vejkryds:", err);
        marker.bindPopup(`(${wgsLat.toFixed(6)}, ${wgsLon.toFixed(6)})<br>Reverse geocoding fejlede.`).openPopup();
      }
      setCoordinateBox(wgsLat, wgsLon);
      marker.on("popupclose", function() {
        map.removeLayer(marker);
      });
    }
    if (latLngs.length === 1) {
      map.setView(latLngs[0], 16);
    } else {
      map.fitBounds(latLngs);
    }
  }
});

/***************************************************
 * Distance Options – cirkler
 ***************************************************/
var currentCircle = null;
var selectedRadius = null;
function toggleCircle(radius) {
  selectedRadius = radius;
  if (!currentMarker) {
    alert("Vælg venligst en adresse eller klik på kortet først.");
    return;
  }
  let latLng = currentMarker.getLatLng();
  if (currentCircle && currentCircle.getRadius() === radius) {
    map.removeLayer(currentCircle);
    currentCircle = null;
    selectedRadius = null;
    if (map.hasLayer(chargeMapLayer)) {
      map.removeLayer(chargeMapLayer);
    }
  } else {
    if (currentCircle) {
      map.removeLayer(currentCircle);
    }
    currentCircle = L.circle(latLng, {
      radius: radius,
      color: "blue",
      fillOpacity: 0.2
    }).addTo(map);
    if (map.hasLayer(chargeMapLayer)) {
      map.fire('overlayadd', { layer: chargeMapLayer });
    }
  }
}
document.getElementById("btn10").addEventListener("click", function() {
  selectedRadius = 10000;
  toggleCircle(10000);
});
document.getElementById("btn25").addEventListener("click", function() {
  selectedRadius = 25000;
  toggleCircle(25000);
});
document.getElementById("btn50").addEventListener("click", function() {
  selectedRadius = 50000;
  toggleCircle(50000);
});
document.getElementById("btn100").addEventListener("click", function() {
  selectedRadius = 100000;
  toggleCircle(100000);
});

/***************************************************
 * DOMContentLoaded
 ***************************************************/
document.addEventListener("DOMContentLoaded", function() {
  const s = document.getElementById("search");

  // Sæt tilfældig autocomplete-værdi på ALLE søgefelter ved hvert sideload.
  // Chrome kan ikke opbygge historik for et felt der hedder noget nyt hver gang.
  const rnd = () => "x-" + Math.random().toString(36).slice(2);
  ["search","routeFrom","routeTo","routeVia","vej1","vej2"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.setAttribute("autocomplete", rnd());
  });

  // Auto-fokus ved sideload
  s.focus();

  const planBtn = document.getElementById("planRouteBtn");
  if (planBtn) {
    planBtn.addEventListener("click", function() {
      planRouteORS();
    });
  }

  const clearRouteBtn = document.getElementById("clearRouteBtn");
  if (clearRouteBtn) {
    clearRouteBtn.addEventListener("click", function() {
      if (routeFromInput) routeFromInput.value = "";
      if (routeToInput)   routeToInput.value   = "";
      if (routeViaInput)  routeViaInput.value  = "";
      routeFromCoord = null;
      routeToCoord   = null;
      routeViaCoord  = null;

      if (routeFromList) {
        routeFromList.innerHTML = "";
        routeFromList.style.display = "none";
      }
      if (routeToList) {
        routeToList.innerHTML = "";
        routeToList.style.display = "none";
      }
      if (routeViaList) {
        routeViaList.innerHTML = "";
        routeViaList.style.display = "none";
      }

      const routeSummaryEl = document.getElementById("routeSummary");
      if (routeSummaryEl) {
        routeSummaryEl.textContent = "";
      }

      routeLayer.clearLayers();

      // Ryd kun markør, hvis vi IKKE er i "Behold markører"-tilstand
      if (!keepMarkersEnabled && currentMarker) {
        map.removeLayer(currentMarker);
        currentMarker = null;
      }
      resetCoordinateBox();
    });
  }

    // Udland-søgning går gennem vd-proxy og kræver ingen nøgle i browseren.
    // Deaktivér kun hvis proxy-adressen af en eller anden grund mangler.
  if (foreignSearchToggle && !ORS_PROXY) {
    foreignSearchToggle.checked = false;
    foreignSearchToggle.disabled = true;
    foreignSearchToggle.title = "Udland-søgning er ikke tilgængelig";

    // Sørg for at infoboksen ikke vises, hvis Udland ikke kan bruges
    if (foreignInfoBox) {
      foreignInfoBox.style.display = "none";
    }
  }

  // Auto-opdater rute når profil/præference ændres – men kun hvis der allerede er en rute
  const routeProfileSel    = document.getElementById("routeProfile");
  const routePreferenceSel = document.getElementById("routePreference");

  function autoRecalculateRoute() {
    if (!routeLayer) return;
    const hasRoute = routeLayer.getLayers().length > 0;
    if (hasRoute) {
      planRouteORS();
    }
  }

  if (routeProfileSel) {
    routeProfileSel.addEventListener("change", autoRecalculateRoute);
  }
  if (routePreferenceSel) {
    routePreferenceSel.addEventListener("change", autoRecalculateRoute);
  }

  // Leverandørmodul initialiseres her — DOMContentLoaded kører EFTER alle scripts er indlæst,
  // også leverandoer-modul.js som er placeret efter script.js i HTML
  if (typeof initLeverandoerModul === "function") {
    initLeverandoerModul();
  } else {
    console.error("initLeverandoerModul ikke fundet — tjek at leverandoer-modul.js er indlæst");
  }
});
