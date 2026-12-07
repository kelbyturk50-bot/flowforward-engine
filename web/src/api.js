// Thin client for the FlowForward Engine API.
// Base URL rules live in api-base.js.
import { resolveApiBase, UNCONFIGURED_MESSAGE } from './api-base.js';
import { CALL_LIST_KIND_FIELD, CALL_LIST_SET_AT_FIELD, CALL_OUTCOMES } from './call-list-contract.js';
import { taskPathId } from './demo-view-task.js';
import { FEATURE_FLAGS_API, parseFlagUpdate, parseFlagsPayload } from './flags-contract.js';

export { CALL_LIST_KIND_FIELD, CALL_LIST_SET_AT_FIELD, CALL_OUTCOMES };

function read(key, fallback = '') {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function write(key, val) {
  try { val ? localStorage.setItem(key, val) : localStorage.removeItem(key); } catch { /* storage blocked */ }
}

function liveRuntime() {
  return {
    viteApiUrl: import.meta.env.VITE_API_URL,
    dev: import.meta.env.DEV,
    prod: import.meta.env.PROD,
    hostname: typeof window !== 'undefined' ? window.location.hostname : '',
    port: typeof window !== 'undefined' ? window.location.port : '',
    protocol: typeof window !== 'undefined' ? window.location.protocol : '',
    savedUrl: read('ff.apiUrl', ''),
  };
}

// Tests pass a runtime so production-host rules can run under Vitest,
// where `import.meta.env.DEV` is always true. The app never calls this.
let runtimeOverride = null;
export function _setRuntimeForTests(runtime) {
  runtimeOverride = runtime;
}

export function currentApiBase() {
  const live = liveRuntime();
  return resolveApiBase(runtimeOverride ? { ...live, ...runtimeOverride } : live);
}

export const settings = {
  get apiUrl() { return currentApiBase().url; },
  set apiUrl(v) { write('ff.apiUrl', (v || '').trim()); },
  get apiKey() { return read('ff.apiKey'); },
  set apiKey(v) { write('ff.apiKey', (v || '').trim()); },
};

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function request(method, path, body) {
  const base = currentApiBase();
  if (!base.configured || !base.url) throw new ApiError(UNCONFIGURED_MESSAGE, 0);
  let res;
  try {
    res = await fetch(base.url + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(settings.apiKey ? { 'x-api-key': settings.apiKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(`Can't reach the API at ${base.url}. Check the URL in Settings and that Railway is up.`, 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new CustomEvent('ff:unauthorized'));
    const err = new ApiError(data.error || `Request failed (${res.status})`, res.status);
    // F-009: the 409 body is exactly these three keys. Keep the id and time
    // so the drawer can warn without a second request.
    if (res.status === 409 && data && data.error === 'recent_reply') {
      err.code = 'recent_reply';
      err.sibling_proposal_id = data.sibling_proposal_id;
      err.replied_at = data.replied_at;
    }
    throw err;
  }
  return data;
}

function demoViewTaskId(id) {
  const pathId = taskPathId(id);
  if (!pathId) throw new ApiError('not_found', 404);
  return pathId;
}

const CALL_LIST_PATH = '/api/today/call-list';

function callListProspectId(id) {
  const text = String(id ?? '');
  if (!/^\d{1,9}$/.test(text)) throw new ApiError('Not found', 404);
  return text;
}

function callListMarkPath(id) {
  return `/api/prospects/${callListProspectId(id)}/call-list`;
}

const qs = (o) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== '' && v != null) p.set(k, v);
  const s = p.toString();
  return s ? '?' + s : '';
};

export const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const api = {
  // Generic read for lazy-loaded views that keep their own path (for example
  // the Campaigns chunk), so the path string stays out of the entry bundle.
  get:           (path)      => request('GET', path),
  health:        ()          => request('GET', '/health'),
  focus:         ()          => request('GET', `/api/focus${qs({ today: localToday() })}`),
  prospects:     (f = {})    => request('GET', `/api/prospects${qs(f)}`),
  prospect:      (id)        => request('GET', `/api/prospects/${id}`),
  meta:          ()          => request('GET', '/api/prospects/meta'),
  stats:         ()          => request('GET', '/api/prospects/stats'),
  createLead:    (b)         => request('POST', '/api/prospects', b),
  updateLead:    (id, b)     => request('PATCH', `/api/prospects/${id}`, b),
  logActivity:   (id, b)     => request('POST', `/api/prospects/${id}/activities`, b),
  convertLead:   (id, b={})  => request('POST', `/api/prospects/${id}/convert`, b),
  rescore:       ()          => request('POST', '/api/prospects/rescore'),
  projects:      (f = {})    => request('GET', `/api/projects${qs(f)}`),
  project:       (id)        => request('GET', `/api/projects/${id}`),
  createProject: (b)         => request('POST', '/api/projects', b),
  updateProject: (id, b)     => request('PATCH', `/api/projects/${id}`, b),
  deleteProject: (id)        => request('DELETE', `/api/projects/${id}`),
  addTask:       (pid, b)    => request('POST', `/api/projects/${pid}/tasks`, b),
  updateTask:    (id, b)     => request('PATCH', `/api/tasks/${id}`, b),
  deleteTask:    (id)        => request('DELETE', `/api/tasks/${id}`),
  runs:          ()          => request('GET', '/api/runs'),
  triggerRun:    ()          => request('POST', '/api/runs/trigger'),
  // Proposal bot
  proposals:         (f = {})       => request('GET', `/api/proposals${qs(f)}`),
  proposalSummary:   ()             => request('GET', '/api/proposals/summary'),
  proposal:          (id)           => request('GET', `/api/proposals/${id}`),
  draftProposal:     (prospect_id, instructions) => request('POST', '/api/proposals', { prospect_id, instructions }),
  updateProposal:    (id, b)        => request('PATCH', `/api/proposals/${id}`, b),
  sendProposal:      (id, body)     => request('POST', `/api/proposals/${id}/send`, body),
  regenerateProposal:(id, b)        => request('POST', `/api/proposals/${id}/regenerate`, b),
  rebuildOnepager:   (id)           => request('POST', `/api/proposals/${id}/rebuild-onepager`),
  proposalJobs:      ()             => request('GET', '/api/proposals/jobs'),
  dismissJob:        (id)           => request('POST', `/api/proposals/jobs/${id}/dismiss`),
  markProposalSeen:  (id)           => request('POST', `/api/proposals/${id}/seen`),
  // Inbox: replies to proposals, Claude's read, drafted responses
  inbox:             (view)         => request('GET', `/api/inbox${qs({ view })}`),
  inboxItem:         (id)           => request('GET', `/api/inbox/${id}`),
  updateInboxItem:   (id, b)        => request('PATCH', `/api/inbox/${id}`, b),
  sendInboxReply:    (id)           => request('POST', `/api/inbox/${id}/send`),
  rewriteInboxReply: (id, instructions) => request('POST', `/api/inbox/${id}/rewrite`, { instructions }),
  handleInboxItem:   (id, note)     => request('POST', `/api/inbox/${id}/handled`, { note }),
  discardInboxDraft: (id)           => request('POST', `/api/inbox/${id}/discard`),
  reopenInboxItem:   (id)           => request('POST', `/api/inbox/${id}/reopen`),
  applyInboxSuggestion: (id, index) => request('POST', `/api/inbox/${id}/apply`, { index }),
  markInboxSeen:     (id)           => request('POST', `/api/inbox/${id}/seen`),
  // Branded prototypes (sample homepage + agent click-throughs) per lead
  createPrototype:   (prospectId, fresh = false) => request('POST', '/api/prototypes', { prospect_id: prospectId, fresh }),
  updatePrototype:   (id, b)        => request('PATCH', `/api/prototypes/${id}`, b),
  revokePrototype:   (id)           => request('POST', `/api/prototypes/${id}/revoke`),
  matchPrototypeColors: (id)        => request('POST', `/api/prototypes/${id}/match-site`),
  // Live chat facts sheet: what the chat may say about this shop
  chatFacts:         (prospectId)   => request('GET', `/api/chat/facts${qs({ prospect_id: prospectId })}`),
  buildChatFacts:    (prospectId)   => request('POST', '/api/chat/facts/build', { prospect_id: prospectId }),
  approveChatFacts:  (prospectId, fields = null) => request('POST', '/api/chat/facts/approve', { prospect_id: prospectId, fields }),
  removeChatFact:    (prospectId, field) => request('DELETE', `/api/chat/facts${qs({ prospect_id: prospectId, field })}`),
  voiceStatus:       ()             => request('GET', '/api/chat/voice'),
  markSentProposal:  (id, note, extra = {}) => request('POST', `/api/proposals/${id}/mark-sent`, { ...extra, ...(note != null ? { note } : {}) }),
  sendAsNewProposal: (id)           => request('POST', `/api/proposals/${id}/send-as-new`, {}),
  stopProposal:      (id, reason)   => request('POST', `/api/proposals/${id}/stop`, { reason }),
  repliedProposal:   (id, note)     => request('POST', `/api/proposals/${id}/replied`, { note }),
  discardProposal:   (id, b = {})   => request('POST', `/api/proposals/${id}/discard`, b),
  restoreProposal:   (id)           => request('POST', `/api/proposals/${id}/restore`),
  proposalRuns:      ()             => request('GET', '/api/proposals/runs'),
  triggerProposals:  (count)        => request('POST', '/api/proposals/runs/trigger', { count }),
  proposalSettings:  ()             => request('GET', '/api/proposals/settings'),
  saveProposalSettings: (b)         => request('PUT', '/api/proposals/settings', b),
  checkInbox:        ()             => request('POST', '/api/proposals/check-inbox'),
  gmailStatus:       ()             => request('GET', '/api/proposals/gmail/status'),
  gmailConnect:      (return_to)    => request('POST', '/api/proposals/gmail/connect', { return_to }),
  gmailDisconnect:   ()             => request('POST', '/api/proposals/gmail/disconnect'),
  // Feature flags. Path and body live only in flags-contract.js.
  flags:             ()             => request('GET', FEATURE_FLAGS_API.list).then(parseFlagsPayload),
  setFlag:           (name, enabled) => request('PUT', FEATURE_FLAGS_API.update(name), FEATURE_FLAGS_API.body(enabled)).then(parseFlagUpdate),
  // Demo-view call tasks. 404 { error: "not_found" } means the flag is off.
  demoViewTasks:     ()             => request('GET', '/api/demo-view-tasks'),
  demoViewTaskDone:  async (id)     => request('POST', `/api/demo-view-tasks/${demoViewTaskId(id)}/done`),
  demoViewTaskSnooze: async (id)    => request('POST', `/api/demo-view-tasks/${demoViewTaskId(id)}/snooze`),
  demoViewTaskDismiss: async (id)   => request('POST', `/api/demo-view-tasks/${demoViewTaskId(id)}/dismiss`),
  // Calls due / Walk-ins. The phone is a tel: link; these routes only log.
  todayCallList:     (options)      => request('GET', options?.all === true ? `${CALL_LIST_PATH}?all=1` : CALL_LIST_PATH),
  recordCallOutcome: (id, body)     => request('POST', `/api/prospects/${callListProspectId(id)}/call-outcome`, {
    outcome: body?.outcome,
    kind: body?.kind,
  }),
  saveCallListKind:  (id, kind)     => request('PUT', callListMarkPath(id), { kind }),
  removeCallList:    (id)           => request('DELETE', callListMarkPath(id)),
};
