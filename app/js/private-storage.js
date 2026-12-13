(() => {
    "use strict";

    // The extension origin in split incognito uses Chrome's in-memory
    // off-the-record partition. Never open this database in the regular profile.
    let opening;
    const windowIdsKey = "privateWindowIds";
    const isPrivate = () => chrome.extension?.inIncognitoContext === true &&
        chrome.runtime?.getManifest?.()?.incognito === "split";

    function open() {
        opening ??= new Promise((resolve, reject) => {
            const request = indexedDB.open("meshAssistantPrivate", 1);
            request.onupgradeneeded = () => request.result.createObjectStore("work");
            request.onsuccess = () => {
                const db = request.result;
                db.onclose = () => { opening = undefined; };
                resolve(db);
            };
            request.onerror = () => reject(request.error);
        }).catch(error => {
            opening = undefined;
            throw error;
        });
        return opening;
    }

    async function transaction(apply, windowId) {
        if (!isPrivate()) throw new Error("Private storage requires split incognito");
        // Bind panel and report preferences before waiting for another transaction.
        if (windowId === undefined && typeof document !== "undefined") {
            const current = await chrome.windows.getCurrent();
            if (!current?.incognito || !Number.isInteger(current.id)) throw new Error("Missing private window");
            windowId = current.id;
        }
        return navigator.locks.request("meshassistant-private-storage", async () => {
            const windows = await chrome.windows.getAll({ windowTypes: ["normal", "popup"] });
            const live = windows.filter(window => window.incognito === true && Number.isInteger(window.id))
                .map(window => window.id);
            const authorized = live.length > 0 && (windowId === undefined ||
                (Array.isArray(windowId) ? windowId.some(id => live.includes(id)) : live.includes(windowId)));
            const db = await open();
            return new Promise((resolve, reject) => {
                let result;
                const tx = db.transaction("work", "readwrite");
                tx.onabort = () => reject(tx.error || new Error("Private storage transaction aborted"));
                tx.oncomplete = () => {
                    if (authorized || !apply) resolve(result);
                    else reject(new Error("No matching live private window"));
                };
                const store = tx.objectStore("work");
                const previous = store.get(windowIdsKey);
                previous.onsuccess = () => {
                    try {
                        // Chrome may reuse the OTR partition during an immediate reopen.
                        // Carry data forward only if a verified window is still present.
                        if (!previous.result?.some(id => live.includes(id))) store.clear();
                        if (live.length) {
                            store.put(live, windowIdsKey);
                            if (authorized) result = apply?.(store);
                        }
                    } catch (error) {
                        tx.abort();
                        reject(error);
                    }
                };
            });
        });
    }

    if (isPrivate() && typeof document === "undefined") {
        const syncWindows = () => transaction().catch(() => {});
        chrome.windows?.onCreated?.addListener(syncWindows);
        chrome.windows?.onRemoved?.addListener(syncWindows);
    }

    const list = keys => Array.isArray(keys) ? keys : [keys];
    globalThis.MeshPrivateStorage = Object.freeze({
        get: (keys, windowId) => transaction(store => {
            const values = {};
            for (const key of list(keys)) {
                const request = store.get(key);
                request.onsuccess = () => {
                    if (request.result !== undefined) values[key] = request.result;
                };
            }
            return values;
        }, windowId),
        set: (values, windowId) => transaction(store => {
            for (const [key, value] of Object.entries(values)) store.put(value, key);
        }, windowId),
        remove: (keys, windowId) => transaction(store => {
            for (const key of list(keys)) store.delete(key);
        }, windowId)
    });
})();
