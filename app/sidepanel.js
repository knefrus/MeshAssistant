const { defaults: DEFAULT_SETTINGS } = globalThis.MeshSettings;
let settingsBaseline = null;
let settingsWritePending = false;

const notClassJournalHint = document.getElementById("notClassJournalHint");
const assistantsSectionLabel = document.getElementById("assistantsSectionLabel");
const assistantsAccordion = document.getElementById("assistantsAccordion");
const homeroomSectionLabel = document.getElementById("homeroomSectionLabel");
const homeroomAccordion = document.getElementById("homeroomAccordion");
const skillsControls = document.getElementById("skillsControls");
const fontScaleSlider = document.getElementById("fontScaleSlider");
const fontScaleBadge = document.getElementById("fontScaleBadge");

const themeAccordionBtn = document.getElementById("themeAccordionBtn");
const themeAccordionBody = document.getElementById("themeAccordionBody");
const fontAccordionBtn = document.getElementById("fontAccordionBtn");
const fontAccordionBody = document.getElementById("fontAccordionBody");
const thresholdsAccordionBtn = document.getElementById("thresholdsAccordionBtn");
const thresholdsAccordionBody = document.getElementById("thresholdsAccordionBody");
const schoolRulesAccordionBtn = document.getElementById("schoolRulesAccordionBtn");
const schoolRulesAccordionBody = document.getElementById("schoolRulesAccordionBody");

const schoolRulesElements = {
    metaEl: document.getElementById("schoolRulesMeta"),
    updatedLabelEl: document.getElementById("schoolRulesUpdatedLabel"),
    mark5El: document.getElementById("schoolRuleMark5"),
    mark4El: document.getElementById("schoolRuleMark4"),
    mark3El: document.getElementById("schoolRuleMark3"),
    mark2El: document.getElementById("schoolRuleMark2"),
    creditEl: document.getElementById("schoolRuleCredit"),
    interimEl: document.getElementById("schoolRuleInterim"),
    currentDaysEl: document.getElementById("schoolRuleCurrentDays"),
    testDaysEl: document.getElementById("schoolRuleTestDays"),
    interimDaysEl: document.getElementById("schoolRuleInterimDays"),
    homeworkTimeEl: document.getElementById("schoolRuleHomeworkTime")
};

const schoolRulesRefreshBtn = document.getElementById("schoolRulesRefreshBtn");

schoolRulesRefreshBtn?.addEventListener("click", async () => {
    schoolRulesRefreshBtn.disabled = true;
    if (schoolRulesElements.updatedLabelEl) {
        schoolRulesElements.updatedLabelEl.textContent = "Обновление…";
    }

    try {
        await refreshSchoolRulesUI(true);
    } finally {
        schoolRulesRefreshBtn.disabled = false;
    }
});

const darkSchemeMedia = window.matchMedia("(prefers-color-scheme: dark)");
let currentThemeMode = "mesh";
let contextRetryTimer = null;
let isTaskRunning = false;
let isTaskPaused = false;
let currentIsClassJournal = false;
let pendingSkillsStart = null;

async function openReportPage(reportId = null) {
    const baseUrl = chrome.runtime.getURL("report.html");
    const url = reportId ? `${baseUrl}?id=${encodeURIComponent(String(reportId))}` : baseUrl;
    const currentWindow = await chrome.windows.getCurrent();
    if (currentWindow.incognito === isIncognitoPanelContext()) {
        await chrome.tabs.create({ url, windowId: currentWindow.id });
    }
}

let reportsRequest = 0;
let reportsViewProfile = null;
const { sameProfileContext } = globalThis.MeshSubjectContext;

async function refreshLastReportLink() {
    const request = ++reportsRequest;
    const countMeta = document.getElementById("reportsCountMeta");
    let reports = [];
    try {
        const res = await sendMessageToBackground({ action: "reports:list" });
        if (request !== reportsRequest) return;
        if (!res?.ok) {
            throw new Error(res?.error || "Не удалось загрузить историю отчётов");
        }
        if (!sameProfileContext(reportsViewProfile, res.profileContext)) resetClearReportsArm();
        reportsViewProfile = res.profileContext || null;
        reports = Array.isArray(res.reports) ? res.reports : [];
    } catch (err) {
        if (request !== reportsRequest) return;
        reportsViewProfile = null;
        resetClearReportsArm();
        if (countMeta) {
            countMeta.textContent = err?.message || "Ошибка загрузки отчётов";
        }
        if (typeof renderReportsGrid === "function") {
            renderReportsGrid([]);
        }
        return;
    }

    if (countMeta) {
        if (!reports.length) {
            countMeta.textContent = "Нет сохранённых отчётов";
        } else {
            const last = reports[0];
            const time = new Date(last.createdAt).toLocaleString("ru-RU", {
                day: "2-digit",
                month: "2-digit",
                hour: "2-digit",
                minute: "2-digit"
            });
            countMeta.textContent = `Сохранено: ${reports.length} · посл. ${time}`;
        }
    }

    if (typeof renderReportsGrid === "function") {
        renderReportsGrid(reports.slice(0, 9));
    }
}

let schoolRulesRequest = 0;

async function refreshSchoolRulesUI(force = false) {
    if (!window.MeshJournalStatic) return;
    const request = ++schoolRulesRequest;
    const result = await sendMessageToBackground({
        target: "content",
        payload: { action: "sync_school_mark_rules", force }
    }).catch(() => null);
    if (request !== schoolRulesRequest) return;
    window.MeshJournalStatic.renderSchoolMarkRulesToDom(
        result?.rules || { lastError: result?.error || "Не удалось получить настройки школы." },
        schoolRulesElements
    );
}

function refreshPaneScroll(pane) {
    if (!pane) return;
    const prevTop = pane.scrollTop;
    pane.style.overflowY = "hidden";
    void pane.offsetHeight;
    pane.style.overflowY = "";
    pane.scrollTop = prevTop;
}

function setAccordionOpen(btn, body, open) {
    const isOpen = Boolean(open);
    btn?.setAttribute("aria-expanded", String(isOpen));
    body?.classList.toggle("open", isOpen);
    refreshPaneScroll(body?.closest(".tab-pane"));
}

themeAccordionBtn?.addEventListener("click", () => {
    const currentlyOpen = themeAccordionBtn.getAttribute("aria-expanded") === "true";
    setAccordionOpen(themeAccordionBtn, themeAccordionBody, !currentlyOpen);
});

fontAccordionBtn?.addEventListener("click", () => {
    const currentlyOpen = fontAccordionBtn.getAttribute("aria-expanded") === "true";
    setAccordionOpen(fontAccordionBtn, fontAccordionBody, !currentlyOpen);
});

thresholdsAccordionBtn?.addEventListener("click", () => {
    const currentlyOpen = thresholdsAccordionBtn.getAttribute("aria-expanded") === "true";
    setAccordionOpen(thresholdsAccordionBtn, thresholdsAccordionBody, !currentlyOpen);
});

schoolRulesAccordionBtn?.addEventListener("click", () => {
    const currentlyOpen = schoolRulesAccordionBtn.getAttribute("aria-expanded") === "true";
    setAccordionOpen(schoolRulesAccordionBtn, schoolRulesAccordionBody, !currentlyOpen);
});

function getStepDecimals(stepValue) {
    const str = String(stepValue);
    const dotIndex = str.indexOf(".");
    return dotIndex === -1 ? 0 : str.length - dotIndex - 1;
}

function syncStepperButtons(box) {
    const input = box.querySelector('input[type="number"]');
    const prevBtn = box.querySelector('[data-step-dir="-1"]');
    const nextBtn = box.querySelector('[data-step-dir="1"]');
    if (!input) return;

    const min = input.min !== "" ? parseFloat(input.min) : -Infinity;
    const max = input.max !== "" ? parseFloat(input.max) : Infinity;
    const val = parseFloat(input.value);

    if (Number.isNaN(val)) {
        if (prevBtn) prevBtn.disabled = false;
        if (nextBtn) nextBtn.disabled = false;
        return;
    }

    if (prevBtn) prevBtn.disabled = val <= min;
    if (nextBtn) nextBtn.disabled = val >= max;
}

document.querySelectorAll(".stepper-box").forEach(box => {
    const input = box.querySelector('input[type="number"]');
    if (!input) return;

    box.querySelectorAll(".stepper-btn").forEach(btn => {
        btn.addEventListener("click", () => {
            const dir = parseInt(btn.dataset.stepDir, 10) || 0;
            const step = parseFloat(input.step) || 1;
            const min = input.min !== "" ? parseFloat(input.min) : -Infinity;
            const max = input.max !== "" ? parseFloat(input.max) : Infinity;
            const decimals = getStepDecimals(step);

            const current = Number.isNaN(parseFloat(input.value))
                ? (min !== -Infinity ? min : 0)
                : parseFloat(input.value);

            let next = current + dir * step;
            next = Math.min(max, Math.max(min, next));
            next = Number(next.toFixed(decimals));

            input.value = String(next);
            input.dispatchEvent(new Event("change", { bubbles: true }));
            syncStepperButtons(box);
        });
    });

    input.addEventListener("input", () => syncStepperButtons(box));
    input.addEventListener("change", () => syncStepperButtons(box));
    syncStepperButtons(box);
});

function resolveEffectiveTheme(mode) {
    if (mode === "mesh" || mode === "light" || mode === "dark") {
        return mode;
    }
    return darkSchemeMedia.matches ? "dark" : "mesh";
}

function applyThemeMode(mode) {
    const validMode = ["mesh", "light", "dark", "auto"].includes(mode)
        ? (mode === "auto" ? "mesh" : mode)
        : "mesh";
    currentThemeMode = validMode;

    const radio = document.querySelector(`input[name="themeMode"][value="${validMode}"]`);
    if (radio) radio.checked = true;

    document.documentElement.setAttribute("data-theme", resolveEffectiveTheme(validMode));
}

darkSchemeMedia.addEventListener("change", () => {
    if (currentThemeMode === "auto") {
        applyThemeMode("auto");
    }
});

document.querySelectorAll('input[name="themeMode"]').forEach(input => {
    input.addEventListener("change", () => {
        applyThemeMode(input.value);
    });
});

function formatFontStepLabel(step) {
    const n = Math.max(-2, Math.min(2, Number(step) || 0));
    if (n === 0) return "0 (стандарт)";
    return n > 0 ? `+${n}` : `${n}`;
}

function applyFontScaleStep(step) {
    const n = Math.max(-2, Math.min(2, Number(step) || 0));
    document.documentElement.style.setProperty("--font-offset", `${n}px`);
    if (fontScaleSlider) fontScaleSlider.value = String(n);
    if (fontScaleBadge) fontScaleBadge.textContent = formatFontStepLabel(n);
}

fontScaleSlider?.addEventListener("input", () => {
    applyFontScaleStep(fontScaleSlider.value);
});

let currentWindowId = null;
let journalWindowId = null;
const currentWindowIdPromise = chrome.windows.getCurrent().then(win => {
    currentWindowId = win.id;
    return win.id;
});

async function sendMessageToBackground(payload, targetWindowId = null) {
    const windowId = targetWindowId ?? currentWindowId ?? await currentWindowIdPromise;
    return chrome.runtime.sendMessage({
        ...payload,
        windowId
    });
}

window.MeshMetricsUI?.initMetricsUI({
    onRefreshRequest: (force = false) => {
        sendMessageToBackground({
            target: "content",
            payload: { action: "sync_teacher_metrics", force: Boolean(force) }
        });
    }
});

const lessonsCard = window.MeshLessonsUI?.init({
    container: assistantsAccordion,
    onFetchSchedule: (force = false) => sendMessageToBackground({
        target: "content",
        payload: { action: "fetch_today_schedule", force: Boolean(force) }
    }),
    onSendCommand: (payload) => sendMessageToBackground({
        target: "content",
        payload
    }),
    onSendRunCommand: payload => sendMessageToBackground(payload, journalWindowId),
    onDismiss: () => {
        clearStatusRemovalTimer("lessons");
        statusEntriesByAssistant.delete("lessons");
        renderAssistantsStatusBlock();
    }
}) || null;

const skillsCard = typeof createAssistantCard === "function"
    ? createAssistantCard({
        id: "skills",
        title: "Учебные умения",
        open: false,
        onTogglePause: (nextPaused) => {
            isTaskPaused = Boolean(nextPaused);
            const action = isTaskPaused ? "pause" : "resume";
            skillsCard.setPausedState(
                isTaskPaused,
                isTaskPaused ? "На паузе" : "Возобновление..."
            );
            sendMessageToBackground({
                target: "content",
                payload: { action }
            });
        },
        onStop: () => {
            isTaskPaused = false;
            pendingSkillsStart = null;
            scheduleStoppedStatusRemoval("skills", 2000);
            sendMessageToBackground({
                target: "content",
                payload: { action: "stop" }
            });
        },
        onReload: () => {
            isTaskPaused = false;
            isTaskRunning = false;
            skillsCard.hideRunPanel();
            sendMessageToBackground({ action: "reload_active_tab" });
        },
        onOpenReport: openReportPage,
        onDismiss: () => {
            clearStatusRemovalTimer("skills");
            statusEntriesByAssistant.delete("skills");
            renderAssistantsStatusBlock();
        }
    })
    : null;

function getAssistantCardSortTitle(el) {
    const triggerSpan = el.querySelector(".accordion-trigger > span:first-child");
    return (triggerSpan?.textContent || el.textContent || "").trim();
}

function sortAccordionAlphabetically(container) {
    if (!container) return;
    const items = Array.from(container.children);
    if (items.length <= 1) return;

    const sorted = [...items].sort((a, b) =>
        getAssistantCardSortTitle(a).localeCompare(getAssistantCardSortTitle(b), "ru", {
            sensitivity: "base"
        })
    );

    const isAlreadyOrdered = items.every((item, idx) => item === sorted[idx]);
    if (isAlreadyOrdered) return;

    sorted.forEach(item => container.appendChild(item));
}

if (assistantsAccordion && skillsCard) {
    assistantsAccordion.appendChild(skillsCard.element);
    if (skillsControls) {
        skillsCard.refs.settingsSlot.appendChild(skillsControls);
    }
}

sortAccordionAlphabetically(assistantsAccordion);
sortAccordionAlphabetically(homeroomAccordion);

async function getActiveTabInfo() {
    try {
        const windowId = currentWindowId ?? await currentWindowIdPromise;
        const meshTabs = await chrome.tabs.query({ url: ["https://school.mos.ru/*"] });
        if (Array.isArray(meshTabs) && meshTabs.length > 0) {
            const preferred =
                meshTabs.find(t => t.windowId === windowId && t.active) ||
                meshTabs.find(t => t.windowId === windowId) ||
                meshTabs.find(t => t.active) ||
                meshTabs[0];
            return { url: preferred?.url || "" };
        }
        return { url: "" };
    } catch {
        return { url: "" };
    }
}

function isSchoolMosUrl(url = "") {
    return /^https:\/\/school\.mos\.ru\//.test(url);
}

let teacherSessionRequest = 0;
let hasAuthorizedTeacherSession = false;

function formatSessionDiagnostic({ stage, code, store, http, cookies, year, readNames, cookieScopes }) {
    const lines = [stage + " · " + code, "Cookie Store: " + store, "HTTP: " + (http ?? "нет ответа")];
    if (year) lines.push("aid: " + (year === "invalid" ? "неверный формат" : "нет доступного значения"));
    if (readNames) lines.push("Основное чтение · " + (readNames.join(", ") || "нет доступных значений"));
    if (cookieScopes) {
        const names = scope => Object.keys(cookieScopes).filter(name => cookieScopes[name] === scope).join(", ");
        lines.push("Журнал school.mos.ru · " + (names("journal") || "нет"),
            "Общие .mos.ru · " + (names("shared") || "нет"));
        if (names("unknown")) lines.push("Домен не подтверждён · " + names("unknown"));
    }
    if (!cookies) return [...lines, "Снимок cookies недоступен"].join("\n");
    lines.push("Повторное чтение cookies");
    for (const [scope, label] of [["root", "Корень"], ["page", "Страница"]]) {
        const flags = cookies[scope];
        const names = key => Object.keys(flags).filter(name => flags[name][key]).join(", ") || "нет";
        lines.push(label + " · есть: " + names("present"), "Конфликт: " + names("conflict"),
            "Разные домены: " + names("multipleDomains"), "Разные пути: " + names("multiplePaths"));
    }
    return lines.join("\n");
}

function applyPageAssistantsState({ state, diagnostic, offerReload, url: resolvedUrl = "", profileId = null, academicYearId = null, journalWindowId: confirmedWindowId = null }) {
    const isSchoolMos = state === "authorized" && isSchoolMosUrl(resolvedUrl);
    const lostWorkspace = currentIsClassJournal && !isSchoolMos;
    if (isSchoolMos) hasAuthorizedTeacherSession = true;
    currentIsClassJournal = isSchoolMos;
    journalWindowId = isSchoolMos ? confirmedWindowId : null;

    const assistantsCount = isSchoolMos ? 3 : 0;

    const dashboardRoot = document.getElementById("dashboardRoot");
    if (dashboardRoot) {
        dashboardRoot.style.display = isSchoolMos ? "flex" : "none";
    }
    if (assistantsSectionLabel) {
        assistantsSectionLabel.style.display = isSchoolMos ? "block" : "none";
    }
    if (assistantsAccordion) {
        assistantsAccordion.style.display = isSchoolMos ? "block" : "none";
    }

    const hasHomeroomCards = Boolean(homeroomAccordion && homeroomAccordion.children.length > 0);
    if (homeroomSectionLabel) {
        homeroomSectionLabel.style.display = isSchoolMos && hasHomeroomCards ? "block" : "none";
    }
    if (homeroomAccordion) {
        homeroomAccordion.style.display = isSchoolMos && hasHomeroomCards ? "block" : "none";
    }

    window.MeshLessonsUI?.setVisible?.(isSchoolMos);
    if (lostWorkspace) {
        window.MeshLessonsUI?.handleMessage?.({ type: "lessons_schedule_invalidated" });
        invalidateSkillsClasses();
        globalThis.MeshNoHomeworkUI?.reset();
        reportsRequest += 1;
        reportsViewProfile = null;
        renderReportsGrid([]);
        if (typeof statusEntriesByAssistant !== "undefined") {
            statusEntriesByAssistant.clear();
            renderAssistantsStatusBlock();
        }
    }

    if (skillsCard) {
        skillsCard.element.style.display = isSchoolMos ? "" : "none";
    }

    if (notClassJournalHint) {
        notClassJournalHint.style.display = isSchoolMos ? "none" : "block";
        const status = state === "signed_out" && hasAuthorizedTeacherSession ? "lost" : state;
        const details = document.getElementById("sessionDiagnostic");
        details.hidden = !diagnostic;
        document.getElementById("journalReloadOffer").hidden = !offerReload;
        document.getElementById("sessionDiagnosticText").textContent = diagnostic ? formatSessionDiagnostic(diagnostic) : "";
        const copy = {
            loading_journal: ["Журнал загружается", "После загрузки проверим подключение."],
            workspace_missing: ["Откройте рабочую страницу учителя", "На открытой странице МЭШ не удалось распознать журнал."],
            year_mismatch: ["Учебный год не совпадает", "Для страницы журнала и корневого адреса указаны разные учебные годы. Обновите журнал."],
            year_missing: ["Не подтверждён учебный год", diagnostic?.year === "invalid"
                ? "Формат идентификатора учебного года не распознан. Откройте диагностику подключения."
                : "Журнал не передал доступный идентификатор учебного года. Откройте диагностику подключения."],
            store_unverified: ["Не удалось проверить хранилище вкладки", "Дождитесь загрузки журнала и вернитесь в панель."],
            incomplete: ["Не удалось определить профиль", "Откройте рабочую страницу учителя и обновите вкладку."],
            cookie_mismatch: ["Данные сессии различаются", "Данные входа для страницы журнала и корневого адреса не совпадают. Обновите журнал."],
            changed: ["Контекст журнала изменился", "Проверьте выбранный профиль и обновите журнал."],
            denied: ["Нет доступа к профилю учителя", "Проверьте выбранную роль в журнале."],
            invalid_profile: ["Не подтверждена школа", "Ответ сервера не позволяет проверить профиль учителя."],
            missing: ["Откройте электронный журнал МЭШ", "Ассистенты появятся после подключения журнала."],
            signed_out: ["Авторизуйтесь в журнале МЭШ", "Войдите в профиль учителя. Ассистенты откроются автоматически."],
            checking: ["Проверяем подключение к МЭШ", "Ассистенты появятся после подтверждения авторизации."],
            lost: ["Авторизация завершилась", "Войдите в профиль учителя, чтобы продолжить работу."],
            ambiguous: ["Несколько контекстов МЭШ", "Оставьте открытой одну авторизованную сессию учителя."],
            unavailable: ["Не удалось проверить профиль", "Попробуйте обновить вкладку МЭШ."]
        };
        if (copy[status]) {
            document.getElementById("teacherSessionTitle").textContent = copy[status][0];
            document.getElementById("teacherSessionMessage").textContent = copy[status][1];
        }
    }

    if (!isSchoolMos) {
        if (typeof closeAssistantModal === "function") {
            closeAssistantModal();
        }
        if (!isTaskRunning) {
            skillsCard?.hideRunPanel();
            skillsCard?.setOpen(false);
        }
    }

    window.MeshMetricsUI?.setPageContext?.({
        url: resolvedUrl,
        isMesh: isSchoolMos,
        profileId: isSchoolMos ? profileId : null,
        academicYearId: isSchoolMos ? academicYearId : null,
        assistantsCount,
        forceSync: false
    });

    sortAccordionAlphabetically(assistantsAccordion);
    sortAccordionAlphabetically(homeroomAccordion);

    if (isSchoolMos && !skillsClassesLoaded && !skillsClassesLoading) {
        loadSkillsClasses(false);
    }
}

// Each panel starts cold, including a new window after a browser restart.
let needsSessionRefresh = true;
let offeredJournalTab = null;
let reloadedJournalTab = null;

async function reloadJournalOnce() {
    const id = offeredJournalTab;
    if (!Number.isInteger(id) || id === reloadedJournalTab) return;
    offeredJournalTab = null;
    const request = teacherSessionRequest;
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (request !== teacherSessionRequest) return;
    if (!needsSessionRefresh || !tab?.active || tab.id !== id || tab.windowId !== currentWindowId ||
        typeof tab.incognito !== "boolean" || tab.incognito !== chrome.extension?.inIncognitoContext ||
        tab.status !== "complete" || !MeshSubjectContext.isTeacherWorkspaceUrl(tab.url)) {
        return requestTeacherSession({ retries: 0 });
    }
    reloadedJournalTab = id;
    await chrome.tabs.reload(id).catch(() => requestTeacherSession({ retries: 0 }));
}

async function requestTeacherSession({ invalidate = false, retries = 2 } = {}) {
    clearTimeout(contextRetryTimer);
    const request = ++teacherSessionRequest;
    if (invalidate) needsSessionRefresh = true;
    // Keep an existing refusal readable while rechecking. Revoke active access immediately.
    if (request === 1 || (invalidate && currentIsClassJournal)) applyPageAssistantsState({ state: "checking" });
    const result = await sendMessageToBackground({ action: "teacher_session:state", needsSessionRefresh })
        .catch(() => ({ state: "unavailable" }));
    if (request !== teacherSessionRequest) return;
    const retry = retries > 0 && ["checking", "unavailable", "store_unverified", "year_missing", "incomplete"].includes(result?.state);
    if (!retry && result?.state === "checking") {
        const stage = result.diagnostic?.stage;
        result.state = ["year_mismatch", "cookie_mismatch"].includes(stage) ? stage : "changed";
    }
    if (result?.state === "authorized") {
        needsSessionRefresh = false;
        reloadedJournalTab = null;
    } else if (["missing", "workspace_missing", "signed_out"].includes(result?.state)) {
        needsSessionRefresh = true;
    }
    const id = result?.reloadTabId;
    offeredJournalTab = needsSessionRefresh && result?.state === "year_missing" &&
        Number.isInteger(id) && id !== reloadedJournalTab && (!retry || id === offeredJournalTab) ? id : null;
    applyPageAssistantsState({ ...(result || { state: "unavailable" }), offerReload: offeredJournalTab !== null });
    if (retry) {
        contextRetryTimer = setTimeout(() => requestTeacherSession({ retries: retries - 1 }), 450);
    }
}

document.querySelectorAll(".link-btn[data-url]").forEach(btn => {
    btn.addEventListener("click", () => {
        sendMessageToBackground({
            action: "open_url",
            needsSessionRefresh,
            url: btn.dataset.url
        });
    });
});

document.getElementById("reloadJournalOnce").addEventListener("click", () => {
    document.getElementById("journalReloadOffer").hidden = true;
    reloadJournalOnce();
});

const checkConnectionBtn = document.getElementById("checkConnection");
const restoreConnectionBtn = document.getElementById("restoreConnection");
const restoreDialog = document.getElementById("restoreDialog");
const connectionNotice = document.getElementById("connectionNotice");

checkConnectionBtn.addEventListener("click", async () => {
    connectionNotice.textContent = "";
    checkConnectionBtn.disabled = true;
    try {
        await requestTeacherSession({ invalidate: true });
    } finally {
        checkConnectionBtn.disabled = false;
    }
});

// Only the panel can initiate recovery. Never accept a URL, cookie or store from a message.
async function journalRecoveryTarget() {
    const mode = chrome.extension.inIncognitoContext;
    if (chrome.runtime.getManifest().incognito !== "split" || typeof mode !== "boolean" ||
        !Number.isInteger(currentWindowId)) return null;
    const tabs = await chrome.tabs.query({ active: true, windowId: currentWindowId });
    const [tab] = tabs;
    if (tabs.length !== 1 || !Number.isInteger(tab?.id) || !tab.active ||
        tab.windowId !== currentWindowId || tab.incognito !== mode || tab.status !== "complete" ||
        !MeshSubjectContext.isTeacherWorkspaceUrl(tab.url)) return null;

    const root = "https://school.mos.ru/";
    const stores = await chrome.cookies.getAllCookieStores();
    const memberships = stores.filter(store => store.tabIds.includes(tab.id));
    if (memberships.length > 1 || (!mode && memberships.length !== 1)) return null;
    // Same store proof as the split worker, including omitted private memberships.
    const token = await chrome.cookies.get({ url: root, name: "aupd_token" });
    const storeId = token?.storeId;
    if (!token?.value || !storeId || token.partitionKey ||
        (memberships.length && memberships[0].id !== storeId)) return null;
    const getProfile = url => chrome.cookies.get({ url, name: "profile_id", ...(!mode && { storeId }) });
    const [profile, page] = await Promise.all([getProfile(root), getProfile(tab.url)]);
    if (profile || page) {
        if (![profile, page].every(c => c?.name === "profile_id" && c.storeId === storeId &&
            !c.partitionKey && c.path === "/" && c.value &&
            ((c.hostOnly === true && c.domain === "school.mos.ru") ||
             (c.hostOnly === false && c.domain === ".school.mos.ru"))) ||
            profile.domain !== page.domain || profile.value !== page.value) return null;
    }
    const current = await chrome.tabs.get(tab.id);
    if (!current?.active || current.id !== tab.id || current.windowId !== tab.windowId ||
        current.incognito !== mode || current.status !== "complete" || current.url !== tab.url) return null;
    return { id: tab.id, url: tab.url, storeId, mode, token: token.value, profile };
}

restoreConnectionBtn.addEventListener("click", async event => {
    if (!event.isTrusted || restoreConnectionBtn.disabled || currentIsClassJournal) return;
    restoreConnectionBtn.disabled = checkConnectionBtn.disabled = true;
    connectionNotice.textContent = "";
    let started = false;
    try {
        const original = await journalRecoveryTarget();
        if (!original) {
            connectionNotice.textContent = "Не удалось однозначно подтвердить вкладку, хранилище или принадлежность profile_id журналу. Данные не изменены.";
            return;
        }
        if (!original.profile) {
            connectionNotice.textContent = "Cookie profile_id журнала не найдена. Данные не изменены.";
            return;
        }
        if (currentIsClassJournal) return;
        restoreDialog.returnValue = "";
        const confirmed = await new Promise(resolve => {
            restoreDialog.addEventListener("close", () => resolve(restoreDialog.returnValue === "restore"), { once: true });
            restoreDialog.showModal();
        });
        if (!confirmed) return;

        const { id, url, storeId, mode, token, profile } = original;
        const sameSession = live => live?.id === id && live.url === url && live.mode === mode &&
            live.storeId === storeId && live.token === token;
        const live = await journalRecoveryTarget();
        if (currentIsClassJournal || !sameSession(live) || live.profile?.domain !== profile.domain ||
            live.profile.value !== profile.value) throw new Error("Session changed");

        // Expire only this domain/path. URL-only removal could select a parent cookie.
        started = true;
        await chrome.cookies.set({
            url: "https://school.mos.ru/", name: "profile_id", path: "/", value: "", expirationDate: 1,
            secure: live.profile.secure, httpOnly: live.profile.httpOnly,
            ...(!profile.hostOnly && { domain: profile.domain }), ...(!mode && { storeId })
        });
        const after = await journalRecoveryTarget();
        if (!sameSession(after) || after.profile) throw new Error("Removal not verified");
        // tabs.onUpdated (complete) triggers the normal teacher session check.
        await chrome.tabs.reload(id);
        connectionNotice.textContent = "Cookie profile_id удалена. После загрузки журнал пройдёт повторную проверку.";
    } catch {
        connectionNotice.textContent = started
            ? "Восстановление прервано. Cookie profile_id могла быть удалена. Проверьте подключение."
            : "Не удалось подтвердить вкладку и сеанс. Cookies не изменены.";
    } finally {
        restoreConnectionBtn.disabled = checkConnectionBtn.disabled = false;
    }
});

document.getElementById("openLastReportBtn")?.addEventListener("click", () => openReportPage());

chrome.storage.onChanged.addListener((changes, area) => {
    const normalReportChanged = area === "local" &&
        chrome.extension?.inIncognitoContext === false &&
        Boolean(changes.reportHistory);
    if (normalReportChanged) {
        refreshLastReportLink();
    }
});

document.querySelectorAll(".tab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
        document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
        document.querySelectorAll(".tab-pane").forEach(p => p.classList.remove("active"));

        btn.classList.add("active");
        const targetPane = document.getElementById(`tab-${btn.dataset.tab}`);
        if (targetPane) {
            targetPane.classList.add("active");
            refreshPaneScroll(targetPane);
            requestAnimationFrame(() => refreshPaneScroll(targetPane));
        }
    });
});

async function loadSettingsUI() {
    const s = await globalThis.MeshSettings.read();

    applyThemeMode(s.themeMode ?? "mesh");
    applyFontScaleStep(s.fontScaleStep ?? 0);
    document.getElementById("highThreshold").value = s.highThreshold;
    document.getElementById("midThreshold").value = s.midThreshold;
    document.getElementById("lowThreshold").value = s.lowThreshold;
    document.getElementById("absenceThreshold").value = Math.round((s.absenceRatio ?? 0.5) * 100);

    document.querySelectorAll(".stepper-box").forEach(syncStepperButtons);
    settingsBaseline = readSettingsUI();
}

// Скрываем секции до мгновенной проверки URL активной вкладки, чтобы не было мигания
if (assistantsSectionLabel) assistantsSectionLabel.style.display = "none";
if (assistantsAccordion) assistantsAccordion.style.display = "none";
if (homeroomSectionLabel) homeroomSectionLabel.style.display = "none";
if (homeroomAccordion) homeroomAccordion.style.display = "none";
if (notClassJournalHint) notClassJournalHint.style.display = "none";

loadSettingsUI().catch(() => {
    const status = document.getElementById("saveStatus");
    if (status) status.textContent = "Не удалось загрузить настройки";
});
refreshSchoolRulesUI();
refreshLastReportLink();

document.addEventListener("DOMContentLoaded", () => requestTeacherSession(), { once: true });
window.addEventListener("focus", () => requestTeacherSession());


function readSettingsUI() {
    const themeMode = document.querySelector('input[name="themeMode"]:checked')?.value || "mesh";
    const fontScaleStep = Math.max(-2, Math.min(2, parseInt(fontScaleSlider.value, 10) || 0));
    const highThreshold = parseFloat(document.getElementById("highThreshold").value) || 4.5;
    const midThreshold = parseFloat(document.getElementById("midThreshold").value) || 3.5;
    const lowThreshold = parseFloat(document.getElementById("lowThreshold").value) || 2.5;
    const absencePct = Math.min(95, Math.max(10, parseFloat(document.getElementById("absenceThreshold").value) || 50));

    return globalThis.MeshSettings.normalize({
        themeMode,
        fontScaleStep,
        highThreshold,
        midThreshold,
        lowThreshold,
        absenceRatio: absencePct / 100
    });
}

document.getElementById("saveSettingsBtn")?.addEventListener("click", async () => {
    if (settingsWritePending || !settingsBaseline) return;
    const settings = readSettingsUI();
    const statusEl = document.getElementById("saveStatus");
    settingsWritePending = true;
    try {
        await globalThis.MeshSettings.updatePanel(settings, settingsBaseline);
        settingsBaseline = settings;
        if (statusEl) {
            statusEl.textContent = "Настройки сохранены";
            setTimeout(() => { statusEl.textContent = ""; }, 2000);
        }
    } catch {
        if (statusEl) statusEl.textContent = "Не удалось сохранить настройки";
    } finally {
        settingsWritePending = false;
    }
});

document.getElementById("resetSettingsBtn")?.addEventListener("click", async () => {
    if (settingsWritePending) return;
    const statusEl = document.getElementById("saveStatus");
    settingsWritePending = true;
    try {
        await globalThis.MeshSettings.updatePanel(DEFAULT_SETTINGS);
        await loadSettingsUI();
    } catch {
        if (statusEl) statusEl.textContent = "Не удалось сбросить настройки";
        return;
    } finally {
        settingsWritePending = false;
    }
    setAccordionOpen(themeAccordionBtn, themeAccordionBody, false);
    setAccordionOpen(fontAccordionBtn, fontAccordionBody, false);
    setAccordionOpen(thresholdsAccordionBtn, thresholdsAccordionBody, false);
    setAccordionOpen(schoolRulesAccordionBtn, schoolRulesAccordionBody, false);

    if (statusEl) {
        statusEl.textContent = "Сброшено по умолчанию";
        setTimeout(() => { statusEl.textContent = ""; }, 2000);
    }
});

const startBtn = document.getElementById("startBtn");

const activeAssistants = {
    skills: skillsCard,
    lessons: lessonsCard
};

function setRunningState(assistantId, running) {
    isTaskRunning = running;
    if (!running) {
        isTaskPaused = false;
    }
    if (assistantId === "skills" && startBtn) {
        startBtn.style.display = running ? "none" : "";
        if (running) {
            startBtn.disabled = true;
        } else {
            updateSkillsStartButtonState();
        }
    }
    activeAssistants[assistantId]?.setRunning(running);
}

const SKILLS_COMPLETED_STORAGE_KEY = "skillsCompletedClasses";
const skillsClassesGrid = document.getElementById("skillsClassesGrid");
const skillsClassesRefreshBtn = document.getElementById("skillsClassesRefreshBtn");
const processAllCheckbox = document.getElementById("processAll");

let skillsClassesList = [];
let selectedSkillsClassNames = new Set();
let completedSkillsClassNames = new Set();
let skillsClassesLoaded = false;
let skillsClassesLoading = false;
let skillsClassesRequest = 0;
let skillsProfileContext = null;

function completedSkillsKey(profile) {
    return SKILLS_COMPLETED_STORAGE_KEY + ":" + profile.profileId + ":" + profile.academicYearId;
}

function isIncognitoPanelContext() {
    // Unknown mode is treated as temporary so it never writes private data to local storage.
    return chrome.extension?.inIncognitoContext !== false;
}

async function markSkillsClassCompleted(className, profile) {
    if (!className || !sameProfileContext(profile, skillsProfileContext)) return;
    completedSkillsClassNames.add(className);
    if (!isIncognitoPanelContext()) {
        await chrome.storage.local.set({
            [completedSkillsKey(profile)]: Array.from(completedSkillsClassNames)
        });
    }
    if (sameProfileContext(profile, skillsProfileContext)) renderSkillsClassesGrid();
}

function invalidateSkillsClasses() {
    skillsClassesRequest += 1;
    skillsClassesList = [];
    selectedSkillsClassNames.clear();
    completedSkillsClassNames.clear();
    skillsProfileContext = null;
    skillsClassesLoaded = false;
    skillsClassesLoading = false;
    if (processAllCheckbox) processAllCheckbox.checked = false;
    if (skillsClassesRefreshBtn) skillsClassesRefreshBtn.disabled = false;
    renderSkillsClassesGrid();
}

function updateSkillsStartButtonState() {
    if (!startBtn || isTaskRunning) return;
    if (chrome.extension?.inIncognitoContext === true) {
        startBtn.disabled = true;
        startBtn.title = "Запись умений в режиме инкогнито недоступна";
        return;
    }
    const allChecked = Boolean(processAllCheckbox?.checked);
    const hasSelection = allChecked ? skillsClassesList.length > 0 : selectedSkillsClassNames.size > 0;
    startBtn.disabled = skillsClassesLoading || !skillsProfileContext || !hasSelection;
}

function createPanelText(tag, className, value) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = String(value);
    return node;
}

function renderSkillsClassesGrid(errorText = "") {
    if (!skillsClassesGrid) return;

    if (skillsClassesLoading) {
        skillsClassesGrid.innerHTML = `<div class="skills-classes-empty">Загрузка классов…</div>`;
        updateSkillsStartButtonState();
        return;
    }

    if (errorText) {
        skillsClassesGrid.replaceChildren(createPanelText("div", "skills-classes-empty", errorText));
        updateSkillsStartButtonState();
        return;
    }

    if (!skillsClassesList.length) {
        skillsClassesGrid.innerHTML = `<div class="skills-classes-empty">Классы не найдены. Нажмите ↻ для обновления.</div>`;
        updateSkillsStartButtonState();
        return;
    }

    skillsClassesGrid.innerHTML = "";
    for (const cls of skillsClassesList) {
        const tile = document.createElement("button");
        tile.type = "button";
        tile.className = "skills-class-tile";
        if (selectedSkillsClassNames.has(cls.className)) {
            tile.classList.add("is-selected");
        }
        if (completedSkillsClassNames.has(cls.className)) {
            tile.classList.add("is-done");
        }
        tile.append(
            createPanelText("span", "skills-class-name", cls.className),
            createPanelText("span", "skills-class-sub", "класс")
        );
        tile.addEventListener("click", () => {
            if (selectedSkillsClassNames.has(cls.className)) {
                selectedSkillsClassNames.delete(cls.className);
            } else {
                selectedSkillsClassNames.add(cls.className);
            }
            if (processAllCheckbox?.checked) {
                processAllCheckbox.checked = false;
            }
            renderSkillsClassesGrid();
        });
        skillsClassesGrid.appendChild(tile);
    }

    updateSkillsStartButtonState();
}

async function loadSkillsClasses(force = false) {
    if (skillsClassesLoading) return;
    if (skillsClassesLoaded && !force) return;

    const request = ++skillsClassesRequest;
    skillsClassesLoading = true;
    if (skillsClassesRefreshBtn) skillsClassesRefreshBtn.disabled = true;
    renderSkillsClassesGrid();

    let errorText = "";
    try {
        const res = await sendMessageToBackground({
            target: "content",
            payload: { action: "fetch_skills_classes" }
        });

        if (request !== skillsClassesRequest) return;
        const profile = globalThis.MeshSubjectContext.normalizeProfileContext(res?.profileContext);
        if (res?.ok && profile && Array.isArray(res.classes)) {
            const sameContext = sameProfileContext(profile, skillsProfileContext);
            if (!sameContext) {
                selectedSkillsClassNames.clear();
                completedSkillsClassNames.clear();
                if (processAllCheckbox) processAllCheckbox.checked = false;
            }
            if (!isIncognitoPanelContext()) {
                const key = completedSkillsKey(profile);
                const data = await chrome.storage.local.get({ [key]: [] });
                if (request !== skillsClassesRequest) return;
                completedSkillsClassNames = new Set(Array.isArray(data[key]) ? data[key] : []);
            }
            if (request !== skillsClassesRequest) return;
            skillsProfileContext = profile;
            skillsClassesList = res.classes;
            skillsClassesLoaded = true;
            // Убираем из выбранных те классы, которых больше нет в списке
            const validNames = new Set(skillsClassesList.map(c => c.className));
            selectedSkillsClassNames = new Set(
                Array.from(selectedSkillsClassNames).filter(n => validNames.has(n))
            );
        } else {
            errorText = res?.error || "Не удалось загрузить классы";
            skillsProfileContext = null;
            skillsClassesList = [];
            skillsClassesLoaded = false;
            selectedSkillsClassNames.clear();
        }
    } catch {
        errorText = "Ошибка загрузки списка классов";
        if (request === skillsClassesRequest) {
            skillsProfileContext = null;
            skillsClassesList = [];
            skillsClassesLoaded = false;
            selectedSkillsClassNames.clear();
        }
    } finally {
        if (request === skillsClassesRequest) {
            skillsClassesLoading = false;
            if (skillsClassesRefreshBtn) skillsClassesRefreshBtn.disabled = false;
            renderSkillsClassesGrid(errorText);
        }
    }
}

skillsClassesRefreshBtn?.addEventListener("click", () => {
    loadSkillsClasses(true);
});

processAllCheckbox?.addEventListener("change", () => {
    if (processAllCheckbox.checked) {
        selectedSkillsClassNames.clear();
        renderSkillsClassesGrid();
    } else {
        updateSkillsStartButtonState();
    }
});

async function startSkillsExecution({ assistantId = "skills", forceRecalc, processAll, selectedClasses, profileContext }) {
    isTaskPaused = false;
    const card = activeAssistants[assistantId];

    if (card) {
        card.setCollapsed(false);
        card.showRunPanel("neutral");
        card.refs.status.textContent = "Обработка...";
        card.refs.className.textContent = "Подготовка...";
        card.refs.studentName.textContent = "Запуск...";
        card.refs.counter.textContent = "0 из 0";
        card.refs.barFill.style.width = "0%";
        card.refs.summary.classList.remove("visible");
        card.refs.summary.textContent = "";
        card.refs.actions.classList.remove("visible");
        if (card.refs.reportBtn) card.refs.reportBtn.hidden = true;
    }

    setRunningState(assistantId, true);

    try {
        const response = await sendMessageToBackground({
            target: "content",
            payload: {
                action: "start",
                assistantId,
                mode: "background",
                forceRecalc,
                processAll,
                selectedClasses,
                profileContext
            }
        });
        if (response?.ok) return;
    } catch {}
    setRunningState(assistantId, false);
    if (card) card.refs.status.textContent = "Не удалось запустить";
}

startBtn?.addEventListener("click", async () => {
    const { url } = await getActiveTabInfo();
    if (!isSchoolMosUrl(url)) {
        requestTeacherSession({ invalidate: true });
        return;
    }

    const forceRecalc = document.getElementById("forceRecalc").checked;
    const processAll = Boolean(processAllCheckbox?.checked);
    const selectedClasses = processAll
        ? skillsClassesList
        : skillsClassesList.filter(c => selectedSkillsClassNames.has(c.className));

    const profileContext = skillsProfileContext;
    if (skillsClassesLoading || !profileContext || !selectedClasses.length) {
        return;
    }

    selectedSkillsClassNames.clear();
    renderSkillsClassesGrid();

    startSkillsExecution({
        assistantId: "skills",
        forceRecalc,
        processAll,
        selectedClasses,
        profileContext
    });
});


const assistantsStatusBlock = document.getElementById("assistantsStatusBlock");
const assistantsStatusList = document.getElementById("assistantsStatusList");
const statusEntriesByAssistant = new Map();
const statusRemovalTimers = new Map();

function clearStatusRemovalTimer(assistantId) {
    const timer = statusRemovalTimers.get(assistantId);
    if (timer) {
        clearTimeout(timer);
        statusRemovalTimers.delete(assistantId);
    }
}

function scheduleStoppedStatusRemoval(assistantId, delayMs = 2000) {
    clearStatusRemovalTimer(assistantId);
    upsertAssistantStatus(assistantId, {
        title: getAssistantDisplayName(assistantId),
        detail: "Остановлено",
        state: "stopped"
    });
    const timer = setTimeout(() => {
        statusRemovalTimers.delete(assistantId);
        const current = statusEntriesByAssistant.get(assistantId);
        if (current?.state === "stopped") {
            statusEntriesByAssistant.delete(assistantId);
            renderAssistantsStatusBlock();
        }
    }, delayMs);
    statusRemovalTimers.set(assistantId, timer);
}

function getAssistantDisplayName(assistantId) {
    if (assistantId === "no-homework") return "Без ДЗ";
    if (assistantId === "lessons") return "Запуск уроков";
    if (assistantId === "metrics") return "Показатели эффективности";
    return "Учебные умения";
}

function getStatusIconSvg(state) {
    if (state === "paused") {
        return `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true"><rect x="5" y="4" width="3" height="12" rx="1.2" fill="currentColor"/><rect x="12" y="4" width="3" height="12" rx="1.2" fill="currentColor"/></svg>`;
    }
    if (state === "stopped" || state === "error") {
        return `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2" fill="currentColor"/></svg>`;
    }
    return `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true"><path d="M6.5 4.5L15 10L6.5 15.5V4.5Z" fill="currentColor"/></svg>`;
}

function renderAssistantsStatusBlock() {
    if (!assistantsStatusBlock || !assistantsStatusList) return;

    if (statusEntriesByAssistant.size === 0) {
        assistantsStatusBlock.hidden = true;
        assistantsStatusList.innerHTML = "";
        syncShortcutStatusDots();
        return;
    }

    assistantsStatusBlock.hidden = false;
    assistantsStatusList.innerHTML = "";

    for (const [assistantId, entry] of statusEntriesByAssistant.entries()) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "link-btn kgc-nav-trigger";
        btn.dataset.assistantId = assistantId;
        btn.style.alignItems = "center";
        btn.style.gap = "0.65rem";

        const iconColor = entry.state === "error"
            ? "var(--danger)"
            : (entry.state === "done" ? "var(--success)" : "var(--muted)");

        const isDismissible = entry.state === "done" || entry.state === "error";

        const icon = document.createElement("span");
        icon.style.cssText = "display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;";
        icon.style.color = iconColor;
        icon.innerHTML = getStatusIconSvg(entry.state);
        const labels = document.createElement("span");
        labels.style.cssText = "flex: 1 1 auto; min-width: 0; text-align: left;";
        const title = createPanelText("span", "link-title", entry.title);
        title.style.display = "block";
        const detail = createPanelText("span", "last-report-meta", entry.detail);
        detail.style.cssText = "display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;";
        labels.append(title, detail);
        const arrow = document.createElement("span");
        arrow.className = "link-arrow";
        arrow.innerHTML = `<svg class="kgc-nav-arrow" aria-hidden="true" focusable="false"><use href="#kgc-nav-arrow"></use></svg>`;
        btn.append(icon, labels, arrow);

        btn.addEventListener("click", () => {
            document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
            document.querySelectorAll(".tab-pane").forEach(p => p.classList.remove("active"));
            document.querySelector('.tab-btn[data-tab="skills"]')?.classList.add("active");
            document.getElementById("tab-skills")?.classList.add("active");

            openAssistantModal(assistantId);
            if (isDismissible) {
                clearStatusRemovalTimer(assistantId);
                statusEntriesByAssistant.delete(assistantId);
                renderAssistantsStatusBlock();
            }
        });

        if (isDismissible) {
            const wrap = document.createElement("div");
            wrap.className = "report-row-wrap";
            btn.style.paddingRight = "2.4rem";

            const closeBtn = document.createElement("button");
            closeBtn.type = "button";
            closeBtn.className = "report-delete-btn";
            closeBtn.title = "Скрыть уведомление";
            closeBtn.setAttribute("aria-label", "Скрыть уведомление");
            closeBtn.textContent = "✕";
            closeBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                clearStatusRemovalTimer(assistantId);
                statusEntriesByAssistant.delete(assistantId);
                renderAssistantsStatusBlock();
            });

            wrap.append(btn, closeBtn);
            assistantsStatusList.appendChild(wrap);
        } else {
            assistantsStatusList.appendChild(btn);
        }
    }
    syncShortcutStatusDots();
}

function clearNoHomeworkStatus() {
    clearStatusRemovalTimer("no-homework");
    statusEntriesByAssistant.delete("no-homework");
    renderAssistantsStatusBlock();
}

function upsertAssistantStatus(assistantId, patch) {
    if (patch?.state && patch.state !== "stopped") {
        clearStatusRemovalTimer(assistantId);
    }
    const prev = statusEntriesByAssistant.get(assistantId) || {
        title: getAssistantDisplayName(assistantId),
        detail: "Выполняется",
        state: "running"
    };
    statusEntriesByAssistant.set(assistantId, { ...prev, ...patch });
    renderAssistantsStatusBlock();
}

chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg?.target === "no_homework_progress") {
        if (currentIsClassJournal && currentWindowId !== null &&
            (sender?.tab?.windowId === currentWindowId || sender?.tab?.windowId === journalWindowId) &&
            isSchoolMosUrl(sender?.url || sender?.tab?.url || "")) {
            globalThis.MeshNoHomeworkUI?.handleProgress(msg);
        }
        return;
    }
    if (msg?.target !== "sidepanel") return;

    const incomingWindowId = msg.windowId ?? sender?.tab?.windowId;
    if (msg.assistantId === "lessons" && Number.isInteger(incomingWindowId) && currentWindowId === null) return;
    const fromJournalWindow = msg.assistantId && currentIsClassJournal && incomingWindowId === journalWindowId;
    if (incomingWindowId !== undefined && currentWindowId !== null && incomingWindowId !== currentWindowId && !fromJournalWindow) {
        return;
    }

    if (msg.type === "mesh_context_changed") {
        requestTeacherSession({ invalidate: msg.reason === "authorization_changed" });
        if (msg.reason === "authorization_changed") {
            ++schoolRulesRequest;
            window.MeshJournalStatic?.renderSchoolMarkRulesToDom(null, schoolRulesElements);
        }
        refreshSchoolRulesUI();
        if (msg.reason === "authorization_changed") globalThis.MeshNoHomeworkUI?.reset();
        invalidateSkillsClasses();
        reportsRequest += 1;
        reportsViewProfile = null;
        renderReportsGrid([]);
        resetClearReportsArm();
        const countMeta = document.getElementById("reportsCountMeta");
        if (countMeta) countMeta.textContent = "Проверка профиля…";
        refreshLastReportLink();
        return;
    }

    if (msg.type === "reports:updated") {
        refreshLastReportLink();
        return;
    }

    if (msg.type === "page_context" || msg.type === "context_changed") {
        if (msg.type === "page_context") refreshSchoolRulesUI();
        requestTeacherSession();
        return;
    }

    if (!currentIsClassJournal && msg.type !== "lessons_schedule_invalidated") return;

    if (window.MeshLessonsUI?.handleMessage?.(msg)) {
        if (msg.assistantId === "lessons") {
            if (msg.type === "progress") {
                const detail = [msg.className, msg.studentName, msg.counterText]
                    .filter(Boolean)
                    .join(" · ") || "Выполняется";
                upsertAssistantStatus("lessons", {
                    title: getAssistantDisplayName("lessons"),
                    detail,
                    state: "running"
                });
            } else if (msg.type === "paused") {
                const detail = [msg.className, msg.studentName, msg.counterText]
                    .filter(Boolean)
                    .join(" · ") || (msg.isPaused ? "На паузе" : "Выполняется");
                upsertAssistantStatus("lessons", {
                    title: getAssistantDisplayName("lessons"),
                    detail,
                    state: msg.isPaused ? "paused" : "running"
                });
            } else if (msg.type === "context_paused" || msg.type === "route_changed") {
                statusEntriesByAssistant.delete("lessons");
                renderAssistantsStatusBlock();
            } else if (msg.type === "finish" || msg.type === "error") {
                if (msg.isStopped) {
                    scheduleStoppedStatusRemoval("lessons", 2000);
                } else {
                    const isErr = Boolean(msg.isError || msg.type === "error");
                    upsertAssistantStatus("lessons", {
                        title: getAssistantDisplayName("lessons"),
                        detail: isErr
                            ? (msg.summary || "Ошибка")
                            : "Закончен · нажмите для просмотра отчёта",
                        state: isErr ? "error" : "done"
                    });
                }
            }
        }
        return;
    }

    if (msg.type === "skills_class_done" && msg.className) {
        markSkillsClassCompleted(msg.className, msg.profileContext);
        return;
    }

    const assistantId = msg.assistantId || "skills";
    const card = activeAssistants[assistantId];

    if (msg.type === "paused") {
        isTaskPaused = Boolean(msg.isPaused);
        card?.setPausedState(
            isTaskPaused,
            isTaskPaused ? "На паузе" : "Обработка..."
        );
        upsertAssistantStatus(assistantId, {
            title: getAssistantDisplayName(assistantId),
            detail: isTaskPaused ? "На паузе" : "Выполняется",
            state: isTaskPaused ? "paused" : "running"
        });
        return;
    }

    if (msg.type === "progress") {
        const stepParts = [msg.className, msg.studentName].filter(Boolean);
        const counterPart = (msg.current !== undefined && msg.total !== undefined)
            ? `${msg.current} из ${msg.total}`
            : "";
        const briefLine = [stepParts.join(" · "), counterPart].filter(Boolean).join(" · ")
            || (isTaskPaused ? "На паузе" : "Выполняется");
        upsertAssistantStatus(assistantId, {
            title: getAssistantDisplayName(assistantId),
            detail: briefLine,
            state: isTaskPaused ? "paused" : "running"
        });
        if (!card) return;
        card.showRunPanel("neutral");
        if (!isTaskPaused) {
            card.setRunning(true);
            card.refs.status.textContent = "Обработка...";
        }
        if (msg.className !== undefined) card.refs.className.textContent = msg.className;
        if (msg.studentName !== undefined) card.refs.studentName.textContent = msg.studentName;
        if (msg.current !== undefined && msg.total !== undefined) {
            card.refs.counter.textContent = `${msg.current} из ${msg.total}`;
            const pct = msg.total > 0 ? Math.min(100, Math.round((msg.current / msg.total) * 100)) : 0;
            card.refs.barFill.style.width = `${pct}%`;
        }
    } else if (msg.type === "finish" || msg.type === "error") {
        setRunningState(assistantId, false);
        if (!card) return;

        card.setCollapsed(false);
        const isStopped = Boolean(msg.isStopped);
        const isErr = !isStopped && Boolean(msg.isError || msg.type === "error");

        card.showRunPanel(isErr ? "error" : (isStopped ? "neutral" : "success"));
        card.setResultBadge(isStopped ? "paused" : (isErr ? "error" : "success"));

        card.refs.status.textContent = msg.title || (
            isStopped ? "Остановлено" : (isErr ? "Ошибка" : "Готово!")
        );
        if (!isErr && !isStopped) card.refs.barFill.style.width = "100%";

        card.refs.summary.textContent = msg.summary || "";
        card.refs.summary.classList.add("visible");
        card.refs.actions.classList.add("visible");
        if (card.refs.reportBtn) card.refs.reportBtn.hidden = isErr;
        if (isStopped) {
            scheduleStoppedStatusRemoval(assistantId, 2000);
        } else {
            const finishDetail = isErr
                ? (msg.summary || "Ошибка")
                : "Готово · нажмите для просмотра результата";
            upsertAssistantStatus(assistantId, {
                title: getAssistantDisplayName(assistantId),
                detail: finishDetail,
                state: isErr ? "error" : "done"
            });
        }
    }
});

const guideDialog = document.getElementById("guideDialog");
const closeGuideBtn = document.getElementById("closeGuideBtn");
const guideVersionBadge = document.getElementById("guideVersionBadge");
if (guideVersionBadge && chrome?.runtime?.getManifest) {
    const manifest = chrome.runtime.getManifest();
    guideVersionBadge.textContent = `v${manifest.version_name || manifest.version}`;
}

document.querySelectorAll("[data-open-guide]").forEach(btn => {
    btn.addEventListener("click", () => {
        if (guideDialog && !guideDialog.open) {
            guideDialog.showModal();
        }
    });
});

closeGuideBtn?.addEventListener("click", () => {
    guideDialog?.close();
});

guideDialog?.addEventListener("click", (e) => {
    if (e.target === guideDialog) {
        guideDialog.close();
    }
});

// ===== Новая навигация: Роли -> Ярлыки 4 в ряд -> Центрированные модалки =====
const ROLE_CONFIG = {
    teacher: {
        title: "Учитель",
        tools: [
            { id: "skills", label: "Учебные умения", modalTitle: "Учебные умения" },
            { id: "lessons", label: "Запуск уроков", modalTitle: "Запуск уроков" },
            { id: "metrics", label: "Показатели эффективности", modalTitle: "Показатели эффективности" },
            { id: "no-homework", label: "Без ДЗ", modalTitle: "Без ДЗ" }
        ].filter(tool => tool.id !== "metrics" || chrome.extension?.inIncognitoContext !== true)
    },
    homeroom: {
        title: "Классный руководитель",
        tools: []
    },
    headteacher: {
        title: "Завуч",
        tools: []
    },
    admin: {
        title: "Администратор",
        tools: []
    }
};

function getAssistantIconSvg(assistantId, size = 22) {
    if (assistantId === "no-homework") {
        return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.4 6.7 11 3.8a1.6 1.6 0 0 1 2 0l6.2 5a4 4 0 0 1 1.5 3.1v7.5a1.5 1.5 0 0 1-1.5 1.5h-3.1M5.2 8.5a4.2 4.2 0 0 0-1.9 3.4v7.5a1.5 1.5 0 0 0 1.5 1.5h7.8"/><path d="m8.5 10.5 7 7m0-7-7 7" stroke-width="2.2"/></svg>`;
    }
    if (assistantId === "lessons") {
        return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>`;
    }
    if (assistantId === "metrics") {
        return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19h16"/><rect x="6" y="11" width="3" height="8" rx="1"/><rect x="11" y="7" width="3" height="12" rx="1"/><rect x="16" y="4" width="3" height="15" rx="1"/></svg>`;
    }
    // skills (default)
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`;
}

const dashScreenHome = document.getElementById("dashScreenHome");
const dashScreenRole = document.getElementById("dashScreenRole");
const dashScreenReports = document.getElementById("dashScreenReports");
const nexusDashboard = document.getElementById("dashboardRoot");
const roleScreenTitle = document.getElementById("roleScreenTitle");
const roleShortcutsGrid = document.getElementById("roleShortcutsGrid");
const roleEmptyState = document.getElementById("roleEmptyState");
const reportsGrid = document.getElementById("reportsGrid");
const privateReportsHint = document.getElementById("privateReportsHint");
if (privateReportsHint) privateReportsHint.hidden = !isIncognitoPanelContext();
const reportsEmptyState = document.getElementById("reportsEmptyState");
const reportsFooter = document.getElementById("reportsFooter");
const clearReportsBtn = document.getElementById("clearReportsBtn");

const assistantModal = document.getElementById("assistantModal");
const assistantModalTitle = document.getElementById("assistantModalTitle");
const assistantModalHost = document.getElementById("assistantModalHost");
const refreshAssistantModalBtn = document.getElementById("refreshAssistantModalBtn");
const closeAssistantModalBtn = document.getElementById("closeAssistantModalBtn");

let activeModalAssistantId = null;
let activeModalNode = null;
let clearReportsArmed = null;
let clearReportsTimer = null;
let dashboardReturnFocus = null;

function showDashScreen(screenName) {
    if (nexusDashboard) nexusDashboard.dataset.nexusNavigation = screenName;
    if (dashScreenHome) dashScreenHome.hidden = screenName !== "home";
    if (dashScreenRole) dashScreenRole.hidden = screenName !== "role";
    if (dashScreenReports) dashScreenReports.hidden = screenName !== "reports";
    if (screenName === "home" && dashboardReturnFocus) {
        dashboardReturnFocus.focus({ preventScroll: true });
        dashboardReturnFocus = null;
    } else {
        const screen = screenName === "role" ? dashScreenRole : screenName === "reports" ? dashScreenReports : dashScreenHome;
        screen?.querySelector(".kgc-header__title")?.focus({ preventScroll: true });
    }
    resetClearReportsArm();
}

const FAVORITE_ASSISTANTS_STORAGE_KEY = "favoriteAssistants";
const roleFavoritesBlock = document.getElementById("roleFavoritesBlock");
const roleFavoritesGrid = document.getElementById("roleFavoritesGrid");
const roleAllLabel = document.getElementById("roleAllLabel");
const favoriteAssistantModalBtn = document.getElementById("favoriteAssistantModalBtn");

let favoriteAssistantIds = [];
let currentRoleId = "teacher";

function isAssistantFavorite(assistantId) {
    return Boolean(assistantId) && favoriteAssistantIds.includes(assistantId);
}

function syncModalFavoriteButton(assistantId = activeModalAssistantId) {
    if (!favoriteAssistantModalBtn) return;
    const isFav = isAssistantFavorite(assistantId);
    favoriteAssistantModalBtn.hidden = assistantId === "no-homework";
    favoriteAssistantModalBtn.disabled = !assistantId || assistantId === "no-homework";
    favoriteAssistantModalBtn.classList.toggle("is-favorite", isFav);
    favoriteAssistantModalBtn.setAttribute("aria-pressed", String(isFav));
    favoriteAssistantModalBtn.textContent = isFav ? "★" : "☆";
    const label = isFav ? "Убрать из избранного" : "Добавить в избранное";
    favoriteAssistantModalBtn.title = label;
    favoriteAssistantModalBtn.setAttribute("aria-label", label);
}

async function loadFavoriteAssistants() {
    try {
        const area = isIncognitoPanelContext() ? globalThis.MeshPrivateStorage : chrome.storage.local;
        const data = await area.get(FAVORITE_ASSISTANTS_STORAGE_KEY);
        const list = Array.isArray(data[FAVORITE_ASSISTANTS_STORAGE_KEY])
            ? data[FAVORITE_ASSISTANTS_STORAGE_KEY]
            : [];
        favoriteAssistantIds = [...new Set(list.filter(Boolean))];
    } catch {
        favoriteAssistantIds = [];
    }
    syncModalFavoriteButton();
    if (dashScreenRole && !dashScreenRole.hidden) {
        renderRoleShortcuts(currentRoleId);
    }
}

async function toggleFavoriteAssistant(assistantId) {
    if (!assistantId) return;
    if (favoriteAssistantIds.includes(assistantId)) {
        favoriteAssistantIds = favoriteAssistantIds.filter(id => id !== assistantId);
    } else {
        favoriteAssistantIds = [...favoriteAssistantIds, assistantId];
    }
    syncModalFavoriteButton(assistantId);
    if (dashScreenRole && !dashScreenRole.hidden) {
        renderRoleShortcuts(currentRoleId);
    }
    try {
        const area = isIncognitoPanelContext() ? globalThis.MeshPrivateStorage : chrome.storage.local;
        await area.set({ [FAVORITE_ASSISTANTS_STORAGE_KEY]: favoriteAssistantIds });
    } catch {}
}

favoriteAssistantModalBtn?.addEventListener("click", () => {
    if (activeModalAssistantId && activeModalAssistantId !== "no-homework") {
        toggleFavoriteAssistant(activeModalAssistantId);
    }
});

loadFavoriteAssistants();

function createShortcutTileElement(tool) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "shortcut-tile";
    btn.dataset.assistantId = tool.id;
    btn.innerHTML = `
        <span class="shortcut-icon">
            ${getAssistantIconSvg(tool.id, 45)}
            <span class="shortcut-dot" data-dot-for="${tool.id}"></span>
        </span>
        <span class="shortcut-label">${tool.label}</span>
    `;
    btn.addEventListener("click", () => openAssistantModal(tool.id));
    return btn;
}

function syncShortcutStatusDots() {
    const grids = [roleShortcutsGrid, roleFavoritesGrid].filter(Boolean);
    grids.forEach(grid => {
        grid.querySelectorAll(".shortcut-dot[data-dot-for]").forEach(dot => {
            const id = dot.dataset.dotFor;
            const entry = statusEntriesByAssistant.get(id);
            dot.className = "shortcut-dot";
            if (entry?.state) {
                dot.classList.add(`is-${entry.state}`);
            }
        });
    });
}

function renderRoleShortcuts(roleId = currentRoleId) {
    const cfg = ROLE_CONFIG[roleId] || ROLE_CONFIG.teacher;
    if (roleScreenTitle) roleScreenTitle.textContent = cfg.title;

    if (!roleShortcutsGrid) return;

    roleShortcutsGrid.innerHTML = "";
    if (roleFavoritesGrid) roleFavoritesGrid.innerHTML = "";

    if (cfg.tools.length === 0) {
        roleShortcutsGrid.hidden = true;
        if (roleFavoritesBlock) roleFavoritesBlock.hidden = true;
        if (roleAllLabel) roleAllLabel.hidden = true;
        if (roleEmptyState) roleEmptyState.hidden = false;
        return;
    }

    if (roleEmptyState) roleEmptyState.hidden = true;

    const byId = new Map(cfg.tools.map(t => [t.id, t]));
    const favTools = favoriteAssistantIds
        .map(id => byId.get(id))
        .filter(Boolean);
    const favSet = new Set(favTools.map(t => t.id));

    const remainingTools = cfg.tools
        .filter(t => !favSet.has(t.id))
        .sort((a, b) =>
            String(a.label || "").localeCompare(String(b.label || ""), "ru", { sensitivity: "base" })
        );

    const hasFavorites = favTools.length > 0 && Boolean(roleFavoritesBlock && roleFavoritesGrid);
    if (roleFavoritesBlock) {
        roleFavoritesBlock.hidden = !hasFavorites;
    }
    if (hasFavorites) {
        for (const tool of favTools) {
            roleFavoritesGrid.appendChild(createShortcutTileElement(tool));
        }
    }

    if (roleAllLabel) {
        roleAllLabel.hidden = !(hasFavorites && remainingTools.length > 0);
    }

    if (remainingTools.length > 0) {
        roleShortcutsGrid.hidden = false;
        for (const tool of remainingTools) {
            roleShortcutsGrid.appendChild(createShortcutTileElement(tool));
        }
    } else {
        roleShortcutsGrid.hidden = true;
    }

    syncShortcutStatusDots();
}

function openRoleScreen(roleId) {
    currentRoleId = roleId;
    renderRoleShortcuts(roleId);
    showDashScreen("role");
}

function getAssistantModalNode(assistantId) {
    if (assistantId === "no-homework") return document.getElementById("noHomeworkPanel");
    if (assistantId === "skills") return skillsCard?.element || null;
    if (assistantId === "lessons") return lessonsCard?.element || null;
    if (assistantId === "metrics") return document.getElementById("metricsDashboardSection");
    return null;
}

function openAssistantModal(assistantId) {
    if (!assistantModal || !assistantModalHost) return;

    // Если уже открыто другое окно — вернём его узел на место
    if (activeModalNode && assistantsAccordion) {
        assistantsAccordion.appendChild(activeModalNode);
        activeModalNode = null;
        activeModalAssistantId = null;
    }

    const node = getAssistantModalNode(assistantId);
    if (!node) return;

    activeModalAssistantId = assistantId;
    activeModalNode = node;

    if (assistantModalTitle) {
        assistantModalTitle.textContent = getAssistantDisplayName(assistantId);
    }
    syncModalFavoriteButton(assistantId);

    if (refreshAssistantModalBtn) {
        const refreshTarget = getAssistantRefreshTarget(assistantId);
        refreshAssistantModalBtn.hidden = !refreshTarget;
        if (refreshTarget) {
            const label = refreshTarget.getAttribute("title") || "Обновить";
            refreshAssistantModalBtn.title = label;
            refreshAssistantModalBtn.setAttribute("aria-label", label);
        }
    }

    if (assistantId === "skills") {
        skillsCard?.setOpen(true);
        skillsCard?.setCollapsed(false);
    } else if (assistantId === "lessons") {
        lessonsCard?.setOpen?.(true);
        lessonsCard?.setCollapsed?.(false);
    } else if (assistantId === "metrics") {
        const metricsBody = document.getElementById("metricsAccordionBody");
        metricsBody?.classList.add("is-open");
    }

    assistantModalHost.innerHTML = "";
    assistantModalHost.appendChild(node);
    if (assistantId === "no-homework") globalThis.MeshNoHomeworkUI?.open();

    const metricsGrids = assistantId === "metrics"
        ? Array.from(node.querySelectorAll(".metrics-grid-3x2"))
        : [];
    metricsGrids.forEach(grid => grid.classList.add("is-animating"));



    if (!assistantModal.open) {
        assistantModal.showModal();
    }

    if (metricsGrids.length > 0) {
        replayMetricsGaugeAnimation(node, true);
    }
}

function restoreModalNodeToStaging() {
    if (activeModalNode && assistantsAccordion) {
        assistantsAccordion.appendChild(activeModalNode);
    }
    activeModalNode = null;
    activeModalAssistantId = null;
    syncModalFavoriteButton(null);
}

function closeAssistantModal() {
    if (assistantModal?.open) {
        assistantModal.close();
    } else {
        restoreModalNodeToStaging();
    }
}

function getAssistantRefreshTarget(assistantId) {
    if (assistantId === "skills") return document.getElementById("skillsClassesRefreshBtn");
    if (assistantId === "lessons") return document.getElementById("lessonsRefreshBtn");
    if (assistantId === "metrics") return document.getElementById("metricsRefreshBtn");
    return null;
}

let modalRefreshSpinTimer = null;
refreshAssistantModalBtn?.addEventListener("click", () => {
    const targetBtn = getAssistantRefreshTarget(activeModalAssistantId);
    if (!targetBtn || targetBtn.disabled) return;
    targetBtn.click();
    refreshAssistantModalBtn.classList.add("is-loading");
    clearTimeout(modalRefreshSpinTimer);
    modalRefreshSpinTimer = setTimeout(() => {
        refreshAssistantModalBtn.classList.remove("is-loading");
    }, 700);
});

closeAssistantModalBtn?.addEventListener("click", closeAssistantModal);
assistantModal?.addEventListener("close", () => {
    if (!assistantModal.open) restoreModalNodeToStaging();
});
assistantModal?.addEventListener("click", (e) => {
    if (e.target === assistantModal) {
        closeAssistantModal();
    }
});

document.querySelectorAll("[data-role-open]").forEach(btn => {
    btn.addEventListener("click", () => {
        dashboardReturnFocus = btn;
        openRoleScreen(btn.dataset.roleOpen);
    });
});

document.getElementById("roleBackBtn")?.addEventListener("click", () => {
    showDashScreen("home");
});

document.getElementById("openReportsScreenBtn")?.addEventListener("click", event => {
    dashboardReturnFocus = event.currentTarget;
    refreshLastReportLink();
    showDashScreen("reports");
});

document.getElementById("reportsBackBtn")?.addEventListener("click", () => {
    showDashScreen("home");
});

function showReportsOperationError(message) {
    const countMeta = document.getElementById("reportsCountMeta");
    if (countMeta) {
        countMeta.textContent = `Ошибка: ${message}`;
    }
}

async function deleteReportItem(rep) {
    if (!rep?.id) {
        showReportsOperationError("Отсутствует ID отчёта");
        return;
    }
    try {
        const res = await sendMessageToBackground({
            action: "reports:delete",
            profileContext: reportsViewProfile,
            id: rep.id
        });
        if (!res?.ok) {
            showReportsOperationError(res?.error || "Не удалось удалить отчёт");
            return;
        }
        await refreshLastReportLink();
    } catch (err) {
        showReportsOperationError(err?.message || "Не удалось удалить отчёт");
    }
}

function renderReportsGrid(reports = []) {
    if (!reportsGrid) return;
    reportsGrid.innerHTML = "";

    const list = Array.isArray(reports) ? reports.slice(0, 9) : [];
    const hasReports = list.length > 0;

    reportsGrid.hidden = !hasReports;
    if (reportsEmptyState) reportsEmptyState.hidden = hasReports;
    if (reportsFooter) reportsFooter.hidden = !hasReports;

    if (!hasReports) return;

    for (const rep of list) {
        const dt = new Date(rep.createdAt || Date.now());
        const dateStr = dt.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
        const timeStr = dt.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
        const assistantId = rep.assistantId || "skills";
        let infoText = "Готовый отчёт";
        if (assistantId === "lessons" && rep.summaryStats) {
            const st = rep.summaryStats;
            infoText = `Таймеров: ${st.timerCompleted ?? 0} из ${st.total ?? 0}`;
            if ((st.openFailed ?? 0) > 0) infoText += ` · ошибок: ${st.openFailed}`;
            if ((st.interruptedUnknown ?? 0) > 0) infoText += ` · прервано: ${st.interruptedUnknown}`;
        } else if (assistantId === "no-homework" && rep.homework?.totals) {
            const h = rep.homework;
            infoText = h.mode === "apply" ? `Проставлено: ${h.totals.applied}` : `Пропусков: ${h.totals.candidates}`;
            if (h.code || h.totals.blocked || h.totals.uncertain || h.totals.remaining) infoText += " · требуется проверка";
        } else {
            const classes = rep.summary?.classes ?? 0;
            infoText = classes ? `Классов обработано: ${classes}` : "Готовый отчёт";
        }

        const wrap = document.createElement("div");
        wrap.className = "report-row-wrap";

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "link-btn report-row-btn";
        const icon = document.createElement("span");
        icon.className = "report-row-icon";
        icon.innerHTML = getAssistantIconSvg(assistantId, 45);
        const info = document.createElement("span");
        info.className = "report-row-info";
        info.append(
            createPanelText("span", "report-row-title", `Отчёт: ${getAssistantDisplayName(assistantId)}`),
            createPanelText("span", "report-row-meta", infoText),
            createPanelText("span", "report-row-date", `${dateStr} · ${timeStr}`)
        );
        btn.append(icon, info);
        btn.addEventListener("click", () => {
            openReportPage(rep.id || null);
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "report-delete-btn";
        delBtn.title = "Удалить отчёт";
        delBtn.setAttribute("aria-label", "Удалить отчёт");
        delBtn.textContent = "✕";
        delBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            deleteReportItem(rep);
        });

        wrap.append(btn, delBtn);
        reportsGrid.appendChild(wrap);
    }
}

function resetClearReportsArm() {
    clearReportsArmed = null;
    clearTimeout(clearReportsTimer);
    if (clearReportsBtn) {
        clearReportsBtn.textContent = "Очистить отчёты";
    }
}

clearReportsBtn?.addEventListener("click", async () => {
    if (!reportsViewProfile) return;
    if (!sameProfileContext(clearReportsArmed, reportsViewProfile)) {
        resetClearReportsArm();
        clearReportsArmed = reportsViewProfile;
        clearReportsBtn.textContent = "Нажмите ещё раз для очистки";
        clearTimeout(clearReportsTimer);
        clearReportsTimer = setTimeout(resetClearReportsArm, 3500);
        return;
    }
    const profileContext = clearReportsArmed;
    resetClearReportsArm();
    try {
        const res = await sendMessageToBackground({ action: "reports:clear", profileContext });
        if (!res?.ok) {
            showReportsOperationError(res?.error || "Не удалось очистить отчёты");
            return;
        }
        await refreshLastReportLink();
    } catch (err) {
        showReportsOperationError(err?.message || "Не удалось очистить отчёты");
    }
});

function replayMetricsGaugeAnimation(root = document.getElementById("metricsDashboardSection"), alreadyArmed = false) {
    if (!root) return;
    const grids = Array.from(root.querySelectorAll(".metrics-grid-3x2"));
    if (!grids.length) return;

    if (!alreadyArmed) {
        grids.forEach(grid => grid.classList.add("is-animating"));
    }

    requestAnimationFrame(() => {
        grids.forEach(grid => { void grid.offsetWidth; });
        requestAnimationFrame(() => {
            grids.forEach(grid => grid.classList.remove("is-animating"));
        });
    });
}

document.getElementById("metricsPeriodMenu")?.addEventListener("click", (e) => {
    const option = e.target?.closest?.(".custom-select-option");
    if (!option) return;
    replayMetricsGaugeAnimation();
});
