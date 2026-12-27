const $ = (id) => document.getElementById(id);
const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const isGuest = false; // protocole v2 : tous les inscrits sont des contacts
const ME = 'me'; // cote invite, une seule conversation
let ws, pc, localStream, recorder, vapidKey, current = isGuest ? ME : null, callCode = null, lines = [], pending = [];
let wanted = new URLSearchParams(location.search).get('g');
let regName = null;

const send = (msg) => ws?.readyState === 1 && ws.send(JSON.stringify(msg));
const signal = (data) => send({ type: 'signal', to: callCode, data });
const lineName = (gid) => (gid === 'group' ? 'Groupe' : lines.find((l) => l.id === gid)?.name || 'Contact');

function view(id) {
  ['login', 'home', 'chat'].forEach((v) => { $(v).hidden = v !== id; });
  $('back').hidden = id !== 'chat' || isGuest;
  $('callBtn').hidden = id !== 'chat';
  $('bell').hidden = id !== (isGuest ? 'chat' : 'home') || !canPush() || Notification.permission === 'granted';
  if (id !== 'chat') $('title').textContent = 'Vocal';
}

$('enter').onclick = () => {
  regName = $('pair').value.trim();
  if (!regName) return;
  if (ws?.readyState === 1) send({ type: 'register', name: regName });
  else if (ws?.readyState !== 0) connect();
};

function connect() {
  ws = new SupaSocket();
  ws.onopen = () => {
    askPermissions();
    if (localStorage.token) send({ type: 'hello', token: localStorage.token });
    else if (regName) send({ type: 'register', name: regName });
    send({ type: 'visible', value: !document.hidden });
  };
  ws.onmessage = ({ data }) => handle(JSON.parse(data));
  ws.onclose = (e) => {
    $('callBtn').disabled = true;
    if (e.code === 4001) {
      localStorage.removeItem('token');
      $('status').textContent = 'Session perdue : saisissez votre nom';
      view('login');
      return;
    }
    $('status').textContent = 'Reconnexion...';
    setTimeout(connect, 3000);
  };
}

document.onvisibilitychange = () => {
  if (document.hidden && recorder?.state === 'recording') stopRecording(false);
  send({ type: 'visible', value: !document.hidden });
};

let chain = Promise.resolve();
function handle(msg) {
  if (msg.type === 'registered') localStorage.token = msg.token;
  if (msg.type === 'welcome') {
    registerFcm();
    vapidKey = msg.key;
    $('status').textContent = 'Connecté';
    if (isGuest) {
      if ($('chat').hidden) view('chat');
      updateHeader();
    } else if (!$('login').hidden) view('home');
    if (current) send({ type: 'open', with: current });
    if (canPush() && Notification.permission === 'granted') subscribe();
  }
  if (msg.type === 'users') renderUsers(msg);
  if (msg.type === 'room') groupInfo.members = msg.members;
  if (msg.type === 'deleted' && msg.with === current) removeVoice(msg.id);
  if (msg.type === 'error') alert(msg.text);
  if (msg.type === 'history' && msg.with === current) {
    resetGlobe();
    msg.voices.forEach(addVoice);
  }
  if (msg.type === 'voice' && msg.with === current) addVoice(msg.voice);
  // les signaux sont traites dans l'ordre d'arrivee
  if (msg.type === 'signal') chain = chain.then(() => onSignal(msg.from, msg.data)).catch(fail);
}

function button(label, onclick, cls = 'ghost') {
  const b = document.createElement('button');
  b.textContent = label;
  b.className = cls;
  b.onclick = onclick;
  return b;
}

let groupInfo = { last: 0, members: [] };

function contact(id, name, on, letter) {
  const item = button('', () => openLine(id), 'line');
  const avatar = document.createElement('div');
  avatar.className = on ? 'avatar on' : 'avatar';
  avatar.textContent = letter;
  const text = document.createElement('div');
  text.textContent = name;
  item.append(avatar, text);
  item.style.flex = '1';
  return item;
}

function renderUsers({ users, group, admin }) {
  lines = users.sort((a, b) => b.last - a.last);
  groupInfo = group;
  $('list').textContent = '';
  const top = document.createElement('div');
  top.className = 'row';
  top.append(contact('group', `Groupe (${group.members.length} en conférence)`, group.members.length > 0, '#'));
  $('list').append(top);
  for (const u of lines) {
    const row = document.createElement('div');
    row.className = 'row';
    row.append(contact(u.id, u.name, u.online, u.name[0].toUpperCase()));
    if (admin) {
      const del = document.createElement('button');
      del.textContent = 'Suppr.';
      del.onclick = () => {
        if (del.textContent === 'Confirmer ?') return send({ type: 'deleteUser', id: u.id });
        del.textContent = 'Confirmer ?';
        setTimeout(() => { del.textContent = 'Suppr.'; }, 3000);
      };
      row.append(del);
    }
    $('list').append(row);
  }
  if (current) updateHeader();
}

function updateHeader() {
  $('title').textContent = lineName(current);
  $('callBtn').disabled = current === 'group' || !lines.find((l) => l.id === current)?.online;
}

function openLine(gid) {
  if (recorder?.state === 'recording') stopRecording(false);
  current = gid;
  resetGlobe();
  view('chat');
  updateHeader();
  send({ type: 'open', with: gid });
}

$('back').onclick = () => {
  if (recorder?.state === 'recording') stopRecording(false);
  current = null;
  view('home');
};

const SLOTS = 12; // planètes visibles sur l'orbite
const AUTO = 0.14; // rotation automatique, rad/s
const T = 0.3; // inclinaison de l'orbite
let items = []; // du plus ancien au plus récent
let win = 0; // fenêtre de 12 quand il y a plus de messages
let spin = 0, vel = AUTO, dragging = false, lastDrag = 0;
let sun = null, orbitBack = null, orbitFront = null, playing = null;
let R = 150, boxW = 0;
const keys = new Set();

function addVoice({ id, mine, data, time }) {
  const fromAdmin = isGuest ? !mine : mine;
  const div = document.createElement('div');
  div.className = 'msg ' + (fromAdmin ? 'admin' : 'guest');
  div.title = new Date(time).toLocaleTimeString('fr', { hour: '2-digit', minute: '2-digit' });
  div.dataset.id = id;
  if (mine) { // appui long (0,7 s) : supprimer son propre message
    let t;
    const stop = () => clearTimeout(t);
    div.addEventListener('pointerdown', () => {
      t = setTimeout(() => {
        lastDrag = Date.now();
        if (confirm('Supprimer ce message ?')) send({ type: 'delete', with: current, id });
      }, 700);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((e) => div.addEventListener(e, stop));
  }
  const num = document.createElement('span');
  num.className = 'num';
  num.textContent = items.length + 1;
  const fx = document.createElement('span');
  fx.className = 'fx';
  div.append(num, fx);
  const audio = new Audio();
  audio.preload = 'metadata';
  audio.src = data;
  const flash = (t) => { fx.textContent = t; fx.classList.remove('show'); void fx.offsetWidth; fx.classList.add('show'); };
  const idle = () => div.classList.remove('playing');
  audio.onpause = idle;
  audio.onended = idle;
  div.onclick = () => {
    if (Date.now() - lastDrag < 300) return;
    if (!audio.paused) { audio.pause(); flash('⏸'); return; }
    if (playing && playing !== audio) playing.pause();
    playing = audio;
    audio.play().catch(() => {});
    div.classList.add('playing');
    flash('▶');
  };
  items.push(div);
  $('messages').append(div);
  win = 0;
}

function removeVoice(id) {
  const i = items.findIndex((d) => d.dataset.id === id);
  if (i < 0) return;
  items[i].remove();
  items.splice(i, 1);
  items.forEach((d, k) => { d.querySelector('.num').textContent = k + 1; });
}

// système solaire : la croix est le soleil, les vocaux sont des sphères numérotées sur une orbite inclinée
function resetGlobe() {
  const box = $('messages');
  box.textContent = '';
  items = [];
  win = 0;
  boxW = 0;
  orbitBack = document.createElement('div');
  orbitBack.className = 'orbit';
  orbitFront = document.createElement('div');
  orbitFront.className = 'orbit front';
  sun = document.createElement('div');
  sun.id = 'sun';
  box.append(orbitBack, sun, orbitFront);
}
function size() {
  const w = $('messages').clientWidth;
  if (!w || w === boxW) return;
  boxW = w;
  R = Math.min(w * 0.34, 135);
  orbitBack.style.zIndex = 0;
  sun.style.zIndex = Math.round(R);
  orbitFront.style.zIndex = Math.round(R) + 1;
  [orbitBack, orbitFront].forEach((o) => { o.style.width = 2 * R + 'px'; o.style.height = 2 * R * T + 'px'; });
}
function layout() {
  const n = items.length;
  const x = Math.max(1, Math.min(n, SLOTS)); // sphères visibles : angle entre deux consécutives = 2π/x
  items.forEach((el, i) => {
    const slot = n - 1 - i - win; // 0 = le plus récent de la fenêtre
    if (slot < 0 || slot >= x) { el.style.opacity = 0; el.style.pointerEvents = 'none'; return; }
    const a = (slot * 2 * Math.PI) / x + spin;
    const px = R * Math.sin(a);
    const z = R * Math.cos(a);
    el.style.transform = `translate(-50%, -50%) translate3d(${px}px, ${z * T}px, ${z}px)`;
    el.style.zIndex = Math.round(z + R) + 2;
    el.style.opacity = 0.4 + (0.6 * (z + R)) / (2 * R);
    el.style.pointerEvents = 'auto';
  });
}

let lastT = 0;
function tick(t) {
  const dt = Math.min(0.05, (t - lastT) / 1000 || 0);
  lastT = t;
  if (sun && !$('chat').hidden) {
    size();
    if (!dragging) {
      const target = keys.size ? 0 : AUTO;
      vel += (target - vel) * Math.min(1, dt * (keys.size ? 12 : 2.5));
      spin += vel * dt;
    }
    layout();
  }
  requestAnimationFrame(tick);
}

(function () {
  const box = $('messages');
  let down = null;
  box.addEventListener('pointerdown', (e) => {
    down = { x: e.clientX, y: e.clientY, lx: e.clientX, lt: performance.now(), win, axis: null, id: e.pointerId };
  });
  box.addEventListener('pointermove', (e) => {
    if (!down) return;
    const dx = e.clientX - down.x;
    const dy = e.clientY - down.y;
    if (!down.axis && Math.max(Math.abs(dx), Math.abs(dy)) > 8) {
      down.axis = Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v';
      dragging = true;
      box.setPointerCapture(down.id);
    }
    if (down.axis === 'h') {
      const now = performance.now();
      const d = (e.clientX - down.lx) * 0.012;
      spin += d;
      vel = Math.max(-8, Math.min(8, d / Math.max(0.016, (now - down.lt) / 1000)));
      down.lx = e.clientX;
      down.lt = now;
    } else if (down.axis === 'v') {
      win = Math.min(Math.max(0, items.length - SLOTS), Math.max(0, down.win + Math.round(-dy / 45)));
    }
  });
  const end = () => {
    if (down) {
      if (down.axis) lastDrag = Date.now();
      if (performance.now() - down.lt > 80) vel = 0;
    }
    dragging = false;
    down = null;
  };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  box.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (items.length > SLOTS) win = Math.min(items.length - SLOTS, Math.max(0, win + Math.sign(e.deltaY)));
    else spin += e.deltaY * 0.004;
  }, { passive: false });
  // une touche maintenue met la rotation en pause, elle reprend au relâchement
  window.addEventListener('keydown', (e) => keys.add(e.code));
  window.addEventListener('keyup', (e) => keys.delete(e.code));
  window.addEventListener('blur', () => keys.clear());
  window.addEventListener('resize', () => { boxW = 0; });
  resetGlobe();
  requestAnimationFrame(tick);
})();

// onde : une barre toutes les 50 ms, qui defile
function drawWave(stream) {
  const audioCtx = new AudioContext();
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 1024;
  audioCtx.createMediaStreamSource(stream).connect(analyser);
  const samples = new Uint8Array(analyser.fftSize);
  const canvas = $('wave');
  canvas.hidden = false;
  canvas.width = canvas.clientWidth;
  canvas.height = canvas.clientHeight;
  const g = canvas.getContext('2d');
  const levels = [];
  const timer = setInterval(() => {
    analyser.getByteTimeDomainData(samples);
    const peak = samples.reduce((max, v) => Math.max(max, Math.abs(v - 128)), 0) / 128;
    levels.push(peak);
    if (levels.length > canvas.width / 5) levels.shift();
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = '#fbbf24';
    levels.forEach((level, i) => {
      const h = Math.max(3, Math.min(1, level * 1.8) * (canvas.height - 12));
      g.fillRect(canvas.width - (levels.length - i) * 5, (canvas.height - h) / 2, 3, h);
    });
  }, 50);
  return () => {
    clearInterval(timer);
    audioCtx.close();
    canvas.hidden = true;
  };
}

let keep = true;
function stopRecording(sendIt) {
  keep = sendIt;
  recorder.stop();
}

$('cancel').onclick = () => stopRecording(false);
$('record').onclick = async () => {
  if (recorder?.state === 'recording') return stopRecording(true);
  const gid = current;
  $('record').disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (current !== gid) {
      stream.getTracks().forEach((t) => t.stop());
    } else {
      const chunks = [];
      recorder = new MediaRecorder(stream, { audioBitsPerSecond: 32000 });
      recorder.ondataavailable = (e) => chunks.push(e.data);
      const stopWave = drawWave(stream);
      const limit = setTimeout(() => stopRecording(true), 60000);
      recorder.onstop = () => {
        clearTimeout(limit);
        stopWave();
        stream.getTracks().forEach((t) => t.stop());
        $('record').textContent = 'Enregistrer un vocal';
        $('record').classList.remove('on');
        $('cancel').hidden = true;
        if (!keep) return;
        const reader = new FileReader();
        reader.onload = () => {
          if (ws.readyState !== 1) return alert('Hors ligne : vocal non envoyé');
          send({ type: 'voice', to: gid, data: reader.result });
        };
        reader.readAsDataURL(new Blob(chunks, { type: recorder.mimeType }));
      };
      recorder.start();
      $('record').textContent = 'Envoyer';
      $('record').classList.add('on');
      $('cancel').hidden = false;
    }
  } catch (err) {
    alert('Micro indisponible : ' + err.message);
  }
  $('record').disabled = false;
};

function canPush() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

async function subscribe() {
  try {
    const registration = await navigator.serviceWorker.ready;
    const key = Uint8Array.from(atob(vapidKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const sub = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    send({ type: 'subscribe', sub });
  } catch (err) {
    alert('Notifications indisponibles : ' + err.message);
  }
}

$('bell').onclick = async () => {
  if (await Notification.requestPermission() !== 'granted') return alert('Notifications refusées');
  $('bell').hidden = true;
  subscribe();
};

let asked = false, offer = null;
async function askPermissions() {
  if (asked) return;
  asked = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
    stream.getTracks().forEach((t) => t.stop());
  } catch (err) {
    asked = false;
    alert('Autorisez le micro et la caméra pour les vocaux et les appels.');
  }
}

// pont APK Android : transmet le jeton FCM au serveur
function registerFcm() {
  const token = window.Android?.fcmToken();
  if (token) send({ type: 'fcm', token });
}
window.registerFcm = registerFcm;

async function setup() {
  localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
  $('local').srcObject = localStream;
  $('call').hidden = false;
  pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  pc.onicecandidate = (e) => e.candidate && signal({ candidate: e.candidate });
  pc.ontrack = (e) => { $('remote').srcObject = e.streams[0]; };
  pc.onconnectionstatechange = () => {
    if (pc?.connectionState === 'failed') {
      signal({ bye: true });
      endCall();
      alert('Connexion vidéo impossible sur ce réseau (serveur TURN nécessaire)');
    }
  };
}

function endCall() {
  pc?.close();
  localStream?.getTracks().forEach((t) => t.stop());
  pc = localStream = callCode = null;
  pending = [];
  offer = null;
  $('ring').hidden = true;
  $('remote').srcObject = null;
  $('call').hidden = true;
}

function fail(err) {
  signal({ bye: true });
  endCall();
  alert('Appel impossible : ' + err.message);
}

$('callBtn').onclick = async () => {
  if (pc || !current) return;
  if (recorder?.state === 'recording') stopRecording(false);
  callCode = current;
  try {
    await setup();
    await pc.setLocalDescription(await pc.createOffer());
    signal({ sdp: pc.localDescription });
  } catch (err) { fail(err); }
};

$('hangup').onclick = () => { signal({ bye: true }); endCall(); };

async function onSignal(gid, { sdp, candidate, bye }) {
  const refuse = () => send({ type: 'signal', to: gid, data: { bye: true } });
  if (sdp?.type === 'offer') {
    if (callCode) return refuse();
    callCode = gid;
    offer = sdp;
    $('ringText').textContent = `Appel vidéo de ${lineName(gid)}`;
    $('ring').hidden = false;
    navigator.vibrate?.([500, 300, 500, 300, 500]);
    return;
  }
  if (gid !== callCode) return;
  if (bye) return endCall();
  if (candidate) {
    if (pc?.remoteDescription) await pc.addIceCandidate(candidate);
    else pending.push(candidate);
    return;
  }
  await pc.setRemoteDescription(sdp);
  for (const c of pending.splice(0)) await pc.addIceCandidate(c);
}

$('answer').onclick = async () => {
  if (!offer) return;
  const sdp = offer;
  offer = null;
  $('ring').hidden = true;
  if (recorder?.state === 'recording') stopRecording(false);
  try {
    await setup();
    await pc.setRemoteDescription(sdp);
    for (const c of pending.splice(0)) await pc.addIceCandidate(c);
    await pc.setLocalDescription(await pc.createAnswer());
    signal({ sdp: pc.localDescription });
  } catch (err) { fail(err); }
};
$('refuse').onclick = () => { signal({ bye: true }); endCall(); };

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js');
  navigator.serviceWorker.addEventListener('message', ({ data }) => {
    if (!isGuest && lines.some((l) => l.id === data.gid)) openLine(data.gid);
  });
}
if (localStorage.token) connect();
