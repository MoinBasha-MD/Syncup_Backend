const User = require('../models/userModel');
const LocationSettings = require('../models/LocationSettings');
const Meetup = require('../models/Meetup');
const Message = require('../models/Message');

/**
 * Where somebody is belongs here only while they share it. Called whenever a live share or a meetup of theirs ends: when nothing
 * else of theirs is running, their last position is deleted.
 */
const forgetPlace = async (userIds) => {
  for (const userId of new Set(userIds)) {
    const user = await User.findOne({ userId }).select('_id');
    if (!user) continue;
    const settings = await LocationSettings.findOne({ userId: user._id });
    if (settings?.runningShares().length || await Meetup.exists(Meetup.sharedBy(userId))) continue;
    await User.updateOne({ _id: user._id }, { $unset: { currentLocation: '' } });
  }
};

/** A share lasts 8 hours at most and a meetup 12: whatever is older was left behind, for example by a crash or by older versions. */
const forgetOldPlaces = () => User.updateMany(
  { 'currentLocation.lastUpdated': { $lt: new Date(Date.now() - 13 * 3600000) } }, { $unset: { currentLocation: '' } });

/** The chat message of a live share carries the place where it began. It goes when the share is over, from an open chat too. */
const removeShareMessages = async (senderId, receiverId) => {
  const { broadcastToUser } = require('../socketManager'); // looked up here: it loads the location files itself
  const live = { senderId, receiverId, messageType: 'location', 'locationData.isLiveLocation': true };
  const gone = await Message.find(live).select('_id').lean();
  await Message.deleteMany(live);
  for (const { _id } of gone) [senderId, receiverId].forEach((userId) => broadcastToUser(userId, 'message:deleted', { messageId: String(_id) }));
};

module.exports = { forgetPlace, forgetOldPlaces, removeShareMessages };
