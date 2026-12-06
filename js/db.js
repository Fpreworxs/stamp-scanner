// Minimal promise wrapper around IndexedDB: one object store "stamps" keyed by id.
const DB_NAME = 'stamp-scanner', STORE = 'stamps';
let dbp;
function open() {
  return (dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}
async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const res = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(res?.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}
export const dbAll = () => tx('readonly', (s) => s.getAll());
export const dbPut = (rec) => tx('readwrite', (s) => s.put(rec));
export const dbDelete = (id) => tx('readwrite', (s) => s.delete(id));
export const dbPutMany = (recs) => tx('readwrite', (s) => { recs.forEach((r) => s.put(r)); });
