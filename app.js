// =====================================================================
// SOULORA · settings you may edit
// =====================================================================
const CONFIG = {
  coach: {
    name: "Mithila Roy",
    title: "Past Life Regression Coach",
    about: [
      "Mithila gently guides you into deep relaxation, where the busy mind becomes quiet and inner memories, feelings and insights can surface on their own.",
      "Each session is a safe and loving space to heal, find balance and grow."
    ],
    location: "Khulna, Bangladesh · Online sessions",
    whatsapp: "+880 1717 222 077"
  },
  // YouTube music the coach can stream to everyone (official YouTube player). start/end in seconds, 0 = whole video
  music: [
    { id: "yc215holBoQ", title: "Om Namah Shivaya", by: "RAJ KUMAR MISHRA", start: 0, end: 0 },
    { id: "xvNhyy820zs", title: "Om Namah Shivaya Chant 108 Times (432Hz)", by: "Reel Ai Devotional", start: 0, end: 0 },
    { id: "V45a1buQKxo", title: "7 Chakra Bija Mantras", by: "FITSRI", start: 0, end: 0 }
  ],
  googleClientId: "194800629316-at3086hounq1fli99ve2mj1b13tbddld.apps.googleusercontent.com",   // Google Cloud → Credentials (public by design)
  coachEmail: "",            // only this Google account may save recordings, e.g. "mithila@gmail.com"
  driveFolder: "Soulora Sessions",
  // STUN finds a direct path between phones. For strict mobile networks add a TURN server here
  // (free tier: metered.ca → "Open Relay"), e.g. { urls: "turn:...", username: "...", credential: "..." }
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" }
  ]
};

if (window.top !== window.self) { document.documentElement.innerHTML = ""; throw new Error("Soulora cannot run inside another site"); }
// =====================================================================
const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
let roomId = params.get("room");

// ---- Coach lock: only a device that opened the secret coach link can host or record ----
// The code holds only a SHA-256 fingerprint of the key, never the key itself.
const COACH_KEY_HASH = "aa9d3b8d364619c61eac17f438d01bfbb8ca3fea5cb1d8ae7c0f42e33fa3e969";
if (params.get("k")) { localStorage.setItem("soulora_coach_key", params.get("k")); history.replaceState(null, "", location.pathname + (roomId ? "?room=" + roomId : "")); }
let isHost = false;
async function sha256(s) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join(""); }
// Coach password: the code keeps only a salted, 600,000 round fingerprint, never the password.
const COACH_PW_SALT = "ec6f0a8b6ecae38ec7effa7cb9926313";
const COACH_PW_CHECK = "f74016fb54b7f1b000d1b4a35b842b3d826d865ea1f3fdb206be28fe7558a423";
const hexOf = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, "0")).join("");
async function pwToken(pw) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(COACH_PW_SALT.match(/../g).map(h => parseInt(h, 16)));
  return hexOf(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 600000 }, k, 256));
}
async function coachUnlocked() {
  if (await sha256(localStorage.getItem("soulora_coach_key") || "") === COACH_KEY_HASH) return true;
  return await sha256(localStorage.getItem("soulora_coach_token") || "") === COACH_PW_CHECK;
}
const roleReady = coachUnlocked().then(ok => {
  isHost = !roomId && ok;
  if (isHost) document.body.classList.add("is-host");
  setupLobbyRole(); setupInstall();
});
const PREFIX = "soulora-room-";
const peerOpts = { config: { iceServers: CONFIG.iceServers }, debug: 1 };
const isLocalTest = ["localhost", "127.0.0.1"].includes(location.hostname);
if (isLocalTest && params.get("peerHost")) Object.assign(peerOpts, { host: params.get("peerHost"), port: +params.get("peerPort"), path: "/", secure: false }); // testing only

let localStream = null, peer = null, myName = "", hostConn = null, myRoom = roomId, myId = "";
let linkFp = params.get("h") || "", linkT = +params.get("t") || 0, myStartT = 0;
// PIN rides in the link's #fragment (never sent to any server), like Zoom's passcode links
const hashPin = (location.hash.match(/p=(\d{4,6})/) || [])[1] || "";
if (location.hash) history.replaceState(null, "", location.pathname + location.search);
const defaultGuest = "Guest " + (10 + crypto.getRandomValues(new Uint8Array(1))[0] % 90);
// Live session memory: lets anyone come back after the app was closed, reloaded or killed
const LIVE = "soulora_live";
const loadLive = () => { try { const l = JSON.parse(localStorage.getItem(LIVE) || "null"); return l && Date.now() - l.ts < 20 * 60e3 ? l : null; } catch { return null; } };
const saveLive = () => localStorage.setItem(LIVE, JSON.stringify(isHost
  ? { role: "host", room: myRoom, pin: sessionPin, name: myName, t: myStartT, ts: Date.now() }
  : { role: "guest", room: roomId, pin: $("pin").value.trim(), name: myName, fp: linkFp, t: linkT, ts: Date.now() }));
const clearLive = () => localStorage.removeItem(LIVE);
let resuming = false;

// ---- Host signature: a private key that never leaves the coach's phone signs every session.
// Invite links carry its fingerprint (&h=), so a fake "coach" who grabs the room is detected
// before the client sends the PIN.
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), ch => ch.charCodeAt(0));
const EC = { name: "ECDSA", namedCurve: "P-256" }, SIG = { name: "ECDSA", hash: "SHA-256" };
let signKey = null;
async function loadHostKey() {
  if (signKey) return signKey;
  let j = null; try { j = JSON.parse(localStorage.getItem("soulora_host_key") || "null"); } catch {}
  if (!j) {
    const kp = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
    j = { priv: await crypto.subtle.exportKey("jwk", kp.privateKey), pub: await crypto.subtle.exportKey("jwk", kp.publicKey) };
    localStorage.setItem("soulora_host_key", JSON.stringify(j));
  }
  const priv = await crypto.subtle.importKey("jwk", j.priv, EC, false, ["sign"]);
  const pubRaw = await crypto.subtle.exportKey("raw", await crypto.subtle.importKey("jwk", j.pub, EC, true, ["verify"]));
  const fp = b64u((await crypto.subtle.digest("SHA-256", pubRaw)).slice(0, 16));
  return signKey = { priv, pub: b64u(pubRaw), fp };
}
const nonce = () => b64u(crypto.getRandomValues(new Uint8Array(16)));
async function verifyHost(m, gn) {
  try {
    const raw = unb64u(m.pub);
    if (b64u((await crypto.subtle.digest("SHA-256", raw)).slice(0, 16)) !== linkFp) return false;
    const key = await crypto.subtle.importKey("raw", raw, EC, false, ["verify"]);
    return await crypto.subtle.verify(SIG, key, unb64u(m.sig), new TextEncoder().encode(`soulora-host:${roomId}:${gn}`));
  } catch { return false; }
}
let sessionPin = "", badPins = 0, roomLocked = false, denied = false;
let view = "speaker", pinned = null, activeSpeaker = null, facing = "user";
const allowed = new Set();      // guest: peers the coach approved
const conns = new Map();        // host: guestId → DataConnection
const calls = new Map();        // peerId → MediaConnection
const names = new Map();        // peerId → name
const states = new Map();       // peerId → { mic, cam }
const tiles = new Map();        // "me" | peerId → { el, video, stream, name }
const hostKey = () => isHost ? "me" : PREFIX + roomId;
const keyOf = id => id === myId ? "me" : id;
const esc = s => String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const initials = n => (n || "?").trim().split(/\s+/).map(w => w[0]).slice(0, 2).join("").toUpperCase() || "?";
const setIcon = (btn, icon) => btn.querySelector("use").setAttribute("href", "#" + icon);

// ---------------- coach text ----------------
const c = CONFIG.coach;
$("coachName").textContent = c.name;
$("coachTitle").textContent = c.title;
$("coachAbout").innerHTML = c.about.map(p => `<span>${p}</span>`).join("<br><br>");
const wa = c.whatsapp.replace(/\D/g, "");
const metaHtml = `📍 ${c.location}<br>💬 <a href="https://wa.me/${wa}" target="_blank" rel="noopener">${c.whatsapp} (WhatsApp)</a>`;
$("coachMeta").innerHTML = metaHtml; $("byeMeta").innerHTML = metaHtml;

// ---------------- screens + toast ----------------
function show(id) {
  document.querySelectorAll(".screen.active").forEach(s => { s.classList.remove("show"); setTimeout(() => s.classList.remove("active"), 50); });
  const el = $(id);
  setTimeout(() => { el.classList.add("active"); requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add("show"))); }, 60);
  $("dust").style.display = (id === "lobby" || id === "room") ? "none" : "";
}
requestAnimationFrame(() => $("intro").classList.add("show"));
function toast(msg) { const t = $("toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 3000); }

// ---------------- gold dust (intro only) ----------------
(() => {
  const cv = $("dust"), g = cv.getContext("2d"); let W, H; const P = [];
  const size = () => { W = cv.width = innerWidth * devicePixelRatio; H = cv.height = innerHeight * devicePixelRatio; };
  size(); addEventListener("resize", size);
  for (let i = 0; i < 70; i++) P.push({ x: Math.random(), y: Math.random(), r: Math.random() * 1.6 + .3, s: Math.random() * .00025 + .00008, p: Math.random() * 6.3 });
  (function draw(t) {
    if (cv.style.display !== "none") {
      g.clearRect(0, 0, W, H);
      for (const d of P) {
        d.y -= d.s; if (d.y < -0.02) { d.y = 1.02; d.x = Math.random(); }
        const a = .25 + .55 * (0.5 + 0.5 * Math.sin(t / 900 + d.p));
        g.beginPath(); g.arc(d.x * W + Math.sin(t / 4000 + d.p) * 12, d.y * H, d.r * devicePixelRatio, 0, 7);
        g.fillStyle = `rgba(243,220,147,${a})`; g.shadowColor = "#f3dc93"; g.shadowBlur = 8; g.fill();
      }
    }
    requestAnimationFrame(draw);
  })(0);
})();

// ---------------- temple entry ----------------
let breathTimer = null;
$("btnEnter").onclick = () => {
  Sound.init();
  Sound.bell(3, 2.8);
  setTimeout(() => Sound.bowl(130.8, 0.4), 8600);
  show("breath");
  let inhale = true, n = 0;
  breathTimer = setInterval(() => {
    inhale = !inhale; n++;
    $("breathText").style.opacity = 0;
    setTimeout(() => { $("breathText").textContent = inhale ? "Breathe in…" : "Breathe out…"; $("breathText").style.opacity = 1; }, 500);
    if (n >= 4) toLobby();
  }, 4000);
  navigator.wakeLock?.request("screen").catch(() => {});
};
$("btnSkip").onclick = () => toLobby();
function toLobby() {
  if (!breathTimer) return;
  clearInterval(breathTimer); breathTimer = null;
  show("lobby"); startPreview();
}

// ---------------- lobby ----------------
$("myName").value = localStorage.getItem("soulora_name") || "";
$("lbAvatar").textContent = initials($("myName").value);
$("myName").oninput = () => $("lbAvatar").textContent = initials($("myName").value);
function setupLobbyRole() {
if (isHost) loadHostKey().then(renderUpcoming);
if (isHost && !$("myName").value) { $("myName").value = c.name; $("lbAvatar").textContent = initials(c.name); }
if (isHost) {
  $("lbTitle").textContent = "Start a session"; $("lbSub").textContent = "You are the host";
  $("btnJoin").textContent = "Start session";
  $("hostExtras").classList.remove("hidden");
  $("pin").value = String(Math.floor(1000 + Math.random() * 9000));
  $("pinLbl").textContent = "Session PIN · guests need this to join";
  $("cLeave").textContent = "End";
} else {
  $("lbTitle").textContent = "Join session"; $("lbSub").textContent = "with " + c.name + (linkT ? " · starts " + fmtWhen(linkT) : "");
  if (!roomId) { $("roomBox").classList.remove("hidden"); $("btnCoach").classList.remove("hidden"); }   // opened without an invite link
  if (hashPin) $("pin").value = hashPin;
  $("myName").placeholder = defaultGuest;
  $("locNote").classList.remove("hidden");
}
// Came back after the app was closed during a session → offer one tap rejoin
const live = loadLive();
if (live && ((live.role === "host" && isHost) || (live.role === "guest" && (!roomId || roomId === live.room)))) {
  show("resumeScr");
}
}
$("btnResume").onclick = async () => {
  const l = loadLive(); if (!l) { location.reload(); return; }
  resuming = true; $("btnResume").disabled = true;
  Sound.init();
  $("resumeStatus").textContent = "Reconnecting…";
  await startPreview();
  myName = l.name; $("myName").value = l.name; $("pin").value = l.pin;
  if (l.role === "host") { sessionPin = l.pin; hostStart(0, l.room, l.t); }
  else { roomId = l.room; linkFp = l.fp || ""; linkT = l.t || 0; guestJoin(); }
};
$("btnResumeLeave").onclick = () => { clearLive(); location.replace(location.pathname); };

async function startPreview() {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    try { localStream = await navigator.mediaDevices.getUserMedia({ audio: true }); $("lobbyStatus").textContent = "Camera not available. You can join with audio."; }
    catch { localStream = new MediaStream(); $("lobbyStatus").textContent = "No camera or mic permission. You can still listen."; }
  }
  $("selfPreview").srcObject = localStream;
  paintMedia();
}
const trackOn = kind => !!localStream?.getTracks().some(t => t.kind === kind && t.enabled);
const hasTrack = kind => !!localStream?.getTracks().some(t => t.kind === kind);
function setTrack(kind, on) {
  localStream?.getTracks().filter(t => t.kind === kind).forEach(t => t.enabled = on);
  paintMedia(); sendState();
}
function paintMedia() {
  const mic = trackOn("audio"), cam = trackOn("video");
  $("lbMic").classList.toggle("off", !mic); setIcon($("lbMic"), mic ? "i-mic" : "i-mic-off");
  $("lbCam").classList.toggle("off", !cam); setIcon($("lbCam"), cam ? "i-cam" : "i-cam-off");
  $("previewOff").classList.toggle("hidden", cam);
  $("cMic").classList.toggle("off", !mic); setIcon($("cMic"), mic ? "i-mic" : "i-mic-off");
  $("cMic").querySelector("span").textContent = mic ? "Mute" : "Unmute";
  $("cCam").classList.toggle("off", !cam); setIcon($("cCam"), cam ? "i-cam" : "i-cam-off");
  $("cCam").querySelector("span").textContent = cam ? "Stop Video" : "Start Video";
  const me = tiles.get("me");
  if (me) { me.el.classList.toggle("muted", !mic); me.el.classList.toggle("cam-off", !cam); }
  renderPeople();
}
$("lbMic").onclick = $("cMic").onclick = () => hasTrack("audio") ? setTrack("audio", !trackOn("audio")) : toast("No microphone permission");
$("lbCam").onclick = $("cCam").onclick = () => hasTrack("video") ? setTrack("video", !trackOn("video")) : toast("No camera permission");

// Coach unlock inside the installed app: paste the coach key or the whole coach link
$("btnCoach").onclick = async () => {
  const wait = +(localStorage.getItem("soulora_pw_wait") || 0) - Date.now();
  if (wait > 0) return toast(`Too many tries. Wait ${Math.ceil(wait / 1000)} s`);
  const raw = (prompt("Coach password") || "").trim();
  if (!raw) return;
  toast("Checking…");
  const m = raw.match(/[?&]k=([A-Za-z0-9_-]+)/);
  const ok = async () => { localStorage.removeItem("soulora_pw_fails"); toast("Coach mode unlocked"); setTimeout(() => location.replace(location.pathname), 700); };
  if (await sha256(m ? m[1] : raw) === COACH_KEY_HASH) { localStorage.setItem("soulora_coach_key", m ? m[1] : raw); return ok(); }
  const token = await pwToken(raw.toLowerCase());
  if (await sha256(token) === COACH_PW_CHECK) { localStorage.setItem("soulora_coach_token", token); return ok(); }
  const fails = +(localStorage.getItem("soulora_pw_fails") || 0) + 1;
  localStorage.setItem("soulora_pw_fails", fails);
  if (fails >= 5) { localStorage.setItem("soulora_pw_wait", Date.now() + 60000 * 2 ** (fails - 5)); toast("Wrong password. Locked for a while."); }
  else toast("Wrong password");
};
$("btnJoin").onclick = async () => {
  await roleReady;
  myName = $("myName").value.trim() || (isHost ? c.name : defaultGuest);
  const pin = $("pin").value.trim();
  if (!/^\d{4,6}$/.test(pin)) { $("pin").focus(); $("lobbyStatus").textContent = isHost ? "Set a PIN of 4 to 6 digits." : "Please enter the PIN from your invite."; return; }
  if (isHost) sessionPin = pin;
  if (!isHost && !roomId) {
    const raw = $("roomCode").value.trim(), m = raw.match(/room=([a-z0-9]+)/i);
    roomId = (m ? m[1] : raw).toLowerCase();
    linkFp = (raw.match(/[?&]h=([A-Za-z0-9_-]+)/) || [])[1] || ""; linkT = +((raw.match(/[?&]t=(\d+)/) || [])[1] || 0);
    if (!/^[a-z0-9]{6}$/.test(roomId)) { roomId = null; $("roomCode").focus(); $("lobbyStatus").textContent = "Please enter the 6 character room code or paste the invite link."; return; }
  }
  localStorage.setItem("soulora_name", myName);
  $("btnJoin").disabled = true; denied = false;
  isHost ? hostStart() : guestJoin();
};

// =====================================================================
// SCHEDULED SESSIONS (coach): create link + PIN now, start at session time
// =====================================================================
const fmtWhen = t => new Date(t * 1000).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
const loadSched = () => { try { return JSON.parse(localStorage.getItem("soulora_sched") || "[]"); } catch { return []; } };
const saveSched = list => localStorage.setItem("soulora_sched", JSON.stringify(list));
function renderUpcoming() {
  const box = $("upcoming"); if (!box || !isHost) return;
  const now = Date.now() / 1000;
  const list = loadSched().filter(s => s.t + (s.dur || 60) * 60 + 2 * 3600 > now).sort((x, y) => x.t - y.t);   // stays listed until 2 h after it ends (up to 8 h sessions)
  saveSched(list);
  box.innerHTML = list.length ? `<div class="up-title">Upcoming sessions</div>` : "";
  list.forEach(s => {
    const d = document.createElement("div"); d.className = "up";
    d.innerHTML = `<div class="up-when"></div><div class="up-who"></div>
      <div class="row"><button class="up-start">Start</button><button>Share</button><button>Delete</button></div>`;
    d.querySelector(".up-when").textContent = fmtWhen(s.t);
    d.querySelector(".up-who").textContent = (s.who ? s.who + " · " : "") + "PIN " + s.pin + ` · ${s.dur || 60} min`;
    const [st, sh, del] = d.querySelectorAll("button");
    st.onclick = async () => {
      myName = $("myName").value.trim() || c.name;
      sessionPin = s.pin; $("pin").value = s.pin; $("btnJoin").disabled = true;
      localStorage.setItem("soulora_name", myName);
      hostStart(0, s.room, s.t);
    };
    sh.onclick = () => { setInvite({ room: s.room, pin: s.pin, t: s.t, fp: signKey?.fp }); openSheet("inviteSheet"); };
    del.onclick = () => { if (confirm("Delete this scheduled session? Its link will stop working.")) { saveSched(loadSched().filter(x => x.room !== s.room)); renderUpcoming(); } };
    box.appendChild(d);
  });
}
$("btnSchedule").onclick = async () => {
  await loadHostKey();
  const d = new Date(Date.now() + 3600e3); d.setMinutes(0, 0, 0);
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  $("schedWhen").value = local; $("schedWho").value = ""; $("schedDur").value = "60";
  $("schedPin").value = String(1000 + crypto.getRandomValues(new Uint16Array(1))[0] % 9000);
  openSheet("schedSheet");
};
$("btnSchedCreate").onclick = () => {
  const t = Math.round(new Date($("schedWhen").value).getTime() / 1000), pin = $("schedPin").value.trim();
  if (!t) return toast("Please pick a date and time");
  if (!/^\d{4,6}$/.test(pin)) return toast("PIN must be 4 to 6 digits");
  const s = { room: newRoom(), pin, t, who: $("schedWho").value.trim().slice(0, 30), dur: +$("schedDur").value || 60 };
  saveSched([...loadSched(), s]); renderUpcoming();
  setInvite({ ...s, fp: signKey.fp }); openSheet("inviteSheet");
  toast("Scheduled ✓ Send the invite now");
};

// ---------------- state sync (mic / camera of everyone) ----------------
function myState() { return { mic: trackOn("audio"), cam: trackOn("video") }; }
function sendState() {
  if (!peer || !entered) return;
  if (isHost) broadcast({ t: "state", id: myId, ...myState() });
  else if (hostConn?.open) hostConn.send({ t: "state", ...myState() });
}
function applyState(id) {
  const s = states.get(id), t = tiles.get(keyOf(id));
  if (s && t) { t.el.classList.toggle("muted", !s.mic); t.el.classList.toggle("cam-off", !s.cam); }
  renderPeople();
}

// ---------------- PeerJS: coach (host) ----------------
const newRoom = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("");
async function hostStart(tries = 0, fixedRoom = null, t = 0) {
  await loadHostKey();
  myRoom = fixedRoom || newRoom(); myStartT = t;
  setStat(tries ? "Reopening your room…" : "Opening your session room…");
  peer = new Peer(PREFIX + myRoom, peerOpts);
  peer.on("open", id => { myId = id; enterRoom(); });
  peer.on("error", e => {
    if (e.type === "unavailable-id") {
      peer.destroy();
      if (!fixedRoom && tries < 3) return hostStart(tries + 1);
      if (fixedRoom && tries < 20) { setStat("Reopening your room…"); return setTimeout(() => hostStart(tries + 1, fixedRoom, t), 3000); }
      setStat("This room is busy. It may be open on another device, or someone took it. Delete it and schedule a new link.");
      $("btnJoin").disabled = false; $("btnResume").disabled = false; return;
    }
    netError(e);
  });
  peer.on("connection", conn => {
    let approved = false;
    const kick = setTimeout(() => { if (!approved) conn.close(); }, 8000);   // must say hello quickly
    conn.on("data", d => {
      if (approved) {
        if (d?.t === "state") { const s = { mic: !!d.mic, cam: !!d.cam }; states.set(conn.peer, s); applyState(conn.peer); broadcast({ t: "state", id: conn.peer, ...s }, conn.peer); }
        if (d?.t === "rename") { const n = String(d.name || "").trim().slice(0, 30); if (n) { setName(conn.peer, n); broadcast({ t: "name", id: conn.peer, name: n }, conn.peer); } }
        return;
      }
      if (d?.t === "hello1" && typeof d.gn === "string" && d.gn.length < 64) {   // prove we are the real coach
        crypto.subtle.sign(SIG, signKey.priv, new TextEncoder().encode(`soulora-host:${myRoom}:${d.gn}`))
          .then(sig => conn.open && conn.send({ t: "id", pub: signKey.pub, sig: b64u(sig) }));
        return;
      }
      if (d?.t !== "hello") return;
      // ---- PIN gate (checked over the encrypted channel) ----
      if (roomLocked || String(d.pin || "") !== sessionPin) {
        if (!roomLocked && ++badPins >= 10) { roomLocked = true; toast("⚠ 10 wrong PINs. Room locked. Start a new session to invite again."); }
        else if (!roomLocked) toast("Someone tried to join with a wrong PIN");
        conn.send({ t: "denied", locked: roomLocked });
        setTimeout(() => conn.close(), 600);
        return;
      }
      approved = true; clearTimeout(kick);
      const name = String(d.name || "Guest").trim().slice(0, 30) || "Guest";
      names.set(conn.peer, name); conns.set(conn.peer, conn);
      states.set(conn.peer, { mic: true, cam: true });
      const st = { [myId]: myState() };
      conns.forEach((_, id) => { if (id !== conn.peer) st[id] = states.get(id); });
      conn.send({ t: "welcome", hostName: myName, states: st, rec: Drive.isRecording(), yt: YT.current(),
        peers: [...conns.keys()].filter(id => id !== conn.peer).map(id => ({ id, name: names.get(id) })),
        sound: { ...Sound.state } });
      broadcast({ t: "joined", id: conn.peer, name }, conn.peer);
      toast(`🪷 ${name} joined`);
      if (Drive.isRecording()) conn.send({ t: "rec", on: true });
      renderPeople();
    });
    conn.on("close", () => guestGone(conn.peer));
    conn.on("error", () => guestGone(conn.peer));
  });
  peer.on("call", call => conns.has(call.peer) ? answer(call) : call.close());   // only approved guests
  peer.on("disconnected", () => { if (!peer.destroyed) peer.reconnect(); });
}
function guestGone(id) {
  if (!conns.has(id)) return;
  const name = names.get(id); conns.delete(id); states.delete(id); removeTile(id);
  broadcast({ t: "left", id }); toast(`${name || "Someone"} left`);
}
function broadcast(msg, except) { conns.forEach((cn, id) => { if (id !== except && cn.open) cn.send(msg); }); }
function muteGuest(id) {
  if (!isHost || !conns.get(id)?.open) return;
  conns.get(id).send({ t: "muteYou" }); toast(`Muted ${names.get(id)}`);
}
function sendTo(id, msg) { if (conns.get(id)?.open) conns.get(id).send(msg); }

// ---------------- PeerJS: participant (guest) ----------------
function showWaiting(on) {
  $("waitCard").classList.toggle("hidden", !on);
  document.querySelector(".lb-form").classList.toggle("hidden", on);
  $("waitSub").textContent = linkT
    ? `The session starts ${fmtWhen(linkT)}. You will join automatically when ${c.name} starts it.`
    : `${c.name} will start the session soon. You will join automatically.`;
}
$("btnWaitSound").onclick = () => {
  Sound.init();
  if (Sound.state.ambient) { Sound.ambientStop(); $("btnWaitSound").textContent = "Play calming sound while waiting"; }
  else { Sound.ambientStart(); $("btnWaitSound").textContent = "Stop calming sound"; }
};
$("btnWaitLeave").onclick = () => { leaving = true; clearLive(); peer?.destroy(); Sound.stopAll(); location.replace(location.pathname + "?room=" + roomId + (linkFp ? "&h=" + linkFp : "") + (linkT ? "&t=" + linkT : "")); };
function guestJoin() {
  setStat("Connecting…");
  if (!resuming) showWaiting(true);
  peer = new Peer(undefined, peerOpts);
  setStat("Connecting to the server…");
  peer.on("open", id => { myId = id; setStat("Connected to the server."); connectToHost(); });
  peer.on("call", gatedAnswer);
  peer.on("error", e => {
    if (e.type === "peer-unavailable" && !hostConn?.open) {
      clearTimeout(connWatch); hostConn = null;
      setStat(linkT ? `The session starts ${fmtWhen(linkT)}. ${c.name} has not opened the room yet.` : `${c.name} has not opened the room yet. Waiting…`);
      setTimeout(connectToHost, 4000);              // keep waiting quietly until the coach opens the room
    } else if (["network", "server-error", "socket-error", "socket-closed"].includes(e.type)) {
      setStat("Connection lost. Retrying…"); setTimeout(() => { if (peer.disconnected && !peer.destroyed) peer.reconnect(); connectToHost(); }, 4000);
    } else { setStat("Problem: " + (e.type || e.message) + ". Retrying…"); setTimeout(connectToHost, 5000); }
  });
  peer.on("disconnected", () => { if (!peer.destroyed) peer.reconnect(); });
}
let connTries = 0, connWatch = null;
function connectToHost() {
  if (hostConn?.open || peer.destroyed || leaving || denied) return;
  if (peer.disconnected) { setStat("Reconnecting to the server…"); peer.reconnect(); setTimeout(connectToHost, 3000); return; }
  const hostId = PREFIX + roomId;
  allowed.add(hostId);
  try { hostConn?.close(); } catch {}
  connTries++;
  setStat(connTries > 1 ? `Connecting to ${c.name}… (try ${connTries})` : `Connecting to ${c.name}…`);
  const conn = hostConn = peer.connect(hostId, { reliable: true });          // no name / PIN in server visible metadata
  const gn = nonce();
  // Watchdog: if the direct link does not open in 15 s, try again (a hung attempt never fires an error)
  clearTimeout(connWatch);
  connWatch = setTimeout(() => {
    if (conn !== hostConn || conn.open || leaving || denied) return;
    const st = conn.peerConnection?.iceConnectionState || "none";
    setStat(st === "failed" || st === "disconnected"
      ? "Your network is blocking the call. Try switching between WiFi and mobile data. Still trying…"
      : `Still connecting… (network step: ${st})`);
    try { conn.close(); } catch {}
    hostConn = null;
    connectToHost();
  }, 15000);
  conn.on("error", e => { console.warn("conn error", e); });
  hostConn.on("open", () => { clearTimeout(connWatch); setStat(`Found ${c.name}. Checking it is really the coach…`);
    linkFp ? hostConn.send({ t: "hello1", gn }) : hostConn.send({ t: "hello", name: myName, pin: $("pin").value.trim() }); });
  hostConn.on("data", async m => {
    if (m?.t === "id") {
      if (await verifyHost(m, gn)) { setStat("Verified. Entering the session…"); hostConn.send({ t: "hello", name: myName, pin: $("pin").value.trim() }); }
      else { denied = true; peer.destroy(); $("btnJoin").disabled = false; showWaiting(false); clearLive();
        setStat("⚠ This is not the real coach. Your PIN was not sent. Please contact your coach."); }
      return;
    }
    onHostData(m);
  });
  // Coach dropped without ending (bad network, app closed): keep the room and reconnect automatically
  hostConn.on("close", () => {
    if (leaving || denied || conn !== hostConn) return;
    const hid = PREFIX + roomId;
    calls.get(hid)?.close(); calls.delete(hid); removeTile(hid);
    if (entered) $("reconBadge").classList.remove("hidden");
    setTimeout(connectToHost, 2500);
  });
}
function onHostData(m) {
  if (m.t === "denied") {
    denied = true; peer.destroy(); clearLive();
    if (resuming || entered) { location.replace(location.pathname + "?room=" + roomId); return; }
    showWaiting(false);
    setStat(m.locked ? "This session is locked. Please ask the coach for a new invite." : "Wrong PIN. Please check your invite and try again.");
    $("pin").value = ""; $("pin").focus(); $("btnJoin").disabled = false;
    return;
  }
  if (m.t === "welcome") {
    if ($("btnWaitSound").textContent.startsWith("Stop")) Sound.stopAll();   // waiting room sound off, coach's sound takes over
    $("reconBadge").classList.add("hidden");
    enterRoom();
    names.set(PREFIX + roomId, m.hostName);
    Object.entries(m.states || {}).forEach(([id, s]) => states.set(id, s));
    callPeer(PREFIX + roomId, m.hostName);
    m.peers.forEach(p => { allowed.add(p.id); names.set(p.id, p.name); callPeer(p.id, p.name); });
    const s = m.sound || {};
    if (s.ambient) Sound.ambientStart(); else if (s.drone) Sound.droneStart();
    if (s.binaural) Sound.binauralStart();
    if (m.yt) YT.play(m.yt);
    sendState();
    if (m.rec) showRecToGuest(true);
  }
  if (m.t === "snd") { Sound.run(m.a); if (m.a === "stopAll") YT.stop(); }
  if (m.t === "yt") m.play ? YT.play(m.play) : YT.stop();
  if (m.t === "rec") showRecToGuest(m.on);
  if (m.t === "state") { if (m.id !== myId) { states.set(m.id, { mic: m.mic, cam: m.cam }); applyState(m.id); } }
  if (m.t === "joined") { allowed.add(m.id); names.set(m.id, String(m.name).slice(0, 30)); states.set(m.id, { mic: true, cam: true }); toast(`🪷 ${m.name} joined`); }
  if (m.t === "left") { toast(`${names.get(m.id) || "Someone"} left`); states.delete(m.id); removeTile(m.id); }
  if (m.t === "muteYou") { setTrack("audio", false); toast("The coach muted your microphone"); }
  if (m.t === "camOff") { setTrack("video", false); toast("The coach turned your video off"); }
  if (m.t === "askUnmute") ask(`${names.get(PREFIX + roomId) || "The coach"} asks you to unmute`, "Your microphone is off", "Unmute", () => setTrack("audio", true));
  if (m.t === "askCam") ask(`${names.get(PREFIX + roomId) || "The coach"} asks you to start your video`, "Your camera is off", "Start video", () => setTrack("video", true));
  if (m.t === "name") {
    const n = String(m.name).trim().slice(0, 30); if (!n) return;
    if (m.id === myId) { myName = n; localStorage.setItem("soulora_name", n); setName("me", n); saveLive(); toast(`The coach renamed you to ${n}`); }
    else setName(m.id, n);
  }
  if (m.t === "kick") { leaving = true; clearLive(); ended("The coach removed you from the session"); setTimeout(() => peer?.destroy(), 300); }
  if (m.t === "end") { clearLive(); ended("The session has ended"); }
}

// ---------------- media calls ----------------
function callPeer(id, name) {
  if (calls.has(id)) return;
  const call = peer.call(id, localStream);
  if (call) wire(call, name);
}
function answer(call) {
  call.answer(localStream); wire(call, names.get(call.peer));
  if (isHost) call.on("stream", () => setTimeout(() => locate(call), 2000));
}
// ---- Approximate location (coach only): city from the guest's public IP. Guests never see anyone's. ----
const locs = new Map(), ipCache = new Map();
const isPrivateIp = ip => !ip || ip.endsWith(".local") || /^(10\.|127\.|0\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip) || /^(::1|f[cd]|fe80)/i.test(ip);
async function remoteIp(pc) {
  const stats = await pc.getStats(); let pair = null;
  stats.forEach(r => { if (r.type === "transport" && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId); });
  if (!pair) stats.forEach(r => { if (r.type === "candidate-pair" && r.state === "succeeded" && (r.nominated || !pair)) pair = r; });
  const rc = pair && stats.get(pair.remoteCandidateId);
  return rc ? (rc.address || rc.ip || "") : "";
}
async function lookupIp(ip) {
  if (ipCache.has(ip)) return ipCache.get(ip);
  const p = fetch(`https://api.ip.sb/geoip/${encodeURIComponent(ip)}`).then(r => r.ok ? r.json() : null).then(j =>
    j ? [j.city, j.region && j.region !== j.city ? j.region : "", j.country].filter(Boolean).join(", ") : "").catch(() => "");
  ipCache.set(ip, p); return p;
}
async function locate(call) {
  try {
    const ip = await remoteIp(call.peerConnection);
    if (isPrivateIp(ip)) { locs.set(call.peer, "Same network or hidden"); renderPeople(); return; }
    const where = await lookupIp(ip);
    if (where) { locs.set(call.peer, where); renderPeople(); }
  } catch (e) { console.warn("locate", e); }
}
function gatedAnswer(call) {   // guest: accept video only from approved peers
  let waited = 0;
  (function check() {
    if (allowed.has(call.peer)) return answer(call);
    if ((waited += 250) > 5000) return call.close();
    setTimeout(check, 250);
  })();
}
function wire(call, name) {
  calls.set(call.peer, call);
  if (name) names.set(call.peer, name);
  call.on("stream", s => addTile(call.peer, s, names.get(call.peer) || "Guest"));
  call.on("close", () => { calls.delete(call.peer); removeTile(call.peer); });
  call.on("error", () => { calls.delete(call.peer); removeTile(call.peer); });
}
function setStat(msg) { $("lobbyStatus").textContent = msg; $("resumeStatus").textContent = msg; const w = $("waitStage"); if (w) w.textContent = msg; console.log("[soulora]", msg); }
function netError(e) {
  console.warn(e);
  setStat("Connection problem: " + (e.type || e.message) + ". Check internet and try again.");
  $("btnJoin").disabled = false; $("btnResume").disabled = false;
}

// =====================================================================
// MEETING ROOM
// =====================================================================
let roomT0 = 0, roomTimer = null, leaving = false, entered = false, hideTimer = null;
function enterRoom() {
  if (entered) return; entered = true;
  $("installBar").classList.add("hidden");
  show("room");
  addTile("me", localStream, myName, true);
  roomT0 = Date.now();
  roomTimer = setInterval(() => {
    const s = Math.floor((Date.now() - roomT0) / 1000), h = Math.floor(s / 3600);
    $("roomTimer").textContent = (h ? h + ":" : "") + [Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, "0")).join(":");
  }, 1000);
  paintMedia();
  navigator.wakeLock?.request("screen").catch(() => {});
  setInterval(detectSpeakers, 250);
  if (isHost) { setInvite(); if (!resuming) setTimeout(() => openSheet("inviteSheet"), 900); }
  if (resuming) toast("Welcome back 🪷");
  wakeBars();
  saveLive(); setInterval(() => { if (!leaving) saveLive(); }, 20000);
  // Back button does not drop you out of the call
  history.pushState({ soulora: 1 }, "");
  addEventListener("popstate", () => {
    if (leaving) return;
    history.pushState({ soulora: 1 }, "");
    if (sheetOpen()) { closeSheets(); return; }
    ask(isHost ? "End the session for everyone?" : "Leave the session?", "To switch apps without leaving, use your phone's Home button.",
        isHost ? "End session" : "Leave", () => leaveNow());
  });
  setupMediaSession();
}

// ---- Minimise: floating picture in picture window, like Messenger / WhatsApp ----
function pipVideo() {
  const cand = [...document.querySelectorAll("#main .tile:not(.self) video, #strip .tile:not(.self) video, .tile.pip:not(.self) video")];
  return cand.find(v => v.videoWidth) || document.querySelector(".tile video");
}
async function minimise() {
  try {
    if (document.pictureInPictureElement) return document.exitPictureInPicture();
    const v = pipVideo(); if (!v) return toast("Nothing to show yet");
    await v.requestPictureInPicture();
  } catch { toast("Minimise is not supported on this phone. Use the Home button, the call keeps going."); }
}
$("cPip").onclick = minimise;
if (!document.pictureInPictureEnabled) $("cPip").classList.add("hidden");
function setupMediaSession() {
  try {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: "Soulora session", artist: c.name, artwork: [{ src: "icon-512.png", sizes: "512x512", type: "image/png" }] });
    // Chrome opens the floating window automatically when you switch apps, where supported
    navigator.mediaSession.setActionHandler("enterpictureinpicture", () => { const v = pipVideo(); v && v.requestPictureInPicture().catch(() => {}); });
  } catch {}
}
// ---- Camera comes back sharp after switching apps ----
async function refreshCamera() {
  const old = localStream?.getVideoTracks()[0];
  if (!old || (old.readyState === "live" && !old.muted)) return;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 640 }, height: { ideal: 480 } } });
    const nt = s.getVideoTracks()[0]; nt.enabled = old.enabled;
    calls.forEach(call => call.peerConnection?.getSenders().find(x => x.track?.kind === "video" || (!x.track && x.dtmf === null))?.replaceTrack(nt));
    localStream.removeTrack(old); old.stop(); localStream.addTrack(nt);
    const me = tiles.get("me"); if (me) { me.video.srcObject = localStream; me.video.play().catch(() => {}); }
  } catch (e) { console.warn("camera refresh", e); }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !entered || leaving) return;
  refreshCamera();
  tiles.forEach(t => t.video.play().catch(() => {}));
  if (Sound.ctx.state === "suspended") Sound.ctx.resume();
  if (!isHost && hostConn && !hostConn.open) connectToHost();
  if (peer?.disconnected && !peer.destroyed) peer.reconnect();
});

function addTile(id, stream, name, self = false) {
  let t = tiles.get(id);
  if (!t) {
    const el = document.createElement("div"); el.className = "tile" + (self ? " self" : "");
    el.dataset.id = id;
    const v = document.createElement("video"); v.autoplay = true; v.playsInline = true; v.muted = self;
    const av = document.createElement("div"); av.className = "av"; av.innerHTML = `<div class="av-circle">${esc(initials(name))}</div>`;
    const nm = document.createElement("div"); nm.className = "nm";
    nm.innerHTML = `<svg><use href="#i-mic-off"/></svg><span></span>`;
    nm.querySelector("span").textContent = name;
    if (id === hostKey()) nm.insertAdjacentHTML("beforeend", ` <span class="host-tag">· Host</span>`);
    el.append(v, av, nm);
    t = { el, video: v, stream: null, name }; tiles.set(id, t);
  }
  t.stream = stream; t.video.srcObject = stream; t.video.play().catch(() => {});
  if (!self) { Rec.addAudio(stream); applyState(id); }
  watchAudio(id, stream);
  layout();
}
function setName(id, name) {
  const key = keyOf(id); names.set(id, name);
  const t = tiles.get(key);
  if (t) { t.name = name; t.el.querySelector(".nm span").textContent = name; t.el.querySelector(".av-circle").textContent = initials(name); }
  renderPeople();
}
function removeTile(id) {
  const t = tiles.get(id); if (!t) return;
  t.el.remove(); tiles.delete(id); meters.delete(id);
  if (pinned === id) pinned = null;
  if (activeSpeaker === id) activeSpeaker = null;
  layout();
}

// ---- Zoom style layout ----
// 1 person: full screen. 2 people: other full + you floating. 3+: speaker view (big + strip) or gallery grid.
function layout() {
  const ids = [...tiles.keys()], n = ids.length;
  const main = $("main"), strip = $("strip"), room = $("room");
  ids.forEach(id => tiles.get(id).el.classList.remove("pip", "only", "pinned"));
  let mainIds = [], stripIds = [], pipId = null;
  const pick = () => {
    if (pinned && tiles.has(pinned)) return pinned;
    if (activeSpeaker && activeSpeaker !== "me" && tiles.has(activeSpeaker)) return activeSpeaker;
    return ids.find(i => i === hostKey() && i !== "me") || ids.find(i => i !== "me") || "me";
  };
  if (n <= 1) mainIds = ids;
  else if (n === 2) { const m = pinned === "me" ? "me" : ids.find(i => i !== "me"); mainIds = [m]; pipId = ids.find(i => i !== m); }
  else if (view === "gallery") mainIds = ids;
  else { const m = pick(); mainIds = [m]; stripIds = ids.filter(i => i !== m); }

  $("stage").className = (view === "gallery" && n > 2) ? "gallery" : "speaker";
  const place = (id, parent) => { const el = tiles.get(id).el; if (el.parentNode !== parent) { parent.appendChild(el); tiles.get(id).video.play().catch(() => {}); } };
  mainIds.forEach(id => place(id, main));
  stripIds.forEach(id => place(id, strip));
  if (pipId) { place(pipId, room); tiles.get(pipId).el.classList.add("pip"); }
  if (mainIds.length === 1) tiles.get(mainIds[0])?.el.classList.add("only");
  if (pinned && tiles.has(pinned)) tiles.get(pinned).el.classList.add("pinned");

  const portrait = innerHeight > innerWidth, k = mainIds.length;
  const cols = k <= 1 ? 1 : portrait ? (k <= 3 ? 1 : 2) : (k <= 2 ? 2 : k <= 4 ? 2 : 3);
  main.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  main.style.padding = k === 1 ? "0" : "0 6px";
  $("peopleCount").textContent = $("peopleCount2").textContent = n;
  $("mViewTxt").textContent = view === "gallery" ? "Switch to Speaker View" : "Switch to Gallery View";
  renderPeople();
}
addEventListener("resize", layout);

// ---- tap behaviour: tap thumbnail = pin, tap self picture = swap, tap stage = hide / show bars ----
$("room").addEventListener("click", e => {
  if (e.target.closest(".tb, .bb, .pills")) { wakeBars(); return; }
  const tile = e.target.closest(".tile");
  if (tile && (tile.parentNode === $("strip") || tile.classList.contains("pip"))) {
    const id = tile.dataset.id;
    pinned = pinned === id ? null : id;
    if (tiles.size > 2 && pinned) toast(`Pinned ${tiles.get(id).name}`);
    layout(); wakeBars(); return;
  }
  $("room").classList.toggle("immersive");
  if (!$("room").classList.contains("immersive")) wakeBars();
});
function wakeBars() {
  $("room").classList.remove("immersive");
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => { if (!sheetOpen()) $("room").classList.add("immersive"); }, 7000);
}

// ---- active speaker detection (gold border like Zoom) ----
const meters = new Map();
function watchAudio(id, stream) {
  if (!stream?.getAudioTracks().length || meters.has(id)) return;
  try {
    const ac = Sound.ctx, src = ac.createMediaStreamSource(stream), an = ac.createAnalyser();
    an.fftSize = 512; src.connect(an);
    meters.set(id, { an, buf: new Float32Array(an.fftSize), hold: 0 });
  } catch (e) { console.warn(e); }
}
let candidate = null, candTicks = 0;
function detectSpeakers() {
  let best = null, bestLvl = 0;
  meters.forEach((m, id) => {
    m.an.getFloatTimeDomainData(m.buf);
    let sum = 0; for (const v of m.buf) sum += v * v;
    let lvl = Math.sqrt(sum / m.buf.length);
    if (id === "me" && !trackOn("audio")) lvl = 0;
    if (id !== "me" && states.get(id)?.mic === false) lvl = 0;
    m.hold = lvl > 0.015 ? 3 : Math.max(0, m.hold - 1);
    tiles.get(id)?.el.classList.toggle("speaking", m.hold > 0 && tiles.size > 1);
    if (lvl > 0.015 && lvl > bestLvl) { bestLvl = lvl; best = id; }
  });
  if (best && best !== activeSpeaker) {
    candTicks = best === candidate ? candTicks + 1 : 1; candidate = best;
    if (candTicks >= 6) { activeSpeaker = best; if (view === "speaker" && tiles.size > 2 && !pinned && best !== "me") layout(); }
  }
}

// ---- switch front / back camera ----
$("cFlip").onclick = async () => {
  const old = localStream?.getVideoTracks()[0];
  if (!old) return toast("No camera");
  try {
    facing = facing === "user" ? "environment" : "user";
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 640 }, height: { ideal: 480 } } });
    const nt = s.getVideoTracks()[0]; nt.enabled = old.enabled;
    calls.forEach(call => call.peerConnection?.getSenders().find(x => x.track?.kind === "video")?.replaceTrack(nt));
    localStream.removeTrack(old); old.stop(); localStream.addTrack(nt);
    const me = tiles.get("me"); me.video.srcObject = localStream; me.el.classList.toggle("self", facing === "user");
  } catch { toast("Could not switch camera"); }
};

// ---------------- participants ----------------
function renderPeople() {
  const box = $("peopleList"); if (!box) return;
  const rows = [];
  const mic = (on) => `<svg class="${on ? "" : "red"}"><use href="#${on ? "i-mic" : "i-mic-off"}"/></svg>`;
  const cam = (on) => `<svg class="${on ? "" : "red"}"><use href="#${on ? "i-cam" : "i-cam-off"}"/></svg>`;
  rows.push({ id: "me", name: myName, sub: isHost ? "Host, me" : "Me", s: myState() });
  tiles.forEach((t, id) => { if (id !== "me") rows.push({ id, name: t.name, sub: id === hostKey() ? "Host" : "", s: states.get(id) || { mic: true, cam: true } }); });
  box.innerHTML = rows.map(r => `<div class="pp" data-id="${esc(r.id)}"><div class="av-circle">${esc(initials(r.name))}</div>
    <div class="who">${esc(r.name)}${r.sub ? `<small>${esc(r.sub)}</small>` : ""}${r.id === "me" ? `<small class="edit">Tap to rename yourself</small>` : ""}
      ${isHost && locs.get(r.id) ? `<span class="loc"><svg><use href="#i-loc"/></svg>${esc(locs.get(r.id))} (approx.)</span>` : ""}</div>
    <div class="st">${mic(r.s.mic)}${cam(r.s.cam)}</div></div>`).join("");
  box.querySelectorAll(".pp").forEach(row => row.onclick = () => {
    const id = row.dataset.id;
    if (id === "me") return renameSelf();
    if (isHost && id !== hostKey()) openGuestSheet(id);
  });
}

function renameSelf() {
  const n = (prompt("Your name", myName) || "").trim().slice(0, 30);
  if (!n || n === myName) return;
  myName = n; localStorage.setItem("soulora_name", n); setName("me", n); saveLive();
  if (isHost) broadcast({ t: "name", id: myId, name: n });
  else if (hostConn?.open) hostConn.send({ t: "rename", name: n });
  toast("Name changed");
}
// ---- Coach controls for one participant ----
let gsId = null;
function openGuestSheet(id) {
  gsId = id;
  const s = states.get(id) || { mic: true, cam: true };
  $("gsName").textContent = names.get(id) || "Guest";
  $("gsLoc").textContent = locs.get(id) ? "📍 " + locs.get(id) + " (approximate, from internet connection)" : "Location not known yet";
  $("gsMicTxt").textContent = s.mic ? "Mute" : "Ask to unmute";
  $("gsMicSub").textContent = s.mic ? "Turn their microphone off" : "They get a request and choose";
  $("gsCamTxt").textContent = s.cam ? "Stop video" : "Ask to start video";
  $("gsCamSub").textContent = s.cam ? "Turn their camera off" : "They get a request and choose";
  openSheet("guestSheet");
}
$("gsRename").onclick = () => {
  const n = (prompt("New name", names.get(gsId) || "") || "").trim().slice(0, 30);
  if (!n) return;
  setName(gsId, n); broadcast({ t: "name", id: gsId, name: n }); closeSheets(); toast("Renamed to " + n);
};
$("gsMic").onclick = () => {
  const s = states.get(gsId) || { mic: true };
  if (s.mic) muteGuest(gsId); else { sendTo(gsId, { t: "askUnmute" }); toast(`Asked ${names.get(gsId)} to unmute`); }
  closeSheets();
};
$("gsCam").onclick = () => {
  const s = states.get(gsId) || { cam: true };
  if (s.cam) { sendTo(gsId, { t: "camOff" }); toast(`Stopped ${names.get(gsId)}'s video`); }
  else { sendTo(gsId, { t: "askCam" }); toast(`Asked ${names.get(gsId)} to start video`); }
  closeSheets();
};
$("gsKick").onclick = () => {
  if (!confirm(`Remove ${names.get(gsId)} from the session?`)) return;
  const id = gsId; sendTo(id, { t: "kick" }); closeSheets();
  setTimeout(() => { conns.get(id)?.close(); guestGone(id); }, 500);
};
// ---- A gentle request shown to a participant (unmute, start video, leave) ----
let askFn = null;
function ask(title, sub, yes, fn) {
  $("askTitle").textContent = title; $("askSub").textContent = sub; $("askYes").textContent = yes; askFn = fn;
  openSheet("askSheet"); navigator.vibrate?.(120);
}
$("askYes").onclick = () => { const f = askFn; askFn = null; closeSheets(); f && f(); };
$("askNo").onclick = () => { askFn = null; closeSheets(); };

// ---------------- sheets ----------------
const SHEETS = ["soundSheet", "peopleSheet", "moreSheet", "inviteSheet", "linkSheet", "schedSheet", "guestSheet", "askSheet"];
const sheetOpen = () => SHEETS.some(s => !$(s).classList.contains("hidden"));
function openSheet(id) { closeSheets(); $("sheetBg").classList.remove("hidden"); $(id).classList.remove("hidden"); $("room").classList.remove("immersive"); clearTimeout(hideTimer); }
function closeSheets() { SHEETS.forEach(s => $(s).classList.add("hidden")); $("sheetBg").classList.add("hidden"); if (entered) wakeBars(); }
$("sheetBg").onclick = closeSheets;
$("cSound").onclick = () => { paintSoundButtons(); openSheet("soundSheet"); };
$("cPeople").onclick = () => { renderPeople(); openSheet("peopleSheet"); };
$("cMore").onclick = () => openSheet("moreSheet");
$("mInvite").onclick = $("btnInvite2").onclick = () => openSheet("inviteSheet");
$("mView").onclick = () => { view = view === "gallery" ? "speaker" : "gallery"; pinned = null; layout(); closeSheets(); toast(view === "gallery" ? "Gallery View" : "Speaker View"); };
$("vol").oninput = e => Sound.setVolume(+e.target.value);

// Coach plays sounds for everyone
function playForAll(a) { Sound.run(a); broadcast({ t: "snd", a }); paintSoundButtons(); }
document.querySelectorAll(".snd").forEach(b => b.onclick = () => {
  if (b.classList.contains("tog")) playForAll(Sound.state[b.dataset.k] ? b.dataset.off : b.dataset.on);
  else { playForAll(b.dataset.a); b.classList.add("flash"); setTimeout(() => b.classList.remove("flash"), 700); }
});
$("btnStopAll").onclick = () => { playForAll("stopAll"); YT.stop(); };
// =====================================================================
// YOUTUBE MUSIC: official YouTube IFrame player on every phone, synced by the coach.
// Streams from YouTube (artist keeps views); loops the chosen part.
// =====================================================================
const YT = (() => {
  let api = null, player = null, cur = null, loopTimer = null;
  const loadApi = () => api ??= new Promise(res => {
    window.onYouTubeIframeAPIReady = () => res(window.YT);
    const s = document.createElement("script"); s.src = "https://www.youtube.com/iframe_api"; document.head.appendChild(s);
  });
  const note = html => { $("ytNote").innerHTML = html; $("ytNote").classList.toggle("hidden", !html); };
  async function play(t) {
    if (!t?.id || !/^[\w-]{11}$/.test(t.id)) return;
    cur = { id: t.id, title: String(t.title || "YouTube").slice(0, 80), start: +t.start || 0, end: +t.end || 0 };
    $("ytTitle").textContent = "♪ " + cur.title; $("ytCard").classList.remove("hidden"); note("");
    const Y = await loadApi();
    clearInterval(loopTimer);
    const vars = { autoplay: 1, playsinline: 1, controls: 1, rel: 0, modestbranding: 1, start: cur.start };
    if (cur.end > cur.start) vars.end = cur.end;
    if (player) { player.loadVideoById({ videoId: cur.id, startSeconds: cur.start, endSeconds: vars.end }); }
    else {
      $("ytBox").innerHTML = '<div id="ytFrame"></div>';
      player = new Y.Player("ytFrame", { width: 220, height: 200, videoId: cur.id, playerVars: vars, host: "https://www.youtube-nocookie.com",
        events: {
          onReady: e => e.target.playVideo(),
          onStateChange: e => { if (e.data === Y.PlayerState.ENDED && cur) { player.seekTo(cur.start, true); player.playVideo(); } },
          onError: () => note(`This video can't play inside apps. <a href="https://www.youtube.com/watch?v=${cur.id}" target="_blank" rel="noopener">Open in YouTube</a>`)
        } });
    }
    // loop only the chosen part
    loopTimer = setInterval(() => {
      try {
        if (!cur || !player?.getCurrentTime) return;
        if (cur.end > cur.start && player.getCurrentTime() >= cur.end - .3) { player.seekTo(cur.start, true); player.playVideo(); }
        if (player.getPlayerState?.() === Y.PlayerState.CUED || player.getPlayerState?.() === -1) note("Tap ▶ in the player to hear the music");
        else if ($("ytNote").textContent.startsWith("Tap")) note("");
      } catch {}
    }, 700);
  }
  function stop() {
    clearInterval(loopTimer); cur = null;
    try { player?.stopVideo(); } catch {}
    $("ytCard").classList.add("hidden");
  }
  return { play, stop, current: () => cur };
})();
$("ytClose").onclick = () => { YT.stop(); broadcast({ t: "yt" }); renderYt(); };

const fmtT = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const parseT = v => { const m = String(v).trim().match(/^(\d+):(\d{1,2})$/); return m ? +m[1] * 60 + +m[2] : (/^\d+$/.test(String(v).trim()) ? +v : NaN); };
const ytIdOf = u => (String(u).match(/(?:youtu\.be\/|v=|shorts\/|embed\/|live\/)([\w-]{11})/) || [])[1] || (/^[\w-]{11}$/.test(u) ? u : "");
const loadMusic = () => { try { return JSON.parse(localStorage.getItem("soulora_music") || "null") || CONFIG.music; } catch { return CONFIG.music; } };
const saveMusic = l => localStorage.setItem("soulora_music", JSON.stringify(l));
function renderYt() {
  const box = $("ytList"); if (!box) return;
  const list = loadMusic(), playing = YT.current()?.id;
  box.innerHTML = "";
  list.forEach((m, i) => {
    const b = document.createElement("div"); b.className = "li snd" + (playing === m.id ? " active" : "");
    b.innerHTML = `<i class="ic red"><svg><use href="#i-play"/></svg></i><div><b></b><span></span></div><button class="yt-del" aria-label="Remove">✕</button><em class="sw"></em>`;
    b.querySelector("b").textContent = m.title; b.querySelector("span").textContent = m.by || "YouTube";
    b.querySelector(".yt-del").onclick = e => { e.stopPropagation(); if (confirm(`Remove "${m.title}" from the list?`)) { list.splice(i, 1); saveMusic(list); renderYt(); } };
    b.onclick = () => {
      if (playing === m.id) { YT.stop(); broadcast({ t: "yt" }); }
      else { YT.play(m); broadcast({ t: "yt", play: YT.current() }); }
      setTimeout(renderYt, 50);
    };
    box.appendChild(b);
  });
}
$("btnYtAdd").onclick = () => {
  const url = prompt("Paste a YouTube link"); if (!url) return;
  const id = ytIdOf(url.trim()); if (!id) return toast("That is not a YouTube link");
  const title = (prompt("Name for this music", "My music") || "My music").trim().slice(0, 60);
  const list = loadMusic(); list.push({ id, title, by: "YouTube", start: 0, end: 0 }); saveMusic(list); renderYt();
};

function paintSoundButtons() { renderYt(); document.querySelectorAll(".snd.tog").forEach(b => b.classList.toggle("active", !!Sound.state[b.dataset.k])); }

// Invite
let inv = {};
function inviteUrl() { return `${location.origin}${location.pathname}?room=${inv.room}&h=${inv.fp}` + (inv.t ? `&t=${inv.t}` : "") + `#p=${inv.pin}`; }
function setInvite(x) {
  inv = x || { room: myRoom, pin: sessionPin, t: myStartT, fp: signKey?.fp };
  $("inviteLink").textContent = inviteUrl(); $("pinShow").textContent = inv.pin;
  $("inviteWhen").textContent = inv.t ? fmtWhen(inv.t) : "Now";
  $("btnCal").classList.toggle("hidden", !inv.t);
}
// Google Calendar: opens a pre filled event (no extra Google permission needed).
function calendarUrl(x = inv) {
  const z = t => new Date(t * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const q = new URLSearchParams({
    action: "TEMPLATE",
    text: `Soulora session${x.who ? " with " + x.who : ""} · ${c.name}`,
    dates: `${z(x.t)}/${z(x.t + (x.dur || 60) * 60)}`,
    details: inviteMsg(),
    location: inviteUrl()
  });
  return "https://calendar.google.com/calendar/render?" + q.toString();
}
const inviteMsg = () => `🪷 You are invited to a Soulora healing session with ${c.name}.\n` + (inv.t ? `When: ${fmtWhen(inv.t)}\n` : "") +
  `Join here: ${inviteUrl()}\n(PIN ${inv.pin} is filled in automatically)\nPlease use headphones and find a quiet, comfortable place.\nNo app needed, it opens in your browser.`;
$("btnCopy").onclick = async () => { await navigator.clipboard.writeText(inviteUrl()); toast("Link copied"); };
$("btnCopyPin").onclick = async () => { await navigator.clipboard.writeText(inv.pin); toast("PIN copied"); };
$("btnWa").onclick = () => open("https://wa.me/?text=" + encodeURIComponent(inviteMsg()), "_blank");
$("btnCal").onclick = () => open(calendarUrl(), "_blank", "noopener");
$("btnShare").onclick = () => navigator.share ? navigator.share({ title: "Soulora session", text: inviteMsg() }) : $("btnCopy").onclick();

// ---------------- leave / end ----------------
$("cLeave").onclick = () => { if (isHost && !confirm("End the session for everyone?")) return; leaveNow(); };
async function leaveNow() {
  leaving = true; clearLive();
  if (isHost) { broadcast({ t: "end" }); if (Drive.isRecording()) await Rec.stop(); }
  setTimeout(() => peer?.destroy(), 300);
  ended(isHost ? "Session complete" : "Thank you for being here");
}
function ended(title) {
  leaving = true; clearLive();
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  localStream?.getTracks().forEach(t => t.stop());
  clearInterval(roomTimer); closeSheets(); clearTimeout(hideTimer);
  Sound.stopAll(); YT.stop(); setTimeout(() => Sound.bowl(146.8, 0.45), 600);
  $("byeTitle").textContent = title;
  if (isHost && Drive.isRecording()) Rec.stop();
  show("bye");
}

// =====================================================================
// RECORDING (coach): all video tiles on one canvas + all voices + healing sounds
// =====================================================================
const Rec = (() => {
  let canvas, g, drawTimer, dest, logo, audioSet = new WeakSet(), stopPromise = null;
  function ensureDest() {
    if (dest) return dest;
    dest = Sound.ctx.createMediaStreamDestination();
    Sound.connectTo(dest);
    return dest;
  }
  function addAudio(stream) {
    if (!isHost || !stream || audioSet.has(stream) || !stream.getAudioTracks().length) return;
    audioSet.add(stream);
    try { Sound.ctx.createMediaStreamSource(stream).connect(ensureDest()); } catch (e) { console.warn(e); }
  }
  function draw() {
    const W = canvas.width, H = canvas.height;
    g.fillStyle = "#0e0f12"; g.fillRect(0, 0, W, H);
    const list = [...tiles.values()];
    const n = list.length || 1, cols = n <= 1 ? 1 : n <= 4 ? 2 : 3, rows = Math.ceil(n / cols), pad = 10;
    const cw = (W - pad * (cols + 1)) / cols, ch = (H - pad * (rows + 1)) / rows;
    list.forEach((t, i) => {
      const x = pad + (i % cols) * (cw + pad), y = pad + Math.floor(i / cols) * (ch + pad), v = t.video;
      g.save(); g.beginPath(); g.roundRect(x, y, cw, ch, 14); g.clip();
      g.fillStyle = "#17181c"; g.fillRect(x, y, cw, ch);
      if (v.videoWidth && !t.el.classList.contains("cam-off")) {
        const s = Math.max(cw / v.videoWidth, ch / v.videoHeight), w = v.videoWidth * s, h = v.videoHeight * s;
        g.drawImage(v, x + (cw - w) / 2, y + (ch - h) / 2, w, h);
      } else {
        const r = Math.min(cw, ch) * .16;
        const gr = g.createLinearGradient(x + cw / 2 - r, y + ch / 2 - r, x + cw / 2 + r, y + ch / 2 + r);
        gr.addColorStop(0, "#b8913b"); gr.addColorStop(1, "#6d5520");
        g.fillStyle = gr; g.beginPath(); g.arc(x + cw / 2, y + ch / 2, r, 0, 7); g.fill();
        g.fillStyle = "#fff"; g.font = `600 ${Math.round(r * .8)}px Inter, sans-serif`; g.textAlign = "center"; g.textBaseline = "middle";
        g.fillText(initials(t.name), x + cw / 2, y + ch / 2);
      }
      g.restore();
      if (t.el.classList.contains("speaking")) { g.strokeStyle = "#e2bb5c"; g.lineWidth = 4; g.beginPath(); g.roundRect(x, y, cw, ch, 14); g.stroke(); }
      g.font = "500 20px Inter, sans-serif"; g.textAlign = "left"; g.textBaseline = "alphabetic";
      const tw = g.measureText(t.name).width;
      g.fillStyle = "rgba(0,0,0,.6)"; g.beginPath(); g.roundRect(x + 10, y + ch - 44, tw + 22, 32, 8); g.fill();
      g.fillStyle = "#fff"; g.fillText(t.name, x + 21, y + ch - 21);
    });
    if (logo?.complete) g.drawImage(logo, W - 160, H - 118, 140, 140 * logo.height / logo.width);
  }
  async function start() {
    canvas = document.createElement("canvas"); canvas.width = 1280; canvas.height = 720; g = canvas.getContext("2d");
    logo = new Image(); logo.src = "logo.png";
    ensureDest();
    if (localStream?.getAudioTracks().length) { try { Sound.ctx.createMediaStreamSource(localStream).connect(dest); } catch {} }
    tiles.forEach((t, id) => id !== "me" && addAudio(t.stream));
    drawTimer = setInterval(draw, 1000 / 24);
    const stream = new MediaStream([...canvas.captureStream(24).getVideoTracks(), ...dest.stream.getAudioTracks()]);
    const d = new Date();
    const name = `Soulora session ${d.toLocaleDateString("en-GB").replace(/\//g, "-")} ${d.toTimeString().slice(0, 5).replace(":", "-")}`;
    stopPromise = Drive.start(stream, name, { bitrate: 2_000_000 });
  }
  async function stop() { Drive.stop(); await stopPromise; clearInterval(drawTimer); }
  return { start, stop, addAudio };
})();

function showRecToGuest(on) {
  $("recBadge").classList.toggle("hidden", !on);
  toast(on ? "🔴 The coach started recording this session" : "Recording stopped");
}
async function toggleRecord() {
  closeSheets();
  if (Drive.isRecording()) {
    $("recBadge").classList.add("hidden");
    $("mRecTxt").textContent = "Record to Google Drive"; $("mRecSub").textContent = "Saves on phone too, if internet drops";
    setIcon($("mRec"), "i-rec");
    broadcast({ t: "rec", on: false });
    await Rec.stop(); toast("Recording stopped · uploading");
    return;
  }
  if (!Drive.tokenValid()) Drive.signIn();
  await Rec.start();
  broadcast({ t: "rec", on: true });
  $("recBadge").classList.remove("hidden");
  $("mRecTxt").textContent = "Stop recording"; $("mRecSub").textContent = "Uploads to Drive, then deletes from phone";
  setIcon($("mRec"), "i-stop");
  toast("Recording started");
}
$("mRec").onclick = toggleRecord;

// Drive engine hooks
const mb = b => (b / 1048576).toFixed(1) + " MB";
Drive.init({ clientId: CONFIG.googleClientId, folder: CONFIG.driveFolder, allowedEmail: CONFIG.coachEmail }, {
  status: m => { toast(m); $("lobbyStatus").textContent = m; },
  stats: s => {
    $("recStats").classList.toggle("hidden", !s.active);
    $("recStats").textContent = `In Drive ${mb(s.inDrive)} · Backup on phone ${mb(s.onPhone)}`;
  },
  link: url => {
    $("recLink").href = url; $("recLink").textContent = url; $("recStats").classList.add("hidden");
    if ($("bye").classList.contains("active")) $("byeText").insertAdjacentHTML("beforeend", `<br><br>Recording: <a style="color:var(--gold2)" href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>`);
    else openSheet("linkSheet");
  },
  needAuth: () => { $("authBar").classList.remove("hidden"); navigator.vibrate?.(200); },
  authed: email => { $("authBar").classList.add("hidden"); $("btnGoogle").querySelector("span").textContent = "Google Drive connected · " + email; },
  pending: list => {
    const box = $("pending"); box.innerHTML = "";
    list.forEach(j => {
      const d = document.createElement("div"); d.className = "job";
      d.innerHTML = `<div>Backup waiting: <b></b></div><div style="color:var(--z-mut);font-size:12px">${mb(j.written - j.uploaded)} on phone</div>
        <div class="row"><button>Upload</button><button>Save</button><button>Discard</button></div>`;
      d.querySelector("b").textContent = j.name;
      const [u, s, x] = d.querySelectorAll("button");
      u.onclick = () => { if (!Drive.tokenValid()) Drive.signIn(); Drive.resumeJob(j); };
      s.onclick = () => Drive.exportJob(j);
      x.onclick = () => confirm("Delete this backup? Parts not uploaded will be lost.") && Drive.discardJob(j);
      box.appendChild(d);
    });
  }
});
$("btnGoogle").onclick = () => Drive.signIn();
$("btnRestart").onclick = () => location.reload();
$("authBar").onclick = () => Drive.signIn();
$("btnCopyRec").onclick = async () => { await navigator.clipboard.writeText($("recLink").href); toast("Link copied"); };
$("btnWaRec").onclick = () => open("https://wa.me/?text=" + encodeURIComponent("🪷 Soulora session recording: " + $("recLink").href), "_blank");
addEventListener("offline", () => $("netBadge").classList.remove("hidden"));
addEventListener("online", () => $("netBadge").classList.add("hidden"));
addEventListener("beforeunload", e => { if (Drive.isRecording() || (peer && !leaving)) { e.preventDefault(); e.returnValue = ""; } });
if ("serviceWorker" in navigator && !isLocalTest) navigator.serviceWorker.register("sw.js");

// =====================================================================
// ONE TAP INSTALL (Android) · 2 step hint (iPhone)
// =====================================================================
function setupInstall() {
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  if (!isHost || standalone || sessionStorage.getItem("soulora_install_x")) return;   // guests join in the browser, no install
  const bar = $("installBar"), hint = $("installHint"), btn = $("btnInstall");
  new MutationObserver(() => document.body.classList.toggle("has-install", !bar.classList.contains("hidden"))).observe(bar, { attributes: true, attributeFilter: ["class"] });
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  let prompt = null;
  addEventListener("beforeinstallprompt", e => { e.preventDefault(); prompt = e; hint.textContent = "Free · installs in one tap"; if (!entered) bar.classList.remove("hidden"); });
  addEventListener("appinstalled", () => { bar.classList.add("hidden"); toast("🪷 Soulora installed on your home screen"); });
  if (isIOS) {
    hint.innerHTML = "Tap <b style='font-family:inherit;font-size:13px'>Share ⬆</b> then <b style='font-family:inherit;font-size:13px'>Add to Home Screen</b>";
    btn.textContent = "How?";
    btn.onclick = () => alert("1. Tap the Share button ⬆ at the bottom of Safari\n2. Choose \"Add to Home Screen\"\n3. Tap Add");
    setTimeout(() => !entered && bar.classList.remove("hidden"), 1500);
  } else {
    btn.onclick = async () => {
      if (prompt) { prompt.prompt(); const r = await prompt.userChoice; prompt = null; if (r.outcome === "accepted") bar.classList.add("hidden"); }
      else alert("Tap the ⋮ menu at the top right of Chrome, then \"Install app\" or \"Add to Home screen\".");
    };
    setTimeout(() => !entered && bar.classList.remove("hidden"), 6000);
  }
  $("btnInstallX").onclick = () => { bar.classList.add("hidden"); sessionStorage.setItem("soulora_install_x", "1"); };
}
