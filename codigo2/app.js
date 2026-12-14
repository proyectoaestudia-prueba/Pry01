'use strict';

const SEARCH_RADIUS_METERS = 25000;
const MAX_STORES = 100;
const GEOCODING_URL = 'https://nominatim.openstreetmap.org/search';
const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';

const form = document.getElementById('search-form');
const locationInput = document.getElementById('location-input');
const locateButton = document.getElementById('locate-button');
const searchButton = document.getElementById('search-button');
const statusMessage = document.getElementById('status-message');
const storeList = document.getElementById('store-list');
const resultCount = document.getElementById('result-count');
const filterButtons = [...document.querySelectorAll('.filter-chip')];
const cityButtons = [...document.querySelectorAll('.city-chip')];

let map;
let markersLayer;
let stores = [];
let activeFilter = 'all';
let searchCenter = null;

function setStatus(message, isError = false) {
  statusMessage.textContent = message;
  statusMessage.classList.toggle('is-error', isError);
}

function getErrorMessage(error, fallback) {
  if (error instanceof TypeError) return fallback;
  return error instanceof Error ? error.message : fallback;
}

function initializeMap() {
  if (!window.L) {
    setStatus('No se pudo cargar el mapa. Revisa tu conexión e inténtalo de nuevo.', true);
    return;
  }

  map = L.map('map', { scrollWheelZoom: false }).setView([4.5709, -74.2973], 6);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  }).addTo(map);
  markersLayer = L.featureGroup().addTo(map);
}

function normalizeText(value) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function getStoreBrand(tags) {
  const text = normalizeText([tags.name, tags.brand, tags.operator].filter(Boolean).join(' '));
  if (/(^|[^a-z0-9])d\s*1([^a-z0-9]|$)/.test(text)) return 'd1';
  if (/(^|[^a-z0-9])ara([^a-z0-9]|$)/.test(text)) return 'ara';
  return null;
}

async function findLocation(query) {
  const params = new URLSearchParams({
    q: query,
    format: 'jsonv2',
    countrycodes: 'co',
    limit: '1'
  });
  const response = await fetch(`${GEOCODING_URL}?${params}`);
  if (!response.ok) throw new Error('No fue posible consultar esa ubicación.');

  const places = await response.json();
  if (!places.length) throw new Error('No encontramos ese lugar en Colombia. Prueba con otra ciudad o dirección.');

  const place = places[0];
  const areaId = getOverpassAreaId(place.osm_type, place.osm_id);

  return {
    lat: Number(places[0].lat),
    lon: Number(places[0].lon),
    name: place.display_name.split(',').slice(0, 2).join(','),
    areaId,
    scope: areaId ? 'city' : 'radius'
  };
}

function getOverpassAreaId(osmType, osmId) {
  const id = Number(osmId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  if (osmType === 'relation') return 3600000000 + id;
  if (osmType === 'way') return 2400000000 + id;
  return null;
}

function buildOverpassQuery(center) {
  const area = center.areaId ? `area(${center.areaId})->.searchArea;\n` : '';
  const searchArea = center.areaId
    ? '(area.searchArea)'
    : `(around:${SEARCH_RADIUS_METERS},${center.lat},${center.lon})`;
  return `[out:json][timeout:40];
${area}(
  nwr${searchArea}["name"~"D1|ARA",i];
  nwr${searchArea}["brand"~"D1|ARA",i];
  nwr${searchArea}["operator"~"D1|ARA",i];
);
out center tags;`;
}

async function findStores(center) {
  const response = await fetch(OVERPASS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: buildOverpassQuery(center)
  });
  if (!response.ok) {
    if ([429, 502, 503, 504].includes(response.status)) {
      throw new Error('La búsqueda de tiendas está temporalmente ocupada. Espera un momento y vuelve a intentar.');
    }
    throw new Error('El servicio de mapas no respondió. Inténtalo de nuevo en un momento.');
  }

  const data = await response.json();
  const uniqueStores = new Map();

  for (const element of data.elements || []) {
    const tags = element.tags || {};
    const brand = getStoreBrand(tags);
    const lat = element.lat ?? element.center?.lat;
    const lon = element.lon ?? element.center?.lon;
    if (!brand || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;

    const key = `${element.type}/${element.id}`;
    uniqueStores.set(key, {
      id: key,
      brand,
      name: tags.name || (brand === 'd1' ? 'Tienda D1' : 'Tienda Ara'),
      address: [tags['addr:street'], tags['addr:housenumber']].filter(Boolean).join(' '),
      lat,
      lon,
      distance: distanceInKm(center.lat, center.lon, lat, lon)
    });
  }

  return [...uniqueStores.values()]
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_STORES);
}

function distanceInKm(lat1, lon1, lat2, lon2) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const deltaLat = radians(lat2 - lat1);
  const deltaLon = radians(lon2 - lon1);
  const value = Math.sin(deltaLat / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(deltaLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function visibleStores() {
  return activeFilter === 'all' ? stores : stores.filter((store) => store.brand === activeFilter);
}

function makeMarker(store) {
  const color = store.brand === 'd1' ? '#257246' : '#e87532';
  const label = store.brand === 'd1' ? 'D1' : 'A';
  const icon = L.divIcon({
    className: '',
    html: `<div class="store-marker" style="background:${color}"><span>${label}</span></div>`,
    iconSize: [33, 40],
    iconAnchor: [16, 38],
    popupAnchor: [0, -36]
  });
  const marker = L.marker([store.lat, store.lon], { icon });
  const popup = document.createElement('div');
  const title = document.createElement('p');
  title.className = 'popup-title';
  title.textContent = store.name;
  const detail = document.createElement('p');
  detail.className = 'popup-detail';
  detail.textContent = `${store.brand === 'd1' ? 'D1' : 'Ara'} · ${formatDistance(store.distance)}`;
  popup.append(title, detail);
  marker.bindPopup(popup);
  return marker;
}

function formatDistance(distance) {
  if (distance < 1) return `${Math.round(distance * 1000)} m`;
  return `${distance.toFixed(1)} km`;
}

function renderStores() {
  if (!map || !markersLayer) return;

  const matches = visibleStores();
  markersLayer.clearLayers();
  storeList.replaceChildren();
  resultCount.textContent = String(matches.length);

  for (const store of matches) {
    const marker = makeMarker(store).addTo(markersLayer);
    const item = document.createElement('li');
    item.className = 'store-item';

    const top = document.createElement('div');
    top.className = 'store-item-top';
    const name = document.createElement('h3');
    name.className = 'store-name';
    name.textContent = store.name;
    const brand = document.createElement('span');
    brand.className = `store-brand${store.brand === 'ara' ? ' ara' : ''}`;
    brand.textContent = store.brand === 'd1' ? 'D1' : 'Ara';
    top.append(name, brand);

    const detail = document.createElement('p');
    detail.className = 'store-meta';
    detail.textContent = `${store.address ? `${store.address} · ` : ''}A ${formatDistance(store.distance)}`;

    const link = document.createElement('a');
    link.className = 'store-link';
    link.href = `https://www.google.com/maps/dir/?api=1&destination=${store.lat},${store.lon}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Cómo llegar →';

    item.append(top, detail, link);
    item.addEventListener('mouseenter', () => marker.openPopup());
    link.addEventListener('focus', () => marker.openPopup());
    storeList.append(item);
  }

  if (matches.length) {
    map.fitBounds(markersLayer.getBounds().pad(0.18), { maxZoom: 15 });
    const locationDescription = searchCenter.scope === 'city'
      ? 'la ciudad'
      : 'un radio de 25 km';
    const capDescription = stores.length === MAX_STORES
      ? ` Se muestran hasta ${MAX_STORES} resultados.`
      : '';
    setStatus(`${matches.length} ${matches.length === 1 ? 'tienda encontrada' : 'tiendas encontradas'} en ${locationDescription}.${capDescription}`);
  } else if (stores.length) {
    map.setView([searchCenter.lat, searchCenter.lon], 13);
    setStatus(`No hay tiendas ${activeFilter === 'd1' ? 'D1' : 'Ara'} en los resultados cercanos. Prueba otro filtro o ubicación.`);
  } else {
    map.setView([searchCenter.lat, searchCenter.lon], 13);
    setStatus(searchCenter.scope === 'city'
      ? 'No encontramos tiendas D1 o Ara en el área de esta ciudad. Prueba con otra ubicación.'
      : 'No encontramos tiendas D1 o Ara en 25 km. Prueba con otra ubicación.');
  }
}

async function searchNearby(center, locationName) {
  if (!markersLayer) {
    setStatus('El mapa no está disponible. Revisa tu conexión e inténtalo de nuevo.', true);
    return;
  }

  searchCenter = center;
  locationInput.value = locationName;
  searchButton.disabled = true;
  storeList.replaceChildren();
  resultCount.textContent = '…';
  setStatus('Buscando tiendas cercanas…');

  try {
    stores = await findStores(center);
    renderStores();
  } catch (error) {
    stores = [];
    markersLayer.clearLayers();
    resultCount.textContent = '0';
    setStatus(getErrorMessage(error, 'No se pudo conectar con el servicio de mapas. Inténtalo de nuevo.'), true);
  } finally {
    searchButton.disabled = false;
  }
}

async function searchLocation(query) {
  if (!query) {
    setStatus('Escribe una ciudad o dirección para iniciar la búsqueda.', true);
    locationInput.focus();
    return;
  }

  searchButton.disabled = true;
  cityButtons.forEach((button) => {
    button.disabled = true;
  });
  setStatus('Buscando ubicación…');
  try {
    const location = await findLocation(query);
    await searchNearby(location, location.name);
  } catch (error) {
    setStatus(getErrorMessage(error, 'No se pudo conectar para buscar esa ubicación. Inténtalo de nuevo.'), true);
  } finally {
    searchButton.disabled = false;
    cityButtons.forEach((button) => {
      button.disabled = false;
    });
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  void searchLocation(locationInput.value.trim());
});

for (const button of cityButtons) {
  button.addEventListener('click', () => {
    const city = button.dataset.city;
    locationInput.value = city;
    void searchLocation(city);
  });
}

locateButton.addEventListener('click', () => {
  if (!navigator.geolocation) {
    setStatus('Este navegador no permite acceder a tu ubicación. Escribe una ciudad para buscar.', true);
    return;
  }

  locateButton.disabled = true;
  setStatus('Obteniendo tu ubicación…');
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => {
      locateButton.disabled = false;
      searchNearby({
        lat: coords.latitude,
        lon: coords.longitude,
        name: 'Mi ubicación'
      }, 'Mi ubicación');
    },
    () => {
      locateButton.disabled = false;
      setStatus('No pudimos acceder a tu ubicación. Revisa los permisos o escribe una ciudad.', true);
    },
    { enableHighAccuracy: false, timeout: 10000 }
  );
});

for (const button of filterButtons) {
  button.addEventListener('click', () => {
    activeFilter = button.dataset.filter;
    for (const filterButton of filterButtons) {
      const isActive = filterButton === button;
      filterButton.classList.toggle('is-active', isActive);
      filterButton.setAttribute('aria-pressed', String(isActive));
    }
    if (searchCenter) renderStores();
  });
}

initializeMap();
