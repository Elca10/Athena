// Live mode's questions (SPEC.md section 5: "Athena generates custom
// questions ... in real time in a Claude Code session"). One `claude -p`
// turn per question, same one-shot shape as topicExtraction.js — not a
// persistent interactive CLI session: each question (and each grading
// turn) is its own one-shot call, replaying whatever the session record
// has stored so far as context, so the server — not a long-lived child
// process — owns conversation state. This keeps every model call
// scriptable and testable in isolation, the same reasoning that shaped
// topicExtraction.js's turn.
//
// This module also grades a Live answer once the user submits one
// (`submitLiveAnswer`, below): SPEC.md section 5's "Grading without a
// model call" describes Ready mode's near-zero-model-usage path (a
// pre-built bank rubric the user self-grades against) — Live mode has no
// bank and no rubric, so there's nothing to self-grade against. Grading a
// Live answer is itself one more real-time model turn, the same "costs
// more model time by design" tradeoff that's already true of Live mode's
// question generation (section 5: Live "uses more model time; the user
// chooses it when they want that"). The model is asked to pick the FSRS
// rating directly (again/hard/good/easy) rather than a finer-grained
// key-points breakdown, since there's no rubric structure to hang that on
// here — Ready mode's bank-backed self-grading is where that finer
// breakdown belongs.
//
// Scope of this module: walking a Live session through its `topicIds` one
// at a time — each question generated from a topic's name/notes alone (no
// file reads — grounding a question in the user's own uploaded material is
// the question-bank generation path, Ready mode's job, not yet built) —
// plus grading the user's answer to each one. A session's `history`
// (sessions.js) is the record of which topics have already been asked;
// once every `topicIds` entry has a matching history entry, the session is
// naturally finished and this module ends it rather than generating
// another question. Security posture mirrors topicExtraction.js: a hard
// `--disallowedTools` deny list rather than a prompt-level request, even
// though neither turn ever needed file access in the first place.

import { runCommand, claudeFailure, backgroundTurnArgs, LIVE_MODEL } from "./processUtil.js";
import { getSession, setCurrentQuestion, recordAnswer, promptReflection, listSessions } from "./sessions.js";
import { getSubject } from "./subjects.js";
import { getTopicById, recordTopicReview } from "./topics.js";
import { RATINGS, targetDifficultyForCard } from "./scheduler.js";
import { listPreferences } from "./preferences.js";
import { formatPreferencesBlock } from "./preferencesPrompt.js";
import { getPersonaBlock } from "./persona/persona.js";
import { trimToSentences } from "./textLimits.js";
import { justReachedMastered } from "./subjectSummary.js";

/** This turn needs no tools at all — it answers from the topic name/notes
 * given in the prompt, so every tool is denied rather than just the
 * obviously dangerous ones. */
const DENIED_TOOLS = ["Read", "Write", "Edit", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "mcp__*"];

/** SPEC.md section 5's question-type list, minus the two (multiple choice,
 * cloze) that need auto-gradable structured answer data this module
 * doesn't ask the model for — those belong to question-bank generation,
 * which stores a real rubric/answer key alongside them. A Live first
 * question is always one of the free-form types, self-graded by the user
 * (section 5: "the user answers first, then sees the model answer"). */
export const QUESTION_TYPES = ["free_recall", "explain_why", "apply", "compare_contrast", "short_answer", "worked_problem"];

export const DIFFICULTIES = ["intro", "medium", "hard"];

const MAX_PROMPT_CHARS = 2000;
const MAX_REPLY_CHARS = 400_000;
const MAX_ANSWER_CHARS = 4000;
// Issue #19: the prompt asks for at most three short sentences; this only
// catches a reply that ignores it.
const MAX_FEEDBACK_CHARS = 600;

// A single short model reply — generous relative to topicExtraction's
// 180s (which also reads files), stingy enough a hung CLI doesn't block a
// session's "Active" card forever.
const TURN_TIMEOUT_MS = 60_000;

const TAGGED_FENCE_RE = /```json\s+athena-live-question\s*\n([\s\S]*?)```/g;
const TAGGED_FEEDBACK_FENCE_RE = /```json\s+athena-live-feedback\s*\n([\s\S]*?)```/g;
const PLAIN_FENCE_RE = /```(?:json)?\s*\n([\s\S]*?)```/g;

/**
 * Picks the next topic a session should ask about: the first entry in
 * `topicIds` with no matching `history` entry yet, preserving
 * `sessionBuilder.js`'s interleaving order. A topic listed twice is asked
 * about twice (`repeatTopicsToSize`). Returns `null` once every entry has
 * been asked — the caller's signal to end the session rather than generate
 * another question. Pure, exported for its own test.
 */
export function pickNextTopicId(topicIds, history) {
  const asked = new Map();
  for (const { topicId } of history ?? []) asked.set(topicId, (asked.get(topicId) ?? 0) + 1);
  for (const id of topicIds) {
    const left = asked.get(id) ?? 0;
    if (!left) return id;
    asked.set(id, left - 1);
  }
  return null;
}

/**
 * The distinct question types a topic has most recently been asked, most-
 * recent first — SPEC.md section 3's Variation row: "Live mode doesn't
 * track which question types a topic has already been asked". Rather than
 * adding a new per-topic field (and a migration for every topic that
 * predates it), this scans the type each history entry already carries —
 * every answered question, Live or Ready, stores its own `type` on the
 * entry `recordAnswer` appends (liveSession's below, and readySession.js's
 * auto-graded/self-graded paths both do too) — the same "query the existing
 * attempt data" approach `sessionStats.js` already uses for streak/accuracy/
 * calibration. readySession.js imports this (mirroring how it already
 * imports `pickNextTopicId` from here) so both modes read "recently asked"
 * the same way. An entry with no `type` (shouldn't happen, but a defensive
 * guard costs nothing) is just skipped rather than counted as a type of its
 * own — old attempts without one still work, nothing to migrate. Pure over
 * an already-fetched sessions list, so it needs no store seam to test.
 * `limit` caps how many distinct recent types count as "recently used"
 * (default 2 — enough to rotate away from a repeat without starving a topic
 * whose bank or model only reliably produces two or three types).
 */
export function recentlyAskedTypes(sessions, topicId, { limit = 2 } = {}) {
  const entries = (sessions ?? [])
    .flatMap((s) => s.history ?? [])
    .filter((entry) => entry.topicId === topicId && typeof entry.type === "string" && entry.answeredAt)
    .sort((a, b) => Date.parse(b.answeredAt) - Date.parse(a.answeredAt));
  const types = [];
  for (const entry of entries) {
    if (!types.includes(entry.type)) types.push(entry.type);
    if (types.length >= limit) break;
  }
  return types;
}

/**
 * The prompt for one question. Pure, exported for its own test.
 * `isNewTopic` drives section 6's Generation principle: a topic the user
 * has never reviewed gets an attempt-first framing ("what do you think
 * X is / how would you approach it") rather than assuming prior
 * explanation; a topic that's been reviewed before can ask a harder,
 * more specific angle (recall, apply, compare). `avoidTypes` (from
 * `recentlyAskedTypes`, above) and `targetDifficulty` (from
 * `scheduler.js`'s `targetDifficultyForCard`) are each one short, token-cheap
 * steering line — never a second model call, never a hard constraint the
 * model must satisfy, since a bank-free Live turn has nothing to fall back
 * on if the steer can't be honored (unlike Ready mode's `pickBankQuestion`,
 * which can actually filter candidates).
 *
 * `examPrep` (the session's focus is "exam", issue #18): the user says they
 * already know the material, so a never-reviewed topic gets a recall
 * framing instead of the attempt-first one.
 */
export function buildFirstQuestionPrompt({ subjectNames, topic, isNewTopic, preferences, avoidTypes = [], targetDifficulty, examPrep = false }) {
  const subjectLine = subjectNames.length ? subjectNames.join(", ") : "an unspecified subject";
  const notesLine = topic.notes ? `\nNotes on what this topic covers: ${topic.notes}` : "";
  const framingLine = examPrep && isNewTopic
    ? `The user has already learned this material and is revising for an exam, though they haven't been quizzed on this topic here yet. Don't treat it as new or ask what they think it might mean: ask a question that tests recall or application at the level an exam would.`
    : isNewTopic
    ? `The user has never been reviewed on this topic before. Per this app's "generation" study principle, do NOT explain it first — ask a question that invites an attempt or a prediction before any explanation (e.g. "what do you think X means", "how would you approach Y"), pitched at someone encountering it for the first time.`
    : `The user has reviewed this topic before. Ask a question that genuinely tests recall or application, not just recognition — vary the angle from a plain definition.`;
  const varietyLine = avoidTypes.length
    ? `\nFor variation across reviews, prefer a type other than: ${avoidTypes.join(", ")}.`
    : "";
  const difficultyLine = targetDifficulty
    ? `\nAim for a ${targetDifficulty} difficulty question, per this topic's current mastery level.`
    : "";

  return `This is a one-shot background task, not a conversation. Don't ask questions back; just produce the one study question below and reply once.

${getPersonaBlock()}

Subject: ${subjectLine}
Topic to ask about: "${topic.name}"${notesLine}

${framingLine}

Keep the question itself to one or two sentences. It must be answerable from memory with no tools, in a few sentences — not multiple choice, not fill-in-the-blank. Pick whichever of these types fits best: ${QUESTION_TYPES.join(", ")}. Pick a difficulty of intro, medium, or hard.${varietyLine}${difficultyLine}

Finish your reply with exactly one fenced block in this exact form, and nothing after it:

\`\`\`json athena-live-question
{
  "prompt": "<the question text shown to the user>",
  "type": "<one of: ${QUESTION_TYPES.join(", ")}>",
  "difficulty": "<intro|medium|hard>"
}
\`\`\`${formatPreferencesBlock(preferences)}`;
}

/**
 * Extracts the question from a turn's raw reply text. Never throws — the
 * reply is untrusted input, same posture as topicExtraction.js's
 * `parseExtractionReply`.
 *
 * Preference order, most-specific first: the LAST correctly-tagged fence,
 * then the last plain fence, then the bare reply text — last rather than
 * first so a reply that restates the format before filling it in isn't
 * parsed from its own example.
 */
export function parseFirstQuestionReply(resultText) {
  const full = typeof resultText === "string" ? resultText : "";
  if (!full.trim()) return { ok: false, reason: "the reply was empty" };
  const text = full.length > MAX_REPLY_CHARS ? full.slice(-MAX_REPLY_CHARS) : full;

  const tagged = [...text.matchAll(TAGGED_FENCE_RE)].map((m) => m[1]).reverse();
  const plain = [...text.matchAll(PLAIN_FENCE_RE)].map((m) => m[1]).reverse();

  let data = null;
  for (const candidate of [...tagged, ...plain, text]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && typeof parsed.prompt === "string") {
        data = parsed;
        break;
      }
    } catch {
      // Not this candidate — keep looking.
    }
  }
  if (!data) return { ok: false, reason: "no readable question in the reply" };

  const prompt = data.prompt.trim();
  if (!prompt) return { ok: false, reason: "the reply's question prompt was blank" };
  if (!QUESTION_TYPES.includes(data.type)) {
    return { ok: false, reason: `the reply's question type was not one of ${QUESTION_TYPES.join(", ")}: ${JSON.stringify(data.type)}` };
  }

  return {
    ok: true,
    question: {
      prompt: prompt.slice(0, MAX_PROMPT_CHARS),
      type: data.type,
      // Difficulty is advisory metadata, not core content — default
      // rather than reject the whole question over it.
      difficulty: DIFFICULTIES.includes(data.difficulty) ? data.difficulty : "medium",
    },
  };
}

/**
 * Test seam for the model call — same convention as topicExtraction.js's
 * `runExtractionTurn`: `env` defaults to the full inherited environment
 * (so a real call finds the real `claude` on PATH) but is overridable to
 * a scratch PATH, so this module's own test never finds the real CLI.
 */
export async function runFirstQuestionTurn(prompt, { env } = {}) {
  const result = await runCommand("claude", ["-p", ...backgroundTurnArgs([], { model: LIVE_MODEL }), "--disallowedTools", ...DENIED_TOOLS], {
    timeoutMs: TURN_TIMEOUT_MS,
    env,
    input: prompt,
  });
  if (result.code !== 0) {
    throw claudeFailure(result);
  }
  return result.stdout;
}

/**
 * Generates a Live session's next question and stores it, moving the
 * session to "waiting" (SPEC.md section 4) — the first call for a fresh
 * session and every subsequent call after an answer's been recorded both
 * go through here, `pickNextTopicId` deciding which topic (if any) is
 * next. Once every `topicIds` entry already has a `history` entry, there
 * is nothing left to ask: rather than erroring, the session moves to
 * "waiting" for its end-of-session reflection (SPEC.md section 6;
 * `sessions.js`'s `promptReflection` — a Live session doesn't complete
 * outright just because it's worked through its topics, the same way a
 * Ready session isn't expected to need an explicit end for running out of
 * due topics either; `reflection.js` is what actually finalizes it) and
 * returned as `{ok: true, done: true, awaitingReflection: true, session}`.
 * Validation errors
 * (bad session id, wrong mode, a question already generated, no topics at
 * all) throw — these are caller mistakes, not a recoverable model-call
 * outcome. A model-call failure or an unparseable reply is NOT thrown:
 * it's returned as `{ok: false, reason}` and the session is left
 * untouched (still "active", no question) so a retry can be attempted
 * later without the session having silently moved on — same reasoning as
 * `scanSubjectForTopics` leaving a failed batch's files unprocessed.
 */
export async function generateNextLiveQuestion(appDataDir, sessionId, { runTurn = runFirstQuestionTurn } = {}) {
  const session = await getSession(appDataDir, sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  if (session.mode !== "live") throw new Error(`generateNextLiveQuestion only applies to live-mode sessions: ${sessionId}`);
  // Already up (say, the user left while it was loading and came back):
  // hand it over. An error here left the session with no way on (issue #26).
  if (session.currentQuestion) return { ok: true, session };
  if (!session.topicIds.length) throw new Error(`Session has no topics to ask about: ${sessionId}`);
  // Ended early (or finished) and waiting on its reflection: never start a
  // new model turn for it.
  if (session.reflectionPending) return { ok: true, done: true, awaitingReflection: true, session };

  const topicId = pickNextTopicId(session.topicIds, session.history);
  if (topicId === null) {
    const waiting = await promptReflection(appDataDir, sessionId);
    return { ok: true, done: true, awaitingReflection: true, session: waiting };
  }
  const topic = await getTopicById(appDataDir, topicId);
  if (!topic) throw new Error(`Topic not found: ${topicId}`);

  const subjectNames = [];
  for (const subjectId of session.subjectIds) {
    const subject = await getSubject(appDataDir, subjectId);
    if (subject) subjectNames.push(subject.name);
  }

  const isNewTopic = (topic.fsrs?.reps ?? 0) === 0;
  const preferences = await listPreferences(appDataDir);
  const sessions = await listSessions(appDataDir, { includeArchived: true });
  const avoidTypes = recentlyAskedTypes(sessions, topic.id);
  const examPrep = session.focus === "exam";
  const targetDifficulty = targetDifficultyForCard(topic.fsrs, { examPrep });
  const prompt = buildFirstQuestionPrompt({ subjectNames, topic, isNewTopic, preferences, avoidTypes, targetDifficulty, examPrep });

  let replyText;
  try {
    replyText = await runTurn(prompt);
  } catch (err) {
    return { ok: false, reason: String(err.message ?? err).slice(0, 300) };
  }

  const parsed = parseFirstQuestionReply(replyText);
  if (!parsed.ok) return parsed;

  const question = {
    topicId: topic.id,
    subjectId: topic.subjectId,
    ...parsed.question,
    askedAt: new Date().toISOString(),
  };
  const updated = await setCurrentQuestion(appDataDir, sessionId, question);
  return { ok: true, session: updated };
}

/**
 * The prompt for grading one Live answer. Pure, exported for its own
 * test. Asks the model to pick an FSRS rating directly (see the module
 * comment above for why) rather than a finer key-points breakdown.
 *
 * `confidence` (1-5, captured by `submitLiveAnswer` before grading — see
 * that function's own comment) is passed through so the model can make
 * the persona's confidence-vs-correctness callout when the two clearly
 * mismatch; the grading/feedback tone itself comes entirely from the
 * persona block below, not from wording duplicated here.
 */
export function buildGradingPrompt({ subjectNames, topic, question, answerText, confidence, preferences, reference }) {
  const subjectLine = subjectNames.length ? subjectNames.join(", ") : "an unspecified subject";
  const notesLine = topic.notes ? `\nNotes on what this topic covers: ${topic.notes}` : "";
  const referenceBlock = formatReferenceBlock(reference);
  const confidenceLine = Number.isInteger(confidence)
    ? `\n\nThe user's own stated confidence in this answer (1 = guessing, 5 = certain), given right after answering and before seeing any feedback: ${confidence}. Apply the voice above's confidence-vs-correctness guidance using this number and how correct the answer actually is.`
    : "";

  return `This is a one-shot background task, not a conversation. Don't ask questions back; just grade the answer below and reply once.

${getPersonaBlock()}

Subject: ${subjectLine}
Topic: "${topic.name}"${notesLine}

Question asked (${question.type}, ${question.difficulty}): "${question.prompt}"

${referenceBlock}The user's answer: "${answerText}"${confidenceLine}

Grade this answer: say exactly what's right, wrong, or missing, per the voice above, and keep it short (see Length above). Then pick exactly one rating for how this should affect spaced-repetition scheduling:
- "again": the answer was wrong, or shows the user doesn't actually know this yet.
- "hard": basically correct, but incomplete, hesitant, or clearly took real effort.
- "good": a solid, correct answer.
- "easy": correct, confident, and complete, with no real struggle.

Finish your reply with exactly one fenced block in this exact form, and nothing after it:

\`\`\`json athena-live-feedback
{
  "feedback": "<at most three short sentences: the verdict, then only what's wrong or missing>",
  "rating": "<one of: again, hard, good, easy>"
}
\`\`\`${formatPreferencesBlock(preferences)}`;
}

/**
 * Hybrid mode (issue #16) grades a pre-generated bank question, which
 * comes with the answer and rubric written alongside it. Handing those to
 * the grader keeps its judgment consistent with what the bank says is
 * right. Empty for a Live question, which has none. Pure.
 */
function formatReferenceBlock(reference) {
  if (!reference?.modelAnswer) return "";
  const rubric = reference.rubric?.length ? `\nKey points a full answer covers:\n${reference.rubric.map((p) => `- ${p}`).join("\n")}` : "";
  const misconceptions = reference.misconceptions?.length
    ? `\nCommon misconceptions to watch for:\n${reference.misconceptions.map((m) => `- ${m}`).join("\n")}`
    : "";
  return `Reference answer, written with the question (judge against it, but credit a correct answer that's phrased differently): "${reference.modelAnswer}"${rubric}${misconceptions}\n\n`;
}

/**
 * Extracts the grading result from a turn's raw reply text. Same
 * never-throws, last-fence-wins posture as `parseFirstQuestionReply`. The
 * rating is rejected outright (not defaulted) when invalid — unlike
 * difficulty on a question, it directly drives FSRS scheduling, so a
 * wrong guess here is worse than failing loudly and leaving the session
 * untouched for a retry.
 */
export function parseGradingReply(resultText) {
  const full = typeof resultText === "string" ? resultText : "";
  if (!full.trim()) return { ok: false, reason: "the reply was empty" };
  const text = full.length > MAX_REPLY_CHARS ? full.slice(-MAX_REPLY_CHARS) : full;

  const tagged = [...text.matchAll(TAGGED_FEEDBACK_FENCE_RE)].map((m) => m[1]).reverse();
  const plain = [...text.matchAll(PLAIN_FENCE_RE)].map((m) => m[1]).reverse();

  let data = null;
  for (const candidate of [...tagged, ...plain, text]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && typeof parsed.feedback === "string") {
        data = parsed;
        break;
      }
    } catch {
      // Not this candidate — keep looking.
    }
  }
  if (!data) return { ok: false, reason: "no readable grading result in the reply" };

  const feedback = data.feedback.trim();
  if (!feedback) return { ok: false, reason: "the reply's feedback was blank" };
  if (!RATINGS.includes(data.rating)) {
    return { ok: false, reason: `the reply's rating was not one of ${RATINGS.join(", ")}: ${JSON.stringify(data.rating)}` };
  }

  return { ok: true, feedback: trimToSentences(feedback, MAX_FEEDBACK_CHARS), rating: data.rating };
}

/** Test seam for the grading model call — same convention as
 * `runFirstQuestionTurn`. */
export async function runGradingTurn(prompt, { env } = {}) {
  const result = await runCommand("claude", ["-p", ...backgroundTurnArgs([], { model: LIVE_MODEL }), "--disallowedTools", ...DENIED_TOOLS], {
    timeoutMs: TURN_TIMEOUT_MS,
    env,
    input: prompt,
  });
  if (result.code !== 0) {
    throw claudeFailure(result);
  }
  return result.stdout;
}

/**
 * Grades the user's answer to a Live session's current question, applies
 * the resulting FSRS rating to the topic, and records the answer in the
 * session's history (SPEC.md section 6's Calibration principle: a
 * confidence rating captured here, before grading, is the "predicted"
 * half a later dashboard will compare against actual outcomes). Validation
 * errors (bad session id, wrong mode, no current question, a malformed
 * answer/confidence) throw — caller mistakes, not a recoverable model-call
 * outcome. A model-call failure or unparseable/invalid-rating reply comes
 * back as `{ok: false, reason}` with the session and topic left untouched,
 * same posture as `generateNextLiveQuestion`.
 */
export async function submitLiveAnswer(appDataDir, sessionId, { answerText, confidence }, { runTurn = runGradingTurn } = {}) {
  const session = await getSession(appDataDir, sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  if (session.mode !== "live") throw new Error(`submitLiveAnswer only applies to live-mode sessions: ${sessionId}`);
  if (!session.currentQuestion) throw new Error(`Session has no current question to answer: ${sessionId}`);

  const trimmedAnswer = typeof answerText === "string" ? answerText.trim() : "";
  if (!trimmedAnswer) throw new Error("answerText must be a non-empty string");
  if (!Number.isInteger(confidence) || confidence < 1 || confidence > 5) {
    throw new Error("confidence must be an integer from 1 to 5");
  }

  const question = session.currentQuestion;
  const topic = await getTopicById(appDataDir, question.topicId);
  if (!topic) throw new Error(`Topic not found: ${question.topicId}`);

  const subjectNames = [];
  for (const subjectId of session.subjectIds) {
    const subject = await getSubject(appDataDir, subjectId);
    if (subject) subjectNames.push(subject.name);
  }

  const preferences = await listPreferences(appDataDir);
  const prompt = buildGradingPrompt({
    subjectNames,
    topic,
    question,
    answerText: trimmedAnswer.slice(0, MAX_ANSWER_CHARS),
    confidence,
    preferences,
  });

  let replyText;
  try {
    replyText = await runTurn(prompt);
  } catch (err) {
    return { ok: false, reason: String(err.message ?? err).slice(0, 300) };
  }

  const parsed = parseGradingReply(replyText);
  if (!parsed.ok) return parsed;

  const reviewedTopic = await recordTopicReview(appDataDir, topic.id, parsed.rating);
  // Milestone applause (SPEC-v2.md section 5): detected deterministically
  // from the FSRS state change, never asked of the model — "topic.name"
  // reaching mastered as a direct result of this answer is the one clean,
  // non-noisy hook this app has for a real earned milestone.
  const milestone = justReachedMastered(topic, reviewedTopic) ? `"${topic.name}" just reached mastered.` : null;

  const entry = {
    ...question,
    answerText: trimmedAnswer,
    confidence,
    rating: parsed.rating,
    feedback: parsed.feedback,
    answeredAt: new Date().toISOString(),
  };
  const updated = await recordAnswer(appDataDir, sessionId, entry);
  return { ok: true, session: updated, milestone };
}
