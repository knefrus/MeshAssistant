(() => {
    if (window.MeshJournalStatic) return;

    const STORAGE_KEY = "schoolMarkRules";
    const CACHE_TTL_MS = 15 * 60 * 1000;
    const ephemeralSchoolRulesCache = new Map();

    function shouldUseEphemeralSchoolRulesCache() {
        // Only a positively identified regular context may persist school data.
        return chrome.extension?.inIncognitoContext !== false;
    }

    async function readSchoolRulesCache(key) {
        if (shouldUseEphemeralSchoolRulesCache()) return ephemeralSchoolRulesCache.get(key);
        const data = await chrome.storage.local.get(key);
        return data?.[key];
    }

    async function writeSchoolRulesCache(key, rules) {
        if (shouldUseEphemeralSchoolRulesCache()) {
            ephemeralSchoolRulesCache.set(key, rules);
            return;
        }
        await chrome.storage.local.set({ [key]: rules });
    }

    // Технический резерв исключительно для расчётов в роботах (не показывается в UI как реальные данные)
    const DEFAULT_SCHOOL_MARK_RULES = {
        mark2: 2.0,
        mark3: 2.5,
        mark4: 3.5,
        mark5: 4.5,
        creditThreshold: 3.0,
        includeInterim: false,
        currentMarkDays: null,
        testMarkDays: null,
        interimMarkDays: null,
        homeworkBlockedAt: null,
        updatedAt: null
    };

    function isSchoolRulesPage() {
        return window.location.hostname === "school.mos.ru" &&
            /^\/(?:teacher|journal|journal-app|grade)(?:\/|$)/.test(window.location.pathname);
    }

    function parseThreshold(val) {
        if (val === undefined || val === null || val === "") return null;
        const num = Number(String(val).replace(",", "."));
        return Number.isFinite(num) ? num : null;
    }

    function pickFieldFromSources(sources, keys) {
        for (const obj of sources) {
            if (!obj || typeof obj !== "object") continue;
            for (const key of keys) {
                if (obj[key] !== undefined && obj[key] !== null && obj[key] !== "") {
                    return obj[key];
                }
            }
        }
        return null;
    }

    function normalizeSchoolMarkRules(rawPayload, params = {}) {
        const rootItem = Array.isArray(rawPayload)
            ? (rawPayload[0] || {})
            : (Array.isArray(rawPayload?.data)
                ? (rawPayload.data[0] || {})
                : (Array.isArray(rawPayload?.payload) ? (rawPayload.payload[0] || {}) : (rawPayload || {})));

        const src =
            rootItem?.rounding_limits_for_final_marks_response ||
            rawPayload?.rounding_limits_for_final_marks_response ||
            rawPayload?.payload?.rounding_limits_for_final_marks_response ||
            rawPayload?.data?.rounding_limits_for_final_marks_response ||
            rootItem ||
            {};

        const sources = [
            rootItem,
            src,
            rawPayload,
            rawPayload?.data,
            rawPayload?.payload,
            rootItem?.settings,
            rootItem?.data
        ];

        const toDaysOrNull = (val) => {
            if (val === undefined || val === null || val === "") return null;
            const n = Number(val);
            return Number.isFinite(n) ? n : null;
        };

        const currentMarkDays = toDaysOrNull(
            pickFieldFromSources(sources, ["disable_mark_update_after_days", "disableMarkUpdateAfterDays"])
        );
        const testMarkDays = toDaysOrNull(
            pickFieldFromSources(sources, [
                "disable_test_mark_update_days_from_the_day_of",
                "disableTestMarkUpdateDaysFromTheDayOf"
            ])
        );
        const interimMarkDays = toDaysOrNull(
            pickFieldFromSources(sources, [
                "disable_final_mark_update_after_days",
                "disableFinalMarkUpdateAfterDays"
            ])
        );

        const rawHwTime = pickFieldFromSources(sources, ["homework_moment_blocked", "homeworkMomentBlocked"]);
        const homeworkBlockedAt = (typeof rawHwTime === "string" && rawHwTime.trim()) ? rawHwTime.trim() : null;

        const rawInterimFlag = pickFieldFromSources(
            [src, ...sources],
            ["sign_of_the_use_mark_for_intermediate_attestation", "signOfTheUseMarkForIntermediateAttestation"]
        );

        return {
            mark2: parseThreshold(pickFieldFromSources([src, ...sources], ["rounding_limits_for_estimates_for_2"])),
            mark3: parseThreshold(pickFieldFromSources([src, ...sources], ["rounding_limits_for_estimates_for_3"])),
            mark4: parseThreshold(pickFieldFromSources([src, ...sources], ["rounding_limits_for_estimates_for_4"])),
            mark5: parseThreshold(pickFieldFromSources([src, ...sources], ["rounding_limits_for_estimates_for_5"])),
            creditThreshold: parseThreshold(
                pickFieldFromSources([src, ...sources], ["rounding_limits_for_estimates_for_approve"])
            ),
            includeInterim: typeof rawInterimFlag === "boolean"
                ? rawInterimFlag
                : Boolean(rawInterimFlag),
            currentMarkDays,
            testMarkDays,
            interimMarkDays,
            homeworkBlockedAt,
            ...params,
            updatedAt: new Date().toISOString(),
            lastError: null
        };
    }

    function schoolRulesError(code) {
        return Object.assign(new Error(code), { code });
    }

    async function resolveJournalContextParams(core, context) {
        const { profileId, academicYearId } = context.profileContext;
        const url = "https://school.mos.ru/api/ej/core/teacher/v1/teacher_profiles/" +
            encodeURIComponent(profileId) + "?with_assigned_groups=true&with_replacement_groups=true";
        const profile = await core.apiFetch(url, {}, context);
        const organizationId = globalThis.MeshSubjectContext.normalizeMa003Id(profile?.school_integration_id);
        if (!organizationId) throw schoolRulesError("SCHOOL_INTEGRATION_ID_MISSING");
        if (context.organizationId && context.organizationId !== String(organizationId)) {
            throw schoolRulesError("PROFILE_CONTEXT_CHANGED");
        }
        return { profileId, academicYearId, organizationId };
    }

    async function syncSchoolMarkRules(force = false) {
        const core = window.MeshCore;
        const path = window.location.pathname;
        let existing;
        let checkContext;

        try {
            if (!isSchoolRulesPage()) throw schoolRulesError("SCHOOL_RULES_PAGE_REQUIRED");
            const context = core.captureApiContext();
            checkContext = () => {
                core.assertApiContext(context);
                if (window.location.pathname !== path) throw schoolRulesError("PROFILE_CONTEXT_CHANGED");
            };

            const params = await resolveJournalContextParams(core, context);
            checkContext();
            const key = [STORAGE_KEY, params.profileId, params.organizationId, params.academicYearId].join(":");
            existing = await readSchoolRulesCache(key);
            checkContext();
            if (!force && existing?.updatedAt && Date.now() - Date.parse(existing.updatedAt) < CACHE_TTL_MS) {
                return existing;
            }

            const url = "https://school.mos.ru/api/ej/core/teacher/v1/school_settings/get_setting" +
                `?academic_year_id=${encodeURIComponent(params.academicYearId)}` +
                `&organization_id=${encodeURIComponent(params.organizationId)}`;
            const response = await core.apiFetch(url, {}, context);
            checkContext();
            const rules = normalizeSchoolMarkRules(response, params);
            if ([rules.mark2, rules.mark3, rules.mark4, rules.mark5, rules.creditThreshold,
                rules.currentMarkDays, rules.testMarkDays, rules.interimMarkDays, rules.homeworkBlockedAt]
                .every(value => value === null)) {
                throw schoolRulesError("API_RESPONSE_INVALID");
            }
            await writeSchoolRulesCache(key, rules);
            checkContext();
            return rules;
        } catch (error) {
            try {
                checkContext?.();
            } catch (contextError) {
                error = contextError;
            }
            const messages = {
                SCHOOL_RULES_PAGE_REQUIRED: "Откройте раздел учителя в МЭШ.",
                ACADEMIC_YEAR_MISSING: "Ожидание данных учебного года в МЭШ.",
                ACADEMIC_YEAR_SOURCE_MISMATCH: "Не удалось подтвердить учебный год.",
                PROFILE_CONTEXT_MISSING: "Войдите в профиль учителя в МЭШ.",
                PROFILE_CONTEXT_CHANGED: "Контекст МЭШ изменился. Повторите обновление.",
                SCHOOL_INTEGRATION_ID_MISSING: "В профиле учителя отсутствует идентификатор интеграции школы.",
                API_RESPONSE_INVALID: "МЭШ вернул некорректные данные настроек.",
                API_NETWORK_ERROR: "Не удалось связаться с МЭШ."
            };
            const lastError = error?.status === 403
                ? "Нет доступа к настройкам школы в текущем разделе (403)."
                : messages[error?.code] || "Не удалось обновить настройки школы.";
            return {
                ...(error?.code === "PROFILE_CONTEXT_CHANGED" ? {} : existing),
                lastError
            };
        }
    }

    function formatThreshold(val) {
        if (val === null || val === undefined || val === "") return "—";
        const n = Number(val);
        return Number.isFinite(n) ? n.toFixed(2) : "—";
    }

    function renderSchoolMarkRulesToDom(rules, elements = {}) {
        const hasLoadedData = Boolean(rules && rules.updatedAt);

        const setText = (el, text) => {
            if (el) el.textContent = text;
        };

        const formatDays = (val) =>
            (val !== null && val !== undefined && val !== "" && Number.isFinite(Number(val)))
                ? `${Number(val)} дн.`
                : "—";

        if (!hasLoadedData) {
            setText(elements.mark5El, "—");
            setText(elements.mark4El, "—");
            setText(elements.mark3El, "—");
            setText(elements.mark2El, "—");
            setText(elements.creditEl, "—");
            setText(elements.interimEl, "—");
            setText(elements.currentDaysEl, "—");
            setText(elements.testDaysEl, "—");
            setText(elements.interimDaysEl, "—");
            setText(elements.homeworkTimeEl, "—");

            const emptyMsg =
                rules?.lastError ||
                "Данные ещё не загружены";
            setText(elements.updatedLabelEl || elements.metaEl, emptyMsg);
            return;
        }

        setText(elements.mark5El, formatThreshold(rules.mark5));
        setText(elements.mark4El, formatThreshold(rules.mark4));
        setText(elements.mark3El, formatThreshold(rules.mark3));
        setText(elements.mark2El, formatThreshold(rules.mark2));
        setText(elements.creditEl, formatThreshold(rules.creditThreshold));
        setText(elements.interimEl, rules.includeInterim ? "Учитывается" : "Не учитывается");
        setText(elements.currentDaysEl, formatDays(rules.currentMarkDays));
        setText(elements.testDaysEl, formatDays(rules.testMarkDays));
        setText(elements.interimDaysEl, formatDays(rules.interimMarkDays));
        setText(elements.homeworkTimeEl, rules.homeworkBlockedAt || "—");

        const targetStatusEl = elements.updatedLabelEl || elements.metaEl;
        if (targetStatusEl) {
            const stamp = new Date(rules.updatedAt).toLocaleString("ru-RU", {
                day: "2-digit",
                month: "2-digit",
                hour: "2-digit",
                minute: "2-digit"
            });

            if (rules.lastError) {
                targetStatusEl.textContent = `Обновлено ${stamp} · ${rules.lastError}`;
            } else {
                targetStatusEl.textContent = `Обновлено ${stamp}`;
            }
        }
    }

    window.MeshJournalStatic = {
        STORAGE_KEY,
        DEFAULT_SCHOOL_MARK_RULES,
        isSchoolRulesPage,
        normalizeSchoolMarkRules,
        syncSchoolMarkRules,
        formatThreshold,
        renderSchoolMarkRulesToDom
    };
})();
