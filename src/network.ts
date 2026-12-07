import { defaultRelayUrls, getRelaySockets, joinRoom, pauseRelayReconnection, selfId, type MessageAction, type Room } from 'trystero';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import type * as Y from 'yjs';

const APP_ID = 'obsidian-collab';
export const RELAY_COUNT = 5;
// Waits and intervals in ms. The network tests shorten them.
export const TIMING = {
  // How long a relay or a peer may take to answer.
  relayProbe: 4000,
  peerPing: 5000,
  // The upkeep tick, with peers and alone. Alone it doubles up to aloneMax,
  // rejoining each time until it gets there, as a rejoin costs the relay a
  // few requests.
  relayCheck: 30000,
  alone: 10000,
  aloneMax: 120000,
  // How long to wait for any relay before saying none is reachable.
  reachable: 10000,
};
export const DEFAULT_RELAYS: string[] = defaultRelayUrls;
// Relays run for Collab by its users. A new share prefers these.
export const COMMUNITY_RELAYS: string[] = [
  'wss://obsidian-collab.filipesilva.workers.dev',
  'wss://monkey-server.davide-a-coscia.workers.dev',
];
export const DEFAULT_STUN = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun2.l.google.com:19302',
  'stun:stun.cloudflare.com:3478',
];

export interface RoomOptions {
  room: string;
  secret: string;
  relays: string[];
  rtc?: RTCConfiguration;
  timing?: Partial<typeof TIMING>;
  passive?: boolean;
}

// Every relay socket Trystero holds, by URL. Trystero types it as any.
export const allRelaySockets = getRelaySockets as () => Record<string, WebSocket>;

// Relay sockets outlive rooms, and Trystero reopens any that close. A plugin
// that unloads must stop both, or every reload leaves a set of sockets open.
export function closeRelays(): void {
  pauseRelayReconnection();
  for (const socket of Object.values(allRelaySockets())) socket.close();
}

// A subscription a live relay answers at once, in one way or another. Always
// the same, so a repeat replaces the last one and the Collab worker answers
// it without waking. Keep in sync with PROBE in worker/src/index.ts.
export const PROBE = JSON.stringify(['REQ', 'collab-probe', { kinds: [20000], '#x': ['collab-probe'], limit: 0 }]);

export function pickRelays(relays: string[], count = RELAY_COUNT): string[] {
  const pool = [...relays];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, count);
}

// Where a connection attempt got to, for progress and failure messages.
// Trystero keeps a pool of idle connections (3, patched down from 20 in
// patches/, see dmotz/trystero#197), so only ICE moving past 'new' means a
// real peer answered. Counters, so a caller can tell a new attempt or
// failure from an old one.
export interface Status {
  relays: number;
  attempts: number;
  failures: number;
}

// Syncs a Y.Doc with every peer in a Trystero room using the Yjs sync
// protocol: step 1 on join, step 2 in reply, updates as they happen.
// Awareness, who is here and where, travels the same way. Each state names
// its Trystero peer, so it can be dropped the moment that peer leaves.
export class Provider {
  private room!: Room;
  private sync!: MessageAction<Uint8Array>;
  private aware!: MessageAction<Uint8Array>;
  private peerIds = new Set<string>();
  private attempts = 0;
  private failures = 0;
  // Every peer connection Trystero created and has not closed, pool included.
  private pcs = new Set<RTCPeerConnection>();
  private destroyed = false;
  private unlisten = new AbortController();
  private resolveReachable!: (ok: boolean) => void;
  // Whether any relay answered. Settled by the first reply, or the timeout.
  readonly reachable: Promise<boolean>;
  private resolveSynced!: () => void;
  // Settled by the first full sync with any peer.
  readonly synced = new Promise<true>((resolve) => (this.resolveSynced = () => resolve(true)));
  private checkTimer = 0;
  private attemptsAtLastTick = 0;
  private idleTicks = 0;
  private passive: boolean;
  private joinedPassive = false;
  private rejoining: Promise<void> | null = null;
  private timing: typeof TIMING;
  onPeers: ((count: number) => void) | null = null;
  onStatus: ((status: Status) => void) | null = null;

  constructor(
    private doc: Y.Doc,
    private opts: RoomOptions,
    readonly awareness = new Awareness(doc),
  ) {
    this.timing = { ...TIMING, ...opts.timing };
    this.passive = !!opts.passive;
    awareness.setLocalStateField('passive', this.passive);
    this.reachable = new Promise((resolve) => (this.resolveReachable = resolve));
    window.setTimeout(() => this.resolveReachable(false), this.timing.reachable);
    this.join();
    // Probe each relay as it opens, then every so often.
    for (const socket of this.relaySockets()) {
      if (socket.readyState === WebSocket.OPEN) void this.probe(socket);
      else {
        socket.addEventListener(
          'open',
          () => {
            this.emitStatus();
            void this.probe(socket);
          },
          { once: true, signal: this.unlisten.signal },
        );
      }
    }
    this.schedule();
    doc.on('update', this.onUpdate);
    awareness.on('update', this.onAwareness);
    awareness.setLocalStateField('peer', selfId);
  }

  // Trystero's active peers, the ones a send reaches. `peerIds` is what we
  // saw join and not leave, which can differ: see checkPeers.
  get peers(): string[] {
    return Object.keys(this.room.getPeers());
  }

  // One line per Trystero peer connection that has a remote, then a summary
  // of every connection it holds, pool included, for diagnostics.
  async describeConnections(): Promise<string[]> {
    const out: string[] = [];
    const states = new Map<string, number>();
    const local = new Map<string, number>();
    let withRelay = 0;
    // close() fires no event, so drop closed ones here.
    for (const pc of this.pcs) if (pc.connectionState === 'closed') this.pcs.delete(pc);
    for (const pc of this.pcs) {
      const key = `${pc.signalingState}/${pc.iceGatheringState}/${pc.iceConnectionState}`;
      states.set(key, (states.get(key) ?? 0) + 1);
      const stats = await iceStats(pc);
      for (const [type, n] of stats.local) local.set(type, (local.get(type) ?? 0) + n);
      if (stats.local.has('relay')) withRelay++;
    }
    out.push(
      `pool ${this.pcs.size} connections, ${withRelay} with a relay candidate, local candidates ${tally(local) || 'none'}, states ${tally(states, ' ')}`,
    );
    for (const [id, pc] of Object.entries(this.room.getPeers())) {
      const { local, pairs } = await iceStats(pc);
      const described = pairs.map((p) => `${p.local}>${p.remote}=${p.state}${p.nominated ? '*' : ''}`);
      out.push(`peer ${id.slice(0, 6)} ice=${pc.iceConnectionState} conn=${pc.connectionState} local=${tally(local)} pairs=${described.join(' ')}`);
    }
    return out;
  }

  // 'direct' or 'relay' per connected peer, from the selected candidate pair.
  async paths(): Promise<string[]> {
    const out: string[] = [];
    for (const pc of Object.values(this.room.getPeers())) {
      const won = (await iceStats(pc)).pairs.filter((p) => p.state === 'succeeded' && p.nominated).pop();
      out.push(!won ? 'connecting' : won.local === 'relay' || won.remote === 'relay' ? 'relay' : 'direct');
    }
    return out;
  }

  status(): Status {
    const relays = this.relaySockets().filter((socket) => socket.readyState === WebSocket.OPEN).length;
    return { relays, attempts: this.attempts, failures: this.failures };
  }

  // Passive, the room listens without announcing, which costs the relays
  // nothing, and wakes when a peer that is not passive shows up. Going
  // active rejoins at once when alone, to be found. Going passive waits for
  // the next tick, so a tab closed and opened again meanwhile costs nothing.
  setPassive(passive: boolean): void {
    if (passive === this.passive) return;
    this.passive = passive;
    this.awareness.setLocalStateField('passive', passive);
    if (!passive && this.joinedPassive && !this.peers.length) void this.rejoin();
  }

  // Relay sockets outlive rooms and can look open while dead, for example
  // after the app was in the background on a phone. Probe each open one
  // with a subscription a live relay answers at once, and close any that
  // stays silent so Trystero reconnects it. Only a fresh join announces at
  // once, but rejoining drops every peer, so that happens only while there
  // is nobody to lose.
  checkRelays(): void {
    const open = this.relaySockets().filter((socket) => socket.readyState === WebSocket.OPEN);
    void Promise.all(open.map((socket) => this.probe(socket))).then((alive) => {
      const dead = open.filter((socket, i) => !alive[i] && socket.readyState === WebSocket.OPEN);
      for (const socket of dead) socket.close();
      if (dead.length && !this.destroyed && !this.peers.length) void this.rejoin();
      else this.emitStatus();
    });
  }

  // The periodic upkeep, sooner while alone. Alone with nothing in
  // progress, a rejoin loses nothing and announces again at once, which
  // covers an announce a relay lost or a handshake that missed: Trystero's
  // own next announce is a minute away. Each costs the relay a few
  // requests, so once the cycle reaches aloneMax it only checks the relays,
  // and Trystero's announce every minute is enough.
  private schedule() {
    const alone = Math.min(this.timing.alone * 2 ** this.idleTicks, this.timing.aloneMax);
    this.checkTimer = window.setTimeout(() => void this.tick(), this.peers.length ? this.timing.relayCheck : alone);
  }

  private async tick(): Promise<void> {
    if (this.destroyed) return;
    const idle = !this.peers.length && !this.peerIds.size && this.attempts === this.attemptsAtLastTick;
    this.attemptsAtLastTick = this.attempts;
    // Going passive drops the peers, so it waits until they are all passive.
    const switching = this.joinedPassive !== this.passive && (this.passive ? this.othersPassive() : !this.peers.length);
    const rejoin = switching || (idle && !this.passive && this.timing.alone * 2 ** this.idleTicks < this.timing.aloneMax);
    this.idleTicks = idle ? this.idleTicks + 1 : 0;
    if (rejoin) await this.rejoin();
    else {
      this.checkRelays();
      await this.checkPeers();
    }
    if (!this.destroyed) this.schedule();
  }

  // When Trystero replaces a peer's connection it drops the old one without
  // a leave event, and if the new one never completes, that side keeps
  // believing it is connected and ignores the peer's announces. A peer we
  // saw join that Trystero no longer lists is that state, and rejoining
  // renegotiates everything. A listed peer that stops answering pings has
  // only its own connection closed: rejoining for it would cost everyone
  // theirs, over and over while its path keeps failing.
  async checkPeers(): Promise<void> {
    if (this.destroyed || !this.peerIds.size) return;
    const active = new Set(this.peers);
    if ([...this.peerIds].some((id) => !active.has(id))) {
      console.warn('collab: a peer vanished without leaving, rejoining');
      this.peerIds.clear();
      this.onPeers?.(0);
      await this.rejoin();
      return;
    }
    const ping = (id: string) => {
      try {
        return this.room.ping(id).then(() => true, () => false);
      } catch {
        // Trystero throws synchronously when it no longer knows the peer.
        return Promise.resolve(false);
      }
    };
    const ids = this.peers;
    const answers = await Promise.all(
      ids.map((id) => Promise.race([ping(id), new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), this.timing.peerPing))])),
    );
    const silent = ids.filter((_, i) => !answers[i]);
    if (this.destroyed || !silent.length) return;
    console.warn('collab: a peer stopped answering, dropping it');
    const pcs = this.room.getPeers();
    for (const id of silent) {
      const pc = pcs[id];
      if (!pc) continue;
      // close() fires no event, and Trystero lets go of a peer only on one.
      pc.close();
      pc.dispatchEvent(new Event('connectionstatechange'));
    }
  }

  // Whether the relay behind an open socket says anything after a
  // subscription. Relays answer in different ways; a dead one is silent.
  private probe(socket: WebSocket): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        window.clearTimeout(timer);
        socket.removeEventListener('message', onMessage);
        if (ok) this.resolveReachable(true);
        resolve(ok);
      };
      const onMessage = () => done(true);
      const timer = window.setTimeout(() => done(false), this.timing.relayProbe);
      socket.addEventListener('message', onMessage);
      socket.send(PROBE);
    });
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.unlisten.abort();
    window.clearTimeout(this.checkTimer);
    this.doc.off('update', this.onUpdate);
    this.awareness.off('update', this.onAwareness);
    await this.room.leave().catch(() => {});
  }

  private join() {
    // WebKit can go straight from 'new' to 'connected', so the first state
    // past 'new' is the attempt, counted once per connection.
    const onIce = (pc: RTCPeerConnection, state: RTCIceConnectionState) => {
      if (state !== 'new' && state !== 'closed' && !attempted.has(pc)) {
        attempted.add(pc);
        this.attempts++;
      }
      if (state === 'failed') this.failures++;
      this.emitStatus();
    };
    const attempted = new WeakSet<RTCPeerConnection>();
    const pcs = this.pcs;
    class ObservedPeerConnection extends RTCPeerConnection {
      constructor(config?: RTCConfiguration) {
        super(config);
        pcs.add(this);
        this.addEventListener('connectionstatechange', () => {
          if (this.connectionState === 'closed') pcs.delete(this);
        });
        this.addEventListener('iceconnectionstatechange', () => onIce(this, this.iceConnectionState));
      }
    }
    this.room = joinRoom(
      {
        appId: APP_ID,
        password: this.opts.secret,
        passive: this.passive,
        relayConfig: { urls: this.opts.relays },
        rtcConfig: this.opts.rtc ?? { iceServers: [] },
        rtcPolyfill: ObservedPeerConnection,
        // Trystero shares one connection per peer across rooms and keeps it
        // for two minutes after the last room using it is left, so a room
        // joined again meanwhile reuses it. When both sides move rooms at
        // once, as a regenerated URL makes them, the reuse races the fresh
        // negotiation and one side can end up on a connection the other
        // dropped: connected, but silent. Closing it at once keeps every
        // join a fresh negotiation. Rooms open at the same time still share.
        _test_only_sharedPeerIdleMs: 0,
      },
      this.opts.room,
    );
    this.sync = this.room.makeAction<Uint8Array>('sync');
    this.sync.onMessage = (data, { peerId }) => this.receive(toBytes(data), peerId);
    this.aware = this.room.makeAction<Uint8Array>('aware');
    this.aware.onMessage = (data, { peerId }) => applyAwarenessUpdate(this.awareness, toBytes(data), new Received(this, peerId));
    this.room.onPeerJoin = (peerId) => {
      this.peerIds.add(peerId);
      const encoder = encoding.createEncoder();
      syncProtocol.writeSyncStep1(encoder, this.doc);
      this.send(encoder, peerId);
      // A state a peer dropped comes back only with a newer clock, so
      // announce again to everyone rather than resend to the one.
      this.awareness.setLocalState(this.awareness.getLocalState());
      this.onPeers?.(this.peerIds.size);
    };
    this.room.onPeerLeave = (peerId) => this.forget(peerId);
    this.joinedPassive = this.passive;
  }

  // Peers say in their awareness state whether they are passive. Older
  // ones do not, and count as active.
  private othersPassive(): boolean {
    const states = [...this.awareness.getStates().values()];
    return this.peers.every((id) => states.some((state) => state.peer === id && state.passive === true));
  }

  private forget(peerId: string) {
    this.peerIds.delete(peerId);
    const gone = [...this.awareness.getStates()].filter(([, state]) => state.peer === peerId).map(([client]) => client);
    removeAwarenessStates(this.awareness, gone, this);
    this.onPeers?.(this.peerIds.size);
  }

  // One at a time: the tick, a dead relay and going active can all ask.
  private rejoin(): Promise<void> {
    this.rejoining ??= this.leaveAndJoin().finally(() => (this.rejoining = null));
    return this.rejoining;
  }

  private async leaveAndJoin() {
    for (const peerId of [...this.peerIds]) this.forget(peerId);
    // Trystero's leave can reject on a channel that already closed
    // (dmotz/trystero#195). The room is gone either way.
    await this.room.leave().catch(() => {});
    // An announce sent while a socket is still reconnecting is deferred a minute.
    for (let i = 0; i < 80 && this.status().relays < this.opts.relays.length; i++) {
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
    if (this.destroyed) return;
    this.join();
    this.emitStatus();
  }

  private relaySockets(): WebSocket[] {
    const sockets = allRelaySockets();
    return this.opts.relays.map((url) => sockets[url]).filter((socket): socket is WebSocket => !!socket);
  }

  private emitStatus() {
    this.onStatus?.(this.status());
  }

  // Every update goes to every peer, including ones received from a peer,
  // which then skip their sender. Peers are meant to form a full mesh, but
  // when a link is missing this keeps everyone in sync. Yjs ignores
  // updates it already has, so the duplicates cost only bytes.
  private onUpdate = (update: Uint8Array, origin: unknown) => {
    const targets = this.targets(origin);
    if (!targets.length) return;
    const encoder = encoding.createEncoder();
    syncProtocol.writeUpdate(encoder, update);
    void this.sync.send(encoding.toUint8Array(encoder), { target: targets });
  };

  // Forwarded like updates. A state already known changes nothing, so it
  // stops there.
  private onAwareness = ({ added, updated, removed }: Record<'added' | 'updated' | 'removed', number[]>, origin: unknown) => {
    const targets = this.targets(origin);
    if (!targets.length) return;
    void this.aware.send(encodeAwarenessUpdate(this.awareness, [...added, ...updated, ...removed]), { target: targets });
  };

  // Every peer but the one the change came from.
  private targets(origin: unknown): string[] {
    const from = origin instanceof Received && origin.provider === this ? origin.from : null;
    return this.peers.filter((id) => id !== from);
  }

  private receive(data: Uint8Array, peerId: string) {
    const encoder = encoding.createEncoder();
    const type = syncProtocol.readSyncMessage(decoding.createDecoder(data), encoder, this.doc, new Received(this, peerId));
    if (encoding.length(encoder) > 0) this.send(encoder, peerId);
    if (type === syncProtocol.messageYjsSyncStep2) this.resolveSynced();
  }

  private send(encoder: encoding.Encoder, target?: string) {
    void this.sync.send(encoding.toUint8Array(encoder), target ? { target } : undefined);
  }
}

// The origin of updates applied from a peer.
class Received {
  constructor(
    readonly provider: Provider,
    readonly from: string,
  ) {}
}

interface IceStats {
  local: Map<string, number>;
  pairs: { local: string; remote: string; state: string; nominated: boolean }[];
}

// Local candidate types with counts, and every candidate pair, of one connection.
async function iceStats(pc: RTCPeerConnection): Promise<IceStats> {
  const byId = new Map<string, Record<string, unknown>>();
  (await pc.getStats()).forEach((report: Record<string, unknown>) => byId.set(String(report.id), report));
  const typeOf = (id: unknown) => String(byId.get(String(id))?.candidateType);
  const local = new Map<string, number>();
  const pairs: IceStats['pairs'] = [];
  for (const report of byId.values()) {
    const type = String(report.candidateType);
    if (report.type === 'local-candidate') local.set(type, (local.get(type) ?? 0) + 1);
    if (report.type === 'candidate-pair') {
      pairs.push({ local: typeOf(report.localCandidateId), remote: typeOf(report.remoteCandidateId), state: String(report.state), nominated: !!report.nominated });
    }
  }
  return { local, pairs };
}

function tally(counts: Map<string, number>, separator = ','): string {
  return [...counts].map(([key, n]) => `${key}:${n}`).join(separator);
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new Error('collab: unexpected sync payload');
}
