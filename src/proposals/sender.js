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

async function readOauthRow() {
  const { rows } = await pool.query(
    `SELECT value FROM app_settings WHERE key = 'gmail_oauth'`
  );
  return rows[0] ? rows[0].value : null;
}

// The address outreach used before this column existed: GMAIL_USER when that
// is one address, otherwise the contact address in SENDER.email.
function preF012Sender() {
  const env = canonicalSenderAddress(process.env.GMAIL_USER);
  if (env) return env;
  return canonicalSenderAddress(require('./config').SENDER.email);
}

async function getSenderAddress() {
  const saved = await readOauthRow();
  // A connected row with a blank or invalid email is not the env fallback.
  // The token belongs to that account, so a different From is refused.
  if (saved && (saved.refresh_token || saved.email)) {
    return canonicalSenderAddress(saved.email);
  }
  return canonicalSenderAddress(process.env.GMAIL_USER);
}

// ?, &, and % would break out of the mailto or start a query. Encode only
// those. @ stays so the address is still one addr-spec.
function listUnsubscribe(address) {
  const safe = String(address).replace(/[%?&]/g, (ch) =>
    '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
  return `<mailto:${safe}?subject=unsubscribe>`;
}

module.exports = {
  canonicalSenderAddress,
  sameSenderAddress,
  getSenderAddress,
  preF012Sender,
  listUnsubscribe,
};
