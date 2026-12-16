import { ProtocolValidationError, validateFrame } from './validation.js';
export const DEFAULT_MAX_FRAME_BYTES = 1_048_576;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
function bytes(input) {
    return typeof input === 'string' ? encoder.encode(input) : input;
}
function checkSize(input, maximum) {
    if (!Number.isSafeInteger(maximum) || maximum < 1) {
        throw new ProtocolValidationError('maxHeaderBytes must be a positive safe integer', '$.options');
    }
    if (input.length > maximum) {
        throw new ProtocolValidationError(`header exceeds ${maximum} bytes`, '$.header');
    }
}
/** Reject JavaScript values whose JSON encoding would silently change or drop data. */
function assertJsonCompatible(value) {
    const ancestors = new WeakSet();
    const stack = [{ value, exiting: false }];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current.exiting) {
            ancestors.delete(current.value);
            continue;
        }
        const entry = current.value;
        if (entry === null || typeof entry === 'string' || typeof entry === 'boolean')
            continue;
        if (typeof entry === 'number') {
            if (!Number.isFinite(entry))
                throw new ProtocolValidationError('non-finite numbers are not JSON');
            continue;
        }
        if (typeof entry !== 'object') {
            throw new ProtocolValidationError(`unsupported JSON value type ${typeof entry}`);
        }
        const prototype = Object.getPrototypeOf(entry);
        if (!Array.isArray(entry) && prototype !== Object.prototype && prototype !== null) {
            throw new ProtocolValidationError('only plain objects and arrays are JSON values');
        }
        if (ancestors.has(entry))
            throw new ProtocolValidationError('cyclic objects are not JSON values');
        ancestors.add(entry);
        stack.push({ value: entry, exiting: true });
        const values = Array.isArray(entry) ? entry : Object.values(entry);
        for (const child of values)
            stack.push({ value: child, exiting: false });
    }
}
function validateBody(frame, body, options) {
    if (frame.t === 'req') {
        if (frame.method !== 'attachments.put') {
            if (body.length !== 0)
                throw new ProtocolValidationError('this request cannot have a body', '$.body');
            return;
        }
        const params = frame.params;
        if (params.size !== body.length) {
            throw new ProtocolValidationError('body length must equal params.size', '$.body');
        }
        return;
    }
    if (frame.t === 'evt') {
        if (body.length !== 0)
            throw new ProtocolValidationError('events cannot have a body', '$.body');
        return;
    }
    if (frame.ok && options.responseMethod === 'attachments.get') {
        const result = frame.result;
        if (result.size !== body.length) {
            throw new ProtocolValidationError('body length must equal result.size', '$.body');
        }
        if (options.maxAttachmentBytes !== undefined && body.length > options.maxAttachmentBytes) {
            throw new ProtocolValidationError('body exceeds maxAttachmentBytes', '$.body');
        }
        return;
    }
    if (body.length !== 0) {
        throw new ProtocolValidationError('only a successful attachments.get response can have a body', '$.body');
    }
}
export function parseFrame(input, options = {}) {
    const inputBytes = bytes(input);
    checkSize(inputBytes, options.maxHeaderBytes ?? DEFAULT_MAX_FRAME_BYTES);
    let value;
    try {
        value = JSON.parse(typeof input === 'string' ? input : decoder.decode(inputBytes));
    }
    catch {
        throw new ProtocolValidationError('expected valid UTF-8 JSON', '$.header');
    }
    return validateFrame(value, options);
}
export function stringifyFrame(frame, options = {}) {
    const checked = validateFrame(frame, options);
    assertJsonCompatible(checked);
    let encoded;
    try {
        encoded = JSON.stringify(checked);
    }
    catch {
        throw new ProtocolValidationError('frame is not JSON serializable', '$.header');
    }
    checkSize(encoder.encode(encoded), options.maxHeaderBytes ?? DEFAULT_MAX_FRAME_BYTES);
    return encoded;
}
export function encodeFrame(frame, options = {}) {
    return encoder.encode(stringifyFrame(frame, options));
}
/** Encode the plaintext payload boundary consumed by channel-core. */
export function encodePlaintextFrame(frame, body = new Uint8Array(), options = {}) {
    // Validate the header before inspecting method-specific fields such as params.size.
    const header = encodeFrame(frame, options);
    validateBody(frame, body, options);
    return { header, body };
}
/** Decode a reassembled plaintext frame; decryption and fragmentation belong to channel-core. */
export function decodePlaintextFrame(header, body = new Uint8Array(), options = {}) {
    const frame = parseFrame(header, options);
    validateBody(frame, body, options);
    return { frame, header: bytes(header), body };
}
/** Convenience wrapper for request/response correlation at the transport adapter. */
export function responseOptions(method, options = {}) {
    return { ...options, responseMethod: method };
}
//# sourceMappingURL=codec.js.map