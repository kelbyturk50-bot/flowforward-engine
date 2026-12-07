import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { toast } from '../ui';
import {
  HELD_MAILBOX_COPY,
  heldRefusalCopy,
  MARK_SENT_CONFIRM,
  restoreState,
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
  const [restoreBlocked, setRestoreBlocked] = useState('');
  const lock = useRef(false);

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
    if (!confirm) return;
    const dialog = document.getElementById('held-confirm');
    if (dialog && typeof dialog.focus === 'function') dialog.focus();
  }, [confirm]);

  const base = restoreState(proposal, sender);
  const restore = restoreBlocked ? { enabled: false, reason: restoreBlocked } : base;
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

  function onDialogKey(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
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
      else return;
      toast(SUCCESS[action]);
      bump();
      setConfirm(null);
      setError('');
      await reload(proposal.id);
      placeFocus('proposal-drawer-title');
    } catch (err) {
      const message = heldRefusalCopy(action, err && err.message);
      if (action === 'restore') setRestoreBlocked(message);
      setConfirm(null);
      setError(message);
      placeFocus('held-error');
    } finally {
      lock.current = false;
      setBusy('');
    }
  }

  const dialog = confirm ? CONFIRM[confirm] : null;

  return (
    <div className="held-followup" role="region" aria-labelledby="held-followup-title">
      <h3 id="held-followup-title">Held follow-up</h3>
      <p>{HELD_MAILBOX_COPY}</p>
      <p id="held-restore-reason" className={restore.enabled ? 'muted' : undefined}>{restore.reason}</p>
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
        <button type="button" id="held-mark-sent" className="btn btn-quiet" disabled={locked} onClick={() => openConfirm('mark-sent')}>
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
        {sender.phase === 'error' && (
          <button type="button" className="btn btn-quiet" onClick={() => setAttempt((n) => n + 1)}>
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
          aria-label={dialog.label}
          tabIndex={-1}
          onKeyDown={onDialogKey}
        >
          <p><strong>{dialog.title}</strong></p>
          <p>{dialog.body}</p>
          <div className="link-row">
            <button type="button" className="btn" disabled={!!busy} onClick={() => { void commit(confirm); }}>
              {busy === confirm ? dialog.busy : dialog.yes}
            </button>
            <button type="button" className="btn btn-quiet" disabled={!!busy} onClick={cancel}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}
