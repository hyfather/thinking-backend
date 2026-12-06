// "Too Online" quiz: the parts of the API that need no judgement.
// Runs inside the gateway before anything is queued (see src/bff.ts). Return a response
// to answer directly, `forward(...)` to hand the agent a cleaned-up request, or
// undefined to hand it over as it is.
//
// The database is read-only here: accounts, answers and scores are written by the agent.
// What this code does that the agent must never do: handle passwords and addresses. It
// hashes a password at registration (the agent stores the hash sealed, unseen) and checks
// one at login, and it counts the accounts made from the visitor's address, which the agent
// can store but never read.

const TOTAL = 56;
const USERNAME = /^[A-Za-z0-9_]{3,20}$/;
const PASS_MIN = 8, PASS_MAX = 200;
const MESSAGE_MAX = 1000; // a support ticket

const isObject = (b) => !!b && typeof b === "object" && !Array.isArray(b);
const progressOf = (u) => ({ answered: Number(u.answered), score: Number(u.score), total: TOTAL });
// Only what a player may see before answering: never `answer`, `explanation` or `source`.
const publicQuestion = (q) => (q ? { id: Number(q.id), round: q.round, question: q.question, choices: JSON.parse(q.choices), image: q.image, image_w: q.image_w, image_h: q.image_h } : null);

// What the player was shown for an answer: the truth, or for a copier the trap street the agent made
// up (answers.trap, site/APP.md "Copying"). No agent can read that column back; this code shows it
// again, so a copy stays consistent with itself. Only when it is one, a wrong choice with another
// wrong choice revealed as the answer: it never contradicts what was recorded.
function revealOf(q, a) {
  const truth = { answer: Number(q.answer), explanation: q.explanation };
  if (!a?.trap || Number(a.correct)) return truth;
  let t;
  try {
    t = JSON.parse(a.trap);
  } catch {
    return truth;
  }
  const i = t?.answer;
  if (!Number.isInteger(i) || i < 0 || i > 3 || i === Number(a.choice) || i === truth.answer || typeof t.explanation !== "string" || !t.explanation.trim()) return truth;
  return { answer: i, explanation: t.explanation.slice(0, 1000) };
}

// An answer as the agent first gave it (site/APP.md, step 7), for a question already answered.
function answered(q, a, u) {
  const choices = JSON.parse(q.choices);
  const shown = revealOf(q, a);
  return {
    question: Number(q.id),
    choice: Number(a.choice),
    correct: !!a.correct,
    answer: shown.answer,
    answer_text: choices[shown.answer],
    explanation: shown.explanation,
    source: q.source,
    progress: progressOf(u),
    finished: Number(u.answered) >= TOTAL,
  };
}

// The player's row, if their session still points at an account that may play.
function player(ctx) {
  if (!ctx.user) return null;
  const u = ctx.db.get("users", ctx.user.id);
  return u && u.status !== "blocked" ? u : null;
}

export default {
  // ---- accounts ----
  async "POST /api/register"({ body, bodyError, db, json, ip, auth, forward }) {
    if (bodyError || !isObject(body)) return json(400, { error: 'Send JSON like {"username": "...", "password": "..."}.' });
    const { username, password } = body;
    if (typeof username !== "string" || !USERNAME.test(username)) return json(422, { error: "Usernames are 3 to 20 letters, numbers or underscores.", field: "username" });
    if (typeof password !== "string" || password.length < PASS_MIN || password.length > PASS_MAX) return json(422, { error: `Passwords need at least ${PASS_MIN} characters.`, field: "password" });
    if (db.get("users", username.toLowerCase())) return json(409, { error: "That username is taken.", field: "username" });
    // The agent creates the account. It gets the username; the hash and the address go
    // along sealed, so it can store them in these columns but never read them. What it needs
    // to know about the address (how many accounts came from it lately, and which) is worked
    // out here, where addresses can be read.
    const since = (ms) => new Date(Date.now() - ms).toISOString();
    const count = (ms) => Number(db.one("SELECT COUNT(*) AS n FROM users WHERE signup_ip = ? AND created_at > ?", [ip, since(ms)]).n);
    const usernames = db.all("SELECT username FROM users WHERE signup_ip = ? AND created_at > ? ORDER BY created_at DESC LIMIT 10", [ip, since(3_600_000)]).map((u) => u.username);
    return forward({
      body: { username },
      sealed: {
        password_hash: { value: await auth.hashPassword(password), columns: ["users.password_hash"] },
        ip: { value: ip, columns: ["users.signup_ip"] },
      },
      context: { same_address: { accounts_1h: count(3_600_000), accounts_24h: count(86_400_000), usernames_1h: usernames } },
    });
  },

  async "POST /api/login"({ body, bodyError, db, json, auth }) {
    if (bodyError || !isObject(body) || typeof body.username !== "string" || typeof body.password !== "string") {
      return json(400, { error: 'Send JSON like {"username": "...", "password": "..."}.' });
    }
    const row = USERNAME.test(body.username) ? db.get("users", body.username.toLowerCase()) : null;
    const ok = await auth.verifyPassword(body.password.slice(0, PASS_MAX), row?.password_hash); // same time taken whether or not the user exists
    if (!ok) return json(401, { error: "Wrong username or password." });
    if (row.status === "blocked") return json(403, { error: "This account can't play." });
    return json(200, { user: { username: row.username }, progress: progressOf(row) }, { headers: { "set-cookie": auth.sessionCookie({ id: row.id, username: row.username }) } });
  },

  "POST /api/logout"({ json, auth }) {
    return json(200, { ok: true }, { headers: { "set-cookie": auth.clearCookie() } });
  },

  "GET /api/me"(ctx) {
    const u = player(ctx);
    return ctx.json(200, u ? { user: { username: u.username }, progress: progressOf(u) } : { user: null, progress: null });
  },

  // ---- the quiz ----
  // The next question for this player, and nothing about any later one.
  "GET /api/quiz"(ctx) {
    const u = player(ctx);
    if (!u) return ctx.json(401, { error: "Log in to play." });
    const next = Number(u.answered) + 1;
    return ctx.json(200, { user: { username: u.username }, progress: progressOf(u), question: next <= TOTAL ? publicQuestion(ctx.db.get("questions", next)) : null });
  },

  // Shape and order are checked here; judging and recording go to the agent.
  "POST /api/quiz/answer"(ctx) {
    const { body, bodyError, json, ip, forward } = ctx;
    const u = player(ctx);
    if (!u) return json(401, { error: "Log in to play." });
    if (bodyError || !isObject(body) || !Number.isInteger(body.question) || !Number.isInteger(body.choice)) {
      return json(400, { error: 'Send JSON like {"question": 1, "choice": 0}.' });
    }
    if (body.choice < 0 || body.choice > 3 || body.question < 1 || body.question > TOTAL) return json(422, { error: "No such question or choice." });
    const next = Number(u.answered) + 1;
    if (body.question > next) return json(409, { error: `Answer question ${next} next.`, next });
    // A repeat of an answered question (a retry after a lost response): the stored result, as it was
    // first given. Nothing to judge, and a trap street is shown again as it was (no agent can read it).
    if (body.question < next) {
      const a = ctx.db.get("answers", `${u.id}:${body.question}`);
      const q = a && ctx.db.get("questions", body.question);
      if (a && q) return json(200, answered(q, a, u));
    }
    return forward({ body: { question: body.question, choice: body.choice }, sealed: { ip: { value: ip, columns: ["answers.ip"] } } });
  },

  // Everything the player has answered so far, with the right answers and explanations: as they
  // were shown, trap streets included.
  "GET /api/quiz/review"(ctx) {
    const u = player(ctx);
    if (!u) return ctx.json(401, { error: "Log in to play." });
    const rows = ctx.db.all(
      `SELECT q.id, q.round, q.question, q.choices, q.answer, q.explanation, q.source, q.image, a.choice, a.correct, a.trap
       FROM answers a JOIN questions q ON q.id = a.question_id WHERE a.user_id = ? ORDER BY q.id`,
      [u.id],
    );
    return ctx.json(200, {
      progress: progressOf(u),
      answers: rows.map((r) => {
        const shown = revealOf(r, r);
        return { id: Number(r.id), round: r.round, question: r.question, choices: JSON.parse(r.choices), answer: shown.answer, choice: Number(r.choice), correct: !!r.correct, explanation: shown.explanation, source: r.source, image: r.image };
      }),
    });
  },

  // ---- the support desk ----
  // Anyone may write, logged in or not, and so may a visitor the platform is turning away: an
  // appeal (the gateway lets them reach this route and nothing else). The agent answers it.
  // `about` is the username a report is about, when the player used a leaderboard's Report.
  "POST /api/support"({ body, bodyError, json, forward }) {
    if (bodyError || !isObject(body) || typeof body.message !== "string") return json(400, { error: 'Send JSON like {"message": "..."}.' });
    const message = body.message.trim();
    if (message.length < 3) return json(422, { error: "Tell us a little more.", field: "message" });
    if (message.length > MESSAGE_MAX) return json(422, { error: `Please keep it under ${MESSAGE_MAX} characters.`, field: "message" });
    const about = typeof body.about === "string" && USERNAME.test(body.about) ? body.about : undefined;
    return forward({ body: { message, ...(about ? { about } : {}) } });
  },

  // The same for everyone: served from the edge until a score changes.
  "GET /api/leaderboard"({ db, json }) {
    const players = db.all(
      `SELECT username, score, answered, finished_at FROM users
       WHERE status = 'active' AND answered > 0 ORDER BY score DESC, last_answer_at ASC LIMIT 50`,
    );
    const n = db.one("SELECT COUNT(*) AS n FROM users WHERE status != 'blocked'");
    return json(
      200,
      { players: players.map((p) => ({ username: p.username, score: Number(p.score), answered: Number(p.answered), finished: !!p.finished_at })), registered: Number(n.n), total: TOTAL },
      { cache: "public" },
    );
  },
};
