const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../app/js/settings.js"), "utf8");

function harness(initial, { incognito = false } = {}) {
    let data = initial;
    let tail = Promise.resolve();
    const storage = {
        async get() { return { settings: structuredClone(data) }; },
        async set({ settings }) {
            await new Promise(resolve => setImmediate(resolve));
            data = structuredClone(settings);
        }
    };
    const locks = {
        request(name, write) {
            assert.equal(name, "meshassistant-settings");
            const next = tail.then(write);
            tail = next.catch(() => {});
            return next;
        }
    };
    function open({ content = false } = {}) {
        const chrome = incognito
            ? {
                extension: { inIncognitoContext: true },
                runtime: {
                    async sendMessage({ action }) {
                        assert.equal(action, "private_settings:read");
                        return { ok: true, settings: structuredClone(data) };
                    }
                },
                storage: { get local() { assert.fail("Private settings must never access storage.local"); } }
            }
            : { storage: { local: storage } };
        return vm.runInNewContext(`${source}\nMeshSettings`, {
            chrome, navigator: { locks }, MeshPrivateStorage: incognito && !content ? storage : undefined
        });
    }
    return { open, data: () => data };
}

test("legacy values are read compatibly and unknown fields survive", async () => {
    const h = harness({ themeMode: "auto", highThreshold: "4.2", autoOpenJournalPanel: false, extra: 7 });
    const settings = await h.open().read();
    assert.equal(settings.themeMode, "mesh");
    assert.equal(settings.highThreshold, 4.2);
    assert.equal(settings.lowThreshold, 2.5);
    assert.equal(settings.autoOpenJournalPanel, false);
    assert.equal(settings.extra, 7);
    assert.equal(h.data().themeMode, "auto");
});

test("concurrent saves from two panels keep independent edits and unknown keys", async () => {
    const h = harness({ themeMode: "mesh", absenceRatio: .335, autoOpenJournalPanel: false, extra: { enabled: true } });
    const first = h.open();
    const second = h.open();
    const firstBaseline = await first.read();
    const secondBaseline = await second.read();
    await Promise.all([
        first.updatePanel({ ...firstBaseline, themeMode: "dark" }, firstBaseline),
        second.updatePanel({ ...secondBaseline, lowThreshold: 2.1 }, secondBaseline)
    ]);
    assert.equal(h.data().themeMode, "dark");
    assert.equal(h.data().lowThreshold, 2.1);
    assert.equal(h.data().absenceRatio, .335);
    assert.equal(h.data().autoOpenJournalPanel, false);
    assert.deepEqual(h.data().extra, { enabled: true });
});

test("explicit panel reset resets panel keys and preserves unrelated preferences", async () => {
    const h = harness({ themeMode: "dark", lowThreshold: -7, autoOpenJournalPanel: false, extra: 7 });
    const settings = h.open();
    assert.equal((await settings.read()).lowThreshold, 1);
    await settings.updatePanel(settings.defaults);
    assert.equal(h.data().themeMode, "mesh");
    assert.equal(h.data().lowThreshold, 2.5);
    assert.equal(h.data().autoOpenJournalPanel, false);
    assert.equal(h.data().extra, 7);
});

test("private settings are shared by independent panels and read by the journal through the worker", async () => {
    const h = harness({}, { incognito: true });
    const a = h.open();
    const b = h.open();
    const defaults = await a.read();
    await Promise.all([
        a.updatePanel({ ...defaults, themeMode: "light" }, defaults),
        b.updatePanel({ ...defaults, lowThreshold: 2.1 }, defaults)
    ]);
    const reopened = await h.open().read();
    assert.equal(reopened.themeMode, "light");
    assert.equal(reopened.lowThreshold, 2.1);
    const journal = await h.open({ content: true }).read();
    assert.equal(journal.themeMode, "light");
    assert.equal(journal.lowThreshold, 2.1);
});

test("reject unordered or invalid thresholds and allow recovery from legacy settings", async () => {
    const h = harness({ highThreshold: 2 });
    const panel = h.open();
    assert.equal(panel.validThresholds(await panel.read()), false);
    for (const highThreshold of [2, 3.5, 6, NaN]) {
        await assert.rejects(panel.updatePanel({ ...panel.defaults, highThreshold }), /Invalid thresholds/);
    }
    assert.equal(h.data().highThreshold, 2);
    await panel.updatePanel({ ...panel.defaults, lowThreshold: 1, highThreshold: 5 });
    assert.equal(panel.validThresholds(await panel.read()), true);
});

test("reject a conflicting threshold edit inside the shared settings lock", async () => {
    const h = harness({});
    const a = h.open();
    const b = h.open();
    const before = await a.read();
    await a.updatePanel({ ...before, highThreshold: 3.8 }, before);
    await assert.rejects(b.updatePanel({ ...before, midThreshold: 4 }, before), /Invalid thresholds/);
    assert.equal((await b.read()).midThreshold, 3.5);
});
