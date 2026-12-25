const { format } = require('util');

/** Keeps personal details and keys out of the server's logs, wherever a log line was written. */
const RULES = [
  [/\b(Bearer\s+)[\w.~+/-]+=*/gi, '$1***'],
  [/\beyJ[\w-]{8,}\.[\w-]+\.[\w-]+/g, '***'], // a session token on its own
  [/((?:password|passcode|otp|pin|secret|authorization|(?:access|refresh|auth|fcm)?_?token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, '$1***'],
  [/\b([\w])[\w.+-]*@([\w-]+\.)+[a-z]{2,}\b/gi, '$1***@***'],
  [/(?<![\w.])(?:\+?91[\s-]?)?[6-9]\d{5}(\d{4})(?![\w.])/g, '******$1'], // an Indian mobile number keeps its last four digits
];

const redact = (text) => RULES.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);

/** From now on everything written with console.* goes through `redact`. */
const installLogRedaction = () => {
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const write = console[level].bind(console);
    console[level] = (...args) => write(redact(format(...args)));
  }
};

module.exports = { redact, installLogRedaction };
