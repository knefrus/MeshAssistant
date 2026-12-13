const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const app = path.join(__dirname, "../app");
const source = fs.readFileSync(path.join(app, "sidepanel.js"), "utf8");

function harness(incognito = false) {
    const tab = { id: 11, windowId: 7, active: true, incognito, status: "complete", url: "https://school.mos.ru/teacher/journal" };
    const updates = [], nodes = {};
    const node = id => nodes[id] ??= {
        addEventListener(type, cb) { this[type] = cb; },
        showModal() { this.open = true; },
        finish(value) { this.returnValue = value; this.open = false; this.close(); }
    };
    const chrome = {
        runtime: { getManifest: () => ({ incognito: "split" }) },
        extension: { inIncognitoContext: incognito },
        tabs: {
            query: async ({ windowId, active }) => active && windowId === 7 ? [{ ...tab }] : [],
            update: async (id, { url }) => updates.push({ id, url })
        }
    };
    const env = vm.createContext({ chrome, currentWindowId: 7, currentIsClassJournal: false,
        document: { getElementById: node } });
    vm.runInContext(fs.readFileSync(path.join(app, "js/subject-context.js"), "utf8"), env);
    const start = source.indexOf("const logoutButton =");
    assert.ok(start >= 0);
    vm.runInContext(source.slice(start, source.indexOf('document.getElementById("openLastReportBtn")', start)), env);
    const click = () => nodes.journalLogout.click({ isTrusted: true });
    return { chrome, tab, nodes, updates, env, click,
        async confirm(change = () => {}, value = "logout") {
            const pending = click();
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(nodes.logoutDialog.open, true);
            assert.equal(updates.length, 0);
            change();
            nodes.logoutDialog.finish(value);
            await pending;
            assert.equal(nodes.journalLogout.disabled, false);
        }
    };
}

test("MA-AUTH-001 single action and NexusUI warning, no direct cookie or network operations", () => {
    const html = fs.readFileSync(path.join(app, "sidepanel.html"), "utf8");
    const card = html.slice(html.indexOf('id="notClassJournalHint"'), html.indexOf('id="journalLinks"'));
    assert.equal(card.match(/<button /g).length, 1);
    assert.match(card, /id="journalLogout"/);
    assert.doesNotMatch(source, /Перед нажатием кнопки откройте меню/);
    assert.match(html, /<dialog id="logoutDialog"[\s\S]*снова войти в МЭШ[\s\S]*связанных сервисов mos\.ru[\s\S]*value="cancel" autofocus/);
    assert.doesNotMatch(html, /aupd_token|restoreConnection|checkConnection|sessionDiagnostic/);
    assert.doesNotMatch(source.slice(source.indexOf("const logoutButton ="), source.indexOf('document.getElementById("openLastReportBtn")')), /cookies|fetch|reload|storage|tabs\.create|scripting|login\.mos\.ru|MenuItemDropdown/);
});

for (const mode of [false, true]) {
    test("confirmed school logout navigates the existing tab exactly once, incognito=" + mode, async () => {
        const h = harness(mode);
        await h.confirm(() => h.click());
        assert.deepEqual(h.updates, [{ id: 11, url: "https://school.mos.ru/v3/auth/logout" }]);
    });
}
for (const patch of [{ id: 12 }, { windowId: 8 }, { incognito: true }, { active: false },
    { status: "loading" }, { pendingUrl: "https://example.org/" }, { url: "https://school.mos.ru/teacher/other" }]) {
    test("logout stops after context change " + Object.keys(patch)[0], async () => {
        const h = harness();
        await h.confirm(() => Object.assign(h.tab, patch));
        assert.deepEqual(h.updates, []);
        assert.match(h.nodes.logoutNotice.textContent, /отменён/);
    });
}
test("cancel and Escape never navigate", async () => {
    for (const value of ["cancel", ""]) {
        const h = harness();
        await h.confirm(undefined, value);
        assert.deepEqual(h.updates, []);
    }
});
test("untrusted click, hidden action or recovered session cannot trigger logout", async () => {
    const h = harness();
    await h.nodes.journalLogout.click({ isTrusted: false });
    h.nodes.logoutAction.hidden = true;
    await h.click();
    assert.ok(!h.nodes.logoutDialog.open);
    h.nodes.logoutAction.hidden = false;
    await h.confirm(() => { h.env.currentIsClassJournal = true; });
    assert.deepEqual(h.updates, []);
});
test("other origin, ambiguous tabs and non-split mode fail closed", async () => {
    const h = harness();
    h.tab.url = "https://school.mos.ru.example.org/teacher/";
    await h.click();
    assert.ok(!h.nodes.logoutDialog.open);
    h.tab.url = "https://school.mos.ru/teacher/";
    h.chrome.runtime.getManifest = () => ({ incognito: "spanning" });
    await h.click();
    assert.ok(!h.nodes.logoutDialog.open);
    h.chrome.runtime.getManifest = () => ({ incognito: "split" });
    h.chrome.tabs.query = async () => [h.tab, h.tab];
    await h.click();
    assert.ok(!h.nodes.logoutDialog.open);
});
test("navigation failure offers manual logout without retry", async () => {
    const h = harness();
    let attempts = 0;
    h.chrome.tabs.update = async () => { attempts++; throw Error(); };
    await h.confirm();
    assert.equal(attempts, 1);
    assert.match(h.nodes.logoutNotice.textContent, /меню профиля/);
});
