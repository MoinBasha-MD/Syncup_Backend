const asyncHandler = require('express-async-handler');
const OpenNetworkProfile = require('../models/OpenNetworkProfile');
const LiveSession = require('../models/LiveSession');
const Ripple = require('../models/Ripple');
const Rippler = require('../models/Rippler');
const RippleSupport = require('../models/RippleSupport');
const Page = require('../models/Page');
const User = require('../models/userModel');
const { BadRequestError } = require('../utils/errorClasses');
const { toRippleSummary } = require('../utils/rippleDto');
const { aroundOf } = require('../utils/openNetworkPeopleDto');
const {
  cellSizeForZoom,
  normalizeBbox,
  resolvePlace,
  timeWindowClause,
} = require('../services/openNetworkGeo');
const {
  getViewerContext,
  buildVisibilityFilter,
} = require('../services/openNetworkVisibility');
const {
  YOURS_FEED_TABS,
  getYoursFeedClause,
  getFeedSortField,
} = require('../services/openNetworkFeed');

const DISCOVERABLE_LIFECYCLES = ['active', 'scheduled'];
const RIPPLE_TYPES = ['activity', 'question', 'request', 'plan', 'event', 'interest', 'alert', 'project'];
const parseRippleTypes = (value) => {
  const types = String(value || '').split(',').map((type) => type.trim()).filter(Boolean);
  const invalid = types.find((type) => !RIPPLE_TYPES.includes(type));
  if (invalid) {
    const err = new BadRequestError(`type must be one of: ${RIPPLE_TYPES.join(', ')}`);
    err.code = 'BAD_RIPPLE_TYPE';
    throw err;
  }
  return [...new Set(types)];
};
// Privacy floor from the client contract: below this many ripples in a cell
// the count is withheld so a single Ripple can't be pinpointed by its count.
const MIN_CLUSTER_EXACT_COUNT = 3;

// home returns only the city-level label — the stored point is coarse but
// still never leaves the server (the people layer renders distance labels).
// Settings are the EFFECTIVE values: lean docs and legacy rows may miss
// discoveryConsent entirely, so it is normalised here rather than trusted.
const profileView = (p) => {
  const raw = p.settings?.toObject?.() ?? p.settings ?? {};
  return {
  userId: p.userId,
  joined: p.joined,
  joinedAt: p.joinedAt,
  leftAt: p.leftAt,
  settings: {
    // The EFFECTIVE switch — a legacy row with raw discoverable:true and no
    // recorded consent reports OFF so the client never re-publishes on it.
    discoverable: OpenNetworkProfile.isDiscoverable(p),
    discoveryConsent: raw.discoveryConsent === true,
    defaultReach: raw.defaultReach || 'city',
    defaultVisibility: raw.defaultVisibility || 'public',
    notifyNearby: raw.notifyNearby !== false,
  },
  reputation: p.reputation,
  persona: p.persona || null,
  around: aroundOf(p),
  home: p.home
    ? {
        city: p.home.city || '',
        country: p.home.country || '',
        countryCode: p.home.countryCode || '',
        label: p.home.label || '',
      }
    : null,
  };
};

// @route GET /api/open-network/me — no join requirement (drives the gate UI)
const getMe = asyncHandler(async (req, res) => {
  const profile = await OpenNetworkProfile.getOrCreate(req.user.userId);
  res.status(200).json({ success: true, profile: profileView(profile) });
});

// @route POST /api/open-network/join
const joinOpenNetwork = asyncHandler(async (req, res) => {
  const profile = await OpenNetworkProfile.getOrCreate(req.user.userId);
  if (!profile.joined) {
    profile.joined = true;
    profile.joinedAt = new Date();
    profile.leftAt = null;
    await profile.save();
  }
  res.status(200).json({ success: true, profile: profileView(profile) });
});

// @route POST /api/open-network/leave
// Wipe the published home anchor + activity stamp — called both by the
// discoverable-off write and by leave, so neither can leave location behind.
const clearHomeAndActivity = (profile) => {
  // Written out field-by-field so a nested merge can't keep leftovers.
  profile.home = {
    city: '',
    state: '',
    country: '',
    countryCode: '',
    cityKey: '',
    label: '',
    point: undefined,
    lng: null,
    lat: null,
    updatedAt: null,
  };
  profile.lastActiveAt = null;
  profile.around = { openTo: null, note: '', until: null, yesTo: [] };
};

const leaveOpenNetwork = asyncHandler(async (req, res) => {
  const profile = await OpenNetworkProfile.getOrCreate(req.user.userId);
  if (profile.joined) {
    profile.joined = false;
    profile.leftAt = new Date();
    // Leaving retracts the People consent too — a later re-join starts
    // hidden and must opt in again explicitly.
    profile.settings.discoverable = false;
    profile.settings.discoveryConsent = false;
    clearHomeAndActivity(profile);
    await profile.save();
  }
  res.status(200).json({ success: true, profile: profileView(profile) });
});

const SETTINGS_ENUMS = {
  defaultReach: ['neighborhood', 'city', 'region', 'global', 'online'],
  defaultVisibility: ['public', 'friends', 'invite'],
};
const SETTINGS_BOOLS = ['discoverable', 'notifyNearby'];

// @route PATCH /api/open-network/settings
const updateSettings = asyncHandler(async (req, res) => {
  const profile = await OpenNetworkProfile.getOrCreate(req.user.userId);
  const patch = req.body || {};

  for (const key of Object.keys(patch)) {
    if (SETTINGS_BOOLS.includes(key)) {
      if (typeof patch[key] !== 'boolean') {
        throw new BadRequestError(`settings.${key} must be a boolean`);
      }
      profile.settings[key] = patch[key];
      // The discoverable switch IS the consent: flipping it on records
      // agreement; flipping it off retracts it and wipes the published
      // home anchor + activity stamp immediately.
      if (key === 'discoverable') {
        if (patch[key] === true && profile.settings.discoveryConsent !== true) {
          // Recording NEW consent: a legacy row can still hold a stale home
          // anchor from before consent existed. Clear it BEFORE saving the
          // consent so the old point is never republished ahead of a fresh
          // presence ping.
          clearHomeAndActivity(profile);
        }
        profile.settings.discoveryConsent = patch[key];
        if (patch[key] === false) clearHomeAndActivity(profile);
      }
    } else if (SETTINGS_ENUMS[key]) {
      if (!SETTINGS_ENUMS[key].includes(patch[key])) {
        throw new BadRequestError(
          `settings.${key} must be one of: ${SETTINGS_ENUMS[key].join(', ')}`,
        );
      }
      profile.settings[key] = patch[key];
    }
    // Unknown keys are ignored deliberately — forward-compatible PATCH.
  }

  await profile.save();
  res.status(200).json({ success: true, profile: profileView(profile) });
});

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Strict coordinate parse — number or nonempty numeric string only.
 * Booleans, arrays and blank strings coerce into plausible numbers through
 * Number()/parseFloat() (true→1, []→0, ''→0); they must be rejected.
 * Zero is a valid coordinate.
 */
const strictCoord = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

/**
 * Batch-hydrate the per-viewer extras summaries carry: host avatars (the same
 * User lookup the members endpoint does) and which of these Ripples the
 * viewer has supported. Two queries for the whole page — never per-row.
 * Returns a mapper producing the `opts` object for toRippleSummary.
 */
const hydrateSummaryExtras = async (ripples, userId) => {
  const hostIds = [...new Set(ripples.filter((r) => !r.hostIsPage).map((r) => r.hostUserId).filter(Boolean))];
  const pageIds = [...new Set(ripples.filter((r) => r.hostIsPage && r.hostPageId).map((r) => String(r.hostPageId)))];
  const ids = ripples.map((r) => r._id);
  const [hosts, pages, supportRows] = await Promise.all([
    hostIds.length
      ? User.find({ userId: { $in: hostIds } }).select('userId profileImage').lean()
      : [],
    pageIds.length ? Page.find({ _id: { $in: pageIds } }).select('profileImage').lean() : [],
    ids.length
      ? RippleSupport.find({ userId, rippleId: { $in: ids } }).select('rippleId').lean()
      : [],
  ]);
  const avatarByUser = {};
  const avatarByPage = {};
  hosts.forEach((u) => { avatarByUser[u.userId] = u.profileImage || null; });
  pages.forEach((p) => { avatarByPage[String(p._id)] = p.profileImage || null; });
  const supportedIds = new Set(supportRows.map((r) => String(r.rippleId)));
  return (r) => ({
    viewerUserId: userId,
    ownerAvatar: r.hostIsPage ? avatarByPage[String(r.hostPageId)] || null : avatarByUser[r.hostUserId] || null,
    supportedByMe: supportedIds.has(String(r._id)),
  });
};

// Longitude midpoint that survives an antimeridian-crossing viewport.
const midLng = (swLng, neLng) => {
  let m = swLng <= neLng ? (swLng + neLng) / 2 : (swLng + neLng + 360) / 2;
  if (m > 180) m -= 360;
  return m;
};

/**
 * Apply the optional `section` param as extra match clauses.
 * Returns extra clauses array (possibly empty).
 */
const membershipIds = async (userId) => {
  const rows = await Rippler.find({ userId, status: 'approved', role: { $ne: 'follower' } })
    .select('rippleId')
    .lean();
  return rows.map((r) => r.rippleId);
};

const sectionClauses = async (section, userId, ctx, memberIds = []) => {
  switch (section) {
    case 'live':
      // Shorts are posts, not happenings — they never read as "live".
      return [{ lifecycle: 'active' }, { kind: { $ne: 'short' } }];
    case 'memories':
      return [{ lifecycle: 'memory' }];
    case 'yours':
      return [{ hostUserId: userId }];
    case 'invited': {
      // Real invites — the 'requested' rows here pre-Phase-3 were pending
      // JOIN requests, not invites; that's why this rail used to mirror the
      // host's queue. Now 'invited' rows only, still joinable ones.
      const rows = await Rippler.find({ userId, status: 'invited' })
        .select('rippleId')
        .lean();
      return [{ _id: { $in: rows.map((r) => r.rippleId) }, lifecycle: { $in: ['active', 'scheduled'] } }];
    }
    // Friends' Ripples, the ones you joined and your own — Explore (below)
    // is the public-only feed.
    case 'forYou':
      return [
        { lifecycle: { $in: DISCOVERABLE_LIFECYCLES } },
        {
          $or: [
            { hostUserId: { $in: [...(ctx?.friendIds ?? []), userId] } },
            { visibility: 'page_followers', hostPageId: { $in: [...(ctx?.pageIds ?? [])] } },
            { _id: { $in: memberIds }, hostPageId: null },
          ],
        },
      ];
    // Explore is limited to explicitly public/listed Ripples.
    case 'ripples':
      return [
        { lifecycle: { $in: DISCOVERABLE_LIFECYCLES } },
        { visibility: 'public', discoverability: 'listed' },
      ];
    // trending / anything else: the default discoverable set.
    default:
      return [{ lifecycle: { $in: DISCOVERABLE_LIFECYCLES } }];
  }
};

// @route GET /api/open-network/viewport?swLng&swLat&neLng&neLat&zoom[&types=a,b][&section=...]
const getViewport = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const swLng = num(req.query.swLng);
  const swLat = num(req.query.swLat);
  const neLng = num(req.query.neLng);
  const neLat = num(req.query.neLat);
  const zoom = num(req.query.zoom);

  if ([swLng, swLat, neLng, neLat, zoom].some((v) => v === null)) {
    const err = new BadRequestError(
      'swLng, swLat, neLng, neLat and zoom are required numbers',
    );
    err.code = 'BAD_VIEWPORT';
    throw err;
  }

  // Globe time filter — validated up front so a bad value 400s before any
  // DB work. 'all' (the default) adds no clause.
  const windowParam = String(req.query.window || 'all').toLowerCase();
  if (!['now', 'today', 'week', 'all'].includes(windowParam)) {
    const err = new BadRequestError(
      "window must be 'now', 'today', 'week' or 'all'",
    );
    err.code = 'BAD_WINDOW';
    throw err;
  }

  const boxes = normalizeBbox({ swLng, swLat, neLng, neLat });
  const bboxOr = boxes.map((b) => ({
    lng: { $gte: b.swLng, $lte: b.neLng },
    lat: { $gte: b.swLat, $lte: b.neLat },
  }));

  const ctx = await getViewerContext(userId, req.user._id);
  const memberIds = await membershipIds(userId);
  const baseMatch = {
    $and: [
      buildVisibilityFilter(userId, ctx, memberIds),
      { $or: bboxOr },
      ...(req.query.excludePageHosted === '1' ? [{ hostPageId: null, hostIsPage: { $ne: true } }] : []),
    ],
  };

  const typeList = parseRippleTypes(req.query.types);

  const clauses = await sectionClauses(req.query.section, userId, ctx, memberIds);
  const match = { $and: [...baseMatch.$and, ...clauses] };
  if (typeList.length) match.$and.push({ type: { $in: typeList } });

  // The window clause narrows the cluster aggregation and the circle
  // markers alike, but not the region counts above (those describe the
  // viewport itself, not the filtered set).
  const windowClause = timeWindowClause(windowParam, new Date());
  if (windowClause) match.$and.push(windowClause);

  // Region + counts describe the viewport itself, not the applied section
  // filter — they power the "viewing X — N ripples here" toast.
  const [activeCount, memoriesCount, place] = await Promise.all([
    Ripple.countDocuments({
      $and: [
        ...baseMatch.$and,
        { lifecycle: 'active', kind: { $ne: 'short' } },
      ],
    }),
    Ripple.countDocuments({
      $and: [...baseMatch.$and, { lifecycle: 'memory' }],
    }),
    resolvePlace(midLng(swLng, neLng), (swLat + neLat) / 2),
  ]);
  const region = {
    name: place.city || place.country || place.label || '',
    country: place.country || '',
    countryCode: place.countryCode || '',
  };
  const counts = { active: activeCount, memories: memoriesCount };

  /**
   * "My circle" — the Ripples I host, the Ripples I've joined, and the
   * Ripples hosted by my friends.
   *
   * These are ALWAYS returned as individual markers, at every zoom level.
   * Without this, a Ripple you just created (or a friend's public Ripple you
   * are meant to see) collapses into an anonymous cluster dot at world zoom
   * and appears not to exist — which is exactly the "my own Ripple isn't
   * showing on the globe" and "my friend's Ripple isn't showing" bugs. Only
   * the aggregation is skipped: the visibility filter still decides what this
   * viewer may see at all.
   */
  const joinedRows = await Rippler.find({ userId, status: 'approved' })
    .select('rippleId')
    .lean();
  const joinedIds = joinedRows.map((r) => r.rippleId);
  const circleClause = {
    $or: [
      { hostUserId: userId },
      { hostUserId: { $in: [...ctx.friendIds] } },
      { hostPageId: { $in: [...(ctx.pageIds ?? [])] } },
      { _id: { $in: joinedIds } },
    ],
  };

  const cellSize = cellSizeForZoom(zoom);
  if (cellSize === null) {
    const ripples = await Ripple.find(match).limit(300).lean();
    const extras = await hydrateSummaryExtras(ripples, userId);
    return res.status(200).json({
      success: true,
      mode: 'ripples',
      clusters: [],
      ripples: ripples.map((r) => toRippleSummary(r, extras(r))),
      region,
      counts,
    });
  }

  // Clusters describe *other people's* activity; my circle's Ripples are
  // pulled out and rendered individually, so the two never double-count the
  // same Ripple.
  const clusterMatch = {
    $and: [...match.$and, { $nor: [circleClause] }],
  };

  const [groups, circleMarkers] = await Promise.all([
    Ripple.aggregate([
      { $match: clusterMatch },
      {
        $group: {
          _id: {
            lngCell: { $floor: { $divide: ['$lng', cellSize] } },
            latCell: { $floor: { $divide: ['$lat', cellSize] } },
          },
          centroidLng: { $avg: '$lng' },
          centroidLat: { $avg: '$lat' },
          count: { $sum: 1 },
          hasLive: {
            $max: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$lifecycle', 'active'] },
                    { $ne: ['$kind', 'short'] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),
    Ripple.find({ $and: [...match.$and, circleClause] }).limit(200).lean(),
  ]);
  const circleExtras = await hydrateSummaryExtras(circleMarkers, userId);

  res.status(200).json({
    success: true,
    mode: 'clusters',
    clusters: groups.map((g) => ({
      cellKey: `${g._id.lngCell}:${g._id.latCell}`,
      coordinates: { lat: g.centroidLat, lng: g.centroidLng },
      count: g.count < MIN_CLUSTER_EXACT_COUNT ? null : g.count,
      hasLive: !!g.hasLive,
    })),
    // My circle's Ripples, always visible as markers regardless of zoom.
    ripples: circleMarkers.map((r) => toRippleSummary(r, circleExtras(r))),
    region,
    counts,
  });
});

/**
 * World Pulse — viewer-independent aggregate stats over the public+listed,
 * non-removed, unflagged set, so the payload is identical for every viewer
 * and safe to cache for 60 s keyed by country.
 */
const PULSE_CACHE_TTL_MS = 60 * 1000;
const pulseCache = new Map(); // country|'world' -> { at, data }

// @route GET /api/open-network/pulse?country=XX
const getPulse = asyncHandler(async (req, res) => {
  const country = String(req.query.country || '').trim().toUpperCase();
  if (country && !/^[A-Z]{2}$/.test(country)) {
    const err = new BadRequestError('country must be an ISO alpha-2 code');
    err.code = 'BAD_COUNTRY';
    throw err;
  }

  // The flag changes the cached query, so it must be part of the key —
  // otherwise one caller poisons the shared cache for 60s.
  const cacheKey = `${country || 'world'}:${req.query.excludePageHosted === '1' ? 'nopages' : 'all'}`;
  const hit = pulseCache.get(cacheKey);
  const nowMs = Date.now();
  if (hit && nowMs - hit.at < PULSE_CACHE_TTL_MS) {
    return res.status(200).json(hit.data);
  }

  const now = new Date(nowMs);
  const dayAgo = new Date(nowMs - 24 * 60 * 60 * 1000);
  const dayAhead = new Date(nowMs + 24 * 60 * 60 * 1000);

  const base = {
    visibility: 'public',
    discoverability: 'listed',
    lifecycle: { $ne: 'removed' },
    'moderation.reviewStatus': { $ne: 'under_review' },
    ...(req.query.excludePageHosted === '1' ? { hostPageId: null, hostIsPage: { $ne: true } } : {}),
    ...(country ? { 'place.countryCode': country } : {}),
  };
  // Active/scheduled is the set "activity" claims are made over.
  const activeOrScheduled = { ...base, lifecycle: { $in: ['active', 'scheduled'] } };
  const liveLifecycle = { ...base, lifecycle: 'active' };

  const [
    activeRipples,
    upcoming24h,
    newShorts24h,
    openPeopleToday,
    cities,
    topCitiesGroups,
    topTypesGroups,
    liveHostCountryIds,
  ] = await Promise.all([
    Ripple.countDocuments({ ...liveLifecycle, kind: { $ne: 'short' } }),
    Ripple.countDocuments({
      ...base,
      lifecycle: 'scheduled',
      startAt: { $gt: now, $lte: dayAhead },
    }),
    Ripple.countDocuments({
      ...base,
      kind: 'short',
      lifecycle: 'active',
      createdAt: { $gte: dayAgo },
    }),
    OpenNetworkProfile.countDocuments({
      joined: true,
      ...OpenNetworkProfile.DISCOVERY_FILTER,
      lastActiveAt: { $gte: dayAgo },
      ...(country ? { 'home.countryCode': country } : {}),
    }),
    Ripple.distinct('place.cityKey', activeOrScheduled),
    Ripple.aggregate([
      { $match: { ...activeOrScheduled, 'place.cityKey': { $ne: '' } } },
      {
        $group: {
          _id: '$place.cityKey',
          count: { $sum: 1 },
          lng: { $avg: '$lng' },
          lat: { $avg: '$lat' },
          city: { $first: '$place.city' },
          country: { $first: '$place.country' },
        },
      },
      // Privacy floor — a city you can count to 1 names a single Ripple.
      { $match: { count: { $gte: MIN_CLUSTER_EXACT_COUNT } } },
      { $sort: { count: -1 } },
      { $limit: 5 },
    ]),
    Ripple.aggregate([
      { $match: { ...activeOrScheduled, kind: { $ne: 'short' } } },
      { $group: { _id: '$type', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 4 },
    ]),
    // LiveSession carries no geo — a country-scoped pulse counts broadcasts
    // whose host's home country matches instead of leaking a world total.
    country
      ? OpenNetworkProfile.distinct('userId', {
          joined: true,
          'home.countryCode': country,
        })
      : Promise.resolve(null),
  ]);

  const liveBroadcasts = await LiveSession.countDocuments({
    status: 'live',
    visibility: 'public',
    ...(liveHostCountryIds ? { hostUserId: { $in: liveHostCountryIds } } : {}),
  });

  const data = {
    success: true,
    activeRipples,
    upcoming24h,
    newShorts24h,
    liveBroadcasts,
    openPeopleToday,
    cities: cities.filter((k) => k && k !== '').length,
    topCities: topCitiesGroups.map((g) => ({
      cityKey: g._id,
      label: [g.city, g.country].filter(Boolean).join(', '),
      coordinates: {
        lng: Math.round((g.lng ?? 0) * 1000) / 1000,
        lat: Math.round((g.lat ?? 0) * 1000) / 1000,
      },
      count: g.count,
    })),
    topTypes: topTypesGroups.map((g) => ({ type: g._id, count: g.count })),
    generatedAt: now.toISOString(),
  };
  pulseCache.set(cacheKey, { at: nowMs, data });
  return res.status(200).json(data);
});

// @route GET /api/open-network/nearby?lng&lat&radiusKm
const getNearby = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const lng = strictCoord(req.query.lng);
  const lat = strictCoord(req.query.lat);
  if (
    lng === null || lat === null ||
    Math.abs(lng) > 180 || Math.abs(lat) > 90
  ) {
    const err = new BadRequestError('lng and lat are required numbers in range');
    err.code = 'BAD_COORDS';
    throw err;
  }
  const radiusKm = Math.min(Math.max(num(req.query.radiusKm) || 50, 1), 500);
  const typeList = parseRippleTypes(req.query.type);

  const ctx = await getViewerContext(userId, req.user._id);
  const visibility = buildVisibilityFilter(userId, ctx, [], true);

  const rows = await Ripple.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: [lng, lat] },
        distanceField: 'distMeters',
        maxDistance: radiusKm * 1000,
        spherical: true,
        query: {
          $and: [
            visibility,
            { lifecycle: { $in: DISCOVERABLE_LIFECYCLES } },
            ...(req.query.excludePageHosted === '1' ? [{ hostPageId: null, hostIsPage: { $ne: true } }] : []),
            ...(typeList.length ? [{ type: { $in: typeList } }] : []),
          ],
        },
      },
    },
    {
      $match: {
        $or: [
          { reach: { $in: ['global', 'online'] } },
          {
            $expr: {
              $lte: [
                '$distMeters',
                { $multiply: [{ $ifNull: ['$reachKm', {
                  $switch: {
                    branches: [
                      { case: { $eq: ['$reach', 'neighborhood'] }, then: 5 },
                      { case: { $eq: ['$reach', 'region'] }, then: 500 },
                    ],
                    default: 50,
                  },
                }] }, 1000] },
              ],
            },
          },
        ],
      },
    },
    { $limit: 100 },
  ]);

  const nearbyExtras = await hydrateSummaryExtras(rows, userId);
  res.status(200).json({
    success: true,
    ripples: rows.map((r) => {
      const distanceKm = Math.round((r.distMeters / 1000) * 10) / 10;
      return toRippleSummary(r, { ...nearbyExtras(r), distanceKm });
    }),
  });
});

const FEED_SECTIONS = ['forYou', 'ripples', 'live', 'trending', 'invited', 'yours', 'memories'];

// @route GET /api/open-network/feed?section&cursor&limit&type&days
const getFeed = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const section = req.query.section || 'forYou';
  if (!FEED_SECTIONS.includes(section)) {
    const err = new BadRequestError(
      `section must be one of: ${FEED_SECTIONS.join(', ')}`,
    );
    err.code = 'BAD_SECTION';
    throw err;
  }
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
  const yoursTab = String(req.query.yoursTab || '').toLowerCase();
  if (section === 'yours' && yoursTab && !YOURS_FEED_TABS.includes(yoursTab)) {
    const err = new BadRequestError(`yoursTab must be one of: ${YOURS_FEED_TABS.join(', ')}`);
    err.code = 'BAD_YOURS_TAB';
    throw err;
  }
  const trendingDays = req.query.days == null ? 7 : Number(req.query.days);
  if (section === 'trending' && ![1, 7, 30].includes(trendingDays)) {
    const err = new BadRequestError('days must be 1, 7, or 30 for trending');
    err.code = 'BAD_TRENDING_WINDOW';
    throw err;
  }
  const typeList = parseRippleTypes(req.query.type);

  const ctx = await getViewerContext(userId, req.user._id);
  const memberIds = ['forYou', 'memories'].includes(section) ? await membershipIds(userId) : [];
  const visibility = buildVisibilityFilter(userId, ctx, memberIds);

  const clauses = req.query.excludePageHosted === '1' ? [{ hostPageId: null, hostIsPage: { $ne: true } }] : [];

  // Country scope applies to public Explore results only; the query is
  // ignored for friends, personal, and other section feeds.
  const country = String(req.query.country || '').toUpperCase();
  if (section === 'ripples' && /^[A-Z]{2}$/.test(country)) {
    clauses.push({ 'place.countryCode': country });
  }

  // Text search — title, the place label, or the host name. ANDed with the
  // active section, so "search" stays scoped to whatever tab is open (Yours
  // searches your Ripples, Explore searches the public feed, etc.).
  // A one-character query would match nearly every document as a substring,
  // so it matches as a prefix instead; longer queries match anywhere.
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q) {
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(q.length === 1 ? `^${escaped}` : escaped, 'i');
    clauses.push({ $or: [{ title: rx }, { 'place.label': rx }, { hostName: rx }] });
  }
  if (typeList.length) clauses.push({ type: { $in: typeList } });
  // sortField doubles as the cursor field. Either an ISO-date field
  // (createdAt/startAt) or a numeric field (counts.interactors for trending) —
  // `numericSort` picks how the cursor value is parsed/encoded below.
  let sortField = getFeedSortField(section);
  let sortDir = -1;
  let numericSort = false;

  switch (section) {
    case 'live':
      clauses.push(visibility, {
        lifecycle: 'active',
        kind: { $ne: 'short' },
      });
      break;
    case 'trending':
      // Ranked by unique people who have interacted, not just recency. A
      // Ripple stays relevant as new people join, reply, or support it, while
      // the rolling window prevents old Ripples from camping Trending forever.
      clauses.push(visibility, {
        lifecycle: { $in: DISCOVERABLE_LIFECYCLES },
        createdAt: { $gte: new Date(Date.now() - trendingDays * 24 * 60 * 60 * 1000) },
      });
      sortField = 'counts.interactors';
      sortDir = -1;
      numericSort = true;
      break;
    case 'memories':
      clauses.push(visibility, { lifecycle: 'memory' });
      break;
    case 'yours': {
      clauses.push({ hostUserId: userId });
      const yoursClause = getYoursFeedClause(yoursTab);
      if (yoursClause) clauses.push(yoursClause);
      break;
    }
    case 'invited': {
      const rows = await Rippler.find({ userId, status: 'invited' })
        .select('rippleId')
        .lean();
      clauses.push({
        _id: { $in: rows.map((r) => r.rippleId) },
        lifecycle: { $in: ['active', 'scheduled'] },
        hostUserId: { $nin: [...ctx.blockedIds] },
        'moderation.reviewStatus': { $ne: 'under_review' },
      });
      break;
    }
    // Friends' Ripples, the ones you joined and your own — this used to be the same broad
    // discoverable set as Explore below, which made the two sections
    // indistinguishable. Own Ripples pass `visibility` via the filter's
    // hostUserId clause, so a 'friends'/'invite' Ripple of yours still shows.
    case 'forYou':
      clauses.push(visibility, {
        lifecycle: { $in: DISCOVERABLE_LIFECYCLES },
        $or: [
          { hostUserId: { $in: [...ctx.friendIds, userId] } },
          { visibility: 'page_followers', hostPageId: { $in: [...(ctx.pageIds ?? [])] } },
          { _id: { $in: memberIds }, hostPageId: null },
        ],
      });
      break;
    // Explore is explicitly public/listed; friends and followed pages have
    // separate scopes. Keep the shared visibility gates for blocks/moderation.
    case 'ripples':
    default:
      clauses.push(
        visibility,
        { visibility: 'public', discoverability: 'listed' },
        { lifecycle: { $in: DISCOVERABLE_LIFECYCLES } },
      );
      break;
  }

  /*
   * Cursor = "<sort-field value>_<id>" of the last item on the previous
   * page. The _id tie-break matters: bulk-created Ripples (seed data, imports)
   * all share the same createdAt/startAt/count, so a bare cursor skipped
   * every row tied on the boundary — with many Ripples the feed silently
   * dropped whole batches after page one. A legacy bare-ISO cursor (date
   * sections only) still works.
   */
  if (req.query.cursor) {
    const raw = String(req.query.cursor);
    const sep = raw.lastIndexOf('_');
    const rawValue = sep > 0 ? raw.slice(0, sep) : raw;
    const cursorId = sep > 0 ? raw.slice(sep + 1) : null;

    let cursorValue;
    if (numericSort) {
      cursorValue = Number(rawValue);
      if (!Number.isFinite(cursorValue)) {
        const err = new BadRequestError('cursor must be a number for this section');
        err.code = 'BAD_CURSOR';
        throw err;
      }
    } else {
      cursorValue = new Date(rawValue);
      if (Number.isNaN(cursorValue.getTime())) {
        const err = new BadRequestError('cursor must be an ISO date');
        err.code = 'BAD_CURSOR';
        throw err;
      }
    }

    const cmp = sortDir === 1 ? '$gt' : '$lt';
    if (cursorId && /^[0-9a-fA-F]{24}$/.test(cursorId)) {
      clauses.push({
        $or: [
          { [sortField]: { [cmp]: cursorValue } },
          { [sortField]: cursorValue, _id: { [cmp]: cursorId } },
        ],
      });
    } else {
      clauses.push({ [sortField]: { [cmp]: cursorValue } });
    }
  }

  const docs = await Ripple.find({ $and: clauses })
    .sort({ [sortField]: sortDir, _id: sortDir })
    .limit(limit + 1)
    .lean();

  const hasMore = docs.length > limit;
  const page = hasMore ? docs.slice(0, limit) : docs;
  const last = page[page.length - 1];
  const lastSortValue = sortField.split('.').reduce((v, k) => v?.[k], last);
  const nextCursor =
    hasMore && last && (lastSortValue != null || numericSort)
      ? `${numericSort ? lastSortValue ?? 0 : new Date(lastSortValue).toISOString()}_${last._id.toString()}`
      : null;

  const feedExtras = await hydrateSummaryExtras(page, userId);
  res.status(200).json({
    success: true,
    section,
    ripples: page.map((r) => toRippleSummary(r, feedExtras(r))),
    nextCursor,
  });
});

// @route GET /api/open-network/resolve-place?lng&lat
// Lightweight reverse geocode — used when the user taps a country on the
// globe (region detection) and to label the "back to your country" action.
// resolvePlace never throws; it returns empty strings on any failure.
const resolvePlaceQuery = asyncHandler(async (req, res) => {
  const lng = num(req.query.lng);
  const lat = num(req.query.lat);
  if (lng === null || lat === null) {
    const err = new BadRequestError('lng and lat are required numbers');
    err.code = 'BAD_COORDS';
    throw err;
  }
  const place = await resolvePlace(lng, lat);
  res.status(200).json({
    success: true,
    place: {
      label: place.label || '',
      city: place.city || '',
      state: place.state || '',
      country: place.country || '',
      countryCode: place.countryCode || '',
    },
  });
});

module.exports = {
  getMe,
  joinOpenNetwork,
  leaveOpenNetwork,
  updateSettings,
  getViewport,
  getNearby,
  getPulse,
  getFeed,
  resolvePlaceQuery,
  // Shared with openNetworkSocialController — one profile shape and one
  // batched summary-extras lookup across both controllers.
  profileView,
  hydrateSummaryExtras,
};
