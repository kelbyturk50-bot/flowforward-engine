import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { toast } from '../ui';
import {
  HELD_MAILBOX_COPY,
  heldRefusalCopy,
  MARK_SENT_CONFIRM,
  markSentState,
  restoreState,
  SAVED_REFRESH,
} from './held-followup.js';

// No feature flag. This panel renders only for a stale-mailbox hold
// (manual_review + the exact stop_reason). Other review rows do not mount it.

const SUCCESS = {
  stop: 'Follow-ups stopped.',
  replied: 'Marked replied. Follow-ups stopped.',
  'mark-sent': 'Marked as sent. Follow-ups will resume from the current mailbox.',
  restore: 'Back to Out. Nothing was sent.',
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
};

const TRIGGER = {
  stop: 'held-stop',
  replied: 'held-replied',
  'mark-sent': 'held-mark-sent',
};

const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])';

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

// Issue #156. "Send as new email" is not built. Canyon has not shipped a
// route, so this stub renders nothing and does not call the API. The held
// follow-up panel is where that control will go.
function SendAsNewEmailStub() {
  return null;
}

export default function HeldFollowupPanel({ proposal, reload, bump, placeFocus }) {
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
      else return;
    } catch (err) {
      const message = heldRefusalCopy(action, err && err.message, proposal);
      if (action === 'restore') {
        setRestoreHold({ message, locked: !!(err && err.status === 409) });
      }
      setConfirm(null);
      setError(message);
      placeFocus('held-error');
      return;
    } finally {
      lock.current = false;
      setBusy('');
    }
    toast(SUCCESS[action]);
    bump();
    setConfirm(null);
    setError('');
    let refreshError = null;
    try {
      refreshError = await reload(proposal.id, { quiet: true });
    } catch (err) {
      refreshError = err || new Error('refresh failed');
    }
    if (refreshError) {
      setError(SAVED_REFRESH);
      placeFocus('held-error');
      return;
    }
    placeFocus('proposal-drawer-title');
  }

  const dialog = confirm ? CONFIRM[confirm] : null;

  return (
    <div className="held-followup" role="region" aria-labelledby="held-followup-title">
      <h3 id="held-followup-title">Held follow-up</h3>
      <p>{HELD_MAILBOX_COPY}</p>
      <p id="held-restore-reason" className={restore.enabled ? 'muted' : undefined}>{restore.reason}</p>
      {markSent.reason ? <p id="held-mark-sent-reason">{markSent.reason}</p> : null}
      {error && (
        <p id="held-error" className="held-followup-error" role="alert" tabIndex={-1}>{error}</p>
      )}
      <div className="held-actions">
        <button type="button" id="held-stop" className="btn btn-danger" disabled={locked} onClick={() => openConfirm('stop')}>
          Stop sequence
        </button>
        <button type="button" id="held-replied" className="btn btn-quiet" disabled={locked} onClick={() => openConfirm('replied')}>
          Mark replied
        </button>
        <button
          type="button"
          id="held-mark-sent"
          className="btn btn-quiet"
          disabled={locked || !markSent.enabled}
          aria-describedby={markSent.reason ? 'held-mark-sent-reason' : undefined}
          onClick={() => { if (markSent.enabled) openConfirm('mark-sent'); }}
        >
          Mark sent
        </button>
        <button
          type="button"
          id="held-restore"
          className={restore.enabled ? 'btn' : 'btn btn-quiet'}
          disabled={!restore.enabled || locked}
          aria-describedby="held-restore-reason"
          onClick={() => { if (restore.enabled && !locked) { void commit('restore'); } }}
        >
          {busy === 'restore' ? 'Restoring…' : 'Restore'}
        </button>
        {(sender.phase === 'error' || restoreHold) && (
          <button type="button" className="btn btn-quiet" onClick={retrySender}>
            Try again
          </button>
        )}
      </div>
      {/* #156 Send as new email — no route yet. SendAsNewEmailStub marks the spot. */}
      <SendAsNewEmailStub />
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
          <p>{dialog.body}</p>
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
