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

export const MARK_SENT_BLOCKED_THREAD = 'Can\'t mark as sent: this follow-up still belongs to the old mailbox\'s thread.';

export const MARK_SENT_BLOCKED_EMAIL = 'Can\'t mark as sent: this follow-up still belongs to the old mailbox\'s email.';

export const MARK_SENT_CHECKING = 'Checking the connected mailbox before Mark sent can be used.';

export const MARK_SENT_UNKNOWN = 'Couldn\'t check the connected mailbox, so Mark sent stays off.';

export const RESTORE_ARCHIVED = 'This lead is archived.';

export const RESTORE_PEST = 'Company name matches pest control — out of scope.';

export const RESTORE_REFUSED = 'Restore only works when the mailbox this follow-up was started from is connected again. Nothing was changed.';

export const SAVED_REFRESH = 'Saved, but couldn\'t refresh. Reopen the proposal.';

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

// Same predicate as mark-sent in src/api/proposals.js: a held row with a
// thread_id or message_id continues only when the stored sender matches the
// current address. No thread and no message id stays enabled. Unknown mailbox
// fails closed, the same way Restore does, without claiming a mismatch.
export function markSentState(proposal, sender) {
  const linked = !!(proposal && (proposal.thread_id || proposal.message_id));
  if (!linked) return { enabled: true, reason: '' };
  if (!sender || sender.phase === 'loading') return { enabled: false, reason: MARK_SENT_CHECKING };
  if (sender.phase !== 'ready') return { enabled: false, reason: MARK_SENT_UNKNOWN };
  if (sameSenderAddress(proposal.sender_email, sender.email)) return { enabled: true, reason: '' };
  return {
    enabled: false,
    reason: proposal.thread_id ? MARK_SENT_BLOCKED_THREAD : MARK_SENT_BLOCKED_EMAIL,
  };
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
  return text;
}
