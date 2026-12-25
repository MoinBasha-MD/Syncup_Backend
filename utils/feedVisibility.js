const Friend = require('../models/Friend');

const isFriendPair = async (userId, otherUserId) => !!userId && !!otherUserId && Friend.areConnected(userId, otherUserId);

/**
 * Post visibility used by every direct-by-id read path.
 * 'private' is owner-only; page-targeted visibility is enforced by page code.
 */
const canViewFeedPost = async (post, viewerUserId) => {
  if (!post) return false;
  if (String(post.userId) === String(viewerUserId)) return true;
  // Targeted page-post copies carry the audience on the document.
  if (String(post.targetUserId) === String(viewerUserId)) return true;
  if (Array.isArray(post.targetUserIds) &&
      post.targetUserIds.some((id) => String(id) === String(viewerUserId))) return true;
  if (post.privacy === 'public') return true;
  if (post.privacy === 'friends') return isFriendPair(viewerUserId, post.userId);
  return false;
};

/** Drops posts this person may no longer see, such as one made private after they liked or saved it. */
const onlyVisiblePosts = async (posts, viewerUserId) => {
  const visible = await Promise.all(posts.map(post => canViewFeedPost(post, viewerUserId)));
  return posts.filter((_, i) => visible[i]);
};

/** Live updates about a post go to everyone only when the post itself is public. */
const broadcastToPostAudience = async (post, event, payload) => {
  const { broadcastToAll, broadcastToUser } = require('../socketManager');
  if (post.privacy === 'public') return broadcastToAll(event, payload);
  const friends = post.privacy === 'friends' ? (await Friend.getFriends(post.userId)).map(friend => friend.friendUserId) : [];
  const audience = new Set([post.userId, post.targetUserId, ...(post.targetUserIds || []), ...friends].filter(Boolean).map(String));
  return audience.forEach(userId => broadcastToUser(userId, event, payload));
};

module.exports = { canViewFeedPost, isFriendPair, broadcastToPostAudience, onlyVisiblePosts };
