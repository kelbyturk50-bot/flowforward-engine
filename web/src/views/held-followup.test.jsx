import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../api';
import { summary } from '../test/fixtures.js';
import { installApiDefaults } from '../test/defaults.js';
import { Toaster, proposalStatusCopy } from '../ui';
import ProposalDrawer from './ProposalDrawer';
import Proposals from './Proposals';
import {
  HELD_MAILBOX_COPY,
  ALREADY_SENDING,
  MARK_SENT_BLOCKED_EMAIL,
  MARK_SENT_BLOCKED_EMAIL_NO_SEND,
  MARK_SENT_BLOCKED_THREAD,
  MARK_SENT_BLOCKED_THREAD_NO_SEND,
  MARK_SENT_CHECKING,
  MARK_SENT_CONFIRM,
  MARK_SENT_DNC_THREAD,
  MARK_SENT_NEXT,
  MARK_SENT_EMAIL,
  MARK_SENT_THREAD,
  MARK_SENT_UNKNOWN,
  RESTORE_ARCHIVED,
  RESTORE_CHECKING,
  RESTORE_PEST,
  RESTORE_READY,
  RESTORE_REFUSED,
  RESTORE_UNAVAILABLE,
  RESTORE_UNKNOWN,
  SAVED_REFRESH,
  SEND_AS_NEW_CHECKING,
  SEND_AS_NEW_NEEDS_RECIPIENT,
  SEND_AS_NEW_NO_ADDRESS,
  SEND_AS_NEW_UNKNOWN,
  STALE_MAILBOX_REASON,
  UNCERTAIN_OUTCOME,
  UNCERTAIN_OUTCOME_NOTE,
  canonicalSenderAddress,
  heldFollowupWhich,
  heldRefusalCopy,
  isStaleMailboxHold,
  markSentState,
  restoreState,
  sameSenderAddress,
  sendAsNewConfirmBody,
  sendAsNewPreview,
  sendAsNewState,
  subjectForNewEmail,
} from './held-followup.js';
import { isPestCompanyName } from './pest-name.js';

const require = createRequire(import.meta.url);
const serverPest = require('../../../src/scoring/industry.js');

const props = { id: 9, onClose: () => {}, bump: () => {}, openLead: () => {}, openProposal: () => {} };

const MAIL_FOOTER = '\n\n--\nFlowForward · 1 Test St\nNot interested? Reply "no thanks" and I won\'t reach out again.';

const foreign = {
  id: 9,
  prospect_id: 3,
  version: 1,
  status: 'manual_review',
  company: 'TEST: Peak Plumbing',
  industry: 'Plumbing',
  city: 'Ogden',
  subject: 'ideas for sample heating',
  body: 'Hi Dana',
  followup1: 'Checking back.',
  followup2: 'Last note.',
  to_email: 'test+held@peak.test',
  to_name: 'Dana',
  stop_reason: STALE_MAILBOX_REASON,
  error: STALE_MAILBOX_REASON,
  sender_email: 'old@old-mailbox.test',
  thread_id: 'thr-old',
  message_id: '<old@example.com>',
  sent_at: '2026-11-01T18:00:00.000Z',
  analysis: {},
  versions: [{ id: 9, version: 1, status: 'manual_review' }],
  preview: {
    first: `Hi Dana${MAIL_FOOTER}`,
    followup1: `Checking back.${MAIL_FOOTER}`,
    followup2: `Last note.${MAIL_FOOTER}`,
  },
  onepager: {},
  onepager_url: 'https://api.test/p/x',
  updated_at: '2026-12-01T00:00:00.000Z',
  created_at: '2026-11-01T00:00:00.000Z',
  fit_score: 84,
  fit_tier: 'A',
  cost_usd: 0.11,
  prototype: null,
};

const sameMailbox = { ...foreign, sender_email: 'sender@example.test' };

function summaryWith(email) {
  return {
    ...summary,
    config: { ...summary.config, sender: { ...summary.config.sender, email } },
  };
}

function nextRow(patch) {
  return { ...foreign, ...patch, updated_at: '2026-12-07T01:00:00.000Z' };
}

beforeEach(() => { installApiDefaults(); });

describe('held follow-up rules', () => {
  it('matches the server mailbox comparison and only the exact hold', () => {
    expect(isStaleMailboxHold(foreign)).toBe(true);
    expect(isStaleMailboxHold({ ...foreign, status: 'stopped' })).toBe(false);
    expect(isStaleMailboxHold({ ...foreign, stop_reason: 'Needs manual review: the send outcome is uncertain' })).toBe(false);
    expect(isStaleMailboxHold({ ...foreign, stop_reason: `${STALE_MAILBOX_REASON} ` })).toBe(false);
    expect(sameSenderAddress('Sender@Example.test', 'sender@example.test')).toBe(true);
    expect(sameSenderAddress(' sender@example.test ', 'sender@example.test')).toBe(true);
    expect(sameSenderAddress(null, 'sender@example.test')).toBe(false);
    expect(sameSenderAddress('old@old-mailbox.test', 'sender@example.test')).toBe(false);
    expect(sameSenderAddress('not an email', 'not an email')).toBe(false);
    expect(canonicalSenderAddress('Sender@Example.test')).toBe('sender@example.test');
  });

  it('keeps Restore off until the summary says the old mailbox is connected', () => {
    expect(restoreState(sameMailbox, { phase: 'loading', email: null }).enabled).toBe(false);
    expect(restoreState(sameMailbox, { phase: 'loading', email: null }).reason).toBe(RESTORE_CHECKING);
    expect(restoreState(sameMailbox, { phase: 'error', email: null }).reason).toBe(RESTORE_UNKNOWN);
    expect(restoreState(foreign, { phase: 'ready', email: 'sender@example.test' })).toEqual({
      enabled: false,
      reason: RESTORE_UNAVAILABLE,
    });
    expect(restoreState(sameMailbox, { phase: 'ready', email: 'Sender@Example.test' })).toEqual({
      enabled: true,
      reason: RESTORE_READY,
    });
    expect(restoreState({ ...sameMailbox, sender_email: null }, { phase: 'ready', email: 'sender@example.test' }).enabled).toBe(false);
    const ready = { phase: 'ready', email: 'sender@example.test' };
    expect(restoreState({ ...sameMailbox, archived_at: '2026-11-01T00:00:00.000Z' }, ready)).toEqual({
      enabled: false,
      reason: RESTORE_ARCHIVED,
    });
    expect(restoreState({ ...sameMailbox, archived_at: null }, ready).enabled).toBe(true);
    expect(restoreState({ ...sameMailbox, company: 'Terminix' }, ready)).toEqual({
      enabled: false,
      reason: RESTORE_PEST,
    });
    expect(restoreState({ ...sameMailbox, company: 'Orkin Street Landscaping' }, ready).enabled).toBe(true);
    const { company, ...noCompany } = sameMailbox;
    expect(company).toBe('TEST: Peak Plumbing');
    expect(restoreState(noCompany, ready).enabled).toBe(true);
  });

  it('disables Mark sent when a thread or message still belongs to another mailbox', () => {
    const ready = { phase: 'ready', email: 'sender@example.test' };
    const open = { ...foreign, thread_id: null, message_id: null, sender_email: null };
    expect(markSentState(open, { phase: 'loading', email: null })).toEqual({ enabled: true, reason: '' });
    expect(markSentState(open, ready)).toEqual({ enabled: true, reason: '' });
    expect(markSentState(foreign, { phase: 'loading', email: null })).toEqual({
      enabled: false,
      reason: MARK_SENT_CHECKING,
    });
    expect(markSentState(foreign, { phase: 'error', email: null })).toEqual({
      enabled: false,
      reason: MARK_SENT_UNKNOWN,
    });
    expect(markSentState(foreign, ready)).toEqual({ enabled: false, reason: MARK_SENT_BLOCKED_THREAD });
    expect(markSentState({ ...foreign, thread_id: null }, ready)).toEqual({
      enabled: false,
      reason: MARK_SENT_BLOCKED_EMAIL,
    });
    expect(markSentState(sameMailbox, ready)).toEqual({ enabled: true, reason: '' });
    expect(MARK_SENT_BLOCKED_THREAD).toBe(`Can't mark as sent: this follow-up still belongs to the old mailbox's thread. ${MARK_SENT_NEXT}`);
    expect(MARK_SENT_BLOCKED_EMAIL).toBe(`Can't mark as sent: this follow-up still belongs to the old mailbox's email. ${MARK_SENT_NEXT}`);
    expect(MARK_SENT_BLOCKED_EMAIL).not.toMatch(/thread/i);
    expect(MARK_SENT_NEXT).not.toMatch(/thread/i);
    expect(MARK_SENT_EMAIL).not.toMatch(/thread/i);
    const openArchived = { ...open, archived_at: '2026-11-01T00:00:00.000Z' };
    expect(markSentState(openArchived, ready)).toEqual({ enabled: false, reason: RESTORE_ARCHIVED });
    expect(markSentState({ ...open, company: 'Terminix' }, ready)).toEqual({ enabled: false, reason: RESTORE_PEST });
    expect(markSentState({ ...foreign, archived_at: '2026-11-01T00:00:00.000Z' }, ready).reason).toBe(RESTORE_ARCHIVED);
  });

  it('enables Send as new email only for a known sending address, and not for the window or cap', () => {
    const ready = { phase: 'ready', email: 'sender@example.test' };
    expect(sendAsNewState(foreign, ready)).toEqual({ enabled: true, reason: '' });
    expect(sendAsNewState(foreign, { phase: 'loading', email: null })).toEqual({
      enabled: false,
      reason: SEND_AS_NEW_CHECKING,
    });
    expect(sendAsNewState(foreign, { phase: 'error', email: null })).toEqual({
      enabled: false,
      reason: SEND_AS_NEW_UNKNOWN,
    });
    expect(sendAsNewState(foreign, { phase: 'ready', email: null })).toEqual({
      enabled: false,
      reason: SEND_AS_NEW_NO_ADDRESS,
    });
    expect(sendAsNewState(foreign, { phase: 'ready', email: '   ' })).toEqual({
      enabled: false,
      reason: SEND_AS_NEW_NO_ADDRESS,
    });
    expect(sendAsNewState({ ...foreign, archived_at: '2026-11-01T00:00:00.000Z' }, ready)).toEqual({
      enabled: false,
      reason: RESTORE_ARCHIVED,
    });
    expect(sendAsNewState({ ...foreign, company: 'Terminix' }, ready)).toEqual({
      enabled: false,
      reason: RESTORE_PEST,
    });
    expect(sendAsNewState({ ...foreign, company: 'Orkin Street Landscaping' }, ready).enabled).toBe(true);
    expect(sendAsNewState({ ...foreign, company: 'Terminix', archived_at: '2026-11-01T00:00:00.000Z' }, ready)).toEqual({
      enabled: false,
      reason: RESTORE_PEST,
    });
    expect(sendAsNewState({ ...foreign, archived_at: '2026-11-01T00:00:00.000Z', do_not_contact: true }, ready)).toEqual({
      enabled: false,
      reason: RESTORE_ARCHIVED,
    });
    expect(sendAsNewState({ ...foreign, do_not_contact: true }, ready)).toEqual({
      enabled: false,
      reason: 'TEST: Peak Plumbing is marked do-not-contact.',
    });
    expect(sendAsNewState({ ...foreign, do_not_contact: false }, ready).enabled).toBe(true);
    expect(sendAsNewState({ ...foreign, to_email: null }, ready)).toEqual({
      enabled: false,
      reason: SEND_AS_NEW_NEEDS_RECIPIENT,
    });
    expect(sendAsNewState({ ...foreign, to_email: '   ' }, ready).reason).toBe(SEND_AS_NEW_NEEDS_RECIPIENT);
    expect(sendAsNewState({ ...foreign, to_email: '' }, ready).reason).toBe(SEND_AS_NEW_NEEDS_RECIPIENT);
    expect(markSentState({ ...foreign, do_not_contact: true }, ready)).toEqual({
      enabled: false,
      reason: MARK_SENT_DNC_THREAD,
    });
    expect(MARK_SENT_DNC_THREAD).toBe('Can\'t mark as sent: this follow-up still belongs to the old mailbox\'s thread. Stop the sequence or mark it replied.');
    expect(MARK_SENT_DNC_THREAD).not.toMatch(/Send it as a new email/);
    expect(markSentState(foreign, { phase: 'ready', email: null }).reason).toBe(MARK_SENT_BLOCKED_THREAD_NO_SEND);
    expect(markSentState({ ...foreign, to_email: '' }, ready).reason).toBe(MARK_SENT_BLOCKED_THREAD_NO_SEND);
    expect(markSentState({ ...foreign, thread_id: null, to_email: '' }, ready).reason).toBe(MARK_SENT_BLOCKED_EMAIL_NO_SEND);
    expect(MARK_SENT_BLOCKED_THREAD_NO_SEND).not.toMatch(/Send it as a new email/);
    expect(sendAsNewConfirmBody('sender@example.test', 'test+held@peak.test')).toBe(
      'This sends the follow-up now as a new email from sender@example.test to test+held@peak.test. It won\'t be part of the old thread, and the subject won\'t start with Re:. A reply in the old mailbox won\'t show up here, so check there first.',
    );
    expect(heldRefusalCopy('send-as-new', ALREADY_SENDING)).toBe(ALREADY_SENDING);
    expect(heldRefusalCopy('mark-sent', ALREADY_SENDING)).toBe(ALREADY_SENDING);
    expect(heldRefusalCopy('restore', ALREADY_SENDING)).not.toMatch(/Nothing was changed/);
    expect(heldRefusalCopy('send-as-new', UNCERTAIN_OUTCOME)).toBe(UNCERTAIN_OUTCOME);
    expect(heldRefusalCopy('restore', UNCERTAIN_OUTCOME)).not.toMatch(/Nothing was changed/);
    expect(heldRefusalCopy('send-as-new', 'Missing or invalid API key')).toBe('Missing or invalid API key');
    expect(heldRefusalCopy('send-as-new', 'api_key_not_configured')).toBe('api_key_not_configured');
  });

  it('picks the held follow-up and strips every leading Re: the way the server does', () => {
    expect(heldFollowupWhich(foreign)).toBe('followup1');
    expect(heldFollowupWhich({ ...foreign, followup1: '   ' })).toBeNull();
    expect(heldFollowupWhich({ ...foreign, followup1_sent_at: '2026-11-04T00:00:00.000Z' })).toBe('followup2');
    expect(heldFollowupWhich({
      ...foreign,
      followup1_sent_at: '2026-11-04T00:00:00.000Z',
      followup2_sent_at: '2026-11-11T00:00:00.000Z',
    })).toBeNull();
    for (const subject of ['Re: ideas', 'RE: ideas', 're: ideas', 'Re : ideas', 'Re: Re: ideas', 'Re:Re: ideas', '  Re:   ideas  ']) {
      expect(subjectForNewEmail(subject)).toBe('ideas');
    }
    expect(subjectForNewEmail('Real heating')).toBe('Real heating');
    expect(subjectForNewEmail('Reply by Friday')).toBe('Reply by Friday');
    expect(subjectForNewEmail(null)).toBe('');
    const preview = sendAsNewPreview({ ...foreign, subject: 'Re: Re: ideas for sample heating' });
    expect(preview.label).toBe('Follow-up 1, as it will be sent');
    expect(preview.subject).toBe('ideas for sample heating');
    expect(preview.body).toBe(foreign.preview.followup1);
    expect(preview.body).toContain('Not interested? Reply "no thanks"');
    expect(preview.body).not.toBe(foreign.followup1);
    const last = sendAsNewPreview({ ...foreign, followup1_sent_at: '2026-11-04T00:00:00.000Z' });
    expect(last.label).toBe('Follow-up 2 (last), as it will be sent');
    expect(last.body).toBe(foreign.preview.followup2);
    const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
    const proposals = readFileSync(join(root, 'src/api/proposals.js'), 'utf8');
    const send = readFileSync(join(root, 'src/proposals/send.js'), 'utf8');
    expect(proposals).toMatch(/followup1: p\.followup1 \? send\.renderMessage\(p, 'followup1'\) : ''/);
    expect(proposals).toMatch(/followup2: p\.followup2 \? send\.renderMessage\(p, 'followup2'\) : ''/);
    expect(send).toContain('function renderMessage(p, which) {\n  return composed(p, which) + footer();\n}');
    expect(send).toContain('text: renderMessage(p, which),');
    expect(send).toContain('while (/^re\\s*:/i.test(text)) text = text.replace(/^re\\s*:/i, \'\').trim();');
    const readyFn = send.slice(send.indexOf('async function assertSendAsNewReady'), send.indexOf('function subjectForNewEmail'));
    expect(readyFn.indexOf('isPestCompanyName')).toBeLessThan(readyFn.indexOf('isArchivedLead'));
  });

  it('matches the server company-name gate', () => {
    const names = [
      'Terminix', 'Orkin', 'Rentokil', 'Truly Nolen', 'TrulyNolen', 'Rollins Inc', 'Rollins, Inc.',
      'Ecolab Pest', 'Arrow Exterminators', 'Western Exterminator', 'Massey Services', 'Moxie Pest',
      'Bulwark Exterminating', 'TEST: Peak Plumbing', 'Orkin Street Landscaping', 'Rollins Heating',
      'Aptive Electric', 'Hawx Heating', 'Massey Plumbing', 'Captive', 'Dorkin', 'Pestana', 'Compest',
      'Best', 'Truly Heating', 'Moxie HVAC', '', null,
    ];
    for (const name of names) {
      expect(isPestCompanyName(name)).toBe(serverPest.isPestCompanyName(name, ['Pest Control']));
    }
    expect(isPestCompanyName(`${'A'.repeat(201)}`)).toBe(true);
  });

  it('turns each server refusal into a sentence', () => {
    expect(heldRefusalCopy('mark-sent', STALE_MAILBOX_REASON, { thread_id: 'thr-old' })).toBe(MARK_SENT_THREAD);
    expect(heldRefusalCopy('mark-sent', STALE_MAILBOX_REASON, { message_id: '<old@example.com>' })).toBe(MARK_SENT_EMAIL);
    expect(heldRefusalCopy('mark-sent', STALE_MAILBOX_REASON, { thread_id: 'thr-old', message_id: '<old@example.com>' })).toBe(MARK_SENT_THREAD);
    expect(heldRefusalCopy('mark-sent', STALE_MAILBOX_REASON)).toBe(MARK_SENT_EMAIL);
    expect(HELD_MAILBOX_COPY).toBe('This follow-up is held because it was started from the old mailbox. It won\'t be sent from the new one. Check the old mailbox for a reply before you act. The CRM can\'t see replies there.');
    expect(MARK_SENT_CONFIRM).toBe('This records the follow-up as sent. It does not send an email. Follow-ups will resume from the current mailbox. An opt-out sent to the old mailbox wouldn\'t be seen.');
    expect(heldRefusalCopy('restore', STALE_MAILBOX_REASON)).toBe(RESTORE_REFUSED);
    expect(heldRefusalCopy('stop', 'Nothing to stop.')).toMatch(/nothing left to stop/i);
    expect(heldRefusalCopy('replied', 'Only a sequence that is out can be marked replied.')).toBe('Only a sequence that is out can be marked replied.');
    expect(heldRefusalCopy('mark-sent', 'Add a recipient email before marking this as sent.')).toMatch(/recipient email/);
    expect(heldRefusalCopy('mark-sent', 'No sending address. Connect Gmail in Settings.')).toMatch(/Connect Gmail/);
    expect(heldRefusalCopy('mark-sent', 'TEST: Peak Plumbing is marked do-not-contact.')).toMatch(/do-not-contact/);
    expect(heldRefusalCopy('mark-sent', 'Company name matches pest control — out of scope.')).toMatch(/pest control/);
    expect(heldRefusalCopy('restore', 'This lead is archived.')).toBe('This lead is archived.');
    expect(heldRefusalCopy('mark-sent', 'Cannot mark as sent — this proposal is manual_review.')).toMatch(/Cannot mark as sent/);
    expect(heldRefusalCopy('mark-sent', 'Another version is waiting for review.')).toMatch(/waiting for review/);
    expect(heldRefusalCopy('mark-sent', 'A proposal is already out for this lead. Stop that sequence first.')).toMatch(/already out/);
    expect(heldRefusalCopy('restore', 'Another version is already out for this lead.')).toMatch(/already out/);
    expect(heldRefusalCopy('restore', 'Only discarded or older versions can be restored.')).toMatch(/can't be restored/);
    expect(heldRefusalCopy('stop', 'Bad request.')).toMatch(/refused/);
    expect(heldRefusalCopy('stop', 'Not found')).toMatch(/no longer there/);
    expect(heldRefusalCopy('stop', 'Something went wrong.')).toMatch(/Nothing was changed/);
    expect(heldRefusalCopy('stop', '')).toMatch(/did not go through/);
    expect(proposalStatusCopy(foreign)).toBe(HELD_MAILBOX_COPY);
    expect(proposalStatusCopy(foreign)).not.toMatch(/may have gone out/);
    expect(proposalStatusCopy({
      status: 'stopped',
      stop_reason: 'Needs manual review: the send outcome is uncertain',
    })).toMatch(/may have gone out/);
  });
});

describe('held follow-up actions', () => {
  async function renderHeld(row = foreign) {
    api.proposal.mockResolvedValue(row);
    render(<ProposalDrawer {...props} />);
    const region = await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(screen.queryByText(RESTORE_CHECKING)).toBeNull());
    return region;
  }

  it('explains the hold and does not say the send may have gone out', async () => {
    const region = await renderHeld();
    expect(region).toHaveTextContent(HELD_MAILBOX_COPY);
    expect(region).toHaveTextContent(RESTORE_UNAVAILABLE);
    expect(screen.queryByText(/may have gone out/)).toBeNull();
    expect(screen.queryByText(STALE_MAILBOX_REASON)).toBeNull();
    expect(screen.getByText('Needs review')).toBeInTheDocument();
    const sendNew = screen.getByRole('button', { name: 'Send as new email' });
    expect(sendNew).toBeEnabled();
    expect(sendNew).not.toHaveClass('held-off');
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Approve and send' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Write a new version…' })).toBeNull();
    expect(api.proposalSummary).toHaveBeenCalled();
    const restore = screen.getByRole('button', { name: 'Restore' });
    expect(restore).toBeDisabled();
    expect(restore).toHaveAttribute('aria-describedby', 'held-restore-reason');
    expect(api.restoreProposal).not.toHaveBeenCalled();
  });

  it('posts send-as-new from the held panel, with one disabled fill and a 44px target', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(dir, 'HeldFollowupPanel.jsx'), 'utf8');
    const apiSrc = readFileSync(join(dir, '../api.js'), 'utf8');
    expect(src).not.toMatch(/SendAsNewEmailStub/);
    expect(src).toMatch(/Send as new email/);
    expect(src).toMatch(/sendAsNewProposal\(proposal\.id\)/);
    expect(apiSrc).toMatch(/sendAsNewProposal:\s*\(id\)\s*=>\s*request\('POST', `\/api\/proposals\/\$\{id\}\/send-as-new`, \{\}\)/);
    const css = readFileSync(join(dir, '../styles.css'), 'utf8');
    expect(css).toMatch(/\.held-followup \.btn \{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.held-actions \{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/\.held-followup \.btn\.held-off[\s\S]*background:\s*var\(--paper\)/);
    expect(css).toMatch(/\.held-actions \{[^}]*flex-direction:\s*column/);
    expect(css).toMatch(/\.held-send-preview-body \{[^}]*white-space:\s*pre-wrap/);
    expect(css).toMatch(/\.held-send-preview-body \{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.held-send-preview-body \{[^}]*overflow:\s*auto/);
    expect(css).toMatch(/\.held-send-preview-body \{[^}]*max-height:\s*9\.5rem/);
  });

  it('shows Restore when the summary mailbox matches, including case', async () => {
    api.proposalSummary.mockResolvedValue(summaryWith('Sender@Example.test'));
    await renderHeld(sameMailbox);
    const restore = screen.getByRole('button', { name: 'Restore' });
    expect(restore).toBeEnabled();
    expect(screen.getByText(RESTORE_READY)).toBeInTheDocument();
  });

  it('keeps Restore off while the summary is unread, then when the check fails', async () => {
    let resolveSummary;
    api.proposalSummary.mockReturnValue(new Promise((resolve) => { resolveSummary = resolve; }));
    api.proposal.mockResolvedValue(sameMailbox);
    const first = render(<ProposalDrawer {...props} />);
    expect(await screen.findByText(RESTORE_CHECKING)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled();
    expect(screen.getByText(SEND_AS_NEW_CHECKING)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send as new email' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send as new email' })).toHaveAttribute('aria-describedby', 'held-send-as-new-reason');
    resolveSummary(summaryWith('sender@example.test'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled());
    first.unmount();

    api.proposalSummary.mockRejectedValue(new Error('down'));
    api.proposal.mockResolvedValue(sameMailbox);
    const again = render(<ProposalDrawer {...props} />);
    expect(await screen.findByText(RESTORE_UNKNOWN)).toBeInTheDocument();
    expect(screen.getByText(SEND_AS_NEW_UNKNOWN)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Restore' }).at(-1)).toBeDisabled();
    expect(screen.getAllByRole('button', { name: 'Send as new email' }).at(-1)).toBeDisabled();
    api.proposalSummary.mockResolvedValue(summaryWith('sender@example.test'));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Restore' }).at(-1)).toBeEnabled());
    again.unmount();
  });

  it('does not offer these actions on other review rows, and does not read the mailbox', async () => {
    api.proposal.mockResolvedValue({
      ...foreign,
      stop_reason: 'transient_max_age',
      error: 'transient_max_age',
    });
    const uncertain = render(<ProposalDrawer {...props} />);
    expect(await screen.findByText('Gmail kept failing for 3 days, so we stopped retrying.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop sequence' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mark sent' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send as new email' })).toBeNull();
    expect(api.proposalSummary).not.toHaveBeenCalled();
    uncertain.unmount();

    api.proposal.mockResolvedValue({
      ...foreign,
      status: 'stopped',
      stop_reason: 'Needs manual review: the send outcome is uncertain',
      error: 'Needs manual review: the send outcome is uncertain',
    });
    render(<ProposalDrawer {...props} />);
    expect(await screen.findByText('The send may have gone out. Check Gmail before you retry it.')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Held follow-up' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mark replied' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send as new email' })).toBeNull();
  });

  it('uses the held explanation on the Closed list', async () => {
    api.proposalSummary.mockResolvedValue({ ...summary, counts: { ...summary.counts, closed: 1 } });
    api.proposals.mockImplementation(async (filters = {}) => (
      filters.view === 'closed' ? { proposals: [foreign] } : { proposals: [] }
    ));
    render(<Proposals version={1} bump={() => {}} openProposal={() => {}} />);
    await userEvent.click(await screen.findByRole('tab', { name: /Closed/ }));
    expect(await screen.findByText(HELD_MAILBOX_COPY)).toBeInTheDocument();
    expect(screen.queryByText(/may have gone out/)).toBeNull();
    expect(screen.queryByText(STALE_MAILBOX_REASON)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop sequence' })).toBeNull();
  });

  const confirms = [
    ['stop', 'Stop sequence', 'Confirm stop sequence', 'Yes, stop the sequence', /will not be sent/],
    ['replied', 'Mark replied', 'Confirm mark replied', 'Yes, mark replied', /does not send an email/],
    ['mark-sent', 'Mark sent', 'Confirm mark sent', 'Yes, mark as sent', /current mailbox/],
  ];

  it.each(confirms)('opens %s confirm, focuses it, and cancel returns focus', async (action, trigger, dialogName, yes, body) => {
    const row = action === 'mark-sent' ? { ...foreign, thread_id: null, message_id: null } : foreign;
    await renderHeld(row);
    const button = screen.getByRole('button', { name: trigger });
    await userEvent.click(button);
    const dialog = screen.getByRole('alertdialog', { name: dialogName });
    expect(dialog).toHaveFocus();
    expect(dialog).toHaveTextContent(body);
    const yesButton = within(dialog).getByRole('button', { name: yes });
    const cancelButton = within(dialog).getByRole('button', { name: 'Cancel' });
    expect(yesButton).toHaveClass('btn-quiet');
    expect(cancelButton).toHaveClass('btn');
    expect(cancelButton.className.split(/\s+/)).not.toContain('btn-quiet');
    if (action === 'mark-sent') {
      expect(dialog).toHaveTextContent('This records the follow-up as sent.');
      expect(dialog).toHaveTextContent('It does not send an email.');
      expect(dialog).toHaveTextContent('Follow-ups will resume from the current mailbox.');
      expect(dialog).toHaveTextContent("An opt-out sent to the old mailbox wouldn't be seen.");
      expect(dialog).toHaveTextContent(MARK_SENT_CONFIRM);
    }
    expect(api.stopProposal).not.toHaveBeenCalled();
    expect(api.repliedProposal).not.toHaveBeenCalled();
    expect(api.markSentProposal).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: trigger })).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.queryByRole('button', { name: yes })).toBeNull();
  });

  it('Escape cancels the confirm and does not close the drawer', async () => {
    const onClose = vi.fn();
    api.proposal.mockResolvedValue(foreign);
    render(<ProposalDrawer {...props} onClose={onClose} />);
    await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(screen.queryByText(RESTORE_CHECKING)).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Mark replied' }));
    expect(screen.getByRole('alertdialog', { name: 'Confirm mark replied' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Mark replied' })).toHaveFocus();
    expect(api.repliedProposal).not.toHaveBeenCalled();
  });

  it('stop posts once and focuses the title', async () => {
    const stopped = nextRow({ status: 'stopped', stop_reason: 'Stopped by Kelby', error: null });
    api.stopProposal.mockImplementation(async () => {
      api.proposal.mockResolvedValue(stopped);
      return stopped;
    });
    await renderHeld();
    await userEvent.click(screen.getByRole('button', { name: 'Stop sequence' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, stop the sequence' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TEST: Peak Plumbing', level: 2 })).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
    expect(api.stopProposal).toHaveBeenCalledTimes(1);
    expect(api.stopProposal).toHaveBeenCalledWith(9);
    expect(api.sendProposal).not.toHaveBeenCalled();
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Held follow-up' })).toBeNull();
    expect(screen.queryByText(/may have gone out/)).toBeNull();
  });

  it('mark replied posts the same note as the sent-sequence action and focuses the title', async () => {
    const replied = nextRow({ status: 'replied', stop_reason: 'They replied', error: null });
    api.repliedProposal.mockImplementation(async () => {
      api.proposal.mockResolvedValue(replied);
      return replied;
    });
    await renderHeld();
    await userEvent.click(screen.getByRole('button', { name: 'Mark replied' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, mark replied' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TEST: Peak Plumbing', level: 2 })).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
    expect(api.repliedProposal).toHaveBeenCalledTimes(1);
    expect(api.repliedProposal).toHaveBeenCalledWith(9, 'They got in touch another way');
    expect(api.sendProposal).not.toHaveBeenCalled();
    expect(screen.getByText('Replied')).toBeInTheDocument();
  });

  it('mark sent waits for the confirm, then posts an empty note and focuses the title', async () => {
    const sent = nextRow({
      status: 'sent',
      stop_reason: null,
      error: null,
      sender_email: 'sender@example.test',
      thread_id: null,
      message_id: null,
    });
    let release;
    api.markSentProposal.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    await renderHeld({ ...foreign, thread_id: null, message_id: null, sender_email: null });
    await userEvent.click(screen.getByRole('button', { name: 'Mark sent' }));
    expect(api.markSentProposal).not.toHaveBeenCalled();
    const yes = screen.getByRole('button', { name: 'Yes, mark as sent' });
    await userEvent.click(yes);
    expect(api.markSentProposal).toHaveBeenCalledTimes(1);
    expect(api.markSentProposal).toHaveBeenCalledWith(9);
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(document.activeElement).not.toBe(document.body);
    api.proposal.mockResolvedValue(sent);
    release(sent);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TEST: Peak Plumbing', level: 2 })).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
    expect(api.sendProposal).not.toHaveBeenCalled();
    expect(screen.getByText('Out')).toBeInTheDocument();
  });

  it('restore posts only when the summary allows it and focuses the title', async () => {
    const sent = nextRow({ status: 'sent', stop_reason: null, error: null, sender_email: 'sender@example.test' });
    api.restoreProposal.mockImplementation(async () => {
      api.proposal.mockResolvedValue(sent);
      return sent;
    });
    await renderHeld(sameMailbox);
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TEST: Peak Plumbing', level: 2 })).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
    expect(api.restoreProposal).toHaveBeenCalledTimes(1);
    expect(api.restoreProposal).toHaveBeenCalledWith(9);
    expect(api.sendProposal).not.toHaveBeenCalled();
    expect(api.markSentProposal).not.toHaveBeenCalled();
    expect(screen.getByText('Out')).toBeInTheDocument();
  });

  const refusals = [
    ['stop', 'Nothing to stop.', /nothing left to stop/i],
    ['stop', 'Something went wrong.', /Nothing was changed/],
    ['stop', 'Not found', /no longer there/],
    ['replied', 'Only a sequence that is out can be marked replied.', /sequence that is out/],
    ['replied', 'Not found', /no longer there/],
    ['replied', 'Something went wrong.', /Nothing was changed/],
    ['mark-sent', STALE_MAILBOX_REASON, MARK_SENT_THREAD],
    ['mark-sent', 'Bad request.', /refused/],
    ['mark-sent', 'Not found', /no longer there/],
    ['mark-sent', 'TEST: Peak Plumbing is marked do-not-contact.', /do-not-contact/],
    ['mark-sent', 'Company name matches pest control — out of scope.', /pest control/],
    ['mark-sent', 'This lead is archived.', /archived/],
    ['mark-sent', 'Add a recipient email before marking this as sent.', /recipient email/],
    ['mark-sent', 'Cannot mark as sent — this proposal is manual_review.', /Cannot mark as sent/],
    ['mark-sent', 'No sending address. Connect Gmail in Settings.', /Connect Gmail/],
    ['mark-sent', 'Another version is waiting for review.', /waiting for review/],
    ['mark-sent', 'A proposal is already out for this lead. Stop that sequence first.', /already out/],
    ['mark-sent', 'Something went wrong.', /Nothing was changed/],
    ['restore', STALE_MAILBOX_REASON, RESTORE_REFUSED],
    ['restore', 'Only discarded or older versions can be restored.', /can't be restored/],
    ['restore', 'Another version is already out for this lead.', /already out/],
    ['restore', 'Another version is waiting for review.', /waiting for review/],
    ['restore', 'This lead is archived.', /archived/],
    ['restore', 'Company name matches pest control — out of scope.', /pest control/],
    ['restore', 'Not found', /no longer there/],
    ['restore', 'Something went wrong.', /Nothing was changed/],
    ['mark-sent', ALREADY_SENDING, ALREADY_SENDING],
    ['restore', ALREADY_SENDING, ALREADY_SENDING],
    ['mark-sent', UNCERTAIN_OUTCOME, /send outcome is uncertain/],
    ['restore', UNCERTAIN_OUTCOME, /send outcome is uncertain/],
  ];

  async function refuse(action, message) {
    const err = Object.assign(new Error(message), { status: message === 'Not found' ? 404 : 409 });
    if (message === 'Bad request.') err.status = 400;
    if (message === 'Add a recipient email before marking this as sent.') err.status = 400;
    if (message === 'No sending address. Connect Gmail in Settings.') err.status = 400;
    if (message === 'Something went wrong.') err.status = 500;
    const fn = {
      stop: api.stopProposal,
      replied: api.repliedProposal,
      'mark-sent': api.markSentProposal,
      restore: api.restoreProposal,
    }[action];
    fn.mockRejectedValue(err);
    // A mismatched thread disables Mark sent before the POST. These refusals
    // are the server's answer when the client still allows the tap.
    const row = action === 'restore' || action === 'mark-sent' ? sameMailbox : foreign;
    await renderHeld(row);
    const trigger = { stop: 'Stop sequence', replied: 'Mark replied', 'mark-sent': 'Mark sent', restore: 'Restore' }[action];
    await userEvent.click(screen.getByRole('button', { name: trigger }));
    if (action !== 'restore') {
      const yes = { stop: 'Yes, stop the sequence', replied: 'Yes, mark replied', 'mark-sent': 'Yes, mark as sent' }[action];
      await userEvent.click(screen.getByRole('button', { name: yes }));
    }
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(api.sendProposal).not.toHaveBeenCalled();
    expect(screen.getByText('Needs review')).toBeInTheDocument();
    return alert;
  }

  it.each(refusals)('%s shows a readable refusal for %s and focuses it', async (action, message, pattern) => {
    const alert = await refuse(action, message);
    expect(alert).toHaveTextContent(pattern);
    expect(alert).not.toHaveTextContent('may have gone out');
    if (message === ALREADY_SENDING || message === UNCERTAIN_OUTCOME) {
      expect(alert).not.toHaveTextContent('Nothing was changed');
      expect(api.proposal.mock.calls.length).toBeGreaterThan(1);
    }
    if (action === 'restore') expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled();
  });

  it('disables Mark sent when the old thread remains, and leaves it on when the server would allow it', async () => {
    const blocked = await renderHeld();
    const mark = within(blocked).getByRole('button', { name: 'Mark sent' });
    expect(mark).toBeDisabled();
    expect(mark).toHaveAttribute('aria-describedby', 'held-mark-sent-reason');
    const reason = document.getElementById('held-mark-sent-reason');
    expect(reason).toHaveTextContent(MARK_SENT_BLOCKED_THREAD);
    expect(reason).toHaveTextContent(MARK_SENT_NEXT);
    expect(reason).toBeVisible();
    expect(mark).toHaveClass('held-off');
    expect(within(blocked).getByRole('button', { name: 'Restore' })).toHaveClass('held-off');
    expect(within(blocked).getByRole('button', { name: 'Stop sequence' })).not.toHaveClass('held-off');
    expect(within(blocked).getByRole('button', { name: 'Send as new email' })).toBeEnabled();
    expect(within(blocked).getByRole('button', { name: 'Send as new email' })).not.toHaveClass('held-off');
    mark.click();
    expect(api.markSentProposal).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    cleanup();

    api.proposalSummary.mockResolvedValue(summaryWith('sender@example.test'));
    api.proposal.mockResolvedValue(sameMailbox);
    render(<ProposalDrawer {...props} />);
    await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(screen.queryByText(RESTORE_CHECKING)).toBeNull());
    const open = screen.getByRole('button', { name: 'Mark sent' });
    expect(open).toBeEnabled();
    expect(open).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByText(MARK_SENT_BLOCKED_THREAD)).toBeNull();
    cleanup();

    api.proposalSummary.mockResolvedValue(summary);
    api.proposal.mockResolvedValue({ ...foreign, thread_id: null, message_id: null, sender_email: null });
    render(<ProposalDrawer {...props} />);
    await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(screen.queryByText(RESTORE_CHECKING)).toBeNull());
    expect(screen.getByRole('button', { name: 'Mark sent' })).toBeEnabled();
    cleanup();

    api.proposal.mockResolvedValue({ ...foreign, thread_id: null });
    render(<ProposalDrawer {...props} />);
    await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(screen.getByText(MARK_SENT_BLOCKED_EMAIL)).toBeVisible());
    const emailButton = screen.getByRole('button', { name: 'Mark sent' });
    expect(emailButton).toBeDisabled();
    expect(emailButton).toHaveAttribute('aria-describedby', 'held-mark-sent-reason');
    expect(document.getElementById('held-mark-sent-reason')).toHaveTextContent(MARK_SENT_BLOCKED_EMAIL);
    expect(document.getElementById('held-mark-sent-reason')).not.toHaveTextContent(/thread/i);
  });

  it('says email, not thread, when a mark-sent refusal has only a message id', async () => {
    api.markSentProposal.mockRejectedValue(Object.assign(new Error(STALE_MAILBOX_REASON), { status: 409 }));
    api.proposalSummary.mockResolvedValue(summaryWith('sender@example.test'));
    await renderHeld({ ...sameMailbox, thread_id: null, message_id: '<old@example.com>' });
    await userEvent.click(screen.getByRole('button', { name: 'Mark sent' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, mark as sent' }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(alert).toHaveTextContent(MARK_SENT_EMAIL);
    expect(alert).not.toHaveTextContent(/thread/i);
    expect(api.markSentProposal).toHaveBeenCalledTimes(1);
  });

  it('a failed refresh after a saved stop does not show the refusal copy', async () => {
    api.stopProposal.mockResolvedValue(nextRow({ status: 'stopped', stop_reason: 'Stopped by Kelby', error: null }));
    await renderHeld();
    api.proposal.mockRejectedValueOnce(Object.assign(new Error('down'), { status: 0 }));
    await userEvent.click(screen.getByRole('button', { name: 'Stop sequence' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, stop the sequence' }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(alert).toHaveTextContent(SAVED_REFRESH);
    expect(alert).not.toHaveTextContent('Nothing was changed');
    expect(alert).not.toHaveTextContent('did not go through');
    expect(alert).not.toHaveTextContent('down');
    expect(screen.getByRole('region', { name: 'Held follow-up' })).toBeInTheDocument();
    expect(screen.getByText('Needs review')).toBeInTheDocument();
    expect(api.stopProposal).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('traps focus in the confirm, and Escape cancels even from outside it', async () => {
    const onClose = vi.fn();
    api.proposal.mockResolvedValue(foreign);
    render(<ProposalDrawer {...props} onClose={onClose} />);
    await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(screen.queryByText(RESTORE_CHECKING)).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Stop sequence' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Confirm stop sequence' });
    expect(dialog).toHaveFocus();
    await userEvent.tab();
    expect(within(dialog).getByRole('button', { name: 'Yes, stop the sequence' })).toHaveFocus();
    await userEvent.tab();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.tab();
    expect(within(dialog).getByRole('button', { name: 'Yes, stop the sequence' })).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    document.getElementById('proposal-drawer-title').focus();
    expect(dialog).not.toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Stop sequence' })).toHaveFocus();
    expect(api.stopProposal).not.toHaveBeenCalled();
  });

  it('Try again clears a network block on Restore and leaves a 409 blocked', async () => {
    api.proposalSummary.mockResolvedValue(summaryWith('sender@example.test'));
    api.restoreProposal.mockRejectedValueOnce(Object.assign(new Error('Can\'t reach the API at http://127.0.0.1:3000.'), { status: 0 }));
    const sent = nextRow({ status: 'sent', stop_reason: null, error: null, sender_email: 'sender@example.test' });
    await renderHeld(sameMailbox);
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/reach the API/);
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled();
    api.restoreProposal.mockImplementation(async () => {
      api.proposal.mockResolvedValue(sent);
      return sent;
    });
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(api.restoreProposal).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Out')).toBeInTheDocument();
  });

  it('keeps Restore off after a real 409 even when Try again runs', async () => {
    api.proposalSummary.mockResolvedValue(summaryWith('sender@example.test'));
    api.restoreProposal.mockRejectedValue(Object.assign(new Error(STALE_MAILBOX_REASON), { status: 409 }));
    await renderHeld(sameMailbox);
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(RESTORE_REFUSED);
    const before = api.proposalSummary.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.proposalSummary.mock.calls.length).toBeGreaterThan(before));
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled();
    expect(screen.getAllByText(RESTORE_REFUSED).length).toBeGreaterThan(0);
    expect(api.restoreProposal).toHaveBeenCalledTimes(1);
  });

  it('a network error on stop leaves the hold in place', async () => {
    api.stopProposal.mockRejectedValue(Object.assign(new Error('Can\'t reach the API at http://127.0.0.1:3000.'), { status: 0 }));
    await renderHeld();
    await userEvent.click(screen.getByRole('button', { name: 'Stop sequence' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, stop the sequence' }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(alert).toHaveTextContent(/reach the API/);
    expect(alert).not.toHaveTextContent('Nothing was changed');
    expect(screen.getByText('Needs review')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Held follow-up' })).toBeInTheDocument();
    expect(api.stopProposal).toHaveBeenCalledTimes(1);
    expect(api.sendProposal).not.toHaveBeenCalled();
  });

  it('a double-click posts the confirm once', async () => {
    let release;
    api.stopProposal.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    await renderHeld();
    await userEvent.click(screen.getByRole('button', { name: 'Stop sequence' }));
    const yes = screen.getByRole('button', { name: 'Yes, stop the sequence' });
    yes.click();
    yes.click();
    expect(api.stopProposal).toHaveBeenCalledTimes(1);
    const stopped = nextRow({ status: 'stopped', stop_reason: 'Stopped by Kelby', error: null });
    api.proposal.mockResolvedValue(stopped);
    release(stopped);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TEST: Peak Plumbing', level: 2 })).toHaveFocus());
    expect(api.stopProposal).toHaveBeenCalledTimes(1);
  });

  it('keeps Restore off for an archived lead and a pest-gated name', async () => {
    api.proposalSummary.mockResolvedValue(summaryWith('sender@example.test'));
    api.proposal.mockResolvedValue({ ...sameMailbox, archived_at: '2026-11-01T00:00:00.000Z' });
    const archived = render(<ProposalDrawer {...props} />);
    await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(document.getElementById('held-lead-reason')).toHaveTextContent(RESTORE_ARCHIVED));
    expect(screen.getAllByText(RESTORE_ARCHIVED)).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restore' })).toHaveAttribute('aria-describedby', 'held-lead-reason');
    expect(screen.getByRole('button', { name: 'Restore' })).toHaveClass('held-off');
    const archivedMark = screen.getByRole('button', { name: 'Mark sent' });
    expect(archivedMark).toBeDisabled();
    expect(archivedMark).toHaveClass('held-off');
    expect(archivedMark).toHaveAttribute('aria-describedby', 'held-lead-reason');
    const archivedSend = screen.getByRole('button', { name: 'Send as new email' });
    expect(archivedSend).toBeDisabled();
    expect(archivedSend).toHaveClass('held-off');
    expect(archivedSend).toHaveAttribute('aria-describedby', 'held-lead-reason');
    archivedSend.click();
    archivedMark.click();
    expect(api.restoreProposal).not.toHaveBeenCalled();
    expect(api.markSentProposal).not.toHaveBeenCalled();
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();
    archived.unmount();

    api.proposal.mockResolvedValue({ ...sameMailbox, company: 'Terminix' });
    render(<ProposalDrawer {...props} />);
    await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(document.getElementById('held-lead-reason')).toHaveTextContent(RESTORE_PEST));
    expect(screen.getAllByText(RESTORE_PEST)).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restore' })).toHaveClass('held-off');
    expect(screen.getByRole('button', { name: 'Restore' })).toHaveAttribute('aria-describedby', 'held-lead-reason');
    expect(screen.getByRole('button', { name: 'Mark sent' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Mark sent' })).toHaveClass('held-off');
    expect(screen.getByRole('button', { name: 'Mark sent' })).toHaveAttribute('aria-describedby', 'held-lead-reason');
    expect(screen.getByRole('button', { name: 'Send as new email' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send as new email' })).toHaveAttribute('aria-describedby', 'held-lead-reason');
    expect(api.restoreProposal).not.toHaveBeenCalled();
    expect(api.markSentProposal).not.toHaveBeenCalled();
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();
  });

  it('puts Send as new email first among the held actions', async () => {
    const region = await renderHeld();
    const labels = within(region).getAllByRole('button').map((button) => button.textContent);
    expect(labels.slice(0, 5)).toEqual([
      'Send as new email',
      'Stop sequence',
      'Mark replied',
      'Mark sent',
      'Restore',
    ]);
  });

  it('confirms the current address and recipient, and Cancel or Escape does not send', async () => {
    const onClose = vi.fn();
    api.proposal.mockResolvedValue(foreign);
    render(<ProposalDrawer {...props} onClose={onClose} />);
    await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(screen.queryByText(RESTORE_CHECKING)).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Send as new email' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Confirm send as new email' });
    expect(dialog).toHaveFocus();
    expect(dialog).toHaveTextContent('Send as a new email?');
    expect(dialog).toHaveTextContent('from sender@example.test to test+held@peak.test');
    expect(dialog).toHaveTextContent('won\'t be part of the old thread');
    expect(dialog).toHaveTextContent('won\'t start with Re:');
    expect(dialog).toHaveTextContent('check there first');
    expect(dialog).not.toHaveTextContent('from old@old-mailbox.test');
    expect(within(dialog).getByText('Follow-up 1, as it will be sent')).toBeInTheDocument();
    expect(within(dialog).getByText('Subject: ideas for sample heating')).toBeInTheDocument();
    const previewBody = dialog.querySelector('.held-send-preview-body');
    expect(previewBody).toHaveTextContent('Not interested? Reply "no thanks"');
    expect(previewBody.textContent).toBe(foreign.preview.followup1);
    expect(previewBody).toHaveAttribute('aria-readonly', 'true');
    expect(screen.queryByRole('button', { name: 'Stop sequence' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mark replied' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mark sent' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
    const yes = within(dialog).getByRole('button', { name: 'Send new email' });
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    expect(yes).toHaveClass('btn-quiet');
    expect(cancel).toHaveClass('btn');
    expect(cancel.className.split(/\s+/)).not.toContain('btn-quiet');
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();
    await userEvent.click(cancel);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Send as new email' })).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Send as new email' }));
    expect(screen.getByRole('alertdialog', { name: 'Confirm send as new email' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Send as new email' })).toHaveFocus();
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();
    expect(api.sendProposal).not.toHaveBeenCalled();
  });

  it('posts send-as-new once with the proposal id and keeps the lock through the reload', async () => {
    const bump = vi.fn();
    const sent = nextRow({
      status: 'sent',
      stop_reason: null,
      error: null,
      sender_email: 'sender@example.test',
      message_id: '<new@example.com>',
      thread_id: 'thr-new',
    });
    let releaseReload;
    let gets = 0;
    api.proposal.mockImplementation(() => {
      gets += 1;
      if (gets === 1) return Promise.resolve(foreign);
      return new Promise((resolve) => { releaseReload = resolve; });
    });
    api.sendAsNewProposal.mockResolvedValue(sent);
    render(<><Toaster /><ProposalDrawer {...props} bump={bump} /></>);
    await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(screen.queryByText(RESTORE_CHECKING)).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Send as new email' }));
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Send new email' }));
    await waitFor(() => expect(gets).toBe(2));
    expect(api.sendAsNewProposal).toHaveBeenCalledTimes(1);
    expect(api.sendAsNewProposal).toHaveBeenCalledWith(9);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const sending = screen.getByRole('button', { name: 'Sending…' });
    expect(sending).toBeDisabled();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.getElementById('proposal-drawer')).toHaveFocus();
    sending.click();
    expect(api.sendAsNewProposal).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.toast')).toHaveTextContent('Sent as a new email.');
    expect(bump).toHaveBeenCalled();
    releaseReload(sent);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TEST: Peak Plumbing', level: 2 })).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
    expect(api.sendAsNewProposal).toHaveBeenCalledTimes(1);
    expect(api.sendProposal).not.toHaveBeenCalled();
    expect(screen.getByText('Out')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Held follow-up' })).toBeNull();
  });

  it('a double click on Send new email posts once', async () => {
    let release;
    api.sendAsNewProposal.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    await renderHeld();
    await userEvent.click(screen.getByRole('button', { name: 'Send as new email' }));
    const yes = screen.getByRole('button', { name: 'Send new email' });
    yes.click();
    yes.click();
    expect(api.sendAsNewProposal).toHaveBeenCalledTimes(1);
    expect(api.sendAsNewProposal).toHaveBeenCalledWith(9);
    const sent = nextRow({ status: 'sent', stop_reason: null, error: null, sender_email: 'sender@example.test' });
    api.proposal.mockResolvedValue(sent);
    release(sent);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TEST: Peak Plumbing', level: 2 })).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
    expect(api.sendAsNewProposal).toHaveBeenCalledTimes(1);
  });

  const sendErrors = [
    [400, 'Bad request.', /refused/],
    [400, 'No sending address. Connect Gmail in Settings.', /Connect Gmail/],
    [400, 'Add a valid "To" email before sending.', /valid "To" email/],
    [400, 'Add SENDER_ADDRESS (a mailing address for the email footer; the law requires one).', /SENDER_ADDRESS/],
    [404, 'Not found', /no longer there/],
    [409, 'Only a follow-up held because the mailbox changed can be sent as a new email.', /mailbox changed/],
    [409, 'Outside the send window. Try again on a weekday during sending hours.', /send window/],
    [409, 'TEST: Peak Plumbing is marked do-not-contact.', /do-not-contact/],
    [409, 'Lead moved to responded.', /Lead moved to responded/],
    [409, 'This lead is archived.', /archived/],
    [409, 'Company name matches pest control — out of scope.', /pest control/],
    [409, 'This held follow-up has no message to send.', /no message to send/],
    [409, 'This held follow-up has no subject.', /no subject/],
    [409, 'Follow-ups are on hold: the inbox check is not caught up.', /not caught up/],
    [409, 'Follow-ups are paused: Gmail access expired. Reconnect Gmail in Settings.', /Follow-ups are paused/],
    [409, ALREADY_SENDING, ALREADY_SENDING],
    [409, UNCERTAIN_OUTCOME, UNCERTAIN_OUTCOME],
    [429, 'Daily send limit (20) reached. Try again tomorrow.', /Daily send limit \(20\)/],
    [502, 'The email didn\'t send. Try again.', /didn't send/],
    [503, 'Email is not set up. Go to Settings and click Connect Gmail.', /not set up/],
    [401, 'Missing or invalid API key', /Missing or invalid API key/],
    [503, 'api_key_not_configured', /api_key_not_configured/],
  ];

  it.each(sendErrors)('send-as-new %s shows %s and focuses it', async (status, message, pattern) => {
    api.sendAsNewProposal.mockRejectedValue(Object.assign(new Error(message), { status }));
    await renderHeld();
    const before = api.proposal.mock.calls.length;
    let releaseReload;
    const reloads = message === ALREADY_SENDING || message === UNCERTAIN_OUTCOME;
    if (reloads) {
      api.proposal.mockImplementation(() => new Promise((resolve) => { releaseReload = resolve; }));
    }
    await userEvent.click(screen.getByRole('button', { name: 'Send as new email' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send new email' }));
    if (reloads) {
      await waitFor(() => expect(api.proposal.mock.calls.length).toBeGreaterThan(before));
      const sending = screen.getByRole('button', { name: 'Sending…' });
      expect(sending).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Stop sequence' })).toBeDisabled();
      sending.click();
      expect(api.sendAsNewProposal).toHaveBeenCalledTimes(1);
      releaseReload(foreign);
    }
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
    expect(alert).toHaveAttribute('id', 'held-error');
    expect(alert).toHaveTextContent(pattern);
    expect(alert).not.toHaveTextContent('may have gone out');
    expect(api.sendAsNewProposal).toHaveBeenCalledTimes(1);
    expect(api.sendAsNewProposal).toHaveBeenCalledWith(9);
    expect(api.sendProposal).not.toHaveBeenCalled();
    expect(screen.getByText('Needs review')).toBeInTheDocument();
    if (message === ALREADY_SENDING || message === UNCERTAIN_OUTCOME) {
      expect(alert).not.toHaveTextContent('Nothing was changed');
      await waitFor(() => expect(api.proposal.mock.calls.length).toBeGreaterThan(before));
    } else {
      expect(api.proposal.mock.calls.length).toBe(before);
    }
  });

  it('disables Send as new email when the summary has no sending address', async () => {
    api.proposalSummary.mockResolvedValue(summaryWith(null));
    await renderHeld();
    const button = screen.getByRole('button', { name: 'Send as new email' });
    expect(button).toBeDisabled();
    expect(button).toHaveClass('held-off');
    expect(button).toHaveAttribute('aria-describedby', 'held-send-as-new-reason');
    expect(document.getElementById('held-send-as-new-reason')).toHaveTextContent(SEND_AS_NEW_NO_ADDRESS);
    expect(document.getElementById('held-send-as-new-reason')).toBeVisible();
    button.click();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Stop sequence' })).toBeEnabled();
    expect(document.getElementById('held-mark-sent-reason')).toHaveTextContent(MARK_SENT_BLOCKED_THREAD_NO_SEND);
    expect(document.getElementById('held-mark-sent-reason')).not.toHaveTextContent('Send it as a new email');
  });

  it('shows follow-up 2 in the confirm with every leading Re: removed', async () => {
    await renderHeld({
      ...foreign,
      subject: 'Re: RE: ideas for sample heating',
      followup1_sent_at: '2026-11-04T18:00:00.000Z',
    });
    await userEvent.click(screen.getByRole('button', { name: 'Send as new email' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Confirm send as new email' });
    expect(within(dialog).getByText('Follow-up 2 (last), as it will be sent')).toBeInTheDocument();
    expect(within(dialog).getByText('Subject: ideas for sample heating')).toBeInTheDocument();
    expect(dialog.querySelector('.held-send-preview-body').textContent).toBe(foreign.preview.followup2);
    expect(dialog.textContent).not.toMatch(/Subject:\s*Re:/);
    await userEvent.tab();
    expect(document.activeElement).toHaveClass('held-send-preview-body');
    await userEvent.tab();
    expect(within(dialog).getByRole('button', { name: 'Send new email' })).toHaveFocus();
    await userEvent.tab();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.tab();
    expect(document.activeElement).toHaveClass('held-send-preview-body');
    await userEvent.tab({ shift: true });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();
  });

  it('disables Send as new email for a do-not-contact lead and does not offer it on Mark sent', async () => {
    await renderHeld({ ...foreign, do_not_contact: true });
    const send = screen.getByRole('button', { name: 'Send as new email' });
    expect(send).toBeDisabled();
    expect(send).toHaveClass('held-off');
    expect(send).toHaveAttribute('aria-describedby', 'held-send-as-new-reason');
    const reason = document.getElementById('held-send-as-new-reason');
    expect(reason).toHaveTextContent('TEST: Peak Plumbing is marked do-not-contact.');
    expect(reason).toBeVisible();
    const mark = screen.getByRole('button', { name: 'Mark sent' });
    expect(mark).toBeDisabled();
    expect(mark).toHaveClass('held-off');
    expect(mark).toHaveAttribute('aria-describedby', 'held-mark-sent-reason');
    const markReason = document.getElementById('held-mark-sent-reason');
    expect(markReason).toHaveTextContent(MARK_SENT_DNC_THREAD);
    expect(markReason).not.toHaveTextContent('Send it as a new email');
    expect(markReason).toBeVisible();
    send.click();
    mark.click();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();
    expect(api.markSentProposal).not.toHaveBeenCalled();
  });

  it('disables Send as new email when the recipient is missing', async () => {
    await renderHeld({ ...foreign, to_email: '  ' });
    const send = screen.getByRole('button', { name: 'Send as new email' });
    expect(send).toBeDisabled();
    expect(send).toHaveClass('held-off');
    expect(send).toHaveAttribute('aria-describedby', 'held-send-as-new-reason');
    expect(document.getElementById('held-send-as-new-reason')).toHaveTextContent(SEND_AS_NEW_NEEDS_RECIPIENT);
    expect(document.getElementById('held-send-as-new-reason')).toBeVisible();
    expect(document.getElementById('held-mark-sent-reason')).not.toHaveTextContent('Send it as a new email');
    send.click();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.sendAsNewProposal).not.toHaveBeenCalled();
  });

  it('keeps an uncertain send on the drawer after the held panel unmounts', async () => {
    const stopped = nextRow({
      status: 'stopped',
      stop_reason: UNCERTAIN_OUTCOME,
      error: UNCERTAIN_OUTCOME,
    });
    let releaseReload;
    let reads = 0;
    api.proposal.mockImplementation(() => {
      reads += 1;
      if (reads === 1) return Promise.resolve(foreign);
      return new Promise((resolve) => { releaseReload = resolve; });
    });
    api.sendAsNewProposal.mockRejectedValue(Object.assign(new Error(UNCERTAIN_OUTCOME), { status: 409 }));
    render(<ProposalDrawer {...props} />);
    await screen.findByRole('region', { name: 'Held follow-up' });
    await waitFor(() => expect(screen.queryByText(RESTORE_CHECKING)).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Send as new email' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send new email' }));
    await waitFor(() => expect(reads).toBe(2));
    const sending = screen.getByRole('button', { name: 'Sending…' });
    expect(sending).toBeDisabled();
    sending.click();
    expect(api.sendAsNewProposal).toHaveBeenCalledTimes(1);
    releaseReload(stopped);
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Held follow-up' })).toBeNull());
    const alert = screen.getByRole('alert');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(alert).toHaveClass('error-note');
    expect(alert).toHaveAttribute('id', 'held-send-uncertain');
    expect(alert).toHaveTextContent(UNCERTAIN_OUTCOME_NOTE);
    expect(screen.queryByRole('region', { name: 'Held follow-up' })).toBeNull();
    expect(screen.queryByText(/may have gone out/)).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(api.sendProposal).not.toHaveBeenCalled();
  });
});
