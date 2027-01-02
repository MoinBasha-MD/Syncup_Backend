const mongoose = require('mongoose');
const IntentNotification = require('../models/IntentNotification');
const User = require('../models/userModel');
const socketManager = require('../socketManager');
const friendlyPush = require('../services/friendlyPush');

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
const KNOCK_REASONS = ['quick', 'catch_up', 'important'];
const KNOCK_REPLIES = ['come_in', 'ten_min', 'text_me', 'not_now'];
const RECENT_DAYS = 14;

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
    const reason = intentType === 'call' ? req.body.reason ?? null : null;
    if (reason !== null && !KNOCK_REASONS.includes(reason)) {
      return res.status(400).json({ success: false, message: `Invalid reason. Must be one of: ${KNOCK_REASONS.join(', ')}` });
    }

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
      // A status can be extended, so a watch never lapses before a full day. It is closed as soon as the status ends.
      const watchExpiry = new Date(Math.max(now.getTime() + DAY_MS, window.endsAt ? window.endsAt.getTime() + WATCH_GRACE_MS : 0));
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

    // Stays for a day, or past the end of a longer status, whose end closes it (see notifyPendingIntentSenders).
    const window = mainStatusWindow(toUser, now);
    const expiresAt = new Date(Math.max(now.getTime() + DAY_MS, window.endsAt ? window.endsAt.getTime() + WATCH_GRACE_MS : 0));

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
      Object.assign(existingIntent, { reason, reply: null, repliedAt: null });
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
        reason,
        status: 'pending',
        expiresAt
      });

      await intent.save();
      console.log(`🔔 Created intent notification: ${fromUserId} -> ${toUserId} (${intentType})`);
    }

    // Get sender info for WebSocket broadcast
    const fromUser = await User.findOne({ userId: fromUserId }).select('userId name phoneNumber profileImage');

    // Live for an open app, and a push for a closed one
    const broadcastData = {
      type: 'intent_notification',
      fromUserId: fromUserId,
      fromUserName: fromUser.name,
      fromUserPhone: fromUser.phoneNumber,
      fromUserImage: fromUser.profileImage,
      intentType,
      reason,
      timestamp: new Date().toISOString()
    };

    socketManager.broadcastToUser(toUserId, 'intent:new', broadcastData);
    void friendlyPush({
      toUserId, from: { userId: fromUserId, name: fromUser.name, profileImage: fromUser.profileImage },
      kind: intentType === 'call' ? 'knock' : intentType, variant: reason || 'none', data: { intentType, reason },
    });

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
      reason: intent.reason,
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
        status: 'pending',
        intentType: { $ne: 'free' } // other people's private watches are not mine to close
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
 * Answer a knock. The person who knocked hears about it at once.
 * POST /api/intent-notifications/:intentId/reply  { reply }
 */
exports.replyToKnock = async (req, res) => {
  try {
    const { reply } = req.body || {};
    if (!KNOCK_REPLIES.includes(reply)) {
      return res.status(400).json({ success: false, message: `Invalid reply. Must be one of: ${KNOCK_REPLIES.join(', ')}` });
    }
    const me = req.user;
    const intent = mongoose.isValidObjectId(req.params.intentId)
      ? await IntentNotification.findOneAndUpdate(
        { _id: req.params.intentId, toUserId: me.userId, intentType: 'call' },
        { $set: { reply, repliedAt: new Date(), status: 'acknowledged', acknowledgedAt: new Date() } }, { new: true })
      : null;
    if (!intent) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Knock not found' });
    socketManager.broadcastToUser(intent.fromUserId, 'intent:reply', {
      intentId: String(intent._id), fromUserId: me.userId, fromUserName: me.name, fromUserImage: me.profileImage || null, reply,
    });
    void friendlyPush({ toUserId: intent.fromUserId, from: me, kind: 'reply', variant: reply, data: { reply } });
    return res.json({ success: true, data: { reply } });
  } catch (error) {
    console.error('❌ Error answering a knock:', error.message);
    return res.status(500).json({ success: false, message: 'Could not send your answer' });
  }
};

/**
 * The activity page: what people sent me lately, and the answers to my knocks.
 * GET /api/intent-notifications/recent
 * `?joins=1` also tells who joined a status of mine. Apps from before 2026-12-26 don't ask and wouldn't know what it is.
 */
exports.getRecent = async (req, res) => {
  try {
    const me = req.user.userId;
    const rows = await IntentNotification.find({
      createdAt: { $gt: new Date(Date.now() - RECENT_DAYS * DAY_MS) },
      $or: [{ toUserId: me, intentType: { $nin: req.query?.joins === '1' ? ['free'] : ['free', 'joined'] } }, { fromUserId: me, intentType: 'call', reply: { $ne: null } }],
    }).sort({ createdAt: -1 }).limit(100).lean();
    const otherOf = (row) => (row.toUserId === me ? row.fromUserId : row.toUserId);
    const people = await User.find({ userId: { $in: rows.map(otherOf) } }).select('userId name profileImage').lean();
    const byId = new Map(people.map(person => [person.userId, person]));
    res.json({
      success: true,
      data: rows.filter(row => byId.has(otherOf(row))).map(row => ({
        id: String(row._id), mine: row.fromUserId === me, userId: otherOf(row),
        name: byId.get(otherOf(row)).name, profileImage: byId.get(otherOf(row)).profileImage || null,
        intentType: row.intentType, reason: row.reason || null, reply: row.reply || null,
        at: row.fromUserId === me ? row.repliedAt : row.createdAt,
        // Still worth answering. Opening the activity page marks things as read, which does not answer a knock.
        open: row.expiresAt > new Date() && (row.intentType === 'call' ? !row.reply && row.status !== 'expired' : row.status === 'pending'),
      })),
    });
  } catch (error) {
    console.error('❌ Error reading recent activity:', error.message);
    res.status(500).json({ success: false, message: 'Could not load your activity' });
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
