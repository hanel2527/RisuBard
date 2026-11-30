import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { SandboxHost } from '../src/ts/plugins/apiV3/factory';

const source = readFileSync('plugin/RisuTrans_v3_risubard.js', 'utf8');
const startPlugin = new Function('Risuai', 'document', `return ${source.slice(source.indexOf('(async () => {'))}`);
const cleanups = [];

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

// The plugin renders its real UI; only host RPC and model I/O are isolated.
function safeElement(element) {
    if (!element) return null;
    const listeners = new Map();
    return {
        element,
        async setStyle(name, value) { element.style.setProperty(name, value); },
        async setStyleAttribute(value) { element.setAttribute('style', value); },
        async setTextContent(value) { element.textContent = value; },
        async setInnerHTML(value) { element.innerHTML = value; },
        async setAttribute(name, value) { element.setAttribute(name, value); },
        async appendChild(child) { element.appendChild(child.element); },
        async remove() { element.remove(); },
        async addEventListener(type, callback) {
            const id = String(listeners.size + 1);
            listeners.set(id, callback);
            element.addEventListener(type, callback);
            return id;
        },
        async removeEventListener(type, id) {
            element.removeEventListener(type, listeners.get(id));
            listeners.delete(id);
        },
    };
}

async function fixture(settings = {}, responses = []) {
    const doc = document.implementation.createHTMLDocument('RisuTrans');
    const host = document.implementation.createHTMLDocument('Composer');
    const values = new Map(Object.entries({
        rt_input_translate_mode: '2',
        rt_input_tl_review: 'true',
        rt_input_tl_bardwiki: 'false',
        rt_show_input_translate_button: 'false',
        rt_google_ai_key: 'test-key',
        ...settings,
    }));
    const localValues = new Map();
    const storage = map => ({
        async getItem(key) { return map.get(key) ?? null; },
        async setItem(key, value) { map.set(key, value); },
        async removeItem(key) { map.delete(key); },
    });
    const handlers = new Set();
    const unload = [];
    const requests = [];
    let visible = false;
    const api = {
        pluginStorage: storage(values),
        safeLocalStorage: storage(localValues),
        async getArgument() { return ''; },
        async getRootDocument() {
            return {
                async createElement(tag) { return safeElement(host.createElement(tag)); },
                async querySelector(selector) { return safeElement(host.querySelector(selector)); },
            };
        },
        async registerButton() { return { id: 'button' }; },
        async unregisterUIPart() {},
        async showContainer() { visible = true; },
        async hideContainer() { visible = false; },
        async onUnload(callback) { unload.push(callback); },
        async addRisuScriptHandler(mode, callback) { if (mode === 'input') handlers.add(callback); },
        async removeRisuScriptHandler(mode, callback) { if (mode === 'input') handlers.delete(callback); },
        async risuFetch(url, options) {
            const index = requests.push({ url, ...options }) - 1;
            const result = await (responses[index] ?? 'Translated text');
            if (result instanceof Error) throw result;
            return { ok: true, data: { candidates: [{ content: { parts: [{ text: result }] } }] } };
        },
    };
    await startPlugin(api, doc);
    await vi.waitFor(() => expect(handlers.size).toBe(1));
    const dispose = async () => {
        for (const callback of unload.splice(0)) await callback();
    };
    cleanups.push(dispose);
    return {
        doc, host, requests, values, dispose,
        input: text => [...handlers][0](text),
        visible: () => visible,
        button: id => doc.getElementById(id),
        output: () => doc.getElementById('rt-output'),
        async review(text = 'Translated text') {
            await vi.waitFor(() => {
                expect(visible).toBe(true);
                expect(doc.getElementById('rt-output').value).toBe(text);
                expect(doc.getElementById('rt-btn-send').disabled).toBe(false);
            });
        },
    };
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const outcome = promise => promise.then(value => ({ value }), error => ({ error }));

const improvement = '## Pre-Editing Diagnosis\nClearer phrasing.\n\n## Revised Text\n````markdown\n다듬은 원문\n````\n\n## Translation\n````markdown\n# A translated heading\n\n**Keep emphasis**\n```js\nconst answer = 42;\n```\n````';

describe('RisuTrans input lifecycle', () => {
    it('cancels and retries through the unchanged host bridge and composer', async () => {
        const app = await fixture();
        vi.stubGlobal('ImageBitmap', class ImageBitmap {});
        const iframe = document.createElement('iframe');
        document.body.appendChild(iframe);
        let inputHook;
        const bridge = new SandboxHost({
            _getPropertiesForInitialization: () => ({ list: [] }),
            _getAliases: () => ({}),
            registerInput: callback => { inputHook = callback; },
        });
        cleanups.push(bridge.run(iframe, ''));
        const parent = {
            postMessage: data => window.dispatchEvent(new MessageEvent('message', {
                source: iframe.contentWindow, data: structuredClone(data),
            })),
        };
        const guest = Object.assign(new EventTarget(), { parent, postMessage() {} });
        vi.spyOn(iframe.contentWindow, 'postMessage').mockImplementation(data => {
            guest.dispatchEvent(new MessageEvent('message', { source: parent, data: structuredClone(data) }));
        });
        const guestCode = iframe.srcdoc.match(/await \(async function\(\) \{[\s\S]*?\n\}\)\(\);/)[0];
        const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
        await new AsyncFunction('window', 'console', guestCode)(guest, console);
        await guest.risuai.registerInput(app.input);

        const source = readFileSync('src/lib/ChatScreens/DefaultChatScreen.svelte', 'utf8');
        const script = source.slice(source.indexOf('>') + 1, source.indexOf('</script>'));
        const parsed = ts.createSourceFile('screen.ts', script, ts.ScriptTarget.Latest, true);
        const send = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'sendMain');
        const code = ts.transpileModule(send.getText(parsed), {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
        }).outputText;
        const chat = { id: 'chat', message: [] };
        const character = { chaId: 'char', type: 'character', chatPage: 0, chats: [chat] };
        const alerts = [], requests = [], removedDrafts = [];
        const dependencies = {
            $selectedCharID: 0, $doingChat: false, currentChatGenerating: false,
            inputAssistBusy: false, wikiRebootBlocksGeneration: false,
            DBState: { db: { characters: [character] } },
            captureGenerationTarget: () => ({ characterId: 'char', chatId: 'chat' }),
            resolveGenerationTarget: () => ({ character, chat }),
            ensureActiveChatReady: async () => chat,
            runTrigger: async () => undefined,
            processScript: (_, text) => inputHook(text),
            removeChatDraftIfMatches: (...args) => removedDrafts.push(args),
            startBgmDjTurn() {}, getLatestChatPage: () => 0, chatPageSize: 20,
            sleep: async () => {}, updateInputSizeAll() {},
            sendChatMain: async () => { requests.push('send'); },
            alertError: error => alerts.push(error), console,
        };
        const composer = new Function(...Object.keys(dependencies), `
            let preparingInput = false, sendingChat = false, messageInput = '원문', messageInputTranslate = '';
            let fileInput = ['attachment'], draftChaId = 'char', draftChatId = 'chat', chatPage = 0;
            ${code}
            return { sendMain, state: () => ({preparingInput, messageInput, fileInput}) };
        `)(...Object.values(dependencies));
        const cancelled = composer.sendMain(false);
        await app.review();
        app.button('rt-btn-cancel-input').click();
        await cancelled;
        expect(composer.state()).toEqual({ preparingInput: false, messageInput: '원문', fileInput: ['attachment'] });
        expect(chat.message).toEqual([]);
        expect(requests).toEqual([]);
        expect(removedDrafts).toEqual([]);
        // Existing API v3 sends only error.message; cancellation is a normal host notice.
        expect(alerts).toEqual([expect.objectContaining({ name: 'Error', message: '입력 전송이 취소되었습니다.' })]);

        const retry = composer.sendMain(false);
        await app.review();
        app.button('rt-btn-send').click();
        await retry;
        expect(chat.message).toEqual([expect.objectContaining({ role: 'user', data: 'Translated text' })]);
        expect(requests).toEqual(['send']);
        expect(composer.state().preparingInput).toBe(false);
    });

    it.each(['rt-btn-cancel-input', 'rt-btn-close'])('settles %s cancellation and accepts the next input', async id => {
        const app = await fixture();
        const first = outcome(app.input('첫 번째 입력'));
        await app.review();
        app.button(id).click();
        expect((await first).error).toMatchObject({ name: 'AbortError' });
        expect(app.visible()).toBe(false);
        const next = app.input('다음 입력');
        await app.review();
        app.output().value = 'Edited translation';
        app.button('rt-btn-send').click();
        expect(await next).toBe('Edited translation');
    });

    it('cancels before the model replies and ignores that reply after another review starts', async () => {
        const late = deferred();
        const app = await fixture({}, [late.promise, 'New translation']);
        const cancelled = outcome(app.input('느린 요청'));
        await vi.waitFor(() => expect(app.requests).toHaveLength(1));
        app.host.querySelector('button').click();
        expect((await cancelled).error).toMatchObject({ name: 'AbortError' });
        const next = app.input('새 요청');
        await app.review('New translation');
        late.resolve('Stale translation');
        await vi.waitFor(() => expect(app.host.querySelector('button')).toBeNull());
        expect(app.output().value).toBe('New translation');
        app.button('rt-btn-send').click();
        expect(await next).toBe('New translation');
    });

    it('blocks overlapping reruns and sending a loading placeholder', async () => {
        const rerun = deferred();
        const app = await fixture({}, ['First translation', rerun.promise]);
        const sent = outcome(app.input('원문'));
        await app.review('First translation');
        app.button('rt-btn-input-improve-action').click();
        expect(app.button('rt-btn-send').disabled).toBe(true);
        expect(app.button('rt-btn-input-translate-action').disabled).toBe(true);
        app.button('rt-btn-input-translate-action').click();
        app.button('rt-btn-send').click();
        await vi.waitFor(() => expect(app.requests).toHaveLength(2));
        rerun.resolve(improvement);
        await app.review(improvement);
        expect(app.requests).toHaveLength(2);
        app.button('rt-btn-send').click();
        expect((await sent).value).toBe('# A translated heading\n\n**Keep emphasis**\n```js\nconst answer = 42;\n```');
    });

    it('keeps review open for an empty or malformed edited result', async () => {
        const app = await fixture({ rt_input_tl_method: 'improve' }, [improvement]);
        const sent = app.input('원문');
        await app.review(improvement);
        for (const invalid of ['', '## Revised Text\nMissing translation']) {
            app.output().value = invalid;
            app.button('rt-btn-send').click();
            expect(app.visible()).toBe(true);
            expect(app.button('rt-btn-send').style.display).not.toBe('none');
        }
        app.output().value = improvement;
        app.button('rt-btn-send').click();
        expect(await sent).toContain('# A translated heading');
    });

    it('unloading rejects a pending review instead of abandoning its hook', async () => {
        const app = await fixture();
        const sent = outcome(app.input('원문'));
        await app.review();
        await app.dispose();
        expect((await sent).error).toMatchObject({ name: 'AbortError' });
    });

    it.each([new Error('Model unavailable'), '## Revised Text\nNo translation'])('does not send the original on immediate-mode failure: %s', async response => {
        const app = await fixture({ rt_input_tl_review: 'false', rt_input_tl_method: 'improve' }, [response, improvement]);
        const first = await outcome(app.input('보내면 안 되는 원문'));
        expect(first.error).toBeInstanceOf(Error);
        expect(first.value).toBeUndefined();
        expect(await app.input('다음 입력')).toContain('# A translated heading');
    });

    it('cancels an immediate translation without waiting for network completion', async () => {
        const pending = deferred();
        const app = await fixture({ rt_input_tl_review: 'false' }, [pending.promise]);
        const sent = outcome(app.input('원문'));
        await vi.waitFor(() => expect(app.requests).toHaveLength(1));
        app.host.querySelector('button').click();
        expect((await sent).error).toMatchObject({ name: 'AbortError' });
        pending.resolve('Too late');
    });

    it('replaces prompt slots only once in the actual provider request', async () => {
        const prompt = '<original>{{slot::content}}</original> {{slot::lang}}';
        const app = await fixture({ rt_input_tl_method: 'improve', rt_input_improve_prompt: prompt }, [improvement]);
        const text = '원문 $& $` $\' {{slot::content}} {{slot::lang}}';
        const sent = outcome(app.input(text));
        await app.review(improvement);
        expect(app.requests[0].body.systemInstruction.parts[0].text).toBe(`<original>${text}</original> English`);
        expect(app.requests[0].body.contents[0].parts[0].text).toBe(text);
        app.button('rt-btn-cancel-input').click();
        expect((await sent).error.name).toBe('AbortError');
    });
});
