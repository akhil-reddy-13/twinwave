import { Peer } from 'peerjs';

const PREFIX = 'twinwave-v1-';
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const makeCode = () => Array.from({ length: 4 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join('');
export const normCode = (s) => (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);

// ---- audio packet: [f64 T][f64 frame][f32 sr][u32 n] + Int16 L[n] + Int16 R[n] ----
export function encodeAudio(T, frame, sr, L, R) {
  const n = L.length;
  const buf = new ArrayBuffer(24 + n * 4);
  const dv = new DataView(buf);
  dv.setFloat64(0, T, true); dv.setFloat64(8, frame, true); dv.setFloat32(16, sr, true); dv.setUint32(20, n, true);
  const pcm = new Int16Array(buf, 24, n * 2);
  for (let i = 0; i < n; i++) {
    const l = L[i] < -1 ? -1 : L[i] > 1 ? 1 : L[i];
    const r = R[i] < -1 ? -1 : R[i] > 1 ? 1 : R[i];
    pcm[i] = l * 32767; pcm[n + i] = r * 32767;
  }
  return buf;
}
export function decodeAudio(buf) {
  const dv = new DataView(buf);
  const T = dv.getFloat64(0, true), frame = dv.getFloat64(8, true), sr = dv.getFloat32(16, true), n = dv.getUint32(20, true);
  const pcm = new Int16Array(buf, 24, n * 2);
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = pcm[i] / 32768; R[i] = pcm[n + i] / 32768; }
  return { T, frame, sr, L, R };
}

function openPeer(id) {
  return new Promise((resolve, reject) => {
    const peer = id ? new Peer(id, { debug: 0 }) : new Peer({ debug: 0 });
    const fail = (err) => { peer.destroy(); reject(err); };
    peer.once('open', () => { peer.off('error', fail); resolve(peer); });
    peer.once('error', fail);
  });
}

function wire(conn, onMessage) {
  conn.on('data', (d) => {
    if (typeof d === 'string') { try { onMessage(JSON.parse(d), null); } catch {} }
    else if (d instanceof ArrayBuffer) onMessage(null, d);
    else if (d && d.buffer instanceof ArrayBuffer) onMessage(null, d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
  });
}

export class HostRoom {
  constructor() {
    this.conns = new Map(); // peerId -> conn
    this.onJoin = null; this.onLeave = null; this.onMessage = null;
  }
  async open() {
    for (let tries = 0; tries < 5; tries++) {
      const code = makeCode();
      try {
        this.peer = await openPeer(PREFIX + code);
        this.code = code;
        break;
      } catch (e) {
        if (e.type !== 'unavailable-id') throw e;
      }
    }
    if (!this.peer) throw new Error('Could not reserve a room code');
    this.peer.on('connection', (conn) => {
      conn.on('open', () => {
        try { conn.dataChannel.binaryType = 'arraybuffer'; } catch {}
        this.conns.set(conn.peer, conn);
        wire(conn, (msg, bin) => msg && this.onMessage?.(conn.peer, msg));
        this.onJoin?.(conn.peer, conn.metadata || {});
      });
      const gone = () => { if (this.conns.delete(conn.peer)) this.onLeave?.(conn.peer); };
      conn.on('close', gone);
      conn.on('error', gone);
    });
    this.peer.on('disconnected', () => { try { this.peer.reconnect(); } catch {} });
    return this.code;
  }
  send(id, msg) {
    const c = this.conns.get(id);
    if (c?.open) try { c.dataChannel.send(JSON.stringify(msg)); } catch {}
  }
  broadcast(msg) { const s = JSON.stringify(msg); for (const c of this.conns.values()) if (c.open) try { c.dataChannel.send(s); } catch {} }
  sendAudio(buf) {
    for (const c of this.conns.values()) {
      const dc = c.dataChannel;
      if (!c.open || !dc || dc.readyState !== 'open') continue;
      if (dc.bufferedAmount > 1 << 20) continue; // congested: drop rather than lag
      try { dc.send(buf); } catch {}
    }
  }
  close() { this.peer?.destroy(); }
}

export class JoinRoom {
  constructor() { this.onMessage = null; this.onAudio = null; this.onClose = null; }
  async connect(code, name) {
    if (!this.peer || this.peer.destroyed) this.peer = await openPeer(null);
    await new Promise((resolve, reject) => {
      const conn = this.peer.connect(PREFIX + code, { serialization: 'raw', reliable: true, metadata: { name } });
      const to = setTimeout(() => { conn.close(); reject(new Error(`No room ${code} found. Check the code, and make sure the host page is still open.`)); }, 9000);
      const onPeerErr = (e) => { if (e.type === 'peer-unavailable') { clearTimeout(to); reject(new Error(`No room ${code} found. Check the code, and make sure the host page is still open.`)); } };
      this.peer.on('error', onPeerErr);
      conn.on('open', () => {
        clearTimeout(to);
        this.peer.off('error', onPeerErr);
        try { conn.dataChannel.binaryType = 'arraybuffer'; } catch {}
        this.conn = conn;
        wire(conn, (msg, bin) => (msg ? this.onMessage?.(msg) : this.onAudio?.(bin)));
        conn.on('close', () => this.onClose?.());
        resolve();
      });
    });
  }
  send(msg) { if (this.conn?.open) try { this.conn.dataChannel.send(JSON.stringify(msg)); } catch {} }
  close() { this.conn?.close(); this.peer?.destroy(); }
}
