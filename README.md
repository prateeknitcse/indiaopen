# Krikbuzz Live

A real-time cricket match centre built for the moment millions of fans open the same screen in the same second. The score updates for everyone in milliseconds, a fan who loses network catches up without missing a ball, and the page stays alive with AI commentary on every delivery, over-by-over predictions, a moderated fan chat and "Ask the match" answers that come only from recorded data.

**Live demo:** [https://krikbuzz-live-rouge-pi.vercel.app](https://krikbuzz-live-rouge-pi.vercel.app) · **API (Cloudflare Workers + Durable Objects):** [https://krikbuzz-live-api.krikbuzz-appmaster.workers.dev/api/health](https://krikbuzz-live-api.krikbuzz-appmaster.workers.dev/api/health) · **Architecture and design decisions:** [ARCHITECTURE.md](ARCHITECTURE.md)

| Mobile match centre | Predictions | Ask the match | Desktop |
| --- | --- | --- | --- |
| ![Match centre on mobile](docs/screenshots/mobile-match.png) | ![Predicting the next over](docs/screenshots/mobile-predict.png) | ![Ask the match](docs/screenshots/mobile-ask.png) | ![Desktop layout](docs/screenshots/desktop-match.png) |

## What it does

| Requirement | How it is met |
| --- | --- |
| **M1 Auth and roles** | Sign up and log in return a JWT (HS256, 7-day expiry). Passwords are hashed with scrypt. The `fan`/`admin` role is read from the database on every request, never from the request body, and `POST /simulate` returns 401/403 to anyone who is not an admin. Failed logins are throttled per email and IP. |
| **M2 Live feed** | Every delivery is stored in Postgres with a per-match sequence number as part of the primary key. The scoreboard (runs, wickets, overs from legal balls only, run rate, target and required rate) is a pure function of the ball log, so it is correct to the ball and can be rebuilt by replaying the log. |
| **M3 Realtime** | A WebSocket hub serialises each ball once and writes it to every socket of the match. A client reconnecting with `since=<seq>` gets every missed ball in order before any live ball. Measured: 50 clients, p95 arrival spread 3 ms on one instance and 5 ms across two instances. |
| **M4 Predictions** | Fans pick a bucket (0-5, 6-10, 11+) for an over that has not started. The over locks with its first ball, the database allows one prediction per fan per over, and after the over every prediction is scored in a single `UPDATE` (10 for the right bucket, 3 for the adjacent one). The leaderboard updates live. |
| **M5 Fan chat** | Realtime chat per match with a limit of 5 messages per 10 seconds. Moderation has two layers: an instant word and pattern filter (English and Hinglish, resistant to `f.u.c.k` style tricks) and an LLM classifier. Blocked messages return HTTP 422 and do not count against the rate limit. |
| **M6 AI** | (a) Every ball ships at once with a commentary line built from its data; an AI line follows a moment later and replaces it only if it passes checks against that ball (no new numbers, no invented sixes or wickets). (b) "Ask the match" answers from computed facts: common questions by deterministic code, the rest by the model, and an answer with even one number missing from the facts is refused. |
| **M7 Product quality** | Mobile-first responsive layout, skeleton/empty/error/offline states, accessible tabs with arrow-key navigation, a screen-reader live region for wickets and boundaries, labelled forms with linked errors, visible focus, reduced-motion support. |
| **G1 Scale-out** | With `REDIS_URL` set, instances share balls, chat and events over Redis pub/sub, share rate limits and presence, and elect one simulator leader with a lease. Tested with 2 instances behind nginx, including killing the leader (no sequence gaps). |
| **G2 Innings summary** | When an innings ends, a summary with exactly 3 highlights is generated from computed facts, number-checked like Ask, with a template fallback. |
| **Bonus** | Web Push notifications for wickets (VAPID), an installable PWA whose scorecard works offline, and voice "Ask the match" (speech in, optional spoken answer). |

The demo match `demo` is simulated and never stops: a T20 between two fictional teams, one delivery every 2.5 seconds, and a new game starts as soon as one ends. Fictional players are deliberate: the language model has no outside knowledge about them, so anything it says has to come from our data.

## Quick start

Requires Node.js 22.12 or newer. No database or API key is needed to run locally.

```bash
npm install
npm run dev          # API + WebSocket on :3000, web client on http://localhost:5173
```

Without `DATABASE_URL` the server uses [PGlite](https://pglite.dev) (Postgres compiled to WebAssembly) stored in `.data/`, so the SQL is the same one that runs in production. Without an LLM key, commentary, Ask and moderation use their deterministic paths.

To enable AI, copy `.env.example` to `.env` and set `GROQ_API_KEY` and/or `GEMINI_API_KEY` (both have free tiers). Then check the keys:

```bash
npm run llm:check -w server
```

Production build (one process serves the API, the WebSocket and the web client):

```bash
npm run build
npm start            # http://localhost:3000
```

## API contract

All bodies are JSON. Authenticated routes take `Authorization: Bearer <token>`. Errors look like `{ "error": "message", "code": "CODE" }`.

| Method and path | Auth | Response |
| --- | --- | --- |
| `GET /api/health` | - | `{ "status": "ok" }` |
| `POST /api/auth/signup` `{email, password, name}` | - | 201 `{ token, user }` · 409 email taken · 400 invalid |
| `POST /api/auth/login` `{email, password}` | - | 200 `{ token, user }` · 401 · 429 after 10 failures |
| `GET /api/auth/me` | fan | `{ user }` |
| `GET /api/matches` | - | `{ matches: [...] }` |
| `GET /api/matches/:id` | - | Scoreboard snapshot: innings scorecards, `next` over to predict, `lastSeq` |
| `GET /api/matches/:id/balls?since=<seq>` | - | `{ balls: [...] }`, every ball with `seq > since`, ascending |
| `POST /api/matches/:id/predictions` `{innings, over, bucket}` | fan | 201 `{ prediction }` · 409 `PREDICTION_LOCKED` / `ALREADY_PREDICTED` · 400 |
| `GET /api/matches/:id/predictions` | fan | The fan's predictions for this game and their standing |
| `GET /api/matches/:id/leaderboard` | optional | `{ leaderboard: [...], me }` |
| `GET /api/matches/:id/chat` | - | `{ messages: [...] }` |
| `POST /api/matches/:id/chat` `{text}` | fan | 201 `{ message }` · 422 moderation · 429 rate limit (with `Retry-After`) |
| `POST /api/matches/:id/ask` `{question}` | optional | `{ answer, source, grounded, refused }` |
| `GET /api/matches/:id/summaries` | - | AI innings summaries |
| `POST /api/matches/:id/simulate` `{action}` | admin | `step` (bowl `balls` now), `speed` (`intervalMs`), `pause` (at most 60 s), `resume`, `new-game`, `status` |
| `GET /api/status` | - | Instance, storage, realtime, simulator and AI usage stats |

Over numbers are 0-based, like the scorecard notation: ball `15.2` has `over: 15`, and the UI shows it as "over 16". `bucket` is `"0-5"`, `"6-10"` or `"11+"`.

### WebSocket

`wss://<host>/ws?matchId=demo&since=<seq>`

- Every ball is a message with `"type": "ball"` and an increasing integer `seq` (it carries the batter, bowler, runs, extras, wicket, the score after the ball and `next`, the over to predict).
- With `since`, the server first replays every ball after `since`, in order, then streams live balls. Without `since` you get live balls only.
- Other messages never carry a `seq` field: `commentary` (AI line for `ballSeq`), `chat`, `over` (runs and bucket of a finished over), `leaderboard`, `summary`, `game` (a new game started), `presence` (viewer count) and `reset` (your `since` is ahead of the server; reload state).
- Send `{"type":"ping"}` to keep idle proxies open; the server answers `{"type":"pong"}`.

## Testing

```bash
npm test                 # 76 unit + contract tests (Vitest), no external services needed
npm run typecheck
```

- **Unit tests**: the scoring reducer is checked over 150 simulated games (runs, extras, legal-ball overs, bowler quotas, replay rebuilds the same state); AI guardrails, moderation, the LLM client (failover on 429, recovery from a retired model) and the rate limiter use a fake provider.
- **Contract tests** boot the real server on a random port with an in-memory Postgres and exercise the API above over HTTP and WebSocket: auth and roles, `balls?since`, ordered replay on reconnect, 50 clients receiving every ball within one second, prediction locking, duplicates and 10/3/0 scoring, the chat rate limit and moderation, Ask refusals, admin-only simulate, and a restart on the same database (users, balls and predictions survive, the sequence continues without a gap).
- **Live checks** against any URL, local or deployed:

```bash
node scripts/ws-loadtest.mjs --url=https://your-app.onrender.com --clients=50   # fan-out + reconnect replay
BASE_URL=https://your-app.onrender.com node scripts/e2e-smoke.mjs               # real browser (Edge) journeys + screenshots
```

## Deploy

The app is one Docker image. The recommended free setup:

1. **Database: Supabase** (free plan, no time limit). Create a project, open *Connect*, and copy the **Session pooler** connection string (IPv4).
2. **LLM keys**: [Groq](https://console.groq.com) and/or [Google AI Studio](https://aistudio.google.com). Two keys give automatic failover between providers.
3. **Render**: *New > Blueprint*, pick this repository. `render.yaml` creates the web service; fill in `DATABASE_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, the LLM keys and `KEEPALIVE_URL=https://<service>.onrender.com/api/health`.
4. Check the deployment: `node scripts/ws-loadtest.mjs --url=https://<service>.onrender.com`.

Free-tier facts to know: Render's free instances sleep after 15 minutes without inbound traffic and take about a minute to wake ([Render](https://render.com/articles/do-render-apps-sleep-or-have-cold-starts)); the `KEEPALIVE_URL` self-ping (or an external monitor such as UptimeRobot) keeps the demo match live, and one service running all month fits in the 750 free instance hours. Supabase pauses free projects after a week of inactivity ([Supabase](https://supabase.com/pricing)), which the ball loop prevents by writing every few seconds. A paid Render instance ($7/month) removes the sleep and gives more CPU. Free Render Postgres is not used because it expires after 30 days.

Other hosts: any container platform works (`docker build .`), with `DATABASE_URL` pointing at Postgres. For the two-instance setup with Redis and nginx, run `docker compose up --build` (see [ARCHITECTURE.md](ARCHITECTURE.md#scaling-out-g1)).

## Project layout

```
server/src
  cricket/      scoring reducer (event sourcing), T20 simulator, teams
  live/         match service (ball loop, replay cache, predictions), WebSocket hub
  ai/           LLM client, commentary, Ask, moderation, summaries, grounding checks
  infra/        message bus (memory/Redis), leader election, rate limiter
  db/           Postgres/PGlite adapter, migrations, repository (all SQL)
  routes/       HTTP API
  push/         Web Push for wickets
server/test     unit and contract tests
web/src         React client (match centre, live connection, PWA service worker)
scripts/        dev runner, WebSocket load test, browser smoke test, icon generator
```

Stack: Node.js 22, TypeScript, Express 5, `ws`, Postgres (node-postgres, PGlite for dev/tests), Redis (ioredis), Zod, jose, React 19, Vite, Vitest. Any OpenAI-compatible LLM (Groq, Gemini, OpenRouter, OpenAI, Bedrock's OpenAI-compatible endpoint, Ollama).
