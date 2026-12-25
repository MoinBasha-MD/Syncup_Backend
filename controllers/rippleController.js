const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const Ripple = require('../models/Ripple');
const Rippler = require('../models/Rippler');
const RippleSupport = require('../models/RippleSupport');
const Page = require('../models/Page');
const User = require('../models/userModel');
const OpenNetworkProfile = require('../models/OpenNetworkProfile');
const {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} = require('../utils/errorClasses');
const { toRippleSummary, areaOf } = require('../utils/rippleDto');
const { reachToKm, resolvePlace } = require('../services/openNetworkGeo');
const { getViewerContext } = require('../services/openNetworkVisibility');
const { canView } = require('../utils/rippleAccess');
const { sanitizeMedia } = require('../utils/rippleMedia');
const { notifyRippleNearby } = require('../services/openNetworkNotify');
const { defaultExpiresAt } = require('../services/rippleLifecycleService');

const TYPES = ['activity', 'question', 'request', 'plan', 'event', 'interest', 'alert', 'project'];
const KINDS = ['ripple', 'short'];
const REACHES = ['neighborhood', 'city', 'region', 'global', 'online'];
const VISIBILITIES = ['public', 'friends', 'invite', 'page_followers'];
const JOIN_POLICIES = ['open', 'approval', 'invite'];
const DISCOVERABILITIES = ['listed', 'unlisted'];
// Lifecycles in which a Ripple accepts new members — matches JOINABLE in
// rippleParticipationController. 'wrapping' is deliberately excluded: the
// viewer block must never advertise a join the endpoint would reject.
const JOINABLE_LIFECYCLES = ['active', 'scheduled'];

// Spam guard: a brand-new account shouldn't be able to carpet the globe.
const DAILY_RIPPLE_LIMIT = 10;
// Shorts are cheap uploads, so they get their own cap instead of eating the Ripple one.
const DAILY_SHORT_LIMIT = 30;
const MAX_RIPPLE_TITLE = 120;
const MAX_RIPPLE_DESCRIPTION = 2000;
const GLOBAL_REACH_MIN_ACCOUNT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const enumCheck = (value, allowed, field) => {
  if (value !== undefined && value !== null && !allowed.includes(value)) {
    const err = new BadRequestError(`${field} must be one of: ${allowed.join(', ')}`);
    err.code = 'VALIDATION';
    throw err;
  }
};

const MAX_RIPPLE_MEDIA = 10;
const MIX_MODES = ['mix', 'replace', 'mute_original'];

/** Normalize the optional background track. undefined when none was picked. */
const sanitizeMusic = (input) => {
  if (!input || typeof input !== 'object' || !input.trackId) return undefined;
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  return {
    trackId: String(input.trackId),
    title: input.title ? String(input.title).slice(0, 160) : null,
    artist: input.artist ? String(input.artist).slice(0, 160) : null,
    filename: input.filename ? String(input.filename) : null,
    startTime: Math.max(0, num(input.startTime, 0)),
    endTime: Math.max(0, num(input.endTime, 30)),
    volume: Math.min(1, Math.max(0, num(input.volume, 0.7))),
    mixMode: MIX_MODES.includes(input.mixMode) ? input.mixMode : 'mix',
    loop: input.loop !== false,
  };
};

const lifecycleForPublish = (startAt) =>
  startAt && new Date(startAt).getTime() > Date.now() ? 'scheduled' : 'active';

/** The lifecycle job would end such a Ripple within a minute of it being published. */
const endPassedError = () => {
  const err = new BadRequestError('That end time has already passed. Pick a later one.');
  err.code = 'VALIDATION';
  return err;
};

const syncPageRippleVisibility = async (ripple) => {
  if (!ripple.hostPageId) return;
  const page = await Page.findById(ripple.hostPageId).select('isPublic').lean();
  if (!page) return;
  ripple.visibility = page.isPublic === false ? 'page_followers' : 'public';
  ripple.discoverability = page.isPublic === false ? 'unlisted' : 'listed';
};

/** Full detail = summary DTO + the fields only a detail view needs + viewer block. */
const toRippleDetail = (ripple, viewer, extras = {}) => ({
  ...toRippleSummary(ripple, {
    viewerUserId: viewer.userId,
    exact: ['host', 'cohost', 'rippler'].includes(viewer.relationship),
    ownerAvatar: extras.ownerAvatar ?? null,
    supportedByMe: !!extras.supported,
  }),
  description: ripple.description,
  reach: ripple.reach,
  reachKm: ripple.reachKm,
  visibility: ripple.visibility,
  discoverability: ripple.discoverability,
  joinPolicy: ripple.joinPolicy,
  place: ['host', 'cohost', 'rippler'].includes(viewer.relationship)
    ? ripple.place
    : ripple.place && { ...(ripple.place.toObject?.() ?? ripple.place), label: areaOf(ripple.place) },
  wrapUntil: ripple.wrapUntil ? new Date(ripple.wrapUntil).toISOString() : null,
  media: ripple.media || [],
  music: ripple.music?.trackId ? ripple.music : null,
  settings: ripple.settings,
  // With one or two ratings the average would tell the host who gave which.
  rating: { average: ripple.rating?.count >= 3 ? ripple.rating.average : null, count: ripple.rating?.count || 0 },
  createdAt: ripple.createdAt ? new Date(ripple.createdAt).toISOString() : null,
  updatedAt: ripple.updatedAt ? new Date(ripple.updatedAt).toISOString() : null,
  viewer,
});

/**
 * The viewer block is the single authority on what this user may do —
 * the client must render actions from these flags only.
 */
const buildViewerBlock = (ripple, member, userId, extras = {}) => {
  const isHost = ripple.hostUserId === userId;
  const isShort = ripple.kind === 'short';
  let relationship = 'none';
  if (isHost || member?.role === 'host') relationship = 'host';
  else if (member?.role === 'cohost' && member.status === 'approved') relationship = 'cohost';
  else if (member?.status === 'requested') relationship = 'requested';
  else if (member?.status === 'invited') relationship = 'invited';
  else if (member && ['approved'].includes(member.status)) {
    relationship = member.role === 'follower' ? 'follower' : 'rippler';
  }

  const isFull =
    ripple.capacity != null && (ripple.counts?.ripplers ?? 0) >= ripple.capacity;
  const joinable = JOINABLE_LIFECYCLES.includes(ripple.lifecycle);
  const isParticipant = relationship === 'host' || relationship === 'cohost' || relationship === 'rippler';
  const isManager = relationship === 'host' || relationship === 'cohost';
  const canJoin =
    !isShort &&
    joinable &&
    !isFull &&
    ((relationship === 'none' &&
      (ripple.joinPolicy === 'open' || ripple.joinPolicy === 'approval')) ||
      relationship === 'invited');

  return {
    userId,
    relationship,
    // Shorts have no membership — viewers Support + Comment, never join.
    // An invitee's join accepts the invite regardless of joinPolicy.
    canJoin,
    // Invited viewers are expected to accept-or-decline, not follow.
    canFollow: ripple.durationMode === 'ongoing' ? canJoin : !isShort && joinable && relationship === 'none',
    // Managers can always pull people in; on a public Ripple any approved
    // (non-follower) participant can too. Mirrors canInviteTo in
    // rippleParticipationController.
    canInvite:
      !isShort &&
      joinable &&
      (isManager || (ripple.visibility === 'public' && relationship === 'rippler')),
    // Comments on a Short are open to anyone who can see it while it's live;
    // regular Ripples keep the ripplers-only gate.
    canPostEvent: isShort
      ? ripple.lifecycle === 'active'
      : isParticipant &&
        // The 48h wrapping window is for final memories — same rule as createEvent.
        ['active', 'wrapping'].includes(ripple.lifecycle) &&
        (isManager || !!ripple.settings?.ripplersCanPostEvents),
    canManage: isManager,
    supported: !!extras.supported,
  };
};



// @route POST /api/ripples
const createRipple = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const body = req.body || {};

  // Idempotency-Key: mobile clients retry; a replay returns the original.
  const idempotencyKey = req.get('Idempotency-Key') || req.get('idempotency-key') || null;
  if (idempotencyKey) {
    const existing = await Ripple.findOne({ hostUserId: userId, idempotencyKey });
    if (existing) {
      const member = await Rippler.findOne({ rippleId: existing._id, userId }).lean();
      return res.status(200).json({
        success: true,
        idempotent: true,
        ripple: toRippleDetail(existing, buildViewerBlock(existing, member, userId)),
      });
    }
  }

  enumCheck(body.kind, KINDS, 'kind');
  const kind = body.kind === 'short' ? 'short' : 'ripple';
  enumCheck(body.durationMode, ['timed', 'ongoing'], 'durationMode');
  const durationMode = kind === 'short' ? 'timed' : body.durationMode || 'timed';
  if (durationMode === 'ongoing' && body.expiresAt) {
    const err = new BadRequestError('An ongoing Ripple cannot have an end time');
    err.code = 'VALIDATION';
    throw err;
  }

  const title = String(body.title || '').trim();
  if (title.length < 3 || title.length > 120) {
    const err = new BadRequestError('title must be 3-120 characters');
    err.code = 'VALIDATION';
    throw err;
  }
  enumCheck(body.type, TYPES, 'type');
  // A Short is just an upload — it carries no "kind of Ripple" picker, so the
  // type falls back to 'activity' rather than being required.
  const type = body.type || (kind === 'short' ? 'activity' : null);
  if (!type) {
    const err = new BadRequestError('type is required');
    err.code = 'VALIDATION';
    throw err;
  }
  enumCheck(body.reach, REACHES, 'reach');
  enumCheck(body.visibility, VISIBILITIES, 'visibility');
  enumCheck(body.joinPolicy, JOIN_POLICIES, 'joinPolicy');
  enumCheck(body.discoverability, DISCOVERABILITIES, 'discoverability');
  if (body.visibility === 'page_followers' && !body.hostPageId) {
    const err = new BadRequestError('page_followers visibility requires a Page host');
    err.code = 'VALIDATION';
    throw err;
  }

  let visibility = body.visibility || 'public';
  let discoverability = body.discoverability || 'listed';
  const reach = body.reach || 'city';
  const isOnline = reach === 'online';
  // Strict coordinates: a number or a nonempty numeric string only —
  // booleans, arrays and blank strings all coerce through Number() into
  // plausible values (true→1, []→0, ''→0) and must be rejected. Zero is
  // a valid coordinate and must survive.
  const parseCoord = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  };
  const lng = parseCoord(body.lng);
  const lat = parseCoord(body.lat);
  if (!isOnline && (lng === null || lat === null)) {
    const err = new BadRequestError('lng and lat are required unless reach is online');
    err.code = 'VALIDATION';
    throw err;
  }
  if (!isOnline && (Math.abs(lng) > 180 || Math.abs(lat) > 90)) {
    const err = new BadRequestError('lng must be [-180,180], lat [-90,90]');
    err.code = 'VALIDATION';
    throw err;
  }

  let capacity = null;
  if (body.capacity != null) {
    capacity = Number(body.capacity);
    if (!Number.isInteger(capacity) || capacity < 1) {
      const err = new BadRequestError('capacity must be a positive integer');
      err.code = 'VALIDATION';
      throw err;
    }
  }

  let hostPageId = null;
  let hostName = req.user.name || '';
  let hostIsPage = false;
  if (body.hostPageId) {
    if (!mongoose.Types.ObjectId.isValid(body.hostPageId)) {
      const err = new BadRequestError('hostPageId is not a valid id');
      err.code = 'VALIDATION';
      throw err;
    }
    const page = await Page.findOne({ _id: body.hostPageId, owner: req.user._id }).lean();
    if (!page) {
      const err = new ForbiddenError('You do not own this Page');
      err.code = 'PAGE_NOT_OWNED';
      throw err;
    }
    hostPageId = page._id;
    hostName = page.name || hostName;
    hostIsPage = true;
    visibility = page.isPublic === false ? 'page_followers' : 'public';
    discoverability = page.isPublic === false ? 'unlisted' : 'listed';
  }
  if (hostPageId && isOnline) {
    const err = new BadRequestError('Page-hosted Ripples need a map location');
    err.code = 'VALIDATION';
    throw err;
  }

  // --- Abuse guards ---
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const isShort = kind === 'short';
  const createdRecently = await Ripple.countDocuments({
    hostUserId: userId,
    kind: isShort ? 'short' : { $ne: 'short' },
    createdAt: { $gte: since },
  });
  const dailyLimit = isShort ? DAILY_SHORT_LIMIT : DAILY_RIPPLE_LIMIT;
  if (createdRecently >= dailyLimit) {
    const err = new BadRequestError(
      `You can create at most ${dailyLimit} ${isShort ? 'Shorts' : 'Ripples'} per day`,
    );
    err.code = 'RIPPLE_RATE_LIMITED';
    err.statusCode = 429;
    throw err;
  }

  // Global reach is the highest-blast-radius setting, so it needs an account
  // with some history behind it.
  if (reach === 'global' && req.user.createdAt) {
    const age = Date.now() - new Date(req.user.createdAt).getTime();
    if (age < GLOBAL_REACH_MIN_ACCOUNT_AGE_MS) {
      const err = new BadRequestError(
        'Global reach is available once your account is a week old. Use city reach for now.',
      );
      err.code = 'GLOBAL_REACH_TOO_NEW';
      throw err;
    }
  }

  const place = isOnline
    ? { label: 'Online', neighborhood: '', city: '', state: '', country: '', countryCode: '', cityKey: '' }
    : await resolvePlace(lng, lat);

  const startAt = body.startAt ? new Date(body.startAt) : null;
  const lifecycle = body.publish === true ? lifecycleForPublish(startAt) : 'draft';
  // Published timed Ripples always end. Shorts have no time window, and a
  // draft gets its default at publish time so it can't inherit a stale end.
  const expiresAt = body.expiresAt
    ? new Date(body.expiresAt)
    : kind !== 'short' && durationMode !== 'ongoing' && lifecycle !== 'draft'
      ? defaultExpiresAt(lifecycle === 'scheduled' ? startAt : null)
      : null;
  if (startAt && expiresAt && expiresAt <= startAt) {
    const err = new BadRequestError('expiresAt must be after startAt');
    err.code = 'VALIDATION';
    throw err;
  }
  if (lifecycle !== 'draft' && expiresAt && expiresAt <= new Date()) throw endPassedError();

  const media = sanitizeMedia(body.media, MAX_RIPPLE_MEDIA);
  if (kind === 'short' && media.length === 0) {
    const err = new BadRequestError('A Short needs at least one photo or video');
    err.code = 'VALIDATION';
    throw err;
  }

  const ripple = await Ripple.create({
    hostUserId: userId,
    hostPageId,
    hostName,
    hostIsPage,
    title,
    description: String(body.description || ''),
    type,
    kind,
    durationMode,
    media,
    music: sanitizeMusic(body.music),
    reach,
    reachKm: reachToKm(reach),
    visibility,
    discoverability,
    joinPolicy: body.joinPolicy || 'approval',
    lifecycle,
    location: isOnline ? undefined : { type: 'Point', coordinates: [lng, lat] },
    place,
    // Mapbox geocoding has no timezone; accept the client's IANA zone.
    timezone: typeof body.timezone === 'string' ? body.timezone : null,
    startAt,
    expiresAt,
    wrapUntil: body.wrapUntil ? new Date(body.wrapUntil) : null,
    capacity,
    counts: { ripplers: 1, followers: 0, events: 0, pendingRequests: 0 },
    settings: {
      ripplersCanPostEvents: body.settings?.ripplersCanPostEvents !== false,
      verifiedOnly: body.settings?.verifiedOnly === true,
    },
    idempotencyKey,
  });

  await Rippler.create({
    rippleId: ripple._id,
    userId,
    role: 'host',
    status: 'approved',
    joinedAt: new Date(),
    approvedBy: userId,
  });
  if (hostPageId) await Page.updateOne({ _id: hostPageId }, { $inc: { postCount: 1 } });

  // Track host-side creation rate (cap enforcement is a later milestone).
  await OpenNetworkProfile.updateOne(
    { userId },
    { $inc: { 'limits.ripplesCreatedToday': 1 }, $set: { 'limits.lastCreateAt': new Date() } },
    { upsert: true },
  );

  // Live straight away → alert opted-in nearby members (fire-and-forget).
  if (lifecycle === 'active' || lifecycle === 'scheduled') {
    notifyRippleNearby(ripple);
  }

  const member = await Rippler.findOne({ rippleId: ripple._id, userId }).lean();
  res.status(201).json({
    success: true,
    ripple: toRippleDetail(ripple, buildViewerBlock(ripple, member, userId)),
  });
});

// @route GET /api/ripples/:id
const getRipple = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    const err = new NotFoundError('Ripple not found');
    err.code = 'NOT_FOUND';
    throw err;
  }
  const ripple = await Ripple.findById(req.params.id);
  if (!ripple || (req.query?.excludePageHosted === '1' && (ripple.hostPageId || ripple.hostIsPage))) {
    const err = new NotFoundError('Ripple not found');
    err.code = 'NOT_FOUND';
    throw err;
  }

  const [ctx, member, supportRow, host] = await Promise.all([
    getViewerContext(userId, req.user._id),
    Rippler.findOne({ rippleId: ripple._id, userId }).lean(),
    RippleSupport.findOne({ rippleId: ripple._id, userId }).select('_id').lean(),
    ripple.hostIsPage
      ? Page.findById(ripple.hostPageId).select('profileImage').lean()
      : User.findOne({ userId: ripple.hostUserId }).select('profileImage').lean(),
  ]);

  if (!canView(ripple, member, ctx, userId)) {
    // Deliberately 404, not 403 — existence isn't leaked to non-viewers.
    const err = new NotFoundError('Ripple not found');
    err.code = 'NOT_FOUND';
    throw err;
  }

  res.status(200).json({
    success: true,
    ripple: toRippleDetail(
      ripple,
      buildViewerBlock(ripple, member, userId, { supported: !!supportRow }),
      { ownerAvatar: host?.profileImage || null, supported: !!supportRow },
    ),
  });
});

const EDITABLE_FIELDS = [
  'title',
  'description',
  'capacity',
  'joinPolicy',
  'visibility',
  'discoverability',
  'startAt',
  'expiresAt',
  'wrapUntil',
  'timezone',
  'media',
  'music',
];

// @route PATCH /api/ripples/:id — host/cohost only
const updateRipple = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const body = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    const err = new NotFoundError('Ripple not found');
    err.code = 'NOT_FOUND';
    throw err;
  }
  const ripple = await Ripple.findById(req.params.id);
  if (!ripple) {
    const err = new NotFoundError('Ripple not found');
    err.code = 'NOT_FOUND';
    throw err;
  }

  const member = await Rippler.findOne({ rippleId: ripple._id, userId }).lean();
  const isManager =
    ripple.hostUserId === userId || (member?.status === 'approved' && ['host', 'cohost'].includes(member.role));
  if (!isManager) {
    const err = new ForbiddenError('Only the host or a cohost can edit this Ripple');
    err.code = 'FORBIDDEN';
    throw err;
  }

  if ('lifecycle' in body) {
    const err = new BadRequestError('lifecycle is server-driven and cannot be edited');
    err.code = 'LIFECYCLE_READONLY';
    throw err;
  }
  if (['memory', 'removed'].includes(ripple.lifecycle)) {
    const err = new BadRequestError('A Memory is frozen and can no longer be edited');
    err.code = 'LIFECYCLE_FROZEN';
    err.statusCode = 409;
    throw err;
  }
  if (ripple.lifecycle !== 'draft' && ('reach' in body || 'location' in body || 'lng' in body || 'lat' in body)) {
    const err = new BadRequestError('reach/location can only change while the Ripple is a draft');
    err.code = 'GEO_LOCKED';
    throw err;
  }

  enumCheck(body.joinPolicy, JOIN_POLICIES, 'joinPolicy');
  enumCheck(body.visibility, VISIBILITIES, 'visibility');
  enumCheck(body.discoverability, DISCOVERABILITIES, 'discoverability');
  if (ripple.durationMode === 'ongoing' && body.expiresAt) {
    const err = new BadRequestError('An ongoing Ripple cannot have an end time');
    err.code = 'VALIDATION';
    throw err;
  }
  if (body.visibility === 'page_followers' && !ripple.hostPageId) {
    const err = new BadRequestError('page_followers visibility requires a Page host');
    err.code = 'VALIDATION';
    throw err;
  }

  if (typeof body.title === 'string' && (!body.title.trim() || body.title.length > MAX_RIPPLE_TITLE)) {
    const err = new BadRequestError(`title must be 1-${MAX_RIPPLE_TITLE} characters`);
    err.code = 'VALIDATION';
    throw err;
  }
  if (typeof body.description === 'string' && body.description.length > MAX_RIPPLE_DESCRIPTION) {
    const err = new BadRequestError(`description must be ${MAX_RIPPLE_DESCRIPTION} characters or fewer`);
    err.code = 'VALIDATION';
    throw err;
  }

  for (const field of EDITABLE_FIELDS) {
    if (!(field in body)) continue;
    // A Short has no end; "extending" one (older apps offer it) would give it an end instead.
    if (field === 'expiresAt' && ripple.kind === 'short') continue;
    if (['startAt', 'expiresAt', 'wrapUntil'].includes(field)) {
      ripple[field] = body[field] ? new Date(body[field]) : null;
    } else if (field === 'capacity') {
      if (body.capacity != null && (!Number.isInteger(Number(body.capacity)) || Number(body.capacity) < 1)) {
        const err = new BadRequestError('capacity must be a positive integer or null');
        err.code = 'VALIDATION';
        throw err;
      }
      ripple.capacity = body.capacity == null ? null : Number(body.capacity);
    } else if (field === 'media') {
      ripple.media = sanitizeMedia(body.media, MAX_RIPPLE_MEDIA);
    } else if (field === 'music') {
      ripple.music = sanitizeMusic(body.music);
    } else {
      ripple[field] = body[field];
    }
  }
  if (body.settings && typeof body.settings === 'object') {
    if ('ripplersCanPostEvents' in body.settings) {
      ripple.settings.ripplersCanPostEvents = !!body.settings.ripplersCanPostEvents;
    }
    if ('verifiedOnly' in body.settings) {
      ripple.settings.verifiedOnly = !!body.settings.verifiedOnly;
    }
  }

  if (!ripple.expiresAt && ripple.kind !== 'short' && ripple.durationMode !== 'ongoing' && ['active', 'scheduled'].includes(ripple.lifecycle)) {
    ripple.expiresAt = defaultExpiresAt(ripple.lifecycle === 'scheduled' ? ripple.startAt : null);
  }
  if (
    ('startAt' in body || 'expiresAt' in body) &&
    ripple.startAt && ripple.expiresAt && ripple.expiresAt <= ripple.startAt
  ) {
    const err = new BadRequestError('expiresAt must be after startAt');
    err.code = 'VALIDATION';
    throw err;
  }
  // Not once it has ended: the edit form sends the old end time back with every change.
  if (
    'expiresAt' in body && ['active', 'scheduled'].includes(ripple.lifecycle) &&
    ripple.expiresAt && ripple.expiresAt <= new Date()
  ) throw endPassedError();

  const moved = ripple.isModified('startAt') && ['active', 'scheduled'].includes(ripple.lifecycle);
  await syncPageRippleVisibility(ripple);
  await ripple.save();
  if (moved) await notifyParticipants(ripple, 'ripple:updated', 'The start time has changed', userId);
  res.status(200).json({
    success: true,
    ripple: toRippleDetail(ripple, buildViewerBlock(ripple, member, userId)),
  });
});

// @route POST /api/ripples/:id/publish — draft -> active/scheduled
const publishRipple = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    const err = new NotFoundError('Ripple not found');
    err.code = 'NOT_FOUND';
    throw err;
  }
  const ripple = await Ripple.findById(req.params.id);
  if (!ripple) {
    const err = new NotFoundError('Ripple not found');
    err.code = 'NOT_FOUND';
    throw err;
  }
  const member = await Rippler.findOne({ rippleId: ripple._id, userId }).lean();
  const isManager =
    ripple.hostUserId === userId || (member?.status === 'approved' && ['host', 'cohost'].includes(member.role));
  if (!isManager) {
    const err = new ForbiddenError('Only the host or a cohost can publish this Ripple');
    err.code = 'FORBIDDEN';
    throw err;
  }
  if (ripple.lifecycle !== 'draft') {
    const err = new BadRequestError('Only a draft can be published');
    err.code = 'NOT_DRAFT';
    throw err;
  }
  ripple.lifecycle = lifecycleForPublish(ripple.startAt);
  if (ripple.kind !== 'short' && ripple.durationMode !== 'ongoing' && (!ripple.expiresAt || ripple.expiresAt <= new Date())) {
    ripple.expiresAt = defaultExpiresAt(ripple.lifecycle === 'scheduled' ? ripple.startAt : null);
  }
  await syncPageRippleVisibility(ripple);
  await ripple.save();
  // A draft has no audience until now — alert opted-in nearby members.
  notifyRippleNearby(ripple);
  res.status(200).json({
    success: true,
    ripple: toRippleDetail(ripple, buildViewerBlock(ripple, member, userId)),
  });
});

/**
 * Shared host/cohost guard for lifecycle endpoints. 404 (not 403) when the
 * Ripple doesn't exist or is removed; 403 when it exists but the caller can't
 * manage it.
 */
const loadForLifecycle = async (req) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    const e = new NotFoundError('Ripple not found');
    e.code = 'NOT_FOUND';
    throw e;
  }
  const ripple = await Ripple.findById(req.params.id);
  if (!ripple || ripple.lifecycle === 'removed') {
    const e = new NotFoundError('Ripple not found');
    e.code = 'NOT_FOUND';
    throw e;
  }
  const member = await Rippler.findOne({ rippleId: ripple._id, userId: req.user.userId }).lean();
  const isManager =
    ripple.hostUserId === req.user.userId ||
    (member?.status === 'approved' && ['host', 'cohost'].includes(member.role));
  if (!isManager) {
    const e = new ForbiddenError('Only the host or a cohost can do this');
    e.code = 'FORBIDDEN';
    throw e;
  }
  return { ripple, member };
};

const WRAP_WINDOW_MS = 48 * 60 * 60 * 1000; // 48h grace before a Ripple freezes

// @route POST /api/ripples/:id/end — active -> wrapping (grace) -> memory (cron)
const endRipple = asyncHandler(async (req, res) => {
  const { ripple, member } = await loadForLifecycle(req);
  if (ripple.lifecycle !== 'active' && ripple.lifecycle !== 'scheduled') {
    const e = new BadRequestError('Only an active or scheduled Ripple can be ended');
    e.code = 'NOT_ENDABLE';
    throw e;
  }
  ripple.lifecycle = 'wrapping';
  ripple.wrapUntil = new Date(Date.now() + WRAP_WINDOW_MS);
  await ripple.save();
  await notifyParticipants(ripple, 'ripple:ended', 'It has ended. You can add memories for 48 hours.', req.user.userId);
  res.status(200).json({
    success: true,
    ripple: toRippleDetail(ripple, buildViewerBlock(ripple, member, req.user.userId)),
  });
});

/**
 * Tell everyone who joined that the Ripple changed state.
 * Cancelling previously left participants with no signal at all — they'd only
 * discover it by reopening the Ripple. Best-effort: never fails the request.
 */
const notifyParticipants = async (ripple, event, body, actorId = ripple.hostUserId) => {
  try {
    const rows = await Rippler.find({
      rippleId: ripple._id,
      status: 'approved',
      userId: { $ne: ripple.hostUserId },
    }).select('userId').lean();
    if (!rows.length) return;
    const { broadcastToUser } = require('../socketManager');
    const { dispatchNotification } = require('../services/notificationDispatcher');
    // A push too: these people may be on their way with the app closed.
    rows.filter((r) => r.userId !== actorId).forEach((r) => dispatchNotification({
      toUserId: r.userId, fromUserId: actorId, type: 'ripple_update', category: 'ripple', title: ripple.title, body,
      groupKey: `ripple:${ripple._id}`, action: { screen: 'RippleDetail', params: { rippleId: String(ripple._id) } },
      data: { rippleId: String(ripple._id) },
    }).catch((e) => console.error('❌ [RIPPLE] participant push failed:', e.message)));
    rows.forEach((r) => {
      try {
        broadcastToUser(r.userId, event, {
          rippleId: String(ripple._id),
          title: ripple.title,
          body,
        });
      } catch (e) { /* best-effort per user */ }
    });
  } catch (e) {
    console.error('❌ [RIPPLE] participant notify failed:', e.message);
  }
};

// @route POST /api/ripples/:id/cancel — draft/scheduled/active -> cancelled
const cancelRipple = asyncHandler(async (req, res) => {
  const { ripple, member } = await loadForLifecycle(req);
  if (!['draft', 'scheduled', 'active'].includes(ripple.lifecycle)) {
    const e = new BadRequestError('This Ripple can no longer be cancelled');
    e.code = 'NOT_CANCELLABLE';
    throw e;
  }
  ripple.lifecycle = 'cancelled';
  await ripple.save();
  await notifyParticipants(ripple, 'ripple:cancelled', `"${ripple.title}" was cancelled`, req.user.userId);
  res.status(200).json({
    success: true,
    ripple: toRippleDetail(ripple, buildViewerBlock(ripple, member, req.user.userId)),
  });
});

// @route DELETE /api/ripples/:id — hard-delete drafts only; live ones use cancel
/**
 * Remove every record that belongs to a Ripple.
 *
 * A draft delete used to remove only the Rippler rows and the Ripple itself,
 * orphaning its events, ratings, reports and — worst — leaving a live GroupChat
 * behind with no parent. Every child collection must be cleaned up together.
 * Lazy-required so this module stays loadable without the event/trust models.
 */
const purgeRippleChildren = async (ripple) => {
  const RippleEvent = require('../models/RippleEvent');
  const RippleRating = require('../models/RippleRating');
  const RippleReport = require('../models/RippleReport');
  const RippleInteractor = require('../models/RippleInteractor');
  const GroupChat = require('../models/groupChatModel');
  const GroupMember = require('../models/groupMemberModel');
  const GroupMessage = require('../models/groupMessageModel');

  await RippleEvent.deleteMany({ rippleId: ripple._id });
  await RippleRating.deleteMany({ rippleId: ripple._id });
  await RippleReport.deleteMany({ rippleId: ripple._id });
  await RippleSupport.deleteMany({ rippleId: ripple._id });
  await RippleInteractor.deleteMany({ rippleId: ripple._id });
  await Rippler.deleteMany({ rippleId: ripple._id });

  if (ripple.groupChatId) {
    // Messages must go before the chat that owns them.
    await GroupMessage.deleteMany({ groupId: ripple.groupChatId });
    await GroupMember.deleteMany({ groupId: ripple.groupChatId });
    await GroupChat.deleteOne({ _id: ripple.groupChatId });
  }

  await Ripple.deleteOne({ _id: ripple._id });
  if (ripple.hostPageId) {
    await Page.updateOne(
      { _id: ripple.hostPageId, postCount: { $gt: 0 } },
      { $inc: { postCount: -1 } },
    );
  }
};

// @route DELETE /api/ripples/:id — hard-delete drafts and cancelled Ripples.
// A live one must be ended or cancelled first, and a Memory is kept: it holds
// every participant's replies, ratings and group chat, which a host can't erase.
const deleteRipple = asyncHandler(async (req, res) => {
  const { ripple } = await loadForLifecycle(req);
  if (ripple.lifecycle === 'memory') {
    const e = new BadRequestError('A Memory is kept so every contributor keeps their replies and chat.');
    e.code = 'MEMORY_KEPT';
    e.statusCode = 409;
    throw e;
  }
  if (!['draft', 'cancelled'].includes(ripple.lifecycle)) {
    const e = new BadRequestError(
      'End or cancel this Ripple first — only drafts and closed Ripples can be deleted.',
    );
    e.code = 'NOT_DELETABLE';
    e.statusCode = 409;
    throw e;
  }
  await purgeRippleChildren(ripple);
  res.status(200).json({ success: true, deleted: true });
});

// A source city needs at least this many Ripplers before it gets its own arc.
// Below it, the count folds into `otherCount` — an arc from a city with one
// joiner would pin that individual to a place, which is exactly the inference
// this whole feature must never allow.
const ARC_MIN_COUNT = 3;

// @route GET /api/ripples/:id/arcs — where Ripplers joined from (city-level)
const getRippleArcs = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const ripple = await Ripple.findById(
    mongoose.Types.ObjectId.isValid(req.params.id) ? req.params.id : new mongoose.Types.ObjectId(),
  );
  if (!ripple || ripple.lifecycle === 'removed') {
    const e = new NotFoundError('Ripple not found');
    e.code = 'NOT_FOUND';
    throw e;
  }

  const member = await Rippler.findOne({ rippleId: ripple._id, userId }).lean();
  const ctx = await getViewerContext(userId, req.user._id);
  if (ctx.blockedIds.has(ripple.hostUserId)) {
    const e = new NotFoundError('Ripple not found');
    e.code = 'NOT_FOUND';
    throw e;
  }
  if (!canView(ripple, member, ctx, userId)) {
    const e = new NotFoundError('Ripple not found');
    e.code = 'NOT_FOUND';
    throw e;
  }

  const rows = await Rippler.aggregate([
    {
      $match: {
        rippleId: ripple._id,
        status: 'approved',
        role: { $ne: 'follower' },
        originCityKey: { $type: 'string' },
        originCentroid: { $type: 'array' },
      },
    },
    {
      $group: {
        _id: '$originCityKey',
        count: { $sum: 1 },
        lng: { $avg: { $arrayElemAt: ['$originCentroid', 0] } },
        lat: { $avg: { $arrayElemAt: ['$originCentroid', 1] } },
      },
    },
  ]);

  const hostCityKey = ripple.place?.cityKey || null;
  const arcs = [];
  let otherCount = 0;

  rows.forEach((r) => {
    // No arc from the anchor city to itself.
    if (hostCityKey && r._id === hostCityKey) return;
    if (r.count < ARC_MIN_COUNT) {
      otherCount += r.count;
      return;
    }
    arcs.push({
      cityKey: r._id,
      // cityKey is `${countryCode}:${slug}` — the label is cosmetic.
      label: String(r._id).split(':').slice(1).join(':').replace(/-/g, ' '),
      coordinates: [Number(r.lng.toFixed(4)), Number(r.lat.toFixed(4))],
      count: r.count,
    });
  });

  arcs.sort((a, b) => b.count - a.count);

  res.status(200).json({
    success: true,
    arcs,
    otherCount,
    totalRemote: arcs.reduce((n, a) => n + a.count, 0) + otherCount,
    minimumForArc: ARC_MIN_COUNT,
  });
});

module.exports = {
  createRipple,
  getRipple,
  updateRipple,
  publishRipple,
  endRipple,
  cancelRipple,
  deleteRipple,
  getRippleArcs,
  // Exported so the cascade can be exercised directly in a test.
  purgeRippleChildren,
  // Pure helpers exported for unit tests — not routes.
  _internal: { buildViewerBlock, canView },
};
