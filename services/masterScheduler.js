/**
 * Master Scheduler Service
 * Consolidates all background schedulers into optimized intervals
 * Reduces overhead from 8 separate cron jobs to 2 master schedulers
 */

const cron = require('node-cron');

class MasterScheduler {
  constructor() {
    this.oneMinuteJob = null;
    this.oneHourJob = null;
    this.fifteenMinuteJob = null;
    this.isRunning = false;
    this.isMinuteBusy = false;
  }

  /**
   * Start all schedulers
   */
  start() {
    if (this.isRunning) {
      console.log('⚠️ Master scheduler already running');
      return;
    }

    console.log('🚀 Starting Master Scheduler...');

    // ⚡ PERFORMANCE OPTIMIZATION: Consolidate 1-minute tasks
    this.oneMinuteJob = cron.schedule('*/1 * * * *', async () => {
      // A slow run (e.g. full user sweep) must not stack with the next tick
      if (this.isMinuteBusy) {
        console.log('⚠️ [MASTER SCHEDULER] 1-minute tasks still running, skipping this tick');
        return;
      }
      this.isMinuteBusy = true;
      const startTime = Date.now();

      try {
        // Run all 1-minute tasks in parallel
        await Promise.allSettled([
          this.runStatusExpiration().then(() => this.runPrimaryTimeScheduler()),
          this.runLocationSharingCleanup(),
          this.runRippleLifecycle(),
          this.runLiveSessionCleanup(),
          this.runMeetupExpiry(),
          this.runPartnerWebhookDeliveries(),
          this.runMayaRequestExpiry()
        ]);
        
        const duration = Date.now() - startTime;
        if (process.env.NODE_ENV !== 'production') {
          console.log(`⏱️ [MASTER SCHEDULER] 1-minute tasks completed in ${duration}ms`);
        }
      } catch (error) {
        console.error('❌ [MASTER SCHEDULER] Error in 1-minute tasks:', error);
      } finally {
        this.isMinuteBusy = false;
      }
    });

    // ⚡ PERFORMANCE OPTIMIZATION: Consolidate 1-hour tasks
    this.oneHourJob = cron.schedule('0 * * * *', async () => {
      const startTime = Date.now();
      
      try {
        // Run all 1-hour tasks in parallel
        await Promise.allSettled([
          this.runStoryCleanup(),
          this.runOTPCleanup(),
          this.runMessageCleanup()
        ]);
        
        const duration = Date.now() - startTime;
        if (process.env.NODE_ENV !== 'production') {
          console.log(`⏱️ [MASTER SCHEDULER] 1-hour tasks completed in ${duration}ms`);
        }
      } catch (error) {
        console.error('❌ [MASTER SCHEDULER] Error in 1-hour tasks:', error);
      }
    });

    // 📅 Calendar account sync disabled with the calendar API.
    // this.fifteenMinuteJob = cron.schedule('*/15 * * * *', async () => {
    //   try {
    //     const calendarSyncService = require('./calendar/calendarSyncService');
    //     const results = await calendarSyncService.syncAllAccounts();
    //     if (results.synced || results.failed) {
    //       console.log('📅 [CAL SYNC] Completed:', results);
    //     }
    //   } catch (error) {
    //     console.error('❌ [CAL SYNC] Error:', error.message);
    //   }
    // });

    this.isRunning = true;
    console.log('✅ Master Scheduler started');
    console.log('   📅 1-minute tasks: Primary Time, Location Cleanup, Status Expiration');
    console.log('   📅 15-minute tasks: (calendar sync disabled)');
    console.log('   📅 1-hour tasks: Story Cleanup, OTP Cleanup, Message Cleanup');

    // Run initial cleanup on startup (non-blocking)
    this.runInitialCleanup();
  }

  /**
   * Stop all schedulers
   */
  stop() {
    if (this.oneMinuteJob) {
      this.oneMinuteJob.stop();
      this.oneMinuteJob = null;
    }
    
    if (this.oneHourJob) {
      this.oneHourJob.stop();
      this.oneHourJob = null;
    }

    if (this.fifteenMinuteJob) {
      this.fifteenMinuteJob.stop();
      this.fifteenMinuteJob = null;
    }
    
    this.isRunning = false;
    console.log('✅ Master Scheduler stopped');
  }

  /**
   * Get scheduler status
   */
  getStatus() {
    return {
      isRunning: this.isRunning,
      oneMinuteJobActive: !!this.oneMinuteJob,
      oneHourJobActive: !!this.oneHourJob,
      fifteenMinuteJobActive: !!this.fifteenMinuteJob
    };
  }

  // ========================================
  // 1-MINUTE TASKS
  // ========================================

  async runPrimaryTimeScheduler() {
    try {
      const primaryTimeScheduler = require('./primaryTimeScheduler');
      await primaryTimeScheduler.checkAllUsers();
    } catch (error) {
      console.error('❌ [PRIMARY TIME] Error:', error.message);
    }
  }

  async runLocationSharingCleanup() {
    try {
      const locationSharingCleanupScheduler = require('./locationSharingCleanupScheduler');
      await locationSharingCleanupScheduler.cleanup();
    } catch (error) {
      console.error('❌ [LOCATION CLEANUP] Error:', error.message);
    }
  }

  async runStatusExpiration() {
    try {
      const statusExpirationService = require('./statusExpirationService');
      await statusExpirationService.checkExpiredStatuses();
    } catch (error) {
      console.error('❌ [STATUS EXPIRATION] Error:', error.message);
    }
  }

  /**
   * Open Network: scheduled -> active -> wrapping -> memory.
   * Same 1-minute cadence as the other lifecycle work; the service owns the
   * transition rules.
   */
  async runRippleLifecycle() {
    try {
      const rippleLifecycleService = require('./rippleLifecycleService');
      await rippleLifecycleService.runRippleLifecycle();
    } catch (error) {
      console.error('❌ [RIPPLE LIFECYCLE] Error:', error.message);
    }
  }

  /** Open Network Live: end broadcasts whose host is gone and refresh the viewer counts. */
  async runLiveSessionCleanup() {
    try {
      const { endDeadLiveSessions } = require('./liveSessionCleanupService');
      await endDeadLiveSessions();
    } catch (error) {
      console.error('❌ [LIVE CLEANUP] Error:', error.message);
    }
  }

  /**
   * Sync Space: deliver queued partner webhooks. No-op when the feature
   * flag is off; failures are retried by the worker's own backoff.
   */
  async runPartnerWebhookDeliveries() {
    if (process.env.SYNC_SPACE_ENABLED === 'false') return;
    try {
      const { runWebhookDeliveries } = require('./partnerWebhookWorker');
      await runWebhookDeliveries({ limit: 50 });
    } catch (error) {
      console.error('❌ [PARTNER WEBHOOKS] Error:', error.message);
    }
  }

  /**
   * Maya requests: open past expiresAt -> expired; pending/suggested
   * recipients -> expired; sender gets a silent notification.
   */
  async runMayaRequestExpiry() {
    try {
      const mayaRequestService = require('./mayaRequestService');
      await mayaRequestService.expireDue();
    } catch (error) {
      console.error('❌ [MAYA REQUESTS] Expiry error:', error.message);
    }
  }

  /**
   * Meetup: active -> ended once expiresAt passes; participants get a
   * meetup:ended socket event so clients stop live-tracking.
   */
  async runMeetupExpiry() {
    try {
      const meetupLifecycleService = require('./meetupLifecycleService');
      await meetupLifecycleService.expireDueMeetups();
    } catch (error) {
      console.error('❌ [MEETUP LIFECYCLE] Error:', error.message);
    }
  }

  // ========================================
  // 1-HOUR TASKS
  // ========================================

  async runStoryCleanup() {
    try {
      const storyService = require('./storyService');
      const result = await storyService.cleanupExpiredStories();
      if (process.env.NODE_ENV !== 'production') {
        console.log('✅ [STORY CLEANUP] Completed:', result);
      }
    } catch (error) {
      console.error('❌ [STORY CLEANUP] Error:', error.message);
    }
  }

  async runOTPCleanup() {
    try {
      const otpService = require('./otpService');
      await otpService.cleanExpiredOTPs();
      if (process.env.NODE_ENV !== 'production') {
        console.log('✅ [OTP CLEANUP] Completed');
      }
    } catch (error) {
      console.error('❌ [OTP CLEANUP] Error:', error.message);
    }
  }

  async runMessageCleanup() {
    try {
      const messageCleanupScheduler = require('./messageCleanupScheduler');
      // ✅ FIX: messageCleanupScheduler has no `cleanup()` method — the real
      // method that deletes expired timer-mode messages is
      // `cleanupExpiredMessages()`. Calling the wrong name threw
      // "cleanup is not a function" on every scheduled run.
      await messageCleanupScheduler.cleanupExpiredMessages();
      if (process.env.NODE_ENV !== 'production') {
        console.log('✅ [MESSAGE CLEANUP] Completed');
      }
    } catch (error) {
      console.error('❌ [MESSAGE CLEANUP] Error:', error.message);
    }
  }

  // ========================================
  // INITIAL CLEANUP (ON STARTUP)
  // ========================================

  async runInitialCleanup() {
    console.log('🧹 Running initial cleanup tasks...');
    
    try {
      // Run all cleanup tasks in parallel (non-blocking)
      await Promise.allSettled([
        this.runStoryCleanup(),
        this.runOTPCleanup(),
        this.runMessageCleanup(),
        this.runLocationSharingCleanup(),
        this.runStatusExpiration()
      ]);
      
      console.log('✅ Initial cleanup completed');
    } catch (error) {
      console.error('❌ Initial cleanup error:', error);
    }
  }
}

module.exports = new MasterScheduler();
