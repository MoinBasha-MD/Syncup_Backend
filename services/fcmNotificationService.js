const admin = require('firebase-admin');
const path = require('path');
const User = require('../models/userModel');
const { withMediaToken } = require('../utils/mediaToken');
const { excludeConfirmedToken, isInvalidRegistrationToken } = require('./backgroundNotificationReceipt');

// Transient network errors that warrant a retry (DNS failures, timeouts,
// connection resets, etc.). These are typically temporary and resolve
// within a few seconds — without retry, the notification is silently lost.
const RETRYABLE_ERROR_CODES = [
  'EAI_AGAIN',      // DNS lookup temporarily failed
  'EAI_NODATA',     // DNS server returned no answer
  'ECONNRESET',     // Connection reset by peer
  'ETIMEDOUT',      // Connection timed out
  'ENETUNREACH',    // Network is unreachable
  'EHOSTUNREACH',   // Host is unreachable
  'ECONNREFUSED',   // Connection refused (transient)
  'app/network-error', // Firebase Admin SDK network error code
];

const MAX_FCM_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 2000; // 2s, 4s, 8s

class FCMNotificationService {
  constructor() {
    this.initialized = false;
    this.fcmEnabled = false;
  }

  /**
   * Check if an error is a transient network error that warrants retry.
   */
  _isRetryableError(error) {
    if (!error) return false;
    const code = error.code || error.errorInfo?.code || '';
    const message = error.message || error.errorInfo?.message || '';
    // Check by error code
    if (RETRYABLE_ERROR_CODES.includes(code)) return true;
    // Check by message content (getaddrinfo errors, network errors)
    if (message.includes('EAI_AGAIN') || message.includes('getaddrinfo')) return true;
    if (message.includes('network-error') || message.includes('ETIMEDOUT')) return true;
    if (message.includes('ECONNRESET') || message.includes('socket hang up')) return true;
    return false;
  }

  /**
   * Send an FCM multicast message with retry logic for transient network errors.
   * DNS failures (EAI_AGAIN) and connection timeouts are automatically retried
   * with exponential backoff so notifications aren't silently lost.
   * Each attempt is wrapped in a 15s timeout so a hung DNS resolution or
   * stalled HTTP/2 connection can't block the process indefinitely.
   */
  async _sendWithRetry(message, label = 'FCM') {
    const FCM_TIMEOUT_MS = 15000; // 15s per attempt
    let lastError = null;
    for (let attempt = 1; attempt <= MAX_FCM_RETRIES; attempt++) {
      try {
        const response = await Promise.race([
          admin.messaging().sendEachForMulticast(message),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`FCM ${label} timed out after ${FCM_TIMEOUT_MS}ms`)), FCM_TIMEOUT_MS)
          ),
        ]);
        return response;
      } catch (error) {
        lastError = error;
        const retryable = this._isRetryableError(error) || (error.message && error.message.includes('timed out'));
        if (retryable && attempt < MAX_FCM_RETRIES) {
          const delay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
          console.warn(`⚠️ [FCM] ${label} attempt ${attempt}/${MAX_FCM_RETRIES} failed with transient error, retrying in ${delay}ms...`);
          await new Promise(resolve => setTimeout(resolve, delay));
        } else {
          throw error;
        }
      }
    }
    throw lastError;
  }

  /**
   * Initialize Firebase Admin SDK with service account
   */
  initialize() {
    try {
      console.log('🔔 [FCM] Initializing Firebase Admin SDK...');

      // Check if already initialized
      if (admin.apps.length > 0) {
        console.log('✅ [FCM] Firebase Admin already initialized');
        this.fcmEnabled = true;
        this.initialized = true;
        return;
      }

      // Load service account from config folder
      const serviceAccountPath = path.join(__dirname, '../config/firebase-service-account.json');
      const serviceAccount = require(serviceAccountPath);

      // Initialize Firebase Admin
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        projectId: serviceAccount.project_id
      });

      this.fcmEnabled = true;
      this.initialized = true;
      console.log('✅ [FCM] Firebase Admin SDK initialized successfully');
      console.log(`✅ [FCM] Project: ${serviceAccount.project_id}`);
    } catch (error) {
      console.error('❌ [FCM] Failed to initialize Firebase Admin SDK:', error.message);
      console.log('⚠️ [FCM] FCM notifications will be disabled');
      this.fcmEnabled = false;
      this.initialized = false;
    }
  }

  /**
   * Send wakeup notification to user's device(s)
   * This is a silent notification that wakes the app to reconnect WebSocket
   */
  async sendWakeupNotification(userId, messageData, options = {}) {
    if (!this.fcmEnabled) {
      console.log('⚠️ [FCM] FCM is disabled - skipping notification');
      return { success: false, reason: 'FCM disabled' };
    }

    try {
      // Get user's FCM tokens
      const user = await User.findOne({ userId }).select('fcmTokens');
      
      console.log(`🔍 [FCM DEBUG] User lookup result:`, {
        userFound: !!user,
        userId: userId,
        hasFcmTokens: user ? !!user.fcmTokens : false,
        tokenCount: user && user.fcmTokens ? user.fcmTokens.length : 0,
        tokens: user && user.fcmTokens ? user.fcmTokens.map(t => ({
          platform: t.platform,
          addedAt: t.addedAt
        })) : []
      });
      
      if (!user || !user.fcmTokens || user.fcmTokens.length === 0) {
        console.log(`⚠️ [FCM] No FCM tokens found for user: ${userId}`);
        return { success: false, reason: 'No FCM tokens' };
      }

      const tokens = excludeConfirmedToken(user.fcmTokens.map(t => t.token), options.excludeToken);
      if (!tokens.length) return { success: true, reason: 'Already delivered' };
      console.log(`📱 [FCM] Sending wakeup notification to ${tokens.length} device(s)`);

      // Create notification payload with both notification and data
      // CRITICAL: notification field required for Android 12+ to wake app when closed
      // CRITICAL: All data fields MUST be strings (Firebase requirement)
      const message = {
        notification: {
          title: messageData.senderName || 'New Message',
          body: messageData.viaMaya ? 'Sent to several people' : 'New message' // never the text, for privacy
        },
        data: {
          type: 'chat_message',
          action: 'reconnect_websocket',
          senderId: String(messageData.senderId || ''),
          senderName: String(messageData.senderName || ''),
          senderProfileImage: String(withMediaToken(messageData.senderProfileImage || '', userId) || ''),
          messageId: String(messageData.messageId || ''),
          chatId: String(messageData.senderId || ''),
          ...(messageData.viaMaya ? { viaMaya: 'true' } : {}),
          timestamp: new Date().toISOString()
        },
        tokens: tokens,
        android: {
          priority: 'high',
          ttl: 7 * 24 * 60 * 60 * 1000, // a week: a phone that was off still hears about its messages
          notification: {
            // Must match a channel the app creates. Maya's has no sound; an app
            // without it falls back to the chat channel (AndroidManifest.xml).
            channelId: messageData.viaMaya ? 'syncup-maya-channel' : 'syncup-chat-channel',
            ...(messageData.viaMaya ? {} : { sound: 'mess_tone' }), // Custom notification sound
            priority: messageData.viaMaya ? 'low' : 'high',
            defaultSound: false,
            defaultVibrateTimings: false,
            defaultLightSettings: false,
            color: '#6E1229', // the app's wine red
            icon: 'ic_notification',
            tag: String(messageData.senderId || ''),
            visibility: 'public'
          }
        },
        apns: {
          payload: {
            aps: {
              sound: 'default',
              badge: 1,
              contentAvailable: true
            }
          }
        }
      };

      // Send notification (with retry for transient network errors)
      const response = await this._sendWithRetry(message, 'Wakeup');

      console.log(`✅ [FCM] Wakeup notification sent - Success: ${response.successCount}, Failed: ${response.failureCount}`);

      // Process results and cleanup invalid tokens
      if (response.failureCount > 0) {
        const invalidTokens = [];
        response.responses.forEach((resp, idx) => {
          if (!resp.success) {
            if (isInvalidRegistrationToken(resp.error?.code)) invalidTokens.push(tokens[idx]);
            console.log(`❌ [FCM] Error code: ${resp.error?.code}`);
            console.log(`❌ [FCM] Error message: ${resp.error?.message}`);
          }
        });

        // Remove ALL invalid tokens from database
        if (invalidTokens.length > 0) {
          await User.updateOne(
            { userId },
            { $pull: { fcmTokens: { token: { $in: invalidTokens } } } }
          );
          console.log(`🧹 [FCM] Cleaned up ${invalidTokens.length} invalid token(s)`);
        }
      }

      // Update lastUsed timestamp for successful tokens
      if (response.successCount > 0) {
        const successfulTokens = [];
        response.responses.forEach((resp, idx) => {
          if (resp.success) {
            successfulTokens.push(tokens[idx]);
          }
        });

        if (successfulTokens.length > 0) {
          await User.updateOne(
            { userId },
            { 
              $set: { 
                'fcmTokens.$[elem].lastUsed': new Date() 
              } 
            },
            { 
              arrayFilters: [{ 'elem.token': { $in: successfulTokens } }] 
            }
          );
        }
      }

      return {
        success: response.successCount > 0,
        successCount: response.successCount,
        failureCount: response.failureCount
      };

    } catch (error) {
      console.error('❌ [FCM] Error sending wakeup notification:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Send notification with visible message (for important alerts)
   */
  async sendVisibleNotification(userId, notification) {
    if (!this.fcmEnabled) {
      console.log('⚠️ [FCM] FCM is disabled - skipping notification');
      return { success: false, reason: 'FCM disabled' };
    }

    try {
      const user = await User.findOne({ userId }).select('fcmTokens');
      
      if (!user || !user.fcmTokens || user.fcmTokens.length === 0) {
        console.log(`⚠️ [FCM] No FCM tokens found for user: ${userId}`);
        return { success: false, reason: 'No FCM tokens' };
      }

      const tokens = user.fcmTokens.map(t => t.token);

      // Convert all data fields to strings (Firebase requirement)
      const dataFields = notification.data || {};
      const stringifiedData = {};
      for (const [key, value] of Object.entries(dataFields)) {
        stringifiedData[key] = String(value);
      }

      const message = {
        notification: {
          title: notification.title,
          body: notification.body
        },
        data: stringifiedData,
        tokens: tokens,
        android: {
          priority: 'high',
          notification: {
            sound: notification.sound || 'default',
            channelId: notification.channelId || 'syncup-general-channel'
          }
        }
      };

      const response = await this._sendWithRetry(message, 'Visible');

      console.log(`✅ [FCM] Visible notification sent - Success: ${response.successCount}, Failed: ${response.failureCount}`);

      return {
        success: response.successCount > 0,
        successCount: response.successCount,
        failureCount: response.failureCount
      };

    } catch (error) {
      console.error('❌ [FCM] Error sending visible notification:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Server-driven v2 envelope notification — the tray rendering is driven
   * entirely by the envelope (category accent, group tag, big image); the app
   * routes taps off `data.action` generically.
   * @param {object} envelope built by notificationDispatcher.buildEnvelope
   * @param {string} accentColor hex colour for the tray icon tint
   */
  async sendEnvelopeNotification(userId, envelope, accentColor, opts = {}) {
    if (!this.fcmEnabled) {
      console.log('⚠️ [FCM] FCM is disabled - skipping notification');
      return { success: false, reason: 'FCM disabled' };
    }

    try {
      const user = await User.findOne({ userId }).select('fcmTokens');

      if (!user || !user.fcmTokens || user.fcmTokens.length === 0) {
        console.log(`⚠️ [FCM] No FCM tokens found for user: ${userId}`);
        return { success: false, reason: 'No FCM tokens' };
      }

      const tokens = user.fcmTokens.map(t => t.token);

      // Lazy require — openNetworkNotify ↔ notificationDispatcher ↔ this
      // service form a cycle; resolved at call time like the other services.
      const { toPushData } = require('./openNetworkNotify');

      // The OS fetches notification images outside the app — attach signed
      // media tokens to our /uploads URLs before they go into the payload.
      const pushEnvelope = {
        ...envelope,
        ...(envelope.image ? { image: withMediaToken(envelope.image, userId) } : {}),
        ...(envelope.avatar ? { avatar: withMediaToken(envelope.avatar, userId) } : {}),
      };

      // Silent (data-only) push for DND/Sleeping recipients — wakes the app
      // so the request is there when they look, without making noise now.
      const silent = opts.silent === true;

      const message = {
        ...(silent
          ? {}
          : {
              notification: {
                title: envelope.title,
                body: envelope.body,
                ...(pushEnvelope.image ? { imageUrl: pushEnvelope.image } : {}),
              },
            }),
        data: toPushData(pushEnvelope),
        tokens: tokens,
        android: {
          priority: 'high',
          ...(silent
            ? {}
            : {
                notification: {
                  channelId: 'syncup-general-channel',
                  color: accentColor || '#6B1E2E',
                  ...(envelope.groupKey ? { tag: envelope.groupKey } : {}),
                  icon: 'ic_notification',
                  sound: 'default',
                  priority: 'high',
                },
              }),
        },
        apns: {
          ...(silent ? { headers: { 'apns-push-type': 'background', 'apns-priority': '5' } } : {}),
          payload: {
            aps: silent
              ? { 'content-available': 1 }
              : {
                  sound: 'default',
                  ...(envelope.groupKey ? { 'thread-id': envelope.groupKey } : {}),
                  ...(envelope.image ? { 'mutable-content': 1 } : {}),
                },
          },
        },
      };

      const response = await this._sendWithRetry(message, 'Envelope');

      console.log(`✅ [FCM] Envelope notification sent - Success: ${response.successCount}, Failed: ${response.failureCount}`);

      return {
        success: response.successCount > 0,
        successCount: response.successCount,
        failureCount: response.failureCount
      };

    } catch (error) {
      console.error('❌ [FCM] Error sending envelope notification:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Send test notification (for testing FCM functionality)
   */
  async sendTestNotification(userId, notification) {
    if (!this.fcmEnabled) {
      console.log('⚠️ [FCM] FCM is disabled - skipping test notification');
      return { success: false, reason: 'FCM disabled' };
    }

    try {
      const user = await User.findOne({ userId }).select('fcmTokens name');
      
      if (!user || !user.fcmTokens || user.fcmTokens.length === 0) {
        console.log(`⚠️ [FCM] No FCM tokens found for user: ${userId}`);
        return { success: false, reason: 'No FCM tokens' };
      }

      const tokens = user.fcmTokens.map(t => t.token);

      console.log(`🧪 [FCM TEST] Sending test notification to ${user.name} (${tokens.length} tokens)`);

      // Convert all data fields to strings (Firebase requirement)
      const additionalData = notification.data || {};
      const stringifiedAdditionalData = {};
      for (const [key, value] of Object.entries(additionalData)) {
        stringifiedAdditionalData[key] = String(value);
      }

      const message = {
        notification: {
          title: notification.title || '🧪 Test Notification',
          body: notification.body || 'This is a test notification from Syncup!'
        },
        data: {
          type: 'test',
          userId: String(userId),
          timestamp: new Date().toISOString(),
          ...stringifiedAdditionalData
        },
        tokens: tokens,
        android: {
          priority: 'high',
          notification: {
            sound: 'default',
            channelId: 'syncup-general-channel',
            color: '#6E1229'
          }
        },
        apns: {
          payload: {
            aps: {
              sound: 'default',
              badge: 1
            }
          }
        }
      };

      const response = await this._sendWithRetry(message, 'Test');

      console.log(`✅ [FCM TEST] Notification sent - Success: ${response.successCount}, Failed: ${response.failureCount}`);

      // Log individual results
      response.responses.forEach((resp, idx) => {
        if (resp.success) {
          console.log(`  ✅ Token ${idx + 1}: Delivered`);
        } else {
          console.log(`  ❌ Token ${idx + 1}: Failed - ${resp.error?.message}`);
        }
      });

      return {
        success: response.successCount > 0,
        sentCount: response.successCount,
        failedCount: response.failureCount,
        totalTokens: tokens.length
      };

    } catch (error) {
      console.error('❌ [FCM TEST] Error sending test notification:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Send incoming call notification (for offline users)
   * This triggers a full-screen call notification like WhatsApp/Instagram
   */
  async sendCallNotification(userId, callData) {
    if (!this.fcmEnabled) {
      console.log('⚠️ [FCM] FCM is disabled - skipping call notification');
      return { success: false, reason: 'FCM disabled' };
    }

    try {
      const user = await User.findOne({ userId }).select('fcmTokens');
      
      if (!user || !user.fcmTokens || user.fcmTokens.length === 0) {
        console.log(`⚠️ [FCM] No FCM tokens found for user: ${userId}`);
        return { success: false, reason: 'No FCM tokens' };
      }

      const tokens = user.fcmTokens.map(t => t.token);
      console.log(`📞 [FCM CALL] Sending call notification to ${tokens.length} device(s)`);

      // DATA-ONLY high-priority message on Android — the app's headless FCM
      // handler owns the UI (native full-screen incoming-call notification).
      // No top-level `notification` and no `android.notification`: a
      // system-rendered tray copy would double-ring the native UI and can't
      // carry a real full-screen intent.
      // Offer SDP is intentionally omitted — it can exceed FCM's 4KB data
      // limit; the client fetches it via call:resume on wake.
      const message = {
        data: {
          type: callData.kind === 'group' ? 'incoming_group_call' : 'incoming_call',
          ...(callData.kind === 'group' ? {
            groupId: String(callData.groupId || ''),
            inviterId: String(callData.inviterId || ''),
            hostName: String(callData.hostName || ''),
          } : {}),
          callId: String(callData.callId),
          callerId: String(callData.callerId),
          callerName: String(callData.callerName || 'Unknown'),
          callerAvatar: String(withMediaToken(callData.callerAvatar || '', userId)), // signed: a phone just woken has no token yet
          receiverName: String(callData.receiverName || ''),
          receiverAvatar: String(withMediaToken(callData.receiverAvatar || '', userId)),
          callType: String(callData.callType), // 'voice' or 'video'
          // 'p2p'|'livekit' — lets a cold-started app expect the envelope via
          // call:resume instead of an offer (envelope itself never rides FCM).
          transport: String(callData.transport || 'p2p'),
          timestamp: String(callData.timestamp || new Date().toISOString()),
          expiresAt: String(callData.expiresAt || ''),
          serverNow: String(callData.serverNow || Date.now()),
          callWaiting: String(callData.callWaiting || 'false')
        },
        tokens: tokens,
        android: {
          priority: 'high',
          ttl: 30000, // 30 seconds - call expires quickly
        },
        apns: {
          payload: {
            aps: {
              alert: {
                title: String(callData.callerName || 'Unknown'),
                body: `Incoming ${callData.callType} call`
              },
              sound: 'ring_tone.aiff',
              badge: 1,
              contentAvailable: true,
              category: 'CALL_INVITATION'
            }
          }
        }
      };

      const response = await this._sendWithRetry(message, 'Call');

      console.log(`✅ [FCM CALL] Call notification sent - Success: ${response.successCount}, Failed: ${response.failureCount}`);

      // Cleanup invalid tokens
      if (response.failureCount > 0) {
        const invalidTokens = [];
        response.responses.forEach((resp, idx) => {
          if (!resp.success) {
            // Only a token Firebase calls invalid is dropped; a passing network error must not cut a phone off.
            if (isInvalidRegistrationToken(resp.error?.code)) invalidTokens.push(tokens[idx]);
            console.log(`❌ [FCM CALL] Token failed: ${resp.error?.code} - ${resp.error?.message}`);
          }
        });

        if (invalidTokens.length > 0) {
          await User.updateOne(
            { userId },
            { $pull: { fcmTokens: { token: { $in: invalidTokens } } } }
          );
          console.log(`🧹 [FCM CALL] Cleaned up ${invalidTokens.length} invalid token(s)`);
        }
      }

      return {
        success: response.successCount > 0,
        successCount: response.successCount,
        failureCount: response.failureCount
      };

    } catch (error) {
      console.error('❌ [FCM CALL] Error sending call notification:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Send a data-only high-priority FCM message.
   * Data-only messages run the app's setBackgroundMessageHandler even when the
   * app is killed — used for device actions (e.g. Primary Time device mode)
   * that must execute without any tray notification.
   */
  async sendDataNotification(userId, dataFields = {}, options = {}) {
    if (!this.fcmEnabled) {
      console.log('⚠️ [FCM DATA] FCM is disabled - skipping data message');
      return { success: false, reason: 'FCM disabled' };
    }

    try {
      const user = await User.findOne({ userId }).select('fcmTokens');

      if (!user || !user.fcmTokens || user.fcmTokens.length === 0) {
        console.log(`⚠️ [FCM DATA] No FCM tokens found for user: ${userId}`);
        return { success: false, reason: 'No FCM tokens' };
      }

      const tokens = user.fcmTokens.map(t => t.token);

      // All data fields MUST be strings (Firebase requirement)
      const stringifiedData = {};
      for (const [key, value] of Object.entries(dataFields)) {
        stringifiedData[key] = String(value);
      }

      const message = {
        data: stringifiedData,
        tokens: tokens,
        android: {
          priority: 'high',
          ttl: options.ttlMs || 10 * 60 * 1000, // 10 minutes default
        },
        apns: {
          headers: { 'apns-push-type': 'background', 'apns-priority': '5' },
          payload: { aps: { contentAvailable: true } },
        },
      };

      const response = await this._sendWithRetry(message, 'Data');

      console.log(`✅ [FCM DATA] Data message sent - Success: ${response.successCount}, Failed: ${response.failureCount}`);

      // Cleanup invalid tokens
      if (response.failureCount > 0) {
        const invalidTokens = [];
        response.responses.forEach((resp, idx) => {
          if (!resp.success) {
            // Only a token Firebase calls invalid is dropped; a passing network error must not cut a phone off.
            if (isInvalidRegistrationToken(resp.error?.code)) invalidTokens.push(tokens[idx]);
            console.log(`❌ [FCM DATA] Token failed: ${resp.error?.code} - ${resp.error?.message}`);
          }
        });

        if (invalidTokens.length > 0) {
          await User.updateOne(
            { userId },
            { $pull: { fcmTokens: { token: { $in: invalidTokens } } } }
          );
          console.log(`🧹 [FCM DATA] Cleaned up ${invalidTokens.length} invalid token(s)`);
        }
      }

      return {
        success: response.successCount > 0,
        successCount: response.successCount,
        failureCount: response.failureCount
      };
    } catch (error) {
      console.error('❌ [FCM DATA] Error sending data message:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Check if FCM is enabled and ready
   */
  isEnabled() {
    return this.fcmEnabled && this.initialized;
  }
}

// Export singleton instance
module.exports = new FCMNotificationService();
