const StatusHistory = require('../models/statusHistoryModel');

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_ROW_MS = 60 * 1000;
const isNothing = (label) => /^(available|no status)?$/i.test(String(label || '').trim());

/**
 * One row for each status as it was really lived. Starting, replacing or ending a status closes the running row at that
 * moment; extending one (`continues`) moves its end. "Available" is not a status, so it gets no row of its own.
 * History must never stop a status from being saved, so failures are only logged.
 */
module.exports = async function recordStatus({ user, label, start = new Date(), end = null, source = 'user', continues = false }) {
  try {
    const until = end || new Date(start.getTime() + DAY_MS);
    const running = await StatusHistory.find({ user: user._id, endTime: { $gt: start } }).sort({ startTime: -1 }).limit(20);
    const [latest] = running;
    for (const row of running) {
      const endTime = continues && row === latest ? until : start;
      const lived = endTime - row.startTime;
      if (lived < MIN_ROW_MS) {
        await row.deleteOne(); // set by accident and changed right away
        continue;
      }
      row.endTime = endTime;
      row.duration = Math.round(lived / 60000);
      await row.save();
    }
    if (isNothing(label) || (continues && latest)) return;
    await StatusHistory.create({
      user: user._id, userId: user.userId, status: label, customStatus: label,
      startTime: start, endTime: until, duration: Math.round((until - start) / 60000), source,
    });
  } catch (error) {
    console.error('⚠️ [STATUS] History was not saved:', error.message);
  }
};
