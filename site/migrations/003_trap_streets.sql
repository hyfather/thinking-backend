-- "Too Online" quiz, schema v3: trap streets (src/traps.ts, site/APP.md "Copying").
--
-- What a copier was shown for an answer instead of the truth: JSON {"answer": <index>,
-- "explanation": "..."}, written by the agent on a question the platform picked for a trap
-- street, and only there (the platform refuses it anywhere else). NULL for every honest answer.
-- A hidden column (site/app.json): no agent can read it back, so none can tell anyone which
-- answers were made up. The frontend server (site/bff.js) shows it again, in a review and when a
-- question is answered twice, so the copier's copy stays consistent with itself.
ALTER TABLE answers ADD COLUMN trap TEXT;
