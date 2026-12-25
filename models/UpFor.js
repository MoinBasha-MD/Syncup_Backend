const mongoose = require('mongoose');

/** What people quietly say they feel like doing. Add one here and in the app's `bothIn` words. */
const ACTIVITIES = ['chai', 'food', 'walk', 'sport', 'game', 'movie', 'study', 'drive', 'shopping', 'talk'];

/**
 * "Both in": a private pick, never shown to anyone by itself. When a friend picked the same thing,
 * both of them get a match and only then learn about it.
 */
const upForSchema = new mongoose.Schema({
  userId: { type: String, required: true, unique: true },
  picks: { type: [{ type: String, enum: ACTIVITIES }], default: [] },
  expiresAt: { type: Date, required: true },
  matches: [{
    _id: false,
    userId: { type: String, required: true },
    activity: { type: String, enum: ACTIVITIES, required: true },
    at: { type: Date, default: Date.now },
  }],
});

// MongoDB removes the pick, and its matches, a day after it ran out.
upForSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

module.exports = mongoose.model('UpFor', upForSchema);
module.exports.ACTIVITIES = ACTIVITIES;
