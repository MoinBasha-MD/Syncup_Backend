/**
 * Open Network geo helpers — pure functions (plus resolvePlace, which wraps
 * mapboxService reverse geocoding). No DB access lives here.
 */
const mapboxService = require('./mapboxService');

// Human-meaningful reach -> search radius in km. global/online are unbounded.
const REACH_KM = {
  neighborhood: 5,
  city: 50,
  region: 500,
  global: null,
  online: null,
};

const reachToKm = (reach) =>
  Object.prototype.hasOwnProperty.call(REACH_KM, reach) ? REACH_KM[reach] : REACH_KM.city;

// At or below this zoom the viewport is clustered into degree-cells; above it
// individual ripples are returned.
const CLUSTER_ZOOM_MAX = 6;

/**
 * Grid cell size in degrees for a given map zoom. null = don't cluster.
 */
const cellSizeForZoom = (zoom) => {
  const z = Number(zoom);
  if (!Number.isFinite(z)) return null;
  if (z < 2) return 30;
  if (z < 3) return 15;
  if (z < 4) return 8;
  if (z < 5) return 4;
  if (z < CLUSTER_ZOOM_MAX) return 2;
  return null;
};

/**
 * Normalize a viewport bbox into 1 or 2 flat {swLng, swLat, neLng, neLat}
 * boxes. When swLng > neLng the viewport crosses the antimeridian (rotating
 * the globe past ±180° is normal) — a single box would silently match
 * nothing, so we split it. Latitude is clamped to [-90, 90].
 */
const normalizeBbox = ({ swLng, swLat, neLng, neLat }) => {
  const south = Math.max(-90, Math.min(swLat, neLat));
  const north = Math.min(90, Math.max(swLat, neLat));
  const west = Math.max(-180, Math.min(180, Number(swLng)));
  const east = Math.max(-180, Math.min(180, Number(neLng)));

  if (west <= east) {
    return [{ swLng: west, swLat: south, neLng: east, neLat: north }];
  }
  return [
    { swLng: west, swLat: south, neLng: 180, neLat: north },
    { swLng: -180, swLat: south, neLng: east, neLat: north },
  ];
};

const slug = (s) =>
  String(s || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const EMPTY_PLACE = {
  label: '',
  neighborhood: '',
  city: '',
  state: '',
  country: '',
  countryCode: '',
  cityKey: '',
};

/**
 * Reverse-geocode a point into the Ripple.place shape. Degrades gracefully:
 * any failure (no token, no result, network error) returns empty strings
 * rather than throwing — a Ripple must still be creatable without geocoding.
 */
const resolvePlace = async (lng, lat) => {
  try {
    const geo = await mapboxService.reverseGeocodeDetailed(Number(lat), Number(lng));
    if (!geo) return { ...EMPTY_PLACE };
    const countryCode = geo.countryCode || '';
    const cityKey = countryCode && geo.city ? `${countryCode}:${slug(geo.city)}`.toLowerCase() : '';
    return { ...geo, cityKey };
  } catch (err) {
    console.warn('⚠️ [OPEN NETWORK] resolvePlace failed:', err.message);
    return { ...EMPTY_PLACE };
  }
};

/**
 * Server-side projection of lifecycle -> client-facing state. The client
 * stays dumb: it never branches on lifecycle directly.
 *   active          -> 'live' (unless startAt is still in the future)
 *   wrapping        -> 'completed' (over; memories can still be added for 48 h)
 *   scheduled       -> 'upcoming'
 *   memory          -> 'completed'
 *   everything else (draft/cancelled/removed/unknown) -> 'completed'
 *   (non-discoverable states; a cancelled Ripple renders as ended, not joinable)
 */
const projectState = (ripple) => {
  const now = Date.now();
  switch (ripple.lifecycle) {
    case 'active':
      if (ripple.startAt && new Date(ripple.startAt).getTime() > now) return 'upcoming';
      return 'live';
    case 'scheduled':
      return 'upcoming';
    case 'memory':
      return 'completed';
    default:
      return 'completed';
  }
};

/**
 * Snap a coordinate to a ~0.05° grid (~5 km). Stored home/presence points are
 * always coarse — a user's exact location must never persist or return.
 */
const coarsenPoint = (lng, lat) => {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v)));
  // x/0.05 === x*20 — divide by 20 avoids float noise like 73.85000000000001.
  return [
    Math.round(clamp(lng, -180, 180) / 0.05) / 20,
    Math.round(clamp(lat, -90, 90) / 0.05) / 20,
  ];
};

/**
 * Buckets a distance into a coarse human label — the people layer never
 * leaks a precise distance either.
 *   <5km -> '< 5 km' · <10 -> '< 10 km' · <50 -> '~5 km' steps · <300 -> '~10 km' steps · else round km
 * 5-10 km has no "~": both points are snapped to a ~5 km grid, so two people at one
 * table can land in neighbouring cells and must not be told they are 5 km apart.
 */
const distanceLabel = (km) => {
  if (!Number.isFinite(km) || km < 0) return null;
  if (km < 5) return '< 5 km';
  if (km < 10) return '< 10 km';
  if (km < 50) return `~${Math.round(km / 5) * 5} km`;
  if (km < 300) return `~${Math.round(km / 10) * 10} km`;
  return `${Math.round(km)} km`;
};

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Globe time-window clause — 'now' is whatever is happening this moment
 * (non-short live lifecycles; a Short posted in the last 24 h still counts),
 * 'today' covers ±day around now, 'week' the upcoming week plus recent
 * posts. 'all' (and anything unexpected) returns null — callers append the
 * clause only when non-null so the default viewport is unfiltered.
 */
const timeWindowClause = (window, now) => {
  const t = now instanceof Date ? now : new Date(now);
  const nowMs = t.getTime();
  switch (window) {
    case 'now':
      return {
        $or: [
          { kind: { $ne: 'short' }, lifecycle: 'active' },
          { kind: 'short', createdAt: { $gte: new Date(nowMs - DAY_MS) } },
        ],
      };
    case 'today':
      return {
        $or: [
          {
            startAt: {
              $gte: new Date(nowMs - 12 * HOUR_MS),
              $lte: new Date(nowMs + DAY_MS),
            },
          },
          { createdAt: { $gte: new Date(nowMs - DAY_MS) } },
        ],
      };
    case 'week':
      return {
        $or: [
          { startAt: { $gte: t, $lte: new Date(nowMs + 7 * DAY_MS) } },
          { createdAt: { $gte: new Date(nowMs - 7 * DAY_MS) } },
        ],
      };
    default:
      return null;
  }
};

module.exports = {
  REACH_KM,
  reachToKm,
  CLUSTER_ZOOM_MAX,
  cellSizeForZoom,
  normalizeBbox,
  resolvePlace,
  projectState,
  coarsenPoint,
  distanceLabel,
  timeWindowClause,
};
