const cron = require('node-cron');
const User = require('../models/userModel');
const IntentNotification = require('../models/IntentNotification');
const socketManager = require('../socketManager');

const NOTIFY_TYPES = ['call', 'text', 'emergency', 'free'];
const NOTIFY_LOOKBACK_MS = 10 * 60 * 1000;
const WORDING_RANK = { emergency: 3, call: 2, text: 1, free: 0 };

/**
 * Service to automatically clear expired sub-statuses
 * Runs every minute to check for expired statuses
 */
class StatusExpirationService {
  constructor() {
    this.isRunning = false;
    this.cronJob = null;
  }

  /**
   * Check and clear expired main statuses AND sub-statuses for all users
   */
  async checkExpiredStatuses() {
    try {
      const now = new Date();
      console.log(`\n⏰ [STATUS EXPIRATION] ========== CHECK STARTED ==========`);
      console.log(`🕐 [STATUS EXPIRATION] Time: ${now.toLocaleString()}`);

      // CRITICAL FIX: Check for expired MAIN statuses
      const usersWithExpiredMainStatus = await User.find({
        $or: [
          { mainStatus: { $nin: [null, 'Available'] }, mainEndTime: { $lte: now } },
          { mainEndTime: null, status: { $nin: [null, 'Available', 'available'] }, statusUntil: { $lte: now } }
        ]
      });

      console.log(`📊 [STATUS EXPIRATION] Found ${usersWithExpiredMainStatus.length} users with expired main statuses`);

      let mainStatusCleared = 0;

      for (let user of usersWithExpiredMainStatus) {
        const oldMainStatus = user.mainStatus;

        console.log(`🔍 [STATUS EXPIRATION] User ${user.name} (${user.phoneNumber}):`);
        console.log(`   - Old main status: "${oldMainStatus}"`);
        console.log(`   - Main end time: ${user.mainEndTime}`);
        console.log(`   - Current time: ${now}`);

        // Clear main status fields
        user = await User.findOneAndUpdate(
          { _id: user._id, mainEndTime: user.mainEndTime || null, statusUntil: user.statusUntil || null, statusChangedAt: user.statusChangedAt || null },
          { $set: {
            status: 'Available', customStatus: '', statusUntil: null,
            mainStatus: 'Available', mainDuration: 0, mainDurationLabel: '',
            mainStartTime: null, mainEndTime: null,
            subStatus: null, subDuration: 0, subDurationLabel: '',
            subStartTime: null, subEndTime: null,
            statusLocation: { placeName: '', coordinates: {}, address: '', shareWithContacts: false, timestamp: now },
            statusChangedAt: now,
          } },
          { new: true }
        );
        if (!user) continue;

        console.log(`✅ [STATUS EXPIRATION] Cleared main status for ${user.name}: "${oldMainStatus}" → "Available"`);

        // Broadcast the status update to friends
        const statusData = {
          userId: user._id.toString(),
          phoneNumber: user.phoneNumber,
          name: user.name,
          status: 'Available', // Cleared!
          customStatus: '',
          statusUntil: null,
          statusLocation: user.statusLocation,
          mainStatus: 'Available', // Cleared!
          mainDuration: 0,
          mainDurationLabel: '',
          mainStartTime: null,
          mainEndTime: null,
          subStatus: user.subStatus, // Main expiry also clears any sub-status
          subDuration: user.subDuration,
          subDurationLabel: user.subDurationLabel,
          subStartTime: user.subStartTime,
          subEndTime: user.subEndTime,
          isOnline: user.isOnline,
          lastSeen: user.lastSeen,
          timestamp: now
        };

        console.log(`📡 [STATUS EXPIRATION] Broadcasting cleared main status for ${user.name}`);
        socketManager.broadcastStatusUpdate(user, statusData);

        // Notify senders who left a pending intent for this user that they are now available
        this.notifyPendingIntentSenders(user).catch(err =>
          console.error('⚠️ [STATUS EXPIRATION] Intent sender notification failed:', err.message));

        mainStatusCleared++;
      }

      // Find users with expired sub-statuses
      const usersWithExpiredSubStatus = await User.find({
        subStatus: { $ne: null },
        subEndTime: { $lte: now }
      });

      console.log(`📊 [STATUS EXPIRATION] Found ${usersWithExpiredSubStatus.length} users with expired sub-statuses`);

      let subStatusCleared = 0;

      for (let user of usersWithExpiredSubStatus) {
        const oldSubStatus = user.subStatus;

        console.log(`🔍 [STATUS EXPIRATION] User ${user.name} (${user.phoneNumber}):`);
        console.log(`   - Old sub-status: "${oldSubStatus}"`);
        console.log(`   - Sub end time: ${user.subEndTime}`);
        console.log(`   - Current time: ${now}`);

        // Clear sub-status fields
        user = await User.findOneAndUpdate(
          { _id: user._id, subEndTime: user.subEndTime, statusChangedAt: user.statusChangedAt || null },
          { $set: {
            subStatus: null, subDuration: 0, subDurationLabel: '',
            subStartTime: null, subEndTime: null, statusChangedAt: now,
          } },
          { new: true }
        );
        if (!user) continue;

        console.log(`✅ [STATUS EXPIRATION] Cleared sub-status for ${user.name}: "${oldSubStatus}"`);

        // Broadcast the status update to friends
        const statusData = {
          userId: user._id.toString(),
          phoneNumber: user.phoneNumber,
          name: user.name,
          status: user.status,
          customStatus: user.customStatus,
          statusUntil: user.statusUntil,
          mainStatus: user.mainStatus,
          mainDuration: user.mainDuration,
          mainDurationLabel: user.mainDurationLabel,
          mainStartTime: user.mainStartTime,
          mainEndTime: user.mainEndTime,
          subStatus: null, // Cleared!
          subDuration: 0,
          subDurationLabel: '',
          subStartTime: null,
          subEndTime: null,
          isOnline: user.isOnline,
          lastSeen: user.lastSeen,
          timestamp: now
        };

        console.log(`📡 [STATUS EXPIRATION] Broadcasting cleared sub-status for ${user.name}`);
        socketManager.broadcastStatusUpdate(user, statusData);

        subStatusCleared++;
      }

      console.log(`\n📈 [STATUS EXPIRATION] Summary:`);
      console.log(`   • Main statuses cleared: ${mainStatusCleared}`);
      console.log(`   • Sub-statuses cleared: ${subStatusCleared}`);
      console.log(`   • Total statuses cleared: ${mainStatusCleared + subStatusCleared}`);
      console.log(`⏰ [STATUS EXPIRATION] ========== CHECK COMPLETED ==========\n`);

      return mainStatusCleared + subStatusCleared;
    } catch (error) {
      console.error('❌ [STATUS EXPIRATION] Error checking expired statuses:', error);
      return 0;
    }
  }

  /** True when a status that was running is now gone (ended by hand rather than by its timer). */
  statusJustEnded(previous, next) {
    const running = (label) => !!label && !/^(available|no status)$/i.test(String(label).trim());
    return running(previous) && !running(next);
  }

  /**
   * Notify senders with pending intent notifications for a user whose status
   * just ended that the recipient is now available. Marks those intents expired.
   */
  async notifyPendingIntentSenders(user) {
    try {
      // Waves and nudges are hellos, not requests to be told; they just lapse on their own.
      const intents = await IntentNotification.find({
        toUserId: user.userId,
        status: 'pending',
        // An intent expires at the same moment the status ends and this runs just after, so look back a little.
        expiresAt: { $gt: new Date(Date.now() - NOTIFY_LOOKBACK_MS) },
        intentType: { $in: NOTIFY_TYPES }
      });
      if (!intents.length) return;

      const fcmService = require('./fcmNotificationService');
      const recipientName = user.name || 'Your contact';

      // One ping per sender, worded by their strongest intent; every intent of theirs is closed.
      const bySender = new Map();
      for (const intent of intents) {
        bySender.set(intent.fromUserId, [...(bySender.get(intent.fromUserId) || []), intent]);
      }

      for (const [senderId, group] of bySender) {
        try {
          const lead = group.reduce((best, next) => (WORDING_RANK[next.intentType] > WORDING_RANK[best.intentType] ? next : best));
          socketManager.broadcastToUser(senderId, 'intent:recipient_available', {
            toUserId: user.userId,
            name: recipientName,
            phoneNumber: user.phoneNumber,
            profileImage: user.profileImage,
            intentType: lead.intentType
          });

          if (fcmService.isEnabled()) {
            const watchOnly = lead.intentType === 'free';
            await fcmService.sendVisibleNotification(senderId, {
              title: watchOnly ? 'Status ended' : 'Available now',
              body: watchOnly ? `${recipientName}'s status has ended` : `${recipientName} is available now`,
              data: {
                type: 'intent_recipient_available',
                toUserId: String(user.userId),
                intentType: String(lead.intentType)
              },
              channelId: 'syncup-general-channel'
            });
          }

          for (const intent of group) {
            intent.status = 'expired';
            await intent.save();
          }
          console.log(`🔔 [STATUS EXPIRATION] Notified ${senderId} that ${user.userId}'s status ended`);
        } catch (innerErr) {
          console.error('⚠️ [STATUS EXPIRATION] Failed to notify intent sender:', innerErr.message);
        }
      }
    } catch (error) {
      console.error('❌ [STATUS EXPIRATION] notifyPendingIntentSenders error:', error);
    }
  }

  /**
   * Start the cron job (runs every minute)
   */
  start() {
    if (this.isRunning) {
      console.log('⚠️ [STATUS EXPIRATION] Service already running');
      return;
    }

    // Run every minute: * * * * *
    this.cronJob = cron.schedule('* * * * *', async () => {
      await this.checkExpiredStatuses();
    });

    this.isRunning = true;
    console.log('✅ [STATUS EXPIRATION] Service started (runs every minute)');
    console.log('📅 [STATUS EXPIRATION] Schedule: * * * * * (every minute)');

    // Run immediately on startup
    console.log('🚀 [STATUS EXPIRATION] Running initial check...');
    setTimeout(() => {
      this.checkExpiredStatuses();
    }, 5000); // Wait 5 seconds after server start
  }

  /**
   * Stop the cron job
   */
  stop() {
    if (this.cronJob) {
      this.cronJob.stop();
      this.isRunning = false;
      console.log('🛑 [STATUS EXPIRATION] Service stopped');
    }
  }

  /**
   * Get service status
   */
  getStatus() {
    return {
      isRunning: this.isRunning,
      schedule: '* * * * * (every minute)'
    };
  }
}

// Export singleton instance
module.exports = new StatusExpirationService();
