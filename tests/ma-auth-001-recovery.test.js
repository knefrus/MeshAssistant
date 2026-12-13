const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const app = path.join(__dirname, "../app");
const source = fs.readFileSync(path.join(app, "sidepanel.js"), "utf8");

function harness(incognito = false) {
    const storeId = incognito ? "1" : "0";
    const tab = { id: 11, windowId: 7, active: true, incognito, status: "complete", url: "https://school.mos.ru/teacher/journal" };
    const cookie = (name, domain, extra = {}) => ({ name, domain, storeId, path: "/", value: "private",
        hostOnly: !domain.startsWith("."), secure: true, httpOnly: true, ...extra });
    const data = [
        cookie("aupd_token", ".mos.ru", { value: "synthetic-token" }), cookie("aid", ".school.mos.ru", { path: "/teacher" }),
        cookie("profile_id", "school.mos.ru"), cookie("theme", "school.mos.ru"),
        cookie("aupd_current_role", ".mos.ru"), cookie("aupd_token", ".mos.ru", { partitionKey: {} }),
        cookie("aupd_token", ".mos.ru", { storeId: incognito ? "0" : "1" })
    ];
    const writes = [], reloads = [], checks = [], nodes = {};
    const node = id => nodes[id] ??= {
        addEventListener(type, cb) { this[type] = cb; },
        showModal() { this.open = true; },
        finish(value) { this.returnValue = value; this.open = false; this.close(); }
    };
    const chrome = {
        runtime: { getManifest: () => ({ incognito: "split" }) },
        extension: { inIncognitoContext: incognito },
        tabs: { query: async () => [{ ...tab }], get: async () => ({ ...tab }), reload: async id => reloads.push(id) },
        cookies: {
            getAllCookieStores: async () => incognito ? [] : [{ id: storeId, tabIds: [11] }],
            getAll: async () => [],
            async get(q) {
                const url = new URL(q.url);
                return structuredClone(data.filter(c => c.name === q.name && c.storeId === (q.storeId ?? storeId) &&
                    !c.partitionKey && url.pathname.startsWith(c.path) &&
                    ["school.mos.ru", ".school.mos.ru", ".mos.ru"].includes(c.domain))
                    .sort((a, b) => b.path.length - a.path.length)[0] ?? null);
            },
            async set(q) {
                writes.push(q);
                assert.equal(q.name, "aupd_token");
                assert.equal(q.domain, ".mos.ru");
                assert.equal(q.path, "/");
                assert.equal(q.expirationDate, 1);
                assert.equal(q.value, "");
                assert.equal(q.url, "https://school.mos.ru/");
                assert.equal(q.storeId, incognito ? undefined : storeId);
                const i = data.findIndex(c => c.storeId === storeId && c.name === q.name && c.path === q.path &&
                    !c.partitionKey && (c.hostOnly ? q.domain === undefined : q.domain === c.domain));
                assert.ok(i >= 0);
                data.splice(i, 1);
            }
        }
    };
    const env = vm.createContext({ chrome, currentWindowId: 7, currentIsClassJournal: false,
        document: { getElementById: node }, requestTeacherSession: async opts => checks.push(opts) });
    vm.runInContext(fs.readFileSync(path.join(app, "js/subject-context.js"), "utf8"), env);
    const start = source.indexOf("const checkConnectionBtn =");
    assert.ok(start >= 0);
    vm.runInContext(source.slice(start, source.indexOf('document.getElementById("openLastReportBtn")', start)), env);
    return { chrome, tab, data, writes, reloads, checks, nodes,
        async recover(confirm = true, change = () => {}) {
            const pending = nodes.restoreConnection.click({ isTrusted: true });
            await new Promise(resolve => setImmediate(resolve));
            if (nodes.restoreDialog.open) {
                change();
                nodes.restoreDialog.finish(confirm ? "restore" : "cancel");
            }
            await pending;
        }
    };
}

test("MA-AUTH-001 check, cancellation and synthetic click never modify cookies", async () => {
    const h = harness();
    await h.nodes.checkConnection.click();
    assert.equal(h.checks.length, 1);
    await h.nodes.restoreConnection.click({ isTrusted: false });
    await h.recover(false);
    assert.deepEqual(h.writes, []);
    assert.deepEqual(h.reloads, []);
});

for (const mode of [false, true]) {
    test("MA-AUTH-001 confirmed cleanup isolates domain, path, partitions and store, private=" + mode, async () => {
        const h = harness(mode);
        const keep = structuredClone(h.data.slice(1));
        await h.recover();
        assert.equal(h.writes.length, 1);
        assert.deepEqual(h.data, keep);
        assert.deepEqual(h.reloads, []);
    });
}

test("MA-AUTH-001 rejects ambiguous store, changed tab, mode or session, and no eligible cookies", async () => {
    for (const change of [
        h => { h.chrome.cookies.getAllCookieStores = async () => []; },
        h => { h.chrome.cookies.getAllCookieStores = async () => [{ id: "0", tabIds: [11] }, { id: "1", tabIds: [11] }]; },
        h => { h.tab.id++; }, h => { h.tab.incognito = true; },
        h => { h.tab.url = "https://other.mos.ru/"; },
        h => { h.data[0].value = "changed"; },
        h => { h.data[0].domain = ".school.mos.ru"; h.data[0].hostOnly = false; },
        h => { h.data[0].path = "/teacher"; },
        h => { h.data.splice(0, 2); }
    ]) {
        const h = harness();
        await h.recover(true, () => change(h));
        assert.deepEqual(h.writes, []);
        assert.deepEqual(h.reloads, []);
    }
});

test("MA-AUTH-001 incomplete expiry never signals success or reloads", async () => {
    const h = harness();
    h.chrome.cookies.set = async () => {};
    await h.recover();
    assert.deepEqual(h.reloads, []);
    assert.doesNotMatch(h.nodes.connectionNotice.textContent, /private|успешно/);
});

test("MA-AUTH-001 successful token removal prompts for a manual reload only", async () => {
    for (const mode of [true, false]) {
        const h = harness(mode);
        h.data.splice(3);
        h.data.splice(1, 1);
        await h.recover();
        assert.deepEqual(h.data.map(c => c.name), ["profile_id"]);
        assert.match(h.nodes.connectionNotice.textContent, /F5.*или.*кнопку.*браузер/);
        assert.deepEqual(h.reloads, []);
    }
});

test("MA-AUTH-001 unrelated cookies alone never cause a write or reload", async () => {
    const h = harness();
    h.data.splice(0, 2);
    await h.recover();
    assert.equal(h.writes.length, 0);
    assert.deepEqual(h.reloads, []);
    assert.match(h.nodes.connectionNotice.textContent, /aupd_token/);
});

test("MA-AUTH-001 wrong store response, foreign tab and unfinished load cannot reach confirmation", async () => {
    for (const change of [
        h => { const get = h.chrome.cookies.get; h.chrome.cookies.get = async q =>
            q.name === "aupd_token" ? { ...h.data[0], storeId: "other" } : get(q); },
        h => { h.data[0].domain = "school.mos.ru"; h.data[0].hostOnly = true; },
        h => { h.data.unshift({ ...h.data[0], path: "/teacher" }); },
        h => { h.data[0].partitionKey = {}; },
        h => { h.data[0].hostOnly = true; },
        h => { h.tab.windowId = 8; },
        h => { h.tab.active = false; },
        h => { h.tab.status = "loading"; },
        h => { h.tab.url = "https://school.mos.ru.example.org/teacher/journal"; }
    ]) {
        const h = harness();
        change(h);
        await h.recover();
        assert.equal(h.nodes.restoreDialog.open, undefined);
        assert.equal(h.writes.length, 0);
        assert.deepEqual(h.reloads, []);
    }
});

test("MA-AUTH-001 navigation after expiry prevents reload", async () => {
    const h = harness();
    const set = h.chrome.cookies.set;
    h.chrome.cookies.set = async q => { await set(q); h.tab.id++; };
    await h.recover();
    assert.equal(h.writes.length, 1);
    assert.deepEqual(h.reloads, []);
    assert.match(h.nodes.connectionNotice.textContent, /прервано/);
});

test("MA-AUTH-001 only the shared aupd_token expires even if getAll is unavailable", async () => {
    const h = harness();
    h.chrome.cookies.getAll = async () => { throw Error("not available"); };
    h.data.splice(2, 1); // No profile_id is needed to recover.
    await h.recover();
    assert.equal(h.writes.length, 1);
    assert.equal(h.writes[0].domain, ".mos.ru");
    assert.deepEqual(h.reloads, []);
});

test("MA-AUTH-001 a newly visible local token is never removed or retried", async () => {
    const h = harness();
    const local = { ...h.data[0], domain: "school.mos.ru", hostOnly: true };
    h.data.push(local);
    await h.recover();
    assert.equal(h.writes.length, 1);
    assert.ok(h.data.includes(local));
    assert.deepEqual(h.reloads, []);
});

test("MA-AUTH-001 switching tabs during the final cookie read aborts before expiry", async () => {
    const h = harness();
    const get = h.chrome.cookies.get;
    await h.recover(true, () => {
        h.chrome.cookies.get = async q => {
            if (q.name === "aupd_token") h.tab.active = false;
            return get(q);
        };
    });
    assert.equal(h.writes.length, 0);
    assert.deepEqual(h.reloads, []);
});

test("MA-AUTH-001 changed private token during confirmation requires a new decision", async () => {
    const h = harness(true);
    await h.recover(true, () => { h.data[0].value = "new-synthetic-token"; });
    assert.equal(h.writes.length, 0);
    assert.deepEqual(h.reloads, []);
    assert.doesNotMatch(h.nodes.connectionNotice.textContent, /synthetic-token/);
});

test("MA-AUTH-001 dialog discloses shared sign-out and defaults to cancellation", () => {
    const html = fs.readFileSync(path.join(app, "sidepanel.html"), "utf8");
    assert.doesNotMatch(html, /reloadJournalOnce|Обновить вкладку журнала/);
    assert.match(html, /id="reloginHint"[\s\S]*?Добро пожаловать!/);
    const dialog = html.match(/<dialog id="restoreDialog"[\s\S]*?<\/dialog>/)[0];
    assert.match(dialog, /общую cookie авторизации.*mos\.ru/);
    assert.match(dialog, /повторный вход.*связанн/);
    assert.match(dialog, /value="cancel" autofocus/);
    assert.match(dialog, /value="restore">Удалить aupd_token<\/button>/);
});
