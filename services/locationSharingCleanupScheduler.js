const LocationSettings = require('../models/LocationSettings');
const User = require('../models/userModel');
const { forgetPlace, forgetOldPlaces, removeShareMessages } = require('./forgetPlace');

let cleanupInterval = null;

/**
 * Cleanup expired location sharing sessions and notify friends
 */
const cleanupExpiredSessions = async () => {
  try {
    console.log('🧹 [LOCATION SHARING CLEANUP] Starting cleanup of expired sessions...');
    
    const now = new Date();
    if (now.getMinutes() === 0) await forgetOldPlaces();
    
    // Find all users with expired sessions
    const usersWithExpiredSessions = await LocationSettings.find({
      'activeSessions.expiresAt': { $lt: now },
      'activeSessions.isActive': true
    });
    
    if (usersWithExpiredSessions.length === 0) {
      console.log('✅ [LOCATION SHARING CLEANUP] No expired sessions found');
      return;
    }
    
    console.log(`🔍 [LOCATION SHARING CLEANUP] Found ${usersWithExpiredSessions.length} users with expired sessions`);
    
    // Both are plain text fields with database ids: populate() would find nobody.
    const ids = usersWithExpiredSessions.flatMap((one) => [one.userId, ...one.activeSessions.map((session) => session.friendId)]);
    const people = new Map((await User.find({ _id: { $in: ids } }).select('userId name')).map((user) => [String(user._id), user]));
    
    let totalExpiredSessions = 0;
    let notificationsSent = 0;
    
    for (const settings of usersWithExpiredSessions) {
      const expiredSessions = settings.activeSessions.filter(
        s => s.isActive && new Date(s.expiresAt) < now
      );
      
      if (expiredSessions.length === 0) continue;
      
      totalExpiredSessions += expiredSessions.length;
      
      // Notify each friend that the session expired
      for (const session of expiredSessions) {
        session.isActive = false;
        const friend = people.get(session.friendId);
        const sharer = people.get(settings.userId);
        if (!friend || !sharer) continue; // an account that is gone
        await removeShareMessages(sharer.userId, friend.userId);
        const news = { userId: sharer.userId, userName: sharer.name, reason: 'expired' };
        if (require('../socketManager').broadcastToUser(friend.userId, 'location_sharing_stopped', news)) notificationsSent++;
      }
      
      // Save updated settings
      await settings.save();
      if (people.has(settings.userId)) await forgetPlace([people.get(settings.userId).userId]);
    }
    
    console.log(`✅ [LOCATION SHARING CLEANUP] Cleaned up ${totalExpiredSessions} expired sessions`);
    console.log(`📡 [LOCATION SHARING CLEANUP] Sent ${notificationsSent} notifications`);
    
  } catch (error) {
    console.error('❌ [LOCATION SHARING CLEANUP] Error during cleanup:', error);
  }
};

/**
 * Start the cleanup scheduler
 * Runs every 1 minute to check for expired sessions
 */
const start = () => {
  if (cleanupInterval) {
    console.log('⚠️ [LOCATION SHARING CLEANUP] Scheduler already running');
    return;
  }
  
  // Run immediately on start
  cleanupExpiredSessions();
  
  // Run every 1 minute (60 seconds)
  cleanupInterval = setInterval(cleanupExpiredSessions, 60 * 1000);
  
  console.log('✅ [LOCATION SHARING CLEANUP] Scheduler started (runs every 1 minute)');
};

/**
 * Stop the cleanup scheduler
 */
const stop = () => {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    console.log('✅ [LOCATION SHARING CLEANUP] Scheduler stopped');
  }
};

module.exports = {
  start,
  stop,
  cleanupExpiredSessions,
  cleanup: cleanupExpiredSessions // Alias for masterScheduler compatibility
};
