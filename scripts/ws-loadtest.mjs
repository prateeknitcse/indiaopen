// Realtime check against any deployment, modelled on the hackathon test:
//   N clients on the live link, every ball to every client within 1 s, and reconnect replay.
//
//   node scripts/ws-loadtest.mjs --url=https://your-app.onrender.com --clients=50 --seconds=20
//   node scripts/ws-loadtest.mjs --url=http://localhost:3001,http://localhost:3002   (spread over instances)
import WebSocket from 'ws';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, '').split('=');
    return [k, v.join('=') || 'true'];
  }),
);
const urls = (args.url ?? 'http://localhost:3000').split(',').map((u) => u.trim().replace(/\/$/, ''));
const CLIENTS = Number(args.clients ?? 50);
const SECONDS = Number(args.seconds ?? 20);
const MATCH = args.match ?? 'demo';
const wsUrl = (base, since) => `${base.replace(/^http/, 'ws')}/ws?matchId=${MATCH}${since !== undefined ? `&since=${since}` : ''}`;

const pct = (xs, p) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

function client(url) {
  const c = { url, balls: new Map(), order: [], open: false, ws: null };
  c.ready = new Promise((resolve, reject) => {
    c.ws = new WebSocket(url);
    c.ws.on('open', () => {
      c.open = true;
      resolve();
    });
    c.ws.on('error', reject);
    c.ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type !== 'ball') return;
      if (!c.balls.has(msg.seq)) c.balls.set(msg.seq, { at: Date.now(), ts: msg.ts });
      c.order.push(msg.seq);
    });
  });
  return c;
}

console.log(`Connecting ${CLIENTS} clients to ${urls.join(', ')} for ${SECONDS}s...`);
const t0 = Date.now();
const health = await fetch(`${urls[0]}/api/health`).catch(() => null);
const rtt = Date.now() - t0;
if (!health?.ok) {
  console.log(`!! ${urls[0]}/api/health is not reachable`);
  process.exit(1);
}
const clients = Array.from({ length: CLIENTS }, (_, i) => client(wsUrl(urls[i % urls.length])));
const results = await Promise.allSettled(clients.map((c) => c.ready));
const failedToOpen = results.filter((r) => r.status === 'rejected').length;
if (failedToOpen) console.log(`!! ${failedToOpen} clients could not connect`);

// Reconnect scenario on one extra client: drop for ~7 s, then resume with since=<last seq>.
const rc = client(wsUrl(urls[0]));
await rc.ready;
const reconnectAt = Math.min(6000, (SECONDS * 1000) / 3);
let replay = null;
setTimeout(() => {
  const lastSeen = Math.max(0, ...rc.balls.keys());
  rc.ws.close();
  setTimeout(() => {
    const again = client(wsUrl(urls[0], lastSeen));
    replay = { lastSeen, conn: again };
  }, 7000);
}, reconnectAt);

await new Promise((r) => setTimeout(r, SECONDS * 1000));

// ---- fan-out analysis ----
const open = clients.filter((c) => c.open);
const firstCommon = Math.max(...open.map((c) => Math.min(...c.balls.keys())));
const lastCommon = Math.min(...open.map((c) => Math.max(...c.balls.keys())));
let missing = 0;
const spreads = [];
const latencies = [];
for (let seq = firstCommon; seq <= lastCommon; seq++) {
  const arrivals = open.map((c) => c.balls.get(seq));
  missing += arrivals.filter((a) => !a).length;
  const got = arrivals.filter(Boolean);
  if (got.length === 0) continue;
  spreads.push(Math.max(...got.map((a) => a.at)) - Math.min(...got.map((a) => a.at)));
  for (const a of got) latencies.push(a.at - a.ts);
}
const outOfOrder = open.filter((c) => c.order.some((s, i) => i > 0 && s <= c.order[i - 1])).length;
const balls = lastCommon - firstCommon + 1;

// ---- reconnect analysis ----
let replayOk = false;
let replayDetail = 'reconnect did not run';
if (replay) {
  const seqs = replay.conn.order;
  const contiguous = seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1);
  replayOk = seqs[0] === replay.lastSeen + 1 && contiguous && seqs.length > 1;
  replayDetail = `left at seq ${replay.lastSeen}, resumed with ${seqs[0]}..${seqs[seqs.length - 1]} (${seqs.length} balls, ${contiguous ? 'in order, no gaps' : 'GAPS/ORDER PROBLEM'})`;
}

for (const c of [...clients, rc, replay?.conn].filter(Boolean)) c.ws.close();

const latencyNote = urls[0].includes('localhost') || urls[0].includes('127.0.0.1') ? '' : ' (includes clock skew between this machine and the server)';
console.log(`
clients connected     ${open.length}/${CLIENTS}
balls observed        ${balls} (seq ${firstCommon}..${lastCommon}), HTTP RTT ~${rtt}ms
missing deliveries    ${missing}
out-of-order clients  ${outOfOrder}
arrival spread        p50 ${pct(spreads, 50)}ms  p95 ${pct(spreads, 95)}ms  max ${Math.max(0, ...spreads)}ms   (same ball, first vs last client)
bowled -> received    p50 ${pct(latencies, 50)}ms  p95 ${pct(latencies, 95)}ms  max ${Math.max(0, ...latencies)}ms${latencyNote}
reconnect replay      ${replayOk ? 'OK' : 'FAIL'}: ${replayDetail}
`);
const ok = open.length === CLIENTS && missing === 0 && outOfOrder === 0 && Math.max(0, ...spreads) < 1000 && replayOk && balls > 2;
console.log(ok ? 'PASS: every ball reached every client within 1 s, and reconnect replay worked.' : 'FAIL');
process.exit(ok ? 0 : 1);
