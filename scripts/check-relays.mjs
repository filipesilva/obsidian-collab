// Checks which relays can carry Collab's signalling: each must take a
// subscription, accept an ephemeral event and send it back within 10 s.
// Checks the community relays in src/network.ts and Trystero's public
// relays, or the URLs given. Usage: npm run check-relays, or
// npm run check-relays -- wss://relay.example.com
import { readFileSync } from 'node:fs';
import { createEvent, defaultRelayUrls } from 'trystero';

const TIMEOUT = 10000;
// Relays that skip the EOSE reply get the event after this long.
const SEND_ANYWAY = 2000;

const source = readFileSync(new URL('../src/network.ts', import.meta.url), 'utf8');
const community = [...source.match(/COMMUNITY_RELAYS: string\[\] = \[([^\]]*)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
const urls = process.argv.length > 2 ? process.argv.slice(2) : [...community, ...defaultRelayUrls];

// Resolves to 'live' or how far the relay got.
async function check(url) {
  const topic = `collab-check-${crypto.randomUUID()}`;
  const event = await createEvent(topic, 'ping');
  const { id, kind } = JSON.parse(event)[1];
  return new Promise((resolve) => {
    let state = 'no connection';
    let socket;
    let sent = false;
    const send = () => {
      if (sent || socket.readyState !== WebSocket.OPEN) return;
      sent = true;
      state = 'event not sent back';
      socket.send(event);
    };
    const done = (result) => {
      clearTimeout(timer);
      socket?.close();
      resolve(result);
    };
    const timer = setTimeout(() => done(state), TIMEOUT);
    try {
      socket = new WebSocket(url);
    } catch {
      return done('invalid URL');
    }
    socket.onclose = () => done(state);
    socket.onopen = () => {
      state = 'no answer';
      socket.send(JSON.stringify(['REQ', 'check', { kinds: [kind], since: Math.floor(Date.now() / 1000) - 5, '#x': [topic] }]));
      setTimeout(send, SEND_ANYWAY);
    };
    socket.onmessage = ({ data }) => {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      const [type, a, b, c] = message;
      if (type === 'EOSE') send();
      else if (type === 'OK' && a === id) b ? (state = 'accepted, not sent back') : done(c ? `refused: ${c}` : 'refused');
      else if (type === 'CLOSED') done(`subscription closed: ${b}`);
      else if (type === 'EVENT' && b?.id === id) done('live');
    };
  });
}

const start = Date.now();
const results = await Promise.all(
  urls.map(async (url) => {
    const result = await check(url);
    return { url, result, ms: Date.now() - start };
  }),
);
for (const { url, result, ms } of results) {
  console.log(result === 'live' ? `live  ${String(ms).padStart(5)} ms  ${url}` : `dead            ${url}  ${result}`);
}
console.log(`\n${results.filter((r) => r.result === 'live').length} of ${results.length} live`);
