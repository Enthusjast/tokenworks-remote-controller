const textBytes = new TextEncoder();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMAGE_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const CLIENT_PLATFORMS = new Set(['android', 'ios', 'harmony', 'desktop']);
const HOST_PLATFORMS = new Set(['windows', 'macos', 'linux']);
const ACTORS = new Set(['this-device', 'other-device', 'desktop', 'system']);
const MESSAGE_ACTORS = new Set(['this-device', 'other-device', 'desktop']);
export class ProtocolValidationError extends Error {
    path;
    name = 'ProtocolValidationError';
    constructor(message, path = '$') {
        super(`${path}: ${message}`);
        this.path = path;
    }
}
function fail(path, message) {
    throw new ProtocolValidationError(message, path);
}
function object(value, path) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        fail(path, 'expected an object');
    }
    return value;
}
function array(value, path) {
    if (!Array.isArray(value))
        fail(path, 'expected an array');
    return value;
}
function string(value, path, nonEmpty = false) {
    if (typeof value !== 'string' || (nonEmpty && value.length === 0)) {
        fail(path, nonEmpty ? 'expected a non-empty string' : 'expected a string');
    }
    return value;
}
function boolean(value, path) {
    if (typeof value !== 'boolean')
        fail(path, 'expected a boolean');
    return value;
}
function integer(value, path, minimum = 0) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
        fail(path, `expected a safe integer >= ${minimum}`);
    }
    return value;
}
function optionalString(value, path, nonEmpty = false) {
    if (value !== undefined)
        string(value, path, nonEmpty);
}
function enumValue(value, path, values) {
    const result = string(value, path);
    if (!values.has(result))
        fail(path, `unsupported value ${JSON.stringify(result)}`);
    return result;
}
function requestId(value, path) {
    const id = string(value, path);
    if (!UUID.test(id))
        fail(path, 'expected a UUID');
}
function toolText(value, path) {
    const input = object(value, path);
    string(input.text, `${path}.text`);
    boolean(input.truncated, `${path}.truncated`);
    if (textBytes.encode(input.text).length > 8192)
        fail(path, 'text exceeds 8 KiB');
}
function part(value, path) {
    const input = object(value, path);
    if (input.type === 'text') {
        string(input.text, `${path}.text`);
        return;
    }
    if (input.type === 'image') {
        string(input.attachmentId, `${path}.attachmentId`, true);
        string(input.name, `${path}.name`);
        enumValue(input.mediaType, `${path}.mediaType`, IMAGE_MEDIA_TYPES);
        integer(input.width, `${path}.width`, 1);
        integer(input.height, `${path}.height`, 1);
        integer(input.size, `${path}.size`);
        return;
    }
    // A future content part is valid input. toDisplayItem filters it safely.
    string(input.type, `${path}.type`, true);
}
function parts(value, path) {
    array(value, path).forEach((entry, index) => part(entry, `${path}[${index}]`));
}
function summary(value, path) {
    const input = object(value, path);
    string(input.id, `${path}.id`, true);
    string(input.title, `${path}.title`);
    string(input.workspaceId, `${path}.workspaceId`, true);
    enumValue(input.state, `${path}.state`, new Set(['idle', 'running', 'waiting']));
    const pending = object(input.pending, `${path}.pending`);
    integer(pending.approvals, `${path}.pending.approvals`);
    integer(pending.questions, `${path}.pending.questions`);
    integer(input.updatedAt, `${path}.updatedAt`);
    optionalString(input.preview, `${path}.preview`);
    if (typeof input.preview === 'string' && [...input.preview].length > 200) {
        fail(`${path}.preview`, 'exceeds 200 Unicode code points');
    }
    const model = object(input.model, `${path}.model`);
    string(model.id, `${path}.model.id`, true);
    string(model.label, `${path}.model.label`);
}
function workspace(value, path) {
    const input = object(value, path);
    string(input.id, `${path}.id`, true);
    string(input.title, `${path}.title`);
    string(input.path, `${path}.path`);
}
function item(value, path) {
    const input = object(value, path);
    string(input.id, `${path}.id`, true);
    integer(input.seq, `${path}.seq`, 1);
    integer(input.rev, `${path}.rev`, 1);
    integer(input.time, `${path}.time`);
    string(input.turnId, `${path}.turnId`, true);
    const kind = string(input.kind, `${path}.kind`, true);
    switch (kind) {
        case 'user-message':
            parts(input.parts, `${path}.parts`);
            enumValue(input.from, `${path}.from`, MESSAGE_ACTORS);
            if (input.requestId !== undefined)
                requestId(input.requestId, `${path}.requestId`);
            break;
        case 'assistant-message':
            string(input.text, `${path}.text`);
            boolean(input.streaming, `${path}.streaming`);
            break;
        case 'tool-call':
            string(input.callId, `${path}.callId`, true);
            string(input.toolName, `${path}.toolName`, true);
            string(input.title, `${path}.title`);
            enumValue(input.status, `${path}.status`, new Set(['running', 'ok', 'error', 'denied']));
            if (input.input !== undefined)
                toolText(input.input, `${path}.input`);
            if (input.output !== undefined)
                toolText(input.output, `${path}.output`);
            break;
        case 'approval': {
            string(input.approvalId, `${path}.approvalId`, true);
            string(input.callId, `${path}.callId`, true);
            const state = enumValue(input.state, `${path}.state`, new Set(['pending', 'allowed', 'rejected', 'cancelled']));
            if (state === 'pending') {
                if (input.by !== undefined)
                    fail(`${path}.by`, 'is only present after resolution');
            }
            else {
                enumValue(input.by, `${path}.by`, ACTORS);
            }
            break;
        }
        case 'question':
            string(input.questionId, `${path}.questionId`, true);
            enumValue(input.state, `${path}.state`, new Set(['open', 'late', 'answered', 'closed']));
            break;
        case 'notice':
            enumValue(input.level, `${path}.level`, new Set(['info', 'warning', 'error']));
            string(input.text, `${path}.text`);
            break;
        case 'unknown':
            optionalString(input.label, `${path}.label`);
            break;
        default:
            // Common fields are enough to retain and render an unknown item fallback.
            break;
    }
}
function approval(value, path) {
    const input = object(value, path);
    string(input.id, `${path}.id`, true);
    string(input.sessionId, `${path}.sessionId`, true);
    string(input.sessionTitle, `${path}.sessionTitle`);
    string(input.callId, `${path}.callId`, true);
    string(input.toolName, `${path}.toolName`, true);
    string(input.category, `${path}.category`, true);
    string(input.title, `${path}.title`);
    if (input.detail !== undefined)
        toolText(input.detail, `${path}.detail`);
    string(input.reason, `${path}.reason`);
    if (input.desktopOnly !== undefined)
        boolean(input.desktopOnly, `${path}.desktopOnly`);
    if (input.desktopOnlyReason !== undefined)
        string(input.desktopOnlyReason, `${path}.desktopOnlyReason`);
    if (input.escalation !== undefined)
        boolean(input.escalation, `${path}.escalation`);
    integer(input.createdAt, `${path}.createdAt`);
}
function question(value, path) {
    const input = object(value, path);
    string(input.id, `${path}.id`, true);
    string(input.sessionId, `${path}.sessionId`, true);
    string(input.sessionTitle, `${path}.sessionTitle`);
    boolean(input.late, `${path}.late`);
    array(input.questions, `${path}.questions`).forEach((entry, index) => {
        const at = `${path}.questions[${index}]`;
        const current = object(entry, at);
        string(current.id, `${at}.id`, true);
        string(current.question, `${at}.question`);
        string(current.detail, `${at}.detail`);
        array(current.options, `${at}.options`).forEach((option, optionIndex) => {
            const optionAt = `${at}.options[${optionIndex}]`;
            const currentOption = object(option, optionAt);
            string(currentOption.id, `${optionAt}.id`, true);
            string(currentOption.label, `${optionAt}.label`);
            optionalString(currentOption.description, `${optionAt}.description`);
        });
        boolean(current.multiSelect, `${at}.multiSelect`);
        boolean(current.allowCustom, `${at}.allowCustom`);
    });
    integer(input.createdAt, `${path}.createdAt`);
}
function model(value, path) {
    const input = object(value, path);
    string(input.id, `${path}.id`, true);
    string(input.label, `${path}.label`);
    if (input.efforts !== undefined) {
        array(input.efforts, `${path}.efforts`).forEach((entry, index) => string(entry, `${path}.efforts[${index}]`));
    }
    optionalString(input.defaultEffort, `${path}.defaultEffort`);
}
function positiveLimit(value, path, maximum) {
    const limit = integer(value, path, 1);
    if (maximum !== undefined && limit > maximum)
        fail(path, `exceeds maximum ${maximum}`);
}
function validateRequestParams(frame, options) {
    const method = frame.method;
    const path = '$.params';
    const params = object(frame.params ?? {}, path);
    switch (method) {
        case 'hello': {
            const majors = array(params.supportedMajors, `${path}.supportedMajors`);
            if (majors.length === 0)
                fail(`${path}.supportedMajors`, 'must not be empty');
            majors.forEach((entry, index) => integer(entry, `${path}.supportedMajors[${index}]`, 1));
            integer(params.minor, `${path}.minor`);
            const client = object(params.client, `${path}.client`);
            enumValue(client.platform, `${path}.client.platform`, CLIENT_PLATFORMS);
            string(client.appVersion, `${path}.client.appVersion`, true);
            string(client.deviceName, `${path}.client.deviceName`);
            array(params.capabilities, `${path}.capabilities`).forEach((entry, index) => string(entry, `${path}.capabilities[${index}]`, true));
            string(params.locale, `${path}.locale`, true);
            break;
        }
        case 'unsubscribe':
            integer(params.sub, `${path}.sub`, 1);
            break;
        case 'sessions.list':
            optionalString(params.workspaceId, `${path}.workspaceId`, true);
            optionalString(params.cursor, `${path}.cursor`, true);
            if (params.limit !== undefined)
                positiveLimit(params.limit, `${path}.limit`, 200);
            break;
        case 'sessions.search':
            string(params.query, `${path}.query`);
            break;
        case 'sessions.open': {
            string(params.sessionId, `${path}.sessionId`, true);
            if (params.limit !== undefined)
                positiveLimit(params.limit, `${path}.limit`);
            if (params.sinceSeq !== undefined)
                integer(params.sinceSeq, `${path}.sinceSeq`, 1);
            if (params.refresh !== undefined) {
                if (params.sinceSeq === undefined)
                    fail(`${path}.refresh`, 'requires sinceSeq');
                const refresh = array(params.refresh, `${path}.refresh`);
                if (refresh.length > 50)
                    fail(`${path}.refresh`, 'exceeds 50 item ids');
                refresh.forEach((entry, index) => string(entry, `${path}.refresh[${index}]`, true));
            }
            break;
        }
        case 'sessions.page':
            string(params.sessionId, `${path}.sessionId`, true);
            integer(params.beforeSeq, `${path}.beforeSeq`, 1);
            if (params.limit !== undefined)
                positiveLimit(params.limit, `${path}.limit`);
            break;
        case 'sessions.create':
            requestId(params.requestId, `${path}.requestId`);
            string(params.workspaceId, `${path}.workspaceId`, true);
            if (params.parts !== undefined)
                parts(params.parts, `${path}.parts`);
            optionalString(params.modelId, `${path}.modelId`, true);
            break;
        case 'sessions.prompt':
            requestId(params.requestId, `${path}.requestId`);
            string(params.sessionId, `${path}.sessionId`, true);
            enumValue(params.mode, `${path}.mode`, new Set(['queue', 'interrupt']));
            parts(params.parts, `${path}.parts`);
            break;
        case 'sessions.cancel':
            string(params.sessionId, `${path}.sessionId`, true);
            break;
        case 'sessions.setModel':
            string(params.sessionId, `${path}.sessionId`, true);
            string(params.modelId, `${path}.modelId`, true);
            optionalString(params.effort, `${path}.effort`, true);
            break;
        case 'attachments.put': {
            requestId(params.requestId, `${path}.requestId`);
            string(params.name, `${path}.name`);
            enumValue(params.mediaType, `${path}.mediaType`, IMAGE_MEDIA_TYPES);
            const size = integer(params.size, `${path}.size`);
            if (options.maxAttachmentBytes !== undefined && size > options.maxAttachmentBytes) {
                fail(`${path}.size`, 'exceeds maxAttachmentBytes');
            }
            integer(params.width, `${path}.width`, 1);
            integer(params.height, `${path}.height`, 1);
            break;
        }
        case 'attachments.get':
            string(params.attachmentId, `${path}.attachmentId`, true);
            enumValue(params.variant, `${path}.variant`, new Set(['thumb', 'full']));
            break;
        case 'approvals.answer':
            string(params.id, `${path}.id`, true);
            enumValue(params.decision, `${path}.decision`, new Set(['allow-once', 'reject']));
            break;
        case 'questions.answer':
            string(params.id, `${path}.id`, true);
            array(params.answers, `${path}.answers`).forEach((entry, index) => {
                const at = `${path}.answers[${index}]`;
                const answer = object(entry, at);
                string(answer.questionId, `${at}.questionId`, true);
                array(answer.selected, `${at}.selected`).forEach((selected, selectedIndex) => string(selected, `${at}.selected[${selectedIndex}]`, true));
                optionalString(answer.custom, `${at}.custom`);
            });
            break;
        default:
            // Unknown methods are decoded so a host can answer not-supported.
            break;
    }
}
function items(value, path) {
    let previousSeq = 0;
    array(value, path).forEach((entry, index) => {
        item(entry, `${path}[${index}]`);
        const seq = object(entry, `${path}[${index}]`).seq;
        if (seq <= previousSeq)
            fail(`${path}[${index}].seq`, 'items must be ordered by strictly increasing seq');
        previousSeq = seq;
    });
}
function subscription(value, path) {
    integer(object(value, path).sub, `${path}.sub`, 1);
}
export function validateResponseResult(method, value, path = '$.result') {
    const result = object(value, path);
    switch (method) {
        case 'hello': {
            integer(result.major, `${path}.major`, 1);
            integer(result.minor, `${path}.minor`);
            const host = object(result.host, `${path}.host`);
            string(host.name, `${path}.host.name`);
            string(host.productVersion, `${path}.host.productVersion`, true);
            enumValue(host.platform, `${path}.host.platform`, HOST_PLATFORMS);
            array(result.capabilities, `${path}.capabilities`).forEach((entry, index) => string(entry, `${path}.capabilities[${index}]`, true));
            const limits = object(result.limits, `${path}.limits`);
            integer(limits.maxFrameBytes, `${path}.limits.maxFrameBytes`, 1);
            integer(limits.maxAttachmentBytes, `${path}.limits.maxAttachmentBytes`);
            integer(limits.maxPromptChars, `${path}.limits.maxPromptChars`, 1);
            integer(result.time, `${path}.time`);
            break;
        }
        case 'ping':
            integer(result.time, `${path}.time`);
            break;
        case 'workspaces.list':
            array(result.items, `${path}.items`).forEach((entry, index) => workspace(entry, `${path}.items[${index}]`));
            break;
        case 'sessions.list':
            array(result.items, `${path}.items`).forEach((entry, index) => summary(entry, `${path}.items[${index}]`));
            optionalString(result.nextCursor, `${path}.nextCursor`, true);
            break;
        case 'sessions.search': {
            const found = array(result.items, `${path}.items`);
            if (found.length > 20)
                fail(`${path}.items`, 'exceeds 20 sessions');
            found.forEach((entry, index) => summary(entry, `${path}.items[${index}]`));
            break;
        }
        case 'sessions.watch':
        case 'unsubscribe':
            if (method === 'sessions.watch')
                subscription(result, path);
            break;
        case 'sessions.open':
            subscription(result, path);
            enumValue(result.mode, `${path}.mode`, new Set(['snapshot', 'delta']));
            summary(result.summary, `${path}.summary`);
            items(result.items, `${path}.items`);
            if (result.mode === 'snapshot')
                boolean(result.hasMore, `${path}.hasMore`);
            break;
        case 'sessions.page':
            items(result.items, `${path}.items`);
            boolean(result.hasMore, `${path}.hasMore`);
            break;
        case 'sessions.create':
            string(result.sessionId, `${path}.sessionId`, true);
            break;
        case 'sessions.prompt':
        case 'sessions.cancel':
            if (result.accepted !== true)
                fail(`${path}.accepted`, 'expected true');
            break;
        case 'models.list':
            array(result.items, `${path}.items`).forEach((entry, index) => model(entry, `${path}.items[${index}]`));
            break;
        case 'attachments.put':
            string(result.attachmentId, `${path}.attachmentId`, true);
            break;
        case 'attachments.get':
            enumValue(result.mediaType, `${path}.mediaType`, IMAGE_MEDIA_TYPES);
            integer(result.size, `${path}.size`);
            integer(result.width, `${path}.width`, 1);
            integer(result.height, `${path}.height`, 1);
            break;
        case 'approvals.watch':
            subscription(result, path);
            array(result.items, `${path}.items`).forEach((entry, index) => approval(entry, `${path}.items[${index}]`));
            break;
        case 'approvals.answer':
            enumValue(result.outcome, `${path}.outcome`, new Set(['allowed', 'rejected']));
            break;
        case 'questions.watch':
            subscription(result, path);
            array(result.items, `${path}.items`).forEach((entry, index) => question(entry, `${path}.items[${index}]`));
            break;
        default:
            break;
    }
}
export function validateEventData(frame) {
    const data = frame.data;
    const path = '$.data';
    switch (frame.event) {
        case 'sub.end':
            enumValue(data.reason, `${path}.reason`, new Set(['removed', 'shutdown']));
            break;
        case 'session.upsert':
        case 'session.summary':
            summary(data, path);
            break;
        case 'session.remove':
            string(data.id, `${path}.id`, true);
            break;
        case 'item.add':
        case 'item.update':
            item(data, path);
            break;
        case 'item.delta':
            string(data.id, `${path}.id`, true);
            integer(data.n, `${path}.n`);
            string(data.append, `${path}.append`);
            break;
        case 'approval.add':
            approval(data, path);
            break;
        case 'approval.resolved':
            string(data.id, `${path}.id`, true);
            enumValue(data.outcome, `${path}.outcome`, new Set(['allowed', 'rejected', 'cancelled']));
            enumValue(data.by, `${path}.by`, ACTORS);
            break;
        case 'question.add':
        case 'question.update':
            question(data, path);
            break;
        case 'question.resolved':
            string(data.id, `${path}.id`, true);
            enumValue(data.by, `${path}.by`, ACTORS);
            break;
        default:
            // Future events are intentionally ignored by the client state reducer.
            break;
    }
}
export function validateFrame(value, options = {}) {
    const frame = object(value, '$');
    const type = frame.t;
    if (type !== 'req' && type !== 'res' && type !== 'evt')
        fail('$.t', 'unknown companion frame type');
    if (options.direction === 'c2h' && type !== 'req')
        fail('$.t', 'only requests travel c2h');
    if (options.direction === 'h2c' && type === 'req')
        fail('$.t', 'requests do not travel h2c');
    if (type === 'req') {
        integer(frame.id, '$.id', 1);
        string(frame.method, '$.method', true);
        if (frame.params !== undefined)
            object(frame.params, '$.params');
        const request = frame;
        validateRequestParams(request, options);
        return request;
    }
    if (type === 'res') {
        integer(frame.id, '$.id', 1);
        boolean(frame.ok, '$.ok');
        if (frame.ok === true) {
            object(frame.result, '$.result');
            if (frame.error !== undefined)
                fail('$.error', 'a successful response cannot contain error');
            if (options.responseMethod !== undefined)
                validateResponseResult(options.responseMethod, frame.result);
        }
        else if (frame.ok === false) {
            const error = object(frame.error, '$.error');
            if (frame.result !== undefined)
                fail('$.result', 'a failed response cannot contain result');
            string(error.code, '$.error.code', true);
            string(error.message, '$.error.message');
            if (error.retryable !== undefined)
                boolean(error.retryable, '$.error.retryable');
        }
        return frame;
    }
    integer(frame.sub, '$.sub', 1);
    string(frame.event, '$.event', true);
    object(frame.data, '$.data');
    const event = frame;
    validateEventData(event);
    return event;
}
export function validateRequest(value, options = {}) {
    const frame = validateFrame(value, { ...options, direction: 'c2h' });
    if (frame.t !== 'req')
        fail('$.t', 'expected a request');
    return frame;
}
export function validateResponse(value, method) {
    const frame = validateFrame(value, method === undefined ? { direction: 'h2c' } : { direction: 'h2c', responseMethod: method });
    if (frame.t !== 'res')
        fail('$.t', 'expected a response');
    return frame;
}
export function validateEvent(value) {
    const frame = validateFrame(value, { direction: 'h2c' });
    if (frame.t !== 'evt')
        fail('$.t', 'expected an event');
    return frame;
}
export function validateItem(value) {
    item(value, '$');
    return value;
}
export function validateSessionSummary(value) {
    summary(value, '$');
    return value;
}
export function validateApproval(value) {
    approval(value, '$');
    return value;
}
export const UNKNOWN_ITEM_MESSAGE = '此内容需要在电脑上查看';
/** Convert future item kinds and parts to the v1 display model without throwing. */
export function toDisplayItem(value) {
    if (value.kind === 'user-message') {
        const user = value;
        return {
            ...user,
            parts: user.parts.filter((entry) => entry.type === 'text' || entry.type === 'image'),
        };
    }
    if (['assistant-message', 'tool-call', 'approval', 'question', 'notice', 'unknown'].includes(value.kind)) {
        return value;
    }
    const fallback = {
        id: value.id,
        seq: value.seq,
        rev: value.rev,
        time: value.time,
        turnId: value.turnId,
        kind: 'unknown',
        label: UNKNOWN_ITEM_MESSAGE,
    };
    return fallback;
}
export function normalizeApprovalCategory(value) {
    if (['command', 'file-write', 'network', 'other'].includes(value.category))
        return value;
    return { ...value, category: 'other' };
}
export function isRetryableError(error) {
    return error.retryable ?? false;
}
//# sourceMappingURL=validation.js.map