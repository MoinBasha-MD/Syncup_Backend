const User = require('../models/userModel');
const Block = require('../models/blockModel');
const { broadcastToUser } = require('../socketManager');
const fcmService = require('../services/fcmNotificationService');
const { pushText } = require('../utils/pushText');

// Shared recipient validation for every SOS action: 1-20 real users, none of
// whom has a mutual block with the sender.
const getValidEmergencyContacts = async (userId, emergencyContacts) => {
  if (!Array.isArray(emergencyContacts) || emergencyContacts.length === 0 || emergencyContacts.length > 20) {
    return null;
  }
  const valid = [];
  for (const contact of emergencyContacts) {
    if (!contact || typeof contact.userId !== 'string') continue;
    if (!(await User.exists({ userId: contact.userId }))) continue;
    const blockStatus = await Block.isMutuallyBlocked(userId, contact.userId);
    if (blockStatus.anyBlocked) continue;
    valid.push(contact);
  }
  return valid.length ? valid : null;
};

/**
 * Send SOS alert to emergency contacts. Never held up by a missing position, or by one contact whose push fails.
 * `reached` lists whose phone really got it, so the sender knows whom to call instead.
 */
exports.sendSOSAlert = async (req, res) => {
  try {
    const { userId } = req.user;
    const { latitude, longitude, accuracy } = req.body.location || {};
    const location = Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude, accuracy } : null;
    const message = String(req.body.message || '').slice(0, 500);

    const user = await User.findOne({ userId }).select('name phoneNumber');
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    const contacts = await getValidEmergencyContacts(userId, req.body.emergencyContacts);
    if (!contacts) return res.status(400).json({ success: false, message: 'emergencyContacts must be 1-20 valid, unblocked users' });

    const alert = {
      type: 'SOS_ALERT', senderId: userId, senderName: user.name, senderPhone: user.phoneNumber, message, location,
      timestamp: new Date().toISOString(),
    };
    const reached = await Promise.all(contacts.map(async (contact) => {
      const live = broadcastToUser(contact.userId, 'sos_alert', { ...alert });
      const receiver = await User.findOne({ userId: contact.userId }).select('language').lean();
      const { title, body } = pushText(receiver?.language, 'sos', location ? 'place' : 'none', { name: user.name });
      // Shown by the phone itself, also when the app is closed.
      const push = await fcmService.sendVisibleNotification(contact.userId, {
        title,
        body: message ? `${body} · “${message}”` : body,
        data: {
          type: 'sos_alert', senderId: String(userId), senderName: String(user.name || ''),
          ...(location && { latitude: String(latitude), longitude: String(longitude) }),
        },
        channelId: 'syncup-sos-channel',
        sound: 'default',
      }).catch((error) => { console.error('⚠️ [SOS CONTROLLER] Push failed:', error.message); });
      return live || push?.success ? contact.userId : null;
    }));

    await User.updateOne({ userId }, {
      $push: { sosHistory: { timestamp: new Date(), ...(location && { location }), emergencyContacts: contacts.map(c => c.userId), message } },
    });
    return res.json({ success: true, message: 'SOS alert sent successfully', reached: reached.filter(Boolean), timestamp: alert.timestamp });
  } catch (error) {
    console.error('❌ [SOS CONTROLLER] Error sending SOS alert:', error);
    return res.status(500).json({ success: false, message: 'Failed to send SOS alert' });
  }
};

/**
 * Send location update during active SOS
 */
exports.sendLocationUpdate = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { emergencyContacts, location } = req.body;

    console.log('📍 [SOS CONTROLLER] Location update from user:', userId);

    if (!location || typeof location !== 'object') {
      return res.status(400).json({ success: false, message: 'location is required' });
    }
    const validContacts = await getValidEmergencyContacts(userId, emergencyContacts);
    if (!validContacts) {
      return res.status(400).json({ success: false, message: 'emergencyContacts must be 1-20 valid, unblocked users' });
    }

    // Send location update to each emergency contact
    for (const contact of validContacts) {
      const update = {
        type: 'SOS_LOCATION_UPDATE',
        senderId: userId,
        location: {
          latitude: location.latitude,
          longitude: location.longitude,
          accuracy: location.accuracy,
          timestamp: location.timestamp,
        },
        timestamp: new Date().toISOString(),
      };

      broadcastToUser(contact.userId, 'sos_location_update', update);
    }

    res.json({
      success: true,
      message: 'Location update sent',
    });

  } catch (error) {
    console.error('❌ [SOS CONTROLLER] Error sending location update:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to send location update',
      error: error.message
    });
  }
};

/**
 * Stop active SOS
 */
exports.stopSOS = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { emergencyContacts } = req.body;

    console.log('🛑 [SOS CONTROLLER] SOS stopped by user:', userId);

    const validContacts = await getValidEmergencyContacts(userId, emergencyContacts);
    if (!validContacts) {
      return res.status(400).json({ success: false, message: 'emergencyContacts must be 1-20 valid, unblocked users' });
    }

    // Notify emergency contacts that SOS has been stopped
    for (const contact of validContacts) {
      const notification = {
        type: 'SOS_STOPPED',
        senderId: userId,
        timestamp: new Date().toISOString(),
      };

      broadcastToUser(contact.userId, 'sos_stopped', notification);
    }

    res.json({
      success: true,
      message: 'SOS stopped',
    });

  } catch (error) {
    console.error('❌ [SOS CONTROLLER] Error stopping SOS:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to stop SOS',
      error: error.message
    });
  }
};

/**
 * Get SOS history
 */
exports.getSOSHistory = async (req, res) => {
  try {
    const userId = req.user.userId;

    const user = await User.findOne({ userId })
      .select('sosHistory')
      .populate('sosHistory.emergencyContacts', 'name phoneNumber');

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    res.json({
      success: true,
      history: user.sosHistory || [],
    });

  } catch (error) {
    console.error('❌ [SOS CONTROLLER] Error getting SOS history:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get SOS history',
      error: error.message
    });
  }
};
