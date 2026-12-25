const Friend = require('../models/Friend');
const Message = require('../models/Message');

/**
 * May this person write to `receiver` ({ userId, openToMessages })?
 * Yes if either of them has the other as an accepted friend or contact, if the receiver takes messages from everybody
 * ("Messages from anyone" in the menu), or if the receiver wrote to them before, so an answer always gets through.
 */
const mayWrite = async (senderId, receiver) => {
  const receiverId = receiver.userId;
  if (senderId === receiverId || receiver.openToMessages === true) return true;
  const known = await Friend.exists({
    $or: [{ userId: senderId, friendUserId: receiverId }, { userId: receiverId, friendUserId: senderId }],
    status: 'accepted',
    isDeleted: false,
  });
  return !!known || !!(await Message.exists({ senderId: receiverId, receiverId: senderId }));
};

module.exports = { mayWrite };
