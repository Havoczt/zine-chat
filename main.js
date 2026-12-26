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

// Respect the OS "reduce motion" setting everywhere we gate animation in JS.
const motionOk = () => !matchMedia('(prefers-reduced-motion: reduce)').matches;

// Local, dependency-free fallback avatar: an initial on a colored circle, built as an
// inline SVG data URI. Used whenever no photo is set, or if the remote avatar service
// (DiceBear) is unreachable — so a broken-image icon is never shown.
const AVATAR_PALETTE = ['#E05A40', '#3DA875', '#4C8BF5', '#C8954B', '#8D6AE0', '#D1495B'];
function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}
function initialAvatar(name) {
  const clean = String(name || '?').trim();
  const letter = (clean[0] || '?').toUpperCase();
  const color = AVATAR_PALETTE[hashStr(clean) % AVATAR_PALETTE.length];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">`
    + `<rect width="64" height="64" rx="16" fill="${color}"/>`
    + `<text x="32" y="33" dy=".36em" text-anchor="middle" `
    + `font-family="Space Grotesk, sans-serif" font-size="28" font-weight="600" fill="#fff">${letter}</text>`
    + `</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const avatarFor = (name) =>
  `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(name)}&backgroundColor=e05a40`;

// Wire up a graceful fallback on any <img> using a remote avatar: if it fails to load
// (offline, blocked, DiceBear down), swap to the local initials avatar instead of
// leaving a broken-image icon on screen.
function withAvatarFallback(img, name) {
  img.onerror = () => { img.onerror = null; img.src = initialAvatar(name); };
  return img;
}

// Uploaded pictures are small JPEG data URLs. Anything else falls back to the cartoon.
const isPhoto = (s) => typeof s === 'string' && s.startsWith('data:image/jpeg;base64,');
const avatarOf = (uid, name) => (isPhoto(state.photos[uid]) ? state.photos[uid] : avatarFor(name));

function loadPhoto() {
  try { return localStorage.getItem('zine-photo') || ''; } catch { return ''; }
}

function loadName() {
  try { return localStorage.getItem('zine-name') || 'Guest'; } catch { return 'Guest'; }
}

// Unread tracking lives entirely on-device: a per-room "I last read up to time T" map.
// Simpler and more private than syncing read-state through Firestore, and it's exactly
// how zine-name/zine-photo already work, so it matches the rest of the app's pattern.
function loadLastRead() {
  try { return JSON.parse(localStorage.getItem('zine-last-read') || '{}'); } catch { return {}; }
}
function saveLastRead() {
  try { localStorage.setItem('zine-last-read', JSON.stringify(state.lastRead)); } catch {}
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
  local: {}, // roomId -> messages (offline mode, plus private notes)
  replyTo: null,   // message being replied to, or null
  attach: null,    // pending image attachment (data URL), or null
  lastRead: loadLastRead() // roomId -> timestamp, for unread badges
};

let cloud = null;
let voice = null;           // { fs, db }
let stopMessages = null;    // unsubscribe for the open room
let messages = [];
const nodes = new Map();    // message id -> DOM node, so only new messages animate
let knownSpaceIds = new Set(state.spaces.map((s) => s.id)); // so only newly-created spaces get an entry pop
const unreadCounts = {};        // roomId -> number of unread messages, for sidebar badges

/* ---------- typing indicator ---------- */
const TYPING_TTL = 6000;     // how long a "typing" doc counts as current
const TYPING_RENEW = 2500;   // how often we refresh it while the user keeps typing
let stopTyping = null;       // unsubscribe for the open room's typing presence
let typingTimer = null;      // renew-while-typing interval
let typingStopTimer = null;  // "they paused" fallback
let typingDocId = null;      // our own typing doc id for the current room
let typingNow = [];          // other people's live typing entries for the open room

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
      img.onerror = null;
      img.src = avatarOf(img.dataset.uid, img.dataset.name);
      withAvatarFallback(img, img.dataset.name);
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
    watchUnread(fs, db);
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
  stopTypingHere();
  cancelReply();
  cancelAttach();
  nodes.clear();
  $('feed').replaceChildren();
  renderHeader();
  animateRoomEnter();
  markRead();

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
      if (!first) markRead(); // keep the open room's own badge at zero as new messages arrive
    }, fail('Could not load messages.'));
    watchTyping(fs, db, state.roomId);
  } else {
    messages = state.local[state.roomId] ||= [];
  }
  renderMessages(false, true);
}

// Watch who else is "typing" in this room: other people's presence docs, filtered to
// this channel and to ones that are still fresh (no cloud function needed — stale
// entries are simply ignored client-side, and writers delete their own doc on stop/send).
function watchTyping(fs, db, roomId) {
  const q = fs.query(fs.collection(db, ...path('nexus_typing')), fs.where('channelId', '==', roomId));
  stopTyping = fs.onSnapshot(q, (snap) => {
    typingNow = snap.docs.map((d) => d.data()).filter((t) => t.uid !== state.me.id);
    renderTyping();
  }, () => {}); // typing is decorative — never surface an error toast for it
}

function stopTypingHere() {
  stopTyping?.();
  stopTyping = null;
  typingNow = [];
  clearTimeout(typingStopTimer);
  clearTypingSoon();
  typingDocId = null; // the doc id is per-room; switching rooms starts a fresh one
  renderTyping();
}

addEventListener('pagehide', () => clearTypingSoon());

setInterval(() => { if (typingNow.length) renderTyping(); }, 2000);

function renderTyping() {
  const row = $('typing-row');
  const live = typingNow.filter((t) => Date.now() - (t.at || 0) < TYPING_TTL);
  if (!live.length) return row.classList.remove('show');
  const names = live.map((t) => String(t.name || 'Someone').split(' ')[0]);
  const text = names.length === 1 ? `${names[0]} is typing`
    : names.length === 2 ? `${names[0]} and ${names[1]} are typing`
    : names.length === 3 ? `${names[0]}, ${names[1]} and ${names[2]} are typing`
    : `${names.length} people are typing`;
  $('typing-names').textContent = text;
  row.classList.add('show');
}

// Called as the user types. Writes/refreshes a tiny presence doc at most once per
// TYPING_RENEW interval (not on every keystroke), and clears itself after a short pause
// or on send — so a closed tab or crashed browser just ages out via TYPING_TTL instead
// of needing any cleanup job.
function noteTyping() {
  clearTimeout(typingStopTimer);
  typingStopTimer = setTimeout(clearTypingSoon, TYPING_TTL - 500);
  if (typingTimer || !cloud || isPrivate()) return;
  pushTyping();
  typingTimer = setInterval(pushTyping, TYPING_RENEW);
}

function pushTyping() {
  if (!cloud || isPrivate()) return;
  const { fs, db } = cloud;
  typingDocId ||= `${state.me.id}_${state.roomId}`;
  fs.setDoc(fs.doc(db, ...path('nexus_typing'), typingDocId), {
    uid: state.me.id, channelId: state.roomId, name: state.me.name, at: Date.now()
  }).catch(() => {});
}

function clearTypingSoon() {
  clearInterval(typingTimer);
  typingTimer = null;
  if (cloud && typingDocId) {
    const { fs, db } = cloud;
    fs.deleteDoc(fs.doc(db, ...path('nexus_typing'), typingDocId)).catch(() => {});
  }
}

/* ---------- unread badges ---------- */

// Mark the currently open room read up to "now", and clear its badge immediately
// (optimistic — feels instant rather than waiting on the listener below to catch up).
function markRead(roomId = state.roomId) {
  state.lastRead[roomId] = Date.now();
  saveLastRead();
  delete unreadCounts[roomId];
  renderRooms();
}

// One listener for recent messages only (at most the last 3 days), counted per room.
let recent = [];
let stopUnread = null;

function countUnread() {
  for (const id of Object.keys(unreadCounts)) delete unreadCounts[id];
  for (const m of recent) {
    if (m.channelId === state.roomId || m.authorId === state.me.id) continue;
    if ((m.createdAt || 0) > (state.lastRead[m.channelId] || 0)) {
      unreadCounts[m.channelId] = (unreadCounts[m.channelId] || 0) + 1;
    }
  }
  renderRooms();
}

function watchUnread(fs, db) {
  if (stopUnread) return;
  const since = Date.now() - 3 * 24 * 60 * 60 * 1000;
  const q = fs.query(fs.collection(db, ...path('nexus_messages')), fs.where('createdAt', '>', since));
  stopUnread = fs.onSnapshot(q, (snap) => {
    recent = snap.docs.map((d) => d.data());
    countUnread();
  }, () => {}); // decorative, so no error toast
}

// A soft cross-fade/rise on the whole column whenever a room is opened or switched,
// so moving between channels feels like one continuous surface rather than a jump-cut.
function animateRoomEnter() {
  if (!motionOk()) return;
  const col = $('column');
  col.classList.remove('room-enter');
  void col.offsetWidth; // restart
  col.classList.add('room-enter');
}

/* ---------- rendering ---------- */

function renderSpaces() {
  const pills = state.spaces.map((s) => {
    const isNew = !knownSpaceIds.has(s.id);
    const b = el('button', { className: 'pill' + (s.id === state.spaceId ? ' active' : '') + (isNew ? ' enter' : ''), textContent: s.name });
    b.dataset.server = s.id;
    return b;
  });
  knownSpaceIds = new Set(state.spaces.map((s) => s.id));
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
      const unread = unreadCounts[c.id] || 0;
      const kids = [el('b', { textContent: c.type === 'voice' ? '♪' : '#' }), el('span', { textContent: c.name })];
      if (unread) kids.push(el('span', { className: 'unread-badge', textContent: unread > 9 ? '9+' : String(unread) }));
      const b = el('button', {
        className: 'room' + (state.roomId === c.id ? ' active' : '') + (live ? ' live' : '')
      }, ...kids);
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
  const actions = el('div', { className: 'actions' });
  if (!isPrivate()) {
    const reply = el('button', { textContent: '↩️', title: 'Reply' });
    reply.onclick = () => startReply(msg);
    actions.append(reply);
  }
  actions.append(...EMOJI.map((emoji) => {
    const b = el('button', { textContent: emoji, title: `React ${emoji}` });
    b.onclick = () => react(msg.id, emoji);
    return b;
  }));
  const mine = msg.authorId === state.me.id;
  if (isPrivate() || mine) {
    const edit = el('button', { textContent: '✏️', title: 'Edit message' });
    edit.onclick = () => startEdit(msg.id);
    actions.append(edit);
  }
  if (isPrivate() || state.isAdmin || mine) {
    const del = el('button', { textContent: '🗑️', title: 'Delete message' });
    del.onclick = () => remove(msg.id);
    actions.append(del);
  }
  const avatar = el('img', { src: avatarOf(msg.authorId, name), alt: '', loading: 'lazy' });
  avatar.dataset.uid = msg.authorId;
  avatar.dataset.name = name;
  withAvatarFallback(avatar, name);

  const body = el('div', { className: 'body' },
    el('span', { className: 'who', textContent: name }),
    el('time', { textContent: formatTime(msg.createdAt) }),
  );
  if (msg.editedAt) body.append(el('span', { className: 'edited-tag', textContent: '(edited)' }));
  if (msg.replyTo) {
    const quote = el('div', { className: 'quote' },
      el('b', { textContent: String(msg.replyAuthor || 'Someone') }),
      el('span', { textContent: String(msg.replySnippet || '') })
    );
    quote.onclick = () => jumpTo(msg.replyTo);
    body.append(quote);
  }
  body.append(el('p', {}, ...formatText(String(msg.content || ''), msg.mentions || [])));
  if (isPhoto(msg.imageUrl)) {
    const img = el('img', { className: 'msg-img', src: msg.imageUrl, alt: 'Attached image', loading: 'lazy' });
    img.onclick = () => window.open(msg.imageUrl, '_blank');
    body.append(img);
  }
  body.append(editBoxFor(msg), el('div', { className: 'reactions' }));

  const article = el('article', { className: 'msg' }, avatar, body, actions);
  article.dataset.id = msg.id;
  article.dataset.edited = String(msg.editedAt || '');
  return article;
}

// Hidden-by-default inline edit box; .msg.editing reveals it and hides the <p> (CSS).
function editBoxFor(msg) {
  const textarea = el('textarea', { value: String(msg.content || ''), maxLength: 2000 });
  const save = el('button', { className: 'primary', type: 'button', textContent: 'Save' });
  const cancel = el('button', { type: 'button', textContent: 'Cancel' });
  save.onclick = () => commitEdit(msg.id, textarea.value.trim());
  cancel.onclick = () => stopEdit(msg.id);
  textarea.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save.click(); }
    if (e.key === 'Escape') cancel.click();
  };
  return el('div', { className: 'edit-box' }, textarea, el('menu', {}, cancel, save));
}

// **bold**, *italics*, `code`, raw URLs, and @mentions — built entirely from text/element
// nodes (never innerHTML), same pattern as the original bold-only formatter.
const MENTION_RE = /@([A-Za-z0-9_]{2,32})/g;

function formatText(text, mentionUids = []) {
  const mentionSet = new Set(mentionUids);
  const out = [];
  // Split on bold/italic/code/url/mention in one pass, keeping delimiters so we know
  // which kind each chunk is: pattern groups are tried in order per match.
  const pattern = /\*\*(.+?)\*\*|(?<!\*)\*(?!\*)(.+?)\*(?!\*)|`([^`]+)`|(https?:\/\/[^\s<]+[^\s<.,:;!?'")\]])|@([A-Za-z0-9_]{2,32})/g;
  let last = 0;
  let m;
  while ((m = pattern.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) out.push(el('strong', { textContent: m[1] }));
    else if (m[2] !== undefined) out.push(el('em', { textContent: m[2] }));
    else if (m[3] !== undefined) out.push(el('code', { textContent: m[3] }));
    else if (m[4] !== undefined) out.push(el('a', { href: m[4], target: '_blank', rel: 'noopener noreferrer', textContent: m[4] }));
    else if (m[5] !== undefined) {
      const isMe = mentionSet.has(state.me.id) && m[5].toLowerCase() === state.me.name.toLowerCase();
      out.push(el('span', { className: 'mention' + (isMe ? ' me' : ''), textContent: `@${m[5]}` }));
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// Flash and scroll to a message already in the feed (used by reply-quote clicks).
function jumpTo(id) {
  const node = nodes.get(id);
  if (!node) return toast('That message isn\u2019t in view right now.');
  node.scrollIntoView({ behavior: motionOk() ? 'smooth' : 'instant', block: 'center' });
  node.classList.remove('highlight');
  void node.offsetWidth;
  node.classList.add('highlight');
}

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
// skipExitAnim is set when switching rooms, so old messages don't play a "removed" animation
// on a feed the user isn't even looking at anymore.
function renderMessages(animate = true, skipExitAnim = false) {
  const box = $('messages');
  const feed = $('feed');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const q = state.query.toLowerCase();
  const shown = (q ? messages.filter((m) => String(m.content).toLowerCase().includes(q)) : messages).slice(-MAX_SHOWN);
  const ids = new Set(shown.map((m) => m.id));

  for (const [id, node] of nodes) {
    if (ids.has(id)) continue;
    nodes.delete(id);
    if (!motionOk() || skipExitAnim || !node.isConnected) { node.remove(); continue; }
    // Soft exit: shrink/fade out in place instead of an instant pop, then detach.
    node.classList.add('leave');
    node.addEventListener('animationend', () => node.remove(), { once: true });
  }

  let added = false;
  let newCount = 0;
  shown.forEach((msg, i) => {
    let node = nodes.get(msg.id);
    if (node && node.dataset.edited !== String(msg.editedAt || '')) {
      const fresh = createMessage(msg);
      node.replaceWith(fresh);
      nodes.set(msg.id, fresh);
      node = fresh;
    }
    if (!node) {
      node = createMessage(msg);
      if (animate && motionOk()) {
        node.classList.add('enter');
        // Gentle stagger for messages that arrive together (e.g. first load of a room),
        // capped so a big backlog doesn't take forever to finish animating.
        node.style.animationDelay = `${Math.min(newCount, 10) * 45}ms`;
        newCount++;
      }
      nodes.set(msg.id, node);
      added = true;
    }
    updateReactions(node, msg);
    if (feed.children[i] !== node) feed.insertBefore(node, feed.children[i] || null);
  });

  if (!animate || (added && atBottom)) {
    box.scrollTo({ top: box.scrollHeight, behavior: animate && motionOk() ? 'smooth' : 'instant' });
  }
}

function renderMe() {
  const src = avatarOf(state.me.id, state.me.name);
  $('me-name').textContent = state.me.name;
  $('me-avatar').src = src;
  withAvatarFallback($('me-avatar'), state.me.name);
  $('members').replaceChildren(withAvatarFallback(el('img', { src, alt: state.me.name, title: state.me.name }), state.me.name));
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

// Tiny "launch" pulse on the composer itself, independent of the message animation,
// so sending feels responsive even before the message round-trips back from the server.
function pulseComposer() {
  if (!motionOk()) return;
  const composer = $('composer');
  composer.classList.remove('sent');
  void composer.offsetWidth;
  composer.classList.add('sent');
}

/* ---------- reply ---------- */

function startReply(msg) {
  state.replyTo = msg;
  $('reply-name').textContent = String(msg.authorName || 'Someone');
  $('reply-snippet').textContent = isPhoto(msg.imageUrl) && !msg.content ? '📷 Image' : String(msg.content || '');
  $('reply-bar').classList.add('show');
  $('message-input').focus();
}

function cancelReply() {
  state.replyTo = null;
  $('reply-bar').classList.remove('show');
}

$('reply-cancel').onclick = cancelReply;

/* ---------- edit ---------- */

function startEdit(id) {
  for (const [, node] of nodes) node.classList.remove('editing'); // only one edit box open at a time
  const node = nodes.get(id);
  if (!node) return;
  node.classList.add('editing');
  const textarea = node.querySelector('.edit-box textarea');
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
}

function stopEdit(id) {
  nodes.get(id)?.classList.remove('editing');
}

async function commitEdit(id, text) {
  if (!text) return;
  stopEdit(id);
  if (cloud && !isPrivate()) {
    const { fs, db } = cloud;
    await fs.updateDoc(fs.doc(db, ...path('nexus_messages'), id), { content: text, editedAt: Date.now() })
      .catch(fail('Edit failed.'));
  } else {
    const msg = messages.find((m) => m.id === id);
    if (!msg) return;
    msg.content = text;
    msg.editedAt = Date.now();
    renderMessages(false);
  }
}

/* ---------- image attachment ---------- */

// Same centre-crop-to-JPEG approach as profile pictures, just larger and not square,
// so it stays well under the Firestore doc size limit and the rules' byte cap.
async function shrinkAttachment(file) {
  const img = await createImageBitmap(file);
  const maxSide = 640;
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
  const canvas = el('canvas', { width: w, height: h });
  canvas.getContext('2d').drawImage(img, 0, 0, w, h);
  let quality = 0.75;
  let out = canvas.toDataURL('image/jpeg', quality);
  while (out.length > 250000 && quality > 0.3) out = canvas.toDataURL('image/jpeg', (quality -= 0.15));
  return out;
}

$('attach-btn').onclick = () => $('attach-file').click();
$('attach-file').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    state.attach = await shrinkAttachment(file);
    $('attach-preview').src = state.attach;
    $('attach-bar').classList.add('show');
  } catch (err) {
    fail('Could not read that image.')(err);
  }
};
$('attach-cancel').onclick = cancelAttach;
function cancelAttach() {
  state.attach = null;
  $('attach-file').value = '';
  $('attach-bar').classList.remove('show');
}

/* ---------- @mention autocomplete ---------- */

// Who's "in" this room for mention purposes: everyone whose name has appeared in the
// currently loaded messages, plus yourself — good enough without a dedicated roster.
function mentionCandidates(prefix) {
  const seen = new Map();
  for (const m of messages) {
    if (m.authorId && m.authorName) seen.set(m.authorId, m.authorName);
  }
  seen.set(state.me.id, state.me.name);
  const p = prefix.toLowerCase();
  return [...seen.entries()]
    .filter(([, name]) => name.toLowerCase().startsWith(p))
    .slice(0, 6);
}

let mentionActive = -1;
function renderMentionList(prefix) {
  const box = $('mention-list');
  const candidates = mentionCandidates(prefix);
  if (!candidates.length) { box.classList.remove('show'); box.replaceChildren(); return; }
  mentionActive = 0;
  box.replaceChildren(...candidates.map(([uid, name], i) => {
    const img = el('img', { src: avatarOf(uid, name), alt: '' });
    withAvatarFallback(img, name);
    const b = el('button', { type: 'button', className: i === 0 ? 'active' : '' }, img, el('span', { textContent: name }));
    b.onclick = () => applyMention(name);
    return b;
  }));
  box.classList.add('show');
}

function closeMentionList() {
  $('mention-list').classList.remove('show');
  $('mention-list').replaceChildren();
  mentionActive = -1;
}

function applyMention(name) {
  const input = $('message-input');
  const before = input.value.slice(0, input.selectionStart).replace(/@([A-Za-z0-9_]*)$/, `@${name} `);
  const after = input.value.slice(input.selectionStart);
  input.value = before + after;
  input.focus();
  input.setSelectionRange(before.length, before.length);
  closeMentionList();
}

// Detects an in-progress "@partial" token right before the caret.
function currentMentionPrefix(input) {
  const upToCaret = input.value.slice(0, input.selectionStart);
  const m = upToCaret.match(/(?:^|\s)@([A-Za-z0-9_]*)$/);
  return m ? m[1] : null;
}

async function send(text) {
  pulseComposer();
  const reply = state.replyTo;
  const attach = state.attach;
  const mentions = extractMentionUids(text);
  const msg = {
    channelId: state.roomId,
    authorId: state.me.id,
    authorName: state.me.name,
    content: text,
    createdAt: Date.now(),
    reactions: {}
  };
  if (reply) { msg.replyTo = reply.id; msg.replyAuthor = String(reply.authorName || 'Someone'); msg.replySnippet = String(reply.content || '').slice(0, 160); }
  if (attach) msg.imageUrl = attach;
  if (mentions.length) msg.mentions = mentions;
  cancelReply();
  cancelAttach();
  if (cloud && !isPrivate()) {
    const { fs, db } = cloud;
    try {
      await fs.addDoc(fs.collection(db, ...path('nexus_messages')), msg);
    } catch (err) {
      $('message-input').value ||= text; // don't lose what was typed
      if (reply) startReply(reply);
      if (attach) {
        state.attach = attach;
        $('attach-preview').src = attach;
        $('attach-bar').classList.add('show');
      }
      fail('Failed to send message.')(err);
    }
  } else {
    messages.push({ ...msg, id: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}` });
    renderMessages();
  }
}

// Resolve @name tokens in sent text to uids, using whoever's visible in this room right
// now (same roster as the autocomplete). Unknown names are left as plain text.
function extractMentionUids(text) {
  const seen = new Map();
  for (const m of messages) if (m.authorId && m.authorName) seen.set(m.authorName.toLowerCase(), m.authorId);
  seen.set(state.me.name.toLowerCase(), state.me.id);
  const uids = new Set();
  for (const m of text.matchAll(MENTION_RE)) {
    const uid = seen.get(m[1].toLowerCase());
    if (uid) uids.add(uid);
  }
  return [...uids];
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
  out.append(el('span', { className: 'line', textContent: line + '\n' }));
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
  cls() { $('console-out').replaceChildren(); },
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
    withAvatarFallback($('pfp-preview'), state.me.name);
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
  withAvatarFallback($('pfp-preview'), state.me.name);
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

$('message-input').oninput = (e) => {
  if (e.target.value.trim()) noteTyping();
  else clearTypingSoon();
  const prefix = currentMentionPrefix(e.target);
  if (prefix !== null) renderMentionList(prefix);
  else closeMentionList();
};

$('message-input').onkeydown = (e) => {
  const box = $('mention-list');
  if (!box.classList.contains('show')) return;
  const items = [...box.children];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    items[mentionActive]?.classList.remove('active');
    mentionActive = (mentionActive + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[mentionActive]?.classList.add('active');
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    items[mentionActive]?.click();
  } else if (e.key === 'Escape') {
    closeMentionList();
  }
};

$('composer').onsubmit = (e) => {
  e.preventDefault();
  if ($('mention-list').classList.contains('show')) return; // Enter picks a mention instead of sending
  const input = $('message-input');
  const text = input.value.trim();
  if (!text && !state.attach) return;
  input.value = '';
  clearTypingSoon(); // sending counts as "done typing" — don't wait out the pause timer
  closeMentionList();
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
