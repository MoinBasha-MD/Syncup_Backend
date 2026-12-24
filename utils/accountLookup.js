const User = require('../models/userModel');
const { normalizePhoneNumber } = require('./phoneUtils');

// Login and password reset both resolve the account through this lookup, so a reset always
// changes the password of the account that login opens. Stored numbers may still carry a
// country code (the schema accepts '+<digits>'), so those forms are matched too.
const findAccountByLoginPhone = async (phone, { select } = {}) => {
  const normalized = normalizePhoneNumber(phone);
  if (!normalized) return null;

  let query = User.find({ phoneNumber: { $in: [normalized, `+91${normalized}`, `91${normalized}`] } }).limit(2);
  if (select) query = query.select(select);
  const matches = await query;

  // Prefer the canonical form if two rows happen to carry the same number.
  return matches.find(user => user.phoneNumber === normalized) || matches[0] || null;
};

module.exports = { findAccountByLoginPhone };
