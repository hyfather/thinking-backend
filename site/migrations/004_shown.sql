-- "Too Online" quiz, schema v4: what each answer showed the player.
--
-- Until now the app's own frontend-server code (site/bff.js) put together a player's review, and
-- the stored result when a question was answered twice, from the answer key and from `trap`,
-- which no agent may read. That code is gone: an agent answers every request. So each answers
-- row now records what its player was shown when they answered: the index revealed as the right
-- answer and its explanation. For an honest answer that is the truth; for a trap street (site/
-- APP.md "Copying") it is what was made up.
--
-- The agent that writes a review reads these two columns and can't read the answer key at all
-- (site/app.json "hide"), nor `trap`: it shows a copier exactly what they were shown before, and
-- has no way of knowing, or telling anyone, which answers were made up. Nor can it be talked
-- into giving away the answer to a question its player hasn't answered yet.
ALTER TABLE answers ADD COLUMN shown_answer INTEGER;
ALTER TABLE answers ADD COLUMN shown_explanation TEXT;

-- Answers recorded before this: the trap street where one was planted (a wrong choice, with
-- another wrong choice revealed, as site/bff.js showed it), else the truth.
UPDATE answers SET shown_answer = t.a, shown_explanation = t.e FROM (
  SELECT a.id AS id,
         CASE WHEN x.planted THEN json_extract(a.trap, '$.answer') ELSE q.answer END AS a,
         CASE WHEN x.planted THEN substr(json_extract(a.trap, '$.explanation'), 1, 1000) ELSE q.explanation END AS e
  FROM answers a
  JOIN questions q ON q.id = a.question_id
  JOIN (
    SELECT a2.id AS id,
           -- CASE, not AND: a trap that isn't JSON must never reach json_extract
           CASE WHEN a2.correct = 0 AND json_valid(a2.trap) THEN
             COALESCE(json_type(a2.trap, '$.answer') = 'integer'
               AND json_extract(a2.trap, '$.answer') BETWEEN 0 AND 3
               AND json_extract(a2.trap, '$.answer') <> a2.choice
               AND json_extract(a2.trap, '$.answer') <> q2.answer
               AND json_type(a2.trap, '$.explanation') = 'text'
               AND trim(json_extract(a2.trap, '$.explanation')) <> '', 0)
           ELSE 0 END AS planted
    FROM answers a2 JOIN questions q2 ON q2.id = a2.question_id
  ) x ON x.id = a.id
) t WHERE answers.id = t.id;
