/** NSC-001B3.3: synthetic split-cookie and live-tab authorization checks. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const app = path.resolve(__dirname, "..", "app");
function load(env, file) {
    vm.runInContext(fs.readFileSync(path.join(app, file), "utf8"), env, { filename: file });
}

function harness({ incognito = true, split = true, stores, url = "https://school.mos.ru/teacher/journal" } = {}) {
    const calls = [];
    const modeStore = incognito ? "1" : "0";
    const state = {
        tab: { id: 11, windowId: 7, incognito, active: true, url },
        stores: stores ?? [{ id: "0", tabIds: incognito ? [21] : [11] }],
        secondTab: null,
        values: { aupd_token: "synthetic-token", profile_id: "901", aid: "82", subsystem_id: "9", aupd_current_role: "9:9" },
        cookieOverride: null,
        afterFetch: null,
        afterRead: null
    };
    const event = { addListener() {} };
    let messageListener;
    let cookieListener;
    const local = {};
    const privateData = {};
    const area = { get: async () => ({}), set: async () => {}, remove: async () => {} };
    const workingArea = backing => ({
        async get(key) { return Object.hasOwn(backing, key) ? { [key]: structuredClone(backing[key]) } : {}; },
        async set(patch) { Object.assign(backing, structuredClone(patch)); },
        async remove(keys) { for (const key of [keys].flat()) delete backing[key]; }
    });
    const tabs = () => [state.tab, state.secondTab].filter(Boolean);
    const chrome = {
        extension: { inIncognitoContext: incognito },
        runtime: {
            getManifest: () => ({ incognito: split ? "split" : "spanning" }),
            onMessage: { addListener(fn) { messageListener = fn; } }, onInstalled: { addListener(fn) { state.install = fn; } }, onStartup: { addListener(fn) { state.start = fn; } },
            getURL: f => "chrome-extension://synthetic/" + f,
            sendMessage: async () => ({ ok: true })
        },
        scripting: { executeScript: async () => { state.injected = true; } },
        storage: { local: workingArea(local), session: area },
        alarms: { create() {}, clear() {}, onAlarm: event },
        tabs: {
            async query(query, callback) {
                const matches = tabs().filter(tab => query.windowId === undefined || query.windowId === tab.windowId)
                    .filter(tab => !query.url || tab.url.startsWith("https://school.mos.ru/"))
                    .map(tab => ({ ...tab }));
                callback?.(matches);
                return matches;
            },
            get(id, cb) { const tab = tabs().find(value => value.id === id); cb(tab ? { ...tab } : undefined); },
            onActivated: event, onUpdated: { addListener(fn) { state.update = fn; } }, onRemoved: { addListener(fn) { state.remove = fn; } }, onAttached: event, onDetached: event
        },
        cookies: {
            onChanged: { addListener(fn) { cookieListener = fn; } },
            getAllCookieStores: async () => state.stores,
            get(details, cb) {
                calls.push({ type: "cookie", ...details });
                const value = state.values[details.name];
                let cookie = value ? { value, storeId: details.storeId ?? modeStore } : null;
                if (state.cookieOverride) cookie = state.cookieOverride(details, cookie);
                cb(cookie);
                state.afterRead?.(details);
            }
        }
    };
    const env = vm.createContext({
        chrome, URL, console, crypto: require("node:crypto"),
        setTimeout, clearTimeout, setInterval, clearInterval,
        async fetch(url, options) {
            calls.push({ type: "fetch", url, options });
            assert.equal(new URL(url).pathname, "/api/ej/core/teacher/v1/teacher_profiles/" + options.headers["profile-id"]);
            assert.equal(options.credentials, "include");
            assert.equal(options.headers.Authorization, "Bearer synthetic-token");
            state.afterFetch?.();
            if (state.response) return state.response;
            return { ok: true, status: 200, json: async () => ({ school_integration_id: 711 }) };
        }
    });
    env.importScripts = name => load(env, name);
    load(env, "background.js");
    env.MeshPrivateStorage = workingArea(privateData);
    return {
        env, state, calls, local, privateData,
        context: () => env.readLessonTabContext({ ...state.tab }),
        send: (msg, sender = {}) => new Promise(resolve => messageListener(msg, sender, resolve)),
        change(name, value) {
            state.values[name] = value;
            cookieListener({ cookie: { name, domain: "school.mos.ru", storeId: modeStore } });
        }
    };
}
const code = expected => error => error?.code === expected;

test("split private live tab authorizes using default cookies when store enumeration omits its store", async () => {
    const h = harness();
    const result = await h.context();
    assert.equal(result.owner.storeId, "1");
    assert.equal(result.owner.profileId, "901");
    assert.equal(result.owner.academicYearId, "82");
    assert.ok(h.calls.some(c => c.type === "cookie" && c.url.endsWith("/teacher/journal")));
    assert.ok(h.calls.every(c => c.type !== "cookie" || !Object.hasOwn(c, "storeId")));
    assert.equal((await h.env.readPanelTeacherSession(7)).state, "authorized");
    assert.equal(h.calls.filter(c => c.type === "fetch").length, 1);
    assert.ok(h.calls.every(c => c.type !== "cookie" || !Object.hasOwn(c, "storeId")));
});

test("split private context rejects a contradictory enumerated store membership", async () => {
    const h = harness({ stores: [{ id: "0", tabIds: [11] }] });
    await assert.rejects(h.context(), code("PROFILE_CONTEXT_MISSING"));
    assert.ok(!h.calls.some(c => c.type === "fetch"));
});

test("split private context rejects ambiguous membership even when one store matches", async () => {
    const h = harness({ stores: [{ id: "0", tabIds: [11] }, { id: "1", tabIds: [11] }] });
    await assert.rejects(h.context(), code("PROFILE_CONTEXT_MISSING"));
});

test("split private context rejects a cookie returned from a different store", async () => {
    const h = harness();
    h.state.cookieOverride = (details, cookie) => details.name === "subsystem_id"
        ? { ...cookie, storeId: "0" } : cookie;
    await assert.rejects(h.context(), code("PROFILE_CONTEXT_CHANGED"));
    assert.equal((await h.env.readPanelTeacherSession(7)).state, "checking");
    assert.ok(!h.calls.some(c => c.type === "fetch"));
});

test("split private context rejects profile mismatch between origin and document URL", async () => {
    const h = harness();
    h.state.cookieOverride = (details, cookie) => details.name === "profile_id" && details.url.endsWith("/teacher/journal")
        ? { ...cookie, value: "902" } : cookie;
    await assert.rejects(h.context(), code("PROFILE_CONTEXT_CHANGED"));
});

test("split private context rejects unknown or changed live-tab mode before reading cookies", async () => {
    for (const incognito of [undefined, false]) {
        const h = harness();
        const original = { ...h.state.tab };
        h.state.tab.incognito = incognito;
        await assert.rejects(h.env.readLessonTabContext(original), code("PROFILE_CONTEXT_CHANGED"));
        assert.deepEqual(h.calls, []);
    }
});

test("split private context rejects navigation while collecting cookies", async () => {
    const h = harness();
    h.state.afterRead = () => { h.state.tab.url = "https://school.mos.ru/teacher/other"; };
    await assert.rejects(h.context(), code("PROFILE_CONTEXT_CHANGED"));
    assert.ok(!h.calls.some(c => c.type === "fetch"));
});

test("split private confirmation rejects profile changes during teacher read", async () => {
    const h = harness();
    h.state.afterFetch = () => { h.state.values.profile_id = "902"; };
    assert.equal((await h.env.readPanelTeacherSession(7)).state, "checking");
    assert.equal(h.calls.filter(c => c.type === "fetch").length, 1);
});

test("split private context rejects missing academic year", async () => {
    const h = harness();
    delete h.state.values.aid;
    await assert.rejects(h.context(), code("ACADEMIC_YEAR_MISSING"));
});

test("normal split retains store membership and explicit cookie checks", async () => {
    const h = harness({ incognito: false });
    assert.equal((await h.context()).owner.storeId, "0");
    assert.ok(h.calls.some(c => c.type === "cookie" && c.storeId === "0"));
    const missing = harness({ incognito: false, stores: [{ id: "0", tabIds: [21] }] });
    await assert.rejects(missing.context(), code("PROFILE_CONTEXT_MISSING"));
});

test("normal split refuses conflicting cookie store membership", async () => {
    const h = harness({ incognito: false, stores: [{ id: "0", tabIds: [11] }, { id: "1", tabIds: [11] }] });
    await assert.rejects(h.context(), code("PROFILE_CONTEXT_MISSING"));
    assert.ok(!h.calls.some(call => call.storeId !== undefined || call.type === "fetch"));
});

test("spanning mode cannot use the private split exception", async () => {
    const h = harness({ split: false });
    await assert.rejects(h.context(), code("PROFILE_CONTEXT_MISSING"));
});

test("private queue does not rebind automatically when the original tab is missing", async () => {
    const h = harness();
    const owner = (await h.context()).owner;
    h.state.tab = null;
    const count = h.calls.length;
    await assert.rejects(h.env.resolveRunOwner(owner), code("PROFILE_CONTEXT_MISSING"));
    assert.equal(h.calls.length, count);
});

test("reports route A → B → A by the confirmed profile across windows with identical class and group keys", async () => {
    const h = harness({ incognito: false, stores: [{ id: "0", tabIds: [11, 12] }] });
    h.state.secondTab = { ...h.state.tab, id: 12, windowId: 8 };
    function save(tab) {
        return h.send({
            action: "reports:save",
            profileContext: { profileId: h.state.values.profile_id, academicYearId: h.state.values.aid },
            report: { assistantId: "skills", items: [{ groupId: "800", className: "Synthetic class", status: "skipped" }] }
        }, { tab, frameId: 0 });
    }
    const a = await save(h.state.tab);
    assert.equal(a.ok, true);
    h.change("profile_id", "902");
    const b = await save(h.state.secondTab);
    assert.equal(b.ok, true);
    const list = await h.send({ action: "reports:list", windowId: 7 });
    assert.deepEqual(Array.from(list.reports, report => report.id), [b.id]);
    assert.equal((await h.send({ action: "reports:get", id: a.id, windowId: 8 })).code, "REPORT_NOT_FOUND");
    h.change("profile_id", "901");
    assert.equal((await h.send({ action: "reports:get", id: a.id, windowId: 7 })).report.id, a.id);
    assert.equal((await h.send({ action: "reports:get", id: b.id, windowId: 8 })).code, "REPORT_NOT_FOUND");
});

test("a year change hides older and unscoped reports without deleting normal history", async () => {
    const h = harness({ incognito: false });
    const owner = h.env.reportOwner((await h.context()).owner);
    h.local.reportHistory = [
        { id: "previous-year", owner, assistantId: "skills" },
        { id: "unscoped", owner: { profileId: owner.profileId, storeId: owner.storeId }, assistantId: "lessons" }
    ];
    const initial = await h.send({ action: "reports:list", windowId: 7 });
    assert.deepEqual(Array.from(initial.reports, report => report.id), ["previous-year"]);
    h.change("aid", "83");
    const changed = await h.send({ action: "reports:list", windowId: 7 });
    assert.equal(changed.profileContext.academicYearId, "83");
    assert.equal(changed.reports.length, 0);
    assert.equal(h.local.reportHistory.length, 2);
});

test("a role or profile switch rejects an existing queue route and a late response in both modes", async () => {
    for (const incognito of [false, true]) {
        const h = harness({ incognito });
        const pending = await h.context();
        h.change("aupd_current_role", "9:10");
        await assert.rejects(h.env.resolveRunOwner(pending.owner), code("PROFILE_CONTEXT_CHANGED"));
        await assert.rejects(h.env.assertReportsContext(pending), code("PROFILE_CONTEXT_CHANGED"));
        h.change("aupd_current_role", "9:9");
        await assert.rejects(h.env.assertReportsContext(pending), code("PROFILE_CONTEXT_CHANGED"));
        const current = await h.context();
        h.change("profile_id", "902");
        await assert.rejects(h.env.resolveRunOwner(current.owner), code("PROFILE_CONTEXT_CHANGED"));
    }
});

test("split private history ignores normal records even when the profile and year match", async () => {
    const h = harness();
    const owner = h.env.reportOwner((await h.context()).owner);
    h.local.reportHistory = [{ id: "normal-history", owner, assistantId: "skills" }];
    h.privateData.reportHistory = [{ id: "private-history", owner, assistantId: "skills" }];
    const list = await h.send({ action: "reports:list", windowId: 7 });
    assert.deepEqual(Array.from(list.reports, report => report.id), ["private-history"]);
});

test("late private queue and settings requests retain the originating window", async () => {
    const h = harness();
    const { owner } = await h.context();
    h.env.MeshPrivateStorage = {
        remove: async () => {},
        async set(data, id) {
            if (id === owner.windowId) throw new Error("window closed");
            Object.assign(h.privateData, data);
        },
        async get(key, id) {
            if (id === owner.windowId) throw new Error("window closed");
            return { settings: { themeMode: "dark" } };
        }
    };
    await assert.rejects(h.env.writeLessonsRunState({ owner, runId: "old", queue: [] }),
        code("PRIVATE_STORAGE_UNAVAILABLE"));
    assert.deepEqual(h.privateData, {});
    const result = await h.send({ action: "private_settings:read" }, { tab: h.state.tab, frameId: 0 });
    assert.equal(result.ok, false);
});

test("late registration of a background tab cannot enter another private session", async () => {
    const h = harness();
    const windowId = h.state.tab.windowId;
    const storage = h.env.MeshPrivateStorage;
    h.env.MeshPrivateStorage = {
        ...storage,
        async set(data, id) {
            if (id === windowId) throw new Error("window closed");
            await storage.set(data);
        }
    };
    await assert.rejects(h.env.registerPendingCloseTab({
        tabId: 99, windowId, runId: "old", lessonId: 123, validation: {}
    }), code("PRIVATE_STORAGE_UNAVAILABLE"));
    assert.equal(h.privateData.meshLessonsPendingCloseTabs, undefined);
});

test("delayed tab cleanup cannot copy remaining entries into a replacement session", async () => {
    const h = harness();
    const key = "meshLessonsPendingCloseTabs";
    const old = [{ tabId: 1 }, { tabId: 2 }];
    h.env.MeshPrivateStorage = {
        remove: async () => {},
        async get() { return { [key]: old, privateWindowIds: [7, 8] }; },
        async set(data, windows) {
            if (windows?.includes(7) && windows.includes(8)) throw new Error("session ended");
            Object.assign(h.privateData, data);
        }
    };
    await assert.rejects(h.env.untrackPendingCloseTab(1), code("PRIVATE_STORAGE_UNAVAILABLE"));
    assert.deepEqual(h.privateData, {});
});

const panelState = h => h.send({ action: "teacher_session:state", windowId: 7 },
    { url: h.env.chrome.runtime.getURL("sidepanel.html") });

for (const incognito of [false, true]) {
    test("MA-AUTH-001 existing session, late year and logout, private=" + incognito, async () => {
        const h = harness({ incognito });
        delete h.state.values.aid;
        const result = await panelState(h);
        assert.equal(result.state, "profile_only");
        assert.equal(result.diagnostic.code, "ACADEMIC_YEAR_MISSING");
        assert.equal(result.diagnostic.http, 200);
        const requests = h.calls.filter(c => c.type === "fetch");
        assert.equal(requests.length, 1);
        assert.equal("aid" in requests[0].options.headers, false);
        assert.equal(result.profileId, undefined);
        assert.equal(result.academicYearId, undefined);
        await assert.rejects(h.context(), code("ACADEMIC_YEAR_MISSING"));
        h.change("aid", "82");
        assert.equal((await panelState(h)).state, "authorized");
        h.change("aupd_token", "");
        assert.equal((await panelState(h)).state, "signed_out");
        h.change("aupd_token", "synthetic-token");
        assert.equal((await panelState(h)).state, "authorized");
    });
}

test("MA-AUTH-001 unverified store and cookie API error do not imply logout", async () => {
    const h = harness({ incognito: false, stores: [] });
    const result = await panelState(h);
    assert.equal(result.state, "store_unverified");
    assert.equal(result.diagnostic.store, "unverified");
    h.state.stores = [{ id: "0", tabIds: [11] }];
    h.env.chrome.cookies.get = (_, cb) => {
        h.env.chrome.runtime.lastError = { message: "private details" };
        cb(null);
        delete h.env.chrome.runtime.lastError;
    };
    assert.equal((await panelState(h)).state, "unavailable");
    assert.equal(h.calls.some(c => c.type === "fetch"), false);
});

test("MA-AUTH-001 conflicting path cookies are never used as fallback or disclosed", async () => {
    const h = harness();
    h.state.cookieOverride = (q, c) => q.name === "aid" && q.url.includes("/teacher") ? { ...c, value: "83" } : c;
    h.env.chrome.cookies.getAll = async ({ url }) => [
        ...Object.entries(h.state.values).map(([name, value]) => ({ name, value, storeId: "1", domain: ".mos.ru", path: "/" })),
        ...(url.includes("/teacher") ? [{ name: "aid", value: "83", storeId: "1", domain: "school.mos.ru", path: "/teacher" }] : [])
    ];
    const result = await panelState(h);
    assert.equal(result.state, "checking");
    assert.equal(result.diagnostic.cookies.page.aid.conflict, true);
    assert.equal(result.diagnostic.cookies.page.aid.multiplePaths, true);
    assert.equal(result.diagnostic.cookies.page.aid.multipleDomains, true);
    assert.equal(result.diagnostic.cookies.root.aid.present, true);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-token|901|82|83|9:9|mos.ru|teacher\/journal/);
    assert.equal(h.calls.some(c => c.type === "fetch"), false);
    assert.equal((await h.send({ action: "teacher_session:state", windowId: 7 }, { tab: h.state.tab })).diagnostic, undefined);
});

test("MA-AUTH-001 profile denial, technical failure and invalid payload stay distinct", async () => {
    const h = harness();
    for (const [status, state] of [[401, "signed_out"], [403, "denied"], [503, "unavailable"], [200, "invalid_profile"]]) {
        h.state.response = { status, ok: status === 200, json: async () => ({ secret: "private details" }) };
        const result = await panelState(h);
        assert.equal(result.state, state);
        assert.equal(result.diagnostic.http, status);
        assert.doesNotMatch(JSON.stringify(result), /secret|private details|synthetic-token|901/);
    }
});

test("MA-AUTH-001 existing journal works on install, update and browser startup", async () => {
    for (const incognito of [false, true]) {
        for (const reason of ["install", "update", "startup"]) {
            const h = harness({ incognito });
            if (reason === "startup") h.state.start();
            else h.state.install({ reason });
            assert.equal((await panelState(h)).state, "authorized");
            if (reason !== "startup") assert.equal(h.state.injected, true);
            assert.equal(h.calls.filter(c => c.type === "fetch").length, 1);
        }
    }
});

test("MA-AUTH-001 same URL load completion wakes the panel after late store enumeration", async () => {
    const h = harness({ incognito: false, stores: [] });
    const notifications = [];
    h.env.chrome.runtime.sendMessage = async msg => notifications.push(msg);
    assert.equal((await panelState(h)).state, "store_unverified");
    h.state.stores = [{ id: "0", tabIds: [11] }];
    h.state.update(11, { status: "complete" }, h.state.tab);
    assert.equal(notifications.filter(m => m.type === "mesh_context_changed").length, 1);
    assert.equal((await panelState(h)).state, "authorized");
});

test("MA-AUTH-001 token scoped only to the page never authorizes the root API", async () => {
    const h = harness();
    delete h.state.values.aupd_token;
    h.env.chrome.cookies.getAll = async ({ url }) => url.includes("/teacher") ?
        [{ name: "aupd_token", value: "private details" }] : [];
    const result = await panelState(h);
    assert.equal(result.state, "cookie_mismatch");
    assert.equal(result.diagnostic.cookies.root.aupd_token.present, false);
    assert.equal(result.diagnostic.cookies.page.aupd_token.present, true);
    assert.equal(h.calls.some(c => c.type === "fetch"), false);
});

test("MA-AUTH-001 unsupported school page does not prove logout or expose its URL", async () => {
    const h = harness({ url: "https://school.mos.ru/unknown?private=123" });
    const result = await panelState(h);
    assert.equal(result.state, "workspace_missing");
    assert.doesNotMatch(JSON.stringify(result), /unknown|private=123/);
    assert.equal(h.calls.length, 0);
});

test("MA-AUTH-001 panel stops after two retries, explains year conflict and ignores stale replies", async () => {
    const source = fs.readFileSync(path.join(app, "sidepanel.js"), "utf8");
    const rendered = [], timers = [];
    let release, requests = 0;
    const env = vm.createContext({
        currentIsClassJournal: false, contextRetryTimer: null, teacherSessionRequest: 0,
        clearTimeout() {}, setTimeout(fn) { timers.push(fn); },
        applyPageAssistantsState: state => rendered.push(state.state),
        async sendMessageToBackground() {
            if (++requests === 1) return new Promise(resolve => { release = resolve; });
            return { state: "checking", diagnostic: { stage: "year_mismatch" } };
        }
    });
    const start = source.indexOf("let needsSessionRefresh");
    vm.runInContext(source.slice(start, source.indexOf("document.querySelectorAll", start)), env);
    const stale = env.requestTeacherSession();
    await env.requestTeacherSession();
    await timers.shift()();
    await timers.shift()();
    release({ state: "authorized" });
    await stale;
    assert.equal(rendered.at(-1), "year_mismatch");
    assert.equal(rendered.includes("authorized"), false);
    assert.equal(timers.length, 0);
    assert.equal(requests, 4);
});

test("MA-AUTH-001 missing year shows safe diagnostics without requiring another login", async () => {
    const h = harness();
    h.env.chrome.cookies.getAll = async () => Object.entries(h.state.values).map(([name, value]) => ({ name, value, storeId: "1" }));
    h.state.response = { status: 503, ok: false };
    const source = fs.readFileSync(path.join(app, "sidepanel.js"), "utf8");
    const controls = [{}, {}];
    const nodes = { dashboardRoot: { style: {}, querySelectorAll: () => controls } };
    const env = vm.createContext({
        MeshSubjectContext: h.env.MeshSubjectContext,
        document: { getElementById: id => nodes[id] ??= { style: {} } },
        window: {}, currentIsClassJournal: false, journalWindowId: null,
        assistantsAccordion: null, assistantsSectionLabel: null, homeroomAccordion: null, homeroomSectionLabel: null,
        notClassJournalHint: { style: {} }, skillsCard: null, skillsClassesLoaded: true,
        sortAccordionAlphabetically() {}, isTaskRunning: false
    });
    vm.runInContext(source.slice(source.indexOf("function isSchoolMosUrl("),
        source.indexOf("async function requestTeacherSession(")), env);
    env.applyPageAssistantsState(await panelState(h));
    assert.equal(nodes.logoutAction.hidden, true);
    delete h.state.response;
    const aid = h.state.values.aid;
    delete h.state.values.aid;
    env.applyPageAssistantsState(await panelState(h));
    h.state.values.aid = aid;
    assert.equal(nodes.logoutAction.hidden, true);
    assert.equal(nodes.dashboardRoot.style.display, "flex");
    assert.ok(controls.every(c => c.disabled));
    assert.equal(env.currentIsClassJournal, false);
    assert.match(nodes.teacherSessionTitle.textContent, /Профиль учителя подтверждён/);
    assert.equal(nodes.journalLinks.hidden, true);
    assert.match(nodes.teacherSessionMessage.textContent, /журнал передаст учебный год/);
    const html = fs.readFileSync(path.join(app, "sidepanel.html"), "utf8");
    assert.ok(html.includes('id="sessionDiagnostic"') && html.indexOf('id="sessionDiagnostic"') < html.indexOf('id="logoutAction"'));
    assert.equal(nodes.sessionDiagnostic.hidden, false);
    assert.match(nodes.sessionDiagnosticText.textContent, /ACADEMIC_YEAR_MISSING/);
    assert.match(nodes.sessionDiagnosticText.textContent, /aupd_token/);
    assert.doesNotMatch(nodes.sessionDiagnosticText.textContent, /synthetic-token|901|82|9:9/);
    env.applyPageAssistantsState({ state: "missing" });
    assert.equal(nodes.sessionDiagnosticText.textContent, "");
    assert.equal(nodes.sessionDiagnostic.hidden, true);
    assert.equal(nodes.journalLinks.hidden, false);
    assert.equal(nodes.logoutAction.hidden, true);
    env.applyPageAssistantsState(await panelState(h));
    assert.ok(controls.every(c => !c.disabled));
    assert.equal(nodes.logoutAction.hidden, true);
});

test("MA-AUTH-001 year refusal remains visible during retries and page notifications", async () => {
    const source = fs.readFileSync(path.join(app, "sidepanel.js"), "utf8");
    const start = source.indexOf("let needsSessionRefresh");
    const rendered = [], timers = [];
    const env = vm.createContext({
        teacherSessionRequest: 0, currentIsClassJournal: false, contextRetryTimer: null,
        clearTimeout() {}, setTimeout(fn) { timers.push(fn); },
        applyPageAssistantsState: result => rendered.push(result.state),
        sendMessageToBackground: async () => ({ state: "year_missing" })
    });
    vm.runInContext(source.slice(start, source.indexOf("document.querySelectorAll", start)), env);
    await env.requestTeacherSession();
    await timers.shift()();
    await timers.shift()();
    await env.requestTeacherSession({ invalidate: true });
    assert.deepEqual(rendered, ["checking", "year_missing", "year_missing", "year_missing", "year_missing"]);
    env.currentIsClassJournal = true;
    await env.requestTeacherSession({ invalidate: true });
    assert.equal(rendered.at(-2), "checking");
});

test("MA-AUTH-001 distinguishes missing and rejected aid at the actual lookup without exposing it", async () => {
    const h = harness();
    for (const [value, stage, year] of [["2026", "root", "invalid"], ["bad", "page", "invalid"]]) {
        h.state.cookieOverride = (q, c) => q.name === "aid" && (stage === "root" || q.url.includes("/teacher"))
            ? (value ? { ...c, value } : null) : c;
        const result = await panelState(h);
        assert.equal(result.diagnostic.stage, stage);
        assert.equal(result.diagnostic.year, year);
        assert.doesNotMatch(JSON.stringify(result), /2026|bad|synthetic-token/);
    }
    assert.equal(h.calls.some(c => c.type === "fetch"), false);
});

test("MA-AUTH-001 recovery waits for a loaded journal and preserves another usable window", async () => {
    for (const incognito of [false, true]) {
        const h = harness({ incognito });
        const ask = () => h.send({ action: "teacher_session:state", windowId: 7, needsSessionRefresh: true },
            { url: h.env.chrome.runtime.getURL("sidepanel.html") });
        h.state.tab.status = "loading";
        assert.equal((await ask()).state, "loading_journal");
        assert.equal(h.calls.length, 0);
        h.state.stores = [{ id: incognito ? "1" : "0", tabIds: [11, 12] }];
        h.state.secondTab = { ...h.state.tab, id: 12, windowId: 8, status: "complete" };
        assert.equal((await ask()).journalWindowId, 8);
        h.state.secondTab = null;
        h.state.tab.status = "complete";
        delete h.state.values.aid;
        assert.equal((await ask()).state, "profile_only");
        h.state.tab.active = false;
        assert.equal((await ask()).reloadTabId, undefined);
        h.change("aid", "82");
        assert.equal((await ask()).state, "authorized");
    }
});

test("MA-AUTH-001 recovery resets after last journal loss without offering a reload", async () => {
    const source = fs.readFileSync(path.join(app, "sidepanel.js"), "utf8");
    const start = source.indexOf("let needsSessionRefresh");
    const requests = [], rendered = [];
    let reply = { state: "authorized" };
    const env = vm.createContext({
        teacherSessionRequest: 0, currentIsClassJournal: false, contextRetryTimer: null, currentWindowId: 7,
        clearTimeout() {}, setTimeout() { throw Error("unexpected retry"); },
        applyPageAssistantsState: state => rendered.push(state),
        sendMessageToBackground: async msg => { requests.push(msg.needsSessionRefresh); return { ...reply }; }
    });
    vm.runInContext(source.slice(start, source.indexOf("document.querySelectorAll", start)), env);
    const ask = () => env.requestTeacherSession({ retries: 0 });
    await ask();
    reply = { state: "missing" };
    await ask();
    reply = { state: "year_missing" };
    await ask();
    assert.deepEqual(requests, [true, false, true]);
    assert.equal(rendered.at(-1).state, "year_missing");
    assert.equal(rendered.at(-1).offerReload, undefined);
    reply = { state: "authorized" };
    await ask();
    await ask();
    assert.equal(requests.at(-1), false);
});

test("MA-AUTH-001 journal link rechecks even when the target is already active", async () => {
    const h = harness({ incognito: false });
    const notifications = [], activations = [];
    h.env.chrome.runtime.sendMessage = async msg => notifications.push(msg);
    h.env.chrome.tabs.update = async id => activations.push(id);
    h.send({ action: "open_url", needsSessionRefresh: true, windowId: 7, url: "https://school.mos.ru" },
        { url: h.env.chrome.runtime.getURL("sidepanel.html") });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(activations, [11]);
    assert.equal(notifications.filter(m => m.type === "mesh_context_changed" && m.windowId === 7).length, 1);
    assert.equal(h.calls.length, 0);
});

test("MA-AUTH-001 diagnostic enumeration follows the verified route at both URLs", async () => {
    for (const incognito of [false, true]) {
        const h = harness({ incognito });
        delete h.state.values.aid;
        const queries = [];
        h.env.chrome.cookies.getAll = async query => {
            queries.push(query);
            if (incognito ? "storeId" in query : query.storeId !== "0") return [];
            return Object.entries(h.state.values).map(([name, value]) => ({ name, value, storeId: incognito ? "1" : "0" }));
        };
        const { diagnostic } = await panelState(h);
        assert.equal(diagnostic.code, "ACADEMIC_YEAR_MISSING");
        assert.deepEqual(queries.map(q => q.url), ["https://school.mos.ru", h.state.tab.url]);
        for (const scope of ["root", "page"]) {
            assert.equal(diagnostic.cookies[scope].aupd_token.present, true);
            assert.equal(diagnostic.cookies[scope].aid.present, false);
        }
        assert.equal(queries.every(q => incognito ? !("storeId" in q) : q.storeId === "0"), true);
        assert.doesNotMatch(JSON.stringify(diagnostic), /storeId|synthetic-token|901/);
    }
});

test("MA-AUTH-001 a later empty enumeration cannot erase the primary lookup evidence", async () => {
    const h = harness({ incognito: false });
    delete h.state.values.aid;
    h.env.chrome.cookies.getAll = async () => [];
    const result = await panelState(h);
    assert.equal(result.state, "profile_only");
    assert.equal(result.diagnostic.cookies.root.aupd_token.present, false);
    assert.deepEqual(Array.from(result.diagnostic.readNames), ["aupd_token", "profile_id", "subsystem_id", "aupd_current_role"]);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-token|901|9:9/);
});

test("MA-AUTH-001 a foreign diagnostic store cannot supply flags in either mode", async () => {
    for (const incognito of [false, true]) {
        const h = harness({ incognito });
        delete h.state.values.aid;
        h.env.chrome.cookies.getAll = async () => [{ name: "aid", value: "private", storeId: incognito ? "0" : "1" }];
        const result = await panelState(h);
        assert.equal(result.state, "profile_only");
        assert.equal(result.diagnostic.cookies, null);
    }
});

test("MA-AUTH-001 last journal closes, link or manual reopen waits for complete and uses fresh context", async () => {
    for (const incognito of [false, true]) for (const link of [false, true]) {
        const h = harness({ incognito });
        const sender = { url: h.env.chrome.runtime.getURL("sidepanel.html") };
        const ask = () => h.send({ action: "teacher_session:state", windowId: 7, needsSessionRefresh: true }, sender);
        const notifications = [];
        h.env.chrome.runtime.sendMessage = async msg => notifications.push(msg);
        const old = h.state.tab;
        old.status = "complete";
        assert.equal((await ask()).state, "authorized");
        h.state.tab = { ...old, id: 21, url: "chrome://newtab/" };
        h.state.stores = [{ id: incognito ? "1" : "0", tabIds: [21] }];
        h.state.remove(old.id, { windowId: 7 });
        assert.equal((await ask()).state, "missing");
        const create = async ({ url, windowId }) => {
            h.state.secondTab = { ...old, id: 22, windowId, url, status: "loading" };
            h.state.stores[0].tabIds.push(22);
        };
        h.env.chrome.tabs.create = create;
        if (link) {
            h.send({ action: "open_url", windowId: 7, url: "https://school.mos.ru", needsSessionRefresh: true }, sender);
            await new Promise(resolve => setImmediate(resolve));
        } else await create({ url: old.url, windowId: 7 });
        const tab = h.state.secondTab;
        tab.url = old.url;
        h.state.update(tab.id, { url: tab.url }, tab);
        assert.equal((await ask()).state, "loading_journal");
        notifications.length = 0;
        h.state.values.aid = "83";
        tab.status = "complete";
        h.state.update(tab.id, { status: "complete" }, tab);
        assert.ok(notifications.some(m => m.type === "mesh_context_changed"));
        const restored = await ask();
        assert.equal(restored.state, "authorized");
        assert.equal(restored.academicYearId, "83");
    }
});

test("MA-AUTH-001 primary read separates journal and shared cookie scopes even when enumeration is empty", async () => {
    for (const incognito of [false, true]) {
        const h = harness({ incognito });
        delete h.state.values.aid;
        h.state.cookieOverride = (q, c) => c && ({ ...c, domain: ({
            aupd_token: ".mos.ru", profile_id: "school.mos.ru", subsystem_id: ".school.mos.ru",
            aupd_current_role: "untrusted.invalid"
        })[q.name] });
        h.env.chrome.cookies.getAll = async () => [];
        const result = await panelState(h);
        assert.equal(result.state, "profile_only");
        assert.deepEqual({ ...result.diagnostic.cookieScopes }, {
            aupd_token: "shared", profile_id: "journal", subsystem_id: "journal", aupd_current_role: "unknown"
        });
        assert.doesNotMatch(JSON.stringify(result), /synthetic-token|untrusted|mos\.ru|901|9:9/);
        assert.equal(h.calls.filter(c => c.type === "fetch").length, 1);
        assert.equal((await h.send({ action: "teacher_session:state", windowId: 7 }, { tab: h.state.tab })).diagnostic, undefined);
    }
});

test("MA-AUTH-001 after token recovery the journal must confirm year and profile again", async () => {
    for (const incognito of [false, true]) {
        const h = harness({ incognito });
        const messages = [];
        h.env.chrome.runtime.sendMessage = async m => messages.push(m);
        delete h.state.values.aid;
        assert.equal((await panelState(h)).state, "profile_only");
        h.change("aupd_token", "");
        h.state.update(11, { status: "complete" }, h.state.tab);
        assert.ok(messages.some(m => m.type === "mesh_context_changed" && m.reason === "journal_routing_changed"));
        assert.equal((await panelState(h)).state, "signed_out");
        h.change("aupd_token", "synthetic-token");
        assert.equal((await panelState(h)).state, "profile_only");
        assert.equal(h.calls.filter(c => c.type === "fetch").length, 2);
        h.change("aid", "83");
        const result = await panelState(h);
        assert.equal(result.state, "authorized");
        assert.equal(result.academicYearId, "83");
        assert.equal(h.calls.filter(c => c.type === "fetch").length, 3);
    }
});

for (const incognito of [false, true]) {
    test("MA-AUTH-002 only a trusted panel can check a yearless profile, private=" + incognito, async () => {
        const h = harness({ incognito });
        delete h.state.values.aid;
        const message = { action: "teacher_session:state", windowId: 7, panel: true };
        for (const sender of [{ tab: h.state.tab }, { url: h.env.chrome.runtime.getURL("report.html") }]) {
            const result = await h.send(message, sender);
            assert.notEqual(result.state, "authorized");
            assert.notEqual(result.state, "profile_only");
            assert.equal(result.diagnostic, undefined);
        }
        assert.equal(h.calls.some(c => c.type === "fetch"), false);
        for (const [status, state] of [[401, "signed_out"], [403, "denied"], [503, "unavailable"], [200, "invalid_profile"]]) {
            h.state.response = { ok: status === 200, status, json: async () => ({}) };
            const result = await panelState(h);
            assert.equal(result.state, state);
            assert.equal(result.diagnostic.http, status);
            assert.equal(result.diagnostic.stage, "profile");
            assert.doesNotMatch(JSON.stringify(result), /synthetic-token|901|9:9/);
        }
    });

    test("MA-AUTH-002 one-sided aid or foreign store cannot downgrade to profile only, private=" + incognito, async () => {
        for (const missing of ["root", "page", "store"]) {
            const h = harness({ incognito });
            h.state.cookieOverride = (q, cookie) => {
                if (q.name !== "aid") return cookie;
                if (missing === "store") return { ...cookie, storeId: "other" };
                return (q.url.includes("/teacher") ? "page" : "root") === missing ? null : cookie;
            };
            assert.equal((await panelState(h)).state, "checking");
            assert.equal(h.calls.some(c => c.type === "fetch"), false);
        }
    });

    test("MA-AUTH-002 stale yearless confirmation is discarded, private=" + incognito, async () => {
        for (const mutate of [
            h => { h.state.values.profile_id = "902"; },
            h => { h.state.values.aupd_token = "changed"; },
            h => { h.state.values.aupd_current_role = "9:8"; },
            h => { h.state.values.aid = "82"; },
            h => { h.state.tab.windowId = 8; },
            h => { h.state.tab.incognito = !incognito; },
            h => { h.state.tab.url += "/other"; },
            h => { h.state.tab = null; },
            h => { h.change("profile_id", "902"); h.change("profile_id", "901"); }
        ]) {
            const h = harness({ incognito });
            delete h.state.values.aid;
            h.state.afterFetch = () => mutate(h);
            const result = await panelState(h);
            assert.ok(!["authorized", "profile_only"].includes(result.state), String(mutate));
            assert.equal(h.calls.filter(c => c.type === "fetch").length, 1);
        }
    });

    test("MA-AUTH-002 old owner and reports stay locked until aid returns, private=" + incognito, async () => {
        const h = harness({ incognito });
        const { owner } = await h.context();
        const data = incognito ? h.privateData : h.local;
        data.reportHistory = [{ id: "old-report", owner: h.env.reportOwner(owner), assistantId: "skills" }];
        h.change("aid", "");
        assert.equal((await panelState(h)).state, "profile_only");
        await assert.rejects(h.env.readOwnedLessonContext(owner));
        for (const action of ["reports:list", "reports:get", "reports:delete", "reports:clear"]) {
            const reply = await h.send({ action, windowId: 7, profileContext: owner, id: "old-report" });
            assert.equal(reply.ok, false);
            assert.doesNotMatch(JSON.stringify(reply), /old-report/);
        }
        assert.equal(data.reportHistory.length, 1);
        h.change("aid", "82");
        assert.equal((await panelState(h)).state, "authorized");
        assert.equal((await h.context()).headers.aid, "82");
    });
}

const schoolApi = "https://school.mos.ru/api/ej/";
const planPath = schoolApi + "plan/teacher/v1/schedule_items";
const ecPath = schoolApi + "ec/teacher/v1/ec_schedule_items";
const settingsPath = schoolApi + "core/teacher/v1/school_settings/get_setting";
const timingRow = (path, year = "82", at = 10) => ({
    name: path + "?academic_year_id=" + year + (path === settingsPath ? "&organization_id=711" : "&teacher_id=901"),
    responseStatus: 200, initiatorType: "fetch", startTime: at
});

function timingHarness(incognito = false) {
    const h = harness({ incognito });
    delete h.state.values.aid;
    const doc = { id: "doc-1", now: 1, rows: [], signals: [] };
    const location = new URL(h.state.tab.url);
    const frame = vm.createContext({
        URL, location, document: {
            get cookie() { return Object.entries(h.state.values).map(([k, v]) => k + "=" + v).join("; "); }
        },
        chrome: { runtime: { sendMessage: async msg => doc.signals.push(msg) } },
        performance: { timeOrigin: Date.now() - 1000, now: () => doc.now,
            getEntriesByType: type => type === "resource" ? doc.rows : [] },
        PerformanceObserver: class {
            constructor(cb) { doc.signal = () => cb({ getEntries: () => doc.rows }); }
            observe() {}
        }
    });
    vm.runInContext("globalThis.window=globalThis.top=globalThis", frame);
    for (const file of ["js/subject-context.js", "js/settings.js", "js/content-core.js"]) load(frame, file);
    h.env.chrome.scripting.executeScript = async ({ target, func, args }) => {
        if (target.tabId !== h.state.tab?.id || (target.documentIds && target.documentIds[0] !== doc.id)) return [];
        const invoke = vm.runInContext("(" + func.toString() + ")", frame);
        // Chrome may omit null-valued keys when serializing injection arguments.
        const serialized = JSON.parse(JSON.stringify(args, (_, v) => v === null ? undefined : v));
        return [{ frameId: 0, documentId: doc.id, result: invoke(...serialized) }];
    };
    return { ...h, doc, core: frame.MeshCore };
}

for (const incognito of [false, true]) {
    test("MA-AUTH-002 B verified pair unlocks panel, content and operations in the current document, private=" + incognito, async () => {
        const h = timingHarness(incognito);
        h.doc.rows = [timingRow(settingsPath), timingRow(ecPath), timingRow(planPath), timingRow(ecPath),
            timingRow(schoolApi + "plan/teacher/v1/test_lessons", "99")];
        await assert.rejects(h.context(), code("ACADEMIC_YEAR_MISSING"));
        const panel = await panelState(h);
        assert.equal(panel.state, "authorized");
        assert.equal(panel.academicYearId, "82");
        assert.ok(!("aid" in h.calls.find(c => c.type === "fetch").options.headers));
        const op = await h.context();
        assert.equal(op.headers.aid, "82");
        assert.equal(op.owner.academicYearId, "82");
        const snapshot = h.core.captureApiContext();
        assert.equal(snapshot.headers.aid, "82");
        await h.env.assertLessonTabContext(op);
        h.doc.rows.push(timingRow(planPath, "83"));
        h.doc.signal();
        assert.equal(h.doc.signals.at(-1).type, "context_changed");
        assert.throws(() => h.core.assertApiContext(snapshot), code("PROFILE_CONTEXT_CHANGED"));
        await assert.rejects(h.env.assertLessonTabContext(op));
        assert.equal((await panelState(h)).diagnostic.stage, "year_mismatch");
    });

    test("MA-AUTH-002 B changing the document or session invalidates timing, private=" + incognito, async () => {
        const h = timingHarness(incognito);
        h.doc.rows = [timingRow(settingsPath), timingRow(planPath)];
        h.state.afterFetch = () => { h.doc.id = "doc-2"; };
        assert.equal((await panelState(h)).state, "checking");
        await assert.rejects(h.context());
        delete h.state.afterFetch;
        assert.equal((await panelState(h)).state, "authorized");
        h.change("profile_id", "902");
        h.change("profile_id", "901");
        assert.equal((await panelState(h)).state, "profile_only");
        assert.throws(() => h.core.captureApiContext());
    });
}

test("MA-AUTH-002 B a late matching teacher completes the school pair once", async () => {
    const h = timingHarness();
    h.doc.rows = [timingRow(settingsPath)];
    assert.equal((await panelState(h)).state, "profile_only");
    h.doc.rows.push(timingRow(ecPath));
    h.doc.signal();
    h.doc.signal();
    assert.equal(h.doc.signals.length, 1);
    assert.equal((await panelState(h)).state, "authorized");
});

test("MA-AUTH-002 B failed, out of scope, duplicate and stale records cannot unlock a year", async () => {
    for (const patch of [{ startTime: 0 }, { responseStatus: 0 }, { responseStatus: 403 },
        { responseStatus: undefined }, { initiatorType: "img" },
        { name: timingRow(planPath).name.replace("school.mos.ru", "other.invalid") },
        { name: timingRow(planPath).name.replace("schedule_items", "test_lessons") },
        { name: timingRow(planPath).name + "&academic_year_id=82" },
        { name: timingRow(planPath).name.replace("901", "902") },
        { name: timingRow(planPath, "2026").name }]) {
        const h = timingHarness();
        h.doc.rows = [timingRow(settingsPath), { ...timingRow(planPath), ...patch }];
        assert.notEqual((await panelState(h)).state, "authorized");
        await assert.rejects(h.context());
    }
});

test("MA-AUTH-002 B cookie alone works but never overrides a contradictory observation", async () => {
    const h = timingHarness();
    h.state.values.aid = "82";
    assert.equal((await panelState(h)).state, "authorized");
    h.doc.rows = [timingRow(ecPath, "83")];
    assert.equal((await panelState(h)).diagnostic.stage, "year_mismatch");
    await assert.rejects(h.context());
    assert.throws(() => h.core.captureApiContext());
});

test("MA-AUTH-002 B no fallback from an unverified school or a previous organization", async () => {
    const h = timingHarness();
    h.doc.rows = [timingRow(settingsPath), timingRow(planPath)];
    assert.equal((await panelState(h)).state, "authorized");
    const old = h.core.captureApiContext();
    h.doc.now = 20;
    h.state.response = { ok: true, status: 200, json: async () => ({ school_integration_id: 712 }) };
    assert.equal((await panelState(h)).state, "profile_only");
    assert.throws(() => h.core.assertApiContext(old));
    h.state.response.json = async () => ({ school_id: 711 });
    assert.equal((await panelState(h)).state, "profile_only");
    await assert.rejects(h.context());
});

test("MA-AUTH-002 B extension reads cannot confirm the year independently", async () => {
    for (const route of [settingsPath, planPath]) {
        const h = timingHarness();
        h.core.noteYearRequest(timingRow(route).name);
        h.doc.rows = [timingRow(settingsPath), timingRow(planPath)];
        assert.equal((await panelState(h)).state, "profile_only");
        await assert.rejects(h.context());
    }
});
