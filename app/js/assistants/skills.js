(() => {
    window.MeshAssistants = window.MeshAssistants || {};
    if (window.MeshAssistants.skills) return;

    const {
        delay,
        DEFAULT_SETTINGS,
        sendPanelUpdate,
        getCookie,
        captureApiContext,
        assertApiContext,
        apiFetch,
        getGroupIdFromUrl,
        waitIfPaused
    } = window.MeshCore;

    const IMPORTANT_KEYWORDS = [
        "к/р", "с/р", "контрольн", "самостоятельн",
        "тест", "проверочн", "практическ", "диктант", "сочинен"
    ];

    const STANDARD_QUESTIONS = [
        { question_group_name: "Самоорганизация", questions: [{ question_id: 1 }, { question_id: 2 }] },
        { question_group_name: "Самообразование", questions: [{ question_id: 3 }, { question_id: 4 }] },
        { question_group_name: "Саморегуляция", questions: [{ question_id: 5 }, { question_id: 6 }, { question_id: 7 }] },
        { question_group_name: "Коммуникация", questions: [{ question_id: 11 }, { question_id: 13 }, { question_id: 14 }] }
    ];

    function getFallbackAcademicYear() {
        const now = new Date();
        const year = now.getFullYear();
        const beginYear = now.getMonth() >= 7 ? year : year - 1;
        return {
            begin: `01.09.${beginYear}`,
            end: `31.08.${beginYear + 1}`
        };
    }
    const BEHAVIOR_RULE_NOTE = "Поведенческие навыки выставляются по пропускам: пропусков мало — «Часто», много — «Затрудняюсь ответить» (при необходимости правьте вручную)";

    function normalizeWeight(rawWeight) {
        const w = Number(rawWeight);
        if (!Number.isFinite(w) || w <= 0) return 1;
        return w;
    }

    function isWeightedMark(rawWeight) {
        return normalizeWeight(rawWeight) > 1;
    }

    function scoreFromValue(val, high, mid, low) {
        if (!Number.isFinite(val) || val <= 0) return 3;
        if (val > high) return 4;
        if (val > mid) return 3;
        if (val > low) return 2;
        return 1;
    }

    function computeUnifiedStudentMetrics(input, settings = DEFAULT_SETTINGS) {
        const high = settings.highThreshold ?? 4.5;
        const mid = settings.midThreshold ?? 3.5;
        const low = settings.lowThreshold ?? 2.5;
        const absLimit = settings.absenceRatio ?? 0.5;

        const grades = Array.isArray(input.grades) ? input.grades.filter(g => Number.isFinite(g)) : [];
        const weightedEntries = Array.isArray(input.weightedEntries) ? input.weightedEntries : [];
        const regularEntries = Array.isArray(input.regularEntries) ? input.regularEntries : [];

        const gradesCount = grades.length;
        const plainAvg = gradesCount > 0
            ? grades.reduce((acc, g) => acc + g, 0) / gradesCount
            : (Number.isFinite(input.average) ? input.average : 0);

        const totalWeight = weightedEntries.reduce((acc, item) => acc + normalizeWeight(item.weight), 0)
            + regularEntries.reduce((acc, item) => acc + normalizeWeight(item.weight), 0);
        const weightedSum = weightedEntries.reduce((acc, item) => acc + item.grade * normalizeWeight(item.weight), 0)
            + regularEntries.reduce((acc, item) => acc + item.grade * normalizeWeight(item.weight), 0);

        const weightedAvg = totalWeight > 0
            ? (weightedSum / totalWeight)
            : (Number.isFinite(input.average) ? input.average : plainAvg);

        const weightedGradesOnly = weightedEntries.map(item => item.grade);
        const regularGradesOnly = regularEntries.map(item => item.grade);

        const weightedMarkAvg = weightedGradesOnly.length > 0
            ? weightedGradesOnly.reduce((a, b) => a + b, 0) / weightedGradesOnly.length
            : weightedAvg;

        const regularMarkAvg = regularGradesOnly.length > 0
            ? regularGradesOnly.reduce((a, b) => a + b, 0) / regularGradesOnly.length
            : plainAvg;

        // Разница между текущими (обычными) оценками и оценками с повышенным весом (weight > 1)
        const currentVsWeightedGap = (regularGradesOnly.length > 0 && weightedGradesOnly.length > 0)
            ? (regularMarkAvg - weightedMarkAvg)
            : 0;
        const hasSelfOrgRisk = currentVsWeightedGap >= 0.4;

        const hwRatio = Number.isFinite(input.hwRatio) ? input.hwRatio : 1.0;
        const absenceRatio = Number.isFinite(input.absenceRatio) ? input.absenceRatio : 0;
        const unexcusedRatio = Number.isFinite(input.unexcusedRatio) ? input.unexcusedRatio : 0;

        const hasTwos = grades.some(g => g <= 2);
        const spread = grades.length > 1 ? (Math.max(...grades) - Math.min(...grades)) : 0;
        const isUnstable = Boolean(input.isUnstable) || hasTwos || spread >= 2;

        // Равные базовые веса (по 1.0) для 5 факторов:
        // 1) успеваемость (weightedAvg), 2) ДЗ (hwRatio * 5), 3) посещаемость ((1 - absenceRatio) * 5),
        // 4) стабильность оценок, 5) оценки с повышенным весом (weightedMarkAvg)
        const academicFactor = weightedAvg;
        const hwFactor = hwRatio * 5;
        const attendanceFactor = (1 - absenceRatio) * 5;
        const stabilityFactor = isUnstable ? Math.max(1, weightedAvg - 0.75) : Math.min(5, weightedAvg + 0.25);
        const weightedMarksFactor = weightedMarkAvg;

        let compositeScore = (
            academicFactor +
            hwFactor +
            attendanceFactor +
            stabilityFactor +
            weightedMarksFactor
        ) / 5;

        // Усиленное влияние разницы, если обычные/текущие оценки выше оценок с весом > 1
        if (hasSelfOrgRisk) {
            const penalty = Math.min(1.0, currentVsWeightedGap * 0.85);
            compositeScore = Math.max(1, compositeScore - penalty);
        }

        const hasManyAbsences = absenceRatio >= absLimit;

        return {
            average: weightedAvg,
            plainAvg,
            weightedMarkAvg,
            regularMarkAvg,
            currentVsWeightedGap,
            hasSelfOrgRisk,
            gradesCount,
            hwRatio,
            absenceRatio,
            unexcusedRatio,
            isUnstable,
            hasManyAbsences,
            compositeScore
        };
    }

    function calculateAnswers(stats, settings = DEFAULT_SETTINGS, questionGroups = STANDARD_QUESTIONS) {
        const metrics = computeUnifiedStudentMetrics(stats, settings);
        const high = settings.highThreshold ?? 4.5;
        const mid = settings.midThreshold ?? 3.5;
        const low = settings.lowThreshold ?? 2.5;

        const {
            average,
            gradesCount,
            hwRatio,
            unexcusedRatio,
            isUnstable,
            hasSelfOrgRisk,
            hasManyAbsences,
            compositeScore
        } = metrics;

        const hasEvaluatableGrades = gradesCount > 0 && average > low;
        const answers = [];

        if (hasManyAbsences && !hasEvaluatableGrades) {
            questionGroups.forEach(group => {
                group.questions.forEach(q => {
                    answers.push({ question_id: String(q.question_id), answer_id: 5 });
                });
            });
            return answers;
        }

        const baseSkillLevel = scoreFromValue(compositeScore, high, mid, low);

        questionGroups.forEach(group => {
            const groupName = (group.question_group_name || "").toLowerCase();
            const isBehaviorGroup = groupName.includes("саморегуляц") || groupName.includes("коммуникац");

            group.questions.forEach(q => {
                if (isBehaviorGroup) {
                    // Поведенческие навыки: пропусков мало -> «Часто» (3), много -> «Затрудняюсь ответить» (5)
                    answers.push({
                        question_id: String(q.question_id),
                        answer_id: hasManyAbsences ? 5 : 3
                    });
                    return;
                }

                let level = baseSkillLevel;

                if (groupName.includes("самоорганизац")) {
                    if (hwRatio >= 0.8 && !isUnstable) {
                        level = Math.max(level, average > mid ? 4 : Math.min(level + 1, 3));
                    } else if (hwRatio <= 0.4) {
                        level = Math.min(level, 2);
                    }
                    if (hasSelfOrgRisk && level > 1) {
                        level -= 1;
                    }
                    if (isUnstable && level > 2) {
                        level -= 1;
                    }
                } else if (groupName.includes("самообразован")) {
                    if (metrics.weightedMarkAvg > high && average > high) {
                        level = 4;
                    } else if (metrics.weightedMarkAvg <= mid) {
                        level = Math.min(level, 2);
                    } else if (metrics.weightedMarkAvg < (high - 0.3) && level === 4) {
                        level = 3;
                    }
                } else if (unexcusedRatio >= 0.25 && level > 2) {
                    level -= 1;
                }

                level = Math.max(1, Math.min(4, Math.round(level)));
                answers.push({ question_id: String(q.question_id), answer_id: level });
            });
        });

        return answers;
    }

    function buildStudentNoteAndDispute(stats, settings) {
        const metrics = computeUnifiedStudentMetrics(stats, settings);
        const reasons = [BEHAVIOR_RULE_NOTE];
        const thresholds = [
            settings.highThreshold ?? 4.5,
            settings.midThreshold ?? 3.5,
            settings.lowThreshold ?? 2.5
        ];

        if (metrics.hasManyAbsences) {
            reasons.push(`Пропуски ${Math.round(metrics.absenceRatio * 100)}% (выставлено «Затрудняюсь ответить»)`);
        }
        if (metrics.gradesCount > 0 && metrics.gradesCount <= 2) {
            reasons.push(`Мало оценок (${metrics.gradesCount})`);
        }
        if (metrics.hasSelfOrgRisk) {
            reasons.push(`Обычные оценки выше оценок с весом > 1 (разница +${metrics.currentVsWeightedGap.toFixed(2)})`);
        }
        if (metrics.isUnstable) {
            reasons.push("Есть двойки или большой разброс оценок");
        }
        if (metrics.gradesCount > 0 && thresholds.some(t => Math.abs(metrics.average - t) <= 0.1)) {
            reasons.push(`Пограничный балл (${metrics.average.toFixed(2)})`);
        }

        const hasDisputeTrigger = metrics.hasManyAbsences
            || (metrics.gradesCount > 0 && metrics.gradesCount <= 2)
            || metrics.hasSelfOrgRisk
            || metrics.isUnstable
            || (metrics.gradesCount > 0 && thresholds.some(t => Math.abs(metrics.average - t) <= 0.1));

        return {
            disputed: hasDisputeTrigger,
            note: reasons.join("; ")
        };
    }

    function pad2(n) {
        return String(n).padStart(2, "0");
    }

    function formatIsoDate(date) {
        return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    }

    async function fetchTeacherClasses(context) {
        assertApiContext(context);
        const token = getCookie("aupd_token");
        const aid = context.profileContext.academicYearId;
        const headers = {
            "accept": "application/json",
            "x-mes-subsystem": "teacherweb"
        };
        if (token) headers["auth-token"] = token;

        let teacherId = null;
        try {
            const sessionRes = await fetch("https://school.mos.ru/api/ej/acl/v1/sessions", {
                method: "POST",
                credentials: "include",
                headers: {
                    ...headers,
                    "content-type": "application/json"
                },
                body: JSON.stringify(token ? { auth_token: token } : {})
            });
            if (sessionRes.ok) {
                const selection = globalThis.MeshSubjectContext.selectActiveTeacherProfile(
                    await sessionRes.json(),
                    context.profileContext.profileId
                );
                if (selection.ok) teacherId = selection.profileId;
            }
        } catch {
            console.warn("[МЭШ Ассистент] Не удалось получить сессию для списка классов.");
        }

        assertApiContext(context);
        if (!teacherId) {
            throw new Error("Не удалось определить ID учителя. Обновите страницу МЭШ.");
        }

        headers["profile-id"] = String(teacherId);

        const now = new Date();
        const fromDate = new Date(now);
        fromDate.setDate(now.getDate() - 7);
        const toDate = new Date(now);
        toDate.setDate(now.getDate() + 14);

        const url = new URL("https://school.mos.ru/api/ej/plan/teacher/v1/schedule_items");
        url.searchParams.set("academic_year_id", String(aid));
        url.searchParams.set("teacher_id", String(teacherId));
        url.searchParams.set("from", formatIsoDate(fromDate));
        url.searchParams.set("to", formatIsoDate(toDate));
        url.searchParams.set("with_group_class_subject_info", "true");
        url.searchParams.set("original", "true");
        url.searchParams.set("page", "1");
        url.searchParams.set("per_page", "500");

        window.MeshCore.noteYearRequest?.(url);
        const res = await fetch(url.toString(), {
            credentials: "include",
            headers
        });

        if (!res.ok) {
            throw new Error(`Ошибка загрузки классов: HTTP ${res.status}`);
        }

        const data = await res.json();
        assertApiContext(context);
        const items = Array.isArray(data) ? data : (data.items || data.data || []);

        const byClass = new Map();
        for (const item of items) {
            if (!item || item.cancelled || item.replaced || item.is_replaced || item.replacement || !item.group_id) continue;
            const rawName = String(item.class_unit_name || item.group_name || "").trim();
            if (!rawName) continue;
            const className = rawName.replace(/\s+/g, " ");
            if (!byClass.has(className)) {
                byClass.set(className, {
                    className,
                    groupIds: [],
                    groupSubjects: new Map()
                });
            }
            const entry = byClass.get(className);
            const gid = String(item.group_id);
            if (!entry.groupIds.includes(gid)) {
                entry.groupIds.push(gid);
            }

            const groupId = MeshSubjectContext.normalizeMa003Id(item.group_id);
            const subjectId = MeshSubjectContext.normalizeMa003Id(item.subject_id);
            const subjectName = typeof item.subject_name === "string" ? item.subject_name.trim().replace(/\s+/g, " ") : "";
            if (groupId && subjectId && subjectName) {
                const key = groupId + ":" + subjectId;
                const known = entry.groupSubjects.get(key);
                entry.groupSubjects.set(key, {
                    groupId, subjectId,
                    subjectName: !known || known.subjectName === subjectName ? subjectName : ""
                });
            }
        }

        return Array.from(byClass.values(), ({ className, groupIds, groupSubjects }) => ({
            className, groupIds, groupSubjects: Array.from(groupSubjects.values())
        })).sort((a, b) => a.className.localeCompare(b.className, "ru", { numeric: true, sensitivity: "base" }));
    }

    const STUDENT_PAGE_SIZE = 150;

    function readGroupStudents(groupId, context) {
        const aid = context.profileContext.academicYearId;
        const url = "https://school.mos.ru/api/ej/core/teacher/v1/student_profiles" +
            "?academic_year_id=" + aid + "&group_ids=" + groupId +
            "&with_groups=true&with_deleted=false&with_transferred=false&per_page=" + STUDENT_PAGE_SIZE + "&page=1";
        return apiFetch(url, {}, context);
    }

    async function prepareForcedRecalc(groupIds, context) {
        const rosters = new Map();
        const seen = new Set();
        const ambiguousStudents = new Set();
        const normalize = MeshSubjectContext.normalizeMa003Id;
        const assertContext = () => assertApiContext(context);
        for (const id of groupIds) {
            await waitIfPaused(assertContext);
            if (window.meshRobotStopRequested) break;
            const groupId = normalize(id);
            if (!groupId) throw new Error("Не удалось подтвердить группу для пересчёта.");
            if (!rosters.has(groupId)) {
                const students = await readGroupStudents(groupId, context);
                // A full first page cannot prove that the selected rosters do not overlap.
                if (!Array.isArray(students) || students.length >= STUDENT_PAGE_SIZE ||
                    students.some(student => !normalize(student?.person_id))) {
                    throw new Error("Не удалось подтвердить полный состав всех групп для пересчёта.");
                }
                rosters.set(groupId, students);
            }
            for (const student of rosters.get(groupId)) {
                const personId = normalize(student.person_id);
                if (seen.has(personId)) ambiguousStudents.add(personId);
                seen.add(personId);
            }
        }
        assertContext();
        return { rosters, ambiguousStudents };
    }

    async function processClassAPI(
        forceRecalc, currentClassName, settings, _schoolRules = null, explicitGroupId = null,
        context, { groupSubjects = [], studentRefs = new Map(), recalculation = null } = {}
    ) {
        if (globalThis.chrome?.extension?.inIncognitoContext === true) {
            throw Object.assign(new Error("Запись умений в режиме инкогнито недоступна."), {
                code: "PRIVATE_WRITE_UNAVAILABLE"
            });
        }
        if (context === undefined) context = captureApiContext();
        const assertContext = () => assertApiContext(context);
        assertContext();
        const items = [];
        const groupId = explicitGroupId || getGroupIdFromUrl();
        if (!groupId) {
            throw new Error("Не удалось определить ID группы класса.");
        }

        const aid = context.profileContext.academicYearId;
        sendPanelUpdate({ type: "progress", className: currentClassName, studentName: "Загрузка списка класса...", current: 0, total: 0 });

        const students = recalculation
            ? recalculation.rosters.get(MeshSubjectContext.normalizeMa003Id(groupId))
            : await readGroupStudents(groupId, context);

        if (!Array.isArray(students) || students.length === 0) {
            return { processed: 0, alreadySet: 0, skipped: 0, aborted: false, items };
        }

        const firstStudent = students[0];
        const groupObj = (firstStudent.groups || []).find(g => String(g.id) === String(groupId));
        if (!groupObj) {
            throw new Error("Не удалось найти метаданные предмета для группы " + groupId);
        }

        const subjectId = groupObj.subject_id;
        const reportGroupId = MeshSubjectContext.normalizeMa003Id(groupId);
        const reportSubjectId = MeshSubjectContext.normalizeMa003Id(subjectId);
        const scheduleSubject = Array.isArray(groupSubjects) && reportGroupId && reportSubjectId
            ? groupSubjects.find(subject => subject?.groupId === reportGroupId && subject.subjectId === reportSubjectId)
            : null;
        const confirmedName = typeof groupObj.subject_name === "string" && groupObj.subject_name.trim()
            ? groupObj.subject_name : scheduleSubject?.subjectName;
        const subjectName = typeof confirmedName === "string" ? confirmedName.trim().replace(/\s+/g, " ") : "";
        const classLevelId = firstStudent.class_unit?.class_level_id || firstStudent.class_level;
        const schoolId = firstStudent.school_id;
        const educationLevelId = firstStudent.education_level || 2;
        const { begin: fallbackBegin, end: fallbackEnd } = getFallbackAcademicYear();
        const beginDate = groupObj.begin_date || fallbackBegin;
        const endDate = groupObj.end_date || fallbackEnd;

        const marksUrl = `https://school.mos.ru/api/ej/core/teacher/v1/marks?group_ids=${groupId}&subject_id=${subjectId}&class_level_id=${classLevelId}&lesson_date_from=${beginDate}&lesson_date_to=${endDate}&with_non_numeric_entries=true&per_page=1000&page=1`;
        const attendancesUrl = `https://school.mos.ru/api/ej/core/teacher/v1/attendances?group_ids=${groupId}&class_level_id=${classLevelId}&academic_year_id=${aid}&start_at=${beginDate}&stop_at=${endDate}&page=1&per_page=1000`;
        const controlFormsUrl = `https://school.mos.ru/api/ej/core/teacher/v1/control_forms?academic_year_id=${aid}&school_id=${schoolId}&subject_id=${subjectId}&with_grade_system=true&with_deleted=false&education_level_id=${educationLevelId}&page=1&per_page=1000`;

        const [marks, attendances, controlForms] = await Promise.all([
            apiFetch(marksUrl, {}, context),
            apiFetch(attendancesUrl, {}, context),
            apiFetch(controlFormsUrl, {}, context)
        ]);

        const hwControlFormIds = new Set();
        const importantControlFormIds = new Set();

        (controlForms || []).forEach(cf => {
            const name = (cf.name || cf.short_name || "").toLowerCase();
            if (name.includes("цдз") || name.includes("цифров")) hwControlFormIds.add(cf.id);
            if (IMPORTANT_KEYWORDS.some(kw => name.includes(kw))) importantControlFormIds.add(cf.id);
        });

        const allLessonIds = new Set();
        (marks || []).forEach(m => { if (m.schedule_lesson_id) allLessonIds.add(m.schedule_lesson_id); });
        (attendances || []).forEach(a => { if (a.schedule_lesson_id) allLessonIds.add(a.schedule_lesson_id); });
        const totalLessons = allLessonIds.size;

        let processedCount = 0;
        let alreadySetCount = 0;
        let skippedCount = 0;

        for (let i = 0; i < students.length; i++) {
            await waitIfPaused(assertContext);
            if (window.meshRobotStopRequested) {
                return { processed: processedCount, alreadySet: alreadySetCount, skipped: skippedCount, aborted: true, items };
            }

            const student = students[i];
            const studentName = student.short_name || student.user_name || `Ученик #${i + 1}`;
            const addReportItem = result => {
                const personId = MeshSubjectContext.normalizeMa003Id(student.person_id);
                if (personId && !studentRefs.has(personId)) {
                    studentRefs.set(personId, studentRefs.size + 1);
                }
                items.push({
                    className: currentClassName, student: studentName, ...result,
                    ...(reportGroupId && { groupId: reportGroupId }),
                    ...(reportSubjectId && { subjectId: reportSubjectId }),
                    ...(reportSubjectId && subjectName && { subjectName }),
                    ...(personId && { studentRef: studentRefs.get(personId) })
                });
            };
            sendPanelUpdate({
                type: "progress",
                className: currentClassName,
                studentName,
                current: i + 1,
                total: students.length
            });

            if (!student.person_id) {
                skippedCount++;
                addReportItem({ status: "no_data", disputed: true, avg: null, absencePct: null, note: "Нет person_id в МЭШ" });
                continue;
            }

            if (recalculation?.ambiguousStudents.has(MeshSubjectContext.normalizeMa003Id(student.person_id))) {
                skippedCount++;
                addReportItem({
                    status: "skipped", disputed: true, avg: null, absencePct: null,
                    note: "Пересчёт пропущен: несколько выбранных групп для одного ученика."
                });
                continue;
            }

            const periodsData = await apiFetch(`https://school.mos.ru/api/soft_skills/v1/periods?student_person_id=${student.person_id}`, {}, context);
            const currentPeriod = (periodsData.periods || []).find(p => p.is_current);

            if (!currentPeriod) {
                skippedCount++;
                addReportItem({ status: "no_data", disputed: true, avg: null, absencePct: null, note: "Нет активного периода оценивания" });
                continue;
            }

            if (currentPeriod.exist_teacher_answer && !forceRecalc) {
                alreadySetCount++;
                addReportItem({ status: "skipped", disputed: false, avg: null, absencePct: null, note: "Оценки уже стояли" });
                continue;
            }

            const studentMarks = (marks || []).filter(m => m.student_profile_id === student.id && !m.deleted_by);
            const studentAttendances = (attendances || []).filter(a => a.student_profile_id === student.id);

            let grades = [];
            let weightedEntries = [];
            let regularEntries = [];
            let hwTotal = 0;
            let hwCompleted = 0;

            studentMarks.forEach(m => {
                const numericVal = m.values?.[0]?.grade?.five;
                const weight = normalizeWeight(m.weight);
                const isHw = hwControlFormIds.has(m.control_form_id);

                if (isHw) {
                    hwTotal++;
                    if (numericVal != null) hwCompleted++;
                }

                if (numericVal != null) {
                    grades.push(numericVal);
                    if (isWeightedMark(m.weight)) {
                        weightedEntries.push({ grade: numericVal, weight });
                    } else {
                        regularEntries.push({ grade: numericVal, weight: 1 });
                    }
                }
            });

            const totalAbsences = studentAttendances.length;
            const unexcusedAbsences = studentAttendances.filter(a => a.absence_reason_id === 2 || !a.nonattendance_reason_id).length;

            if (grades.length === 0 && totalAbsences === 0) {
                skippedCount++;
                addReportItem({ status: "no_data", disputed: true, avg: null, absencePct: 0, note: "Нет оценок и пропусков" });
                continue;
            }

            const hwRatio = hwTotal > 0 ? (hwCompleted / hwTotal) : 1.0;
            const absenceRatio = totalLessons > 0 ? (totalAbsences / totalLessons) : 0;
            const unexcusedRatio = totalLessons > 0 ? (unexcusedAbsences / totalLessons) : 0;
            const hasTwos = grades.some(g => g <= 2);
            const spread = grades.length > 1 ? (Math.max(...grades) - Math.min(...grades)) : 0;
            const isUnstable = hasTwos || spread >= 2;

            const studentStats = {
                grades,
                weightedEntries,
                regularEntries,
                gradesCount: grades.length,
                hwRatio,
                absenceRatio,
                unexcusedRatio,
                isUnstable
            };

            const unifiedApiMetrics = computeUnifiedStudentMetrics(studentStats, settings);
            const average = unifiedApiMetrics.average;
            const answers = calculateAnswers(studentStats, settings, STANDARD_QUESTIONS);

            await apiFetch("https://school.mos.ru/api/soft_skills/v1/survey", {
                method: "POST",
                body: JSON.stringify({
                    student_person_id: student.person_id,
                    period_id: currentPeriod.period_id,
                    answers
                })
            }, context);

            const check = buildStudentNoteAndDispute(studentStats, settings);
            addReportItem({
                status: "success",
                disputed: check.disputed,
                avg: grades.length > 0 ? Number(average.toFixed(2)) : null,
                absencePct: Math.round(absenceRatio * 100),
                note: check.note
            });

            processedCount++;
            await delay(250);
            await waitIfPaused(assertContext);
            if (window.meshRobotStopRequested) {
                return { processed: processedCount, alreadySet: alreadySetCount, skipped: skippedCount, aborted: true, items };
            }
        }

        return { processed: processedCount, alreadySet: alreadySetCount, skipped: skippedCount, aborted: false, items };
    }

    window.MeshAssistants.skills = {
        title: "Учебные умения",
        processAPI: processClassAPI,
        fetchTeacherClasses,
        prepareForcedRecalc
    };
})();
