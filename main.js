// Public web config (safe to commit; access is controlled by Firestore rules).
// Set to null for local in-memory mode.
const MY_FIREBASE_CONFIG = {
  apiKey: 'AIzaSyA5cWQ7-6CTdN5tunnO-AIX1uX4LtlgxJM',
  authDomain: 'zine-348db.firebaseapp.com',
  projectId: 'zine-348db',
  storageBucket: 'zine-348db.firebasestorage.app',
  messagingSenderId: '537890601612',
  appId: '1:537890601612:web:1373e1dc1cdc99f4a7d9a9'
};

import { createVoice } from './voice.js';

const FIREBASE = 'https://www.gstatic.com/firebasejs/11.6.1';
const EMOJI = ['👍', '❤️', '🔥'];
const MAX_SHOWN = 200;

const appId = typeof __app_id !== 'undefined' ? __app_id : 'zine-self-hosted';
const firebaseConfig = MY_FIREBASE_CONFIG ||
  (typeof __firebase_config !== 'undefined' ? JSON.parse(__firebase_config) : null);

const $ = (id) => document.getElementById(id);

// All user data goes through textContent / properties, never innerHTML.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const avatarFor = (name) =>
  `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(name)}&backgroundColor=e05a40`;

// Uploaded pictures are small JPEG data URLs. Anything else falls back to the cartoon.
const isPhoto = (s) => typeof s === 'string' && s.startsWith('data:image/jpeg;base64,');
const avatarOf = (uid, name) => (isPhoto(state.photos[uid]) ? state.photos[uid] : avatarFor(name));

function loadPhoto() {
  try { return localStorage.getItem('zine-photo') || ''; } catch { return ''; }
}

function loadName() {
  try { return localStorage.getItem('zine-name') || 'Guest'; } catch { return 'Guest'; }
}

const DEFAULT_SPACES = [
  { id: 'dm', name: 'Notes', channels: [
    { id: 'notes', name: 'my-notes', type: 'text', category: 'PERSONAL', topic: 'A quiet space for your own notes.' }
  ] },
  { id: 'home', name: 'Home', channels: [
    { id: 'lobby', name: 'lobby', type: 'text', category: 'ROOMS', topic: 'Main room for you and your friends.' },
    { id: 'voice-lounge', name: 'Lounge', type: 'voice', category: 'VOICE' }
  ] }
];

const state = {
  me: { id: 'me', name: loadName() },
  spaces: [...DEFAULT_SPACES],
  spaceId: 'home',
  roomId: 'lobby',
  query: '',
  isAdmin: false,
  photos: { me: loadPhoto() }, // uid -> picture
  local: {} // roomId -> messages (offline mode, plus private notes)
};

let cloud = null;
let voice = null;           // { fs, db }
let stopMessages = null;    // unsubscribe for the open room
let messages = [];
const nodes = new Map();    // message id -> DOM node, so only new messages animate

const space = () => state.spaces.find((s) => s.id === state.spaceId);
const room = () => space()?.channels.find((c) => c.id === state.roomId);
const isPrivate = () => state.roomId === 'notes'; // notes never leave this device
const path = (name) => ['artifacts', appId, 'public', 'data', name];

/* ---------- cloud ---------- */

// Cloud mode: Google sign-in, then Firestore rules check the email allowlist.
async function initCloud() {
  if (!firebaseConfig) return;
  gate('Connecting…');
  try {
    // Loaded only when configured, so local mode downloads no Firebase code.
    const [{ initializeApp }, authMod, fs] = await Promise.all(
      ['app', 'auth', 'firestore'].map((m) => import(`${FIREBASE}/firebase-${m}.js`))
    );
    const app = initializeApp(firebaseConfig);
    const auth = authMod.getAuth(app);
    const db = fs.getFirestore(app);
    const provider = new authMod.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });

    // Reload after sign-out so no chat data stays on screen.
    const signOut = () => Promise.resolve(voice?.leave()).then(() => authMod.signOut(auth)).then(() => location.reload()).catch(fail('Sign out failed.'));
    $('signout').onclick = signOut;
    $('login-switch').onclick = signOut;
    // The popup must open straight from the tap, or browsers block it.
    $('login-btn').onclick = () => authMod.signInWithPopup(auth, provider)
      .catch((err) => gate(`Sign-in failed (${err.code}). Try again in Chrome or Safari.`, true));

    authMod.onAuthStateChanged(auth, (user) => {
      // Old anonymous sessions count as signed out.
      if (!user || user.isAnonymous) return gate('Use the Google account you were invited with.', true);
      gate('Checking the guest list…');
      // Admin = your own guest-list entry has admin: true (set in the Firebase console only).
      fs.getDoc(fs.doc(db, 'allowlist', user.email))
        .then((snap) => snap.data()?.admin === true, () => false)
        .then((admin) => {
          state.isAdmin = admin;
          $('console-btn').hidden = !admin;
          adminCtx = { fs, db, email: user.email };
          start(fs, db, user);
        });
    });
  } catch (err) {
    console.error(err);
    gate('Could not reach the server. Check your connection and reload.');
  }
}

function gate(text, canSignIn = false) {
  $('login-status').textContent = text;
  $('login-btn').hidden = false;
  $('login-btn').disabled = !canSignIn;
  $('login-switch').hidden = true;
  if (!$('login-dialog').open) $('login-dialog').showModal();
}

function watchPhotos(fs, db) {
  fs.onSnapshot(fs.collection(db, ...path('nexus_profiles')), (snap) => {
    state.photos = Object.fromEntries(snap.docs.map((d) => [d.id, d.data().photo]));
    renderMe();
    for (const img of $('feed').querySelectorAll('img[data-uid]')) {
      img.src = avatarOf(img.dataset.uid, img.dataset.name);
    }
  }, fail('Could not load pictures.'));
}

function start(fs, db, user) {
  state.me.id = user.uid;
  let ready = false;
  fs.onSnapshot(fs.collection(db, ...path('nexus_servers')), (snap) => {
    const remote = snap.docs.map((d) => {
      const data = d.data();
      return { id: d.id, name: String(data.name || 'Space'), channels: Array.isArray(data.channels) ? data.channels : [] };
    });
    state.spaces = [...DEFAULT_SPACES, ...remote];
    if (!space()) selectSpace('home');
    else { renderSpaces(); renderRooms(); }

    if (ready) return;
    ready = true;
    cloud = { fs, db };
    $('login-dialog').close();
    $('signout').hidden = false;
    watchPhotos(fs, db);
    voice = createVoice({ fs, db, path, uid: user.uid, getName: () => state.me.name, onChange: renderVoice, onError: fail });
    renderMe();
    openRoom();
    toast('Real-time sync connected!');
    if (state.me.name === 'Guest') {
      openDialog('settings-dialog');
      $('settings-form').elements.name.value = (user.displayName || '').split(' ')[0].slice(0, 32);
    }
  }, (err) => {
    console.error(err);
    stopMessages?.();
    cloud = null;
    $('feed').replaceChildren();
    gate(err.code === 'permission-denied'
      ? `${user.email} isn't on the guest list. Ask the owner to add it, then reload.`
      : 'Could not load ZINE. Reload to try again.');
    $('login-btn').hidden = true;
    $('login-switch').hidden = false;
  });
}

const fail = (text) => (err) => { console.error(err); toast(text); };

// Subscribe to the open room only, not every message ever sent.
function openRoom() {
  stopMessages?.();
  stopMessages = null;
  nodes.clear();
  $('feed').replaceChildren();
  renderHeader();

  if (cloud && !isPrivate()) {
    messages = [];
    const { fs, db } = cloud;
    const q = fs.query(fs.collection(db, ...path('nexus_messages')), fs.where('channelId', '==', state.roomId));
    let first = true;
    stopMessages = fs.onSnapshot(q, (snap) => {
      messages = snap.docs
        .map((d) => ({ ...d.data(), id: d.id }))
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      renderMessages(!first);
      first = false;
    }, fail('Could not load messages.'));
  } else {
    messages = state.local[state.roomId] ||= [];
  }
  renderMessages(false);
}

/* ---------- rendering ---------- */

function renderSpaces() {
  const pills = state.spaces.map((s) => {
    const b = el('button', { className: 'pill' + (s.id === state.spaceId ? ' active' : ''), textContent: s.name });
    b.dataset.server = s.id;
    return b;
  });
  const add = el('button', { className: 'pill add', textContent: '+', title: 'New Space' });
  add.dataset.open = 'space-dialog';
  $('spaces').replaceChildren(...pills, add);
}

function renderRooms() {
  const s = space();
  $('space-name').textContent = s.name;
  const groups = Map.groupBy
    ? Map.groupBy(s.channels, (c) => c.category || 'ROOMS')
    : s.channels.reduce((m, c) => m.set(c.category || 'ROOMS', [...(m.get(c.category || 'ROOMS') || []), c]), new Map());

  const out = [];
  for (const [category, channels] of groups) {
    out.push(el('div', { className: 'label', textContent: category }));
    for (const c of channels) {
      const live = voice?.room === c.id;
      const b = el('button', {
        className: 'room' + (state.roomId === c.id ? ' active' : '') + (live ? ' live' : '')
      }, el('b', { textContent: c.type === 'voice' ? '♪' : '#' }), el('span', { textContent: c.name }));
      b.onclick = () => (c.type === 'voice' ? joinVoice(c) : selectRoom(c.id));
      out.push(b);
      if (c.type === 'voice') {
        for (const name of voice?.members(c.id) || []) out.push(el('div', { className: 'in-voice', textContent: name }));
      }
    }
  }
  $('channel-list').replaceChildren(...out);
}

function renderHeader() {
  const r = room();
  if (!r) return;
  $('room-name').textContent = `# ${r.name}`;
  $('topic').textContent = r.topic || '';
  $('message-input').placeholder = `Write a note to #${r.name}…`;
  $('welcome').replaceChildren(el('div', { className: 'welcome' },
    el('span', { className: 'label', textContent: space().name }),
    el('h1', { textContent: `#${r.name}` }),
    el('p', { textContent: r.topic || 'Start the conversation below.' })
  ));
}

function createMessage(msg) {
  const name = String(msg.authorName || 'User');
  const actions = el('div', { className: 'actions' }, ...EMOJI.map((emoji) => {
    const b = el('button', { textContent: emoji, title: `React ${emoji}` });
    b.onclick = () => react(msg.id, emoji);
    return b;
  }));
  if (isPrivate() || state.isAdmin || msg.authorId === state.me.id) {
    const del = el('button', { textContent: '🗑️', title: 'Delete message' });
    del.onclick = () => remove(msg.id);
    actions.append(del);
  }
  const avatar = el('img', { src: avatarOf(msg.authorId, name), alt: '', loading: 'lazy' });
  avatar.dataset.uid = msg.authorId;
  avatar.dataset.name = name;
  return el('article', { className: 'msg' },
    avatar,
    el('div', { className: 'body' },
      el('span', { className: 'who', textContent: name }),
      el('time', { textContent: formatTime(msg.createdAt) }),
      el('p', {}, ...formatText(String(msg.content || ''))),
      el('div', { className: 'reactions' })
    ),
    actions
  );
}

// **bold** support, built from text nodes.
const formatText = (text) =>
  text.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? el('strong', { textContent: part }) : part));

function formatTime(ms) {
  const d = new Date(Number(ms) || Date.now());
  const today = d.toDateString() === new Date().toDateString();
  const day = today ? 'Today' : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return `${day} at ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function updateReactions(node, msg) {
  const box = node.querySelector('.reactions');
  for (const [emoji, count] of Object.entries(msg.reactions || {})) {
    let chip = [...box.children].find((c) => c.dataset.emoji === emoji);
    if (!chip) {
      chip = el('button', { className: 'chip pop' });
      chip.dataset.emoji = emoji;
      chip.onclick = () => react(msg.id, emoji);
      box.append(chip);
    }
    const text = `${emoji} ${Number(count) || 0}`;
    if (chip.textContent && chip.textContent !== text) {
      chip.classList.remove('pop');
      void chip.offsetWidth; // restart animation
      chip.classList.add('pop');
    }
    chip.textContent = text;
  }
}

// Keyed update: reuse existing nodes instead of rebuilding the whole feed.
function renderMessages(animate = true) {
  const box = $('messages');
  const feed = $('feed');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const q = state.query.toLowerCase();
  const shown = (q ? messages.filter((m) => String(m.content).toLowerCase().includes(q)) : messages).slice(-MAX_SHOWN);
  const ids = new Set(shown.map((m) => m.id));

  for (const [id, node] of nodes) {
    if (!ids.has(id)) { node.remove(); nodes.delete(id); }
  }

  let added = false;
  shown.forEach((msg, i) => {
    let node = nodes.get(msg.id);
    if (!node) {
      node = createMessage(msg);
      if (animate) node.classList.add('enter');
      nodes.set(msg.id, node);
      added = true;
    }
    updateReactions(node, msg);
    if (feed.children[i] !== node) feed.insertBefore(node, feed.children[i] || null);
  });

  if (!animate || (added && atBottom)) {
    box.scrollTo({ top: box.scrollHeight, behavior: animate ? 'smooth' : 'instant' });
  }
}

function renderMe() {
  const src = avatarOf(state.me.id, state.me.name);
  $('me-name').textContent = state.me.name;
  $('me-avatar').src = src;
  $('members').replaceChildren(el('img', { src, alt: state.me.name, title: state.me.name }));
}

/* ---------- actions ---------- */

const drawer = (open) => $('workspace').classList.toggle('drawer', open);

function selectSpace(id) {
  state.spaceId = id;
  const first = space()?.channels.find((c) => c.type === 'text');
  if (first) state.roomId = first.id;
  renderSpaces();
  renderRooms();
  openRoom();
}

function selectRoom(id) {
  drawer(false);
  if (id === state.roomId) return;
  state.roomId = id;
  renderRooms();
  openRoom();
}

async function send(text) {
  const msg = {
    channelId: state.roomId,
    authorId: state.me.id,
    authorName: state.me.name,
    content: text,
    createdAt: Date.now(),
    reactions: {}
  };
  if (cloud && !isPrivate()) {
    const { fs, db } = cloud;
    try {
      await fs.addDoc(fs.collection(db, ...path('nexus_messages')), msg);
    } catch (err) {
      $('message-input').value ||= text; // don't lose what was typed
      fail('Failed to send message.')(err);
    }
  } else {
    messages.push({ ...msg, id: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}` });
    renderMessages();
  }
}

async function react(id, emoji) {
  if (cloud && !isPrivate()) {
    const { fs, db } = cloud;
    // Atomic increment: two people reacting at once both count.
    await fs.updateDoc(fs.doc(db, ...path('nexus_messages'), id), new fs.FieldPath('reactions', emoji), fs.increment(1))
      .catch(fail('Reaction failed.'));
  } else {
    const msg = messages.find((m) => m.id === id);
    if (!msg) return;
    msg.reactions[emoji] = (msg.reactions[emoji] || 0) + 1;
    renderMessages();
  }
}

async function remove(id) {
  if (!confirm('Delete this message?')) return;
  if (cloud && !isPrivate()) {
    const { fs, db } = cloud;
    // The open-room listener removes it from the feed.
    await fs.deleteDoc(fs.doc(db, ...path('nexus_messages'), id)).catch(fail('Delete failed.'));
  } else {
    const i = messages.findIndex((m) => m.id === id);
    if (i !== -1) messages.splice(i, 1);
    renderMessages();
  }
}

async function createSpace(name) {
  const stamp = Date.now();
  const data = {
    name,
    channels: [
      { id: `c${stamp}`, name: 'lobby', type: 'text', category: 'ROOMS', topic: `Welcome to ${name}!` },
      { id: `v${stamp}`, name: 'Lounge', type: 'voice', category: 'VOICE' }
    ]
  };
  try {
    let id = `s${stamp}`;
    if (cloud) {
      const { fs, db } = cloud;
      id = (await fs.addDoc(fs.collection(db, ...path('nexus_servers')), data)).id;
    }
    if (!state.spaces.some((s) => s.id === id)) state.spaces.push({ id, ...data });
    selectSpace(id);
    toast(`Space "${name}" created!`);
  } catch (err) {
    fail('Failed to create space.')(err);
  }
}

function joinVoice(channel) {
  if (!voice) return toast('Sign in to use voice');
  voice.join(channel.id);
}

function renderVoice() {
  renderRooms();
  $('voice-bar').hidden = !voice.room;
  if (!voice.room) return;
  const channel = state.spaces.flatMap((s) => s.channels).find((c) => c.id === voice.room);
  $('voice-name').textContent = channel?.name || 'Voice';
  $('voice-status').textContent = voice.status();
  $('mute-voice').textContent = voice.muted ? 'Unmute' : 'Mute';
}

let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2500);
}

/* ---------- admin console ---------- */

// The Firestore rules enforce admin rights. This UI is only a front end.
let adminCtx = null;

function print(line = '') {
  const out = $('console-out');
  out.append(line + '\n');
  out.scrollTop = out.scrollHeight;
}

const col = (name) => adminCtx.fs.collection(adminCtx.db, ...path(name));

async function deleteAll(docs) {
  for (let i = 0; i < docs.length; i += 50) {
    await Promise.all(docs.slice(i, i + 50).map((d) => adminCtx.fs.deleteDoc(d.ref)));
  }
}

const messagesIn = async (roomId) => (await adminCtx.fs.getDocs(
  adminCtx.fs.query(col('nexus_messages'), adminCtx.fs.where('channelId', '==', roomId)))).docs;

const COMMANDS = {
  help() {
    print('users              list the guest list');
    print('add <email>        let someone in');
    print('kick <email>       remove someone');
    print('clear              delete all messages in this room');
    print('wipe               delete all messages everywhere');
    print('spaces             list spaces');
    print('rmspace <name>     delete a space and its messages');
    print('cls                clear the screen');
  },
  cls() { $('console-out').textContent = ''; },
  async users() {
    const { docs } = await adminCtx.fs.getDocs(adminCtx.fs.collection(adminCtx.db, 'allowlist'));
    for (const d of docs) print(d.id + (d.data().admin === true ? '  [admin]' : ''));
  },
  async add(email) {
    if (!/^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/.test(email)) return print('usage: add <email>');
    const ref = adminCtx.fs.doc(adminCtx.db, 'allowlist', email);
    if ((await adminCtx.fs.getDoc(ref)).exists()) return print('already on the list');
    await adminCtx.fs.setDoc(ref, { ok: true });
    print(`added ${email}`);
  },
  async kick(email) {
    if (!email) return print('usage: kick <email>');
    if (email === adminCtx.email.toLowerCase()) return print("you can't kick yourself");
    const ref = adminCtx.fs.doc(adminCtx.db, 'allowlist', email);
    if (!(await adminCtx.fs.getDoc(ref)).exists()) return print('not on the list');
    await adminCtx.fs.deleteDoc(ref);
    print(`removed ${email}`);
  },
  async clear() {
    if (isPrivate()) return print('notes only live on this device. reload to clear them');
    if (!confirm(`Delete ALL messages in #${room().name}?`)) return print('cancelled');
    const docs = await messagesIn(state.roomId);
    await deleteAll(docs);
    print(`deleted ${docs.length} messages`);
  },
  async wipe() {
    if (!confirm('Delete EVERY message in every room? No undo.')) return print('cancelled');
    const { docs } = await adminCtx.fs.getDocs(col('nexus_messages'));
    await deleteAll(docs);
    print(`deleted ${docs.length} messages`);
  },
  spaces() {
    for (const s of state.spaces.slice(DEFAULT_SPACES.length)) print(s.name);
    if (state.spaces.length === DEFAULT_SPACES.length) print('no custom spaces');
  },
  async rmspace(name) {
    const found = state.spaces.slice(DEFAULT_SPACES.length).filter((s) => s.name.toLowerCase() === name);
    if (!found.length) return print('no such space. try: spaces');
    if (!confirm(`Delete ${found.length} space(s) named "${found[0].name}" and their messages?`)) return print('cancelled');
    for (const s of found) {
      for (const c of s.channels) await deleteAll(await messagesIn(c.id));
      await adminCtx.fs.deleteDoc(adminCtx.fs.doc(adminCtx.db, ...path('nexus_servers'), s.id));
    }
    print('space deleted');
  }
};

$('console-btn').onclick = () => {
  if (!$('console-out').textContent) print('ZINE admin. type "help"');
  $('console-dialog').showModal();
  $('console-input').focus();
};

$('console-form').onsubmit = async (e) => {
  e.preventDefault();
  const line = $('console-input').value.trim();
  if (!line) return;
  $('console-input').value = '';
  print(`> ${line}`);
  const [cmd, ...rest] = line.toLowerCase().split(/\s+/);
  if (!Object.hasOwn(COMMANDS, cmd)) return print('unknown command. type "help"');
  try {
    await COMMANDS[cmd](rest.join(' '));
  } catch (err) {
    console.error(err);
    print(`error: ${err.code || err.message}`);
  }
};

/* ---------- events ---------- */

document.addEventListener('click', (e) => {
  const server = e.target.closest('[data-server]');
  if (server) selectSpace(server.dataset.server);
  const opener = e.target.closest('[data-open]');
  if (opener) openDialog(opener.dataset.open);
});

function openDialog(id) {
  const dialog = $(id);
  dialog.returnValue = '';
  const named = id === 'settings-dialog' && state.me.name !== 'Guest';
  dialog.querySelector('input').value = named ? state.me.name : '';
  if (id === 'settings-dialog') {
    pickedPhoto = null;
    $('pfp-file').value = '';
    $('pfp-preview').src = avatarOf(state.me.id, state.me.name);
  }
  dialog.showModal();
}

document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => b.closest('dialog').close()));
$('login-dialog').oncancel = (e) => e.preventDefault();
$('login-dialog').onclose = () => { if (!cloud && firebaseConfig) $('login-dialog').showModal(); };
let pickedPhoto = null; // null = unchanged, '' = remove

// Centre-crop to a 96px square so it stays a few KB.
async function shrink(file) {
  const img = await createImageBitmap(file);
  const side = Math.min(img.width, img.height);
  const canvas = el('canvas', { width: 96, height: 96 });
  canvas.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 96, 96);
  return canvas.toDataURL('image/jpeg', 0.8);
}

$('pfp-file').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    pickedPhoto = await shrink(file);
    $('pfp-preview').src = pickedPhoto;
  } catch (err) {
    fail('Could not read that image.')(err);
  }
};

$('pfp-remove').onclick = () => {
  pickedPhoto = '';
  $('pfp-file').value = '';
  $('pfp-preview').src = avatarFor(state.me.name);
};

async function savePhoto(photo) {
  if (cloud) {
    const { fs, db } = cloud;
    await fs.setDoc(fs.doc(db, ...path('nexus_profiles'), state.me.id), { photo })
      .catch(fail('Could not save picture. Check the rules.'));
  } else {
    state.photos[state.me.id] = photo;
    try { localStorage.setItem('zine-photo', photo); } catch {}
    renderMe();
    openRoom();
  }
}

$('menu-btn').onclick = () => drawer(true);
$('backdrop').onclick = () => drawer(false);
document.addEventListener('keydown', (e) => e.key === 'Escape' && drawer(false));

$('composer').onsubmit = (e) => {
  e.preventDefault();
  const input = $('message-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  send(text);
};

$('search').oninput = (e) => {
  state.query = e.target.value;
  renderMessages(false);
};

$('leave-voice').onclick = () => voice?.leave();
$('mute-voice').onclick = () => { voice?.toggleMute(); renderVoice(); };

$('space-dialog').onclose = (e) => {
  const name = $('space-form').elements.name.value.trim();
  if (e.target.returnValue === 'ok' && name) createSpace(name);
};

$('settings-dialog').onclose = (e) => {
  const name = $('settings-form').elements.name.value.trim();
  if (e.target.returnValue !== 'ok' || !name) return;
  state.me.name = name;
  try { localStorage.setItem('zine-name', name); } catch {}
  renderMe();
  toast('Profile updated!');
  if (pickedPhoto !== null) savePhoto(pickedPhoto);
};

renderMe();
renderSpaces();
renderRooms();
openRoom();
initCloud();
if (!firebaseConfig && state.me.name === 'Guest') openDialog('settings-dialog');
