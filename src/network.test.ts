/// <reference types="vite/client" />
import { afterEach, describe, expect, it } from 'vitest';
import { resumeRelayReconnection } from 'trystero';
import * as Y from 'yjs';
import { DEFAULT_RELAYS, PROBE, Provider, RELAY_COUNT, type RoomOptions, allRelaySockets as sockets, closeRelays, pickRelays } from './network';

// The test worker serves one isolated relay per path.
const RELAY = 'ws://localhost:8788';
const LOCAL_RELAYS = [RELAY];
// The test setup also runs a STUN and TURN server, credentials collab/collab.
const LOCAL_TURN: RTCIceServer = { urls: 'turn:127.0.0.1:3479', username: 'collab', credential: 'collab' };

// The provider's upkeep cycles, shortened so a test sees several of them.
const QUICK = { alone: 3000, relayCheck: 3000 };

// Every peer connection this page makes, to find the ones left open.
const made: RTCPeerConnection[] = [];
const NativePeerConnection = window.RTCPeerConnection;
window.RTCPeerConnection = class extends NativePeerConnection {
  constructor(config?: RTCConfiguration) {
    super(config);
    made.push(this);
  }
};
const openSince = (from: number) => made.slice(from).filter((pc) => pc.connectionState !== 'closed').length;

interface PeerMessage {
  type: 'ready' | 'peers' | 'text';
  count?: number;
  data?: string;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(what)), ms))]);
}

// Both sides of a connection settle on their own, so state is polled.
async function until(test: () => boolean | Promise<boolean>, what: string, ms = 10000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > deadline) throw new Error(what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// A peer in an iframe. Messages are matched by source, so several can run.
class Peer {
  private iframe: HTMLIFrameElement;
  private listeners = new Set<(m: PeerMessage) => void>();
  peers = 0;
  text = '';

  constructor(config: RoomOptions) {
    this.iframe = document.createElement('iframe');
    const { room, secret, relays, timing, passive } = config;
    this.iframe.srcdoc = `<script>window.config = ${JSON.stringify({ room, secret, relays, timing, passive })}</script>
<script type="module" src="/src/test/peer.ts"></script>`;
    window.addEventListener('message', this.onMessage);
    document.body.appendChild(this.iframe);
  }

  private onMessage = (e: MessageEvent<PeerMessage>) => {
    if (e.source !== this.iframe.contentWindow) return;
    if (e.data.type === 'peers') this.peers = e.data.count ?? 0;
    if (e.data.type === 'text') this.text = e.data.data ?? '';
    for (const listener of this.listeners) listener(e.data);
  };

  wait(test: (m: PeerMessage) => boolean, ms: number, what: string): Promise<PeerMessage> {
    return withTimeout(
      new Promise((resolve) => {
        const listener = (m: PeerMessage) => {
          if (!test(m)) return;
          this.listeners.delete(listener);
          resolve(m);
        };
        this.listeners.add(listener);
      }),
      ms,
      what,
    );
  }

  waitText(test: (text: string) => boolean, ms = 20000): Promise<string> {
    if (test(this.text)) return Promise.resolve(this.text);
    return this.wait((m) => m.type === 'text' && test(m.data ?? ''), ms, `peer text never matched, last: ${JSON.stringify(this.text)}`).then((m) => m.data ?? '');
  }

  waitPeers(count: number, ms = 20000): Promise<void> {
    if (this.peers === count) return Promise.resolve();
    return this.wait((m) => m.type === 'peers' && m.count === count, ms, `peer never had ${count} peers, has ${this.peers}`).then(() => undefined);
  }

  insert(data: string) {
    this.iframe.contentWindow?.postMessage({ type: 'insert', data }, '*');
  }

  name(data: string) {
    this.iframe.contentWindow?.postMessage({ type: 'name', data }, '*');
  }

  rejoin(room: string, secret: string) {
    this.iframe.contentWindow?.postMessage({ type: 'rejoin', room, secret }, '*');
  }

  async leave() {
    this.iframe.contentWindow?.postMessage({ type: 'leave' }, '*');
    await new Promise((r) => setTimeout(r, 500));
    window.removeEventListener('message', this.onMessage);
    this.iframe.remove();
  }
}

// What this page sends to relays while `run` goes. Each message is a
// request the relay pays for.
async function sent(run: () => Promise<void>): Promise<unknown[][]> {
  const out: unknown[][] = [];
  type Send = (this: WebSocket, data: string | ArrayBufferLike | Blob | ArrayBufferView) => void;
  const send = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'send')!.value as Send;
  WebSocket.prototype.send = function (this: WebSocket, data) {
    if (typeof data === 'string') out.push(JSON.parse(data) as unknown[]);
    send.call(this, data);
  };
  try {
    await run();
  } finally {
    WebSocket.prototype.send = send;
  }
  return out;
}

function newConfig(relays: string[], timing?: RoomOptions['timing']): RoomOptions {
  return { room: crypto.randomUUID(), secret: crypto.randomUUID(), relays, timing };
}

// The page's own peer: a Provider on a doc that starts with 'hello'. The
// iframe peers get the same config, minus the rtc part.
function local(config: RoomOptions) {
  const doc = new Y.Doc();
  const text = doc.getText('t');
  text.insert(0, 'hello');
  const provider = new Provider(doc, config);
  const gone = new Promise<void>((resolve) => {
    provider.onPeers = (n) => {
      if (n === 0) resolve();
    };
  });
  const waitText = (test: (t: string) => boolean, ms = 20000) =>
    withTimeout(
      new Promise<string>((resolve) => {
        if (test(text.toString())) return resolve(text.toString());
        text.observe(() => {
          if (test(text.toString())) resolve(text.toString());
        });
      }),
      ms,
      `local text never matched, last: ${JSON.stringify(text.toString())}`,
    );
  return { doc, text, provider, gone, waitText };
}

async function syncWithPeer(relays: string[], sabotage: (provider: Provider) => Promise<void> = async () => {}, timing?: RoomOptions['timing']) {
  const config = newConfig(relays, timing);
  const me = local(config);
  await sabotage(me.provider);
  const peer = new Peer(config);
  try {
    expect(await peer.waitText((t) => t === 'hello')).toBe('hello');
    expect(me.provider.peers).toHaveLength(1);
    // Public relays come and go; one open relay is enough to meet on.
    const { relays: open, failures } = me.provider.status();
    expect(open).toBeGreaterThanOrEqual(1);
    expect(open).toBeLessThanOrEqual(relays.length);
    expect(failures).toBe(0);
    expect(me.provider.status().attempts).toBeGreaterThan(0);
    expect(await me.provider.reachable).toBe(true);
    peer.insert(' world');
    expect(await me.waitText((t) => t === 'hello world')).toBe('hello world');
  } finally {
    await peer.leave();
    await withTimeout(me.gone, 5000, 'peer never left').catch(() => {});
    await me.provider.destroy();
  }
  return me.provider;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('browser runtime', () => {
  it('has no Node globals, like Obsidian mobile', () => {
    expect(typeof Buffer).toBe('undefined');
    expect(typeof process).toBe('undefined');
    expect(typeof require).toBe('undefined');
  });

  it('has the web APIs trystero needs', () => {
    expect(typeof RTCPeerConnection).toBe('function');
    expect(typeof WebSocket).toBe('function');
    expect(typeof crypto.subtle).toBe('object');
  });
});

describe('pickRelays', () => {
  it('samples a few of the defaults', () => {
    const picked = pickRelays(DEFAULT_RELAYS);
    expect(picked).toHaveLength(RELAY_COUNT);
    expect(new Set(picked).size).toBe(RELAY_COUNT);
    for (const url of picked) expect(DEFAULT_RELAYS).toContain(url);
  });

  it('keeps a short list whole', () => {
    expect(pickRelays(['ws://a'])).toEqual(['ws://a']);
  });
});

describe('Provider', () => {
  it('is not reachable when no relay answers', { timeout: 15000 }, async () => {
    const provider = new Provider(new Y.Doc(), { room: 'r', secret: 's', relays: ['ws://localhost:1'], timing: { reachable: 1500 } });
    expect(await provider.reachable).toBe(false);
    await provider.destroy();
  });

  it('syncs a doc with a peer through the local worker', { timeout: 40000 }, async () => {
    await syncWithPeer(LOCAL_RELAYS);
  });

  it('sees who a peer is, until they leave', { timeout: 40000 }, async () => {
    const config = newConfig(LOCAL_RELAYS);
    const me = local(config);
    const names = () => [...me.provider.awareness.getStates().values()].map((state) => (state.user as { name?: string } | undefined)?.name).filter(Boolean);
    const peer = new Peer(config);
    try {
      await peer.waitText((t) => t === 'hello');
      peer.name('Ana');
      await until(() => names().includes('Ana'), 'never saw the peer name');
      peer.name('Bea');
      await until(() => names().join() === 'Bea', 'never saw the new name');
    } finally {
      await peer.leave();
    }
    // Well before the 30 s after which awareness drops a silent peer by itself.
    await until(() => me.provider.awareness.getStates().size === 1, 'the peer state outlived the peer', 10000);
    await me.provider.destroy();
  });

  // A regenerated URL moves both peers to a new room. Trystero keeps the
  // peer connection between them and multiplexes rooms over it, so the
  // new room reuses it.
  for (const gap of [0, 1500]) {
    it(`syncs in a new room after both leave, peer rejoining ${gap} ms later`, { timeout: 60000 }, async () => {
      const config = newConfig(LOCAL_RELAYS);
      const me = local(config);
      const peer = new Peer(config);
      try {
        await peer.waitText((t) => t === 'hello');
        await until(() => me.provider.peers.length === 1, 'never connected');
        const next = { room: crypto.randomUUID(), secret: crypto.randomUUID() };
        await me.provider.destroy();
        const again = new Provider(me.doc, { ...config, ...next });
        try {
          await new Promise((r) => setTimeout(r, gap));
          me.text.insert(me.text.length, ' +me');
          peer.rejoin(next.room, next.secret);
          peer.insert(' +peer');
          await until(() => again.peers.length === 1 && peer.peers === 1, 'never reconnected', 20000);
          expect(await peer.waitText((t) => t.includes('+me'))).toContain('+me');
          expect(await me.waitText((t) => t.includes('+peer'))).toContain('+peer');
        } finally {
          await again.destroy();
        }
      } finally {
        await peer.leave();
      }
    });
  }

  it('leaves a healthy relay socket alone when checked', { timeout: 40000 }, async () => {
    await syncWithPeer(LOCAL_RELAYS, async (provider) => {
      const socket = sockets()[RELAY]!;
      while (socket.readyState !== WebSocket.OPEN) await new Promise((r) => setTimeout(r, 20));
      provider.checkRelays();
      await new Promise((r) => setTimeout(r, 1500));
      expect(sockets()[RELAY]).toBe(socket);
      expect(socket.readyState).toBe(WebSocket.OPEN);
    }, { relayProbe: 1000 });
  });

  // The Collab worker answers this exact message without waking, so a probe
  // costs it no request. A repeat replaces the last one, so nothing to close.
  it('probes a relay with one fixed message', { timeout: 20000 }, async () => {
    const provider = new Provider(new Y.Doc(), newConfig(LOCAL_RELAYS));
    try {
      expect(await provider.reachable).toBe(true);
      // Past the announces of the join.
      await new Promise((r) => setTimeout(r, 3000));
      const out = await sent(async () => {
        provider.checkRelays();
        await new Promise((r) => setTimeout(r, 1000));
      });
      expect(out).toEqual([JSON.parse(PROBE)]);
    } finally {
      await provider.destroy();
    }
  });

  it('recovers from a relay socket that looks open but is dead', { timeout: 40000 }, async () => {
    // Record the subscriptions Trystero opens, so the zombie can drop them:
    // a dead socket neither sends nor receives anything.
    const subs = new Map<WebSocket, string[]>();
    type Send = (this: WebSocket, data: string | ArrayBufferLike | Blob | ArrayBufferView) => void;
    const send = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'send')!.value as Send;
    WebSocket.prototype.send = function (this: WebSocket, data) {
      if (typeof data === 'string') {
        const parsed = JSON.parse(data) as unknown[];
        if (parsed[0] === 'REQ') subs.set(this, [...(subs.get(this) ?? []), String(parsed[1])]);
      }
      send.call(this, data);
    };
    let zombie: WebSocket;
    try {
      await syncWithPeer(LOCAL_RELAYS, async (provider) => {
        zombie = sockets()[RELAY]!;
        while (zombie.readyState !== WebSocket.OPEN) await new Promise((r) => setTimeout(r, 20));
        await new Promise((r) => setTimeout(r, 200));
        for (const id of subs.get(zombie) ?? []) send.call(zombie, JSON.stringify(['CLOSE', id]));
        zombie.send = () => {};
        zombie.onmessage = null;
        provider.checkRelays();
      }, { relayProbe: 1000 });
    } finally {
      WebSocket.prototype.send = send;
    }
    expect(zombie!.readyState).toBe(WebSocket.CLOSED);
    expect(sockets()[RELAY]).not.toBe(zombie!);
  });

  it.runIf(import.meta.env.VITE_ONLINE)('syncs through public nostr relays', { timeout: 60000 }, async () => {
    await syncWithPeer(pickRelays(DEFAULT_RELAYS));
  });
});

describe('the mesh', () => {
  it('converges with three peers and edits from each', { timeout: 60000 }, async () => {
    const config = newConfig(LOCAL_RELAYS);
    const me = local(config);
    const b = new Peer(config);
    const c = new Peer(config);
    try {
      await Promise.all([b.waitText((t) => t === 'hello'), c.waitText((t) => t === 'hello')]);
      await Promise.all([b.waitPeers(2), c.waitPeers(2)]);
      await until(() => me.provider.peers.length === 2, 'the page never had 2 peers');
      b.insert(' b');
      await me.waitText((t) => t.endsWith(' b'));
      await c.waitText((t) => t.endsWith(' b'));
      c.insert(' c');
      me.text.insert(me.text.length, ' a');
      const done = (t: string) => t.includes(' b') && t.includes(' c') && t.includes(' a');
      const [mine, bs, cs] = await Promise.all([me.waitText(done), b.waitText(done), c.waitText(done)]);
      expect(bs).toBe(mine);
      expect(cs).toBe(mine);
    } finally {
      await b.leave();
      await c.leave();
      await me.provider.destroy();
    }
  });

  it('survives the peer check without rejoining', { timeout: 40000 }, async () => {
    const config = newConfig(LOCAL_RELAYS);
    const me = local(config);
    const peer = new Peer(config);
    try {
      await peer.waitText((t) => t === 'hello');
      const before = me.provider.status().attempts;
      await me.provider.checkPeers();
      expect(me.provider.status().attempts).toBe(before);
      expect(me.provider.peers).toHaveLength(1);
      peer.insert('!');
      await me.waitText((t) => t === 'hello!');
    } finally {
      await peer.leave();
      await me.provider.destroy();
    }
  });

  // A peer whose connection dies, as a phone's on a flaky path does, must not
  // cost everyone else theirs.
  it('drops only the peer that stops answering', { timeout: 40000 }, async () => {
    const from = made.length;
    const config = newConfig(LOCAL_RELAYS, { peerPing: 1000 });
    const me = local(config);
    const b = new Peer(config);
    const c = new Peer(config);
    try {
      await Promise.all([b.waitPeers(2), c.waitPeers(2)]);
      await until(() => me.provider.peers.length === 2, 'the page never had 2 peers');
      const [silent, other] = me.provider.peers as [string, string];
      const room = me.provider['room'];
      const ping = room.ping.bind(room);
      room.ping = (id) => (id === silent ? new Promise(() => {}) : ping(id));
      const kept = room.getPeers()[other];
      await me.provider.checkPeers();
      expect(me.provider.peers).toContain(other);
      expect(room.getPeers()[other]).toBe(kept);
      await until(() => !me.provider.peers.includes(silent), 'the silent peer was never dropped');
      room.ping = ping;
      await until(() => me.provider.peers.includes(silent), 'the silent peer never came back');
    } finally {
      await b.leave();
      await c.leave();
      await me.provider.destroy();
    }
    await until(() => openSince(from) === 0, `${openSince(from)} of ${made.length - from} peer connections left open`, 10000);
  });

  // Each share's URL names its own relays, and a second share connected
  // meanwhile must still meet its peers on them.
  it('meets peers on its own relays while another room is open', { timeout: 40000 }, async () => {
    const first = local(newConfig([`${RELAY}/one`]));
    const config = newConfig([`${RELAY}/two`]);
    const second = local(config);
    const peer = new Peer(config);
    try {
      expect(await peer.waitText((t) => t === 'hello')).toBe('hello');
      peer.insert('!');
      await second.waitText((t) => t === 'hello!');
      expect(first.provider.peers).toHaveLength(0);
    } finally {
      await peer.leave();
      await second.provider.destroy();
      await first.provider.destroy();
    }
  });

  // A peer that shares no relay with another can never signal it, so the
  // two are linked only through a peer on both relays.
  it('forwards updates across a missing link', { timeout: 60000 }, async () => {
    const room = crypto.randomUUID();
    const secret = crypto.randomUUID();
    const me = local({ room, secret, relays: [`${RELAY}/one`] });
    const bridge = new Peer({ room, secret, relays: [`${RELAY}/one`, `${RELAY}/two`] });
    const far = new Peer({ room, secret, relays: [`${RELAY}/two`] });
    try {
      await bridge.waitText((t) => t === 'hello');
      await far.waitText((t) => t === 'hello');
      await bridge.waitPeers(2);
      expect(me.provider.peers).toHaveLength(1);
      expect(far.peers).toBe(1);
      far.insert(' from far');
      await me.waitText((t) => t.endsWith(' from far'));
      me.text.insert(me.text.length, ' from me');
      await far.waitText((t) => t.endsWith(' from me'));
      expect(far.text).toBe(me.text.toString());
    } finally {
      await far.leave();
      await bridge.leave();
      await me.provider.destroy();
    }
  });
});

describe('TURN', () => {
  // The page's peer may only use relay candidates, as with Always relay on
  // a strict network. The other peer needs nothing: it reaches the relay.
  it('syncs through the relay when direct paths are not allowed', { timeout: 60000 }, async () => {
    const config = { ...newConfig(LOCAL_RELAYS), rtc: { iceServers: [LOCAL_TURN], iceTransportPolicy: 'relay' as const } };
    const me = local(config);
    const peer = new Peer(config);
    try {
      await peer.waitText((t) => t === 'hello');
      expect(await me.provider.paths()).toEqual(['relay']);
      const lines = await me.provider.describeConnections();
      expect(lines.find((l) => l.startsWith('peer '))).toContain('relay>');
      // The pool is patched down to 3 offers. All are spare when the peer's
      // offer made the connection, one fewer when ours did.
      const pool = lines.find((l) => l.startsWith('pool ')) ?? '';
      const spare = [...pool.matchAll(/have-local-offer\/\w+\/new:(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
      expect([2, 3]).toContain(spare);
      peer.insert(' via relay');
      await me.waitText((t) => t === 'hello via relay');
    } finally {
      await peer.leave();
      await me.provider.destroy();
    }
  });

  it('reports direct when nothing forces the relay', { timeout: 40000 }, async () => {
    const config = newConfig(LOCAL_RELAYS);
    const me = local(config);
    const peer = new Peer(config);
    try {
      await peer.waitText((t) => t === 'hello');
      expect(await me.provider.paths()).toEqual(['direct']);
    } finally {
      await peer.leave();
      await me.provider.destroy();
    }
  });
});

describe('cleanup', () => {
  it('leaves no peer connection open once both leave', { timeout: 40000 }, async () => {
    const from = made.length;
    const config = newConfig(LOCAL_RELAYS);
    const me = local(config);
    const peer = new Peer(config);
    try {
      await peer.waitText((t) => t === 'hello');
    } finally {
      await peer.leave();
      await me.provider.destroy();
    }
    await until(() => openSince(from) === 0, `${openSince(from)} of ${made.length - from} peer connections left open`, 10000);
  });

  // As a regenerated URL does: both move to a new room, then leave.
  it('leaves no peer connection open after moving to a new room', { timeout: 60000 }, async () => {
    const from = made.length;
    const config = newConfig(LOCAL_RELAYS);
    const me = local(config);
    const peer = new Peer(config);
    let again: Provider | null = null;
    try {
      await peer.waitText((t) => t === 'hello');
      const next = { room: crypto.randomUUID(), secret: crypto.randomUUID() };
      await me.provider.destroy();
      again = new Provider(me.doc, { ...config, ...next });
      peer.rejoin(next.room, next.secret);
      await until(() => again!.peers.length === 1 && peer.peers === 1, 'never reconnected', 20000);
    } finally {
      await peer.leave();
      await again?.destroy();
      await me.provider.destroy();
    }
    await until(() => openSince(from) === 0, `${openSince(from)} of ${made.length - from} peer connections left open`, 10000);
  });
});

describe('rejoining', () => {
  // Alone, the provider rejoins every so often to announce again. A peer
  // that arrives after that must still connect, and a connected pair must
  // not be disturbed by the cycle. QUICK makes it 3 s, not 10 s and 30 s.
  it('is still joinable after a lone rejoin cycle', { timeout: 60000 }, async () => {
    const config = newConfig(LOCAL_RELAYS, QUICK);
    const me = local(config);
    try {
      await new Promise((r) => setTimeout(r, 10000));
      const peer = new Peer(config);
      try {
        await peer.waitText((t) => t === 'hello', 20000);
        peer.insert('!');
        await me.waitText((t) => t === 'hello!');
      } finally {
        await peer.leave();
      }
    } finally {
      await me.provider.destroy();
    }
  });

  // Each rejoin costs the relay a few requests, so alone the cycle slows
  // down and stops rejoining once it reaches aloneMax: here it rejoins after
  // 1 and 2 s, then only probes every 4 s. Trystero's own announce is a
  // minute away, past the end of the test.
  it('stops rejoining once alone for a while', { timeout: 30000 }, async () => {
    const me = local(newConfig(LOCAL_RELAYS, { alone: 1000, aloneMax: 4000 }));
    try {
      expect(await me.provider.reachable).toBe(true);
      // Past both rejoins and their announces.
      await new Promise((r) => setTimeout(r, 8000));
      const out = await sent(() => new Promise((r) => setTimeout(r, 9000)));
      expect(out.length).toBeGreaterThan(0);
      expect(out.filter(([type, id]) => type !== 'REQ' || id !== 'collab-probe')).toEqual([]);
    } finally {
      await me.provider.destroy();
    }
  });

  it('keeps a pair connected across a cycle', { timeout: 60000 }, async () => {
    const config = newConfig(LOCAL_RELAYS, QUICK);
    const me = local(config);
    const peer = new Peer(config);
    try {
      await peer.waitText((t) => t === 'hello');
      const attempts = me.provider.status().attempts;
      await new Promise((r) => setTimeout(r, 7000));
      expect(me.provider.peers).toHaveLength(1);
      expect(me.provider.status().attempts).toBe(attempts);
      peer.insert('!');
      await me.waitText((t) => t === 'hello!');
    } finally {
      await peer.leave();
      await me.provider.destroy();
    }
  });

  // Leaving and coming back to the same room from the same page, the way a
  // disconnect and connect does, must find the peer again about as fast as
  // a first join.
  it('finds the peer again quickly after leaving and rejoining', { timeout: 60000 }, async () => {
    const config = newConfig(LOCAL_RELAYS);
    const me = local(config);
    const peer = new Peer(config);
    try {
      await peer.waitText((t) => t === 'hello');
      await me.provider.destroy();
      await peer.waitPeers(0);
      const again = new Provider(me.doc, config);
      try {
        await withTimeout(
          new Promise<void>((resolve) => (again.onPeers = (n) => n === 1 && resolve())),
          15000,
          'peer not found again within 15s',
        );
        peer.insert('!');
        await me.waitText((t) => t === 'hello!');
      } finally {
        await again.destroy();
      }
    } finally {
      await peer.leave();
    }
  });
});

// A passive room listens without announcing, so it costs the relays nothing
// until a peer that is not passive shows up.
describe('passive', () => {
  const notProbes = (out: unknown[][]) => out.filter(([type, id]) => type !== 'REQ' || id !== 'collab-probe');

  it('sends nothing but probes while alone', { timeout: 30000 }, async () => {
    const me = local({ ...newConfig(LOCAL_RELAYS, QUICK), passive: true });
    try {
      expect(await me.provider.reachable).toBe(true);
      await new Promise((r) => setTimeout(r, 1000));
      const out = await sent(() => new Promise((r) => setTimeout(r, 10000)));
      expect(out.length).toBeGreaterThan(0);
      expect(notProbes(out)).toEqual([]);
    } finally {
      await me.provider.destroy();
    }
  });

  it('wakes for a peer that is not passive', { timeout: 60000 }, async () => {
    const config = newConfig(LOCAL_RELAYS, QUICK);
    const me = local({ ...config, passive: true });
    const peer = new Peer(config);
    try {
      await peer.waitText((t) => t === 'hello');
      peer.insert('!');
      await me.waitText((t) => t === 'hello!');
    } finally {
      await peer.leave();
      await me.provider.destroy();
    }
  });

  it('meets a passive peer once it goes active', { timeout: 60000 }, async () => {
    const config = { ...newConfig(LOCAL_RELAYS, QUICK), passive: true };
    const me = local(config);
    const peer = new Peer(config);
    try {
      await new Promise((r) => setTimeout(r, 5000));
      expect(me.provider.peers).toHaveLength(0);
      me.provider.setPassive(false);
      await peer.waitText((t) => t === 'hello', 15000);
    } finally {
      await peer.leave();
      await me.provider.destroy();
    }
  });

  it('stays connected while a peer is active', { timeout: 60000 }, async () => {
    const config = newConfig(LOCAL_RELAYS, QUICK);
    const me = local(config);
    const peer = new Peer(config);
    try {
      await peer.waitText((t) => t === 'hello');
      me.provider.setPassive(true);
      await new Promise((r) => setTimeout(r, 7000));
      expect(me.provider.peers).toHaveLength(1);
      peer.insert('!');
      await me.waitText((t) => t === 'hello!');
    } finally {
      await peer.leave();
      await me.provider.destroy();
    }
  });

  it('goes quiet when set passive while connected to a passive peer', { timeout: 60000 }, async () => {
    const config = newConfig(LOCAL_RELAYS, QUICK);
    const me = local(config);
    const peer = new Peer({ ...config, passive: true });
    try {
      await peer.waitText((t) => t === 'hello');
      me.provider.setPassive(true);
      await peer.waitPeers(0, 15000);
      // Past the rejoin.
      await new Promise((r) => setTimeout(r, 2000));
      const out = await sent(() => new Promise((r) => setTimeout(r, 8000)));
      expect(notProbes(out)).toEqual([]);
      expect(me.provider.peers).toHaveLength(0);
    } finally {
      await peer.leave();
      await me.provider.destroy();
    }
  });
});

// Last, as it closes every relay socket of this page.
describe('unloading', () => {
  it('closes relay sockets and keeps them closed', { timeout: 20000 }, async () => {
    const provider = new Provider(new Y.Doc(), newConfig(LOCAL_RELAYS));
    try {
      expect(await provider.reachable).toBe(true);
      await provider.destroy();
      closeRelays();
      // Longer than Trystero waits before reopening a closed socket.
      await new Promise((r) => setTimeout(r, 4000));
      expect(Object.values(sockets()).map((socket) => socket.readyState)).toEqual(Object.values(sockets()).map(() => WebSocket.CLOSED));
    } finally {
      resumeRelayReconnection();
    }
  });
});
