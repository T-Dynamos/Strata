// Chats are private to this browser origin. Keep the existing "strata"/"chats" format. Revision markers are optional on
// old records. A shared tab may append, rename or delete while this tab is open, so check the marker inside each write.
"use strict";
(function (root) {
  function createChatStore({indexedDB: idb, onProblem = () => {}, onChange = () => {}} = {}) {
    let db = null, opening, remote = false, remoteRows = null, remoteQueue = Promise.resolve(), events = null;
    const clientId = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    const revisions = new Map();
    const useRemoteProbe = idb === undefined && typeof root.fetch === "function" && typeof root.location === "object";
    function connectEvents() {
      if (events || typeof root.EventSource !== "function") return;
      try {
        events = new root.EventSource("local-chats/events");
        events.onmessage = (e) => {
          let ev;
          try { ev = JSON.parse(e.data); } catch { return; }
          if (!ev || !ev.id || ev.clientId === clientId) return;
          if (ev.event === "saved" && ev._rev) revisions.set(ev.id, ev._rev);
          if (ev.event === "deleted") revisions.delete(ev.id);
          try { onChange(ev); } catch {}
        };
      } catch {}
    }
    function authHeaders(json = false) {
      const h = json ? {"Content-Type": "application/json"} : {};
      try { if (typeof root.headers === "function") return root.headers(json); } catch {}
      return h;
    }
    async function probeRemote() {
      if (!useRemoteProbe) return false;
      try {
        const r = await root.fetch("local-chats", {headers: authHeaders(false)});
        if (!r.ok) return false;
        const j = await r.json();
        if (!j || !j.enabled) return false;
        remoteRows = Array.isArray(j.chats) ? j.chats : [];
        return true;
      } catch {
        return false;
      }
    }
    function open() {
      return new Promise((resolve) => {
        let r, blocked = false;
        // Even accessing the property can throw in a storage-restricted browser.
        try { r = (idb === undefined ? root.indexedDB : idb).open("strata", 1); }
        catch { resolve(null); return; }
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains("chats")) d.createObjectStore("chats", {keyPath: "id"});
        };
        r.onsuccess = () => {
          const d = r.result;
          if (blocked || !d.objectStoreNames.contains("chats")) { d.close(); resolve(null); return; }
          d.onversionchange = () => { d.close(); db = null; onProblem("memory"); };
          resolve(d);
        };
        r.onerror = () => resolve(null);
        r.onblocked = () => { blocked = true; resolve(null); };
      });
    }
    function start() {
      if (!opening) opening = probeRemote().then((ok) => {
        if (ok) { remote = true; connectEvents(); return true; }
        return open().then((d) => {
          db = d;
          if (!db) onProblem("memory");
          return !!db;
        });
      });
      return opening;
    }
    function all() {
      if (remote) {
        const cached = remoteRows;
        remoteRows = null;
        if (cached) {
          for (const c of cached) revisions.set(c.id, c._rev ?? null);
          return Promise.resolve(cached);
        }
        return root.fetch("local-chats", {headers: authHeaders(false)})
          .then((r) => (r.ok ? r.json() : {chats: []}))
          .then((j) => {
            const rows = Array.isArray(j?.chats) ? j.chats : [];
            for (const c of rows) revisions.set(c.id, c._rev ?? null);
            return rows;
          })
          .catch(() => { onProblem("memory"); return []; });
      }
      return new Promise((resolve) => {
        if (!db) { resolve([]); return; }
        // Never treat a failed read as an empty database ready to import into.
        const failed = () => { if (db) db.close(); db = null; onProblem("memory"); resolve([]); };
        try {
          const req = db.transaction("chats", "readonly").objectStore("chats").getAll();
          req.onsuccess = () => {
            const rows = req.result || [];
            for (const c of rows) revisions.set(c.id, c._rev ?? null);
            resolve(rows);
          };
          req.onerror = req.transaction.onabort = failed;
        } catch { failed(); }
      });
    }
    // Read and write in the same serialized transaction. Only advance the local marker at commit, never on a failed
    // request. A deleted record cannot be recreated from a stale tab. A deliberate Undo in the deleting tab may add it.
    function write(id, chat, restore = false, strict = false) {
      if (remote) {
        const run = () => {
          const rev = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
          const url = chat ? "local-chats/save" : "local-chats/delete";
          const body = chat
            ? {chat, restore, rev, clientId, ...(revisions.has(id) ? {expected_rev: revisions.get(id)} : {expected_rev: null})}
            : {id, clientId};
          return root.fetch(url, {method: "POST", headers: authHeaders(true), body: JSON.stringify(body)})
            .then(async (r) => {
              if (r.status === 409) { onProblem("conflict", id); return false; }
              if (!r.ok) { onProblem("failed", id); return false; }
              if (chat) {
                let j = {};
                try { j = await r.json(); } catch {}
                revisions.set(id, j._rev || rev);
              } else {
                revisions.delete(id);
              }
              return true;
            })
            .catch(() => { onProblem("failed", id); return false; });
        };
        const p = remoteQueue.then(run, run);
        remoteQueue = p.then(() => undefined, () => undefined);
        return p;
      }
      if (!db) return Promise.resolve(true); // the visible list is memory-only
      return new Promise((resolve) => {
        let t, problem, conflict = false;
        const rev = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
        const fail = (error) => { onProblem(error?.name === "QuotaExceededError" ? "quota" : "failed", id); resolve(false); };
        try {
          t = strict ? db.transaction("chats", "readwrite", {durability:"strict"}) : db.transaction("chats", "readwrite");
          t.onabort = () => {
            if (restore && t.error?.name === "ConstraintError") { onProblem("conflict", id); resolve(false); }
            else fail(problem || t.error);
          };
          t.oncomplete = () => {
            if (conflict) { onProblem("conflict", id); resolve(false); return; }
            if (chat) revisions.set(id, rev); else revisions.delete(id);
            resolve(true);
          };
          const records = t.objectStore("chats");
          if (restore) {
            // Undo follows our committed deletion. Queue the whole write before the page can reload.
            // add() checks absence atomically, so a newer record in another tab cannot be overwritten.
            records.add({...chat, _rev: rev});
            t.commit?.();
            return;
          }
          const read = records.get(id);
          read.onsuccess = () => {
            const current = read.result;
            if ((current ? current._rev ?? null : undefined) !== revisions.get(id)) { conflict = true; return; }
            try {
              if (chat) records.put({...chat, _rev: rev}); else records.delete(id);
            } catch (e) { problem = e; t.abort(); }
          };
        } catch (e) {
          if (t) { problem = e; t.abort(); }
          else fail(e);
        }
      });
    }
    // Look up only the record that conflicted. Do not refresh other
    // revision markers behind the corresponding in-memory transcripts.
    function current(id) {
      if (remote) {
        return root.fetch("local-chats/" + encodeURIComponent(id), {headers: authHeaders(false)})
          .then((r) => {
            if (r.status === 404) return undefined;
            if (!r.ok) throw Error("Unavailable");
            return r.json();
          });
      }
      return new Promise((resolve,reject) => {
        if (!db) return reject(Error("Unavailable"));
        const req = db.transaction("chats").objectStore("chats").get(id);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return {start, all, current, put: (chat, strict) => write(chat.id, chat, false, strict), restore: (chat) => write(chat.id, chat, true), remove: (id) => write(id, null),
            get usable() { return remote || !!db; }, get isRemote() { return remote; }};
  }
  const api = {createChatStore};
  root.StrataChatStore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
