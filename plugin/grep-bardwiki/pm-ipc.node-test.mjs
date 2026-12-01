import assert from 'node:assert/strict';
import test from 'node:test';
import { createProviderBridge, TOOL_DEFINITION } from './pm-ipc.js';
import { BardWikiError } from './core.js';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { parse } from 'acorn';

const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};

function harness(t, { autoRegister = true, onTool = async () => '{"ok":true}', onStatus } = {}) {
    const listeners = new Map();
    const sent = [];
    const statuses = [];
    const instances = { 'tool-ipc': 'pm-tools-1' };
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
            result: { ok: true },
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
        onTool,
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
            meta: { requestId: callId, traceId: 'tool-trace', providerManagerVersion: '1.21.0', startedAt: Date.now(), locale: 'ko-KR', timezone: 'Asia/Seoul' },
        }, overrides);
    }
    const responses = request => sent.filter(item => item.message.id === request.id && item.channel.endsWith('/response')).map(item => item.message);
    const registrations = () => sent.filter(item => item.message.type === 'request' && item.message.method.endsWith('/register')).map(item => item.message);
    return { api, bridge, deliver, request, tool, responses, registrations, registrationReply, sent, statuses, instances, listeners, unload: () => unload() };
}

test('registers only PM Tools IPC v1, without depending on PM hooks or claiming model toggles are enabled', async t => {
    const host = harness(t);
    assert.equal(await host.bridge.ready, true);
    assert.equal(TOOL_DEFINITION.id, 'bardwiki');
    assert.equal(TOOL_DEFINITION.functions[0].name, 'grep_bardwiki');
    assert.deepEqual(TOOL_DEFINITION.functions[0].inputSchema.required, ['turn', 'query']);
    assert.equal(TOOL_DEFINITION.functions[0].inputSchema.additionalProperties, false);
    assert.deepEqual(TOOL_DEFINITION.functions[0].inputSchema.properties.offset, {
        type: 'integer', minimum: 0,
        description: 'Optional metadata-list offset, allowed only when query is "*". Start at 0 (default); copy nextOffset from the previous page.',
    });
    assert.deepEqual(host.registrations().map(request => request.params), [TOOL_DEFINITION]);
    assert.deepEqual([...host.listeners.keys()], ['tool-ipc.v1/request', 'tool-ipc.v1/response', 'tool-ipc.v1/event']);
    assert.equal(host.sent.some(item => item.message.protocol !== 'tool-ipc'), false);
    assert.equal(host.statuses.at(-1).state, 'connected');
    assert.match(host.statuses.at(-1).message, /Enable the tool.*no PM hook is required/);
});

test('echoes real challenge nonce and wraps the tool call ID rather than envelope ID', async t => {
    const contexts = [];
    const host = harness(t, {
        onTool: async (args, context) => { contexts.push(context); return JSON.stringify({ query: args.query }); },
    });
    await host.bridge.ready;
    const challenge = host.request('tool-ipc', 'tools/challenge', { nonce: 'pm-random-nonce' });
    const tool = host.tool();
    host.deliver(challenge);
    host.deliver(tool);
    await flush();
    assert.deepEqual(host.responses(challenge)[0].result, { nonce: 'pm-random-nonce' });
    assert.deepEqual(host.responses(tool)[0].result, { callId: 'tool-call-1', data: '{"query":"Orchard"}' });
    assert.equal(host.responses(tool)[0].meta.traceId, tool.meta.traceId);
    assert.equal(contexts[0].callId, 'tool-call-1');
    assert.equal(contexts[0].signal.aborted, false);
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
        host.deliver({ ...reply, protocol: 'unrelated-ipc' });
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

test('validates optional metadata-list offsets without rejecting ordinary searches or #id fetches', async t => {
    const args = [];
    const host = harness(t, { onTool: async value => { args.push(value); return '{"documents":[]}'; } });
    await host.bridge.ready;
    const accepted = [{ turn: 'turn-code', query: '*' }, { turn: 'turn-code', query: '*', offset: 0 },
        { turn: 'turn-code', query: '*', offset: 3 }, { turn: 'turn-code', query: '#3 #7' }];
    const rejected = [undefined, null, '3', -1, 1.5, NaN, Infinity].map(offset => ({ turn: 'turn-code', query: '*', offset }));
    rejected.push({ turn: 'turn-code', query: 'Orchard', offset: 0 }, { query: '*' }, { turn: 'turn-code' });
    const goodCalls = accepted.map((value, i) => host.tool(`good-offset-${i}`, value));
    const badCalls = rejected.map((value, i) => host.tool(`bad-offset-${i}`, value));
    for (const call of [...goodCalls, ...badCalls]) host.deliver(call);
    await flush();
    assert.deepEqual(args, accepted);
    for (const call of goodCalls) assert.equal(host.responses(call)[0].type, 'response');
    for (const call of badCalls) assert.equal(host.responses(call)[0].error.code, 'SCHEMA_VALIDATION_FAILED');
});

test('cancellation settles tool calls even if handlers ignore abort, and prevents late delivery from executing', async t => {
    const held = deferred();
    const signals = [];
    let executions = 0;
    const host = harness(t, {
        onTool: (_, context) => { signals.push(context.signal); executions++; return held.promise; },
    });
    await host.bridge.ready;
    for (const call of [host.tool()]) {
        host.deliver(call);
        await flush();
        host.deliver(host.request('tool-ipc', 'tools/cancel', { callId: call.params.callId }));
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
    assert.equal(executions, 1);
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
        onTool: async args => { if (args.query === 'throw') throw new Error('private wiki body'); return { not: 'a string' }; },
    });
    await host.bridge.ready;
    const badTool = host.tool();
    const rejected = host.tool('throws', { turn: 'turn-code', query: 'throw' });
    for (const call of [badTool, rejected]) host.deliver(call);
    await flush();
    assert.equal(host.responses(badTool)[0].error.code, 'SCHEMA_VALIDATION_FAILED');
    assert.equal(host.responses(rejected)[0].error.code, 'INTERNAL_ERROR');
    assert.doesNotMatch(JSON.stringify(host.responses(rejected)), /private wiki body/);
});

test('expected retrieval rejections retain safe protocol errors and never become empty successful data', async t => {
    const host = harness(t, { onTool: async args => {
        if (args.query === 'empty') return '';
        throw new BardWikiError('REQUEST_UNAVAILABLE', 'Copy the turn from the current catalogue.');
    } });
    await host.bridge.ready;
    const unavailable = host.tool('unavailable');
    const empty = host.tool('empty', { turn: 'turn-code', query: 'empty' });
    host.deliver(unavailable);
    host.deliver(empty);
    await flush();
    assert.deepEqual(host.responses(unavailable)[0].error, {
        code: 'REQUEST_UNAVAILABLE', message: 'Copy the turn from the current catalogue.', retryable: false,
    });
    assert.equal(host.responses(unavailable)[0].type, 'error');
    assert.equal(host.responses(unavailable)[0].result, undefined);
    assert.equal(host.responses(empty)[0].error.code, 'SCHEMA_VALIDATION_FAILED');
});

test('invalid requests and unsupported protocol versions return PM error envelopes without execution', async t => {
    let calls = 0;
    const host = harness(t, { onTool: async () => { calls++; return '{}'; } });
    await host.bridge.ready;
    const extra = host.tool('extra', { turn: 'turn-code', query: 'x', unknown: true });
    const version = host.tool('version', undefined, { version: 2 });
    const badNonce = host.request('tool-ipc', 'tools/challenge', { nonce: 123 });
    const missing = host.request('tool-ipc', 'tools/call', {});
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
    { result: {} },
    { result: { ok: false } },
    { type: 'error', error: { code: 'SCHEMA_VALIDATION_FAILED', message: 'Registration rejected.' } },
    { type: 'error', error: null },
]) test(`registration rejects malformed/failed tool response ${JSON.stringify(response)}`, async t => {
    const host = harness(t, { autoRegister: false });
    await flush();
    for (const registration of host.registrations()) host.deliver(host.registrationReply(registration, response));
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
    const retry = host.registrations().slice(-1);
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
    assert.equal(host.registrations().length, 2);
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
    assert.equal(host.registrations().length, 2);
    held.resolve('{}');
});

test('periodic registration discovers a silent PM restart without executing a provider bundle', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const host = harness(t);
    await host.bridge.ready;
    host.instances['tool-ipc'] = 'pm-tools-after-reload';
    t.mock.timers.tick(30000);
    await flush();
    assert.equal(host.registrations().length, 2);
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

// Exercise the shipped PM implementation rather than a second implementation of its
// envelopes, schema validator, startup gate, external-tool execution, or error parser.
// Only RisuAI channel transport and PM's persisted configuration store are adapters.
async function actualProviderManager(api, store) {
    const source = await readFile(new URL('../provider-manager-v1.21.0.js', import.meta.url), 'utf8');
    const tree = parse(source, { ecmaVersion: 'latest' });
    const body = tree.body.at(-1).expression.argument.callee.body.body;
    const declarations = new Map();
    for (const node of body) {
        if (node.type === 'FunctionDeclaration') declarations.set(node.id.name, node);
        if (node.type === 'VariableDeclaration') {
            for (const declaration of node.declarations) {
                if (declaration.id.type === 'Identifier') declarations.set(declaration.id.name, declaration);
            }
        }
    }
    // Names are pinned to v1.21.0 deliberately: a different bundle must not silently
    // fall back to mocked protocol behavior or skip its real schema validation.
    const names = [
        'BS', 'Ba', 'Da', 'FS', 'Fa', 'GS', 'Ga', 'Ha', 'JS', 'Ja', 'KS', 'La', 'Na',
        'QS', 'Qa', 'US', 'Ua', 'VS', 'Va', 'WS', 'Wa', 'XS', 'Xa', 'YS', 'Ya', 'ZS',
        'Za', 'eA', 'ec', 'iA', 'ic', 'ja', 'nA', 'nc', 'oA', 'oc', 'qS', 'rA', 'sA', 'tA', 'za',
    ];
    const nodes = names.map(name => {
        assert.ok(declarations.has(name), `Missing actual PM v1.21.0 runtime declaration: ${name}`);
        return declarations.get(name);
    }).sort((left, right) => left.start - right.start);
    const runtime = nodes.map(node =>
        `${node.type === 'VariableDeclarator' ? 'var ' : ''}${source.slice(node.start, node.end)};`).join('\n');
    const createManager = new Function('cr', 'Vu', 'yo', 'Q', '$i', 'navigator', 'confirm', `${runtime}\nreturn sA;`);
    const quietLogger = () => ({ debug() {}, info() {}, warn() {}, error() {} });
    return createManager(api, store, quietLogger, '1.21.0', randomUUID, { language: 'en-US' }, () => true);
}

test('actual PM v1.21 registers, challenges, validates, and preserves nonempty tool results and explicit errors without hooks', async t => {
    const channels = new Map();
    const deliveries = [];
    const channelApi = pluginName => ({
        addPluginChannelListener(channel, callback) {
            channels.set(`${pluginName}:${channel}`, callback);
        },
        postPluginChannelMessage(target, channel, message) {
            deliveries.push({ from: pluginName, target, channel, message: structuredClone(message) });
            const callback = channels.get(`${target}:${channel}`);
            assert.ok(callback, `No listener for ${target}:${channel}`);
            callback(structuredClone(message), { sender: pluginName, channel });
        },
        onUnload() {},
    });
    const store = {
        externalToolPlugins: [],
        toolSettings: { tools: [] },
        findExternalTool(pluginName, toolId) {
            return this.externalToolPlugins.find(entry => entry.pluginName === pluginName)?.tools.find(tool => tool.id === toolId);
        },
        async setExternalTool(pluginName, tool) {
            let plugin = this.externalToolPlugins.find(entry => entry.pluginName === pluginName);
            if (!plugin) {
                plugin = { pluginName, tools: [] };
                this.externalToolPlugins.push(plugin);
            }
            const entry = { id: tool.id, status: 'online', tool };
            const index = plugin.tools.findIndex(value => value.id === tool.id);
            if (index < 0) plugin.tools.push(entry);
            else plugin.tools[index] = entry;
        },
        async setExternalToolInvalid(_pluginName, _toolId, reason) { assert.fail(reason); },
        async setExternalToolStatus(pluginName, toolId, status) {
            this.findExternalTool(pluginName, toolId).status = status;
        },
        async setExternalPluginToolsStatus(pluginName, status) {
            const plugin = this.externalToolPlugins.find(entry => entry.pluginName === pluginName);
            for (const tool of plugin?.tools ?? []) tool.status = status;
        },
    };
    const pm = await actualProviderManager(channelApi('provider-manager'), store);
    pm.init();
    const evidence = { documents: [{ id: 3, title: 'Orchard', content: 'Persisted wiki evidence absent from context.' }], skipped: [] };
    const listing = { documents: [{ id: 3, title: 'Orchard', aliases: ['Apple grove'] }], skipped: [], nextOffset: 1 };
    let executions = 0;
    const bridge = createProviderBridge(channelApi('grep-bardwiki'), {
        onTool: async args => {
            executions++;
            if (args.query === 'unavailable') throw new BardWikiError('REQUEST_UNAVAILABLE', 'Use the current catalogue turn.');
            if (args.query === 'internal') throw new Error('private filesystem path and wiki body');
            if (args.query === 'empty') return '';
            return JSON.stringify(args.query === '*' ? listing : evidence);
        },
    });
    t.after(async () => { await bridge.dispose(); pm.dispose(); });
    assert.equal(await bridge.ready, true);
    assert.equal(store.findExternalTool('grep-bardwiki', 'bardwiki').status, 'online');
    const challenge = await pm.challenge('grep-bardwiki');
    assert.equal(typeof challenge.nonce, 'string');
    const target = {
        pluginName: 'grep-bardwiki', toolId: TOOL_DEFINITION.id, functionId: 'grep',
        tool: TOOL_DEFINITION, function: TOOL_DEFINITION.functions[0],
    };
    let sequence = 0;
    const execute = args => pm.execute({
        id: `actual-pm-call-${++sequence}`, name: 'grep_bardwiki', arguments: JSON.stringify(args),
    }, target);
    const fetched = await execute({ turn: 'catalogue-turn', query: '#3' });
    assert.equal(fetched.isError, false);
    assert.deepEqual(JSON.parse(fetched.text), evidence);
    assert.match(fetched.text, /Persisted wiki evidence absent from context/);
    const listed = await execute({ turn: 'catalogue-turn', query: '*', offset: 0 });
    assert.equal(listed.isError, false);
    assert.deepEqual(JSON.parse(listed.text), listing);
    for (const [query, code, message] of [
        ['unavailable', 'REQUEST_UNAVAILABLE', 'Use the current catalogue turn.'],
        ['internal', 'INTERNAL_ERROR', 'The BardWiki handler failed.'],
        ['empty', 'SCHEMA_VALIDATION_FAILED', 'BardWiki returned an invalid response.'],
    ]) {
        const result = await execute({ turn: 'catalogue-turn', query });
        assert.equal(result.isError, true);
        assert.deepEqual(JSON.parse(result.text), { ok: false, error: { code, message, retryable: false } });
        assert.equal(result.summary.success, false);
        assert.doesNotMatch(result.text, /private filesystem path|wiki body/);
    }
    const beforeInvalid = executions;
    for (const args of [
        { turn: 'catalogue-turn', query: '*', offset: -1 },
        { turn: 'catalogue-turn', query: '*', offset: 0.5 },
        { turn: 'catalogue-turn', query: '*', offset: '0' },
        { turn: 'catalogue-turn', query: '#3', offset: 0 },
        { query: '#3' },
    ]) {
        const invalid = await execute(args);
        assert.equal(invalid.isError, true);
        assert.equal(JSON.parse(invalid.text).error.code, 'SCHEMA_VALIDATION_FAILED');
    }
    assert.equal(executions, beforeInvalid);
    assert.equal(store.findExternalTool('grep-bardwiki', 'bardwiki').status, 'online');
    assert.equal(deliveries.every(delivery => delivery.channel.startsWith('tool-ipc.v1/')), true);
    const response = deliveries.find(delivery => delivery.message.result?.data?.includes('Persisted wiki evidence'));
    assert.ok(response);
    assert.equal(response.message.result.callId, 'actual-pm-call-1');
});
