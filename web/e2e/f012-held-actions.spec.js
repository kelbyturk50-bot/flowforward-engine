import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

// After shots for the held-follow-up drawer. Before shots were taken from
// main, before these controls existed, and are already in the same folder.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCS = path.resolve(HERE, '../../docs/screenshots/f012-held-actions');

const STALE = 'Needs manual review: this follow-up was started from another mailbox';
const HELD = 'This follow-up is held because it was started from the old mailbox. It won\'t be sent from the new one. Check the old mailbox for a reply before you act. The CRM can\'t see replies there.';
const CONFIRM = 'This records the follow-up as sent. It does not send an email. Follow-ups will resume from the current mailbox. An opt-out sent to the old mailbox wouldn\'t be seen.';
const EMAIL_REFUSAL = 'This follow-up still belongs to the old mailbox\'s email, so it can\'t be marked sent. Nothing was changed.';
const BLOCKED = 'Can\'t mark as sent: this follow-up still belongs to the old mailbox\'s thread. Send it as a new email, stop the sequence, mark it replied, or reconnect the old mailbox and use Restore.';

const cors = {
  'access-control-allow-origin': 'http://localhost:5173',
  'access-control-allow-headers': 'content-type, x-api-key',
  'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
};

function held(patch = {}) {
  return {
    id: 9,
    prospect_id: 3,
    version: 1,
    status: 'manual_review',
    company: 'TEST: Peak Plumbing',
    industry: 'Plumbing',
    city: 'Ogden',
    state: 'UT',
    subject: 'ideas for sample heating',
    body: 'Hi Dana,\n\nA short note.\n\nKelby',
    followup1: 'Checking back.',
    followup2: 'Last note.',
    to_email: 'test+held@peak.test',
    to_name: 'Dana',
    stop_reason: STALE,
    error: STALE,
    sender_email: 'old@old-mailbox.test',
    thread_id: 'thr-old',
    message_id: '<old@example.com>',
    sent_at: '2026-11-01T18:00:00.000Z',
    analysis: { snapshot: 'Owner-operated shop.', fit_verdict: 'good' },
    versions: [{ id: 9, version: 1, status: 'manual_review' }],
    preview: { first: 'Hi Dana', followup1: 'Checking back.', followup2: 'Last note.' },
    onepager: { headline: 'A sample page', observations: [{ title: 'Calls', detail: 'After hours' }] },
    onepager_url: 'https://example.test/p/peak',
    created_at: '2026-11-01T18:00:00.000Z',
    updated_at: '2026-12-01T18:00:00.000Z',
    fit_score: 84,
    fit_tier: 'A',
    rating: 4.7,
    review_count: 60,
    prototype: null,
    cost_usd: 0.11,
    ...patch,
  };
}

let current = held();

function heldOpen() {
  return held({ thread_id: null, message_id: null, sender_email: null });
}

const summary = {
  eligible_leads: 1,
  daily_limit: 20,
  sent_today: 0,
  spend_this_month: 0.11,
  running: false,
  setup: [],
  halt: null,
  counts: { review: 0, out: 0, replied: 0, flagged: 0, closed: 1 },
  config: {
    tiers: ['A'],
    auto_draft: false,
    excluded: ['Pest Control'],
    reviews: false,
    web_search: false,
    model: 'test-model',
    nightly_count: 0,
    cron: '0 3 * * *',
    followup_days: [3, 10],
    sender: { name: 'Test Sender', email: 'sender@example.test', calendly: 'https://example.test/book', address: '1 Test St' },
  },
};

function json(route, status, body) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    headers: cors,
    body: JSON.stringify(body),
  });
}

async function boot(page) {
  await page.addInitScript(() => {
    localStorage.setItem('ff.apiKey', 'screenshot-test-key-not-a-secret');
    localStorage.removeItem('ff.apiUrl');
  });
  await page.route('http://localhost:3000/**', async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const { pathname } = new URL(request.url());
    if (pathname === '/api/flags') return json(route, 200, { flags: [] });
    if (pathname === '/api/focus') {
      return json(route, 200, {
        counts: { proposals_to_review: 0, a_tier_open: 1, hot: 0, pipeline_value: 0, active_projects: 0, proposal_replies_7d: 0 },
        followups_due: [],
        top_new_leads: [],
        gone_quiet: [],
        task_queue: [],
      });
    }
    if (pathname === '/api/proposals/jobs') return json(route, 200, { jobs: [], unreviewed: 0, inbox_waiting: 0, inbox_working: 0 });
    if (pathname === '/api/proposals/summary') return json(route, 200, summary);
    if (pathname === '/api/demo-view-tasks') return json(route, 404, { error: 'not_found' });
    if (pathname === '/api/today/call-list') return json(route, 200, { enabled: false, items: [] });
    if (pathname === '/api/chat/facts') return json(route, 200, { facts: [] });
    if (pathname === '/api/inbox') return json(route, 200, { items: [], counts: { needs: 0, fyi: 0, handled: 0, working: 0, waiting: 0 } });
    if (request.method() === 'POST' && pathname === '/api/proposals/9/mark-sent') {
      return json(route, 409, { error: STALE });
    }
    if (pathname === '/api/proposals') return json(route, 200, { proposals: [current] });
    if (pathname === '/api/proposals/9' && request.method() === 'GET') return json(route, 200, current);
    return json(route, 200, {});
  });
}

async function openHeld(page) {
  await page.goto('/#/proposals?tab=closed');
  await page.getByRole('button', { name: /TEST: Peak Plumbing/ }).click();
  const drawer = page.getByRole('dialog', { name: 'Proposal for TEST: Peak Plumbing' });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText(HELD)).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Mark sent' })).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Send as new email' })).toBeVisible();
  await expect(drawer.getByText(/may have gone out/)).toHaveCount(0);
  return drawer;
}

async function ready(page) {
  await page.evaluate(async () => { await document.fonts.ready; });
}

async function noOverflow(page) {
  const extra = await page.evaluate(() => {
    const pageExtra = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const drawer = document.querySelector('.drawer');
    const drawerExtra = drawer ? drawer.scrollWidth - drawer.clientWidth : 0;
    return Math.max(pageExtra, drawerExtra);
  });
  expect(extra).toBeLessThanOrEqual(1);
}

async function show(page, selector) {
  await page.evaluate((sel) => {
    const scroller = document.querySelector('.drawer');
    const node = document.querySelector(sel);
    if (!scroller || !node) return;
    const pad = 12;
    const viewTop = scroller.getBoundingClientRect().top + pad;
    const viewBottom = scroller.getBoundingClientRect().bottom - pad;
    const rect = node.getBoundingClientRect();
    if (rect.bottom > viewBottom) scroller.scrollTop += rect.bottom - viewBottom;
    const next = node.getBoundingClientRect();
    if (next.top < viewTop) scroller.scrollTop -= viewTop - next.top;
  }, selector);
}

async function shoot(page, drawer, name) {
  await ready(page);
  await noOverflow(page);
  await drawer.screenshot({ path: path.join(DOCS, `${name}.png`) });
}

test.describe('F-012 held follow-up actions', () => {
  test.use({ timezoneId: 'America/Denver', locale: 'en-US', colorScheme: 'light' });
  test.beforeAll(() => { mkdirSync(DOCS, { recursive: true }); });

  for (const width of [375, 1280]) {
    test(`after states at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      current = heldOpen();
      await boot(page);
      const drawer = await openHeld(page);
      await expect(drawer.getByRole('button', { name: 'Restore' })).toBeDisabled();
      await expect(drawer.getByRole('button', { name: 'Mark sent' })).toBeEnabled();
      await show(page, '.held-followup');
      await shoot(page, drawer, `after-default-${width}`);

      await drawer.getByRole('button', { name: 'Mark sent' }).click();
      const confirm = drawer.getByRole('alertdialog', { name: 'Confirm mark sent' });
      await expect(confirm).toBeVisible();
      await expect(confirm).toContainText(CONFIRM);
      await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeVisible();
      await show(page, '#held-confirm');
      await shoot(page, drawer, `after-mark-sent-confirm-${width}`);

      await confirm.getByRole('button', { name: 'Yes, mark as sent' }).click();
      const alert = drawer.getByRole('alert');
      await expect(alert).toContainText(EMAIL_REFUSAL);
      await show(page, '#held-error');
      await shoot(page, drawer, `after-error-${width}`);

      if (width === 375) {
        current = held();
        await page.reload();
        await page.getByRole('button', { name: /TEST: Peak Plumbing/ }).click();
        const blocked = page.getByRole('dialog', { name: 'Proposal for TEST: Peak Plumbing' });
        await expect(blocked.getByText(BLOCKED)).toBeVisible();
        await expect(blocked.getByRole('button', { name: 'Mark sent' })).toBeDisabled();
        await show(page, '.held-followup');
        await shoot(page, blocked, 'after-mark-sent-disabled-375');
      }
    });
  }
});
