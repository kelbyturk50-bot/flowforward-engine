// Sending and follow-up. Email goes out through the connected Gmail account,
// so every message lands in that account's Sent folder and replies land in
// its inbox. The From address is getSenderAddress() (the OAuth mailbox, else
// GMAIL_USER). With neither, nothing is sent.
//
// Flow: Kelby approves a draft in the CRM → first email goes out now →
// follow-up 1 and 2 go out as replies in the same thread on day 3 and day 10
// (weekdays, 8am–5pm Denver) unless the lead replies, books on Calendly,
// bounces, opts out, or Kelby moves them forward/stops the sequence.

const crypto = require('crypto');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const pool = require('../db/client');
const { withClient } = require('../db/with-client');
const cfg  = require('./config');
const { appendCompanyPestExclusion, isPestCompanyName, PEST_NAME_REASON } = require('../scoring/industry');
const { ARCHIVED_LEAD_REASON, isArchivedLead } = require('../db/pest-archive');

const { canonicalizeRecipient, missingRecipient, normalizeRecipient } = require('./recipient');
const { blocksNewSendSql, siblingBlockMessage, blockingSibling } = require('./sequence-block');
const { lockLeadForUpdate, isDeadlock, DEADLOCK_ATTEMPTS, _setLockGate } = require('./lead-lock');
const { effective: effectiveFlag } = require('../flags/resolve');
const { SENDER } = cfg;
const ACTIVE_STAGES_TO_STOP = ['responded', 'qualified', 'proposal', 'won', 'lost', 'disqualified'];
const GENERIC_DOMAINS = ['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com', 'aol.com', 'live.com', 'msn.com', 'comcast.net', 'me.com', 'protonmail.com'];

const gmail = require('./gmail');
const { getSenderAddress, sameSenderAddress, listUnsubscribe } = require('./sender');

// How mail goes out: the Gmail API (HTTPS) when Gmail is connected in Settings;
// otherwise SMTP with an app password (only works on Railway Pro, which allows SMTP).
let transport = null;
let testTransport = null;
async function mailMode() {
  if (testTransport) return 'test';
  if ((await gmail.status()).connected) return 'gmail_api';
  if (cfg.mailConfigured()) return 'smtp';
  return null;
}
async function mailer() {
  const mode = await mailMode();
  if (mode === 'test') return testTransport;
  if (mode === 'gmail_api') return gmail;
  if (mode === 'smtp') {
    if (!transport) {
      transport = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
        connectionTimeout: 20000,
      });
    }
    return transport;
  }
  throw Object.assign(new Error('Email is not set up. Go to Settings and click Connect Gmail.'), { status: 503 });
}

// Status, token refresh, and the raw MIME are resolved here. The caller
// rechecks the lead after this returns, then calls send() with no await between
// that recheck and the POST.
function smtpTransport() {
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
    connectionTimeout: 20000,
  });
}

async function compileOutgoing(mail) {
  if (!mail) return;
  await new MailComposer({ ...mail, threadId: undefined }).compile().build();
}

async function prepareOutgoing(mail) {
  const status = await gmail.status();
  const mode = await mailMode();
  let delivery = null;
  if (mode === 'gmail_api' && status && status.connected && typeof gmail.prepareDelivery === 'function') {
    delivery = await gmail.prepareDelivery(mail);
  } else {
    if (status && status.connected && typeof gmail.accessToken === 'function') {
      await gmail.accessToken({ force: true });
    }
    await compileOutgoing(mail);
  }
  let transportClient = null;
  if (mode === 'test') transportClient = testTransport;
  else if (mode === 'smtp') {
    if (!transport) transport = smtpTransport();
    transportClient = transport;
  }
  return {
    mode,
    send() {
      if (mode === 'gmail_api' && delivery) return delivery.send();
      if (!transportClient || typeof transportClient.sendMail !== 'function') {
        throw Object.assign(new Error('Email is not set up. Go to Settings and click Connect Gmail.'), { status: 503 });
      }
      return transportClient.sendMail(mail);
    },
  };
}

// Tests swap in a fake transport. Refuses to run outside the test process.
function _setTransport(t) {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('_setTransport is only available when NODE_ENV=test');
  }
  testTransport = t;
}

const onepagerUrl = (p) => `${cfg.PUBLIC_BASE_URL}/p/${p.slug}`;

function fillPlaceholders(text, p) {
  return String(text || '')
    .replace(/\{\{\s*ONEPAGER_URL\s*\}\}/g, onepagerUrl(p))
    .replace(/\{\{\s*CALENDLY_URL\s*\}\}/g, SENDER.calendly);
}

// CAN-SPAM: sender identity, physical address and a working way to opt out.
function footer() {
  return `\n\n--\n${SENDER.company} · ${SENDER.address}\nNot interested? Reply "no thanks" and I won't reach out again.`;
}

// Prototype link. Callers set p.prototype_url to a live link (or leave it
// unset). A {{PROTOTYPE_URL}} placeholder written in the copy is used as-is;
// otherwise the first email gets a short line after the one-pager link and
// follow-up 1 gets one before the sign-off. Follow-up 2 is left alone.
// With no live link, lines holding the placeholder are dropped.
const PROTO_RE = /\{\{\s*PROTOTYPE_URL\s*\}\}/;
const shopName = (p) => String(p.company || '').replace(/^test:\s*/i, '').trim() || 'your shop';

function protoLine(which, p) {
  return which === 'first'
    ? `I also built a quick clickable prototype of what this could look like for ${shopName(p)}, on sample data:\n${p.prototype_url}`
    : `If it's easier to see than read about, here's the clickable prototype I put together for ${shopName(p)}:\n${p.prototype_url}`;
}

// Insert a paragraph before the sign-off (the last paragraph), or at the end.
function beforeSignoff(text, para) {
  const trimmed = text.replace(/\s+$/, '');
  const parts = trimmed.split(/\n{2,}/);
  if (parts.length < 2) {
    // One block: a short last line with no sentence punctuation is the sign-off.
    const lines = trimmed.split('\n');
    const last = lines[lines.length - 1] || '';
    if (lines.length > 1 && last.length <= 30 && !/[.?!:]$/.test(last)) {
      return `${lines.slice(0, -1).join('\n')}\n\n${para}\n\n${last}`;
    }
    return `${trimmed}\n\n${para}`;
  }
  parts.splice(parts.length - 1, 0, para);
  return parts.join('\n\n');
}

function withPrototype(text, p, which) {
  const raw = String(text || '');
  if (PROTO_RE.test(raw)) {
    if (p.prototype_url) return raw.replace(new RegExp(PROTO_RE.source, 'g'), p.prototype_url);
    return raw.split('\n').filter(line => !PROTO_RE.test(line)).join('\n').replace(/\n{3,}/g, '\n\n');
  }
  if (!p.prototype_url || !raw.trim() || which === 'followup2') return raw;
  const line = protoLine(which, p);
  if (which === 'first') {
    const lines = raw.split('\n');
    const at = lines.findIndex(l => /\{\{\s*ONEPAGER_URL\s*\}\}/.test(l));
    if (at >= 0) {
      lines.splice(at + 1, 0, '', line);
      return lines.join('\n');
    }
  }
  return beforeSignoff(raw, line);
}

// Booking link (Kelby, Oct 20): the first email always ends with a direct
// calendar link before the sign-off, unless the copy already has one.
const BOOK_RE = /\{\{\s*CALENDLY_URL\s*\}\}/;
const BOOK_LINE = "My calendar is here if that's easier: {{CALENDLY_URL}}";
function withBooking(text, which) {
  const raw = String(text || '');
  if (which !== 'first' || !raw.trim() || !SENDER.calendly) return raw;
  if (BOOK_RE.test(raw) || raw.includes(SENDER.calendly)) return raw;
  return beforeSignoff(raw, BOOK_LINE);
}

function composed(p, which) {
  const text = which === 'first' ? p.body : which === 'followup1' ? p.followup1 : p.followup2;
  return fillPlaceholders(withBooking(withPrototype(text, p, which), which), p);
}

// The lines the system adds to the copy Kelby wrote, for the CRM preview.
function addedLines(p, which) {
  const text = which === 'first' ? p.body : which === 'followup1' ? p.followup1 : p.followup2;
  if (!String(text || '').trim()) return [];
  const out = [];
  if (p.prototype_url && !PROTO_RE.test(text) && which !== 'followup2') {
    out.push({ where: which === 'first' ? 'after the one-pager link' : 'before your sign-off', text: protoLine(which, p) });
  }
  if (withBooking(text, which) !== String(text)) {
    out.push({ where: 'before your sign-off', text: fillPlaceholders(BOOK_LINE, p) });
  }
  return out;
}

function renderMessage(p, which) {
  return composed(p, which) + footer();
}

// HTML for the same composed text. Inbox replies call email-html directly
// and still send that part. Intros and follow-ups do not attach it.
function renderMessageHtml(p, which) {
  return require('./email-html').renderHtml(composed(p, which), p);
}

// Intros and follow-ups are one text/plain part. Nodemailer 10
// quoted-printable-encodes this body: the footer middle dot (U+00B7) is not
// 7bit, and a line longer than 76 characters is wrapped with a soft break
// (`=\r\n`) that splits a prototype or one-pager URL. textEncoding 'base64'
// (the composer reads the first character, B) selects base64 instead. The
// decoded part is the same bytes as renderMessage. Inbox replies do not use
// this and still send an HTML part.
const OUTREACH_TEXT_ENCODING = 'base64';

// Sets p.prototype_url to the lead's live prototype link, if any. A lookup
// failure never blocks an email; it just goes without the link.
async function attachPrototypeUrl(p) {
  try {
    const link = await require('../prototypes/store').liveLink(p.prospect_id);
    p.prototype_url = link ? link.url : null;
  } catch (err) {
    console.error('[prototype] email link lookup failed:', err && err.code);
    p.prototype_url = null;
  }
  return p;
}

// "Now" in the sending timezone → { hour, weekday (0=Sun), date 'YYYY-MM-DD' }
function localNow(d = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: cfg.SEND_TZ, hour: 'numeric', hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d).map(x => [x.type, x.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  return { hour: Number(parts.hour), weekday: wd, date: `${parts.year}-${parts.month}-${parts.day}` };
}
function inSendWindow(d = new Date()) {
  const { hour, weekday } = localNow(d);
  const [start, end] = cfg.SEND_HOURS;
  return cfg.SEND_DAYS.includes(weekday) && hour >= start && hour < end;
}

async function sentToday() {
  const { date } = localNow();
  const { rows } = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM proposals WHERE (sent_at AT TIME ZONE $2)::date = $1::date) +
       (SELECT COUNT(*) FROM proposals WHERE (followup1_sent_at AT TIME ZONE $2)::date = $1::date) +
       (SELECT COUNT(*) FROM proposals WHERE (followup2_sent_at AT TIME ZONE $2)::date = $1::date) AS n`,
    [date, cfg.SEND_TZ]);
  return Number(rows[0].n);
}

function haltView(row) {
  if (!row || row.event !== HALT_EVENT) return null;
  return {
    event: HALT_EVENT,
    error_class: row.error_class,
    provider: row.provider,
    cause: row.cause || null,
    first_seen: row.first_seen,
    halted_ticks: Number(row.halted_ticks) || 0,
  };
}

async function loadHalt() {
  const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [HALT_KEY]);
  return rows[0] ? rows[0].value : null;
}

// A hold that lasts this many sender ticks is logged once and shown in the
// CRM setup list. It does not release follow-ups.
const HOLD_ALERT_AFTER_TICKS = 3;
// A scan still inside this window is "running". Past it, the scan is hung.
// Either way follow-ups stay held. The flag is in memory, so a restart clears it.
const SCAN_TIMEOUT_MS = 2 * 60 * 1000;
let consecutiveHolds = 0;
let holdAlerted = false;
let checking = false;
let scanStartedAt = 0;

function noteFollowupHold() {
  consecutiveHolds += 1;
  if (consecutiveHolds >= HOLD_ALERT_AFTER_TICKS && !holdAlerted) {
    holdAlerted = true;
    console.error(`[sender] alert: follow-ups held for ${consecutiveHolds} consecutive checks; inbox is not caught up`);
  }
}

function clearFollowupHold() {
  consecutiveHolds = 0;
  holdAlerted = false;
}

async function sendReadiness() {
  const problems = [];
  const mode = await mailMode();
  if (!mode) {
    problems.push(gmail.clientConfigured()
      ? 'Connect Gmail: go to Settings and click Connect Gmail.'
      : 'Set up Gmail sending: add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Railway, then click Connect Gmail in Settings.');
  }
  if (!SENDER.address) problems.push('Add SENDER_ADDRESS (a mailing address for the email footer; the law requires one).');
  if (!(await getSenderAddress())) problems.push('No sending address. Connect Gmail in Settings.');
  problems.halt = haltView(await loadHalt());
  if (consecutiveHolds >= HOLD_ALERT_AFTER_TICKS) {
    problems.push(INBOX_HOLD_TEXT);
  }
  return problems;
}

const MANUAL_REVIEW = 'Needs manual review: the send outcome is uncertain';
// A follow-up whose intro was sent from another mailbox, or from a mailbox
// we never recorded. The sweep does not mail it and does not pass the old
// threadId. sendAsNewEmail (POST /api/proposals/:id/send-as-new) is the only
// sender, and only when a person asks. The cron, the inbox check, and this
// sweep do not call it.
const STALE_MAILBOX_REASON = 'Needs manual review: this follow-up was started from another mailbox';
const SEND_AS_NEW_INELIGIBLE = 'Only a follow-up held because the mailbox changed can be sent as a new email.';
const SEND_AS_NEW_WINDOW = 'Outside the send window. Try again on a weekday during sending hours.';
const SEND_AS_NEW_EMPTY = 'This held follow-up has no message to send.';
const SEND_AS_NEW_NO_SUBJECT = 'This held follow-up has no subject.';
// The sentence sendReadiness already shows once the inbox hold has lasted.
const INBOX_HOLD_TEXT = 'Follow-ups are on hold: the inbox check is not caught up.';
// Same sentences the CRM shows for followups.halted. Keyed by halt.cause.
const HALT_REASON = {
  oauth_expired: 'Follow-ups are paused: Gmail access expired. Reconnect Gmail in Settings.',
  token_missing: 'Follow-ups are paused: Gmail isn\'t connected. Connect Gmail in Settings.',
  insufficient_permissions: 'Follow-ups are paused: Gmail is missing send permission. Reconnect Gmail in Settings and allow sending.',
  smtp_auth: 'Follow-ups are paused: the mail server rejected the Gmail login. Update the Gmail address and app password in Railway (GMAIL_USER and GMAIL_APP_PASSWORD).',
  sender: 'Follow-ups are paused: the mail server rejected the sender address. Fix the sending address in Railway (GMAIL_USER, and SENDER_NAME for the display name). It has to match the Gmail account you send from.',
  other: 'Follow-ups are paused: mail needs attention before anything else goes out. Open Settings.',
};
const RESEND_CONFIRM = 'Confirm before sending again';
// F-009. Seeded off. Env can force it off and cannot force it on.
const REPLY_WARNING_FLAG = 'FF_APPROVE_REPLY_WARNING';
const TRANSIENT_MAX_AGE = 'transient_max_age';
const MANUAL_REVIEW_STATUS = 'manual_review';
const STALE_SENDING = '15 minutes';
const ATTEMPT_CAP = 3;
const FOLLOWUP_SWEEP_LOCK = 89089017;
const FOLLOWUP_BACKOFF_CAP_MS = 60 * 60 * 1000;
const FOLLOWUP_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const BACKOFF_CAP_MS = FOLLOWUP_BACKOFF_CAP_MS;
const SENDER_ALERT_KEY = 'sender_alert';
const HALT_KEY = 'followups.halted';
const HALT_EVENT = 'followups.halted';
const OUTAGE_LABELS = new Set(['quota', 'server', 'network', 'smtp']);

let beforeFollowupClaim = null;
let beforeTransport = null;
let beforePrepare = null;
let failNextRelease = false;
let failNextPostSend = false;

function testOnly(name) {
  if (process.env.NODE_ENV !== 'test') throw new Error(`${name} is only available when NODE_ENV=test`);
}

function _beforeFollowupClaim(fn) {
  testOnly('_beforeFollowupClaim');
  beforeFollowupClaim = fn;
}

function _beforeTransport(fn) {
  testOnly('_beforeTransport');
  beforeTransport = fn;
}

function _beforePrepare(fn) {
  testOnly('_beforePrepare');
  beforePrepare = fn;
}

function _failNextRelease() {
  testOnly('_failNextRelease');
  failNextRelease = true;
}

function _failNextPostSend() {
  testOnly('_failNextPostSend');
  failNextPostSend = true;
}

let randomSource = null;
let alertHook = null;

function _setRandom(fn) {
  testOnly('_setRandom');
  randomSource = typeof fn === 'function' ? fn : null;
}

function _setAlertHook(fn) {
  testOnly('_setAlertHook');
  alertHook = typeof fn === 'function' ? fn : null;
}

let credentialOverride = null;
let sendTxnGate = null;
function _setSendTxnGate(fn) {
  testOnly('_setSendTxnGate');
  sendTxnGate = typeof fn === 'function' ? fn : null;
}
async function afterLeadLock(prospectId) {
  if (sendTxnGate) await sendTxnGate({ prospectId });
}
function _setCredentialCheck(fn) {
  testOnly('_setCredentialCheck');
  credentialOverride = typeof fn === 'function' ? fn : null;
}

function _resetSendTestHooks() {
  testOnly('_resetSendTestHooks');
  beforeFollowupClaim = null;
  beforeTransport = null;
  beforePrepare = null;
  failNextRelease = false;
  failNextPostSend = false;
  randomSource = null;
  alertHook = null;
  credentialOverride = null;
  sendTxnGate = null;
}

function unitRandom(rand) {
  const raw = rand == null ? (randomSource ? randomSource() : Math.random()) : rand;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

// Minutes: clamp(min(60, 15 * 2^(n-1)) * U(0.8, 1.2), 15, 60).
// n is the transient attempt in the current streak. U comes from _setRandom.
function backoffDelayMinutes(attempt, rand) {
  const n = Math.max(1, Number(attempt) || 1);
  const u = 0.8 + unitRandom(rand) * 0.4;
  const slot = Math.min(60, 15 * (2 ** (n - 1)));
  const raw = Math.round((slot * u) * 1e6) / 1e6;
  return Math.min(60, Math.max(15, raw));
}

function backoffDelayMs(attempt, rand) {
  return backoffDelayMinutes(attempt, rand) * 60 * 1000;
}

function envelopeTo(name, address) {
  const to = { address };
  const label = name == null ? '' : String(name).trim();
  if (label) to.name = label;
  return to;
}

function storedRecipient(email) {
  const text = email == null ? '' : String(email);
  const canonical = canonicalizeRecipient(email);
  if (!canonical.ok || canonical.value !== text) return null;
  return canonical.value;
}

const NETWORK_CODES = new Set([
  'EAI_AGAIN', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH',
  'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'ESOCKETTIMEDOUT', 'ETIMEDOUT',
]);
const QUOTA_REASONS = ['quotaexceeded', 'ratelimitexceeded', 'userratelimitexceeded', 'dailylimitexceeded'];

function httpStatus(err) {
  if (!err || typeof err !== 'object') return null;
  const nested = err.response && err.response.data && err.response.data.error;
  const candidates = [
    err.status, err.statusCode,
    err.response && err.response.status,
    nested && typeof nested === 'object' ? nested.code : null,
  ];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return value;
    if (typeof value === 'string' && /^\d{3}$/.test(value)) return Number(value);
  }
  // googleapis puts the HTTP status on err.code. Nodemailer's SMTP status is
  // responseCode, and a string code is a network or envelope error.
  if (err.responseCode == null && typeof err.code === 'number' && Number.isInteger(err.code) && err.code >= 100 && err.code <= 599) {
    return err.code;
  }
  return null;
}

function reasonTokens(err) {
  const out = new Set();
  const add = (value) => {
    if (value == null) return;
    const text = String(value).trim();
    if (!text) return;
    out.add(text.toLowerCase());
  };
  if (!err || typeof err !== 'object') return out;
  add(err.reason);
  add(err.gmailStatus);
  const nested = err.response && err.response.data && err.response.data.error;
  if (typeof nested === 'string') add(nested);
  if (nested && typeof nested === 'object') {
    add(nested.status);
    add(nested.reason);
    if (Array.isArray(nested.errors)) {
      for (const item of nested.errors) {
        if (!item) continue;
        add(item.reason);
        add(item.status);
      }
    }
  }
  if (Array.isArray(err.errors)) {
    for (const item of err.errors) {
      if (!item) continue;
      add(item.reason);
    }
  }
  return out;
}

function hasReason(err, names) {
  const tokens = reasonTokens(err);
  return names.some((name) => tokens.has(String(name).toLowerCase()));
}

function errorBlob(err) {
  if (!err || typeof err !== 'object') return String(err || '');
  const bits = [];
  if (err.message) bits.push(String(err.message));
  if (err.gmailStatus) bits.push(String(err.gmailStatus));
  if (err.reason) bits.push(String(err.reason));
  const nested = err.response && err.response.data && err.response.data.error;
  if (nested) {
    if (nested.message) bits.push(String(nested.message));
    if (nested.status) bits.push(String(nested.status));
    if (Array.isArray(nested.errors)) {
      for (const item of nested.errors) {
        if (!item) continue;
        if (item.message) bits.push(String(item.message));
        if (item.reason) bits.push(String(item.reason));
      }
    }
  }
  if (Array.isArray(err.errors)) {
    for (const item of err.errors) {
      if (!item) continue;
      if (item.message) bits.push(String(item.message));
      if (item.reason) bits.push(String(item.reason));
    }
  }
  return bits.join(' ');
}

function isNetworkFollowupError(err) {
  const code = err && err.code;
  if (typeof code === 'string' && NETWORK_CODES.has(code)) return true;
  // Nodemailer reports a socket drop after DATA as ECONNECTION with command CONN.
  if (code === 'ECONNECTION') return true;
  if ((atCommand(err, 'DATA') || atCommand(err, 'CONN')) && /connection closed|server closed the connection|unexpectedly closed/i.test(errorBlob(err))) return true;
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|socket hang up|network error|getaddrinfo|timeout of \d+ms exceeded/i.test(errorBlob(err));
}

function isQuotaReason(err) {
  return hasReason(err, QUOTA_REASONS) || hasReason(err, ['resource_exhausted']);
}

function smtpCode(err) {
  const code = err && err.responseCode;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599) return code;
  return null;
}

function smtpCommand(value) {
  return String(value || '').trim().toUpperCase();
}

function atCommand(err, command) {
  if (!err || typeof err !== 'object') return false;
  if (smtpCommand(err.command) === command) return true;
  return Array.isArray(err.rejectedErrors) && err.rejectedErrors.some((item) => item && smtpCommand(item.command) === command);
}

function replyTexts(err) {
  const out = [];
  if (!err || typeof err !== 'object') return out;
  if (typeof err.response === 'string') out.push(err.response);
  if (typeof err.message === 'string') out.push(err.message);
  if (Array.isArray(err.rejectedErrors)) {
    for (const item of err.rejectedErrors) {
      if (!item) continue;
      if (typeof item.response === 'string') out.push(item.response);
      if (typeof item.message === 'string') out.push(item.message);
    }
  }
  return out;
}

function serverReply(text) {
  return String(text || '').replace(/^(?:(?:Can't send mail - )?all recipients were rejected|Data command failed|Message failed for recipient [^\n:]*|Message failed|Invalid login):\s*/i, '');
}

function anchoredEnhanced(text, responseCode) {
  // Only the start of the server's own reply line. A code quoted later,
  // including after nodemailer's prefix, is not this reply's status.
  const first = serverReply(text).split(/\r?\n/)[0];
  const start = first.match(/^\s*(\d{3})(?:[ \t]+|-)(5\.\d{1,3}\.\d{1,3})\b/);
  if (!start) return [];
  const code = Number(start[1]);
  if (responseCode != null && code !== responseCode) return [];
  return [{ code, enhanced: start[2] }];
}

function firstAnchoredEnhanced(err) {
  const code = smtpCode(err);
  for (const text of replyTexts(err)) {
    const pairs = anchoredEnhanced(text, code);
    if (pairs.length) return pairs[0];
  }
  return null;
}

const PERMANENT_ENHANCED = new Set(['5.1.0', '5.1.1', '5.1.2', '5.1.3', '5.1.10']);

function isTemporarySmtp(err) {
  const code = smtpCode(err);
  if (code != null && code >= 400 && code < 500) return true;
  for (const text of replyTexts(err)) {
    const lead = leadingSmtpReply(text);
    if (lead && lead.code >= 400 && lead.code < 500) return true;
  }
  return false;
}

function isPermanentSmtpRecipient(err) {
  if (!atCommand(err, 'RCPT TO')) return false;
  // MAIL FROM is sender/config even when the text looks like a recipient bounce.
  if (atCommand(err, 'MAIL FROM')) return false;
  let code = smtpCode(err);
  let enhanced = null;
  if (code == null) {
    const lead = leadingSmtpReply(err && err.message);
    if (!lead) return false;
    code = lead.code;
    enhanced = lead.enhanced;
  } else {
    const anchored = firstAnchoredEnhanced(err);
    if (anchored && anchored.code === code) enhanced = anchored.enhanced;
  }
  if (code === 553 && enhanced !== '5.1.8') return true;
  if (code == null || code < 500) return false;
  if (enhanced === '5.1.8') return false;
  return !!(enhanced && PERMANENT_ENHANCED.has(enhanced));
}

function isSenderWording(text) {
  return /invalid\s+(?:from|reply-to|sender)\s+(?:header|address)|invalid address in from header|invalid address:\s*reply-to|sender address rejected/i.test(String(text || ''));
}

function isSenderConfig(err) {
  // A 4xx at MAIL FROM is an outage, not a sender stop.
  if (isTemporarySmtp(err)) return false;
  if (atCommand(err, 'MAIL FROM')) return true;
  if (isSenderWording(errorBlob(err))) return true;
  // 5.1.8 at the start of the reply halts at RCPT TO the same way it does at MAIL FROM.
  const anchored = firstAnchoredEnhanced(err);
  return !!(anchored && anchored.enhanced === '5.1.8' && atCommand(err, 'RCPT TO'));
}

function leadingSmtpReply(text) {
  const match = serverReply(text).match(/^\s*(\d{3})(?:[ \t]+(5\.\d{1,3}\.\d{1,3}))?\b/);
  if (!match) return null;
  return { code: Number(match[1]), enhanced: match[2] || null };
}

function namesRecipient(err) {
  const text = errorBlob(err);
  if (/invalid from header|\bfrom address\b/i.test(text)) return false;
  return /recipient address required|no recipients defined|missing recipient|invalid recipient|invalid to header/i.test(text);
}

function gmailRecipientReply(err) {
  const status = httpStatus(err);
  if (status !== 400 && status !== 403) return false;
  return replyTexts(err).some((text) => {
    const line = String(text || '').replace(/^(?:Gmail API:[ \t]*)+/, '').split(/\r?\n/, 1)[0];
    return /^\s*550[ \t]+5\.1\.(?:0|1|2|3|10)\b/.test(line);
  });
}

function isGmailPermanentRecipient(err) {
  const status = httpStatus(err);
  if (status != null && status !== 400 && status !== 403) return false;
  if (/invalid from header|\bfrom address\b/i.test(errorBlob(err))) return false;
  if (status === 403) return /invalid to header|invalid recipient/i.test(errorBlob(err)) || gmailRecipientReply(err);
  return namesRecipient(err) || (status === 400 && gmailRecipientReply(err));
}

const ARGUMENT_ATTEMPTS = ATTEMPT_CAP;

function isAuthFollowupError(err) {
  if (hasReason(err, ['invalid_grant', 'authError', 'insufficientPermissions'])) return true;
  const code = smtpCode(err);
  if (code === 535 || code === 530) return true;
  for (const text of replyTexts(err)) {
    const lead = leadingSmtpReply(text);
    if (lead && (lead.code === 535 || lead.code === 530)) return true;
  }
  if (httpStatus(err) === 401) return true;
  return /invalid_grant|access expired|insufficient permissions|gmail is not connected|token(?:\s+is)?\s+missing/i.test(errorBlob(err));
}

function classifyFollowupError(err) {
  const status = httpStatus(err);
  if (isSenderConfig(err)) return { kind: 'transient', label: 'sender', sweep: true };
  if (isTemporarySmtp(err)) return { kind: 'transient', label: 'smtp' };
  if (isAuthFollowupError(err)) return { kind: 'transient', label: 'auth', sweep: true };
  if (isPermanentSmtpRecipient(err)) return { kind: 'permanent', label: 'recipient' };
  if (isGmailPermanentRecipient(err)) return { kind: 'permanent', label: 'recipient' };
  if (status != null && status >= 500 && status <= 599) return { kind: 'transient', label: 'server' };
  if (status === 429 || ((status === 400 || status === 403) && isQuotaReason(err))) {
    return { kind: 'transient', label: 'quota' };
  }
  if (status === 413) return { kind: 'transient', label: 'payload' };
  if (isNetworkFollowupError(err)) return { kind: 'transient', label: 'network' };
  if (status === 400 || hasReason(err, [
    'badRequest', 'invalidArgument', 'failedPrecondition',
    'INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'BAD_REQUEST',
  ])) {
    return { kind: 'transient', label: 'argument' };
  }
  if (status == null && /quota exceeded|rate limit exceeded|too many requests/i.test(errorBlob(err))) {
    return { kind: 'transient', label: 'quota' };
  }
  return { kind: 'transient', label: 'later' };
}

function isPermanentFollowupError(err) {
  return classifyFollowupError(err).kind === 'permanent';
}

function permanentFollowupReason(err) {
  const text = errorBlob(err);
  if (/recipient address required|no recipients defined|missing recipient/i.test(text)) {
    return 'Follow-up stopped: recipient address required';
  }
  if (/address rejected|recipients were rejected|recipient rejected|5\.1\.[013]\b|user unknown|mailbox (not found|unavailable|does not exist)/i.test(text)
      || (Array.isArray(err && err.rejected) && err.rejected.length > 0)) {
    return 'Follow-up stopped: address rejected';
  }
  return 'Follow-up stopped: invalid recipient';
}

function transientFollowupLabel(err) {
  return classifyFollowupError(err).label;
}

function followupSentColumn(which) {
  if (which === 'followup1') return 'followup1_sent_at';
  if (which === 'followup2') return 'followup2_sent_at';
  throw new Error('Unknown follow-up');
}

async function recoverStaleSending(proposalId) {
  const params = [MANUAL_REVIEW];
  let extra = '';
  if (proposalId != null) {
    params.push(proposalId);
    extra = ` AND id = $${params.length}`;
  }
  const { rows } = await pool.query(
    `UPDATE proposals
        SET status = 'stopped', stop_reason = $1, error = $1
      WHERE status = 'sending'
        AND approved_at IS NOT NULL
        AND approved_at < NOW() - INTERVAL '${STALE_SENDING}'
        ${extra}
      RETURNING id`,
    params);
  for (const row of rows) {
    console.error(`[send] first send for #${row.id} needs manual review: outcome uncertain`);
  }
  return rows;
}

async function claimFollowupAttempt(id, cap) {
  const { rows } = await pool.query(
    `UPDATE proposals
        SET followup_argument_attempts = followup_argument_attempts + 1
      WHERE id = $1 AND followup_argument_attempts < $2
      RETURNING followup_argument_attempts`,
    [id, cap]);
  return rows.length ? Number(rows[0].followup_argument_attempts) : null;
}

function attemptCap(klass) {
  return klass && klass.cap ? klass.cap : ATTEMPT_CAP;
}

function capStopReason(label) {
  if (label === 'argument') return 'Follow-up stopped: Gmail rejected the message';
  if (label === 'payload') return 'Follow-up stopped: the message was too large';
  if (label === 'later') return 'Follow-up stopped: later retry limit reached';
  return `Follow-up stopped: ${label} retry limit reached`;
}

function isOutageClass(klass) {
  return !!(klass && !klass.sweep && OUTAGE_LABELS.has(klass.label));
}

function uncertainSend(err) {
  return !!(err && (err.accepted === true || err.uncertain === true || err.code === 'POST_SEND_WRITE'));
}

// Operator sentences only. A database fault in the status or mail-mode read
// must not be copied into the HTTP body or the stored error.
const PUBLIC_SEND_FAILURES = new Set([
  'Email is not set up. Go to Settings and click Connect Gmail.',
  'Gmail is not connected. Go to Settings and click Connect Gmail.',
  'Gmail access expired. Go to Settings and click Connect Gmail again.',
  'Couldn\'t refresh Gmail access. Try again.',
]);

function publicSendFailure(err) {
  const raw = String(err && err.message || '');
  if (PUBLIC_SEND_FAILURES.has(raw)) return `The email didn't send: ${raw}`;
  return 'The email didn\'t send. Try again.';
}

// Another proposal for this lead replied inside 60 days. The window is
// inclusive: replied_at >= NOW() - 60 days. A null replied_at does not match.
// The proposal being approved does not match. Two siblings: the latest
// replied_at, then the lowest id. The body is the id and the timestamp only.
function recentReplyConflict(row) {
  const when = row.replied_at instanceof Date ? row.replied_at : new Date(row.replied_at);
  const err = new Error('recent_reply');
  err.status = 409;
  err.code = 'recent_reply';
  err.sibling_proposal_id = Number(row.id);
  err.replied_at = when.toISOString();
  return err;
}

// Runs only when FF_APPROVE_REPLY_WARNING is effectively on and the caller
// did not pass acknowledge_recent_reply: true. `confirm` is not read here.
// Caller holds the prospect row lock. This locks every proposal for the lead
// in id order (the same order as lockLeadForUpdate) and reads replied_at
// before the claim UPDATE. It does not write, and it does not call mailer().
async function recentSiblingReply(db, prospectId, proposalId) {
  await db.query(
    'SELECT id FROM proposals WHERE prospect_id = $1 ORDER BY id FOR UPDATE',
    [prospectId]
  );
  const { rows } = await db.query(
    `SELECT id, replied_at
       FROM proposals
      WHERE prospect_id = $1
        AND id <> $2
        AND replied_at >= NOW() - INTERVAL '60 days'
      ORDER BY replied_at DESC, id ASC
      LIMIT 1`,
    [prospectId, proposalId]
  );
  return rows[0] || null;
}

async function refuseRecentSiblingReply(db, proposal, options) {
  if (options.acknowledgeRecentReply === true) return;
  const flag = await effectiveFlag(REPLY_WARNING_FLAG);
  if (!flag || flag.effective !== true) return;
  const sibling = await recentSiblingReply(db, proposal.prospect_id, proposal.id);
  if (!sibling) return;
  await db.query('ROLLBACK');
  throw recentReplyConflict(sibling);
}

/** Approve a draft and send the first email now. */
async function approveAndSend(proposalId, options = {}) {
  const stale = await recoverStaleSending(proposalId);
  if (stale.length) throw Object.assign(new Error(MANUAL_REVIEW), { status: 409 });

  const { rows } = await pool.query(
    `SELECT pr.*, p.company, p.stage, p.do_not_contact, p.archived_at FROM proposals pr JOIN prospects p ON p.id = pr.prospect_id WHERE pr.id = $1`,
    [proposalId]);
  const p = rows[0];
  if (!p) throw Object.assign(new Error('Proposal not found'), { status: 404 });
  // Legacy drafts can belong to a pest-named lead. Refuse before the claim
  // UPDATE and before mailer() is called.
  if (isPestCompanyName(p.company)) {
    throw Object.assign(new Error(`${PEST_NAME_REASON}.`), { status: 409 });
  }
  if (isArchivedLead(p)) {
    throw Object.assign(new Error(`${ARCHIVED_LEAD_REASON}.`), { status: 409 });
  }

  const problems = await sendReadiness();
  if (problems.length) throw Object.assign(new Error(problems.join(' ')), { status: 400 });
  if (p.status !== 'draft') throw Object.assign(new Error(`This version is ${p.status}; only drafts can be sent.`), { status: 409 });
  const reasonKey = String(p.stop_reason || '').trim().toLowerCase();
  const heldBack = reasonKey === RESEND_CONFIRM.toLowerCase() || reasonKey.startsWith('needs manual review');
  if (heldBack && options.confirm !== true) {
    throw Object.assign(new Error('Confirm this send before it goes out again.'), { status: 409 });
  }
  if (p.do_not_contact) throw Object.assign(new Error(`${p.company} is marked do-not-contact.`), { status: 409 });
  const toAddress = storedRecipient(p.to_email);
  if (!toAddress) throw Object.assign(new Error('Add a valid "To" email before sending.'), { status: 400 });
  if (!p.subject?.trim() || !p.body?.trim()) throw Object.assign(new Error('Subject and email body are required.'), { status: 400 });
  if (await sentToday() >= cfg.SEND_DAILY_LIMIT) {
    throw Object.assign(new Error(`Daily send limit (${cfg.SEND_DAILY_LIMIT}) reached. Try again tomorrow.`), { status: 429 });
  }

  // Claim the row first so a double-click can't send twice. Lock the prospect
  // first so two drafts cannot both pass the sibling check.
  const attemptKey = crypto.randomBytes(16).toString('hex');
  await withClient('approve', async (db) => {
    await db.query('BEGIN');
    try {
      await db.query('SELECT id FROM prospects WHERE id = $1 FOR UPDATE', [p.prospect_id]);
      await afterLeadLock(p.prospect_id);
      // After the prospect lock, before the claim. Flag off skips this and
      // does not lock the proposal rows. It does not change stage, follow-up
      // times, or the first-send stage waiver below.
      await refuseRecentSiblingReply(db, p, options);
      const claim = await db.query(
        `UPDATE proposals AS pr
            SET status = 'sending', approved_at = NOW(), send_attempt_key = $2, send_attempted_at = NOW()
          WHERE pr.id = $1 AND pr.status = 'draft'
            AND NOT EXISTS (
              SELECT 1 FROM proposals sib
               WHERE sib.prospect_id = pr.prospect_id
                 AND sib.id <> pr.id
                 AND ${blocksNewSendSql('sib')}
            )
          RETURNING pr.id`,
        [p.id, attemptKey]);
      if (!claim.rows.length) {
        const blocking = await blockingSibling(db, p.prospect_id, p.id);
        await db.query('ROLLBACK');
        if (blocking) throw Object.assign(new Error(siblingBlockMessage(blocking, { send: true })), { status: 409 });
        throw Object.assign(new Error('Already sending.'), { status: 409 });
      }
      await db.query('COMMIT');
    } catch (err) {
      await db.query('ROLLBACK').catch(() => {});
      throw err;
    }
  });

  // The prototype link's 14 days start when it is first shared.
  try { await require('../prototypes/store').restartClock(p.prospect_id); } catch (err) { console.error('[prototype] clock restart failed:', err && err.code); }
  await attachPrototypeUrl(p);
  let fromAddress;
  let prepared;
  try {
    // After the claim. A disconnect here puts the draft back; it does not
    // stay 'sending'. A render or MIME failure does the same.
    if (beforePrepare) await beforePrepare();
    fromAddress = await getSenderAddress();
    if (!fromAddress) {
      throw Object.assign(new Error('No sending address. Connect Gmail in Settings.'), { status: 400 });
    }
    const mail = {
      from: { name: SENDER.name, address: fromAddress },
      to: envelopeTo(p.to_name, toAddress),
      subject: p.subject.trim(),
      text: renderMessage(p, 'first'),
      textEncoding: OUTREACH_TEXT_ENCODING,
      headers: { 'List-Unsubscribe': listUnsubscribe(fromAddress) },
    };
    prepared = await prepareOutgoing(mail);
  } catch (err) {
    const missing = err && err.status === 400;
    const safe = missing ? err.message : publicSendFailure(err);
    await pool.query(
      `UPDATE proposals SET status = 'draft', approved_at = NULL, send_attempt_key = NULL, error = $2 WHERE id = $1`,
      [p.id, safe]);
    throw Object.assign(new Error(safe), { status: missing ? 400 : 502 });
  }
  const gate = await recheckLead(p.prospect_id);
  let block = leadBlocksSend(gate);
  // A first send was never refused for the stage the lead was already in
  // when approve started. qualified, responded, proposal, won, lost, and
  // disqualified are normal for a draft Kelby approves; the success write
  // still moves only found and qualified to contacted. The recheck refuses
  // a first send only when the stage changed into a stop stage while this
  // approve ran, the same as a do-not-contact flag or an archive. Follow-ups
  // keep the full stop list and do not use this exception.
  if (block === 'stage' && gate && gate.stage === p.stage) block = null;
  if (block) {
    await pool.query(
      `UPDATE proposals
          SET status = 'draft', approved_at = NULL, send_attempt_key = NULL
        WHERE id = $1 AND status = 'sending' AND send_attempt_key = $2`,
      [p.id, attemptKey]);
    const message = block === 'do_not_contact'
      ? `${p.company} is marked do-not-contact.`
      : `Lead moved to ${gate && gate.stage}.`;
    throw Object.assign(new Error(message), { status: 409 });
  }

  let info;
  let mailed = false;
  try {
    info = await prepared.send();
    mailed = true;
    if (failNextPostSend) {
      failNextPostSend = false;
      const fault = new Error('post-send write failed');
      fault.code = 'POST_SEND_WRITE';
      throw fault;
    }
  } catch (err) {
    if (mailed || uncertainSend(err)) {
      await pool.query(
        `UPDATE proposals SET status = 'stopped', stop_reason = $2, error = $2 WHERE id = $1`,
        [p.id, MANUAL_REVIEW]);
      console.error(`[send] first send for #${p.id} needs manual review: outcome uncertain`);
      throw Object.assign(new Error(MANUAL_REVIEW), { status: 409 });
    }
    const safe = publicSendFailure(err);
    await pool.query(
      `UPDATE proposals SET status = 'draft', approved_at = NULL, send_attempt_key = NULL, error = $2 WHERE id = $1`,
      [p.id, safe]);
    throw Object.assign(new Error(safe), { status: 502 });
  }

  const [d1, d2] = cfg.FOLLOWUP_DAYS;
  let updated;
  try {
    const result = await pool.query(
      `UPDATE proposals SET status = 'sent', sent_at = NOW(), message_id = $2, thread_id = $5, sender_email = $7, error = NULL,
              stop_reason = NULL, send_attempt_key = NULL, followup_argument_attempts = 0,
              followup1_due_at = CASE WHEN COALESCE(followup1, '') <> '' THEN NOW() + make_interval(days => $3) END,
              followup2_due_at = CASE WHEN COALESCE(followup2, '') <> '' THEN NOW() + make_interval(days => $4) END
        WHERE id = $1 AND status = 'sending' AND send_attempt_key = $6
        RETURNING *`,
      [p.id, info.messageId || null, d1 ?? 3, d2 ?? 10, info.threadId || null, attemptKey, fromAddress]);
    if (!result.rowCount) {
      console.error(`[send] first send success write matched 0 rows for #${p.id}`);
      await pool.query(
        `UPDATE proposals SET status = 'stopped', stop_reason = $2, error = $2 WHERE id = $1 AND status = 'sending'`,
        [p.id, MANUAL_REVIEW]);
      throw Object.assign(new Error(MANUAL_REVIEW), { status: 409 });
    }
    updated = result.rows;
  } catch (err) {
    if (err && err.status === 409) throw err;
    console.error(`[send] first send success write failed: ${err && err.code || 'error'}`);
    await pool.query(
      `UPDATE proposals SET status = 'stopped', stop_reason = $2, error = $2 WHERE id = $1 AND status = 'sending'`,
      [p.id, MANUAL_REVIEW]);
    throw Object.assign(new Error(MANUAL_REVIEW), { status: 409 });
  }
  await clearSenderAlert();

  await pool.query(
    `UPDATE prospects SET last_contacted_at = NOW(), email = COALESCE(NULLIF(email, ''), $2),
            stage = CASE WHEN stage IN ('found', 'qualified') THEN 'contacted' ELSE stage END
      WHERE id = $1`, [p.prospect_id, toAddress]);
  if (['found', 'qualified'].includes(p.stage)) {
    await logActivity(p.prospect_id, 'stage_change', `${p.stage} → contacted (proposal email sent)`);
  }
  await logActivity(p.prospect_id, 'email', `Sent proposal v${p.version} to ${p.to_email}: "${p.subject.trim()}". Follow-ups scheduled for day ${d1} and day ${d2}.`);
  return updated[0];
}

async function logActivity(prospectId, type, body) {
  await pool.query(`INSERT INTO prospect_activities (prospect_id, type, body) VALUES ($1, $2, $3)`, [prospectId, type, body]);
}

async function stopSequence(proposalId, reason, status = 'stopped', db = pool) {
  const { rows } = await db.query(
    `UPDATE proposals SET status = $2, stop_reason = $3 WHERE id = $1 AND status IN ('sent', 'draft', 'manual_review') RETURNING *`,
    [proposalId, status, reason]);
  return rows[0] || null;
}

// Stops every live sequence for a lead on the caller's client, so the manual
// do-not-contact route and the inbox opt-out stop them in the same
// transaction as the flag. 'sending' is a first send in flight: #120's
// approve then finds the row stopped, records nothing, and answers 409.
let leadStop = null;
async function stopLeadSequences(db, prospectId, reason) {
  if (leadStop) return leadStop(db, prospectId, reason);
  const { rows } = await db.query(
    `SELECT id, status FROM proposals
      WHERE prospect_id = $1 AND status IN ('sent', 'draft', 'sending', 'manual_review')
      ORDER BY id
      FOR UPDATE`,
    [prospectId]
  );
  for (const proposal of rows) {
    if (proposal.status === 'sending') {
      await db.query(
        `UPDATE proposals SET status = 'stopped', stop_reason = $2 WHERE id = $1 AND status = 'sending'`,
        [proposal.id, reason]
      );
    } else {
      await stopSequence(proposal.id, reason, 'stopped', db);
    }
  }
}

function _setLeadStop(fn) {
  if (process.env.NODE_ENV !== 'test') throw new Error('_setLeadStop is only available when NODE_ENV=test');
  leadStop = fn || null;
}

// An inbox opt-out raises the flag (source opt_out, stage lost) and stops the
// lead's sequences in one transaction, prospect locked first. proposalId,
// when set, is the replied proposal: it becomes opted_out before siblings
// are stopped. A deadlock (40P01) or serialization failure (40001) is tried
// DEADLOCK_ATTEMPTS times; any other error, or the last of those, is thrown.
// The inbox check then does not mark the message read, so the next check
// applies the opt-out again (the writes are idempotent).
let optOutGate = null;
async function markOptOut(prospectId, proposalId) {
  for (let attempt = 1; attempt <= DEADLOCK_ATTEMPTS; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockLeadForUpdate(client, prospectId, { between: true });
      if (optOutGate) await optOutGate(client, prospectId);
      await client.query(
        `UPDATE prospects
            SET do_not_contact = TRUE, do_not_contact_source = 'opt_out', stage = 'lost'
          WHERE id = $1`,
        [prospectId]);
      if (proposalId != null) {
        await stopSequence(proposalId, 'Asked not to be contacted', 'opted_out', client);
      }
      await stopLeadSequences(client, prospectId, 'Asked not to be contacted');
      await client.query('COMMIT');
      return;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (isDeadlock(err) && attempt < DEADLOCK_ATTEMPTS) continue;
      if (isDeadlock(err)) {
        console.error(`[opt-out] retries exhausted prospect ${prospectId} proposal ${proposalId == null ? 'none' : proposalId} sqlstate ${err.code}`);
        err.optOutExhausted = true;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

function _setOptOutGate(fn) {
  if (process.env.NODE_ENV !== 'test') throw new Error('_setOptOutGate is only available when NODE_ENV=test');
  optOutGate = fn || null;
}

async function loadDueFollowups() {
  // Exclude pest names in SQL. A JS skip after LIMIT 100 would fill the batch
  // with rows that are never sent and starve every other sequence. The
  // predicate does not update those rows.
  const params = [];
  const nameSql = appendCompanyPestExclusion(params);
  const { rows } = await pool.query(
    `SELECT pr.*, p.company, p.stage, p.do_not_contact, p.archived_at FROM proposals pr JOIN prospects p ON p.id = pr.prospect_id
      WHERE pr.status = 'sent' AND (
            (pr.followup1_sent_at IS NULL AND pr.followup1_due_at <= NOW()) OR
            (pr.followup1_sent_at IS NOT NULL AND pr.followup2_sent_at IS NULL AND pr.followup2_due_at <= NOW()))
        AND ${nameSql}
        AND p.archived_at IS NULL
        AND (pr.next_retry_at IS NULL OR pr.next_retry_at <= NOW())
      ORDER BY pr.sent_at LIMIT 100`,
    params);
  return rows;
}

function unusableRecipientReason(email) {
  const text = email == null ? '' : String(email);
  const outsideAscii = text.replace(/[\u0000-\u007F]/g, '');
  if (outsideAscii && /[\p{L}\p{N}]/u.test(outsideAscii)) return 'Unsupported recipient email';
  return 'No recipient email';
}

async function stopUnusableRecipient(p) {
  if (!missingRecipient(p.to_email)) return false;
  const reason = unusableRecipientReason(p.to_email);
  const stopped = await stopSequence(p.id, reason);
  if (stopped) {
    const logged = reason === 'No recipient email' ? 'no recipient email' : reason;
    console.info(`[send] skipped follow-up for #${p.id}: ${logged}; sequence stopped`);
  }
  return true;
}

function logFollowupSkip(p, err) {
  console.error(`[send] follow-up for #${p.id} skipped: ${err && err.code || 'error'}`);
}

async function reloadFollowup(id) {
  const { rows } = await pool.query(
    `SELECT pr.*, p.company, p.stage, p.do_not_contact, p.archived_at
       FROM proposals pr JOIN prospects p ON p.id = pr.prospect_id
      WHERE pr.id = $1`,
    [id]);
  return rows[0] || null;
}

async function claimFollowupSend(p, sentColumn) {
  const key = crypto.randomBytes(16).toString('hex');
  const { rows } = await pool.query(
    `UPDATE proposals AS pr
        SET send_attempt_key = $2, send_attempted_at = NOW()
       FROM prospects p
      WHERE pr.id = $1
        AND p.id = pr.prospect_id
        AND pr.status = 'sent'
        AND pr.${sentColumn} IS NULL
        AND pr.send_attempt_key IS NULL
        AND pr.followup_argument_attempts < $3
        AND COALESCE(p.do_not_contact, FALSE) = FALSE
        AND (p.stage IS NULL OR NOT (p.stage = ANY($4::text[])))
        AND p.archived_at IS NULL
      RETURNING pr.id`,
    [p.id, key, ATTEMPT_CAP, ACTIVE_STAGES_TO_STOP]);
  return rows.length ? key : null;
}

async function flagStaleMailbox(p) {
  const res = await pool.query(
    `UPDATE proposals
        SET status = 'manual_review', stop_reason = $2, error = $2
      WHERE id = $1 AND status = 'sent' AND send_attempt_key IS NULL
      RETURNING id`,
    [p.id, STALE_MAILBOX_REASON]
  );
  if (res.rowCount) {
    console.error(`[send] follow-up for #${p.id} needs manual review: mailbox changed`);
  }
  return res.rowCount > 0;
}

async function markManualReview(id, sentColumn, key) {
  const res = await pool.query(
    `UPDATE proposals
        SET status = 'stopped', stop_reason = $2, error = $2, ${sentColumn} = NULL
      WHERE id = $1 AND send_attempt_key = $3 AND status IN ('sent', 'sending')
      RETURNING id`,
    [id, MANUAL_REVIEW, key]);
  if (!res.rowCount) {
    console.error(`[send] manual review matched 0 rows for #${id}`);
    return false;
  }
  console.error(`[send] follow-up for #${id} needs manual review: outcome uncertain`);
  return true;
}

async function recheckLead(prospectId) {
  if (beforeTransport) await beforeTransport({ prospect_id: prospectId });
  const { rows } = await pool.query(
    `SELECT do_not_contact, stage, archived_at FROM prospects WHERE id = $1`,
    [prospectId]);
  return rows[0] || null;
}

function leadBlocksSend(row) {
  if (!row) return 'missing';
  if (row.archived_at) return 'archived';
  if (row.do_not_contact) return 'do_not_contact';
  if (ACTIVE_STAGES_TO_STOP.includes(row.stage)) return 'stage';
  return null;
}

function haltProvider(err) {
  if (smtpCode(err) != null) return 'smtp';
  if (err && typeof err.command === 'string' && /AUTH/i.test(err.command)) return 'smtp';
  return 'gmail';
}

function haltCause(klass, err) {
  if (klass && klass.label === 'sender') return 'sender';
  const code = smtpCode(err);
  for (const text of replyTexts(err)) {
    const lead = leadingSmtpReply(text);
    if (lead && (lead.code === 535 || lead.code === 530)) return 'smtp_auth';
  }
  if (code === 535 || code === 530) return 'smtp_auth';
  if (hasReason(err, ['insufficientPermissions']) || /insufficient permissions/i.test(errorBlob(err))) {
    return 'insufficient_permissions';
  }
  if (/token(?:\s+is)?\s+missing|gmail is not connected/i.test(errorBlob(err))) return 'token_missing';
  if (hasReason(err, ['invalid_grant']) || /invalid_grant|access expired/i.test(errorBlob(err)) || httpStatus(err) === 401) {
    return 'oauth_expired';
  }
  return 'other';
}

async function saveHalt(state) {
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [HALT_KEY, JSON.stringify(state)]);
}

async function emitHalt(state) {
  const payload = {
    event: HALT_EVENT,
    error_class: state.error_class,
    provider: state.provider,
    cause: state.cause,
    first_seen: state.first_seen,
    halted_ticks: state.halted_ticks,
  };
  const reason = state.error_class === 'auth' ? 'gmail auth' : 'sender configuration';
  console.error(`[send] [ALERT] ${state.provider} ${state.cause || state.error_class} halted sweep`);
  console.error(`[send] [ALERT] followups.halted ${JSON.stringify(payload)}`);
  if (alertHook) await alertHook(payload);
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [SENDER_ALERT_KEY, JSON.stringify({ at: state.first_seen, reason })]);
}

async function recordHalt(klass, err) {
  const now = new Date();
  const existing = await loadHalt();
  const errorClass = klass && klass.label === 'sender' ? 'sender' : 'auth';
  const provider = haltProvider(err);
  const cause = haltCause(klass, err);
  const identity = errorClass === 'sender' ? await currentSenderIdentity() : null;
  if (!existing || existing.event !== HALT_EVENT) {
    const state = {
      event: HALT_EVENT,
      error_class: errorClass,
      provider,
      cause,
      first_seen: now.toISOString(),
      halted_ticks: 1,
      last_event_at: now.toISOString(),
    };
    if (identity) {
      state.sender_email = identity.email;
      state.sender_name = identity.name;
    }
    await saveHalt(state);
    await emitHalt(state);
    return;
  }
  const state = {
    event: HALT_EVENT,
    error_class: errorClass,
    provider,
    cause,
    first_seen: existing.first_seen,
    halted_ticks: (Number(existing.halted_ticks) || 0) + 1,
    last_event_at: existing.last_event_at || existing.first_seen,
  };
  if (identity) {
    state.sender_email = existing.sender_email || identity.email;
    state.sender_name = existing.sender_name || identity.name;
  }
  const last = Date.parse(state.last_event_at);
  if (!Number.isFinite(last) || now.getTime() - last >= 60 * 60 * 1000) {
    state.last_event_at = now.toISOString();
    await saveHalt(state);
    await emitHalt(state);
  } else {
    await saveHalt(state);
  }
}

async function clearSenderAlert() {
  await pool.query('DELETE FROM app_settings WHERE key = ANY($1::text[])', [[SENDER_ALERT_KEY, HALT_KEY]]);
}

async function currentSenderIdentity() {
  return {
    email: await getSenderAddress(),
    name: process.env.SENDER_NAME || SENDER.name,
  };
}

async function senderIdentityChanged(halt) {
  if (!halt || halt.error_class !== 'sender') return false;
  if (!halt.sender_email) return false;
  const current = await getSenderAddress();
  if (!current) return false;
  return !sameSenderAddress(halt.sender_email, current);
}

async function credentialsPass() {
  if (credentialOverride) return credentialOverride();
  let status;
  try {
    status = await gmail.status();
  } catch (err) {
    console.error(`[send] credential check did not pass: ${err && err.code || 'error'}`);
    return false;
  }
  if (status && status.connected) {
    try {
      await gmail.accessToken({ force: true });
      return true;
    } catch (err) {
      console.error(`[send] credential check did not pass: ${err && err.code || 'auth'}`);
      return false;
    }
  }
  if (cfg.mailConfigured()) {
    try {
      await smtpTransport().verify();
      return true;
    } catch (err) {
      console.error(`[send] credential check did not pass: ${err && err.code || 'smtp'}`);
      return false;
    }
  }
  return false;
}

async function releaseOwnedClaim(id, sentColumn, key) {
  const res = await pool.query(
    `UPDATE proposals
        SET send_attempt_key = NULL, ${sentColumn} = NULL
      WHERE id = $1 AND send_attempt_key = $2
      RETURNING id`,
    [id, key]);
  if (!res.rowCount) console.error(`[send] follow-up release matched 0 rows for #${id}`);
  return res.rowCount;
}

async function recordOutage(p, sentColumn, key, klass) {
  const bumped = await pool.query(
    `UPDATE proposals
        SET followup_transient_attempts = followup_transient_attempts + 1,
            first_transient_at = COALESCE(first_transient_at, NOW()),
            send_attempt_key = NULL,
            ${sentColumn} = NULL,
            error = $2
      WHERE id = $1 AND send_attempt_key = $3
      RETURNING followup_transient_attempts`,
    [p.id, `Follow-up will retry: ${klass.label}`, key]);
  if (!bumped.rowCount) {
    console.error(`[send] follow-up backoff matched 0 rows for #${p.id}`);
    return;
  }
  const attempt = Number(bumped.rows[0].followup_transient_attempts);
  const seconds = Math.round(backoffDelayMinutes(attempt) * 60);
  const scheduled = await pool.query(
    `UPDATE proposals
        SET next_retry_at = NOW() + make_interval(secs => $2)
      WHERE id = $1 AND send_attempt_key IS NULL
      RETURNING next_retry_at`,
    [p.id, seconds]);
  const next = scheduled.rows[0] && scheduled.rows[0].next_retry_at;
  console.error(`[send] follow-up for #${p.id} will retry: ${klass.label} attempt ${attempt} next ${next ? new Date(next).toISOString() : 'unscheduled'}`);
}

async function reapExpiredFollowupLeases() {
  await pool.query(
    `UPDATE proposals
        SET status = 'stopped', stop_reason = $1, error = $1, send_attempt_key = NULL
      WHERE status = 'sent'
        AND send_attempt_key IS NOT NULL
        AND send_attempted_at IS NOT NULL
        AND send_attempted_at < NOW() - INTERVAL '${STALE_SENDING}'`,
    [MANUAL_REVIEW]);
  // A send-as-new claim that never finished. This does not mail the row.
  // It leaves the stale-mailbox hold so a later click cannot send a second copy
  // of a message whose outcome is unknown. A claim younger than 15 minutes is
  // an in-flight request and is left alone.
  await pool.query(
    `UPDATE proposals
        SET status = 'stopped', stop_reason = $1, error = $1, send_attempt_key = NULL
      WHERE status = 'manual_review'
        AND stop_reason = $2
        AND send_attempt_key IS NOT NULL
        AND send_attempted_at IS NOT NULL
        AND send_attempted_at < NOW() - INTERVAL '${STALE_SENDING}'`,
    [MANUAL_REVIEW, STALE_MAILBOX_REASON]);
}

async function recordTransient(p, sentColumn, klass, key) {
  const cap = attemptCap(klass);
  const bump = async () => {
    if (failNextRelease) {
      failNextRelease = false;
      const err = new Error('release failed');
      err.code = '55P03';
      throw err;
    }
    return claimFollowupAttempt(p.id, cap);
  };
  let next;
  try {
    next = await bump();
  } catch (err) {
    console.error(`[send] follow-up release failed: ${err && err.code || 'error'}`);
    try {
      next = await claimFollowupAttempt(p.id, cap);
    } catch (err2) {
      console.error(`[send] follow-up release failed: ${err2 && err2.code || 'error'}`);
      await markManualReview(p.id, sentColumn, key);
      return;
    }
  }
  if (next == null || next >= cap) {
    const reason = capStopReason(klass.label);
    await pool.query(
      `UPDATE proposals
          SET status = 'stopped', stop_reason = $2, error = $2, ${sentColumn} = NULL, send_attempt_key = NULL
        WHERE id = $1 AND send_attempt_key = $3 AND status IN ('sent', 'sending')`,
      [p.id, reason, key]);
    const note = klass.label === 'argument' ? 'Gmail invalid argument (not the recipient)' : reason;
    console.error(`[send] stopped follow-up for #${p.id}: ${note}`);
    return;
  }
  const released = await pool.query(
    `UPDATE proposals
        SET send_attempt_key = NULL, ${sentColumn} = NULL, error = $2,
            status = CASE WHEN status = 'sending' THEN 'sent' ELSE status END
      WHERE id = $1 AND send_attempt_key = $3
      RETURNING id`,
    [p.id, `Follow-up will retry: ${klass.label} (${next}/${cap})`, key]);
  if (!released.rowCount) {
    console.error(`[send] follow-up retry write matched 0 rows for #${p.id}`);
    return;
  }
  if (klass.label === 'argument') {
    console.error(`[send] follow-up for #${p.id} will retry: Gmail invalid argument (not the recipient) (${next}/${cap})`);
  } else {
    console.error(`[send] follow-up for #${p.id} will retry: ${klass.label} (${next}/${cap})`);
  }
}

function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

function noSenderError() {
  return httpError('No sending address. Connect Gmail in Settings.', 400);
}

function dailyCapError() {
  return httpError(`Daily send limit (${cfg.SEND_DAILY_LIMIT}) reached. Try again tomorrow.`, 429);
}

// The follow-up the sweep would have sent: follow-up 1 until it has gone,
// then follow-up 2. An empty body is not a send.
function heldFollowupWhich(p) {
  if (!p.followup1_sent_at) return String(p.followup1 || '').trim() ? 'followup1' : null;
  if (!p.followup2_sent_at) return String(p.followup2 || '').trim() ? 'followup2' : null;
  return null;
}

function leadBlockError(p, gate, block) {
  if (block === 'do_not_contact') return httpError(`${p.company} is marked do-not-contact.`, 409);
  if (block === 'archived') return httpError(`${ARCHIVED_LEAD_REASON}.`, 409);
  if (block === 'stage') return httpError(`Lead moved to ${gate && gate.stage}.`, 409);
  if (block === 'missing') return httpError('Not found', 404);
  return httpError('This lead cannot be emailed.', 409);
}

// Same gates as a follow-up send. Throws before the claim so a refusal does
// not write the row. recheckLead runs again after the MIME is built, as the
// last read before send().
async function assertSendAsNewReady(p) {
  if (isPestCompanyName(p.company)) throw httpError(`${PEST_NAME_REASON}.`, 409);
  if (isArchivedLead(p)) throw httpError(`${ARCHIVED_LEAD_REASON}.`, 409);
  const fromAddress = await getSenderAddress();
  if (!fromAddress) throw noSenderError();
  if (!SENDER.address) {
    throw httpError('Add SENDER_ADDRESS (a mailing address for the email footer; the law requires one).', 400);
  }
  if (!(await mailMode())) {
    throw httpError('Email is not set up. Go to Settings and click Connect Gmail.', 503);
  }
  if (!inSendWindow()) throw httpError(SEND_AS_NEW_WINDOW, 409);
  if (await sentToday() >= cfg.SEND_DAILY_LIMIT) throw dailyCapError();
  const toAddress = storedRecipient(p.to_email);
  if (!toAddress) throw httpError('Add a valid "To" email before sending.', 400);
  const which = heldFollowupWhich(p);
  if (!which) throw httpError(SEND_AS_NEW_EMPTY, 409);
  // A new email. Strip every leading Re: (any case, repeated, with the
  // whitespace around it). Do not add one. A normal follow-up still does.
  const subject = subjectForNewEmail(p.subject);
  if (!subject) throw httpError(SEND_AS_NEW_NO_SUBJECT, 409);
  const heldBack = await explicitSendHoldError();
  if (heldBack) throw httpError(heldBack, 409);
  const gate = await recheckLead(p.prospect_id);
  const block = leadBlocksSend(gate);
  if (block) throw leadBlockError(p, gate, block);
  return { fromAddress, toAddress, which, subject };
}

// Leading "Re:" only, any case, repeated, with whitespace around the marker.
// "Real heating" and "Reply by Friday" are not reply markers.
function subjectForNewEmail(subject) {
  let text = String(subject == null ? '' : subject).trim();
  while (/^re\s*:/i.test(text)) text = text.replace(/^re\s*:/i, '').trim();
  return text;
}

// A new message. No Gmail threadId, no In-Reply-To, no References, and no
// "Re:" subject. The body is the held follow-up (renderMessage), one
// text/plain part, base64, with the standard footer.
function unthreadedFollowupMail(p, which, fromAddress, toAddress, subject) {
  return {
    from: { name: SENDER.name, address: fromAddress },
    to: envelopeTo(p.to_name, toAddress),
    subject,
    text: renderMessage(p, which),
    textEncoding: OUTREACH_TEXT_ENCODING,
    headers: { 'List-Unsubscribe': listUnsubscribe(fromAddress) },
  };
}

// One claim. A second request finds the key set, or the row already sent,
// and does not mail. The row stays manual_review until the success write.
async function claimSendAsNew(proposalId) {
  return withClient('send-as-new', async (db) => {
    await db.query('BEGIN');
    try {
      const found = await db.query('SELECT prospect_id FROM proposals WHERE id = $1', [proposalId]);
      if (!found.rows.length) throw httpError('Not found', 404);
      const prospectId = found.rows[0].prospect_id;
      await db.query('SELECT id FROM prospects WHERE id = $1 FOR UPDATE', [prospectId]);
      await afterLeadLock(prospectId);
      const { rows } = await db.query(
        `SELECT pr.*, p.company, p.stage, p.do_not_contact, p.archived_at
           FROM proposals pr
           JOIN prospects p ON p.id = pr.prospect_id
          WHERE pr.id = $1
          FOR UPDATE OF pr`,
        [proposalId]);
      const p = rows[0];
      if (!p) throw httpError('Not found', 404);
      if (p.status !== MANUAL_REVIEW_STATUS || p.stop_reason !== STALE_MAILBOX_REASON) {
        throw httpError(SEND_AS_NEW_INELIGIBLE, 409);
      }
      // Same predicate as the claim UPDATE. The UPDATE is what loses a race.
      // This read only chooses the 409 text before that update.
      if (p.send_attempt_key) throw httpError('Already sending.', 409);
      const ready = await assertSendAsNewReady(p);
      const key = crypto.randomBytes(16).toString('hex');
      const claim = await db.query(
        `UPDATE proposals
            SET send_attempt_key = $2, send_attempted_at = NOW()
          WHERE id = $1
            AND status = 'manual_review'
            AND stop_reason = $3
            AND send_attempt_key IS NULL
          RETURNING id`,
        [p.id, key, STALE_MAILBOX_REASON]);
      if (!claim.rows.length) throw httpError('Already sending.', 409);
      await db.query('COMMIT');
      return { row: p, key, ...ready };
    } catch (err) {
      await db.query('ROLLBACK').catch(() => {});
      throw err;
    }
  });
}

async function releaseSendAsNewClaim(id, key) {
  const res = await pool.query(
    `UPDATE proposals
        SET send_attempt_key = NULL, send_attempted_at = NULL
      WHERE id = $1 AND send_attempt_key = $2
        AND status = 'manual_review'
        AND stop_reason = $3`,
    [id, key, STALE_MAILBOX_REASON]);
  if (!res.rowCount) console.error(`[send] send-as-new release matched 0 rows for #${id}`);
  return res.rowCount;
}

async function markSendAsNewUncertain(id, key) {
  const res = await pool.query(
    `UPDATE proposals
        SET status = 'stopped', stop_reason = $2, error = $2, send_attempt_key = NULL
      WHERE id = $1 AND send_attempt_key = $3 AND status = 'manual_review'
      RETURNING id`,
    [id, MANUAL_REVIEW, key]);
  if (!res.rowCount) console.error(`[send] send-as-new manual review matched 0 rows for #${id}`);
  else console.error(`[send] send-as-new for #${id} needs manual review: outcome uncertain`);
  return res.rowCount;
}

// The sweep does not send while a scan is running or the last check was not
// caught up (holdFollowups), or while followups.halted is set. Same texts.
function inboxFollowupsHeld() {
  if (checking) return holdFollowups(inboxScanBlocked());
  if (consecutiveHolds > 0) return holdFollowups({ caught_up: false });
  return false;
}

function haltBlockText(halt) {
  if (!halt) return null;
  return HALT_REASON[halt.cause] || HALT_REASON.other;
}

async function explicitSendHoldError() {
  if (inboxFollowupsHeld()) return INBOX_HOLD_TEXT;
  return haltBlockText(haltView(await loadHalt()));
}

// Days between follow-up 1 and follow-up 2. The first send schedules those
// from cfg.FOLLOWUP_DAYS (day 3 and day 10 by default). The gap is that
// same pair, not a second copy of the number.
function followupStepGapDays() {
  const days = cfg.FOLLOWUP_DAYS;
  const first = Number(days && days[0]);
  const second = Number(days && days[1]);
  if (!Number.isFinite(first) || !Number.isFinite(second)) return 0;
  return Math.max(0, second - first);
}

async function writeSendAsNewSuccess(p, which, key, fromAddress, info, subject) {
  const sentColumn = followupSentColumn(which);
  const bumpNext = which === 'followup1';
  return pool.query(
    `UPDATE proposals
        SET status = 'sent',
            sender_email = $3,
            message_id = $4,
            thread_id = $5,
            subject = $7,
            ${sentColumn} = NOW(),
            followup2_due_at = CASE
              WHEN $8::boolean
               AND followup2_sent_at IS NULL
               AND followup2_due_at IS NOT NULL
              THEN GREATEST(followup2_due_at, NOW() + make_interval(days => $9::int))
              ELSE followup2_due_at
            END,
            stop_reason = NULL,
            error = NULL,
            send_attempt_key = NULL,
            send_attempted_at = NULL,
            followup_argument_attempts = 0,
            followup_transient_attempts = 0,
            first_transient_at = NULL,
            next_retry_at = NULL
      WHERE id = $1
        AND send_attempt_key = $2
        AND status = 'manual_review'
        AND stop_reason = $6
      RETURNING *`,
    [p.id, key, fromAddress, info.messageId || null, info.threadId || null, STALE_MAILBOX_REASON, subject, bumpNext, followupStepGapDays()]);
}

// The mail already went out and the success write did not match. Do not leave
// a sent row whose follow-up the sweep would send again. Do not overwrite a
// stop or a reply: those statuses are already out of the sweep.
async function sealUnrecordedSend(id, which) {
  const sentColumn = followupSentColumn(which);
  const bumpNext = which === 'followup1';
  await pool.query(
    `UPDATE proposals
        SET ${sentColumn} = NOW(),
            followup2_due_at = CASE
              WHEN $2::boolean
               AND followup2_sent_at IS NULL
               AND followup2_due_at IS NOT NULL
              THEN GREATEST(followup2_due_at, NOW() + make_interval(days => $3::int))
              ELSE followup2_due_at
            END
      WHERE id = $1 AND status = 'sent' AND ${sentColumn} IS NULL`,
    [id, bumpNext, followupStepGapDays()]);
  await pool.query(
    `UPDATE proposals
        SET status = 'stopped', stop_reason = $2, error = $2, send_attempt_key = NULL
      WHERE id = $1 AND status = 'manual_review'`,
    [id, MANUAL_REVIEW]);
}

// Explicit send of one held follow-up as a brand-new email. Not used by
// sendDueFollowups, senderTick, or checkInbox. A refusal leaves the hold
// in place. Two overlapping calls mail once: the claim is a single update
// that requires the key to be null.
async function sendAsNewEmail(proposalId) {
  const claimed = await claimSendAsNew(proposalId);
  const { row, key, which, fromAddress, toAddress, subject } = claimed;
  let mailed = false;
  try {
    const heldBack = await explicitSendHoldError();
    if (heldBack) throw httpError(heldBack, 409);
    if (!inSendWindow()) throw httpError(SEND_AS_NEW_WINDOW, 409);
    if (await sentToday() >= cfg.SEND_DAILY_LIMIT) throw dailyCapError();
    await attachPrototypeUrl(row);
    const mail = unthreadedFollowupMail(row, which, fromAddress, toAddress, subject);
    if (beforePrepare) await beforePrepare();
    const prepared = await prepareOutgoing(mail);
    const gate = await recheckLead(row.prospect_id);
    const block = leadBlocksSend(gate);
    if (block) throw leadBlockError(row, gate, block);
    const info = await prepared.send();
    mailed = true;
    if (failNextPostSend) {
      failNextPostSend = false;
      const fault = new Error('post-send write failed');
      fault.code = 'POST_SEND_WRITE';
      throw fault;
    }
    const wrote = await writeSendAsNewSuccess(row, which, key, fromAddress, info || {}, subject);
    if (!wrote.rowCount) {
      await markSendAsNewUncertain(row.id, key);
      await sealUnrecordedSend(row.id, which);
      const settled = httpError(MANUAL_REVIEW, 409);
      settled.sendAsNewSettled = true;
      throw settled;
    }
    if (info && typeof info.id === 'string') {
      try { await gmail.markScanned([{ id: info.id, box: 'sent' }]); }
      catch (err) { console.error('[gmail] could not record sent id:', err && err.code || 'error'); }
    }
    await clearSenderAlert();
    await pool.query(`UPDATE prospects SET last_contacted_at = NOW() WHERE id = $1`, [row.prospect_id]);
    const label = which === 'followup1' ? 'follow-up 1' : 'follow-up 2 (last)';
    await logActivity(row.prospect_id, 'email', `Sent ${label} as a new email to ${toAddress}.`);
    return wrote.rows[0];
  } catch (err) {
    if (err && err.sendAsNewSettled) throw err;
    if (mailed || uncertainSend(err)) {
      console.error(`[send] send-as-new for #${row.id} needs manual review: ${err && err.code || 'uncertain'}`);
      await markSendAsNewUncertain(row.id, key);
      await sealUnrecordedSend(row.id, which);
      throw httpError(MANUAL_REVIEW, 409);
    }
    await releaseSendAsNewClaim(row.id, key);
    if (err && err.status) throw err;
    console.error(`[send] send-as-new for #${row.id} did not send: ${err && err.code || 'error'}`);
    throw httpError(publicSendFailure(err), 502);
  }
}

/** Send any follow-ups that are due. Called every 15 minutes and from check-inbox. */
async function sendDueFollowups(deferProspectIds) {
  // The lock is session-level. Acquire and release it on the same client.
  // pool.query would check the lock out on one connection and unlock on another.
  // A terminated backend emits 'error'. Without a listener that crashes the
  // process. A failed unlock destroys the client so the lock cannot stay on a
  // pooled session.
  const client = await pool.connect();
  let held = false;
  let failed = null;
  const onError = (err) => {
    failed = err || new Error('follow-up sweep client error');
    console.error(`[send] follow-up sweep client error: ${err && err.code || 'error'}`);
  };
  client.on('error', onError);
  try {
    const locked = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS ok', [FOLLOWUP_SWEEP_LOCK]);
    held = !!(locked.rows[0] && locked.rows[0].ok);
    if (!held) return { sent: 0, skipped: true };
    return await sendDueFollowupsLocked(deferProspectIds);
  } finally {
    if (held && !failed) {
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [FOLLOWUP_SWEEP_LOCK]);
      } catch (err) {
        failed = err || new Error('follow-up sweep unlock failed');
        console.error(`[send] follow-up sweep unlock failed: ${err && err.code || 'error'}`);
      }
    }
    client.removeListener('error', onError);
    if (failed) client.release(failed instanceof Error ? failed : new Error('follow-up sweep client failed'));
    else client.release();
  }
}

async function sendDueFollowupsLocked(deferProspectIds) {
  const deferLeads = new Set(deferProspectIds || []);
  await recoverStaleSending();
  await reapExpiredFollowupLeases();
  const rows = await loadDueFollowups();
  const ready = [];
  // Stop a sequence with no usable address before the mail and send-window
  // gate. Otherwise a row stays due all weekend, and whenever Gmail is unset.
  for (const p of rows) {
    try {
      // A sequence created before the name gate can still be due. Skip it
      // without claiming the row or calling the transport. The log has no name,
      // address, or id.
      if (isPestCompanyName(p.company)) {
        console.error('[send] skipped follow-up: company name matches pest control');
        continue;
      }
      if (isArchivedLead(p)) {
        console.error('[send] skipped follow-up: lead is archived');
        continue;
      }
      if (await stopUnusableRecipient(p)) continue;
      ready.push(p);
    } catch (err) {
      logFollowupSkip(p, err);
    }
  }
  const senderAddress = await getSenderAddress();
  // No mailbox: do not send and do not flag. The address may come back on
  // the next tick. A stale flag needs a current address to compare against.
  if (!(await mailMode()) || !SENDER.address || !inSendWindow() || !senderAddress) return { sent: 0 };
  let sent = 0;
  let halted = false;
  for (const p of ready) {
    try {
      if (deferLeads.has(p.prospect_id)) continue;
      if (p.do_not_contact || ACTIVE_STAGES_TO_STOP.includes(p.stage)) {
        await stopSequence(p.id, p.do_not_contact ? 'Lead is do-not-contact' : `Lead moved to ${p.stage}`);
        continue;
      }
      // Unknown or a different mailbox. Do not pass that threadId, and do
      // not send the follow-up. This does not use a daily-cap slot.
      // manual_review rows are not in this list. sendAsNewEmail is not called.
      if (!sameSenderAddress(p.sender_email, senderAddress)) {
        await flagStaleMailbox(p);
        continue;
      }
      if (await sentToday() >= cfg.SEND_DAILY_LIMIT) break;
      if (await stopUnusableRecipient(p)) continue;
      const which = p.followup1_sent_at ? 'followup2' : 'followup1';
      const sentColumn = followupSentColumn(which);
      const toAddress = storedRecipient(p.to_email);
      if (!toAddress) {
        await stopUnusableRecipient(p);
        continue;
      }
      const aged = await pool.query(
        `UPDATE proposals
            SET status = $2, stop_reason = $3, error = $3, next_retry_at = NULL
          WHERE id = $1 AND status = 'sent' AND send_attempt_key IS NULL
            AND first_transient_at IS NOT NULL
            AND first_transient_at <= NOW() - INTERVAL '72 hours'
          RETURNING id`,
        [p.id, MANUAL_REVIEW_STATUS, TRANSIENT_MAX_AGE]);
      if (aged.rowCount) {
        console.error(`[send] follow-up for #${p.id} reached transient_max_age`);
        continue;
      }
      if (beforeFollowupClaim) await beforeFollowupClaim(p);
      const attemptKey = await claimFollowupSend(p, sentColumn);
      if (!attemptKey) {
        const fresh = await reloadFollowup(p.id);
        if (fresh && fresh.send_attempt_key) continue;
        if (fresh && (fresh.do_not_contact || ACTIVE_STAGES_TO_STOP.includes(fresh.stage))) {
          await stopSequence(p.id, fresh.do_not_contact ? 'Lead is do-not-contact' : `Lead moved to ${fresh.stage}`);
        }
        continue;
      }
      let mailed = false;
      let stopSweep = false;
      try {
        await attachPrototypeUrl(p);
        const mail = {
          threadId: p.thread_id || undefined,
          from: { name: SENDER.name, address: senderAddress },
          to: envelopeTo(p.to_name, toAddress),
          subject: /^re:/i.test(p.subject) ? p.subject : `Re: ${p.subject}`,
          text: renderMessage(p, which),
          textEncoding: OUTREACH_TEXT_ENCODING,
          inReplyTo: p.message_id || undefined,
          references: p.message_id ? [p.message_id] : undefined,
          headers: { 'List-Unsubscribe': listUnsubscribe(senderAddress) },
        };
        const prepared = await prepareOutgoing(mail);
        const gate = await recheckLead(p.prospect_id);
        const block = leadBlocksSend(gate);
        if (block) {
          await releaseOwnedClaim(p.id, sentColumn, attemptKey);
          if (block === 'do_not_contact' || block === 'stage') {
            await stopSequence(p.id, block === 'do_not_contact' ? 'Lead is do-not-contact' : `Lead moved to ${gate.stage}`);
          }
          continue;
        }
        const info = await prepared.send();
        mailed = true;
        if (failNextPostSend) {
          failNextPostSend = false;
          const fault = new Error('post-send write failed');
          fault.code = 'POST_SEND_WRITE';
          throw fault;
        }
        const wrote = await pool.query(
          `UPDATE proposals
              SET ${sentColumn} = NOW(), error = NULL, followup_argument_attempts = 0, send_attempt_key = NULL,
                  followup_transient_attempts = 0, first_transient_at = NULL, next_retry_at = NULL
            WHERE id = $1 AND status = 'sent' AND send_attempt_key = $2
            RETURNING id`,
          [p.id, attemptKey]);
        if (!wrote.rowCount) {
          console.error(`[send] follow-up success write matched 0 rows for #${p.id}`);
          await markManualReview(p.id, sentColumn, attemptKey);
        } else {
          sent++;
          // #125: the inbox check reads each Gmail message once. Our own
          // follow-up is recorded so the Sent scan does not spend a read on it.
          if (info && typeof info.id === 'string') {
            try { await gmail.markScanned([{ id: info.id, box: 'sent' }]); }
            catch (err) { console.error('[gmail] could not record sent id:', err && err.code || 'error'); }
          }
          await clearSenderAlert();
          await pool.query(`UPDATE prospects SET last_contacted_at = NOW() WHERE id = $1`, [p.prospect_id]);
          await logActivity(p.prospect_id, 'email', `Sent ${which === 'followup1' ? 'follow-up 1' : 'follow-up 2 (last)'} to ${toAddress}.`);
        }
      } catch (err) {
        if (mailed || uncertainSend(err)) {
          await markManualReview(p.id, sentColumn, attemptKey);
        } else if (isPermanentFollowupError(err)) {
          const reason = permanentFollowupReason(err);
          const stopped = await pool.query(
            `UPDATE proposals
                SET status = 'stopped', stop_reason = $2, error = $2, ${sentColumn} = NULL, send_attempt_key = NULL
              WHERE id = $1 AND send_attempt_key = $3 AND status IN ('sent', 'sending')
              RETURNING id`,
            [p.id, reason, attemptKey]);
          if (!stopped.rowCount) console.error(`[send] follow-up stop matched 0 rows for #${p.id}`);
          else console.info(`[send] stopped follow-up for #${p.id}: ${reason}`);
        } else {
          const klass = classifyFollowupError(err);
          if (klass.sweep) {
            const released = await pool.query(
              `UPDATE proposals
                  SET send_attempt_key = NULL, ${sentColumn} = NULL, error = $2
                WHERE id = $1 AND send_attempt_key = $3
                RETURNING id`,
              [p.id, `Follow-up will retry: ${klass.label}`, attemptKey]);
            if (!released.rowCount) console.error(`[send] follow-up release matched 0 rows for #${p.id}`);
            await recordHalt(klass, err);
            stopSweep = true;
            halted = true;
          } else if (isOutageClass(klass)) {
            const agedNow = await pool.query(
              `UPDATE proposals
                  SET status = $2, stop_reason = $3, error = $3, send_attempt_key = NULL,
                      ${sentColumn} = NULL, next_retry_at = NULL
                WHERE id = $1 AND send_attempt_key = $4
                  AND first_transient_at IS NOT NULL
                  AND first_transient_at <= NOW() - INTERVAL '72 hours'
                RETURNING id`,
              [p.id, MANUAL_REVIEW_STATUS, TRANSIENT_MAX_AGE, attemptKey]);
            if (agedNow.rowCount) console.error(`[send] follow-up for #${p.id} reached transient_max_age`);
            else await recordOutage(p, sentColumn, attemptKey, klass);
          } else {
            await recordTransient(p, sentColumn, klass, attemptKey);
          }
          // #125: Gmail's per-minute quota is used up, so every other send
          // this minute fails the same way. Stop here; the rest stay due.
          // err.quota is set by the Gmail wrapper (gmail.js isQuotaError) on
          // every real Gmail API quota answer.
          if (err && err.quota === true) {
            console.error('[send] Gmail quota used up for this minute; remaining follow-ups wait for the next check');
            stopSweep = true;
          }
        }
      }
      if (stopSweep) break;
    } catch (err) {
      logFollowupSkip(p, err);
    }
  }
  const openHalt = await loadHalt();
  if (!halted && openHalt && openHalt.error_class === 'sender') {
    // verify() does not try the from-address. A sender halt stays until a real
    // send succeeds, or the sending address changes.
    if (await senderIdentityChanged(openHalt)) await clearSenderAlert();
  } else if (!halted && await credentialsPass()) {
    await clearSenderAlert();
  }
  // Sequences with no reply two weeks after the last follow-up are finished.
  // Archived leads stay sent. This update does not write their status or
  // next_action.
  const done = await pool.query(
    `UPDATE proposals pr
        SET status = 'finished', stop_reason = 'No reply after the follow-ups'
       FROM prospects p
      WHERE pr.prospect_id = p.id
        AND p.archived_at IS NULL
        AND pr.status = 'sent'
        AND COALESCE(pr.followup2_sent_at, pr.followup1_sent_at, pr.sent_at) < NOW() - INTERVAL '14 days'
        AND (pr.followup2_due_at IS NULL OR pr.followup2_sent_at IS NOT NULL)
        AND (pr.followup1_due_at IS NULL OR pr.followup1_sent_at IS NOT NULL)
      RETURNING pr.prospect_id`);
  for (const r of done.rows) {
    await pool.query(`UPDATE prospects SET next_action = COALESCE(NULLIF(next_action, ''), 'No reply to emails — try a call'),
                             next_action_at = COALESCE(next_action_at, CURRENT_DATE) WHERE id = $1`, [r.prospect_id]);
  }
  return { sent, finished: done.rowCount };
}

// ─── Inbox watching ───────────────────────────────────────────────────────
// Out-of-office and other automatic replies: never stop a sequence for these.
const AUTO_SUBJECT = /^\s*(automatic reply|auto(matic)?[- ]?(reply|response)|out of (the )?office|ooo\b|away from (the )?office|on vacation)/i;
const OPT_OUT = /\b(unsubscribe|remove me|take me off|stop (emailing|contacting)|no thanks|not interested|do not (email|contact)|don'?t (email|contact))\b/i;

function domainOf(email) { return String(email || '').split('@')[1]?.toLowerCase() || ''; }

/** Decide what an incoming message means for an active proposal (pure, testable). */
function classifyMessage(msg, p) {
  const from = (msg.from || '').toLowerCase();
  const to = p.to_email.toLowerCase();
  const text = (msg.text || '').slice(0, 20000);
  const textLower = text.toLowerCase();
  const refs = [msg.inReplyTo, ...(msg.references || [])].filter(Boolean).map(s => s.toLowerCase());
  const threaded = (p.message_id && refs.includes(p.message_id.toLowerCase())) ||
                   (!!p.thread_id && !!msg.threadId && msg.threadId === p.thread_id);

  if (/mailer-daemon|postmaster|mail delivery subsystem/i.test(from + ' ' + (msg.subject || '')) && (textLower.includes(to) || threaded)) {
    return { kind: 'bounced' };
  }
  if (/calendly\.com/.test(from) && textLower.includes(to)) return { kind: 'booked' };

  const dom = domainOf(to);
  const sameSender = from === to || (dom && !GENERIC_DOMAINS.includes(dom) && domainOf(from) === dom);
  if ((sameSender || threaded) && (msg.auto || AUTO_SUBJECT.test(msg.subject || ''))) return { kind: 'auto' };
  if (sameSender || threaded) {
    const fresh = text.split(/\n\s*On .{5,200}wrote:|\n-{2,}\s*Original Message|\n>/)[0];
    return { kind: OPT_OUT.test(fresh) || /^\s*(stop|unsubscribe)\s*$/im.test(fresh) || /unsubscribe/i.test(msg.subject || '') ? 'opted_out' : 'replied',
             snippet: fresh.replace(/\s+/g, ' ').trim().slice(0, 240) };
  }
  return null;
}

async function applyOutcome(p, outcome, msg) {
  await applyOutcomeEffects(p, outcome, msg);
  // Keep the whole message and open an inbox item (Claude reads it and drafts a reply).
  try {
    await require('./inbox').recordInbound(p, outcome.kind, { ...msg, auto: msg.auto || outcome.kind === 'auto' });
  } catch (err) {
    console.error('[inbox] could not record message:', err.message);
  }
}

async function applyOutcomeEffects(p, outcome, msg) {
  const { kind, snippet } = outcome;
  if (kind === 'auto') {
    await logActivity(p.prospect_id, 'email', 'Got an automatic reply (out of office). Follow-ups keep running.');
    return;
  }
  if (kind === 'bounced') {
    await stopSequence(p.id, `Bounced: ${p.to_email} did not accept the message`, 'bounced');
    await pool.query(`UPDATE prospects SET email = NULL WHERE id = $1 AND email = $2`, [p.prospect_id, p.to_email]);
    await logActivity(p.prospect_id, 'note', `Proposal email to ${p.to_email} bounced. Follow-ups stopped; find another address or call.`);
    return;
  }
  if (kind === 'opted_out') {
    await markOptOut(p.prospect_id, p.id);
    await logActivity(p.prospect_id, 'email', `Replied asking not to be contacted${snippet ? `: "${snippet}"` : ''}. Marked do-not-contact.`);
    return;
  }
  const reason = kind === 'booked' ? 'Booked a call on Calendly' : 'They replied';
  await pool.query(`UPDATE proposals SET status = 'replied', replied_at = $2, stop_reason = $3 WHERE id = $1 AND status IN ('sent', 'manual_review')`,
    [p.id, msg.date || new Date(), reason]);
  await pool.query(
    `UPDATE prospects SET stage = CASE WHEN stage IN ('found', 'contacted') THEN 'responded' ELSE stage END,
            next_action = $2, next_action_at = CURRENT_DATE WHERE id = $1`,
    [p.prospect_id, kind === 'booked' ? 'Prep for the consultation call' : 'Reply to their email']);
  if (['found', 'contacted'].includes(p.stage)) await logActivity(p.prospect_id, 'stage_change', `${p.stage} → responded`);
  await logActivity(p.prospect_id, 'email', kind === 'booked' ? 'Booked a consultation on Calendly. Follow-ups stopped.'
    : `Replied to the proposal email${snippet ? `: "${snippet}"` : ''}. Follow-ups stopped.`);
}

// Pull inbox messages since a date: Gmail API when connected, else IMAP.
async function fetchInbox(since) {
  if ((await mailMode()) === 'gmail_api') return gmail.inboxSince(since);
  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const imap = new ImapFlow({
    host: 'imap.gmail.com', port: 993, secure: true, logger: false,
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
  });
  const out = [];
  try {
    await imap.connect();
    const lock = await imap.getMailboxLock('INBOX');
    try {
      const uids = await imap.search({ since }, { uid: true });
      const recent = (uids || []).slice(-400);
      if (recent.length) {
        for await (const m of imap.fetch(recent, { uid: true, envelope: true, source: true }, { uid: true })) {
          let parsed;
          try { parsed = await simpleParser(m.source, { skipHtmlToText: false, skipImageLinks: true }); } catch { continue; }
          out.push({
            from: (m.envelope?.from?.[0]?.address || '').toLowerCase(), subject: m.envelope?.subject || '',
            date: m.envelope?.date ? new Date(m.envelope.date) : null,
            inReplyTo: parsed.inReplyTo || '', references: [].concat(parsed.references || []), text: parsed.text || '',
          });
        }
      }
    } finally { lock.release(); }
    await imap.logout();
  } catch (err) {
    try { await imap.close(); } catch { /* already closed */ }
    throw err;
  }
  return out;
}

// Sent proposals, including archived leads. Opt-outs and bounces are still
// recorded while a lead is archived. A reply or booking is not: that would
// write status and next_action, which stay with the finisher and the send path.
async function inboxCandidates() {
  const { rows } = await pool.query(
    `SELECT pr.*, p.stage, p.archived_at, p.company, p.do_not_contact
       FROM proposals pr JOIN prospects p ON p.id = pr.prospect_id
      WHERE (pr.status = 'sent' OR (pr.status = 'manual_review' AND pr.stop_reason = 'Needs manual review: this follow-up was started from another mailbox'))
        AND pr.to_email IS NOT NULL`);
  return rows;
}

// Proposals already in a conversation (they replied before). New messages in
// those threads go to the inbox too, without touching the proposal's status.
async function conversationCandidates() {
  const { rows } = await pool.query(
    `SELECT pr.*, p.stage, p.archived_at, p.company, p.do_not_contact
       FROM proposals pr JOIN prospects p ON p.id = pr.prospect_id
      WHERE pr.status = 'replied' AND pr.to_email IS NOT NULL AND p.archived_at IS NULL
        AND COALESCE(pr.replied_at, pr.sent_at) > NOW() - INTERVAL '60 days'`);
  return rows;
}

// A later message from someone already in a conversation.
async function applyFollowOn(p, outcome, msg) {
  const inbox = require('./inbox');
  if (await inbox.alreadyRecorded(msg)) return false;
  if (outcome.kind === 'opted_out') {
    await markOptOut(p.prospect_id, p.id);
    await logActivity(p.prospect_id, 'email', 'Asked not to be contacted. Marked do-not-contact.');
  } else if (outcome.kind === 'replied' || outcome.kind === 'booked') {
    await pool.query(`UPDATE prospects SET next_action = $2, next_action_at = CURRENT_DATE WHERE id = $1`,
      [p.prospect_id, outcome.kind === 'booked' ? 'Prep for the consultation call' : 'Reply to their email']);
    await logActivity(p.prospect_id, 'email', outcome.kind === 'booked' ? 'Booked a consultation on Calendly.'
      : `Wrote back${outcome.snippet ? `: "${outcome.snippet}"` : ''}.`);
  }
  const item = await inbox.recordInbound(p, outcome.kind, { ...msg, auto: msg.auto || outcome.kind === 'auto' });
  return !!item;
}

function collectFollowOns(rows, messages, taken, selfAddress) {
  const out = [];
  for (const msg of messages) {
    if (taken.has(msg) || sameSenderAddress(msg.from, selfAddress)) continue;
    for (const p of rows) {
      if (msg.date && p.sent_at && msg.date < new Date(p.sent_at)) continue;
      const outcome = classifyMessage(msg, p);
      if (!outcome || outcome.kind === 'bounced') continue;
      out.push([p, outcome, msg]);
      break;
    }
  }
  return out;
}

function keepInboxOutcome(row, outcome) {
  if (!outcome) return false;
  if (!isArchivedLead(row)) return true;
  return outcome.kind === 'opted_out' || outcome.kind === 'bounced';
}

function collectInboxOutcomes(rows, messages, selfAddress) {
  const outcomes = [];
  for (const msg of messages) {
    // Only the connected mailbox is "us". A message from the previous
    // sending address is not skipped: it is not this account's own send.
    if (sameSenderAddress(msg.from, selfAddress)) continue;
    for (const p of rows) {
      if (p._done || (msg.date && p.sent_at && msg.date < new Date(p.sent_at))) continue;
      const outcome = classifyMessage(msg, p);
      if (!keepInboxOutcome(p, outcome)) continue;
      p._done = true;
      outcomes.push([p, outcome, msg]);
    }
  }
  return outcomes;
}

async function applyInboxMessages(messages) {
  const rows = await inboxCandidates();
  const convo = await conversationCandidates();
  const selfAddress = await getSenderAddress();
  const outcomes = collectInboxOutcomes(rows, messages, selfAddress);
  for (const [p, o, msg] of outcomes) await applyOutcome(p, o, msg);
  const taken = new Set(outcomes.map(([, , m]) => m));
  let followOns = 0;
  for (const [p, o, msg] of collectFollowOns(convo, messages, taken, selfAddress)) if (await applyFollowOn(p, o, msg)) followOns++;
  require('./inbox').kick();
  return { checked: messages.length, matched: outcomes.length, follow_ons: followOns };
}

// A Sent id stays unread only while its proposal thread can still grow an
// open inbox item: the latest inbound has no item yet, or that item is still
// triaging, waiting to be rewritten (rewrite_queued, also what a restart
// leaves a cut-off rewrite as), rewriting, or sending. sent, handled, and
// discarded are finished, so the id is marked read and other follow-ups are
// not held.
// Triage is kicked when an inbound item is queued. Let a fast failure finish
// before the Sent folder is applied, so it cannot overwrite "handled". A slow
// triage is left for the next check; the Sent id stays unread until then.
async function settleNewInboxItems() {
  const deadline = Date.now() + 50;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(
      `SELECT 1 FROM inbox_items WHERE status IN ('queued', 'triaging') LIMIT 1`);
    if (!rows.length) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function sameMailId(a, b) {
  const norm = (s) => String(s || '').replace(/[<>]/g, '').trim().toLowerCase();
  const left = norm(a);
  return left !== '' && left === norm(b);
}

const ITEM_STILL_FORMING = new Set(['triaging', 'rewrite_queued', 'rewriting', 'sending']);

async function sentIdsToScan(messages, scannedIds) {
  const leave = new Set();
  const deferProspectIds = [];
  for (const msg of messages) {
    if (!msg || !msg.id || !msg.threadId) continue;
    const row = await pool.query(
      `SELECT
         EXISTS (SELECT 1 FROM proposals WHERE thread_id = $1) AS proposal,
         (SELECT message_id FROM proposals WHERE thread_id = $1 ORDER BY id LIMIT 1) AS proposal_message_id,
         (SELECT prospect_id FROM proposals WHERE thread_id = $1 ORDER BY id LIMIT 1) AS prospect_id,
         (SELECT MAX(received_at) FROM inbox_messages WHERE thread_id = $1) AS last_at,
         (
           SELECT i.status
             FROM inbox_messages m
             LEFT JOIN inbox_items i ON i.message_id = m.id
            WHERE m.thread_id = $1 AND m.direction = 'in'
            ORDER BY m.received_at DESC, m.id DESC
            LIMIT 1
         ) AS latest_status`,
      [msg.threadId]);
    const info = row.rows[0];
    if (!info || !info.proposal) continue;
    if (sameMailId(msg.messageIdHeader, info.proposal_message_id)) continue;
    if (!(info.last_at && msg.date && new Date(msg.date) > new Date(info.last_at))) continue;
    // No inbox item yet, or the latest one is still being triaged, rewritten, or sent.
    // That waits on this lead only. A sent, handled, or discarded item is finished.
    if (!info.latest_status || ITEM_STILL_FORMING.has(info.latest_status)) {
      leave.add(msg.id);
      if (info.prospect_id != null) deferProspectIds.push(info.prospect_id);
    }
  }
  return {
    keep: (scannedIds || []).filter(id => !leave.has(id)),
    deferProspectIds,
  };
}

function inboxScanBlocked() {
  if (!checking) return null;
  const hung = gmail.clockNow() - scanStartedAt >= SCAN_TIMEOUT_MS;
  return { checked: 0, caught_up: false, scanning: true, hung };
}

/** Look through the inbox for replies, bookings, bounces and opt-outs.
 *  caught_up is true only when this scan finished and both the inbox and
 *  the sent folder were covered. A scan that is still running, hung, or
 *  threw is not caught up. Unread ids, a failed full read, a short list,
 *  or a sent-scan error keep follow-ups held. */
async function checkInbox() {
  const blocked = inboxScanBlocked();
  if (blocked) return blocked;
  const mode = await mailMode();
  if (!mode || mode === 'test') return { checked: 0, caught_up: true };
  const active = await inboxCandidates();
  const convo = await conversationCandidates();
  if (!active.length && !convo.length) return { checked: 0, caught_up: true };
  checking = true;
  scanStartedAt = gmail.clockNow();
  const gmailApi = mode === 'gmail_api';
  let messages = [];
  let outcomes = [];
  let followOns = [];
  let sentHandled = 0;
  let sentResult = null;
  let caughtUp = true;
  let backlog = 0;
  let deferProspectIds = [];
  const scanned = [];
  let recorded = 0;
  let setupErr = null;
  try {
    try {
      const since = new Date(Math.min(...[...active, ...convo].map(p => new Date(p.sent_at).getTime())) - 86400000);
      if (gmailApi) {
        const budget = gmail.minuteReadBudget();
        const inbox = await gmail.scanInbox(since, budget);
        messages = inbox.messages;
        backlog = inbox.backlog;
        scanned.push(...inbox.scanned.map(id => ({ id, box: 'inbox' })));
        if (!inbox.complete || budget.quotaHit || inbox.readFailed) caughtUp = false;
        try {
          sentResult = await gmail.scanSent(since, budget);
          if (!sentResult.complete || budget.quotaHit || sentResult.readFailed) caughtUp = false;
        } catch (err) {
          console.error('[inbox] sent check failed:', err.message);
          if (err && err.setup) setupErr = err;
          caughtUp = false;
        }
      } else {
        messages = await fetchInbox(since);
      }
      const selfAddress = await getSenderAddress();
      outcomes = collectInboxOutcomes(active, messages, selfAddress);
      const taken = new Set(outcomes.map(([, , m]) => m));
      followOns = collectFollowOns(convo, messages, taken, selfAddress);
    } catch (err) {
      console.error('[inbox] ✗ check failed:', err.message);
      if (err && err.setup) setupErr = err;
      caughtUp = false;
    }
    // Inbox outcomes first, so a reply that arrives in this same check has an
    // inbox item before the Sent folder is applied. Main re-read Sent next
    // time; a scanned id would not be read again.
    for (const [p, o, msg] of outcomes) await applyOutcome(p, o, msg);
    for (const [p, o, msg] of followOns) if (await applyFollowOn(p, o, msg)) recorded++;
    await settleNewInboxItems();
    if (sentResult) {
      const newestFirst = sentResult.order === 'newest'
        ? sentResult.messages.slice()
        : sentResult.messages.slice().reverse();
      let sentApplied = false;
      try {
        sentHandled = await require('./inbox').applySentMessages(newestFirst);
        sentApplied = true;
      } catch (err) {
        console.error('[inbox] sent check failed:', err.message);
        caughtUp = false;
      }
      // A failed apply records no Sent id, so the next check reads them again.
      if (sentApplied) {
        const decision = await sentIdsToScan(newestFirst, sentResult.scanned);
        deferProspectIds = decision.deferProspectIds;
        scanned.push(...decision.keep.map(id => ({ id, box: 'sent' })));
      }
    }
    if (gmailApi) {
      // Only after the outcomes above are applied, so a crash re-reads them.
      try { await gmail.markScanned(scanned); await gmail.purgeScanned(); }
      catch (err) { console.error('[inbox] could not record scanned messages:', err.message); }
      console.log(`[inbox] read ${messages.length} new message(s)${backlog ? `, ${backlog} left for the next check` : ''}`);
    }
    require('./inbox').kick();
    // A Gmail sign-in or setup failure (#120) goes back to the caller with its
    // fixed sentence once what was read is recorded. The cron and the route
    // both hold follow-ups when checkInbox throws.
    if (setupErr) throw setupErr;
    return {
      checked: messages.length, matched: outcomes.length, follow_ons: recorded,
      replied_from_gmail: sentHandled, caught_up: caughtUp, backlog, deferProspectIds,
    };
  } finally {
    checking = false;
  }
}

// Fail closed: no result, a running scan, a hung scan, or caught_up not
// exactly true all hold. A thrown checkInbox leaves inbox null.
function holdFollowups(inbox) {
  return !inbox || inbox.caught_up !== true;
}

async function followupsAfterInbox(inbox) {
  if (holdFollowups(inbox)) {
    noteFollowupHold();
    const backlog = inbox && inbox.backlog;
    console.log(`[sender] follow-ups wait: the inbox check isn't caught up${backlog ? ` (${backlog} unread)` : ''}`);
    return { sent: 0, held: true };
  }
  clearFollowupHold();
  return sendDueFollowups(inbox.deferProspectIds);
}

async function senderTick() {
  let inbox = null;
  try { inbox = await checkInbox(); }
  catch (err) {
    console.error('[sender] inbox:', err.message);
    inbox = { caught_up: false, failed: true };
  }
  try { return await followupsAfterInbox(inbox); }
  catch (err) { console.error('[sender] follow-ups:', err.message); }
}

function _resetFollowupHoldForTests() {
  if (process.env.NODE_ENV !== 'test') throw new Error('_resetFollowupHoldForTests is only available when NODE_ENV=test');
  consecutiveHolds = 0;
  holdAlerted = false;
  checking = false;
  scanStartedAt = 0;
}

module.exports = {
  approveAndSend, sendAsNewEmail, sendDueFollowups, attachPrototypeUrl, withPrototype, checkInbox, inboxCandidates, conversationCandidates, applyInboxMessages, mailer, prepareOutgoing, senderTick, holdFollowups, followupsAfterInbox, stopSequence, classifyMessage, applyOutcome,
  missingRecipient, normalizeRecipient, storedRecipient, isPermanentFollowupError, isPermanentSmtpRecipient, classifyFollowupError, ARGUMENT_ATTEMPTS, claimFollowupAttempt,
  renderMessage, renderMessageHtml, addedLines, withBooking, fillPlaceholders, onepagerUrl, inSendWindow, sendReadiness, sentToday, mailMode, _setTransport,
  _beforeFollowupClaim, _beforeTransport, _beforePrepare, _failNextRelease, _failNextPostSend, _resetSendTestHooks,
  _setRandom, _setAlertHook, _setCredentialCheck, _setSendTxnGate, afterLeadLock,
  backoffDelayMs, backoffDelayMinutes, recheckLead, BACKOFF_CAP_MS,
  FOLLOWUP_BACKOFF_CAP_MS, FOLLOWUP_MAX_AGE_MS, RESEND_CONFIRM, STALE_MAILBOX_REASON,
  SEND_AS_NEW_INELIGIBLE, SEND_AS_NEW_WINDOW, SEND_AS_NEW_EMPTY, SEND_AS_NEW_NO_SUBJECT, subjectForNewEmail,
  INBOX_HOLD_TEXT, HALT_REASON, followupStepGapDays,
  HOLD_ALERT_AFTER_TICKS, SCAN_TIMEOUT_MS, _resetFollowupHoldForTests,
  stopLeadSequences, markOptOut, lockLeadForUpdate, _setLeadStop, _setOptOutGate, _setLockGate,
};
