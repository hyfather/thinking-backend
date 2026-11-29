-- "Too Online" quiz, schema v1. Change it by adding a migration; never edit an applied one.

-- One row per registered player. Written by the agent at registration; the score
-- columns are changed by the agent as it judges answers.
CREATE TABLE users (
  id                TEXT PRIMARY KEY,           -- the username in lower case
  username          TEXT NOT NULL,              -- as the player typed it
  password_hash     TEXT NOT NULL,              -- scrypt, made by the frontend server; the agent stores it sealed and can never read it
  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'suspect', 'blocked')),  -- suspect: plays, left off the leaderboard; blocked: cannot play
  bot_score         INTEGER NOT NULL DEFAULT 0, -- 0-100, the agent's running estimate that this is not a person
  bot_reason        TEXT,                       -- what that estimate is based on
  signup_ip         TEXT,                       -- given to the agent sealed, stored with its placeholder
  signup_user_agent TEXT,
  signup_client     TEXT,                       -- request.client at registration
  created_at        TEXT NOT NULL,
  score             INTEGER NOT NULL DEFAULT 0, -- correct answers (db_increment)
  answered          INTEGER NOT NULL DEFAULT 0, -- questions answered (db_increment)
  last_answer_at    TEXT,
  finished_at       TEXT,                       -- set with the last question
  meta              TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX users_board ON users (status, score DESC, last_answer_at);
CREATE INDEX users_ip ON users (signup_ip, created_at);

-- The packet. Loaded by 002_questions.mjs from site/quiz/questions.json.
CREATE TABLE questions (
  id          INTEGER PRIMARY KEY,              -- 1..N, the order they are asked in
  round       TEXT NOT NULL,
  question    TEXT NOT NULL,
  choices     TEXT NOT NULL,                    -- JSON array of 4 strings
  answer      INTEGER NOT NULL CHECK (answer BETWEEN 0 AND 3),  -- index into choices; never sent before the player answers
  explanation TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT '',
  image       TEXT NOT NULL DEFAULT '',         -- path under site/public
  image_w     INTEGER,
  image_h     INTEGER
);

-- One row per player per question, written once by the agent.
CREATE TABLE answers (
  id          TEXT PRIMARY KEY,                 -- '<user id>:<question id>'
  user_id     TEXT NOT NULL,
  question_id INTEGER NOT NULL,
  choice      INTEGER NOT NULL CHECK (choice BETWEEN 0 AND 3),
  correct     INTEGER NOT NULL CHECK (correct IN (0, 1)),
  answered_at TEXT NOT NULL,
  ip          TEXT,                             -- given to the agent sealed
  client      TEXT
);
CREATE INDEX answers_user ON answers (user_id, question_id);
