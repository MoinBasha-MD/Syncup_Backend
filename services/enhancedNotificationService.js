const User = require('../models/userModel');
const Notification = require('../models/Notification');
const ChatMute = require('../models/ChatMute');
// Lazy require to break circular dependency with socketManager
const getSocketManager = () => require('../socketManager');
const fcmNotificationService = require('./fcmNotificationService');
const { confirmedSocketToken } = require('./backgroundNotificationReceipt');
const { withMediaToken } = require('../utils/mediaToken');

/**
 * Enhanced Backend Notification Service (WebSocket + FCM)
 * Handles WebSocket events with FCM fallback for offline users
 */
class EnhancedNotificationService {
  constructor() {
    this.notificationStats = {
      totalSent: 0,
      totalDelivered: 0,
      totalClicked: 0,
      totalFailed: 0
    };
    
    console.log('🔔 Enhanced Notification Service initialized (WebSocket + FCM)');
  }

  /**
   * Send enhanced chat message notification
   */
  async sendChatMessageNotification(senderId, receiverId, message) {
    try {
      console.log('🔔 [ENHANCED BACKEND NOTIFICATIONS] Sending chat message notification');
      
      // Get sender and receiver details
      const [sender, receiver] = await Promise.all([
        User.findOne({ userId: senderId }).select('name profileImage'),
        User.findOne({ userId: receiverId }).select('deviceTokens notificationSettings')
      ]);

      if (!sender || !receiver) {
        console.log('❌ Sender or receiver not found');
        return false;
      }
      
      // Log sender profile image for debugging
      console.log('👤 [NOTIFICATION] Sender profile image from DB:', sender.profileImage);
      console.log('👤 [NOTIFICATION] Profile image type:', typeof sender.profileImage);
      console.log('👤 [NOTIFICATION] Profile image length:', sender.profileImage?.length);

      // Check notification preferences
      if (!this.shouldSendNotification(receiver, 'chat_messages')) {
        console.log('🔕 User has disabled chat message notifications');
        return false;
      }

      // Media-token-signed avatar for payloads rendered outside the app.
      const senderAvatar = withMediaToken(sender.profileImage, receiverId);

      // Persist a durable notification record so it survives even if FCM is
      // dropped (TTL expires, device offline, etc.). The frontend will sync
      // unread notifications on app resume / socket reconnect.
      try {
        await Notification.create({
          userId: receiverId,
          type: 'message',
          fromUserId: senderId,
          message: `${sender.name}: ${this.formatMessagePreview(message)}`,
          data: {
            type: 'chat_message',
            senderId,
            receiverId,
            messageId: message._id ? message._id.toString() : undefined,
            chatId: senderId,
            senderName: sender.name,
            senderProfileImage: senderAvatar,
            messageType: message.messageType,
            viaMaya: message.viaMaya,
            timestamp: new Date().toISOString()
          }
        });
        console.log('✅ [NOTIFICATION] Chat message notification persisted to Notification collection');
      } catch (dbErr) {
        console.error('❌ [NOTIFICATION] Failed to persist chat notification:', dbErr.message);
      }

      // Prepare notification data
      const notificationData = {
        title: sender.name || 'New Message',
        body: this.formatMessagePreview(message),
        data: {
          type: 'chat_message',
          senderId,
          receiverId,
          messageId: message._id,
          chatId: senderId,
          senderName: sender.name,
          timestamp: new Date().toISOString()
        },
        android: {
          channelId: 'syncup-chat-channel',
          priority: 'high',
          notification: {
            icon: 'ic_notification',
            color: '#6E1229',
            sound: 'mess_tone',
            clickAction: 'FLUTTER_NOTIFICATION_CLICK'
          }
        },
        apns: {
          payload: {
            aps: {
              sound: 'message_sound.caf',
              badge: 1,
              category: 'MESSAGE_CATEGORY'
            }
          }
        }
      };

      // Try WebSocket first
      const socketSuccess = getSocketManager().broadcastToUser(receiverId, 'notification:new', {
        type: 'chat_message',
        title: sender.name || 'New Message',
        body: this.formatMessagePreview(message),
        data: {
          type: 'chat_message',
          senderId,
          receiverId,
          messageId: message._id,
          chatId: senderId,
          senderName: sender.name,
          senderProfileImage: senderAvatar,
          viaMaya: message.viaMaya,
          timestamp: new Date().toISOString()
        },
        senderProfileImage: senderAvatar,
        timestamp: new Date().toISOString()
      });

      // Update statistics
      this.notificationStats.totalSent++;
      
      if (socketSuccess) {
        this.notificationStats.totalDelivered++;
        console.log('✅ Chat message notification sent via WebSocket');
      } else {
        console.log('⚠️ WebSocket failed - user may be offline');
      }

      // Receiver muted this sender: keep the socket update and the stored
      // notification, but don't ring their device.
      if (await ChatMute.exists({ userId: receiverId, mutedUserId: senderId })) {
        console.log('🔕 [NOTIFICATION] Receiver muted this sender — push skipped');
        return socketSuccess;
      }

      // CRITICAL FIX: Always send FCM notification regardless of WebSocket status
      // This ensures notifications work when app is in background or closed
      // ✅ FIX: Fire-and-forget — previously `await`ed, which blocked the HTTP
      // response in chat message handlers. When FCM had DNS issues (EAI_AGAIN),
      // the request hung until nginx returned 502.
      console.log('📱 [FCM] Sending push notification to ensure delivery...');

      const recipientSocket = socketSuccess ? getSocketManager().getUserSockets().get(String(receiverId)) : null;
      confirmedSocketToken(recipientSocket, message._id ? String(message._id) : '').then(excludeToken => (
        fcmNotificationService.sendWakeupNotification(receiverId, {
        senderId,
        senderName: sender.name,
        senderProfileImage: senderAvatar,
        messageId: message._id,
        messagePreview: this.formatMessagePreview(message),
        viaMaya: message.viaMaya === true
        }, { excludeToken })
      )).then((fcmResult) => {
        if (fcmResult.success) {
          console.log('✅ [FCM] Push notification sent successfully');
          if (!socketSuccess) {
            this.notificationStats.totalDelivered++;
          }
        } else {
          console.log(`⚠️ [FCM] Push notification failed: ${fcmResult.reason || 'Unknown error'}`);
          if (!socketSuccess) {
            this.notificationStats.totalFailed++;
          }
        }
      }).catch((err) => {
        console.log(`⚠️ [FCM] Push notification failed: ${err.message || 'Unknown error'}`);
        if (!socketSuccess) {
          this.notificationStats.totalFailed++;
        }
      });

      return socketSuccess;

    } catch (error) {
      console.error('❌ Error sending chat message notification:', error);
      this.notificationStats.totalFailed++;
      return false;
    }
  }

  /**
   * Core helper for all comment/reply/like engagement notifications on Vibes (feed & page posts).
   * Persists a durable `Notification` document, pushes it in real-time over WebSocket
   * (`notification:new`, same event chat messages use), and falls back to a visible FCM
   * push so the recipient is still notified when offline/backgrounded/killed.
   */
  async sendCommentActivityNotification({ recipientUserId, actorUserId, actorName, actorAvatar, type, message, data = {} }) {
    try {
      if (!recipientUserId || !actorUserId || recipientUserId === actorUserId) {
        // Never notify users about their own activity
        return false;
      }

      const notificationPayload = {
        type,
        actorId: actorUserId,
        actorName,
        // Push payloads are rendered by the OS outside the app — sign our
        // /uploads URLs with a media token bound to the recipient.
        actorAvatar: withMediaToken(actorAvatar, recipientUserId),
        ...data,
        timestamp: new Date().toISOString()
      };

      // Persist a durable notification record (comment_mention already did this; extend to all comment activity)
      try {
        await Notification.create({
          userId: recipientUserId,
          type,
          fromUserId: actorUserId,
          message,
          data: notificationPayload
        });
      } catch (dbError) {
        console.error('❌ [COMMENT NOTIFICATION] Failed to persist notification:', dbError);
      }

      // Try WebSocket first (instant, for online users) - mirrors the 'notification:blink' pattern
      const socketSuccess = getSocketManager().broadcastToUser(recipientUserId, 'notification:comment', {
        type,
        title: actorName || 'Syncup',
        body: message,
        data: notificationPayload
      });

      // Always also send a visible FCM push so background/killed devices are notified too
      // ✅ FIX: Fire-and-forget — previously `await`ed, which blocked the HTTP
      // response in comment/reply/like handlers. When FCM had DNS issues
      // (EAI_AGAIN), the request hung until nginx returned 502.
      fcmNotificationService.sendVisibleNotification(recipientUserId, {
        title: actorName || 'Syncup',
        body: message,
        channelId: 'syncup-comments-channel',
        data: notificationPayload
      }).then((fcmResult) => {
        if (socketSuccess || (fcmResult && fcmResult.success)) {
          this.notificationStats.totalDelivered++;
        } else {
          this.notificationStats.totalFailed++;
        }
      }).catch(() => {
        this.notificationStats.totalFailed++;
      });

      this.notificationStats.totalSent++;
      return socketSuccess;
    } catch (error) {
      console.error('❌ [COMMENT NOTIFICATION] Error sending comment activity notification:', error);
      this.notificationStats.totalFailed++;
      return false;
    }
  }

  /**
   * Truncate long comment/reply text for use in a notification preview.
   */
  formatCommentPreview(text, maxLength = 60) {
    if (!text) return '';
    const trimmed = text.trim();
    return trimmed.length > maxLength ? `${trimmed.substring(0, maxLength - 1)}…` : trimmed;
  }

  /** Notify a post owner that someone commented on their Vibe (feed post or page post). */
  async sendCommentNotification(postOwnerId, actor, { postId, isPagePost, pageId }, commentText) {
    return this.sendCommentActivityNotification({
      recipientUserId: postOwnerId,
      actorUserId: actor.userId,
      actorName: actor.name,
      actorAvatar: actor.profileImage,
      type: 'comment',
      message: `${actor.name} commented: "${this.formatCommentPreview(commentText)}"`,
      data: { postId, isPagePost: !!isPagePost, pageId }
    });
  }

  /** Notify a comment's author that someone replied to it. */
  async sendCommentReplyNotification(commentOwnerId, actor, { postId, commentId, isPagePost, pageId }, replyText) {
    return this.sendCommentActivityNotification({
      recipientUserId: commentOwnerId,
      actorUserId: actor.userId,
      actorName: actor.name,
      actorAvatar: actor.profileImage,
      type: 'comment_reply',
      message: `${actor.name} replied: "${this.formatCommentPreview(replyText)}"`,
      data: { postId, commentId, isPagePost: !!isPagePost, pageId }
    });
  }

  /** Notify a comment's author that someone liked their comment. */
  async sendCommentLikeNotification(commentOwnerId, actor, { postId, commentId, isPagePost, pageId }) {
    return this.sendCommentActivityNotification({
      recipientUserId: commentOwnerId,
      actorUserId: actor.userId,
      actorName: actor.name,
      actorAvatar: actor.profileImage,
      type: 'comment_like',
      message: `${actor.name} liked your comment`,
      data: { postId, commentId, isPagePost: !!isPagePost, pageId }
    });
  }

  /** Notify a reply's author that someone liked their reply. */
  async sendReplyLikeNotification(replyOwnerId, actor, { postId, commentId, replyId, isPagePost, pageId }) {
    return this.sendCommentActivityNotification({
      recipientUserId: replyOwnerId,
      actorUserId: actor.userId,
      actorName: actor.name,
      actorAvatar: actor.profileImage,
      type: 'reply_like',
      message: `${actor.name} liked your reply`,
      data: { postId, commentId, replyId, isPagePost: !!isPagePost, pageId }
    });
  }

  /** Notify a mentioned user that someone tagged them in a comment. */
  async sendCommentMentionNotification(mentionedUserId, actor, { postId, commentId, isPagePost, pageId }) {
    return this.sendCommentActivityNotification({
      recipientUserId: mentionedUserId,
      actorUserId: actor.userId,
      actorName: actor.name,
      actorAvatar: actor.profileImage,
      type: 'comment_mention',
      message: `${actor.name} mentioned you in a comment`,
      data: { postId, commentId, isPagePost: !!isPagePost, pageId }
    });
  }

  /**
   * Send status update notification
   */
  async sendStatusUpdateNotification(userId, statusData, contactIds) {
    try {
      console.log('🔔 [ENHANCED BACKEND NOTIFICATIONS] Sending status update notifications');
      
      const user = await User.findOne({ userId }).select('name profileImage');
      if (!user) {
        console.log('❌ User not found for status update');
        return false;
      }

      // Get contacts who should receive the notification
      const contacts = await User.find({
        userId: { $in: contactIds }
      }).select('userId deviceTokens notificationSettings');

      const notificationPromises = contacts.map(async (contact) => {
        // Check if contact wants status notifications
        if (!this.shouldSendNotification(contact, 'status_updates')) {
          return { success: false, reason: 'notifications_disabled' };
        }

        const notificationData = {
          title: 'Status Update',
          body: `${user.name} is now ${statusData.status}${statusData.customStatus ? `: ${statusData.customStatus}` : ''}`,
          data: {
            type: 'status_update',
            userId,
            userName: user.name,
            status: statusData.status,
            customStatus: statusData.customStatus,
            statusUntil: statusData.statusUntil,
            timestamp: new Date().toISOString()
          },
          android: {
            channelId: 'status_updates',
            priority: 'default'
          }
        };

        // Send WebSocket notification only (NO PUSH NOTIFICATIONS)
        const socketSuccess = getSocketManager().broadcastToUser(contact.userId, 'notification:status_update', notificationData.data);

        return {
          success: socketSuccess,
          contactId: contact.userId,
          webSocket: socketSuccess
        };
      });

      const results = await Promise.all(notificationPromises);
      const successCount = results.filter(r => r.success).length;

      console.log('✅ Status update notifications sent:', {
        totalContacts: contacts.length,
        successful: successCount,
        failed: contacts.length - successCount
      });

      return successCount > 0;

    } catch (error) {
      console.error('❌ Error sending status update notifications:', error);
      return false;
    }
  }

  /**
   * Send system notification
   */
  async sendSystemNotification(userId, title, message, data = {}) {
    try {
      console.log('🔔 [ENHANCED BACKEND NOTIFICATIONS] Sending system notification');
      
      const user = await User.findOne({ userId }).select('deviceTokens notificationSettings');
      if (!user) {
        console.log('❌ User not found for system notification');
        return false;
      }

      const notificationData = {
        title,
        body: message,
        data: {
          type: 'system',
          ...data,
          timestamp: new Date().toISOString()
        },
        android: {
          channelId: 'system_notifications',
          priority: 'default'
        }
      };

      const socketSuccess = getSocketManager().broadcastToUser(userId, 'notification:system', notificationData.data);

      return socketSuccess;

    } catch (error) {
      console.error('❌ Error sending system notification:', error);
      return false;
    }
  }

  /**
   * Generic notification for modules without a dedicated method (e.g. friend
   * requests). Routes through the shared v2 dispatcher so it gets the same
   * three channels as every other notification: in-app banner (socket),
   * persisted Notification row (list + offline sync) and FCM tray push.
   */
  async sendNotification(userId, {
    type,
    title,
    message,
    data = {},
    category = 'system',
    action,
    groupKey,
    avatar,
  } = {}) {
    if (!userId || !type) return false;
    try {
      this.notificationStats.totalSent++;
      // Lazy require — dispatcher ↔ notification services form a cycle.
      const { dispatchNotification } = require('./notificationDispatcher');
      await dispatchNotification({
        toUserId: userId,
        fromUserId: data.fromUserId,
        type,
        category,
        title: title || 'Syncup',
        body: message || '',
        avatar,
        groupKey,
        action,
        data,
      });
      this.notificationStats.totalDelivered++;
      return true;
    } catch (error) {
      console.error('❌ [NOTIFICATION] sendNotification failed:', error);
      this.notificationStats.totalFailed++;
      return false;
    }
  }

  /**
   * Note: Push notifications removed - using WebSocket notifications only
   * This method is kept for backward compatibility but does nothing
   */
  async sendToUserDevices(user, notificationData) {
    console.log('📱 Push notifications disabled - using WebSocket notifications only');
    
    return {
      successCount: 0,
      failureCount: 0,
      responses: []
    };
  }

  /**
   * Check if user should receive notification based on preferences
   */
  shouldSendNotification(user, notificationType) {
    if (!user.notificationSettings) {
      return true; // Default to enabled if no settings
    }

    const settings = user.notificationSettings;
    
    switch (notificationType) {
      case 'chat_messages':
        return settings.chatMessages !== false;
      case 'status_updates':
        return settings.statusUpdates !== false;
      case 'system':
        return settings.systemNotifications !== false;
      default:
        return true;
    }
  }

  /**
   * Format message preview for notifications
   */
  formatMessagePreview(message) {
    switch (message.messageType) {
      case 'image':
        return '📷 Photo';
      case 'voice':
        return '🎤 Voice message';
      case 'file':
        return '📎 File';
      case 'gif':
        return '🎬 GIF';
      default:
        return message.message && message.message.length > 50 
          ? message.message.substring(0, 47) + '...'
          : message.message || 'New message';
    }
  }

  /**
   * Clean up invalid device tokens
   */
  async cleanupInvalidTokens(userId, responses) {
    try {
      const invalidTokens = responses
        .filter(response => !response.success)
        .map(response => response.token);

      if (invalidTokens.length > 0) {
        await User.updateOne(
          { _id: userId },
          { $pull: { deviceTokens: { $in: invalidTokens } } }
        );
        
        console.log('🧹 Cleaned up', invalidTokens.length, 'invalid device tokens');
      }
    } catch (error) {
      console.error('❌ Error cleaning up invalid tokens:', error);
    }
  }

  /**
   * Device token registration disabled (NO FIREBASE)
   */
  async registerDeviceToken(userId, token, platform = 'unknown') {
    console.log('📱 Device token registration disabled - using local notifications only');
    return true; // Return true for compatibility
  }

  /**
   * Update notification preferences
   */
  async updateNotificationSettings(userId, settings) {
    try {
      console.log('⚙️ Updating notification settings for user:', userId);
      
      await User.updateOne(
        { userId },
        { 
          $set: { 
            notificationSettings: {
              chatMessages: settings.chatMessages !== false,
              statusUpdates: settings.statusUpdates !== false,
              systemNotifications: settings.systemNotifications !== false,
              ...settings
            }
          }
        }
      );
      
      console.log('✅ Notification settings updated successfully');
      return true;

    } catch (error) {
      console.error('❌ Error updating notification settings:', error);
      return false;
    }
  }

  /**
   * Get notification statistics
   */
  getNotificationStats() {
    return {
      ...this.notificationStats,
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Send document access notification (when someone accesses your document)
   */
  async sendDocumentAccessNotification(ownerId, accessorId, accessorName, documentType) {
    try {
      console.log(`📄 [NOTIFICATION] Document accessed: ${documentType} by ${accessorName}`);
      
      const notificationData = {
        type: 'document_access',
        title: 'Document Accessed',
        body: `${accessorName} accessed your ${documentType}`,
        data: {
          accessorId,
          accessorName,
          documentType,
          timestamp: new Date().toISOString()
        }
      };

      // Send WebSocket notification
      const socketSuccess = getSocketManager().broadcastToUser(ownerId, 'notification:document:access', notificationData);
      
      if (socketSuccess) {
        this.notificationStats.totalSent++;
        this.notificationStats.totalDelivered++;
      }
      
      return socketSuccess;
    } catch (error) {
      console.error('❌ Error sending document access notification:', error);
      this.notificationStats.totalFailed++;
      return false;
    }
  }

  /**
   * Send document request notification (when someone requests your document)
   */
  async sendDocumentRequestNotification(ownerId, requesterId, requesterName, documentType) {
    try {
      console.log(`📄 [NOTIFICATION] Document requested: ${documentType} by ${requesterName}`);
      
      const notificationData = {
        type: 'document_request',
        title: 'Document Request',
        body: `${requesterName} is requesting your ${documentType}`,
        data: {
          requesterId,
          requesterName,
          documentType,
          timestamp: new Date().toISOString()
        }
      };

      // Send WebSocket notification
      const socketSuccess = getSocketManager().broadcastToUser(ownerId, 'notification:document:request', notificationData);
      
      if (socketSuccess) {
        this.notificationStats.totalSent++;
        this.notificationStats.totalDelivered++;
      }
      
      return socketSuccess;
    } catch (error) {
      console.error('❌ Error sending document request notification:', error);
      this.notificationStats.totalFailed++;
      return false;
    }
  }

  /**
   * Send document shared notification (when someone shares a document with you)
   */
  async sendDocumentSharedNotification(receiverId, senderId, senderName, documentType) {
    try {
      console.log(`📄 [NOTIFICATION] Document shared: ${documentType} by ${senderName}`);
      
      const notificationData = {
        type: 'document_shared',
        title: 'Document Shared',
        body: `${senderName} shared their ${documentType} with you`,
        data: {
          senderId,
          senderName,
          documentType,
          timestamp: new Date().toISOString()
        }
      };

      // Send WebSocket notification
      const socketSuccess = getSocketManager().broadcastToUser(receiverId, 'notification:document:shared', notificationData);
      
      if (socketSuccess) {
        this.notificationStats.totalSent++;
        this.notificationStats.totalDelivered++;
      }
      
      return socketSuccess;
    } catch (error) {
      console.error('❌ Error sending document shared notification:', error);
      this.notificationStats.totalFailed++;
      return false;
    }
  }

  /**
   * Test notification system
   */
  async testNotificationSystem(userId) {
    try {
      console.log('🧪 Testing notification system for user:', userId);
      
      const testMessage = {
        _id: 'test_' + Date.now(),
        message: 'This is a test notification from the enhanced notification system!',
        messageType: 'text',
        timestamp: new Date().toISOString()
      };

      // Send test WebSocket notification
      const socketSuccess = getSocketManager().broadcastToUser(userId, 'notification:test', {
        type: 'test',
        title: 'Test Notification',
        body: 'This is a test notification from the enhanced notification system (WebSocket only)!',
        timestamp: new Date().toISOString()
      });
      
      console.log('🧪 Test notification result:', socketSuccess ? 'SUCCESS' : 'FAILED');
      return socketSuccess;

    } catch (error) {
      console.error('❌ Error testing notification system:', error);
      return false;
    }
  }
}

module.exports = new EnhancedNotificationService();
