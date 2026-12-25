const User = require('../models/userModel');
const readableStatus = require('../utils/readableStatus');
const StatusPrivacy = require('../models/statusPrivacyModel');
const PublicStatusCache = require('../models/PublicStatusCache');
const socketManager = require('../socketManager');
const recordStatus = require('../services/statusHistoryLog');
const { leaveTogether } = require('../services/statusTogether');
const { createPhoneNumberQuery } = require('../utils/phoneNormalization');

/**
 * @desc    Update user status
 * @route   PUT /api/status
 * @access  Private
 */
const MAX_STATUS_LENGTH = 100;
const MAX_DURATION_MINUTES = 366 * 24 * 60; // a year: longer dates overflow into invalid deadlines
// Who asked the app for the change; kept in status history, which the phone's Autobot learns from.
const CLIENT_ORIGINS = ['user', 'maya', 'schedule'];
const DOORS = ['open', 'knock', 'closed'];

/** My own running status, as the app reads it. */
const ownStatus = (user) => ({ userId: user.userId, ...readableStatus(user), statusChangedAt: user.statusChangedAt });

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
      subStatus, subDuration, subDurationLabel, subEndTime, origin, statusDoor
    } = req.body;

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

    if (statusDoor != null && !DOORS.includes(statusDoor)) {
      return res.status(400).json({ success: false, message: 'Invalid status door' });
    }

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
    }

    // Extending a status, changing its door or adding an activity is still the same status, so "since" stays.
    const running = (label, next, end) => !!next && label === next && !!end && new Date(end) > statusChangeTime;
    const continues = running(user.mainStatus, mainStatus, user.mainEndTime) && !!user.mainStartTime;
    const subContinues = continues && running(user.subStatus, subStatus, user.subEndTime) && !!user.subStartTime;
    const minutesBetween = (from, to) => Math.max(1, Math.round((new Date(to) - new Date(from)) / 60000));
    user.statusDoor = status.trim().toLowerCase() === 'available' ? null : statusDoor || (continues ? user.statusDoor : null) || null;

    if (!continues) await leaveTogether(user);

    // NEW: Update hierarchical status if provided
    if (mainStatus) {
      user.mainStatus = mainStatus;
      user.mainDuration = mainDuration || 0;
      user.mainDurationLabel = mainDurationLabel || '';
      if (!continues) user.mainStartTime = statusChangeTime;

      // Honour an explicit end time even when no duration was sent; previously
      // the end time was silently dropped and the status became permanent.
      user.mainEndTime = mainDeadline ||
        (mainDuration > 0 ? new Date(statusChangeTime.getTime() + mainDuration * 60000) : null);
      if (continues && user.mainEndTime) user.mainDuration = minutesBetween(user.mainStartTime, user.mainEndTime);

      // Update sub-status if provided
      if (subStatus) {
        user.subStatus = subStatus;
        user.subDuration = subDuration || 0;
        user.subDurationLabel = subDurationLabel || '';
        if (!subContinues) user.subStartTime = statusChangeTime;

        user.subEndTime = subDeadline ||
          (subDuration > 0 ? new Date(statusChangeTime.getTime() + subDuration * 60000) : null);
        if (subContinues && user.subEndTime) user.subDuration = minutesBetween(user.subStartTime, user.subEndTime);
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

    // Only the name of a place is kept. Friends never see more, so the exact spot is not stored either.
    const placeName = typeof location?.placeName === 'string' ? location.placeName.trim().slice(0, MAX_STATUS_LENGTH) : '';
    user.statusLocation = { placeName, coordinates: {}, address: '', shareWithContacts: !!placeName, timestamp: statusChangeTime };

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

    const updatedUser = await user.save();

    if (continues || previousStatus !== status || previousCustomStatus !== user.customStatus) {
      await recordStatus({
        user, label: user.customStatus || user.status, start: statusChangeTime, end: expirationTime, source: origin || 'user', continues,
      });
    }

    socketManager.broadcastStatusUpdate(updatedUser);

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
      }
    } catch (cacheErr) {
      console.error('⚠️ [PUBLIC STATUS CACHE] Auto-sync failed (non-critical):', cacheErr.message);
    }

    res.json({ success: true, data: ownStatus(updatedUser) });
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

    res.json({ success: true, data: ownStatus(user) });
  } catch (error) {
    console.error('Get status error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while getting status',
      error: error.message
    });
  }
};

/** Someone else's status, as the caller may read it. */
const sendStatusOf = async (req, res, user) => {
  if (!user) return res.status(404).json({ success: false, message: 'User not found' });
  const access = (await StatusPrivacy.accessFor([user], [req.user]))(user, req.user);
  const data = { userId: user.userId, ...StatusPrivacy.statusForViewer(user, access) };
  if (!access.see) return res.status(403).json({ success: false, message: 'You can\'t see this person\'s status', data });
  return res.json({ success: true, data, status: data }); // `status` is where older apps look
};

const statusError = (res, error) => {
  console.error('❌ [STATUS] Could not read a status:', error.message);
  res.status(500).json({ success: false, message: 'Server error while getting status' });
};

/**
 * @desc    Get specific user status
 * @route   GET /api/status-management/:userId
 * @access  Private
 */
const getSpecificUserStatus = async (req, res) => {
  try {
    await sendStatusOf(req, res, await User.findOne({ userId: String(req.params.userId) }).lean());
  } catch (error) {
    statusError(res, error);
  }
};

/**
 * @desc    Get status of a user by phone number, however it is written
 * @route   GET /api/status-management/phone/:phoneNumber
 * @access  Private
 */
const getUserStatusByPhone = async (req, res) => {
  try {
    const phoneNumber = String(req.params.phoneNumber || '');
    if (phoneNumber.replace(/\D/g, '').length < 5) {
      return res.status(400).json({ success: false, message: 'Invalid phone number format' });
    }
    return await sendStatusOf(req, res, await User.findOne(createPhoneNumberQuery([phoneNumber])).lean());
  } catch (error) {
    return statusError(res, error);
  }
};

module.exports = {
  updateUserStatus,
  getUserStatus,
  getSpecificUserStatus,
  getUserStatusByPhone
};
