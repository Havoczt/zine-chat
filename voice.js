// Peer-to-peer voice (full mesh, audio only). Firestore is only used for signalling.
// STUN only: some mobile/strict networks need a TURN server added here.
const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }] };
const BEAT = 20000;
const STALE = 90000;

export function createVoice({ fs, db, path, uid, getName, onChange, onError }) {
  const presence = fs.collection(db, ...path('nexus_voice'));
  const signals = fs.collection(db, ...path('nexus_signals'));
  const peers = new Map(); // session -> { pc, audio, seen }
  let everyone = [];       // presence entries: { id, uid, room, name, at }
  let me = null;           // { session, room, stream, timer, stop }
  let joining = false;
  let muted = false;

  const live = (room) => everyone.filter((p) => p.room === room && Date.now() - p.at < STALE);
  const myDoc = () => fs.doc(db, ...path('nexus_voice'), me.session);
  const announce = () => fs.setDoc(myDoc(), { uid, room: me.room, name: getName(), at: Date.now() });

  fs.onSnapshot(presence, (snap) => {
    everyone = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
    sync();
  }, onError('Could not load voice. Publish the new rules.'));

  function drop(session) {
    const peer = peers.get(session);
    if (!peer) return;
    peer.pc.close();
    peer.audio.remove();
    peers.delete(session);
  }

  // Connect to newcomers and drop whoever left. The smaller session id makes the offer.
  function sync() {
    if (me) {
      const there = live(me.room).filter((p) => p.id !== me.session);
      for (const p of there) {
        const peer = peers.get(p.id);
        if (peer) peer.seen = true;
        else if (me.session < p.id) call(p.id, p.uid).catch(onError('Voice connection failed.'));
      }
      const ids = new Set(there.map((p) => p.id));
      for (const [id, peer] of peers) if (peer.seen && !ids.has(id)) drop(id);
    }
    onChange();
  }

  function connect(session, seen) {
    drop(session);
    const pc = new RTCPeerConnection(ICE);
    const audio = Object.assign(document.createElement('audio'), { autoplay: true });
    document.body.append(audio);
    for (const track of me.stream.getTracks()) pc.addTrack(track, me.stream);
    pc.ontrack = (e) => {
      audio.srcObject = e.streams[0];
      audio.play().catch(onError('Tap anywhere to hear audio.'));
      document.addEventListener('click', () => audio.play().catch(() => {}), { once: true });
    };
    pc.onconnectionstatechange = onChange;
    peers.set(session, { pc, audio, seen });
    return pc;
  }

  // Wait for ICE candidates so one offer and one answer carry everything.
  const gathered = (pc) => new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const done = () => pc.iceGatheringState === 'complete' && resolve();
    pc.addEventListener('icegatheringstatechange', done);
    setTimeout(resolve, 2500);
  });

  async function send(to, toUid, pc) {
    await gathered(pc);
    if (!me || pc.signalingState === 'closed') return;
    const { type, sdp } = pc.localDescription;
    await fs.addDoc(signals, { from: me.session, to, fromUid: uid, toUid, type, sdp });
  }

  async function call(session, theirUid) {
    const pc = connect(session, true);
    await pc.setLocalDescription(await pc.createOffer());
    await send(session, theirUid, pc);
  }

  async function receive({ from, fromUid, type, sdp }) {
    if (!me) return;
    if (type === 'offer') {
      const pc = connect(from, false);
      await pc.setRemoteDescription({ type, sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await send(from, fromUid, pc);
    } else {
      const pc = peers.get(from)?.pc;
      if (pc?.signalingState === 'have-local-offer') await pc.setRemoteDescription({ type, sdp });
    }
    sync();
  }

  async function leave() {
    if (!me) return;
    const { stream, timer, stop } = me;
    const ref = myDoc();
    me = null;
    muted = false;
    clearInterval(timer);
    stop();
    for (const id of [...peers.keys()]) drop(id);
    for (const track of stream.getTracks()) track.stop();
    onChange();
    await fs.deleteDoc(ref).catch(() => {});
  }

  async function join(room) {
    if (joining || me?.room === room) return;
    joining = true;
    try {
      await leave();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      const session = `${uid}_${Math.random().toString(36).slice(2, 10)}`;
      me = { session, room, stream, stop: () => {} };
      // Listen before announcing, so no offer is missed.
      const q = fs.query(signals, fs.where('toUid', '==', uid), fs.where('to', '==', session));
      me.stop = fs.onSnapshot(q, (snap) => {
        for (const change of snap.docChanges()) {
          if (change.type !== 'added') continue;
          receive(change.doc.data()).catch(onError('Voice connection failed.'));
          fs.deleteDoc(change.doc.ref).catch(() => {});
        }
      }, onError('Voice signalling failed. Publish the new rules.'));
      await announce();
      me.timer = setInterval(() => { announce().catch(() => {}); sync(); }, BEAT);
      sync();
    } catch (err) {
      await leave();
      onError(err.name === 'NotAllowedError' ? 'Microphone permission denied.' : 'Could not join voice.')(err);
    } finally {
      joining = false;
    }
  }

  addEventListener('pagehide', leave);

  return {
    join,
    leave,
    toggleMute() {
      if (!me) return false;
      muted = !muted;
      for (const track of me.stream.getAudioTracks()) track.enabled = !muted;
      return muted;
    },
    get room() { return me?.room ?? null; },
    get muted() { return muted; },
    members: (room) => live(room).map((p) => String(p.name || 'User')),
    status() {
      const states = [...peers.values()].map((p) => p.pc.connectionState);
      if (!states.length) return 'waiting for others';
      if (states.includes('failed')) return "couldn't connect (network blocks P2P)";
      const up = states.filter((s) => s === 'connected').length;
      return up === states.length ? `connected to ${up}` : 'connecting…';
    }
  };
}
