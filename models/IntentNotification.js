const mongoose = require('mongoose');

const intentNotificationSchema = new mongoose.Schema({
  fromUserId: {
    type: String,
    required: true,
    index: true
  },
  toUserId: {
    type: String,
    required: true,
    index: true
  },
  // call/text/emergency/wave/nudge are signals the receiver sees. 'free' is a private
  // watch ("tell me when their status ends"): only its sender ever sees it. 'joined' is written by the server when
  // somebody takes part in a status.
  intentType: {
    type: String,
    enum: ['call', 'text', 'emergency', 'wave', 'nudge', 'free', 'joined'],
    required: true
  },
  // A knock is a 'call' with a reason, and the other person's answer to it.
  reason: { type: String, enum: ['quick', 'catch_up', 'important', null], default: null },
  reply: { type: String, enum: ['come_in', 'ten_min', 'text_me', 'not_now', null], default: null },
  repliedAt: { type: Date, default: null },
  status: {
    type: String,
    enum: ['pending', 'acknowledged', 'expired'],
    default: 'pending',
    index: true
  },
  createdAt: {
    type: Date,
    default: Date.now,
    index: true
  },
  acknowledgedAt: {
    type: Date
  },
  expiresAt: {
    type: Date,
    index: true
  }
}, {
  timestamps: true
});

// Compound index for efficient queries
intentNotificationSchema.index({ toUserId: 1, status: 1, createdAt: -1 });
intentNotificationSchema.index({ fromUserId: 1, toUserId: 1, status: 1 });

// Auto-expire old notifications (24 hours)
intentNotificationSchema.pre('save', function(next) {
  if (this.isNew && !this.expiresAt) {
    this.expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
  }
  next();
});

// Method to check if notification is expired
intentNotificationSchema.methods.isExpired = function() {
  return this.expiresAt && new Date() > this.expiresAt;
};

// Static method to get active intent for a user pair. A watch has its own slot beside
// the one signal a sender can have, so watching never replaces (or is replaced by) a wave or call.
intentNotificationSchema.statics.getActiveIntent = async function(fromUserId, toUserId, watch = false) {
  return this.findOne({
    fromUserId,
    toUserId,
    status: 'pending',
    expiresAt: { $gt: new Date() },
    intentType: watch ? 'free' : { $ne: 'free' }
  }).sort({ createdAt: -1 });
};

// Static method to get all pending intents for a user
intentNotificationSchema.statics.getPendingIntents = async function(userId) {
  const User = mongoose.model('User');
  const intents = await this.find({
    toUserId: userId,
    status: 'pending',
    expiresAt: { $gt: new Date() },
    intentType: { $ne: 'free' } // watches are private to the person watching
  }).sort({ createdAt: -1 });
  
  // Manually populate user data using userId field
  const populatedIntents = await Promise.all(
    intents.map(async (intent) => {
      const fromUser = await User.findOne({ userId: intent.fromUserId }).select('name phoneNumber profileImage userId');
      return {
        ...intent.toObject(),
        fromUserId: fromUser
      };
    })
  );
  
  return populatedIntents;
};

// Static method to cleanup expired intents
intentNotificationSchema.statics.cleanupExpired = async function() {
  return this.updateMany(
    {
      status: 'pending',
      expiresAt: { $lte: new Date() }
    },
    {
      $set: { status: 'expired' }
    }
  );
};

module.exports = mongoose.model('IntentNotification', intentNotificationSchema);
