importScripts("js/subject-context.js");
importScripts("js/private-storage.js");

const LESSONS_RUN_STORAGE_KEY = "meshLessonsRunState";
const LESSONS_RUN_ALARM_NAME = "meshLessonsRunTick";
const LESSONS_START_ALARM_NAME = "meshLessonsScheduledStart";
const LESSONS_CLOSE_TABS_STORAGE_KEY = "meshLessonsPendingCloseTabs";
const LESSONS_CLOSE_TABS_ALARM_NAME = "meshLessonsCloseTabs";
const BROWSER_SESSION_STORAGE_KEY = "meshBrowserSessionId";
const LESSON_TIMER_SECONDS = 10 * 60; // 10 минут
const LESSON_BG_TAB_HOLD_MS = 15000; // 15 сек в фоне, чтобы плеер успел зафиксировать старт
const TAB_CLOSE_RETRY_DELAY_MS = 5000;
const MAX_TAB_CLOSE_RETRIES = 3;
const LONG_ABSENCE_THRESHOLD_MS = 30 * 60 * 1000; // 30 минут — длительное отсутствие браузера/ПК

const LESSON_ITEM_STATES = Object.freeze({
    PENDING: "pending",
    OPENING: "opening",
    RUNNING: "running",
    PAUSED: "paused",
    TIMER_COMPLETED: "timer_completed",
    OPEN_FAILED: "open_failed",
    SKIPPED: "skipped",
    STOPPED: "stopped",
    INTERRUPTED_UNKNOWN: "interrupted_unknown"
});

const TERMINAL_ITEM_STATES = new Set([
    LESSON_ITEM_STATES.TIMER_COMPLETED,
    LESSON_ITEM_STATES.OPEN_FAILED,
    LESSON_ITEM_STATES.SKIPPED,
    LESSON_ITEM_STATES.STOPPED,
    LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN
]);

const RUN_STATUSES = Object.freeze({
    RUNNING: "running",
    PAUSED: "paused",
    AWAITING_RESUME: "awaiting_resume",
    STOPPED: "stopped",
    FAILED: "failed",
    COMPLETED: "completed"
});

const REPORT_HISTORY_STORAGE_KEY = "reportHistory";
const FINALIZED_RUN_IDS_STORAGE_KEY = "meshFinalizedRunIds";
const REPORT_HISTORY_LIMIT = 50;
const FINALIZED_RUN_IDS_LIMIT = 100;
const REPORT_SCHEMA_VERSION = 2;

function isIncognitoStorageContext() {
    return chrome.extension?.inIncognitoContext === true;
}

// The spanning build keeps its previous routing until the split activation gate.
function isSplitSessionMode() {
    return chrome.runtime?.getManifest?.()?.incognito === "split";
}

function tabMatchesWorkerMode(tab) {
    if (!isSplitSessionMode()) return true;
    const mode = chrome.extension?.inIncognitoContext;
    return typeof mode === "boolean" && tab?.incognito === mode;
}

function cookieStoresForTab(stores, tabId) {
    return stores?.filter(store => store.tabIds?.includes(tabId)) || [];
}

function privateStorageUnavailableError(cause) {
    const error = new Error("Private working storage is unavailable");
    error.code = "PRIVATE_STORAGE_UNAVAILABLE";
    if (cause !== undefined) error.cause = cause;
    return error;
}

let privateWorkingStorageInitialization = null;

function ensurePrivateWorkingStorageContext() {
    if (!isIncognitoStorageContext()) return Promise.resolve();
    if (!privateWorkingStorageInitialization) {
        privateWorkingStorageInitialization = (async () => {
            // A worker wake is not a new incognito session, but cannot resume a run.
            await globalThis.MeshPrivateStorage.remove([
                LESSONS_RUN_STORAGE_KEY, LESSONS_CLOSE_TABS_STORAGE_KEY, BROWSER_SESSION_STORAGE_KEY
            ]);
        })().catch(error => {
            privateWorkingStorageInitialization = null;
            throw privateStorageUnavailableError(error);
        });
    }
    return privateWorkingStorageInitialization;
}

function resolveWorkingStorageTarget(key, operation) {
    const incognito = isIncognitoStorageContext();
    const area = incognito
        ? globalThis.MeshPrivateStorage
        : key === BROWSER_SESSION_STORAGE_KEY
            ? chrome.storage?.session
            : chrome.storage?.local;
    if (!area || typeof area[operation] !== "function") {
        if (incognito) throw privateStorageUnavailableError();
        throw new Error("Working storage is unavailable");
    }
    return { area, key };
}

async function readWorkingStorageValues(keys, privateWindowId) {
    await ensurePrivateWorkingStorageContext();
    const result = {};
    const groups = new Map();
    for (const logicalKey of Array.isArray(keys) ? keys : [keys]) {
        const target = resolveWorkingStorageTarget(logicalKey, "get");
        const group = groups.get(target.area) || [];
        group.push({ logicalKey, storageKey: target.key });
        groups.set(target.area, group);
    }

    try {
        for (const [area, entries] of groups) {
            const storageKeys = entries.map(entry => entry.storageKey);
            const selector = storageKeys.length === 1 ? storageKeys[0] : storageKeys;
            const values = isIncognitoStorageContext()
                ? await area.get(selector, privateWindowId) : await area.get(selector);
            for (const entry of entries) {
                if (Object.prototype.hasOwnProperty.call(values || {}, entry.storageKey)) {
                    result[entry.logicalKey] = values[entry.storageKey];
                }
            }
        }
    } catch (error) {
        if (isIncognitoStorageContext()) throw privateStorageUnavailableError(error);
        throw error;
    }
    return result;
}

async function writeWorkingStorageValues(values, privateWindowId) {
    await ensurePrivateWorkingStorageContext();
    const groups = new Map();
    for (const [logicalKey, value] of Object.entries(values || {})) {
        const target = resolveWorkingStorageTarget(logicalKey, "set");
        const group = groups.get(target.area) || {};
        group[target.key] = value;
        groups.set(target.area, group);
    }

    try {
        for (const [area, entries] of groups) {
            if (isIncognitoStorageContext()) await area.set(entries, privateWindowId);
            else await area.set(entries);
        }
    } catch (error) {
        if (isIncognitoStorageContext()) throw privateStorageUnavailableError(error);
        throw error;
    }
}

async function removeWorkingStorageValues(keys, privateWindowId) {
    await ensurePrivateWorkingStorageContext();
    const groups = new Map();
    for (const logicalKey of Array.isArray(keys) ? keys : [keys]) {
        const target = resolveWorkingStorageTarget(logicalKey, "remove");
        const group = groups.get(target.area) || [];
        group.push(target.key);
        groups.set(target.area, group);
    }

    try {
        for (const [area, storageKeys] of groups) {
            const selector = storageKeys.length === 1 ? storageKeys[0] : storageKeys;
            if (isIncognitoStorageContext()) await area.remove(selector, privateWindowId);
            else await area.remove(selector);
        }
    } catch (error) {
        if (isIncognitoStorageContext()) throw privateStorageUnavailableError(error);
        throw error;
    }
}

const REPORT_RESULTS = Object.freeze({
    TIMER_COMPLETED: "timer_completed",
    OPEN_FAILED: "open_failed",
    INTERRUPTED_UNKNOWN: "interrupted_unknown",
    SKIPPED: "skipped",
    LEGACY_UNKNOWN: "legacy_unknown"
});

function resolveScheduleTimestamp(timeStr, referenceMs = Date.now()) {
    if (typeof timeStr !== "string" || !/^\d{1,2}:\d{2}$/.test(timeStr.trim())) {
        return null;
    }
    const [hh, mm] = timeStr.trim().split(":").map(Number);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
        return null;
    }
    const { date } = MeshSubjectContext.getMoscowScheduleTime(referenceMs);
    const time = String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
    return Date.parse(date + "T" + time + ":00+03:00");
}

function isLessonExpiredBySchedule(item, now = Date.now(), referenceMs = null) {
    if (!item || typeof item !== "object") return null;
    const explicitEnd = Number(item.scheduledEndAt ?? item.endsAt);
    if (Number.isFinite(explicitEnd) && explicitEnd > 0) {
        return now >= explicitEnd;
    }
    // R-022: привязываем HH:MM к дате создания очереди (referenceMs), а не к текущему дню now
    if (typeof item.endTime === "string" && /^\d{1,2}:\d{2}$/.test(item.endTime.trim())) {
        const anchor = Number(referenceMs);
        if (Number.isFinite(anchor) && anchor > 0) {
            const ts = resolveScheduleTimestamp(item.endTime, anchor);
            if (ts !== null) return now >= ts;
        }
    }
    return null;
}

function getLessonSlot(item, referenceMs, now, scheduleDate) {
    const start = Number(item.scheduledStartAt ?? item.startsAt ?? resolveScheduleTimestamp(item.startTime, referenceMs));
    const maxTimestamp = Date.UTC(9999, 11, 31, 20, 59, 59, 999);
    const end = Number(item.scheduledEndAt ?? item.endsAt ?? resolveScheduleTimestamp(item.endTime, referenceMs));
    if (start > maxTimestamp || end > maxTimestamp) return { start, timeState: "unverified" };
    if (scheduleDate && Number.isFinite(start) && start > 0 &&
        MeshSubjectContext.getMoscowScheduleTime(start).date !== scheduleDate) {
        return { start, timeState: "unverified" };
    }
    return { start, timeState: MeshSubjectContext.getLessonTimeState({
        scheduledStartAt: start, scheduledEndAt: end
    }, now) };
}

const ALLOWED_SCENARIO_ORIGINS = new Set(["https://uchebnik.mos.ru"]);
const ALLOWED_SCENARIO_PATH_PREFIX = "/composer3/lesson/";

const MOS_SCHOOL_ORIGIN = "https://school.mos.ru";
const MOS_LIB_ORIGIN = "https://uchebnik.mos.ru";

const CONTENT_SCRIPT_FILES = [
    "js/subject-context.js",
    "js/settings.js",
    "js/content-core.js",
    "js/teacher-metrics.js",
    "js/journal-static.js",
    "js/assistants/skills.js",
    "js/assistants/metrics.js",
    "js/assistants/lessons.js",
    "js/assistants/no-homework-read.js",
    "content.js"
];

const pendingContentInjections = new Map();

// MA-003B1: data is scoped to one request, never shared across profiles.
function createSmartPickCache() {
    return { plansByGroup: new Map(), materialsByUuid: new Map(), libSearch: new Map() };
}

function smartPickFailure(reason) {
    return { ok: false, source: "none", reason, scenario: null };
}

async function injectContentScripts(tabId) {
    if (!tabId || !chrome.scripting?.executeScript) return false;
    if (pendingContentInjections.has(tabId)) {
        return pendingContentInjections.get(tabId);
    }

    const promise = (async () => {
        try {
            await chrome.scripting.executeScript({
                target: { tabId },
                files: CONTENT_SCRIPT_FILES
            });
            return true;
        } catch {
            return false;
        } finally {
            pendingContentInjections.delete(tabId);
        }
    })();

    pendingContentInjections.set(tabId, promise);
    return promise;
}

function sendMessageToTabOnce(tabId, payload) {
    return new Promise((resolve) => {
        chrome.tabs.sendMessage(tabId, payload, (res) => {
            if (chrome.runtime.lastError) {
                resolve({ ok: false });
                return;
            }
            resolve({ ok: true, res });
        });
    });
}

let lessonsRunIntervalId = null;
let lessonsRunTickBusy = false;
let runStateLockChain = Promise.resolve();
const lastTabUrlMap = new Map();
const scheduleWindowRevisions = new Map();

function withRunStateLock(fn) {
    const next = runStateLockChain.then(fn, fn);
    runStateLockChain = next.catch(() => {});
    return next;
}

let reportHistoryLockChain = Promise.resolve();

function withReportHistoryLock(fn) {
    const next = reportHistoryLockChain.then(fn, fn);
    reportHistoryLockChain = next.catch(() => {});
    return next;
}

function generateReportId(now = Date.now()) {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return `rep_${now}_${crypto.randomUUID().slice(0, 8)}`;
    }
    return `rep_${now}_${Math.random().toString(36).slice(2, 10)}`;
}

function generateRunId(now = Date.now()) {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return `run_${now}_${crypto.randomUUID().slice(0, 8)}`;
    }
    return `run_${now}_${Math.random().toString(36).slice(2, 10)}`;
}

function nextRevision(state) {
    return (Number(state?.revision) || 0) + 1;
}

function isRunStateActive(state) {
    if (!state) return false;
    return (
        state.status === RUN_STATUSES.RUNNING ||
        state.status === RUN_STATUSES.PAUSED ||
        state.status === RUN_STATUSES.AWAITING_RESUME
    );
}

function formatLessonsCountdown(sec) {
    const safe = Math.max(0, Math.floor(sec));
    const mm = Math.floor(safe / 60);
    const ss = safe % 60;
    return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

function createLessonsAlarmSafe(name, alarmInfo) {
    try {
        if (typeof chrome !== "undefined" && chrome.alarms && typeof chrome.alarms.create === "function") {
            chrome.alarms.create(name, alarmInfo);
        }
    } catch {}
}

function clearLessonsAlarmSafe(name) {
    try {
        if (typeof chrome !== "undefined" && chrome.alarms && typeof chrome.alarms.clear === "function") {
            chrome.alarms.clear(name);
        }
    } catch {}
}

function normalizeQueueItem(rawItem = {}, { hasLegacyCompleted = false } = {}) {
    const item = rawItem && typeof rawItem === "object" ? { ...rawItem } : {};
    const hasExplicitLaunch = typeof item.launchOpened === "boolean";
    const hasExplicitTimer = typeof item.timerCompleted === "boolean";

    let launchOpened = hasExplicitLaunch ? item.launchOpened : false;
    let timerCompleted = hasExplicitTimer ? item.timerCompleted : false;
    let state = item.state;
    let legacyUnknown = Boolean(item.legacyUnknown);
    let interruptedReason = item.interruptedReason || "";

    if (item.openFailed === true || state === LESSON_ITEM_STATES.OPEN_FAILED) {
        launchOpened = false;
        timerCompleted = false;
        state = LESSON_ITEM_STATES.OPEN_FAILED;
    } else if (!hasExplicitLaunch && !hasExplicitTimer) {
        // R-020: запрещаем превращать legacy completed/completedCount в подтверждённые launchOpened/timerCompleted
        launchOpened = false;
        timerCompleted = false;
        if (hasLegacyCompleted || item.completed === true) {
            state = LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN;
            legacyUnknown = true;
            interruptedReason = interruptedReason || "legacy_unknown";
        } else {
            state = LESSON_ITEM_STATES.PENDING;
        }
    } else {
        if (timerCompleted && !launchOpened) {
            timerCompleted = false;
        }
        if (!state || !Object.values(LESSON_ITEM_STATES).includes(state)) {
            if (timerCompleted) {
                state = LESSON_ITEM_STATES.TIMER_COMPLETED;
            } else if (launchOpened) {
                state = LESSON_ITEM_STATES.RUNNING;
            } else {
                state = LESSON_ITEM_STATES.PENDING;
            }
        }
    }

    const openFailed = state === LESSON_ITEM_STATES.OPEN_FAILED || Boolean(item.openFailed);
    const errorReason = openFailed ? (item.errorReason || "OPEN_TAB_FAILED") : "";

    return {
        ...item,
        state,
        launchOpened,
        timerCompleted,
        completed: launchOpened && timerCompleted,
        openFailed,
        ...(legacyUnknown ? { legacyUnknown: true } : {}),
        ...(interruptedReason ? { interruptedReason } : {}),
        ...(openFailed ? { errorReason } : {})
    };
}

function migrateLessonsRunState(rawState) {
    if (!rawState || typeof rawState !== "object") return null;
    const rawQueue = Array.isArray(rawState.queue) ? rawState.queue : [];
    const legacyCompletedCount = Math.max(0, Number(rawState.completedCount) || 0);
    const hasExplicitItemFlags = rawQueue.some(
        (q) => q && (typeof q.launchOpened === "boolean" || typeof q.timerCompleted === "boolean")
    );

    let legacyRemaining = hasExplicitItemFlags ? 0 : legacyCompletedCount;
    const queue = rawQueue.map((item) => {
        const allowLegacyDone = legacyRemaining > 0 && !item?.openFailed;
        const normalized = normalizeQueueItem(item, { hasLegacyCompleted: allowLegacyDone });
        if (allowLegacyDone) {
            legacyRemaining -= 1;
        }
        return normalized;
    });

    // completedCount всегда вычисляется по достоверным состояниям элементов
    const completedCount = queue.filter((q) => q.timerCompleted === true && q.launchOpened === true && !q.openFailed).length;
    const isPausedFlag = Boolean(rawState.paused) || rawState.status === RUN_STATUSES.PAUSED;

    let status = rawState.status;
    if (!status || !Object.values(RUN_STATUSES).includes(status)) {
        status = isPausedFlag ? RUN_STATUSES.PAUSED : RUN_STATUSES.RUNNING;
    }

    return {
        ...rawState,
        status,
        paused: status === RUN_STATUSES.PAUSED || Boolean(rawState.paused),
        completedCount,
        currentIndex: Math.max(0, Math.min(Math.max(0, queue.length - 1), Number(rawState.currentIndex) || 0)),
        durationSec: Number(rawState.durationSec) || LESSON_TIMER_SECONDS,
        revision: Number(rawState.revision) || 1,
        queue
    };
}

async function readLessonsRunState() {
    const data = await readWorkingStorageValues(LESSONS_RUN_STORAGE_KEY);
    const raw = data?.[LESSONS_RUN_STORAGE_KEY] || null;
    return migrateLessonsRunState(raw);
}

async function writeLessonsRunState(state) {
    if (!state) {
        await removeWorkingStorageValues(LESSONS_RUN_STORAGE_KEY);
        return null;
    }
    const normalized = migrateLessonsRunState(state);
    const windowId = lessonRunWindowId(normalized?.owner);
    if (isIncognitoStorageContext() && !Number.isInteger(windowId)) throw privateStorageUnavailableError();
    await writeWorkingStorageValues({ [LESSONS_RUN_STORAGE_KEY]: normalized }, windowId);
    return normalized;
}

async function readFinalizedRunIdsUnlocked() {
    const data = await readWorkingStorageValues(FINALIZED_RUN_IDS_STORAGE_KEY);
    return Array.isArray(data?.[FINALIZED_RUN_IDS_STORAGE_KEY])
        ? data[FINALIZED_RUN_IDS_STORAGE_KEY]
        : [];
}

async function prepareReportHistoryWrite(history, finalizedRunIds = []) {
    const data = { [REPORT_HISTORY_STORAGE_KEY]: history };
    if (finalizedRunIds.length) {
        const ids = await readFinalizedRunIdsUnlocked();
        for (const runId of finalizedRunIds) {
            if (!ids.includes(runId)) ids.unshift(runId);
        }
        data[FINALIZED_RUN_IDS_STORAGE_KEY] = ids.slice(0, FINALIZED_RUN_IDS_LIMIT);
    }
    return data;
}

async function hasFinalizedReportForRun(runId) {
    if (!runId) return false;
    return withReportHistoryLock(async () => {
        const finalizedIds = await readFinalizedRunIdsUnlocked();
        if (finalizedIds.includes(runId)) return true;
        const data = await readWorkingStorageValues(REPORT_HISTORY_STORAGE_KEY);
        const history = Array.isArray(data?.[REPORT_HISTORY_STORAGE_KEY]) ? data[REPORT_HISTORY_STORAGE_KEY] : [];
        return history.some((r) => r && r.runId === runId && r.finalized === true);
    });
}

async function readActiveLessonsRunState() {
    const state = await readLessonsRunState();
    if (!state) return null;
    if (state.runId && await hasFinalizedReportForRun(state.runId)) {
        await writeLessonsRunState(null);
        stopLessonsLoopIfIdle(false);
        return null;
    }
    return state;
}

let lessonRunRoute = null;
const detachedLessonTabs = new Map();

function lessonRunWindowId(owner) {
    return lessonRunRoute?.source === owner?.tabId &&
        sameSessionOwner(lessonRunRoute?.current, owner) ? lessonRunRoute.current.windowId : owner?.windowId;
}

function broadcastLessonsPanelUpdate(owner, payload) {
    const windowId = lessonRunWindowId(owner);
    if (!Number.isInteger(windowId)) return;
    try {
        chrome.runtime.sendMessage({
            target: "sidepanel",
            assistantId: "lessons",
            ...payload,
            windowId
        }).catch(() => {});
    } catch {}
}

function computeRemainingSeconds(state, now = Date.now()) {
    const durationSec = Number(state?.durationSec) || LESSON_TIMER_SECONDS;
    if (!state) return durationSec;

    if (state.paused || state.status === RUN_STATUSES.PAUSED || state.status === RUN_STATUSES.AWAITING_RESUME) {
        return Math.max(0, Math.min(durationSec, Number(state.remainingSec) ?? durationSec));
    }

    if (state.lessonEndsAt) {
        return Math.max(0, Math.ceil((Number(state.lessonEndsAt) - now) / 1000));
    }

    if (state.lessonStartedAt) {
        const elapsedSec = Math.floor((now - Number(state.lessonStartedAt)) / 1000);
        return Math.max(0, durationSec - elapsedSec);
    }

    return Math.max(0, Math.min(durationSec, Number(state.remainingSec) ?? durationSec));
}

function buildLessonsSnapshot(state, now = Date.now()) {
    if (!state) return { active: false, state: null };

    const queue = Array.isArray(state.queue) ? state.queue : [];
    const total = queue.length;
    const idx = Math.max(0, Math.min(total - 1, Number(state.currentIndex) || 0));
    const current = queue[idx] || null;
    const durationSec = Number(state.durationSec) || LESSON_TIMER_SECONDS;
    const remainingSec = computeRemainingSeconds(state, now);

    const elapsed = Math.max(0, durationSec - remainingSec);
    const percent = current
        ? (remainingSec === 0 ? 100 : Math.min(99, Math.round((elapsed / durationSec) * 100)))
        : 0;

    const waiting = Number(state.waitUntil) > 0;
    const waitSec = waiting ? Math.max(0, Math.ceil((state.waitUntil - now) / 1000)) : 0;
    let stageLabel = current?.launchOpened ? "Урок был начат" : "Подготовка к запуску";
    if (state.contextUnavailable) {
        stageLabel = "Приостановлено · вкладка МЭШ была недоступна";
    } else if (state.status === RUN_STATUSES.AWAITING_RESUME) {
        stageLabel = "Ожидает возобновления после перезапуска";
    } else if (waiting) {
        stageLabel = state.paused ? "На паузе · Ожидание начала урока" : "Ожидание начала урока";
    } else if (state.paused || state.status === RUN_STATUSES.PAUSED) {
        stageLabel = current?.launchOpened ? "На паузе · урок начат" : "На паузе";
    } else if (remainingSec === 0 && current?.timerCompleted) {
        stageLabel = "Урок был завершён";
    }

    return {
        active: isRunStateActive(state),
        state: {
            ...state,
            currentIndex: idx,
            canOpenOnScreen: Boolean(current?.launchOpened && !state.contextUnavailable),
            total,
            remainingSec,
            counterText: waiting
                ? `Начало в ${MeshSubjectContext.getMoscowScheduleTime(state.waitUntil).time} (МСК) · ${formatLessonsCountdown(waitSec)}`
                : `Таймер: ${formatLessonsCountdown(remainingSec)}`,
            percent: waiting ? 0 : percent,
            classLabel: current ? `${current.displayTitle} (${idx + 1}/${total})` : "",
            stageLabel
        }
    };
}

let fallbackBrowserSessionId = null;
let browserSessionIdPromise = null;
let pendingCloseTabsLockChain = Promise.resolve();

function withPendingCloseTabsLock(fn) {
    const next = pendingCloseTabsLockChain.then(fn, fn);
    pendingCloseTabsLockChain = next.catch(() => {});
    return next;
}

function generateSessionId(now = Date.now()) {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return `sess_${now}_${crypto.randomUUID().slice(0, 8)}`;
    }
    return `sess_${now}_${Math.random().toString(36).slice(2, 10)}`;
}

async function initBrowserSessionIdOnce() {
    try {
        if (typeof chrome !== "undefined") {
            const data = await readWorkingStorageValues(BROWSER_SESSION_STORAGE_KEY);
            if (data?.[BROWSER_SESSION_STORAGE_KEY]) return data[BROWSER_SESSION_STORAGE_KEY];
            const created = generateSessionId();
            await writeWorkingStorageValues({ [BROWSER_SESSION_STORAGE_KEY]: created });
            return created;
        }
    } catch (error) {
        if (isIncognitoStorageContext()) throw error;
    }
    if (!fallbackBrowserSessionId) {
        fallbackBrowserSessionId = generateSessionId();
    }
    return fallbackBrowserSessionId;
}

function getOrCreateBrowserSessionId() {
    if (!browserSessionIdPromise) {
        browserSessionIdPromise = initBrowserSessionIdOnce().catch((err) => {
            browserSessionIdPromise = null;
            throw err;
        });
    }
    return browserSessionIdPromise;
}

function extractScenarioMaterialSegment(pathname) {
    if (typeof pathname !== "string" || !pathname.startsWith(ALLOWED_SCENARIO_PATH_PREFIX)) {
        return "";
    }
    const segments = pathname.split("/").filter(Boolean);
    return segments[0] === "composer3" && segments[1] === "lesson" && segments[2]
        ? segments[2]
        : "";
}

function validateScenarioLaunchUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
        return { ok: false, error: "EMPTY_URL" };
    }
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return { ok: false, error: "INVALID_URL_FORMAT" };
    }
    if (parsed.protocol !== "https:") {
        return { ok: false, error: "DISALLOWED_PROTOCOL" };
    }
    if (!ALLOWED_SCENARIO_ORIGINS.has(parsed.origin)) {
        return { ok: false, error: "DISALLOWED_ORIGIN" };
    }
    if (!parsed.pathname.startsWith(ALLOWED_SCENARIO_PATH_PREFIX)) {
        return { ok: false, error: "DISALLOWED_PATH" };
    }
    const materialSegment = extractScenarioMaterialSegment(parsed.pathname);
    if (!materialSegment || !/^[1-9]\d*$/.test(materialSegment) ||
        globalThis.MeshSubjectContext.normalizeMa003Id(materialSegment) === null || parsed.username || parsed.password) {
        return { ok: false, error: "DISALLOWED_PATH" };
    }
    const clean = new URL(parsed.origin + ALLOWED_SCENARIO_PATH_PREFIX + materialSegment + "/management");
    for (const key of ["group_id", "subject_id", "teacher_id"]) {
        const id = globalThis.MeshSubjectContext.normalizeMa003Id(parsed.searchParams.get(key));
        if (id !== null) clean.searchParams.set(key, String(id));
    }
    return {
        ok: true,
        normalizedUrl: clean.toString(),
        origin: parsed.origin,
        pathname: parsed.pathname,
        materialSegment
    };
}

async function readPendingCloseTabs(windowId) {
    // Cleanup has no initiating tab. Keep the window snapshot from the same
    // transaction as the list so a delayed update cannot restore old entries.
    const keys = isIncognitoStorageContext()
        ? [LESSONS_CLOSE_TABS_STORAGE_KEY, "privateWindowIds"] : LESSONS_CLOSE_TABS_STORAGE_KEY;
    const data = await readWorkingStorageValues(keys, windowId);
    const entries = data[LESSONS_CLOSE_TABS_STORAGE_KEY];
    return { list: Array.isArray(entries) ? entries : [], windows: data.privateWindowIds };
}

async function writePendingCloseTabs(entries, windowId) {
    const list = Array.isArray(entries) ? entries : [];
    if (!list.length) {
        await removeWorkingStorageValues(LESSONS_CLOSE_TABS_STORAGE_KEY, windowId);
        clearLessonsAlarmSafe(LESSONS_CLOSE_TABS_ALARM_NAME);
        return [];
    }
    await writeWorkingStorageValues({ [LESSONS_CLOSE_TABS_STORAGE_KEY]: list }, windowId);
    return list;
}

function getTabSafe(tabId) {
    return new Promise((resolve) => {
        if (!tabId || !chrome.tabs?.get) {
            resolve(null);
            return;
        }
        chrome.tabs.get(tabId, (tab) => {
            if (chrome.runtime.lastError || !tab) {
                resolve(null);
                return;
            }
            resolve(tab);
        });
    });
}

function removeTabSafe(tabId) {
    return new Promise((resolve) => {
        if (!tabId || !chrome.tabs?.remove) {
            resolve({ status: "missing" });
            return;
        }
        chrome.tabs.remove(tabId, () => {
            if (!chrome.runtime.lastError) {
                resolve({ status: "removed" });
                return;
            }
            const msg = String(chrome.runtime.lastError.message || "");
            if (/no tab with id/i.test(msg)) {
                resolve({ status: "missing" });
                return;
            }
            resolve({ status: "error", error: "TABS_REMOVE_ERROR" });
        });
    });
}

function isTabStillOwnedByEntry(tab, entry) {
    if (!tab || tab.active === true) return false;
    const rawUrl = tab.pendingUrl || tab.url || "";
    const check = validateScenarioLaunchUrl(rawUrl);
    if (!check.ok) return false;
    if (check.origin !== entry.expectedOrigin) return false;
    if (!check.pathname.startsWith(entry.expectedPathPrefix || ALLOWED_SCENARIO_PATH_PREFIX)) return false;
    if (entry.expectedMaterialSegment && check.materialSegment !== entry.expectedMaterialSegment) {
        return false;
    }
    return true;
}

function scheduleNextCloseTabsAlarm(entries, now = Date.now()) {
    if (!Array.isArray(entries) || !entries.length) {
        clearLessonsAlarmSafe(LESSONS_CLOSE_TABS_ALARM_NAME);
        return;
    }
    const earliestCloseAt = Math.min(...entries.map((e) => Number(e.closeAt) || (now + LESSON_BG_TAB_HOLD_MS)));
    createLessonsAlarmSafe(LESSONS_CLOSE_TABS_ALARM_NAME, { when: Math.max(now + 1000, earliestCloseAt) });
}

async function untrackPendingCloseTab(tabId) {
    if (tabId === undefined || tabId === null) return;
    await withPendingCloseTabsLock(async () => {
        const { list, windows } = await readPendingCloseTabs();
        const filtered = list.filter((e) => e && e.tabId !== tabId);
        if (filtered.length !== list.length) {
            await writePendingCloseTabs(filtered, windows);
            scheduleNextCloseTabsAlarm(filtered);
        }
    });
}

async function cleanupDueBackgroundTabs({ forceRunId = null, now = Date.now() } = {}) {
    return withPendingCloseTabsLock(async () => {
        const { list, windows } = await readPendingCloseTabs();
        if (!list.length) return;

        const currentSessionId = await getOrCreateBrowserSessionId();
        const remaining = [];

        for (const entry of list) {
            if (!entry || typeof entry.tabId !== "number") continue;

            // R-007: смена сессии браузера/расширения -> tabId мог быть переиспользован, вкладку НЕ закрываем
            if (entry.browserSessionId !== currentSessionId) {
                continue;
            }

            const isForced = Boolean(forceRunId && entry.runId === forceRunId);
            const isDue = isForced || now >= Number(entry.closeAt || 0);
            if (!isDue) {
                remaining.push(entry);
                continue;
            }

            const tab = await getTabSafe(entry.tabId);
            if (!tab) {
                continue;
            }

            // Вмешательство пользователя (вкладка активна или URL изменён) -> снимаем с автозакрытия
            if (!isTabStillOwnedByEntry(tab, entry)) {
                continue;
            }

            // R-015: различаем успешное удаление, отсутствие вкладки и неопределённую ошибку Chrome
            const removeRes = await removeTabSafe(entry.tabId);
            if (removeRes.status === "removed" || removeRes.status === "missing") {
                continue;
            }

            const nextRetryCount = (Number(entry.retryCount) || 0) + 1;
            if (nextRetryCount <= MAX_TAB_CLOSE_RETRIES) {
                remaining.push({
                    ...entry,
                    retryCount: nextRetryCount,
                    lastRemoveError: removeRes.error || "TABS_REMOVE_ERROR",
                    closeAt: now + TAB_CLOSE_RETRY_DELAY_MS
                });
            } else if (typeof console !== "undefined" && typeof console.warn === "function") {
                console.warn("[MeshAssistant][MA-002C] Exhausted background tab close retries", {
                    tabId: entry.tabId,
                    runId: entry.runId || null,
                    lessonId: entry.lessonId ?? null,
                    retries: Number(entry.retryCount) || 0,
                    errorCode: "TAB_CLOSE_RETRIES_EXHAUSTED"
                });
            }
        }

        await writePendingCloseTabs(remaining, windows);
        scheduleNextCloseTabsAlarm(remaining, now);
    });
}

async function registerPendingCloseTab({ tabId, windowId, runId = null, lessonId = null, validation, holdMs = LESSON_BG_TAB_HOLD_MS }) {
    const now = Date.now();
    const closeAt = now + holdMs;
    const browserSessionId = await getOrCreateBrowserSessionId();
    const entry = {
        tabId,
        browserSessionId,
        runId,
        lessonId,
        expectedOrigin: validation.origin,
        expectedPathPrefix: ALLOWED_SCENARIO_PATH_PREFIX,
        expectedMaterialSegment: validation.materialSegment,
        openedAt: now,
        closeAt,
        retryCount: 0
    };

    await withPendingCloseTabsLock(async () => {
        const { list } = await readPendingCloseTabs(windowId);
        const filtered = list.filter((e) => e && e.tabId !== tabId);
        filtered.push(entry);
        await writePendingCloseTabs(filtered, windowId);
        scheduleNextCloseTabsAlarm(filtered, now);
    });

    setTimeout(() => {
        cleanupDueBackgroundTabs().catch(() => {});
    }, holdMs);
}

async function assertStartingScheduleDay(scheduleDate, runId) {
    if (scheduleDate !== undefined && scheduleDate !== globalThis.MeshSubjectContext.getMoscowScheduleTime().date) {
        await writeLessonsRunState(null);
        stopLessonsLoopIfIdle(false);
        if (runId) await cleanupDueBackgroundTabs({ forceRunId: runId }).catch(() => {});
        throw smartPickReadError("SCHEDULE_DAY_CHANGED");
    }
}

async function openLessonTab(url, { active = false, holdMs = LESSON_BG_TAB_HOLD_MS, runId = null, lessonId = null, owner, initiating, launchUrlError, scheduleDate, lessonSlot } = {}) {
    const validation = validateScenarioLaunchUrl(url);
    if (!validation.ok) {
        return { ok: false, error: launchUrlError || validation.error };
    }

    const beforeOpen = await requireRunOwner(owner, runId, undefined, initiating);
    await assertStartingScheduleDay(scheduleDate, runId);
    if (lessonSlot) {
        const { item, referenceMs } = lessonSlot;
        const { timeState } = getLessonSlot(item, referenceMs, Date.now());
        if (timeState !== "current") {
            return { ok: false, skipped: true, error: timeState === "past" ? "SCHEDULE_EXPIRED" : "SCHEDULE_UNVERIFIED" };
        }
    }
    const createRes = await new Promise((resolve) => {
        chrome.tabs.create({
            url: validation.normalizedUrl, active: Boolean(active), windowId: beforeOpen.owner.windowId
        }, (tab) => {
            if (chrome.runtime.lastError) {
                resolve({ ok: false, error: "TAB_CREATE_FAILED" });
                return;
            }
            if (!tab?.id) {
                resolve({ ok: false, error: "NO_TAB_ID" });
                return;
            }
            resolve({ ok: true, tabId: tab.id });
        });
    });

    if (!createRes.ok) {
        return createRes;
    }

    try {
        await requireRunOwner(owner, runId, undefined, beforeOpen);
        await assertStartingScheduleDay(scheduleDate, runId);
    } catch (error) {
        await removeTabSafe(createRes.tabId);
        throw error;
    }

    if (!active && holdMs > 0) {
        await registerPendingCloseTab({
            tabId: createRes.tabId,
            windowId: beforeOpen.owner.windowId,
            runId,
            lessonId,
            validation,
            holdMs
        });
    }

    return { ok: true, tabId: createRes.tabId };
}

function stopLessonsLoopIfIdle(keepAlarm = false) {
    if (lessonsRunIntervalId) {
        clearInterval(lessonsRunIntervalId);
        lessonsRunIntervalId = null;
    }
    if (!keepAlarm) {
        clearLessonsAlarmSafe(LESSONS_RUN_ALARM_NAME);
        clearLessonsAlarmSafe(LESSONS_START_ALARM_NAME);
    }
}

async function ensureLessonsLoopRunning(waitUntil = null) {
    if (waitUntil > Date.now()) createLessonsAlarmSafe(LESSONS_START_ALARM_NAME, { when: waitUntil });
    else clearLessonsAlarmSafe(LESSONS_START_ALARM_NAME);
    if (!lessonsRunIntervalId) {
        lessonsRunIntervalId = setInterval(() => {
            tickLessonsRun().catch(() => {});
        }, 1000);
    }
    createLessonsAlarmSafe(LESSONS_RUN_ALARM_NAME, { periodInMinutes: 1 });
}

function isLessonConducted(lesson) {
    if (!lesson || typeof lesson !== "object") return false;
    if (lesson.openFailed === true || lesson.state === LESSON_ITEM_STATES.OPEN_FAILED) return false;
    return lesson.launchOpened === true && lesson.timerCompleted === true;
}

function formatReportLessonStatus(technicalResult, { reasonCode = "", scenarioPicked = false } = {}) {
    switch (technicalResult) {
        case REPORT_RESULTS.TIMER_COMPLETED:
            return scenarioPicked
                ? "Таймер завершён · сценарий подобран"
                : "Таймер завершён";
        case REPORT_RESULTS.OPEN_FAILED:
            return reasonCode ? `Ошибка открытия (${reasonCode})` : "Ошибка открытия";
        case REPORT_RESULTS.INTERRUPTED_UNKNOWN:
            if (reasonCode === "USER_STOPPED" || reasonCode === "USER_STOPPED_DURING_OPEN") {
                return "Остановлен пользователем (результат неизвестен)";
            }
            return "Прерван (результат неизвестен)";
        case REPORT_RESULTS.SKIPPED:
            if (reasonCode === "USER_STOPPED") {
                return "Пропущен (остановлен пользователем)";
            }
            return "Пропущен";
        case REPORT_RESULTS.LEGACY_UNKNOWN:
        default:
            return "Неизвестный результат (legacy)";
    }
}

function computeLessonsSummaryStats(lessons = [], stopped = false) {
    const list = Array.isArray(lessons) ? lessons : [];
    let timerCompleted = 0;
    let openFailed = 0;
    let interruptedUnknown = 0;
    let skipped = 0;
    let legacyUnknown = 0;
    let scenarioPicked = 0;

    for (const item of list) {
        const res = item?.technicalResult;
        if (res === REPORT_RESULTS.TIMER_COMPLETED) timerCompleted += 1;
        else if (res === REPORT_RESULTS.OPEN_FAILED) openFailed += 1;
        else if (res === REPORT_RESULTS.INTERRUPTED_UNKNOWN) interruptedUnknown += 1;
        else if (res === REPORT_RESULTS.SKIPPED) skipped += 1;
        else legacyUnknown += 1;

        if (item?.scenarioPicked === true) scenarioPicked += 1;
    }

    return {
        total: list.length,
        timerCompleted,
        openFailed,
        interruptedUnknown,
        skipped,
        legacyUnknown,
        scenarioPicked,
        stopped: Boolean(stopped)
    };
}

function mapQueueLessonToReportItem(lesson) {
    const state = lesson?.state || LESSON_ITEM_STATES.PENDING;
    const isOpenFailed = Boolean(lesson?.openFailed || state === LESSON_ITEM_STATES.OPEN_FAILED);
    const isTimerDone = isLessonConducted(lesson);

    let technicalResult = REPORT_RESULTS.SKIPPED;
    let launchOpened = typeof lesson?.launchOpened === "boolean" ? lesson.launchOpened : null;
    let timerCompleted = typeof lesson?.timerCompleted === "boolean" ? lesson.timerCompleted : null;
    let reasonCode = "";

    if (isOpenFailed) {
        technicalResult = REPORT_RESULTS.OPEN_FAILED;
        launchOpened = false;
        timerCompleted = false;
        reasonCode = lesson?.errorReason || "OPEN_TAB_FAILED";
    } else if (lesson?.legacyUnknown === true) {
        technicalResult = REPORT_RESULTS.LEGACY_UNKNOWN;
        launchOpened = null;
        timerCompleted = null;
        reasonCode = "legacy_unknown";
    } else if (isTimerDone) {
        technicalResult = REPORT_RESULTS.TIMER_COMPLETED;
        launchOpened = true;
        timerCompleted = true;
    } else if (state === LESSON_ITEM_STATES.STOPPED) {
        reasonCode = "USER_STOPPED";
        if (lesson?.launchOpened === true) {
            technicalResult = REPORT_RESULTS.INTERRUPTED_UNKNOWN;
            launchOpened = true;
            timerCompleted = false;
        } else {
            technicalResult = REPORT_RESULTS.SKIPPED;
            launchOpened = false;
            timerCompleted = false;
        }
    } else if (state === LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN || state === LESSON_ITEM_STATES.OPENING) {
        technicalResult = REPORT_RESULTS.INTERRUPTED_UNKNOWN;
        reasonCode = lesson?.interruptedReason || "INTERRUPTED_UNKNOWN";
        if (
            reasonCode === "INTERRUPTED_DURING_OPEN" ||
            reasonCode === "USER_STOPPED_DURING_OPEN" ||
            state === LESSON_ITEM_STATES.OPENING
        ) {
            launchOpened = null;
            timerCompleted = null;
        } else {
            launchOpened = lesson?.launchOpened === true ? true : null;
            timerCompleted = false;
        }
    } else {
        technicalResult = REPORT_RESULTS.SKIPPED;
        launchOpened = false;
        timerCompleted = false;
        reasonCode = lesson?.skippedReason || "";
    }

    // R-029: подтверждённый подбор сценария не зависит от результата открытия вкладки
    const scenarioPicked = Boolean(lesson?.pickedBySmartPick);
    const status = formatReportLessonStatus(technicalResult, { reasonCode, scenarioPicked });

    return {
        startTime: lesson?.startTime || "",
        endTime: lesson?.endTime || "",
        className: lesson?.className || "Без названия",
        subjectName: lesson?.subjectName || "",
        displayTitle: lesson?.displayTitle || "",
        technicalResult,
        launchOpened,
        timerCompleted,
        scenarioPicked,
        scenarioTitle: lesson?.scenarioTitle || "",
        ...(reasonCode ? { reasonCode } : {}),
        ...(isOpenFailed ? { openFailed: true, errorReason: reasonCode } : {}),
        ...(technicalResult === REPORT_RESULTS.LEGACY_UNKNOWN ? { legacyUnknown: true } : {}),
        status
    };
}

function normalizeLegacyLessonItem(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {
            startTime: "",
            endTime: "",
            className: "Без названия",
            subjectName: "",
            displayTitle: "",
            technicalResult: REPORT_RESULTS.LEGACY_UNKNOWN,
            launchOpened: null,
            timerCompleted: null,
            scenarioPicked: false,
            scenarioTitle: "",
            reasonCode: "corrupted_item",
            legacyUnknown: true,
            status: formatReportLessonStatus(REPORT_RESULTS.LEGACY_UNKNOWN)
        };
    }

    const validResults = new Set(Object.values(REPORT_RESULTS));
    let technicalResult = REPORT_RESULTS.LEGACY_UNKNOWN;
    let reasonCode = raw.reasonCode || raw.errorReason || raw.interruptedReason || raw.skippedReason || "";

    if (raw.legacyUnknown === true || raw.interruptedReason === "legacy_unknown") {
        technicalResult = REPORT_RESULTS.LEGACY_UNKNOWN;
        reasonCode = "legacy_unknown";
    } else if (raw.openFailed === true || raw.state === LESSON_ITEM_STATES.OPEN_FAILED || raw.technicalResult === REPORT_RESULTS.OPEN_FAILED) {
        technicalResult = REPORT_RESULTS.OPEN_FAILED;
        reasonCode = reasonCode || "OPEN_TAB_FAILED";
    } else if (raw.technicalResult === REPORT_RESULTS.TIMER_COMPLETED) {
        // R-034: не повышаем неподтверждённые legacy-флаги до true
        if (raw.launchOpened === true && raw.timerCompleted === true) {
            technicalResult = REPORT_RESULTS.TIMER_COMPLETED;
        } else {
            technicalResult = REPORT_RESULTS.LEGACY_UNKNOWN;
            reasonCode = "legacy_unknown";
        }
    } else if (validResults.has(raw.technicalResult)) {
        technicalResult = raw.technicalResult;
    } else if (raw.launchOpened === true && raw.timerCompleted === true) {
        technicalResult = REPORT_RESULTS.TIMER_COMPLETED;
    } else if (raw.state === LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN) {
        technicalResult = REPORT_RESULTS.INTERRUPTED_UNKNOWN;
        reasonCode = reasonCode || "INTERRUPTED_UNKNOWN";
    } else if (raw.state === LESSON_ITEM_STATES.SKIPPED || raw.status === "Пропущен") {
        technicalResult = REPORT_RESULTS.SKIPPED;
    } else {
        technicalResult = REPORT_RESULTS.LEGACY_UNKNOWN;
        reasonCode = "legacy_unknown";
    }

    let launchOpened = null;
    let timerCompleted = null;
    if (technicalResult === REPORT_RESULTS.TIMER_COMPLETED) {
        launchOpened = true;
        timerCompleted = true;
    } else if (technicalResult === REPORT_RESULTS.OPEN_FAILED || technicalResult === REPORT_RESULTS.SKIPPED) {
        launchOpened = false;
        timerCompleted = false;
    } else if (technicalResult === REPORT_RESULTS.INTERRUPTED_UNKNOWN) {
        launchOpened = typeof raw.launchOpened === "boolean" ? raw.launchOpened : null;
        timerCompleted = raw.timerCompleted === false ? false : null;
    }

    const scenarioPicked = Boolean(raw.scenarioPicked ?? raw.scenarioAdded ?? raw.pickedBySmartPick);

    return {
        startTime: raw.startTime || "",
        endTime: raw.endTime || "",
        className: raw.className || "Без названия",
        subjectName: raw.subjectName || "",
        displayTitle: raw.displayTitle || "",
        technicalResult,
        launchOpened,
        timerCompleted,
        scenarioPicked,
        scenarioTitle: raw.scenarioTitle || "",
        ...(reasonCode ? { reasonCode } : {}),
        ...(technicalResult === REPORT_RESULTS.OPEN_FAILED ? { openFailed: true, errorReason: reasonCode } : {}),
        ...(technicalResult === REPORT_RESULTS.LEGACY_UNKNOWN ? { legacyUnknown: true, ...(raw.status ? { legacyStatus: raw.status } : {}) } : {}),
        status: formatReportLessonStatus(technicalResult, { reasonCode, scenarioPicked })
    };
}

function buildStableLegacyId(raw) {
    if (raw.id !== undefined && raw.id !== null && String(raw.id).trim()) {
        return String(raw.id);
    }
    if (raw.runId) return `legacy_${String(raw.runId)}`;
    const prefix = raw.assistantId || "report";
    const stamp = raw.createdAt ? String(raw.createdAt) : "nodate";
    const count = Array.isArray(raw.lessons)
        ? raw.lessons.length
        : (Array.isArray(raw.items) ? raw.items.length : 0);
    const first = Array.isArray(raw.lessons) ? raw.lessons[0] : (Array.isArray(raw.items) ? raw.items[0] : null);
    const sig = first ? `${first.className || ""}_${first.startTime || first.student || ""}` : "empty";
    return `legacy_${prefix}_${stamp}_${count}_${sig}`;
}

function normalizeReportRecord(raw, fallbackIndex = 0) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const stableId = buildStableLegacyId(raw, fallbackIndex);

    if (raw.assistantId !== "lessons") {
        return {
            ...raw,
            id: stableId,
            createdAt: raw.createdAt || ""
        };
    }

    const lessons = Array.isArray(raw.lessons) ? raw.lessons.map(normalizeLegacyLessonItem) : [];
    const stopped = Boolean(raw.stopped ?? raw.summaryStats?.stopped);
    return {
        ...raw,
        schemaVersion: Number(raw.schemaVersion) >= REPORT_SCHEMA_VERSION ? Number(raw.schemaVersion) : REPORT_SCHEMA_VERSION,
        legacyMigrated: !(Number(raw.schemaVersion) >= REPORT_SCHEMA_VERSION),
        id: stableId,
        lessons,
        stopped,
        summaryStats: computeLessonsSummaryStats(lessons, stopped)
    };
}

function reportOwner(context) {
    return {
        profileId: context.profileId,
        storeId: context.storeId,
        academicYearId: context.academicYearId
    };
}

function ownsReport(report, owner) {
    if (report?.owner?.profileId !== owner.profileId || report.owner.storeId !== owner.storeId) return false;
    if (report.owner.academicYearId || report.assistantId === "no-homework" || isSplitSessionMode()) {
        return Boolean(owner.academicYearId) && report.owner.academicYearId === owner.academicYearId;
    }
    return true;
}

function validateHomeworkReport(raw) {
    const fail = () => { throw smartPickReadError("INVALID_PAYLOAD"); };
    const isDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        Number.isFinite(Date.parse(value + "T00:00:00Z")) && new Date(value + "T00:00:00Z").toISOString().slice(0,10) === value;
    if (!raw || typeof raw !== "object" || !["read","apply"].includes(raw.mode) || !isDate(raw.from) ||
        !(raw.through === null || (isDate(raw.through) && raw.through >= raw.from)) ||
        !(raw.code === null || (typeof raw.code === "string" && /^[A-Z_]{1,60}$/.test(raw.code)))) fail();
    const totals = {};
    for (const k of ["groups","homework","marked","candidates","blocked","applied","skipped","uncertain","remaining"]) {
        const n = raw.totals?.[k];
        if (!Number.isSafeInteger(n) || n < 0 || n > 100000) fail();
        totals[k] = n;
    }
    const groupTitles = new Map();
    if (raw.groups !== undefined) {
        if (!Array.isArray(raw.groups) || raw.groups.length !== totals.groups) fail();
        for (const group of raw.groups) {
            if (!group || typeof group.id !== "string" || !/^\d+$/.test(group.id) ||
                groupTitles.has(group.id) || typeof group.title !== "string" ||
                !group.title.trim() || group.title.length > 500) fail();
            groupTitles.set(group.id, group.title);
        }
    }
    if (!Array.isArray(raw.rows) || raw.rows.length > 10000) fail();
    const counts = { candidate: 0, blocked: 0, applied: 0, skipped: 0, uncertain: 0, remaining: 0 };
    const rows = raw.rows.map(row => {
        if (!row || !isDate(row.date) || !raw.through || row.date < raw.from || row.date > raw.through ||
            typeof row.group !== "string" || !row.group.trim() || row.group.length > 500 ||
            typeof row.subject !== "string" || !row.subject.trim() || row.subject.length > 500 ||
            !Object.hasOwn(counts,row.status)) fail();
        counts[row.status]++;
        if (raw.groups !== undefined && groupTitles.get(row.groupId) !== row.group) fail();
        return {
            date: row.date, group: row.group, subject: row.subject, status: row.status,
            ...(raw.groups !== undefined && { groupId: row.groupId })
        };
    });
    if (counts.blocked !== totals.blocked || ["applied","skipped","uncertain","remaining"].some(k => counts[k] !== totals[k]) ||
        (raw.mode === "read" ? counts.candidate !== totals.candidates || totals.applied+totals.skipped+totals.uncertain+totals.remaining !== 0 :
            counts.candidate !== 0 || totals.candidates !== totals.applied+totals.skipped+totals.uncertain+totals.remaining)) fail();
    return {
        mode: raw.mode, from: raw.from, through: raw.through, totals, rows, code: raw.code,
        ...(raw.groups !== undefined && { groups: Array.from(groupTitles, ([id, title]) => ({ id, title })) })
    };
}

function publicReport(record, index) {
    const { owner, ...report } = normalizeReportRecord(record, index);
    return report;
}

async function readReportsContext(action, msg, sender) {
    if (action === "reports:save") {
        if (sender?.frameId !== 0 || !sender.tab?.url?.startsWith(MOS_SCHOOL_ORIGIN + "/")) {
            throw smartPickReadError("UNAUTHORIZED_SENDER");
        }
        const context = await readLessonTabContext(sender.tab);
        requireInitiatingProfile(msg.profileContext, context.owner);
        if (isSplitSessionMode()) await confirmTeacherSession(context);
        return context;
    }
    const windowId = sender?.tab?.windowId ?? msg.windowId;
    if (!Number.isInteger(windowId)) throw smartPickReadError("PROFILE_CONTEXT_MISSING");
    if (isSplitSessionMode()) return readAvailableTeacherContext(windowId);
    const tab = await findSchoolMosTab(windowId, { requireWindow: true });
    const context = await readLessonTabContext(tab);
    return { ...context, requireSelectedTab: true };
}

async function assertReportsContext(context) {
    if (context.requireSelectedTab) {
        const tab = await findSchoolMosTab(context.owner.windowId, { requireWindow: true });
        if (tab?.id !== context.owner.tabId) throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    }
    await assertLessonTabContext(context);
}

function broadcastReportsUpdated() {
    try {
        chrome.runtime.sendMessage({ target: "sidepanel", type: "reports:updated" }).catch(() => {});
    } catch {}
}

async function saveLessonsReport(state, { stopped = false, finalized = true } = {}) {
    const normalizedState = migrateLessonsRunState(state) || {};
    const queue = Array.isArray(normalizedState.queue) ? normalizedState.queue : [];
    const runId = normalizedState.runId || null;
    const incomingRevision = Number(normalizedState.revision) || 0;
    const privateWindowId = lessonRunRoute && lessonRunRoute.source === normalizedState.owner?.tabId
        ? lessonRunRoute.current.windowId : normalizedState.owner?.windowId;
    if (isIncognitoStorageContext() && !Number.isInteger(privateWindowId)) throw privateStorageUnavailableError();

    const lessons = queue.map(mapQueueLessonToReportItem);
    const summaryStats = computeLessonsSummaryStats(lessons, stopped);

    const report = {
        schemaVersion: REPORT_SCHEMA_VERSION,
        id: generateReportId(),
        runId,
        revision: incomingRevision,
        finalized: Boolean(finalized),
        ...(normalizedState.owner && { owner: reportOwner(normalizedState.owner) }),
        assistantId: "lessons",
        assistant: "Запуск уроков",
        createdAt: new Date().toISOString(),
        stopped: Boolean(stopped),
        summaryStats,
        lessons
    };

    return withReportHistoryLock(async () => {
        const data = await readWorkingStorageValues(REPORT_HISTORY_STORAGE_KEY, privateWindowId);
        const history = Array.isArray(data?.[REPORT_HISTORY_STORAGE_KEY]) ? data[REPORT_HISTORY_STORAGE_KEY] : [];

        if (runId) {
            const existingIdx = history.findIndex((r) => r && r.runId === runId);
            if (existingIdx >= 0) {
                const existing = history[existingIdx];
                const existingRevision = Number(existing?.revision) || 0;
                if (existing?.finalized === true || incomingRevision <= existingRevision) {
                    return existing.id;
                }
                const updated = { ...report, id: existing.id };
                history[existingIdx] = updated;
                await writeWorkingStorageValues(await prepareReportHistoryWrite(
                    history, updated.finalized ? [runId] : []
                ), privateWindowId);
                broadcastReportsUpdated();
                return updated.id;
            }

            // R-037: если запуск уже был финализирован (даже после удаления отчёта), не создаём дубликат
            const finalizedIds = await readFinalizedRunIdsUnlocked();
            if (finalizedIds.includes(runId)) {
                return null;
            }
        }

        history.unshift(report);
        await writeWorkingStorageValues(await prepareReportHistoryWrite(
            history, report.finalized && runId ? [runId] : []
        ), privateWindowId);
        broadcastReportsUpdated();
        return report.id;
    });
}

const REPORT_STORAGE_NOTICE = "Не удалось сохранить отчёт в локальном хранилище.";

async function trySaveFinalLessonsReport(state, options) {
    try {
        return { reportId: await saveLessonsReport(state, options) };
    } catch {
        return { reportId: null, reportErrorCode: "REPORT_STORAGE_ERROR" };
    }
}

async function finishEntireRun(state) {
    const normalized = migrateLessonsRunState(state);
    const initiating = normalized.owner ? await requireRunOwner(normalized.owner, normalized.runId) : null;
    const queue = normalized.queue;
    const total = queue.length;
    const conducted = queue.filter(isLessonConducted).length;
    const failed = queue.filter((q) => q.openFailed || q.state === LESSON_ITEM_STATES.OPEN_FAILED).length;
    const interrupted = queue.filter((q) => q.state === LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN).length;
    const skipped = queue.filter((q) => q.state === LESSON_ITEM_STATES.SKIPPED).length;

    const finalState = {
        ...normalized,
        status: conducted > 0 ? RUN_STATUSES.COMPLETED : RUN_STATUSES.FAILED,
        completedCount: conducted,
        revision: nextRevision(normalized),
        updatedAt: Date.now()
    };
    const report = await trySaveFinalLessonsReport(finalState, {
        completedCount: conducted,
        stopped: false,
        finalized: true
    });
    await writeLessonsRunState(null);
    stopLessonsLoopIfIdle(false);

    let title = "Таймер урока завершён";
    let summary = conducted > 1
        ? `Техническое завершение таймеров: ${conducted} из ${total}.`
        : "Вкладка открыта и 10-минутный таймер завершён.";
    let isError = false;

    if (conducted === 0) {
        title = "Запуск завершён без подтверждённых таймеров";
        summary = `Подтверждённых завершений таймера: 0 из ${total} (ошибок: ${failed}, пропущено: ${skipped}, прервано: ${interrupted}).`;
        isError = failed > 0 || interrupted > 0;
    } else if (failed > 0 || interrupted > 0 || skipped > 0 || conducted < total) {
        title = "Запуск завершён с замечаниями";
        summary = `Завершено по таймеру: ${conducted} из ${total} (ошибок: ${failed}, пропущено: ${skipped}, прервано: ${interrupted}).`;
    }

    if (initiating) await requireRunOwner(normalized.owner, normalized.runId, undefined, initiating);
    broadcastLessonsPanelUpdate(state.owner, {
        type: "finish",
        title,
        summary: report.reportErrorCode ? summary + " " + REPORT_STORAGE_NOTICE : summary,
        isError: isError || Boolean(report.reportErrorCode),
        ...report
    });
}

async function persistLessonWait(state, index, waitUntil, now) {
    const waiting = {
        ...state,
        contextUnavailable: false,
        currentIndex: index,
        status: RUN_STATUSES.RUNNING,
        paused: false,
        waitUntil,
        lessonStartedAt: null,
        lessonEndsAt: null,
        remainingSec: 0,
        updatedAt: now,
        revision: nextRevision(state)
    };
    await writeLessonsRunState(waiting);
    await ensureLessonsLoopRunning(waitUntil);
    return waiting;
}

async function findNextOpenableLessonIndex(state, fromIndex, { allowBgTab = true, now = Date.now() } = {}) {
    let workingState = state;
    const queue = workingState.queue;
    let idx = fromIndex;
    while (idx < queue.length) {
        const item = queue[idx];
        if (!item) {
            idx += 1;
            continue;
        }
        // R-021: исключаем все терминальные состояния из поиска следующего открываемого элемента
        if (item.openFailed || TERMINAL_ITEM_STATES.has(item.state)) {
            idx += 1;
            continue;
        }
        if (item.launchOpened === true && (item.state === LESSON_ITEM_STATES.RUNNING || item.state === LESSON_ITEM_STATES.PAUSED)) {
            return { index: idx, openedNow: false, state: workingState };
        }
        const slot = getLessonSlot(item, workingState.createdAt ?? now, now, workingState.scheduleDate);
        if (slot.timeState === "upcoming") {
            return { index: idx, waitUntil: slot.start, state: workingState };
        }
        if (slot.timeState !== "current") {
            item.state = LESSON_ITEM_STATES.SKIPPED;
            item.skippedReason = slot.timeState === "past" ? "SCHEDULE_EXPIRED" : "SCHEDULE_UNVERIFIED";
            idx += 1;
            continue;
        }
        if (!allowBgTab) {
            return { index: -1, openedNow: false, waitingForBgTab: true, state: workingState };
        }

        const shouldOpenBgTab = workingState.bgTabOpenedForIndex !== idx || item.launchOpened !== true;
        item.state = LESSON_ITEM_STATES.OPENING;

        // R-019: сохраняем состояние opening, runId, currentIndex и revision ДО вызова chrome.tabs.create
        if (shouldOpenBgTab) {
            workingState = {
                ...workingState,
                currentIndex: idx,
                waitUntil: null,
                revision: nextRevision(workingState),
                updatedAt: now
            };
            await writeLessonsRunState(workingState);
        }

        const openRes = shouldOpenBgTab
            ? await openLessonTab(item.launchUrl, {
                active: false,
                holdMs: LESSON_BG_TAB_HOLD_MS,
                runId: workingState.runId || null,
                lessonId: item.id ?? null,
                launchUrlError: item.launchUrlError,
                scheduleDate: workingState.startingScheduleDate,
                lessonSlot: { item, referenceMs: workingState.createdAt ?? now },
                owner: workingState.owner
            })
            : { ok: true, tabId: item.openedTabId ?? null };

        if (openRes.skipped) {
            item.state = LESSON_ITEM_STATES.SKIPPED;
            item.skippedReason = openRes.error;
            idx += 1;
            continue;
        }
        if (!openRes.ok) {
            item.launchOpened = false;
            item.timerCompleted = false;
            item.completed = false;
            item.openFailed = true;
            item.errorReason = openRes.error || "OPEN_TAB_FAILED";
            item.state = LESSON_ITEM_STATES.OPEN_FAILED;
            idx += 1;
            continue;
        }

        item.launchOpened = true;
        item.openFailed = false;
        if (openRes.tabId !== undefined) {
            item.openedTabId = openRes.tabId;
        }
        item.state = LESSON_ITEM_STATES.RUNNING;
        return { index: idx, openedNow: true, state: workingState };
    }
    return { index: -1, openedNow: false, state: workingState };
}

async function advanceLessonsQueue(state, now = Date.now(), { allowBgTab = true } = {}) {
    const normalized = migrateLessonsRunState(state);
    const queue = normalized.queue;
    const durationSec = Number(normalized.durationSec) || LESSON_TIMER_SECONDS;
    const prevIdx = Number(normalized.currentIndex) || 0;
    const currentItem = queue[prevIdx];

    if (currentItem && currentItem.launchOpened === true && !currentItem.openFailed && currentItem.state !== LESSON_ITEM_STATES.OPEN_FAILED) {
        currentItem.timerCompleted = true;
        currentItem.completed = true;
        currentItem.state = LESSON_ITEM_STATES.TIMER_COMPLETED;
    }

    const candidateStartIdx = normalized.waitUntil ? prevIdx : prevIdx + 1;
    if (candidateStartIdx >= queue.length) {
        await finishEntireRun(normalized);
        return null;
    }

    const picked = await findNextOpenableLessonIndex(normalized, candidateStartIdx, { allowBgTab, now });
    const latestState = picked.state || normalized;

    if (picked.waitUntil) return persistLessonWait(latestState, picked.index, picked.waitUntil, now);

    if (picked.waitingForBgTab) {
        const waitingState = {
            ...latestState,
            remainingSec: 0,
            revision: nextRevision(latestState),
            updatedAt: now
        };
        await writeLessonsRunState(waitingState);
        return null;
    }

    if (picked.index < 0) {
        await finishEntireRun(latestState);
        return null;
    }

    const nextIdx = picked.index;
    // R-022: не создаём таймер с фиктивным временем начала в прошлом
    const effectiveStart = Date.now();
    const effectiveEnd = effectiveStart + durationSec * 1000;
    const browserSessionId = await getOrCreateBrowserSessionId();

    const nextState = {
        ...latestState,
        startingScheduleDate: undefined,
        waitUntil: null,
        browserSessionId,
        status: RUN_STATUSES.RUNNING,
        revision: nextRevision(latestState),
        updatedAt: now,
        currentIndex: nextIdx,
        paused: false,
        remainingSec: durationSec,
        lessonStartedAt: effectiveStart,
        lessonEndsAt: effectiveEnd,
        ...(picked.openedNow ? { bgTabOpenedForIndex: nextIdx } : {})
    };
    await writeLessonsRunState(nextState);
    await requireRunOwner(nextState.owner, nextState.runId);
    await assertStartingScheduleDay(latestState.startingScheduleDate, nextState.runId);

    const snap = buildLessonsSnapshot(nextState, effectiveStart);
    broadcastLessonsPanelUpdate(nextState.owner, {
        type: "progress",
        canOpenOnScreen: snap.state.canOpenOnScreen,
        className: snap.state.classLabel,
        studentName: "Урок был начат",
        counterText: snap.state.counterText,
        percent: snap.state.percent
    });
    return nextState;
}

async function reconcileStateAfterRestart(state, now = Date.now()) {
    const normalized = migrateLessonsRunState(state);
    if (!normalized) return null;
    await requireRunOwner(normalized.owner, normalized.runId);
    await assertStartingScheduleDay(normalized.startingScheduleDate, normalized.runId);

    const queue = normalized.queue;
    const durationSec = Number(normalized.durationSec) || LESSON_TIMER_SECONDS;
    const idx = Math.max(0, Math.min(Math.max(0, queue.length - 1), Number(normalized.currentIndex) || 0));
    const currentItem = queue[idx] || null;
    const lastActivityAt = Number(normalized.updatedAt || normalized.lessonStartedAt || normalized.createdAt || 0);
    const absenceMs = lastActivityAt > 0 ? Math.max(0, now - lastActivityAt) : 0;

    const currentSessionId = await getOrCreateBrowserSessionId();
    const sessionChanged = Boolean(normalized.browserSessionId && normalized.browserSessionId !== currentSessionId);
    const longAbsence = absenceMs >= LONG_ABSENCE_THRESHOLD_MS;

    // Прерванная операция открытия (между сохранением opening и завершением create) -> interrupted_unknown
    if (currentItem && currentItem.state === LESSON_ITEM_STATES.OPENING && !currentItem.launchOpened) {
        currentItem.state = LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN;
        currentItem.interruptedReason = "INTERRUPTED_DURING_OPEN";
    }

    // R-022: различаем кратковременный перезапуск SW, смену сессии браузера и длительное прерывание
    if (normalized.status === RUN_STATUSES.RUNNING && (sessionChanged || (longAbsence && !normalized.waitUntil))) {
        if (currentItem && currentItem.launchOpened === true && !currentItem.openFailed && !currentItem.timerCompleted) {
            currentItem.state = LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN;
            currentItem.interruptedReason = sessionChanged ? "SESSION_CHANGED_DURING_RUN" : "LONG_ABSENCE_DURING_RUN";
        }
        for (let i = idx + 1; i < queue.length; i++) {
            const item = queue[i];
            if (!item || item.openFailed || TERMINAL_ITEM_STATES.has(item.state)) continue;
            if (!item.launchOpened) {
                const expired = isLessonExpiredBySchedule(item, now, normalized.createdAt);
                if (expired === true) {
                    item.state = LESSON_ITEM_STATES.SKIPPED;
                    item.skippedReason = "SCHEDULE_EXPIRED";
                } else if (expired === false) {
                    // Будущие уроки по расписанию сохраняем в pending
                    item.state = LESSON_ITEM_STATES.PENDING;
                } else if (longAbsence) {
                    item.state = LESSON_ITEM_STATES.SKIPPED;
                    item.skippedReason = "LONG_ABSENCE_EXPIRED";
                }
            }
        }
        const awaitingState = {
            ...normalized,
            browserSessionId: currentSessionId,
            status: RUN_STATUSES.AWAITING_RESUME,
            paused: true,
            remainingSec: Math.max(0, Math.min(durationSec, Number(normalized.remainingSec) ?? durationSec)),
            lessonEndsAt: null,
            reconciledAt: now,
            revision: nextRevision(normalized),
            updatedAt: now
        };
        await writeLessonsRunState(awaitingState);
        return awaitingState;
    }

    if (currentItem && currentItem.state === LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN) {
        const awaitingState = {
            ...normalized,
            browserSessionId: currentSessionId,
            status: RUN_STATUSES.AWAITING_RESUME,
            paused: true,
            remainingSec: Math.max(0, Math.min(durationSec, Number(normalized.remainingSec) ?? durationSec)),
            lessonEndsAt: null,
            reconciledAt: now,
            revision: nextRevision(normalized),
            updatedAt: now
        };
        await writeLessonsRunState(awaitingState);
        return awaitingState;
    }

    return normalized;
}

async function tickLessonsRunUnlocked({ allowBgTab = true } = {}) {
    await cleanupDueBackgroundTabs().catch(() => {});
    let state = await readActiveLessonsRunState();
    if (!state) {
        stopLessonsLoopIfIdle(false);
        return;
    }

    const now = Date.now();
    state = await reconcileStateAfterRestart(state, now);
    if (!state) {
        stopLessonsLoopIfIdle(false);
        return;
    }

    if (state.status === RUN_STATUSES.AWAITING_RESUME) {
        const snap = buildLessonsSnapshot(state, now);
        broadcastLessonsPanelUpdate(state.owner, {
            type: "paused",
            canOpenOnScreen: snap.state.canOpenOnScreen,
            isPaused: true,
            awaitingResume: true,
            className: snap.state.classLabel,
            studentName: snap.state.stageLabel,
            counterText: snap.state.counterText,
            percent: snap.state.percent
        });
        return;
    }

    if (state.status !== RUN_STATUSES.RUNNING) {
        stopLessonsLoopIfIdle(false);
        return;
    }

    let snap = buildLessonsSnapshot(state, now);

    if (state.paused) {
        broadcastLessonsPanelUpdate(state.owner, {
            type: "paused",
            canOpenOnScreen: snap.state.canOpenOnScreen,
            isPaused: true,
            className: snap.state.classLabel,
            studentName: snap.state.stageLabel,
            counterText: snap.state.counterText,
            percent: snap.state.percent
        });
        return;
    }

    while (state && state.status === RUN_STATUSES.RUNNING &&
        (state.waitUntil ? now >= state.waitUntil : computeRemainingSeconds(state, now) <= 0)) {
        state = await advanceLessonsQueue(state, now, { allowBgTab });
        if (!state) return;
    }

    snap = buildLessonsSnapshot(state, now);
    broadcastLessonsPanelUpdate(state.owner, {
        type: "progress",
        canOpenOnScreen: snap.state.canOpenOnScreen,
        className: snap.state.classLabel,
        studentName: snap.state.stageLabel,
        counterText: snap.state.counterText,
        percent: snap.state.percent
    });
}

async function tickLessonsRun({ allowBgTab = true } = {}) {
    if (lessonsRunTickBusy) return;
    lessonsRunTickBusy = true;
    try {
        await withRunStateLock(() => tickLessonsRunUnlocked({ allowBgTab }));
    } catch (error) {
        if (!["PROFILE_CONTEXT_CHANGED", "PROFILE_CONTEXT_MISSING", "ACADEMIC_YEAR_SOURCE_MISMATCH",
            "ACADEMIC_YEAR_MISSING", "RUN_CONTEXT_UNAVAILABLE", "RUN_ROUTE_IN_TRANSIT"].includes(error?.code)) throw error;
    } finally {
        lessonsRunTickBusy = false;
    }
}

// --- Smart Pick: каскад (КТП -> Библиотека МЭШ -> фолбэк по модулю КТП) ---

function isSplitPrivateContext() {
    return isSplitSessionMode() && isIncognitoStorageContext();
}

async function getSmartPickCookie(url, name, storeId, scopes) {
    const privateContext = isSplitPrivateContext();
    // In a split private worker the default store is its own cookie store.
    // The expected store ID is used for validation, not explicit routing.
    const cookie = await readLessonCookie(url, name, privateContext ? undefined : storeId);
    if (storeId !== undefined && cookie?.storeId !== storeId) {
        if (cookie && (privateContext || name === "aid")) throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
        return "";
    }
    if (scopes && cookie) {
        scopes[name] = cookie.domain === ".mos.ru" ? "shared" :
            ["school.mos.ru", ".school.mos.ru"].includes(cookie.domain) ? "journal" : "unknown";
    }
    try {
        return cookie?.value ? decodeURIComponent(cookie.value) : "";
    } catch {
        if (name === "aid") throw smartPickReadError("ACADEMIC_YEAR_MISSING");
        return "";
    }
}

let lessonContextRevision = 0;
const smartPickContexts = new WeakMap();

function affectsLessonContext(cookie) {
    return /^(?:\.)?(?:school\.mos\.ru|mos\.ru)$/.test(cookie?.domain || "") &&
        ["aupd_token", "profile_id", "aid", "subsystem_id", "aupd_current_role"].includes(cookie.name);
}

async function assertLiveLessonTab(tab) {
    const current = await getTabSafe(tab.id);
    if (!current || !tabMatchesWorkerMode(current) ||
        current.id !== tab.id || current.windowId !== tab.windowId || current.url !== tab.url) {
        throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    }
}

// Only the isolated main frame may report a year. No request URL or cookie value crosses the boundary.
let yearBoundary = 0;
async function inspectJournalYear(tab, headers, revision, binding) {
    if (!isSplitSessionMode() || !chrome.scripting?.executeScript) return null;
    const target = binding?.documentId ? { tabId: tab.id, documentIds: [binding.documentId] }
        : { tabId: tab.id, frameIds: [0] };
    let frames;
    try {
        frames = await chrome.scripting.executeScript({
            target,
            func: ({ href, profile, school, aid, boundary }) => {
                if (window !== window.top || location.href !== href) return { changed: true };
                return window.MeshCore?.readJournalYear?.(profile, school, aid, boundary) ?? null;
            },
            args: [{ href: tab.url, profile: headers["profile-id"], aid: headers.aid || "",
                boundary: yearBoundary, ...(binding && { school: binding.organizationId || "" }) }]
        });
    } catch {
        throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    }
    if (!frames) return null;
    const [frame] = frames;
    if (frames.length !== 1 || frame.frameId !== 0 || !frame.documentId || frame.result?.changed ||
        (binding?.documentId && binding.documentId !== frame.documentId) || lessonContextRevision !== revision) {
        throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    }
    await assertLiveLessonTab(tab);
    if (lessonContextRevision !== revision) throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    return { ...frame.result, documentId: frame.documentId };
}

async function readLessonTabContext(tab, trace) {
    if (!Number.isInteger(tab?.id) || !Number.isInteger(tab.windowId) ||
        !tabMatchesWorkerMode(tab) ||
        !MeshSubjectContext.isTeacherWorkspaceUrl(tab.url)) {
        throw smartPickReadError("PROFILE_CONTEXT_MISSING");
    }
    const revision = lessonContextRevision;
    const privateContext = isSplitPrivateContext();
    if (isSplitSessionMode()) await assertLiveLessonTab(tab);
    lastTabUrlMap.set(tab.id, tab.url);

    if (trace) Object.assign(trace, { stage: "store", store: "unverified" });
    const stores = await chrome.cookies?.getAllCookieStores?.();
    const memberships = cookieStoresForTab(stores, tab.id);
    const defaultToken = await readLessonCookie(MOS_SCHOOL_ORIGIN, "aupd_token");
    if (trace && !defaultToken) trace.stage = "token";
    let storeId;
    if (privateContext) {
        // NSC-LAB-001: enumeration may omit the private store. The live tab's
        // mode and the split worker's default cookie store are independent evidence.
        storeId = defaultToken?.storeId;
        if (!Array.isArray(stores) || typeof storeId !== "string" || !storeId ||
            memberships.length > 1 || memberships.some(store => store.id !== storeId)) {
            throw smartPickReadError("PROFILE_CONTEXT_MISSING");
        }
    } else {
        const store = memberships[0];
        if (!store?.id || defaultToken?.storeId !== store.id || (isSplitSessionMode() && memberships.length !== 1)) {
            throw smartPickReadError("PROFILE_CONTEXT_MISSING");
        }
        storeId = store.id;
    }

    if (trace) Object.assign(trace, {
        store: memberships.length ? "verified" : "private_default", storeId, stage: "root"
    });
    const headers = await getSmartPickSchoolHeaders(false, storeId, MOS_SCHOOL_ORIGIN, trace, true);
    if (trace) trace.stage = "page";
    const documentHeaders = tab.url === MOS_SCHOOL_ORIGIN || tab.url === MOS_SCHOOL_ORIGIN + "/"
        ? headers : await getSmartPickSchoolHeaders(false, storeId, tab.url, trace, true);
    if (trace && headers.aid !== documentHeaders.aid) trace.stage = "year_mismatch";
    else if (trace && Object.keys(headers).some(key => headers[key] !== documentHeaders[key])) {
        trace.stage = "cookie_mismatch";
    }
    if (privateContext) {
        await assertLiveLessonTab(tab);
        const currentToken = await readLessonCookie(MOS_SCHOOL_ORIGIN, "aupd_token");
        if (currentToken?.storeId !== storeId || currentToken?.value !== defaultToken.value) {
            throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
        }
    }
    if (!privateContext && isSplitSessionMode()) await assertLiveLessonTab(tab);
    if (lessonContextRevision !== revision ||
        Object.keys({ ...headers, ...documentHeaders })
            .some(key => documentHeaders[key] !== headers[key]) ||
        !defaultToken.value ||
        headers.Authorization !== "Bearer " + decodeURIComponent(defaultToken.value)) {
        throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    }
    const evidence = trace?.recheck ? null : await inspectJournalYear(tab, headers, revision);
    if (!trace?.panel) {
        if (evidence?.conflict) throw smartPickReadError("ACADEMIC_YEAR_SOURCE_MISMATCH");
        if (!headers.aid) {
            if (!evidence?.organizationId) throw smartPickReadError("ACADEMIC_YEAR_MISSING");
            headers.aid = MeshSubjectContext.requireAcademicYearId({ explicit: evidence.academicYearId });
        }
    }
    const profile = trace?.panel && !headers.aid
        ? { profileId: headers["profile-id"] }
        : globalThis.MeshSubjectContext.normalizeProfileContext({
            profileId: headers["profile-id"], academicYearId: headers.aid
        });
    const role = [headers["x-mes-roleid"], headers["x-mes-globalroleid"]].join(":");
    const owner = { ...profile, tabId: tab.id, windowId: tab.windowId, storeId,
        ...(isSplitSessionMode() && { role }) };
    return { owner, headers, revision, documentId: evidence?.documentId, organizationId: evidence?.organizationId,
        ...(trace?.panel && { profileTab: tab }) };
}

function requireInitiatingProfile(expected, owner) {
    const profile = globalThis.MeshSubjectContext.normalizeProfileContext(expected);
    if (!profile) throw smartPickReadError("PROFILE_CONTEXT_MISSING");
    if (profile.profileId !== owner.profileId) throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    if (profile.academicYearId !== owner.academicYearId) {
        throw smartPickReadError("ACADEMIC_YEAR_SOURCE_MISMATCH");
    }
}

async function readLessonCookie(url, name, storeId) {
    if (!globalThis.chrome?.cookies?.get) throw smartPickReadError("COOKIE_READ_FAILED");
    return new Promise((resolve, reject) => {
        chrome.cookies.get({ url, name, ...(storeId === undefined ? {} : { storeId }) }, cookie => {
            if (chrome.runtime?.lastError) reject(smartPickReadError("COOKIE_READ_FAILED"));
            else resolve(cookie);
        });
    });
}

async function readOwnedLessonContext(owner) {
    if (!globalThis.MeshSubjectContext.normalizeProfileContext(owner) ||
        !Number.isInteger(owner.tabId) || !Number.isInteger(owner.windowId) ||
        typeof owner.storeId !== "string" || !owner.storeId) {
        throw smartPickReadError("PROFILE_CONTEXT_MISSING");
    }
    const tab = await new Promise(resolve => {
        chrome.tabs.get(owner.tabId, value => resolve(chrome.runtime?.lastError ? null : value));
    });
    const current = await readLessonTabContext(tab);
    requireInitiatingProfile(owner, current.owner);
    if (current.owner.windowId !== owner.windowId || current.owner.storeId !== owner.storeId) {
        throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    }
    return current;
}


function sameSessionOwner(first, second) {
    return Boolean(first && second && first.storeId === second.storeId &&
        (!isSplitSessionMode() || first.role === second.role) &&
        MeshSubjectContext.sameProfileContext(first, second));
}

async function resolveRunOwner(owner) {
    if (!MeshSubjectContext.normalizeProfileContext(owner) ||
        typeof owner.storeId !== "string" || !owner.storeId || !Number.isInteger(owner.tabId)) {
        throw smartPickReadError("PROFILE_CONTEXT_MISSING");
    }
    const source = await new Promise(resolve => {
        chrome.tabs.get(owner.tabId, tab => resolve(chrome.runtime.lastError ? null : tab));
    });
    if (source?.windowId < 0 || (!source && Date.now() - detachedLessonTabs.get(owner.tabId) < 2000)) {
        throw smartPickReadError("RUN_ROUTE_IN_TRANSIT");
    }
    if (source && !tabMatchesWorkerMode(source)) throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    if (!MeshSubjectContext.isTeacherWorkspaceUrl(source?.url)) {
        throw smartPickReadError("PROFILE_CONTEXT_MISSING");
    }
    const current = await readLessonTabContext(source);
    requireInitiatingProfile(owner, current.owner);
    if (!sameSessionOwner(owner, current.owner)) throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    return current;
}

async function pauseRunWithoutTab(state) {
    if (state.contextUnavailable) return;
    const now = Date.now();
    const remainingSec = computeRemainingSeconds(state, now);
    const item = state.queue[state.currentIndex];
    if (item?.state === LESSON_ITEM_STATES.OPENING ||
        (item?.launchOpened && !item.timerCompleted && remainingSec === 0)) {
        item.state = LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN;
        item.interruptedReason = "RUN_CONTEXT_UNAVAILABLE";
    } else if (item?.state === LESSON_ITEM_STATES.RUNNING) {
        item.state = LESSON_ITEM_STATES.PAUSED;
    }
    await writeLessonsRunState({
        ...state, status: RUN_STATUSES.PAUSED, contextUnavailable: true, paused: true,
        remainingSec, lessonEndsAt: null, updatedAt: now, revision: nextRevision(state)
    });
    stopLessonsLoopIfIdle(false);
    broadcastLessonsPanelUpdate(state.owner, { type: "context_paused" });
}

async function stopRunForContextLoss(state, owner, runId, code) {
    if (state) {
        for (const item of state.queue) {
            if (TERMINAL_ITEM_STATES.has(item.state)) continue;
            if (item.launchOpened || item.state === LESSON_ITEM_STATES.OPENING) {
                item.state = LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN;
                item.interruptedReason = code;
            } else {
                item.state = LESSON_ITEM_STATES.SKIPPED;
                item.skippedReason = code;
            }
        }
        await trySaveFinalLessonsReport({
            ...state, status: RUN_STATUSES.STOPPED, revision: nextRevision(state), updatedAt: Date.now()
        }, { stopped: true, finalized: true });
        await writeLessonsRunState(null);
    }
    stopLessonsLoopIfIdle(false);
    if (runId) await cleanupDueBackgroundTabs({ forceRunId: runId }).catch(() => {});
    broadcastLessonsPanelUpdate(owner, {
        type: "error", title: "Защитная остановка",
        summary: "Авторизация изменилась. Подготовьте очередь заново.",
        isError: true, protectedStop: true, code
    });
}

async function requireRunOwner(owner, runId, windowId, initiating) {
    let current;
    try {
        current = await resolveRunOwner(owner);
        if (initiating && (current.revision !== initiating.revision ||
            current.headers.Authorization !== initiating.headers.Authorization)) {
            throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
        }
    } catch (error) {
        if (error.code === "RUN_ROUTE_IN_TRANSIT") throw error;
        const state = await readLessonsRunState();
        if (state?.runId && state.runId !== runId) throw error;
        if (error.code === "RUN_CONTEXT_UNAVAILABLE") {
            if (state) await pauseRunWithoutTab(state);
        } else {
            await stopRunForContextLoss(state, owner, runId, error.code || "PROFILE_CONTEXT_MISSING");
        }
        throw error;
    }
    const previousWindow = lessonRunRoute?.source === owner.tabId ? lessonRunRoute.current.windowId : owner.windowId;
    if (previousWindow !== current.owner.windowId) {
        try {
            chrome.runtime.sendMessage({
                target: "sidepanel", assistantId: "lessons", type: "route_changed", windowId: previousWindow
            }).catch(() => {});
        } catch {}
    }
    lessonRunRoute = { source: owner.tabId, current: current.owner };
    if (Number.isInteger(windowId) && windowId !== current.owner.windowId) {
        throw smartPickReadError("RUN_IN_OTHER_WINDOW");
    }
    return current;
}

const schoolCookieNames = ["aupd_token", "profile_id", "aid", "subsystem_id", "aupd_current_role"];

async function getSmartPickSchoolHeaders(includeJson = false, storeId, url = MOS_SCHOOL_ORIGIN, trace, allowMissingYear = false) {
    const scopes = trace?.panel ? {} : undefined;
    if (scopes) trace.cookieScopes = scopes;
    const values = await Promise.all(schoolCookieNames.map(name => getSmartPickCookie(url, name, storeId, scopes)));
    if (trace?.panel) trace.readNames = schoolCookieNames.filter((_, index) => Boolean(values[index]));
    const [token, profileId, aid, subsystemId, currentRole] = values;
    let year;
    try {
        // The tab reader checks both URLs before consulting the confirmed document.
        if (aid || !allowMissingYear) year = globalThis.MeshSubjectContext.requireAcademicYearId({ cookieAid: aid });
    } catch (error) {
        // Only classify the effective cookie. Never attach its value to an error.
        error.year = aid ? "invalid" : "missing";
        throw error;
    }
    if (!token || !globalThis.MeshSubjectContext.normalizeMa003Id(profileId)) {
        const error = new Error("Не подтверждён профиль для чтения материалов.");
        error.code = "PROFILE_CONTEXT_MISSING";
        throw error;
    }
    const sub = subsystemId || "9";
    // The observed teacher session exposes the same role in both components.
    // Do not guess which component is global when the roles differ.
    const roleParts = currentRole.split(":");
    const globalRole = /^\d+$/.test(subsystemId) && roleParts.length === 2 &&
        roleParts.every(part => part === subsystemId) ? subsystemId : null;
    return {
        "Accept": "application/json",
        ...(includeJson ? { "Content-Type": "application/json" } : {}),
        "x-mes-subsystem": "teacherweb",
        ...(token ? { "Authorization": `Bearer ${token}` } : {}),
        ...(profileId ? { "profile-id": String(profileId) } : {}),
        ...(year ? { "aid": year } : {}),
        "x-mes-hostid": String(sub),
        "x-mes-roleid": String(sub),
        ...(globalRole ? { "x-mes-globalroleid": globalRole } : {})
    };
}

// No credentials or response bodies in diagnostic messages.
function smartPickReadError(code) {
    const error = new Error(code);
    error.code = code;
    return error;
}

async function assertLessonTabContext(expected) {
    const current = await readOwnedLessonContext(expected.owner);
    if (current.revision !== expected.revision || current.documentId !== expected.documentId ||
        current.organizationId !== expected.organizationId || Object.keys(expected.headers).some(key =>
        current.headers[key] !== expected.headers[key]
    )) throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
}

async function assertSmartPickContext(expected) {
    const initiating = smartPickContexts.get(expected);
    if (initiating) {
        await assertLessonTabContext(initiating);
        return;
    }
    const current = await getSmartPickSchoolHeaders(false);
    for (const key of ["Authorization", "profile-id", "aid", "x-mes-hostid", "x-mes-roleid", "x-mes-globalroleid"]) {
        if (current[key] !== expected?.[key]) throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    }
}

async function readSmartPickJson(url, options, expected, code) {
    await assertSmartPickContext(expected);
    let response, data;
    try {
        response = await fetch(url, options);
        if (!response.ok) throw smartPickReadError(code);
        data = await response.json();
    } catch {
        throw smartPickReadError(code);
    }
    await assertSmartPickContext(expected);
    return data;
}

function parseSmartPickScripts(rawScripts) {
    if (!rawScripts) return [];
    let arr = rawScripts;
    if (typeof rawScripts === "string") {
        try { arr = JSON.parse(rawScripts); } catch { return []; }
    }
    if (!Array.isArray(arr)) return [];
    return arr
        .map((s) => ({
            uuid: s?.uuid || s?.material_uuid || "",
            forLesson: Boolean(s?.learningTargets?.forLesson ?? true),
            hidden: Boolean(s?.isHiddenFromStudents)
        }))
        .filter((s) => s.uuid);
}

function normalizeDidacticIds(raw) {
    if (!Array.isArray(raw)) return [];
    return [...new Set(
        raw
            .map((d) => (typeof d === "object" ? (d?.integration_id ?? d?.id ?? d?.theme_frame_id) : d))
            .map((v) => Number(v))
            .filter((n) => Number.isFinite(n) && n > 0)
    )];
}

function buildScenarioLaunchUrl(mat, context = {}) {
    const id = mat?.id ?? mat?.material_id;
    const numericId = globalThis.MeshSubjectContext.normalizeMa003Id(id);
    if (numericId === null) return "";
    const url = new URL(`${MOS_LIB_ORIGIN}/composer3/lesson/${numericId}/management`);
    if (context.groupId) url.searchParams.set("group_id", String(context.groupId));
    if (context.subjectId) url.searchParams.set("subject_id", String(context.subjectId));
    if (context.teacherId) url.searchParams.set("teacher_id", String(context.teacherId));
    return url.toString();
}

function formatSmartScenario(mat, extra = {}, urlContext = {}) {
    if (!mat) return null;
    return {
        id: String(mat.id ?? mat.material_id ?? ""),
        uuid: String(mat.uuid ?? ""),
        name: String(mat.name || mat.title || "").replace(/\s+/g, " ").trim(),
        type: mat.type || "LessonTemplate",
        rating: typeof mat.rating === "number" ? mat.rating : null,
        wilsonScore: typeof mat.wilson_score === "number" ? mat.wilson_score : 0,
        stageCount: mat.stage_count ?? null,
        launchUrl: buildScenarioLaunchUrl(mat, urlContext),
        ...extra
    };
}

async function fetchKtpLessonPlans(groupId, academicYearId, smartPickCache, schoolHeaders) {
    const key = `${academicYearId}:${groupId}`;
    await assertSmartPickContext(schoolHeaders);
    if (smartPickCache.plansByGroup.has(key)) return smartPickCache.plansByGroup.get(key);

    const url = `${MOS_SCHOOL_ORIGIN}/api/ej/plan/teacher/v1/lesson_plans?academic_year_id=${encodeURIComponent(academicYearId)}&group_id=${encodeURIComponent(groupId)}&with_modules=true&with_topics=true&status=for_calendar_plan`;
    const data = await readSmartPickJson(url, {
        credentials: "include",
        headers: schoolHeaders
    }, schoolHeaders, "KTP_READ_FAILED");
    if (!Array.isArray(data)) throw smartPickReadError("INVALID_KTP_RESPONSE");
    const plans = data;
    smartPickCache.plansByGroup.set(key, plans);
    return plans;
}

async function resolveKtpMaterialsByUuids(uuids, smartPickCache, schoolHeaders) {
    await assertSmartPickContext(schoolHeaders);
    const unique = [...new Set(uuids.filter(Boolean))];
    const missing = unique.filter((u) => !smartPickCache.materialsByUuid.has(u));

    if (missing.length) {
        const list = await readSmartPickJson(`${MOS_SCHOOL_ORIGIN}/api/materials/v3/materials/bulk/uuids`, {
            method: "POST",
            credentials: "include",
            headers: { ...schoolHeaders, "Content-Type": "application/json" },
            body: JSON.stringify(missing)
        }, schoolHeaders, "MATERIALS_READ_FAILED");
        const { code, byUuid } = globalThis.MeshSubjectContext.indexMaterialBatch(list, missing);
        if (code) throw smartPickReadError(code);
        for (const [uuid, material] of byUuid) smartPickCache.materialsByUuid.set(uuid, material);
    }

    return unique.map((u) => smartPickCache.materialsByUuid.get(u)).filter(Boolean);
}

function flattenKtpLessons(plans = []) {
    const flat = [];
    for (const pl of plans) {
        const modules = pl.modules || [];
        const moduleCounts = new Map();
        for (const module of modules) {
            const id = globalThis.MeshSubjectContext.normalizeMa003Id(module.id);
            moduleCounts.set(id, (moduleCounts.get(id) || 0) + 1);
        }
        for (const m of modules) {
            const moduleId = globalThis.MeshSubjectContext.normalizeMa003Id(m.id);
            for (const t of (m.topics || [])) {
                for (const l of (t.lessons || [])) {
                    flat.push({
                        planId: globalThis.MeshSubjectContext.normalizeMa003Id(pl.id),
                        subjectId: globalThis.MeshSubjectContext.normalizeMa003Id(pl.subject_id),
                        classLevelId: globalThis.MeshSubjectContext.normalizeMa003Id(pl.class_level_id),
                        moduleId: moduleCounts.get(moduleId) === 1 ? moduleId : null,
                        moduleName: m.name || "",
                        topicId: t.id,
                        topicName: t.name || "",
                        lessonId: l.id,
                        ordinal: Number(l.ordinal) || 0,
                        lessonName: l.name || "",
                        didacticIds: normalizeDidacticIds(l.didactic_units || l.theme_frame_ids),
                        scripts: parseSmartPickScripts(l.scripts)
                    });
                }
            }
        }
    }
    return flat;
}

function scoreKtpCandidate(mat, isDirect, ordDiff = 0, meta = {}) {
    if (!mat || mat.type !== "LessonTemplate") return null;
    const isThematic = String(mat.business_types || "").includes("thematic");
    let score = isDirect ? 200 : 100;
    score += isThematic ? 0 : 40;
    if (mat.from_ktp === true) score += 20;
    if (meta.forLesson) score += 15;
    if (meta.hidden) score -= 40;
    score -= Math.min(30, Math.abs(ordDiff) * 5);
    return { score, isThematic };
}

function createScenarioTitleMatcher(lessonName = "") {
    const stem = (w) => (w.length > 5 ? w.slice(0, -2) : w);
    const tokenize = (s) =>
        String(s || "")
            .toLowerCase()
            .replace(/[^а-яёa-z0-9]+/gi, " ")
            .split(/\s+/)
            .filter((w) => w.length >= 3);

    const queryTokens = tokenize(lessonName);
    const latinTokens = queryTokens.filter((w) => /[a-z]/i.test(w));
    const cyrTokens = queryTokens.filter((w) => /[а-яё]/i.test(w));

    return function matchScore(item) {
        if (!queryTokens.length) return 1;
        const title = String(item?.name || "").toLowerCase();
        const matched = queryTokens.filter((t) => title.includes(stem(t))).length;
        const latinMatched = latinTokens.filter((t) => title.includes(t)).length;
        const cyrMatched = cyrTokens.filter((t) => title.includes(stem(t))).length;

        return {
            ratio: matched / queryTokens.length,
            hasLatinOk: !latinTokens.length || latinMatched > 0,
            hasCyrOk: !cyrTokens.length || cyrMatched > 0,
            anyOk: matched > 0
        };
    };
}

async function queryLibraryCatalog({
    search = "",
    themeFrameIds = [],
    classLevels = [],
    subjectProgramIds,
    smartPickCache,
    schoolHeaders
}) {
    if (!Array.isArray(subjectProgramIds) || !subjectProgramIds.length ||
        subjectProgramIds.some(id => globalThis.MeshSubjectContext.normalizeMa003Id(id) === null)) {
        const error = new Error("Не подтверждены предметные программы.");
        error.code = "SUBJECT_PROGRAMS_UNAVAILABLE";
        throw error;
    }
    await assertSmartPickContext(schoolHeaders);
    const cacheKey = JSON.stringify({ search, themeFrameIds, classLevels, subjectProgramIds });
    if (smartPickCache.libSearch.has(cacheKey)) return smartPickCache.libSearch.get(cacheKey);

    const filter = {
        ...(classLevels.length ? { class_level_ids: classLevels } : {}),
        ...(subjectProgramIds.length ? { subject_program_ids: subjectProgramIds } : {}),
        ...(themeFrameIds.length ? { theme_frame_ids: themeFrameIds } : {})
    };

    const json = await readSmartPickJson(`${MOS_LIB_ORIGIN}/search/api/v3/materials`, {
        method: "POST",
        credentials: "include",
        headers: { "Accept": "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
            query: {
                aliases: [{
                    code: "scenario",
                    title: "Сценарии",
                    children: [{ code: "lesson", title: "Сценарии урока", children: [] }]
                }],
                search,
                filter
            },
            sort: { field: "score", order: "desc" },
            scope: "catalogue",
            page: 1,
            per_page: 15
        })
    }, schoolHeaders, "LIBRARY_READ_FAILED");

    if (!Array.isArray(json?.data)) throw smartPickReadError("INVALID_LIBRARY_RESPONSE");
    const items = json.data.filter((m) => m && m.type === "LessonTemplate");
    smartPickCache.libSearch.set(cacheKey, items);
    return items;
}

async function searchLibraryCascade({
    lessonName = "",
    didacticIds = [],
    classLevel = null,
    subjectProgramIds,
    smartPickCache,
    schoolHeaders,
    urlContext = {}
}) {
    // Dictionary identifiers are not ordinal grade numbers. Do not derive
    // adjacent IDs or drop the class constraint when the mapping is unknown.
    const lvl = globalThis.MeshSubjectContext.normalizeMa003Id(classLevel);
    if (lvl === null) throw smartPickReadError("CLASS_LEVEL_ID_UNVERIFIED");
    const gradeTiers = [{ label: `class=${lvl}`, levels: [lvl] }];

    const queryModes = [
        ...(didacticIds.length && lessonName ? [{ name: "de+text", search: lessonName, de: didacticIds, checkTitle: false }] : []),
        ...(didacticIds.length ? [{ name: "de_only", search: "", de: didacticIds, checkTitle: false }] : []),
        ...(lessonName ? [{ name: "text_only", search: lessonName, de: [], checkTitle: true }] : [])
    ];

    const matcher = createScenarioTitleMatcher(lessonName);
    const softPool = [];

    for (const tier of gradeTiers) {
        for (const qm of queryModes) {
            const found = await queryLibraryCatalog({
                search: qm.search,
                themeFrameIds: qm.de,
                classLevels: tier.levels,
                subjectProgramIds,
                smartPickCache,
                schoolHeaders
            });
            if (!found.length) continue;

            if (!qm.checkTitle) {
                const best = [...found].sort((a, b) => (b.wilson_score || 0) - (a.wilson_score || 0))[0];
                return formatSmartScenario(best, { step: `${tier.label} | ${qm.name}` }, urlContext);
            }

            const strictMatches = found.filter((m) => {
                const res = matcher(m);
                return res.hasLatinOk && res.hasCyrOk && res.ratio >= 0.5;
            });

            if (strictMatches.length) {
                const best = [...strictMatches]
                    .sort((a, b) => (matcher(b).ratio * 2 + (b.wilson_score || 0)) - (matcher(a).ratio * 2 + (a.wilson_score || 0)))[0];
                return formatSmartScenario(best, { step: `${tier.label} | ${qm.name}` }, urlContext);
            }

            for (const m of found) {
                const res = matcher(m);
                softPool.push({
                    mat: m,
                    softScore: (res.anyOk ? 1 : 0) + (res.hasLatinOk ? 0.5 : 0) + (m.wilson_score || 0)
                });
            }
        }
    }

    if (softPool.length) {
        softPool.sort((a, b) => b.softScore - a.softScore);
        return formatSmartScenario(softPool[0].mat, { step: "library_soft_fallback" }, urlContext);
    }

    return null;
}

// Native journal catalogue: observed same-origin query, exact schedule evidence.
async function searchNativeLessonCatalogue({ catalogClassLevel, catalogThemes, context, schoolHeaders, urlContext }) {
    if (!schoolHeaders["x-mes-globalroleid"]) throw smartPickReadError("LIBRARY_ROLE_UNVERIFIED");
    const normalize = globalThis.MeshSubjectContext.normalizeMa003Id;
    const level = normalize(catalogClassLevel);
    if (level === null || level < 1 || level > 11) throw smartPickReadError("CLASS_LEVEL_ID_UNVERIFIED");
    if (!Array.isArray(catalogThemes) || !catalogThemes.length) throw smartPickReadError("DIDACTIC_UNITS_MISSING");
    const themes = globalThis.MeshSubjectContext.indexDidacticPrograms(catalogThemes);
    if (!themes) throw smartPickReadError("SUBJECT_PROGRAMS_UNAVAILABLE");
    const ids = [...themes.keys()];
    // Native catalogue can return a common scenario from another programme associated
    // with this lesson, even when the matched DE has a narrower programme list.
    const lessonPrograms = new Set([...themes.values()].flatMap(set => [...set]));
    const tiers = [
        { levels: [level], step: "native_de_exact" },
        ...[1, 2].filter(offset => level + offset <= 11).map(offset => ({
            levels: [level + offset], step: `native_de_plus${offset}`
        })),
        { levels: [], step: "native_de_any" }
    ];
    for (const tier of tiers) {
        const candidates = [], seen = new Set();
        let expectedTotal = null, expectedEntities = null;
        const validIds = values => Array.isArray(values) && values.length &&
            values.every(v => normalize(v) !== null) ? values.map(normalize) : null;
        const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        for (let page = 1; page <= 5; page++) {
            const json = await readSmartPickJson(`${MOS_SCHOOL_ORIGIN}/api/lib/search/v3/materials`, {
                method: "POST",
                credentials: "include",
                redirect: "error",
                headers: {
                    "Accept": "application/json", "Content-Type": "application/json",
                    "Authorization": schoolHeaders.Authorization,
                    "x-mes-subsystem": schoolHeaders["x-mes-subsystem"],
                    "x-mes-globalroleid": schoolHeaders["x-mes-globalroleid"]
                },
                body: JSON.stringify({
                    query: {
                        aliases: [{ code: "scenario", children: ["lesson", "theme", "meeting", "class", "summary"].map(code => ({ code })) }],
                        filter: { ...(tier.levels.length ? { class_level_ids: tier.levels } : {}), theme_frame_ids: ids }
                    },
                    scope: "vvm", sort: { field: "updated_at", order: "desc" },
                    page, per_page: 30
                })
            }, schoolHeaders, "LIBRARY_READ_FAILED");
            const meta = json?.page;
            if (!Array.isArray(json?.data) || !Number.isInteger(meta?.total) ||
                !Number.isInteger(meta?.total_entities) || meta.total_entities < 0 ||
                meta.total < 0 || meta.number !== page ||
                meta.size !== 30 || json.data.length > 30 ||
                (expectedTotal !== null && (meta.total !== expectedTotal || meta.total_entities !== expectedEntities))) {
                throw smartPickReadError("INVALID_LIBRARY_RESPONSE");
            }
            if (meta.total > 5) throw smartPickReadError("LIBRARY_SEARCH_LIMIT");
            expectedTotal = meta.total; expectedEntities = meta.total_entities;
            if (expectedTotal === 0 && (expectedEntities !== 0 || json.data.length)) throw smartPickReadError("INVALID_LIBRARY_RESPONSE");
            for (const mat of json.data) {
                if (!mat || typeof mat !== "object" || typeof mat.uuid !== "string" ||
                    !uuidPattern.test(mat.uuid) || seen.has(mat.uuid)) throw smartPickReadError("INVALID_LIBRARY_RESPONSE");
                seen.add(mat.uuid);
                if (mat.type !== "LessonTemplate" || mat.template_type !== "common" || mat.alias !== "lesson_template") continue;
                const subjects = validIds(mat.subject_ids), levels = validIds(mat.class_level_ids);
                const frames = validIds(mat.theme_frame_ids), programs = validIds(mat.subject_program_ids);
                if (!subjects?.includes(context.subjectId) || !levels ||
                    (tier.levels.length && !tier.levels.some(lvl => levels.includes(lvl))) || !frames || !programs) continue;
                if (!programs.some(program => lessonPrograms.has(program))) continue;
                const overlap = globalThis.MeshSubjectContext.matchingDidacticFrames(frames, themes);
                if (!overlap.size) continue;
                if (mat.launch_url !== `${MOS_LIB_ORIGIN}/cms/materials/${mat.uuid}/launch`) continue;
                candidates.push({ mat, overlap: overlap.size });
            }
            if (page >= expectedTotal) break;
        }
        if (seen.size !== expectedEntities) throw smartPickReadError("INVALID_LIBRARY_RESPONSE");
        if (!candidates.length) continue;
        // Every tier retains subject, programme and DE evidence.
        candidates.sort((a,b) => b.overlap - a.overlap ||
            (Number(b.mat.wilson_score) || 0) - (Number(a.mat.wilson_score) || 0));
        const best = candidates[0].mat;
        // Composer management takes the catalogue numeric material ID, not its UUID.
        const materialId = String(best.id ?? "");
        if (!/^[1-9]\d*$/.test(materialId) || !Number.isSafeInteger(Number(materialId))) {
            throw smartPickReadError("INVALID_LIBRARY_RESPONSE");
        }
        return formatSmartScenario(best, { step: tier.step, materialNumericId: materialId }, urlContext);
    }
    return null;
}

async function pickScenarioForLesson({
    groupId,
    lessonId = null,
    lessonName = "",
    classLevelId = null,
    classNumber = null,
    didacticIds = [],
    academicYearId,
    subjectId,
    teacherId = null,
    subjectProgramIds,
    programStatus,
    catalogClassLevel = null,
    catalogThemes = [],
    source = "explicit"
}, initiating = null) {
    const contract = globalThis.MeshSubjectContext;
    const contextResult = contract.normalizeSubjectContext({
        academicYearId, subjectId, groupId, teacherId, subjectProgramIds, programStatus,
        classLevelId, classNumber, source
    });
    if (!contextResult.ok) return smartPickFailure(contextResult.code);
    const context = contextResult.context;
    if (!context.groupId) return smartPickFailure("SUBJECT_CONTEXT_MISSING");
    const schoolHeaders = initiating?.headers ?? await getSmartPickSchoolHeaders(false);
    if (schoolHeaders.aid !== context.academicYearId) return smartPickFailure("ACADEMIC_YEAR_SOURCE_MISMATCH");
    const smartPickCache = createSmartPickCache();
    const urlContext = { groupId: context.groupId, subjectId: context.subjectId, teacherId: context.teacherId };
    const plans = await fetchKtpLessonPlans(context.groupId, context.academicYearId, smartPickCache, schoolHeaders);
    // Fail closed on mixed or unverified plans. Do not infer undocumented fields.
    if (plans.some(plan => contract.normalizeMa003Id(plan?.subject_id) !== context.subjectId)) {
        return smartPickFailure("SUBJECT_PLAN_UNVERIFIED");
    }
    // Until plan identity and group/year membership are confirmed, do not select
    // among multiple plans, even when they have the same subject.
    if (plans.length > 1) return smartPickFailure("SUBJECT_PLAN_AMBIGUOUS");
    const flatLessons = flattenKtpLessons(plans);
    const matchingLessons = flatLessons.filter((l) => lessonId && String(l.lessonId) === String(lessonId));
    if (matchingLessons.length > 1) return smartPickFailure("SUBJECT_PLAN_AMBIGUOUS");
    const targetLesson = matchingLessons[0] || null;

    const effectiveName = (lessonName || targetLesson?.lessonName || "").trim();
    const planClassLevelId = targetLesson?.classLevelId ?? null;
    if (context.classLevelId !== null && planClassLevelId !== null &&
        context.classLevelId !== planClassLevelId) {
        return smartPickFailure("CLASS_LEVEL_ID_CONFLICT");
    }
    const effectiveClassLevel = context.classLevelId ?? planClassLevelId;
    const effectiveDidacticIds = didacticIds.length
        ? normalizeDidacticIds(didacticIds)
        : (targetLesson?.didacticIds || []);

    if (targetLesson) {
        await resolveKtpMaterialsByUuids(targetLesson.scripts.map(script => script.uuid), smartPickCache, schoolHeaders);
        const directCandidates = [];
        for (const s of targetLesson.scripts) {
            const m = smartPickCache.materialsByUuid.get(s.uuid);
            const info = scoreKtpCandidate(m, true, 0, { forLesson: s.forLesson, hidden: s.hidden });
            if (info && !info.isThematic && buildScenarioLaunchUrl(m)) {
                directCandidates.push({ score: info.score, mat: m });
            }
        }
        if (directCandidates.length) {
            directCandidates.sort((a, b) => b.score - a.score);
            await assertSmartPickContext(schoolHeaders);
            return {
                ok: true,
                source: "ktp_direct",
                scenario: formatSmartScenario(directCandidates[0].mat, {}, urlContext)
            };
        }
    }

    // The native journal route is bound to the initiating school profile.
    // The DE/program association is evidence from this lesson, not a global programme guess.
    if (initiating && context.source === "api_schedule") {
        if (String(context.teacherId) !== String(initiating.owner.profileId)) {
            return smartPickFailure("PROFILE_CONTEXT_CHANGED");
        }
        const scenario = await searchNativeLessonCatalogue({
            catalogClassLevel, catalogThemes, context, schoolHeaders, urlContext
        });
        await assertSmartPickContext(schoolHeaders);
        return scenario ? { ok: true, source: "library", scenario } : smartPickFailure("NO_SCENARIO_FOUND");
    }

    // Do not fall through to alternative materials when the program contract
    // is unconfirmed. Keep only the already verified direct-plan path above.
    if (context.programStatus !== "known") {
        return smartPickFailure(context.programStatus === "empty" ?
            "SUBJECT_PROGRAMS_MISSING" : "SUBJECT_PROGRAMS_UNAVAILABLE");
    }
    // A verified school cookie store does not establish a library identity.
    const libraryContextUnverified = Boolean(initiating && (effectiveName || effectiveDidacticIds.length));
    if (!libraryContextUnverified && (effectiveName || effectiveDidacticIds.length)) {
        const libScenario = await searchLibraryCascade({
            lessonName: effectiveName,
            didacticIds: effectiveDidacticIds,
            classLevel: effectiveClassLevel,
            subjectProgramIds: context.subjectProgramIds,
            smartPickCache,
            schoolHeaders,
            urlContext
        });
        if (libScenario) {
            await assertSmartPickContext(schoolHeaders);
            return {
                ok: true,
                source: "library",
                scenario: libScenario
            };
        }
    }

    if (targetLesson) {
        const neighbors = targetLesson.planId !== null && targetLesson.moduleId !== null
            ? flatLessons.filter(other =>
                other !== targetLesson &&
                other.planId === targetLesson.planId &&
                other.moduleId === targetLesson.moduleId &&
                other.subjectId === targetLesson.subjectId
            )
            : [];
        await resolveKtpMaterialsByUuids(
            neighbors.flatMap(lesson => lesson.scripts.map(script => script.uuid)), smartPickCache, schoolHeaders
        );
        const ktpFallback = [];
        for (const s of targetLesson.scripts) {
            const m = smartPickCache.materialsByUuid.get(s.uuid);
            const info = scoreKtpCandidate(m, true, 0, { forLesson: s.forLesson, hidden: s.hidden });
            if (info && buildScenarioLaunchUrl(m)) ktpFallback.push({ score: info.score, mat: m });
        }
        for (const other of neighbors) {
            const ordDiff = other.ordinal - targetLesson.ordinal;
            for (const s of other.scripts) {
                const m = smartPickCache.materialsByUuid.get(s.uuid);
                const info = scoreKtpCandidate(m, false, ordDiff, { forLesson: s.forLesson, hidden: s.hidden });
                if (info && buildScenarioLaunchUrl(m)) ktpFallback.push({ score: info.score, mat: m });
            }
        }
        if (ktpFallback.length) {
            ktpFallback.sort((a, b) => b.score - a.score);
            await assertSmartPickContext(schoolHeaders);
            return {
                ok: true,
                source: "ktp_fallback",
                scenario: formatSmartScenario(ktpFallback[0].mat, {}, urlContext)
            };
        }
    }

    return smartPickFailure(libraryContextUnverified ? "PROFILE_CONTEXT_MISSING" : "NO_SCENARIO_FOUND");
}

withRunStateLock(async () => {
    await cleanupDueBackgroundTabs().catch(() => {});
    const state = await readActiveLessonsRunState();
    if (state && state.status === RUN_STATUSES.RUNNING) {
        const reconciled = await reconcileStateAfterRestart(state, Date.now());
        if (reconciled && reconciled.status === RUN_STATUSES.RUNNING) {
            await ensureLessonsLoopRunning(reconciled.waitUntil);
            await tickLessonsRunUnlocked({ allowBgTab: false });
        }
    }
}).catch(() => {});

chrome.runtime?.onStartup?.addListener(() => {
    tickLessonsRun({ allowBgTab: false }).catch(() => {});
});

if (typeof chrome !== "undefined" && chrome.alarms && chrome.alarms.onAlarm && typeof chrome.alarms.onAlarm.addListener === "function") {
    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm?.name === LESSONS_CLOSE_TABS_ALARM_NAME) {
            cleanupDueBackgroundTabs().catch(() => {});
            return;
        }
        if (alarm?.name === LESSONS_RUN_ALARM_NAME || alarm?.name === LESSONS_START_ALARM_NAME) {
            tickLessonsRun({ allowBgTab: true }).catch(() => {});
        }
    });
}

if (typeof chrome !== "undefined" && chrome.runtime?.onInstalled?.addListener) {
    chrome.runtime.onInstalled.addListener(() => {
        if (chrome.sidePanel?.setPanelBehavior) {
            chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
        }
        chrome.tabs.query({ url: ["https://school.mos.ru/*"] }, (tabs) => {
            if (chrome.runtime.lastError || !Array.isArray(tabs)) return;
            for (const tab of tabs) {
                if (tab?.id && tabMatchesWorkerMode(tab)) {
                    injectContentScripts(tab.id).then(injected => {
                        if (injected && chrome.tabs.sendMessage) {
                            return sendMessageToTabOnce(tab.id, { action: "school_rules_context_changed" });
                        }
                    }).catch(() => {});
                }
            }
        });
    });
}

function getActiveTabQuery(windowId) {
    return windowId !== undefined && windowId !== null
        ? { active: true, windowId }
        : { active: true, currentWindow: true };
}

// NSC-NAV-001: navigation is bound to the sender's window and to one browser
// session (cookie store). Ordinary and incognito windows are different sessions;
// another window is reachable only inside the session of the sender.
async function readNavigationScope(windowId) {
    const stores = await chrome.cookies?.getAllCookieStores?.() || [];
    let windowTabs = [];
    try {
        if (Number.isInteger(windowId)) {
            windowTabs = (await chrome.tabs.query({ windowId })).filter(tab => tab?.windowId === windowId);
        }
    } catch {}
    const split = isSplitSessionMode();
    const mode = chrome.extension?.inIncognitoContext;
    const windowVerified = !split || (windowTabs.length > 0 &&
        typeof mode === "boolean" && windowTabs.every(tabMatchesWorkerMode));
    if (!windowVerified) {
        return { windowId, stores, storeId: null, ambiguous: false, split, mode, windowVerified };
    }
    const sessionOf = tabs => {
        const ids = new Set(tabs.flatMap(tab => cookieStoresForTab(stores, tab.id).map(store => store.id))
            .filter(Boolean));
        // A window belongs to one session. Several cookie stores in it are not a choice to make here.
        return { storeId: ids.size === 1 ? ids.values().next().value : null, ambiguous: ids.size > 1 };
    };
    if (windowTabs.length) return { windowId, stores, ...sessionOf(windowTabs), split, mode, windowVerified };
    // No tabs of the sender's own: fail-closed, only its own window stays reachable.
    return { windowId, stores, storeId: null, ambiguous: false, split, mode, windowVerified };
}

// Tabs a sender may navigate: its own window first, then other windows of the same session.
function splitSessionTabs(scope, tabs) {
    if (scope.split && (!scope.windowVerified || scope.ambiguous)) return { inWindow: [], others: [] };
    const candidates = scope.split ? tabs.filter(tab => tab.incognito === scope.mode) : tabs;
    const inWindow = candidates.filter(tab => tab.windowId === scope.windowId);
    if (scope.ambiguous) return { inWindow, others: [] };
    const others = candidates.filter(tab => {
        if (tab.windowId === scope.windowId || scope.storeId === null) return false;
        const memberships = cookieStoresForTab(scope.stores, tab.id);
        return memberships.length === 1 && memberships[0].id === scope.storeId;
    });
    return { inWindow, others };
}

async function findSchoolMosTab(preferredWindowId = null, { requireWindow = false } = {}) {
    const tabs = await chrome.tabs.query({ url: ["https://school.mos.ru/*"] });
    if (!Array.isArray(tabs) || tabs.length === 0) return null;

    const scope = await readNavigationScope(preferredWindowId);
    const { inWindow, others } = splitSessionTabs(scope, tabs);
    const activeInWin = inWindow.find(t => t.active);
    if (activeInWin) return activeInWin;
    if (inWindow.length) return inWindow[0];
    if (requireWindow) return null;

    return others.find(t => t.active) || others[0] || null;
}

const pendingTeacherChecks = new Map();
const activeHomeworkRoutes = new Map();

// Recheck the original cookie snapshot without substituting a derived year during profile verification.
async function assertTeacherContext(context) {
    if (!context.profileTab) return assertLessonTabContext(context);
    const current = await readLessonTabContext(context.profileTab, { panel: true, recheck: true });
    if (!current.profileTab || current.revision !== context.revision ||
        current.owner.storeId !== context.owner.storeId ||
        Object.keys({ ...context.headers, ...current.headers }).some(key => context.headers[key] !== current.headers[key])) {
        throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
    }
}

async function confirmTeacherSession(context) {
    const { owner, revision, headers } = context;
    const pending = pendingTeacherChecks.get(owner.tabId);
    if (pending?.revision === revision && pending.documentId === context.documentId &&
        pending.organizationId === context.organizationId && pending.panel === Boolean(context.profileTab) &&
        sameSessionOwner(pending.owner, owner)) return pending.result;

    const result = (async () => {
        await assertTeacherContext(context);
        const url = MOS_SCHOOL_ORIGIN + "/api/ej/core/teacher/v1/teacher_profiles/" +
            encodeURIComponent(owner.profileId) + "?with_assigned_groups=true&with_replacement_groups=true";
        let response;
        try {
            response = await fetch(url, { headers, credentials: "include" });
        } catch {
            throw smartPickReadError("TEACHER_CHECK_UNAVAILABLE");
        }
        const http = Number.isInteger(response.status) ? response.status : null;
        const recheck = () => assertTeacherContext(context).catch(error => {
            throw Object.assign(error, { http });
        });
        const failure = code => Object.assign(smartPickReadError(code), { http });
        await recheck();
        if (response.status === 401 || response.status === 403) throw failure("TEACHER_NOT_AUTHORIZED");
        if (!response.ok) throw failure("TEACHER_CHECK_UNAVAILABLE");
        const profile = await response.json().catch(() => null);
        await recheck();
        const school = MeshSubjectContext.normalizeMa003Id(profile?.school_integration_id);
        if (!school && !MeshSubjectContext.normalizeMa003Id(profile?.school_id)) {
            throw failure("TEACHER_NOT_AUTHORIZED");
        }
        const organizationId = school ? String(school) : null;
        if (!context.profileTab && context.organizationId && context.organizationId !== organizationId) {
            throw failure("PROFILE_CONTEXT_CHANGED");
        }
        return { http, organizationId };
    })();
    pendingTeacherChecks.set(owner.tabId, { owner, revision, result, documentId: context.documentId,
        organizationId: context.organizationId, panel: Boolean(context.profileTab) });
    try {
        return await result;
    } finally {
        if (pendingTeacherChecks.get(owner.tabId)?.result === result) pendingTeacherChecks.delete(owner.tabId);
    }
}

async function readAvailableTeacherContext(windowId, trace) {
    if (!Number.isInteger(windowId)) throw smartPickReadError("NO_JOURNAL");
    const scope = await readNavigationScope(windowId);
    if (!scope.windowVerified) throw smartPickReadError("NO_JOURNAL");
    if (scope.ambiguous) throw smartPickReadError("AMBIGUOUS_SESSION");
    const tabs = await chrome.tabs.query({ url: [MOS_SCHOOL_ORIGIN + "/*"] });
    const { inWindow, others } = splitSessionTabs(scope, tabs);
    // Private enumeration can omit the store. A live private tab must still
    // prove its store through the split worker's default cookies.
    const fallback = isSplitPrivateContext() && scope.storeId === null
        ? tabs.filter(tab => tab.windowId !== windowId && tabMatchesWorkerMode(tab))
        : others;
    const candidates = [...inWindow.filter(tab => tab.active), ...inWindow.filter(tab => !tab.active), ...fallback];
    if (!candidates.length) throw smartPickReadError("NO_JOURNAL");
    let refusal;
    let loadingJournal = false;
    for (const tab of candidates) {
        if (!MeshSubjectContext.isTeacherWorkspaceUrl(tab.url)) continue;
        if (trace?.needsSessionRefresh && tab.status === "loading") {
            loadingJournal = true;
            continue;
        }
        try {
            if (trace) Object.assign(trace, {
                stage: "tab", store: "unchecked", storeId: undefined, readNames: undefined, cookieScopes: undefined, http: null, url: tab.url
            });
            const context = await readLessonTabContext(tab, trace);
            if (scope.storeId !== null && scope.storeId !== context.owner.storeId) {
                throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
            }
            if (trace) trace.stage = "profile";
            const { http, organizationId } = await confirmTeacherSession(context);
            if (trace) Object.assign(trace, { stage: "recheck", http });
            if (context.profileTab) {
                const evidence = await inspectJournalYear(tab, context.headers, context.revision,
                    { documentId: context.documentId, organizationId });
                if (evidence?.conflict) {
                    trace.stage = "year_mismatch";
                    throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
                }
                if (!context.headers.aid && context.documentId && organizationId && evidence?.organizationId === organizationId) {
                    context.owner.academicYearId = MeshSubjectContext.normalizeAcademicYearId(evidence.academicYearId);
                }
                if (!context.owner.academicYearId) trace.cookies = await describeSessionCookies(tab.url, context.owner.storeId);
            }
            await assertTeacherContext(context);
            return { ...context, tab };
        } catch (error) {
            if (error.code === "PROFILE_CONTEXT_CHANGED") throw error;
            if (!["TEACHER_CHECK_UNAVAILABLE", "PROFILE_CONTEXT_MISSING", "TEACHER_NOT_AUTHORIZED",
                "ACADEMIC_YEAR_MISSING"].includes(error.code)) throw error;
            if (!refusal || error.code === "TEACHER_CHECK_UNAVAILABLE") {
                refusal = { error, trace: trace && { ...trace } };
            }
        }
    }
    if (!refusal && loadingJournal) throw smartPickReadError("JOURNAL_LOADING");
    if (trace && !refusal && trace.panel) {
        throw smartPickReadError("NO_TEACHER_WORKSPACE");
    }
    if (!trace || !refusal) {
        throw smartPickReadError(refusal?.error.code === "TEACHER_CHECK_UNAVAILABLE"
            ? "TEACHER_CHECK_UNAVAILABLE" : "PROFILE_CONTEXT_MISSING");
    }
    Object.assign(trace, refusal.trace);
    throw refusal.error;
}

// Only return fixed names and flags. Cookie values, URLs and store IDs stay in the worker.
async function describeSessionCookies(url, storeId) {
    if (!url || !chrome.cookies?.getAll) return null;
    async function describe(target) {
        // Match getSmartPickCookie: split private workers use their default store.
        const query = { url: target };
        if (storeId !== undefined && !isSplitPrivateContext()) query.storeId = storeId;
        const cookies = await chrome.cookies.getAll(query);
        if (storeId !== undefined && cookies.some(cookie => cookie.storeId !== storeId)) return null;
        const flags = {};
        for (const name of schoolCookieNames) {
            const matches = cookies.filter(cookie => cookie.name === name);
            flags[name] = {
                present: matches.some(cookie => Boolean(cookie.value)),
                conflict: new Set(matches.map(cookie => cookie.value)).size > 1,
                multipleDomains: new Set(matches.map(cookie => cookie.domain)).size > 1,
                multiplePaths: new Set(matches.map(cookie => cookie.path)).size > 1
            };
        }
        return flags;
    }
    try {
        const root = await describe(MOS_SCHOOL_ORIGIN);
        const page = await describe(url);
        return root && page ? { root, page } : null;
    } catch { return null; }
}

async function readPanelTeacherSession(windowId, panel = false, needsSessionRefresh = false) {
    if (isSplitSessionMode()) {
        const trace = { stage: "navigation", store: "unchecked", http: null, panel, needsSessionRefresh };
        try {
            const context = await readAvailableTeacherContext(windowId, trace);
            if (!context.owner.academicYearId) {
                const { store, http, cookies, readNames, cookieScopes } = trace;
                return { state: "profile_only", diagnostic: { stage: "profile", code: "ACADEMIC_YEAR_MISSING",
                    year: "missing", store, http, cookies, readNames, cookieScopes } };
            }
            const { profileId, academicYearId, windowId: journalWindowId } = context.owner;
            return { state: "authorized", url: context.tab.url, profileId, academicYearId, journalWindowId };
        } catch (error) {
            const { stage, store, url } = trace;
            const http = Number.isInteger(error?.http) ? error.http : trace.http;
            const states = {
                JOURNAL_LOADING: "loading_journal",
                NO_JOURNAL: "missing", NO_TEACHER_WORKSPACE: "workspace_missing", AMBIGUOUS_SESSION: "ambiguous",
                PROFILE_CONTEXT_CHANGED: "checking", TEACHER_CHECK_UNAVAILABLE: "unavailable",
                COOKIE_READ_FAILED: "unavailable", ACADEMIC_YEAR_MISSING: "year_missing",
                PROFILE_CONTEXT_MISSING: stage === "store" ? "store_unverified" :
                    stage === "token" || stage === "navigation" ? "signed_out" : "incomplete",
                TEACHER_NOT_AUTHORIZED: http === 401 ? "signed_out" : http === 403 ? "denied" : "invalid_profile"
            };
            const code = typeof error?.code === "string" && Object.hasOwn(states, error.code) ? error.code : "CHECK_FAILED";
            const state = states[code] || "unavailable";
            if (state === "loading_journal") return { state };
            const year = code === "ACADEMIC_YEAR_MISSING" && ["missing", "invalid"].includes(error.year)
                ? error.year : undefined;
            if (!panel) return { state };
            // Before a token is available only the default-store lookup is meaningful.
            const cookies = trace.storeId !== undefined || stage === "token"
                ? await describeSessionCookies(url, trace.storeId) : null;
            const pageOnly = stage === "token" && !cookies?.root.aupd_token.present && cookies?.page.aupd_token.present;
            return { state: pageOnly ? "cookie_mismatch" : state,
                diagnostic: { stage, code, store, http, cookies, year, readNames: trace.readNames, cookieScopes: trace.cookieScopes } };
        }
    }
    if (!Number.isInteger(windowId)) return { state: "missing" };
    const tabs = (await chrome.tabs.query({ url: [MOS_SCHOOL_ORIGIN + "/*"] }))
        .filter(tab => tab.url?.startsWith(MOS_SCHOOL_ORIGIN + "/"));
    if (!tabs.some(tab => tab.windowId === windowId)) return { state: "missing" };
    // Tabs of other windows and sessions do not make this window ambiguous (NSC-NAV-001).
    const scope = await readNavigationScope(windowId);
    if (!scope.windowVerified) return { state: "missing" };
    if (scope.ambiguous) return { state: "ambiguous" };
    if (!isSplitPrivateContext()) {
        const token = scope.storeId === null ? null
            : await readLessonCookie(MOS_SCHOOL_ORIGIN, "aupd_token", scope.storeId);
        if (!token?.value) return { state: "signed_out" };
    }

    const tab = await findSchoolMosTab(windowId, { requireWindow: true });
    try {
        const context = await readLessonTabContext(tab);
        if (isSplitPrivateContext() && scope.storeId !== null && scope.storeId !== context.owner.storeId) {
            throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
        }
        await confirmTeacherSession(context);
        // UI readiness is tied to the selected authenticated tab, including after a tab switch.
        const selected = await findSchoolMosTab(windowId, { requireWindow: true });
        if (selected?.id !== tab.id || selected?.url !== tab.url) return { state: "checking" };
        await assertLessonTabContext(context);
        const { profileId, academicYearId } = context.owner;
        return { state: "authorized", url: tab.url, profileId, academicYearId };
    } catch (error) {
        if (error.code === "PROFILE_CONTEXT_CHANGED") return { state: "checking" };
        return { state: error.code === "TEACHER_CHECK_UNAVAILABLE" ? "unavailable" : "signed_out" };
    }
}

async function findSchoolRulesTab(windowId) {
    const tabs = await chrome.tabs.query({ url: [MOS_SCHOOL_ORIGIN + "/*"] });
    const scope = await readNavigationScope(windowId);
    const { inWindow, others } = splitSessionTabs(scope, Array.isArray(tabs) ? tabs : []);
    const candidates = [...inWindow, ...others]
        .filter(tab => /^\/(?:teacher|journal|journal-app|grade)(?:\/|$)/.test(new URL(tab.url).pathname));
    return candidates.find(tab => tab.windowId === windowId && tab.active) ||
        candidates.find(tab => tab.windowId === windowId) || candidates[0] || null;
}

async function broadcastSchoolMosAvailability(preferredWindowId = null) {
    const meshTab = await findSchoolMosTab(preferredWindowId);
    const url = meshTab?.url || "";
    const isSchoolMos = Boolean(meshTab);
    chrome.runtime.sendMessage({
        target: "sidepanel",
        type: "context_changed",
        url,
        isSchoolMos,
        isJournal: isSchoolMos,
        windowId: preferredWindowId
    }).catch(() => {});
}

function invalidateLessonsSchedule(windowId, reason) {
    if (Number.isInteger(windowId)) {
        const revision = scheduleWindowRevisions.get(windowId) || 0;
        scheduleWindowRevisions.set(windowId, revision + 1);
    }
    chrome.runtime.sendMessage({
        target: "sidepanel", type: "lessons_schedule_invalidated", windowId
    }).catch(() => {});
    chrome.runtime.sendMessage({ target: "sidepanel", type: "mesh_context_changed", windowId, reason }).catch(() => {});
}

chrome.cookies?.onChanged?.addListener(({ cookie }) => {
    if (!affectsLessonContext(cookie)) return;
    if (cookie.name !== "aid") yearBoundary = Date.now() + 1;
    lessonContextRevision += 1;
    invalidateLessonsSchedule(undefined, "authorization_changed");
    tickLessonsRun({ allowBgTab: false }).catch(() => {});
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    invalidateLessonsSchedule(windowId, "tab_activated");
    untrackPendingCloseTab(tabId).catch(() => {});
    chrome.tabs.get(tabId, (tab) => {
        if (!chrome.runtime.lastError && tab) {
            lastTabUrlMap.set(tabId, tab.url || "");
        }
        broadcastSchoolMosAvailability(windowId).catch(() => {});
    });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!tabMatchesWorkerMode(tab)) return;
    const nextUrl = changeInfo.url || tab?.url || "";
    const prevUrl = lastTabUrlMap.get(tabId);
    if (changeInfo.status === "loading" && /^https:\/\/school\.mos\.ru(?:\/|$)/.test(nextUrl) &&
        !changeInfo.url) invalidateLessonsSchedule(tab?.windowId);
    // A restored tab can finish loading without a URL change, after the first store lookup.
    if (changeInfo.status === "complete" && !changeInfo.url &&
        (prevUrl === undefined || prevUrl === nextUrl) && MeshSubjectContext.isTeacherWorkspaceUrl(nextUrl)) {
        invalidateLessonsSchedule(undefined, "journal_routing_changed");
    }
    if (changeInfo.url || (prevUrl !== undefined && prevUrl !== nextUrl)) {
        if (MeshSubjectContext.isTeacherWorkspaceUrl(prevUrl) && !MeshSubjectContext.isTeacherWorkspaceUrl(nextUrl)) {
            lessonContextRevision += 1;
            invalidateLessonsSchedule(undefined, "authorization_changed");
            tickLessonsRun({ allowBgTab: false }).catch(() => {});
        }
        lastTabUrlMap.set(tabId, nextUrl);
        invalidateLessonsSchedule(tab?.windowId);
        if (MeshSubjectContext.isTeacherWorkspaceUrl(nextUrl)) invalidateLessonsSchedule(undefined, "journal_routing_changed");
        broadcastSchoolMosAvailability(tab?.windowId).catch(() => {});
        if (/^https:\/\/school\.mos\.ru(?:\/|$)/.test(nextUrl) && chrome.tabs.sendMessage) {
            sendMessageToTabOnce(tabId, { action: "school_rules_context_changed" }).catch(() => {});
        }
    }
});

chrome.tabs.onDetached?.addListener(tabId => {
    detachedLessonTabs.set(tabId, Date.now());
});

chrome.tabs.onAttached?.addListener((tabId, info) => {
    detachedLessonTabs.delete(tabId);
    invalidateLessonsSchedule(undefined, "journal_routing_changed");
    tickLessonsRun({ allowBgTab: false }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId, info) => {
    detachedLessonTabs.delete(tabId);
    if (MeshSubjectContext.isTeacherWorkspaceUrl(lastTabUrlMap.get(tabId))) {
        lessonContextRevision += 1;
        invalidateLessonsSchedule(undefined, "authorization_changed");
    }
    invalidateLessonsSchedule(info?.windowId);
    tickLessonsRun({ allowBgTab: false }).catch(() => {});
    untrackPendingCloseTab(tabId).catch(() => {});
    lastTabUrlMap.delete(tabId);
    broadcastSchoolMosAvailability(info?.windowId).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const action = msg?.action;
    if (isSplitSessionMode() && sender?.tab &&
        (!tabMatchesWorkerMode(sender.tab) ||
            (Number.isInteger(msg?.windowId) && msg.windowId !== sender.tab.windowId))) {
        sendResponse?.(action === "teacher_session:state"
            ? { state: "missing" }
            : { ok: false, code: "PROFILE_CONTEXT_CHANGED" });
        return false;
    }

    if (action === "private_settings:read" && isSplitPrivateContext() &&
        sender?.tab?.incognito === true && sender.frameId === 0 &&
        sender.tab.url?.startsWith(MOS_SCHOOL_ORIGIN + "/")) {
        globalThis.MeshPrivateStorage.get("settings", sender.tab.windowId ?? null)
            .then(({ settings }) => sendResponse({ ok: true, settings }))
            .catch(() => sendResponse({ ok: false }));
        return true;
    }

    if (action === "teacher_session:state") {
        const panel = !sender?.tab && Boolean(sender?.url) && sender.url === chrome.runtime.getURL?.("sidepanel.html");
        readPanelTeacherSession(msg.windowId, panel, panel && msg.needsSessionRefresh === true).then(({ profileId, academicYearId, journalWindowId, ...result }) => {
            sendResponse?.(panel && profileId ? { ...result, profileId, academicYearId, journalWindowId } : result);
        })
            .catch(() => sendResponse?.({ state: "unavailable" }));
        return true;
    }

    if (action && action.startsWith("reports:")) {
        withReportHistoryLock(async () => {
            try {
                if (!["reports:list", "reports:get", "reports:save", "reports:delete", "reports:clear"].includes(action)) {
                    sendResponse?.({ ok: false, code: "UNKNOWN_ACTION", error: "Неизвестная команда отчётов." });
                    return;
                }
                const context = await readReportsContext(action, msg, sender);
                const owner = reportOwner(context.owner);
                const privateWindowId = context.owner.windowId;
                const profileContext = globalThis.MeshSubjectContext.normalizeProfileContext(context.owner);
                const data = await readWorkingStorageValues(REPORT_HISTORY_STORAGE_KEY, privateWindowId);
                const history = Array.isArray(data?.[REPORT_HISTORY_STORAGE_KEY]) ? data[REPORT_HISTORY_STORAGE_KEY] : [];
                if (action === "reports:list") {
                    const reports = history.filter(r => ownsReport(r, owner)).slice(0, REPORT_HISTORY_LIMIT).map(publicReport);
                    await assertReportsContext(context);
                    sendResponse?.({ ok: true, reports, profileContext });
                    return;
                }

                if (action === "reports:get") {
                    if ((typeof msg.id !== "string" && typeof msg.id !== "number") || !String(msg.id).trim()) {
                        sendResponse?.({ ok: false, code: "INVALID_ID", error: "Не указан корректный ID отчёта" });
                        return;
                    }
                    const targetId = String(msg.id).trim();
                    const idx = history.findIndex((r, i) => ownsReport(r, owner) &&
                        (buildStableLegacyId(r, i) === targetId || String(r.id) === targetId || String(r.runId) === targetId));
                    const report = idx >= 0 ? publicReport(history[idx], idx) : null;
                    await assertReportsContext(context);
                    if (!report) {
                        sendResponse?.({ ok: false, code: "REPORT_NOT_FOUND", error: "Отчёт не найден или был удалён" });
                        return;
                    }
                    sendResponse?.({ ok: true, report, profileContext });
                    return;
                }

                if (action === "reports:save") {
                    const raw = msg.report;
                    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                        sendResponse?.({ ok: false, code: "INVALID_PAYLOAD", error: "Некорректные данные отчёта" });
                        return;
                    }

                    const assistantId = typeof raw.assistantId === "string" ? raw.assistantId.trim() : "";
                    if (!assistantId || assistantId === "lessons" || !/^[a-z0-9_-]{2,40}$/i.test(assistantId)) {
                        sendResponse?.({ ok: false, code: "INVALID_ASSISTANT", error: "Недопустимый тип отчёта для reports:save" });
                        return;
                    }

                    if (raw.mode !== undefined && raw.mode !== "background" && raw.mode !== "realtime") {
                        sendResponse?.({ ok: false, code: "INVALID_PAYLOAD", error: "Поле mode должно быть 'background' или 'realtime'" });
                        return;
                    }

                    if (assistantId === "no-homework") {
                        if (!owner.academicYearId) throw smartPickReadError("PROFILE_CONTEXT_MISSING");
                        const homework = validateHomeworkReport(raw.homework);
                        const entry = { id: generateReportId(), owner, assistantId, assistant: "Без ДЗ", createdAt: new Date().toISOString(), homework };
                        history.unshift(entry);
                        await assertReportsContext(context);
                        await writeWorkingStorageValues({ [REPORT_HISTORY_STORAGE_KEY]: history }, privateWindowId);
                        broadcastReportsUpdated();
                        await assertReportsContext(context);
                        sendResponse?.({ ok: true, id: entry.id, report: publicReport(entry) });
                        return;
                    }

                    // R-036: валидация числовых полей summary и allowlist полей
                    const ALLOWED_SUMMARY_KEYS = ["classes", "success", "skipped", "noData", "errors", "disputed"];
                    let cleanSummary;
                    if (raw.summary !== undefined) {
                        if (!raw.summary || typeof raw.summary !== "object" || Array.isArray(raw.summary)) {
                            sendResponse?.({ ok: false, code: "INVALID_PAYLOAD", error: "Поле summary должно быть объектом" });
                            return;
                        }
                        cleanSummary = {};
                        for (const key of ALLOWED_SUMMARY_KEYS) {
                            if (raw.summary[key] !== undefined) {
                                const val = raw.summary[key];
                                if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
                                    sendResponse?.({ ok: false, code: "INVALID_PAYLOAD", error: `Поле summary.${key} должно быть конечным неотрицательным числом` });
                                    return;
                                }
                                cleanSummary[key] = val;
                            }
                        }
                    }

                    // R-036: allowlist полей элементов items
                    const ALLOWED_ITEM_KEYS = ["className", "student", "status", "avg", "absencePct", "note", "disputed"];
                    let cleanItems;
                    if (raw.items !== undefined) {
                        if (!Array.isArray(raw.items) || raw.items.some((i) => !i || typeof i !== "object" || Array.isArray(i))) {
                            sendResponse?.({ ok: false, code: "INVALID_PAYLOAD", error: "Поле items должно быть массивом объектов" });
                            return;
                        }
                        cleanItems = raw.items.map((item) => {
                            const out = {};
                            for (const key of ALLOWED_ITEM_KEYS) {
                                if (item[key] !== undefined) {
                                    out[key] = item[key];
                                }
                            }
                            if (assistantId === "skills") {
                                const { normalizeMa003Id } = MeshSubjectContext;
                                const groupId = normalizeMa003Id(item.groupId);
                                const subjectId = normalizeMa003Id(item.subjectId);
                                if (groupId) out.groupId = groupId;
                                if (subjectId) {
                                    out.subjectId = subjectId;
                                    if (typeof item.subjectName === "string" && item.subjectName.trim()) {
                                        out.subjectName = item.subjectName.trim().slice(0, 500);
                                    }
                                }
                                if (Number.isSafeInteger(item.studentRef) &&
                                    item.studentRef > 0 && item.studentRef <= raw.items.length) {
                                    out.studentRef = item.studentRef;
                                }
                            }
                            return out;
                        });
                    }

                    // R-036: сохраняем только разрешённые поля отчёта (allowlist)
                    const entry = {
                        id: generateReportId(),
                        owner: reportOwner(context.owner),
                        assistantId,
                        assistant: typeof raw.assistant === "string" && raw.assistant.trim() ? raw.assistant.trim() : assistantId,
                        createdAt: typeof raw.createdAt === "string" && raw.createdAt.trim() ? raw.createdAt : new Date().toISOString(),
                        ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
                        ...(raw.stopped !== undefined ? { stopped: Boolean(raw.stopped) } : {}),
                        ...(cleanSummary !== undefined ? { summary: cleanSummary } : {}),
                        ...(cleanItems !== undefined ? { items: cleanItems } : {})
                    };
                    history.unshift(entry);
                    await assertReportsContext(context);
                    await writeWorkingStorageValues({ [REPORT_HISTORY_STORAGE_KEY]: history }, privateWindowId);
                    broadcastReportsUpdated();
                    await assertReportsContext(context);
                    sendResponse?.({ ok: true, id: entry.id, report: publicReport(entry) });
                    return;
                }

                if (action === "reports:delete") {
                    requireInitiatingProfile(msg.profileContext, context.owner);
                    if ((typeof msg.id !== "string" && typeof msg.id !== "number") || !String(msg.id).trim()) {
                        sendResponse?.({ ok: false, code: "INVALID_ID", error: "Не указан корректный ID отчёта" });
                        return;
                    }
                    const targetId = String(msg.id).trim();
                    const target = history.find((r, idx) => ownsReport(r, owner) &&
                        (String(r.id) === targetId || buildStableLegacyId(r, idx) === targetId));
                    if (!target) {
                        sendResponse?.({ ok: false, code: "REPORT_NOT_FOUND", error: "Отчёт уже удалён" });
                        return;
                    }
                    const update = await prepareReportHistoryWrite(
                        history.filter(r => r !== target), target.runId && target.finalized === true ? [target.runId] : []
                    );
                    await assertReportsContext(context);
                    await writeWorkingStorageValues(update, privateWindowId);
                    broadcastReportsUpdated();
                    await assertReportsContext(context);
                    sendResponse?.({ ok: true, deletedId: targetId });
                    return;
                }

                if (action === "reports:clear") {
                    requireInitiatingProfile(msg.profileContext, context.owner);
                    const retained = [];
                    const finalizedRunIds = [];
                    for (const record of history) {
                        if (!ownsReport(record, owner)) retained.push(record);
                        else if (record.runId && record.finalized === true) finalizedRunIds.push(record.runId);
                    }
                    const update = await prepareReportHistoryWrite(retained, finalizedRunIds);
                    await assertReportsContext(context);
                    await writeWorkingStorageValues(update, privateWindowId);
                    broadcastReportsUpdated();
                    await assertReportsContext(context);
                    sendResponse?.({ ok: true });
                    return;
                }

            } catch (err) {
                const code = [
                    "PROFILE_CONTEXT_MISSING", "PROFILE_CONTEXT_CHANGED", "ACADEMIC_YEAR_MISSING",
                    "ACADEMIC_YEAR_SOURCE_MISMATCH", "UNAUTHORIZED_SENDER", "NO_JOURNAL",
                    "AMBIGUOUS_SESSION", "TEACHER_NOT_AUTHORIZED", "TEACHER_CHECK_UNAVAILABLE"
                ].includes(err?.code) ? err.code : "STORAGE_ERROR";
                sendResponse?.({ ok: false, code, error: "Не удалось выполнить операцию с отчётами." });
            }
        }).catch(() => {});
        return true;
    }

    if (action === "smart_pick:lesson" || msg?.type === "PICK_SCENARIO_FOR_LESSON") {
        (async () => {
            try {
                const payload = msg.payload || msg;
                if (sender?.frameId !== 0) throw smartPickReadError("PROFILE_CONTEXT_MISSING");
                const initiating = await readLessonTabContext(sender.tab);
                requireInitiatingProfile(msg.profileContext, initiating.owner);
                if (isSplitSessionMode()) await confirmTeacherSession(initiating);
                smartPickContexts.set(initiating.headers, initiating);
                // No documented source binds program IDs to this request.
                const result = await pickScenarioForLesson({
                    ...payload, subjectProgramIds: [], programStatus: "unknown"
                }, initiating);
                await assertSmartPickContext(initiating.headers);
                sendResponse?.({ ok: true, result });
            } catch (err) {
                const code = typeof err?.code === "string" ? err.code : "SMART_PICK_READ_FAILED";
                sendResponse?.({ ok: false, code, error: code });
            }
        })();
        return true;
    }

    if (action && action.startsWith("lessons_run:")) {
        (async () => {
            const windowId = sender?.tab?.windowId ?? msg.windowId;
            if (!Number.isInteger(windowId)) throw smartPickReadError("PROFILE_CONTEXT_MISSING");
            if (action === "lessons_run:start") {
                await withRunStateLock(async () => {
                    if (sender?.frameId !== 0) throw smartPickReadError("PROFILE_CONTEXT_MISSING");
                    const initiating = await readLessonTabContext(sender.tab);
                    const { owner } = initiating;
                    requireInitiatingProfile(msg.profileContext, owner);
                    if (isSplitSessionMode()) await confirmTeacherSession(initiating);
                    if (msg.scheduleDate !== globalThis.MeshSubjectContext.getMoscowScheduleTime().date) {
                        throw smartPickReadError("SCHEDULE_DAY_CHANGED");
                    }
                    const existing = await readActiveLessonsRunState();
                    if (isRunStateActive(existing)) {
                        const current = await requireRunOwner(existing.owner, existing.runId);
                        if (!sameSessionOwner(owner, current.owner)) throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
                        sendResponse?.({
                            ok: false,
                            code: "RUN_ALREADY_ACTIVE",
                            error: "Запуск уроков уже активен. Сначала остановите текущий проход.",
                            activeRunId: existing.runId || null,
                            revision: Number(existing.revision) || 0
                        });
                        return;
                    }

                    const rawQueue = Array.isArray(msg.queue) ? msg.queue : [];
                    if (!rawQueue.length) {
                        sendResponse?.({ ok: false, error: "Очередь уроков пуста" });
                        return;
                    }

                    const now = Date.now();
                    const queue = rawQueue.map((raw) => {
                        const item = {};
                        for (const key of ["id", "className", "subjectName", "displayTitle", "lessonName", "startTime",
                            "endTime", "scheduledStartAt", "scheduledEndAt", "startsAt", "endsAt", "launchUrl",
                            "materialId", "pickedBySmartPick", "pickedSource", "scenarioTitle"]) {
                            if (["string", "number", "boolean"].includes(typeof raw?.[key])) item[key] = raw[key];
                        }
                        const launch = validateScenarioLaunchUrl(item.launchUrl);
                        item.launchUrl = launch.ok ? launch.normalizedUrl : "";
                        if (!launch.ok) item.launchUrlError = launch.error;
                        const scheduledStartAt = Number.isFinite(Number(item.scheduledStartAt ?? item.startsAt))
                            ? Number(item.scheduledStartAt ?? item.startsAt)
                            : resolveScheduleTimestamp(item.startTime, now);
                        const scheduledEndAt = Number.isFinite(Number(item.scheduledEndAt ?? item.endsAt))
                            ? Number(item.scheduledEndAt ?? item.endsAt)
                            : resolveScheduleTimestamp(item.endTime, now);
                        return {
                            ...item,
                            ...(scheduledStartAt ? { scheduledStartAt } : {}),
                            ...(scheduledEndAt ? { scheduledEndAt } : {}),
                            state: LESSON_ITEM_STATES.PENDING,
                            launchOpened: false,
                            timerCompleted: false,
                            completed: false,
                            openFailed: false
                        };
                    });

                    const runId = generateRunId(now);
                    const browserSessionId = await getOrCreateBrowserSessionId();
                    let startIdx = -1;
                    let openedTabId = null;
                    let lastOpenError = "NO_LAUNCH_URL";
                    let currentRevision = 0;

                    for (let i = 0; i < queue.length; i++) {
                        const slot = getLessonSlot(queue[i], now, Date.now(), msg.scheduleDate);
                        if (slot.timeState === "upcoming") {
                            const waiting = await persistLessonWait({
                                runId, browserSessionId, createdAt: now, scheduleDate: msg.scheduleDate,
                                startingScheduleDate: msg.scheduleDate,
                                revision: currentRevision, durationSec: LESSON_TIMER_SECONDS,
                                allRemaining: Boolean(msg.allRemaining), autoAttach: Boolean(msg.autoAttach), owner, queue
                            }, i, slot.start, now);
                            await requireRunOwner(owner, runId, windowId, initiating);
                            await assertStartingScheduleDay(msg.scheduleDate, runId);
                            const snap = buildLessonsSnapshot(waiting, now);
                            broadcastLessonsPanelUpdate(owner, {
                                type: "progress", canOpenOnScreen: false, className: snap.state.classLabel,
                                studentName: snap.state.stageLabel, counterText: snap.state.counterText, percent: 0
                            });
                            sendResponse?.({ ok: true, ...snap });
                            return;
                        }
                        if (slot.timeState !== "current") {
                            queue[i].state = LESSON_ITEM_STATES.SKIPPED;
                            lastOpenError = slot.timeState === "past" ? "SCHEDULE_EXPIRED" : "SCHEDULE_UNVERIFIED";
                            queue[i].skippedReason = lastOpenError;
                            continue;
                        }
                        queue[i].state = LESSON_ITEM_STATES.OPENING;
                        currentRevision += 1;
                        // R-019: сохраняем opening, runId, currentIndex и revision ДО вызова chrome.tabs.create
                        await writeLessonsRunState({
                            runId,
                            startingScheduleDate: msg.scheduleDate,
                            scheduleDate: msg.scheduleDate,
                            browserSessionId,
                            revision: currentRevision,
                            createdAt: now,
                            updatedAt: now,
                            status: RUN_STATUSES.RUNNING,
                            paused: false,
                            currentIndex: i,
                            durationSec: LESSON_TIMER_SECONDS,
                            remainingSec: LESSON_TIMER_SECONDS,
                            allRemaining: Boolean(msg.allRemaining),
                            autoAttach: Boolean(msg.autoAttach),
                            owner,
                            queue
                        });

                        const openRes = await openLessonTab(queue[i]?.launchUrl, {
                            active: false,
                            holdMs: LESSON_BG_TAB_HOLD_MS,
                            runId,
                            lessonId: queue[i]?.id ?? null,
                            launchUrlError: queue[i].launchUrlError,
                            scheduleDate: msg.scheduleDate,
                            lessonSlot: { item: queue[i], referenceMs: now },
                            owner,
                            initiating
                        });
                        if (openRes.skipped) {
                            queue[i].state = LESSON_ITEM_STATES.SKIPPED;
                            queue[i].skippedReason = openRes.error;
                            lastOpenError = openRes.error;
                            continue;
                        }
                        if (openRes.ok) {
                            startIdx = i;
                            openedTabId = openRes.tabId ?? null;
                            queue[i].launchOpened = true;
                            queue[i].openedTabId = openedTabId;
                            queue[i].state = LESSON_ITEM_STATES.RUNNING;
                            break;
                        }
                        queue[i].launchOpened = false;
                        queue[i].timerCompleted = false;
                        queue[i].completed = false;
                        queue[i].openFailed = true;
                        queue[i].errorReason = openRes.error;
                        queue[i].state = LESSON_ITEM_STATES.OPEN_FAILED;
                        lastOpenError = openRes.error;
                    }

                    if (startIdx < 0) {
                        const failedState = {
                            owner,
                            runId,
                            browserSessionId,
                            revision: currentRevision + 1,
                            createdAt: now,
                            updatedAt: now,
                            status: RUN_STATUSES.FAILED,
                            queue
                        };
                        const report = await trySaveFinalLessonsReport(failedState, {
                            completedCount: 0,
                            stopped: false,
                            finalized: true
                        });
                        await writeLessonsRunState(null);
                        await requireRunOwner(owner, runId, windowId, initiating);
                        broadcastLessonsPanelUpdate(owner, {
                            type: "error",
                            title: "Ошибка запуска урока",
                            summary: `Не удалось открыть ни один сценарий (${lastOpenError}).` +
                                (report.reportErrorCode ? " " + REPORT_STORAGE_NOTICE : ""),
                            isError: true,
                            ...report
                        });
                        sendResponse?.({
                            ok: false,
                            code: "OPEN_TAB_FAILED",
                            error: lastOpenError,
                            ...report
                        });
                        return;
                    }

                    const startedAt = Date.now();
                    const state = {
                        runId,
                        scheduleDate: msg.scheduleDate,
                        browserSessionId,
                        revision: currentRevision + 1,
                        createdAt: now,
                        updatedAt: now,
                        status: RUN_STATUSES.RUNNING,
                        paused: false,
                        currentIndex: startIdx,
                        durationSec: LESSON_TIMER_SECONDS,
                        remainingSec: LESSON_TIMER_SECONDS,
                        lessonStartedAt: startedAt,
                        lessonEndsAt: startedAt + LESSON_TIMER_SECONDS * 1000,
                        bgTabOpenedForIndex: startIdx,
                        allRemaining: Boolean(msg.allRemaining),
                        autoAttach: Boolean(msg.autoAttach),
                        owner,
                        queue
                    };
                    await writeLessonsRunState(state);
                    await requireRunOwner(owner, runId, windowId, initiating);
                    await assertStartingScheduleDay(msg.scheduleDate, runId);
                    await ensureLessonsLoopRunning();

                    const snap = buildLessonsSnapshot(state, startedAt);
                    broadcastLessonsPanelUpdate(owner, {
                        type: "progress",
                        canOpenOnScreen: snap.state.canOpenOnScreen,
                        className: snap.state.classLabel,
                        studentName: "Урок был начат",
                        counterText: snap.state.counterText,
                        percent: 2
                    });
                    sendResponse?.({ ok: true, ...snap });
                });
                return;
            }

            if (action === "lessons_run:state") {
                await withRunStateLock(async () => {
                    const now = Date.now();
                    let state = await readActiveLessonsRunState();
                    if (!state) {
                        sendResponse?.({ ok: true, ...buildLessonsSnapshot(null, now) });
                        return;
                    }

                    const initiating = await requireRunOwner(state.owner, state.runId, windowId).catch(error => {
                        if (error.code === "RUN_IN_OTHER_WINDOW") return null;
                        throw error;
                    });
                    if (!initiating) {
                        sendResponse?.({ ok: true, ...buildLessonsSnapshot(null, now) });
                        return;
                    }
                    state = await reconcileStateAfterRestart(state, now);

                    if (state.status === RUN_STATUSES.AWAITING_RESUME) {
                        await requireRunOwner(state.owner, state.runId, windowId, initiating);
                        sendResponse?.({ ok: true, ...buildLessonsSnapshot(state, now) });
                        return;
                    }

                    if (state.status === RUN_STATUSES.RUNNING && !state.paused && !state.waitUntil && computeRemainingSeconds(state, now) <= 0) {
                        const idx = Math.max(0, Math.min(state.queue.length - 1, Number(state.currentIndex) || 0));
                        const cur = state.queue[idx];
                        if (cur && cur.launchOpened === true && !cur.openFailed && !cur.timerCompleted) {
                            cur.timerCompleted = true;
                            cur.completed = true;
                            cur.state = LESSON_ITEM_STATES.TIMER_COMPLETED;
                        }
                        const updated = {
                            ...state,
                            remainingSec: 0,
                            revision: nextRevision(state),
                            updatedAt: now
                        };
                        await writeLessonsRunState(updated);
                        await requireRunOwner(updated.owner, updated.runId, windowId, initiating);
                        sendResponse?.({ ok: true, ...buildLessonsSnapshot(updated, now) });
                        return;
                    }

                    if (state.status === RUN_STATUSES.RUNNING) {
                        await ensureLessonsLoopRunning(state.waitUntil);
                    }
                    await requireRunOwner(state.owner, state.runId, windowId, initiating);
                    sendResponse?.({ ok: true, ...buildLessonsSnapshot(state, now) });
                });
                return;
            }

            if (action === "lessons_run:pause") {
                await withRunStateLock(async () => {
                    const state = await readActiveLessonsRunState();
                    if (!state || state.status !== RUN_STATUSES.RUNNING) {
                        sendResponse?.({ ok: false });
                        return;
                    }
                    const initiating = await requireRunOwner(state.owner, state.runId, windowId);
                    const now = Date.now();
                    const rem = computeRemainingSeconds(state, now);
                    const idx = Math.max(0, Math.min(state.queue.length - 1, Number(state.currentIndex) || 0));
                    if (state.queue[idx] && state.queue[idx].state === LESSON_ITEM_STATES.RUNNING) {
                        state.queue[idx].state = LESSON_ITEM_STATES.PAUSED;
                    }
                    const next = {
                        ...state,
                        status: RUN_STATUSES.PAUSED,
                        revision: nextRevision(state),
                        updatedAt: now,
                        paused: true,
                        remainingSec: rem,
                        lessonEndsAt: null
                    };
                    await writeLessonsRunState(next);
                    clearLessonsAlarmSafe(LESSONS_START_ALARM_NAME);
                    await requireRunOwner(next.owner, next.runId, windowId, initiating);
                    const snap = buildLessonsSnapshot(next, now);
                    broadcastLessonsPanelUpdate(next.owner, {
                        type: "paused",
                        canOpenOnScreen: snap.state.canOpenOnScreen,
                        isPaused: true,
                        className: snap.state.classLabel,
                        studentName: snap.state.stageLabel,
                        counterText: snap.state.counterText,
                        percent: snap.state.percent
                    });
                    sendResponse?.({ ok: true, ...snap });
                });
                return;
            }

            if (action === "lessons_run:resume") {
                await withRunStateLock(async () => {
                    let state = await readActiveLessonsRunState();
                    if (!state || (state.status !== RUN_STATUSES.RUNNING && state.status !== RUN_STATUSES.PAUSED && state.status !== RUN_STATUSES.AWAITING_RESUME)) {
                        sendResponse?.({ ok: false });
                        return;
                    }

                    const initiating = await requireRunOwner(state.owner, state.runId, windowId);
                    const now = Date.now();
                    state = await reconcileStateAfterRestart(state, now);
                    if (!state) {
                        sendResponse?.({ ok: false });
                        return;
                    }

                    const durationSec = Number(state.durationSec) || LESSON_TIMER_SECONDS;
                    const wasAwaitingResume = state.status === RUN_STATUSES.AWAITING_RESUME;
                    const initialIdx = Math.max(0, Math.min(state.queue.length - 1, Number(state.currentIndex) || 0));
                    let idx = initialIdx;
                    let item = state.queue[idx];
                    let switchedItem = false;

                    const pauseDurationMs = state.updatedAt ? Math.max(0, now - Number(state.updatedAt)) : 0;
                    const currentExpired = item ? isLessonExpiredBySchedule(item, now, state.createdAt) === true : false;
                    if (item && !TERMINAL_ITEM_STATES.has(item.state) && (currentExpired || (item.launchOpened && state.status === RUN_STATUSES.PAUSED && pauseDurationMs >= LONG_ABSENCE_THRESHOLD_MS))) {
                        if (item.launchOpened && !item.timerCompleted) {
                            item.state = LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN;
                            item.interruptedReason = currentExpired ? "SCHEDULE_EXPIRED_DURING_PAUSE" : "LONG_PAUSE_EXPIRED";
                        } else if (!item.launchOpened) {
                            item.state = LESSON_ITEM_STATES.SKIPPED;
                            item.skippedReason = "SCHEDULE_EXPIRED";
                        }
                    }
                    for (let i = idx + 1; i < state.queue.length; i++) {
                        const futureItem = state.queue[i];
                        if (!futureItem || futureItem.openFailed || TERMINAL_ITEM_STATES.has(futureItem.state)) continue;
                        if (!futureItem.launchOpened && isLessonExpiredBySchedule(futureItem, now, state.createdAt) === true) {
                            futureItem.state = LESSON_ITEM_STATES.SKIPPED;
                            futureItem.skippedReason = "SCHEDULE_EXPIRED";
                        }
                    }

                    if (!item || TERMINAL_ITEM_STATES.has(item.state) || item.openFailed || !item.launchOpened) {
                        const startSearchIdx = (item && TERMINAL_ITEM_STATES.has(item.state)) ? idx + 1 : idx;
                        const picked = await findNextOpenableLessonIndex(state, startSearchIdx, { allowBgTab: true, now });
                        state = picked.state || state;
                        if (picked.waitUntil) {
                            const waiting = await persistLessonWait(state, picked.index, picked.waitUntil, now);
                            await requireRunOwner(waiting.owner, waiting.runId, windowId, initiating);
                            const snap = buildLessonsSnapshot(waiting, now);
                            broadcastLessonsPanelUpdate(waiting.owner, {
                                type: "paused", isPaused: false, canOpenOnScreen: false, className: snap.state.classLabel,
                                studentName: snap.state.stageLabel, counterText: snap.state.counterText, percent: 0
                            });
                            sendResponse?.({ ok: true, ...snap });
                            return;
                        }
                        if (picked.index < 0) {
                            await finishEntireRun(state);
                            sendResponse?.({ ok: true, active: false, state: null });
                            return;
                        }
                        idx = picked.index;
                        item = state.queue[idx];
                        switchedItem = idx !== initialIdx || Boolean(picked.openedNow);
                        if (picked.openedNow) {
                            state.bgTabOpenedForIndex = idx;
                        }
                    }

                    if (item && !item.timerCompleted && !item.openFailed && item.launchOpened) {
                        item.state = LESSON_ITEM_STATES.RUNNING;
                    }

                    const rem = (wasAwaitingResume || switchedItem)
                        ? durationSec
                        : Math.max(1, Math.min(durationSec, Number(state.remainingSec) || durationSec));
                    const browserSessionId = await getOrCreateBrowserSessionId();

                    const resumedAt = Date.now();
                    const next = {
                        ...state,
                        contextUnavailable: false,
                        startingScheduleDate: undefined,
                        waitUntil: null,
                        browserSessionId,
                        status: RUN_STATUSES.RUNNING,
                        currentIndex: idx,
                        revision: nextRevision(state),
                        updatedAt: now,
                        paused: false,
                        remainingSec: rem,
                        lessonStartedAt: resumedAt - (durationSec - rem) * 1000,
                        lessonEndsAt: resumedAt + rem * 1000
                    };
                    await writeLessonsRunState(next);
                    await requireRunOwner(next.owner, next.runId, windowId, initiating);
                    await assertStartingScheduleDay(state.startingScheduleDate, next.runId);
                    await ensureLessonsLoopRunning();
                    const snap = buildLessonsSnapshot(next, resumedAt);
                    broadcastLessonsPanelUpdate(next.owner, {
                        type: "paused",
                        canOpenOnScreen: snap.state.canOpenOnScreen,
                        isPaused: false,
                        className: snap.state.classLabel,
                        studentName: "Урок был начат",
                        counterText: snap.state.counterText,
                        percent: snap.state.percent
                    });
                    sendResponse?.({ ok: true, ...snap });
                });
                return;
            }

            if (action === "lessons_run:stop") {
                await withRunStateLock(async () => {
                    const state = await readActiveLessonsRunState();
                    if (!state) {
                        stopLessonsLoopIfIdle(false);
                        sendResponse?.({ ok: true, alreadyStopped: true, reportId: null });
                        return;
                    }

                    const now = Date.now();
                    const initiating = await requireRunOwner(state.owner, state.runId, windowId);
                    // R-035: присваиваем USER_STOPPED соответствующим элементам
                    for (const item of state.queue) {
                        if (!item) continue;
                        if (item.state === LESSON_ITEM_STATES.OPENING) {
                            item.state = LESSON_ITEM_STATES.INTERRUPTED_UNKNOWN;
                            item.interruptedReason = "USER_STOPPED_DURING_OPEN";
                        } else if (
                            item.state === LESSON_ITEM_STATES.RUNNING ||
                            item.state === LESSON_ITEM_STATES.PAUSED
                        ) {
                            item.state = LESSON_ITEM_STATES.STOPPED;
                        } else if (item.state === LESSON_ITEM_STATES.PENDING) {
                            item.state = LESSON_ITEM_STATES.SKIPPED;
                            item.skippedReason = "USER_STOPPED";
                        }
                    }

                    const completed = state.queue.filter(isLessonConducted).length;
                    const total = state.queue.length;
                    const stoppedState = {
                        ...state,
                        status: RUN_STATUSES.STOPPED,
                        paused: false,
                        completedCount: completed,
                        revision: nextRevision(state),
                        updatedAt: now
                    };

                    const report = await trySaveFinalLessonsReport(stoppedState, {
                        completedCount: completed,
                        stopped: true,
                        finalized: true
                    });

                    if (state.runId) {
                        await cleanupDueBackgroundTabs({ forceRunId: state.runId }).catch(() => {});
                    }
                    await writeLessonsRunState(null);
                    stopLessonsLoopIfIdle(false);
                    await requireRunOwner(stoppedState.owner, stoppedState.runId, windowId, initiating);
                    broadcastLessonsPanelUpdate(stoppedState.owner, {
                        type: "finish",
                        title: "Остановлено пользователем",
                        summary: `Подтверждённых завершений таймера: ${completed} из ${total}.` +
                            (report.reportErrorCode ? " " + REPORT_STORAGE_NOTICE : ""),
                        isError: false,
                        isStopped: true,
                        ...report
                    });
                    sendResponse?.({ ok: true, ...report });
                });
                return;
            }

            if (action === "lessons_run:open_screen") {
                await withRunStateLock(async () => {
                    const state = await readActiveLessonsRunState();
                    if (!state) {
                        sendResponse?.({ ok: false, error: "Нет ссылки для открытия на экране" });
                        return;
                    }
                    await requireRunOwner(state.owner, state.runId, windowId);
                    const queue = state.queue;
                    const idx = Math.max(0, Math.min(queue.length - 1, Number(state.currentIndex) || 0));
                    if (!queue[idx]?.launchOpened || state.contextUnavailable) {
                        sendResponse?.({ ok: false, error: "Урок ещё не начат" });
                        return;
                    }
                    const openRes = await openLessonTab(queue[idx]?.launchUrl, {
                        active: true, holdMs: 0, owner: state.owner, runId: state.runId
                    });
                    sendResponse?.(openRes.ok ? { ok: true, tabId: openRes.tabId } : { ok: false, error: openRes.error });
                });
            }
        })().catch(error => {
            const code = error?.code === "RUN_IN_OTHER_WINDOW" ? "PROFILE_CONTEXT_CHANGED" : error?.code || "PROFILE_CONTEXT_MISSING";
            sendResponse?.({ ok: false, code, error: code });
        });
        return true;
    }

    if (action === "open_url" && msg.url) {
        (async () => {
            // A link opens in the sender's window or in the same session, never in another one (NSC-NAV-001).
            if (!Number.isInteger(msg.windowId)) return;
            const isSchoolMos = /^https:\/\/school\.mos\.ru(\/|$)/.test(msg.url);
            const queryPatterns = isSchoolMos ? ["https://school.mos.ru/*"] : [msg.url];
            const scope = await readNavigationScope(msg.windowId);
            if (scope.split && (!scope.windowVerified || scope.ambiguous)) return;
            const { inWindow, others } = splitSessionTabs(scope, await chrome.tabs.query({ url: queryPatterns }));

            const targetTab = inWindow.find(t => t.active) || inWindow[0] || others.find(t => t.active) || others[0];
            if (targetTab) {
                await chrome.tabs.update(targetTab.id, { active: true });
                // Activating an already active tab does not fire tabs.onActivated.
                if (isSchoolMos && msg.needsSessionRefresh === true && !sender?.tab &&
                    sender?.url === chrome.runtime.getURL("sidepanel.html") &&
                    (targetTab.active || targetTab.windowId !== msg.windowId)) {
                    invalidateLessonsSchedule(msg.windowId, "journal_routing_changed");
                }
                if (targetTab.windowId !== msg.windowId) {
                    await chrome.windows.update(targetTab.windowId, { focused: true });
                }
                return;
            }

            await chrome.tabs.create({ url: msg.url, active: true, windowId: msg.windowId });
        })();
        return;
    }

    if (action === "reload_active_tab") {
        (async () => {
            if (!Number.isInteger(msg.windowId)) return;
            const meshTab = await findSchoolMosTab(msg.windowId, { requireWindow: msg.meshOnly === true });
            if (meshTab?.id) {
                chrome.tabs.reload(meshTab.id);
                return;
            }
            if (msg.meshOnly === true) return;
            const tabs = await chrome.tabs.query(getActiveTabQuery(msg.windowId));
            const tab = tabs?.[0];
            if (tab?.id && (!isSplitSessionMode() ||
                (tab.windowId === msg.windowId && tabMatchesWorkerMode(tab)))) chrome.tabs.reload(tab.id);
        })();
        return;
    }

    if (action === "navigate_active_tab" && msg.url) {
        if (!Number.isInteger(msg.windowId)) {
            sendResponse?.({ ok: false });
            return;
        }
        chrome.tabs.query(getActiveTabQuery(msg.windowId), (tabs) => {
            const tab = tabs?.[0];
            if (tab?.id && (!isSplitSessionMode() ||
                (tab.windowId === msg.windowId && tabMatchesWorkerMode(tab)))) {
                chrome.tabs.update(tab.id, { url: msg.url }, () => {
                    sendResponse?.({ ok: !chrome.runtime.lastError });
                });
            } else {
                sendResponse?.({ ok: false });
            }
        });
        return true;
    }

    if (msg?.target === "content") {
        (async () => {
            const payload = msg.payload || msg;
            const schedule = payload.action === "fetch_today_schedule";
            const skillsClasses = payload.action === "fetch_skills_classes";
            const schoolRules = payload.action === "sync_school_mark_rules";
            const startSkills = payload.action === "start";
            const homeworkApply = payload.action === "apply_no_homework";
            const homeworkStop = payload.action === "stop_no_homework";
            const homeworkRead = payload.action === "preview_no_homework" || homeworkApply || homeworkStop;
            // Block operations with unverified private writes and the shared metrics cache.
            const privateBlockCode = startSkills || homeworkApply ? "PRIVATE_WRITE_UNAVAILABLE"
                : payload.action === "sync_teacher_metrics" ? "PRIVATE_METRICS_UNAVAILABLE" : null;
            if (privateBlockCode && (isIncognitoStorageContext() || sender?.tab?.incognito === true)) {
                throw smartPickReadError(privateBlockCode);
            }
            if (homeworkStop && (sender?.tab || sender?.url !== chrome.runtime.getURL("sidepanel.html") ||
                typeof payload.readId !== "string" || !/^[0-9a-f-]{36}$/i.test(payload.readId))) throw smartPickReadError("UNAUTHORIZED_SENDER");
            if (homeworkApply && (sender?.tab || sender?.url !== chrome.runtime.getURL("sidepanel.html") || (payload.confirmed !== true || payload.scope !== "all"))) {
                throw smartPickReadError("CONFIRMATION_REQUIRED");
            }
            const profileBound = schedule || skillsClasses || startSkills || homeworkRead ||
                payload.action === "start_lessons" || payload.action === "sync_teacher_metrics";
            const scheduleRevision = schedule ? scheduleWindowRevisions.get(msg.windowId) : undefined;
            const homeworkRouteKey = homeworkRead ? `${msg.windowId}:${payload.readId}` : null;
            const pinnedHomework = homeworkStop && isSplitSessionMode();
            const routed = pinnedHomework ? activeHomeworkRoutes.get(homeworkRouteKey)
                : isSplitSessionMode() && (profileBound || schoolRules)
                    ? await readAvailableTeacherContext(msg.windowId) : null;
            if (pinnedHomework && !routed) throw smartPickReadError("PROFILE_CONTEXT_MISSING");
            const tab = routed?.tab ?? (schoolRules ? await findSchoolRulesTab(msg.windowId) : await findSchoolMosTab(msg.windowId, {
                requireWindow: profileBound || ["start_lessons", "pause", "resume", "stop"].includes(payload.action)
            }));
            if (!tab?.id) {
                sendResponse?.({
                    ok: false,
                    isSchoolMos: false,
                    isClassJournal: false,
                    url: "",
                    error: "Откройте страницу school.mos.ru"
                });
                return;
            }
            // Also cover a spanning worker routing a request toward a private tab.
            if (privateBlockCode && tab.incognito === true) {
                throw smartPickReadError(privateBlockCode);
            }
            const tabUrl = tab.url || "";

            const initiating = routed ?? (profileBound || schoolRules ? await readLessonTabContext(tab) : null);
            if (startSkills) requireInitiatingProfile(payload.profileContext, initiating.owner);
            if (!routed && (startSkills || homeworkApply)) {
                await confirmTeacherSession(initiating);
                const selected = await findSchoolMosTab(msg.windowId, { requireWindow: true });
                if (selected?.id !== tab.id || selected?.url !== tab.url) {
                    throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
                }
                await assertLessonTabContext(initiating);
            }
            const routedPayload = profileBound ? {
                ...payload,
                profileContext: globalThis.MeshSubjectContext.normalizeProfileContext(initiating.owner)
            } : payload;
            if (routed) await assertLessonTabContext(routed);
            const trackHomework = routed && homeworkRead && !homeworkStop;
            if (trackHomework) activeHomeworkRoutes.set(homeworkRouteKey, routed);
            let attempt;
            try {
                attempt = await sendMessageToTabOnce(tab.id, routedPayload);
                if (!attempt.ok && !homeworkApply && !homeworkStop) {
                    if (routed) await assertLessonTabContext(routed);
                    const injected = await injectContentScripts(tab.id);
                    if (injected) {
                        if (routed) await assertLessonTabContext(routed);
                        attempt = await sendMessageToTabOnce(tab.id, routedPayload);
                    }
                }
            } finally {
                if (trackHomework && activeHomeworkRoutes.get(homeworkRouteKey) === routed) {
                    activeHomeworkRoutes.delete(homeworkRouteKey);
                }
            }

            if (!attempt.ok) {
                sendResponse?.({
                    ok: false,
                    ...(homeworkApply && { code: "UNKNOWN_RESULT" }),
                    isSchoolMos: true,
                    isClassJournal: false,
                    url: "",
                    error: "Нет связи со страницей МЭШ"
                });
                return;
            }

            if (schoolRules) {
                await assertLessonTabContext(initiating);
                if (attempt.res?.rules?.updatedAt) requireInitiatingProfile(attempt.res.rules, initiating.owner);
            }

            if (schedule || skillsClasses || homeworkRead) {
                const selected = routed ? routed.tab : await findSchoolMosTab(msg.windowId, { requireWindow: true });
                if (selected?.id !== tab.id || selected.url !== tab.url) {
                    throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
                }
                await assertLessonTabContext(initiating);
                if ((skillsClasses || (homeworkRead && !homeworkStop)) && attempt.res?.ok) {
                    requireInitiatingProfile(attempt.res.profileContext, initiating.owner);
                }
                if (schedule && scheduleRevision !== scheduleWindowRevisions.get(msg.windowId)) {
                    throw smartPickReadError("PROFILE_CONTEXT_CHANGED");
                }
            }
            sendResponse?.({
                ...(attempt.res || {}),
                url: (attempt.res && attempt.res.url) || tabUrl
            });
        })().catch(error => {
            const code = error?.code || "CONTENT_REQUEST_FAILED";
            sendResponse?.({ ok: false, code, error: "Не удалось подтвердить контекст запроса." });
        });
        return true;
    }

    if (msg?.target === "sidepanel" && msg.type !== "today_schedule") {
        chrome.runtime.sendMessage({
            ...msg,
            windowId: msg.windowId ?? sender?.tab?.windowId
        }).catch(() => {});
    }
});
