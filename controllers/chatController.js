const Message = require('../models/Message');
const StatusPrivacy = require('../models/statusPrivacyModel');
const User = require('../models/userModel');
const Block = require('../models/blockModel');
const { mayWrite } = require('../services/whoMayWrite');
const Friend = require('../models/Friend');
const friendService = require('../services/friendService');
const ChatMute = require('../models/ChatMute');
const { validateDmEnvelope, isE2eeV2, e2eeEnforced } = require('../utils/e2eeEnvelope');
// const ContinuousTimerState = require('../models/ContinuousTimerState'); // ⚠️ DISABLED: File not on server
const { broadcastToUser } = require('../socketManager');
const enhancedNotificationService = require('../services/enhancedNotificationService');
const LogSanitizer = require('../utils/logSanitizer');

// Send a message
/** The person only takes messages from friends and contacts. The app explains it by this code. */
const notTaking = (res) => res.status(403).json({
  success: false,
  message: 'This person only takes messages from friends and contacts',
  code: 'NOT_TAKING_MESSAGES',
});

/** The app's own id of a send, when it is usable. */
const clientIdOf = (id) => (typeof id === 'string' && id.length > 0 && id.length <= 64 ? id : undefined);

const sendMessage = async (req, res) => {
  try {
    const { 
      receiverId, 
      message, 
      messageType = 'text',
      voiceMetadata,
      encryptionData,
      encrypted = false,
      sharedPost,      // ✅ For shared posts
      imageUrl,        // ✅ For images
      fileMetadata,    // ✅ For files
      locationData,    // ✅ For location messages
      replyTo,         // ✅ Optional reply reference
      // Privacy mode options
      privacyMode,     // 'normal' | 'burn' | 'ghost' | 'timer'
      timerDuration,   // milliseconds
      expiresAt,       // Date
      burnViewTime,    // seconds
      isGhost,         // boolean
      ghostSessionId,  // string
      // Message forwarding
      isForwarded,     // ✅ For forwarded messages
      forwardedFrom,   // ✅ Original sender userId
      // E2EE Phase 2 - Encrypted payload
      e2ee,             // Encrypted message payload
      broadcastRequestId,
      broadcastSenderId,
      viaMaya,          // the same message goes to several people
      clientMessageId // the app's id for this send; a retry with the same id returns the saved message
    } = req.body;
    const senderId = req.user.userId;

    if (req.broadcastSend) {
      if (typeof broadcastRequestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(broadcastRequestId) ||
          !receiverId || receiverId === senderId || broadcastSenderId !== senderId ||
          !['text', 'image', 'video'].includes(messageType) || !isE2eeV2(e2ee)) {
        return res.status(400).json({ success: false, message: 'Invalid encrypted broadcast message' });
      }
      if (!(await Message.collection.indexExists('chat_broadcast_idempotency'))) {
        return res.status(503).json({ success: false, message: 'Broadcast is temporarily unavailable', code: 'BROADCAST_UNAVAILABLE' });
      }
    }
    
    // A retried text send (the first request timed out after the server saved it) gets that message back, not a duplicate.
    const clientId = clientIdOf(clientMessageId);
    if (clientId && typeof receiverId === 'string' && !req.broadcastSend) {
      const saved = await Message.findOne({ senderId, receiverId, clientMessageId: clientId });
      if (saved) {
        return res.status(200).json({ success: true, data: saved, message: 'Message sent successfully' });
      }
    }

    console.log('[CHAT] Send message:', {
      messageLength: message?.length,
      hasSharedPost: !!sharedPost,
      hasImageUrl: !!imageUrl,
      hasFileMetadata: !!fileMetadata,
      hasE2EE: !!e2ee,
      hasPrivacyMode: !!privacyMode,
      hasTimerDuration: !!timerDuration,
      hasBurnViewTime: !!burnViewTime,
      isGhost: !!isGhost,
      hasGhostSessionId: !!ghostSessionId,
      isForwarded: !!isForwarded,
      hasForwardedFrom: !!forwardedFrom,
    });
    
    // E2EE Phase 2 - Log encrypted message info
    if (e2ee && e2ee.enabled) {
      console.log('🔐 [E2EE] Encrypted message received:', {
        hasCiphertext: !!e2ee.ciphertext,
        hasIV: !!e2ee.iv,
        hasAuthTag: !!e2ee.authTag,
        hasEncryptedKey: !!e2ee.encryptedContentKey,
      });
    }
    
    // Debug and fix sharedPost data
    if (sharedPost) {
      console.log('📤 [BACKEND] sharedPost.postMedia type:', typeof sharedPost.postMedia);
      console.log('📤 [BACKEND] sharedPost.postMedia is array?', Array.isArray(sharedPost.postMedia));
      
      // Fix: If postMedia is a string, try to parse it
      if (sharedPost.postMedia && typeof sharedPost.postMedia === 'string') {
        try {
          console.log('⚠️ [BACKEND] postMedia is a string, attempting to parse...');
          sharedPost.postMedia = JSON.parse(sharedPost.postMedia);
        } catch (_) {
          console.error('❌ [BACKEND] Failed to parse postMedia string');
          // If parsing fails, set to empty array
          sharedPost.postMedia = [];
        }
      }
      
      // Ensure postMedia is an array
      if (!Array.isArray(sharedPost.postMedia)) {
        console.warn('⚠️ [BACKEND] postMedia is not an array, converting to empty array');
        sharedPost.postMedia = [];
      }
    }

    // Validate input (E2EE v2 messages carry an empty message field)
    if (!receiverId || (!message && !isE2eeV2(e2ee))) {
      return res.status(400).json({
        success: false,
        message: 'Receiver ID and message are required'
      });
    }

    // E2EE v2: validate the sealed envelope; when enforced, plaintext DMs are rejected
    if (isE2eeV2(e2ee)) {
      const envelopeError = validateDmEnvelope(e2ee, senderId, receiverId);
      if (envelopeError) {
        return res.status(400).json({
          success: false,
          message: 'Invalid e2ee envelope',
          code: envelopeError
        });
      }
    } else if (e2eeEnforced()) {
      return res.status(400).json({
        success: false,
        message: 'End-to-end encryption is required for direct messages',
        code: 'E2EE_REQUIRED'
      });
    }

    if (req.broadcastSend) {
      const existing = await Message.findOne({ senderId, broadcastRequestId });
      if (existing) return replayBroadcast(res, existing, receiverId, messageType);
    }

    // Check if users have blocked each other
    const blockStatus = await Block.isMutuallyBlocked(senderId, receiverId);
    if (blockStatus.anyBlocked) {
      console.log('🚫 Message blocked because users have blocked each other');
      return res.status(403).json({
        success: false,
        message: 'Cannot send message to this user'
      });
    }

    // Find receiver and get both userId and _id
    if (process.env.NODE_ENV !== 'production') {
      console.log('🔍 Looking up receiver in database');
    }
    
    // ⚡ PERFORMANCE OPTIMIZATION: Direct query with lean() - removed debug query that loaded ALL users
    const receiver = await User.findOne({
      userId: receiverId,
      ...(req.broadcastSend ? { 'accountStatus.state': { $nin: ['suspended', 'banned', 'deleted'] } } : {}),
    }).select('_id userId name phoneNumber openToMessages mayaStopped').lean();
    if (!receiver) {
      console.log('❌ Receiver not found in database');
      return res.status(404).json({
        success: false,
        message: 'Receiver not found'
      });
    }
    if (!(await mayWrite(senderId, receiver)) || (viaMaya === true && receiver.mayaStopped?.includes(senderId))) return notTaking(res);

    // Create new message
    const messageData = isE2eeV2(e2ee) ? {
      // E2EE v2 - content lives inside the sealed envelope; the server must not
      // persist sensitive plaintext fields even if the client sent them
      senderId,
      receiverId,
      message: '',
      messageType,
      timestamp: new Date(),
      status: 'sent',
      ...(replyTo ? { replyTo } : {}), // only which message, never its text
      e2ee: { v: 2, envelope: e2ee.envelope }
    } : {
      senderId,
      receiverId,
      message,
      messageType,
      timestamp: new Date(),
      status: 'sent',
      sharedPost,      // ✅ Include shared post data
      imageUrl,        // ✅ Include image URL
      fileMetadata,    // ✅ Include file metadata
      ...(voiceMetadata ? { voiceMetadata } : {}),
      ...(locationData ? { locationData } : {}),
      ...(replyTo ? { replyTo } : {}),
      isForwarded,     // ✅ Include forwarded flag
      forwardedFrom,   // ✅ Include original sender
      // E2EE Phase 2 - Include encrypted payload if present
      e2ee: e2ee || { enabled: false }
    };
    if (req.broadcastSend) messageData.broadcastRequestId = broadcastRequestId;
    if (viaMaya === true) messageData.viaMaya = true;
    
    // E2EE Phase 2 - Log if message is encrypted
    if (e2ee && e2ee.enabled) {
      console.log('🔐 [E2EE] Storing encrypted message (server cannot read plaintext)');
    }

    // ⚠️ DISABLED: Continuous timer check (model file not on server)
    // const continuousTimer = await ContinuousTimerState.findOne({
    //   userId: senderId,
    //   chatId: receiverId,
    //   isActive: true
    // });

    // Add privacy mode options if provided (manual timer mode)
    // Timed messages are always tagged, so the cleanup scheduler and the timer-off purge can find them.
    if (privacyMode) {
      messageData.privacyMode = privacyMode;
    } else if (timerDuration) {
      messageData.privacyMode = 'timer';
    }

    if (timerDuration) {
      messageData.timerDuration = timerDuration;
      
      // Calculate expiration time if not provided
      if (!expiresAt) {
        messageData.expiresAt = new Date(Date.now() + timerDuration);
      } else {
        messageData.expiresAt = new Date(expiresAt);
      }
    }

    if (burnViewTime) {
      messageData.burnViewTime = burnViewTime;
    }

    if (clientId) messageData.clientMessageId = clientId;

    if (isGhost) {
      messageData.isGhost = true;
      messageData.ghostSessionId = ghostSessionId;
    }

    const newMessage = new Message(messageData);

    // Save message to database
    let savedMessage;
    try {
      savedMessage = await newMessage.save();
    } catch (error) {
      if (req.broadcastSend && error.code === 11000) {
        const existing = await Message.findOne({ senderId, broadcastRequestId });
        if (existing) return replayBroadcast(res, existing, receiverId, messageType);
      }
      throw error;
    }
    console.log('✅ Message saved to database');

    // ENHANCED: Multi-device notification broadcast
    try {
      console.log('📡 Attempting to broadcast message to receiver...');
      
      // CRITICAL FIX: Get sender information for notifications
      const sender = await User.findOne({ userId: senderId }).select('name profileImage');
      const senderName = sender ? sender.name : 'Unknown User';
      const senderProfileImage = sender ? sender.profileImage : null;
      
      const messageData = {
        _id: savedMessage._id,
        senderId: savedMessage.senderId,
        receiverId: savedMessage.receiverId,
        senderName: senderName, // ✅ ADDED for notifications
        senderProfileImage: senderProfileImage, // ✅ ADDED for notifications
        message: savedMessage.message,
        messageType: savedMessage.messageType,
        timestamp: savedMessage.timestamp,
        status: 'sent', // ✅ Start with 'sent', will update to 'delivered' if broadcast succeeds
        sharedPost: savedMessage.sharedPost,     // ✅ Include shared post
        imageUrl: savedMessage.imageUrl,         // ✅ Include image URL
        fileMetadata: savedMessage.fileMetadata, // ✅ Include file metadata
        voiceMetadata: savedMessage.voiceMetadata,
        locationData: savedMessage.locationData,
        replyTo: savedMessage.replyTo,
        isForwarded: savedMessage.isForwarded,
        forwardedFrom: savedMessage.forwardedFrom,
        // ✅ FIX: Include ghost mode fields
        isGhost: savedMessage.isGhost,
        ghostSessionId: savedMessage.ghostSessionId,
        privacyMode: savedMessage.privacyMode,
        timerDuration: savedMessage.timerDuration,
        expiresAt: savedMessage.expiresAt,
        viewedBy: savedMessage.viewedBy || [],
        viaMaya: savedMessage.viaMaya,
        // E2EE Phase 2 - Include encrypted payload
        e2ee: savedMessage.e2ee || { enabled: false }
      };
      
      // E2EE Phase 2 - Log encrypted message relay
      if (savedMessage.e2ee && savedMessage.e2ee.enabled) {
        console.log('🔐 [E2EE] Relaying encrypted message (server cannot decrypt)');
      }
      
      // Strategy 1: Primary WebSocket broadcast
      console.log('📡 [BROADCAST] Attempting to broadcast message:new');
      
      const broadcastSuccess = broadcastToUser(receiverId, 'message:new', messageData);
      console.log('📡 [BROADCAST] Broadcast result:', broadcastSuccess ? 'SUCCESS' : 'FAILED');
      
      // CRITICAL: Send notification via enhancedNotificationService
      // ✅ FIX: Fire-and-forget — previously `await`ed, which blocked the HTTP
      // response. When FCM had DNS issues (EAI_AGAIN), the request hung until
      // nginx returned 502. The message is already saved to the DB at this
      // point, so the client should get the response immediately.
      try {
        console.log('🔔 [NOTIFICATION] Sending chat message notification...');
        enhancedNotificationService.sendChatMessageNotification(
          senderId,
          receiverId,
          savedMessage
        ).then(() => {
          console.log('✅ [NOTIFICATION] Notification sent successfully');
        }).catch((notifError) => {
          console.error('❌ [NOTIFICATION] Error sending notification');
        });
      } catch (notifError) {
        console.error('❌ [NOTIFICATION] Error sending notification');
        // Don't fail the message send if notification fails
      }
      
      if (broadcastSuccess) {
        console.log('✅ [STATUS UPDATE] Message successfully broadcasted via primary WebSocket');
        console.log('✅ [STATUS UPDATE] Updating message status from "sent" to "delivered"');
        savedMessage.status = 'delivered';
        await savedMessage.save();
        console.log('✅ [STATUS UPDATE] Message status saved to database as "delivered"');
        
        // ✅ Emit delivery confirmation to sender
        console.log('📤 [DELIVERY CONFIRM] Emitting message:delivered to sender');
        
        const deliveryConfirmation = broadcastToUser(senderId, 'message:delivered', { 
          messageId: savedMessage._id.toString() 
        });
        
        console.log('📤 [DELIVERY CONFIRM] Delivery confirmation result:', deliveryConfirmation ? 'SUCCESS' : 'FAILED');
        
        if (deliveryConfirmation) {
          console.log('✅ [DELIVERY CONFIRM] Delivery confirmation sent');
        } else {
          console.log('⚠️ [DELIVERY CONFIRM] Failed to send delivery confirmation - sender may be offline');
        }
      } else {
        console.log('⚠️ [BROADCAST] Primary WebSocket failed - receiver offline');
        console.log('⚠️ [STATUS UPDATE] Message status remains "sent" (not delivered)');
        // FCM notification already sent by enhancedNotificationService
        // No need for additional device-specific broadcasts
        console.log('📱 [MESSAGE] FCM notification will wake the app when delivered');
      }
    } catch (socketError) {
      console.error('❌ Error broadcasting message');
      // Message is still saved, just not delivered in real-time
    }

    res.status(201).json({
      success: true,
      data: savedMessage,
      message: 'Message sent successfully'
    });

  } catch (error) {
    console.error('❌ Error sending message');
    res.status(500).json({
      success: false,
      message: 'Failed to send message',
      error: error.message
    });
  }
};

const replayBroadcast = (res, existing, receiverId, messageType) => {
  if (existing.receiverId !== receiverId || existing.messageType !== messageType) {
    return res.status(409).json({ success: false, message: 'Broadcast identifier already used' });
  }
  return res.status(200).json({ success: true, data: existing, replayed: true });
};

const sendBroadcastMessage = (req, res) => {
  req.broadcastSend = true;
  return sendMessage(req, res);
};

const broadcastCapability = async (req, res) => {
  try {
    const ready = await Message.collection.indexExists('chat_broadcast_idempotency');
    return res.status(ready ? 200 : 503).json({ success: ready });
  } catch {
    return res.status(503).json({ success: false });
  }
};

/**
 * Somebody found by their exact username, to write to them. A name nobody has, a blocked person and somebody who only
 * takes messages from contacts all get the same answer, so this cannot be used to find out who is on Syncup.
 */
const findWritable = async (req, res) => {
  try {
    const me = req.user.userId;
    const username = String(req.params.username || '').trim().replace(/^@/, '').toLowerCase();
    const person = username && await User.findOne({ username, 'accountStatus.state': { $nin: ['suspended', 'banned', 'deleted'] } })
      .select('userId name username profileImage openToMessages').lean();
    const fine = person && person.userId !== me && !(await Block.isMutuallyBlocked(me, person.userId)).anyBlocked && await mayWrite(me, person);
    if (!fine) return res.status(404).json({ success: false, message: 'Nobody with this username takes your messages', code: 'NOT_REACHABLE' });
    return res.json({ success: true, data: { friendUserId: person.userId, name: person.name, username: person.username, profileImage: person.profileImage } });
  } catch {
    return res.status(503).json({ success: false, message: 'Unable to look this up right now', code: 'LOOKUP_FAILED' });
  }
};

const broadcastRecipients = async (req, res) => {
  try {
    const friends = await friendService.getFriends(req.user.userId, {
      status: 'accepted',
      includeDeviceContacts: true,
      includeAppConnections: true,
      limit: 0,
    });
    const users = await User.find({
      userId: { $in: friends.map((friend) => friend.friendUserId) },
      'accountStatus.state': { $nin: ['suspended', 'banned', 'deleted'] },
    }).select('userId').lean();
    const activeIds = new Set(users.map((user) => user.userId));
    return res.json({ success: true, data: friends.filter((friend) => activeIds.has(friend.friendUserId) && friend.friendUserId !== req.user.userId)
      .map(({ friendUserId, name, username, profileImage, status }) =>
      ({ friendUserId, name, username, profileImage, status })) });
  } catch {
    return res.status(503).json({ success: false, message: 'Unable to load friends' });
  }
};

// Get chat history with pagination and optimized loading
const getChatHistory = async (req, res) => {
  try {
    const { contactId } = req.params;
    const userId = req.user.userId;
    const userObjectId = req.user.id; // MongoDB _id of current user
    const { page = 1, limit = 50, optimized = 'true' } = req.query;

    console.log('📜 Chat Controller - Get Chat History:', {
      userId,
      userObjectId,
      contactId,
      page,
      limit,
      optimized
    });

    // Validate input
    if (!contactId) {
      return res.status(400).json({
        success: false,
        message: 'Contact ID is required'
      });
    }

    // Verify contact exists
    const contact = await User.findOne({ userId: contactId }).select('_id userId name');
    if (!contact) {
      console.log('❌ Contact not found in database:', contactId);
      return res.status(404).json({
        success: false,
        message: 'Contact not found'
      });
    }

    console.log('🎯 Contact details for chat history:', {
      contactId: contact.userId,
      contactObjectId: contact._id.toString(),
      contactName: contact.name
    });

    // Calculate pagination
    const skip = (parseInt(page) - 1) * parseInt(limit);

    let messages;
    if (optimized === 'true') {
      // Use optimized loading with threading support
      console.log('🚀 Using optimized message loading with threading support');
      messages = await Message.getConversationOptimized(userId, contactId, skip, parseInt(limit));
    } else {
      // Use traditional loading
      console.log('📜 Using traditional message loading');
      messages = await Message.find({
        $or: [
          { senderId: userId, receiverId: contactId },
          { senderId: contactId, receiverId: userId }
        ],
        deletedFor: { $ne: userId }, // ✅ WhatsApp-style: Exclude messages deleted by current user
        expiresAt: { $not: { $lte: new Date() } } // expired timer messages wait for the hourly purge
      })
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();
    }

    // Filter out messages deleted by current user (for optimized loading too)
    const beforeFilterCount = messages.length;
    const filteredMessages = messages.filter(msg => 
      !msg.deletedFor || !msg.deletedFor.includes(userId)
    );
    const afterFilterCount = filteredMessages.length;
    const filteredOutCount = beforeFilterCount - afterFilterCount;

    console.log('📊 [CHAT HISTORY] Filter results:', {
      beforeFilter: beforeFilterCount,
      afterFilter: afterFilterCount,
      filteredOut: filteredOutCount,
      userId: userId
    });

    // Reverse to get chronological order (oldest first)
    const chronologicalMessages = filteredMessages.reverse();

    console.log(`✅ Retrieved ${chronologicalMessages.length} messages from chat history (optimized: ${optimized})`);

    res.status(200).json({
      success: true,
      data: chronologicalMessages,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: chronologicalMessages.length
      },
      optimized: optimized === 'true'
    });

  } catch (error) {
    console.error('❌ Error getting chat history:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get chat history',
      error: error.message
    });
  }
};

// Mark messages as read
const markMessagesAsRead = async (req, res) => {
  try {
    const { contactId, messageIds } = req.body;
    const markAll = req.body.markAll === true;
    const userId = req.user.userId;
    const userObjectId = req.user.id; // MongoDB _id of current user

    console.log('👁️ Chat Controller - Mark Messages as Read:', {
      userId,
      userObjectId,
      contactId,
      markAll,
      messageCount: messageIds?.length
    });

    // Validate input
    if (!contactId || (!markAll && (!messageIds || !Array.isArray(messageIds)))) {
      return res.status(400).json({
        success: false,
        message: markAll ? 'Contact ID is required' : 'Contact ID and message IDs array are required'
      });
    }

    // Find contact and get both userId and _id
    const contact = await User.findOne({ userId: contactId }).select('_id userId name');
    if (!contact) {
      console.log('❌ Contact not found in database:', contactId);
      return res.status(404).json({
        success: false,
        message: 'Contact not found'
      });
    }

    // Only messages this user received from the contact and has not read yet change state here.
    // Their ids are returned to the sender below, so the sender's ticks turn blue live.
    const unreadFilter = {
      senderId: contactId,
      receiverId: userId,
      status: { $ne: 'read' },
      ...(markAll ? {} : { _id: { $in: messageIds } })
    };
    const newlyReadIds = await Message.distinct('_id', unreadFilter);
    const updateResult = await Message.updateMany(
      { _id: { $in: newlyReadIds } },
      { $set: { status: 'read' } }
    );

    console.log(`✅ Marked ${updateResult.modifiedCount} messages as read`);

    // A ghost message counts as viewed once its receiver reads it, including ones that arrive
    // while the chat is open; closing the chat then deletes it (deleteViewedGhostMessages).
    await Message.updateMany(
      { isGhost: true, senderId: contactId, receiverId: userId, ...(markAll ? {} : { _id: { $in: messageIds } }) },
      { $addToSet: { viewedBy: userId } }
    );

    // Tell the sender about each message that just turned read. An offline sender gets nothing now
    // and sees the saved status the next time the chat loads.
    newlyReadIds.forEach((messageId) => {
      broadcastToUser(contactId, 'message:read', { messageId: String(messageId) });
    });

    res.status(200).json({
      success: true,
      data: {
        markedCount: updateResult.modifiedCount
      },
      message: 'Messages marked as read'
    });

  } catch (error) {
    console.error('❌ Error marking messages as read:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to mark messages as read',
      error: error.message
    });
  }
};

// Get unread message count for a specific contact
const getUnreadCount = async (req, res) => {
  try {
    const { contactId } = req.params;
    const userId = req.user.userId;
    const userObjectId = req.user.id; // MongoDB _id of current user

    console.log('🔢 Chat Controller - Get Unread Count:', {
      userId,
      userObjectId,
      contactId
    });

    // Verify contact exists
    const contact = await User.findOne({ userId: contactId }).select('_id userId name');
    if (!contact) {
      console.log('❌ Contact not found in database:', contactId);
      return res.status(404).json({
        success: false,
        message: 'Contact not found'
      });
    }

    console.log('🎯 Contact details for unread count:', {
      contactId: contact.userId,
      contactObjectId: contact._id.toString(),
      contactName: contact.name
    });

    // Count unread messages from the contact using userId (stored in message documents)
    const unreadCount = await Message.countDocuments({
      senderId: contactId,
      receiverId: userId,
      status: { $ne: 'read' }
    });

    console.log(`✅ Unread count for ${contactId}: ${unreadCount}`);

    res.status(200).json({
      success: true,
      data: {
        contactId,
        unreadCount
      }
    });

  } catch (error) {
    console.error('❌ Error getting unread count:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get unread count',
      error: error.message
    });
  }
};

// Get all unread message counts
const getAllUnreadCounts = async (req, res) => {
  try {
    const userId = req.user.userId;

    const counts = await Message.getAllUnreadCounts(userId, req.query.maya === 'apart');

    res.status(200).json({
      success: true,
      data: counts,
      message: 'All unread counts retrieved successfully'
    });

  } catch (error) {
    console.error('Error getting all unread counts:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get unread counts',
      error: error.message
    });
  }
};

// Delete a message (supports deleteFor='me' and deleteFor='everyone')
const deleteMessage = async (req, res) => {
  try {
    const { messageId } = req.params;
    const deleteFor = (req.query?.deleteFor || req.body?.deleteFor || 'everyone').toString();
    const userId = req.user.userId;

    const existing = await Message.findById(messageId);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Message not found'
      });
    }

    const isParticipant = existing.senderId === userId || existing.receiverId === userId;
    if (!isParticipant) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to delete this message'
      });
    }

    // Delete for me (or non-sender deleting a received message): hide only for current user
    if (deleteFor === 'me' || existing.senderId !== userId) {
      if (deleteFor === 'everyone' && existing.senderId !== userId) {
        return res.status(403).json({
          success: false,
          message: 'Only the sender can delete a message for everyone'
        });
      }
      await Message.updateOne(
        { _id: messageId },
        { $addToSet: { deletedFor: userId } }
      );
      return res.status(200).json({
        success: true,
        deleteFor: 'me',
        message: 'Message deleted for you'
      });
    }

    // Delete for everyone (sender only)
    const deletedMessage = await Message.findOneAndDelete({
      _id: messageId,
      senderId: userId
    });

    if (!deletedMessage) {
      return res.status(404).json({
        success: false,
        message: 'Message not found or you are not authorized to delete it'
      });
    }

    try {
      broadcastToUser(deletedMessage.receiverId, 'message:deleted', {
        messageId: String(messageId),
        deleteFor: 'everyone'
      });
    } catch (socketError) {
      console.error('❌ Error broadcasting message deletion:', socketError);
    }

    res.status(200).json({
      success: true,
      deleteFor: 'everyone',
      message: 'Message deleted successfully'
    });

  } catch (error) {
    console.error('❌ Error deleting message:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete message',
      error: error.message
    });
  }
};

// Edit a message (sender only)
const editMessage = async (req, res) => {
  try {
    const { messageId } = req.params;
    const { message, e2ee } = req.body;
    const userId = req.user.userId;

    const existing = await Message.findById(messageId);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Message not found'
      });
    }

    if (existing.senderId !== userId) {
      return res.status(403).json({
        success: false,
        message: 'Only the sender can edit this message'
      });
    }

    if (!isE2eeV2(e2ee) && (!message || !String(message).trim())) {
      return res.status(400).json({
        success: false,
        message: 'Edited message text is required'
      });
    }

    if (isE2eeV2(e2ee)) {
      const envelopeError = validateDmEnvelope(e2ee, userId, existing.receiverId);
      if (envelopeError) {
        return res.status(400).json({
          success: false,
          message: 'Invalid e2ee envelope',
          code: envelopeError
        });
      }
      existing.message = '';
      existing.e2ee = { v: 2, envelope: e2ee.envelope };
    } else if (e2eeEnforced()) {
      return res.status(400).json({
        success: false,
        message: 'End-to-end encryption is required for direct messages',
        code: 'E2EE_REQUIRED'
      });
    } else {
      existing.message = String(message).trim();
    }

    existing.editedAt = new Date();
    const updatedMessage = await existing.save();

    try {
      broadcastToUser(existing.receiverId, 'message:edited', {
        _id: updatedMessage._id,
        messageId: String(updatedMessage._id),
        senderId: updatedMessage.senderId,
        receiverId: updatedMessage.receiverId,
        message: updatedMessage.message,
        messageType: updatedMessage.messageType,
        timestamp: updatedMessage.timestamp,
        editedAt: updatedMessage.editedAt,
        e2ee: updatedMessage.e2ee || { enabled: false }
      });
    } catch (socketError) {
      console.error('❌ Error broadcasting message edit:', socketError);
    }

    res.status(200).json({
      success: true,
      data: updatedMessage,
      message: 'Message edited successfully'
    });
  } catch (error) {
    console.error('❌ Error editing message:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to edit message',
      error: error.message
    });
  }
};

// Toggle message reaction
const toggleReaction = async (req, res) => {
  try {
    const { messageId } = req.params;
    const { emoji } = req.body;
    const userId = req.user.userId;

    console.log('😀 Chat Controller - Toggle Reaction:', {
      userId,
      messageId,
      emoji
    });

    // Validate input
    if (!messageId || !emoji) {
      return res.status(400).json({
        success: false,
        message: 'Message ID and emoji are required'
      });
    }

    // Toggle the reaction
    const updatedMessage = await Message.toggleReaction(messageId, userId, emoji);

    console.log('✅ Reaction toggled successfully');

    // Broadcast reaction update to both sender and receiver
    try {
      const reactionData = {
        messageId: updatedMessage._id,
        reactions: updatedMessage.reactions,
        updatedBy: userId
      };

      for (const participantId of new Set([updatedMessage.senderId, updatedMessage.receiverId])) {
        if (typeof participantId === 'string' && participantId !== userId) {
          broadcastToUser(participantId, 'message:reaction', reactionData);
        }
      }
    } catch (broadcastError) {
      console.error('❌ Error broadcasting reaction:', broadcastError);
    }

    res.status(200).json({
      success: true,
      data: {
        messageId: updatedMessage._id,
        reactions: updatedMessage.reactions
      },
      message: 'Reaction updated successfully'
    });

  } catch (error) {
    if (error?.statusCode === 404) {
      return res.status(404).json({
        success: false,
        message: 'Message not found',
      });
    }

    console.error('❌ Error toggling reaction:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to toggle reaction',
      error: error.message
    });
  }
};

// Search messages
const searchMessages = async (req, res) => {
  try {
    const { contactId } = req.params;
    const { query, limit = 20 } = req.query;
    const userId = req.user.userId;

    console.log('🔍 Chat Controller - Search Messages:', {
      userId,
      contactId,
      query,
      limit
    });

    // Validate input
    if (!contactId || !query) {
      return res.status(400).json({
        success: false,
        message: 'Contact ID and search query are required'
      });
    }

    // Verify contact exists
    const contact = await User.findOne({ userId: contactId }).select('_id userId name');
    if (!contact) {
      return res.status(404).json({
        success: false,
        message: 'Contact not found'
      });
    }

    // Search messages
    const messages = await Message.searchMessages(userId, contactId, query, parseInt(limit));

    console.log(`✅ Found ${messages.length} messages matching search query`);

    res.status(200).json({
      success: true,
      data: messages,
      query,
      total: messages.length
    });

  } catch (error) {
    console.error('❌ Error searching messages:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to search messages',
      error: error.message
    });
  }
};

// Send reply message
const sendReply = async (req, res) => {
  try {
    const { 
      receiverId, 
      message, 
      messageType = 'text', 
      replyToId,
      sharedPost,      // ✅ For shared posts
      imageUrl,        // ✅ For images
      fileMetadata,    // ✅ For files
      e2ee             // E2EE v2 sealed envelope
    } = req.body;
    const senderId = req.user.userId;
    const senderObjectId = req.user.id;

    console.log('💬 Chat Controller - Send Reply:', {
      senderId,
      receiverId,
      messageType,
      replyToId,
      messageLength: message?.length,
      hasSharedPost: !!sharedPost
    });

    // Validate input (E2EE v2 messages carry an empty message field)
    if (!receiverId || (!message && !isE2eeV2(e2ee)) || !replyToId) {
      return res.status(400).json({
        success: false,
        message: 'Receiver ID, message, and reply-to message ID are required'
      });
    }

    // E2EE v2: validate the sealed envelope; when enforced, plaintext DMs are rejected
    if (isE2eeV2(e2ee)) {
      const envelopeError = validateDmEnvelope(e2ee, senderId, receiverId);
      if (envelopeError) {
        return res.status(400).json({
          success: false,
          message: 'Invalid e2ee envelope',
          code: envelopeError
        });
      }
    } else if (e2eeEnforced()) {
      return res.status(400).json({
        success: false,
        message: 'End-to-end encryption is required for direct messages',
        code: 'E2EE_REQUIRED'
      });
    }

    // Verify reply-to message exists
    const replyToMessage = await Message.findById(replyToId);
    if (!replyToMessage) {
      return res.status(404).json({
        success: false,
        message: 'Reply-to message not found'
      });
    }

    // Find receiver
    const receiver = await User.findOne({ userId: receiverId }).select('_id userId name openToMessages');
    if (!receiver) {
      return res.status(404).json({
        success: false,
        message: 'Receiver not found'
      });
    }
    if (!(await mayWrite(senderId, receiver))) return notTaking(res);

    // Same block rule as sendMessage — a reply must not bypass a block.
    const replyBlockStatus = await Block.isMutuallyBlocked(senderId, receiverId);
    if (replyBlockStatus.anyBlocked) {
      return res.status(403).json({
        success: false,
        message: 'Cannot send message to this user'
      });
    }

    // The quoted message must belong to this exact conversation pair.
    const replyParticipants = [String(replyToMessage.senderId), String(replyToMessage.receiverId)].sort();
    const thisPair = [String(senderId), String(receiverId)].sort();
    if (replyParticipants[0] !== thisPair[0] || replyParticipants[1] !== thisPair[1]) {
      return res.status(404).json({
        success: false,
        message: 'Reply-to message not found'
      });
    }

    const receiverObjectId = receiver._id.toString();

    // Create new reply message
    const newMessage = isE2eeV2(e2ee) ? new Message({
      // E2EE v2 - content lives inside the sealed envelope
      senderId,
      receiverId,
      message: '',
      messageType,
      replyTo: replyToId,
      timestamp: new Date(),
      status: 'sent',
      e2ee: { v: 2, envelope: e2ee.envelope }
    }) : new Message({
      senderId,
      receiverId,
      message,
      messageType,
      replyTo: replyToId,
      timestamp: new Date(),
      status: 'sent',
      sharedPost,      // ✅ Include shared post data
      imageUrl,        // ✅ Include image URL
      fileMetadata     // ✅ Include file metadata
    });

    // Save message to database
    const savedMessage = await newMessage.save();
    await savedMessage.populate('replyTo', 'senderId messagePreview timestamp');

    console.log('✅ Reply message saved to database:', savedMessage._id);

    // Broadcast message to receiver using userId (NOT MongoDB _id)
    try {
      console.log('📡 Broadcasting reply message to receiver...');
      console.log('🔍 Broadcasting to receiverId (userId):', receiverId);
      console.log('🔍 Receiver MongoDB ObjectId:', receiverObjectId);
      
      // Get sender information for notifications
      const sender = await User.findOne({ userId: senderId }).select('name profileImage');
      const senderName = sender ? sender.name : 'Unknown User';
      const senderProfileImage = sender ? sender.profileImage : null;
      
      const broadcastSuccess = broadcastToUser(receiverId, 'message:new', {
        _id: savedMessage._id,
        senderId: savedMessage.senderId,
        receiverId: savedMessage.receiverId,
        senderName: senderName, // ✅ ADDED for notifications
        senderProfileImage: senderProfileImage, // ✅ ADDED for notifications
        message: savedMessage.message,
        messageType: savedMessage.messageType,
        replyTo: savedMessage.replyTo,
        timestamp: savedMessage.timestamp,
        status: 'sent', // ✅ Start with 'sent', will update to 'delivered' if broadcast succeeds
        sharedPost: savedMessage.sharedPost,     // ✅ Include shared post
        imageUrl: savedMessage.imageUrl,         // ✅ Include image URL
        fileMetadata: savedMessage.fileMetadata, // ✅ Include file metadata
        e2ee: savedMessage.e2ee || { enabled: false } // Include e2ee v2 envelope for recipient decryption
      });
      
      if (broadcastSuccess) {
        savedMessage.status = 'delivered';
        await savedMessage.save();
        
        // ✅ Emit delivery confirmation to sender
        const deliveryConfirmation = broadcastToUser(senderId, 'message:delivered', { 
          messageId: savedMessage._id.toString() 
        });
        if (deliveryConfirmation) {
          console.log('✅ Reply delivery confirmation sent to sender:', senderId);
        }
      }
    } catch (socketError) {
      console.error('❌ Error broadcasting reply:', socketError);
    }

    res.status(201).json({
      success: true,
      data: savedMessage,
      message: 'Reply sent successfully'
    });

  } catch (error) {
    console.error('❌ Error sending reply:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to send reply',
      error: error.message
    });
  }
};

// @desc    Test chat system connectivity and user lookup
// @route   GET /api/chat/test-connectivity
// @access  Private
const testChatConnectivity = async (req, res) => {
  try {
    const currentUserId = req.user.userId;
    const currentUserObjectId = req.user.id;
    
    console.log('🧪 [CHAT TEST] Testing chat system connectivity...');
    console.log('🧪 Current user:', { userId: currentUserId, objectId: currentUserObjectId });
    
    // Test 1: Check all users in database
    const allUsers = await User.find({}).select('_id userId name phoneNumber').lean();
    console.log('🧪 [TEST 1] All users in database:', allUsers.length);
    
    // Test 2: Check WebSocket connections
    const { getUserSockets } = require('../socketManager');
    const userSockets = getUserSockets();
    const connectedUsers = Array.from(userSockets.keys());
    console.log('🧪 [TEST 2] Connected WebSocket users:', connectedUsers.length, connectedUsers);
    
    // Test 3: Check if current user is connected
    const isCurrentUserConnected = userSockets.has(currentUserId);
    console.log('🧪 [TEST 3] Current user WebSocket status:', isCurrentUserConnected);
    
    // Test 4: Find potential chat partners
    const otherUsers = allUsers.filter(user => user.userId !== currentUserId);
    console.log('🧪 [TEST 4] Potential chat partners:', otherUsers.length);
    
    // Test 5: Check recent messages
    const recentMessages = await Message.find({
      $or: [
        { senderId: currentUserId },
        { receiverId: currentUserId }
      ]
    }).sort({ timestamp: -1 }).limit(5).lean();
    
    console.log('🧪 [TEST 5] Recent messages:', recentMessages.length);
    
    res.status(200).json({
      success: true,
      data: {
        currentUser: {
          userId: currentUserId,
          objectId: currentUserObjectId,
          isConnectedToWebSocket: isCurrentUserConnected
        },
        statistics: {
          totalUsers: allUsers.length,
          connectedUsers: connectedUsers.length,
          potentialChatPartners: otherUsers.length,
          recentMessages: recentMessages.length
        },
        connectedUserIds: connectedUsers,
        potentialPartners: otherUsers.map(u => ({
          userId: u.userId,
          name: u.name,
          isConnected: connectedUsers.includes(u.userId)
        })),
        recentMessagesSample: recentMessages.map(m => ({
          id: m._id,
          from: m.senderId,
          to: m.receiverId,
          message: m.message.substring(0, 50) + (m.message.length > 50 ? '...' : ''),
          status: m.status,
          timestamp: m.timestamp
        }))
      }
    });
    
  } catch (error) {
    console.error('❌ [CHAT TEST] Error testing chat connectivity:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to test chat connectivity',
      error: error.message
    });
  }
};

// @desc    Test notification flow end-to-end
// @route   POST /api/chat/test-notification
// @access  Private
const testNotificationFlow = async (req, res) => {
  try {
    const currentUserId = req.user.userId;
    const currentUserObjectId = req.user.id;
    const { targetUserId } = req.body;
    
    console.log('🧪 [NOTIFICATION TEST] Testing notification flow...');
    console.log('🧪 Current user:', { userId: LogSanitizer.maskUserId(currentUserId), objectId: currentUserObjectId });
    console.log('🧪 Target user:', LogSanitizer.maskUserId(targetUserId));
    
    if (!targetUserId) {
      return res.status(400).json({
        success: false,
        message: 'targetUserId is required for notification test'
      });
    }
    
    // Find target user
    const targetUser = await User.findOne({ userId: targetUserId }).select('_id userId name phoneNumber');
    if (!targetUser) {
      return res.status(404).json({
        success: false,
        message: 'Target user not found'
      });
    }
    
    console.log('🧪 Target user found:', LogSanitizer.sanitizeUser(targetUser));
    
    // Check WebSocket connections
    const { getUserSockets } = require('../socketManager');
    const userSockets = getUserSockets();
    const isTargetConnected = userSockets.has(targetUserId);
    const isCurrentUserConnected = userSockets.has(currentUserId);
    
    console.log('🧪 WebSocket status:', {
      currentUserConnected: isCurrentUserConnected,
      targetUserConnected: isTargetConnected,
      totalConnected: userSockets.size
    });
    
    // Create a test message
    const testMessage = new Message({
      senderId: currentUserId,
      receiverId: targetUserId,
      message: `🧪 Test notification message from ${req.user.name || 'Test User'} at ${new Date().toLocaleTimeString()}`,
      messageType: 'text',
      timestamp: new Date(),
      status: 'sent'
    });
    
    // Save test message
    const savedMessage = await testMessage.save();
    console.log('🧪 Test message saved:', savedMessage._id);
    
    // Test WebSocket broadcasting (this should trigger frontend notifications)
    let broadcastResult = false;
    try {
      console.log('🧪 Testing WebSocket broadcast to target user...');
      const { broadcastToUser } = require('../socketManager');
      
      broadcastResult = broadcastToUser(targetUserId, 'message:new', {
        _id: savedMessage._id,
        senderId: savedMessage.senderId,
        receiverId: savedMessage.receiverId,
        message: savedMessage.message,
        messageType: savedMessage.messageType,
        timestamp: savedMessage.timestamp,
        status: 'sent'
      });
      
      console.log(' Broadcast result:', broadcastResult);
      
      if (broadcastResult) {
        // Update message status
        savedMessage.status = 'delivered';
        await savedMessage.save();
        
        // ✅ Emit delivery confirmation to sender
        const deliveryConfirmation = broadcastToUser(senderId, 'message:delivered', { 
          messageId: savedMessage._id.toString() 
        });
        if (deliveryConfirmation) {
          console.log('✅ Forwarded message delivery confirmation sent to sender:', senderId);
        }
      }
    } catch (broadcastError) {
      console.error('🧪 Broadcast error:', broadcastError);
    }
    
    res.status(200).json({
      success: true,
      data: {
        testMessage: {
          id: savedMessage._id,
          senderId: savedMessage.senderId,
          receiverId: savedMessage.receiverId,
          message: savedMessage.message,
          timestamp: savedMessage.timestamp,
          status: savedMessage.status
        },
        connectivity: {
          currentUserConnected: isCurrentUserConnected,
          targetUserConnected: isTargetConnected,
          broadcastSuccessful: broadcastResult
        },
        targetUser: {
          userId: targetUser.userId,
          name: targetUser.name,
          isConnected: isTargetConnected
        }
      },
      message: `Test notification ${broadcastResult ? 'sent successfully' : 'failed to send (user offline)'}`
    });
    
  } catch (error) {
    console.error('❌ [NOTIFICATION TEST] Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to test notification flow',
      error: error.message
    });
  }
};

// Send voice message
const sendVoiceMessage = async (req, res) => {
  try {
    const { receiverId, voiceUrl, duration, waveform, encrypted = false, encryptionData, e2ee } = req.body;
    const senderId = req.user.userId;

    console.log('🎤 [VOICE MESSAGE] Sending voice message:', {
      senderId,
      receiverId,
      duration,
      encrypted
    });

    // Validate input (E2EE v2 carries voiceUrl/duration inside the sealed envelope)
    if (!receiverId || (!isE2eeV2(e2ee) && (!voiceUrl || !duration))) {
      return res.status(400).json({
        success: false,
        message: 'Receiver ID, voice URL, and duration are required'
      });
    }

    // The same as for texts: a second try gets the saved message back, not a duplicate.
    const clientId = clientIdOf(req.body.clientMessageId);
    const saved = clientId && typeof receiverId === 'string' && await Message.findOne({ senderId, receiverId, clientMessageId: clientId });
    if (saved) return res.status(200).json({ success: true, data: saved, message: 'Voice message sent successfully' });

    // E2EE v2: validate the sealed envelope; when enforced, plaintext DMs are rejected
    if (isE2eeV2(e2ee)) {
      const envelopeError = validateDmEnvelope(e2ee, senderId, receiverId);
      if (envelopeError) {
        return res.status(400).json({
          success: false,
          message: 'Invalid e2ee envelope',
          code: envelopeError
        });
      }
    } else if (e2eeEnforced()) {
      return res.status(400).json({
        success: false,
        message: 'End-to-end encryption is required for direct messages',
        code: 'E2EE_REQUIRED'
      });
    }

    // Check if users have blocked each other
    const blockStatus = await Block.isMutuallyBlocked(senderId, receiverId);
    if (blockStatus.anyBlocked) {
      return res.status(403).json({
        success: false,
        message: 'Cannot send voice message to this user'
      });
    }
    const voiceReceiver = await User.findOne({ userId: receiverId }).select('userId openToMessages').lean();
    if (voiceReceiver && !(await mayWrite(senderId, voiceReceiver))) return notTaking(res);

    // Create voice message
    const messageData = isE2eeV2(e2ee) ? {
      // E2EE v2 - voiceUrl/duration/waveform live inside the sealed envelope
      senderId,
      receiverId,
      message: '',
      messageType: 'voice',
      e2ee: { v: 2, envelope: e2ee.envelope },
      timestamp: new Date()
    } : {
      senderId,
      receiverId,
      message: encrypted ? encryptionData?.encryptedContent || '[Voice Message]' : '[Voice Message]',
      messageType: 'voice',
      voiceMetadata: {
        duration,
        waveform: waveform || [],
        fileUrl: voiceUrl
      },
      encrypted,
      encryptionData: encrypted ? encryptionData : undefined,
      timestamp: new Date()
    };

    if (clientId) messageData.clientMessageId = clientId;

    // Timer and ghost fields from the app (plaintext metadata; same contract as the text send).
    const voiceTimerMs = Number(req.body.timerDuration);
    if (Number.isFinite(voiceTimerMs) && voiceTimerMs > 0) {
      messageData.privacyMode = 'timer';
      messageData.timerDuration = voiceTimerMs;
      messageData.expiresAt = new Date(Date.now() + voiceTimerMs);
    }
    if (req.body.isGhost === true && typeof req.body.ghostSessionId === 'string' && req.body.ghostSessionId) {
      messageData.isGhost = true;
      messageData.ghostSessionId = req.body.ghostSessionId;
    }

    const newMessage = new Message(messageData);
    const savedMessage = await newMessage.save();

    console.log('✅ [VOICE MESSAGE] Voice message saved:', savedMessage._id);
    console.log('🎵 [VOICE MESSAGE] Voice metadata:', JSON.stringify(savedMessage.voiceMetadata, null, 2));

    // Broadcast to receiver via WebSocket
    try {
      // Get sender information for notifications
      const sender = await User.findOne({ userId: senderId }).select('name profileImage');
      const senderName = sender ? sender.name : 'Unknown User';
      const senderProfileImage = sender ? sender.profileImage : null;
      
      console.log('📡 [VOICE MESSAGE] Broadcasting to receiver with metadata:', {
        messageId: savedMessage._id,
        voiceMetadata: savedMessage.voiceMetadata
      });
      
      const broadcastResult = await broadcastToUser(receiverId, 'message:new', {
        _id: savedMessage._id,
        senderId: savedMessage.senderId,
        receiverId: savedMessage.receiverId,
        senderName: senderName, // ✅ ADDED for notifications
        senderProfileImage: senderProfileImage, // ✅ ADDED for notifications
        message: savedMessage.message,
        messageType: savedMessage.messageType,
        voiceMetadata: savedMessage.voiceMetadata,
        encrypted: savedMessage.encrypted,
        encryptionData: savedMessage.encryptionData,
        e2ee: savedMessage.e2ee || { enabled: false }, // Include e2ee v2 envelope for recipient decryption
        timestamp: savedMessage.timestamp,
        status: 'sent' // ✅ Start with 'sent', will update to 'delivered' if broadcast succeeds
      });

      if (broadcastResult) {
        savedMessage.status = 'delivered';
        await savedMessage.save();
        
        // ✅ Emit delivery confirmation to sender
        const deliveryConfirmation = broadcastToUser(senderId, 'message:delivered', { 
          messageId: savedMessage._id.toString() 
        });
        if (deliveryConfirmation) {
          console.log('✅ Voice delivery confirmation sent to sender:', senderId);
        }
      }
      // Same alert as a text message, so a closed app hears about it too.
      enhancedNotificationService.sendChatMessageNotification(senderId, receiverId, savedMessage)
        .catch(error => console.error('❌ [VOICE MESSAGE] Notification failed:', error.message));
    } catch (broadcastError) {
      console.error('❌ [VOICE MESSAGE] Broadcast error:', broadcastError);
    }

    res.status(201).json({
      success: true,
      data: savedMessage,
      message: 'Voice message sent successfully'
    });

  } catch (error) {
    console.error('❌ [VOICE MESSAGE] Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to send voice message',
      error: error.message
    });
  }
};

// Exchange encryption keys
const exchangeEncryptionKeys = async (req, res) => {
  try {
    const { contactUserId, publicKey } = req.body;
    const currentUserId = req.user.userId;

    console.log('🔐 [ENCRYPTION] Key exchange request:', {
      currentUserId,
      contactUserId
    });

    // Validate input
    if (!contactUserId || !publicKey) {
      return res.status(400).json({
        success: false,
        message: 'Contact user ID and public key are required'
      });
    }

    // Verify contact user exists
    const contactUser = await User.findOne({ userId: contactUserId });
    if (!contactUser) {
      return res.status(404).json({
        success: false,
        message: 'Contact user not found'
      });
    }

    // Store the public key exchange (in a real app, you'd have a separate KeyExchange model)
    // For now, we'll just return success and let the frontend handle key derivation
    
    res.status(200).json({
      success: true,
      message: 'Encryption keys exchanged successfully',
      data: {
        contactUserId,
        keyExchangeTimestamp: new Date()
      }
    });

  } catch (error) {
    console.error('❌ [ENCRYPTION] Key exchange error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to exchange encryption keys',
      error: error.message
    });
  }
};

// Get user's public key
const getPublicKey = async (req, res) => {
  try {
    const { userId } = req.params;
    
    console.log('🔐 [ENCRYPTION] Public key request for user:', userId);

    // In a real implementation, you'd store and retrieve actual public keys
    // For now, we'll generate a mock public key based on user ID
    const mockPublicKey = require('crypto')
      .createHash('sha256')
      .update(userId + 'public_key_salt')
      .digest('hex');

    res.status(200).json({
      success: true,
      data: {
        userId,
        publicKey: mockPublicKey,
        keyType: 'ECDH-P256',
        timestamp: new Date()
      }
    });

  } catch (error) {
    console.error('❌ [ENCRYPTION] Get public key error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get public key',
      error: error.message
    });
  }
};

// Delete Ghost messages
const deleteGhostMessages = async (req, res) => {
  try {
    const { ghostSessionId } = req.body;
    const userId = req.user.userId;

    // A missing session id would make the delete filter match every ghost
    // message in the database, and a supplied one must belong to the caller.
    if (!ghostSessionId || typeof ghostSessionId !== 'string') {
      return res.status(400).json({ success: false, message: 'ghostSessionId is required' });
    }
    const ownsSession = await Message.exists({
      isGhost: true,
      ghostSessionId,
      $or: [{ senderId: userId }, { receiverId: userId }],
    });
    if (!ownsSession) {
      return res.status(404).json({ success: false, message: 'Ghost session not found' });
    }

    console.log('👻 [GHOST MODE] Deleting messages for session:', ghostSessionId);

    const result = await Message.deleteGhostMessages(ghostSessionId);
    
    console.log('👻 [GHOST MODE] Deleted', result.deletedCount, 'messages');
    
    res.status(200).json({
      success: true,
      deletedCount: result.deletedCount
    });
  } catch (error) {
    console.error('❌ [GHOST MODE] Delete error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete ghost messages',
      error: error.message
    });
  }
};

// ✅ FIX #3: Delete viewed ghost messages
const deleteViewedGhostMessages = async (req, res) => {
  try {
    const { ghostSessionId } = req.body;
    // Always act as the authenticated user, never the body-supplied userId.
    const userId = req.user.userId;

    console.log('🗑️ [GHOST MODE] Deleting viewed messages:', { ghostSessionId, userId });

    if (!ghostSessionId || typeof ghostSessionId !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Missing ghostSessionId'
      });
    }
    const ownsSession = await Message.exists({
      isGhost: true,
      ghostSessionId,
      $or: [{ senderId: userId }, { receiverId: userId }],
    });
    if (!ownsSession) {
      return res.status(404).json({ success: false, message: 'Ghost session not found' });
    }

    const result = await Message.deleteMany({
      isGhost: true,
      ghostSessionId: ghostSessionId,
      receiverId: userId, // a sender's own messages wait for the receiver to view them
      viewedBy: { $in: [userId] } // Only delete if user viewed it
    });
    
    console.log('✅ [GHOST MODE] Deleted', result.deletedCount, 'viewed messages for user', userId);
    
    res.status(200).json({
      success: true,
      deletedCount: result.deletedCount
    });
  } catch (error) {
    console.error('❌ [GHOST MODE] Delete viewed error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete viewed messages',
      error: error.message
    });
  }
};

// Mark burn message as viewed
const markBurnViewed = async (req, res) => {
  try {
    const { messageId } = req.params;
    const viewerId = req.user.userId;
    
    console.log('🔥 [BURN MODE] Marking message as viewed:', messageId);
    
    const message = await Message.markBurnViewed(messageId, viewerId);
    
    if (!message) {
      return res.status(404).json({
        success: false,
        message: 'Message not found'
      });
    }
    
    // Broadcast to sender that message was viewed
    broadcastToUser(message.senderId, 'burn-message-viewed', {
      messageId: message._id,
      viewedBy: viewerId,
      viewedAt: message.burnViewedAt
    });
    
    res.status(200).json({
      success: true,
      message: message
    });
  } catch (error) {
    console.error('❌ [BURN MODE] Mark viewed error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to mark burn message as viewed',
      error: error.message
    });
  }
};

// Cleanup expired timer messages (called by cron job)
const cleanupExpiredMessages = async (req, res) => {
  try {
    console.log('⏳ [TIMER MODE] Cleaning up expired messages...');
    
    const result = await Message.deleteExpiredMessages();
    
    console.log('⏳ [TIMER MODE] Deleted', result.deletedCount, 'expired messages');
    
    res.status(200).json({
      success: true,
      deletedCount: result.deletedCount
    });
  } catch (error) {
    console.error('❌ [TIMER MODE] Cleanup error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to cleanup expired messages',
      error: error.message
    });
  }
};

// Clear all messages in a conversation (WhatsApp-style: only for current user)
const clearMessages = async (req, res) => {
  try {
    const { contactId } = req.params;
    const currentUserId = req.user.userId;

    console.log('🗑️ [CHAT] ========================================');
    console.log('🗑️ [CHAT] CLEARING MESSAGES');
    console.log('🗑️ [CHAT] Current User:', currentUserId);
    console.log('🗑️ [CHAT] Contact ID:', contactId);
    console.log('🗑️ [CHAT] ========================================');

    // First, count how many messages exist
    const totalMessages = await Message.countDocuments({
      $or: [
        { senderId: currentUserId, receiverId: contactId },
        { senderId: contactId, receiverId: currentUserId }
      ]
    });
    console.log('📊 [CHAT] Total messages in conversation:', totalMessages);

    // Count messages already deleted for this user
    const alreadyDeleted = await Message.countDocuments({
      $or: [
        { senderId: currentUserId, receiverId: contactId },
        { senderId: contactId, receiverId: currentUserId }
      ],
      deletedFor: currentUserId
    });
    console.log('📊 [CHAT] Already deleted for this user:', alreadyDeleted);
    console.log('📊 [CHAT] Messages to be deleted:', totalMessages - alreadyDeleted);

    // Mark all messages between these two users as deleted for current user only
    // Messages stay in database but won't show for this user
    const result = await Message.updateMany(
      {
        $or: [
          { senderId: currentUserId, receiverId: contactId },
          { senderId: contactId, receiverId: currentUserId }
        ],
        deletedFor: { $ne: currentUserId } // Only update if not already deleted for this user
      },
      {
        $addToSet: { deletedFor: currentUserId } // Add user to deletedFor array
      }
    );

    console.log('✅ [CHAT] Messages marked as deleted:', result.modifiedCount);
    console.log('✅ [CHAT] Matched count:', result.matchedCount);
    console.log('🗑️ [CHAT] ========================================');

    res.status(200).json({
      success: true,
      message: 'Messages cleared from your chat',
      modifiedCount: result.modifiedCount,
      totalMessages,
      alreadyDeleted
    });
  } catch (error) {
    console.error('❌ [CHAT] Error clearing messages:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to clear messages',
      error: error.message
    });
  }
};

// Delete entire conversation (WhatsApp-style: removes from chat list)
const deleteConversation = async (req, res) => {
  try {
    const { contactId } = req.params;
    const currentUserId = req.user.userId;

    console.log('🗑️ [CHAT] Deleting conversation for user:', {
      currentUserId,
      contactId
    });

    // Mark all messages as deleted for current user (same as clearMessages)
    const result = await Message.updateMany(
      {
        $or: [
          { senderId: currentUserId, receiverId: contactId },
          { senderId: contactId, receiverId: currentUserId }
        ],
        deletedFor: { $ne: currentUserId }
      },
      {
        $addToSet: { deletedFor: currentUserId }
      }
    );

    console.log('✅ [CHAT] Conversation deleted for user:', result.modifiedCount);

    res.status(200).json({
      success: true,
      message: 'Conversation deleted from your chat list',
      modifiedCount: result.modifiedCount
    });
  } catch (error) {
    console.error('❌ [CHAT] Error deleting conversation:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete conversation',
      error: error.message
    });
  }
};

const getConversations = async (req, res) => {
  try {
    const userId = req.user.userId;
    const limit = Math.min(parseInt(req.query.limit) || 100, 200);
    const rows = await Message.aggregate([
      {
        $match: {
          $or: [{ senderId: userId }, { receiverId: userId }],
          deletedFor: { $ne: userId },
          expiresAt: { $not: { $lte: new Date() } }, // expired timer messages wait for the hourly purge
          // An app that shows them in Maya asks for the chats without them. An older one has no such place and gets everything.
          ...(req.query.maya === 'apart' ? { viaMaya: { $ne: true } } : {})
        }
      },
      { $sort: { timestamp: -1 } },
      {
        $addFields: {
          otherUserId: {
            $cond: [{ $eq: ['$senderId', userId] }, '$receiverId', '$senderId']
          }
        }
      },
      {
        $group: {
          _id: '$otherUserId',
          lastMessage: { $first: '$message' },
          lastMessageType: { $first: '$messageType' },
          lastMessageAt: { $first: '$timestamp' },
          lastMessageStatus: { $first: '$status' },
          lastMessageSenderId: { $first: '$senderId' },
          lastE2ee: { $first: '$e2ee' },
          unreadCount: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ['$receiverId', userId] }, { $ne: ['$status', 'read'] }] },
                1,
                0
              ]
            }
          }
        }
      },
      { $sort: { lastMessageAt: -1 } },
      { $limit: limit }
    ]).allowDiskUse(true); // the sort above can exceed the 100MB in-memory limit for long histories

    const users = await User.find({ userId: { $in: rows.map((row) => row._id) } })
      .select('userId name username phoneNumber profileImage status customStatus statusUntil mainStatus mainEndTime subStatus subEndTime isOnline lastSeen')
      .lean();
    const [visible, savedRows] = await Promise.all([
      StatusPrivacy.projectStatusesForViewer(users, req.user._id),
      Friend.find({ userId, friendUserId: { $in: users.map((user) => user.userId) }, isDeviceContact: true, isDeleted: false }).select('friendUserId').lean(),
    ]);
    const saved = new Set(savedRows.map((row) => row.friendUserId));
    const usersById = new Map(visible.map((user) => [user.userId, user]));
    const conversations = rows
      .map((row) => {
        const user = usersById.get(row._id);
        // A deleted account leaves its sent messages behind — keep the
        // conversation and render a placeholder instead of dropping it.
        if (!user) {
          return {
            userId: row._id,
            name: 'Deleted user',
            username: null,
            phoneNumber: null,
            email: null,
            profileImage: null,
            status: null,
            isOnline: false,
            lastSeen: null,
            lastMessage: row.lastMessage,
            lastMessageType: row.lastMessageType,
            lastMessageAt: row.lastMessageAt,
            lastMessageStatus: row.lastMessageStatus,
            lastMessageSenderId: row.lastMessageSenderId,
            unreadCount: row.unreadCount,
            deletedUser: true,
            ...(row.lastE2ee && row.lastE2ee.v === 2 ? { lastE2ee: row.lastE2ee } : {})
          };
        }
        return {
          userId: user.userId,
          name: user.name,
          username: user.username,
          phoneNumber: saved.has(user.userId) ? user.phoneNumber : null,
          email: null,
          profileImage: user.profileImage,
          status: user.customStatus || user.status,
          isOnline: user.isOnline,
          lastSeen: user.lastSeen,
          lastMessage: row.lastMessage,
          lastMessageType: row.lastMessageType,
          lastMessageAt: row.lastMessageAt,
          lastMessageStatus: row.lastMessageStatus,
          lastMessageSenderId: row.lastMessageSenderId,
          unreadCount: row.unreadCount,
          // v2 envelope so the client can decrypt the conversation preview
          ...(row.lastE2ee && row.lastE2ee.v === 2 ? { lastE2ee: row.lastE2ee } : {})
        };
      })
      .filter(Boolean);

    res.status(200).json({ success: true, data: conversations });
  } catch (error) {
    console.error('❌ Error getting conversations:', error);
    res.status(500).json({ success: false, message: 'Failed to get conversations', error: error.message });
  }
};

// GET /api/chat/maya: what was sent to me and others at once, newest first, and who sent it
const getMayaLetters = async (req, res) => {
  try {
    const me = req.user.userId;
    const messages = await Message.find({
      receiverId: me, viaMaya: true, deletedFor: { $ne: me }, expiresAt: { $not: { $lte: new Date() } },
    }).sort({ timestamp: -1 }).limit(200).lean();
    const ids = [...new Set(messages.map((message) => message.senderId))];
    const [people, friends, mine] = await Promise.all([
      User.find({ userId: { $in: ids } }).select('userId name username profileImage').lean(),
      Friend.find({ userId: me, friendUserId: { $in: ids }, status: 'accepted', isDeleted: false }).select('friendUserId').lean(),
      User.findOne({ userId: me }).select('mayaStopped').lean(),
    ]);
    const known = new Set(friends.map((friend) => friend.friendUserId));
    const senders = people.map(({ userId, name, username, profileImage }) => ({ userId, name, username, profileImage, friend: known.has(userId) }));
    res.json({ success: true, data: { messages, senders, stopped: mine?.mayaStopped || [] } });
  } catch (error) {
    console.error('❌ [MAYA] Could not load the letters:', LogSanitizer.sanitizeError(error));
    res.status(500).json({ success: false, message: 'Failed to load' });
  }
};

// PUT /api/chat/maya/stop/:userId  body: { stop: boolean }: no more messages to many from this person
const setMayaStop = async (req, res) => {
  try {
    const me = req.user.userId;
    const { userId } = req.params;
    const stop = req.body?.stop === true;
    // Only somebody who has written this way, so the list stays as short as it can be.
    if (stop && !(await Message.exists({ receiverId: me, senderId: userId, viaMaya: true }))) {
      return res.status(404).json({ success: false, message: 'Nothing to stop' });
    }
    await User.updateOne({ userId: me }, stop ? { $addToSet: { mayaStopped: userId } } : { $pull: { mayaStopped: userId } });
    return res.json({ success: true });
  } catch (error) {
    console.error('❌ [MAYA] Could not change who may write:', LogSanitizer.sanitizeError(error));
    return res.status(500).json({ success: false, message: 'Failed to save' });
  }
};

// PUT /api/chat/mute/:contactId  body: { muted: boolean }
const setChatMute = async (req, res) => {
  try {
    const currentUserId = req.user.userId;
    const { contactId } = req.params;
    const muted = req.body?.muted === true;
    if (!contactId || contactId === currentUserId) {
      return res.status(400).json({ success: false, message: 'Invalid contact' });
    }
    if (muted) {
      try {
        await ChatMute.updateOne(
          { userId: currentUserId, mutedUserId: contactId },
          { $set: { expiresAt: null }, $setOnInsert: { userId: currentUserId, mutedUserId: contactId, createdAt: new Date() } },
          { upsert: true },
        );
      } catch (error) {
        // Two concurrent upserts can race on the unique index; the row exists
        // either way, so this is success.
        if (error.code !== 11000) throw error;
      }
    } else {
      await ChatMute.deleteOne({ userId: currentUserId, mutedUserId: contactId });
    }
    res.json({ success: true, muted });
  } catch (error) {
    console.error('❌ [CHAT] setChatMute failed:', LogSanitizer.sanitizeError(error));
    res.status(500).json({ success: false, message: 'Failed to update mute' });
  }
};

// GET /api/chat/mutes — contact ids this user has muted (synced across devices)
const getChatMutes = async (req, res) => {
  try {
    const rows = await ChatMute.find({ userId: req.user.userId }).select('mutedUserId').lean();
    res.json({ success: true, data: rows.map(r => r.mutedUserId) });
  } catch (error) {
    console.error('❌ [CHAT] getChatMutes failed:', LogSanitizer.sanitizeError(error));
    res.status(500).json({ success: false, message: 'Failed to load mutes' });
  }
};

module.exports = {
  sendBroadcastMessage,
  broadcastCapability,
  broadcastRecipients,
  findWritable,
  sendMessage,
  getConversations,
  getMayaLetters,
  setMayaStop,
  getChatHistory,
  setChatMute,
  getChatMutes,
  markMessagesAsRead,
  getUnreadCount,
  getAllUnreadCounts,
  deleteMessage,
  editMessage,
  toggleReaction,
  searchMessages,
  sendReply,
  testChatConnectivity,
  testNotificationFlow,
  sendVoiceMessage,
  exchangeEncryptionKeys,
  getPublicKey,
  deleteGhostMessages,
  deleteViewedGhostMessages, // ✅ FIX #3
  markBurnViewed,
  cleanupExpiredMessages,
  clearMessages,
  deleteConversation
};
