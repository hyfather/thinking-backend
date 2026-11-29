#!/usr/bin/env python3
"""Turn the trivia packet PDF into site/quiz/questions.json and site/public/quiz/qNN.jpg.

    python3 -I scripts/import-packet.py <packet.pdf> <work dir> <site dir>

Needs poppler-utils (pdftotext, pdfimages). The PDF is read as data only. Each question
page has one headliner image, the question and four options; the answer key follows
question 56. pdftotext puts the fi/fl/ff ligatures on lines of their own, so they are
stitched back in; every stitched word is printed for a person to check.
"""
import json, re, subprocess, sys
from pathlib import Path

pdf, work, site = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
work.mkdir(parents=True, exist_ok=True)
raw = subprocess.run(["pdftotext", "-raw", str(pdf), "-"], check=True, capture_output=True, text=True).stdout

LIG = {"fi", "fl", "ff", "ffi", "ffl"}
lines, stitched = [], []
src = raw.split("\n")
i = 0
while i < len(src):
    s = src[i]
    if s.strip() in LIG and lines and i + 1 < len(src):
        prev, nxt = lines.pop(), src[i + 1]
        # A ligature that starts a word follows a complete word: keep the space then.
        starts_word = prev.endswith((" ", ",", ";", ":", "(", "—")) or bool(re.search(r"\b(a|an|the|of|to|in|on|and|or|for|individual|public|few|see|two|new|first|his|her|its|their|with|by|as|at|from|that|this|was|is|are|were|be|been|not|no)$", prev.rstrip(), re.I))
        joined = prev.rstrip() + (" " if starts_word else "") + s.strip() + nxt.lstrip()
        stitched.append(joined)
        lines.append(joined)
        i += 2
        continue
    lines.append(s)
    i += 1
text = "\n".join(lines)
# Whether a stitched ligature starts a word can't be told from the text alone; these
# are the ones the rule above gets wrong in this packet (checked against the pages).
for wrong, right in {
    "In finity": "Infinity",
    "Company'sfiling": "Company's filing",
    "bigfirms": "big firms",
    "producefluent": "produce fluent",
    "saidfirst-round": "said first-round",
}.items():
    text = text.replace(wrong, right)

body, key = text.split("\nAnswer key\n", 1)
key, credit_text = key.split("\nImage credits\n", 1)

# Image credits: one entry per question (kind, author, licence, source), kept as the
# packet prints them. Several pictures are CC BY / BY-SA, which require this attribution.
credits, cur = [], None
for line in credit_text.split("\n"):
    line = line.strip()
    if not line or line in ("A T T R I B U T I O N S", "Image credits · continued", "Q KIND AUTHOR LICENSE SOURCE"):
        continue
    m = re.match(r"Q(\d\d) (.*)", line)
    if m:
        cur = {"n": int(m.group(1)), "text": m.group(2)}
        credits.append(cur)
    elif cur:
        cur["text"] += " " + line

questions = {}
for m in re.finditer(r"Q (\d\d) / (\d\d)\n(.*?)\nA[\n ](.*?)\nB[\n ](.*?)\nC[\n ](.*?)\nD[\n ](.*?)\nTOO ONLINE", body, re.S):
    n = int(m.group(1))
    clean = lambda s: re.sub(r"\s+", " ", s).strip()
    questions[n] = {"n": n, "question": clean(m.group(3)), "choices": [clean(m.group(k)) for k in (4, 5, 6, 7)]}

key = re.sub(r"\n(A N S W E R S|Answer key · continued)(?=\n)", "", "\n" + key)
for m in re.finditer(r"\nQ (\d\d) · ([^\n]+)\n([ABCD])\. ([^\n]+)\n(.*?)\nSource: (.*?)(?=\nQ \d\d · |\Z)", key, re.S):
    n = int(m.group(1))
    q = questions[n]
    q["round"] = m.group(2).strip().title().replace("Ai ", "AI ")
    q["answer"] = "ABCD".index(m.group(3))
    q["answer_text"] = m.group(4).strip()
    q["explanation"] = re.sub(r"\s+", " ", m.group(5)).strip()
    q["source"] = re.sub(r"\s+", "", m.group(6))

# One image per question page; question N is on the page whose text has "Q NN / 56".
pages = subprocess.run(["pdftotext", "-raw", str(pdf), "-"], check=True, capture_output=True, text=True).stdout.split("\f")
page_of = {}
for p, t in enumerate(pages, 1):
    m = re.search(r"Q (\d\d) / \d\d", t)
    if m and "Answer key" not in t:
        page_of[int(m.group(1))] = p
listing = subprocess.run(["pdfimages", "-list", str(pdf)], check=True, capture_output=True, text=True).stdout.split("\n")[2:]
per_page = {}
for row in listing:
    f = row.split()
    if len(f) > 3:
        per_page.setdefault(int(f[0]), []).append((int(f[3]), int(f[4])))
out_img = site / "public" / "quiz"
out_img.mkdir(parents=True, exist_ok=True)
problems = []
for n, q in sorted(questions.items()):
    p = page_of.get(n)
    if not p or len(per_page.get(p, [])) != 1:
        problems.append(f"Q{n}: expected one image on page {p}, found {per_page.get(p)}")
        continue
    stem = work / f"p{p:03d}"
    subprocess.run(["pdfimages", "-j", "-f", str(p), "-l", str(p), str(pdf), str(stem)], check=True)
    got = sorted(work.glob(f"p{p:03d}-*.jpg"))
    if len(got) != 1:
        problems.append(f"Q{n}: page {p} image is not a JPEG")
        continue
    (out_img / f"q{n:02d}.jpg").write_bytes(got[0].read_bytes())
    q["image"] = f"/quiz/q{n:02d}.jpg"
    q["image_size"] = list(per_page[p][0])

for n, q in sorted(questions.items()):
    for f in ("round", "answer", "explanation", "image"):
        if f not in q:
            problems.append(f"Q{n}: no {f}")
    if q.get("answer") is not None and q["choices"][q["answer"]] != q.get("answer_text"):
        problems.append(f"Q{n}: key says {q.get('answer_text')!r} but option {'ABCD'[q['answer']]} is {q['choices'][q['answer']]!r}")

(site / "quiz").mkdir(parents=True, exist_ok=True)
(site / "quiz" / "questions.json").write_text(json.dumps([questions[n] for n in sorted(questions)], indent=1, ensure_ascii=False) + "\n")
(site / "public" / "quiz" / "credits.json").write_text(json.dumps(credits, indent=1, ensure_ascii=False) + "\n")
print(f"{len(credits)} image credits")
print(f"{len(questions)} questions, {sum('image' in q for q in questions.values())} images")
print("rounds:", {r: sum(q.get('round') == r for q in questions.values()) for r in dict.fromkeys(q.get('round') for q in questions.values())})
print("answers:", {l: sum(q.get('answer') == i for q in questions.values()) for i, l in enumerate('ABCD')})
print("stitched ligatures (check each):")
for s in stitched:
    print("  ", s[:150])
print("problems:", problems or "none")
