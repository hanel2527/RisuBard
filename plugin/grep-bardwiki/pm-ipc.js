export const PRE_HOOK_ID = 'context';
export const TOOL_DEFINITION = {
    id: 'bardwiki',
    name: 'BardWiki',
    description: 'Read-only retrieval of BardWiki documents from this request’s verified chat snapshot.',
    functions: [{
        id: 'grep',
        name: 'grep_bardwiki',
        description: 'Find BardWiki documents by title, alias, search words, or catalogue numbers. Copy the turn code from the catalogue.',
        inputSchema: {
            type: 'object',
            properties: {
                turn: { type: 'string', description: 'Copy the turn code from the grep-bardwiki catalogue.' },
                query: { type: 'string', description: 'Document title, alias, search words, or catalogue numbers.' },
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
const ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length > 0;
const failure = (code, message, retryable = false) => ({ code, message, retryable });

function validMessages(messages) {
    return Array.isArray(messages) && messages.length > 0 && messages.every(message =>
        object(message) && ROLES.has(message.role) && typeof message.content === 'string' &&
        (message.toolCalls === undefined || (Array.isArray(message.toolCalls) && message.toolCalls.every(call =>
            object(call) && ['id', 'name', 'arguments'].every(key => typeof call[key] === 'string')))) &&
        (message.images === undefined || (Array.isArray(message.images) && message.images.every(image =>
            object(image) && typeof image.mediaType === 'string' && typeof image.data === 'string'))) &&
        (message.toolCallId === undefined || typeof message.toolCallId === 'string') &&
        (message.toolName === undefined || typeof message.toolName === 'string') &&
        (message.isError === undefined || typeof message.isError === 'boolean'));
}

// Object key order is not part of a call's identity. PM's per-delivery meta is not either.
function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    return JSON.stringify(value);
}

export function createProviderBridge(api, { preHook, onTool, onStatus } = {}) {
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
        const valid = object(result) && result.ok === true && (protocol !== 'hook-ipc' ||
            (Array.isArray(result.registered) && result.registered.includes(PRE_HOOK_ID) &&
                (result.errors === undefined || (Array.isArray(result.errors) && result.errors.length === 0))));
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
        const isHook = protocol === 'hook-ipc';
        if (isHook ? params.hookId !== PRE_HOOK_ID : params.toolId !== TOOL_DEFINITION.id || params.functionId !== 'grep') {
            respond(protocol, request, { error: failure(isHook ? 'HOOK_NOT_FOUND' : 'TOOL_NOT_FOUND', 'Unknown BardWiki handler.') });
            return;
        }
        const args = params.arguments;
        if (isHook ? !validMessages(params.messages) || typeof params.modelId !== 'string' || !['risuai', 'ipc'].includes(params.source) :
            !object(args) || typeof args.turn !== 'string' || typeof args.query !== 'string' || Object.keys(args).some(key => key !== 'turn' && key !== 'query')) {
            respond(protocol, request, { error: failure('SCHEMA_VALIDATION_FAILED', 'Invalid BardWiki call parameters.') });
            return;
        }
        prune();
        const key = callKey(protocol, request, params.callId);
        let identity;
        try {
            identity = canonical(isHook ? [params.hookId, params.messages, params.modelId, params.source] : [params.toolId, params.functionId, args]);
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
            if (isHook) return preHook(params.messages, { ...context, modelId: params.modelId, source: params.source });
            return onTool(args, context);
        }).then(value => {
            if (entry.outcome) return;
            if (isHook ? !validMessages(value) : typeof value !== 'string') {
                finish(entry, { error: failure('SCHEMA_VALIDATION_FAILED', 'BardWiki returned an invalid response.') });
            } else finish(entry, { result: isHook ? { messages: value } : { callId: params.callId, data: value } });
        }, () => finish(entry, { error: failure('INTERNAL_ERROR', 'The BardWiki handler failed.') }));
    }

    function handleRequest(protocol, request) {
        const prefix = protocol === 'hook-ipc' ? 'hooks' : 'tools';
        if (request.method === `${prefix}/cancel`) {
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
        } else if (protocol === 'tool-ipc' && request.method === 'tools/challenge') {
            if (typeof request.params?.nonce === 'string') respond(protocol, request, { result: { nonce: request.params.nonce } });
            else respond(protocol, request, { error: failure('SCHEMA_VALIDATION_FAILED', 'A challenge nonce is required.') });
        } else if (request.method === `${prefix}/call`) handleCall(protocol, request);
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
        await Promise.all(['hook-ipc', 'tool-ipc'].flatMap(protocol => ['request', 'response', 'event'].map(kind =>
            api.addPluginChannelListener(`${protocol}.v1/${kind}`, (message, verified) => receive(protocol, kind, message, verified)))));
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
                await Promise.all([
                    register('hook-ipc', 'hooks/register', { hooks: [{ id: PRE_HOOK_ID, name: 'grep-bardwiki context', type: 'pre', timeoutMs: CALL_TIMEOUT }] }),
                    register('tool-ipc', 'tools/register', TOOL_DEFINITION),
                ]);
                if (disposed) return false;
                status('connected', 'BardWiki registered. Enable the hook and tool in Provider Manager model settings.');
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
                // PM v1.19.0 has no startup broadcast; refresh registration also discovers restarts.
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
            post('hook-ipc', 'event', envelope('hook-ipc', 'event', 'hooks/unregister', { hookId: PRE_HOOK_ID })),
            post('tool-ipc', 'event', envelope('tool-ipc', 'event', 'tools/unregister', { toolId: TOOL_DEFINITION.id })),
        ]);
        status('disposed', 'BardWiki bridge disposed.');
    }

    const ready = reconnect();
    return { ready, reconnect, dispose };
}
