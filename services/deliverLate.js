const Message = require('../models/Message');

/**
 * What was sent while somebody was away counts as delivered once their phone is connected, by the same rule as a message
 * sent to a connected phone. Without this it stayed on "sent" until it was read.
 * shortcut: 500 per connection, the newest first. Raise it only if people are away for longer than that.
 */
const deliverLate = async (userId, tell) => {
  const late = await Message.find({ receiverId: userId, status: 'sent' }).sort({ timestamp: -1 }).limit(500).select('_id senderId').lean();
  if (!late.length) return;
  // Only what is still "sent": it may have been read in the meantime.
  await Message.updateMany({ _id: { $in: late.map((one) => one._id) }, status: 'sent' }, { $set: { status: 'delivered' } });
  for (const { _id, senderId } of late) tell(senderId, 'message:delivered', { messageId: _id.toString() });
};

module.exports = { deliverLate };
