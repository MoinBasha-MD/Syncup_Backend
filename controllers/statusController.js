const User = require('../models/userModel');
const StatusHistory = require('../models/statusHistoryModel');
const readableStatus = require('../utils/readableStatus');
const StatusPrivacy = require('../models/statusPrivacyModel');
const PublicStatusCache = require('../models/PublicStatusCache');
const socketManager = require('../socketManager');
const contactService = require('../services/contactService');

/**
 * @desc    Update user status
 * @route   PUT /api/status
 * @access  Private
 */
const MAX_STATUS_LENGTH = 100;
const MAX_DURATION_MINUTES = 366 * 24 * 60; // a year: longer dates overflow into invalid deadlines
// Who asked the app for the change; kept in status history, which the phone's Autobot learns from.
const CLIENT_ORIGINS = ['user', 'maya', 'schedule'];

const updateUserStatus = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const {
      status, customStatus, duration, location,
      // NEW: Hierarchical status fields
      mainStatus, mainDuration, mainDurationLabel, mainEndTime,
      subStatus, subDuration, subDurationLabel, subEndTime, origin
    } = req.body;

    console.log('📥 [BACKEND] Received status update request');
    console.log('📥 [BACKEND] Location data:', JSON.stringify(location));
    console.log('📥 [BACKEND] shareWithContacts:', location?.shareWithContacts);

    // Check if status is provided
    if (typeof status !== 'string' || !status.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Status is required',
        details: 'Please provide a valid status value'
      });
    }
    if ([status, customStatus, mainStatus, subStatus].some(value =>
      value != null && (typeof value !== 'string' || value.length > MAX_STATUS_LENGTH)
    )) {
      return res.status(400).json({ success: false, message: `Status text must be ${MAX_STATUS_LENGTH} characters or fewer` });
    }
    if ([duration, mainDuration, subDuration].some(value =>
      value != null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_DURATION_MINUTES)
    )) {
      return res.status(400).json({ success: false, message: 'Invalid status duration' });
    }
    if (origin != null && !CLIENT_ORIGINS.includes(origin)) {
      return res.status(400).json({ success: false, message: 'Invalid status origin' });
    }

    // Log the status being used
    console.log(`[STATUS UPDATE] Received status update request with status: '${status}', customStatus: '${customStatus || ""}', duration: ${duration || "null"}, location: ${location ? JSON.stringify(location) : "null"}`);

    // No status mapping or normalization - use the status value as provided

    // Store previous status for history tracking
    const previousStatus = user.status;
    const previousCustomStatus = user.customStatus || '';
    const statusChangeTime = new Date();
    const mainDeadline = mainEndTime == null ? null : new Date(mainEndTime);
    const subDeadline = subEndTime == null ? null : new Date(subEndTime);
    if ([mainDeadline, subDeadline].some(date => date && (!Number.isFinite(date.getTime()) || date <= statusChangeTime)) ||
        (mainDeadline && subDeadline && subDeadline > mainDeadline)) {
      return res.status(400).json({ success: false, message: 'Invalid status end time' });
    }

    // ✅ NEW: Save current status as previous status when changing to a new status
    // Only save if current status is not "Available" or empty
    if (user.status && user.status.toLowerCase() !== 'available' &&
        (user.status !== (mainStatus || status) || previousCustomStatus !== (mainStatus || customStatus || ''))) {
      user.previousStatus = user.customStatus || user.status;
      user.previousStatusEndTime = statusChangeTime;
      console.log(`💾 [PREVIOUS STATUS] Saved: "${user.previousStatus}" ended at ${user.previousStatusEndTime}`);
    }

    // ✅ NEW: Clear previous status when setting a new non-Available status
    if (status && status.toLowerCase() !== 'available') {
      // Previous status will be saved above, now we're starting a new status
      console.log(`🔄 [STATUS CHANGE] Changing from "${user.status}" to "${status}"`);
    }

    // NEW: Update hierarchical status if provided
    if (mainStatus) {
      user.mainStatus = mainStatus;
      user.mainDuration = mainDuration || 0;
      user.mainDurationLabel = mainDurationLabel || '';
      user.mainStartTime = new Date();

      // Honour an explicit end time even when no duration was sent; previously
      // the end time was silently dropped and the status became permanent.
      user.mainEndTime = mainDeadline ||
        (mainDuration > 0 ? new Date(statusChangeTime.getTime() + mainDuration * 60000) : null);

      // Update sub-status if provided
      if (subStatus) {
        user.subStatus = subStatus;
        user.subDuration = subDuration || 0;
        user.subDurationLabel = subDurationLabel || '';
        user.subStartTime = new Date();

        user.subEndTime = subDeadline ||
          (subDuration > 0 ? new Date(statusChangeTime.getTime() + subDuration * 60000) : null);
      } else {
        // Clear sub-status
        user.subStatus = null;
        user.subDuration = 0;
        user.subDurationLabel = '';
        user.subStartTime = null;
        user.subEndTime = null;
      }

      // BACKWARD COMPATIBILITY: Map to old fields
      user.status = mainStatus;
      user.customStatus = mainStatus;
      if (mainDuration) {
        user.statusUntil = user.mainEndTime;
      }
    } else {
      // OLD FORMAT: Update status fields with the original status
      user.status = status;

      // Update custom status if provided
      if (customStatus) {
        user.customStatus = customStatus;
      } else {
        user.customStatus = '';
      }

      // Map old to new for consistency
      user.mainStatus = customStatus || status;
      user.mainDuration = duration > 0 ? duration : 0;
      user.mainDurationLabel = '';
      user.mainStartTime = duration > 0 ? statusChangeTime : null;
      user.mainEndTime = duration > 0 ? new Date(statusChangeTime.getTime() + duration * 60000) : null;
      user.subStatus = null;
      user.subDuration = 0;
      user.subDurationLabel = '';
      user.subStartTime = null;
      user.subEndTime = null;
    }

    // Update location data if provided - CHECK if location has actual data
    if (location && location.placeName && location.placeName.trim() !== '') {
      console.log(`[LOCATION UPDATE] Processing location data:`, JSON.stringify(location));

      // Initialize statusLocation if it doesn't exist
      if (!user.statusLocation) {
        user.statusLocation = {};
      }

      // Update location fields
      user.statusLocation.placeName = location.placeName;

      user.statusLocation.coordinates = location.coordinates
        ? {
          latitude: location.coordinates.latitude,
          longitude: location.coordinates.longitude
        } : {};

      user.statusLocation.address = location.address || '';

      // Respect client's shareWithContacts flag when provided; default true for backwards compatibility
      user.statusLocation.shareWithContacts = typeof location.shareWithContacts === 'boolean'
        ? location.shareWithContacts
        : true;

      // Update timestamp
      user.statusLocation.timestamp = new Date();

      console.log(`[LOCATION SAVED] Location data saved to user:`, JSON.stringify(user.statusLocation));
    } else {
      // Clear location data if no valid location provided
      console.log(`[LOCATION CLEAR] No valid location data provided (location: ${JSON.stringify(location)}), clearing existing location`);
      if (user.statusLocation) {
        user.statusLocation = {
          placeName: '',
          coordinates: {},
          address: '',
          shareWithContacts: false,
          timestamp: new Date()
        };
      }
    }

    // A manual status update detaches any Primary Time attribution — the user
    // overrode the schedule, so the primary-time cron must not re-apply the
    // profile's status on top of this manual choice.
    user.primaryTimeProfileId = null;
    user.wasAutoApplied = false;

    // Set status expiration if duration provided (in minutes)
    let expirationTime = null;
    const effectiveDuration = mainStatus ? mainDuration : duration;
    if (effectiveDuration && effectiveDuration > 0) {
      expirationTime = mainStatus ? user.mainEndTime : new Date(statusChangeTime.getTime() + effectiveDuration * 60000);
      user.statusUntil = expirationTime;
    } else {
      user.statusUntil = null; // No expiration
    }

    // Log the status data before saving to the database
    console.log(`[STATUS DB SAVE] Saving to database - User: ${user.userId}, Status: '${user.status}', CustomStatus: '${user.customStatus || ""}', StatusUntil: ${user.statusUntil ? user.statusUntil.toISOString() : "null"}`);

    const updatedUser = await user.save();

    // Log the status data after saving to the database
    console.log(`[STATUS DB SAVED] Successfully saved to database - User: ${updatedUser.userId}, Status: '${updatedUser.status}', CustomStatus: '${updatedUser.customStatus || ""}', StatusUntil: ${updatedUser.statusUntil ? updatedUser.statusUntil.toISOString() : "null"}`);

    // Create status history entry if status has changed
    if (previousStatus !== status ||
        previousCustomStatus !== user.customStatus) {

      // Create a new status history entry
      try {
        await StatusHistory.create({
          user: user._id,
          userId: user.userId,
          status: status,
          customStatus: user.customStatus || '',
          startTime: statusChangeTime,
          endTime: expirationTime || new Date(statusChangeTime.getTime() + 24 * 60 * 60 * 1000), // Default to 24 hours if no expiration
          duration: effectiveDuration || 1440, // Default to 24 hours (1440 minutes) if no duration specified
          source: origin || 'user',
        });
      } catch (historyErr) {
        console.error('Status history save failed:', historyErr.message);
      }
    }

    // Broadcast status update to all users who have this user in their contacts
    const statusData = {
      // OLD FORMAT (backward compatibility)
      status: updatedUser.status,
      customStatus: updatedUser.customStatus,
      statusUntil: updatedUser.statusUntil,
      statusChangedAt: updatedUser.statusChangedAt,
      statusLocation: updatedUser.statusLocation,

      // NEW: Hierarchical status
      mainStatus: updatedUser.mainStatus,
      mainDuration: updatedUser.mainDuration,
      mainDurationLabel: updatedUser.mainDurationLabel,
      mainStartTime: updatedUser.mainStartTime,
      mainEndTime: updatedUser.mainEndTime,

      subStatus: updatedUser.subStatus,
      subDuration: updatedUser.subDuration,
      subDurationLabel: updatedUser.subDurationLabel,
      subStartTime: updatedUser.subStartTime,
      subEndTime: updatedUser.subEndTime
    };

    console.log('📡 [SOCKET BROADCAST] Broadcasting hierarchical status:', JSON.stringify(statusData));

    // ✅ FIX Bug #2: Fetch privacy settings and pass them as validatedPrivacySettings
    // so broadcastStatusUpdate uses the fast validated path instead of the slow
    // per-user canUserSeeStatus path that silently fails on errors.
    let validatedPrivacySettings = null;
    try {
      const privacyDoc = await StatusPrivacy.getPrivacySettings(updatedUser._id);
      if (privacyDoc) {
        validatedPrivacySettings = {
          visibility: privacyDoc.visibility || 'public',
          allowedGroups: privacyDoc.allowedGroups || [],
          allowedContacts: privacyDoc.allowedContacts || []
        };
        console.log(`🔒 [SOCKET BROADCAST] Using validated privacy: ${validatedPrivacySettings.visibility}`);
      }
    } catch (privacyErr) {
      console.warn('⚠️ [SOCKET BROADCAST] Could not load privacy settings, withholding update:', privacyErr.message);
      validatedPrivacySettings = { visibility: 'private', allowedGroups: [], allowedContacts: [] };
    }

    // Use the enhanced socketManager to broadcast the status update
    socketManager.broadcastStatusUpdate(updatedUser, statusData, validatedPrivacySettings);

    // Anyone waiting for this status to end hears about it now, not only when its timer runs out.
    const expiration = require('../services/statusExpirationService');
    if (expiration.statusJustEnded(previousStatus, updatedUser.mainStatus || updatedUser.status)) {
      expiration.notifyPendingIntentSenders(updatedUser).catch(err =>
        console.error('⚠️ [STATUS] Watcher notification failed:', err.message));
    }

    // ✅ AUTO-SYNC: Update PublicStatusCache if user has enabled public dialer lookup
    try {
      const privacyDoc = await StatusPrivacy.findOne({ userId: updatedUser._id, isDefault: true });
      if (privacyDoc && privacyDoc.allowPublicDialerLookup && updatedUser.phoneNumber) {
        await PublicStatusCache.upsertPublicStatus(updatedUser._id, updatedUser.phoneNumber, {
          status: updatedUser.status,
          customStatus: updatedUser.customStatus,
          mainStatus: updatedUser.mainStatus,
          subStatus: updatedUser.subStatus,
          statusUntil: updatedUser.statusUntil,
          statusChangedAt: updatedUser.statusChangedAt,
          mainEndTime: updatedUser.mainEndTime,
          subEndTime: updatedUser.subEndTime,
        });
        console.log(`✅ [PUBLIC STATUS CACHE] Auto-synced status for ${updatedUser.phoneNumber}`);
      }
    } catch (cacheErr) {
      console.error('⚠️ [PUBLIC STATUS CACHE] Auto-sync failed (non-critical):', cacheErr.message);
    }

    res.json({
      success: true,
      data: {
        userId: updatedUser.userId,
        // OLD FORMAT
        status: updatedUser.status,
        customStatus: updatedUser.customStatus,
        statusUntil: updatedUser.statusUntil,
        statusChangedAt: updatedUser.statusChangedAt,
        statusLocation: updatedUser.statusLocation,
        // NEW: Hierarchical status
        mainStatus: updatedUser.mainStatus,
        mainDuration: updatedUser.mainDuration,
        mainDurationLabel: updatedUser.mainDurationLabel,
        mainStartTime: updatedUser.mainStartTime,
        mainEndTime: updatedUser.mainEndTime,
        subStatus: updatedUser.subStatus,
        subDuration: updatedUser.subDuration,
        subDurationLabel: updatedUser.subDurationLabel,
        subStartTime: updatedUser.subStartTime,
        subEndTime: updatedUser.subEndTime
      }
    });
  } catch (error) {
    console.error('Status update error:', error);

    // Check if it's a rate limit error
    if (error.message && error.message.includes('Rate limit')) {
      return res.status(429).json({
        success: false,
        message: 'Too many status updates. Please wait a moment and try again.',
        error: error.message,
        retryAfter: 60 // Suggest retry after 60 seconds
      });
    }

    res.status(500).json({
      success: false,
      message: 'Server error during status update',
      error: error.message
    });
  }
};

/**
 * @desc    Get current user status
 * @route   GET /api/status
 * @access  Private
 */
const getUserStatus = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Check if status timer has expired
    const currentStatus = readableStatus(user);

    res.json({
      success: true,
      data: {
        userId: user.userId,
        status: currentStatus.status,
        customStatus: currentStatus.customStatus,
        statusUntil: currentStatus.statusUntil,
        statusChangedAt: user.statusChangedAt,
        statusLocation: currentStatus.statusLocation,
        // Hierarchical status fields for sub-activity persistence
        mainStatus: currentStatus.mainStatus,
        mainDuration: currentStatus.mainDuration,
        mainDurationLabel: currentStatus.mainDurationLabel,
        mainStartTime: currentStatus.mainStartTime,
        mainEndTime: currentStatus.mainEndTime,
        subStatus: currentStatus.subStatus,
        subDuration: currentStatus.subDuration,
        subDurationLabel: currentStatus.subDurationLabel,
        subStartTime: currentStatus.subStartTime,
        subEndTime: currentStatus.subEndTime,
        // Primary Time tracking
        primaryTimeProfileId: currentStatus.primaryTimeProfileId,
      }
    });
  } catch (error) {
    console.error('Get status error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while getting status',
      error: error.message
    });
  }
};

/**
 * @desc    Get specific user status
 * @route   GET /api/status/:userId
 * @access  Private
 */
const getSpecificUserStatus = async (req, res) => {
  try {
    const { userId } = req.params;
    const viewerUserId = req.user._id;
    console.log(`🔍 Getting status for user: ${userId}, viewer: ${viewerUserId}`);

    const user = await User.findOne({ userId: userId });
    if (!user) {
      console.log(`❌ User not found: ${userId}`);
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    console.log(`✅ Found user: ${user.name} (${user.phoneNumber})`);

    // Check privacy permissions - can the viewer see this user's status?
    const canSeeStatus = await StatusPrivacy.canUserSeeStatus(userId, viewerUserId);
    console.log(`🔒 Privacy check - Can viewer see status: ${canSeeStatus}`);

    if (!canSeeStatus) {
      console.log(`🚫 Privacy denied - viewer ${viewerUserId} cannot see status of user ${userId}`);
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to view this user\'s status',
        data: {
          userId: user._id,
          name: user.name,
          phoneNumber: user.phoneNumber,
          status: 'private', // Show as private when access is denied
          customStatus: '',
          lastSeen: null,
          isOnline: false,
          location: null,
          statusHistory: null
        }
      });
    }

    console.log(`📊 User status: ${user.status}, Custom: ${user.customStatus}`);

    // Get the latest status history entry for this user
    const latestStatusHistory = await StatusHistory.findOne({ userId })
      .sort({ createdAt: -1 })
      .limit(1);

    console.log(`📈 Latest status history:`, latestStatusHistory);

    const currentStatus = readableStatus(user);
    const statusData = {
      userId: user._id,
      name: user.name,
      phoneNumber: user.phoneNumber,
      status: currentStatus.status,
      customStatus: currentStatus.customStatus || '',
      lastSeen: user.lastSeen,
      isOnline: user.isOnline,
      location: user.location || null,
      statusHistory: latestStatusHistory || null
    };

    console.log(`📤 Sending status data:`, statusData);

    // Return response with full status data
    res.json({
      success: true,
      status: {
        userId: user._id,
        name: user.name,
        phoneNumber: user.phoneNumber,
        status: currentStatus.status,
        customStatus: currentStatus.customStatus,
        lastSeen: user.lastSeen,
        isOnline: user.isOnline,
        location: user.location,
        statusHistory: user.statusHistory,
        statusUntil: currentStatus.statusUntil
      }
    });
  } catch (error) {
    console.error('❌ Error getting user status:', error);
    res.status(500).json({
      success: false,
      message: 'Server error getting user status',
      error: error.message
    });
  }
};

/**
 * @desc    Force sync status from app to database
 * @route   POST /api/status/sync
 * @access  Private
 */
const forceSyncStatus = async (req, res) => {
  try {
    const { status, customStatus, statusUntil } = req.body;

    if (!status) {
      return res.status(400).json({
        success: false,
        message: 'Status is required'
      });
    }

    console.log(`Force syncing status: ${status}, custom: ${customStatus}, until: ${statusUntil}`);

    // Get the user
    const user = await User.findById(req.user._id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Update the status directly
    user.status = status;
    user.customStatus = customStatus || '';

    // Parse statusUntil if provided
    if (statusUntil) {
      user.statusUntil = new Date(statusUntil);
    } else {
      user.statusUntil = null;
    }

    // Save to database
    // Log the status data before saving to the database
    console.log(`[STATUS DB SAVE] Saving to database - User: ${user.userId}, Status: '${user.status}', CustomStatus: '${user.customStatus || ""}', StatusUntil: ${user.statusUntil ? user.statusUntil.toISOString() : "null"}`);

    const updatedUser = await user.save();

    // Log the status data after saving to the database
    console.log(`[STATUS DB SAVED] Successfully saved to database - User: ${updatedUser.userId}, Status: '${updatedUser.status}', CustomStatus: '${updatedUser.customStatus || ""}', StatusUntil: ${updatedUser.statusUntil ? updatedUser.statusUntil.toISOString() : "null"}`);

    // Clear any Redis cache for this user's status
    if (redisClient && redisClient.isReady) {
      try {
        await redisClient.del(`user:${user._id}:status`);
        await redisClient.del(`user:${user.userId}:status`);
        console.log('Cleared Redis cache for user status');
      } catch (redisError) {
        console.error('Redis cache clear error:', redisError);
      }
    }

    // Broadcast the status update
    const statusData = {
      status: updatedUser.status,
      customStatus: updatedUser.customStatus,
      statusUntil: updatedUser.statusUntil
    };

    // ✅ FIX Bug D: Pass validatedPrivacySettings to avoid slow per-user canUserSeeStatus path
    let syncPrivacySettings = { visibility: 'private', allowedGroups: [], allowedContacts: [] };
    try {
      const privacyDoc = await StatusPrivacy.getPrivacySettings(updatedUser._id);
      if (privacyDoc) {
        syncPrivacySettings = {
          visibility: privacyDoc.visibility || 'private',
          allowedGroups: privacyDoc.allowedGroups || [],
          allowedContacts: privacyDoc.allowedContacts || []
        };
      }
    } catch (privacyErr) {
      console.warn('⚠️ [FORCE SYNC] Could not load privacy settings, withholding update (fail-closed)');
    }
    socketManager.broadcastStatusUpdate(updatedUser, statusData, syncPrivacySettings);

    res.status(200).json({
      success: true,
      message: 'Status synced successfully',
      data: {
        userId: updatedUser.userId,
        status: updatedUser.status,
        customStatus: updatedUser.customStatus,
        statusUntil: updatedUser.statusUntil
      }
    });
  } catch (error) {
    console.error('Force sync status error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error during status sync',
      error: error.message
    });
  }
};



/**
 * @desc    Get status of a user by phone number
 * @route   GET /api/status/phone/:phoneNumber
 * @access  Private
 */
const getUserStatusByPhone = async (req, res) => {
  try {
    const { phoneNumber } = req.params;
    const viewerUserId = req.user._id;
    console.log(`Getting status for phone number: ${phoneNumber}, viewer: ${viewerUserId}`);

    // Simple security check - ensure the phone number is properly formatted
    if (!phoneNumber || phoneNumber.length < 5) {
      console.log('Invalid phone number format');
      return res.status(400).json({
        success: false,
        message: 'Invalid phone number format'
      });
    }

    console.log(`Looking for user with normalized phone number: ${phoneNumber}`);
    const user = await User.findOne({ phoneNumber });

    if (!user) {
      console.log(`No user found with phone number: ${phoneNumber}`);
      return res.status(404).json({
        success: false,
        message: 'User not found with this phone number'
      });
    }

    console.log(`Found user: ${user.name}, current status: ${user.status}, statusUntil: ${user.statusUntil}`);

    // Check privacy permissions - can the viewer see this user's status?
    const canSeeStatus = await StatusPrivacy.canUserSeeStatus(user._id, viewerUserId);
    console.log(`🔒 Privacy check - Can viewer see status: ${canSeeStatus}`);

    if (!canSeeStatus) {
      console.log(`🚫 Privacy denied - viewer ${viewerUserId} cannot see status of user ${user._id}`);
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to view this user\'s status',
        data: {
          status: 'private',
          customStatus: '',
          statusUntil: null
        }
      });
    }

    // Check if status timer has expired
    const currentTime = new Date();
    console.log(`Current time: ${currentTime.toISOString()}`);

    const currentStatus = readableStatus(user, currentTime);
    if (user.statusUntil && currentTime > new Date(user.statusUntil)) {
      console.log(`Status expired at ${user.statusUntil}, returning Available`);
    } else if (user.statusUntil) {
      console.log(`Status until: ${user.statusUntil}`);
    } else {
      console.log('Status until: No expiration');
    }

    // Prepare response data
    const responseData = {
      status: currentStatus.status,
      customStatus: currentStatus.customStatus,
      statusUntil: currentStatus.statusUntil
    };

    console.log('[STATUS BY PHONE] Returning status data:', JSON.stringify(responseData, null, 2));
    console.log(`[STATUS BY PHONE] Status value type: ${typeof user.status}, Raw value: '${user.status}'`);
    console.log(`[STATUS BY PHONE] Status comparison: user.status === 'available': ${user.status === 'available'}, user.status === 'At mail': ${user.status === 'At mail'}`);

    // Return response
    res.json({
      success: true,
      status: responseData  // Change 'data' to 'status' to match frontend expectations
    });
  } catch (error) {
    console.error('Get user status by phone error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while getting user status by phone',
      error: error.message
    });
  }
};

/**
 * @desc    Get nearby users with active status and location
 * @route   GET /api/status/nearby
 * @access  Private
 */
const getNearbyUsers = async (req, res) => {
  try {
    const { latitude, longitude, radius = 5 } = req.query; // radius in km, default 5km
    const currentUserId = req.user._id;

    // Validate coordinates
    if (!latitude || !longitude) {
      return res.status(400).json({
        success: false,
        message: 'Latitude and longitude are required'
      });
    }

    const lat = parseFloat(latitude);
    const lon = parseFloat(longitude);

    if (isNaN(lat) || isNaN(lon)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid coordinates'
      });
    }

    // Convert radius to meters for MongoDB
    const radiusInMeters = parseFloat(radius) * 1000;

    // Find users with active status and location within radius
    const nearbyUsers = await User.find({
      _id: { $ne: currentUserId }, // Exclude current user
      'statusLocation.coordinates.latitude': { $exists: true },
      'statusLocation.coordinates.longitude': { $exists: true },
      'statusLocation.shareWithContacts': true, // Only users who share location
      statusUntil: { $gt: new Date() } // Status not expired
    }).select('userId name profileImage status customStatus statusLocation statusUntil');

    // Only accepted friends may appear, and each must also pass the owner's
    // status-privacy check. Without this, anyone could grid-scan all users.
    const Friend = require('../models/Friend');
    const StatusPrivacy = require('../models/statusPrivacyModel');
    const friendships = await Friend.find({
      $or: [{ userId: req.user.userId }, { friendUserId: req.user.userId }],
      status: 'accepted',
      isDeleted: false,
    }).select('userId friendUserId').lean();
    const friendIds = new Set();
    for (const f of friendships) {
      friendIds.add(String(f.userId));
      friendIds.add(String(f.friendUserId));
    }

    const visibleUsers = [];
    for (const user of nearbyUsers) {
      if (!friendIds.has(String(user.userId))) continue;
      const canSee = await StatusPrivacy.canUserSeeStatus(user._id, req.user._id);
      if (canSee) visibleUsers.push(user);
    }

    // Filter by distance and calculate distance for each user
    const locationService = require('../services/locationService');
    const usersWithDistance = visibleUsers
      .map(user => {
        if (!user.statusLocation || !user.statusLocation.coordinates) {
          return null;
        }

        const distance = locationService.calculateDistance(
          lat,
          lon,
          user.statusLocation.coordinates.latitude,
          user.statusLocation.coordinates.longitude
        );

        if (distance <= parseFloat(radius)) {
          return {
            userId: user._id,
            name: user.name,
            profileImage: user.profileImage,
            status: user.status,
            customStatus: user.customStatus,
            location: {
              placeName: user.statusLocation.placeName,
              address: user.statusLocation.address,
              coordinates: user.statusLocation.coordinates
            },
            distance: distance,
            statusUntil: user.statusUntil
          };
        }
        return null;
      })
      .filter(user => user !== null)
      .sort((a, b) => a.distance - b.distance); // Sort by distance

    console.log(`[NEARBY USERS] Found ${usersWithDistance.length} users within ${radius}km`);

    res.json({
      success: true,
      count: usersWithDistance.length,
      radius: parseFloat(radius),
      users: usersWithDistance
    });
  } catch (error) {
    console.error('Get nearby users error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while getting nearby users',
      error: error.message
    });
  }
};

module.exports = {
  updateUserStatus,
  getUserStatus,
  getSpecificUserStatus,
  getUserStatusByPhone,
  forceSyncStatus,
  getNearbyUsers
};
