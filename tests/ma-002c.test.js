/**
 * Синтетические тесты этапа MA-002C (конечный автомат и восстановление состояния очереди).
 * Запуск: node tests/ma-002c.test.js
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

const BACKGROUND_PATH = path.resolve(__dirname, "..", "app", "background.js");
const BACKGROUND_SOURCE = fs.readFileSync(BACKGROUND_PATH, "utf8");

const testSourceTab = { id: 901, windowId: 7, url: "https://school.mos.ru/journal" };
const testProfile = { profileId: "901", academicYearId: "15" };

const testOwner = { ...testProfile, tabId: testSourceTab.id, windowId: testSourceTab.windowId, storeId: "0" };

function createMockChrome({
    initialLocal = null,
    initialSession = null,
    initialTabs = null,
    createTabError = null,
    removeTabError = null,
    onCreateTab = null,
    profile = testProfile
} = {}) {
    const localStore = new Map();
    if (initialLocal && typeof initialLocal === "object") {
        for (const [k, v] of Object.entries(initialLocal)) {
            localStore.set(k, structuredClone(v));
        }
    }

    const sessionStore = new Map();
    if (initialSession && typeof initialSession === "object") {
        for (const [k, v] of Object.entries(initialSession)) {
            sessionStore.set(k, structuredClone(v));
        }
    }

    const tabsMap = new Map();
    if (Array.isArray(initialTabs)) {
        for (const t of initialTabs) {
            tabsMap.set(t.id, structuredClone(t));
        }
    }

    const createdTabs = [];
    const removedTabs = [];
    const createdAlarms = [];
    const clearedAlarms = [];
    const sentMessages = [];
    const listeners = {
        onMessage: [],
        onAlarm: [],
        onInstalled: [],
        onActivated: [],
        onUpdated: [],
        onRemoved: []
    };

    let nextTabId = 500;
    const chrome = {
        runtime: {
            lastError: null,
            onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
            onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
            sendMessage: async (msg) => {
                sentMessages.push(msg);
                return { ok: true };
            }
        },
        storage: {
            local: {
                get: async (keys) => {
                    if (typeof keys === "string") {
                        return localStore.has(keys) ? { [keys]: structuredClone(localStore.get(keys)) } : {};
                    }
                    const out = {};
                    const list = Array.isArray(keys) ? keys : Object.keys(keys || {});
                    for (const k of list) {
                        if (localStore.has(k)) out[k] = structuredClone(localStore.get(k));
                    }
                    return out;
                },
                set: async (obj) => {
                    for (const [k, v] of Object.entries(obj)) {
                        localStore.set(k, structuredClone(v));
                    }
                },
                remove: async (keys) => {
                    const list = Array.isArray(keys) ? keys : [keys];
                    for (const k of list) localStore.delete(k);
                }
            },
            session: {
                get: async (keys) => {
                    if (typeof keys === "string") {
                        return sessionStore.has(keys) ? { [keys]: structuredClone(sessionStore.get(keys)) } : {};
                    }
                    const out = {};
                    const list = Array.isArray(keys) ? keys : Object.keys(keys || {});
                    for (const k of list) {
                        if (sessionStore.has(k)) out[k] = structuredClone(sessionStore.get(k));
                    }
                    return out;
                },
                set: async (obj) => {
                    for (const [k, v] of Object.entries(obj)) {
                        sessionStore.set(k, structuredClone(v));
                    }
                }
            }
        },
        alarms: {
            create: (name, info) => createdAlarms.push({ name, info }),
            clear: (name) => clearedAlarms.push(name),
            onAlarm: { addListener: (fn) => listeners.onAlarm.push(fn) }
        },
        tabs: {
            create: (opts, cb) => {
                if (typeof onCreateTab === "function") {
                    onCreateTab(opts, structuredClone(localStore.get("meshLessonsRunState") || null));
                }
                const err = typeof createTabError === "function" ? createTabError(opts) : createTabError;
                if (err) {
                    chrome.runtime.lastError = { message: String(err) };
                    cb?.(undefined);
                    chrome.runtime.lastError = null;
                    return;
                }
                const tab = { id: nextTabId++, url: opts.url, active: Boolean(opts.active) };
                tabsMap.set(tab.id, tab);
                createdTabs.push(tab);
                cb?.(tab);
            },
            get: (tabId, cb) => {
                const tab = tabId === testSourceTab.id ? testSourceTab : tabsMap.get(tabId);
                if (!tab) {
                    chrome.runtime.lastError = { message: `No tab with id: ${tabId}` };
                    cb?.(undefined);
                    chrome.runtime.lastError = null;
                    return;
                }
                cb?.(structuredClone(tab));
            },
            remove: (tabId, cb) => {
                const err = typeof removeTabError === "function" ? removeTabError(tabId) : removeTabError;
                if (err) {
                    chrome.runtime.lastError = { message: String(err) };
                    cb?.();
                    chrome.runtime.lastError = null;
                    return;
                }
                removedTabs.push(tabId);
                tabsMap.delete(tabId);
                cb?.();
            },
            query: async () => [...tabsMap.values()],
            onActivated: { addListener: (fn) => listeners.onActivated.push(fn) },
            onUpdated: { addListener: (fn) => listeners.onUpdated.push(fn) },
            onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) }
        },
        cookies: {
            getAllCookieStores: async () => [{ id: "0", tabIds: [testSourceTab.id] }],
            get: ({ name }, cb) => {
                const value = { aupd_token: "synthetic", profile_id: profile.profileId, aid: profile.academicYearId }[name];
                cb(value ? { value, storeId: "0" } : null);
            }
        },
        sidePanel: {
            setPanelBehavior: async () => {}
        }
    };

    return {
        chrome,
        localStore,
        sessionStore,
        tabsMap,
        createdTabs,
        removedTabs,
        createdAlarms,
        clearedAlarms,
        sentMessages,
        listeners
    };
}

function loadBackground(mockOpts = {}) {
    const env = createMockChrome(mockOpts);
    const activeIntervals = [];
    const activeTimeouts = [];
    const warnings = [];

    const sandbox = {
        chrome: env.chrome,
        crypto,
        URL,
        console: {
            log: () => {},
            error: (...args) => console.error(...args),
            warn: (...args) => warnings.push(args)
        },
        Date: mockOpts.clock || Date,
        Map,
        Set,
        Promise,
        setInterval: (fn, ms) => {
            const id = setInterval(fn, ms);
            activeIntervals.push(id);
            return id;
        },
        clearInterval: (id) => clearInterval(id),
        setTimeout: (fn, ms) => {
            const id = setTimeout(fn, ms);
            activeTimeouts.push(id);
            return id;
        },
        clearTimeout: (id) => clearTimeout(id)
    };
    sandbox.globalThis = sandbox;

    vm.createContext(sandbox);
    sandbox.importScripts = name => {
        assert.ok(["js/subject-context.js", "js/private-storage.js"].includes(name));
        vm.runInContext(fs.readFileSync(path.resolve(__dirname, "..", "app", name), "utf8"), sandbox, { filename: name });
    };
    vm.runInContext(BACKGROUND_SOURCE, sandbox, { filename: "background.js" });

    function dispatchMessage(msg) {
        return new Promise((resolve) => {
            const handler = env.listeners.onMessage[0];
            let settled = false;
            const done = (res) => {
                if (!settled) {
                    settled = true;
                    resolve(res);
                }
            };
            const starting = msg.action === "lessons_run:start";
            const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow" }).format(new sandbox.Date());
            const now = sandbox.Date.now();
            const payload = starting ? {
                ...msg,
                queue: msg.queue?.map(lesson => ({
                    scheduledStartAt: now - 60_000, scheduledEndAt: now + 3_600_000, ...lesson
                })),
                profileContext: testProfile,
                scheduleDate: day
            } : { windowId: 7, ...msg };
            const sender = starting ? { tab: testSourceTab, frameId: 0 } : {};
            const isAsync = handler(payload, sender, done);
            if (!isAsync) done(undefined);
        });
    }

    function cleanup() {
        for (const id of activeIntervals) clearInterval(id);
        for (const id of activeTimeouts) clearTimeout(id);
    }

    return { sandbox, env, warnings, dispatchMessage, cleanup };
}

async function runTest(name, fn) {
    try {
        await fn();
        console.log(`PASS: ${name}`);
    } catch (err) {
        console.error(`FAIL: ${name}`);
        console.error(err);
        process.exitCode = 1;
    }
}

async function main() {
    await runTest("MA-LESSON-001: запуск по московскому расписанию, восстановление и отчёт", async () => {
        let now = Date.parse("2026-12-07T21:15:00Z");
        class Clock extends Date {
            constructor(...args) { super(...(args.length ? args : [now])); }
            static now() { return now; }
        }
        const firstStart = Date.parse("2026-12-08T01:00:00+03:00");
        const secondStart = Date.parse("2026-12-08T19:00:00+03:00");
        const lesson = (id, times) => ({
            id, displayTitle: id, launchUrl: "https://uchebnik.mos.ru/composer3/lesson/99001/management", ...times
        });
        let ctx = loadBackground({ clock: Clock, onCreateTab: () => { now += 1; } });
        const state = () => ctx.dispatchMessage({ action: "lessons_run:state" });
        const tick = () => vm.runInContext("tickLessonsRun()", ctx.sandbox);
        const restart = (browserRestart = false, profile = testProfile) => {
            const initialLocal = Object.fromEntries(ctx.env.localStore);
            const initialSession = browserRestart ? null : Object.fromEntries(ctx.env.sessionStore);
            ctx.cleanup();
            ctx = loadBackground({ clock: Clock, initialLocal, initialSession, profile });
        };
        try {
            const started = await ctx.dispatchMessage({ action: "lessons_run:start", queue: [
                lesson("unknown", { scheduledStartAt: null, scheduledEndAt: null }),
                lesson("past", { scheduledStartAt: now - 240_000, scheduledEndAt: now - 60_000 }),
                lesson("first", { startTime: "01:00", endTime: "01:45", scheduledStartAt: null, scheduledEndAt: null }),
                lesson("second", { scheduledStartAt: secondStart, scheduledEndAt: secondStart + 2_700_000 })
            ] });
            assert.equal(started.state.waitUntil, firstStart);
            assert.equal(started.state.stageLabel, "Ожидание начала урока");
            assert.match(started.state.counterText, /01:00 \(МСК\).*45:00/);
            assert.equal(started.state.lessonEndsAt, null);
            assert.equal(started.state.canOpenOnScreen, false);
            assert.equal(ctx.env.createdTabs.length, 0);
            assert.equal((await ctx.dispatchMessage({ action: "lessons_run:open_screen" })).ok, false);
            assert.ok(ctx.env.createdAlarms.some(alarm => alarm.info.when === firstStart));
            assert.equal(vm.runInContext("lessonsRunIntervalMs", ctx.sandbox), 15000);
            now = firstStart - 60000;
            await tick();
            assert.equal(vm.runInContext("lessonsRunIntervalMs", ctx.sandbox), 1000);
            assert.equal(ctx.env.createdTabs.length, 0);

            await ctx.dispatchMessage({ action: "lessons_run:pause" });
            now = firstStart + 1000;
            await tick();
            assert.equal(ctx.env.createdTabs.length, 0);
            const resumed = await ctx.dispatchMessage({ action: "lessons_run:resume" });
            assert.equal(resumed.state.remainingSec, 600);
            assert.equal(resumed.state.lessonEndsAt, now + 600_000);
            assert.equal(ctx.env.createdTabs.length, 1);
            now += 600_000;
            await tick();
            assert.equal((await state()).state.waitUntil, secondStart);
            assert.match((await state()).state.counterText, /19:00 \(МСК\).*1069:59/);
            assert.equal(ctx.env.createdTabs.length, 1);

            now += 3_600_000;
            restart();
            assert.equal((await state()).state.waitUntil, secondStart);
            assert.equal(ctx.env.createdTabs.length, 0);
            restart(true);
            assert.equal((await state()).state.status, "awaiting_resume");
            now = secondStart - 1000;
            assert.equal((await ctx.dispatchMessage({ action: "lessons_run:resume" })).state.waitUntil, secondStart);
            assert.equal(ctx.env.createdTabs.length, 0);
            now = secondStart;
            await tick();
            await tick();
            assert.equal(ctx.env.createdTabs.length, 1);
            assert.equal((await state()).state.lessonStartedAt, secondStart);
            now += 600_000;
            await tick();
            assert.equal((await state()).active, false);
            const [report] = ctx.env.localStore.get("reportHistory");
            assert.deepEqual(Array.from(report.lessons, item => item.technicalResult),
                ["skipped", "skipped", "timer_completed", "timer_completed"]);
        } finally {
            ctx.cleanup();
        }
    });

    await runTest("MA-LESSON-001: смена дня или профиля блокирует ожидающий запуск", async () => {
        let now = Date.parse("2026-12-08T09:00:00+03:00");
        class Clock extends Date {
            constructor(...args) { super(...(args.length ? args : [now])); }
            static now() { return now; }
        }
        const initialTime = now;
        for (const change of ["day", "profile"]) {
            now = initialTime;
            const source = loadBackground({ clock: Clock });
            const start = await source.dispatchMessage({ action: "lessons_run:start", queue: [{
                id: "waiting", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/99001/management",
                scheduledStartAt: now + 60_000, scheduledEndAt: now + 3_600_000
            }] });
            assert.equal(start.state.waitUntil, now + 60_000);
            const initialLocal = Object.fromEntries(source.env.localStore);
            const initialSession = Object.fromEntries(source.env.sessionStore);
            source.cleanup();
            now += change === "day" ? 86_400_000 : 60_000;
            const ctx = loadBackground({ clock: Clock, initialLocal, initialSession,
                profile: change === "profile" ? { ...testProfile, profileId: "902" } : testProfile });
            try {
                await vm.runInContext("tickLessonsRun()", ctx.sandbox).catch(error => {
                    assert.equal(error.code, "SCHEDULE_DAY_CHANGED");
                });
                assert.equal(ctx.env.createdTabs.length, 0);
                assert.equal(ctx.env.localStore.has("meshLessonsRunState"), false);
            } finally {
                ctx.cleanup();
            }
        }
    });

    // 1. Штатное завершение элемента очереди
    await runTest("1. Штатное завершение элемента очереди (launchOpened + timerCompleted)", async () => {
        const ctx = loadBackground();
        try {
            const startRes = await ctx.dispatchMessage({
                action: "lessons_run:start",
                queue: [
                    { id: "l1", displayTitle: "9-А · Информатика", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/101/management" },
                    { id: "l2", displayTitle: "9-Б · Информатика", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/102/management" }
                ]
            });
            assert.equal(startRes.ok, true);
            assert.equal(startRes.state.queue[0].state, "running");
            assert.equal(startRes.state.queue[0].launchOpened, true);
            assert.equal(startRes.state.queue[0].timerCompleted, false);

            const st = ctx.env.localStore.get("meshLessonsRunState");
            st.lessonEndsAt = Date.now() - 1000;
            ctx.env.localStore.set("meshLessonsRunState", st);

            await ctx.sandbox.tickLessonsRun({ allowBgTab: true });
            const nextSt = ctx.env.localStore.get("meshLessonsRunState");
            assert.equal(nextSt.currentIndex, 1);
            assert.equal(nextSt.completedCount, 1);
            assert.equal(nextSt.queue[0].state, "timer_completed");
            assert.equal(nextSt.queue[0].timerCompleted, true);
            assert.equal(nextSt.queue[1].state, "running");
            assert.equal(nextSt.queue[1].launchOpened, true);
        } finally {
            ctx.cleanup();
        }
    });

    // 2. Ошибка открытия первого и промежуточного элементов
    await runTest("2. Ошибка открытия первого и промежуточного элементов (open_failed, без ложного завершения)", async () => {
        const ctx = loadBackground({
            createTabError: (opts) => (opts.url.includes("/202/") ? "TABS_CREATE_FAILED" : null)
        });
        try {
            const startRes = await ctx.dispatchMessage({
                action: "lessons_run:start",
                queue: [
                    { id: "l1", displayTitle: "10-А", launchUrl: "https://evil.example/composer3/lesson/201/management" },
                    { id: "l2", displayTitle: "10-Б", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/202/management" },
                    { id: "l3", displayTitle: "10-В", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/203/management" },
                    { id: "l4", displayTitle: "10-Г", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/204/management" }
                ]
            });
            assert.equal(startRes.ok, true);
            assert.equal(startRes.state.currentIndex, 2);
            assert.equal(startRes.state.queue[0].state, "open_failed");
            assert.equal(startRes.state.queue[0].launchOpened, false);
            assert.equal(startRes.state.queue[1].state, "open_failed");
            assert.equal(startRes.state.queue[1].launchOpened, false);

            // Завершаем l3 -> l4 должен открыться, а не завершаться задним числом
            const st = ctx.env.localStore.get("meshLessonsRunState");
            st.lessonEndsAt = Date.now() - 1000;
            ctx.env.localStore.set("meshLessonsRunState", st);

            await ctx.sandbox.tickLessonsRun({ allowBgTab: true });
            const after = ctx.env.localStore.get("meshLessonsRunState");
            assert.equal(after.currentIndex, 3);
            assert.equal(after.completedCount, 1);
            assert.equal(after.queue[2].state, "timer_completed");
            assert.equal(after.queue[3].state, "running");
            assert.equal(after.queue[3].launchOpened, true);
        } finally {
            ctx.cleanup();
        }
    });

    // 3. Перезапуск Service Worker во время таймера
    await runTest("3. Перезапуск Service Worker во время таймера восстанавливает состояние без повторного открытия вкладки", async () => {
        const now = Date.now();
        const initialLocal = {
            meshLessonsRunState: {
                owner: testOwner,
                runId: "run_sw_mid",
                revision: 2,
                createdAt: now - 30000,
                updatedAt: now - 1000,
                status: "running",
                paused: false,
                completedCount: 0,
                currentIndex: 0,
                durationSec: 600,
                remainingSec: 570,
                lessonStartedAt: now - 30000,
                lessonEndsAt: now + 570000,
                bgTabOpenedForIndex: 0,
                queue: [
                    {
                        id: "l1",
                        displayTitle: "11-А",
                        launchUrl: "https://uchebnik.mos.ru/composer3/lesson/301/management",
                        state: "running",
                        launchOpened: true,
                        timerCompleted: false,
                        openFailed: false
                    },
                    {
                        id: "l2",
                        displayTitle: "11-Б",
                        launchUrl: "https://uchebnik.mos.ru/composer3/lesson/302/management",
                        state: "pending",
                        launchOpened: false,
                        timerCompleted: false,
                        openFailed: false
                    }
                ]
            }
        };

        const ctx = loadBackground({ initialLocal });
        try {
            const stateRes = await ctx.dispatchMessage({ action: "lessons_run:state" });
            assert.equal(stateRes.ok, true);
            assert.equal(stateRes.active, true);
            assert.equal(stateRes.state.currentIndex, 0);
            assert.equal(stateRes.state.status, "running");
            assert.equal(ctx.env.createdTabs.length, 0);
        } finally {
            ctx.cleanup();
        }
    });

    // 4. R-019: Сохранение opening, runId, currentIndex и revision ДО вызова chrome.tabs.create + восстановление
    await runTest("4. R-019: opening, runId, currentIndex и revision сохраняются ДО chrome.tabs.create, а прерывание переводит в interrupted_unknown", async () => {
        const observedBeforeCreate = [];
        const ctx = loadBackground({
            onCreateTab: (_opts, storedState) => {
                observedBeforeCreate.push(storedState);
            }
        });
        try {
            const startRes = await ctx.dispatchMessage({
                action: "lessons_run:start",
                queue: [
                    { id: "l1", displayTitle: "7-А", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/401/management" },
                    { id: "l2", displayTitle: "7-Б", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/402/management" }
                ]
            });
            assert.equal(startRes.ok, true);
            assert.equal(observedBeforeCreate.length, 1);
            assert.ok(observedBeforeCreate[0].runId);
            assert.equal(observedBeforeCreate[0].currentIndex, 0);
            assert.equal(observedBeforeCreate[0].revision, 1);
            assert.equal(observedBeforeCreate[0].queue[0].state, "opening");
            assert.equal(observedBeforeCreate[0].queue[0].launchOpened, false);

            // Переход очереди также сохраняет opening до tabs.create
            const st = ctx.env.localStore.get("meshLessonsRunState");
            st.lessonEndsAt = Date.now() - 1000;
            ctx.env.localStore.set("meshLessonsRunState", st);
            await ctx.sandbox.tickLessonsRun({ allowBgTab: true });

            assert.equal(observedBeforeCreate.length, 2);
            assert.equal(observedBeforeCreate[1].currentIndex, 1);
            assert.ok(observedBeforeCreate[1].revision > observedBeforeCreate[0].revision);
            assert.equal(observedBeforeCreate[1].queue[1].state, "opening");
            assert.equal(observedBeforeCreate[1].queue[1].launchOpened, false);

            // Восстановление из реально сохранённого opening-снимка после прерывания
            const crashedCtx = loadBackground({
                initialLocal: { meshLessonsRunState: observedBeforeCreate[1] }
            });
            try {
                const stRes = await crashedCtx.dispatchMessage({ action: "lessons_run:state" });
                assert.equal(stRes.ok, true);
                assert.equal(stRes.state.status, "awaiting_resume");
                assert.equal(stRes.state.queue[1].state, "interrupted_unknown");
                assert.equal(stRes.state.queue[1].timerCompleted, false);
                assert.equal(crashedCtx.env.createdTabs.length, 0);
            } finally {
                crashedCtx.cleanup();
            }
        } finally {
            ctx.cleanup();
        }
    });

    // 5. Длительное отсутствие браузера
    await runTest("5. Длительное отсутствие браузера переводит не открытые уроки в skipped без воспроизведения задним числом", async () => {
        const now = Date.now();
        const twoHoursAgo = now - 2 * 60 * 60 * 1000;
        const ctx = loadBackground({
            initialLocal: {
                meshLessonsRunState: {
                    owner: testOwner,
                    runId: "run_long_absence",
                    revision: 3,
                    createdAt: twoHoursAgo,
                    updatedAt: twoHoursAgo,
                    status: "running",
                    paused: false,
                    completedCount: 1,
                    currentIndex: 1,
                    durationSec: 600,
                    remainingSec: 300,
                    lessonStartedAt: twoHoursAgo,
                    lessonEndsAt: twoHoursAgo + 300000,
                    queue: [
                        {
                            id: "l1",
                            displayTitle: "8-А",
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/501/management",
                            state: "timer_completed",
                            launchOpened: true,
                            timerCompleted: true,
                            openFailed: false
                        },
                        {
                            id: "l2",
                            displayTitle: "8-Б",
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/502/management",
                            state: "running",
                            launchOpened: true,
                            timerCompleted: false,
                            openFailed: false
                        },
                        {
                            id: "l3",
                            displayTitle: "8-В",
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/503/management",
                            state: "pending",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        }
                    ]
                }
            }
        });
        try {
            const stRes = await ctx.dispatchMessage({ action: "lessons_run:state" });
            assert.equal(stRes.ok, true);
            assert.equal(stRes.state.status, "awaiting_resume");
            assert.equal(stRes.state.queue[1].state, "interrupted_unknown");
            assert.equal(stRes.state.queue[2].state, "skipped");
            assert.equal(stRes.state.completedCount, 1);
            assert.equal(ctx.env.createdTabs.length, 0);
        } finally {
            ctx.cleanup();
        }
    });

    // 6. Пауза с последующим восстановлением
    await runTest("6. Пауза с последующим возобновлением сохраняет оставшееся время и переводит элемент в running", async () => {
        const ctx = loadBackground();
        try {
            await ctx.dispatchMessage({
                action: "lessons_run:start",
                queue: [
                    { id: "l1", displayTitle: "9-А", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/601/management" }
                ]
            });

            const pauseRes = await ctx.dispatchMessage({ action: "lessons_run:pause" });
            assert.equal(pauseRes.ok, true);
            assert.equal(pauseRes.state.status, "paused");
            assert.equal(pauseRes.state.paused, true);
            assert.equal(pauseRes.state.queue[0].state, "paused");

            const resumeRes = await ctx.dispatchMessage({ action: "lessons_run:resume" });
            assert.equal(resumeRes.ok, true);
            assert.equal(resumeRes.state.status, "running");
            assert.equal(resumeRes.state.paused, false);
            assert.equal(resumeRes.state.queue[0].state, "running");
            assert.ok(resumeRes.state.remainingSec > 0);
        } finally {
            ctx.cleanup();
        }
    });

    // 7. Остановка очереди и повторный запрос остановки
    await runTest("7. Остановка очереди финализирует отчёт, повторный stop идемпотентен", async () => {
        const ctx = loadBackground();
        try {
            await ctx.dispatchMessage({
                action: "lessons_run:start",
                queue: [
                    { id: "l1", displayTitle: "9-А", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/701/management" },
                    { id: "l2", displayTitle: "9-Б", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/702/management" }
                ]
            });

            const stop1 = await ctx.dispatchMessage({ action: "lessons_run:stop" });
            assert.equal(stop1.ok, true);
            assert.ok(stop1.reportId);

            const stop2 = await ctx.dispatchMessage({ action: "lessons_run:stop" });
            assert.equal(stop2.ok, true);
            assert.equal(stop2.alreadyStopped, true);

            const history = ctx.env.localStore.get("reportHistory");
            assert.equal(history.length, 1);
            assert.equal(history[0].finalized, true);
            assert.equal(history[0].stopped, true);
        } finally {
            ctx.cleanup();
        }
    });

    // 8. R-020: Миграция старого формата состояния без превращения legacy completedCount в подтверждённый результат
    await runTest("8. R-020: миграция legacy completedCount/completed переводит элемент в interrupted_unknown с legacy_unknown", async () => {
        const now = Date.now();
        const ctx = loadBackground({
            initialLocal: {
                meshLessonsRunState: {
                    owner: testOwner,
                    runId: "run_legacy_v1",
                    status: "running",
                    paused: true,
                    completedCount: 1,
                    currentIndex: 1,
                    durationSec: 600,
                    remainingSec: 400,
                    updatedAt: now - 5000,
                    queue: [
                        { id: "l1", displayTitle: "6-А", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/801/management" },
                        { id: "l2", displayTitle: "6-Б", completed: true, launchUrl: "https://uchebnik.mos.ru/composer3/lesson/802/management" },
                        { id: "l3", displayTitle: "6-В", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/803/management" }
                    ]
                }
            }
        });
        try {
            const migrated = await ctx.sandbox.readLessonsRunState();
            assert.equal(migrated.completedCount, 0);
            assert.equal(migrated.queue[0].launchOpened, false);
            assert.equal(migrated.queue[0].timerCompleted, false);
            assert.equal(migrated.queue[0].state, "interrupted_unknown");
            assert.equal(migrated.queue[0].legacyUnknown, true);
            assert.equal(migrated.queue[0].interruptedReason, "legacy_unknown");

            assert.equal(migrated.queue[1].launchOpened, false);
            assert.equal(migrated.queue[1].timerCompleted, false);
            assert.equal(migrated.queue[1].state, "interrupted_unknown");
            assert.equal(migrated.queue[1].legacyUnknown, true);

            assert.equal(migrated.queue[2].launchOpened, false);
            assert.equal(migrated.queue[2].timerCompleted, false);
            assert.equal(migrated.queue[2].state, "pending");
        } finally {
            ctx.cleanup();
        }
    });

    // 9. Исчерпание попыток закрытия вкладки
    await runTest("9. Исчерпание попыток закрытия вкладки пишет console.warn с техническими идентификаторами", async () => {
        const now = Date.now();
        const sessionId = "sess_exhaust";
        const ctx = loadBackground({
            initialSession: { meshBrowserSessionId: sessionId },
            initialTabs: [
                { id: 909, active: false, url: "https://uchebnik.mos.ru/composer3/lesson/909/management" }
            ],
            initialLocal: {
                meshLessonsPendingCloseTabs: [
                    {
                        tabId: 909,
                        browserSessionId: sessionId,
                        runId: "run_close_warn",
                        lessonId: "lesson_42",
                        expectedOrigin: "https://uchebnik.mos.ru",
                        expectedPathPrefix: "/composer3/lesson/",
                        expectedMaterialSegment: "909",
                        closeAt: now - 500,
                        retryCount: 3 // MAX_TAB_CLOSE_RETRIES = 3 -> следующий отказ исчерпывает попытки
                    }
                ]
            },
            removeTabError: "Locked by modal"
        });
        try {
            await ctx.sandbox.cleanupDueBackgroundTabs({ now });
            assert.equal(ctx.env.localStore.has("meshLessonsPendingCloseTabs"), false);
            assert.equal(ctx.warnings.length, 1);
            const [prefix, meta] = ctx.warnings[0];
            assert.ok(String(prefix).includes("MA-002C"));
            assert.equal(meta.tabId, 909);
            assert.equal(meta.runId, "run_close_warn");
            assert.equal(meta.lessonId, "lesson_42");
            assert.equal(meta.errorCode, "TAB_CLOSE_RETRIES_EXHAUSTED");
        } finally {
            ctx.cleanup();
        }
    });

    // 10. Запрос состояния на границе завершения таймера
    await runTest("10. Запрос lessons_run:state на границе завершения таймера не переводит очередь к неоткрытому элементу в running", async () => {
        const now = Date.now();
        const ctx = loadBackground({
            initialLocal: {
                meshLessonsRunState: {
                    owner: testOwner,
                    runId: "run_boundary_tick",
                    revision: 1,
                    createdAt: now - 601000,
                    updatedAt: now - 1000,
                    status: "running",
                    paused: false,
                    completedCount: 0,
                    currentIndex: 0,
                    durationSec: 600,
                    remainingSec: 0,
                    lessonStartedAt: now - 601000,
                    lessonEndsAt: now - 1000,
                    bgTabOpenedForIndex: 0,
                    queue: [
                        {
                            id: "l1",
                            displayTitle: "11-А",
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1001/management",
                            state: "running",
                            launchOpened: true,
                            timerCompleted: false,
                            openFailed: false
                        },
                        {
                            id: "l2",
                            displayTitle: "11-Б",
                            scheduledStartAt: now - 60_000,
                            scheduledEndAt: now + 3_600_000,
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1002/management",
                            state: "pending",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        }
                    ]
                }
            }
        });
        try {
            const stRes = await ctx.dispatchMessage({ action: "lessons_run:state" });
            assert.equal(stRes.ok, true);
            assert.equal(stRes.state.currentIndex, 0);
            assert.equal(stRes.state.queue[0].timerCompleted, true);
            assert.equal(stRes.state.queue[0].state, "timer_completed");
            assert.equal(stRes.state.queue[1].state, "pending");
            assert.equal(stRes.state.queue[1].launchOpened, false);
            assert.equal(ctx.env.createdTabs.length, 0);
        } finally {
            ctx.cleanup();
        }
    });

    // 11. R-021: Длительное отсутствие -> awaiting_resume -> resume не переоткрывает skipped и сохраняет interrupted_unknown
    await runTest("11. R-021: длительное отсутствие -> awaiting_resume -> resume не переоткрывает skipped и сохраняет interrupted_unknown", async () => {
        const now = Date.now();
        const twoHoursAgo = now - 2 * 60 * 60 * 1000;
        const ctx = loadBackground({
            initialLocal: {
                meshLessonsRunState: {
                    owner: testOwner,
                    runId: "run_r021",
                    revision: 2,
                    createdAt: twoHoursAgo,
                    updatedAt: twoHoursAgo,
                    status: "running",
                    paused: false,
                    currentIndex: 0,
                    durationSec: 600,
                    remainingSec: 300,
                    lessonStartedAt: twoHoursAgo,
                    lessonEndsAt: twoHoursAgo + 300000,
                    queue: [
                        {
                            id: "l1",
                            displayTitle: "8-А",
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1101/management",
                            state: "running",
                            launchOpened: true,
                            timerCompleted: false,
                            openFailed: false
                        },
                        {
                            id: "l2",
                            displayTitle: "8-Б (просрочен)",
                            endsAt: now - 60000,
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1102/management",
                            state: "pending",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        },
                        {
                            id: "l3",
                            displayTitle: "8-В (будущий)",
                            scheduledStartAt: now - 60000,
                            endsAt: now + 3600000,
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1103/management",
                            state: "pending",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        }
                    ]
                }
            }
        });
        try {
            const stRes = await ctx.dispatchMessage({ action: "lessons_run:state" });
            assert.equal(stRes.state.status, "awaiting_resume");
            assert.equal(stRes.state.queue[0].state, "interrupted_unknown");
            assert.equal(stRes.state.queue[1].state, "skipped");
            assert.equal(stRes.state.queue[2].state, "pending");

            const resumeRes = await ctx.dispatchMessage({ action: "lessons_run:resume" });
            assert.equal(resumeRes.ok, true);
            assert.equal(resumeRes.state.status, "running");
            assert.equal(resumeRes.state.currentIndex, 2);
            // interrupted_unknown не уничтожен, skipped не переоткрыт
            assert.equal(resumeRes.state.queue[0].state, "interrupted_unknown");
            assert.equal(resumeRes.state.queue[1].state, "skipped");
            assert.equal(resumeRes.state.queue[2].state, "running");
            assert.equal(ctx.env.createdTabs.length, 1);
            assert.ok(ctx.env.createdTabs[0].url.includes("/1103/"));
        } finally {
            ctx.cleanup();
        }
    });

    // 12. R-022: Смена сессии браузера переводит в awaiting_resume, будущие уроки в pending, без фиктивного старта таймера
    await runTest("12. R-022: смена browserSessionId переводит в awaiting_resume, а advanceLessonsQueue не ставит фиктивный старт в прошлом", async () => {
        const now = Date.now();
        const ctx = loadBackground({
            initialSession: { meshBrowserSessionId: "sess_new_browser" },
            initialLocal: {
                meshLessonsRunState: {
                    owner: testOwner,
                    runId: "run_r022",
                    browserSessionId: "sess_old_browser",
                    revision: 2,
                    createdAt: now - 10000,
                    updatedAt: now - 5000, // короткий интервал, но другая сессия браузера
                    status: "running",
                    paused: false,
                    currentIndex: 0,
                    durationSec: 600,
                    remainingSec: 590,
                    lessonStartedAt: now - 10000,
                    lessonEndsAt: now + 590000,
                    queue: [
                        {
                            id: "l1",
                            displayTitle: "10-А",
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1201/management",
                            state: "running",
                            launchOpened: true,
                            timerCompleted: false,
                            openFailed: false
                        },
                        {
                            id: "l2",
                            displayTitle: "10-Б (будущий)",
                            scheduledStartAt: now - 60000,
                            endsAt: now + 3600000,
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1202/management",
                            state: "pending",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        }
                    ]
                }
            }
        });
        try {
            const stRes = await ctx.dispatchMessage({ action: "lessons_run:state" });
            assert.equal(stRes.state.status, "awaiting_resume");
            assert.equal(stRes.state.queue[0].state, "interrupted_unknown");
            assert.equal(stRes.state.queue[1].state, "pending");

            // Проверяем фактическое время старта нового таймера при advanceLessonsQueue (не в прошлом)
            const beforeAdvance = Date.now();
            const pastEndsAt = beforeAdvance - 20 * 60 * 1000;
            const advState = await ctx.sandbox.advanceLessonsQueue({
                runId: "run_r022_timer",
                owner: testOwner,
                revision: 1,
                createdAt: pastEndsAt,
                updatedAt: pastEndsAt,
                status: "running",
                paused: false,
                currentIndex: 0,
                durationSec: 600,
                lessonStartedAt: pastEndsAt - 600000,
                lessonEndsAt: pastEndsAt,
                bgTabOpenedForIndex: 0,
                queue: [
                    {
                        id: "a1",
                        displayTitle: "10-А",
                        launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1211/management",
                        state: "running",
                        launchOpened: true,
                        timerCompleted: false,
                        openFailed: false
                    },
                    {
                        id: "a2",
                        displayTitle: "10-Б",
                        scheduledStartAt: beforeAdvance - 60000,
                        scheduledEndAt: beforeAdvance + 3600000,
                        launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1212/management",
                        state: "pending",
                        launchOpened: false,
                        timerCompleted: false,
                        openFailed: false
                    }
                ]
            }, beforeAdvance, { allowBgTab: true });

            assert.ok(advState);
            assert.equal(advState.currentIndex, 1);
            assert.ok(advState.lessonStartedAt >= beforeAdvance && advState.lessonStartedAt <= Date.now());
            assert.equal(advState.lessonEndsAt, advState.lessonStartedAt + 600 * 1000);
        } finally {
            ctx.cleanup();
        }
    });

    // 13. R-023: Сообщение финализации при нулевом результате не рапортует об успешном завершении
    await runTest("13. R-023: finishEntireRun при 0 проведённых уроков отправляет честное сообщение без ложного успеха", async () => {
        const now = Date.now();
        const ctx = loadBackground({
            initialLocal: {
                meshLessonsRunState: {
                    owner: testOwner,
                    runId: "run_r023",
                    revision: 2,
                    createdAt: now - 5000,
                    updatedAt: now - 1000,
                    status: "awaiting_resume",
                    paused: true,
                    currentIndex: 0,
                    durationSec: 600,
                    remainingSec: 600,
                    queue: [
                        {
                            id: "l1",
                            displayTitle: "11-А",
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1301/management",
                            state: "interrupted_unknown",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        },
                        {
                            id: "l2",
                            displayTitle: "11-Б",
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1302/management",
                            state: "skipped",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        }
                    ]
                }
            }
        });
        try {
            const resumeRes = await ctx.dispatchMessage({ action: "lessons_run:resume" });
            assert.equal(resumeRes.ok, true);
            assert.equal(resumeRes.active, false);

            const finishMsg = ctx.env.sentMessages.find((m) => m && m.type === "finish");
            assert.ok(finishMsg);
            assert.equal(finishMsg.title, "Запуск завершён без подтверждённых таймеров");
            assert.ok(finishMsg.summary.includes("0 из 2"));
            assert.equal(finishMsg.isError, true);
        } finally {
            ctx.cleanup();
        }
    });

    // 14. R-022: Восстановление очереди на следующий календарный день (вчерашние HH:MM считаются просроченными)
    await runTest("14. R-022: восстановление очереди на следующий календарный день помечает вчерашние уроки skipped", async () => {
        const now = Date.now();
        const yesterday = now - 24 * 60 * 60 * 1000;
        const ctx = loadBackground({
            initialLocal: {
                meshLessonsRunState: {
                    owner: testOwner,
                    runId: "run_next_day",
                    revision: 2,
                    createdAt: yesterday,
                    updatedAt: yesterday,
                    status: "running",
                    paused: false,
                    currentIndex: 0,
                    durationSec: 600,
                    remainingSec: 300,
                    lessonStartedAt: yesterday,
                    lessonEndsAt: yesterday + 300000,
                    queue: [
                        {
                            id: "y1",
                            displayTitle: "7-А (вчера)",
                            endTime: "23:55",
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1401/management",
                            state: "running",
                            launchOpened: true,
                            timerCompleted: false,
                            openFailed: false
                        },
                        {
                            id: "y2",
                            displayTitle: "7-Б (вчера, поздний HH:MM)",
                            endTime: "23:59",
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1402/management",
                            state: "pending",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        }
                    ]
                }
            }
        });
        try {
            const stRes = await ctx.dispatchMessage({ action: "lessons_run:state" });
            assert.equal(stRes.ok, true);
            assert.equal(stRes.state.status, "awaiting_resume");
            assert.equal(stRes.state.queue[0].state, "interrupted_unknown");
            assert.equal(stRes.state.queue[1].state, "skipped");
            assert.equal(ctx.env.createdTabs.length, 0);
        } finally {
            ctx.cleanup();
        }
    });

    // 15. R-022: Возобновление после длительной паузы
    await runTest("15. R-022: возобновление после длительной паузы пропускает просроченные уроки и открывает только актуальный", async () => {
        const now = Date.now();
        const twoHoursAgo = now - 2 * 60 * 60 * 1000;
        const ctx = loadBackground({
            initialLocal: {
                meshLessonsRunState: {
                    owner: testOwner,
                    runId: "run_long_pause",
                    revision: 3,
                    createdAt: twoHoursAgo,
                    updatedAt: twoHoursAgo,
                    status: "paused",
                    paused: true,
                    currentIndex: 0,
                    durationSec: 600,
                    remainingSec: 400,
                    queue: [
                        {
                            id: "p1",
                            displayTitle: "9-А (на паузе, просрочен)",
                            scheduledEndAt: now - 3600000,
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1501/management",
                            state: "paused",
                            launchOpened: true,
                            timerCompleted: false,
                            openFailed: false
                        },
                        {
                            id: "p2",
                            displayTitle: "9-Б (просрочен во время паузы)",
                            scheduledEndAt: now - 60000,
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1502/management",
                            state: "pending",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        },
                        {
                            id: "p3",
                            displayTitle: "9-В (актуальный)",
                            scheduledStartAt: now - 60000,
                            scheduledEndAt: now + 3600000,
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1503/management",
                            state: "pending",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        }
                    ]
                }
            }
        });
        try {
            const beforeResume = Date.now();
            const resumeRes = await ctx.dispatchMessage({ action: "lessons_run:resume" });
            assert.equal(resumeRes.ok, true);
            assert.equal(resumeRes.state.status, "running");
            assert.equal(resumeRes.state.currentIndex, 2);
            assert.equal(resumeRes.state.queue[0].state, "interrupted_unknown");
            assert.equal(resumeRes.state.queue[1].state, "skipped");
            assert.equal(resumeRes.state.queue[2].state, "running");
            // R-024: новый элемент стартует с полным таймером 600с, не наследуя remainingSec=400
            assert.equal(resumeRes.state.remainingSec, 600);
            assert.ok(resumeRes.state.lessonStartedAt >= beforeResume);
            assert.equal(resumeRes.state.lessonEndsAt, resumeRes.state.lessonStartedAt + 600 * 1000);
            assert.equal(ctx.env.createdTabs.length, 1);
            assert.ok(ctx.env.createdTabs[0].url.includes("/1503/"));
        } finally {
            ctx.cleanup();
        }
    });

    // 16. R-020: Финализация legacy-состояния без подтверждённых результатов
    await runTest("16. R-020: финализация legacy-состояния не засчитывает legacy_unknown как успешный урок в отчёте", async () => {
        const ctx = loadBackground();
        try {
            const legacyState = {
                runId: "run_legacy_report",
                revision: 2,
                status: "running",
                completedCount: 2,
                queue: [
                    { id: "lg1", displayTitle: "6-А", launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1601/management" },
                    { id: "lg2", displayTitle: "6-Б", completed: true, launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1602/management" }
                ]
            };
            await ctx.sandbox.saveLessonsReport(legacyState, { completedCount: 2, stopped: true, finalized: true });
            const history = ctx.env.localStore.get("reportHistory");
            assert.equal(history.length, 1);
            assert.equal(history[0].summaryStats.timerCompleted, 0);
            assert.equal(history[0].summaryStats.legacyUnknown, 2);
            assert.equal(history[0].lessons[0].technicalResult, "legacy_unknown");
            assert.equal(history[0].lessons[0].launchOpened, null);
            assert.equal(history[0].lessons[0].timerCompleted, null);
            assert.equal(history[0].lessons[0].legacyUnknown, true);
            assert.notEqual(history[0].lessons[0].status, "Проведён");
            assert.equal(history[0].lessons[1].technicalResult, "legacy_unknown");
            assert.equal(history[0].lessons[1].launchOpened, null);
            assert.equal(history[0].lessons[1].timerCompleted, null);
            assert.equal(history[0].lessons[1].legacyUnknown, true);
            assert.notEqual(history[0].lessons[1].status, "Проведён");
        } finally {
            ctx.cleanup();
        }
    });

    // 17. Восстановление перед resume: сбойный opening не переоткрывается повторно
    await runTest("17. resume после сбоя в состоянии opening переводит элемент в interrupted_unknown и не открывает его повторно", async () => {
        const now = Date.now();
        const ctx = loadBackground({
            initialLocal: {
                meshLessonsRunState: {
                    owner: testOwner,
                    runId: "run_resume_opening_crash",
                    revision: 2,
                    createdAt: now - 5000,
                    updatedAt: now - 1000,
                    status: "running",
                    paused: false,
                    currentIndex: 0,
                    durationSec: 600,
                    remainingSec: 600,
                    queue: [
                        {
                            id: "op1",
                            displayTitle: "8-А (сбой в opening)",
                            scheduledStartAt: now - 60000,
                            scheduledEndAt: now + 3600000,
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1701/management",
                            state: "opening",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        },
                        {
                            id: "op2",
                            displayTitle: "8-Б (следующий)",
                            scheduledStartAt: now - 60000,
                            scheduledEndAt: now + 7200000,
                            launchUrl: "https://uchebnik.mos.ru/composer3/lesson/1702/management",
                            state: "pending",
                            launchOpened: false,
                            timerCompleted: false,
                            openFailed: false
                        }
                    ]
                }
            }
        });
        try {
            const resumeRes = await ctx.dispatchMessage({ action: "lessons_run:resume" });
            assert.equal(resumeRes.ok, true);
            assert.equal(resumeRes.state.currentIndex, 1);
            assert.equal(resumeRes.state.queue[0].state, "interrupted_unknown");
            assert.equal(resumeRes.state.queue[1].state, "running");
            assert.equal(ctx.env.createdTabs.length, 1);
            assert.ok(ctx.env.createdTabs[0].url.includes("/1702/"));
        } finally {
            ctx.cleanup();
        }
    });

    if (!process.exitCode) {
        console.log("\nALL MA-002C TESTS PASSED");
    }
}

main();