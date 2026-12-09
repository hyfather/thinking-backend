# thinking-backend

A web backend where the business logic is a prompt. This is the toy app for my essay
[Production Is No Place for Code](https://engmanager.substack.com/p/production-is-no-place-for-code).

Every request goes to a pool of Claude Code agents: a login, a lookup and a malformed body as
much as a write. An agent reads your app's instructions (`site/APP.md`), runs SQL through a
small set of tools and returns the HTTP response. The app has no code of its own in the
request path, so nothing is answered before a model has read it, or instead of one. The
platform limits what each route's agent can read and write, so a prompt-injected one can't
do much.

It ships with a quiz, "Too Online", as the example app. Demo: <http://34.218.254.65/>.
How it all works, in detail: [docs/reference.md](docs/reference.md).

## Try it locally

Node 24.

```bash
npm ci
IA_ENGINE=mock npm run dev      # http://127.0.0.1:8080
```

`IA_ENGINE=mock` swaps the model for a script that only knows the quiz. Leave it out and set
`ANTHROPIC_API_KEY` to run on Claude. State lives in `.data/`.

## Deploy your own

### Vercel + Modal

Vercel serves the frontend and is the CDN and firewall. One always-on Modal container runs
the gateway and the agents, and uses Modal credits while it is deployed. Do Modal first:
Vercel needs the backend's URL.

[![Deploy to Modal](https://img.shields.io/badge/Deploy%20to-Modal-7FEE64?style=for-the-badge&logo=modal&logoColor=7FEE64&labelColor=black)](https://github.com/hyfather/thinking-backend/fork)
&nbsp;
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fhyfather%2Fthinking-backend&project-name=thinking-backend&repository-name=thinking-backend&env=IA_ORIGIN_URL,IA_ORIGIN_SECRET&envDescription=Both%20come%20from%20the%20Deploy%20to%20Modal%20step&envLink=https%3A%2F%2Fgithub.com%2Fhyfather%2Fthinking-backend%23deploy-your-own)

1. Fork the repository and enable Actions on the fork.
2. Add repository secrets (Settings → Secrets and variables → Actions):

   | Secret | Value |
   |---|---|
   | `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` | A token from modal.com/settings → API Tokens. |
   | `IA_ORIGIN_SECRET` | A random string of 24+ characters (`openssl rand -hex 32`). Vercel needs the same value. |
   | `ANTHROPIC_API_KEY` | Without it the deploy stops, unless you tick **mock** when running the workflow. |
   | `IA_ADMIN_TOKEN` | Optional. Opens the dashboard at `/_ia/dash?token=<this>`, and `/admin`. |
   | `AI_GATEWAY_API_KEY` | Optional. A Vercel AI Gateway key, to run on models other than Claude. |

3. Actions → **Deploy to Modal** → Run workflow. The run's summary shows the backend's URL.
   Opening it directly gets a refusal; it only answers requests carrying the origin secret.
4. Import your fork at [vercel.com/new](https://vercel.com/new) with two Production
   environment variables: `IA_ORIGIN_URL` (the URL from step 3, no trailing slash) and
   `IA_ORIGIN_SECRET` (same as the repository secret).
5. Open `https://<your-site>/healthz`. You want a 200 with `"engine":"claude"`.

The frontend redeploys on every push, and **Deploy to Modal** runs again on every push to
`main` that changes the backend (`src/`, `site/` apart from the pages in `site/public`, the
package files or `deploy/modal/`), so the backend follows it too; docs-only and page-only
merges don't redeploy it. A redeploy is about a minute of 503s: to stop merges redeploying
during a launch, set the repository variable `IA_DEPLOY_FREEZE` to `1`. After changing only a secret, run
**Deploy to Modal** by hand. If `/healthz` isn't happy, see
[the troubleshooting table](deploy/README.md#when-it-doesnt-work).

To do both halves from a terminal instead, `deploy/hosted.sh` (needs the `modal` and `vercel`
CLIs). Use one path or the other, not both.

### One EC2 instance

nginx, the gateway, the worker and the databases on one machine. The demo runs this way.
Amazon Linux 2023 or Ubuntu 24.04, ports 80/443 open. Clone the repository on the instance
and run:

```bash
sudo ANTHROPIC_API_KEY=sk-ant-... deploy/setup.sh
```

Update with `git pull && sudo deploy/setup.sh`. Bedrock, TLS and sizing are covered in
[the reference](docs/reference.md#deploy-on-ec2).

## Replace the quiz with your app

Everything app-specific is in `site/`; `src/` is the platform and stays as it is. The mock
engine only knows the quiz, so develop your own app against the real model.

| File | What goes in it |
|---|---|
| `migrations/` | Your schema, as numbered `.sql` files applied in order. |
| `APP.md` | The business logic in plain language: tables, endpoints, rules. This is the agent's system prompt. |
| `app.json` | The routes, what each one's agent may write and what it can't read, and where accounts live. |
| `models.json` | Which model runs each route, and the spending caps. |
| `public/` | The frontend, served as static files. |

A notes app, start to finish:

1. Delete `migrations/*`, `quiz/` and the quiz's pages in `public/` (`index.html`,
   `quiz.*`, `credits.*`, `arena.*`, `challenge.*`, `copy.*`, `moved.js`, `quiz/`). Add
   `migrations/001_notes.sql`:

   ```sql
   CREATE TABLE notes (
     id         TEXT PRIMARY KEY,
     user_id    TEXT NOT NULL,
     body       TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   ```

2. Write the rules in `APP.md`, the way you would brief a new engineer. The agent sees the
   live schema, so describe what the tables mean and what each endpoint does:

   ```markdown
   ### POST /api/notes
   No `request.user`: `401 {"error": "Log in first."}`. Body: `{"body": string}`, else
   `422 {"error": "Send {\"body\": \"...\"}."}`. Refuse spam and abuse with `422 {"error": "..."}`.
   Otherwise insert a `notes` row for `request.user.id` and answer `201 {"id": ...}`.

   ### GET /api/notes
   No `request.user`: `401`. Stage the player's notes with `db_rows` `{name: "notes", sql:
   "SELECT id, body FROM notes WHERE user_id = ? ORDER BY created_at DESC", params:
   [request.user.id]}` and answer `200` with the body `{"notes": {{rows:notes}}}`.
   ```

   There is nowhere else to put a rule. Nothing validates a request or looks anything up
   before the agent, so `APP.md` says what each endpoint must check. `db_rows` puts a
   query's rows straight into the response, so a list costs the model one line.

3. List the route in `app.json` with a write grant. A route without `writes` can't write
   anything. `owner` pins every row to the logged-in user.

   ```json
   {
     "name": "Notes",
     "max_turns": 8,
     "egress": [],
     "routes": [
       { "match": "POST /api/notes",
         "writes": { "notes": { "owner": "user_id", "insert": "*", "rows": 1 } } },
       { "match": "GET /api/notes" },
       { "match": "* /api/*" }
     ]
   }
   ```

4. In `models.json`, drop the per-route entries that name quiz routes (it refuses to start
   on a route that isn't in `app.json`) and set the budget to what your app is worth.

5. Run it on a fresh database: `rm -rf .data && ANTHROPIC_API_KEY=sk-ant-... npm run dev`.
   Each response's `x-ia-path` header says who answered: `agent`, or something an agent
   decided earlier: `cache` (an answer it marked public, until the data it read changes) or
   `reflex` (an attack it taught the gateway to turn away).

For accounts, copy the quiz's `users` table, the `accounts`, `sealed` and `hidden_columns`
entries of its `app.json`, and the register, login and logout sections of its `APP.md`. The
gateway takes the password out of the request and seals it, so the model never sees it. The
agent asks `check_password` whether it is the account's and gets a yes or a no, decides
whether to let them in, and calls `start_session`, which the platform allows only for the
account that request proved a password for. The quiz's
`app.json` also shows the optional parts worth keeping: `hide` (columns a
route's agent reads as NULL), `tripwires` (SQL checks on what the agent wrote), decoys and
reflexes. Each has a section in
[the reference](docs/reference.md#the-app-site).

Two things to know before you start. `npm test` and `npm run attacktest` test the quiz, so
they fail once it is gone. And a deployment that has already run the quiz has its tables in
the database: start from an empty data directory (or Modal Volume), or write migrations
that drop them.

## Running it

On EC2, `sudo ia status` shows queue depth, latency, error rate and cost per hour, and
`sudo ia` lists the rest (jobs, budget, bans, releases, rollback). After editing `site/`,
`sudo systemctl reload ia-worker ia-gateway` picks it up without dropping requests. The
dashboard is at `/_ia/dash?token=<IA_ADMIN_TOKEN>` on either kind of deployment.

Model spend is capped per day, hour, visitor and address in `site/models.json`. Set those
before you put it on the internet.

## More

- [docs/reference.md](docs/reference.md): architecture, the design reasoning, every platform
  feature, the attack tests, what it doesn't do yet.
- [deploy/README.md](deploy/README.md): what the deploy scripts do, and how the hosted setup
  differs from EC2.

No licence has been chosen for the code yet. Image credits for the quiz are at `/credits`.
