process.env.SEND_HOURS = '0,24';
process.env.SEND_DAYS = '0,1,2,3,4,5,6';
process.env.SEND_DAILY_LIMIT = '100';
process.env.SENDER_ADDRESS = '1 Test Street, Provo, UT 84601';
process.env.CRM_API_KEY = 'test-sender-address-key-32chars-ok';

require('./preload');

// F-012. The sending address is the connected OAuth mailbox. Disposable
// Postgres. The transport and the Gmail API are stubs. No real send.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const MailComposer = require('nodemailer/lib/mail-composer');
const { resetDb, insertProspect, closePool, pool } = require('./fixtures');
const { applyMainSchema } = require('../src/db/migrate');
const cfg = require('../src/proposals/config');
const send = require('../src/proposals/send');
const inbox = require('../src/proposals/inbox');
const gmail = require('../src/proposals/gmail');
const { getSenderAddress } = require('../src/proposals/sender');
const requireApiKey = require('../src/api/auth');

const OAUTH = 'owner@example.com';
const OLD = 'previous@example.com';
const ENV_SENDER = 'fallback@example.com';

let n = 0;
const sent = [];

function rawMime(mail) {
  return new MailComposer({ ...mail, threadId: undefined }).compile().build();
}

function headerValues(raw, name) {
  const text = (Buffer.isBuffer(raw) ? raw : Buffer.from(raw)).toString('latin1');
  const head = text.slice(0, text.indexOf('\r\n\r\n'));
  const values = [];
  let current = null;
  for (const line of head.split('\r\n')) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && current) {
      current.value += ' ' + line.trim();
      continue;
    }
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    current = { name: line.slice(0, colon), value: line.slice(colon + 1).trim() };
    if (current.name.toLowerCase() === name.toLowerCase()) values.push(current.value);
  }
  return values;
}

async function connectOauth(email, connectedAt) {
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('gmail_oauth', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify({
      refresh_token: 'test-refresh-token',
      email,
      connected_at: connectedAt || new Date().toISOString(),
    })]
  );
}

async function clearOauth() {
  await pool.query(`DELETE FROM app_settings WHERE key = 'gmail_oauth'`);
}

async function lead(tag) {
  n += 1;
  return insertProspect({
    google_place_id: `test-place-sender-${tag}-${n}`,
    company: `TEST: Sender Shop ${tag} ${n}`,
    industry: 'HVAC',
    website: null,
    email: `test+${tag}${n}@example.com`,
    contact_name: 'Dana',
    stage: 'contacted',
  });
}

async function draftFor(tag) {
  const prospect = await lead(tag);
  const email = `test+to-${tag}${n}@example.com`;
  const { rows } = await pool.query(
    `INSERT INTO proposals (prospect_id, version, status, slug, to_email, to_name, subject, body, followup1, followup2)
     VALUES ($1, 1, 'draft', $2, $3, 'Dana', 'ideas for sample heating', 'Hello from the draft.', 'Checking back.', 'Last note.')
     RETURNING id`,
    [prospect.id, `sender-${tag}-${n}`, email]
  );
  return { prospect, id: rows[0].id, email };
}

async function sentSequence({ tag, sender, threadId, messageId }) {
  const prospect = await lead(tag);
  const email = `test+to-${tag}${n}@example.com`;
  const { rows } = await pool.query(
    `INSERT INTO proposals (
       prospect_id, version, status, slug, to_email, to_name, subject, body, followup1,
       sent_at, followup1_due_at, message_id, thread_id, sender_email
     ) VALUES (
       $1, 1, 'sent', $2, $3, 'Dana', 'ideas for sample heating', 'Hello from the draft.', 'Checking back.',
       NOW() - INTERVAL '4 days', NOW() - INTERVAL '1 hour', $4, $5, $6
     ) RETURNING id`,
    [prospect.id, `sender-fu-${tag}-${n}`, email, messageId, threadId, sender]
  );
  return { prospect, id: rows[0].id, email };
}

async function draftForLead(prospect, tag) {
  n += 1;
  const email = `test+to-${tag}${n}@example.com`;
  const { rows } = await pool.query(
    `INSERT INTO proposals (prospect_id, version, status, slug, to_email, to_name, subject, body, followup1, followup2)
     VALUES ($1, 1, 'draft', $2, $3, 'Dana', 'ideas for sample heating', 'Hello from the draft.', 'Checking back.', 'Last note.')
     RETURNING id`,
    [prospect.id, `sender-${tag}-${n}`, email]
  );
  return rows[0].id;
}

async function heldRow(tag, sender = null) {
  const prospect = await lead(tag);
  const email = `test+held-${tag}${n}@${tag}.test`;
  const { rows } = await pool.query(
    `INSERT INTO proposals (
       prospect_id, version, status, slug, to_email, to_name, subject, body, followup1,
       sent_at, followup1_due_at, message_id, thread_id, sender_email, stop_reason
     ) VALUES (
       $1, 1, 'manual_review', $2, $3, 'Dana', 'ideas for sample heating', 'Hello.', 'Checking back.',
       NOW() - INTERVAL '4 days', NOW() - INTERVAL '1 hour', $4, $5, $6, $7
     ) RETURNING id`,
    [prospect.id, `held-${tag}-${n}`, email, `<${tag}@example.com>`, `thr-${tag}`, sender, send.STALE_MAILBOX_REASON]
  );
  return { id: rows[0].id, prospect, email };
}

async function postProposal(id, route, body) {
  const app = express();
  app.use(express.json());
  app.use('/api', requireApiKey);
  app.use('/api/proposals', require('../src/api/proposals'));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/proposals/${id}/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.CRM_API_KEY },
      body: JSON.stringify(body || {}),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json, text };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function useTransport() {
  sent.length = 0;
  send._setTransport({
    async sendMail(mail) {
      sent.push(mail);
      return { messageId: `<out-${sent.length}@example.com>`, threadId: mail.threadId || `thr-new-${sent.length}`, id: `gm-${sent.length}` };
    },
  });
}

describe('sending address', { concurrency: false }, () => {
  before(async () => { await resetDb(); });
  beforeEach(async () => {
    await clearOauth();
    useTransport();
    if (!process.env.GMAIL_USER) process.env.GMAIL_USER = 'sender@example.com';
  });
  after(async () => {
    send._setTransport(null);
    gmail._setApiForTests(null);
    await closePool();
  });

  it('From, List-Unsubscribe, and Settings all use the OAuth email', async () => {
    await connectOauth('Owner@example.com');
    assert.equal(await getSenderAddress(), OAUTH);
    const row = await draftFor('from');
    await send.approveAndSend(row.id);
    assert.equal(sent.length, 1);
    const mail = sent[0];
    assert.deepEqual(mail.from, { name: cfg.SENDER.name, address: OAUTH });
    assert.equal(mail.headers['List-Unsubscribe'], `<mailto:${OAUTH}?subject=unsubscribe>`);
    assert.equal(mail.textEncoding, 'base64');
    assert.equal(mail.threadId, undefined);
    const raw = await rawMime(mail);
    assert.equal(headerValues(raw, 'from')[0], `${cfg.SENDER.name} <${OAUTH}>`);
    assert.equal(headerValues(raw, 'list-unsubscribe')[0], `<mailto:${OAUTH}?subject=unsubscribe>`);
    const stored = await pool.query('SELECT sender_email, thread_id FROM proposals WHERE id = $1', [row.id]);
    assert.equal(stored.rows[0].sender_email, OAUTH);

    const app = express();
    app.use(express.json());
    app.use('/api', requireApiKey);
    app.use('/api/proposals', require('../src/api/proposals'));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      const res = await fetch(`http://127.0.0.1:${port}/api/proposals/summary`, {
        headers: { 'x-api-key': process.env.CRM_API_KEY },
      });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.config.sender.email, OAUTH);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('login_hint is the OAuth email, then GMAIL_USER, and is omitted when neither is set', async () => {
    const prevId = process.env.GOOGLE_CLIENT_ID;
    const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
    const prevUser = process.env.GMAIL_USER;
    try {
      await connectOauth(OAUTH);
      const hinted = new URL(await gmail.authUrl('http://127.0.0.1:3000/settings'));
      assert.equal(hinted.searchParams.get('login_hint'), OAUTH);

      await clearOauth();
      process.env.GMAIL_USER = ENV_SENDER;
      const fallback = new URL(await gmail.authUrl('http://127.0.0.1:3000/settings'));
      assert.equal(fallback.searchParams.get('login_hint'), ENV_SENDER);

      delete process.env.GMAIL_USER;
      const none = new URL(await gmail.authUrl('http://127.0.0.1:3000/settings'));
      assert.equal(none.searchParams.has('login_hint'), false);
    } finally {
      if (prevId === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = prevId;
      if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET; else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
      if (prevUser === undefined) delete process.env.GMAIL_USER; else process.env.GMAIL_USER = prevUser;
    }
  });

  it('skips the current address and still classifies a message from the old address', async () => {
    await connectOauth(OAUTH);
    const row = await sentSequence({
      tag: 'skip',
      sender: OAUTH,
      threadId: 'thr-skip',
      messageId: '<skip@example.com>',
    });
    const own = await send.applyInboxMessages([{
      id: 'own-1', threadId: 'thr-skip', from: OAUTH, subject: 'Re: ideas for sample heating',
      text: 'This is our own copy.', date: new Date(), inReplyTo: '<skip@example.com>',
    }]);
    assert.equal(own.matched, 0);
    const still = await pool.query('SELECT status FROM proposals WHERE id = $1', [row.id]);
    assert.equal(still.rows[0].status, 'sent');

    const old = await send.applyInboxMessages([{
      id: 'old-1', threadId: 'thr-skip', from: 'previous@old-mailbox.test', subject: 'Re: ideas for sample heating',
      text: 'Wrote back from the old mailbox.', date: new Date(), inReplyTo: '<skip@example.com>',
    }]);
    assert.equal(old.matched, 1);
    const replied = await pool.query('SELECT status FROM proposals WHERE id = $1', [row.id]);
    assert.equal(replied.rows[0].status, 'replied');
  });

  it('with no OAuth row, From is GMAIL_USER, and with neither the send is refused', async () => {
    const prev = process.env.GMAIL_USER;
    process.env.GMAIL_USER = ENV_SENDER;
    try {
      assert.equal(await getSenderAddress(), ENV_SENDER);
      const row = await draftFor('env');
      await send.approveAndSend(row.id);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].from.address, ENV_SENDER);
      assert.equal(sent[0].headers['List-Unsubscribe'], `<mailto:${ENV_SENDER}?subject=unsubscribe>`);
      const raw = await rawMime(sent[0]);
      assert.equal(headerValues(raw, 'from')[0], `${cfg.SENDER.name} <${ENV_SENDER}>`);
      const stored = await pool.query('SELECT sender_email FROM proposals WHERE id = $1', [row.id]);
      assert.equal(stored.rows[0].sender_email, ENV_SENDER);

      delete process.env.GMAIL_USER;
      assert.equal(await getSenderAddress(), null);
      const refused = await draftFor('none');
      sent.length = 0;
      await assert.rejects(() => send.approveAndSend(refused.id), (err) => {
        assert.equal(err.status, 400);
        assert.match(err.message, /No sending address/);
        return true;
      });
      assert.equal(sent.length, 0);
      const draft = await pool.query('SELECT status FROM proposals WHERE id = $1', [refused.id]);
      assert.equal(draft.rows[0].status, 'draft');

      const due = await sentSequence({
        tag: 'quiet',
        sender: OLD,
        threadId: 'thr-quiet',
        messageId: '<quiet@example.com>',
      });
      const result = await send.sendDueFollowups();
      assert.equal(result.sent, 0);
      assert.equal(sent.length, 0);
      const quiet = await pool.query('SELECT status, thread_id FROM proposals WHERE id = $1', [due.id]);
      assert.equal(quiet.rows[0].status, 'sent', 'no address does not flag the row');
      assert.equal(quiet.rows[0].thread_id, 'thr-quiet');
    } finally {
      process.env.GMAIL_USER = prev;
    }
  });

  it('an old-mailbox follow-up is not sent and does not pass the old thread', async () => {
    await connectOauth(OAUTH);
    const row = await sentSequence({
      tag: 'oldbox',
      sender: OLD,
      threadId: 'thr-old-mailbox',
      messageId: '<old-mailbox@example.com>',
    });
    const result = await send.sendDueFollowups();
    assert.equal(result.sent, 0);
    assert.equal(sent.length, 0);
    const after = await pool.query(
      'SELECT status, stop_reason, thread_id, message_id, followup1_sent_at FROM proposals WHERE id = $1',
      [row.id]
    );
    assert.equal(after.rows[0].status, 'manual_review');
    assert.equal(after.rows[0].stop_reason, send.STALE_MAILBOX_REASON);
    assert.equal(after.rows[0].thread_id, 'thr-old-mailbox');
    assert.equal(after.rows[0].message_id, '<old-mailbox@example.com>');
    assert.equal(after.rows[0].followup1_sent_at, null);
  });

  it('a same-mailbox follow-up still threads, including a case-only difference', async () => {
    await connectOauth(OAUTH);
    const row = await sentSequence({
      tag: 'same',
      sender: 'Owner@example.com',
      threadId: 'thr-same-mailbox',
      messageId: '<same-mailbox@example.com>',
    });
    const result = await send.sendDueFollowups();
    assert.equal(result.sent, 1);
    assert.equal(sent.length, 1);
    const mail = sent[0];
    assert.equal(mail.threadId, 'thr-same-mailbox');
    assert.equal(mail.inReplyTo, '<same-mailbox@example.com>');
    assert.deepEqual(mail.references, ['<same-mailbox@example.com>']);
    assert.equal(mail.from.address, OAUTH);
    assert.equal(mail.subject, 'Re: ideas for sample heating');
    assert.equal(mail.textEncoding, 'base64');
    assert.equal(mail.html, undefined);
    const raw = await rawMime(mail);
    assert.equal(headerValues(raw, 'from')[0], `${cfg.SENDER.name} <${OAUTH}>`);
    assert.equal(headerValues(raw, 'in-reply-to')[0], '<same-mailbox@example.com>');
    assert.equal(headerValues(raw, 'references')[0], '<same-mailbox@example.com>');
    assert.equal(headerValues(raw, 'list-unsubscribe')[0], `<mailto:${OAUTH}?subject=unsubscribe>`);
    assert.equal(headerValues(raw, 'content-transfer-encoding')[0], 'base64');
    assert.equal(headerValues(raw, 'content-type')[0], 'text/plain; charset=utf-8');
    const after = await pool.query('SELECT status, followup1_sent_at FROM proposals WHERE id = $1', [row.id]);
    assert.equal(after.rows[0].status, 'sent');
    assert.ok(after.rows[0].followup1_sent_at);
    assert.equal(result.sent, 1);
  });

  it('an inbox reply is From the OAuth email', async () => {
    await connectOauth(OAUTH);
    const prospect = await lead('reply');
    const { rows: msgs } = await pool.query(
      `INSERT INTO inbox_messages
         (prospect_id, direction, dedupe_key, thread_id, header_message_id, from_addr, subject, body)
       VALUES ($1, 'in', $2, 'thr-reply', '<reply@example.com>', 'test+reply@example.com', 'Re: ideas', 'Sounds good')
       RETURNING id`,
      [prospect.id, `sender-reply-${n}`]
    );
    const { rows: items } = await pool.query(
      `INSERT INTO inbox_items (prospect_id, message_id, status, reply_to, reply_subject, reply_body)
       VALUES ($1, $2, 'ready', 'test+reply@example.com', 'Re: ideas', 'Yes, Thursday works.')
       RETURNING id`,
      [prospect.id, msgs[0].id]
    );
    sent.length = 0;
    await inbox.sendReply(items[0].id);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].from.address, OAUTH);
    assert.equal(sent[0].threadId, 'thr-reply');
    const raw = await rawMime(sent[0]);
    assert.equal(headerValues(raw, 'from')[0], `${cfg.SENDER.name} <${OAUTH}>`);
  });

  it('Gmail prepareDelivery puts the OAuth address on the raw MIME', async () => {
    await connectOauth(OAUTH);
    let payload = null;
    gmail._setApiForTests(async (method, path, { data } = {}) => {
      if (method === 'post' && path === '/messages/send') {
        payload = data;
        return { id: 'gm-prep', threadId: data.threadId || 'thr-prep' };
      }
      return { payload: { headers: [{ name: 'Message-ID', value: '<prep@example.com>' }] } };
    });
    try {
      const prepared = await gmail.prepareDelivery({
        from: { name: cfg.SENDER.name, address: OLD },
        to: { address: 'test+prep@example.com' },
        subject: 'Re: ideas for sample heating',
        text: 'Checking back.',
        textEncoding: 'base64',
        inReplyTo: '<prep-parent@example.com>',
        references: ['<prep-parent@example.com>'],
        threadId: 'thr-prep',
        headers: { 'List-Unsubscribe': `<mailto:${OAUTH}?subject=unsubscribe>` },
      });
      await prepared.send();
      assert.equal(payload.threadId, 'thr-prep');
      const bytes = Buffer.from(String(payload.raw).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      assert.equal(headerValues(bytes, 'from')[0], `${cfg.SENDER.name} <${OAUTH}>`);
      assert.equal(headerValues(bytes, 'in-reply-to')[0], '<prep-parent@example.com>');
      assert.equal(headerValues(bytes, 'list-unsubscribe')[0], `<mailto:${OAUTH}?subject=unsubscribe>`);
    } finally {
      gmail._setApiForTests(null);
    }
  });

  async function clearBackfillMarker() {
    await pool.query(`DELETE FROM app_settings WHERE key = 'sender_email_backfill_v1'`);
  }

  it('backfill runs once when OAuth matches the pre-switch sender, including intros sent before connected_at', async () => {
    const prev = process.env.GMAIL_USER;
    const prevId = process.env.GOOGLE_CLIENT_ID;
    const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
    process.env.GMAIL_USER = 'owner.test@example.com';
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
    const axios = require('axios');
    const prevAdapter = axios.defaults.adapter;
    const prospect = await lead('schema');
    try {
      await clearBackfillMarker();
      const connectedAt = new Date(Date.now() - 10 * 86400000).toISOString();
      await connectOauth('Owner.Test@example.com', connectedAt);
      const older = new Date(Date.now() - 30 * 86400000);
      const { rows } = await pool.query(
        `INSERT INTO proposals (
           prospect_id, version, status, slug, to_email, to_name, subject, body, followup1,
           sent_at, followup1_due_at, message_id, thread_id, sender_email
         ) VALUES (
           $1, 1, 'sent', $2, 'test+schema@example.com', 'Dana', 'ideas for sample heating', 'Hello.', 'Checking back.',
           $3, NOW() - INTERVAL '1 hour', '<old-thread@example.com>', 'thr-before-connect', NULL
         ) RETURNING id`,
        [prospect.id, `schema-old-${n}`, older]
      );
      const id = rows[0].id;
      await applyMainSchema();
      const filled = await pool.query('SELECT sender_email FROM proposals WHERE id = $1', [id]);
      assert.equal(filled.rows[0].sender_email, 'owner.test@example.com');
      const marker = await pool.query(`SELECT 1 FROM app_settings WHERE key = 'sender_email_backfill_v1'`);
      assert.equal(marker.rows.length, 1);

      await pool.query(`UPDATE proposals SET sender_email = 'kept@example.com' WHERE id = $1`, [id]);
      await applyMainSchema();
      const kept = await pool.query('SELECT sender_email FROM proposals WHERE id = $1', [id]);
      assert.equal(kept.rows[0].sender_email, 'kept@example.com');
      await pool.query(`UPDATE proposals SET sender_email = 'owner.test@example.com' WHERE id = $1`, [id]);

      const { rows: late } = await pool.query(
        `INSERT INTO proposals (prospect_id, version, status, slug, to_email, subject, body, sent_at, sender_email, followup1, followup1_due_at, thread_id, message_id)
         VALUES ($1, 1, 'sent', $2, 'test+late@example.com', 'idea', 'Hi', NOW(), NULL, 'Checking back.', NOW() - INTERVAL '1 hour', 'thr-late', '<late@example.com>') RETURNING id`,
        [prospect.id, `schema-late-${n}`]
      );
      await applyMainSchema();
      const stillNull = await pool.query('SELECT sender_email FROM proposals WHERE id = $1', [late[0].id]);
      assert.equal(stillNull.rows[0].sender_email, null);

      const state = 'reconnect-state';
      await pool.query(
        `INSERT INTO app_settings (key, value) VALUES ('gmail_oauth_state', $1::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [JSON.stringify({ state, return_to: 'http://127.0.0.1:3000/settings', created_at: new Date().toISOString() })]
      );
      axios.defaults.adapter = async (config) => {
        const url = String(config && config.url || '');
        const ok = (data) => ({ data, status: 200, statusText: 'OK', headers: {}, config });
        if (url.includes('oauth2.googleapis.com/token')) {
          return ok({
            refresh_token: 'reconnect-refresh',
            access_token: 'reconnect-access',
            expires_in: 3600,
            scope: gmail.SCOPES.join(' '),
          });
        }
        if (url.includes('/profile')) return ok({ emailAddress: 'owner.test@example.com' });
        return ok({});
      };
      const reconnected = await gmail.handleCallback({ code: 'test-code', state });
      assert.equal(reconnected.ok, true, reconnected.message);
      const oauth = await pool.query(`SELECT value->>'connected_at' AS at, value->>'email' AS email FROM app_settings WHERE key = 'gmail_oauth'`);
      assert.equal(oauth.rows[0].email, 'owner.test@example.com');
      assert.ok(new Date(oauth.rows[0].at).getTime() > Date.now() - 60 * 1000);
      await applyMainSchema();
      const afterReconnect = await pool.query('SELECT sender_email FROM proposals WHERE id = $1', [id]);
      assert.equal(afterReconnect.rows[0].sender_email, 'owner.test@example.com');

      await pool.query(
        `UPDATE proposals SET followup1_due_at = NOW() + INTERVAL '30 days', status = 'finished'
          WHERE id <> $1 AND status = 'sent'`,
        [id]
      );
      sent.length = 0;
      const result = await send.sendDueFollowups();
      assert.equal(result.sent, 1);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].threadId, 'thr-before-connect');
      assert.equal(sent[0].inReplyTo, '<old-thread@example.com>');
      const after = await pool.query('SELECT status FROM proposals WHERE id = $1', [id]);
      assert.equal(after.rows[0].status, 'sent');
    } finally {
      axios.defaults.adapter = prevAdapter;
      process.env.GMAIL_USER = prev;
      if (prevId === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = prevId;
      if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET; else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
      await applyMainSchema();
    }
  });

  it('a different OAuth email does not backfill NULL senders', async () => {
    const prev = process.env.GMAIL_USER;
    process.env.GMAIL_USER = 'fallback@example.com';
    const prospect = await lead('mismatch');
    try {
      await clearBackfillMarker();
      await connectOauth(OAUTH);
      const { rows } = await pool.query(
        `INSERT INTO proposals (prospect_id, version, status, slug, to_email, subject, body, sent_at, followup1, followup1_due_at, thread_id, message_id, sender_email)
         VALUES ($1, 1, 'sent', $2, 'test+mis@example.com', 'idea', 'Hi', NOW() - INTERVAL '4 days', 'Checking back.', NOW() - INTERVAL '1 hour', 'thr-mis', '<mis@example.com>', NULL)
         RETURNING id`,
        [prospect.id, `schema-mis-${n}`]
      );
      await applyMainSchema();
      const row = await pool.query('SELECT sender_email FROM proposals WHERE id = $1', [rows[0].id]);
      assert.equal(row.rows[0].sender_email, null);
      const marker = await pool.query(`SELECT 1 FROM app_settings WHERE key = 'sender_email_backfill_v1'`);
      assert.equal(marker.rows.length, 1);
      sent.length = 0;
      const result = await send.sendDueFollowups();
      assert.equal(result.sent, 0);
      assert.equal(sent.length, 0);
      const held = await pool.query('SELECT status, stop_reason FROM proposals WHERE id = $1', [rows[0].id]);
      assert.equal(held.rows[0].status, 'manual_review');
      assert.equal(held.rows[0].stop_reason, send.STALE_MAILBOX_REASON);
    } finally {
      process.env.GMAIL_USER = prev;
      await applyMainSchema();
    }
  });

  it('after the backfill marker exists, a NULL sender with a live mailbox is held', async () => {
    await connectOauth(OAUTH);
    const marker = await pool.query(`SELECT 1 FROM app_settings WHERE key = 'sender_email_backfill_v1'`);
    assert.equal(marker.rows.length, 1);
    const prospect = await lead('null-held');
    const { rows } = await pool.query(
      `INSERT INTO proposals (
         prospect_id, version, status, slug, to_email, to_name, subject, body, followup1,
         sent_at, followup1_due_at, message_id, thread_id, sender_email
       ) VALUES (
         $1, 1, 'sent', $2, 'test+null-held@null-held.test', 'Dana', 'ideas for sample heating', 'Hello.', 'Checking back.',
         NOW() - INTERVAL '4 days', NOW() - INTERVAL '1 hour', '<null-held@example.com>', 'thr-null-held', NULL
       ) RETURNING id`,
      [prospect.id, `null-held-${n}`]
    );
    await pool.query(
      `UPDATE proposals SET followup1_due_at = NOW() + INTERVAL '30 days' WHERE id <> $1 AND status = 'sent'`,
      [rows[0].id]
    );
    sent.length = 0;
    const result = await send.sendDueFollowups();
    assert.equal(result.sent, 0);
    assert.equal(sent.length, 0);
    const held = await pool.query('SELECT status, stop_reason, thread_id FROM proposals WHERE id = $1', [rows[0].id]);
    assert.equal(held.rows[0].status, 'manual_review');
    assert.equal(held.rows[0].stop_reason, send.STALE_MAILBOX_REASON);
    assert.equal(held.rows[0].thread_id, 'thr-null-held');
  });

  it('mark-sent stamps the sender and follow-up 1 goes out', async () => {
    await connectOauth(OAUTH);
    const row = await draftFor('marked');
    const res = await postProposal(row.id, 'mark-sent', {});
    assert.equal(res.status, 200, res.text);
    const stored = await pool.query('SELECT status, sender_email, thread_id FROM proposals WHERE id = $1', [row.id]);
    assert.equal(stored.rows[0].status, 'sent');
    assert.equal(stored.rows[0].sender_email, OAUTH);
    assert.equal(stored.rows[0].thread_id, null);
    await pool.query(`UPDATE proposals SET followup1_due_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [row.id]);
    sent.length = 0;
    const result = await send.sendDueFollowups();
    assert.equal(result.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].threadId, undefined);
    assert.equal(sent[0].inReplyTo, undefined);
    assert.equal(sent[0].from.address, OAUTH);
    const after = await pool.query('SELECT status, followup1_sent_at FROM proposals WHERE id = $1', [row.id]);
    assert.equal(after.rows[0].status, 'sent');
    assert.ok(after.rows[0].followup1_sent_at);

    const prospect = await lead('held-mark');
    const { rows: held } = await pool.query(
      `INSERT INTO proposals (
         prospect_id, version, status, slug, to_email, to_name, subject, body, followup1,
         sent_at, followup1_due_at, sender_email, stop_reason
       ) VALUES (
         $1, 1, 'manual_review', $2, 'test+held-mark@held-mark.test', 'Dana', 'ideas for sample heating', 'Hello.', 'Checking back.',
         NOW() - INTERVAL '4 days', NOW() - INTERVAL '1 hour', NULL, $3
       ) RETURNING id`,
      [prospect.id, `held-mark-${n}`, send.STALE_MAILBOX_REASON]
    );
    const continued = await postProposal(held[0].id, 'mark-sent', {});
    assert.equal(continued.status, 200, continued.text);
    assert.equal(continued.json.status, 'sent');
    assert.equal(continued.json.sender_email, OAUTH);
    await pool.query(
      `UPDATE proposals SET followup1_due_at = NOW() + INTERVAL '30 days' WHERE status = 'sent' AND id <> $1`,
      [held[0].id]
    );
    sent.length = 0;
    const again = await send.sendDueFollowups();
    assert.equal(again.sent, 1);
    assert.equal(sent[0].threadId, undefined);
    assert.equal(sent[0].from.address, OAUTH);

    const foreign = await heldRow('held-foreign', OLD);
    const refused = await postProposal(foreign.id, 'mark-sent', {});
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error, send.STALE_MAILBOX_REASON);
    const unchanged = await pool.query('SELECT status, sender_email FROM proposals WHERE id = $1', [foreign.id]);
    assert.equal(unchanged.rows[0].status, 'manual_review');
    assert.equal(unchanged.rows[0].sender_email, OLD);
  });

  it('a held row still records a reply and an opt-out', async () => {
    await connectOauth(OAUTH);
    const reply = await heldRow('held-reply');
    const replied = await send.applyInboxMessages([{
      id: `reply-${reply.id}`, threadId: 'thr-held-reply', from: reply.email,
      subject: 'Re: ideas', text: 'Yes, let us talk next week.', date: new Date(),
      inReplyTo: '<held-reply@example.com>',
    }]);
    assert.equal(replied.matched, 1);
    const replyRow = await pool.query('SELECT status FROM proposals WHERE id = $1', [reply.id]);
    assert.equal(replyRow.rows[0].status, 'replied');

    const opt = await heldRow('held-opt');
    const opted = await send.applyInboxMessages([{
      id: `opt-${opt.id}`, threadId: 'thr-held-opt', from: opt.email,
      subject: 'Re: ideas', text: 'no thanks', date: new Date(),
      inReplyTo: '<held-opt@example.com>',
    }]);
    assert.equal(opted.matched, 1);
    const optRow = await pool.query(
      `SELECT pr.status, p.do_not_contact, p.do_not_contact_source
         FROM proposals pr JOIN prospects p ON p.id = pr.prospect_id WHERE pr.id = $1`,
      [opt.id]
    );
    assert.equal(optRow.rows[0].status, 'opted_out');
    assert.equal(optRow.rows[0].do_not_contact, true);
    assert.equal(optRow.rows[0].do_not_contact_source, 'opt_out');
  });

  it('stop and replied close a held row, and that lead can get a new intro', async () => {
    await connectOauth(OAUTH);
    const stopped = await heldRow('held-stop');
    const stopRes = await postProposal(stopped.id, 'stop', {});
    assert.equal(stopRes.status, 200, stopRes.text);
    assert.equal(stopRes.json.status, 'stopped');
    const next = await draftForLead(stopped.prospect, 'after-stop');
    sent.length = 0;
    await send.approveAndSend(next);
    assert.equal(sent.length, 1);
    const sentRow = await pool.query('SELECT status FROM proposals WHERE id = $1', [next]);
    assert.equal(sentRow.rows[0].status, 'sent');

    const answered = await heldRow('held-replied');
    const replyRes = await postProposal(answered.id, 'replied', { note: 'Talked on the phone' });
    assert.equal(replyRes.status, 200, replyRes.text);
    assert.equal(replyRes.json.status, 'replied');
    const afterReply = await draftForLead(answered.prospect, 'after-reply');
    sent.length = 0;
    await send.approveAndSend(afterReply);
    assert.equal(sent.length, 1);
  });

  it('a held row blocks a new intro for that lead and not for another', async () => {
    await connectOauth(OAUTH);
    const held = await heldRow('held-block');
    const blocked = await draftForLead(held.prospect, 'blocked');
    await assert.rejects(() => send.approveAndSend(blocked), (err) => err.status === 409);
    const other = await draftFor('other-lead');
    sent.length = 0;
    await send.approveAndSend(other.id);
    assert.equal(sent.length, 1);
  });

  it('restore resumes only the same mailbox and does not send', async () => {
    await connectOauth(OAUTH);
    const same = await heldRow('held-resume', OAUTH);
    sent.length = 0;
    const ok = await postProposal(same.id, 'restore', {});
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.status, 'sent');
    assert.equal(sent.length, 0);
    const other = await heldRow('held-resume-no', OLD);
    const refused = await postProposal(other.id, 'restore', {});
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error, send.STALE_MAILBOX_REASON);
    const still = await pool.query('SELECT status FROM proposals WHERE id = $1', [other.id]);
    assert.equal(still.rows[0].status, 'manual_review');
    assert.equal(sent.length, 0);
  });

  it('a disconnect after the claim puts the draft back', async () => {
    const prev = process.env.GMAIL_USER;
    process.env.GMAIL_USER = ENV_SENDER;
    await clearOauth();
    const row = await draftFor('race');
    send._beforePrepare(async () => {
      delete process.env.GMAIL_USER;
      await clearOauth();
    });
    try {
      sent.length = 0;
      await assert.rejects(() => send.approveAndSend(row.id), (err) => {
        assert.equal(err.status, 400);
        assert.match(err.message, /No sending address/);
        return true;
      });
      assert.equal(sent.length, 0);
      const draft = await pool.query('SELECT status, send_attempt_key FROM proposals WHERE id = $1', [row.id]);
      assert.equal(draft.rows[0].status, 'draft');
      assert.equal(draft.rows[0].send_attempt_key, null);
    } finally {
      send._beforePrepare(null);
      process.env.GMAIL_USER = prev;
    }
  });

  it('List-Unsubscribe percent-encodes ?, & and % in the address', async () => {
    const odd = 'odd?a&b%c@example.com';
    await connectOauth(odd);
    const row = await draftFor('encode');
    await send.approveAndSend(row.id);
    assert.equal(sent.length, 1);
    const header = sent[0].headers['List-Unsubscribe'];
    assert.equal(header, '<mailto:odd%3Fa%26b%25c@example.com?subject=unsubscribe>');
    assert.equal(header.includes('?a&'), false);
    const raw = await rawMime(sent[0]);
    assert.equal(headerValues(raw, 'list-unsubscribe')[0], header);
    assert.equal(sent[0].from.address, odd);
  });
});
