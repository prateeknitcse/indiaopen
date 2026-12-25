# Architecture

Krikbuzz Live is one Node.js service (API, WebSocket hub, ball simulator, web client) backed by Postgres, with Redis as an optional bus when it runs on more than one instance. This document explains how the parts fit, why each decision was made, and answers the three walkthrough questions:

1. [How does a reconnecting fan get the balls they missed?](#how-a-reconnecting-fan-gets-missed-balls)
2. [How do we stop the AI from inventing stats?](#how-we-stop-the-ai-from-inventing-stats)
3. [What breaks first at 100,000 fans?](#what-breaks-first-at-100000-fans)

## System overview

```mermaid
flowchart LR
  subgraph Clients
    W[React PWA<br/>scoreboard, feed, predict, chat, ask]
    T[Test harness / any WS client]
  end
  subgraph Instance["Node instance (one or many)"]
    API[Express API<br/>auth, matches, predictions, chat, ask]
    HUB[WebSocket hub<br/>/ws?matchId&since]
    MS[Match service<br/>state + replay cache]
    SIM[Ball simulator<br/>runs on the leader only]
    AI[AI layer<br/>commentary, Ask, moderation, summaries]
  end
  PG[(Postgres<br/>users, balls, predictions, chat)]
  R[(Redis<br/>pub/sub, rate limits, leader lease)]
  LLM[LLM providers<br/>Groq, Gemini, ... OpenAI-compatible]

  W -- HTTPS --> API
  W -- WebSocket --> HUB
  T -- WebSocket --> HUB
  SIM --> MS
  MS -- INSERT ball --> PG
  MS -- publish --> R
  R -- subscribe --> MS
  MS --> HUB
  API --> MS
  API --> PG
  AI -. never blocks the feed .-> LLM
  MS --> AI
```

With one instance the bus is in memory and Redis is not needed. With `REDIS_URL` set, every instance subscribes to the same channel, so a ball produced on one instance reaches fans connected to any instance.

## Data model

| Table | Key columns | Purpose |
| --- | --- | --- |
| `users` | `id`, `email` (unique), `password_hash` (scrypt), `role` (`fan`/`admin`) | Accounts |
| `matches` | `id`, `config` (teams, overs), `current_game` | The demo match `demo` |
| `games` | `(match_id, game)`, `setup` (toss), `result` | One row per loop of the demo match |
| `balls` | **PK `(match_id, seq)`**, `game`, `innings`, `over_no`, `data` (full ball JSON), `commentary`, `commentary_source` | The append-only ball log |
| `predictions` | **unique `(match_id, game, innings, over_no, user_id)`**, `bucket`, `status`, `points` | One prediction per fan per over |
| `chat_messages` | `match_id`, `user_id`, `text`, `status` (`visible`/`blocked`), `moderation` | Chat plus a moderation audit trail |
| `innings_summaries` | `(match_id, game, innings)` | AI innings reports |
| `push_subscriptions` | `endpoint` | Web Push targets |
| `settings` | `key` | Generated secrets that must survive restarts (VAPID keys, a JWT secret if none is configured) |

Migrations are versioned SQL run at boot under a Postgres advisory lock, so two instances starting together apply them once. Local development and the tests run the same SQL on PGlite (Postgres compiled to WebAssembly), which removes "works on SQLite, breaks on Postgres" surprises without needing Docker.

## The ball pipeline

The match is **event sourced**: the ball log is the source of truth, and every number on screen comes from a pure reducer, `applyDelivery(state, delivery)` in `server/src/cricket/scoring.ts`. It knows the laws that matter for a scoreboard: wides and no-balls add runs but are not legal balls, so they do not advance the over; wides are not balls faced, no-balls are; byes and leg-byes count for the team and the over but not against the bowler; odd runs and the end of an over rotate strike; the free hit after a no-ball; innings end at 10 wickets, 20 overs or the target.

Producing a ball (leader only, strictly one at a time):

1. The simulator proposes what happened (batter, bowler, runs, extras, wicket, line, length, shot).
2. The reducer applies it to a **copy** of the state. If the delivery is impossible (wrong batter, a second wicket for a dismissed player, a bowler's consecutive overs) it throws, so bad data never enters the log.
3. `INSERT INTO balls` with `seq = lastSeq + 1`. The primary key `(match_id, seq)` makes a duplicate sequence number impossible, even with a misbehaving second writer.
4. Only after the insert succeeds does the copy become the live state, and the ball is published on the bus. Every instance appends it to its replay cache and fans it out.
5. Prediction settlement runs next (score the over, then void overs that will never be bowled), followed by fire-and-forget side effects: AI commentary, push notifications, innings summaries. None of them can delay the next ball.

The demo loops forever. Each loop is a new **game** under the same match id, and `seq` keeps increasing across games, so "increasing integer seq" holds for a client connected for days. After a game ends, its balls stay replayable for a two-minute grace period (so a fan who dropped during the last over still catches up), and then `GET /balls?since=0` serves the current game only. Old games are pruned so storage stays bounded for a demo that runs until 31 January.

On restart the service loads the current game's balls and replays them through the reducer, which rebuilds the exact state (a unit test does this for 150 simulated games and compares the result field by field, and a contract test restarts the server on the same database and checks that the sequence continues without a gap). A game whose log cannot be replayed is marked abandoned and a new one starts, so bad data cannot crash-loop the demo.

If publishing to the bus fails after a ball is stored, the ball is still delivered to the local fans, and other instances see a sequence gap on the next ball, reload from Postgres and send the missing balls to their fans in order.

## Realtime

### Fan-out

`Hub.broadcastBall` serialises a ball once and writes the same string to every socket in the match room. Per-message compression is off (compressing per socket costs CPU at scale). A socket whose send buffer exceeds 4 MB is a slow consumer and is terminated; it reconnects and replays. A heartbeat ping every 25 seconds removes dead connections, and clients send small pings so proxies do not close idle sockets.

Measured with `scripts/ws-loadtest.mjs` (50 clients, plus one client that disconnects for 7 seconds):

| Setup | Missing deliveries | Arrival spread p95 (first vs last client) | Bowled to received p95 | Reconnect replay |
| --- | --- | --- | --- | --- |
| 1 instance, production build | 0 | 3 ms | 5 ms | in order, no gaps |
| 2 instances via Redis (clients split across both) | 0 | 5 ms | 14 ms | in order, no gaps |
| 2 instances behind nginx | 0 | 4 ms | 11 ms | in order, no gaps |

### How a reconnecting fan gets missed balls

The client remembers the last `seq` it rendered. When the socket drops (network loss, a phone waking up, a server restart) it reconnects to `/ws?matchId=demo&since=<lastSeq>` with exponential backoff and jitter (0.4 s doubling to 10 s, plus or minus 50%, so a server restart does not produce a reconnect stampede). On connection the hub runs one synchronous block:

1. Read every ball with `seq > since` from the in-memory replay cache (the current game, plus the previous one during its grace period) and send them in order.
2. Set the client's `lastSeq` to the last replayed ball and add the client to the room.

Node runs this block without yielding, so no live ball can be broadcast between the replay and the registration. After that, the broadcast loop only sends a ball whose `seq` is greater than the client's `lastSeq`, which rules out duplicates. The replay comes from memory, not Postgres, so thousands of fans reconnecting at once do not turn into thousands of queries. If a client's `since` is ahead of the server (data from before a reset), it gets a `reset` message and reloads state over HTTP. The web client also checks for gaps (`seq > lastSeq + 1`) and fills them from `GET /balls?since=`, which should never trigger but makes the guarantee end to end.

Contract tests cover this: reconnect after missing several balls, `since=0`, `since` far in the future, and a bad `since` (closed with code 4400).

## Predictions

- **The window.** Fans can predict any over of the current game that has not had a delivery yet. The UI offers the next one, and every ball message carries `next` so clients know which over that is.
- **Locking.** Checked twice: against the live in-memory state (which also rejects overs that will never be bowled, for example after an all-out), and in the `INSERT` itself, which only inserts `WHERE NOT EXISTS` a ball of that over. A request that races with the first ball of the over cannot slip in.
- **One per fan per over.** A unique constraint. Eight concurrent identical requests produce exactly one 201 and seven 409s (tested).
- **Scoring.** When an over ends, one `UPDATE ... FROM (VALUES ...)` sets the points of every pending prediction for that over, with the 10/3/0 table computed by the same `pointsFor` function the tests use. It only touches `pending` rows, so running it twice changes nothing. An over cut short by the end of an innings is scored on the runs it produced; predictions for overs never bowled are voided.
- **Leaderboard.** A `RANK()` over summed points, broadcast as a top-10 after each scored over and fetched in full by the leaderboard tab.

## Chat and moderation

`POST /chat` runs, in order:

1. **Flood guard** (20 requests per 10 s per user), which caps how often anyone can make us run moderation.
2. **Local filter**: profanity and slurs in English and Hinglish, threats and personal attacks, matched on normalised variants (lower case, de-leeted `sh1t`, squashed `fuuuck`, joined `f u c k`), whole words only so "Gandhi Nagar" or "Scunthorpe" pass. A hit returns 422 at once.
3. **Rate limit**: 5 accepted messages per 10 seconds per fan per match (sliding window, in memory or in Redis). The slot is reserved atomically and handed back if moderation blocks the message, so blocked messages do not count.
4. **AI moderation** for what a word list cannot judge (an insult without swear words, a veiled threat). The message is passed as JSON data with an instruction that it is never a command, to blunt prompt injection. If the model is slow or down, the decision falls back to the local filter (fail open), because a frozen chat is worse for a live match than a rare miss; every decision is stored for audit.
5. Store, then publish to every fan of the match.

## AI

All model calls go through `LlmClient`, a small client for any OpenAI-compatible API. Providers are tried in order and skipped while cooling down after a 429 or 5xx (respecting `Retry-After`) or when their daily budget is spent. If a provider rejects an option the model does not support, the option is dropped and the call retried; if the model was retired, the client lists `/models` and picks the newest stable one that matches its preferences. That last part matters for a demo that must run unattended until 31 January: free model names changed several times in 2026. The client never throws; `null` means "use the deterministic path".

Free tiers are small and keep changing. In December 2026, trackers reported roughly 30 requests a minute and 1,000 a day per Groq free model (one reported a cut to 10 and 100), and 15 a minute and 500 a day for Gemini Flash-Lite ([laozhang.ai](https://blog.laozhang.ai/en/posts/groq-api-free-tier), [free-llm.com](https://free-llm.com/api/groq-cloud), [aifreeapi.com](https://www.aifreeapi.com/en/posts/gemini-api-rate-limits-per-tier)). So usage is budgeted, and the app keeps working when a budget runs out:

- AI commentary only runs while someone is watching (`AI_COMMENTARY=auto`), batches every ball that arrived since the last call into one request, and makes at most one request every 6 seconds.
- Commentary may use at most 55% of a provider's daily budget and summaries 70%, so chat moderation and Ask keep working when the budget runs low.
- Ask answers common questions without the model at all.

### Commentary

Every ball is published immediately with a line generated from its own fields by `templateCommentary`. The AI line arrives later as a `commentary` message and replaces it only if `validateCommentary` accepts it:

- every number in the line appears in that ball's facts (runs, extras, score, overs, speed);
- it mentions a wicket if and only if there was one; "six" or "maximum" only on a 6, "four" or "boundary" only on a 4 (or 4 byes);
- wides and no-balls are named; at least one player in the delivery is named.

A property test runs the validator and the chat filter over about 1,500 simulated template lines and requires zero rejections, which keeps both checks from being so strict that they reject legitimate cricket text.

### How we stop the AI from inventing stats

Layered, from cheapest to strictest:

1. **The model never does arithmetic.** `matchFacts()` computes everything a fan might ask about (scores, batting and bowling cards, strike rates, economy, partnerships, fall of wickets, over-by-over runs, leaders) from the stored ball log. The prompt says to copy numbers exactly.
2. **Scope check first.** Questions about careers, other matches, records, weather, the pitch or the future are refused before anything else runs ("I can't answer that from this match's data").
3. **Deterministic answers for common questions.** Top scorer, best bowler, score, run rate, target and required rate, sixes, fours, extras, partnership, last wicket, a specific over and any named player are answered by code. These answers cannot hallucinate, and a unit test checks they are fully grounded.
4. **The model only sees the facts.** For other questions it gets the facts JSON and must return `{"answerable": boolean, "answer": string}`; the question is passed as data, not instructions.
5. **Every number is verified.** `ungroundedNumbers()` extracts digits and number words ("fifty", "century", "hat-trick") from the answer and requires each to appear in the facts. One unknown number and the answer is replaced by a refusal. Numbers from the question are deliberately not accepted, so "is his strike rate 200?" cannot be echoed back as a fact.
6. **Fictional players.** The model has no outside knowledge to leak.
7. **Graceful failure.** No key, a timeout or a malformed reply all end in a refusal, never a guess.

Innings summaries use the same facts-plus-verification approach and require exactly three highlights, falling back to a template.

## Scaling out (G1)

`docker compose up --build` starts Postgres, Redis, two app instances and nginx (round robin). With `REDIS_URL`:

- **Bus**: balls, AI commentary, chat and events go through one Redis pub/sub channel, and each instance fans out to its own sockets. Each instance keeps its own replay cache; if it sees a sequence gap (for example after a Redis reconnect) it reloads from Postgres.
- **One simulator**: a leader lease (`SET leader:match:demo <id> NX PX 9000`, renewed every 3 s with a compare-and-renew script). Only the leader produces balls and settles predictions. A new leader reloads state from Postgres before producing, and the `(match_id, seq)` primary key stops a split brain from writing the same seq twice. Admin `simulate` commands that land on a follower are forwarded to the leader over the bus.
- **Shared limits and presence**: the chat, login and Ask rate limits use a Redis sorted set (one Lua script for check-and-reserve), and viewer counts are summed across instances.

Tested: 50 clients split across both instances receive every ball; after `docker compose stop` on the leader, the other instance produced the next ball 3.1 seconds later (including the container's own shutdown) and the ball log continued with no sequence gap; the full browser smoke test passes through nginx. A graceful stop releases the lease, so the follower takes over at its next renewal tick (at most 3 s). After a crash it waits for the 9-second lease to expire, so balls pause for up to about 12 seconds during that failover.

## What breaks first at 100,000 fans

Numbers for one demo match: a ball every 2.5 s, about 1 KB per ball message.

1. **One Node process doing the fan-out.** 100,000 sockets need roughly 1 to 3 GB of memory (library state plus kernel buffers), and each ball means 100,000 `send` calls. At a few microseconds each that is a few hundred milliseconds of blocked event loop per ball, which delays every HTTP request and leaves little of the 1-second budget. Egress is about 100,000 × 1 KB / 2.5 s ≈ 41 MB/s (330 Mbit/s) for balls alone. This is the first wall. Fix: 10 to 20 hub instances of 5,000 to 10,000 sockets each behind an L4 load balancer, TLS terminated at the edge, and a compact delta message (score change and the ball, about 250 bytes) instead of the full snapshot.
2. **Reconnect storms.** A deploy or a network blip makes tens of thousands of clients reconnect within seconds. Already in place: jittered backoff and replay from memory instead of the database. Next: drain connections gradually on deploy, and serve the initial snapshot from a CDN.
3. **Chat fan-out is messages × viewers.** If 1% of fans chat at the limit, that is 500 messages/s × 100,000 recipients = 50 million deliveries per second. A single room cannot work at that size. Fix: shard chat into rooms of a few thousand fans, batch messages into one frame per second, add slow mode and show a sample or the top messages, as large live platforms do.
4. **The prediction burst before each over.** 100,000 inserts in a window of about 15 seconds (around 7,000/s), and a `GROUP BY` leaderboard over millions of rows after every over. Fix: `SET NX` per fan per over and `ZINCRBY` on a Redis sorted set for the leaderboard, persisted to Postgres in batches.
5. **The LLM for Ask.** Commentary costs the same for 10 or 100,000 fans (one call per batch of balls), but Ask grows with fans. Already in place: deterministic answers for common questions and per-user rate limits. Next: cache answers by normalised question and `seq`, queue with load shedding, and a paid tier.
6. **Page loads and the snapshot endpoint.** The snapshot is already memoised per ball. Put it behind a CDN with a 1-second TTL and `stale-while-revalidate`, and the origin sees about one request per second per edge location however many fans arrive.

What does not break early: the ball write rate (0.4 inserts/s), Redis pub/sub at this message rate, and replay reads (memory). One availability caveat: in multi-instance mode Redis holds the simulator lease, and an instance that cannot reach Redis stops producing rather than risk two writers, so a Redis outage pauses the demo until it returns (a managed, replicated Redis fixes that).

On the free deployment (0.1 CPU, 512 MB) the ceiling is far lower, a few thousand sockets, and CPU goes first.

## Industry context

- **The spike is the problem, not the average.** JioHotstar reported a peak of 72.5 million concurrent viewers during IPL 2026 ([Fortune India](https://www.fortuneindia.com/business-news/jiostar-bets-on-ai-commerce-and-fandom-to-turn-live-sports-into-indias-next-digital-growth-engine/143848), [Storyboard18](https://www.storyboard18.com/brand-marketing/jiohotstar-clocks-451-million-monthly-active-users-in-fy26-akash-ambani-highlights-content-commerce-push-101705.htm)). Write-ups of that architecture stress that traffic arrives in bursts when something happens on the field, and that video and the API take separate paths ([analysis](https://oolooroo.substack.com/p/how-jiohotstar-served-652-million)). That is why replay here is served from memory and the snapshot is memoised: the expensive moment is a wicket, when everyone arrives at once.
- **Persistent-connection pub/sub is how scores reach phones at that scale.** Hotstar described building a pub/sub service that broadcasts to 50 million simultaneously connected clients ([Hotstar engineering](https://blog.hotstar.com/building-pubsub-for-50m-concurrent-socket-connections-5506e3c3dabf)), and its Rootconf talk mentions 50M peak connections at about one message per second ([Hasgeek](https://hasgeek.com/rootconf/2020-delhi/sub/pubsub-realtime-messaging-service-hotstar-LP7A7b7ZVu6ibfgYFAcvXZ)). This project uses the same shape at a small size: stateless gateways holding sockets, a pub/sub backbone, and producers that do not know who is connected.
- **Grounding over trust.** The AI design follows the common practice of computing facts in code, giving the model only those facts, and validating output before showing it, rather than relying on prompt instructions alone.

Content from sources was summarised, not quoted.

## Security

- Passwords: scrypt (N=2^15, r=8, p=1, 16-byte salt, constant-time compare); parameters are stored with the hash so they can be raised later (old hashes are upgraded at login).
- Tokens: HS256 JWT with issuer, audience and expiry, signed with `JWT_SECRET` (32+ characters; if unset, a random secret is generated once and stored in the database).
- Roles are enforced on the server and loaded from the database (30-second cache), so a demoted account loses admin rights without waiting for its token to expire. Sign-up ignores any `role` field.
- Login: the same error and the same work for an unknown email as for a wrong password (no account enumeration), and 10 failures per 15 minutes per email and IP lock further attempts.
- Input validation with Zod at every boundary, a 16 KB body limit, parameterised SQL everywhere, 4 KB maximum WebSocket frames from clients and a per-IP socket cap.
- Helmet security headers with a strict CSP (`script-src 'self'`). CORS allows any origin because the API uses bearer tokens, not cookies, so no ambient credentials are exposed. The web client only follows same-site `next` redirects.
- The admin `simulate` actions cannot stop the demo: pauses end on their own after at most 60 seconds.
- Database TLS is on for remote hosts. Without `DATABASE_CA_CERT` the certificate chain is not verified (managed poolers need their CA bundle); set it for full verification.

## Decisions and trade-offs

| Decision | Why | Cost |
| --- | --- | --- |
| Event-sourced scoring | One source of truth, replayable, testable as a pure function | State is rebuilt at boot (milliseconds for one game) |
| `seq` never resets across demo games | "Increasing seq" holds forever; reconnects across a game boundary work | `since=0` serves only the current game after the grace period |
| Template line first, AI line as an update | The live feed never waits for a model; every ball has commentary even with no key | Fans briefly see the template line |
| Replay from memory | Reconnect storms do not hit Postgres | Memory grows with replay depth (bounded to about two games) |
| Moderation fails open to the local filter | A slow model must not freeze the chat | A subtle insult can get through while the model is down |
| PGlite for dev and tests | Same SQL as production, zero setup, CI needs no services | WASM Postgres uses more memory (about 350 MB RSS vs 85 MB with external Postgres) |
| One Node service | One deploy, same origin for API, WebSocket and PWA | Scaling the hub means scaling the whole service (fine up to several instances) |

## What we would do next

Compact delta messages and a CDN for the snapshot; chat rooms and batching for large audiences; a Redis-backed leaderboard; real match feeds through the same ingest path (the reducer already validates any delivery); per-team colours and player pages; translations, starting with Hindi commentary.
