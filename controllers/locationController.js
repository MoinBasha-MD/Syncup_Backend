const User = require('../models/userModel');
const Friend = require('../models/Friend');

/**
 * Calculate distance between two coordinates using Haversine formula
 * Returns distance in kilometers
 */
function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth's radius in kilometers
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  
  const a = 
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distance = R * c;
  
  return distance;
}

function toRad(degrees) {
  return degrees * (Math.PI / 180);
}

const distanceText = (km) => {
  if (km === null) return 'Unknown';
  if (km < 1) return `${Math.round(km * 1000)}m`;
  return km < 10 ? `${km.toFixed(1)}km` : `${Math.round(km)}km`;
};

/**
 * The accepted friends whose live share with this person is running, the nearest first. Sharing goes one way: seeing somebody
 * says nothing about being seen. Apps with the map open ask every 30 seconds, so this stays at four queries however many friends.
 */
const friendsSharingWith = async (me) => {
  const LocationSettings = require('../models/LocationSettings');
  const [user, friendships] = await Promise.all([
    User.findById(me._id).select('currentLocation'),
    Friend.getFriends(me.userId, { status: 'accepted', limit: 1000 })
  ]);
  const here = user?.currentLocation?.latitude && user.currentLocation.longitude ? user.currentLocation : null;
  const placed = await User.find({
    userId: { $in: friendships.map((friendship) => friendship.friendUserId) },
    'currentLocation.latitude': { $exists: true, $ne: null },
    'currentLocation.longitude': { $exists: true, $ne: null }
  }).select('userId name username profileImage currentLocation lastSeen');
  const settings = await LocationSettings.find({ userId: { $in: placed.map((friend) => friend._id) } });
  const sharing = new Set(settings.filter((one) => one.isSharingWith(me._id)).map((one) => String(one.userId)));

  const friends = placed.filter((friend) => sharing.has(String(friend._id))).map((friend) => {
    const { latitude, longitude, timestamp, lastUpdated } = friend.currentLocation;
    const distance = here ? Math.round(calculateDistance(here.latitude, here.longitude, latitude, longitude) * 10) / 10 : null;
    return {
      userId: friend.userId,
      name: friend.name,
      username: friend.username,
      profileImage: friend.profileImage,
      location: { latitude, longitude, timestamp, lastUpdated },
      distance,
      distanceFormatted: distanceText(distance),
      isOnline: !!friend.lastSeen && Date.now() - new Date(friend.lastSeen).getTime() < 5 * 60 * 1000,
      lastSeen: friend.lastSeen,
      isSharingWithMe: true
    };
  });
  friends.sort((a, b) => (here ? a.distance - b.distance : a.name.localeCompare(b.name)));
  return { friends, userHasLocation: !!here };
};

/** The friends who share their place, within `radius` km (for apps from before the new map). */
exports.getNearbyFriends = async (req, res) => {
  try {
    const radius = parseFloat(req.query.radius ?? 50);
    const { friends, userHasLocation } = await friendsSharingWith(req.user);
    const near = friends.filter((friend) => !(friend.distance > radius));
    res.json({ success: true, count: near.length, radius, friends: near, userHasLocation });
  } catch (error) {
    console.error('❌ [LOCATION] Error getting nearby friends:', error);
    res.status(500).json({ success: false, message: 'Error getting nearby friends', error: error.message });
  }
};

/** The friends who share their place, however far away. */
exports.getAllFriendsLocations = async (req, res) => {
  try {
    const { friends, userHasLocation } = await friendsSharingWith(req.user);
    res.json({ success: true, count: friends.length, friends, userHasLocation });
  } catch (error) {
    console.error('❌ [LOCATION] Error getting all friends locations:', error);
    res.status(500).json({ success: false, message: 'Error getting all friends locations', error: error.message });
  }
};
