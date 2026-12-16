import { normalizeApprovalCategory, ProtocolValidationError, toDisplayItem } from './validation.js';
export function createClientState(options = {}) {
    return {
        handshake: emptyHandshake(),
        requireHello: options.requireHello ?? false,
        // Protocol identifiers are opaque and may be names such as "__proto__".
        sessions: Object.create(null),
        items: Object.create(null),
        approvals: Object.create(null),
        questions: Object.create(null),
        subscriptions: {},
        pendingRequests: new Map(),
        sentRequests: new Map(),
        lastRequestId: 0,
        deltas: {},
    };
}
function emptyHandshake() {
    return { status: 'none', offeredMajors: [], offeredCapabilities: [] };
}
/** Capability each method needs (§3.1); methods not listed here are always allowed. */
const METHOD_CAPABILITY = {
    'workspaces.list': 'workspaces.list',
    'sessions.list': 'sessions.list',
    'sessions.watch': 'sessions.list',
    'sessions.search': 'sessions.search',
    'sessions.open': 'sessions.follow',
    'sessions.page': 'sessions.follow',
    'sessions.create': 'sessions.create',
    'sessions.prompt': 'sessions.prompt',
    'sessions.cancel': 'sessions.cancel',
    'approvals.watch': 'approvals',
    'approvals.answer': 'approvals',
    'questions.watch': 'questions',
    'questions.answer': 'questions',
    'models.list': 'models.select',
    'sessions.setModel': 'models.select',
    'attachments.put': 'attachments.image',
    'attachments.get': 'attachments.image',
};
/** The capability a method needs, or undefined for `hello`, `ping`, `unsubscribe` and unknown methods. */
export function capabilityFor(method) {
    return isKnownMethod(method) ? METHOD_CAPABILITY[method] : undefined;
}
/**
 * Whether this connection may call `method`. Before the handshake has completed every known method is
 * reported usable, so callers that skip `hello` (fixture scenarios) are unaffected.
 */
export function canUse(state, method) {
    const capability = capabilityFor(method);
    if (capability === undefined || state.handshake.status !== 'ready')
        return true;
    return state.handshake.capabilities?.includes(capability) ?? false;
}
/** Associate a sent request with its later response; callers still own timeouts and retries. */
export function noteSentRequest(state, request) {
    if (!Number.isSafeInteger(request.id) || request.id <= state.lastRequestId) {
        throw new ProtocolValidationError('request ids must be strictly increasing positive integers', '$.id');
    }
    const handshake = state.handshake;
    if (request.method === 'hello') {
        if (handshake.status === 'pending' || handshake.status === 'ready') {
            throw new ProtocolValidationError('hello is sent once per connection', '$.method');
        }
    }
    else {
        if (state.requireHello && handshake.status !== 'ready') {
            throw new ProtocolValidationError('the first request on a connection must be hello and succeed first', '$.method');
        }
        if (!canUse(state, request.method)) {
            throw new ProtocolValidationError(`capability ${capabilityFor(request.method)} was not negotiated`, '$.method');
        }
    }
    state.lastRequestId = request.id;
    if (request.method === 'hello') {
        const params = request.params;
        state.handshake = {
            status: 'pending',
            offeredMajors: [...params.supportedMajors],
            offeredCapabilities: [...params.capabilities],
        };
    }
    if (!isKnownMethod(request.method))
        return;
    state.pendingRequests.set(request.id, request.method);
    state.sentRequests.set(request.id, request);
}
const KNOWN_METHODS = new Set([
    'hello', 'ping', 'unsubscribe', 'workspaces.list', 'sessions.list', 'sessions.watch',
    'sessions.search', 'sessions.open', 'sessions.page', 'sessions.create', 'sessions.prompt',
    'sessions.cancel', 'sessions.setModel', 'models.list', 'attachments.put', 'attachments.get',
    'approvals.watch', 'approvals.answer', 'questions.watch', 'questions.answer',
]);
function isKnownMethod(method) {
    return KNOWN_METHODS.has(method);
}
function deltaKey(sessionId, itemId) {
    return JSON.stringify([sessionId, itemId]);
}
function clearSessionDeltas(state, sessionId) {
    for (const entry of state.items[sessionId] ?? []) {
        delete state.deltas[deltaKey(sessionId, entry.id)];
    }
}
function upsertItem(state, sessionId, raw) {
    const incoming = toDisplayItem(raw);
    const items = state.items[sessionId] ?? [];
    const index = items.findIndex((entry) => entry.id === incoming.id);
    if (index >= 0 && items[index].rev >= incoming.rev)
        return;
    const next = items.filter((entry) => entry.id !== incoming.id);
    next.push(incoming);
    next.sort((left, right) => left.seq - right.seq);
    state.items[sessionId] = next;
    const key = deltaKey(sessionId, incoming.id);
    if (incoming.kind !== 'assistant-message' || !incoming.streaming)
        delete state.deltas[key];
    else if (index < 0)
        state.deltas[key] = { next: 0, blocked: false };
}
function applyDelta(state, sessionId, data) {
    const id = data.id;
    const n = data.n;
    const append = data.append;
    const items = state.items[sessionId] ?? [];
    const index = items.findIndex((entry) => entry.id === id);
    if (index < 0)
        return;
    const current = items[index];
    if (current.kind !== 'assistant-message' || !current.streaming)
        return;
    const key = deltaKey(sessionId, id);
    const delta = state.deltas[key] ?? { next: 0, blocked: false };
    state.deltas[key] = delta;
    if (delta.blocked || n !== delta.next) {
        if (n !== delta.next)
            delta.blocked = true;
        return;
    }
    items[index] = { ...current, text: current.text + append };
    delta.next += 1;
}
function applyOpenResult(state, sub, result) {
    const sessionId = result.summary.id;
    state.sessions[sessionId] = result.summary;
    state.subscriptions[sub] = { method: 'sessions.open', sessionId };
    if (result.mode === 'snapshot') {
        clearSessionDeltas(state, sessionId);
        state.items[sessionId] = [];
    }
    for (const entry of result.items)
        upsertItem(state, sessionId, entry);
}
function endSubscription(state, sub) {
    const subscription = state.subscriptions[sub];
    if (subscription?.method === 'sessions.open' && subscription.sessionId !== undefined) {
        clearSessionDeltas(state, subscription.sessionId);
    }
    delete state.subscriptions[sub];
}
function applyHello(state, frame, now) {
    const offered = state.handshake;
    if (!frame.ok) {
        const error = frame.error;
        state.handshake = { ...offered, status: 'failed', error: error.details === undefined ? { code: error.code } : { code: error.code, details: error.details } };
        return;
    }
    const result = frame.result;
    if (!offered.offeredMajors.includes(result.major)) {
        state.handshake = { ...offered, status: 'failed', error: { code: 'major-not-offered', details: { major: result.major } } };
        return;
    }
    const hostCapabilities = new Set(result.capabilities);
    state.handshake = {
        ...offered,
        status: 'ready',
        major: result.major,
        minor: result.minor,
        host: result.host,
        capabilities: offered.offeredCapabilities.filter((entry) => hostCapabilities.has(entry)),
        limits: result.limits,
        clockOffsetMs: result.time - now,
    };
}
function applyResponse(state, frame, now) {
    const method = state.pendingRequests.get(frame.id);
    const request = state.sentRequests.get(frame.id);
    state.pendingRequests.delete(frame.id);
    state.sentRequests.delete(frame.id);
    if (method === 'hello') {
        applyHello(state, frame, now);
        return;
    }
    if (!frame.ok || method === undefined)
        return;
    const result = frame.result;
    switch (method) {
        case 'sessions.list':
        case 'sessions.search':
            for (const entry of result.items)
                state.sessions[entry.id] = entry;
            break;
        case 'sessions.watch':
            state.subscriptions[result.sub] = { method };
            break;
        case 'sessions.open':
            applyOpenResult(state, result.sub, result);
            break;
        case 'approvals.watch':
            state.subscriptions[result.sub] = { method };
            state.approvals = {};
            for (const entry of result.items) {
                state.approvals[entry.id] = normalizeApprovalCategory(entry);
            }
            break;
        case 'questions.watch':
            state.subscriptions[result.sub] = { method };
            state.questions = {};
            for (const entry of result.items)
                state.questions[entry.id] = entry;
            break;
        case 'unsubscribe': {
            const sub = request?.params?.sub;
            if (typeof sub === 'number')
                endSubscription(state, sub);
            break;
        }
        default:
            break;
    }
}
/** Apply one decoded host frame. Unknown events are a deliberate no-op. `now` is the local clock in Unix ms. */
export function applyClientFrame(state, frame, now = Date.now()) {
    if (frame.t === 'res') {
        applyResponse(state, frame, now);
        return state;
    }
    if (frame.t !== 'evt')
        return state;
    applyClientEvent(state, frame);
    return state;
}
export function applyClientEvent(state, frame) {
    const subscription = state.subscriptions[frame.sub];
    if (subscription === undefined)
        return;
    if (frame.event === 'sub.end') {
        endSubscription(state, frame.sub);
        return;
    }
    const data = frame.data;
    switch (frame.event) {
        case 'session.upsert': {
            if (subscription.method !== 'sessions.watch')
                break;
            const summary = data;
            state.sessions[summary.id] = summary;
            break;
        }
        case 'session.summary': {
            if (subscription.method !== 'sessions.open')
                break;
            const summary = data;
            if (summary.id === subscription.sessionId)
                state.sessions[summary.id] = summary;
            break;
        }
        case 'session.remove': {
            if (subscription.method !== 'sessions.watch')
                break;
            const id = data.id;
            clearSessionDeltas(state, id);
            delete state.sessions[id];
            delete state.items[id];
            break;
        }
        case 'item.add':
        case 'item.update': {
            if (subscription.method === 'sessions.open' && subscription.sessionId !== undefined) {
                upsertItem(state, subscription.sessionId, data);
            }
            break;
        }
        case 'item.delta':
            if (subscription.method === 'sessions.open' && subscription.sessionId !== undefined) {
                applyDelta(state, subscription.sessionId, data);
            }
            break;
        case 'approval.add': {
            if (subscription.method !== 'approvals.watch')
                break;
            const approval = normalizeApprovalCategory(data);
            state.approvals[approval.id] = approval;
            break;
        }
        case 'approval.resolved':
            if (subscription.method === 'approvals.watch')
                delete state.approvals[data.id];
            break;
        case 'question.add':
        case 'question.update': {
            if (subscription.method !== 'questions.watch')
                break;
            const question = data;
            state.questions[question.id] = question;
            break;
        }
        case 'question.resolved':
            if (subscription.method === 'questions.watch')
                delete state.questions[data.id];
            break;
        default:
            // Future events are ignored, including their data, without affecting this subscription.
            break;
    }
}
export function projectClientState(state) {
    return {
        sessions: { ...state.sessions },
        items: { ...state.items },
        approvals: Object.keys(state.approvals).sort(),
        questions: Object.keys(state.questions).sort(),
    };
}
/**
 * The connection dropped (§2: requests, responses and subscriptions belong to one connection). Forget every
 * subscription, unanswered request, streaming position and the handshake, so the next connection starts with
 * `hello` and fresh request ids. Sessions, items, approvals and questions stay on screen until the new
 * subscriptions replace or update them; use `resumeParams` to reopen a session with `sinceSeq` and `refresh`.
 */
export function resetForReconnect(state) {
    state.handshake = emptyHandshake();
    state.subscriptions = {};
    state.pendingRequests.clear();
    state.sentRequests.clear();
    state.lastRequestId = 0;
    // A reply that was streaming when the line dropped stays as it is; the reopen's `refresh` brings its final text.
    state.deltas = {};
}
/** Unfinished item kinds whose latest version the host should resend after a reconnect (§5 `refresh`). */
function isUnfinished(entry) {
    if (entry.kind === 'assistant-message')
        return entry.streaming === true;
    if (entry.kind === 'tool-call')
        return entry.status === 'running';
    return false;
}
/**
 * Parameters for reopening a session after a reconnect: `sinceSeq` is the highest `seq` held locally and
 * `refresh` lists up to 50 unfinished items (newest first). Returns undefined when nothing is held locally,
 * in which case the session is opened normally.
 */
export function resumeParams(state, sessionId) {
    const items = state.items[sessionId];
    if (items === undefined || items.length === 0)
        return undefined;
    const sinceSeq = Math.max(...items.map((entry) => entry.seq));
    const refresh = items.filter(isUnfinished).sort((left, right) => right.seq - left.seq).slice(0, 50).map((entry) => entry.id);
    return { sinceSeq, refresh };
}
//# sourceMappingURL=state.js.map