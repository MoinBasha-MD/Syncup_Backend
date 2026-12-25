const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { perPerson } = require('../middleware/rateLimiter');
const OpenNetworkProfile = require('../models/OpenNetworkProfile');
const { getReputation } = require('../controllers/rippleTrustController');
const {
  getMe,
  joinOpenNetwork,
  leaveOpenNetwork,
  updateSettings,
  getViewport,
  getNearby,
  getFeed,
  getPulse,
  resolvePlaceQuery,
} = require('../controllers/openNetworkController');
const {
  startLive,
  listLive,
  joinLive,
  leaveLive,
  endLive,
  getLiveMessages,
  postLiveMessage,
  addLiveReactions,
} = require('../controllers/liveSessionController');
const {
  setAround,
  clearAround,
  sayYes,
  updatePersona,
  updatePresence,
  listPeople,
  peopleHeat,
  getPerson,
  createConnection,
  listConnections,
  acceptConnectionEndpoint,
  declineConnection,
  withdrawConnection,
  removeConnection,
  listChats,
  chatWith,
  listMessages,
  sendMessage,
  markChatRead,
  muteChat,
  archiveChat,
  deleteMessage,
  getBadges,
} = require('../controllers/openNetworkSocialController');

// Feature flag: unset/anything except the literal string 'false' = enabled.
const openNetworkEnabled = (req, res, next) => {
  if (process.env.OPEN_NETWORK_ENABLED === 'false') {
    return res.status(503).json({
      success: false,
      code: 'OPEN_NETWORK_DISABLED',
      message: 'Open Network is currently disabled',
    });
  }
  next();
};

// Opt-in gate: everything below it requires OpenNetworkProfile.joined.
const requireJoined = async (req, res, next) => {
  try {
    const profile = await OpenNetworkProfile.getOrCreate(req.user.userId);
    if (!profile.joined) {
      return res.status(403).json({
        success: false,
        code: 'OPEN_NETWORK_NOT_JOINED',
        message: 'Join Open Network to use this feature',
      });
    }
    req.openNetworkProfile = profile;
    next();
  } catch (err) {
    next(err);
  }
};

router.use(openNetworkEnabled);
router.use(protect);

// Ungated-by-join endpoints (must stay ABOVE requireJoined).
router.get('/me', getMe);
router.post('/join', joinOpenNetwork);

router.use(requireJoined);

router.post('/leave', leaveOpenNetwork);
router.patch('/settings', updateSettings);
router.get('/viewport', getViewport);
router.get('/nearby', getNearby);
router.get('/pulse', getPulse);
router.get('/feed', getFeed);
router.get('/resolve-place', resolvePlaceQuery);

// Live broadcasts (LiveKit-backed one-to-many video)
router.get('/live', listLive);
router.post('/live', startLive);
router.post('/live/:id/join', joinLive);
router.post('/live/:id/leave', leaveLive);
router.post('/live/:id/end', endLive);
router.get('/live/:id/messages', getLiveMessages);
router.post('/live/:id/messages', postLiveMessage);
router.post('/live/:id/react', addLiveReactions);

// Trust — public host score (suppressed below the minimum sample) and a
// reliability band that is only returned to the subject or to a host.
router.get('/users/:userId/reputation', getReputation);

// People layer — persona, presence, discovery.
router.patch('/profile', updatePersona);
router.post('/presence', updatePresence);
router.put('/around', setAround);
router.delete('/around', clearAround);
router.post('/around/:userId/yes', perPerson(60, 60, 'That was a lot of people in one hour. Try again in a while.'), sayYes);
router.get('/people', listPeople);
router.get('/people/heat', peopleHeat);
router.get('/people/:userId', getPerson);
router.get('/badges', getBadges);

// Connect requests — request first, accepted opens an ON chat.
router.post('/connections', perPerson(30, 60, 'You sent a lot of requests just now. Try again in a while.'), createConnection);
router.get('/connections', listConnections);
router.post('/connections/:id/accept', acceptConnectionEndpoint);
router.post('/connections/:id/decline', declineConnection);
router.post('/connections/:id/withdraw', withdrawConnection);
router.delete('/connections/:id', removeConnection);

// ON chat — plain-text 1:1 conversations, separate from E2EE Syncup chat.
router.get('/chats', listChats);
router.get('/chats/with/:userId', chatWith);
router.get('/chats/:id/messages', listMessages);
router.post('/chats/:id/messages', sendMessage);
router.post('/chats/:id/read', markChatRead);
router.post('/chats/:id/mute', muteChat);
router.post('/chats/:id/archive', archiveChat);
router.delete('/chats/:id/messages/:messageId', deleteMessage);

module.exports = router;
