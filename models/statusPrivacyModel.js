const mongoose = require('mongoose');
const readableStatus = require('../utils/readableStatus');
const User = require('./userModel');
const Friend = require('./Friend');
const Block = require('./blockModel');
const Group = require('./groupModel');

/**
 * Status Privacy Schema for managing who can see user status
 */
const statusPrivacySchema = mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    statusId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'StatusHistory',
      required: false, // Can be null for default privacy settings
      index: true,
    },
    visibility: {
      type: String,
      enum: ['public', 'contacts_only', 'app_connections_only', 'selected_groups', 'selected_friends', 'custom_list', 'private', 'friends'],
      default: 'contacts_only',
      required: true,
    },
    allowedGroups: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Group',
    }],
    allowedContacts: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    }],
    allowedFriends: [{
      type: String, // Friend userIds from Friend model
    }],
    blockedContacts: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    }],
    locationSharing: {
      enabled: {
        type: Boolean,
        default: true,
      },
      shareWith: {
        type: String,
        enum: ['none', 'groups', 'contacts', 'all'],
        default: 'all',
      },
      allowedGroups: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Group',
      }],
      allowedContacts: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      }],
    },
    isDefault: {
      type: Boolean,
      default: false, // True for user's default privacy settings
      index: true,
    },
    allowPublicDialerLookup: {
      type: Boolean,
      default: false, // Allow non-friends to see status when dialing phone number
    },
  },
  {
    timestamps: true,
  }
);

// Compound indexes for efficient queries
statusPrivacySchema.index({ userId: 1, isDefault: 1 });
statusPrivacySchema.index({ userId: 1, statusId: 1 });
statusPrivacySchema.index({ visibility: 1, userId: 1 });

// Static method to get user's default privacy settings
statusPrivacySchema.statics.getDefaultPrivacySettings = async function(userId) {
  // If userId is a UUID string, find the user first to get MongoDB ObjectId
  let userObjectId = userId;
  
  // Check if userId is a UUID (36 characters with dashes) vs MongoDB ObjectId (24 hex chars)
  if (typeof userId === 'string' && userId.length === 36 && userId.includes('-')) {
    const user = await User.findOne({ userId: userId });
    if (!user) {
      console.log(`User not found for userId: ${userId}`);
      return null;
    }
    userObjectId = user._id;
  }
  
  let defaultSettings = await this.findOne({ userId: userObjectId, isDefault: true });
  
  if (!defaultSettings) {
    // Create default privacy settings if they don't exist
    defaultSettings = await this.create({
      userId: userObjectId,
      visibility: 'contacts_only',
      allowedGroups: [],
      allowedContacts: [],
      allowedFriends: [],
      blockedContacts: [],
      locationSharing: {
        enabled: true,
        shareWith: 'all',
        allowedGroups: [],
        allowedContacts: []
      },
      allowPublicDialerLookup: false,
      isDefault: true,
    });
  }
  
  return defaultSettings;
};

// The person's own choice, or the safe default when it can't be read.
statusPrivacySchema.statics.getPrivacySettings = async function(userId) {
  try {
    const settings = await this.getDefaultPrivacySettings(userId);
    if (settings) return settings;
  } catch (error) {
    console.error('❌ [PRIVACY] Could not read settings, using contacts only:', error.message);
  }
  return { ...DEFAULT_SETTINGS, userId };
};

/* ------------------------------ Who may see a status ------------------------------
 * Every way a status leaves the server asks this file: live updates, snapshots, lists and lookups.
 *
 * The owner decides. "Listed" means the viewer is on the owner's own list, so having the owner's number saved,
 * or sending them a request, shows nothing. A block in either direction always wins, and so does removing someone.
 */
const DEFAULT_SETTINGS = {
  visibility: 'contacts_only', allowedGroups: [], allowedContacts: [], allowedFriends: [], blockedContacts: [],
  locationSharing: { enabled: true, shareWith: 'all', allowedGroups: [], allowedContacts: [] },
};
const NOTHING = { see: false, place: false };
const VIEWER_FIELDS = 'userId phoneNumber';

const idQuery = (id) => (/^[0-9a-f]{24}$/i.test(String(id)) ? { _id: id } : { userId: String(id) });
const pair = (a, b) => `${a}|${b}`;
const lastTen = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const includesViewer = (list, viewer) => (list || []).some(id => String(id) === String(viewer._id) || String(id) === viewer.userId);

const isGroupMember = (group, viewer) => {
  const phone = lastTen(viewer.phoneNumber);
  const samePhone = (value) => phone.length === 10 && lastTen(value) === phone;
  return [String(viewer._id), viewer.userId].includes(String(group.userId)) ||
    (group.admins || []).some(id => String(id) === viewer.userId) ||
    (group.members || []).some(m => m.memberId === viewer.userId || m.userId === viewer.userId || samePhone(m.memberId) || samePhone(m.phoneNumber));
};

const allows = (settings, viewer, { listed, addedInApp, removed, inGroups }) => {
  if (includesViewer(settings.blockedContacts, viewer)) return false;
  if (settings.visibility === 'public') return true;
  if (removed) return false;
  switch (settings.visibility) {
    case 'contacts_only':
    case 'friends': return listed;
    case 'app_connections_only': return addedInApp;
    case 'selected_groups': return inGroups(settings.allowedGroups);
    case 'selected_friends': return includesViewer(settings.allowedFriends, viewer);
    case 'custom_list': return includesViewer([...(settings.allowedContacts || []), ...(settings.allowedFriends || [])], viewer);
    default: return false; // private, and anything unknown
  }
};

const showsPlace = (rule, viewer, inGroups) => {
  if (rule === false || rule?.enabled === false || rule?.shareWith === 'none') return false;
  if (rule?.shareWith === 'groups') return inGroups(rule.allowedGroups);
  if (rule?.shareWith === 'contacts' && rule.allowedContacts?.length) return includesViewer(rule.allowedContacts, viewer);
  return true;
};

/**
 * Loads what the rule needs for all these owners and viewers in one go.
 * Returns (owner, viewer) => { see, place }. Both need `_id` and `userId`.
 */
statusPrivacySchema.statics.accessFor = async function(owners, viewers) {
  const ownerIds = owners.map(owner => owner._id);
  const ownerUuids = owners.map(owner => owner.userId);
  const viewerUuids = viewers.map(viewer => viewer.userId);
  const togetherUuids = owners.flatMap(owner => owner.statusTogether || []);
  const [older, rows, blocks, settings] = await Promise.all([
    User.find({ _id: { $in: ownerIds } }).select('contacts appConnections.userId appConnections.status').lean(),
    Friend.find({ userId: { $in: [...ownerUuids, ...togetherUuids] }, friendUserId: { $in: viewerUuids } })
      .select('userId friendUserId status isDeleted source').lean(),
    Block.find({ $or: [
      { blockerId: { $in: ownerUuids }, blockedUserId: { $in: viewerUuids } },
      { blockerId: { $in: viewerUuids }, blockedUserId: { $in: ownerUuids } },
    ] }).select('blockerId blockedUserId').lean(),
    this.find({ userId: { $in: ownerIds }, isDefault: true }).lean(),
  ]);
  const settingsOf = new Map(settings.map(row => [String(row.userId), row]));
  const groupIds = settings.flatMap(row => [
    ...(row.visibility === 'selected_groups' ? row.allowedGroups || [] : []),
    ...(row.locationSharing?.shareWith === 'groups' ? row.locationSharing.allowedGroups || [] : []),
  ]);
  const groups = groupIds.length ? await Group.find({ _id: { $in: groupIds } }).lean() : [];

  const blocked = new Set(blocks.flatMap(b => [pair(b.blockerId, b.blockedUserId), pair(b.blockedUserId, b.blockerId)]));
  const live = new Map(rows.filter(row => row.status === 'accepted' && !row.isDeleted).map(row => [pair(row.userId, row.friendUserId), row]));
  const ended = new Set(rows.filter(row => row.isDeleted || ['removed', 'blocked'].includes(row.status)).map(row => pair(row.userId, row.friendUserId)));
  // Lists kept before friendships had their own collection.
  const olderOf = new Map(older.map(user => [String(user._id), {
    contacts: new Set((user.contacts || []).map(String)),
    app: new Set((user.appConnections || []).filter(c => !c.status || c.status === 'accepted').map(c => c.userId)),
  }]));

  return (owner, viewer) => {
    if (!owner?.userId || !viewer?.userId) return NOTHING;
    if (owner.userId === viewer.userId) return { see: true, place: true };
    const key = pair(owner.userId, viewer.userId);
    if (blocked.has(key)) return NOTHING;
    const row = live.get(key);
    const removed = !row && ended.has(key);
    const list = olderOf.get(String(owner._id));
    const olderApp = !removed && !!list?.app.has(viewer.userId);
    const inGroups = (ids) => groups.some(group => (ids || []).some(id => String(id) === String(group._id)) && isGroupMember(group, viewer));
    const chosen = settingsOf.get(String(owner._id)) || DEFAULT_SETTINGS;
    const see = allows(chosen, viewer, {
      removed, inGroups,
      listed: !!row || olderApp || (!removed && !!list?.contacts.has(String(viewer._id))),
      addedInApp: (!!row && row.source !== 'device_contact') || olderApp,
    });
    return {
      see, place: see && showsPlace(chosen.locationSharing, viewer, inGroups),
      // Of the people sharing this status, only those the viewer already knows are named.
      together: (owner.statusTogether || []).filter(id => id === viewer.userId || live.has(pair(id, viewer.userId))),
    };
  };
};

/** A status as one viewer may read it. At most the name of a place, never its coordinates or address. */
statusPrivacySchema.statics.statusForViewer = function(user, { see, place, together }) {
  if (!see) {
    return {
      status: 'Available', customStatus: '', mainStatus: null, subStatus: null, statusDoor: null, statusTogether: [], togetherCount: 0,
      statusUntil: null, statusChangedAt: null, mainStartTime: null, mainEndTime: null,
      subStartTime: null, subEndTime: null, mainDuration: 0, subDuration: 0,
      mainDurationLabel: '', subDurationLabel: '', statusLocation: null, location: '',
      isOnline: false, lastSeen: null, statusWithheld: true,
    };
  }
  const { primaryTimeProfileId, statusLocation, ...status } = readableStatus(user);
  const placeName = (place && statusLocation?.placeName?.trim()) || '';
  return {
    ...status, statusTogether: together || status.statusTogether, togetherCount: status.statusTogether.length,
    statusChangedAt: user.statusChangedAt || null, statusLocation: placeName ? { placeName } : null, location: placeName,
    isOnline: user.isOnline === true, lastSeen: user.lastSeen || null, statusWithheld: false,
  };
};

statusPrivacySchema.statics.canUserSeeStatus = async function(ownerId, viewerId) {
  try {
    const [owner, viewer] = await Promise.all([ownerId, viewerId].map(id => User.findOne(idQuery(id)).select(VIEWER_FIELDS).lean()));
    if (!owner || !viewer) return false;
    return (await this.accessFor([owner], [viewer]))(owner, viewer).see;
  } catch (error) {
    // Fail closed: an unknown privacy state must not disclose a status.
    console.error('❌ [PRIVACY] Could not check a status, hiding it:', error.message);
    return false;
  }
};

/** The same people, each with their status as this viewer may read it. Needs `_id` and `userId` on every one. */
statusPrivacySchema.statics.projectStatusesForViewer = async function(people, viewerId) {
  const docs = people.map(person => (person.toObject ? person.toObject() : person));
  if (!docs.length) return [];
  let viewer = null;
  let access = () => NOTHING;
  try {
    viewer = viewerId ? await User.findOne(idQuery(viewerId)).select(VIEWER_FIELDS).lean() : null;
    if (viewer) access = await this.accessFor(docs, [viewer]);
  } catch (error) {
    console.error('❌ [PRIVACY] Could not check statuses, hiding them:', error.message);
  }
  return docs.map(doc => ({ ...doc, ...this.statusForViewer(doc, access(doc, viewer)) }));
};

statusPrivacySchema.statics.projectStatusForViewer = async function(person, viewerId) {
  return (await this.projectStatusesForViewer([person], viewerId))[0];
};

/**
 * Everyone connected to this person in either direction, with what each may see.
 * `knowsNumber` is true for people who already have the owner's number in their phone.
 */
statusPrivacySchema.statics.audienceOf = async function(owner) {
  const rows = await Friend.find({
    $or: [{ userId: owner.userId }, { friendUserId: owner.userId }],
  }).select('userId friendUserId status isDeleted isDeviceContact').lean();
  const others = rows.map(row => (row.userId === owner.userId ? row.friendUserId : row.userId));
  const people = await User.find({
    _id: { $ne: owner._id },
    $or: [
      { userId: { $in: [...new Set(others)] } }, { _id: { $in: owner.contacts || [] } },
      { contacts: owner._id }, { 'appConnections.userId': owner.userId },
    ],
  }).select({ userId: 1, phoneNumber: 1, contacts: { $elemMatch: { $eq: owner._id } } }).lean();
  const access = await this.accessFor([owner], people);
  const saved = new Set(rows.filter(row => row.friendUserId === owner.userId && row.isDeviceContact && !row.isDeleted).map(row => row.userId));
  return people.map(viewer => ({
    userId: viewer.userId, ...access(owner, viewer), knowsNumber: saved.has(viewer.userId) || !!viewer.contacts?.length,
  }));
};

module.exports = mongoose.model('StatusPrivacy', statusPrivacySchema);
