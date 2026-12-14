// Minimal IndexedDB wrapper. Stores:
//   tabs     { id, tabId, windowId, url, title, domain, favIconUrl, createdAt, lastLoadedAt,
//              lastActivatedAt, activationCount, projectId, status: open|parked|closed, closedAt }
//   timelog  { day, url, domain, projectId, title, activeMs }   key [day, url]
//   projects { id, name, color, createdAt, lastActiveAt, archived, source: ai|manual, groups: { [windowId]: groupId } }
//   embeddings { text, vec: Float32Array }   cache of model output
//   feedback { url, prefix, projectId|null, at }   user corrections

const DB_NAME = "tabdoc"; // kept from the old name so existing data survives the rename
const VERSION = 2;
let dbPromise;

function open() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      if (e.oldVersion < 1) {
        const tabs = db.createObjectStore("tabs", { keyPath: "id" });
        tabs.createIndex("tabId", "tabId");
        tabs.createIndex("status", "status");
        const log = db.createObjectStore("timelog", { keyPath: ["day", "url"] });
        log.createIndex("day", "day");
      }
      if (e.oldVersion < 2) {
        db.createObjectStore("projects", { keyPath: "id" });
        db.createObjectStore("embeddings", { keyPath: "text" });
        db.createObjectStore("feedback", { keyPath: "url" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
    // An older copy of cleantabs still holds the database open (extension updated but not reloaded).
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error("cleantabs was updated but an old copy is still running. Open the extensions page and click reload on cleantabs."));
    };
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = "readonly") {
  return (await open()).transaction(name, mode).objectStore(name);
}

export const db = {
  async get(name, key) {
    return wrap((await store(name)).get(key));
  },
  async put(name, value) {
    return wrap((await store(name, "readwrite")).put(value));
  },
  async delete(name, key) {
    return wrap((await store(name, "readwrite")).delete(key));
  },
  async all(name) {
    return wrap((await store(name)).getAll());
  },
  async byIndex(name, index, value) {
    return wrap((await store(name)).index(index).getAll(value));
  },
  /** Read-modify-write in one transaction. fn(old) returns the new value (or undefined to skip). */
  async update(name, key, fn) {
    const s = await store(name, "readwrite");
    const old = await wrap(s.get(key));
    const next = fn(old);
    if (next !== undefined) await wrap(s.put(next));
    return next;
  },
  async timelogRange(fromDay, toDay) {
    const s = await store("timelog");
    return wrap(s.index("day").getAll(IDBKeyRange.bound(fromDay, toDay)));
  },
};

export async function openRecordForTab(tabId) {
  const recs = await db.byIndex("tabs", "tabId", tabId);
  return recs.find((r) => r.status === "open");
}

export function newId() {
  return crypto.randomUUID();
}
