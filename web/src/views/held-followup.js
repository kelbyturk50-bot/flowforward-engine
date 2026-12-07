// F-012 held follow-ups. A sequence started from the previous mailbox is
// manual_review with this exact stop_reason (src/proposals/send.js
// STALE_MAILBOX_REASON). No feature flag gates the CRM controls: the row
// only exists after that mailbox switch. Other manual_review rows stay
// read-only.

import { canonicalizeRecipient } from '../recipient.js';
import { isPestCompanyName } from './pest-name.js';

export const STALE_MAILBOX_REASON = 'Needs manual review: this follow-up was started from another mailbox';

export const HELD_MAILBOX_COPY = 'This follow-up is held because it was started from the old mailbox. It won\'t be sent from the new one. Check the old mailbox for a reply before you act. The CRM can\'t see replies there.';

export const RESTORE_CHECKING = 'Checking whether the old mailbox is connected again.';

export const RESTORE_UNKNOWN = 'Couldn\'t check the connected mailbox, so Restore stays off.';

export const RESTORE_UNAVAILABLE = 'Restore works only when the mailbox this follow-up was started from is connected again. It will not be sent from the new mailbox.';

export const RESTORE_READY = 'The old mailbox is connected. Restore puts this sequence back to Out and does not send.';

export const MARK_SENT_CONFIRM = 'This records the follow-up as sent. It does not send an email. Follow-ups will resume from the current mailbox. An opt-out sent to the old mailbox wouldn\'t be seen.';

export const MARK_SENT_THREAD = 'This follow-up still belongs to the old mailbox\'s thread, so it can\'t be marked sent. Nothing was changed.';

export const MARK_SENT_EMAIL = 'This follow-up still belongs to the old mailbox\'s email, so it can\'t be marked sent. Nothing was changed.';

// What to do next, once Send as new email exists (Scout, #159). The first
// clause stays thread or email, matching the id the row still holds.
export const MARK_SENT_NEXT = 'Send it as a new email, stop the sequence, mark it replied, or reconnect the old mailbox and use Restore.';

export const MARK_SENT_BLOCKED_THREAD = `Can't mark as sent: this follow-up still belongs to the old mailbox's thread. ${MARK_SENT_NEXT}`;

export const MARK_SENT_BLOCKED_EMAIL = `Can't mark as sent: this follow-up still belongs to the old mailbox's email. ${MARK_SENT_NEXT}`;

export const MARK_SENT_CHECKING = 'Checking the connected mailbox before Mark sent can be used.';

export const MARK_SENT_UNKNOWN = 'Couldn\'t check the connected mailbox, so Mark sent stays off.';

export const RESTORE_ARCHIVED = 'This lead is archived.';

export const RESTORE_PEST = 'Company name matches pest control — out of scope.';

export const RESTORE_REFUSED = 'Restore only works when the mailbox this follow-up was started from is connected again. Nothing was changed.';

export const SAVED_REFRESH = 'Saved, but couldn\'t refresh. Reopen the proposal.';

export const SEND_AS_NEW_CHECKING = 'Checking the sending address before Send as new email can be used.';

export const SEND_AS_NEW_UNKNOWN = 'Couldn\'t check the sending address, so Send as new email stays off.';

export const SEND_AS_NEW_NO_ADDRESS = 'No sending address. Connect Gmail in Settings.';

// The server sentences for an in-flight send-as-new. Shown as-is: appending
// "Nothing was changed" would be wrong while a send is still going out.
export const ALREADY_SENDING = 'Already sending.';

export const UNCERTAIN_OUTCOME = 'Needs manual review: the send outcome is uncertain';

// Shown on the drawer after the held panel unmounts. The row is stopped,
// so the panel's own alert is gone.
export const UNCERTAIN_OUTCOME_NOTE = 'Needs manual review: the send outcome is uncertain. Check Sent mail before you try again.';

export const SEND_AS_NEW_NEEDS_RECIPIENT = 'Add a valid "To" email before sending.';

// Next step when Send as new email is itself disabled, so the reason does
// not offer an action that will not run.
export const MARK_SENT_NEXT_NO_SEND = 'Stop the sequence, mark it replied, or reconnect the old mailbox and use Restore.';

export const MARK_SENT_DNC_NEXT = 'Stop the sequence or mark it replied.';

export const MARK_SENT_DNC_THREAD = `Can't mark as sent: this follow-up still belongs to the old mailbox's thread. ${MARK_SENT_DNC_NEXT}`;

export const MARK_SENT_DNC_EMAIL = `Can't mark as sent: this follow-up still belongs to the old mailbox's email. ${MARK_SENT_DNC_NEXT}`;

export const MARK_SENT_BLOCKED_THREAD_NO_SEND = `Can't mark as sent: this follow-up still belongs to the old mailbox's thread. ${MARK_SENT_NEXT_NO_SEND}`;

export const MARK_SENT_BLOCKED_EMAIL_NO_SEND = `Can't mark as sent: this follow-up still belongs to the old mailbox's email. ${MARK_SENT_NEXT_NO_SEND}`;

// Same choice as heldFollowupWhich in src/proposals/send.js. Follow-up 1
// until that send has gone out, then follow-up 2. An empty body is not a
// send. A follow-up 1 that has not gone out and has no text does not fall
// through to follow-up 2.
export function heldFollowupWhich(proposal) {
  if (!proposal) return null;
  if (!proposal.followup1_sent_at) return String(proposal.followup1 || '').trim() ? 'followup1' : null;
  if (!proposal.followup2_sent_at) return String(proposal.followup2 || '').trim() ? 'followup2' : null;
  return null;
}

// Leading "Re:" only, any case, repeated, with whitespace around the marker.
// Same rule as subjectForNewEmail in src/proposals/send.js. "Real heating"
// and "Reply by Friday" are not reply markers.
export function subjectForNewEmail(subject) {
  let text = String(subject == null ? '' : subject).trim();
  while (/^re\s*:/i.test(text)) text = text.replace(/^re\s*:/i, '').trim();
  return text;
}

// preview.followup1 and preview.followup2 are renderMessage from
// GET /api/proposals/:id, which is composed text plus the footer. The
// confirm shows that string. It does not rebuild the footer.
export function sendAsNewPreview(proposal) {
  const which = heldFollowupWhich(proposal);
  if (!which) return null;
  const stored = proposal.preview || {};
  const body = which === 'followup1' ? stored.followup1 : stored.followup2;
  return {
    which,
    label: which === 'followup1'
      ? 'Follow-up 1, as it will be sent'
      : 'Follow-up 2 (last), as it will be sent',
    subject: subjectForNewEmail(proposal.subject),
    body: body == null ? '' : String(body),
  };
}

export function sendAsNewConfirmBody(address, recipient) {
  const from = address == null ? '' : String(address);
  const to = recipient == null ? '' : String(recipient);
  return `This sends the follow-up now as a new email from ${from} to ${to}. It won't be part of the old thread, and the subject won't start with Re:. A reply in the old mailbox won't show up here, so check there first.`;
}

// Same comparison as sameSenderAddress in src/proposals/sender.js.
// canonicalizeRecipient trims edges, then this lowercases. A case-only
// change is not a mailbox change. A missing or invalid address is not a match.
export function canonicalSenderAddress(raw) {
  const parsed = canonicalizeRecipient(raw);
  if (!parsed.ok) return null;
  return parsed.value.toLowerCase();
}

export function sameSenderAddress(a, b) {
  const left = canonicalSenderAddress(a);
  const right = canonicalSenderAddress(b);
  return !!(left && right && left === right);
}

export function isStaleMailboxHold(p) {
  return !!p && p.status === 'manual_review' && p.stop_reason === STALE_MAILBOX_REASON;
}

// Same earlier refusals as restore in src/api/proposals.js. A missing
// archived_at is not archived. A missing company is not a pest-name match.
function leadBlocksRestore(proposal) {
  if (proposal && proposal.archived_at != null) return RESTORE_ARCHIVED;
  if (proposal && Object.prototype.hasOwnProperty.call(proposal, 'company') && isPestCompanyName(proposal.company)) {
    return RESTORE_PEST;
  }
  return '';
}

// sender.phase is 'loading', 'ready', or 'error'. email is getSenderAddress()
// from GET /api/proposals/summary config.sender.email.
export function restoreState(proposal, sender) {
  const blocked = leadBlocksRestore(proposal);
  if (blocked) return { enabled: false, reason: blocked };
  if (!sender || sender.phase === 'loading') return { enabled: false, reason: RESTORE_CHECKING };
  if (sender.phase !== 'ready') return { enabled: false, reason: RESTORE_UNKNOWN };
  if (sameSenderAddress(proposal && proposal.sender_email, sender.email)) {
    return { enabled: true, reason: RESTORE_READY };
  }
  return { enabled: false, reason: RESTORE_UNAVAILABLE };
}

// Same earlier refusals as Restore. Archived and pest-name leads cannot be
// marked sent either, so the confirm does not end in that 409.
export function markSentState(proposal, sender) {
  const blocked = leadBlocksRestore(proposal);
  if (blocked) return { enabled: false, reason: blocked };
  // Same predicate as mark-sent in src/api/proposals.js: a held row with a
  // thread_id or message_id continues only when the stored sender matches the
  // current address. No thread and no message id stays enabled. Unknown mailbox
  // fails closed, the same way Restore does, without claiming a mismatch.
  const linked = !!(proposal && (proposal.thread_id || proposal.message_id));
  if (!linked) return { enabled: true, reason: '' };
  if (!sender || sender.phase === 'loading') return { enabled: false, reason: MARK_SENT_CHECKING };
  if (sender.phase !== 'ready') return { enabled: false, reason: MARK_SENT_UNKNOWN };
  if (sameSenderAddress(proposal.sender_email, sender.email)) return { enabled: true, reason: '' };
  return { enabled: false, reason: markSentBlockedReason(proposal, sender) };
}

function markSentBlockedReason(proposal, sender) {
  const thread = !!(proposal && proposal.thread_id);
  // A do-not-contact lead cannot be sent as a new email, and Restore is not
  // the way out of that flag. Stop the sequence or mark it replied.
  if (proposal && proposal.do_not_contact === true) {
    return thread ? MARK_SENT_DNC_THREAD : MARK_SENT_DNC_EMAIL;
  }
  // Don't offer "Send it as a new email" when that button is disabled.
  if (!sendAsNewState(proposal, sender).enabled) {
    return thread ? MARK_SENT_BLOCKED_THREAD_NO_SEND : MARK_SENT_BLOCKED_EMAIL_NO_SEND;
  }
  return thread ? MARK_SENT_BLOCKED_THREAD : MARK_SENT_BLOCKED_EMAIL;
}

function recipientBlank(email) {
  if (email == null) return true;
  return String(email).trim() === '';
}

// Pest before archived, matching assertSendAsNewReady in src/proposals/send.js.
// Do-not-contact is the next lead refusal. GET /api/proposals/:id selects
// prospects.do_not_contact. A manual flag and an opt-out both set that
// boolean. do_not_contact_source is not on this payload. A missing or blank
// to_email uses the server's recipient sentence. The send window, daily cap,
// and inbox hold stay the server's answer.
export function sendAsNewState(proposal, sender) {
  if (proposal && Object.prototype.hasOwnProperty.call(proposal, 'company') && isPestCompanyName(proposal.company)) {
    return { enabled: false, reason: RESTORE_PEST };
  }
  if (proposal && proposal.archived_at != null) return { enabled: false, reason: RESTORE_ARCHIVED };
  if (proposal && proposal.do_not_contact === true) {
    const company = proposal.company == null ? '' : String(proposal.company);
    return { enabled: false, reason: `${company} is marked do-not-contact.` };
  }
  if (!sender || sender.phase === 'loading') return { enabled: false, reason: SEND_AS_NEW_CHECKING };
  if (sender.phase !== 'ready') return { enabled: false, reason: SEND_AS_NEW_UNKNOWN };
  if (!String(sender.email == null ? '' : sender.email).trim()) {
    return { enabled: false, reason: SEND_AS_NEW_NO_ADDRESS };
  }
  if (recipientBlank(proposal && proposal.to_email)) {
    return { enabled: false, reason: SEND_AS_NEW_NEEDS_RECIPIENT };
  }
  return { enabled: true, reason: '' };
}

function markSentRefusal(proposal) {
  if (proposal && proposal.thread_id) return MARK_SENT_THREAD;
  return MARK_SENT_EMAIL;
}

const PASSTHROUGH_OK = new Set([
  'Only a sequence that is out can be marked replied.',
  'Add a recipient email before marking this as sent.',
  'No sending address. Connect Gmail in Settings.',
  'Another version is waiting for review.',
  'A proposal is already out for this lead. Stop that sequence first.',
  'Another version is already out for this lead.',
]);

// Readable inline copy for a refusal from stop, replied, mark-sent, or restore.
// Sentences the server already wrote for a person are kept. The stale-mailbox
// stop_reason is rewritten per action, because that string does not say what
// the tap failed to do.
export function heldRefusalCopy(action, message, proposal) {
  const text = String(message || '').trim();
  if (text === STALE_MAILBOX_REASON) {
    if (action === 'restore') return RESTORE_REFUSED;
    if (action === 'mark-sent') return markSentRefusal(proposal);
    return HELD_MAILBOX_COPY;
  }
  if (text === 'Nothing to stop.') return 'There is nothing left to stop on this sequence. Nothing was changed.';
  if (text === 'Bad request.') return 'That request was refused. Nothing was changed.';
  if (text === 'Not found') return 'This proposal is no longer there. Nothing was changed.';
  if (text === 'Something went wrong.') return 'Something went wrong. Nothing was changed.';
  if (text === 'Only discarded or older versions can be restored.') {
    return 'This sequence can\'t be restored from here. Nothing was changed.';
  }
  if (!text) return 'That did not go through. Nothing was changed.';
  if (PASSTHROUGH_OK.has(text)) return text;
  if (/ is marked do-not-contact\.$/.test(text)) return text;
  if (text.startsWith('Company name matches pest control')) return text;
  if (text === 'This lead is archived.') return text;
  if (text.startsWith('Cannot mark as sent')) return text;
  if (text === ALREADY_SENDING) return ALREADY_SENDING;
  if (text === UNCERTAIN_OUTCOME) return UNCERTAIN_OUTCOME;
  return text;
}
