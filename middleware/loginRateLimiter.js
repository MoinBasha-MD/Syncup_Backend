const { normalizePhoneNumber } = require('../utils/phoneUtils');

// Per-account login lockout. Only failed logins (401) count; a successful login clears the count,
// so normal use, sign-ins right after registration and token refreshes never lock anyone out.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;

// identifier (normalised phone, or IP when no phone was sent) -> timestamps of recent failures
const failures = new Map();
let lastSweep = 0;

const sweep = (now) => {
  if (now - lastSweep < WINDOW_MS) return;
  lastSweep = now;
  for (const [key, times] of failures) {
    const recent = times.filter(time => now - time < WINDOW_MS);
    if (recent.length) failures.set(key, recent);
    else failures.delete(key);
  }
};

const loginRateLimiter = (req, res, next) => {
  const identifier = normalizePhoneNumber(req.body?.phoneNumber) || req.ip;
  const now = Date.now();
  sweep(now);

  const recent = (failures.get(identifier) || []).filter(time => now - time < WINDOW_MS);
  if (recent.length >= MAX_FAILED_ATTEMPTS) {
    const minutesLeft = Math.ceil((WINDOW_MS - (now - recent[0])) / 60000);
    return res.status(429).json({
      success: false,
      message: `Too many login attempts. Please try again in ${minutesLeft} minutes.`,
    });
  }

  res.on('finish', () => {
    if (res.statusCode === 401) {
      failures.set(identifier, [...recent, Date.now()]);
    } else if (res.statusCode < 300) {
      failures.delete(identifier);
    }
  });
  next();
};

module.exports = { loginRateLimiter, MAX_FAILED_ATTEMPTS, WINDOW_MS, failures };
