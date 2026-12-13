(() => {
    if (window.MeshLessons) return;

    function getCookieValue(name) {
        const prefix = `${name}=`;
        for (const part of document.cookie.split(";")) {
            const trimmed = part.trim();
            if (trimmed.startsWith(prefix)) {
                return trimmed.slice(prefix.length);
            }
        }
        return "";
    }

    function currentYear() {
        if (window.MeshCore?.getAcademicYearId) return window.MeshCore.getAcademicYearId();
        return globalThis.MeshSubjectContext.requireAcademicYearId({ cookieAid: getCookieValue("aid") });
    }

    function assertScheduleContext(snapshot) {
        if (window.location?.href?.startsWith("https://school.mos.ru/") &&
            !MeshSubjectContext.isTeacherWorkspaceUrl(window.location.href)) {
            throw scheduleReadError("PROFILE_CONTEXT_CHANGED", "Контекст журнала изменился.");
        }
        let year;
        try { year = currentYear(); } catch { year = null; }
        if (year !== snapshot.academicYearId ||
            getCookieValue("aupd_token") !== snapshot.token ||
            getCookieValue("profile_id") !== snapshot.profileId ||
            getCookieValue("aupd_current_role") !== snapshot.currentRole ||
            getCookieValue("subsystem_id") !== snapshot.subsystemId) {
            throw scheduleReadError("PROFILE_CONTEXT_CHANGED", "Контекст авторизации или учебного года изменился. Обновите расписание.");
        }
    }

    function getInitiatingProfile(snapshot) {
        assertScheduleContext(snapshot);
        const profile = globalThis.MeshSubjectContext.normalizeProfileContext(snapshot);
        if (!profile) throw scheduleReadError("PROFILE_CONTEXT_MISSING", "Не подтверждён профиль.");
        return profile;
    }

    async function resolveTeacherContext() {
        // Resolve fresh identity and year; never retain an old profile or year across calls.
        const academicYearId = currentYear();
        const token = getCookieValue("aupd_token");
        const snapshot = {
            academicYearId, token, profileId: getCookieValue("profile_id"),
            subsystemId: getCookieValue("subsystem_id"), currentRole: getCookieValue("aupd_current_role")
        };
        assertScheduleContext(snapshot);
        if (!token) throw scheduleReadError("PROFILE_CONTEXT_MISSING", "Не подтверждена авторизация. Обновите страницу МЭШ.");
        const headers = {
            "accept": "application/json",
            "x-mes-subsystem": "teacherweb"
        };
        if (token) {
            headers["auth-token"] = token;
        }

        let teacherId = null;
        try {
            const res = await fetch("https://school.mos.ru/api/ej/acl/v1/sessions", {
                method: "POST",
                credentials: "include",
                headers: {
                    ...headers,
                    "content-type": "application/json"
                },
                body: JSON.stringify(token ? { auth_token: token } : {})
            });
            if (res.ok) {
                const selection = globalThis.MeshSubjectContext.selectActiveTeacherProfile(await res.json(), snapshot.profileId);
                if (selection.ok) teacherId = selection.profileId;
            }
        } catch {
            // Do not log raw exceptions or session contents.
            console.warn("[МЭШ Ассистент] Не удалось получить сессию");
        }

        assertScheduleContext(snapshot);
        if (!teacherId) {
            throw scheduleReadError("PROFILE_CONTEXT_MISSING", "Не удалось однозначно определить профиль учителя. Обновите страницу МЭШ.");
        }
        headers["profile-id"] = String(teacherId);
        return { teacherId, academicYearId, headers, snapshot };
    }

    const LAST_MOSCOW_TIMESTAMP = Date.UTC(9999, 11, 31, 20, 59, 59, 999);

    function parseScheduleTimestamp(value) {
        if (typeof value === "number") {
            return value > 0 && value <= LAST_MOSCOW_TIMESTAMP ? value : null;
        }
        if (typeof value !== "string") return null;
        const match = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/.exec(value.trim());
        if (!match) return null;
        const midnight = new Date(match[1] + "T00:00:00Z");
        if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== match[1]) return null;
        return parseScheduleTimestamp(Date.parse(match[1] + "T" + match[2] + (match[3] || "+03:00")));
    }

    function scheduledClockTime(item, scheduleDate) {
        if (!Array.isArray(item.time) || item.time.length < 2) return null;
        const parts = item.time.slice(0, 2);
        if (parts.some(value => typeof value !== "string" && typeof value !== "number")) return null;
        const values = parts.map(String);
        if (values.some(value => !/^\d{1,2}$/.test(value))) return null;
        const date = typeof item.date === "string" ? item.date.slice(0, 10) : scheduleDate;
        const time = values.map(value => value.padStart(2, "0")).join(":");
        return parseScheduleTimestamp(date + "T" + time);
    }

    function extractScripts(item) {
        if (Array.isArray(item.scripts_new) && item.scripts_new.length > 0) {
            return item.scripts_new;
        }
        if (typeof item.scripts === "string" && item.scripts.trim().startsWith("[")) {
            try {
                const parsed = JSON.parse(item.scripts);
                return Array.isArray(parsed) ? parsed : [];
            } catch {
                return [];
            }
        }
        return [];
    }

    function normalizeLessonItem(item, scheduleDate = null) {
        if (!item || item.cancelled) return null;

        const contract = globalThis.MeshSubjectContext;
        const rawStart = item.begin_at ?? item.start_at ?? item.starts_at ?? item.scheduledStartAt ?? item.iso_date_time;
        const rawEnd = item.end_at ?? item.ends_at ?? item.scheduledEndAt;
        const scheduledStartAt = rawStart == null
            ? scheduledClockTime(item, scheduleDate)
            : parseScheduleTimestamp(rawStart);
        const rawDuration = item.duration;
        const duration = rawDuration == null ? 45 :
            ["string", "number"].includes(typeof rawDuration) && /^\d+(?:\.\d+)?$/.test(String(rawDuration))
                ? Number(rawDuration) : null;
        const scheduledEndAt = rawEnd == null
            ? scheduledStartAt !== null && duration > 0 ? parseScheduleTimestamp(scheduledStartAt + duration * 60000) : null
            : parseScheduleTimestamp(rawEnd);
        const start = scheduledStartAt === null ? null : contract.getMoscowScheduleTime(scheduledStartAt);
        const end = scheduledEndAt === null ? null : contract.getMoscowScheduleTime(scheduledEndAt);

        const lessonNumber = item.study_ordinal ?? item.lesson_number ?? null;

        const className = item.class_unit_name || item.group_name || "Класс";
        const subjectName = item.subject_name || "Урок";
        const displayTitle = `${className} · ${subjectName}`;

        const classMatch = String(className || "").match(/(\d{1,2})/);
        const normalizeId = globalThis.MeshSubjectContext.normalizeMa003Id;
        const classLevelId = normalizeId(item.class_level_id);
        const classNumber = normalizeId(classMatch?.[1]);

        const rawDidactic = Array.isArray(item.didactic_units)
            ? item.didactic_units
            : (item.theme_frame_ids || []);
        const didacticIds = [...new Set(
            rawDidactic
                .map(d => (typeof d === "object" ? (d?.integration_id ?? d?.id ?? d?.theme_frame_id) : d))
                .map(Number)
                .filter(n => Number.isFinite(n) && n > 0)
        )];

        // Native catalogue filters use schedule class_level and DE integration_id.
        // Keep programme associations per DE, not an inferred programme of the class.
        const catalogClassLevel = normalizeId(item.class_level);
        const catalogThemes = Array.isArray(item.didactic_units) ? item.didactic_units.map(unit => ({
            id: normalizeId(unit?.integration_id),
            programIds: Array.isArray(unit?.subject_program_integration_ids)
                ? unit.subject_program_integration_ids.map(normalizeId) : []
        })) : [];
        const scripts = extractScripts(item);
        const lessonScripts = scripts.filter(s => s?.learningTargets?.forLesson !== false);
        const hasScenario = lessonScripts.length > 0;
        const scriptItems = lessonScripts
            .map(s => ({
                uuid: s?.uuid || "",
                originalUuid: s?.original_uuid || ""
            }))
            .filter(s => s.originalUuid || s.uuid);

        return {
            id: item.id,
            groupId: item.group_id || null,
            subjectId: item.subject_id || null,
            classLevelId,
            classNumber,
            didacticIds,
            catalogClassLevel,
            catalogThemes,
            lessonNumber,
            startTime: start?.time || "",
            endTime: end?.time || "",
            ...(scheduledStartAt !== null ? { scheduledStartAt } : {}),
            ...(scheduledEndAt !== null ? { scheduledEndAt } : {}),
            startMin: start?.minute ?? null,
            endMin: end?.minute ?? null,
            displayTitle,
            className,
            subjectName,
            lessonName: item.lesson_name || "",
            isReplaced: Boolean(item.replaced),
            replacementStatus: typeof item.replaced === "boolean" ? item.replaced : null,
            hasScenario,
            pickedBySmartPick: false,
            pickedSource: null,
            scriptItems,
            scriptUuids: scriptItems.map(s => s.originalUuid || s.uuid)
        };
    }

    // Read-only diagnostics: retain both records, never merge material or subject data.
    function diagnoseScheduleSlots(lessons) {
        const normalizeId = globalThis.MeshSubjectContext.normalizeMa003Id;
        const issues = [];
        const valid = [];
        for (const [index, lesson] of lessons.entries()) {
            const start = lesson.scheduledStartAt;
            const end = lesson.scheduledEndAt;
            if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end <= start) {
                issues.push({ code: "SCHEDULE_INTERVAL_UNVERIFIED", recordIndexes: [index] });
                continue;
            }
            valid.push({ index, lesson, start, end });
        }
        // Connected overlap components; adjacent intervals do not overlap.
        valid.sort((a,b) => a.start-b.start || a.end-b.end || a.index-b.index);
        let component = [], maxEnd = -Infinity;
        function flush() {
            if (component.length > 1) {
                const [a,b] = component;
                const subject = normalizeId(a.lesson.subjectId);
                const group = normalizeId(a.lesson.groupId);
                const exactPair = component.length === 2 && a.start === b.start && a.end === b.end &&
                    subject !== null && group !== null &&
                    subject === normalizeId(b.lesson.subjectId) && group === normalizeId(b.lesson.groupId) &&
                    normalizeId(a.lesson.id) !== null && normalizeId(b.lesson.id) !== null &&
                    normalizeId(a.lesson.id) !== normalizeId(b.lesson.id) &&
                    ((a.lesson.replacementStatus === false && b.lesson.replacementStatus === true) ||
                     (a.lesson.replacementStatus === true && b.lesson.replacementStatus === false));
                issues.push({
                    code: exactPair ? "REGULAR_REPLACEMENT_REVIEW" : "SCHEDULE_SLOT_CONFLICT",
                    recordIndexes: component.map(item => item.index),
                    ...(exactPair ? { preferredRecordIndex: a.lesson.replacementStatus === false ? a.index : b.index } : {})
                });
            }
            component = [];
            maxEnd = -Infinity;
        }
        for (const item of valid) {
            if (item.start >= maxEnd) flush();
            component.push(item);
            maxEnd = Math.max(maxEnd, item.end);
        }
        flush();
        return issues;
    }

    function scheduleReadError(code, message) {
        const error = new Error(message);
        error.code = code;
        return error;
    }

    async function fetchTodaySchedule({ teacherId, academicYearId, headers = {}, snapshot }, today) {
        const year = globalThis.MeshSubjectContext.requireAcademicYearId({ explicit: academicYearId });
        assertScheduleContext(snapshot);

        const url = new URL("https://school.mos.ru/api/ej/plan/teacher/v1/schedule_items");
        url.searchParams.set("academic_year_id", year);
        url.searchParams.set("teacher_id", String(teacherId));
        url.searchParams.set("from", today);
        url.searchParams.set("to", today);
        url.searchParams.set("with_group_class_subject_info", "true");
        url.searchParams.set("with_lesson_info", "true");
        url.searchParams.set("with_course_calendar_info", "true");
        url.searchParams.set("with_rooms_info", "true");
        url.searchParams.set("original", "true");
        url.searchParams.set("page", "1");
        url.searchParams.set("per_page", "100");

        let res;
        try {
            window.MeshCore?.noteYearRequest?.(url);
            res = await fetch(url.toString(), {
                credentials: "include",
                headers: {
                    "accept": "application/json",
                    "x-mes-subsystem": "teacherweb",
                    ...headers
                }
            });
        } catch {
            throw scheduleReadError("SCHEDULE_READ_FAILED", "Не удалось загрузить расписание. Проверьте соединение.");
        }
        if (!res.ok) {
            throw scheduleReadError("SCHEDULE_READ_FAILED", `Ошибка расписания: HTTP ${res.status}`);
        }

        let data;
        try {
            data = await res.json();
        } catch {
            throw scheduleReadError("INVALID_SCHEDULE_RESPONSE", "Не удалось прочитать ответ расписания.");
        }
        assertScheduleContext(snapshot);
        const items = Array.isArray(data) ? data : (data?.items ?? data?.data);
        if (!Array.isArray(items) || items.some(item => !item || typeof item !== "object" || Array.isArray(item))) {
            throw scheduleReadError("INVALID_SCHEDULE_RESPONSE", "Получен некорректный ответ расписания.");
        }

        const lessons = items
            .map((item) => normalizeLessonItem(item, today))
            .filter(Boolean)
            .sort((a, b) => {
                if (a.startMin !== null && b.startMin !== null) {
                    return a.startMin - b.startMin;
                }
                if (a.lessonNumber != null && b.lessonNumber != null) {
                    return a.lessonNumber - b.lessonNumber;
                }
                return 0;
            });

        if (lessons.some(lesson => lesson.scheduledStartAt &&
            globalThis.MeshSubjectContext.getMoscowScheduleTime(lesson.scheduledStartAt).date !== today)) {
            throw scheduleReadError("INVALID_SCHEDULE_RESPONSE", "Ответ содержит уроки за другой день.");
        }
        return lessons;
    }

    async function resolveLessonTemplateUuid(lesson, ctx) {
        const candidates = lesson.scriptItems.filter(item => typeof item.uuid === "string" && item.uuid);
        if (!candidates.length) return { code: "ATTACHED_MATERIAL_UNVERIFIED" };
        const uuids = [...new Set(candidates.map(item => item.uuid))];

        assertScheduleContext(ctx.snapshot);
        const core = window.MeshCore;
        const apiContext = core.captureApiContext();
        core.requireApiProfile(getInitiatingProfile(ctx.snapshot), apiContext);
        if (String(ctx.teacherId) !== String(apiContext.profileContext.profileId)) {
            throw scheduleReadError("PROFILE_CONTEXT_CHANGED", "Профиль учителя не совпадает с контекстом запроса материалов.");
        }

        let raw;
        try {
            raw = await core.apiFetch("https://school.mos.ru/api/materials/v3/materials/bulk/uuids", {
                method: "POST",
                body: JSON.stringify(uuids)
            }, apiContext);
        } catch (error) {
            assertScheduleContext(ctx.snapshot);
            core.assertApiContext(apiContext);
            if (error?.code === "PROFILE_CONTEXT_CHANGED" || error?.code === "PROFILE_CONTEXT_MISSING") throw error;
            return { code: "MATERIALS_READ_FAILED" };
        }
        assertScheduleContext(ctx.snapshot);
        core.assertApiContext(apiContext);

        const { code, byUuid } = globalThis.MeshSubjectContext.indexMaterialBatch(raw, uuids);
        if (code) return { code };
        for (const item of candidates) {
            const material = byUuid.get(item.uuid);
            const originalUuid = typeof material.original_uuid === "string" ? material.original_uuid : "";
            const materialId = globalThis.MeshSubjectContext.normalizeMa003Id(material.id);
            if (material.type === "LessonTemplate" && /^[\w-]+$/.test(originalUuid) &&
                (!item.originalUuid || String(item.originalUuid) === originalUuid) && materialId !== null) {
                return { materialId: String(materialId) };
            }
        }
        return { code: "ATTACHED_MATERIAL_UNVERIFIED" };
    }

    function buildLessonManagementUrl(lesson, materialId, teacherId) {
        const id = globalThis.MeshSubjectContext.normalizeMa003Id(materialId);
        if (id === null) return "";
        const url = new URL(`https://uchebnik.mos.ru/composer3/lesson/${id}/management`);
        if (lesson.groupId) url.searchParams.set("group_id", String(lesson.groupId));
        if (lesson.subjectId) url.searchParams.set("subject_id", String(lesson.subjectId));
        if (teacherId) url.searchParams.set("teacher_id", String(teacherId));
        return url.toString();
    }

    function pickLessonsToLaunch(lessons = [], { allRemaining = false, autoAttach = false, nowMs = Date.now() } = {}) {
        const contract = globalThis.MeshSubjectContext;
        const launchable = lessons.filter(item => {
            const state = contract.getLessonTimeState(item, nowMs);
            return (state === "upcoming" || state === "current") && (item.hasScenario || autoAttach);
        });
        if (!launchable.length) return [];

        return allRemaining ? launchable : [launchable[0]];
    }

    function safeScheduleDiagnostic(err, fallbackCode = "SCHEDULE_READ_FAILED") {
        const messages = {
            ACADEMIC_YEAR_MISSING: "Не удалось определить ID учебного года. Обновите страницу МЭШ.",
            PROFILE_CONTEXT_MISSING: "Не удалось подтвердить профиль учителя. Обновите страницу МЭШ.",
            PROFILE_CONTEXT_CHANGED: "Контекст авторизации или учебного года изменился. Обновите расписание.",
            SCHEDULE_READ_FAILED: "Не удалось загрузить расписание. Проверьте соединение.",
            INVALID_SCHEDULE_RESPONSE: "Получен некорректный ответ расписания.",
            SCHEDULE_DAY_CHANGED: "Наступил новый день по московскому времени. Обновите расписание.",
            NO_ELIGIBLE_LESSONS: "Нет актуальных уроков со сценарием для запуска.",
            PREPARATION_FAILED: "Не удалось подготовить уроки."
        };
        const code = typeof err?.code === "string" && Object.hasOwn(messages, err.code)
            ? err.code : fallbackCode;
        return { code, error: messages[code] };
    }

    function assertScheduleDay(day) {
        if (day !== globalThis.MeshSubjectContext.getMoscowScheduleTime().date) {
            throw scheduleReadError("SCHEDULE_DAY_CHANGED", "Наступил новый день по московскому времени.");
        }
    }

    async function syncTodaySchedule(expectedProfile) {
        try {
            if (expectedProfile !== undefined) {
                const expected = globalThis.MeshSubjectContext.normalizeProfileContext(expectedProfile);
                const actual = globalThis.MeshSubjectContext.normalizeProfileContext({
                    profileId: getCookieValue("profile_id"), academicYearId: currentYear()
                });
                if (!expected || !actual) throw scheduleReadError("PROFILE_CONTEXT_MISSING", "Не подтверждён профиль.");
                if (expected.profileId !== actual.profileId || expected.academicYearId !== actual.academicYearId) {
                    throw scheduleReadError("PROFILE_CONTEXT_CHANGED", "Контекст расписания изменился.");
                }
            }
            const ctx = await resolveTeacherContext();
            const scheduleDate = globalThis.MeshSubjectContext.getMoscowScheduleTime().date;
            const lessons = await fetchTodaySchedule(ctx, scheduleDate);
            assertScheduleDay(scheduleDate);
            const scheduleIssues = diagnoseScheduleSlots(lessons);
            return { ok: true, lessons, scheduleIssues, scheduleDate };
        } catch (err) {
            const { code, error } = safeScheduleDiagnostic(err);
            console.error("[МЭШ Ассистент] Ошибка расписания:", code);
            return { ok: false, error, code };
        }
    }

    function sendBg(message) {
        return new Promise((resolve) => {
            try {
                chrome.runtime.sendMessage(message, (res) => {
                    if (chrome.runtime.lastError) {
                        resolve({ ok: false, error: chrome.runtime.lastError.message });
                        return;
                    }
                    resolve(res || { ok: false });
                });
            } catch (err) {
                resolve({ ok: false, error: String(err?.message || err) });
            }
        });
    }

    function smartPickDiagnostic(response) {
        const messages = {
            ACADEMIC_YEAR_MISSING: "Не подтверждён учебный год.",
            ACADEMIC_YEAR_SOURCE_MISMATCH: "Не совпадают источники учебного года.",
            PROFILE_CONTEXT_MISSING: "Не подтверждён профиль.",
            PROFILE_CONTEXT_CHANGED: "Контекст авторизации изменился.",
            SUBJECT_CONTEXT_MISSING: "Не подтверждён предметный контекст.",
            SUBJECT_PLAN_UNVERIFIED: "Принадлежность плана КТП не подтверждена.",
            SUBJECT_PLAN_AMBIGUOUS: "Обнаружено несколько неоднозначных планов КТП.",
            SUBJECT_PROGRAMS_MISSING: "Подтверждено отсутствие предметных программ.",
            SUBJECT_PROGRAMS_UNAVAILABLE: "Недостаточно данных о предметных программах урока.",
            DIDACTIC_UNITS_MISSING: "Не хватает дидактических единиц урока для подбора сценария.",
            LIBRARY_SEARCH_LIMIT: "Слишком много результатов каталога. Требуется ручной выбор сценария.",
            CLASS_LEVEL_ID_UNVERIFIED: "Не подтверждён словарный ID уровня класса.",
            CLASS_LEVEL_ID_CONFLICT: "Идентификаторы уровня класса не совпадают.",
            KTP_READ_FAILED: "Ошибка чтения КТП.",
            INVALID_KTP_RESPONSE: "Некорректный ответ КТП.",
            MATERIALS_READ_FAILED: "Ошибка чтения материалов.",
            ATTACHED_MATERIAL_UNVERIFIED: "Прикреплённый сценарий не подтверждён.",
            INVALID_MATERIALS_RESPONSE: "Некорректный ответ материалов.",
            MATERIALS_RESPONSE_INCOMPLETE: "Неполный ответ материалов.",
            LIBRARY_READ_FAILED: "Ошибка чтения каталога.",
            INVALID_LIBRARY_RESPONSE: "Некорректный ответ каталога.",
            NO_SCENARIO_FOUND: "Не найден сценарий с подтверждённым соответствием дидактическим единицам и предмету.",
            SMART_PICK_READ_FAILED: "Не удалось подтвердить результат чтения материалов."
        };
        const rawCode = response?.ok === true ? response.result?.reason : response?.code;
        const code = typeof rawCode === "string" && Object.hasOwn(messages, rawCode)
            ? rawCode : "SMART_PICK_READ_FAILED";
        return { code, error: messages[code] };
    }

    function readLessonSubject(lesson, ctx) {
        return globalThis.MeshSubjectContext.normalizeSubjectContext({
            groupId: lesson.groupId,
            subjectId: lesson.subjectId,
            teacherId: ctx.teacherId,
            academicYearId: ctx.academicYearId,
            classLevelId: lesson.classLevelId,
            classNumber: lesson.classNumber,
            source: "api_schedule"
            // The schedule contract does not establish a source for program IDs.
        });
    }

    async function resolveSmartPickUrl(lesson, ctx, subject) {
        const picked = await sendBg({
            action: "smart_pick:lesson",
            profileContext: getInitiatingProfile(ctx.snapshot),
            payload: {
                ...subject,
                lessonId: lesson.id,
                lessonName: lesson.lessonName || lesson.subjectName || "",
                didacticIds: lesson.didacticIds || [],
                catalogClassLevel: lesson.catalogClassLevel,
                catalogThemes: lesson.catalogThemes || []
            }
        });

        assertScheduleContext(ctx.snapshot);
        if (["PROFILE_CONTEXT_CHANGED", "PROFILE_CONTEXT_MISSING", "ACADEMIC_YEAR_SOURCE_MISMATCH"].includes(
            picked?.code
        )) {
            throw scheduleReadError(picked.code, "Контекст подбора не подтверждён.");
        }
        const scenario = picked?.result?.scenario;
        if (!picked?.ok || !picked?.result?.ok || !scenario) {
            return { diagnostic: smartPickDiagnostic(picked) };
        }

        const url = buildLessonManagementUrl(subject, scenario.id, subject.teacherId);
        if (!url) return { diagnostic: smartPickDiagnostic(null) };

        return {
            launchUrl: url,
            materialId: String(scenario.id),
            source: picked.result.source || "library",
            scenarioName: scenario.name || ""
        };
    }

    async function prepareAndStartLessons(options = {}) {
        try {
            const ctx = await resolveTeacherContext();
            getInitiatingProfile(ctx.snapshot);
            const scheduleDate = options.scheduleDate ?? globalThis.MeshSubjectContext.getMoscowScheduleTime().date;
            assertScheduleDay(scheduleDate);
            const allLessons = await fetchTodaySchedule(ctx, scheduleDate);
            assertScheduleDay(scheduleDate);
            const scheduleIssues = diagnoseScheduleSlots(allLessons);
            // Do not automatically act on ambiguous or overlapping records.
            if (scheduleIssues.length) {
                const code = "SCHEDULE_REVIEW_REQUIRED";
                const error = "В расписании есть пересечения или неподтверждённое время. Проверьте записи вручную.";
                window.MeshCore?.sendPanelUpdate?.({
                    assistantId: "lessons", type: "error", title: "Требуется проверка расписания",
                    summary: error, isError: true, code, scheduleIssues
                });
                return { ok: false, code, error, scheduleIssues };
            }
            const selected = pickLessonsToLaunch(allLessons, {
                allRemaining: Boolean(options.allRemaining),
                autoAttach: Boolean(options.autoAttach)
            });

            if (!selected.length) {
                throw scheduleReadError("NO_ELIGIBLE_LESSONS", "Нет актуальных уроков со сценарием для запуска.");
            }

            const queue = [];
            const materialIssues = [];
            for (const lesson of selected) {
                const subject = readLessonSubject(lesson, ctx);
                if (!subject.ok || !subject.context.groupId) {
                    materialIssues.push(smartPickDiagnostic({ code: subject.code || "SUBJECT_CONTEXT_MISSING" }));
                    continue;
                }
                let launchUrl = "";
                let materialId = "";
                let pickedBySmartPick = false;
                let pickedSource = null;
                let scenarioTitle = "";

                if (lesson.hasScenario) {
                    const attached = await resolveLessonTemplateUuid(lesson, ctx);
                    assertScheduleContext(ctx.snapshot);
                    if (attached.code) materialIssues.push(smartPickDiagnostic(attached));
                    materialId = attached.materialId || "";
                    launchUrl = buildLessonManagementUrl(subject.context, materialId, subject.context.teacherId);
                }

                if (!launchUrl && options.autoAttach) {
                    const smart = await resolveSmartPickUrl(lesson, ctx, subject.context);
                    assertScheduleContext(ctx.snapshot);
                    if (smart?.diagnostic) {
                        materialIssues.push(smart.diagnostic);
                    }
                    if (smart?.launchUrl) {
                        launchUrl = smart.launchUrl;
                        materialId = smart.materialId;
                        pickedBySmartPick = true;
                        pickedSource = smart.source;
                        scenarioTitle = smart.scenarioName || "";
                    }
                }

                if (launchUrl) {
                    queue.push({
                        ...lesson,
                        materialId,
                        launchUrl,
                        hasScenario: true,
                        pickedBySmartPick,
                        pickedSource,
                        scenarioTitle
                    });
                }
            }

            if (materialIssues.length) {
                // Report actual refusals without exposing raw API responses or changing selection.
                window.MeshCore?.sendPanelUpdate?.({
                    assistantId: "lessons", type: "material_diagnostics", materialIssues
                });
            }
            if (!queue.length) {
                const code = materialIssues[0]?.code || "NO_SCENARIO_FOUND";
                const error = materialIssues[0]?.error || "Не удалось сформировать ссылки запуска сценариев.";
                window.MeshCore?.sendPanelUpdate?.({
                    assistantId: "lessons", type: "error", title: "Ошибка подготовки уроков",
                    summary: error, isError: true, code, materialIssues
                });
                return { ok: false, code, error, materialIssues };
            }

            assertScheduleDay(scheduleDate);
            return await sendBg({
                action: "lessons_run:start",
                scheduleDate,
                profileContext: getInitiatingProfile(ctx.snapshot),
                queue,
                allRemaining: Boolean(options.allRemaining),
                autoAttach: Boolean(options.autoAttach)
            });
        } catch (err) {
            const { code, error } = safeScheduleDiagnostic(err, "PREPARATION_FAILED");
            console.error("[МЭШ Ассистент] Ошибка подготовки запуска:", code);
            window.MeshCore?.sendPanelUpdate?.({
                assistantId: "lessons",
                type: "error",
                title: "Ошибка запуска урока",
                summary: error,
                isError: true,
                code
            });
            return { ok: false, error, code };
        }
    }

    window.MeshLessons = {
        normalizeLessonItem,
        diagnoseScheduleSlots,
        syncTodaySchedule,
        prepareAndStartLessons,
        getRunState: () => sendBg({ action: "lessons_run:state" }),
        pauseRun: () => sendBg({ action: "lessons_run:pause" }),
        resumeRun: () => sendBg({ action: "lessons_run:resume" }),
        stopRun: () => sendBg({ action: "lessons_run:stop" }),
        openCurrentOnScreen: () => sendBg({ action: "lessons_run:open_screen" })
    };
})();
