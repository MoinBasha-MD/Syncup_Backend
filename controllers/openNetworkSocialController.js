const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const OpenNetworkProfile = require('../models/OpenNetworkProfile');
const OpenConnection = require('../models/OpenConnection');
const OpenChat = require('../models/OpenChat');
const OpenMessage = require('../models/OpenMessage');
const Ripple = require('../models/Ripple');
const Rippler = require('../models/Rippler');
const RippleEvent = require('../models/RippleEvent');
const LiveSession = require('../models/LiveSession');
const User = require('../models/userModel');
const Block = require('../models/blockModel');
const {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} = require('../utils/errorClasses');
const {
  getViewerContext,
  buildVisibilityFilter,
  canWatchLive,
} = require('../services/openNetworkVisibility');
const {
  coarsenPoint,
  normalizeBbox,
  resolvePlace,
} = require('../services/openNetworkGeo');
const { canView } = require('../utils/rippleAccess');
const friendlyPush = require('../services/friendlyPush');
const { toRippleSummary } = require('../utils/rippleDto');
// hydrateSummaryExtras is the same batch avatar/support lookup the feed uses —
// reuse it so a person's recent Ripples render identically to feed cards.
const { profileView, hydrateSummaryExtras } = require('./openNetworkController');
const { notifyUser } = require('../services/openNetworkNotify');
const {
  aroundOf,
  pairKey,
  toPersonMini,
  toPersonSummary,
  toConnectionDto,
  toMessageDto,
  toChatSummary,
  chatPreviewOf,
} = require('../utils/openNetworkPeopleDto');
const getSocketManager = () => require('../socketManager');
const { validateEnvelope, isE2eeV2, e2eeOpenEnforced } = require('../utils/e2eeEnvelope');

const OPEN_TO = OpenNetworkProfile.OPEN_TO;
const isDiscoverable = OpenNetworkProfile.isDiscoverable;
const DISCOVERY_FILTER = OpenNetworkProfile.DISCOVERY_FILTER;
const DISCOVERABLE_LIFECYCLES = ['active', 'scheduled'];
const DAY_MS = 24 * 60 * 60 * 1000;
// People search shows who is around NOW — a 30-day window carried members
// who opened the app once a month ago, which is not current availability.
const PEOPLE_ACTIVITY_WINDOW_MS = DAY_MS;
const PRESENCE_REFRESH_MS = 15 * 60 * 1000;
const CONNECT_RATE_LIMIT = 25;
const CONNECT_COOLDOWN_MS = 7 * DAY_MS;
const CHAT_RATE_LIMIT = 60;
const CHAT_RATE_WINDOW_MS = 60 * 1000;
const MESSAGE_DELETE_WINDOW_MS = 15 * 60 * 1000;
const HEAT_MIN_COUNT = 3;

const err = (ErrorClass, message, code, statusCode) => {
  const e = new ErrorClass(message);
  e.code = code;
  if (statusCode) e.statusCode = statusCode;
  return e;
};

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

/** Strict coordinate parse — number or nonempty numeric string only.
 *  Booleans, arrays, and blank strings all coerce through Number()/parseFloat()
 *  into plausible values (true→1, []→0, ''→0); they must be rejected instead.
 *  Zero is a valid coordinate. */
const strictCoord = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

/**
 * A peer must be a joined member neither side has blocked before a new chat
 * or accept can proceed. Reads/history stay intact — this only gates NEW
 * sends/accepts (sendMessage enforces the same rule independently).
 */
const requireAvailablePeer = async (userId, otherId, userObjectId) => {
  const [ctx, joined] = await Promise.all([
    getViewerContext(userId, userObjectId),
    OpenNetworkProfile.exists({ userId: otherId, joined: true }),
  ]);
  if (!joined || ctx.blockedIds.has(otherId)) {
    throw err(NotFoundError, 'Person not found', 'PERSON_NOT_FOUND');
  }
  return ctx;
};

/** Compact person, or a placeholder when they deleted their account (and ON profile) — one gone peer must not break a whole list. */
const miniOf = (userId, profile, user) =>
  profile
    ? toPersonMini(profile, user)
    : { userId, name: 'Deleted user', avatar: null, headline: '', city: '' };

/**
 * Members who are not discoverable are left out of People nearby, but they stay
 * reachable where this viewer can already see them: hosting, inside or commenting
 * on a Ripple the viewer may open, or live right now.
 */
const sharesContext = async (viewerId, targetId, ctx) => {
  const [inRipples, commentedOn, viewerRipples, live] = await Promise.all([
    Rippler.distinct('rippleId', { userId: targetId, status: 'approved' }),
    RippleEvent.distinct('rippleId', { authorId: targetId, status: 'active' }),
    Rippler.distinct('rippleId', { userId: viewerId, status: { $in: Rippler.VIEWING_STATUSES } }),
    LiveSession.findOne({ hostUserId: targetId, status: 'live' }).select('hostUserId visibility').lean(),
  ]);
  if (live && canWatchLive(live, viewerId, ctx)) return true;
  return !!(await Ripple.exists({
    $and: [
      { $or: [{ hostUserId: targetId }, { _id: { $in: [...inRipples, ...commentedOn] } }] },
      buildVisibilityFilter(viewerId, ctx, viewerRipples, true),
      { lifecycle: { $nin: ['draft', 'removed'] } },
    ],
  }));
};

const sanitizeInterests = (input) =>
  [
    ...new Set(
      (Array.isArray(input) ? input : [])
        .map((i) => String(i).trim().toLowerCase())
        .filter((i) => i.length > 0 && i.length <= 24),
    ),
  ].slice(0, 10);

/* ------------------------------------------------------------------ *
 *  Profile + presence                                                *
 * ------------------------------------------------------------------ */

// @route PATCH /api/open-network/profile — persona fields only
const updatePersona = asyncHandler(async (req, res) => {
  const profile = req.openNetworkProfile;
  const body = req.body || {};
  profile.persona = profile.persona || {};

  if (body.headline !== undefined) {
    profile.persona.headline = String(body.headline).trim().slice(0, 60);
  }
  if (body.bio !== undefined) {
    profile.persona.bio = String(body.bio).trim().slice(0, 280);
  }
  if (body.interests !== undefined) {
    if (!Array.isArray(body.interests)) {
      throw err(BadRequestError, 'interests must be an array', 'VALIDATION');
    }
    profile.persona.interests = sanitizeInterests(body.interests);
  }
  if (body.openTo !== undefined) {
    if (!Array.isArray(body.openTo)) {
      throw err(BadRequestError, 'openTo must be an array', 'BAD_OPEN_TO');
    }
    const values = body.openTo.map((v) => String(v));
    const invalid = values.find((v) => !OPEN_TO.includes(v));
    if (invalid) {
      throw err(
        BadRequestError,
        `openTo must be one of: ${OPEN_TO.join(', ')}`,
        'BAD_OPEN_TO',
      );
    }
    profile.persona.openTo = [...new Set(values)];
  }

  await profile.save();
  res.status(200).json({ success: true, profile: profileView(profile) });
});

// @route POST /api/open-network/presence — coarse home anchor + activity tick
//
// Publishes ONLY with explicit consent: the write is a conditional atomic
// updateOne whose filter requires joined + discoverable + discoveryConsent,
// so a presence ping in flight when the member opts out can never restore
// the home anchor the opt-out just cleared. Without consent this endpoint
// rejects before any geocode or write; a stale request whose conditional
// update matches nothing gets the same rejection.
const updatePresence = asyncHandler(async (req, res) => {
  const profile = req.openNetworkProfile;
  if (!isDiscoverable(profile)) {
    throw err(ForbiddenError, 'Nearby visibility is off', 'PRESENCE_DISABLED');
  }

  const lng = strictCoord(req.body?.lng);
  const lat = strictCoord(req.body?.lat);
  if (
    lng === null || lat === null ||
    Math.abs(lng) > 180 || Math.abs(lat) > 90
  ) {
    throw err(BadRequestError, 'lng and lat are required numbers in range', 'BAD_LOCATION');
  }

  const [clng, clat] = coarsenPoint(lng, lat);
  const existing = profile.home?.point?.coordinates;
  const coarseUnchanged =
    Array.isArray(existing) &&
    existing.length === 2 &&
    Math.abs(existing[0] - clng) < 1e-9 &&
    Math.abs(existing[1] - clat) < 1e-9;
  const recentlyResolved =
    profile.home?.updatedAt &&
    Date.now() - new Date(profile.home.updatedAt).getTime() < PRESENCE_REFRESH_MS;

  const presenceFilter = { userId: profile.userId, joined: true, ...DISCOVERY_FILTER };
  const now = new Date();
  let home;

  let update;
  if (recentlyResolved && coarseUnchanged) {
    // Same ~5km cell seen recently — skip the reverse geocode, just tick.
    update = await OpenNetworkProfile.updateOne(presenceFilter, {
      $set: { lastActiveAt: now },
    });
    home = profile.home || {};
  } else {
    // Reverse-geocode the SNAPPED point only — the precise coordinate never
    // leaves this handler and never reaches the geocoder.
    const place = await resolvePlace(clng, clat); // never throws
    update = await OpenNetworkProfile.updateOne(presenceFilter, {
      $set: {
        lastActiveAt: now,
        'home.city': place.city || '',
        'home.state': place.state || '',
        'home.country': place.country || '',
        'home.countryCode': place.countryCode || '',
        'home.cityKey': place.cityKey || '',
        'home.label': place.label || place.city || '',
        'home.point': { type: 'Point', coordinates: [clng, clat] },
        // Flat copies for bbox queries — updateOne skips the pre-save hook,
        // so they are written here in lockstep.
        'home.lng': clng,
        'home.lat': clat,
        'home.updatedAt': now,
      },
    });
    home = update.matchedCount > 0
      ? {
          city: place.city || '',
          country: place.country || '',
          label: place.label || place.city || '',
        }
      : profile.home || {};
  }

  // A stale request that raced an opt-out matched nothing — report it
  // exactly like a hidden member instead of returning a false success.
  if (!update.matchedCount) {
    throw err(ForbiddenError, 'Nearby visibility is off', 'PRESENCE_DISABLED');
  }

  res.status(200).json({
    success: true,
    published: true,
    home: { city: home.city || '', country: home.country || '', label: home.label || '' },
  });
});

/* ------------------------------------------------------------------ *
 *  People                                                            *
 * ------------------------------------------------------------------ */

const AROUND_MINUTES = { min: 15, max: 180 };

// @route PUT /api/open-network/around  { openTo, note?, minutes? } — "open to coffee for the next hour"
const setAround = asyncHandler(async (req, res) => {
  const profile = req.openNetworkProfile;
  if (!isDiscoverable(profile) || !profile.home?.point?.coordinates?.length) {
    throw err(ForbiddenError, 'Turn on nearby visibility first', 'PRESENCE_DISABLED');
  }
  const { openTo, note = '', minutes = 60 } = req.body || {};
  if (!OPEN_TO.includes(openTo)) throw err(BadRequestError, `openTo must be one of: ${OPEN_TO.join(', ')}`, 'BAD_OPEN_TO');
  if (!Number.isFinite(minutes) || minutes < AROUND_MINUTES.min || minutes > AROUND_MINUTES.max) {
    throw err(BadRequestError, 'minutes must be from 15 to 180', 'VALIDATION');
  }
  profile.around = {
    openTo, note: String(note).trim().slice(0, 60), until: new Date(Date.now() + minutes * 60 * 1000), yesTo: [],
  };
  profile.lastActiveAt = new Date();
  await profile.save();
  res.status(200).json({ success: true, around: aroundOf(profile) });
});

// @route DELETE /api/open-network/around
const clearAround = asyncHandler(async (req, res) => {
  req.openNetworkProfile.around = { openTo: null, note: '', until: null, yesTo: [] };
  await req.openNetworkProfile.save();
  res.status(200).json({ success: true, around: null });
});

// @route POST /api/open-network/around/:userId/yes — a private yes; only a yes from both connects them
const sayYes = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const otherId = String(req.params.userId);
  if (!aroundOf(req.openNetworkProfile)) throw err(BadRequestError, 'Say what you are open to first', 'NOT_AROUND', 409);
  await requireAvailablePeer(userId, otherId, req.user._id);
  const other = await OpenNetworkProfile.findOne({ userId: otherId }).lean();
  if (otherId === userId || !aroundOf(other)) throw err(NotFoundError, 'They are no longer around', 'NOT_AROUND');

  await OpenNetworkProfile.updateOne({ userId }, { $addToSet: { 'around.yesTo': otherId } });
  // Read again after writing, so two people saying yes at the same moment still find each other.
  const theirs = await OpenNetworkProfile.findOne({ userId: otherId }).select('around').lean();
  if (!theirs.around.yesTo.includes(userId)) return res.status(200).json({ success: true, matched: false });

  const existing = await OpenConnection.findOne({ pairKey: pairKey(userId, otherId) }).select('status').lean();
  const conn = await ensureFriendConnection(userId, otherId);
  const chat = await OpenChat.findOrCreate(userId, otherId, conn._id);
  if (existing?.status !== 'accepted') {
    const people = await User.find({ userId: { $in: [userId, otherId] } }).select('userId name profileImage').lean();
    const find = (id) => people.find((p) => p.userId === id) || { userId: id };
    const action = { screen: 'OpenChat', params: { chatId: String(chat._id) } };
    void friendlyPush({ toUserId: otherId, from: find(userId), kind: 'around', action });
    void friendlyPush({ toUserId: userId, from: find(otherId), kind: 'around', action });
  }
  return res.status(200).json({ success: true, matched: true, chatId: String(chat._id) });
});

/** Shared batch hydration for a page of profiles → PersonSummary[]. */
const hydratePeople = async (rows, viewerId, viewerProfile, ctx) => {
  const ids = rows.map((p) => p.userId);
  const [users, connections, rippleCounts] = await Promise.all([
    ids.length
      ? User.find({ userId: { $in: ids } }).select('userId name profileImage').lean()
      : [],
    ids.length
      ? OpenConnection.find({ pairKey: { $in: ids.map((id) => pairKey(viewerId, id)) } }).lean()
      : [],
    ids.length
      ? Ripple.aggregate([
          {
            $match: {
              $and: [
                buildVisibilityFilter(viewerId, ctx),
                { hostUserId: { $in: ids } },
                { lifecycle: { $in: DISCOVERABLE_LIFECYCLES } },
              ],
            },
          },
          { $group: { _id: '$hostUserId', n: { $sum: 1 } } },
        ])
      : [],
  ]);
  const userById = {};
  users.forEach((u) => {
    userById[u.userId] = u;
  });
  const connByPair = {};
  connections.forEach((c) => {
    connByPair[c.pairKey] = c;
  });
  const rippleCountById = {};
  rippleCounts.forEach((r) => {
    rippleCountById[r._id] = r.n;
  });

  return rows.map((p) => {
    const conn = connByPair[pairKey(viewerId, p.userId)];
    // Syncup friends count as connected even without an OpenConnection row.
    const isFriend = ctx.friendIds.has(p.userId);
    const connection =
      conn?.status === 'accepted' || isFriend
        ? 'connected'
        : conn?.status === 'pending'
          ? conn.requesterId === viewerId
            ? 'outgoing'
            : 'incoming'
          : 'none';
    return toPersonSummary(p, userById[p.userId], {
      viewerInterests: viewerProfile?.persona?.interests,
      distanceKm:
        Number.isFinite(p.distMeters) ? p.distMeters / 1000 : null,
      connection,
      connectionId: conn ? String(conn._id) : null,
      isFriend,
      activeRippleCount: rippleCountById[p.userId] || 0,
      viewerIsAround: !!aroundOf(viewerProfile),
      saidYes: !!aroundOf(viewerProfile) && viewerProfile.around.yesTo.includes(p.userId),
    });
  });
};

// @route GET /api/open-network/people
const listPeople = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const myProfile = req.openNetworkProfile;
  const ctx = await getViewerContext(userId, req.user._id);

  // Origin: a coarsened query point, else the viewer's coarse home anchor —
  // but only when the viewer's own consent is current. Legacy rows can still
  // carry a home anchor they never opted into; it must not power browsing.
  // The home fallback applies only when NEITHER coordinate was supplied —
  // a half/invalid point is a client bug and must surface as BAD_LOCATION,
  // not silently browse around the anchor.
  let origin = null;
  const qlng = strictCoord(req.query.lng);
  const qlat = strictCoord(req.query.lat);
  const lngGiven = req.query.lng !== undefined && req.query.lng !== '';
  const latGiven = req.query.lat !== undefined && req.query.lat !== '';
  if (lngGiven || latGiven) {
    if (
      qlng === null || qlat === null ||
      Math.abs(qlng) > 180 || Math.abs(qlat) > 90
    ) {
      throw err(
        BadRequestError,
        'lng and lat must both be numbers in range when supplied',
        'BAD_LOCATION',
      );
    }
    origin = coarsenPoint(qlng, qlat);
  } else if (
    isDiscoverable(myProfile) &&
    myProfile.home?.point?.coordinates?.length === 2
  ) {
    origin = myProfile.home.point.coordinates;
  }
  if (!origin) {
    throw err(
      BadRequestError,
      'A location is required — pass lng+lat or set presence first',
      'LOCATION_REQUIRED',
    );
  }

  const radiusKm = Math.min(Math.max(num(req.query.radiusKm) ?? 50, 1), 300);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const sort = req.query.sort === 'shared' ? 'shared' : 'distance';

  const openTo = String(req.query.openTo || '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => OPEN_TO.includes(v));
  const interest = String(req.query.interest || '').trim().toLowerCase();

  const query = {
    joined: true,
    ...DISCOVERY_FILTER,
    // blockedIds covers both directions (I blocked them / they blocked me).
    userId: { $ne: userId, $nin: [...ctx.blockedIds] },
    lastActiveAt: { $gte: new Date(Date.now() - PEOPLE_ACTIVITY_WINDOW_MS) },
    'home.point': { $exists: true },
  };
  if (openTo.length) query['persona.openTo'] = { $in: openTo };
  if (interest) query['persona.interests'] = interest;
  if (req.query.around === '1') {
    // Only people who are around themselves can look.
    if (!aroundOf(myProfile)) return res.status(200).json({ success: true, people: [], nextOffset: null });
    query['around.until'] = { $gt: new Date() };
  }

  // 'shared' ranks the nearest 200 by shared-interests-then-distance;
  // 'distance' is the geo order as returned.
  const windowSize = sort === 'shared' ? 200 : offset + limit + 1;
  const rows = await OpenNetworkProfile.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: origin },
        distanceField: 'distMeters',
        maxDistance: radiusKm * 1000,
        spherical: true,
        query,
      },
    },
    // One area is one snapped distance, so whoever was active last comes first.
    { $sort: { distMeters: 1, lastActiveAt: -1, _id: 1 } },
    { $limit: windowSize },
  ]);

  let pageRows;
  let nextOffset = null;
  if (sort === 'shared') {
    const mine = new Set(myProfile.persona?.interests || []);
    rows.forEach((r) => {
      r._sharedCount = (r.persona?.interests || []).filter((i) => mine.has(i)).length;
    });
    rows.sort((a, b) => b._sharedCount - a._sharedCount || a.distMeters - b.distMeters);
    pageRows = rows.slice(offset, offset + limit);
    if (rows.length > offset + limit) nextOffset = offset + limit;
  } else {
    pageRows = rows.slice(offset, offset + limit);
    if (rows.length > offset + limit) nextOffset = offset + limit;
  }

  const people = await hydratePeople(pageRows, userId, myProfile, ctx);
  res.status(200).json({ success: true, people, nextOffset });
});

// @route GET /api/open-network/people/heat — city-level aggregates only
const peopleHeat = asyncHandler(async (req, res) => {
  const swLng = num(req.query.swLng);
  const swLat = num(req.query.swLat);
  const neLng = num(req.query.neLng);
  const neLat = num(req.query.neLat);
  if ([swLng, swLat, neLng, neLat].some((v) => v === null)) {
    throw err(
      BadRequestError,
      'swLng, swLat, neLng and neLat are required numbers',
      'BAD_VIEWPORT',
    );
  }

  const boxes = normalizeBbox({ swLng, swLat, neLng, neLat });
  // Blocked members must never appear on the heat map — a count that
  // silently includes someone who blocked the viewer is still a leak.
  const ctx = await getViewerContext(req.user.userId, req.user._id);
  // Flat numeric ranges on home.lng/home.lat — $geoWithin $box is a
  // legacy-coordinate operator and does not reliably match GeoJSON
  // (mirrors the viewport path's bboxOr on Ripple.lng/lat).
  const cells = await OpenNetworkProfile.aggregate([
    {
      $match: {
        joined: true,
        ...DISCOVERY_FILTER,
        userId: { $nin: [...ctx.blockedIds] },
        lastActiveAt: { $gte: new Date(Date.now() - PEOPLE_ACTIVITY_WINDOW_MS) },
        'home.cityKey': { $ne: '' },
        $or: boxes.map((b) => ({
          'home.lng': { $gte: b.swLng, $lte: b.neLng },
          'home.lat': { $gte: b.swLat, $lte: b.neLat },
        })),
      },
    },
    {
      $group: {
        _id: '$home.cityKey',
        count: { $sum: 1 },
        lng: { $avg: '$home.lng' },
        lat: { $avg: '$home.lat' },
        city: { $first: '$home.city' },
        country: { $first: '$home.country' },
      },
    },
    // Privacy floor — same rule as the globe's ripple clusters.
    { $match: { count: { $gte: HEAT_MIN_COUNT } } },
    { $sort: { count: -1 } },
    { $limit: 500 },
  ]);

  res.status(200).json({
    success: true,
    cells: cells.map((c) => ({
      cityKey: c._id,
      label: [c.city, c.country].filter(Boolean).join(', '),
      coordinates: { lng: c.lng, lat: c.lat },
      count: c.count,
    })),
  });
});

// @route GET /api/open-network/people/:userId — person detail
const getPerson = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const targetId = String(req.params.userId);
  const isSelf = targetId === userId;
  const ctx = await getViewerContext(userId, req.user._id);

  const [profile, user, connection] = await Promise.all([
    OpenNetworkProfile.findOne({ userId: targetId }).lean(),
    User.findOne({ userId: targetId }).select('userId name profileImage').lean(),
    isSelf
      ? null
      : OpenConnection.findOne({ pairKey: pairKey(userId, targetId) }).lean(),
  ]);

  const connected = connection?.status === 'accepted';
  // Syncup friends bypass discoverability and read as connected.
  const isFriend = !isSelf && ctx.friendIds.has(targetId);
  if (!profile?.joined || (!isSelf && ctx.blockedIds.has(targetId))) {
    throw err(NotFoundError, 'Person not found', 'PERSON_NOT_FOUND');
  }
  // A pending request opens the profile both ways: it is where you accept it.
  const reachable =
    isSelf || connected || isFriend || connection?.status === 'pending' || isDiscoverable(profile);
  if (!reachable && !(await sharesContext(userId, targetId, ctx))) {
    throw err(NotFoundError, 'Person not found', 'PERSON_NOT_FOUND');
  }

  // Ripples where BOTH users are host or an approved non-follower member.
  const [myRippleIds, theirRippleIds] = await Promise.all([
    Promise.all([
      Ripple.distinct('_id', { hostUserId: userId }),
      Rippler.distinct('rippleId', { userId, status: 'approved', role: { $ne: 'follower' } }),
    ]).then(([a, b]) => new Set([...a.map(String), ...b.map(String)])),
    Promise.all([
      Ripple.distinct('_id', { hostUserId: targetId }),
      Rippler.distinct('rippleId', { userId: targetId, status: 'approved', role: { $ne: 'follower' } }),
    ]).then(([a, b]) => new Set([...a.map(String), ...b.map(String)])),
  ]);
  const sharedRipplesCount = [...myRippleIds].filter((id) => theirRippleIds.has(id)).length;

  const hostedByThem = [buildVisibilityFilter(userId, ctx), { hostUserId: targetId }];
  const [recent, activeRippleCount] = await Promise.all([
    Ripple.find({ $and: [...hostedByThem, { lifecycle: { $in: [...DISCOVERABLE_LIFECYCLES, 'memory'] } }] })
      .sort({ createdAt: -1 })
      .limit(6)
      .lean(),
    Ripple.countDocuments({ $and: [...hostedByThem, { lifecycle: { $in: DISCOVERABLE_LIFECYCLES } }] }),
  ]);
  const extras = await hydrateSummaryExtras(recent, userId);

  const person = toPersonSummary(profile, user, {
    viewerInterests: req.openNetworkProfile?.persona?.interests,
    connection: connected || isFriend
      ? 'connected'
      : connection?.status === 'pending'
        ? connection.requesterId === userId
          ? 'outgoing'
          : 'incoming'
        : 'none',
    connectionId: connection ? String(connection._id) : null,
    isFriend,
    activeRippleCount,
  });

  res.status(200).json({
    success: true,
    person: {
      ...person,
      bio: profile.persona?.bio || '',
      reputation: {
        hostScore: profile.reputation?.hostScore ?? null,
        hostCount: profile.reputation?.hostCount ?? 0,
      },
      recentRipples: recent.map((r) => toRippleSummary(r, extras(r))),
      sharedRipplesCount,
      connectedAt: connection?.acceptedAt
        ? new Date(connection.acceptedAt).toISOString()
        : null,
      isSelf,
    },
  });
});

/* ------------------------------------------------------------------ *
 *  Connections                                                       *
 * ------------------------------------------------------------------ */

/** Can this viewer see the Ripple? Gates any Ripple reference shown to someone else. */
const canViewRipple = async (rippleId, ctx, userId) => {
  const ripple = await Ripple.findById(rippleId).lean();
  if (!ripple) return false;
  const member = await Rippler.findOne({ rippleId, userId }).lean();
  return canView(ripple, member, ctx, userId);
};

/**
 * Syncup friends get an implicit accepted ON connection — no request, no
 * notification. Finds the pair row or creates it accepted; upgrades a
 * non-accepted row in place. Returns the (saved) OpenConnection doc.
 */
const ensureFriendConnection = async (aId, bId) => {
  const pk = pairKey(aId, bId);
  let conn = await OpenConnection.findOne({ pairKey: pk });
  if (!conn) {
    try {
      const now = new Date();
      conn = await OpenConnection.create({
        requesterId: aId,
        recipientId: bId,
        pairKey: pk,
        status: 'accepted',
        note: '',
        requestedAt: now,
        respondedAt: now,
        acceptedAt: now,
      });
    } catch (e) {
      // A concurrent implicit accept raced the unique pairKey — the other
      // write already created the row.
      if (e?.code === 11000) {
        conn = await OpenConnection.findOne({ pairKey: pk });
      } else {
        throw e;
      }
    }
  }
  if (conn.status !== 'accepted') {
    conn.status = 'accepted';
    conn.respondedAt = new Date();
    conn.acceptedAt = new Date();
    await conn.save();
  }
  return conn;
};

/** Accept a pending connection + open the chat + notify the requester. */
const acceptConnection = async (conn) => {
  conn.status = 'accepted';
  conn.acceptedAt = new Date();
  await conn.save();
  const chat = await OpenChat.findOrCreate(conn.requesterId, conn.recipientId, conn._id);
  // An archived chat re-opens for both sides on (re)connection.
  if (chat.archivedBy?.length) {
    await OpenChat.updateOne({ _id: chat._id }, { $set: { archivedBy: [] } });
  }

  const [requesterProfile, requesterUser, accepterProfile, accepterUser] =
    await Promise.all([
      OpenNetworkProfile.findOne({ userId: conn.requesterId }).lean(),
      User.findOne({ userId: conn.requesterId }).select('userId name profileImage').lean(),
      OpenNetworkProfile.findOne({ userId: conn.recipientId }).lean(),
      User.findOne({ userId: conn.recipientId }).select('userId name profileImage').lean(),
    ]);
  await notifyUser({
    toUserId: conn.requesterId,
    fromUserId: conn.recipientId,
    type: 'on_connect_accepted',
    socketEvent: 'open-network:connection',
    title: 'Connection accepted',
    message: `${accepterUser?.name || 'Someone'} accepted your connection`,
    avatar: accepterUser?.profileImage || undefined,
    data: {
      kind: 'accepted',
      actorName: accepterUser?.name || 'Someone',
      connectionId: String(conn._id),
      connection: toConnectionDto(
        conn,
        toPersonMini(accepterProfile, accepterUser),
      ),
    },
  });
  return { conn, chat, requesterProfile, requesterUser };
};

// @route POST /api/open-network/connections — send a connect request
const createConnection = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const toUserId = String(req.body.toUserId || '');
  const note = String(req.body.note || '').trim().slice(0, 150);
  const rippleId = mongoose.Types.ObjectId.isValid(req.body.rippleId)
    ? req.body.rippleId
    : null;

  if (!toUserId) {
    throw err(BadRequestError, 'toUserId is required', 'VALIDATION');
  }
  if (toUserId === userId) {
    throw err(BadRequestError, 'You cannot connect with yourself', 'VALIDATION');
  }

  const [targetProfile, ctx, targetUser] = await Promise.all([
    OpenNetworkProfile.findOne({ userId: toUserId }).lean(),
    getViewerContext(userId, req.user._id),
    User.findOne({ userId: toUserId }).select('userId name profileImage').lean(),
  ]);
  if (!targetProfile?.joined || ctx.blockedIds.has(toUserId)) {
    throw err(NotFoundError, 'Person not found', 'PERSON_NOT_FOUND');
  }
  const targetMini = () => toPersonMini(targetProfile, targetUser);

  // Syncup friends skip the request flow entirely — implicit accept + chat,
  // and they bypass the discoverable/sharesContext gate. No notification: the
  // pair are already friends, so there is nothing to announce.
  if (ctx.friendIds.has(toUserId)) {
    const friendConn = await ensureFriendConnection(userId, toUserId);
    const friendChat = await OpenChat.findOrCreate(userId, toUserId, friendConn._id);
    return res.status(200).json({
      success: true,
      accepted: true,
      connection: toConnectionDto(friendConn, targetMini()),
      chatId: String(friendChat._id),
    });
  }

  // Same gate as getPerson, so a profile that opens can also be connected with.
  if (!isDiscoverable(targetProfile) && !(await sharesContext(userId, toUserId, ctx))) {
    throw err(NotFoundError, 'Person not found', 'PERSON_NOT_FOUND');
  }

  // The recipient sees this Ripple's title, so only keep a reference the
  // requester could view themselves.
  const contextRippleId =
    rippleId && (await canViewRipple(rippleId, ctx, userId)) ? rippleId : null;

  const pk = pairKey(userId, toUserId);
  let conn = await OpenConnection.findOne({ pairKey: pk });

  if (conn?.status === 'accepted') {
    return res.status(200).json({ success: true, idempotent: true, connection: toConnectionDto(conn, targetMini()) });
  }
  if (conn?.status === 'pending' && conn.requesterId === userId) {
    return res.status(200).json({ success: true, idempotent: true, connection: toConnectionDto(conn, targetMini()) });
  }
  if (conn?.status === 'pending' && conn.requesterId === toUserId) {
    // They already asked — my "request" is really an acceptance.
    const accepted = await acceptConnection(conn);
    return res.status(200).json({
      success: true,
      accepted: true,
      connection: toConnectionDto(accepted.conn, targetMini()),
      chatId: String(accepted.chat._id),
    });
  }
  if (
    conn?.status === 'declined' &&
    conn.requesterId === userId && // the person who said no may change their mind any time
    conn.respondedAt &&
    Date.now() - new Date(conn.respondedAt).getTime() < CONNECT_COOLDOWN_MS
  ) {
    throw err(
      BadRequestError,
      'This connection was declined recently — try again later',
      'CONNECT_COOLDOWN',
      429,
    );
  }

  // ≤25 new/reset requests per requester per rolling 24h.
  const recentRequests = await OpenConnection.countDocuments({
    requesterId: userId,
    requestedAt: { $gte: new Date(Date.now() - DAY_MS) },
  });
  if (recentRequests >= CONNECT_RATE_LIMIT) {
    throw err(
      BadRequestError,
      'Too many connection requests — try again later',
      'CONNECT_RATE_LIMITED',
      429,
    );
  }

  if (conn) {
    // declined-past-cooldown / withdrawn / removed — reset to a fresh request.
    conn.requesterId = userId;
    conn.recipientId = toUserId;
    conn.status = 'pending';
    conn.note = note;
    conn.contextRippleId = contextRippleId;
    conn.requestedAt = new Date();
    conn.respondedAt = null;
    conn.acceptedAt = null;
    await conn.save();
  } else {
    try {
      conn = await OpenConnection.create({
        requesterId: userId,
        recipientId: toUserId,
        pairKey: pk,
        status: 'pending',
        note,
        contextRippleId,
        requestedAt: new Date(),
      });
    } catch (e) {
      // Concurrent double-send raced the unique pairKey — the other write
      // already created the row, so this request is satisfied idempotently.
      if (e?.code === 11000) {
        const existing = await OpenConnection.findOne({ pairKey: pk }).lean();
        return res.status(200).json({
          success: true,
          idempotent: true,
          connection: existing ? toConnectionDto(existing, targetMini()) : null,
        });
      }
      throw e;
    }
  }

  const [myProfile, me, contextRipple] = await Promise.all([
    OpenNetworkProfile.findOne({ userId }).lean(),
    User.findOne({ userId }).select('userId name profileImage').lean(),
    contextRippleId ? Ripple.findById(contextRippleId).select('title').lean() : null,
  ]);
  const dto = toConnectionDto(conn, toPersonMini(myProfile, me), contextRipple?.title || null);
  await notifyUser({
    toUserId,
    fromUserId: userId,
    type: 'on_connect_request',
    socketEvent: 'open-network:connection',
    title: 'New connection request',
    message: `${me?.name || 'Someone'} wants to connect on Open Network`,
    avatar: me?.profileImage || undefined,
    data: { kind: 'request', actorName: me?.name || 'Someone', connection: dto },
  });

  // The response DTO describes the person the requester just asked — the
  // notify DTO above describes the requester (as seen by the recipient).
  res.status(201).json({ success: true, connection: toConnectionDto(conn, targetMini()) });
});

// @route GET /api/open-network/connections?status=incoming|outgoing|accepted
const listConnections = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const status = String(req.query.status || 'incoming');
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);

  const blocked = [...(await getViewerContext(userId, req.user._id)).blockedIds];
  const query =
    status === 'incoming'
      ? { recipientId: userId, status: 'pending', requesterId: { $nin: blocked } }
      : status === 'outgoing'
        ? { requesterId: userId, status: 'pending' }
        : { $or: [{ requesterId: userId }, { recipientId: userId }], status: 'accepted' };

  const rows = await OpenConnection.find(query)
    .sort({ updatedAt: -1 })
    .skip(offset)
    .limit(limit + 1)
    .lean();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const otherIds = page.map((c) => (c.requesterId === userId ? c.recipientId : c.requesterId));
  const rippleIds = page.map((c) => c.contextRippleId).filter(Boolean);
  const [profiles, users, ripples] = await Promise.all([
    OpenNetworkProfile.find({ userId: { $in: otherIds } }).lean(),
    User.find({ userId: { $in: otherIds } }).select('userId name profileImage').lean(),
    rippleIds.length ? Ripple.find({ _id: { $in: rippleIds } }).select('title').lean() : [],
  ]);
  const profileById = {};
  profiles.forEach((p) => {
    profileById[p.userId] = p;
  });
  const userById = {};
  users.forEach((u) => {
    userById[u.userId] = u;
  });
  const rippleTitleById = {};
  ripples.forEach((r) => {
    rippleTitleById[String(r._id)] = r.title;
  });

  res.status(200).json({
    success: true,
    connections: page.map((c) => {
      const otherId = c.requesterId === userId ? c.recipientId : c.requesterId;
      return toConnectionDto(
        c,
        miniOf(otherId, profileById[otherId], userById[otherId]),
        c.contextRippleId ? rippleTitleById[String(c.contextRippleId)] || null : null,
      );
    }),
    nextOffset: hasMore ? offset + limit : null,
  });
});

/** Connection DTO from the viewer's side — the other party is hydrated. */
const connectionReply = async (conn, viewerId) => {
  const otherId = conn.requesterId === viewerId ? conn.recipientId : conn.requesterId;
  const [profile, user] = await Promise.all([
    OpenNetworkProfile.findOne({ userId: otherId }).lean(),
    User.findOne({ userId: otherId }).select('userId name profileImage').lean(),
  ]);
  return toConnectionDto(conn, miniOf(otherId, profile, user));
};

const loadConnection = async (req) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    throw err(NotFoundError, 'Connection not found', 'CONNECTION_NOT_FOUND');
  }
  const conn = await OpenConnection.findById(req.params.id);
  if (!conn || (conn.requesterId !== req.user.userId && conn.recipientId !== req.user.userId)) {
    throw err(NotFoundError, 'Connection not found', 'CONNECTION_NOT_FOUND');
  }
  return conn;
};

// @route POST /api/open-network/connections/:id/accept
const acceptConnectionEndpoint = asyncHandler(async (req, res) => {
  const conn = await loadConnection(req);
  if (conn.recipientId !== req.user.userId) {
    throw err(ForbiddenError, 'Only the recipient can accept', 'FORBIDDEN');
  }
  // Accepting after the peer left or a block landed must not open a chat or
  // fire a notification — gate every path that writes/accepts.
  const otherId = conn.requesterId === req.user.userId ? conn.recipientId : conn.requesterId;
  await requireAvailablePeer(req.user.userId, otherId, req.user._id);
  if (conn.status === 'accepted') {
    const chat = await OpenChat.findOrCreate(conn.requesterId, conn.recipientId, conn._id);
    return res.status(200).json({
      success: true,
      connection: await connectionReply(conn, req.user.userId),
      chatId: String(chat._id),
    });
  }
  if (conn.status !== 'pending') {
    throw err(BadRequestError, 'This request is no longer pending', 'NOT_PENDING');
  }
  const { conn: saved, chat } = await acceptConnection(conn);
  res.status(200).json({
    success: true,
    connection: await connectionReply(saved, req.user.userId),
    chatId: String(chat._id),
  });
});

// @route POST /api/open-network/connections/:id/decline
const declineConnection = asyncHandler(async (req, res) => {
  const conn = await loadConnection(req);
  if (conn.recipientId !== req.user.userId) {
    throw err(ForbiddenError, 'Only the recipient can decline', 'FORBIDDEN');
  }
  if (conn.status !== 'pending') {
    throw err(BadRequestError, 'This request is no longer pending', 'NOT_PENDING');
  }
  conn.status = 'declined';
  conn.respondedAt = new Date();
  await conn.save();
  res.status(200).json({ success: true, connection: await connectionReply(conn, req.user.userId) });
});

// @route POST /api/open-network/connections/:id/withdraw
const withdrawConnection = asyncHandler(async (req, res) => {
  const conn = await loadConnection(req);
  if (conn.requesterId !== req.user.userId) {
    throw err(ForbiddenError, 'Only the requester can withdraw', 'FORBIDDEN');
  }
  if (conn.status !== 'pending') {
    throw err(BadRequestError, 'This request is no longer pending', 'NOT_PENDING');
  }
  conn.status = 'withdrawn';
  conn.respondedAt = new Date();
  await conn.save();
  res.status(200).json({ success: true, connection: await connectionReply(conn, req.user.userId) });
});

// @route DELETE /api/open-network/connections/:id — remove an accepted link
const removeConnection = asyncHandler(async (req, res) => {
  const conn = await loadConnection(req);
  if (conn.status !== 'accepted') {
    throw err(BadRequestError, 'Only an accepted connection can be removed', 'NOT_CONNECTED');
  }
  conn.status = 'removed';
  conn.respondedAt = new Date();
  await conn.save();
  res.status(200).json({ success: true });
});

/* ------------------------------------------------------------------ *
 *  Chats                                                             *
 * ------------------------------------------------------------------ */

const loadChat = async (req) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    throw err(NotFoundError, 'Chat not found', 'CHAT_NOT_FOUND');
  }
  const chat = await OpenChat.findById(req.params.id);
  if (!chat || !chat.participants.includes(req.user.userId)) {
    throw err(NotFoundError, 'Chat not found', 'CHAT_NOT_FOUND');
  }
  return chat;
};

/** The other participant's userId in a two-person chat. */
const otherParticipant = (chat, userId) => chat.participants.find((p) => p !== userId);

// @route GET /api/open-network/chats
const listChats = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);

  const blocked = [...(await getViewerContext(userId, req.user._id)).blockedIds];
  const rows = await OpenChat.find({ participants: { $eq: userId, $nin: blocked }, archivedBy: { $ne: userId } })
    .sort({ 'lastMessage.at': -1, updatedAt: -1 })
    .skip(offset)
    .limit(limit + 1)
    .lean();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const otherIds = page.map((c) => otherParticipant(c, userId)).filter(Boolean);
  const [profiles, users, connections] = await Promise.all([
    OpenNetworkProfile.find({ userId: { $in: otherIds } }).lean(),
    User.find({ userId: { $in: otherIds } }).select('userId name profileImage').lean(),
    OpenConnection.find({
      pairKey: { $in: otherIds.map((id) => pairKey(userId, id)) },
      status: 'accepted',
    })
      .select('pairKey')
      .lean(),
  ]);
  const profileById = {};
  profiles.forEach((p) => {
    profileById[p.userId] = p;
  });
  const userById = {};
  users.forEach((u) => {
    userById[u.userId] = u;
  });
  const connectedPairs = new Set(connections.map((c) => c.pairKey));

  res.status(200).json({
    success: true,
    chats: page.map((c) => {
      const otherId = otherParticipant(c, userId);
      return toChatSummary(c, miniOf(otherId, profileById[otherId], userById[otherId]), {
        userId,
        connected: connectedPairs.has(pairKey(userId, otherId)),
      });
    }),
    nextOffset: hasMore ? offset + limit : null,
  });
});

// @route GET /api/open-network/chats/with/:userId — chat for an accepted pair
const chatWith = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const otherId = String(req.params.userId);
  // A peer who left or is blocked can never get a new (or re-fetched) chat —
  // the check runs before the connection lookup so the accepted branch can't
  // skip it. Historical reads (listMessages/loadChat) stay untouched.
  const ctx = await requireAvailablePeer(userId, otherId, req.user._id);
  let conn = await OpenConnection.findOne({
    pairKey: pairKey(userId, otherId),
    status: 'accepted',
  }).lean();
  if (!conn) {
    // Syncup friends are implicitly connected — materialize the row on demand.
    if (ctx.friendIds.has(otherId) && !ctx.blockedIds.has(otherId)) {
      conn = await ensureFriendConnection(userId, otherId);
    }
  }
  if (!conn) {
    throw err(ForbiddenError, 'You are not connected with this person', 'NOT_CONNECTED');
  }
  const chat = await OpenChat.findOrCreate(userId, otherId, conn._id);
  if (chat.archivedBy?.includes(userId)) {
    await OpenChat.updateOne({ _id: chat._id }, { $pull: { archivedBy: userId } });
  }
  res.status(200).json({ success: true, chatId: String(chat._id) });
});

// @route GET /api/open-network/chats/:id/messages?before&limit — newest first
const listMessages = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const chat = await loadChat(req);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 50);

  const q = { chatId: chat._id };
  if (req.query.before && mongoose.Types.ObjectId.isValid(req.query.before)) {
    q._id = { $lt: req.query.before };
  }
  const otherId = otherParticipant(chat, userId);
  const [rows, otherProfile, otherUser] = await Promise.all([
    OpenMessage.find(q).sort({ _id: -1 }).limit(limit + 1).lean(),
    OpenNetworkProfile.findOne({ userId: otherId }).lean(),
    User.findOne({ userId: otherId }).select('userId name profileImage').lean(),
  ]);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const otherReadAt = chat.readAt?.get?.(otherId) || chat.readAt?.[otherId] || null;

  res.status(200).json({
    success: true,
    messages: page.map(toMessageDto),
    nextCursor: hasMore ? String(page[page.length - 1]._id) : null,
    otherReadAt: otherReadAt ? new Date(otherReadAt).toISOString() : null,
    muted: !!chat.mutedBy?.includes(userId),
    // A notification tap carries only the chat id; the screen needs the person to name and encrypt to.
    other: miniOf(otherId, otherProfile, otherUser),
  });
});

// @route POST /api/open-network/chats/:id/messages
const sendMessage = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const chat = await loadChat(req);
  const otherId = otherParticipant(chat, userId);

  const ctx = await getViewerContext(userId, req.user._id);
  let [conn, joinedProfiles, me] = await Promise.all([
    OpenConnection.findOne({ pairKey: chat.pairKey, status: 'accepted' }).lean(),
    OpenNetworkProfile.find({ userId: { $in: chat.participants }, joined: true })
      .select('userId')
      .lean(),
    User.findOne({ userId }).select('userId name profileImage').lean(),
  ]);
  if (!conn && ctx.friendIds.has(otherId) && !ctx.blockedIds.has(otherId)) {
    // Syncup friends are implicitly connected — materialize the row on demand.
    conn = await ensureFriendConnection(userId, otherId);
  }
  if (!conn || ctx.blockedIds.has(otherId)) {
    throw err(ForbiddenError, 'You are not connected with this person', 'NOT_CONNECTED');
  }
  if (joinedProfiles.length !== chat.participants.length) {
    throw err(ForbiddenError, 'This person is no longer on Open Network', 'PERSON_UNAVAILABLE');
  }

  const type = String(req.body.type || 'text');
  if (!['text', 'image', 'ripple'].includes(type)) {
    throw err(BadRequestError, 'type must be one of: text, image, ripple', 'VALIDATION');
  }

  // E2EE v2 — the sealed envelope carries body/imageUrl; type, rippleId,
  // rippleSnapshot and clientId stay plaintext (routing/public refs only).
  const e2ee = req.body.e2ee;
  const v2 = isE2eeV2(e2ee);
  if (v2) {
    const envelopeError = validateEnvelope(e2ee, {
      senderId: userId,
      expectedCtx: `open:${chat._id}`,
      allowedUserIds: new Set(chat.participants),
    });
    if (envelopeError) {
      throw err(BadRequestError, `Invalid e2ee envelope: ${envelopeError}`, 'INVALID_ENVELOPE');
    }
  } else if (e2eeOpenEnforced()) {
    throw err(BadRequestError, 'End-to-end encryption is required for open chats', 'E2EE_REQUIRED');
  }

  // Send retries replay the same clientId — return the original message.
  const clientId = req.body.clientId ? String(req.body.clientId) : null;
  if (clientId) {
    const existing = await OpenMessage.findOne({ senderId: userId, clientId }).lean();
    if (existing && String(existing.chatId) === String(chat._id)) {
      return res.status(200).json({ success: true, idempotent: true, message: toMessageDto(existing) });
    }
  }

  const recent = await OpenMessage.countDocuments({
    chatId: chat._id,
    senderId: userId,
    createdAt: { $gte: new Date(Date.now() - CHAT_RATE_WINDOW_MS) },
  });
  if (recent >= CHAT_RATE_LIMIT) {
    throw err(BadRequestError, 'Sending too fast — slow down', 'CHAT_RATE_LIMITED', 429);
  }

  let body = v2 ? '' : String(req.body.body || '').trim();
  let imageUrl = null;
  let rippleId = null;
  let rippleSnapshot = undefined;

  if (v2) {
    // body/imageUrl live inside the envelope — nothing to validate; ripple
    // refs stay plaintext so the shared card still renders.
    if (type === 'ripple') {
      if (!mongoose.Types.ObjectId.isValid(req.body.rippleId)) {
        throw err(BadRequestError, 'rippleId is required', 'VALIDATION');
      }
      const ripple = await Ripple.findById(req.body.rippleId).lean();
      const member = ripple
        ? await Rippler.findOne({ rippleId: ripple._id, userId }).lean()
        : null;
      if (!ripple || !canView(ripple, member, ctx, userId)) {
        throw err(NotFoundError, 'Ripple not found', 'RIPPLE_NOT_FOUND');
      }
      rippleId = ripple._id;
      rippleSnapshot = {
        title: ripple.title,
        coverUrl: ripple.media?.[0]?.url || null,
        kind: ripple.kind || 'ripple',
        placeLabel: ripple.place?.label || '',
      };
    }
  } else if (type === 'text') {
    if (!body || body.length > 2000) {
      throw err(BadRequestError, 'A text message needs 1-2000 characters', 'VALIDATION');
    }
  } else if (type === 'image') {
    imageUrl = String(req.body.imageUrl || '').trim();
    if (!/^https?:\/\//i.test(imageUrl)) {
      throw err(BadRequestError, 'imageUrl must be an http(s) URL', 'VALIDATION');
    }
    body = body.slice(0, 2000);
  } else {
    // 'ripple' — the sender must be able to see the Ripple they share.
    if (!mongoose.Types.ObjectId.isValid(req.body.rippleId)) {
      throw err(BadRequestError, 'rippleId is required', 'VALIDATION');
    }
    const ripple = await Ripple.findById(req.body.rippleId).lean();
    const member = ripple
      ? await Rippler.findOne({ rippleId: ripple._id, userId }).lean()
      : null;
    if (!ripple || !canView(ripple, member, ctx, userId)) {
      throw err(NotFoundError, 'Ripple not found', 'RIPPLE_NOT_FOUND');
    }
    rippleId = ripple._id;
    rippleSnapshot = {
      title: ripple.title,
      coverUrl: ripple.media?.[0]?.url || null,
      kind: ripple.kind || 'ripple',
      placeLabel: ripple.place?.label || '',
    };
    body = body.slice(0, 2000);
  }

  const message = await OpenMessage.create({
    chatId: chat._id,
    senderId: userId,
    type,
    body,
    imageUrl,
    rippleId,
    ...(rippleSnapshot ? { rippleSnapshot } : {}),
    ...(clientId ? { clientId } : {}),
    ...(v2 ? { e2ee: { v: 2, envelope: e2ee.envelope } } : {}),
  });

  const preview = v2
    ? ''
    : type === 'text' ? body : type === 'image' ? '📷 Photo' : rippleSnapshot.title;
  await OpenChat.updateOne(
    { _id: chat._id },
    {
      $set: {
        lastMessage: {
          body: String(preview || '').slice(0, 120),
          type,
          senderId: userId,
          at: message.createdAt,
          ...(v2 ? { lastE2ee: { v: 2, envelope: e2ee.envelope } } : {}),
        },
      },
      $inc: { [`unread.${otherId}`]: 1 },
      // A new message un-archives the chat for both sides.
      $pull: { archivedBy: { $in: chat.participants } },
    },
  );

  const dto = toMessageDto(message);
  try {
    chat.participants.forEach((p) => {
      getSocketManager().broadcastToUser(p, 'open-network:message', {
        chatId: String(chat._id),
        message: dto,
      });
    });
  } catch (e) {
    console.error('❌ [ON CHAT] broadcast failed:', e.message);
  }

  if (!chat.mutedBy?.includes(otherId)) {
    try {
      await notifyUser({
        toUserId: otherId,
        fromUserId: userId,
        type: 'on_message',
        socketEvent: null,
        title: me?.name || 'New message',
        message: 'New message',
        persist: false, // the chat list counts unread; stored notices came back after being read
        avatar: me?.profileImage || undefined,
        data: { chatId: String(chat._id), actorName: me?.name || 'Someone' },
      });
    } catch (e) {
      /* best-effort */
    }
  }

  res.status(201).json({ success: true, message: dto });
});

// @route POST /api/open-network/chats/:id/read — mark the thread read
const markChatRead = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const chat = await loadChat(req);
  const otherId = otherParticipant(chat, userId);
  const now = new Date();
  await OpenChat.updateOne(
    { _id: chat._id },
    { $set: { [`unread.${userId}`]: 0, [`readAt.${userId}`]: now } },
  );
  try {
    getSocketManager().broadcastToUser(otherId, 'open-network:read', {
      chatId: String(chat._id),
      userId,
      readAt: now.toISOString(),
    });
  } catch (e) {
    /* best-effort */
  }
  res.status(200).json({ success: true });
});

// @route POST /api/open-network/chats/:id/mute {muted}
const muteChat = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const chat = await loadChat(req);
  const muted = req.body?.muted !== false;
  await OpenChat.updateOne(
    { _id: chat._id },
    muted ? { $addToSet: { mutedBy: userId } } : { $pull: { mutedBy: userId } },
  );
  res.status(200).json({ success: true, muted });
});

// @route POST /api/open-network/chats/:id/archive
const archiveChat = asyncHandler(async (req, res) => {
  const chat = await loadChat(req);
  await OpenChat.updateOne({ _id: chat._id }, { $addToSet: { archivedBy: req.user.userId } });
  res.status(200).json({ success: true });
});

// @route DELETE /api/open-network/chats/:id/messages/:messageId
const deleteMessage = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const chat = await loadChat(req);
  if (!mongoose.Types.ObjectId.isValid(req.params.messageId)) {
    throw err(NotFoundError, 'Message not found', 'MESSAGE_NOT_FOUND');
  }
  const message = await OpenMessage.findOne({ _id: req.params.messageId, chatId: chat._id });
  if (!message || message.deleted) {
    throw err(NotFoundError, 'Message not found', 'MESSAGE_NOT_FOUND');
  }
  if (message.senderId !== userId) {
    throw err(ForbiddenError, 'Only the sender can delete a message', 'FORBIDDEN');
  }
  if (Date.now() - new Date(message.createdAt).getTime() > MESSAGE_DELETE_WINDOW_MS) {
    throw err(ForbiddenError, 'This message can no longer be deleted', 'DELETE_WINDOW_CLOSED');
  }
  message.deleted = true;
  message.body = '';
  message.imageUrl = null;
  message.set({ e2ee: undefined, rippleSnapshot: undefined });
  await message.save();
  // The inbox preview must not keep the deleted text or envelope — rebuild it
  // from the newest message that is still live (or clear it if none is left).
  const newest = await OpenMessage.findOne({ chatId: chat._id, deleted: { $ne: true } })
    .sort({ _id: -1 })
    .lean();
  await OpenChat.updateOne({ _id: chat._id }, { $set: { lastMessage: chatPreviewOf(newest) } });
  try {
    chat.participants.forEach((p) => {
      getSocketManager().broadcastToUser(p, 'open-network:message:deleted', {
        chatId: String(chat._id),
        messageId: String(message._id),
      });
    });
  } catch (e) {
    /* best-effort */
  }
  res.status(200).json({ success: true, deleted: true });
});

/* ------------------------------------------------------------------ *
 *  Badges                                                            *
 * ------------------------------------------------------------------ */

// @route GET /api/open-network/badges — inbox + request counters
const getBadges = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const blocked = [...(await getViewerContext(userId, req.user._id)).blockedIds];
  const [unreadChats, incomingRequests] = await Promise.all([
    OpenChat.countDocuments({
      participants: { $eq: userId, $nin: blocked },
      archivedBy: { $ne: userId },
      [`unread.${userId}`]: { $gt: 0 },
    }),
    OpenConnection.countDocuments({ recipientId: userId, status: 'pending', requesterId: { $nin: blocked } }),
  ]);
  res.status(200).json({ success: true, unreadChats, incomingRequests });
});

module.exports = {
  setAround,
  clearAround,
  sayYes,
  updatePersona,
  updatePresence,
  listPeople,
  peopleHeat,
  getPerson,
  createConnection,
  listConnections,
  acceptConnectionEndpoint,
  declineConnection,
  withdrawConnection,
  removeConnection,
  listChats,
  chatWith,
  listMessages,
  sendMessage,
  markChatRead,
  muteChat,
  archiveChat,
  deleteMessage,
  getBadges,
};
