import { BardWikiError } from './core.js';
export const TOOL_DEFINITION = {
    id: 'bardwiki',
    name: 'BardWiki',
    description: 'Read-only search of persisted BardWiki documents, including documents absent from the current model context.',
    functions: [{
        id: 'grep',
        name: 'grep_bardwiki',
        description: 'Search persisted wiki documents, including ones absent from context. Copy turn from the injected grep-bardwiki catalogue, never from an arbitrary request ID. Prefer listed catalogue numbers ("#3" or "#3 #7") or exact original titles; matching is literal, not translation or transliteration. query="*" lists available title/alias metadata only; use optional offset and returned nextOffset to page.',
        inputSchema: {
            type: 'object',
            properties: {
                turn: { type: 'string', description: 'Exact turn code copied from the injected grep-bardwiki catalogue, not a request ID.' },
                query: { type: 'string', description: 'Exact original title, literal alias/keywords, or preferably catalogue numbers such as "#3" or "#3 #7". No translation/transliteration matching. "*" lists available document title/alias metadata, not document bodies.' },
                offset: { type: 'integer', minimum: 0, description: 'Optional metadata-list offset, allowed only when query is "*". Start at 0 (default); copy nextOffset from the previous page.' },
            },
            required: ['turn', 'query'],
            additionalProperties: false,
        },
        timeoutMs: 30000,
        confirm: false,
    }],
};

const SELF = 'grep-bardwiki';
const TARGET = 'provider-manager';
const CALL_TIMEOUT = 30000;
const REGISTER_TIMEOUT = 10000;
const CACHE_TTL = 300000;
const CACHE_LIMIT = 128;
const ACTIVE_LIMIT = 32;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length > 0;
const failure = (code, message, retryable = false) => ({ code, message, retryable });

// Object key order is not part of a call's identity. PM's per-delivery meta is not either.
function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    return JSON.stringify(value);
}

export function createProviderBridge(api, { onTool, onStatus } = {}) {
    const instanceId = globalThis.crypto?.randomUUID?.() ?? `bw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const pending = new Map();
    const calls = new Map();
    const cancelled = new Map();
    const instances = new Map();
    const retired = new Map();
    let sequence = 0;
    let disposed = false;
    let connecting;
    let refreshTimer;
    let active = 0;
    let lastStatus;

    function status(state, message) {
        if (lastStatus?.state === state && lastStatus.message === message) return;
        lastStatus = { state, message };
        try { onStatus?.(lastStatus); } catch { /* Observers cannot break IPC. */ }
    }

    function envelope(protocol, type, method, params) {
        return {
            protocol, version: 1, id: `${instanceId}-${++sequence}`, type, method,
            sender: { pluginName: SELF, instanceId }, params,
            meta: { traceId: `${instanceId}-${sequence}`, createdAt: Date.now() },
        };
    }

    function post(protocol, kind, message) {
        return Promise.resolve().then(() => api.postPluginChannelMessage(TARGET, `${protocol}.v1/${kind}`, message));
    }

    function respond(protocol, request, outcome) {
        const response = envelope(protocol, outcome.error ? 'error' : 'response', request.method);
        response.id = request.id;
        if (text(request.meta?.traceId)) response.meta.traceId = request.meta.traceId;
        if (outcome.error) response.error = outcome.error;
        else response.result = outcome.result;
        // A failed response send must not leave the execution or timer alive.
        void post(protocol, 'response', response).catch(() => {
            if (!disposed) status('error', 'Could not send a Provider Manager response.');
        });
    }

    function prune() {
        const now = Date.now();
        for (const [key, entry] of calls) if (entry.outcome && entry.expiresAt <= now) calls.delete(key);
        let completed = calls.size - active;
        for (const [key, entry] of calls) {
            if (completed <= CACHE_LIMIT) break;
            if (entry.outcome) { calls.delete(key); completed--; }
        }
        for (const [key, expiresAt] of cancelled) if (expiresAt <= now) cancelled.delete(key);
        while (cancelled.size > CACHE_LIMIT) cancelled.delete(cancelled.keys().next().value);
    }

    function finish(entry, outcome) {
        if (entry.outcome) return;
        clearTimeout(entry.timer);
        active--;
        entry.outcome = outcome;
        entry.expiresAt = Date.now() + CACHE_TTL;
        if (outcome.error) entry.controller.abort();
        for (const request of entry.waiters.values()) respond(entry.protocol, request, outcome);
        entry.waiters.clear();
        prune();
    }

    function observe(protocol, next) {
        const previous = instances.get(protocol);
        if (previous === next) return false;
        if (previous) {
            const old = retired.get(protocol) ?? new Set();
            old.add(previous);
            while (old.size > CACHE_LIMIT) old.delete(old.values().next().value);
            retired.set(protocol, old);
            for (const entry of calls.values()) if (entry.protocol === protocol && !entry.outcome) {
                finish(entry, { error: failure('CANCELLED', 'Provider Manager restarted.') });
            }
        }
        instances.set(protocol, next);
        return Boolean(previous);
    }

    function register(protocol, method, params) {
        const request = envelope(protocol, 'request', method, params);
        request.meta.timeoutMs = REGISTER_TIMEOUT;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(request.id);
                reject(new Error(`${method} timed out. Check the mutual IPC whitelist and Provider Manager installation.`));
            }, REGISTER_TIMEOUT);
            pending.set(request.id, { protocol, method, resolve, reject, timer });
            void post(protocol, 'request', request).catch(() => {
                const entry = pending.get(request.id);
                if (!entry) return;
                pending.delete(request.id);
                clearTimeout(timer);
                reject(new Error(`Could not send ${method}.`));
            });
        });
    }

    function handleResponse(protocol, message) {
        const entry = pending.get(message.id);
        if (!entry || entry.protocol !== protocol || entry.method !== message.method) return;
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.type === 'error') {
            entry.reject(new Error(object(message.error) && typeof message.error.message === 'string'
                ? message.error.message : 'Malformed Provider Manager error response.'));
            return;
        }
        const result = message.result;
        const valid = object(result) && result.ok === true;
        if (!valid) {
            entry.reject(new Error(`Provider Manager rejected or returned malformed ${entry.method} registration.`));
            return;
        }
        observe(protocol, message.sender.instanceId);
        entry.resolve(true);
    }

    function callKey(protocol, message, callId) {
        return JSON.stringify([protocol, message.sender.instanceId, callId]);
    }

    function handleCall(protocol, request) {
        const params = request.params;
        if (!object(params) || !text(params.callId)) {
            respond(protocol, request, { error: failure('SCHEMA_VALIDATION_FAILED', 'A callId is required.') });
            return;
        }
        if (params.toolId !== TOOL_DEFINITION.id || params.functionId !== 'grep') {
            respond(protocol, request, { error: failure('TOOL_NOT_FOUND', 'Unknown BardWiki handler.') });
            return;
        }
        const args = params.arguments;
        if (!object(args) || typeof args.turn !== 'string' || typeof args.query !== 'string' ||
            Object.keys(args).some(key => !['turn', 'query', 'offset'].includes(key)) ||
            (Object.hasOwn(args, 'offset') && (args.query !== '*' || !Number.isInteger(args.offset) || args.offset < 0))) {
            respond(protocol, request, { error: failure('SCHEMA_VALIDATION_FAILED', 'Invalid BardWiki call parameters.') });
            return;
        }
        prune();
        const key = callKey(protocol, request, params.callId);
        let identity;
        try {
            identity = canonical([params.toolId, params.functionId, args]);
        } catch {
            respond(protocol, request, { error: failure('SCHEMA_VALIDATION_FAILED', 'Call parameters must be JSON data.') });
            return;
        }
        const existing = calls.get(key);
        if (existing) {
            if (existing.identity !== identity) respond(protocol, request, { error: failure('INVALID_ENVELOPE', 'Call ID reused with different parameters.') });
            else if (existing.outcome) respond(protocol, request, existing.outcome);
            else if (existing.waiters.size < ACTIVE_LIMIT || existing.waiters.has(request.id)) existing.waiters.set(request.id, request);
            else respond(protocol, request, { error: failure('BUSY', 'Too many duplicate deliveries.', true) });
            return;
        }
        if (cancelled.has(key)) {
            respond(protocol, request, { error: failure('CANCELLED', 'The call was cancelled.') });
            return;
        }
        if (active >= ACTIVE_LIMIT) {
            respond(protocol, request, { error: failure('BUSY', 'Too many active BardWiki calls.', true) });
            return;
        }
        const controller = new AbortController();
        const entry = { protocol, identity, controller, waiters: new Map([[request.id, request]]) };
        calls.set(key, entry);
        active++;
        let timeout = CALL_TIMEOUT;
        if (Number.isFinite(request.meta?.timeoutMs) && request.meta.timeoutMs > 0) {
            timeout = Math.min(timeout, request.meta.timeoutMs);
            if (Number.isFinite(request.meta.createdAt)) timeout = Math.min(timeout, request.meta.createdAt + request.meta.timeoutMs - Date.now());
        }
        const expire = () => finish(entry, { error: failure('TIMEOUT', 'The BardWiki call timed out.', true) });
        if (timeout <= 0) { expire(); return; }
        entry.timer = setTimeout(expire, timeout);
        void Promise.resolve().then(() => {
            if (entry.outcome) return;
            const context = { callId: params.callId, signal: controller.signal };
            return onTool(args, context);
        }).then(value => {
            if (entry.outcome) return;
            if (typeof value !== 'string' || value.length === 0) {
                finish(entry, { error: failure('SCHEMA_VALIDATION_FAILED', 'BardWiki returned an invalid response.') });
            } else finish(entry, { result: { callId: params.callId, data: value } });
        }, error => finish(entry, { error: error instanceof BardWikiError
            ? failure(error.code, error.message)
            : failure('INTERNAL_ERROR', 'The BardWiki handler failed.') }));
    }

    function handleRequest(protocol, request) {
        if (request.method === 'tools/cancel') {
            if (!text(request.params?.callId)) {
                respond(protocol, request, { error: failure('SCHEMA_VALIDATION_FAILED', 'A callId is required.') });
                return;
            }
            const key = callKey(protocol, request, request.params.callId);
            cancelled.set(key, Date.now() + CACHE_TTL);
            const entry = calls.get(key);
            if (entry && !entry.outcome) finish(entry, { error: failure('CANCELLED', 'The call was cancelled.') });
            prune();
            respond(protocol, request, { result: { ok: true } });
        } else if (request.method === 'tools/challenge') {
            if (typeof request.params?.nonce === 'string') respond(protocol, request, { result: { nonce: request.params.nonce } });
            else respond(protocol, request, { error: failure('SCHEMA_VALIDATION_FAILED', 'A challenge nonce is required.') });
        } else if (request.method === 'tools/call') handleCall(protocol, request);
        else respond(protocol, request, { error: failure('METHOD_NOT_FOUND', 'Unsupported BardWiki IPC method.') });
    }

    function receive(protocol, kind, message, verified) {
        if (disposed || verified?.sender !== TARGET || verified.channel !== `${protocol}.v1/${kind}` ||
            !object(message) || message.protocol !== protocol || !text(message.id) || !text(message.method) ||
            message.sender?.pluginName !== TARGET || !text(message.sender.instanceId)) return;
        if (retired.get(protocol)?.has(message.sender.instanceId)) return;
        if (message.version !== 1) {
            if (kind === 'request' && message.type === 'request') respond(protocol, message, { error: failure('PROTOCOL_UNSUPPORTED', 'BardWiki requires IPC version 1.') });
            return;
        }
        if (kind === 'response' && ['response', 'error'].includes(message.type)) handleResponse(protocol, message);
        else if (kind === 'request' && message.type === 'request') {
            if (observe(protocol, message.sender.instanceId)) void reconnect();
            handleRequest(protocol, message);
        }
    }

    const listening = Promise.resolve().then(async () => {
        if (typeof api.addPluginChannelListener !== 'function' || typeof api.postPluginChannelMessage !== 'function') {
            throw new Error('Plugin channel IPC is unavailable.');
        }
        await Promise.all(['request', 'response', 'event'].map(kind =>
            api.addPluginChannelListener(`tool-ipc.v1/${kind}`, (message, verified) => receive('tool-ipc', kind, message, verified))));
        if (typeof api.onUnload === 'function') await api.onUnload(dispose);
    });

    function reconnect() {
        if (disposed) return Promise.resolve(false);
        if (connecting) return connecting;
        clearTimeout(refreshTimer);
        status('connecting', 'Registering BardWiki with Provider Manager.');
        connecting = (async () => {
            try {
                await listening;
                if (disposed) return false;
                await register('tool-ipc', 'tools/register', TOOL_DEFINITION);
                if (disposed) return false;
                status('connected', 'BardWiki registered. Enable the tool in Provider Manager model settings; no PM hook is required.');
                return true;
            } catch (error) {
                for (const entry of pending.values()) {
                    clearTimeout(entry.timer);
                    entry.reject(new Error('Registration attempt ended.'));
                }
                pending.clear();
                if (!disposed) status('error', error.message);
                return false;
            } finally {
                connecting = undefined;
                // PM v1.21.0 has no startup broadcast; refresh registration also discovers restarts.
                if (!disposed) refreshTimer = setTimeout(() => { void reconnect(); }, lastStatus?.state === 'connected' ? 30000 : 5000);
            }
        })();
        return connecting;
    }

    async function dispose() {
        if (disposed) return;
        disposed = true;
        clearTimeout(refreshTimer);
        for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(new Error('BardWiki bridge disposed.'));
        }
        pending.clear();
        for (const entry of calls.values()) if (!entry.outcome) finish(entry, { error: failure('CANCELLED', 'BardWiki bridge disposed.') });
        calls.clear();
        cancelled.clear();
        await Promise.allSettled([
            post('tool-ipc', 'event', envelope('tool-ipc', 'event', 'tools/unregister', { toolId: TOOL_DEFINITION.id })),
        ]);
        status('disposed', 'BardWiki bridge disposed.');
    }

    const ready = reconnect();
    return { ready, reconnect, dispose };
}
