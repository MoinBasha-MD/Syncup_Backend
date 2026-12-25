const asyncHandler = require('express-async-handler');
const { isValidObjectId } = require('mongoose');
const User = require('../models/userModel');
const ChatMute = require('../models/ChatMute');
const RippleReport = require('../models/RippleReport');
const GroupChat = require('../models/groupChatModel');
const GroupMember = require('../models/groupMemberModel');

const REASONS = ['spam', 'harassment', 'safety', 'impersonation', 'inappropriate', 'other'];
const HOUR_MS = 60 * 60 * 1000;
const MAX_MUTE_HOURS = 24 * 366;

/** The person an action is about: a real account, and not the caller. */
const findOther = async (req, res, userId) => {
  const other = typeof userId === 'string' && userId !== req.user.userId ? await User.findOne({ userId }).select('_id userId').lean() : null;
  if (!other) res.status(404).json({ success: false, message: 'User not found' });
  return other;
};

const hasReason = (req, res) => {
  const known = REASONS.includes(req.body?.reason);
  if (!known) res.status(400).json({ success: false, message: `reason must be one of: ${REASONS.join(', ')}` });
  return known;
};

/** One report per reporter and subject; reporting again reopens it. */
const fileReport = async (req, res, { subject, id, reportedUserId }) => {
  const { reason, details } = req.body;
  await RippleReport.updateOne(
    { rippleId: id, reporterId: req.user.userId },
    { $set: { subject, reportedUserId, reason, status: 'open', details: typeof details === 'string' ? details.slice(0, 1000) : '' } },
    { upsert: true, setDefaultsOnInsert: true, runValidators: true },
  );
  try {
    require('../services/adminSocket').emitAdminEvent('report:new', { reportedUserId, reason });
  } catch { /* the admin console is optional */ }
  return res.status(201).json({ success: true, message: 'Report sent' });
};

// @desc    Report a person. Goes to the same moderation queue as Ripple reports; the person is never told.
// @route   POST /api/users/report  { reportedUserId, reason, details? }
// @access  Private
const reportUser = asyncHandler(async (req, res) => {
  if (!hasReason(req, res)) return undefined;
  const other = await findOther(req, res, req.body.reportedUserId);
  return other && fileReport(req, res, { subject: 'user', id: other._id, reportedUserId: other.userId });
});

// @desc    Report a group you are in. The report names its owner; nobody in the group is told.
// @route   POST /api/group-chats/:groupId/report  { reason, details? }
// @access  Private, members only
const reportGroup = asyncHandler(async (req, res) => {
  if (!hasReason(req, res)) return undefined;
  const { groupId } = req.params;
  const inside = isValidObjectId(groupId) && await GroupMember.exists({ groupId, userId: req.user.userId, isActive: true });
  const group = inside && await GroupChat.findById(groupId).select('_id createdBy').lean();
  if (!group) return res.status(404).json({ success: false, message: 'Group not found' });
  return fileReport(req, res, { subject: 'group', id: group._id, reportedUserId: group.createdBy });
});

// @desc    Stop alerts from a person, for some hours or (0) until unmuted. Messages still arrive.
// @route   POST /api/users/mute/:userId  { duration: hours }
// @access  Private
const muteUser = asyncHandler(async (req, res) => {
  const hours = Number(req.body?.duration || 0);
  if (!Number.isFinite(hours) || hours < 0 || hours > MAX_MUTE_HOURS) {
    return res.status(400).json({ success: false, message: 'Invalid duration' });
  }
  const other = await findOther(req, res, req.params.userId);
  if (!other) return undefined;
  const expiresAt = hours ? new Date(Date.now() + hours * HOUR_MS) : null;
  await ChatMute.updateOne({ userId: req.user.userId, mutedUserId: other.userId }, { $set: { expiresAt } }, { upsert: true, setDefaultsOnInsert: true });
  return res.json({ success: true, muted: true, expiresAt });
});

// @route   POST /api/users/unmute/:userId
const unmuteUser = asyncHandler(async (req, res) => {
  await ChatMute.deleteOne({ userId: req.user.userId, mutedUserId: String(req.params.userId) });
  res.json({ success: true, muted: false });
});

module.exports = { reportUser, reportGroup, muteUser, unmuteUser };
