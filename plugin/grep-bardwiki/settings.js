import { DEFAULT_SETTINGS } from './core.js';

const SETTINGS_ID = 'grep-bardwiki:settings';
const COUNTS = ['calls', 'maxCalls', 'documents', 'maxDocuments', 'tokens', 'maxTokens',
    'catalogDocuments', 'totalDocuments', 'excludedDocuments', 'deduplicatedDocuments',
    'matchedDocuments', 'remainingTokens', 'remainingDocuments', 'remainingCalls', 'durationMs', 'count'];
const STATES = new Set(['connecting', 'connected', 'error', 'disposed']);
const number = value => Number.isFinite(value) && value >= 0 ? value : null;
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,80}$/.test(value) ? value : 'unknown';
const timestamp = value => {
    const date = new Date(typeof value === 'number' || typeof value === 'string' ? value : NaN);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};
const counts = source => Object.fromEntries(COUNTS.filter(key => number(source?.[key]) !== null)
    .map(key => [key, source[key]]));

const safeEvents = events => (Array.isArray(events) ? events : []).map(event => ({
    time: timestamp(event.time),
    level: ['debug', 'info', 'warn', 'error'].includes(event.level) ? event.level : 'info',
    event: identifier(event.event), ...counts(event),
}));
// Project only diagnostic fields. Never serialize arbitrary controller metadata,
// error messages, chat IDs, query strings, document content, or credentials.
function safeReport(source) {
    const settings = source?.settings ?? {};
    return {
        plugin: 'grep-bardwiki',
        settings: {
            enabled: Boolean(settings.enabled), debug: Boolean(settings.debug),
            ...Object.fromEntries(['maxTokens', 'maxDocuments', 'maxCalls']
                .filter(key => number(settings[key]) !== null).map(key => [key, settings[key]])),
        },
        connection: { state: STATES.has(source?.connection?.state) ? source.connection.state : 'unknown' },
        sessions: (Array.isArray(source?.sessions) ? source.sessions : []).map(session => ({
            createdAt: timestamp(session.createdAt), status: identifier(session.status), ...counts(session),
        })),
        events: safeEvents(source?.events),
    };
}

export async function registerSettings(api, controller) {
    const doc = document;
    const view = doc.defaultView;
    const listeners = new view.AbortController();
    let disposed = false;
    let visible = false;
    let dirty = false;
    let saving = false;
    let containerTask = Promise.resolve();
    let disposal;
    let snapshot = controller.getSnapshot();
    let unsubscribe;
    let registration;
    const downloads = new Map();
    const root = doc.createElement('main');
    root.className = 'gbw-settings';
    root.hidden = true;
    root.setAttribute('aria-labelledby', 'gbw-title');
    const style = doc.createElement('style');
    style.textContent = `
        .gbw-settings { color-scheme: light dark; --gbw-surface: #fff; --gbw-text: #18212b;
            --gbw-muted: #485668; --gbw-border: #738095; --gbw-accent: #174ea6;
            box-sizing: border-box; background: var(--background, var(--gbw-surface));
            color: var(--foreground, var(--gbw-text)); font: 16px/1.6 system-ui, sans-serif;
            min-height: 100vh; padding: 24px; max-width: 1000px; margin: 0 auto; overflow-wrap: anywhere; }
        .gbw-settings[hidden] { display: none; }
        .gbw-settings * { box-sizing: border-box; }
        .gbw-settings h1 { font-size: 1.6rem; margin-top: 0; }
        .gbw-settings h2 { font-size: 1.2rem; margin-top: 26px; }
        .gbw-settings .gbw-fields { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
        .gbw-settings label { display: block; font-weight: 600; }
        .gbw-settings input[type=number] { width: 100%; display: block; padding: 10px;
            margin-top: 6px; font: inherit; border: 1px solid var(--gbw-border); border-radius: 5px;
            background: var(--background, var(--gbw-surface)); color: inherit; }
        .gbw-settings input[type=checkbox] { width: 20px; height: 20px; margin-right: 10px;
            vertical-align: middle; accent-color: var(--gbw-accent); }
        .gbw-settings .gbw-toggle { margin: 16px 0; }
        .gbw-settings .gbw-help { color: var(--gbw-muted); font-size: .92rem; }
        .gbw-settings .gbw-actions { display: flex; flex-wrap: wrap; gap: 12px; margin: 16px 0; }
        .gbw-settings button { min-height: 44px; padding: 9px 16px; font: inherit;
            color: inherit; background: var(--background, var(--gbw-surface)); border: 1px solid var(--gbw-border);
            border-radius: 5px; cursor: pointer; }
        .gbw-settings button:disabled { opacity: .65; cursor: wait; }
        .gbw-settings :focus-visible { outline: 3px solid var(--gbw-accent); outline-offset: 3px; }
        .gbw-settings .gbw-status { min-height: 1.6em; white-space: pre-wrap; }
        .gbw-settings .gbw-status[data-error=true] { color: #b42318; }
        .gbw-settings .gbw-scroll { overflow-x: auto; }
        .gbw-settings table { width: 100%; border-collapse: collapse; font-size: .92rem; }
        .gbw-settings caption { text-align: left; margin-bottom: 8px; }
        .gbw-settings th, .gbw-settings td { text-align: left; padding: 8px; border-bottom: 1px solid var(--gbw-border); }
        .gbw-settings pre { white-space: pre-wrap; font-size: .85rem; max-height: 320px; overflow: auto; }
        .gbw-settings summary { cursor: pointer; min-height: 44px; }
        @media (prefers-color-scheme: dark) { .gbw-settings { --gbw-surface: #18202b; --gbw-text: #f0f3f8;
            --gbw-muted: #c0ccdc; --gbw-border: #8a9bb2; --gbw-accent: #9bc1ff; }
            .gbw-settings .gbw-status[data-error=true] { color: #ffb4ab; } }
        @media (max-width: 600px) { .gbw-settings { padding: 16px; }
            .gbw-settings .gbw-fields { grid-template-columns: 1fr; } }
    `;
    const element = (tag, text, parent = root) => {
        const node = doc.createElement(tag);
        if (text !== undefined) node.textContent = text;
        parent.append(node);
        return node;
    };
    const listen = (node, type, action) => node.addEventListener(type, action, { signal: listeners.signal });
    const button = (text, parent, action) => {
        const node = element('button', text, parent);
        node.type = 'button';
        listen(node, 'click', action);
        return node;
    };
    element('h1', 'grep-bardwiki 설정').id = 'gbw-title';
    element('p', '주 모델이 필요할 때 현재 대화의 바드위키를 읽기 전용으로 검색합니다. 별도의 판단 모델은 사용하지 않습니다.');
    const fields = element('section');
    fields.setAttribute('aria-label', '검색 설정');
    const controls = {};
    const field = (key, text, type, parent) => {
        const wrapper = element('div', undefined, parent);
        if (type === 'checkbox') wrapper.className = 'gbw-toggle';
        const label = element('label', type === 'checkbox' ? undefined : text, wrapper);
        const input = element('input', undefined, type === 'checkbox' ? label : wrapper);
        input.id = `gbw-${key}`;
        input.name = key;
        input.type = type;
        label.htmlFor = input.id;
        if (type === 'checkbox') label.append(doc.createTextNode(text));
        else { input.min = '1'; input.step = '1'; input.required = true; }
        input.setAttribute('aria-describedby', 'gbw-next-request');
        listen(input, 'input', () => { dirty = true; });
        listen(input, 'change', () => { dirty = true; });
        controls[key] = input;
    };
    field('enabled', '바드위키 검색 사용', 'checkbox', fields);
    const limits = element('div', undefined, fields);
    limits.className = 'gbw-fields';
    field('maxTokens', '요청당 최대 토큰 (기본 30000)', 'number', limits);
    field('maxDocuments', '요청당 최대 문서 (기본 16)', 'number', limits);
    field('maxCalls', '요청당 최대 호출 (기본 3)', 'number', limits);
    field('debug', '개발자 콘솔에도 진단 기록', 'checkbox', fields);
    const nextRequest = element('p', '저장한 설정은 다음 요청부터 적용됩니다. 진행 중인 요청의 사용 여부와 예산은 바뀌지 않습니다.', fields);
    nextRequest.id = 'gbw-next-request';
    nextRequest.className = 'gbw-help';
    element('p', '토큰은 cl100k_base로 목록과 도구 결과 페이로드를 계산합니다. 모델별 실제 청구 토큰과는 다를 수 있습니다. 기존 프롬프트와 원문 위키는 변경하지 않습니다.', fields).className = 'gbw-help';
    element('p', '호출 한도는 이 플러그인이 처리하는 조회 횟수입니다. 한도를 넘긴 요청에는 문서를 반환하지 않습니다. PM의 모델 재호출·도구 턴 제한은 별도이므로 해당 설정도 함께 제한하세요.', fields).className = 'gbw-help';
    const actions = element('div', undefined, fields);
    actions.className = 'gbw-actions';
    const status = element('p', '', fields);
    status.className = 'gbw-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const feedback = (text, error = false) => {
        if (disposed) return;
        status.textContent = text;
        status.dataset.error = String(error);
    };
    const errorText = error => error instanceof Error ? error.message : String(error);
    const syncFields = () => {
        const settings = { ...DEFAULT_SETTINGS, ...snapshot.settings };
        for (const [key, input] of Object.entries(controls)) {
            if (input.type === 'checkbox') input.checked = Boolean(settings[key]);
            else input.value = String(settings[key]);
        }
    };
    // The sandbox does not allow native form submission; use explicit buttons.
    const save = button('저장', actions, async () => {
        if (disposed || saving) return;
        const next = Object.fromEntries(Object.entries(controls).map(([key, input]) =>
            [key, input.type === 'checkbox' ? input.checked : input.valueAsNumber]));
        saving = true;
        save.disabled = true;
        for (const input of Object.values(controls)) input.disabled = true;
        feedback('저장 중입니다.');
        try {
            await controller.saveSettings(next);
            if (!disposed) {
                snapshot = controller.getSnapshot();
                dirty = false;
                render();
                feedback('저장했습니다. 다음 요청부터 적용됩니다. 진행 중인 요청의 예산은 그대로입니다.');
            }
        } catch (error) {
            feedback(`저장하지 못했습니다: ${errorText(error)}`, true);
        } finally {
            saving = false;
            if (!disposed) {
                save.disabled = false;
                for (const input of Object.values(controls)) input.disabled = false;
                if (!dirty) syncFields();
            }
        }
    });
    const container = operation => {
        containerTask = containerTask.catch(() => {}).then(operation);
        return containerTask;
    };
    const hide = async () => {
        await api.hideContainer();
        visible = false;
        root.hidden = true;
    };
    button('닫기', actions, async () => {
        try { await container(async () => { if (!disposed) await hide(); }); }
        catch (error) { feedback(`닫지 못했습니다: ${errorText(error)}`, true); }
    });
    element('h2', 'Provider Manager 연결');
    const connection = element('p');
    connection.id = 'gbw-connection';
    connection.setAttribute('role', 'status');
    element('p', '연결됨은 도구의 등록 상태입니다. Provider Manager의 전역·모델별 도구 사용 토글이 켜졌다는 뜻은 아닙니다.').className = 'gbw-help';
    const connectionActions = element('div');
    connectionActions.className = 'gbw-actions';
    const reconnect = button('다시 연결', connectionActions, async () => {
        reconnect.disabled = true;
        feedback('Provider Manager에 다시 등록하고 있습니다.');
        try {
            const connected = await controller.reconnect();
            if (!disposed) { snapshot = controller.getSnapshot(); render(); }
            feedback(connected === false ? '연결하지 못했습니다. 연결 상태와 설정 안내를 확인하세요.' : '재연결을 마쳤습니다. 모델별 토글도 확인하세요.', connected === false);
        } catch (error) { feedback(`다시 연결하지 못했습니다: ${errorText(error)}`, true); }
        finally { if (!disposed) reconnect.disabled = false; }
    });
    const help = element('details');
    element('summary', '연결·권한·모델 설정 안내', help);
    const setup = element('ol', undefined, help);
    for (const text of [
        'Provider Manager 1.21.0(API v3)을 사용하고 IPC 허용 목록에 grep-bardwiki를 추가하세요. 이 플러그인은 provider-manager와의 IPC 및 네이티브 beforeRequest 치환 권한이 필요합니다.',
        '문서 목록과 turn 코드는 beforeRequest에서 자동 주입합니다. 별도의 PM Pre Hook 설정은 필요하지 않습니다.',
        'Provider Manager → Tools에서 BardWiki를 켜고, 사용할 모델의 도구 모드도 global 또는 custom으로 설정하여 BardWiki를 포함하세요.',
        '설정 후 다시 연결을 누르고 새 요청을 보내세요. 허용 목록 변경으로 재가져오기가 필요하면 먼저 플러그인을 다시 불러오세요.',
    ]) element('li', text, setup);
    element('p', '필수 입력은 turn과 query입니다. turn은 요청 카탈로그의 코드를 그대로 복사하고 query에는 제목·별칭·검색어·#목록번호를 넣습니다. query="*"는 본문 없이 문서 목록을 반환하며 nextOffset이 있으면 offset으로 전달해 다음 목록을 조회합니다. turn은 대화 전환이나 동시 요청에서 다른 대화의 위키가 섞이지 않도록 요청을 식별합니다.', help);
    element('h2', '요청 예산·중복 제외');
    element('p', '각 요청은 시작 시 설정과 위키를 고정합니다. 기존 프롬프트에 있는 문서와 같은 요청에서 이미 반환한 본문은 중복 제외합니다. 카탈로그가 잘려도 전체 대상 문서를 검색하거나 "*"로 목록을 탐색할 수 있습니다. 목록 조회도 호출·토큰 예산을 사용합니다.').className = 'gbw-help';
    const requestStatus = element('p');
    requestStatus.id = 'gbw-request-status';
    const scroll = element('div');
    scroll.className = 'gbw-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', '요청별 예산 표, 가로로 스크롤할 수 있습니다');
    const table = element('table', undefined, scroll);
    element('caption', '최근 요청 (최신 순) · 사용량 / 요청 시작 시 한도', table);
    const head = element('tr', undefined, element('thead', undefined, table));
    for (const text of ['시작 시각', '상태', '호출', '문서', '토큰', '목록 / 전체 문서', '제외 문서']) {
        element('th', text, head).scope = 'col';
    }
    const body = element('tbody', undefined, table);
    element('h2', '안전한 디버그 이벤트');
    const debugStatus = element('p');
    element('p', '이벤트와 보고서는 예산·상태·수치 중심입니다. API 키, 프롬프트, 검색어, 전체 위키, 대화 ID는 보고서에 넣지 않습니다. 보고서를 공유하기 전 내용을 확인하세요.').className = 'gbw-help';
    const debugActions = element('div');
    debugActions.className = 'gbw-actions';
    button('기록 지우기', debugActions, async () => {
        try {
            await controller.clearLogs();
            if (!disposed) { snapshot = controller.getSnapshot(); render(); }
            feedback('진단 기록을 지웠습니다.');
        } catch (error) { feedback(`기록을 지우지 못했습니다: ${errorText(error)}`, true); }
    });
    button('보고서 내보내기', debugActions, async () => {
        try {
            const report = safeReport(JSON.parse(await controller.exportDebug()));
            if (disposed) return;
            const url = view.URL.createObjectURL(new view.Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
            const link = element('a');
            link.href = url;
            link.download = 'grep-bardwiki-debug.json';
            link.hidden = true;
            try { link.click(); }
            finally {
                link.remove();
                const timer = view.setTimeout(() => {
                    view.URL.revokeObjectURL(url);
                    downloads.delete(url);
                }, 1000);
                downloads.set(url, timer);
            }
            feedback('안전한 진단 보고서를 다운로드했습니다.');
        } catch (error) { feedback(`보고서를 내보내지 못했습니다: ${errorText(error)}`, true); }
    });
    const logs = element('pre');
    logs.id = 'gbw-events';
    logs.tabIndex = 0;
    logs.setAttribute('aria-label', '안전한 진단 이벤트 목록');
    const localDetails = element('details');
    element('summary', '로컬 상세: 검색어·선택 문서·제외 이유 (보고서에서는 제외)', localDetails);
    const detailLog = element('pre', '', localDetails);
    detailLog.id = 'gbw-local-details';
    const display = value => number(value) ?? '—';
    const render = () => {
        if (disposed) return;
        if (!dirty && !saving) syncFields();
        const stateNames = { connecting: '연결 중', connected: '등록됨', error: '연결 오류', disposed: '연결 종료' };
        const state = snapshot.connection?.state;
        connection.textContent = `${stateNames[state] ?? '연결 상태 없음'}${snapshot.connection?.message ? ` · ${snapshot.connection.message}` : ''}`;
        const sessions = snapshot.sessions ?? [];
        requestStatus.textContent = sessions.length ? `최근 요청 ${sessions.length}개 · 제외 문서는 중복 또는 검색 대상 제외를 포함합니다.` : '아직 요청이 없습니다. 새 요청을 보내면 사용량과 중복 제외 상태가 표시됩니다.';
        body.replaceChildren();
        for (const session of sessions) {
            const row = element('tr', undefined, body);
            for (const text of [timestamp(session.createdAt) ?? '—', identifier(session.status),
                `${display(session.calls)} / ${display(session.maxCalls)}`,
                `${display(session.documents)} / ${display(session.maxDocuments)}`,
                `${display(session.tokens)} / ${display(session.maxTokens)}`,
                `${display(session.catalogDocuments)} / ${display(session.totalDocuments)}`, display(session.excludedDocuments)]) {
                element('td', String(text), row);
            }
        }
        debugStatus.textContent = snapshot.settings?.debug ? '개발자 콘솔 기록 켜짐' : '개발자 콘솔 기록 꺼짐 · 아래 진단은 계속 표시됩니다.';
        const events = safeEvents(snapshot.events);
        logs.textContent = events.length ? events.map(event => JSON.stringify(event)).join('\n') : '기록된 이벤트가 없습니다.';
        detailLog.textContent = (snapshot.events ?? []).map(event => JSON.stringify({
            time: timestamp(event.time), event: identifier(event.event),
            ...(typeof event.turn === 'string' ? { turn: event.turn } : {}),
            ...(typeof event.query === 'string' ? { query: event.query } : {}),
            ...Object.fromEntries(['excluded', 'result', 'skipped'].filter(key => Array.isArray(event[key]))
                .map(key => [key, event[key].map(item => ({
                    ...(Number.isSafeInteger(item.number ?? item.id) ? { number: item.number ?? item.id } : {}),
                    ...(typeof item.title === 'string' ? { title: item.title } : {}),
                    ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
                    ...(typeof item.partial === 'boolean' ? { partial: item.partial } : {}),
                }))])),
        })).join('\n');
    };
    const open = async () => {
        if (disposed) return;
        try {
            await container(async () => {
                if (disposed) return;
                if (!visible && !saving) { dirty = false; snapshot = controller.getSnapshot(); render(); feedback(''); }
                root.hidden = false;
                await api.showContainer('fullscreen');
                visible = true;
                if (!disposed) controls.enabled.focus();
            });
        } catch (error) {
            if (!visible) root.hidden = true;
            feedback(`설정을 열지 못했습니다: ${errorText(error)}`, true);
        }
    };
    doc.head.append(style);
    doc.body.append(root);
    const remove = () => {
        for (const [url, timer] of downloads) {
            view.clearTimeout(timer);
            view.URL.revokeObjectURL(url);
        }
        downloads.clear();
        root.remove();
        style.remove();
    };
    try {
        render();
        unsubscribe = controller.subscribe(next => { snapshot = next; render(); });
        registration = await api.registerSetting('grep-bardwiki', open, '', 'none', SETTINGS_ID);
    } catch (error) {
        disposed = true;
        listeners.abort();
        unsubscribe?.();
        try { await container(async () => { if (visible) await hide(); }); }
        finally { remove(); }
        throw error;
    }
    const dispose = () => {
        if (disposal) return disposal;
        disposed = true;
        listeners.abort();
        unsubscribe();
        disposal = (async () => {
            try { await api.unregisterUIPart(registration.id); }
            finally {
                try { await container(async () => { if (visible) await hide(); }); }
                finally { remove(); }
            }
        })();
        return disposal;
    };
    return { open, dispose };
}
