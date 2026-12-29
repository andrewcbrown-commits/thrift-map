// Personal Thrift & Sourcing Map (v1)
// Uses Maps JavaScript API, Places API (New), and Routes API with usage attribution.

const ATL_DEFAULT = { lat: 33.82, lng: -84.38 };
const MILES_TO_METERS = 1609.344;
const ATTR_IDS = ['gmp_git_agentskills_v1'];

const state = {
  config: null,
  backendMode: "local", // "local" | "sheet"
  localAvailable: false,
  syncUrl: "",
  syncPin: "",
  stops: [],
  dismissed: new Set(),
  candidates: [],
  activeTab: 'nearby',
  anchorMode: 'pan', // 'pan' | 'gps'
  gpsPos: null,
  anchorPos: { ...ATL_DEFAULT },
  radiusMiles: 5,
  statusFilter: 'all',
  typeFilter: 'all',
  hideSkip: true,
  searchQuery: '',
  selectedKey: null,
  selectedCandidateId: null,
  runQueue: [], // array of stop keys
  corridorMiles: 2,
  corridorMatches: [], // [{ stop, distMi, alongIdx }]
  activeRoute: null,
  triageQueue: [],
  triageIdx: 0,
  // In-memory session cache only (never saved to disk/localStorage per GMP ToS)
  livePlaceCache: new Map(),
  livePlaceErrorCache: new Set(),
  lastRouteErrorKey: null,
  lastScanErrorKey: null,
};

let map = null;
let libs = {};
let radiusCircle = null;
let gpsMarker = null;
let stopMarkers = new Map();
let candidateMarkers = new Map();
let routePolylines = [];

const $ = (id) => document.getElementById(id);

function stopKey(s) {
  return s.place_id || s.original_url || s.maps_url || s.name;
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 2600);
}

const LS_SYNC_URL = "thrift_map_sync_url";
const LS_SYNC_PIN = "thrift_map_sync_pin";

function getSavedSyncCreds() {
  const params = new URLSearchParams(window.location.search);
  const urlFromQuery = (params.get("sync") || "").trim();
  const savedUrl = urlFromQuery || (localStorage.getItem(LS_SYNC_URL) || "").trim();
  const savedPin = (localStorage.getItem(LS_SYNC_PIN) || "").trim();
  if (urlFromQuery) {
    localStorage.setItem(LS_SYNC_URL, urlFromQuery);
    // Clean query param out of address bar
    const cleanUrl = window.location.origin + window.location.pathname;
    window.history.replaceState({}, "", cleanUrl);
  }
  return { url: savedUrl, pin: savedPin };
}

async function sheetGet(url, pin) {
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(`${url}${sep}pin=${encodeURIComponent(pin)}`, { cache: "no-store" });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || "Sheet load failed");
  return data;
}

async function sheetPost(payload) {
  // text/plain avoids CORS preflight OPTIONS on Google Apps Script Web Apps
  const res = await fetch(state.syncUrl, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ ...payload, pin: state.syncPin }),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || "Sheet save failed");
  return data;
}

function updateSyncButton() {
  const btn = $("btn-sync");
  if (!btn) return;
  if (state.backendMode === "sheet") {
    btn.textContent = "Sheet ✓";
    btn.style.borderColor = "var(--primary)";
    btn.style.color = "var(--primary)";
  } else {
    btn.textContent = "Sheet Sync";
    btn.style.borderColor = "";
    btn.style.color = "";
  }
}

function openSyncModal(required = false) {
  const modal = $("sync-modal");
  $("sync-url").value = state.syncUrl || localStorage.getItem(LS_SYNC_URL) || "";
  $("sync-pin").value = state.syncPin || "";
  $("sync-error").textContent = "";
  $("btn-close-sync").classList.toggle("hidden", required && !state.localAvailable && !state.stops.length);
  $("btn-disconnect-sync").classList.toggle("hidden", !state.localAvailable || state.backendMode !== "sheet");
  $("sync-share-box").classList.toggle("hidden", !state.syncUrl);
  $("sync-mode-label").textContent =
    state.backendMode === "sheet"
      ? "Connected to your Google Sheet (syncs Mac & iPhone)"
      : state.localAvailable
        ? "Currently using local JSON. Enter your Apps Script URL + PIN to sync with Google Sheets."
        : "Hosted mode: enter your Apps Script URL + PIN once on this device.";
  modal.classList.remove("hidden");
}

function closeSyncModal() {
  $("sync-modal").classList.add("hidden");
}

function loadGoogleMapsBootstrap(apiKey) {
  return new Promise((resolve, reject) => {
    if (window.google?.maps?.importLibrary) {
      resolve();
      return;
    }
    ((g) => {
      let h, a, k;
      const p = 'The Google Maps JavaScript API';
      const c = 'google';
      const l = 'importLibrary';
      const q = '__ib__';
      const m = document;
      const b = window;
      b[c] = b[c] || {};
      const d = (b[c].maps = b[c].maps || {});
      const r = new Set();
      const e = new URLSearchParams();
      const u = () =>
        h ||
        (h = new Promise(async (f, n) => {
          a = m.createElement('script');
          e.set('libraries', [...r] + '');
          for (k in g) e.set(k.replace(/[A-Z]/g, (t) => '_' + t[0].toLowerCase()), g[k]);
          e.set('callback', c + '.maps.' + q);
          a.src = `https://maps.${c}apis.com/maps/api/js?` + e;
          d[q] = f;
          a.onerror = () => (h = n(Error(p + ' could not load.')));
          a.nonce = m.querySelector('script[nonce]')?.nonce || '';
          m.head.append(a);
        }));
      d[l]
        ? console.warn(p + ' only loads once. Ignoring:', g)
        : (d[l] = (f, ...n) => r.add(f) && u().then(() => d[l](f, ...n)));
    })({
      key: apiKey,
      v: 'weekly',
      language: 'en',
      region: 'US',
    });
    resolve();
  });
}

function haversineMiles(lat1, lng1, lat2, lng2) {
  const R = 3958.7613;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Approximate shortest distance (miles) from point P to polyline segment A->B using equirectangular projection
function pointToSegmentMiles(pLat, pLng, aLat, aLng, bLat, bLng) {
  const cosLat = Math.cos((pLat * Math.PI) / 180);
  const kx = 69.172 * cosLat;
  const ky = 69.0;
  const px = (pLng - aLng) * kx;
  const py = (pLat - aLat) * ky;
  const bx = (bLng - aLng) * kx;
  const by = (bLat - aLat) * ky;
  const lenSq = bx * bx + by * by;
  let t = 0;
  if (lenSq > 0) {
    t = Math.max(0, Math.min(1, (px * bx + py * by) / lenSq));
  }
  const dx = px - t * bx;
  const dy = py - t * by;
  return { distMi: Math.hypot(dx, dy), t };
}

function distanceToPolylineMiles(lat, lng, pathPts) {
  let bestDist = Infinity;
  let bestProgress = 0;
  for (let i = 0; i < pathPts.length - 1; i++) {
    const a = pathPts[i];
    const b = pathPts[i + 1];
    const { distMi, t } = pointToSegmentMiles(lat, lng, a.lat, a.lng, b.lat, b.lng);
    if (distMi < bestDist) {
      bestDist = distMi;
      bestProgress = i + t;
    }
  }
  return { distMi: bestDist, progress: bestProgress };
}

function inferStoreType(name, types = []) {
  const n = (name || '').toLowerCase();
  if (n.includes('goodwill')) return 'Goodwill';
  if (/church|episcopal|st\.|saint|vincent|salvation army|ministry|mission|christian|trinity|auxiliary|fodac|youth|charity|community|furkids|humane|habitat|restore|hope/.test(n)) {
    return 'Church/Community';
  }
  if (/antique|flea|peddler|picker|mall|collect|mill/.test(n)) return 'Antique';
  if (/consign|uptown cheapskate|plato|buffalo|rag-o-rama|secondhand|vintage|boutique/.test(n)) return 'Consignment';
  if (n.includes('thrift') || types.includes('discount_store')) return 'Independent';
  return 'Other';
}

function getPinStyle(stop) {
  if (stop.status === 'Skip') return { bg: '#9ca3af', text: '×' };
  if (String(stop.yield_tier) === '1') return { bg: '#15803d', text: '1' };
  if (stop.status === 'Unvisited') return { bg: '#2563eb', text: stop.is_favorite ? '★' : '' };
  if (stop.status === 'Visited') return { bg: '#0f766e', text: stop.yield_tier ? String(stop.yield_tier) : '✓' };
  return { bg: '#64748b', text: stop.is_favorite ? '★' : '?' };
}

function getStatusTagClass(status, tier) {
  if (String(tier) === '1') return 'tag-top';
  if (status === 'Unvisited') return 'tag-unvisited';
  if (status === 'Visited') return 'tag-visited';
  if (status === 'Skip') return 'tag-skip';
  return 'tag-review';
}

function getFilteredStops() {
  if (state.statusFilter === 'unlisted') return [];
  const q = state.searchQuery.trim().toLowerCase();
  const inCorridorMode = state.activeTab === 'corridor' && state.corridorMatches.length > 0;
  const corridorByKey = new Map(state.corridorMatches.map((m) => [stopKey(m.stop), m]));

  const results = [];
  for (const s of state.stops) {
    if (s.lat == null || s.lng == null) continue;
    if (state.hideSkip && s.status === 'Skip' && state.statusFilter !== 'Skip') continue;
    if (state.statusFilter === 'top' && String(s.yield_tier) !== '1') continue;
    else if (state.statusFilter === 'fav' && !s.is_favorite) continue;
    else if (['Needs Review', 'Unvisited', 'Visited', 'Skip'].includes(state.statusFilter) && s.status !== state.statusFilter) continue;

    if (state.typeFilter !== 'all' && s.store_type !== state.typeFilter) continue;

    if (q) {
      const hay = `${s.name} ${s.address || ''} ${s.landmark_note || ''} ${s.source_lists || ''} ${s.store_type || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const distMi = haversineMiles(state.anchorPos.lat, state.anchorPos.lng, s.lat, s.lng);
    const inRadius = state.radiusMiles === 0 || distMi <= state.radiusMiles;
    const cm = corridorByKey.get(stopKey(s));
    const highlighted = inCorridorMode ? Boolean(cm) : inRadius;

    results.push({ stop: s, distMi, highlighted, corridorMatch: cm || null });
  }

  results.sort((a, b) => a.distMi - b.distMi);
  return results;
}

function getFilteredCandidates() {
  if (['Visited', 'Top Tier 1', 'top', 'fav', 'Needs Review'].includes(state.statusFilter)) {
    return [];
  }
  const q = state.searchQuery.trim().toLowerCase();
  const list = [];
  for (const c of state.candidates) {
    if (state.dismissed.has(c.place_id)) continue;
    if (state.typeFilter !== 'all' && c.store_type !== state.typeFilter) continue;
    if (q) {
      const hay = `${c.name} ${c.address || ''} ${c.store_type || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    const distMi = haversineMiles(state.anchorPos.lat, state.anchorPos.lng, c.lat, c.lng);
    list.push({ cand: c, distMi });
  }
  list.sort((a, b) => a.distMi - b.distMi);
  return list;
}

function updateCounts() {
  const reviewCount = state.stops.filter((s) => s.status === 'Needs Review').length;
  $('triage-count').textContent = String(reviewCount);
  $('stop-counter').textContent = `${state.stops.length} saved`;
}

function renderCircleAndCrosshair() {
  const showRing = state.activeTab === 'nearby' && state.radiusMiles > 0;
  if (radiusCircle) {
    radiusCircle.setMap(showRing ? map : null);
    if (showRing) {
      radiusCircle.setCenter(state.anchorPos);
      radiusCircle.setRadius(state.radiusMiles * MILES_TO_METERS);
    }
  }
  const showCross = state.activeTab === 'nearby' && state.anchorMode === 'pan' && state.radiusMiles > 0;
  $('crosshair').classList.toggle('hidden', !showCross);
}

function renderMarkers(filtered) {
  const byKey = new Map(filtered.map((item) => [stopKey(item.stop), item]));

  for (const s of state.stops) {
    if (s.lat == null || s.lng == null) continue;
    const key = stopKey(s);
    const match = byKey.get(key);
    let marker = stopMarkers.get(key);

    if (!marker) {
      const el = document.createElement('div');
      el.className = 'pin-marker';
      marker = new libs.AdvancedMarkerElement({
        map,
        position: { lat: s.lat, lng: s.lng },
        title: s.name,
      });
      marker.append(el);
      marker._pinEl = el;
      marker.addListener('click', () => openStopDetail(key));
      stopMarkers.set(key, marker);
    }

    if (!match) {
      marker.map = null;
      continue;
    }

    marker.map = map;
    const style = getPinStyle(s);
    const el = marker._pinEl;
    el.style.background = style.bg;
    el.textContent = style.text;
    el.classList.toggle('dimmed', !match.highlighted);
    el.classList.toggle('selected', state.selectedKey === key);
    marker.zIndex = state.selectedKey === key ? 999 : match.highlighted ? 100 : 10;
  }
}

function renderCandidateMarkers() {
  for (const m of candidateMarkers.values()) m.map = null;
  candidateMarkers.clear();

  for (const { cand: c } of getFilteredCandidates()) {
    const el = document.createElement('div');
    el.className = 'pin-marker candidate';
    el.textContent = '+';
    if (state.selectedCandidateId === c.place_id) el.classList.add('selected');

    const marker = new libs.AdvancedMarkerElement({
      map,
      position: { lat: c.lat, lng: c.lng },
      title: c.name,
      zIndex: 200,
    });
    marker.append(el);
    marker.addListener('click', () => openCandidateDetail(c));
    candidateMarkers.set(c.place_id, marker);
  }
  $('btn-clear-candidates').classList.toggle('hidden', state.candidates.length === 0);
}

function renderNearbyList(filtered) {
  const listEl = $('stops-list');
  listEl.innerHTML = '';

  const visible = filtered.filter((item) => item.highlighted);
  const visibleCandidates = getFilteredCandidates();

  if (state.statusFilter === 'unlisted') {
    $('list-summary').textContent = `${visibleCandidates.length} unlisted scan spots`;
  } else {
    $('list-summary').textContent =
      state.radiusMiles > 0
        ? `${visible.length} saved within ${state.radiusMiles} mi` +
          (visibleCandidates.length ? ` · ${visibleCandidates.length} unlisted` : '')
        : `${visible.length} saved stops` +
          (visibleCandidates.length ? ` · ${visibleCandidates.length} unlisted` : '');
  }

  if (visibleCandidates.length) {
    for (const { cand: c, distMi } of visibleCandidates) {
      const row = document.createElement('div');
      row.className = 'stop-row candidate';
      row.innerHTML = `
        <div class="stop-row-main">
          <div class="stop-row-title">${escapeHtml(c.name)}</div>
          <div class="stop-row-meta">
            <span class="tag tag-candidate">Unlisted Scan</span>
            <span>${escapeHtml(c.store_type)}</span>
            ${c.rating ? `<span>★ ${c.rating}</span>` : ''}
          </div>
          <div class="stop-row-note">${escapeHtml(c.address || '')}</div>
        </div>
        <span class="dist-pill">${distMi.toFixed(1)} mi</span>
      `;
      row.addEventListener('click', () => {
        map.panTo({ lat: c.lat, lng: c.lng });
        openCandidateDetail(c);
      });
      listEl.appendChild(row);
    }
  }

  if (!visible.length && !visibleCandidates.length) {
    const empty = document.createElement('div');
    empty.className = 'hint-text';
    empty.style.padding = '16px 8px';
    empty.textContent = state.statusFilter === 'unlisted'
      ? 'No unlisted scan pins yet. Tap "Scan this area for unlisted thrifts" above to search here.'
      : 'No saved stops inside this ring. Pan the map, widen the radius, or tap "Scan this area for unlisted thrifts".';
    listEl.appendChild(empty);
    return;
  }

  for (const { stop, distMi } of visible) {
    const key = stopKey(stop);
    const inRun = state.runQueue.includes(key);
    const row = document.createElement('div');
    row.className = 'stop-row' + (state.selectedKey === key ? ' selected' : '');

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'stop-row-check';
    chk.checked = inRun;
    chk.title = 'Add to multi-stop Google Maps run';
    chk.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleRunQueue(key);
    });

    const main = document.createElement('div');
    main.className = 'stop-row-main';
    main.innerHTML = `
      <div class="stop-row-title">${stop.is_favorite ? '★ ' : ''}${escapeHtml(stop.name)}</div>
      <div class="stop-row-meta">
        <span class="tag ${getStatusTagClass(stop.status, stop.yield_tier)}">${
          stop.yield_tier ? `Tier ${stop.yield_tier} · ` : ''
        }${escapeHtml(stop.status)}</span>
        <span>${escapeHtml(stop.store_type || 'Other')}</span>
      </div>
      ${stop.landmark_note ? `<div class="stop-row-note">${escapeHtml(stop.landmark_note)}</div>` : ''}
    `;

    const dist = document.createElement('span');
    dist.className = 'dist-pill';
    dist.textContent = `${distMi.toFixed(1)} mi`;

    row.append(chk, main, dist);
    row.addEventListener('click', () => {
      map.panTo({ lat: stop.lat, lng: stop.lng });
      if (map.getZoom() < 12) map.setZoom(12);
      openStopDetail(key);
    });
    listEl.appendChild(row);
  }
}

function renderCorridorList() {
  const listEl = $('corridor-list');
  listEl.innerHTML = '';

  if (!state.activeRoute) {
    $('corridor-count').textContent = 'Run a route to see matching stops';
    return;
  }

  $('corridor-count').textContent = `${state.corridorMatches.length} saved stops within ${state.corridorMiles} mi of route (in drive order)`;

  if (!state.corridorMatches.length) {
    const empty = document.createElement('div');
    empty.className = 'hint-text';
    empty.style.padding = '16px 8px';
    empty.textContent = 'No saved stops within that corridor width. Try widening to 3 or 5 mi.';
    listEl.appendChild(empty);
    return;
  }

  for (const { stop, distMi } of state.corridorMatches) {
    const key = stopKey(stop);
    const inRun = state.runQueue.includes(key);
    const row = document.createElement('div');
    row.className = 'stop-row' + (state.selectedKey === key ? ' selected' : '');

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'stop-row-check';
    chk.checked = inRun;
    chk.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleRunQueue(key);
    });

    const main = document.createElement('div');
    main.className = 'stop-row-main';
    main.innerHTML = `
      <div class="stop-row-title">${stop.is_favorite ? '★ ' : ''}${escapeHtml(stop.name)}</div>
      <div class="stop-row-meta">
        <span class="tag ${getStatusTagClass(stop.status, stop.yield_tier)}">${
          stop.yield_tier ? `Tier ${stop.yield_tier} · ` : ''
        }${escapeHtml(stop.status)}</span>
        <span>${escapeHtml(stop.store_type || 'Other')}</span>
      </div>
      ${stop.landmark_note ? `<div class="stop-row-note">${escapeHtml(stop.landmark_note)}</div>` : ''}
    `;

    const dist = document.createElement('span');
    dist.className = 'dist-pill';
    dist.textContent = `+${distMi.toFixed(1)} mi off`;

    row.append(chk, main, dist);
    row.addEventListener('click', () => {
      map.panTo({ lat: stop.lat, lng: stop.lng });
      openStopDetail(key);
    });
    listEl.appendChild(row);
  }
}

function renderRunTray() {
  const tray = $('run-tray');
  if (!state.runQueue.length) {
    tray.classList.add('hidden');
    return;
  }
  tray.classList.remove('hidden');
  $('run-tray-title').textContent = `Run Queue (${state.runQueue.length} / 8)`;
  const chips = $('run-tray-chips');
  chips.innerHTML = '';
  for (const key of state.runQueue) {
    const s = state.stops.find((x) => stopKey(x) === key);
    if (!s) continue;
    const chip = document.createElement('span');
    chip.className = 'run-chip';
    chip.innerHTML = `${escapeHtml(s.name)} <button type="button" class="link-btn">×</button>`;
    chip.querySelector('button').addEventListener('click', () => toggleRunQueue(key));
    chips.appendChild(chip);
  }
}

function toggleRunQueue(key) {
  const idx = state.runQueue.indexOf(key);
  if (idx >= 0) {
    state.runQueue.splice(idx, 1);
  } else {
    if (state.runQueue.length >= 8) {
      showToast('Google Maps allows up to 8 queued stops cleanly.');
      return;
    }
    state.runQueue.push(key);
  }
  renderRunTray();
  refreshView();
}

function openMultiStopInGoogleMaps() {
  const queued = state.runQueue
    .map((k) => state.stops.find((s) => stopKey(s) === k))
    .filter(Boolean);
  if (!queued.length) return;

  const last = queued[queued.length - 1];
  const waypoints = queued.slice(0, -1);
  const params = new URLSearchParams({ api: '1', travelmode: 'driving' });

  const formatPoint = (s) => `${s.lat},${s.lng}`;
  params.set('destination', formatPoint(last));
  if (last.place_id) params.set('destination_place_id', last.place_id);

  if (waypoints.length) {
    params.set('waypoints', waypoints.map(formatPoint).join('|'));
    if (waypoints.every((w) => w.place_id)) {
      params.set('waypoint_place_ids', waypoints.map((w) => w.place_id).join('|'));
    }
  }
  window.open(`https://www.google.com/maps/dir/?${params.toString()}`, '_blank', 'noopener');
}

function refreshView() {
  updateCounts();
  renderCircleAndCrosshair();
  const filtered = getFilteredStops();
  renderMarkers(filtered);
  renderCandidateMarkers();
  renderNearbyList(filtered);
  renderCorridorList();
  renderRunTray();
}

// Fetch live Places details (photos, hours, rating) on demand using Places JS SDK.
// Never cached to disk/localStorage; halts on errors without auto-retry.
async function fetchLivePlaceDetails(placeId) {
  if (!placeId) return null;
  if (state.livePlaceCache.has(placeId)) return state.livePlaceCache.get(placeId);
  if (state.livePlaceErrorCache.has(placeId)) return { error: 'Details unavailable for this stop.' };

  try {
    const place = new libs.Place({ id: placeId, requestedLanguage: 'en' });
    await place.fetchFields({
      fields: [
        'displayName',
        'formattedAddress',
        'rating',
        'userRatingCount',
        'regularOpeningHours',
        'currentOpeningHours',
        'photos',
        'googleMapsURI',
      ],
    });
    const isOpen = await place.isOpen().catch(() => null);
    const data = { place, isOpen };
    state.livePlaceCache.set(placeId, data);
    return data;
  } catch (err) {
    console.error('Place.fetchFields failed (no auto-retry):', err);
    state.livePlaceErrorCache.add(placeId);
    return { error: 'Could not load live Google Places details (daily quota or unsupported pin).' };
  }
}

function buildPlacesUiKitCard(placeId, mapsUrl, orientation = "vertical") {
  const wrap = document.createElement("div");
  wrap.className = "uikit-wrap";

  if (!placeId) {
    wrap.innerHTML = `<div class="hours-box">Saved pin coordinates (no Google Place ID). <a href="${escapeAttr(mapsUrl || "#")}" target="_blank" rel="noopener noreferrer">Open in Google Maps</a></div>`;
    return wrap;
  }

  const el = document.createElement("gmp-place-details-compact");
  el.setAttribute("orientation", orientation);
  el.setAttribute("internal-usage-attribution-ids", "gmp_git_agentskills_v1");
  el.style.width = "100%";

  const req = document.createElement("gmp-place-details-place-request");
  req.setAttribute("place", placeId);

  const cfg = document.createElement("gmp-place-content-config");
  const media = document.createElement("gmp-place-media");
  media.setAttribute("lightbox-preferred", "");
  const rating = document.createElement("gmp-place-rating");
  const openNow = document.createElement("gmp-place-open-now-status");
  const attr = document.createElement("gmp-place-attribution");

  cfg.append(media, rating, openNow, attr);
  el.append(req, cfg);
  wrap.appendChild(el);

  if (mapsUrl) {
    const linkBar = document.createElement("div");
    linkBar.className = "uikit-links";
    linkBar.innerHTML = `<a href="${escapeAttr(mapsUrl)}" target="_blank" rel="noopener noreferrer">Open all photos &amp; reviews in Google Maps</a>`;
    wrap.appendChild(linkBar);
  }
  return wrap;
}

async function persistStopPatch(key, patch) {
  try {
    let data;
    if (state.backendMode === 'sheet') {
      data = await sheetPost({ action: 'update', key, patch });
    } else {
      const res = await fetch('/api/stops/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, patch }),
      });
      data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Save failed');
    }
    const idx = state.stops.findIndex((s) => stopKey(s) === key);
    if (idx >= 0 && data.stop) state.stops[idx] = data.stop;
    refreshView();
    return data.stop || state.stops[idx];
  } catch (err) {
    showToast(err.message || 'Save failed');
    return null;
  }
}

function googleMapsNavUrl(stop) {
  const params = new URLSearchParams({
    api: '1',
    destination: `${stop.lat},${stop.lng}`,
    travelmode: 'driving',
  });
  if (stop.place_id) params.set('destination_place_id', stop.place_id);
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

async function openStopDetail(key) {
  const stop = state.stops.find((s) => stopKey(s) === key);
  if (!stop) return;
  state.selectedKey = key;
  state.selectedCandidateId = null;

  $('sidebar').classList.remove('collapsed');
  $('detail-panel').classList.remove('hidden');
  $('btn-detail-gmaps').href = googleMapsNavUrl(stop);
  $('btn-detail-fav').textContent = stop.is_favorite ? '★ Fav' : '☆ Fav';
  $('btn-detail-fav').onclick = async () => {
    const updated = await persistStopPatch(key, { is_favorite: !stop.is_favorite });
    if (updated) openStopDetail(key);
  };

  const body = $('detail-body');
  body.innerHTML = '';

  const head = document.createElement('div');
  head.innerHTML = `
    <h2 class="detail-title">${escapeHtml(stop.name)}</h2>
    <div class="detail-sub">${escapeHtml(stop.address || `${stop.lat.toFixed(5)}, ${stop.lng.toFixed(5)}`)}</div>
    <div class="detail-sub" style="margin-top:4px;">Lists: ${escapeHtml(stop.source_lists || 'None')}${
      stop.last_visited ? ` · Last visited ${escapeHtml(stop.last_visited)} (${stop.visit_count || 1}x)` : ''
    }</div>
  `;
  body.appendChild(head);

  const liveSlot = buildPlacesUiKitCard(stop.place_id, stop.maps_url || googleMapsNavUrl(stop));
  body.appendChild(liveSlot);

  // Status buttons
  const statusGroup = document.createElement('div');
  statusGroup.className = 'edit-group';
  statusGroup.innerHTML = '<span class="label">Status</span>';
  const statusGrid = document.createElement('div');
  statusGrid.className = 'status-grid';
  for (const st of ['Unvisited', 'Visited', 'Needs Review', 'Skip']) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'choice-btn' + (stop.status === st ? ' active' : '');
    btn.textContent = st;
    btn.addEventListener('click', async () => {
      const patch = { status: st };
      if (st === 'Visited') {
        patch.last_visited = new Date().toISOString().slice(0, 10);
        patch.visit_count = (Number(stop.visit_count) || 0) + 1;
      }
      const updated = await persistStopPatch(key, patch);
      if (updated) {
        showToast(`Saved: ${st}`);
        openStopDetail(key);
      }
    });
    statusGrid.appendChild(btn);
  }
  statusGroup.appendChild(statusGrid);
  body.appendChild(statusGroup);

  // Yield Tier
  const tierGroup = document.createElement('div');
  tierGroup.className = 'edit-group';
  tierGroup.innerHTML = '<span class="label">Yield Tier</span>';
  const tierGrid = document.createElement('div');
  tierGrid.className = 'tier-grid';
  for (const [val, label] of [['1', '1 · Top'], ['2', '2 · Solid'], ['3', '3 · Meh']]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'choice-btn' + (String(stop.yield_tier) === val ? ' active' : '');
    btn.textContent = label;
    btn.addEventListener('click', async () => {
      const nextTier = String(stop.yield_tier) === val ? '' : val;
      const updated = await persistStopPatch(key, { yield_tier: nextTier });
      if (updated) {
        showToast(nextTier ? `Tier ${nextTier} saved` : 'Tier cleared');
        openStopDetail(key);
      }
    });
    tierGrid.appendChild(btn);
  }
  tierGroup.appendChild(tierGrid);
  body.appendChild(tierGroup);

  // Store type
  const typeGroup = document.createElement('div');
  typeGroup.className = 'edit-group';
  typeGroup.innerHTML = '<span class="label">Store Type</span>';
  const sel = document.createElement('select');
  sel.className = 'select';
  for (const t of ['Goodwill', 'Church/Community', 'Independent', 'Consignment', 'Antique', 'Other']) {
    const opt = document.createElement('option');
    opt.value = t;
    opt.textContent = t;
    if (stop.store_type === t) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.addEventListener('change', async () => {
    await persistStopPatch(key, { store_type: sel.value });
    showToast(`Type: ${sel.value}`);
  });
  typeGroup.appendChild(sel);
  body.appendChild(typeGroup);

  // Landmark Note
  const noteGroup = document.createElement('div');
  noteGroup.className = 'edit-group';
  noteGroup.innerHTML = '<span class="label">Landmark &amp; Sourcing Note</span>';
  const ta = document.createElement('textarea');
  ta.className = 'textarea';
  ta.placeholder = 'e.g. Next to Kroger, strong menswear racks in back, 50% off Sat...';
  ta.value = stop.landmark_note || '';
  const saveNoteBtn = document.createElement('button');
  saveNoteBtn.type = 'button';
  saveNoteBtn.className = 'btn btn-ghost btn-sm';
  saveNoteBtn.textContent = 'Save Note';
  saveNoteBtn.addEventListener('click', async () => {
    await persistStopPatch(key, { landmark_note: ta.value.trim() });
    showToast('Note saved');
  });
  noteGroup.append(ta, saveNoteBtn);
  body.appendChild(noteGroup);

  // Queue button
  const inRun = state.runQueue.includes(key);
  const queueBtn = document.createElement('button');
  queueBtn.type = 'button';
  queueBtn.className = 'btn btn-accent full-w';
  queueBtn.textContent = inRun ? 'Remove from Multi-Stop Run' : 'Add to Multi-Stop Run';
  queueBtn.addEventListener('click', () => {
    toggleRunQueue(key);
    openStopDetail(key);
  });
  body.appendChild(queueBtn);

  refreshView();

  // Places UI Kit loads live photo lightbox, rating, and open status automatically.
}

async function openCandidateDetail(c) {
  state.selectedKey = null;
  state.selectedCandidateId = c.place_id;
  $('sidebar').classList.remove('collapsed');
  $('detail-panel').classList.remove('hidden');
  $('btn-detail-fav').textContent = 'Unlisted';
  $('btn-detail-fav').onclick = null;
  $('btn-detail-gmaps').href = c.maps_url || googleMapsNavUrl(c);

  const body = $('detail-body');
  body.innerHTML = `
    <div>
      <span class="tag tag-candidate">Discovered Unlisted Candidate</span>
      <h2 class="detail-title" style="margin-top:6px;">${escapeHtml(c.name)}</h2>
      <div class="detail-sub">${escapeHtml(c.address || '')}</div>
    </div>
    <div id="cand-live"></div>
    <div class="row-gap">
      <button id="btn-save-cand" type="button" class="btn btn-primary full-w">Save to My Stops</button>
      <button id="btn-dismiss-cand" type="button" class="btn btn-ghost">Dismiss</button>
    </div>
  `;

  $('btn-save-cand').addEventListener('click', async () => {
    const payload = {
      place_id: c.place_id,
      name: c.name,
      address: c.address,
      lat: c.lat,
      lng: c.lng,
      store_type: c.store_type,
      maps_url: c.maps_url,
      status: 'Unvisited',
      source_lists: 'Discovered',
    };
    try {
      let data;
      if (state.backendMode === 'sheet') {
        data = await sheetPost({ action: 'add', stop: payload });
      } else {
        const res = await fetch('/api/stops/add', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'Add failed');
      }
      if (data.stop && !state.stops.some((s) => s.place_id === c.place_id)) {
        state.stops.push(data.stop);
      }
      state.candidates = state.candidates.filter((x) => x.place_id !== c.place_id);
      showToast(`Saved "${c.name}" to your list`);
      openStopDetail(c.place_id);
    } catch (err) {
      showToast(err.message || 'Could not save stop');
    }
  });

  $('btn-dismiss-cand').addEventListener('click', async () => {
    try {
      if (state.backendMode === 'sheet') {
        await sheetPost({ action: 'dismiss', place_id: c.place_id });
      } else {
        await fetch('/api/stops/dismiss', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ place_id: c.place_id }),
        });
      }
      state.dismissed.add(c.place_id);
      state.candidates = state.candidates.filter((x) => x.place_id !== c.place_id);
      closeDetail();
      showToast(`Dismissed "${c.name}"`);
    } catch (err) {
      showToast(err.message || 'Could not dismiss');
    }
  });

  refreshView();

  const slot = $('cand-live');
  if (slot) {
    slot.innerHTML = '';
    slot.appendChild(buildPlacesUiKitCard(c.place_id, c.maps_url || googleMapsNavUrl(c)));
  }
}

function closeDetail() {
  state.selectedKey = null;
  state.selectedCandidateId = null;
  $('detail-panel').classList.add('hidden');
  refreshView();
}

// On-demand unlisted thrift discovery inside current proximity ring
async function scanAreaForUnlistedThrifts() {
  const btn = $('btn-scan-area');
  const status = $('scan-status');
  const miles = state.radiusMiles > 0 ? state.radiusMiles : 10;
  const radiusM = Math.min(miles * MILES_TO_METERS, 50000);
  const scanKey = `${state.anchorPos.lat.toFixed(3)},${state.anchorPos.lng.toFixed(3)}:${miles}`;

  if (state.lastScanErrorKey === scanKey) {
    status.textContent = 'Previous scan at this exact area failed. Pan or change radius before trying again.';
    return;
  }

  btn.disabled = true;
  status.textContent = `Scanning within ${miles} mi for unlisted thrift and charity shops...`;

  try {
    const bias =
      state.radiusMiles > 0 && radiusCircle && radiusCircle.getBounds()
        ? radiusCircle.getBounds()
        : { center: { lat: state.anchorPos.lat, lng: state.anchorPos.lng }, radius: radiusM };
    const { places } = await libs.Place.searchByText({
      textQuery: 'thrift store charity shop',
      fields: ['displayName', 'formattedAddress', 'location', 'googleMapsURI', 'types', 'rating'],
      locationBias: bias,
      maxResultCount: 20,
      language: 'en-US',
      region: 'us',
      internalUsageAttributionIds: ATTR_IDS,
    });

    const savedIds = new Set(state.stops.map((s) => s.place_id).filter(Boolean));
    const found = [];
    for (const p of places || []) {
      if (!p.id || !p.location) continue;
      if (savedIds.has(p.id) || state.dismissed.has(p.id)) continue;
      const lat = p.location.lat();
      const lng = p.location.lng();
      const distMi = haversineMiles(state.anchorPos.lat, state.anchorPos.lng, lat, lng);
      if (distMi > miles) continue;
      found.push({
        place_id: p.id,
        name: p.displayName || 'Unnamed Thrift',
        address: p.formattedAddress || '',
        lat,
        lng,
        rating: p.rating || null,
        maps_url: p.googleMapsURI || '',
        store_type: inferStoreType(p.displayName, p.types || []),
      });
    }

    state.candidates = found;
    state.lastScanErrorKey = null;
    status.textContent = found.length
      ? `Found ${found.length} unlisted thrift/charity spots within ${miles} mi (dashed amber pins).`
      : `No new unlisted thrift spots found inside this ${miles} mi ring.`;
    refreshView();
  } catch (err) {
    console.error('Scan failed (no auto-retry):', err);
    state.lastScanErrorKey = scanKey;
    status.textContent = `Scan failed: ${err?.message || 'quota limit or API error'}. Not retrying automatically.`;
  } finally {
    btn.disabled = false;
  }
}

// Stops Along Route using modern Route.computeRoutes()
async function calculateCorridorRoute() {
  const dest = $('route-dest').value.trim();
  if (!dest) {
    showToast('Enter a destination first.');
    return;
  }
  const originMode = $('route-origin-mode').value;
  let origin;
  if (originMode === 'gps') {
    if (!state.gpsPos) {
      showToast('Enable GPS first or pick Map Center.');
      return;
    }
    origin = { lat: state.gpsPos.lat, lng: state.gpsPos.lng };
  } else if (originMode === 'custom') {
    const customOrigin = $('route-origin').value.trim();
    if (!customOrigin) {
      showToast('Enter a start address.');
      return;
    }
    origin = customOrigin;
  } else {
    const c = map.getCenter();
    origin = { lat: c.lat(), lng: c.lng() };
  }

  const avoidHighways = $('chk-avoid-highways').checked;
  const reqKey = JSON.stringify({ origin, dest, avoidHighways });
  if (state.lastRouteErrorKey === reqKey) {
    $('route-summary').textContent = 'Previous request for this route failed. Change origin, destination, or highway toggle to retry.';
    return;
  }

  const btn = $('btn-calc-route');
  btn.disabled = true;
  $('route-summary').textContent = 'Computing route...';

  try {
    clearRouteVisuals();
    const { routes } = await libs.Route.computeRoutes({
      origin,
      destination: dest,
      travelMode: 'DRIVING',
      routeModifiers: { avoidHighways },
      fields: ['path', 'viewport', 'durationMillis', 'distanceMeters'],
      internalUsageAttributionIds: ATTR_IDS,
    });

    if (!routes?.length) {
      $('route-summary').textContent = 'No route found for that destination.';
      return;
    }

    const route = routes[0];
    routePolylines = route.createPolylines();
    routePolylines.forEach((p) => {
      p.setOptions({ strokeColor: '#1f5f4a', strokeWeight: 5, strokeOpacity: 0.85 });
      p.setMap(map);
    });
    if (route.viewport) map.fitBounds(route.viewport, 48);

    // Extract path vertices from rendered polylines
    const pathPts = [];
    for (const poly of routePolylines) {
      const arr = poly.getPath().getArray();
      for (const pt of arr) {
        pathPts.push({ lat: pt.lat(), lng: pt.lng() });
      }
    }

    state.activeRoute = { route, pathPts, dest, avoidHighways };
    state.lastRouteErrorKey = null;

    const miles = ((route.distanceMeters || 0) / MILES_TO_METERS).toFixed(1);
    const mins = Math.round((route.durationMillis || 0) / 60000);
    $('route-summary').textContent = `${miles} mi · ~${mins} min (${avoidHighways ? 'surface roads' : 'highways allowed'})`;
    $('btn-clear-route').classList.remove('hidden');

    recomputeCorridorMatches();
  } catch (err) {
    console.error('Route.computeRoutes failed (no auto-retry):', err);
    state.lastRouteErrorKey = reqKey;
    $('route-summary').textContent = 'Route request failed (check destination or daily quota). Not retrying automatically.';
  } finally {
    btn.disabled = false;
  }
}

function recomputeCorridorMatches() {
  if (!state.activeRoute?.pathPts?.length) {
    state.corridorMatches = [];
    refreshView();
    return;
  }
  const matches = [];
  for (const s of state.stops) {
    if (s.lat == null || s.lng == null) continue;
    if (state.hideSkip && s.status === 'Skip') continue;
    const { distMi, progress } = distanceToPolylineMiles(s.lat, s.lng, state.activeRoute.pathPts);
    if (distMi <= state.corridorMiles) {
      matches.push({ stop: s, distMi, progress });
    }
  }
  matches.sort((a, b) => a.progress - b.progress);
  state.corridorMatches = matches;
  refreshView();
}

function clearRouteVisuals() {
  routePolylines.forEach((p) => p.setMap(null));
  routePolylines = [];
  state.activeRoute = null;
  state.corridorMatches = [];
  $('btn-clear-route').classList.add('hidden');
  $('route-summary').textContent = '';
}

// Quick Triage Modal
function openTriageModal() {
  const queue = state.stops
    .filter((s) => s.status === 'Needs Review' && s.lat != null && s.lng != null)
    .sort(
      (a, b) =>
        haversineMiles(state.anchorPos.lat, state.anchorPos.lng, a.lat, a.lng) -
        haversineMiles(state.anchorPos.lat, state.anchorPos.lng, b.lat, b.lng)
    );
  if (!queue.length) {
    showToast('All stops have been triaged.');
    return;
  }
  state.triageQueue = queue.map(stopKey);
  state.triageIdx = 0;
  $('triage-modal').classList.remove('hidden');
  renderTriageCard();
}

function closeTriageModal() {
  $('triage-modal').classList.add('hidden');
}

async function renderTriageCard() {
  const modalBody = $('triage-body');
  if (state.triageIdx >= state.triageQueue.length) {
    $('triage-progress').textContent = 'Done';
    modalBody.innerHTML = '<div class="hint-text">You cleared every Needs Review stop in this session.</div>';
    return;
  }
  const key = state.triageQueue[state.triageIdx];
  const stop = state.stops.find((s) => stopKey(s) === key);
  if (!stop) {
    state.triageIdx++;
    renderTriageCard();
    return;
  }

  $('triage-progress').textContent = `Stop ${state.triageIdx + 1} of ${state.triageQueue.length} remaining`;
  map.panTo({ lat: stop.lat, lng: stop.lng });

  modalBody.innerHTML = `
    <div>
      <h3 style="margin:0 0 4px;">${stop.is_favorite ? '★ ' : ''}${escapeHtml(stop.name)}</h3>
      <div class="detail-sub">${escapeHtml(stop.address || `${stop.lat.toFixed(5)}, ${stop.lng.toFixed(5)}`)}</div>
      <div class="detail-sub" style="margin-top:3px;">Type: ${escapeHtml(stop.store_type)} · Lists: ${escapeHtml(stop.source_lists)}</div>
    </div>
    <div id="triage-live"></div>
    <input id="triage-note" class="input" type="text" placeholder="Optional quick landmark note (e.g. strip mall next to Publix)..." value="${escapeAttr(stop.landmark_note || '')}" />
    <div class="triage-actions">
      <button class="btn btn-primary" data-act="unvisited" type="button">Unvisited (U)</button>
      <button class="btn btn-primary" style="background:#15803d" data-act="v1" type="button">Visited · Top 1 (1)</button>
      <button class="btn btn-primary" style="background:#0f766e" data-act="v2" type="button">Visited · Solid 2 (2)</button>
      <button class="btn btn-ghost" data-act="v3" type="button">Visited · Meh 3 (3)</button>
      <button class="btn btn-ghost" data-act="skip" type="button">Skip (S)</button>
      <button class="btn btn-ghost" data-act="next" type="button">Decide Later (→)</button>
    </div>
  `;

  modalBody.querySelectorAll('[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => handleTriageAction(key, btn.dataset.act));
  });

  const slot = $('triage-live');
  if (slot) {
    slot.innerHTML = '';
    slot.appendChild(buildPlacesUiKitCard(stop.place_id, stop.maps_url || googleMapsNavUrl(stop), "horizontal"));
  }
}

async function handleTriageAction(key, act) {
  const noteInput = $('triage-note');
  const note = noteInput ? noteInput.value.trim() : '';
  const today = new Date().toISOString().slice(0, 10);

  if (act !== 'next') {
    let patch = { landmark_note: note };
    if (act === 'unvisited') patch.status = 'Unvisited';
    else if (act === 'skip') patch.status = 'Skip';
    else if (act === 'v1') patch = { ...patch, status: 'Visited', yield_tier: '1', last_visited: today, visit_count: 1 };
    else if (act === 'v2') patch = { ...patch, status: 'Visited', yield_tier: '2', last_visited: today, visit_count: 1 };
    else if (act === 'v3') patch = { ...patch, status: 'Visited', yield_tier: '3', last_visited: today, visit_count: 1 };
    await persistStopPatch(key, patch);
  }
  state.triageIdx++;
  renderTriageCard();
}

function copyStopsForAI() {
  let items = [];
  let header = '';
  if (state.activeTab === 'corridor' && state.corridorMatches.length) {
    header = `Route corridor to ${state.activeRoute.dest} (${state.corridorMiles} mi band, ${state.activeRoute.avoidHighways ? 'surface roads' : 'highways allowed'}):`;
    items = state.corridorMatches.map(({ stop, distMi }) => ({ stop, distLabel: `+${distMi.toFixed(1)} mi off route` }));
  } else {
    const visible = getFilteredStops().filter((x) => x.highlighted);
    header = `Nearby thrift stops (${state.radiusMiles > 0 ? `within ${state.radiusMiles} mi` : 'all Atlanta'}, anchor ${state.anchorPos.lat.toFixed(4)},${state.anchorPos.lng.toFixed(4)}):`;
    items = visible.map(({ stop, distMi }) => ({ stop, distLabel: `${distMi.toFixed(1)} mi` }));
  }

  if (!items.length) {
    showToast('No stops in view to copy.');
    return;
  }

  const lines = [header, ''];
  for (const { stop, distLabel } of items.slice(0, 40)) {
    const bits = [
      `- **${stop.name}** (${distLabel})`,
      `[${stop.store_type || 'Other'} | ${stop.status}${stop.yield_tier ? ` | Tier ${stop.yield_tier}` : ''}${stop.is_favorite ? ' | Fav' : ''}]`,
      stop.address ? `— ${stop.address}` : '',
      stop.landmark_note ? `| Note: ${stop.landmark_note}` : '',
    ].filter(Boolean);
    lines.push(bits.join(' '));
  }
  lines.push('', 'Suggest the best sourcing run order for a 3-hour window, prioritizing Top Tier and Unvisited stops.');

  navigator.clipboard.writeText(lines.join('\n')).then(
    () => showToast(`Copied ${Math.min(items.length, 40)} stops for AI planning`),
    () => showToast('Clipboard copy blocked by browser')
  );
}

function requestGpsAnchor() {
  if (!navigator.geolocation) {
    showToast('Geolocation not supported in this browser.');
    return;
  }
  showToast('Requesting GPS location...');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      state.gpsPos = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      state.anchorMode = 'gps';
      state.anchorPos = { ...state.gpsPos };
      updateAnchorButtons();
      map.panTo(state.gpsPos);
      if (map.getZoom() < 11) map.setZoom(11);
      if (!gpsMarker) {
        const dot = document.createElement('div');
        dot.style.cssText = 'width:16px;height:16px;border-radius:50%;background:#2563eb;border:3px solid #fff;box-shadow:0 0 0 5px rgba(37,99,235,0.28);';
        gpsMarker = new libs.AdvancedMarkerElement({ map, position: state.gpsPos, title: 'My Location', zIndex: 900 });
        gpsMarker.append(dot);
      } else {
        gpsMarker.position = state.gpsPos;
        gpsMarker.map = map;
      }
      refreshView();
    },
    () => {
      showToast('Location permission denied; staying in Pan & Scan.');
      state.anchorMode = 'pan';
      updateAnchorButtons();
    },
    { enableHighAccuracy: true, timeout: 10000 }
  );
}

function updateAnchorButtons() {
  $('anchor-mode').querySelectorAll('.seg').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.anchorMode);
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/'/g, '&#39;');
}

function wireUI() {
  // Tabs
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${state.activeTab}`));
      refreshView();
    });
  });

  // Anchor mode
  $('anchor-mode').querySelectorAll('.seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.mode === 'gps') {
        requestGpsAnchor();
      } else {
        state.anchorMode = 'pan';
        const c = map.getCenter();
        state.anchorPos = { lat: c.lat(), lng: c.lng() };
        updateAnchorButtons();
        refreshView();
      }
    });
  });

  // Radius pills
  $('radius-pills').querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.radiusMiles = Number(btn.dataset.miles);
      $('radius-pills').querySelectorAll('.pill').forEach((b) => b.classList.toggle('active', b === btn));
      refreshView();
    });
  });

  // Status chips
  $('status-chips').querySelectorAll('.chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = btn.dataset.status;
      $('status-chips').querySelectorAll('.chip').forEach((b) => b.classList.toggle('active', b === btn));
      refreshView();
    });
  });

  $('type-select').addEventListener('change', (e) => {
    state.typeFilter = e.target.value;
    refreshView();
  });

  $('chk-hide-skip').addEventListener('change', (e) => {
    state.hideSkip = e.target.checked;
    refreshView();
    if (state.activeRoute) recomputeCorridorMatches();
  });

  $('search-input').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    refreshView();
  });

  $('btn-scan-area').addEventListener('click', scanAreaForUnlistedThrifts);
  $('btn-clear-candidates').addEventListener('click', () => {
    state.candidates = [];
    $('scan-status').textContent = '';
    refreshView();
  });

  // Route corridor UI
  $('route-origin-mode').addEventListener('change', (e) => {
    $('route-origin').classList.toggle('hidden', e.target.value !== 'custom');
    if (e.target.value === 'gps' && !state.gpsPos) requestGpsAnchor();
  });

  document.querySelectorAll('.mini-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('route-dest').value = btn.dataset.dest;
    });
  });

  $('corridor-miles').querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.corridorMiles = Number(btn.dataset.miles);
      $('corridor-miles').querySelectorAll('.pill').forEach((b) => b.classList.toggle('active', b === btn));
      recomputeCorridorMatches();
    });
  });

  $('btn-calc-route').addEventListener('click', calculateCorridorRoute);
  $('btn-clear-route').addEventListener('click', () => {
    clearRouteVisuals();
    refreshView();
  });

  // Detail & Run Tray
  $('btn-close-detail').addEventListener('click', closeDetail);
  $('btn-clear-run').addEventListener('click', () => {
    state.runQueue = [];
    refreshView();
  });
  $('btn-open-gmaps-run').addEventListener('click', openMultiStopInGoogleMaps);

  // Topbar actions
  $('btn-triage').addEventListener('click', openTriageModal);
  $('btn-close-triage').addEventListener('click', closeTriageModal);
  $('btn-copy-ai').addEventListener('click', copyStopsForAI);
  $('btn-sync').addEventListener('click', () => openSyncModal(false));
  $('btn-close-sync').addEventListener('click', closeSyncModal);
  $('btn-save-sync').addEventListener('click', async () => {
    const url = $('sync-url').value.trim();
    const pin = $('sync-pin').value.trim();
    if (!url || !pin) {
      $('sync-error').textContent = 'Enter both your Apps Script URL and PIN.';
      return;
    }
    $('btn-save-sync').disabled = true;
    $('sync-error').textContent = 'Connecting to Google Sheet...';
    try {
      const data = await sheetGet(url, pin);
      localStorage.setItem(LS_SYNC_URL, url);
      localStorage.setItem(LS_SYNC_PIN, pin);
      state.syncUrl = url;
      state.syncPin = pin;
      state.backendMode = 'sheet';
      state.stops = data.stops || [];
      state.dismissed = new Set(data.dismissed || []);
      const needsMapBoot = !map;
      if (data.apiKey) {
        state.config = { apiKey: data.apiKey, mapId: data.mapId || 'DEMO_MAP_ID' };
      }
      updateSyncButton();
      closeSyncModal();
      showToast(`Connected to Google Sheet (${state.stops.length} stops)`);
      if (needsMapBoot) {
        await bootGoogleMap();
      } else {
        window.location.reload();
      }
    } catch (err) {
      $('sync-error').textContent = err.message || 'Connection failed. Check URL and PIN.';
    } finally {
      $('btn-save-sync').disabled = false;
    }
  });
  $('btn-disconnect-sync').addEventListener('click', () => {
    localStorage.removeItem(LS_SYNC_PIN);
    window.location.reload();
  });
  $('btn-copy-setup-link').addEventListener('click', () => {
    const link = `${window.location.origin}${window.location.pathname}?sync=${encodeURIComponent(state.syncUrl)}`;
    navigator.clipboard.writeText(link).then(
      () => showToast('Copied iPhone link (open on iPhone and enter your PIN once)'),
      () => showToast('Could not copy link')
    );
  });

  // Mobile drawer toggle
  const toggleMobileDrawer = () => {
    const collapsed = $('sidebar').classList.toggle('collapsed');
    const lbl = $('drawer-handle-label');
    if (lbl) lbl.textContent = collapsed ? 'Tap to open stops & filters' : 'Tap to show more map';
  };
  $('btn-mobile-drawer')?.addEventListener('click', toggleMobileDrawer);
  $('btn-drawer-handle')?.addEventListener('click', toggleMobileDrawer);

  // Keyboard shortcuts for Quick Triage (only when not typing in an input)
  document.addEventListener('keydown', (e) => {
    if ($('triage-modal').classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      closeTriageModal();
      return;
    }
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    const key = state.triageQueue[state.triageIdx];
    if (!key) return;
    const k = e.key.toLowerCase();
    if (k === 'u') handleTriageAction(key, 'unvisited');
    else if (k === '1') handleTriageAction(key, 'v1');
    else if (k === '2') handleTriageAction(key, 'v2');
    else if (k === '3') handleTriageAction(key, 'v3');
    else if (k === 's') handleTriageAction(key, 'skip');
    else if (e.key === 'ArrowRight') handleTriageAction(key, 'next');
  });
}

let uiWired = false;

async function bootGoogleMap() {
  if (!state.config?.apiKey) {
    $('stop-counter').textContent = 'Missing Google Maps API key';
    return;
  }

  await loadGoogleMapsBootstrap(state.config.apiKey);

  const [mapsLib, markerLib, placesLib, routesLib, coreLib] = await Promise.all([
    google.maps.importLibrary('maps'),
    google.maps.importLibrary('marker'),
    google.maps.importLibrary('places'),
    google.maps.importLibrary('routes'),
    google.maps.importLibrary('core'),
  ]);
  libs = {
    Map: mapsLib.Map,
    Circle: mapsLib.Circle,
    AdvancedMarkerElement: markerLib.AdvancedMarkerElement,
    Place: placesLib.Place,
    Route: routesLib.Route,
    LatLngBounds: coreLib.LatLngBounds,
  };

  map = new libs.Map($('map'), {
    center: ATL_DEFAULT,
    zoom: 10,
    mapId: state.config.mapId || 'DEMO_MAP_ID',
    clickableIcons: false,
    mapTypeControl: false,
    streetViewControl: false,
    fullscreenControl: false,
    gestureHandling: 'greedy',
    internalUsageAttributionIds: ATTR_IDS,
  });

  radiusCircle = new libs.Circle({
    map,
    center: ATL_DEFAULT,
    radius: state.radiusMiles * MILES_TO_METERS,
    fillColor: '#1f5f4a',
    fillOpacity: 0.08,
    strokeColor: '#1f5f4a',
    strokeOpacity: 0.65,
    strokeWeight: 2,
    clickable: false,
  });

  map.addListener('idle', () => {
    if (state.anchorMode === 'pan') {
      const c = map.getCenter();
      if (c) {
        state.anchorPos = { lat: c.lat(), lng: c.lng() };
        refreshView();
      }
    }
  });

  refreshView();
}

async function init() {
  if (!uiWired) {
    wireUI();
    uiWired = true;
  }

  // Check whether local Python server endpoints exist
  let localCfg = null;
  try {
    const r = await fetch('/api/config', { cache: 'no-store' });
    if (r.ok) {
      const ct = r.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        localCfg = await r.json();
        state.localAvailable = true;
      }
    }
  } catch (_) {
    state.localAvailable = false;
  }

  const saved = getSavedSyncCreds();
  if (saved.url && saved.pin) {
    try {
      $('stop-counter').textContent = 'Syncing Sheet...';
      const data = await sheetGet(saved.url, saved.pin);
      state.backendMode = 'sheet';
      state.syncUrl = saved.url;
      state.syncPin = saved.pin;
      state.stops = data.stops || [];
      state.dismissed = new Set(data.dismissed || []);
      state.config = {
        apiKey: data.apiKey || localCfg?.apiKey || '',
        mapId: data.mapId || localCfg?.mapId || 'DEMO_MAP_ID',
      };
      updateSyncButton();
      await bootGoogleMap();
      return;
    } catch (err) {
      console.warn('Saved Sheet sync failed:', err);
    }
  }

  if (state.localAvailable && localCfg) {
    const stopsRes = await fetch('/api/stops', { cache: 'no-store' });
    const stopsData = await stopsRes.json();
    state.backendMode = 'local';
    state.config = localCfg;
    state.stops = stopsData.stops || [];
    state.dismissed = new Set(stopsData.dismissed || []);
    updateSyncButton();
    await bootGoogleMap();
    return;
  }

  // Hosted mode without saved credentials yet -> prompt for Apps Script URL + PIN
  $('stop-counter').textContent = 'Locked';
  openSyncModal(true);
}

init().catch((err) => {
  console.error('Init failed:', err);
  $('stop-counter').textContent = 'Failed to initialize map';
});
