const asyncHandler = require('express-async-handler');
const Block = require('../models/blockModel');
const Friend = require('../models/Friend');
const UpFor = require('../models/UpFor');
const User = require('../models/userModel');
const socketManager = require('../socketManager');
const friendlyPush = require('../services/friendlyPush');

const { ACTIVITIES } = UpFor;
const MAX_PICKS = 3;
const HOUR_MS = 60 * 60 * 1000;

const reply = async (res, userId) => {
  const mine = await UpFor.findOne({ userId }).lean();
  const active = !!mine && mine.expiresAt > new Date();
  const people = await User.find({ userId: { $in: (mine?.matches || []).map(m => m.userId) } }).select('userId name profileImage').lean();
  const byId = new Map(people.map(person => [person.userId, person]));
  res.json({
    success: true,
    data: {
      picks: active ? mine.picks : [],
      expiresAt: active ? mine.expiresAt : null,
      matches: (mine?.matches || []).filter(m => byId.has(m.userId)).map(m => ({
        userId: m.userId, name: byId.get(m.userId).name, profileImage: byId.get(m.userId).profileImage || null, activity: m.activity, at: m.at,
      })).reverse(),
    },
  });
};

/** Records the match on one side. False when that side already had it, so nobody is told twice. */
const addMatch = async (userId, otherId, activity) => (await UpFor.updateOne(
  { userId, matches: { $not: { $elemMatch: { userId: otherId, activity } } } },
  { $push: { matches: { userId: otherId, activity, at: new Date() } } },
)).modifiedCount === 1;

// @desc    What I picked, and who picked the same
// @route   GET /api/up-for
const getMine = asyncHandler(async (req, res) => reply(res, req.user.userId));

// @desc    Pick up to three things for the next hours. Nobody is told unless a friend picked one of them too.
// @route   PUT /api/up-for  { activities: string[], hours?: 1-12 }
const setMine = asyncHandler(async (req, res) => {
  const me = req.user;
  const { activities, hours = 4 } = req.body || {};
  const picks = Array.isArray(activities) ? [...new Set(activities)] : [];
  if (!picks.length || picks.length > MAX_PICKS || picks.some(pick => !ACTIVITIES.includes(pick))) {
    return res.status(400).json({ success: false, message: `Pick one to ${MAX_PICKS} of: ${ACTIVITIES.join(', ')}` });
  }
  if (!Number.isFinite(hours) || hours < 1 || hours > 12) {
    return res.status(400).json({ success: false, message: 'hours must be from 1 to 12' });
  }
  const now = new Date();
  await UpFor.updateOne({ userId: me.userId }, { $set: { picks, expiresAt: new Date(now.getTime() + hours * HOUR_MS) } }, { upsert: true, setDefaultsOnInsert: true });

  const [friends, blocks] = await Promise.all([
    Friend.getFriends(me.userId),
    Block.find({ $or: [{ blockerId: me.userId }, { blockedUserId: me.userId }] }).lean(),
  ]);
  const blocked = new Set(blocks.flatMap(block => [block.blockerId, block.blockedUserId]));
  const friendIds = friends.map(friend => friend.friendUserId).filter(id => !blocked.has(id));
  const same = await UpFor.find({ userId: { $in: friendIds }, expiresAt: { $gt: now }, picks: { $in: picks } }).lean();
  for (const other of same) {
    const them = await User.findOne({ userId: other.userId }).select('userId name profileImage').lean();
    for (const activity of them ? other.picks.filter(pick => picks.includes(pick)) : []) {
      const [forMe, forThem] = [await addMatch(me.userId, other.userId, activity), await addMatch(other.userId, me.userId, activity)];
      const tell = (toUserId, from) => {
        socketManager.broadcastToUser(toUserId, 'up-for:match', { userId: from.userId, name: from.name, profileImage: from.profileImage || null, activity });
        return friendlyPush({ toUserId, from, kind: 'bothIn', variant: activity, data: { activity } });
      };
      if (forThem) void tell(other.userId, me);
      if (forMe) void tell(me.userId, them);
    }
  }
  return reply(res, me.userId);
});

// @desc    Take it back. Matches already made stay visible to both.
// @route   DELETE /api/up-for
const clearMine = asyncHandler(async (req, res) => {
  await UpFor.updateOne({ userId: req.user.userId }, { $set: { picks: [], expiresAt: new Date() } });
  return reply(res, req.user.userId);
});

module.exports = { getMine, setMine, clearMine };
