import assert from 'node:assert/strict';
import test from 'node:test';
import { createProviderBridge, PRE_HOOK_ID, TOOL_DEFINITION } from './pm-ipc.js';

const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};
const messages = [{ role: 'user', content: 'Read the catalogue.', memo: 'stored-message-id' }];

function harness(t, { autoRegister = true, preHook = async value => value, onTool = async () => '{"ok":true}', onStatus } = {}) {
    const listeners = new Map();
    const sent = [];
    const statuses = [];
    const instances = { 'hook-ipc': 'pm-hooks-1', 'tool-ipc': 'pm-tools-1' };
    let sequence = 0;
    let unload;
    function deliver(message, kind = message.type === 'response' || message.type === 'error' ? 'response' : 'request', verified) {
        const channel = `${message.protocol}.v1/${kind}`;
        listeners.get(channel)?.(message, verified ?? { sender: 'provider-manager', channel });
    }
    function registrationReply(request, overrides = {}) {
        return {
            protocol: request.protocol, version: 1, id: request.id, type: 'response', method: request.method,
            sender: { pluginName: 'provider-manager', instanceId: instances[request.protocol] },
            result: request.protocol === 'hook-ipc' ? { ok: true, registered: ['context'] } : { ok: true },
            meta: { traceId: request.meta.traceId, createdAt: Date.now() },
            ...overrides,
        };
    }
    const api = {
        async addPluginChannelListener(channel, callback) { listeners.set(channel, callback); },
        async onUnload(callback) { unload = callback; },
        postPluginChannelMessage(target, channel, message) {
            assert.equal(target, 'provider-manager');
            assert.equal(message.sender.pluginName, 'grep-bardwiki');
            assert.equal(typeof message.sender.instanceId, 'string');
            assert.equal(message.version, 1);
            assert.equal(typeof message.meta.traceId, 'string');
            assert.equal(typeof message.meta.createdAt, 'number');
            assert.equal(channel, `${message.protocol}.v1/${message.type === 'error' ? 'response' : message.type}`);
            sent.push({ target, channel, message });
            if (autoRegister && message.type === 'request' && message.method.endsWith('/register')) deliver(registrationReply(message));
        },
    };
    const bridge = createProviderBridge(api, {
        preHook, onTool,
        onStatus(value) { statuses.push(value); onStatus?.(value); },
    });
    t.after(() => bridge.dispose());
    function request(protocol, method, params, overrides = {}) {
        return {
            protocol, version: 1, id: `pm-envelope-${++sequence}`, type: 'request', method,
            sender: { pluginName: 'provider-manager', instanceId: instances[protocol] },
            params, meta: { traceId: `pm-trace-${sequence}`, createdAt: Date.now(), timeoutMs: 30000 },
            ...overrides,
        };
    }
    function tool(callId = 'tool-call-1', args = { turn: 'turn-code', query: 'Orchard' }, overrides) {
        return request('tool-ipc', 'tools/call', {
            callId, toolId: 'bardwiki', functionId: 'grep', arguments: args,
            meta: { requestId: callId, traceId: 'tool-trace', providerManagerVersion: '1.19.0', startedAt: Date.now(), locale: 'ko-KR', timezone: 'Asia/Seoul' },
        }, overrides);
    }
    function hook(callId = 'hook-call-1', overrides) {
        return request('hook-ipc', 'hooks/call', { callId, hookId: 'context', messages, modelId: 'model-1', source: 'risuai' }, overrides);
    }
    const responses = request => sent.filter(item => item.message.id === request.id && item.channel.endsWith('/response')).map(item => item.message);
    const registrations = () => sent.filter(item => item.message.type === 'request' && item.message.method.endsWith('/register')).map(item => item.message);
    return { api, bridge, deliver, request, tool, hook, responses, registrations, registrationReply, sent, statuses, instances, unload: () => unload() };
}

test('registers PM Hook/Tools IPC v1 schemas, without claiming model toggles are enabled', async t => {
    const host = harness(t);
    assert.equal(await host.bridge.ready, true);
    assert.equal(PRE_HOOK_ID, 'context');
    assert.equal(TOOL_DEFINITION.id, 'bardwiki');
    assert.equal(TOOL_DEFINITION.functions[0].name, 'grep_bardwiki');
    assert.deepEqual(TOOL_DEFINITION.functions[0].inputSchema.required, ['turn', 'query']);
    assert.equal(TOOL_DEFINITION.functions[0].inputSchema.additionalProperties, false);
    const [hook, tool] = host.registrations();
    assert.deepEqual(hook.params, { hooks: [{ id: 'context', name: 'grep-bardwiki context', type: 'pre', timeoutMs: 30000 }] });
    assert.deepEqual(tool.params, TOOL_DEFINITION);
    assert.equal(host.statuses.at(-1).state, 'connected');
    assert.match(host.statuses.at(-1).message, /Enable the hook and tool/);
});

test('echoes real challenge nonce, transforms prehook messages, and wraps the tool call ID rather than envelope ID', async t => {
    const contexts = [];
    const host = harness(t, {
        preHook: async (value, context) => { contexts.push(context); return [...value, { role: 'system', content: 'Catalogue' }]; },
        onTool: async (args, context) => { contexts.push(context); return JSON.stringify({ query: args.query }); },
    });
    await host.bridge.ready;
    const challenge = host.request('tool-ipc', 'tools/challenge', { nonce: 'pm-random-nonce' });
    const hook = host.hook();
    const tool = host.tool();
    host.deliver(challenge);
    host.deliver(hook);
    host.deliver(tool);
    await flush();
    assert.deepEqual(host.responses(challenge)[0].result, { nonce: 'pm-random-nonce' });
    assert.deepEqual(host.responses(hook)[0].result, { messages: [...messages, { role: 'system', content: 'Catalogue' }] });
    assert.deepEqual(host.responses(tool)[0].result, { callId: 'tool-call-1', data: '{"query":"Orchard"}' });
    assert.equal(host.responses(tool)[0].meta.traceId, tool.meta.traceId);
    assert.equal(contexts[0].modelId, 'model-1');
    assert.equal(contexts[0].source, 'risuai');
    assert.equal(contexts[1].callId, 'tool-call-1');
    assert.equal(contexts[1].signal.aborted, false);
});

test('requires verified sender, matching claimed sender, and actual callback channel', async t => {
    let calls = 0;
    const host = harness(t, { onTool: async () => { calls++; return '{}'; } });
    await host.bridge.ready;
    const call = host.tool();
    host.deliver(call, 'request', { sender: 'malicious-plugin', channel: 'tool-ipc.v1/request' });
    host.deliver({ ...call, sender: { pluginName: 'malicious-plugin', instanceId: 'spoof' } });
    host.deliver(call, 'request', { sender: 'provider-manager', channel: 'hook-ipc.v1/request' });
    host.deliver(call, 'request', {});
    host.deliver(call, 'response');
    await flush();
    assert.equal(calls, 0);
    assert.equal(host.responses(call).length, 0);
    host.deliver(call);
    await flush();
    assert.equal(calls, 1);
});

test('spoofed, wrong-method, and wrong-protocol registration replies cannot mark the bridge connected', async t => {
    const host = harness(t, { autoRegister: false });
    await flush();
    for (const registration of host.registrations()) {
        const reply = host.registrationReply(registration);
        host.deliver(reply, 'response', { sender: 'untrusted', channel: `${reply.protocol}.v1/response` });
        host.deliver({ ...reply, method: 'tools/not-register' });
        host.deliver({ ...reply, protocol: reply.protocol === 'hook-ipc' ? 'tool-ipc' : 'hook-ipc' });
    }
    await flush();
    assert.equal(host.statuses.some(status => status.state === 'connected'), false);
    for (const registration of host.registrations()) host.deliver(host.registrationReply(registration));
    assert.equal(await host.bridge.ready, true);
});

test('deduplicates pending and completed calls, replays each envelope, and rejects reused IDs with changed arguments', async t => {
    const result = deferred();
    let calls = 0;
    const host = harness(t, { onTool: () => { calls++; return result.promise; } });
    await host.bridge.ready;
    const first = host.tool('same-call');
    const duplicate = host.tool('same-call', { query: 'Orchard', turn: 'turn-code' });
    host.deliver(first);
    host.deliver(first);
    host.deliver(duplicate);
    await flush();
    assert.equal(calls, 1);
    assert.equal(host.responses(first).length, 0);
    result.resolve('{"documents":["Apple"]}');
    await flush();
    assert.equal(host.responses(first).length, 1);
    assert.deepEqual(host.responses(first)[0].result, host.responses(duplicate)[0].result);
    const replay = host.tool('same-call');
    host.deliver(replay);
    const conflict = host.tool('same-call', { turn: 'turn-code', query: 'Different search' });
    host.deliver(conflict);
    await flush();
    assert.equal(calls, 1);
    assert.deepEqual(host.responses(replay)[0].result, host.responses(first)[0].result);
    assert.equal(host.responses(conflict)[0].error.code, 'INVALID_ENVELOPE');
});

test('deduplicates prehook calls while keeping hook and tool call ID namespaces separate', async t => {
    let hooks = 0, tools = 0;
    const host = harness(t, {
        preHook: async value => { hooks++; return value; },
        onTool: async () => { tools++; return '{}'; },
    });
    await host.bridge.ready;
    const first = host.hook('shared-id');
    const duplicate = host.hook('shared-id');
    const tool = host.tool('shared-id');
    host.deliver(first); host.deliver(duplicate); host.deliver(tool);
    await flush();
    assert.equal(hooks, 1);
    assert.equal(tools, 1);
    assert.deepEqual(host.responses(duplicate)[0].result, { messages });
});

test('cancellation settles both hook and tool calls even if handlers ignore abort, and prevents late delivery from executing', async t => {
    const held = deferred();
    const signals = [];
    let executions = 0;
    const host = harness(t, {
        preHook: (_, context) => { signals.push(context.signal); executions++; return held.promise; },
        onTool: (_, context) => { signals.push(context.signal); executions++; return held.promise; },
    });
    await host.bridge.ready;
    for (const call of [host.hook(), host.tool()]) {
        host.deliver(call);
        await flush();
        host.deliver(host.request(call.protocol, `${call.protocol === 'hook-ipc' ? 'hooks' : 'tools'}/cancel`, { callId: call.params.callId }));
        await flush();
        assert.equal(host.responses(call)[0].error.code, 'CANCELLED');
    }
    assert.equal(signals.every(signal => signal.aborted), true);
    const early = host.request('tool-ipc', 'tools/cancel', { callId: 'late-call' });
    host.deliver(early);
    const late = host.tool('late-call');
    host.deliver(late);
    await flush();
    assert.equal(host.responses(late)[0].error.code, 'CANCELLED');
    assert.equal(executions, 2);
    held.reject(new Error('Late rejection must be observed.'));
    await flush();
    assert.equal(host.responses(late).length, 1);
});

test('honors PM call deadline, aborts timed-out work, and replays timeout instead of retrying execution', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const held = deferred();
    let signal, count = 0;
    const host = harness(t, { onTool: (_, context) => { signal = context.signal; count++; return held.promise; } });
    await host.bridge.ready;
    const call = host.tool('deadline', undefined, { meta: { traceId: 'deadline-trace', createdAt: Date.now(), timeoutMs: 20 } });
    host.deliver(call);
    await flush();
    t.mock.timers.tick(21);
    await flush();
    assert.equal(signal.aborted, true);
    assert.equal(host.responses(call)[0].error.code, 'TIMEOUT');
    const replay = host.tool('deadline');
    host.deliver(replay);
    held.resolve('late success');
    await flush();
    assert.equal(count, 1);
    assert.equal(host.responses(replay)[0].error.code, 'TIMEOUT');
    assert.equal(host.responses(call).length, 1);
});

test('expired deliveries do not invoke handlers', async t => {
    let count = 0;
    const host = harness(t, { onTool: async () => { count++; return '{}'; } });
    await host.bridge.ready;
    const call = host.tool('already-expired', undefined, { meta: { traceId: 'expired', createdAt: Date.now() - 100, timeoutMs: 1 } });
    host.deliver(call);
    await flush();
    assert.equal(count, 0);
    assert.equal(host.responses(call)[0].error.code, 'TIMEOUT');
});

test('malformed handler results and handler failures are errors, without leaking exception contents', async t => {
    const host = harness(t, {
        preHook: async () => [{ role: 'user', content: 7 }],
        onTool: async args => { if (args.query === 'throw') throw new Error('private wiki body'); return { not: 'a string' }; },
    });
    await host.bridge.ready;
    const badHook = host.hook();
    const badTool = host.tool();
    const rejected = host.tool('throws', { turn: 'turn-code', query: 'throw' });
    for (const call of [badHook, badTool, rejected]) host.deliver(call);
    await flush();
    assert.equal(host.responses(badHook)[0].error.code, 'SCHEMA_VALIDATION_FAILED');
    assert.equal(host.responses(badTool)[0].error.code, 'SCHEMA_VALIDATION_FAILED');
    assert.equal(host.responses(rejected)[0].error.code, 'INTERNAL_ERROR');
    assert.doesNotMatch(JSON.stringify(host.responses(rejected)), /private wiki body/);
});

test('invalid requests and unsupported protocol versions return PM error envelopes without execution', async t => {
    let calls = 0;
    const host = harness(t, { onTool: async () => { calls++; return '{}'; } });
    await host.bridge.ready;
    const extra = host.tool('extra', { turn: 'turn-code', query: 'x', unknown: true });
    const version = host.tool('version', undefined, { version: 2 });
    const badNonce = host.request('tool-ipc', 'tools/challenge', { nonce: 123 });
    const missing = host.request('hook-ipc', 'hooks/call', { hookId: 'context' });
    const unknown = host.tool('unknown');
    unknown.params.functionId = 'other';
    for (const call of [extra, version, badNonce, missing, unknown]) host.deliver(call);
    await flush();
    assert.equal(calls, 0);
    assert.equal(host.responses(extra)[0].error.code, 'SCHEMA_VALIDATION_FAILED');
    assert.equal(host.responses(version)[0].error.code, 'PROTOCOL_UNSUPPORTED');
    assert.equal(host.responses(badNonce)[0].error.code, 'SCHEMA_VALIDATION_FAILED');
    assert.equal(host.responses(missing)[0].error.code, 'SCHEMA_VALIDATION_FAILED');
    assert.equal(host.responses(unknown)[0].error.code, 'TOOL_NOT_FOUND');
});

for (const response of [
    { result: { ok: true, registered: [] } },
    { result: { ok: false, registered: ['context'], errors: [{ id: 'context', reason: 'invalid' }] } },
    { type: 'error', error: { code: 'SCHEMA_VALIDATION_FAILED', message: 'Registration rejected.' } },
    { type: 'error', error: null },
]) test(`registration rejects malformed/failed hook response ${JSON.stringify(response)}`, async t => {
    const host = harness(t, { autoRegister: false });
    await flush();
    for (const registration of host.registrations()) host.deliver(host.registrationReply(registration, registration.protocol === 'hook-ipc' ? response : {}));
    assert.equal(await host.bridge.ready, false);
    assert.equal(host.statuses.at(-1).state, 'error');
});

test('registration timeout is actionable and a PM loaded later is automatically registered', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const host = harness(t, { autoRegister: false });
    await flush();
    t.mock.timers.tick(10000);
    await flush();
    assert.equal(await host.bridge.ready, false);
    assert.match(host.statuses.at(-1).message, /timed out.*whitelist/);
    t.mock.timers.tick(5000);
    await flush();
    const retry = host.registrations().slice(-2);
    for (const registration of retry) host.deliver(host.registrationReply(registration));
    await flush();
    assert.equal(host.statuses.at(-1).state, 'connected');
});

test('explicit reconnect coalesces attempts, recognizes new PM instances, and ignores stale-instance calls', async t => {
    let executions = 0;
    const host = harness(t, { onTool: async () => { executions++; return '{}'; } });
    await host.bridge.ready;
    const oldCall = host.tool('before-restart');
    host.deliver(oldCall);
    await flush();
    host.instances['tool-ipc'] = 'pm-tools-2';
    host.instances['hook-ipc'] = 'pm-hooks-2';
    const first = host.bridge.reconnect();
    const second = host.bridge.reconnect();
    assert.equal(first, second);
    assert.equal(await first, true);
    const stale = { ...host.tool('stale'), sender: oldCall.sender };
    host.deliver(stale);
    const fresh = host.tool('before-restart');
    host.deliver(fresh);
    await flush();
    assert.equal(executions, 2);
    assert.equal(host.responses(stale).length, 0);
    assert.equal(host.responses(fresh)[0].result.callId, 'before-restart');
    assert.equal(host.registrations().length, 4);
});

test('authenticated calls from a restarted PM trigger re-registration and cancel old active work', async t => {
    const held = deferred();
    let signal;
    const host = harness(t, { onTool: (_, context) => { signal = context.signal; return held.promise; } });
    await host.bridge.ready;
    const old = host.tool();
    host.deliver(old);
    await flush();
    host.instances['tool-ipc'] = 'pm-tools-2';
    const challenge = host.request('tool-ipc', 'tools/challenge', { nonce: 'new-manager' });
    host.deliver(challenge);
    await flush();
    assert.equal(signal.aborted, true);
    assert.equal(host.responses(old)[0].error.code, 'CANCELLED');
    assert.deepEqual(host.responses(challenge)[0].result, { nonce: 'new-manager' });
    assert.equal(host.registrations().length, 4);
    held.resolve('{}');
});

test('periodic registration discovers a silent PM restart without executing a provider bundle', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const host = harness(t);
    await host.bridge.ready;
    host.instances['hook-ipc'] = 'pm-hooks-after-reload';
    host.instances['tool-ipc'] = 'pm-tools-after-reload';
    t.mock.timers.tick(30000);
    await flush();
    assert.equal(host.registrations().length, 4);
    assert.equal(host.statuses.at(-1).state, 'connected');
    const challenge = host.request('tool-ipc', 'tools/challenge', { nonce: 'alive' });
    host.deliver(challenge);
    await flush();
    assert.deepEqual(host.responses(challenge)[0].result, { nonce: 'alive' });
});

test('unload aborts work and unregisters once on event channels; disposed bridges ignore incoming IPC and reconnect', async t => {
    const held = deferred();
    let signal;
    const host = harness(t, { onTool: (_, context) => { signal = context.signal; return held.promise; } });
    await host.bridge.ready;
    const call = host.tool();
    host.deliver(call);
    await flush();
    await host.unload();
    await host.bridge.dispose();
    assert.equal(signal.aborted, true);
    assert.equal(host.responses(call)[0].error.code, 'CANCELLED');
    const unregister = host.sent.filter(item => item.message.method.endsWith('/unregister'));
    assert.deepEqual(unregister.map(item => [item.channel, item.message.params]), [
        ['hook-ipc.v1/event', { hookId: 'context' }],
        ['tool-ipc.v1/event', { toolId: 'bardwiki' }],
    ]);
    assert.equal(host.statuses.at(-1).state, 'disposed');
    assert.equal(await host.bridge.reconnect(), false);
    const later = host.tool('after-disposal');
    host.deliver(later);
    held.resolve('{}');
    await flush();
    assert.equal(host.responses(later).length, 0);
    assert.equal(host.responses(call).length, 1);
});

test('disposal settles a pending registration rather than waiting for its deadline', async t => {
    const host = harness(t, { autoRegister: false });
    await flush();
    await host.bridge.dispose();
    assert.equal(await host.bridge.ready, false);
    assert.equal(host.statuses.at(-1).state, 'disposed');
});
