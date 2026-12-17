# ARCHITECTURE.md — MeshAssistant (МЭШ Ассистент)

Базовое описание версии 2.5.0. Сведения о манифесте и таймерах обновлены для ветки на основе 2.7.0.
- Базовый коммит: cbfd764ebecb428bba6577c82be718233eef74a0
- Базовая версия: 2.5.0 (Manifest V3, без сборщиков — vanilla JS/CSS)

## 1. Разрешения и область действия (manifest.json)

- Permissions: sidePanel, storage, alarms, scripting, tabs, cookies.
- Host permissions: https://school.mos.ru/*, https://uchebnik.mos.ru/*.
- Background: background.js (Service Worker).
- Side Panel: sidepanel.html.
- Минимальная версия Chrome по манифесту — 114 (API боковой панели).
- На https://school.mos.ru/* при document_start загружаются js/subject-context.js, js/settings.js и js/content-core.js.
- При document_idle загружаются следующие скрипты
- js/teacher-metrics.js
- js/journal-static.js
- js/assistants/skills.js
- js/assistants/metrics.js
- js/assistants/lessons.js
- js/assistants/no-homework-read.js
- content.js

## 2. Компоненты модуля «Запуск уроков»

### background.js (Service Worker)

Центральный контроллер фоновых процессов:

- Управляет очередью и таймером уроков (LESSON_TIMER_SECONDS = 600 сек).
- Хранит активное состояние запуска в chrome.storage.local (meshLessonsRunState).
- Поддерживает тики через setInterval (15 секунд при ожидании дольше минуты, затем 1 секунда) и chrome.alarms (meshLessonsRunTick, период 1 мин).
- Открывает фоновые вкладки сценариев (openLessonTab) и закрывает их через setTimeout (LESSON_BG_TAB_HOLD_MS = 15000 мс).
- Выполняет автоподбор сценариев (pickScenarioForLesson) с in-memory кэшем (smartPickCache: plansByGroup, materialsByUuid, libSearch).
- Сохраняет итоговые отчёты в chrome.storage.local (reportHistory, лимит 50 записей).
- Отслеживает наличие и переключение вкладок school.mos.ru, проксирует сообщения между sidepanel и content (с автоматическим доинжектом content scripts при отсутствии связи).

### js/assistants/lessons.js (Content Script)

Работает в контексте https://school.mos.ru/*:

- Определяет teacherId через сессию МЭШ (resolveTeacherContext).
- Загружает расписание учителя на текущий день (fetchTodaySchedule), нормализует уроки (время, groupId, subjectId, classLevel, didacticIds, наличие прикреплённых сценариев).
- Формирует очередь запуска (pickLessonsToLaunch, prepareAndStartLessons):
- Если у урока уже есть сценарий — резолвит original_uuid и строит URL управления уроком.
- Если сценария нет и включён autoAttach — запрашивает smart_pick:lesson у background.js.
- Фильтрация очереди: в queue попадают только уроки с успешно сформированным launchUrl. Уроки, для которых launchUrl не был получен, не включаются в очередь и, соответственно, не попадают в итоговый отчёт.

### lessons-ui.js и lessons.css (Side Panel UI)

- Отображает список уроков на сегодня, подсвечивает текущий и прошедшие уроки (проверка переходов времени каждые 15 сек).
- Управляет тумблерами «Пройти все оставшиеся уроки за день» (lessonsAllDay) и «Подбирать сценарий, если его нет» (lessonsAutoAttach). При отсутствии оставшихся уроков (и неактивном запуске) сбрасывает тумблеры в false и блокирует их.
- Отображает прогресс-бар, таймер, кнопки паузы/возобновления, остановки, «Открыть на экране» и «Открыть отчёт».

### report.js (report.html)

- Читает reportHistory, settings, reportStyle из chrome.storage.local.
- Рендерит отчёты для assistantId === "lessons" (таблица: время, класс, предмет + scenarioTitle, статус: «Проведён», «Проведён и добавлен сценарий», «Пропущен»).
- Семантика scenarioAdded: флаг scenarioAdded в записи отчёта (isDone && Boolean(lesson.pickedBySmartPick)) означает успешный автоподбор сценария для завершённого элемента очереди, а не фактическое прикрепление материала к карточке урока в электронном журнале. Статусы отчёта отражают состояние очереди и не подтверждают фактическое проведение урока, загрузку плеера или учёт активности в МЭШ.

## 3. Контракты сообщений (chrome.runtime.onMessage)

### Запросы в background.js

| action / type | Отправитель | Назначение |
| --- | --- | --- |
| smart_pick:lesson или type: "PICK_SCENARIO_FOR_LESSON" | lessons.js | Каскадный подбор сценария для урока. Возвращает { ok, result: { ok, source, scenario } }. |
| lessons_run:start | lessons.js | Старт очереди queue, открытие первой фоновой вкладки, запуск таймера. |
| lessons_run:state | lessons-ui.js | Получение актуального снапшота (active, state). |
| lessons_run:pause / lessons_run:resume | lessons-ui.js | Пауза и возобновление таймера. |
| lessons_run:stop | lessons-ui.js | Остановка очереди, сохранение отчёта с stopped: true, очистка состояния. |
| lessons_run:open_screen | lessons-ui.js | Открытие launchUrl текущего урока в активной вкладке без автозакрытия. |
| open_url, reload_active_tab, navigate_active_tab | sidepanel | Навигация и управление вкладками school.mos.ru. |
| target: "content" | sidepanel | Проксирование команды в найденную вкладку school.mos.ru (предпочтительно в текущем окне; вкладка не обязательно активная). |

### Команды в Content Script (target: "content" -> lessons.js)

| action | Отправитель | Назначение |
| --- | --- | --- |
| fetch_today_schedule | sidepanel (lessons-ui.js) | Запрос актуального расписания на сегодня (MeshLessons.syncTodaySchedule). |
| start_lessons | sidepanel (lessons-ui.js) | Подготовка очереди и запуск уроков (MeshLessons.prepareAndStartLessons) с параметрами allRemaining, autoAttach. |

### Глобальные события в sidepanel (target: "sidepanel", без привязки к assistantId)

- context_changed — доступность и URL найденной вкладки school.mos.ru (она не обязательно активная).

### События в sidepanel (target: "sidepanel", assistantId: "lessons")

- today_schedule — загруженный список уроков или ошибка (отправляется из lessons.js через MeshCore.sendPanelUpdate).
- progress — обновление таймера, процента, текущего класса и статуса.
- paused — переключение состояния паузы.
- finish / error — завершение прохода (содержит reportId, isStopped, isError, summary).

## 4. Взаимодействие с API МЭШ и авторизация

### Авторизация в Content Script (lessons.js, домен school.mos.ru)

- Запросы выполняются с credentials: "include".
- Токен aupd_token читается из document.cookie и передаётся в заголовке auth-token вместе с x-mes-subsystem: teacherweb.
- После вызова POST /api/ej/acl/v1/sessions в кэшируемый контекст добавляется заголовок profile-id (ID профиля учителя).

### Авторизация в Service Worker (background.js)

- Для запросов к https://school.mos.ru: cookies aupd_token, profile_id, aid, subsystem_id читаются через chrome.cookies.get. Передаются `credentials: "include"` и заголовки `x-mes-subsystem: teacherweb`, `aid`, `x-mes-hostid`, `x-mes-roleid`. Заголовки `Authorization: Bearer <token>` и `profile-id` добавляются только при наличии соответствующих cookies.
- Для запросов к https://uchebnik.mos.ru: используется credentials: "include" без дополнительных кастомных заголовков авторизации.

### Эндпоинты https://school.mos.ru

- POST /api/ej/acl/v1/sessions — получение teacherId (lessons.js).

- GET /api/ej/plan/teacher/v1/schedule_items — расписание учителя на день (lessons.js).
- GET /api/ej/plan/teacher/v1/lesson_plans — КТП группы с модулями, темами и уроками (background.js).
- POST /api/materials/v3/materials/bulk/uuids — получение метаданных материалов по массиву UUID (lessons.js, background.js).

### https://uchebnik.mos.ru

- POST /search/api/v3/materials (credentials: "include") — поиск сценариев урока (aliases: scenario -> lesson, scope: "catalogue", per_page: 15, фильтр по class_level_ids, subject_program_ids, theme_frame_ids).
- URL запуска сценария: `https://uchebnik.mos.ru/composer3/lesson/<id>/management?group_id=...&subject_id=...&teacher_id=...`.

## 5. Алгоритм Smart Pick (pickScenarioForLesson)

1. Прямой сценарий из КТП (ktp_direct): ищет в scripts целевого урока обычный (не thematic) сценарий типа LessonTemplate, ранжирует по scoreKtpCandidate.
2. Поиск по Библиотеке МЭШ (library):
- Ступени параллелей: [classLevel] → [classLevel + 1, classLevel + 2] (не выше 11) → [] (любой класс).
- Режимы запроса на каждой ступени: de+text → de_only → text_only.
- Для de+text и de_only выбирается лучший по wilson_score.
- Для text_only применяется createScenarioTitleMatcher (токены >= 3 символов, стемминг w.length > 5 ? w.slice(0, -2) : w). Строгий отбор требует совпадения латиницы (если есть в запросе), кириллицы (если есть) и ratio >= 0.5. Ранжирование: ratio * 2 + wilson_score.
- Если строгий отбор ничего не нашёл, используется softPool из уже полученных ответов (без дополнительных HTTP-запросов) с оценкой (anyOk ? 1 : 0) + (hasLatinOk ? 0.5 : 0) + wilson_score.
3. Фолбэк по КТП (ktp_fallback): тематический сценарий текущего урока или сценарии соседних уроков в том же модуле КТП.

## 6. Известные ограничения и риски текущей реализации

- Хардкод конфигурации:
- в background.js захардкожены DEFAULT_ACADEMIC_YEAR_ID = "14", DEFAULT_SUBJECT_ID = 33623623 и массив DEFAULT_SUBJECT_PROGRAM_IDS (набор программ информатики);
- в lessons.js отдельно захардкожен academicYearId: 14 в resolveTeacherContext (и значение по умолчанию 14 в fetchTodaySchedule).
- Потеря кэша в MV3: smartPickCache хранится в памяти Service Worker и сбрасывается при его выгрузке.
- Зависимость таймеров от жизненного цикла Service Worker: автозакрытие фоновой вкладки (setTimeout на 15 сек) и секундные тики (setInterval) могут прерываться при усыплении Service Worker.
- Риск искажения completedCount при восстановлении Service Worker: в advanceLessonsQueue цикл пересчёта пропущенных слотов (while (nextIdx < queue.length) при now >= slotEndAt) увеличивает completedCount и nextIdx по прошедшему времени без фактического открытия фоновых вкладок для пропущенных уроков. При длительном сне воркера очередь может завершиться с записью всех уроков как «Проведён» в отчёте, даже если их сценарии не открывались.
- Неполнота отчёта при ошибках подбора: уроки без сформированного launchUrl отсеиваются до старта очереди и не отражаются в итоговом отчёте.
- Отсутствие прикрепления в журнал: прикрепление подобранного сценария к карточке урока в электронном журнале не реализовано (сценарий только открывается в composer3).
