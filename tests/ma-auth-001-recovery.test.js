const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const app = path.join(__dirname, "../app");

test("connection failures never offer a forced logout or expose cookie diagnostics", () => {
    const html = fs.readFileSync(path.join(app, "sidepanel.html"), "utf8");
    const panel = fs.readFileSync(path.join(app, "sidepanel.js"), "utf8");
    assert.match(html, /id="teacherSessionMessage"/);
    assert.doesNotMatch(html + panel, /auth\/logout|journalLogout|logoutDialog|sessionDiagnostic|Выйти из МЭШ|диагностику подключения/i);
});

test("session checks do not enumerate or modify cookies", () => {
    for (const file of ["background.js", "sidepanel.js"]) {
        const source = fs.readFileSync(path.join(app, file), "utf8");
        assert.doesNotMatch(source, /chrome\.cookies\??\.(getAll|set|remove)\s*\(/);
    }
});
