// The sending address. Every From header, List-Unsubscribe mailto, Settings
// "Sends from" value, Connect Gmail login_hint, and inbox self-skip reads
// this helper. Nothing else chooses the mailbox.
//
// Order:
// 1. gmail_oauth.email, when that value is one canonical address.
// 2. GMAIL_USER, when that value is one canonical address.
// 3. null. Callers refuse the send. There is no built-in address.
//
// The stored form is lowercase. Comparison is that same form, so a change
// of case is not a mailbox change. SENDER.email in config.js is the public
// contact line on one-pagers and prototypes. It is not this address.

const pool = require('../db/client');
const { canonicalizeRecipient } = require('./recipient');

function canonicalSenderAddress(raw) {
  const parsed = canonicalizeRecipient(raw);
  if (!parsed.ok) return null;
  return parsed.value.toLowerCase();
}

function sameSenderAddress(a, b) {
  const left = canonicalSenderAddress(a);
  const right = canonicalSenderAddress(b);
  return !!(left && right && left === right);
}

async function readOauthEmail() {
  const { rows } = await pool.query(
    `SELECT value->>'email' AS email FROM app_settings WHERE key = 'gmail_oauth'`
  );
  return rows[0] ? rows[0].email : null;
}

async function getSenderAddress() {
  const oauth = canonicalSenderAddress(await readOauthEmail());
  if (oauth) return oauth;
  return canonicalSenderAddress(process.env.GMAIL_USER);
}

module.exports = {
  canonicalSenderAddress,
  sameSenderAddress,
  getSenderAddress,
};
