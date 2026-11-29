// Loads the question packet (site/quiz/questions.json, made by scripts/import-packet.py).
import { readFileSync } from "node:fs";

export default function up(db, { log }) {
  const list = JSON.parse(readFileSync(new URL("../quiz/questions.json", import.meta.url), "utf8"));
  const ins = db.prepare(
    "INSERT INTO questions (id, round, question, choices, answer, explanation, source, image, image_w, image_h) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const q of list) {
    if (!Array.isArray(q.choices) || q.choices.length !== 4 || !(q.answer >= 0 && q.answer <= 3)) throw new Error(`question ${q.n}: needs 4 choices and an answer 0-3`);
    ins.run(q.n, q.round, q.question, JSON.stringify(q.choices), q.answer, q.explanation ?? "", q.source ?? "", q.image ?? "", q.image_size?.[0] ?? null, q.image_size?.[1] ?? null);
  }
  log.info("quiz.questions_loaded", { questions: list.length });
}
