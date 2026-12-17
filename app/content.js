(() => {
    if (window.meshRobotControllerLoaded) return;
    window.meshRobotControllerLoaded = true;

    const {
        getSettings,
        captureApiContext,
        assertApiContext,
        requireApiProfile,
        safeApiMessage,
        saveReportToHistory,
        sendPanelUpdate,
        detectJournalContext,
        reportJournalContext,
        closeOpenModalsOnStop
    } = window.MeshCore;

    async function loadSchoolRules() {
        if (!window.MeshJournalStatic) return null;
        const rules = await window.MeshJournalStatic.syncSchoolMarkRules(false);
        return rules?.updatedAt ? rules : null;
    }

    async function runRobot(assistantId, options = {}) {
        if (window.isMeshRobotRunning) return;

        const assistant = window.MeshAssistants?.[assistantId];
        if (!assistant) {
            console.error(`[МЭШ Ассистент] Неизвестный ассистент: ${assistantId}`);
            return;
        }

        const { forceRecalc = false, selectedClasses = [] } = options;
        window.isMeshRobotRunning = true;
        window.meshRobotStopRequested = false;
        window.meshRobotPaused = false;

        const globalStats = { processed: 0, alreadySet: 0, skipped: 0, classes: 0 };
        const allReportItems = [];
        const studentRefs = new Map();

        try {
            const context = captureApiContext();
            requireApiProfile(options.profileContext, context);
            const settings = await getSettings();
            if (!globalThis.MeshSettings.validThresholds(settings)) {
                sendPanelUpdate({
                    type: "error", assistantId, isError: true, showReload: false,
                    title: "Проверьте настройки навыков",
                    summary: "Пороги должны убывать от «Почти всегда» к «Редко». Исправьте их или сбросьте настройки."
                });
                return;
            }
            const schoolRules = await loadSchoolRules();
            assertApiContext(context);

            const classesQueue = Array.isArray(selectedClasses) && selectedClasses.length > 0
                ? selectedClasses
                : null;

            if (classesQueue) {
                const groupIds = classesQueue.flatMap(cls => Array.isArray(cls.groupIds) ? cls.groupIds : []);
                const recalculation = forceRecalc && groupIds.length > 1
                    ? await assistant.prepareForcedRecalc(groupIds, context)
                    : null;
                for (const cls of classesQueue) {
                    if (window.meshRobotStopRequested) break;

                    const className = cls.className || "Класс";
                    const groupIds = Array.isArray(cls.groupIds) ? cls.groupIds : [];
                    let classAborted = false;

                    for (const groupId of groupIds) {
                        if (window.meshRobotStopRequested) {
                            classAborted = true;
                            break;
                        }

                        const stats = await assistant.processAPI(
                            forceRecalc,
                            className,
                            settings,
                            schoolRules,
                            groupId,
                            context,
                            { studentRefs, groupSubjects: cls.groupSubjects, recalculation }
                        );

                        globalStats.processed += stats.processed;
                        globalStats.alreadySet += stats.alreadySet;
                        globalStats.skipped += stats.skipped;

                        if (Array.isArray(stats.items)) {
                            allReportItems.push(...stats.items);
                        }

                        if (stats.aborted || window.meshRobotStopRequested) {
                            classAborted = true;
                            break;
                        }
                    }

                    if (!classAborted) {
                        globalStats.classes++;
                        sendPanelUpdate({
                            type: "skills_class_done",
                            profileContext: context.profileContext,
                            assistantId,
                            className
                        });
                    } else {
                        break;
                    }
                }
            } else {
                const dropdownWrapper = document.querySelector('[data-test-component="leftControlHeadSelectGroup-selectSingleWrapper"]');
                const currentClass = dropdownWrapper ? dropdownWrapper.textContent.trim() : "Текущий класс";

                const stats = await assistant.processAPI(
                    forceRecalc, currentClass, settings, schoolRules, null, context, { studentRefs }
                );

                globalStats.processed += stats.processed;
                globalStats.alreadySet += stats.alreadySet;
                globalStats.skipped += stats.skipped;
                globalStats.classes++;

                if (Array.isArray(stats.items)) {
                    allReportItems.push(...stats.items);
                }

                if (!stats.aborted && !window.meshRobotStopRequested) {
                    sendPanelUpdate({
                        type: "skills_class_done",
                        profileContext: context.profileContext,
                        assistantId,
                        className: currentClass
                    });
                }
            }

            let reportStorageError = false;
            if (allReportItems.length > 0) {
                const disputedCount = allReportItems.filter(i => i.disputed).length;
                const result = await saveReportToHistory({
                    assistantId: assistantId || "skills",
                    createdAt: new Date().toISOString(),
                    assistant: assistant.title || assistantId,
                    mode: "background",
                    stopped: Boolean(window.meshRobotStopRequested),
                    summary: {
                        classes: globalStats.classes,
                        success: globalStats.processed,
                        skipped: globalStats.alreadySet,
                        noData: globalStats.skipped,
                        errors: 0,
                        disputed: disputedCount
                    },
                    items: allReportItems
                }, context);
                reportStorageError = !result?.ok;
            }

            const summaryText =
                `Классов пройдено: ${globalStats.classes}\n` +
                `Записей выставлено: ${globalStats.processed}\n` +
                `Пропущено (уже стоят): ${globalStats.alreadySet}\n` +
                `Нет данных: ${globalStats.skipped}` +
                (reportStorageError ? "\nНе удалось сохранить отчёт в локальном хранилище." : "");

            if (window.meshRobotStopRequested) {
                sendPanelUpdate({
                    type: "finish",
                    assistantId,
                    title: "Остановлено пользователем",
                    summary: summaryText,
                    isError: false,
                    isStopped: true,
                    ...(reportStorageError && { reportErrorCode: "REPORT_STORAGE_ERROR" }),
                    showReload: globalStats.processed > 0
                });
            } else {
                sendPanelUpdate({
                    type: "finish",
                    assistantId,
                    title: reportStorageError ? "Обработка завершена, отчёт не сохранён" : "Готово!",
                    summary: summaryText,
                    isError: reportStorageError,
                    ...(reportStorageError && { reportErrorCode: "REPORT_STORAGE_ERROR" }),
                    showReload: true
                });
            }
        } catch (err) {
            const summary = safeApiMessage(err);
            console.error("[МЭШ Ассистент]", summary);
            sendPanelUpdate({
                type: "error",
                assistantId,
                title: "Произошла ошибка",
                summary,
                isError: true,
                showReload: false
            });
        } finally {
            window.isMeshRobotRunning = false;
            window.meshRobotStopRequested = false;
            window.meshRobotPaused = false;
        }
    }

    chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
        const action = request?.action || request?.payload?.action;
        const data = request?.payload || request || {};

        if (action === "school_rules_context_changed") {
            reportJournalContext(true);
            sendResponse?.({ ok: true });
            return;
        }

        if (action === "sync_school_mark_rules") {
            Promise.resolve(window.MeshJournalStatic?.syncSchoolMarkRules(Boolean(data.force)))
                .then(rules => sendResponse?.({ ok: true, rules }))
                .catch(err => sendResponse?.({ ok: false, error: safeApiMessage(err) }));
            return true;
        }

        if (action === "stop_no_homework") {
            const run = window.meshNoHomeworkActiveRun;
            if (!run || run.id !== data.readId || !_sender || _sender.id !== chrome.runtime.id) {
                sendResponse?.({ ok: false, code: "NO_ACTIVE_RUN" });
                return false;
            }
            run.stop = true;
            sendResponse?.({ ok: true });
            return false;
        }

        if (action === "preview_no_homework" || action === "apply_no_homework") {
            const applying = action === "apply_no_homework";
            if (applying && chrome.extension?.inIncognitoContext === true) {
                sendResponse?.({ ok: false, code: "PRIVATE_WRITE_UNAVAILABLE" });
                return false;
            }
            if (applying && (data.confirmed !== true || data.scope !== "all")) {
                sendResponse?.({ ok: false, code: "CONFIRMATION_REQUIRED" });
                return false;
            }
            if (window.meshNoHomeworkReadPending) {
                sendResponse?.({ ok: false, code: "BUSY" });
                return false;
            }
            window.meshNoHomeworkReadPending = true;
            const run = { id: data.readId, stop: false };
            window.meshNoHomeworkActiveRun = run;
            (async () => {
                const context = captureApiContext();
                requireApiProfile(data.profileContext, context);
                const today = globalThis.MeshSubjectContext.getMoscowScheduleTime(Date.now()).date;
                const guard = () => {
                    assertApiContext(context);
                    if (globalThis.MeshSubjectContext.getMoscowScheduleTime(Date.now()).date !== today) {
                        throw Object.assign(new Error("CONTEXT_CHANGED"), { code: "CONTEXT_CHANGED" });
                    }
                };
                const options = {
                    profileContext: context.profileContext, today, guard, futureOnly: true,
                    read: url => window.MeshCore.apiFetch(url, { method: "GET" }, context),
                    onProgress: progress => {
                        guard();
                        if (typeof data.readId !== "string" || !/^[0-9a-f-]{36}$/i.test(data.readId)) return;
                        try {
                            chrome.runtime.sendMessage({ target: "no_homework_progress", readId: data.readId, progress }).catch(() => {});
                        } catch { /* No status receiver. */ }
                    }
                };
                const save = async homework => {
                    try {
                        const response = await saveReportToHistory({ assistantId: "no-homework", homework }, context);
                        return response?.ok && typeof response.id === "string" ? response.id : null;
                    } catch { return null; }
                };
                if (!applying) {
                    const preview = await window.MeshNoHomeworkRead.readPreview({ ...options, guard: () => {
                        guard();
                        if (run.stop) throw Object.assign(new Error("STOPPED"), { code: "STOPPED" });
                    }});
                    guard();
                    if (run.stop) throw Object.assign(new Error("STOPPED"), { code: "STOPPED" });
                    const reportId = await save(window.MeshNoHomeworkRead.reportPreview(preview));
                    guard();
                    sendResponse?.({ ok: true, profileContext: context.profileContext, preview, reportId });
                    return;
                }
                if (!navigator.locks?.request) throw Object.assign(new Error("LOCK_UNAVAILABLE"), { code: "LOCK_UNAVAILABLE" });
                const prefix = "meshNoHomeworkPending:" + context.profileContext.profileId + ":" + context.profileContext.academicYearId + ":";
                const result = await navigator.locks.request("MeshAssistant.noHomework.write", { ifAvailable: true }, async lock => {
                    if (!lock) throw Object.assign(new Error("BUSY"), { code: "BUSY" });
                    return window.MeshNoHomeworkRead.applyPreview({
                        ...options, shouldStop: () => run.stop,
                        reserve: async slot => {
                            guard();
                            const key = prefix + slot;
                            const existing = await chrome.storage.local.get(key);
                            if (existing[key] !== undefined) return false;
                            await chrome.storage.local.set({ [key]: true });
                            guard();
                            return (await chrome.storage.local.get(key))[key] === true;
                        },
                        release: slot => chrome.storage.local.remove(prefix + slot),
                        post: body => window.MeshCore.apiFetch("https://school.mos.ru/api/ej/core/teacher/v1/homework_absences",
                            { method: "POST", body: JSON.stringify(body) }, context)
                    });
                });
                guard();
                const reportId = await save(result.report);
                guard();
                sendResponse?.({ ok: true, profileContext: context.profileContext, result, reportId });
            })().catch(err => sendResponse?.({
                ok: false, code: err?.code || "READ_FAILED",
                ...(err?.code === "API_HTTP_ERROR" && Number.isInteger(err.status) && { status: err.status })
            })).finally(() => {
                window.meshNoHomeworkReadPending = false;
                if (window.meshNoHomeworkActiveRun === run) window.meshNoHomeworkActiveRun = null;
            });
            return true;
        }

        if (action === "fetch_skills_classes") {
            if (!window.MeshAssistants?.skills?.fetchTeacherClasses) {
                sendResponse?.({ ok: false, error: "Модуль умений не загружен. Обновите страницу МЭШ." });
                return false;
            }
            (async () => {
                const context = captureApiContext();
                requireApiProfile(data.profileContext, context);
                const classes = await window.MeshAssistants.skills.fetchTeacherClasses(context);
                assertApiContext(context);
                sendResponse?.({ ok: true, classes, profileContext: context.profileContext });
            })().catch(err => sendResponse?.({ ok: false, error: safeApiMessage(err) }));
            return true;
        }

        if (action === "start") {
            if (chrome.extension?.inIncognitoContext === true) {
                sendResponse?.({ ok: false, code: "PRIVATE_WRITE_UNAVAILABLE" });
                return false;
            }
            runRobot(data.assistantId || "skills", {
                forceRecalc: data.forceRecalc,
                processAll: data.processAll,
                selectedClasses: data.selectedClasses,
                profileContext: data.profileContext
            });
            sendResponse?.({ ok: true });
        } else if (action === "pause") {
            if (window.isMeshRobotRunning) {
                window.meshRobotPaused = true;
                sendPanelUpdate({ type: "paused", isPaused: true });
            }
        } else if (action === "resume") {
            window.meshRobotPaused = false;
            sendPanelUpdate({ type: "paused", isPaused: false });
        } else if (action === "stop") {
            window.meshRobotStopRequested = true;
            window.meshRobotPaused = false;
            closeOpenModalsOnStop();
        } else if (action === "check_context") {
            const ctx = detectJournalContext();
            sendResponse?.({
                ...ctx,
                url: window.location.href
            });
            return true;
        } else if (action === "sync_teacher_metrics") {
            window.MeshTeacherMetrics?.syncTeacherMetrics?.(Boolean(data.force));
        } else if (action === "fetch_today_schedule") {
            if (!window.MeshLessons?.syncTodaySchedule) {
                sendResponse?.({ ok: false, error: "Модуль расписания не загружен. Обновите страницу МЭШ." });
                return false;
            }
            window.MeshLessons.syncTodaySchedule(data.profileContext ?? null).then(res => sendResponse?.(res));
            return true;
        } else if (action === "start_lessons") {
            if (!window.MeshLessons?.prepareAndStartLessons) {
                sendResponse?.({ ok: false, error: "Модуль запуска уроков не загружен. Обновите страницу МЭШ." });
                return false;
            }
            window.MeshLessons.prepareAndStartLessons({ ...data, scheduleDate: data.scheduleDate ?? "" }).then(res => sendResponse?.(res));
            return true;
        } else if (action === "pause_lessons") {
            window.MeshLessons?.pauseRun?.();
        } else if (action === "resume_lessons") {
            window.MeshLessons?.resumeRun?.();
        } else if (action === "stop_lessons") {
            window.MeshLessons?.stopRun?.();
        }
    });

    reportJournalContext(true);
    window.MeshTeacherMetrics?.syncTeacherMetrics?.(false);
})();
