/* Shared MA-003 contract: classic content scripts and MV3 worker. No I/O. */
(() => {
    if (globalThis.MeshSubjectContext) return;

    function normalizeMa003Id(value) {
        if (typeof value !== "string" && typeof value !== "number") return null;
        const raw = String(value).trim();
        if (!/^\d+$/.test(raw)) return null;
        const id = Number(raw);
        return Number.isSafeInteger(id) && id > 0 ? id : null;
    }

    function normalizeAcademicYearId(value) {
        const id = normalizeMa003Id(value);
        // Calendar years are not confirmed academic-year IDs.
        return id !== null && !(id >= 1900 && id <= 2199) ? String(id) : null;
    }

    function isTeacherWorkspaceUrl(url) {
        return typeof url === "string" &&
            /^https:\/\/school\.mos\.ru\/(?:teacher|journal|journal-app|grade)(?:[/?#]|$)/.test(url);
    }

    function normalizeProfileContext(input) {
        const profileId = normalizeMa003Id(input?.profileId);
        const academicYearId = normalizeAcademicYearId(input?.academicYearId);
        return profileId === null || !academicYearId ? null : {
            profileId: String(profileId),
            academicYearId
        };
    }

    function sameProfileContext(left, right) {
        const a = normalizeProfileContext(left);
        const b = normalizeProfileContext(right);
        return Boolean(a && b && a.profileId === b.profileId && a.academicYearId === b.academicYearId);
    }

    // Confirms the active profile itself; never selects by array position.
    function selectActiveTeacherProfile(session, activeProfileId) {
        const activeId = normalizeMa003Id(activeProfileId);
        const profiles = session?.profiles;
        if (activeId === null || !Array.isArray(profiles)) return { ok: false, code: "PROFILE_CONTEXT_MISSING" };
        const matches = profiles.filter(profile => profile && typeof profile === "object" && normalizeMa003Id(profile.id) === activeId);
        if (matches.length !== 1) return { ok: false, code: "PROFILE_CONTEXT_MISSING" };
        const [profile] = matches;
        if (profile.type !== "teacher" && profile.role !== "teacher") return { ok: false, code: "PROFILE_CONTEXT_MISSING" };
        return { ok: true, profileId: String(activeId) };
    }

    // The caller supplies the current document's entries and a confirmed teacher/school pair.
    function resolveJournalYear(entries, { profileId, organizationId, cookieAid, since, ownRequests }) {
        const cookie = normalizeAcademicYearId(cookieAid);
        const conflict = { conflict: true };
        if (cookieAid && !cookie) return conflict;
        if (!normalizeMa003Id(profileId) || !normalizeMa003Id(organizationId)) return { academicYearId: cookie };
        let year = cookie;
        let teacher = false, school = false;
        for (const entry of entries) {
            if (!Number.isFinite(since) || !Number.isFinite(entry.startTime) || entry.startTime < since ||
                !["fetch", "xmlhttprequest"].includes(entry.initiatorType) ||
                !Number.isInteger(entry.responseStatus) || entry.responseStatus < 200 || entry.responseStatus >= 300 ||
                !entry.name?.startsWith("https://school.mos.ru/api/ej/")) continue;
            let url;
            try { url = new URL(entry.name); } catch { continue; }
            const settings = url.pathname === "/api/ej/core/teacher/v1/school_settings/get_setting";
            const schedule = url.pathname === "/api/ej/plan/teacher/v1/schedule_items" ||
                url.pathname === "/api/ej/ec/teacher/v1/ec_schedule_items";
            if ((!settings && !schedule) || !url.searchParams.has("academic_year_id")) continue;
            const one = key => url.searchParams.getAll(key).length === 1 ? url.searchParams.get(key) : null;
            if ((schedule || url.searchParams.has("teacher_id")) && one("teacher_id") !== profileId) return conflict;
            if ((settings || url.searchParams.has("organization_id")) &&
                (!organizationId || one("organization_id") !== organizationId)) return conflict;
            const id = normalizeAcademicYearId(one("academic_year_id"));
            if (!id || (year && year !== id)) return conflict;
            // Own reads cannot establish the year. Contradictory evidence still blocks it.
            if (entry.startTime >= ownRequests?.get(url.origin + url.pathname)) continue;
            year = id;
            teacher ||= schedule;
            school ||= settings;
        }
        return { academicYearId: cookie || (teacher && school ? year : null) };
    }

    function resolveAcademicYearId({ explicit, profile, cookieAid } = {}) {
        const explicitId = normalizeAcademicYearId(explicit);
        const profileId = normalizeAcademicYearId(profile);
        const cookieId = normalizeAcademicYearId(cookieAid);
        const warnings = profileId && cookieId && profileId !== cookieId
            ? ["ACADEMIC_YEAR_SOURCE_MISMATCH"] : [];
        // An explicitly supplied but invalid ID is a caller error, not a fallback request.
        if (explicit !== undefined && explicit !== null && explicitId === null) {
            return { ok: false, code: "ACADEMIC_YEAR_MISSING", reason: "INVALID_EXPLICIT", warnings };
        }
        for (const [academicYearId, source] of [
            [explicitId, "explicit"], [profileId, "api_profile"], [cookieId, "cookie_aid"]
        ]) {
            if (academicYearId !== null) return { ok: true, academicYearId, source, warnings };
        }
        return { ok: false, code: "ACADEMIC_YEAR_MISSING", reason: "MISSING_OR_INVALID_SOURCES", warnings };
    }

    function normalizeSubjectContext(input) {
        if (!input || typeof input !== "object" || Array.isArray(input)) {
            return { ok: false, code: "SUBJECT_CONTEXT_MISSING" };
        }
        const academicYearId = normalizeAcademicYearId(input.academicYearId);
        if (!academicYearId) return { ok: false, code: "ACADEMIC_YEAR_MISSING" };
        const subjectId = normalizeMa003Id(input.subjectId);
        const source = ["api_ktp", "api_schedule", "api_profile", "explicit"].includes(input.source)
            ? input.source : null;
        if (subjectId === null || source === null) {
            return { ok: false, code: "SUBJECT_CONTEXT_MISSING" };
        }
        // A program status must be based on a confirmed response.
        // Unknown, malformed or contradictory responses are never "empty".
        let programStatus = "unknown";
        let subjectProgramIds = [];
        if (Array.isArray(input.subjectProgramIds)) {
            const ids = input.subjectProgramIds.map(normalizeMa003Id);
            if (input.programStatus === "known" && ids.length > 0 && ids.every(id => id !== null)) {
                subjectProgramIds = [...new Set(ids)].sort((a, b) => a - b);
                programStatus = "known";
            } else if (input.programStatus === "empty" && ids.length === 0) {
                programStatus = "empty";
            }
        }
        const classLevelId = normalizeMa003Id(input.classLevelId);
        const warnings = input.classLevelId != null && classLevelId === null ? ["CLASS_LEVEL_ID_INVALID"] : [];
        const classNumber = normalizeMa003Id(input.classNumber);
        const groupId = normalizeMa003Id(input.groupId);
        const teacherId = normalizeMa003Id(input.teacherId);
        return {
            ok: true,
            warnings,
            context: {
                academicYearId,
                subjectId,
                subjectName: typeof input.subjectName === "string" ? input.subjectName.trim() : "",
                subjectProgramIds,
                programStatus,
                // Never infer the dictionary ID from the human-readable class number.
                classLevelId,
                classNumber,
                groupId: groupId === null ? null : String(groupId),
                teacherId: teacherId === null ? null : String(teacherId),
                source
            }
        };
    }

    function indexMaterialBatch(response, requestedUuids) {
        const items = Array.isArray(response) ? response : (response?.items ?? response?.data);
        if (!Array.isArray(items)) return { code: "INVALID_MATERIALS_RESPONSE" };
        const requested = new Set(requestedUuids);
        const byUuid = new Map();
        for (const item of items) {
            if (typeof item?.uuid !== "string" || !requested.has(item.uuid) || byUuid.has(item.uuid)) {
                return { code: "INVALID_MATERIALS_RESPONSE" };
            }
            byUuid.set(item.uuid, item);
        }
        if (byUuid.size !== requested.size) return { code: "MATERIALS_RESPONSE_INCOMPLETE" };
        return { byUuid };
    }

    function getMoscowScheduleTime(timestamp = Date.now()) {
        const shifted = new Date(timestamp + 3 * 60 * 60 * 1000);
        const iso = shifted.toISOString();
        return {
            date: iso.slice(0, 10),
            time: iso.slice(11, 16),
            minute: shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
        };
    }

    function getLessonTimeState(lesson, now = Date.now()) {
        const start = lesson?.scheduledStartAt;
        const end = lesson?.scheduledEndAt;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end <= start) {
            return "unverified";
        }
        if (now >= end) return "past";
        return now >= start ? "current" : "upcoming";
    }

    function requireAcademicYearId(sources) {
        const result = resolveAcademicYearId(sources);
        if (!result.ok) {
            const error = new Error("Не удалось определить ID учебного года. Обновите страницу МЭШ.");
            error.code = result.code;
            error.reason = result.reason;
            throw error;
        }
        return result.academicYearId;
    }

    function indexDidacticPrograms(units) {
        const themes = new Map();
        for (const unit of units) {
            const id = normalizeMa003Id(unit?.id);
            const programs = Array.isArray(unit?.programIds) ? unit.programIds.map(normalizeMa003Id) : [];
            if (id === null || !programs.length || programs.includes(null)) return null;
            const set = themes.get(id) || new Set();
            for (const program of programs) set.add(program);
            themes.set(id, set);
        }
        return themes;
    }

    function matchingDidacticFrames(frames, themes) {
        return new Set(frames.filter(frame => themes.has(frame)));
    }

    globalThis.MeshSubjectContext = Object.freeze({
        indexDidacticPrograms,
        matchingDidacticFrames,
        normalizeMa003Id,
        normalizeAcademicYearId,
        isTeacherWorkspaceUrl,
        normalizeProfileContext,
        selectActiveTeacherProfile,
        sameProfileContext,
        resolveAcademicYearId,
        resolveJournalYear,
        requireAcademicYearId,
        normalizeSubjectContext,
        indexMaterialBatch,
        getMoscowScheduleTime,
        getLessonTimeState
    });
})();
