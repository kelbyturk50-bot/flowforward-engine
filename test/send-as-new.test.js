process.env.SEND_HOURS = '0,24';
process.env.SEND_DAYS = '0,1,2,3,4,5,6';
process.env.SEND_DAILY_LIMIT = '100';
process.env.SENDER_ADDRESS = '1 Test Street, Provo, UT 84601';
process.env.CRM_API_KEY = 'test-send-as-new-key-32chars-ok!!';
process.env.GMAIL_USER = 'fallback@example.com';

require('./preload');

// F-013. Send a stale-mailbox follow-up as a new email, only when a person
// asks. Disposable Postgres. The transport and the Gmail API are stubs.
// No real send.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const MailComposer = require('nodemailer/lib/mail-composer');
const { resetDb, insertProspect, closePool, pool } = require('./fixtures');
const cfg = require('../src/proposals/config');
const send = require('../src/proposals/send');
const gmail = require('../src/proposals/gmail');
const requireApiKey = require('../src/api/auth');

const OAUTH = 'owner@example.com';
const OLD = 'previous@example.com';
const UNCERTAIN = 'Needs manual review: the send outcome is uncertain';

let n = 0;
const sent = [];

function rawMime(mail) {
  return new MailComposer({ ...mail, threadId: undefined }).compile().build();
}

function parseMime(raw) {
  const text = (Buffer.isBuffer(raw) ? raw : Buffer.from(raw)).toString('latin1');
  const sep = text.indexOf('\r\n\r\n');
  assert.ok(sep > 0, 'mime headers end with a blank line');
  const headers = [];
  for (const line of text.slice(0, sep).split('\r\n')) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && headers.length) {
      headers[headers.length - 1].value += ' ' + line.trim();
      continue;
    }
    const colon = line.indexOf(':');
    assert.ok(colon > 0, `header line: ${line}`);
    headers.push({ name: line.slice(0, colon), value: line.slice(colon + 1).trim() });
  }
  return { headers, body: text.slice(sep + 4), text };
}

function headerValues(parsed, name) {
  return parsed.headers.filter((h) => h.name.toLowerCase() === name.toLowerCase()).map((h) => h.value);
}

async function connectOauth(email) {
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('gmail_oauth', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify({
      refresh_token: 'test-refresh-token',
      email,
      connected_at: new Date().toISOString(),
    })]
  );
}

async function lead(tag, company) {
  n += 1;
  return insertProspect({
    google_place_id: `test-place-send-as-new-${tag}-${n}`,
    company: company || `TEST: Send As New ${tag} ${n}`,
    industry: 'HVAC',
    website: null,
    email: `test+${tag}${n}@example.com`,
    contact_name: 'Dana',
    stage: 'contacted',
  });
}

async function held(tag, extra = {}) {
  const prospect = extra.prospect || await lead(tag, extra.company);
  const email = extra.to_email === undefined ? `test+held-${tag}${n}@example.com` : extra.to_email;
  const sender = extra.sender === undefined ? OLD : extra.sender;
  const { rows } = await pool.query(
    `INSERT INTO proposals (
       prospect_id, version, status, slug, to_email, to_name, subject, body, followup1, followup2,
       sent_at, followup1_due_at, followup1_sent_at, followup2_due_at, message_id, thread_id,
       sender_email, stop_reason, send_attempt_key, send_attempted_at
     ) VALUES (
       $1, 1, 'manual_review', $2, $3, 'Dana', $14, 'Hello from the intro.',
       $4, $5,
       NOW() - INTERVAL '4 days', NOW() - INTERVAL '1 hour', $6, $7, $8, $9,
       $10, $11, $12, $13
     ) RETURNING id`,
    [
      prospect.id,
      `send-as-new-${tag}-${n}`,
      email,
      extra.followup1 === undefined ? 'Checking back on the notes.' : extra.followup1,
      extra.followup2 === undefined ? 'Last note from me.' : extra.followup2,
      extra.followup1_sent_at || null,
      extra.followup2_due_at || null,
      extra.message_id === undefined ? `<old-${tag}@example.com>` : extra.message_id,
      extra.thread_id === undefined ? `thr-old-${tag}` : extra.thread_id,
      sender,
      extra.stop_reason || send.STALE_MAILBOX_REASON,
      extra.send_attempt_key || null,
      extra.send_attempted_at || null,
      extra.subject === undefined ? 'ideas for sample heating' : extra.subject,
    ]
  );
  return { id: rows[0].id, prospect, email };
}

async function rowOf(id) {
  const { rows } = await pool.query(
    `SELECT status, stop_reason, sender_email, message_id, thread_id,
            followup1_sent_at, followup2_sent_at, send_attempt_key, send_attempted_at,
            error, sent_at, updated_at
       FROM proposals WHERE id = $1`,
    [id]
  );
  return JSON.parse(JSON.stringify(rows[0]));
}

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function postProposal(id, route, body, headers) {
  const app = express();
  app.use(express.json());
  app.use('/api', requireApiKey);
  app.use('/api/proposals', require('../src/api/proposals'));
  const server = await listen(app);
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/proposals/${id}/${route}`, {
      method: 'POST',
      headers: headers || { 'content-type': 'application/json', 'x-api-key': process.env.CRM_API_KEY },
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
      const i = sent.length;
      return { messageId: `<new-${i}@example.com>`, threadId: `thr-new-${i}`, id: `gm-new-${i}` };
    },
  });
}

async function deferSentFollowups() {
  await pool.query(
    `UPDATE proposals
        SET followup1_due_at = NOW() + INTERVAL '30 days'
      WHERE status = 'sent' AND followup1_sent_at IS NULL`
  );
  await pool.query(
    `UPDATE proposals
        SET followup2_due_at = NOW() + INTERVAL '40 days'
      WHERE status = 'sent' AND followup1_sent_at IS NOT NULL AND followup2_sent_at IS NULL`
  );
}

describe('send held follow-up as a new email', { concurrency: false }, () => {
  before(async () => { await resetDb(); });
  beforeEach(async () => {
    await connectOauth(OAUTH);
    useTransport();
    send._resetSendTestHooks();
    send._resetFollowupHoldForTests();
    gmail._setApiForTests(null);
    await pool.query(`DELETE FROM app_settings WHERE key = 'followups.halted'`);
  });
  afterEach(() => {
    send._resetSendTestHooks();
    gmail._setApiForTests(null);
    send._setTransport(null);
  });
  after(async () => {
    send._setTransport(null);
    gmail._setApiForTests(null);
    await closePool();
  });

  it('sends the held follow-up unthreaded, then the next follow-up threads on the new message', async () => {
    const row = await held('happy', { followup2_due_at: new Date(Date.now() + 30 * 86400000) });
    const res = await postProposal(row.id, 'send-as-new', {});
    assert.equal(res.status, 200, res.text);
    assert.equal(sent.length, 1);
    const mail = sent[0];
    assert.equal('threadId' in mail, false);
    assert.equal('inReplyTo' in mail, false);
    assert.equal('references' in mail, false);
    assert.equal(mail.html, undefined);
    assert.equal(mail.textEncoding, 'base64');
    assert.deepEqual(mail.from, { name: cfg.SENDER.name, address: OAUTH });
    assert.equal(mail.subject, 'ideas for sample heating');
    assert.equal(/^re\s*:/i.test(mail.subject), false);
    assert.equal(mail.headers['List-Unsubscribe'], `<mailto:${OAUTH}?subject=unsubscribe>`);
    const expected = send.renderMessage({
      ...mail, company: row.prospect.company, followup1: 'Checking back on the notes.',
      body: 'Hello from the intro.', followup2: 'Last note from me.', prototype_url: null,
    }, 'followup1');
    assert.equal(mail.text, expected);
    assert.match(mail.text, /Checking back on the notes\./);
    assert.match(mail.text, /Not interested\? Reply "no thanks"/);
    assert.match(mail.text, new RegExp(cfg.SENDER.company));
    assert.match(mail.text, /1 Test Street, Provo, UT 84601/);

    const raw = await rawMime(mail);
    const parsed = parseMime(raw);
    assert.deepEqual(headerValues(parsed, 'in-reply-to'), []);
    assert.deepEqual(headerValues(parsed, 'references'), []);
    assert.equal(/threadId/i.test(parsed.text), false);
    assert.equal(parsed.text.includes('thr-old-happy'), false);
    assert.equal(parsed.text.includes('<old-happy@example.com>'), false);
    assert.deepEqual(headerValues(parsed, 'content-type'), ['text/plain; charset=utf-8']);
    assert.deepEqual(headerValues(parsed, 'content-transfer-encoding'), ['base64']);
    assert.equal(/multipart|text\/html/i.test(parsed.headers.map((h) => h.value).join('\n')), false);
    assert.equal(headerValues(parsed, 'from')[0], `${cfg.SENDER.name} <${OAUTH}>`);
    assert.equal(headerValues(parsed, 'subject')[0], 'ideas for sample heating');
    const decoded = Buffer.from(parsed.body.replace(/\s/g, ''), 'base64').toString('utf8');
    assert.equal(decoded, mail.text);
    assert.match(decoded, /Not interested\? Reply "no thanks"/);

    assert.equal(res.json.status, 'sent');
    assert.equal(res.json.sender_email, OAUTH);
    assert.equal(res.json.message_id, '<new-1@example.com>');
    assert.equal(res.json.thread_id, 'thr-new-1');
    assert.equal(res.json.stop_reason, null);
    assert.ok(res.json.followup1_sent_at);
    assert.equal(res.json.followup2_sent_at, null);
    assert.match(res.json.onepager_url, /\/p\/send-as-new-happy-/);
    const stored = await rowOf(row.id);
    assert.equal(stored.status, 'sent');
    assert.equal(stored.sender_email, OAUTH);
    assert.equal(stored.message_id, '<new-1@example.com>');
    assert.equal(stored.thread_id, 'thr-new-1');
    assert.equal(stored.stop_reason, null);
    assert.ok(stored.followup1_sent_at);
    assert.equal(stored.followup2_sent_at, null);
    assert.equal(stored.send_attempt_key, null);

    const again = await postProposal(row.id, 'send-as-new', {});
    assert.equal(again.status, 409);
    assert.equal(again.json.error, send.SEND_AS_NEW_INELIGIBLE);
    assert.equal(sent.length, 1);

    await deferSentFollowups();
    await pool.query(
      `UPDATE proposals SET followup2_due_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [row.id]
    );
    const swept = await send.sendDueFollowups();
    assert.equal(swept.sent, 1);
    assert.equal(sent.length, 2);
    const next = sent[1];
    assert.equal(next.threadId, 'thr-new-1');
    assert.equal(next.inReplyTo, '<new-1@example.com>');
    assert.deepEqual(next.references, ['<new-1@example.com>']);
    assert.equal(next.from.address, OAUTH);
    assert.equal(next.subject, 'Re: ideas for sample heating');
    assert.equal(next.threadId === 'thr-old-happy', false);
    assert.match(next.text, /Last note from me\./);
    const after = await rowOf(row.id);
    assert.ok(after.followup2_sent_at);
    assert.equal(after.thread_id, 'thr-new-1');
  });

  it('the Gmail raw payload has no threadId, In-Reply-To, or References', async () => {
    const prevId = process.env.GOOGLE_CLIENT_ID;
    const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
    send._setTransport(null);
    let payload = null;
    gmail._setApiForTests(async (method, path, { data } = {}) => {
      if (method === 'post' && path === '/messages/send') {
        payload = data;
        return { id: 'gm-api-new', threadId: 'thr-api-new' };
      }
      return { payload: { headers: [{ name: 'Message-ID', value: '<api-new@example.com>' }] } };
    });
    try {
      const row = await held('gmail-raw');
      const res = await postProposal(row.id, 'send-as-new', {});
      assert.equal(res.status, 200, res.text);
      assert.ok(payload);
      assert.equal(Object.prototype.hasOwnProperty.call(payload, 'threadId'), false);
      const bytes = Buffer.from(String(payload.raw).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      const parsed = parseMime(bytes);
      assert.deepEqual(headerValues(parsed, 'in-reply-to'), []);
      assert.deepEqual(headerValues(parsed, 'references'), []);
      assert.deepEqual(headerValues(parsed, 'content-type'), ['text/plain; charset=utf-8']);
      assert.deepEqual(headerValues(parsed, 'content-transfer-encoding'), ['base64']);
      assert.equal(headerValues(parsed, 'from')[0], `${cfg.SENDER.name} <${OAUTH}>`);
      const decoded = Buffer.from(parsed.body.replace(/\s/g, ''), 'base64').toString('utf8');
      assert.match(decoded, /Checking back on the notes\./);
      assert.match(decoded, /Not interested\? Reply "no thanks"/);
      assert.equal(decoded.includes('thr-old-gmail-raw'), false);
      const stored = await rowOf(row.id);
      assert.equal(stored.sender_email, OAUTH);
      assert.equal(stored.message_id, '<api-new@example.com>');
      assert.equal(stored.thread_id, 'thr-api-new');
      assert.equal(stored.status, 'sent');
    } finally {
      if (prevId === undefined) delete process.env.GOOGLE_CLIENT_ID;
      else process.env.GOOGLE_CLIENT_ID = prevId;
      if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
      else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
      gmail._setApiForTests(null);
      useTransport();
    }
  });

  it('drops a leading Re: and the next follow-up replies to that subject', async () => {
    assert.equal(send.subjectForNewEmail('  Re: RE: re: ideas for sample heating  '), 'ideas for sample heating');
    assert.equal(send.subjectForNewEmail('Re:Re: ideas'), 'ideas');
    assert.equal(send.subjectForNewEmail('Reply by Friday'), 'Reply by Friday');
    assert.equal(send.subjectForNewEmail('Real heating'), 'Real heating');
    const row = await held('strip-re', {
      subject: '  Re: RE: re: ideas for sample heating  ',
      followup2_due_at: new Date(Date.now() + 30 * 86400000),
    });
    const res = await postProposal(row.id, 'send-as-new', {});
    assert.equal(res.status, 200, res.text);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].subject, 'ideas for sample heating');
    assert.equal(/^re\s*:/i.test(sent[0].subject), false);
    const raw = await rawMime(sent[0]);
    const parsed = parseMime(raw);
    assert.equal(headerValues(parsed, 'subject')[0], 'ideas for sample heating');
    const stored = await pool.query('SELECT subject FROM proposals WHERE id = $1', [row.id]);
    assert.equal(stored.rows[0].subject, 'ideas for sample heating');

    await deferSentFollowups();
    await pool.query(
      `UPDATE proposals SET followup2_due_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [row.id]
    );
    sent.length = 0;
    const swept = await send.sendDueFollowups();
    assert.equal(swept.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].subject, 'Re: ideas for sample heating');
    assert.equal(sent[0].threadId, 'thr-new-1');
    assert.equal(sent[0].inReplyTo, '<new-1@example.com>');
    assert.deepEqual(sent[0].references, ['<new-1@example.com>']);
    assert.equal(sent[0].subject.includes('Re: Re:'), false);

    const blank = await held('blank-re', { subject: '  Re: RE:  ' });
    const before = await rowOf(blank.id);
    const refused = await postProposal(blank.id, 'send-as-new', {});
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.json.error, send.SEND_AS_NEW_NO_SUBJECT);
    assert.deepEqual(await rowOf(blank.id), before);
    assert.equal(sent.length, 1);
  });

  it('a normal follow-up subject is unchanged', async () => {
    await deferSentFollowups();
    const plain = await lead('fu-plain');
    const prefixed = await lead('fu-prefixed');
    await pool.query(
      `INSERT INTO proposals (
         prospect_id, version, status, slug, to_email, to_name, subject, body, followup1,
         sent_at, followup1_due_at, message_id, thread_id, sender_email
       ) VALUES
         ($1, 1, 'sent', $3, 'test+fu-plain@example.com', 'Dana', 'ideas for sample heating', 'Hello.',
          'A normal follow-up.', NOW() - INTERVAL '4 days', NOW() - INTERVAL '1 hour',
          '<plain-fu@example.com>', 'thr-plain-fu', $5),
         ($2, 1, 'sent', $4, 'test+fu-prefixed@example.com', 'Dana', 'Re: already a reply', 'Hello.',
          'A normal follow-up.', NOW() - INTERVAL '4 days', NOW() - INTERVAL '1 hour',
          '<prefixed-fu@example.com>', 'thr-prefixed-fu', $5)`,
      [plain.id, prefixed.id, `fu-plain-${n}`, `fu-prefixed-${n}`, OAUTH]
    );
    sent.length = 0;
    const result = await send.sendDueFollowups();
    assert.equal(result.sent, 2);
    assert.equal(sent.length, 2);
    const byThread = Object.fromEntries(sent.map((mail) => [mail.threadId, mail]));
    assert.equal(byThread['thr-plain-fu'].subject, 'Re: ideas for sample heating');
    assert.equal(byThread['thr-plain-fu'].inReplyTo, '<plain-fu@example.com>');
    assert.equal(byThread['thr-prefixed-fu'].subject, 'Re: already a reply');
    assert.equal(byThread['thr-prefixed-fu'].inReplyTo, '<prefixed-fu@example.com>');
  });

  function holdTransport() {
    let release = () => {};
    const hold = new Promise((resolve) => { release = resolve; });
    let entered = () => {};
    const inside = new Promise((resolve) => { entered = resolve; });
    let calls = 0;
    send._setTransport({
      async sendMail(mail) {
        calls += 1;
        sent.push(mail);
        if (calls === 1) {
          entered();
          await hold;
        }
        return { messageId: `<hold-${calls}@example.com>`, threadId: `thr-hold-${calls}`, id: `gm-hold-${calls}` };
      },
    });
    return { inside, release: () => release(), calls: () => calls };
  }

  it('does not send follow-up 2 on the next sweep when it was already due', async () => {
    await deferSentFollowups();
    const gap = send.followupStepGapDays();
    assert.equal(gap, cfg.FOLLOWUP_DAYS[1] - cfg.FOLLOWUP_DAYS[0]);
    const past = await held('fu2-past', {
      followup2_due_at: new Date(Date.now() - 2 * 86400000),
    });
    const farWhen = new Date(Date.now() + 40 * 86400000);
    const far = await held('fu2-far', { followup2_due_at: farWhen });
    const pastRes = await postProposal(past.id, 'send-as-new', {});
    assert.equal(pastRes.status, 200, pastRes.text);
    const farRes = await postProposal(far.id, 'send-as-new', {});
    assert.equal(farRes.status, 200, farRes.text);
    const bumped = await pool.query(
      `SELECT followup2_due_at >= NOW() + make_interval(days => $2::int) - INTERVAL '5 seconds'
          AND followup2_due_at <= NOW() + make_interval(days => $2::int) + INTERVAL '5 seconds' AS on_gap
         FROM proposals WHERE id = $1`,
      [past.id, gap]
    );
    assert.equal(bumped.rows[0].on_gap, true);
    const kept = await pool.query('SELECT followup2_due_at FROM proposals WHERE id = $1', [far.id]);
    assert.ok(Math.abs(new Date(kept.rows[0].followup2_due_at).getTime() - farWhen.getTime()) < 5000);
    sent.length = 0;
    const swept = await send.sendDueFollowups();
    assert.equal(swept.sent, 0);
    assert.equal(sent.length, 0);
    const still = await pool.query(
      'SELECT followup1_sent_at, followup2_sent_at FROM proposals WHERE id = $1',
      [past.id]
    );
    assert.ok(still.rows[0].followup1_sent_at);
    assert.equal(still.rows[0].followup2_sent_at, null);
  });

  it('refuses while the inbox is not caught up or the sender halt is active', async () => {
    const inboxRow = await held('inbox-hold');
    const before = await rowOf(inboxRow.id);
    await send.followupsAfterInbox({ caught_up: false });
    const heldRes = await postProposal(inboxRow.id, 'send-as-new', {});
    assert.equal(heldRes.status, 409, heldRes.text);
    assert.equal(heldRes.json.error, send.INBOX_HOLD_TEXT);
    assert.equal(sent.length, 0);
    assert.deepEqual(await rowOf(inboxRow.id), before);

    send._resetFollowupHoldForTests();
    const halted = await held('sender-halt');
    const haltBefore = await rowOf(halted.id);
    await pool.query(
      `INSERT INTO app_settings (key, value) VALUES ('followups.halted', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({
        event: 'followups.halted',
        error_class: 'auth',
        provider: 'gmail',
        cause: 'oauth_expired',
        first_seen: new Date().toISOString(),
        halted_ticks: 1,
      })]
    );
    const haltRes = await postProposal(halted.id, 'send-as-new', {});
    assert.equal(haltRes.status, 409, haltRes.text);
    assert.equal(haltRes.json.error, send.HALT_REASON.oauth_expired);
    assert.equal(sent.length, 0);
    assert.deepEqual(await rowOf(halted.id), haltBefore);
  });

  it('mark-sent and restore cannot clear an in-flight send, and the sweep does not send again', async () => {
    await deferSentFollowups();
    const row = await held('inflight-mark', {
      followup2: 'Last note from me.',
      followup2_due_at: new Date(Date.now() - 2 * 86400000),
      message_id: null,
      thread_id: null,
    });
    const gate = holdTransport();
    const firstP = postProposal(row.id, 'send-as-new', {});
    try {
      await Promise.race([
        gate.inside,
        new Promise((_, reject) => setTimeout(() => reject(new Error('send did not start')), 8000)),
      ]);
      const marked = await postProposal(row.id, 'mark-sent', {});
      assert.equal(marked.status, 409, marked.text);
      assert.equal(marked.json.error, 'Already sending.');
      const restored = await postProposal(row.id, 'restore', {});
      assert.equal(restored.status, 409, restored.text);
      assert.equal(restored.json.error, 'Already sending.');
      const mid = await rowOf(row.id);
      assert.equal(mid.status, 'manual_review');
      assert.equal(mid.stop_reason, send.STALE_MAILBOX_REASON);
      assert.ok(mid.send_attempt_key);
      assert.equal(mid.followup1_sent_at, null);
      gate.release();
      const first = await firstP;
      assert.equal(first.status, 200, first.text);
      assert.equal(gate.calls(), 1);
      sent.length = 0;
      const swept = await send.sendDueFollowups();
      assert.equal(swept.sent, 0);
      assert.equal(sent.length, 0);
      const after = await rowOf(row.id);
      assert.equal(after.status, 'sent');
      assert.ok(after.followup1_sent_at);
      assert.equal(after.followup2_sent_at, null);
      assert.equal(after.send_attempt_key, null);
    } finally {
      gate.release();
      await firstP.catch(() => {});
    }
  });

  it('stop and replied during send-as-new win, and the sweep does not send the follow-up', async () => {
    await deferSentFollowups();
    const stoppedRow = await held('inflight-stop', {
      followup2: 'Last note from me.',
      followup2_due_at: new Date(Date.now() - 2 * 86400000),
    });
    const stopGate = holdTransport();
    const stopP = postProposal(stoppedRow.id, 'send-as-new', {});
    try {
      await Promise.race([
        stopGate.inside,
        new Promise((_, reject) => setTimeout(() => reject(new Error('send did not start')), 8000)),
      ]);
      const stopped = await postProposal(stoppedRow.id, 'stop', { reason: 'Stopped by Kelby' });
      assert.equal(stopped.status, 200, stopped.text);
      assert.equal(stopped.json.status, 'stopped');
      stopGate.release();
      const stopDone = await stopP;
      assert.equal(stopDone.status, 409, stopDone.text);
      const afterStop = await rowOf(stoppedRow.id);
      assert.equal(afterStop.status, 'stopped');
      assert.equal(afterStop.stop_reason, 'Stopped by Kelby');
      assert.equal(afterStop.followup1_sent_at, null);
    } finally {
      stopGate.release();
      await stopP.catch(() => {});
    }

    const repliedRow = await held('inflight-replied', {
      followup2: 'Last note from me.',
      followup2_due_at: new Date(Date.now() - 2 * 86400000),
    });
    const replyGate = holdTransport();
    const replyP = postProposal(repliedRow.id, 'send-as-new', {});
    try {
      await Promise.race([
        replyGate.inside,
        new Promise((_, reject) => setTimeout(() => reject(new Error('send did not start')), 8000)),
      ]);
      const replied = await postProposal(repliedRow.id, 'replied', { note: 'Talked on the phone' });
      assert.equal(replied.status, 200, replied.text);
      assert.equal(replied.json.status, 'replied');
      replyGate.release();
      const replyDone = await replyP;
      assert.equal(replyDone.status, 409, replyDone.text);
      const afterReply = await rowOf(repliedRow.id);
      assert.equal(afterReply.status, 'replied');
      assert.equal(afterReply.followup1_sent_at, null);
    } finally {
      replyGate.release();
      await replyP.catch(() => {});
    }

    sent.length = 0;
    const swept = await send.sendDueFollowups();
    assert.equal(swept.sent, 0);
    assert.equal(sent.length, 0);
    const stopStill = await rowOf(stoppedRow.id);
    const replyStill = await rowOf(repliedRow.id);
    assert.equal(stopStill.status, 'stopped');
    assert.equal(replyStill.status, 'replied');
  });

  it('refuses any other status or hold reason and sends nothing', async () => {
    const prospect = await lead('wrong');
    const draft = await pool.query(
      `INSERT INTO proposals (prospect_id, version, status, slug, to_email, subject, body, followup1)
       VALUES ($1, 1, 'draft', $2, 'test+wrong@example.com', 'ideas', 'Hello.', 'Checking back.')
       RETURNING id`,
      [prospect.id, `wrong-draft-${n}`]
    );
    const sentRow = await pool.query(
      `INSERT INTO proposals (prospect_id, version, status, slug, to_email, subject, body, followup1, sent_at, followup1_due_at, sender_email)
       VALUES ($1, 2, 'sent', $2, 'test+wrong2@example.com', 'ideas', 'Hello.', 'Checking back.', NOW(), NOW() - INTERVAL '1 hour', $3)
       RETURNING id`,
      [prospect.id, `wrong-sent-${n}`, OLD]
    );
    const other = await held('other-reason', { prospect, stop_reason: UNCERTAIN });
    const stopped = await held('stopped-reason', { prospect, stop_reason: 'Stopped by Kelby' });
    for (const id of [draft.rows[0].id, sentRow.rows[0].id, other.id, stopped.id]) {
      const before = await rowOf(id);
      const res = await postProposal(id, 'send-as-new', {});
      assert.equal(res.status, 409, res.text);
      assert.equal(res.json.error, send.SEND_AS_NEW_INELIGIBLE);
      assert.deepEqual(await rowOf(id), before);
    }
    assert.equal(sent.length, 0);
    const missing = await postProposal(999999999, 'send-as-new', {});
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'Not found');
  });

  it('refuses a null sending address and does not send', async () => {
    await connectOauth('');
    const row = await held('no-sender');
    const before = await rowOf(row.id);
    const res = await postProposal(row.id, 'send-as-new', {});
    assert.equal(res.status, 400, res.text);
    assert.equal(res.json.error, 'No sending address. Connect Gmail in Settings.');
    assert.equal(sent.length, 0);
    assert.deepEqual(await rowOf(row.id), before);
  });

  it('refuses outside the send window and leaves the hold', async () => {
    const saved = cfg.SEND_HOURS.slice();
    cfg.SEND_HOURS = [0, 0];
    try {
      const row = await held('window');
      const before = await rowOf(row.id);
      const res = await postProposal(row.id, 'send-as-new', {});
      assert.equal(res.status, 409, res.text);
      assert.equal(res.json.error, send.SEND_AS_NEW_WINDOW);
      assert.equal(sent.length, 0);
      assert.deepEqual(await rowOf(row.id), before);
    } finally {
      cfg.SEND_HOURS = saved;
    }
  });

  it('refuses when the daily cap is reached and leaves the hold', async () => {
    const saved = cfg.SEND_DAILY_LIMIT;
    cfg.SEND_DAILY_LIMIT = 1;
    const filler = await lead('cap-filler');
    await pool.query(
      `INSERT INTO proposals (prospect_id, version, status, slug, to_email, subject, body, sent_at, followup1_due_at)
       VALUES ($1, 1, 'sent', $2, 'test+cap@example.com', 'ideas', 'Hello.', NOW(), NOW() + INTERVAL '30 days')`,
      [filler.id, `cap-filler-${n}`]
    );
    try {
      const row = await held('cap');
      const before = await rowOf(row.id);
      const res = await postProposal(row.id, 'send-as-new', {});
      assert.equal(res.status, 429, res.text);
      assert.equal(res.json.error, 'Daily send limit (1) reached. Try again tomorrow.');
      assert.equal(sent.length, 0);
      assert.deepEqual(await rowOf(row.id), before);
    } finally {
      cfg.SEND_DAILY_LIMIT = saved;
    }
  });

  it('refuses when the lead recheck blocks the stage and leaves the hold', async () => {
    const row = await held('stage');
    await pool.query(`UPDATE prospects SET stage = 'responded' WHERE id = $1`, [row.prospect.id]);
    const before = await rowOf(row.id);
    const res = await postProposal(row.id, 'send-as-new', {});
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.error, 'Lead moved to responded.');
    assert.equal(sent.length, 0);
    assert.deepEqual(await rowOf(row.id), before);
  });

  it('refuses do-not-contact, including an opt-out, and leaves the hold', async () => {
    const row = await held('dnc');
    await pool.query(
      `UPDATE prospects SET do_not_contact = TRUE, do_not_contact_source = 'opt_out' WHERE id = $1`,
      [row.prospect.id]
    );
    const before = await rowOf(row.id);
    const res = await postProposal(row.id, 'send-as-new', {});
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.error, `${row.prospect.company} is marked do-not-contact.`);
    assert.equal(sent.length, 0);
    assert.deepEqual(await rowOf(row.id), before);
  });

  it('refuses an archived lead and a pest-named lead before any send', async () => {
    const archived = await held('archived');
    await pool.query(`UPDATE prospects SET archived_at = NOW() WHERE id = $1`, [archived.prospect.id]);
    const archivedBefore = await rowOf(archived.id);
    const archivedRes = await postProposal(archived.id, 'send-as-new', {});
    assert.equal(archivedRes.status, 409, archivedRes.text);
    assert.equal(archivedRes.json.error, 'This lead is archived.');
    assert.deepEqual(await rowOf(archived.id), archivedBefore);

    const pest = await held('pest', { company: `TEST: Pest Control ${n}` });
    const pestBefore = await rowOf(pest.id);
    const pestRes = await postProposal(pest.id, 'send-as-new', {});
    assert.equal(pestRes.status, 409, pestRes.text);
    assert.match(pestRes.json.error, /pest control/i);
    assert.deepEqual(await rowOf(pest.id), pestBefore);
    assert.equal(sent.length, 0);
  });

  it('a lead that becomes do-not-contact after the claim is not mailed', async () => {
    const row = await held('recheck');
    let checks = 0;
    send._beforeTransport(async () => {
      checks += 1;
      if (checks >= 2) {
        await pool.query(
          `UPDATE prospects SET do_not_contact = TRUE, do_not_contact_source = 'opt_out' WHERE id = $1`,
          [row.prospect.id]
        );
      }
    });
    const res = await postProposal(row.id, 'send-as-new', {});
    assert.equal(res.status, 409, res.text);
    assert.match(res.json.error, /do-not-contact/);
    assert.equal(sent.length, 0);
    assert.ok(checks >= 2);
    const after = await rowOf(row.id);
    assert.equal(after.status, 'manual_review');
    assert.equal(after.stop_reason, send.STALE_MAILBOX_REASON);
    assert.equal(after.sender_email, OLD);
    assert.equal(after.thread_id, 'thr-old-recheck');
    assert.equal(after.message_id, '<old-recheck@example.com>');
    assert.equal(after.followup1_sent_at, null);
    assert.equal(after.send_attempt_key, null);
  });

  it('two overlapping calls produce one send', async () => {
    const row = await held('race');
    let release = () => {};
    const hold = new Promise((resolve) => { release = resolve; });
    let entered = () => {};
    const inside = new Promise((resolve) => { entered = resolve; });
    let calls = 0;
    send._setTransport({
      async sendMail(mail) {
        calls += 1;
        sent.push(mail);
        if (calls === 1) {
          entered();
          await hold;
        }
        return { messageId: `<race-${calls}@example.com>`, threadId: `thr-race-${calls}`, id: `gm-race-${calls}` };
      },
    });
    const firstP = postProposal(row.id, 'send-as-new', {});
    const started = await Promise.race([
      inside,
      new Promise((_, reject) => setTimeout(() => reject(new Error('send did not start')), 8000)),
    ]);
    assert.equal(started, undefined);
    try {
      const mid = await rowOf(row.id);
      assert.equal(mid.status, 'manual_review');
      assert.equal(mid.stop_reason, send.STALE_MAILBOX_REASON);
      assert.ok(mid.send_attempt_key);
      assert.equal(mid.followup1_sent_at, null);
      const second = await postProposal(row.id, 'send-as-new', {});
      assert.equal(second.status, 409, second.text);
      assert.equal(second.json.error, 'Already sending.');
      assert.equal(calls, 1);
      release();
      const first = await firstP;
      assert.equal(first.status, 200, first.text);
      assert.equal(calls, 1);
      assert.equal('threadId' in sent[0], false);
      assert.equal('inReplyTo' in sent[0], false);
      const after = await rowOf(row.id);
      assert.equal(after.status, 'sent');
      assert.equal(after.thread_id, 'thr-race-1');
      assert.equal(after.message_id, '<race-1@example.com>');
      assert.equal(after.sender_email, OAUTH);
      assert.equal(after.send_attempt_key, null);
    } finally {
      release();
      await firstP.catch(() => {});
    }
  });

  it('the scheduled follow-up path never sends a manual_review row', async () => {
    await deferSentFollowups();
    const heldRow = await held('never', { sender: OAUTH, thread_id: 'thr-held-never', message_id: '<held-never@example.com>' });
    const prospect = await lead('never-live');
    const { rows } = await pool.query(
      `INSERT INTO proposals (
         prospect_id, version, status, slug, to_email, to_name, subject, body, followup1,
         sent_at, followup1_due_at, message_id, thread_id, sender_email
       ) VALUES (
         $1, 1, 'sent', $2, 'test+never-live@example.com', 'Dana', 'ideas for sample heating', 'Hello.',
         'A normal follow-up.', NOW() - INTERVAL '4 days', NOW() - INTERVAL '1 hour',
         '<live-never@example.com>', 'thr-live-never', $3
       ) RETURNING id`,
      [prospect.id, `never-live-${n}`, OAUTH]
    );
    sent.length = 0;
    const tick = await send.senderTick();
    assert.equal(tick.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].threadId, 'thr-live-never');
    assert.equal(sent[0].inReplyTo, '<live-never@example.com>');
    const still = await rowOf(heldRow.id);
    assert.equal(still.status, 'manual_review');
    assert.equal(still.stop_reason, send.STALE_MAILBOX_REASON);
    assert.equal(still.followup1_sent_at, null);
    assert.equal(still.thread_id, 'thr-held-never');
    assert.equal(still.sender_email, OAUTH);
    const again = await send.sendDueFollowups();
    assert.equal(again.sent, 0);
    assert.equal(sent.length, 1);
    const after = await rowOf(heldRow.id);
    assert.equal(after.status, 'manual_review');
    assert.equal(after.followup1_sent_at, null);
    const live = await rowOf(rows[0].id);
    assert.ok(live.followup1_sent_at);
  });

  it('a stale send-as-new claim is not mailed by the sweep', async () => {
    await deferSentFollowups();
    const stale = await held('stale-claim', {
      send_attempt_key: 'stale-key-1',
      send_attempted_at: new Date(Date.now() - 20 * 60 * 1000),
    });
    const fresh = await held('fresh-claim', {
      send_attempt_key: 'fresh-key-1',
      send_attempted_at: new Date(),
    });
    sent.length = 0;
    await send.sendDueFollowups();
    assert.equal(sent.length, 0);
    const stopped = await rowOf(stale.id);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.stop_reason, UNCERTAIN);
    assert.equal(stopped.send_attempt_key, null);
    const waiting = await rowOf(fresh.id);
    assert.equal(waiting.status, 'manual_review');
    assert.equal(waiting.stop_reason, send.STALE_MAILBOX_REASON);
    assert.equal(waiting.send_attempt_key, 'fresh-key-1');
    assert.equal(waiting.followup1_sent_at, null);
    const retry = await postProposal(stale.id, 'send-as-new', {});
    assert.equal(retry.status, 409);
    assert.equal(sent.length, 0);
  });

  it('sends follow-up 2 when follow-up 1 already went', async () => {
    const row = await held('fu2', {
      followup1_sent_at: new Date(Date.now() - 6 * 86400000),
      followup2: 'Last note from me.',
    });
    const res = await postProposal(row.id, 'send-as-new', {});
    assert.equal(res.status, 200, res.text);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Last note from me\./);
    assert.equal(sent[0].text.includes('Checking back on the notes.'), false);
    assert.equal('threadId' in sent[0], false);
    assert.equal('inReplyTo' in sent[0], false);
    const after = await rowOf(row.id);
    assert.equal(after.status, 'sent');
    assert.ok(after.followup1_sent_at);
    assert.ok(after.followup2_sent_at);
    assert.equal(after.message_id, '<new-1@example.com>');
    assert.equal(after.thread_id, 'thr-new-1');
    assert.equal(after.sender_email, OAUTH);
  });

  it('a transport failure leaves the hold so a later click can send once', async () => {
    const row = await held('fail');
    send._setTransport({
      async sendMail() { throw Object.assign(new Error('smtp down'), { code: 'ECONNECTION' }); },
    });
    const failed = await postProposal(row.id, 'send-as-new', {});
    assert.equal(failed.status, 502, failed.text);
    assert.equal(failed.json.error, 'The email didn\'t send. Try again.');
    const mid = await rowOf(row.id);
    assert.equal(mid.status, 'manual_review');
    assert.equal(mid.stop_reason, send.STALE_MAILBOX_REASON);
    assert.equal(mid.send_attempt_key, null);
    assert.equal(mid.followup1_sent_at, null);
    assert.equal(mid.sender_email, OLD);
    assert.equal(mid.thread_id, 'thr-old-fail');
    useTransport();
    const ok = await postProposal(row.id, 'send-as-new', {});
    assert.equal(ok.status, 200, ok.text);
    assert.equal(sent.length, 1);
    assert.equal(ok.json.sender_email, OAUTH);
  });

  it('an uncertain send is not retried', async () => {
    const row = await held('uncertain');
    send._failNextPostSend();
    const res = await postProposal(row.id, 'send-as-new', {});
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.error, UNCERTAIN);
    assert.equal(sent.length, 1);
    const after = await rowOf(row.id);
    assert.equal(after.status, 'stopped');
    assert.equal(after.stop_reason, UNCERTAIN);
    assert.equal(after.followup1_sent_at, null);
    const again = await postProposal(row.id, 'send-as-new', {});
    assert.equal(again.status, 409);
    assert.equal(again.json.error, send.SEND_AS_NEW_INELIGIBLE);
    assert.equal(sent.length, 1);
  });

  it('refuses an empty follow-up and a recipient that is not canonical', async () => {
    const empty = await held('empty', { followup1: '   ', followup2: null });
    const emptyBefore = await rowOf(empty.id);
    const emptyRes = await postProposal(empty.id, 'send-as-new', {});
    assert.equal(emptyRes.status, 409, emptyRes.text);
    assert.equal(emptyRes.json.error, send.SEND_AS_NEW_EMPTY);
    assert.deepEqual(await rowOf(empty.id), emptyBefore);

    const bad = await held('bad-to', { to_email: 'not an email' });
    const badBefore = await rowOf(bad.id);
    const badRes = await postProposal(bad.id, 'send-as-new', {});
    assert.equal(badRes.status, 400, badRes.text);
    assert.match(badRes.json.error, /To/);
    assert.deepEqual(await rowOf(bad.id), badBefore);
    assert.equal(sent.length, 0);
  });

  it('uses the same API key guard as the other proposal actions', async () => {
    const row = await held('auth');
    const before = await rowOf(row.id);
    const missing = await postProposal(row.id, 'send-as-new', {}, { 'content-type': 'application/json' });
    assert.equal(missing.status, 401);
    assert.equal(missing.json.error, 'Missing or invalid API key');
    const wrong = await postProposal(row.id, 'send-as-new', {}, {
      'content-type': 'application/json',
      'x-api-key': 'not-the-key',
    });
    assert.equal(wrong.status, 401);
    for (const id of ['abc', '0', '1.2', '1234567890']) {
      const bad = await postProposal(id, 'send-as-new', {});
      assert.equal(bad.status, 400, id);
      assert.equal(bad.json.error, 'Bad request.');
    }
    assert.equal(sent.length, 0);
    assert.deepEqual(await rowOf(row.id), before);
  });
});
