const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../app/js/private-storage.js"), "utf8");

function harness(initialWindows, beforeComplete = () => {}) {
    // Keep the database backing even after the last window closes, as observed
    // when Chrome briefly reuses an off-the-record partition.
    const data = new Map();
    let windows = initialWindows;
    let lock = Promise.resolve();
    function openContext(incognito = true, documentWindow) {
        const listeners = [];
        const storage = vm.runInNewContext(source + "\nMeshPrivateStorage", {
            document: documentWindow ? {} : undefined,
            chrome: {
                extension: { inIncognitoContext: incognito },
                runtime: { getManifest: () => ({ incognito: "split" }) },
                windows: {
                    getCurrent: async () => documentWindow,
                    getAll: async () => windows,
                    onCreated: { addListener: fn => listeners.push(fn) },
                    onRemoved: { addListener: fn => listeners.push(fn) }
                }
            },
            navigator: {
                locks: {
                    request(_name, fn) {
                        const next = lock.then(fn);
                        lock = next.catch(() => {});
                        return next;
                    }
                }
            },
            indexedDB: {
                open() {
                    const request = {};
                    const db = {
                        transaction() {
                            const tx = {
                                objectStore: () => ({
                                    get(key) {
                                        const result = {};
                                        queueMicrotask(() => {
                                            result.result = structuredClone(data.get(key));
                                            result.onsuccess();
                                        });
                                        return result;
                                    },
                                    put: (value, key) => data.set(key, structuredClone(value)),
                                    delete: key => data.delete(key),
                                    clear: () => data.clear()
                                })
                            };
                            setImmediate(() => { beforeComplete(); tx.oncomplete(); });
                            return tx;
                        }
                    };
                    queueMicrotask(() => { request.result = db; request.onsuccess(); });
                    return request;
                }
            }
        });
        return { storage, sync: () => Promise.all(listeners.map(fn => fn())) };
    }
    return { openContext, setWindows: value => { windows = value; } };
}

const privateWindow = id => ({ id, incognito: true });

test("overlapping windows and concurrent init retain history, but a reused partition starts empty", async () => {
    const browser = harness([privateWindow(1)]);
    const first = browser.openContext();
    await first.storage.set({ reportHistory: ["synthetic report"] });
    browser.setWindows([privateWindow(1), privateWindow(2)]);
    await first.sync();
    browser.setWindows([privateWindow(2)]);
    const resumed = browser.openContext();
    const [report] = await Promise.all([
        resumed.storage.get("reportHistory"),
        resumed.storage.set({ settings: { themeMode: "light" } })
    ]);
    assert.deepEqual(report.reportHistory, ["synthetic report"]);
    assert.deepEqual((await resumed.storage.get("settings")).settings, { themeMode: "light" });

    // Simulate the worst ordering: no removal event before the next request.
    browser.setWindows([{ id: 2, incognito: false }, privateWindow(3)]);
    const reopened = browser.openContext();
    const [history] = await Promise.all([
        reopened.storage.get(["reportHistory", "settings"]),
        reopened.storage.set({ reportHistory: ["new session"] })
    ]);
    assert.deepEqual(Object.keys(history), []);
    assert.deepEqual((await reopened.storage.get("reportHistory")).reportHistory, ["new session"]);
    await assert.rejects(resumed.storage.set({ reportHistory: ["late old write"] }, 2), /matching live private window/);
    await assert.rejects(resumed.storage.get("reportHistory", 2), /matching live private window/);
    assert.deepEqual((await reopened.storage.get("reportHistory", 3)).reportHistory, ["new session"]);
    await assert.rejects(browser.openContext(false).storage.get("reportHistory"), /split incognito/);
});

test("a replacement window queued before commit cannot see the previous report", async () => {
    let read;
    const browser = harness([privateWindow(1)], () => {
        if (read) return;
        browser.setWindows([privateWindow(2)]);
        read = browser.openContext().storage.get("reportHistory", 2);
    });
    await browser.openContext().storage.set({ reportHistory: ["late"] }, 1);
    assert.deepEqual(Object.keys(await read), []);
});

test("a panel write queued before a window replacement cannot seed new preferences", async () => {
    const browser = harness([privateWindow(1)]);
    const panel = browser.openContext(true, privateWindow(1));
    const pending = panel.storage.set({ settings: { themeMode: "dark" } });
    browser.setWindows([privateWindow(2)]);
    await assert.rejects(pending, /matching live private window/);
    assert.deepEqual(Object.keys(await browser.openContext().storage.get("settings", 2)), []);
});

test("maintenance can follow an overlapping window but cannot overwrite or remove new data", async () => {
    const browser = harness([privateWindow(1), privateWindow(2)]);
    const { storage } = browser.openContext();
    await storage.set({ pending: [1, 2] }, 1);
    const { privateWindowIds } = await storage.get(["pending", "privateWindowIds"]);
    browser.setWindows([privateWindow(2)]);
    await storage.set({ pending: [2] }, privateWindowIds);
    assert.deepEqual((await storage.get("pending", 2)).pending, [2]);
    browser.setWindows([privateWindow(3)]);
    await storage.set({ pending: [3] }, 3);
    await assert.rejects(storage.set({ pending: [2] }, privateWindowIds), /matching live/);
    await assert.rejects(storage.remove("pending", privateWindowIds), /matching live/);
    assert.deepEqual((await storage.get("pending", 3)).pending, [3]);
});
