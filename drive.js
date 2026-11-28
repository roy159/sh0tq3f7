// Drive recorder engine: record → 8 MiB pieces → phone backup (OPFS) → Drive → delete from phone.
// Same logic as the tested MeetRec app, packaged as a module with UI hooks.
const Drive = (() => {
  const SCOPES = "https://www.googleapis.com/auth/drive.file";
  const KB256 = 256 * 1024;
  const CHUNK = Math.max(1, Math.round((+new URLSearchParams(location.search).get("chunkKB") || 8192) / 256)) * KB256;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const hooks = { status() {}, stats() {}, link() {}, needAuth() {}, authed() {}, pending() {} };
  let cfg = { clientId: "", folder: "Soulora Sessions", allowedEmail: "" };

  // ---------- auth ----------
  let tokenClient = null, accessToken = null, tokenExpiry = 0, authWaiters = [];
  function initAuth() {
    if (!window.google?.accounts?.oauth2) { setTimeout(initAuth, 500); return; }
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: cfg.clientId, scope: SCOPES,
      callback: async resp => {
        if (resp.error) { hooks.status("Google sign in failed: " + resp.error); return; }
        const tok = resp.access_token;
        let email = "";
        try { email = (await (await fetch("https://www.googleapis.com/drive/v3/about?fields=user", { headers: { Authorization: "Bearer " + tok } })).json()).user?.emailAddress || ""; } catch {}
        // Email lock: any Google account other than the coach's is signed out immediately
        if (cfg.allowedEmail && email.toLowerCase() !== cfg.allowedEmail.toLowerCase()) {
          try { google.accounts.oauth2.revoke(tok, () => {}); } catch {}
          hooks.status("This Google account is not allowed to save recordings.");
          return;
        }
        accessToken = tok;
        tokenExpiry = Date.now() + (resp.expires_in - 120) * 1000;
        authWaiters.forEach(f => f()); authWaiters = [];
        hooks.authed(email);
        kickAll();
      }
    });
  }
  const tokenValid = () => accessToken && Date.now() < tokenExpiry;
  const authH = () => tokenValid() ? { Authorization: "Bearer " + accessToken } : {};
  function signIn() { tokenClient?.requestAccessToken({ prompt: accessToken ? "" : "consent" }); }
  function waitForAuth() {
    if (tokenValid()) return Promise.resolve();
    hooks.needAuth(!!accessToken);
    return new Promise(r => authWaiters.push(r));
  }
  setInterval(() => { if (recorder?.state === "recording" && accessToken && Date.now() > tokenExpiry - 5 * 60000) { hooks.needAuth(true); navigator.vibrate?.(200); } }, 30000);

  // ---------- network ----------
  let onlineWaiters = [];
  window.addEventListener("online", () => { onlineWaiters.forEach(f => f()); onlineWaiters = []; kickAll(); });
  const waitOnline = () => navigator.onLine ? Promise.resolve() : new Promise(r => onlineWaiters.push(r));

  // ---------- phone backup (OPFS, RAM fallback) ----------
  let root = null, opfsOK = false;
  const mem = {};
  const segName = off => String(off).padStart(13, "0") + ".seg";
  const dir = id => root.getDirectoryHandle("rec_" + id, { create: true });
  async function putSeg(job, off, blob) {
    if (opfsOK) {
      try { const w = await (await (await dir(job.id)).getFileHandle(segName(off), { create: true })).createWritable(); await w.write(blob); await w.close(); return; }
      catch (e) { console.warn("OPFS write failed, RAM fallback", e); }
    }
    (mem[job.id] ??= new Map()).set(off, blob);
  }
  async function listSegs(job) {
    const out = [];
    if (opfsOK) try { for await (const [n, h] of (await dir(job.id)).entries()) if (n.endsWith(".seg")) out.push({ off: +n.slice(0, -4), size: (await h.getFile()).size }); } catch {}
    for (const [off, b] of mem[job.id] || []) out.push({ off, size: b.size });
    return out.sort((a, b) => a.off - b.off);
  }
  async function getSeg(job, off) { return mem[job.id]?.get(off) || (await (await dir(job.id)).getFileHandle(segName(off))).getFile(); }
  async function delSeg(job, off) { if (mem[job.id]?.delete(off)) return; try { await (await dir(job.id)).removeEntry(segName(off)); } catch {} }
  const loadJobs = () => { try { return JSON.parse(localStorage.getItem("soulora_jobs") || "{}"); } catch { return {}; } };
  function saveJob(job) { const all = loadJobs(); const { busy, again, ...p } = job; all[job.id] = p; localStorage.setItem("soulora_jobs", JSON.stringify(all)); }
  async function delJob(job) {
    delete mem[job.id];
    if (opfsOK) try { await root.removeEntry("rec_" + job.id, { recursive: true }); } catch {}
    const all = loadJobs(); delete all[job.id]; localStorage.setItem("soulora_jobs", JSON.stringify(all));
  }

  // ---------- Drive API ----------
  async function driveFetch(url, opts = {}) {
    for (;;) {
      await waitOnline(); await waitForAuth();
      try {
        const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), ...authH() } });
        if (r.status === 401) { tokenExpiry = 0; continue; }
        return r;
      } catch { await sleep(3000); }
    }
  }
  async function folderId() {
    const q = encodeURIComponent(`name='${cfg.folder}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const j = await (await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`)).json();
    if (j.files?.length) return j.files[0].id;
    return (await (await driveFetch("https://www.googleapis.com/drive/v3/files?fields=id", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: cfg.folder, mimeType: "application/vnd.google-apps.folder" }) })).json()).id;
  }
  async function startSession(job) {
    const r = await driveFetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink", {
      method: "POST", headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": job.mime },
      body: JSON.stringify({ name: job.name, mimeType: job.mime, parents: [await folderId()] }) });
    if (!r.ok) throw new Error("Could not start upload: " + r.status);
    return r.headers.get("Location");
  }
  async function sendChunk(job, blob, start, total) {
    const end = start + blob.size - 1;
    const range = total == null ? `bytes ${start}-${end}/*` : blob.size === 0 ? `bytes */${total}` : `bytes ${start}-${end}/${total}`;
    let wait = 1000;
    for (;;) {
      const r = await driveFetch(job.sessionUrl, { method: "PUT", headers: { "Content-Range": range }, body: blob });
      if (r.status === 308 && total == null) return "more";
      if (r.ok && total != null) return r.json();
      if (r.status === 404 || r.status === 410) return "expired";
      if (r.status < 500 && r.status !== 429) throw new Error("Upload rejected: " + r.status);
      await sleep(wait); wait = Math.min(wait * 2, 15000);
    }
  }
  async function makePublic(file) {
    await driveFetch(`https://www.googleapis.com/drive/v3/files/${file.id}/permissions`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role: "reader", type: "anyone" }) });
    return file.webViewLink || `https://drive.google.com/file/d/${file.id}/view`;
  }

  // ---------- uploader ----------
  const jobs = {};
  async function uploadLoop(job) {
    if (job.busy) { job.again = true; return; }
    job.busy = true; job.again = false;
    try {
      for (;;) {
        let segs = await listSegs(job);
        for (const s of segs.filter(s => s.off < job.uploaded)) await delSeg(job, s.off);
        segs = segs.filter(s => s.off >= job.uploaded);
        if (!segs.length) break;
        const s = segs[0];
        const final = job.finalOff != null ? s.off === job.finalOff : (job.ended && segs.length === 1);
        if (!final && s.size % KB256 !== 0) break;
        if (!job.sessionUrl) { job.sessionUrl = await startSession(job); saveJob(job); }
        const res = await sendChunk(job, await getSeg(job, s.off), s.off, final ? s.off + s.size : null);
        if (res === "expired") {
          if (job.uploaded === 0) { job.sessionUrl = null; saveJob(job); continue; }
          throw new Error("Drive upload session expired (older than 7 days). Backup kept on phone.");
        }
        job.uploaded = s.off + s.size; saveJob(job);
        await delSeg(job, s.off);
        stats();
        if (final) {
          const link = await makePublic(res);
          await delJob(job); delete jobs[job.id];
          hooks.link(link, job.name);
          hooks.status("Recording saved in Drive. Backup deleted from phone.");
          break;
        }
      }
    } catch (e) { hooks.status("Upload problem: " + e.message); }
    finally {
      job.busy = false; stats(); hooks.pending(pendingList());
      if (job.again && jobs[job.id]) uploadLoop(job);
    }
  }
  function kickAll() { Object.values(jobs).forEach(uploadLoop); }
  function stats() {
    let waiting = 0, up = 0;
    for (const j of Object.values(jobs)) { waiting += j.written - j.uploaded + (j === cur ? ram.size : 0); up += j.uploaded; }
    hooks.stats({ inDrive: up, onPhone: Math.max(0, waiting), active: Object.keys(jobs).length > 0 });
  }
  const pendingList = () => Object.values(loadJobs()).filter(j => !cur || j.id !== cur.id);

  // ---------- recorder ----------
  let recorder = null, cur = null, ram = new Blob([]), chain = Promise.resolve();
  function queueSeg(job, blob) {
    const off = job.written; job.written += blob.size;
    chain = chain.then(async () => { await putSeg(job, off, blob); saveJob(job); uploadLoop(job); stats(); });
    return chain;
  }
  function pickMime(audioOnly) {
    const l = audioOnly ? ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"] : ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm", "video/mp4"];
    return l.find(t => MediaRecorder.isTypeSupported(t)) || "";
  }
  function start(stream, baseName, { bitrate = 1_500_000 } = {}) {
    const audioOnly = !stream.getVideoTracks().length;
    const mime = pickMime(audioOnly);
    const ext = mime.includes("mp4") ? (audioOnly ? "m4a" : "mp4") : "webm";
    cur = { id: Date.now().toString(36), name: baseName + "." + ext, mime: (mime || "video/webm").split(";")[0],
            sessionUrl: null, written: 0, uploaded: 0, ended: false, busy: false };
    jobs[cur.id] = cur; saveJob(cur); ram = new Blob([]);
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: bitrate } : undefined);
    recorder.ondataavailable = e => {
      if (!e.data.size) return;
      ram = new Blob([ram, e.data]);
      while (ram.size >= CHUNK) { queueSeg(cur, ram.slice(0, CHUNK)); ram = ram.slice(CHUNK); }
    };
    return new Promise(resolveStop => {
      recorder.onstop = async () => {
        const job = cur;
        job.finalOff = job.written; job.ended = true;
        await queueSeg(job, ram); ram = new Blob([]); saveJob(job);
        recorder = null; cur = null;
        hooks.status(navigator.onLine ? "Finishing upload…" : "Saved on phone. Uploads when internet is back.");
        uploadLoop(job); resolveStop();
      };
      recorder.start(2000);
      if (!tokenValid()) waitForAuth();
    });
  }
  function stop() { recorder?.stop(); }
  const isRecording = () => recorder?.state === "recording";

  async function exportJob(j) {
    const parts = []; for (const s of await listSegs(j)) parts.push(await getSeg(j, s.off));
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(parts, { type: j.mime }));
    a.download = (j.uploaded ? "PART_" : "") + j.name; a.click();
  }
  function resumeJob(j) { const job = jobs[j.id] ??= { ...j, busy: false }; job.ended = true; saveJob(job); uploadLoop(job); }
  async function discardJob(j) { delete jobs[j.id]; await delJob(j); hooks.pending(pendingList()); }

  async function init(options, h) {
    cfg = { ...cfg, ...options }; Object.assign(hooks, h);
    try { root = await navigator.storage.getDirectory(); opfsOK = true; } catch {}
    try { await navigator.storage.persist?.(); } catch {}
    initAuth();
    for (const j of Object.values(loadJobs())) {           // resume leftovers after crash
      const job = jobs[j.id] = { ...j, busy: false }; job.ended = true;
      if (job.finalOff != null && !(await listSegs(job)).some(s => s.off === job.finalOff)) job.finalOff = null;
      saveJob(job); uploadLoop(job);
    }
    hooks.pending(pendingList()); stats();
  }

  return { init, signIn, start, stop, isRecording, exportJob, resumeJob, discardJob, tokenValid: () => tokenValid() };
})();
