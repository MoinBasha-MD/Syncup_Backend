const asyncHandler = require('express-async-handler');
const Friend = require('../models/Friend');
const IntentNotification = require('../models/IntentNotification');
const StatusPrivacy = require('../models/statusPrivacyModel');
const User = require('../models/userModel');
const readableStatus = require('../utils/readableStatus');
const recordStatus = require('../services/statusHistoryLog');
const friendlyPush = require('../services/friendlyPush');
const { leaveTogether } = require('../services/statusTogether');
const socketManager = require('../socketManager');

const MAX_TOGETHER = 8;

// @desc    Join a friend's status: same status, same end, bubbles linked for everyone in it
// @route   POST /api/together/:userId/join
const joinStatus = asyncHandler(async (req, res) => {
  const fail = (status, code, message) => res.status(status).json({ success: false, code, message });
  const friend = await User.findOne({ userId: String(req.params.userId) });
  const me = await User.findById(req.user._id);
  if (!friend || !me || friend.userId === me.userId || !(await Friend.areConnected(me.userId, friend.userId))
    || !(await StatusPrivacy.canUserSeeStatus(friend._id, me._id))) {
    return fail(404, 'NOT_FOUND', 'Friend not found');
  }
  const now = new Date();
  const status = readableStatus(friend, now);
  if (!status.mainStatus || /^available$/i.test(status.mainStatus) || !status.mainEndTime) {
    return fail(409, 'NOT_RUNNING', 'That status has ended');
  }
  const members = [...new Set([friend.userId, ...(friend.statusTogether || [])])].filter(id => id !== me.userId);
  if (members.length >= MAX_TOGETHER) return fail(409, 'FULL', 'This one is full');

  if (!(me.statusTogether || []).includes(friend.userId)) {
    await leaveTogether(me);
    const minutes = Math.max(1, Math.round((status.mainEndTime - now) / 60000));
    Object.assign(me, {
      status: status.mainStatus, customStatus: status.mainStatus, mainStatus: status.mainStatus,
      mainDuration: minutes, mainDurationLabel: '', mainStartTime: now, mainEndTime: status.mainEndTime, statusUntil: status.mainEndTime,
      subStatus: null, subDuration: 0, subDurationLabel: '', subStartTime: null, subEndTime: null,
      statusDoor: status.statusDoor, statusTogether: members, primaryTimeProfileId: null, wasAutoApplied: false,
      statusLocation: { placeName: '', coordinates: {}, address: '', shareWithContacts: false, timestamp: now },
    });
    await me.save();
    await User.updateMany({ userId: { $in: members } }, { $addToSet: { statusTogether: me.userId } });
    await recordStatus({ user: me, label: status.mainStatus, start: now, end: status.mainEndTime });
    // For their activity page. Nothing to answer, so it never counts as waiting; and joining works without it.
    await IntentNotification.insertMany(members.map(toUserId => ({
      fromUserId: me.userId, toUserId, intentType: 'joined', status: 'acknowledged', acknowledgedAt: now, expiresAt: status.mainEndTime,
    }))).catch(error => console.error('Could not note who joined:', error.message));
    socketManager.broadcastStatusUpdate(me);
    members.forEach((userId) => {
      socketManager.broadcastStatusUpdate(userId);
      void friendlyPush({ toUserId: userId, from: me, kind: 'joined', what: status.mainStatus });
    });
  }
  return res.json({ success: true, data: { userId: me.userId, ...readableStatus(me), statusChangedAt: me.statusChangedAt } });
});

module.exports = { joinStatus };
