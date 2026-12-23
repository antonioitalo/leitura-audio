import { escapeHTML as e } from './utils.js';

export function clampZoom(zoom) {
  const z = Math.round(Number(zoom) || 6);
  return Math.max(2, Math.min(12, z));
}

export function latLonToTile(lat, lon, zoom = 6) {
  const z = clampZoom(zoom);
  const clampedLat = Math.max(-85.0511, Math.min(85.0511, Number(lat) || 0));
  const clampedLon = Number(lon) || 0;
  const n = 2 ** z;
  const x = ((clampedLon + 180) / 360) * n;
  const latRad = (clampedLat * Math.PI) / 180;
  const y = ((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * n;
  return { x, y, n, zoom: z };
}

export function formatCoords(lat, lon) {
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return '';
  const latDir = la >= 0 ? 'N' : 'S';
  const lonDir = lo >= 0 ? 'L' : 'O';
  const fmt = v => Math.abs(v).toFixed(2).replace('.', ',');
  return `${fmt(la)}° ${latDir} · ${fmt(lo)}° ${lonDir}`;
}

export function buildTileUrl(tx, ty, zoom, { mode = 'labeled', theme = 'dark', layer = 'base' } = {}) {
  const z = clampZoom(zoom);
  const n = 2 ** z;
  const wx = ((tx % n) + n) % n;
  const wy = Math.max(0, Math.min(n - 1, ty));
  // Esri ArcGIS raster tiles strictly use z/y/x ordering (no API key, CORS enabled)
  if (mode === 'unlabeled') {
    return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Physical_Map/MapServer/tile/${z}/${wy}/${wx}`;
  }
  const isDark = theme === 'dark' || theme === 'amoled';
  if (isDark) {
    const svc = layer === 'ref' ? 'Canvas/World_Dark_Gray_Reference' : 'Canvas/World_Dark_Gray_Base';
    return `https://server.arcgisonline.com/ArcGIS/rest/services/${svc}/MapServer/tile/${z}/${wy}/${wx}`;
  }
  return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/${z}/${wy}/${wx}`;
}

export function renderLiveMapHTML({
  lat,
  lon,
  zoom = 6,
  mode = 'labeled',
  theme = 'dark',
  label = '',
  region = '',
  interactive = false,
  revealed = false,
} = {}) {
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return '';

  const z = clampZoom(zoom);
  const { x, y, n } = latLonToTile(la, lo, z);
  const tx0 = Math.floor(x);
  const ty0 = Math.floor(y);
  const fx = x - tx0;
  const fy = y - ty0;
  const px = 1 + fx;
  const py = 1 + fy;
  const shiftX = -((px / 3) * 100);
  const shiftY = -((py / 3) * 100);
  const useDarkRef = mode === 'labeled' && (theme === 'dark' || theme === 'amoled');

  const tiles = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const tx = ((tx0 + dx) % n + n) % n;
      const ty = ty0 + dy;
      if (ty < 0 || ty >= n) {
        tiles.push('<span class="live-map-cell"><span class="live-map-tile is-empty" aria-hidden="true"></span></span>');
        continue;
      }
      const baseSrc = buildTileUrl(tx, ty, z, { mode, theme, layer: 'base' });
      const refImg = useDarkRef
        ? `<img class="live-map-tile is-ref" src="${e(buildTileUrl(tx, ty, z, { mode, theme, layer: 'ref' }))}" loading="eager" decoding="async" referrerpolicy="no-referrer" alt="">`
        : '';
      tiles.push(`<span class="live-map-cell"><img class="live-map-tile" src="${e(baseSrc)}" loading="eager" decoding="async" referrerpolicy="no-referrer" alt="">${refImg}</span>`);
    }
  }

  const credit = 'Esri';
  const showLabel = Boolean(revealed && label);
  const coordsText = formatCoords(la, lo);
  const badgeText = region || coordsText;
  const modeCls = mode === 'unlabeled' ? 'is-unlabeled' : 'is-labeled';
  const themeCls = theme === 'dark' || theme === 'amoled' ? 'is-dark' : 'is-light';

  return `
    <div class="live-map ${modeCls} ${themeCls}" role="img" aria-label="${e(label ? `Mapa de ${label}` : 'Mapa geográfico')}">
      <div class="live-map-canvas" style="transform:translate(${shiftX.toFixed(3)}%, ${shiftY.toFixed(3)}%)">
        ${tiles.join('')}
      </div>
      <div class="map-target-pin ${revealed ? 'is-revealed' : ''}" style="left:50%;top:50%">
        <span class="map-target-pulse"></span>
        <span class="map-target-dot"></span>
        ${showLabel ? `<span class="map-pin-label">${e(label)}</span>` : ''}
      </div>
      ${interactive ? `
        <div class="live-map-controls" aria-label="Zoom do mapa">
          <button type="button" class="live-map-zoom-btn" data-reader-act="pop-map-zoom" data-value="1" aria-label="Aproximar" ${z >= 12 ? 'disabled' : ''}>+</button>
          <button type="button" class="live-map-zoom-btn" data-reader-act="pop-map-zoom" data-value="-1" aria-label="Afastar" ${z <= 2 ? 'disabled' : ''}>−</button>
        </div>
        ${badgeText ? `<span class="live-map-badge">${e(badgeText)}</span>` : ''}
      ` : ''}
      <span class="live-map-credit">${e(credit)}</span>
    </div>
  `;
}
