import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { toast } from '../ui';
import {
  ALREADY_SENDING,
  HELD_MAILBOX_COPY,
  UNCERTAIN_OUTCOME,
  heldRefusalCopy,
  MARK_SENT_CONFIRM,
  markSentState,
  restoreState,
  SAVED_REFRESH,
  sendAsNewConfirmBody,
  sendAsNewPreview,
  sendAsNewState,
} from './held-followup.js';

// No feature flag. This panel renders only for a stale-mailbox hold
// (manual_review + the exact stop_reason). Other review rows do not mount it.

const SUCCESS = {
  stop: 'Follow-ups stopped.',
  replied: 'Marked replied. Follow-ups stopped.',
  'mark-sent': 'Marked as sent. Follow-ups will resume from the current mailbox.',
  restore: 'Back to Out. Nothing was sent.',
  'send-as-new': 'Sent as a new email.',
};

const CONFIRM = {
  stop: {
    label: 'Confirm stop sequence',
    title: 'Stop this sequence?',
    body: 'Follow-ups will not be sent. This does not email anyone.',
    yes: 'Yes, stop the sequence',
    busy: 'Stopping…',
  },
  replied: {
    label: 'Confirm mark replied',
    title: 'Mark this sequence as replied?',
    body: 'Follow-ups stop. This does not send an email.',
    yes: 'Yes, mark replied',
    busy: 'Saving…',
  },
  'mark-sent': {
    label: 'Confirm mark sent',
    title: 'Mark this follow-up as sent?',
    body: MARK_SENT_CONFIRM,
    yes: 'Yes, mark as sent',
    busy: 'Saving…',
  },
  'send-as-new': {
    label: 'Confirm send as new email',
    title: 'Send as a new email?',
    yes: 'Send new email',
    busy: 'Sending…',
  },
};

const TRIGGER = {
  stop: 'held-stop',
  replied: 'held-replied',
  'mark-sent': 'held-mark-sent',
  'send-as-new': 'held-send-as-new',
};

const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), .held-send-preview-body';

function tabbables(root) {
  return [...root.querySelectorAll(TABBABLE)].filter((el) => el.tabIndex !== -1);
}

function parkFocus() {
  const drawer = document.getElementById('proposal-drawer');
  if (drawer && typeof drawer.focus === 'function') drawer.focus();
}

function currentSenderEmail(data) {
  if (!data || !data.config || !data.config.sender) return null;
  return data.config.sender.email == null ? null : data.config.sender.email;
}

function heldClass(base, disabled) {
  return disabled ? `${base} held-off` : base;
}

export default function HeldFollowupPanel({ proposal, reload, bump, placeFocus, onUncertainOutcome }) {
  const [sender, setSender] = useState({ phase: 'loading', email: null });
  const [attempt, setAttempt] = useState(0);
  const [confirm, setConfirm] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [restoreHold, setRestoreHold] = useState(null);
  const lock = useRef(false);
  const cancelRef = useRef(() => {});

  useEffect(() => {
    let live = true;
    setSender({ phase: 'loading', email: null });
    api.proposalSummary()
      .then((data) => {
        if (!live) return;
        setSender({ phase: 'ready', email: currentSenderEmail(data) });
      })
      .catch(() => {
        if (!live) return;
        setSender({ phase: 'error', email: null });
      });
    return () => { live = false; };
  }, [proposal.id, attempt]);

  useEffect(() => {
    if (!confirm) return undefined;
    const dialog = document.getElementById('held-confirm');
    if (dialog && typeof dialog.focus === 'function') dialog.focus();
    const onKey = (event) => {
      const root = document.getElementById('held-confirm');
      if (!root) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = tabbables(root);
      if (items.length === 0) {
        event.preventDefault();
        root.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const outside = active === root || !root.contains(active);
      if (event.shiftKey && (outside || active === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (outside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [confirm]);

  const base = restoreState(proposal, sender);
  const restore = restoreHold ? { enabled: false, reason: restoreHold.message } : base;
  const markSent = markSentState(proposal, sender);
  const sendAsNew = sendAsNewState(proposal, sender);
  const locked = !!busy || !!confirm;

  function openConfirm(kind) {
    if (locked) return;
    // Park on the drawer before the trigger disables, so focus never falls
    // through to document.body. The dialog takes it on the next paint.
    parkFocus();
    setError('');
    setConfirm(kind);
  }

  function cancel() {
    if (busy) return;
    const back = TRIGGER[confirm];
    parkFocus();
    setConfirm(null);
    if (back) placeFocus(back);
  }

  function retrySender() {
    setAttempt((n) => n + 1);
    setRestoreHold((hold) => (hold && hold.locked ? hold : null));
  }

  cancelRef.current = cancel;

  function closeConfirm() {
    // Park before the dialog unmounts. A focused button inside it would
    // otherwise drop focus on document.body for the refresh.
    parkFocus();
    setConfirm(null);
  }

  async function commit(action) {
    if (lock.current) return;
    lock.current = true;
    parkFocus();
    setBusy(action);
    try {
      if (action === 'stop') await api.stopProposal(proposal.id);
      else if (action === 'replied') await api.repliedProposal(proposal.id, 'They got in touch another way');
      else if (action === 'mark-sent') await api.markSentProposal(proposal.id);
      else if (action === 'restore') await api.restoreProposal(proposal.id);
      else if (action === 'send-as-new') await api.sendAsNewProposal(proposal.id);
      else {
        lock.current = false;
        setBusy('');
        return;
      }
    } catch (err) {
      const raw = String((err && err.message) || '').trim();
      const message = heldRefusalCopy(action, raw, proposal);
      if (action === 'restore') {
        setRestoreHold({ message, locked: !!(err && err.status === 409) });
      }
      closeConfirm();
      setError(message);
      // Already sending, or a send whose outcome is uncertain, may have
      // changed the row. Reload it before the lock drops so a second tap
      // cannot start another send. An uncertain outcome moves the row out
      // of the hold, so the drawer keeps that sentence after this panel
      // unmounts and focuses it once the reloaded row is on screen.
      if (raw === UNCERTAIN_OUTCOME && onUncertainOutcome) onUncertainOutcome();
      if (raw === ALREADY_SENDING || raw === UNCERTAIN_OUTCOME) {
        try { await reload(proposal.id, { quiet: true }); } catch { /* the sentence stays */ }
      }
      lock.current = false;
      setBusy('');
      placeFocus('held-error');
      return;
    }
    toast(SUCCESS[action]);
    bump();
    closeConfirm();
    setError('');
    let refreshError = null;
    try {
      refreshError = await reload(proposal.id, { quiet: true });
    } catch (err) {
      refreshError = err || new Error('refresh failed');
    }
    lock.current = false;
    setBusy('');
    if (refreshError) {
      setError(SAVED_REFRESH);
      placeFocus('held-error');
      return;
    }
    placeFocus('proposal-drawer-title');
  }

  const dialog = confirm ? CONFIRM[confirm] : null;
  const dialogBody = confirm === 'send-as-new'
    ? sendAsNewConfirmBody(sender.email, proposal.to_email)
    : (dialog ? dialog.body : '');
  const sendDisabled = locked || !sendAsNew.enabled;
  const markDisabled = locked || !markSent.enabled;
  const restoreDisabled = !restore.enabled || locked;
  // Archived and pest-name refusals are the same sentence on every held
  // action. Show it once, and point each disabled button at that line.
  const sharedLeadReason = sendAsNew.reason && sendAsNew.reason === restore.reason && sendAsNew.reason === markSent.reason
    ? sendAsNew.reason
    : '';
  const sendReasonId = sharedLeadReason ? 'held-lead-reason' : (sendAsNew.reason ? 'held-send-as-new-reason' : undefined);
  const sendPreview = sendAsNewPreview(proposal);
  const restoreReasonId = sharedLeadReason ? 'held-lead-reason' : 'held-restore-reason';
  const markReasonId = sharedLeadReason ? 'held-lead-reason' : (markSent.reason ? 'held-mark-sent-reason' : undefined);

  return (
    <div className="held-followup" role="region" aria-labelledby="held-followup-title">
      <h3 id="held-followup-title">Held follow-up</h3>
      <p>{HELD_MAILBOX_COPY}</p>
      {sharedLeadReason ? <p id="held-lead-reason">{sharedLeadReason}</p> : (
        <>
          {sendAsNew.reason ? <p id="held-send-as-new-reason">{sendAsNew.reason}</p> : null}
          <p id="held-restore-reason" className={restore.enabled ? 'muted' : undefined}>{restore.reason}</p>
          {markSent.reason ? <p id="held-mark-sent-reason">{markSent.reason}</p> : null}
        </>
      )}
      {error && (
        <p id="held-error" className="held-followup-error" role="alert" tabIndex={-1}>{error}</p>
      )}
      {!confirm && <div className="held-actions">
        <button
          type="button"
          id="held-send-as-new"
          className={heldClass('btn', sendDisabled)}
          disabled={sendDisabled}
          aria-describedby={sendReasonId}
          aria-busy={busy === 'send-as-new' || undefined}
          onClick={() => { if (sendAsNew.enabled) openConfirm('send-as-new'); }}
        >
          {busy === 'send-as-new' && !confirm ? 'Sending…' : 'Send as new email'}
        </button>
        <button type="button" id="held-stop" className={heldClass('btn btn-danger', locked)} disabled={locked} onClick={() => openConfirm('stop')}>
          Stop sequence
        </button>
        <button type="button" id="held-replied" className={heldClass('btn btn-quiet', locked)} disabled={locked} onClick={() => openConfirm('replied')}>
          Mark replied
        </button>
        <button
          type="button"
          id="held-mark-sent"
          className={heldClass('btn btn-quiet', markDisabled)}
          disabled={markDisabled}
          aria-describedby={markReasonId}
          onClick={() => { if (markSent.enabled) openConfirm('mark-sent'); }}
        >
          Mark sent
        </button>
        <button
          type="button"
          id="held-restore"
          className={heldClass(restore.enabled ? 'btn' : 'btn btn-quiet', restoreDisabled)}
          disabled={restoreDisabled}
          aria-describedby={restoreReasonId}
          onClick={() => { if (restore.enabled && !locked) { void commit('restore'); } }}
        >
          {busy === 'restore' ? 'Restoring…' : 'Restore'}
        </button>
        {(sender.phase === 'error' || restoreHold) && (
          <button type="button" className="btn btn-quiet" onClick={retrySender}>
            Try again
          </button>
        )}
      </div>}
      {dialog && (
        <div
          className="confirm"
          id="held-confirm"
          role="alertdialog"
          aria-modal="true"
          aria-label={dialog.label}
          tabIndex={-1}
        >
          <p><strong>{dialog.title}</strong></p>
          <p>{dialogBody}</p>
          {confirm === 'send-as-new' && sendPreview && (
            <div className="held-send-preview" role="group" aria-label={sendPreview.label}>
              <p id="held-send-preview-label">{sendPreview.label}</p>
              <p>Subject: {sendPreview.subject}</p>
              <pre
                className="held-send-preview-body"
                tabIndex={0}
                aria-readonly="true"
                aria-labelledby="held-send-preview-label"
              >{sendPreview.body}</pre>
            </div>
          )}
          <div className="link-row">
            <button type="button" className="btn btn-quiet" disabled={!!busy} onClick={() => { void commit(confirm); }}>
              {busy === confirm ? dialog.busy : dialog.yes}
            </button>
            <button type="button" className="btn" disabled={!!busy} onClick={cancel}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}
