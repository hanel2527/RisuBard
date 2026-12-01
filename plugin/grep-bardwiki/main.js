import {
    DEFAULT_SETTINGS, validateSettings, createSession, executeQuery, sessionSummary, markerFor, requestMarkers,
} from './core.js';
import { createProviderBridge, TOOL_DEFINITION } from './pm-ipc.js';
import { registerSettings } from './settings.js';

const STORAGE_KEY = 'grep-bardwiki:settings:v1';
const SESSION_TTL = 15 * 60_000;
const SESSION_LIMIT = 16;

export async function startGrepBardWiki(api, dependencies = {}) {
    const now = dependencies.now ?? Date.now;
    const makeId = dependencies.makeId ?? (() => Array.from(crypto.getRandomValues(new Uint8Array(12)),
        byte => byte.toString(16).padStart(2, '0')).join(''));
    const loadTokenizer = dependencies.loadTokenizer ?? (() => import('./tokenizer.js').then(module => module.createTokenizer()));
    const storage = await api.getLocalPluginStorage();
    let settings = validateSettings(await storage.getItem(STORAGE_KEY) ?? DEFAULT_SETTINGS);
    let connection = { state: 'connecting', message: 'Provider Manager에 등록하는 중입니다.' };
    let disposed = false;
    let tokenizerPromise;
    let tokenizer;
    const active = new Map();
    const byKey = new Map();
    const capturing = new Map();
    const history = [];
    const events = [];
    const listeners = new Set();
    const getSnapshot = () => ({
        settings: { ...settings }, connection: { ...connection },
        sessions: [...active.values()].map(sessionSummary).reverse().concat(history).slice(0, 32),
        events: events.slice().reverse(),
    });
    const publish = () => {
        const snapshot = getSnapshot();
        for (const listener of listeners) listener(snapshot);
    };
    const record = (event, metadata = {}, level = 'info') => {
        const entry = { time: now(), level, event, ...metadata };
        events.push(entry);
        if (events.length > 200) events.shift();
        if (settings.debug) console.info('[grep-bardwiki]', entry);
        publish();
    };
    const retire = (session, status) => {
        session.status = status;
        active.delete(session.turn);
        if (byKey.get(session.key) === session) byKey.delete(session.key);
        history.unshift(sessionSummary(session));
        if (history.length > 16) history.pop();
    };
    const prune = () => {
        for (const session of active.values()) if (now() - session.createdAt > SESSION_TTL) retire(session, 'expired');
    };
    const getTokenizer = async () => {
        if (!tokenizerPromise) tokenizerPromise = loadTokenizer().then(value => {
            tokenizer = value;
            if (disposed) { value.dispose(); throw new Error('플러그인이 종료되었습니다.'); }
            return value;
        }).catch(error => { tokenizerPromise = undefined; throw error; });
        return tokenizerPromise;
    };
    const indices = async () => ({
        characterIndex: await api.getCurrentCharacterIndex(), chatIndex: await api.getCurrentChatIndex(),
    });
    const sameIndices = (a, b) => a.characterIndex === b.characterIndex && a.chatIndex === b.chatIndex;
    const capture = async (messages, type) => {
        if (disposed || !settings.enabled || type !== 'model' || !Array.isArray(messages)) return messages;
        prune();
        const existing = requestMarkers(messages);
        if (existing.length) return messages;
        const memos = messages.map(message => message.memo).filter(memo => typeof memo === 'string' && memo
            && !['supaMemory', 'hypaMemory'].includes(memo) && !memo.startsWith('NewChat'));
        // Auxiliary requests have no stored-message provenance. Never attach the selected chat to them.
        if (!memos.length) return messages;
        const capturedSettings = { ...settings };
        try {
            const position = await indices();
            const chat = await api.getChatFromIndex(position.characterIndex, position.chatIndex);
            if (!chat?.id || !Array.isArray(chat.message) || !sameIndices(position, await indices())) {
                record('scope-unavailable', {}, 'warn');
                return messages;
            }
            const messageIds = new Set(chat.message.map(message => message.chatId).filter(Boolean));
            if (!memos.every(memo => messageIds.has(memo))) {
                record('scope-mismatch', {}, 'warn');
                return messages;
            }
            // Preserve limits across transport retries/fallbacks; output commit closes this identity.
            const key = JSON.stringify([position.characterIndex, chat.id, memos]);
            let session = byKey.get(key);
            if (!session) {
                let pending = capturing.get(key);
                if (!pending) {
                    pending = (async () => {
                        const [documents, counter] = await Promise.all([
                            api.bardWiki.getDocuments({ statuses: ['active'] }), getTokenizer(),
                        ]);
                        const after = await indices();
                        const afterChat = sameIndices(position, after)
                            ? await api.getChatFromIndex(position.characterIndex, position.chatIndex) : null;
                        if (disposed || !sameIndices(position, await indices()) || afterChat?.id !== chat.id) {
                            record('scope-changed-during-capture', {}, 'warn');
                            return null;
                        }
                        if (active.size >= SESSION_LIMIT) {
                            record('too-many-active-requests', { count: active.size }, 'warn');
                            return null;
                        }
                        const value = createSession({
                            turn: makeId(), key, scope: { ...position, chatId: chat.id },
                            documents, messages, settings: capturedSettings, now: now(),
                            schemaTokens: counter.count(JSON.stringify(TOOL_DEFINITION)),
                        }, counter.count);
                        if (!value.catalog) {
                            history.unshift(sessionSummary(value));
                            if (history.length > 16) history.pop();
                            record('budget-too-small', { maxTokens: value.limits.maxTokens }, 'warn');
                            return null;
                        }
                        active.set(value.turn, value);
                        byKey.set(key, value);
                        record('request-captured', {
                            turn: value.turn, ...sessionSummary(value),
                            excluded: value.entries.filter(entry => entry.reason)
                                .slice(0, 64).map(entry => ({ number: entry.number, title: entry.title, reason: entry.reason })),
                        });
                        return value;
                    })().finally(() => capturing.delete(key));
                    capturing.set(key, pending);
                }
                session = await pending;
            }
            if (!session || disposed) return messages;
            return [{ role: 'system', content: markerFor(session.turn) }, ...messages];
        } catch (error) {
            // Native chat continues unchanged; no wiki or turn code is exposed on an unverified scope.
            record('capture-failed', { message: error instanceof Error ? error.message : String(error) }, 'error');
            return messages;
        }
    };
    const preHook = async (messages, { signal, source } = {}) => {
        if (disposed || signal?.aborted || source !== 'risuai') return messages;
        prune();
        const markers = requestMarkers(messages);
        if (markers.length !== 1) {
            record('hook-without-verified-request', { count: markers.length }, 'warn');
            return messages;
        }
        const session = active.get(markers[0]);
        if (!session) {
            record('hook-expired-request', {}, 'warn');
            return messages.map(message => ({ ...message, content: message.content.replace(markerFor(markers[0]), '') }))
                .filter(message => message.content || message.images?.length || message.toolCalls?.length);
        }
        session.status = 'active';
        const marker = markerFor(session.turn);
        let inserted = false;
        const result = messages.map(message => {
            if (!message.content.includes(marker)) return message;
            if (message.content.includes('[grep-bardwiki: read-only memory lookup]')) { inserted = true; return message; }
            const content = message.content.replaceAll(marker, inserted ? '' : session.catalog);
            inserted = true;
            return { ...message, content };
        });
        record('catalogue-injected', { turn: session.turn, ...sessionSummary(session) });
        return result;
    };
    const onTool = async (args, { callId, signal } = {}) => {
        prune();
        const session = active.get(args?.turn);
        if (disposed || !session || signal?.aborted) {
            record('tool-unknown-or-expired-turn', {}, 'warn');
            return '';
        }
        const before = session.calls;
        const text = executeQuery(session, args, tokenizer.count, { callId, signal });
        record(session.calls === before ? 'tool-denied-or-replayed' : 'tool-result', {
            turn: session.turn, query: typeof args?.query === 'string' ? args.query.slice(0, 256) : '',
            ...sessionSummary(session),
            result: text ? JSON.parse(text).documents.map(document => ({ number: document.id, title: document.title, partial: !!document.partial })) : [],
            skipped: text ? JSON.parse(text).skipped : [],
        }, text ? 'info' : 'warn');
        return text;
    };
    const bridge = (dependencies.createBridge ?? createProviderBridge)(api, {
        preHook, onTool, onStatus: status => { connection = status; publish(); },
    });
    const controller = {
        getSnapshot,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async saveSettings(next) {
            const validated = validateSettings(next);
            await storage.setItem(STORAGE_KEY, validated);
            settings = validated;
            record('settings-saved');
        },
        reconnect: () => bridge.reconnect(),
        clearLogs() { events.length = 0; history.length = 0; publish(); },
        exportDebug: () => JSON.stringify({ plugin: 'grep-bardwiki', version: '1.0.0', tokenizer: 'cl100k_base', ...getSnapshot() }, null, 2),
    };
    let ui;
    try { ui = await (dependencies.registerSettings ?? registerSettings)(api, controller); }
    catch (error) { await bridge.dispose(); throw error; }
    const onOutput = async ({ chat }) => {
        if (!chat?.id) return;
        for (const session of active.values()) if (session.scope.chatId === chat.id) retire(session, 'completed');
        publish();
    };
    let replacerRegistered = false;
    let listenerRegistered = false;
    const dispose = async () => {
        if (disposed) return;
        disposed = true;
        if (replacerRegistered) await api.removeRisuReplacer('beforeRequest', capture);
        if (listenerRegistered) await api.removeRisuChatListener('output', onOutput);
        await bridge.dispose();
        await ui.dispose();
        active.clear(); byKey.clear(); listeners.clear();
        tokenizer?.dispose();
    };
    try {
        const allowed = await api.requestPluginPermission('replacer');
        if (allowed) {
            await api.addRisuReplacer('beforeRequest', capture);
            replacerRegistered = true;
            await api.addRisuChatListener('output', onOutput);
            listenerRegistered = true;
        } else record('request-hook-permission-denied', {}, 'error');
        await api.onUnload(dispose);
    } catch (error) {
        await dispose();
        throw error;
    }
    return { controller, dispose, ready: bridge.ready };
}
