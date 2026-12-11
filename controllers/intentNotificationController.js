const IntentNotification = require('../models/IntentNotification');
const User = require('../models/userModel');
const socketManager = require('../socketManager');

const INTENT_TYPES = ['call', 'text', 'emergency', 'wave', 'nudge', 'free'];
// Friendly pings and watches are for friends only (call/text/emergency keep their old rules).
const FRIEND_ONLY_TYPES = ['wave', 'nudge', 'free'];
const LOW_PRIORITY_TYPES = ['wave', 'nudge'];
const SIGNAL_PRIORITY = { emergency: 4, call: 3, text: 2, wave: 1, nudge: 1 };
const DAY_MS = 24 * 60 * 60 * 1000;
const REPEAT_COOLDOWN_MS = 60 * 60 * 1000;
// The expiry sweep runs up to a minute after a status ends, so a watch outlives it a little.
const WATCH_GRACE_MS = 15 * 60 * 1000;
const NUDGE_DAILY_LIMIT = 50;

/** Is this person's main status running, and when does it end (null = no end time)? */
const mainStatusWindow = (user, now = new Date()) => {
  const label = String(user.mainStatus || user.status || '').trim();
  if (!label || /^(available|no status)$/i.test(label)) return { active: false, endsAt: null };
  const raw = user.mainEndTime || user.statusUntil;
  const endsAt = raw ? new Date(raw) : null;
  if (endsAt && endsAt <= now) return { active: false, endsAt };
  return { active: true, endsAt };
};

/**
 * Send an intent notification to a contact
 * POST /api/intent-notifications/send
 */
exports.sendIntentNotification = async (req, res) => {
  try {
    const fromUserId = req.user.userId;
    const { toUserId, intentType } = req.body;

    // Validate intent type
    if (!INTENT_TYPES.includes(intentType)) {
      return res.status(400).json({
        success: false,
        message: `Invalid intent type. Must be one of: ${INTENT_TYPES.join(', ')}`
      });
    }

    // A block must stop intent notifications (which can trigger calls/texts).
    const Block = require('../models/blockModel');
    const blockStatus = await Block.isMutuallyBlocked(fromUserId, toUserId);
    if (blockStatus.anyBlocked) {
      return res.status(403).json({ success: false, message: 'Cannot contact this user' });
    }

    if (FRIEND_ONLY_TYPES.includes(intentType)) {
      const Friend = require('../models/Friend');
      if (!(await Friend.areFriends(fromUserId, toUserId))) {
        return res.status(403).json({ success: false, message: 'Only friends can do this' });
      }
    }

    // Check if target user exists and get their status
    const toUser = await User.findOne({ userId: toUserId });
    if (!toUser) {
      return res.status(404).json({
        success: false,
        message: 'Target user not found'
      });
    }

    const now = new Date();

    // A watch is private: nothing is sent to the target; the sender is pinged when their status ends.
    if (intentType === 'free') {
      const window = mainStatusWindow(toUser, now);
      if (!window.active) {
        return res.json({ success: true, message: 'No status is running', data: { intentType, toUserId, alreadyFree: true } });
      }
      const watchExpiry = window.endsAt ? new Date(window.endsAt.getTime() + WATCH_GRACE_MS) : new Date(now.getTime() + DAY_MS);
      const watch = await IntentNotification.getActiveIntent(fromUserId, toUserId, true);
      if (watch) {
        watch.expiresAt = watchExpiry;
        await watch.save();
      } else {
        await new IntentNotification({ fromUserId, toUserId, intentType, status: 'pending', expiresAt: watchExpiry }).save();
      }
      return res.json({ success: true, message: 'Watching', data: { intentType, toUserId, watching: true, expiresAt: watchExpiry } });
    }

    if (intentType === 'nudge') {
      const sentToday = await IntentNotification.countDocuments({
        fromUserId, intentType: 'nudge', createdAt: { $gt: new Date(now.getTime() - DAY_MS) }
      });
      if (sentToday >= NUDGE_DAILY_LIMIT) {
        return res.status(429).json({ success: false, message: 'Too many nudges today. Try again tomorrow.' });
      }
    }

    // Calculate expiry based on user's status end time
    let expiresAt = new Date(now.getTime() + DAY_MS); // Default 24 hours

    // Check if user has an active status with end time - expire at the earliest
    // future end among main status, legacy statusUntil, and sub-status.
    // A wave or nudge is a hello, not a request for their time, so it keeps the full day.
    const futureEnds = LOW_PRIORITY_TYPES.includes(intentType) ? [] : [toUser.mainEndTime, toUser.statusUntil, toUser.subEndTime]
      .map(d => d ? new Date(d) : null)
      .filter(d => d && d > now)
      .sort((a, b) => a - b);
    if (futureEnds.length > 0) {
      expiresAt = futureEnds[0];
      console.log(`⏰ Intent will expire with status at: ${expiresAt}`);
    }

    // Check if there's already an active intent from this user to target
    const existingIntent = await IntentNotification.getActiveIntent(fromUserId, toUserId);

    // A wave or nudge never replaces a more serious pending intent, and repeating one within the hour is a no-op.
    if (existingIntent && LOW_PRIORITY_TYPES.includes(intentType)) {
      const outranked = (SIGNAL_PRIORITY[existingIntent.intentType] || 0) > SIGNAL_PRIORITY[intentType];
      const repeated = existingIntent.intentType === intentType &&
        now.getTime() - new Date(existingIntent.createdAt).getTime() < REPEAT_COOLDOWN_MS;
      if (outranked || repeated) {
        return res.json({ success: true, message: 'Already sent', data: { intentType: existingIntent.intentType, toUserId, kept: true } });
      }
    }

    if (existingIntent) {
      // Update existing intent
      existingIntent.intentType = intentType;
      existingIntent.createdAt = new Date();
      existingIntent.expiresAt = expiresAt;
      await existingIntent.save();

      console.log(`🔔 Updated intent notification: ${fromUserId} -> ${toUserId} (${intentType})`);
    } else {
      // Create new intent notification
      const intent = new IntentNotification({
        fromUserId,
        toUserId,
        intentType,
        status: 'pending',
        expiresAt
      });

      await intent.save();
      console.log(`🔔 Created intent notification: ${fromUserId} -> ${toUserId} (${intentType})`);
    }

    // Get sender info for WebSocket broadcast
    const fromUser = await User.findOne({ userId: fromUserId }).select('name phoneNumber profileImage');

    // Broadcast to target user via WebSocket (no push notification)
    const broadcastData = {
      type: 'intent_notification',
      fromUserId: fromUserId,
      fromUserName: fromUser.name,
      fromUserPhone: fromUser.phoneNumber,
      fromUserImage: fromUser.profileImage,
      intentType,
      timestamp: new Date().toISOString()
    };

    socketManager.broadcastToUser(toUserId, 'intent:new', broadcastData);
    console.log(`📡 Broadcasted intent notification to user ${toUserId}`);

    res.json({
      success: true,
      message: 'Intent notification sent successfully',
      data: {
        intentType,
        toUserId: toUserId
      }
    });

  } catch (error) {
    console.error('❌ Error sending intent notification:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to send intent notification',
      error: error.message 
    });
  }
};

/**
 * Get all pending intent notifications for current user
 * GET /api/intent-notifications/pending
 */
exports.getPendingIntents = async (req, res) => {
  try {
    const userId = req.user.userId;

    // Cleanup expired intents first
    await IntentNotification.cleanupExpired();

    // Get all pending intents for this user
    const intents = await IntentNotification.getPendingIntents(userId);

    // Format response
    const formattedIntents = intents.map(intent => ({
      id: intent._id,
      fromUserId: intent.fromUserId.userId || intent.fromUserId._id,
      fromUserName: intent.fromUserId.name,
      fromUserPhone: intent.fromUserId.phoneNumber,
      fromUserImage: intent.fromUserId.profileImage,
      intentType: intent.intentType,
      createdAt: intent.createdAt,
      expiresAt: intent.expiresAt
    }));

    res.json({
      success: true,
      data: formattedIntents
    });

  } catch (error) {
    console.error('❌ Error fetching pending intents:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch pending intents',
      error: error.message 
    });
  }
};

/**
 * Mark all intent notifications as read (acknowledged)
 * POST /api/intent-notifications/mark-all-read
 */
exports.markAllAsRead = async (req, res) => {
  try {
    const userId = req.user.userId;

    // Update all pending intents to acknowledged
    const result = await IntentNotification.updateMany(
      {
        toUserId: userId,
        status: 'pending'
      },
      {
        $set: { 
          status: 'acknowledged',
          acknowledgedAt: new Date()
        }
      }
    );

    console.log(`✅ Marked ${result.modifiedCount} intents as read for user ${userId}`);

    res.json({
      success: true,
      message: `Marked ${result.modifiedCount} intent notifications as read`,
      data: {
        clearedCount: result.modifiedCount
      }
    });

  } catch (error) {
    console.error('❌ Error marking intents as read:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to mark intents as read',
      error: error.message 
    });
  }
};

/**
 * Stop watching someone's status ("tell me when it ends"). Only touches the caller's own watch.
 * DELETE /api/intent-notifications/watch/:toUserId
 */
exports.cancelWatch = async (req, res) => {
  try {
    const result = await IntentNotification.updateMany(
      { fromUserId: req.user.userId, toUserId: req.params.toUserId, intentType: 'free', status: 'pending' },
      { $set: { status: 'expired', expiresAt: new Date() } }
    );
    res.json({ success: true, data: { cancelled: result.modifiedCount || 0 } });
  } catch (error) {
    console.error('❌ Error cancelling watch:', error);
    res.status(500).json({ success: false, message: 'Failed to stop watching', error: error.message });
  }
};

/**
 * Clear a specific intent notification
 * DELETE /api/intent-notifications/:intentId
 */
exports.clearIntent = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { intentId } = req.params;

    const intent = await IntentNotification.findOne({
      _id: intentId,
      toUserId: userId
    });

    if (!intent) {
      return res.status(404).json({ 
        success: false, 
        message: 'Intent notification not found' 
      });
    }

    intent.status = 'acknowledged';
    intent.acknowledgedAt = new Date();
    await intent.save();

    console.log(`✅ Cleared intent ${intentId} for user ${userId}`);

    res.json({
      success: true,
      message: 'Intent notification cleared successfully'
    });

  } catch (error) {
    console.error('❌ Error clearing intent:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to clear intent notification',
      error: error.message 
    });
  }
};

/**
 * Get all intents SENT by current user (to show colors on sender's side)
 * GET /api/intent-notifications/sent
 */
exports.getSentIntents = async (req, res) => {
  try {
    const userId = req.user.userId;

    // Cleanup expired intents first
    await IntentNotification.cleanupExpired();

    // Get all pending intents FROM this user
    const intents = await IntentNotification.find({
      fromUserId: userId,
      status: 'pending',
      expiresAt: { $gt: new Date() }
    }).sort({ createdAt: -1 });

    // Manually populate user data
    const formattedIntents = await Promise.all(
      intents.map(async (intent) => {
        const toUser = await User.findOne({ userId: intent.toUserId }).select('name phoneNumber profileImage userId');
        return {
          id: intent._id,
          toUserId: toUser?.userId || intent.toUserId,
          toUserName: toUser?.name || 'Unknown',
          toUserPhone: toUser?.phoneNumber || '',
          toUserImage: toUser?.profileImage || '',
          intentType: intent.intentType,
          createdAt: intent.createdAt,
          expiresAt: intent.expiresAt
        };
      })
    );

    console.log(`📤 [INTENT CONTROLLER] User ${userId} has ${formattedIntents.length} sent intents`);

    res.json({
      success: true,
      data: formattedIntents
    });

  } catch (error) {
    console.error('❌ Error fetching sent intents:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch sent intents',
      error: error.message 
    });
  }
};

/**
 * Check if contact's status has expired and auto-clear intents
 * This is called periodically or when status updates are received
 * POST /api/intent-notifications/check-expiry
 */
exports.checkStatusExpiry = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { contactUserId, statusEndTime } = req.body;

    if (!statusEndTime) {
      return res.status(400).json({ 
        success: false, 
        message: 'Status end time is required' 
      });
    }

    const endTime = new Date(statusEndTime);
    const now = new Date();

    // If status has expired, clear the intent
    if (now >= endTime) {
      const result = await IntentNotification.updateMany(
        {
          fromUserId: userId,
          toUserId: contactUserId,
          status: 'pending',
          intentType: { $ne: 'free' } // a watch is closed by the notification itself, not by the client
        },
        {
          $set: { 
            status: 'expired',
            expiresAt: now
          }
        }
      );

      console.log(`⏰ Auto-expired ${result.modifiedCount} intents due to status expiry`);

      return res.json({
        success: true,
        message: 'Intent auto-expired due to status end',
        data: {
          expired: true,
          clearedCount: result.modifiedCount
        }
      });
    }

    res.json({
      success: true,
      message: 'Status still active',
      data: {
        expired: false
      }
    });

  } catch (error) {
    console.error('❌ Error checking status expiry:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to check status expiry',
      error: error.message 
    });
  }
};
