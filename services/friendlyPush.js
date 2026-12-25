const ChatMute = require('../models/ChatMute');
const User = require('../models/userModel');
const { pushText } = require('../utils/pushText');

/**
 * A push from one person to another, written in the receiver's language. Not sent when the receiver muted them.
 * It opens the app's activity page; `data` tells newer apps exactly what happened. Never throws.
 */
module.exports = async function friendlyPush({ toUserId, from, kind, variant, what, data = {}, action }) {
  try {
    if (await ChatMute.exists({ userId: toUserId, mutedUserId: from.userId })) return;
    const to = await User.findOne({ userId: toUserId }).select('language').lean();
    const { title, body } = pushText(to?.language, kind, variant, { name: from.name || 'Syncup', what });
    await require('./notificationDispatcher').dispatchNotification({
      toUserId, fromUserId: from.userId, type: `friend_${kind}`, category: 'social', title, body,
      avatar: from.profileImage || undefined, groupKey: `friend:${from.userId}`,
      // Older apps open Home; newer ones go straight to the activity page.
      action: action || { screen: 'Home', params: { openActivity: true } },
      persist: false, // the activity page reads the real records
      data: { kind, fromUserId: from.userId, ...data },
    });
  } catch (error) {
    console.error(`⚠️ [PUSH] ${kind} was not delivered:`, error.message);
  }
};
