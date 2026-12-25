const User = require('../models/userModel');

/**
 * People sharing one status ("studying together") list each other in `statusTogether`.
 * Whoever changes or ends their status leaves the group; call this before saving the change.
 */
const leaveTogether = async (user) => {
  const others = user.statusTogether || [];
  if (!others.length) return;
  user.statusTogether = [];
  await User.updateMany({ userId: { $in: others } }, { $pull: { statusTogether: user.userId } });
  const { broadcastStatusUpdate } = require('../socketManager');
  others.forEach(userId => broadcastStatusUpdate(userId));
};

module.exports = { leaveTogether };
