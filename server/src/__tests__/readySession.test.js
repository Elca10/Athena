import { test } from "node:test";
import assert from "node:assert/strict";
import { createSubject } from "../subjects.js";
import { addPlannedTopics, listTopics, getTopicById, markBankGenerated, recordTopicReview } from "../topics.js";
import { addBankQuestions, listBankQuestions, markQuestionShown } from "../questionBank.js";
import { createSession, getSession } from "../sessions.js";
import {
  pickBankQuestion,
  publicQuestionView,
  gradeAutoGradedAnswer,
  mapAutoGradeToRating,
  mapSelfGradeToRating,
  confidenceMismatchNote,
  generateNextReadyQuestion,
  submitReadyAnswer,
  submitReadySelfGrade,
  topUpDrainedTopics,
  prepareSessionBanks,
  sameClozeAnswer,
} from "../readySession.js";
import { makeTempDir } from "../testHelpers/tempDir.js";

async function scratchDir() {
  return makeTempDir("athena-ready-session-");
}

function shortAnswerQuestion(overrides = {}) {
  return {
    type: "short_answer",
    prompt: "Explain recursion.",
    difficulty: "medium",
    modelAnswer: "A function that calls itself.",
    rubric: ["mentions a base case", "mentions the function calling itself"],
    misconceptions: ["confusing it with iteration"],
    ...overrides,
  };
}

async function seedSubjectWithTopic(dir) {
  const subject = await createSubject(dir, { name: "Algorithms" });
  const [topic] = await addPlannedTopics(dir, subject.id, ["Recursion"]);
  return { subject, topic };
}

// --- pickBankQuestion ---------------------------------------------------

test("pickBankQuestion returns null for an empty bank", () => {
  assert.equal(pickBankQuestion([]), null);
});

test("pickBankQuestion prefers a never-shown question over a shown one", () => {
  const shown = { id: "a", seenCount: 1, lastShownAt: new Date().toISOString() };
  const neverShown = { id: "b", seenCount: 0, lastShownAt: null };
  assert.equal(pickBankQuestion([shown, neverShown]).id, "b");
});

test("pickBankQuestion serves an unseen question before a seen one at the target difficulty (issue #29)", () => {
  const seen = { id: "seen", type: "apply", difficulty: "medium", seenCount: 1, lastShownAt: "2026-12-01T00:00:00.000Z" };
  const unseen = { id: "unseen", type: "apply", difficulty: "hard", seenCount: 0, lastShownAt: null };
  assert.equal(pickBankQuestion([seen, unseen], { targetDifficulty: "medium", recentTypes: ["apply"] }).id, "unseen");
});

test("pickBankQuestion breaks a seenCount tie by the oldest lastShownAt", () => {
  const older = { id: "a", seenCount: 1, lastShownAt: "2026-01-01T00:00:00.000Z" };
  const newer = { id: "b", seenCount: 1, lastShownAt: "2026-06-01T00:00:00.000Z" };
  assert.equal(pickBankQuestion([newer, older]).id, "a");
});

test("pickBankQuestion with preferGeneration serves the unseen generation-flagged question ahead of the normal order", () => {
  const normal = { id: "a", seenCount: 0, lastShownAt: null, isGenerationQuestion: false };
  const generation = { id: "b", seenCount: 0, lastShownAt: null, isGenerationQuestion: true };
  // Without preferGeneration, order is a tie broken arbitrarily by array
  // order (both unseen, no lastShownAt) — "a" would win since it's first.
  assert.equal(pickBankQuestion([normal, generation]).id, "a");
  assert.equal(pickBankQuestion([normal, generation], { preferGeneration: true }).id, "b");
});

test("pickBankQuestion with preferGeneration ignores an already-shown generation-flagged question", () => {
  const generationAlreadyShown = { id: "a", seenCount: 1, lastShownAt: "2026-01-01T00:00:00.000Z", isGenerationQuestion: true };
  const neverShown = { id: "b", seenCount: 0, lastShownAt: null, isGenerationQuestion: false };
  assert.equal(pickBankQuestion([generationAlreadyShown, neverShown], { preferGeneration: true }).id, "b");
});

test("pickBankQuestion with preferGeneration falls through to the normal order when no question is flagged", () => {
  const shown = { id: "a", seenCount: 1, lastShownAt: new Date().toISOString(), isGenerationQuestion: false };
  const neverShown = { id: "b", seenCount: 0, lastShownAt: null, isGenerationQuestion: false };
  assert.equal(pickBankQuestion([shown, neverShown], { preferGeneration: true }).id, "b");
});

// --- pickBankQuestion: targetDifficulty (Desirable difficulty) -----------

test("pickBankQuestion narrows to the target difficulty when a matching question exists", () => {
  const intro = { id: "a", seenCount: 0, lastShownAt: null, difficulty: "intro" };
  const hard = { id: "b", seenCount: 0, lastShownAt: null, difficulty: "hard" };
  assert.equal(pickBankQuestion([intro, hard], { targetDifficulty: "hard" }).id, "b");
});

test("pickBankQuestion falls back to the full bank when no question matches the target difficulty", () => {
  const intro = { id: "a", seenCount: 1, lastShownAt: "2026-01-01T00:00:00.000Z", difficulty: "intro" };
  const medium = { id: "b", seenCount: 0, lastShownAt: null, difficulty: "medium" };
  // Neither is "hard" — never refuse to serve a question just because the
  // ideal difficulty is missing, per SPEC-v2's "fall back gracefully" rule.
  assert.equal(pickBankQuestion([intro, medium], { targetDifficulty: "hard" }).id, "b");
});

test("pickBankQuestion ignores targetDifficulty when none is given", () => {
  const intro = { id: "a", seenCount: 0, lastShownAt: null, difficulty: "intro" };
  const hard = { id: "b", seenCount: 1, lastShownAt: new Date().toISOString(), difficulty: "hard" };
  assert.equal(pickBankQuestion([intro, hard]).id, "a");
});

// --- pickBankQuestion: recentTypes (Variation) ----------------------------

test("pickBankQuestion avoids a recently-asked type when a different-typed question exists", () => {
  const recall = { id: "a", seenCount: 0, lastShownAt: null, type: "free_recall" };
  const apply = { id: "b", seenCount: 0, lastShownAt: null, type: "apply" };
  assert.equal(pickBankQuestion([recall, apply], { recentTypes: ["free_recall"] }).id, "b");
});

test("pickBankQuestion falls back to a recently-asked type when it's the only type available", () => {
  const recallOld = { id: "a", seenCount: 1, lastShownAt: "2026-01-01T00:00:00.000Z", type: "free_recall" };
  const recallNew = { id: "b", seenCount: 0, lastShownAt: null, type: "free_recall" };
  assert.equal(pickBankQuestion([recallOld, recallNew], { recentTypes: ["free_recall"] }).id, "b");
});

test("pickBankQuestion applies targetDifficulty before recentTypes, both as soft, gracefully-relaxed filters", () => {
  const wrongDifficultyNewType = { id: "a", seenCount: 0, lastShownAt: null, difficulty: "intro", type: "apply" };
  const rightDifficultyOldType = { id: "b", seenCount: 0, lastShownAt: null, difficulty: "hard", type: "free_recall" };
  // Only "b" matches the target difficulty, so it wins even though its type
  // was recently asked and "a" would otherwise satisfy the variety filter.
  const picked = pickBankQuestion([wrongDifficultyNewType, rightDifficultyOldType], {
    targetDifficulty: "hard",
    recentTypes: ["free_recall"],
  });
  assert.equal(picked.id, "b");
});

test("pickBankQuestion's targetDifficulty/recentTypes filters never override preferGeneration", () => {
  const generation = { id: "a", seenCount: 0, lastShownAt: null, isGenerationQuestion: true, difficulty: "intro", type: "free_recall" };
  const betterMatch = { id: "b", seenCount: 0, lastShownAt: null, isGenerationQuestion: false, difficulty: "hard", type: "apply" };
  const picked = pickBankQuestion([generation, betterMatch], {
    preferGeneration: true,
    targetDifficulty: "hard",
    recentTypes: ["free_recall"],
  });
  assert.equal(picked.id, "a");
});

// --- publicQuestionView --------------------------------------------------

test("publicQuestionView strips answer-key fields but keeps choices", () => {
  const question = {
    bankQuestionId: "q1",
    type: "multiple_choice",
    prompt: "p",
    choices: ["a", "b"],
    correctIndex: 1,
    modelAnswer: "b",
    rubric: [],
    misconceptions: [],
    clozeAnswer: undefined,
  };
  const view = publicQuestionView(question);
  assert.deepEqual(view, { bankQuestionId: "q1", type: "multiple_choice", prompt: "p", choices: ["a", "b"] });
});

test("publicQuestionView keeps modelAnswer/rubric/misconceptions once pendingAnswer is set", () => {
  const question = {
    bankQuestionId: "q2",
    type: "short_answer",
    prompt: "p",
    modelAnswer: "the answer",
    rubric: ["point one"],
    misconceptions: ["mix-up"],
    pendingAnswer: { answerText: "my answer", confidence: 3, answeredAt: "2026-01-01T00:00:00.000Z" },
  };
  const view = publicQuestionView(question);
  assert.equal(view.modelAnswer, "the answer");
  assert.deepEqual(view.rubric, ["point one"]);
  assert.deepEqual(view.misconceptions, ["mix-up"]);
  assert.deepEqual(view.pendingAnswer, question.pendingAnswer);
});

// --- gradeAutoGradedAnswer / mapAutoGradeToRating ------------------------

test("gradeAutoGradedAnswer grades multiple_choice by index", () => {
  const q = { type: "multiple_choice", correctIndex: 2 };
  assert.equal(gradeAutoGradedAnswer(q, { selectedIndex: 2 }), true);
  assert.equal(gradeAutoGradedAnswer(q, { selectedIndex: 0 }), false);
});

test("gradeAutoGradedAnswer grades cloze case-insensitively and trimmed", () => {
  const q = { type: "cloze", clozeAnswer: "mitochondria" };
  assert.equal(gradeAutoGradedAnswer(q, { answerText: "  Mitochondria  " }), true);
  assert.equal(gradeAutoGradedAnswer(q, { answerText: "nucleus" }), false);
});

test("sameClozeAnswer ignores formatting (issue #30)", () => {
  for (const [given, expected] of [
    ["m-n", "m - n"],
    ["m \u2212 n", "m-n"],
    ["execution (run) time", "execution time"],
    ["execution time", "execution (run) time"],
    ["run time", "run-time"],
    ["Runtime.", "run time"],
    ["max-min", "max - min"],
    ["\u201cstack\u201d", "stack"],
  ]) {
    assert.ok(sameClozeAnswer(given, expected), `${given} should match ${expected}`);
  }
});

test("sameClozeAnswer still tells different answers apart", () => {
  for (const [given, expected] of [
    ["mn", "m-n"],
    ["m+n", "m-n"],
    ["f", "f(n)"],
    ["O(n)", "O(log n)"],
    ["O (n log n)", "O (log n)"],
    ["2a+b", "2 (a+b)"],
    ["time", "execution time"],
    ["", "stack"],
    ["(run)", "stack"],
    ["-", "stack"],
  ]) {
    assert.ok(!sameClozeAnswer(given, expected), `${given} should not match ${expected}`);
  }
});

test("gradeAutoGradedAnswer rejects a non-auto-gradable type", () => {
  assert.throws(() => gradeAutoGradedAnswer({ type: "short_answer" }, {}), /only applies to/);
});

test("mapAutoGradeToRating maps correct to good and incorrect to again", () => {
  assert.equal(mapAutoGradeToRating(true), "good");
  assert.equal(mapAutoGradeToRating(false), "again");
});

// --- mapSelfGradeToRating -------------------------------------------------

test("mapSelfGradeToRating: all got_it maps to good", () => {
  assert.equal(mapSelfGradeToRating([{ status: "got_it" }, { status: "got_it" }]), "good");
});

test("mapSelfGradeToRating: any partly (no missed) maps to hard", () => {
  assert.equal(mapSelfGradeToRating([{ status: "got_it" }, { status: "partly" }]), "hard");
});

test("mapSelfGradeToRating: any missed maps to again, even alongside got_it/partly", () => {
  assert.equal(mapSelfGradeToRating([{ status: "got_it" }, { status: "partly" }, { status: "missed" }]), "again");
});

// --- confidenceMismatchNote ------------------------------------------------

test("confidenceMismatchNote flags confident-and-wrong", () => {
  assert.equal(
    confidenceMismatchNote(5, false),
    "You were sure about this one, and it's wrong — the most useful kind of mistake to look at.",
  );
  assert.equal(confidenceMismatchNote(4, false) !== null, true);
});

test("confidenceMismatchNote flags unsure-and-right", () => {
  assert.equal(confidenceMismatchNote(1, true), "You weren't sure here, and it's right.");
  assert.equal(confidenceMismatchNote(2, true) !== null, true);
});

test("confidenceMismatchNote is null when confidence and correctness agree, or confidence is middling", () => {
  assert.equal(confidenceMismatchNote(5, true), null);
  assert.equal(confidenceMismatchNote(1, false), null);
  assert.equal(confidenceMismatchNote(3, true), null);
  assert.equal(confidenceMismatchNote(3, false), null);
});

test("confidenceMismatchNote is null for an ambiguous (ongoing self-grade) correctness or bad confidence", () => {
  assert.equal(confidenceMismatchNote(5, null), null);
  assert.equal(confidenceMismatchNote(null, false), null);
  assert.equal(confidenceMismatchNote(undefined, true), null);
});

// --- generateNextReadyQuestion --------------------------------------------

test("generateNextReadyQuestion reports an empty bank without mutating the session", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });

  const result = await generateNextReadyQuestion(dir, session.id);
  assert.equal(result.ok, false);
  assert.equal(result.noBank, true);
  assert.equal(result.topicId, topic.id);
  assert.deepEqual(await getSession(dir, session.id), session);
});

test("generateNextReadyQuestion serves a bank question and marks it shown", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  const [bankQuestion] = await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });

  const result = await generateNextReadyQuestion(dir, session.id);
  assert.equal(result.ok, true);
  assert.equal(result.session.status, "waiting");
  assert.equal(result.session.currentQuestion.bankQuestionId, bankQuestion.id);
  assert.equal(result.session.currentQuestion.prompt, "Explain recursion.");

  const [storedQuestion] = await listBankQuestions(dir, topic.id);
  assert.equal(storedQuestion.seenCount, 1);
  assert.equal(typeof storedQuestion.lastShownAt, "string");
});

test("generateNextReadyQuestion serves a never-reviewed topic's generation-flagged question first, even though a plain seenCount/lastShownAt order would pick the other one", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir); // fresh topic: fsrs.reps === 0
  await addBankQuestions(dir, topic.id, subject.id, [
    shortAnswerQuestion({ prompt: "Plain question, added first" }),
    shortAnswerQuestion({ prompt: "Attempt-first generation question", isGenerationQuestion: true }),
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });

  const result = await generateNextReadyQuestion(dir, session.id);
  assert.equal(result.session.currentQuestion.prompt, "Attempt-first generation question");
  assert.equal(result.session.currentQuestion.isGenerationQuestion, true);
});

test("generateNextReadyQuestion does NOT prefer a generation-flagged question for a topic already reviewed via Live", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await recordTopicReview(dir, topic.id, "good"); // fsrs.reps becomes > 0, same as if reviewed via Live first
  await addBankQuestions(dir, topic.id, subject.id, [
    shortAnswerQuestion({ prompt: "Plain question, added first" }),
    shortAnswerQuestion({ prompt: "Attempt-first generation question", isGenerationQuestion: true }),
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });

  const result = await generateNextReadyQuestion(dir, session.id);
  assert.equal(result.session.currentQuestion.prompt, "Plain question, added first");
});

test("generateNextReadyQuestion in an exam-prep session skips a never-reviewed topic's intro and attempt-first questions (issue #18)", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir); // fresh topic: fsrs.reps === 0
  await addBankQuestions(dir, topic.id, subject.id, [
    shortAnswerQuestion({ prompt: "Attempt-first generation question", difficulty: "intro", isGenerationQuestion: true }),
    shortAnswerQuestion({ prompt: "Plain intro question", difficulty: "intro" }),
    shortAnswerQuestion({ prompt: "Exam-level question", difficulty: "medium" }),
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id], focus: "exam" });

  const result = await generateNextReadyQuestion(dir, session.id);
  assert.equal(result.session.currentQuestion.prompt, "Exam-level question");
});

test("generateNextReadyQuestion prefers the bank question matching a mastered topic's FSRS-derived target difficulty", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  // Four "good" reviews, each one taken exactly when the last came due (so
  // stability actually grows, same as scheduler.test.js's own real-FSRS
  // progression check), take the topic from New into Review with enough
  // stability to target "hard".
  let now = new Date();
  for (let i = 0; i < 4; i++) {
    const reviewed = await recordTopicReview(dir, topic.id, "good", now);
    now = new Date(reviewed.fsrs.due);
  }
  await addBankQuestions(dir, topic.id, subject.id, [
    shortAnswerQuestion({ prompt: "Intro-level question", difficulty: "intro" }),
    shortAnswerQuestion({ prompt: "Hard question", difficulty: "hard" }),
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });

  const result = await generateNextReadyQuestion(dir, session.id);
  assert.equal(result.session.currentQuestion.prompt, "Hard question");
});

test("generateNextReadyQuestion avoids a topic's most recently asked type, reading it from the topic's own real history", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [
    shortAnswerQuestion({ prompt: "Short-answer question", type: "short_answer" }),
    shortAnswerQuestion({ prompt: "Compare-contrast question", type: "compare_contrast" }),
  ]);
  const priorSession = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, priorSession.id); // serves "Short-answer question" (added first, both unseen)
  await submitReadyAnswer(dir, priorSession.id, { answerText: "it calls itself", confidence: 3 });
  await submitReadySelfGrade(dir, priorSession.id, { selfGrades: [{ status: "got_it" }, { status: "got_it" }] });

  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  const result = await generateNextReadyQuestion(dir, session.id);
  assert.equal(result.session.currentQuestion.prompt, "Compare-contrast question");
});

test("generateNextReadyQuestion moves the session to waiting for a reflection once every topic has a history entry, rather than completing it outright", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });

  await generateNextReadyQuestion(dir, session.id);
  await submitReadyAnswer(dir, session.id, { answerText: "it calls itself with a base case", confidence: 3 });
  await submitReadySelfGrade(dir, session.id, { selfGrades: [{ status: "got_it" }, { status: "got_it" }] });

  const result = await generateNextReadyQuestion(dir, session.id);
  assert.equal(result.ok, true);
  assert.equal(result.done, true);
  assert.equal(result.awaitingReflection, true);
  assert.equal(result.session.status, "waiting");
  assert.equal(result.session.reflectionPending, true);
});

// --- topUpDrainedTopics ----------------------------------------------------

test("topUpDrainedTopics tops up a topic whose single question has been shown", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  const [question] = await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  await markQuestionShown(dir, question.id);

  const calls = [];
  const topUp = async (appDataDir, topicIds, options) => {
    calls.push({ topicIds, options });
    return { ok: true, skipped: false, questionsAdded: 2, errors: [] };
  };
  const results = await topUpDrainedTopics(dir, [topic.id], { topUp });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].topicIds, [topic.id]);
  assert.equal(calls[0].options.subjectName, "Algorithms");
  assert.deepEqual(results, [{ topicIds: [topic.id], ok: true, skipped: false, questionsAdded: 2, errors: [] }]);
});

test("topUpDrainedTopics tops up a subject's drained topics in one call, not one per topic (issue #10)", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  const [other] = await addPlannedTopics(dir, subject.id, ["Heaps"]);
  for (const t of [topic, other]) {
    const [q] = await addBankQuestions(dir, t.id, subject.id, [shortAnswerQuestion()]);
    await markQuestionShown(dir, q.id);
  }
  const calls = [];
  await topUpDrainedTopics(dir, [topic.id, other.id], { topUp: async (_d, ids) => (calls.push(ids), { ok: true, skipped: false, questionsAdded: 0, errors: [] }) });
  assert.deepEqual(calls, [[topic.id, other.id]]);
});

test("topUpDrainedTopics skips a topic that still has unseen questions", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  const [shown] = await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion(), shortAnswerQuestion(), shortAnswerQuestion()]);
  await markQuestionShown(dir, shown.id);

  let called = false;
  const topUp = async () => {
    called = true;
    return { ok: true, skipped: false, questionsAdded: 0, errors: [] };
  };
  const results = await topUpDrainedTopics(dir, [topic.id], { topUp });
  assert.equal(called, false);
  assert.deepEqual(results, []);
});

test("topUpDrainedTopics skips a topic with no bank at all (not generated yet, not drained)", async () => {
  const dir = await scratchDir();
  const { topic } = await seedSubjectWithTopic(dir);

  let called = false;
  const topUp = async () => {
    called = true;
    return { ok: true, skipped: false, questionsAdded: 0, errors: [] };
  };
  await topUpDrainedTopics(dir, [topic.id], { topUp });
  assert.equal(called, false);
});

test("generateNextReadyQuestion returns the question already up instead of failing (issue #26)", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion(), shortAnswerQuestion({ prompt: "Another" })]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  const first = await generateNextReadyQuestion(dir, session.id);
  const again = await generateNextReadyQuestion(dir, session.id);
  assert.equal(again.session.currentQuestion.bankQuestionId, first.session.currentQuestion.bankQuestionId);
});

test("prepareSessionBanks writes only what the session will run out of (issue #26)", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  const [plenty, missing] = await addPlannedTopics(dir, subject.id, ["Plenty", "Missing"]);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  await addBankQuestions(dir, plenty.id, subject.id, [shortAnswerQuestion(), shortAnswerQuestion({ prompt: "Another" })]);
  await markBankGenerated(dir, [topic.id, plenty.id]);
  const calls = [];
  const scan = async (_dir, _subjectId, { topicIds }) => (calls.push(["scan", topicIds]), { errors: [] });
  const topUp = async (_dir, ids) => (calls.push(["topUp", ids]), { errors: ["boom"] });
  const ids = [topic.id, plenty.id, missing.id, topic.id, plenty.id];
  assert.deepEqual(await prepareSessionBanks(dir, { topicIds: ids }, { scan, topUp }), ["boom"]);
  assert.deepEqual(calls, [["scan", [missing.id]], ["topUp", [topic.id]]]);

  // Nothing ready at all: the user is asked first, so nothing is written.
  calls.length = 0;
  await prepareSessionBanks(dir, { topicIds: [missing.id] }, { scan, topUp });
  assert.deepEqual(calls, []);
});

test("generateNextReadyQuestion rejects a live-mode session", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "live", topicIds: [topic.id] });
  await assert.rejects(() => generateNextReadyQuestion(dir, session.id), /only applies to ready-mode sessions/);
});

test("generateNextReadyQuestion rejects a session with no topics", async () => {
  const dir = await scratchDir();
  const { subject } = await seedSubjectWithTopic(dir);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready" });
  await assert.rejects(() => generateNextReadyQuestion(dir, session.id), /no topics to ask about/);
});

test("generateNextReadyQuestion rejects an unknown session id", async () => {
  const dir = await scratchDir();
  await assert.rejects(() => generateNextReadyQuestion(dir, "no-such-id"), /Session not found/);
});

// --- submitReadyAnswer: auto-graded (multiple_choice / cloze) ------------

test("submitReadyAnswer finalizes a correct multiple_choice answer as good", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [
    { type: "multiple_choice", prompt: "p", difficulty: "medium", modelAnswer: "b", rubric: [], misconceptions: [], choices: ["a", "b"], correctIndex: 1 },
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);

  const result = await submitReadyAnswer(dir, session.id, { selectedIndex: 1, confidence: 4 });
  assert.equal(result.ok, true);
  assert.equal(result.finalized, true);
  assert.equal(result.isCorrect, true);
  assert.equal(result.session.status, "active");
  assert.equal(result.session.history[0].rating, "good");
  assert.equal(result.session.history[0].selectedIndex, 1);
  assert.equal(result.correctAnswer, "b", "the right choice's text comes back once graded");

  const topicAfter = await getTopicById(dir, topic.id);
  assert.equal(topicAfter.fsrs.reps, 1);
});

test("submitReadyAnswer finalizes an incorrect cloze answer as again", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [
    { type: "cloze", prompt: "The ___ calls itself.", difficulty: "intro", modelAnswer: "function", rubric: [], misconceptions: [], clozeAnswer: "function" },
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);

  const result = await submitReadyAnswer(dir, session.id, { answerText: "loop", confidence: 2 });
  assert.equal(result.isCorrect, false);
  assert.equal(result.session.history[0].rating, "again");
  assert.equal(result.session.history[0].answerText, "loop");
  assert.equal(result.correctAnswer, "function", "a miss reveals the right answer");
  assert.equal(result.modelAnswer, "function");
});

test("submitReadyAnswer reports a confidence mismatch note on a confident-but-wrong auto-graded answer", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [
    { type: "multiple_choice", prompt: "p", difficulty: "medium", modelAnswer: "b", rubric: [], misconceptions: [], choices: ["a", "b"], correctIndex: 1 },
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);

  const result = await submitReadyAnswer(dir, session.id, { selectedIndex: 0, confidence: 5 });
  assert.equal(result.isCorrect, false);
  assert.equal(result.mismatchNote, "You were sure about this one, and it's wrong — the most useful kind of mistake to look at.");
});

test("submitReadyAnswer reports no mismatch note when confidence and correctness agree", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [
    { type: "multiple_choice", prompt: "p", difficulty: "medium", modelAnswer: "b", rubric: [], misconceptions: [], choices: ["a", "b"], correctIndex: 1 },
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);

  const result = await submitReadyAnswer(dir, session.id, { selectedIndex: 1, confidence: 5 });
  assert.equal(result.isCorrect, true);
  assert.equal(result.mismatchNote, null);
});

test("submitReadyAnswer reports a milestone when an auto-graded answer moves the topic to mastered", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await recordTopicReview(dir, topic.id, "good"); // Learning — one more "good" reaches Review/mastered
  await addBankQuestions(dir, topic.id, subject.id, [
    { type: "multiple_choice", prompt: "p", difficulty: "medium", modelAnswer: "b", rubric: [], misconceptions: [], choices: ["a", "b"], correctIndex: 1 },
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);

  const result = await submitReadyAnswer(dir, session.id, { selectedIndex: 1, confidence: 3 });
  assert.equal(result.milestone, `"${topic.name}" just reached mastered.`);
});

test("submitReadyAnswer reports no milestone when the topic doesn't freshly reach mastered", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [
    { type: "multiple_choice", prompt: "p", difficulty: "medium", modelAnswer: "b", rubric: [], misconceptions: [], choices: ["a", "b"], correctIndex: 1 },
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);

  const result = await submitReadyAnswer(dir, session.id, { selectedIndex: 1, confidence: 3 });
  assert.equal(result.milestone, null);
});

test("submitReadyAnswer rejects a multiple_choice submission with no selectedIndex", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [
    { type: "multiple_choice", prompt: "p", difficulty: "medium", modelAnswer: "b", rubric: [], misconceptions: [], choices: ["a", "b"], correctIndex: 1 },
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await assert.rejects(() => submitReadyAnswer(dir, session.id, { confidence: 3 }), /selectedIndex must be an integer/);
});

// --- submitReadyAnswer: self-graded reveal step --------------------------

test("submitReadyAnswer stashes a self-graded answer and reveals the model answer/rubric without finalizing", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);

  const result = await submitReadyAnswer(dir, session.id, { answerText: "it calls itself", confidence: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.finalized, false);
  assert.equal(result.modelAnswer, "A function that calls itself.");
  assert.deepEqual(result.rubric, ["mentions a base case", "mentions the function calling itself"]);
  assert.equal(result.session.status, "waiting");
  assert.equal(result.session.history.length, 0);

  const topicAfter = await getTopicById(dir, topic.id);
  assert.equal(topicAfter.fsrs.reps, 0);
});

test("submitReadyAnswer rejects a blank self-graded answer", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await assert.rejects(() => submitReadyAnswer(dir, session.id, { answerText: "  ", confidence: 3 }), /answerText must be a non-empty string/);
});

test("submitReadyAnswer rejects a missing or out-of-range confidence", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await assert.rejects(() => submitReadyAnswer(dir, session.id, { answerText: "x" }), /confidence must be an integer from 1 to 5/);
  await assert.rejects(() => submitReadyAnswer(dir, session.id, { answerText: "x", confidence: 6 }), /confidence must be an integer from 1 to 5/);
});

test("submitReadyAnswer rejects a second submission once a pending answer already exists", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await submitReadyAnswer(dir, session.id, { answerText: "it calls itself", confidence: 3 });
  await assert.rejects(
    () => submitReadyAnswer(dir, session.id, { answerText: "again", confidence: 3 }),
    /already has a pending answer awaiting self-grade/,
  );
});

test("submitReadyAnswer rejects a session with no current question", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await assert.rejects(() => submitReadyAnswer(dir, session.id, { answerText: "x", confidence: 3 }), /no current question to answer/);
});

test("submitReadyAnswer rejects a live-mode session", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "live", topicIds: [topic.id] });
  await assert.rejects(() => submitReadyAnswer(dir, session.id, { answerText: "x", confidence: 3 }), /only applies to ready-mode sessions/);
});

// --- submitReadySelfGrade --------------------------------------------------

test("submitReadySelfGrade finalizes with a good rating when every point is got_it", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await submitReadyAnswer(dir, session.id, { answerText: "it calls itself with a base case", confidence: 4 });

  const result = await submitReadySelfGrade(dir, session.id, {
    selfGrades: [{ status: "got_it" }, { status: "got_it" }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.session.status, "active");
  assert.equal(result.session.history.length, 1);
  const entry = result.session.history[0];
  assert.equal(entry.rating, "good");
  assert.equal(entry.answerText, "it calls itself with a base case");
  assert.equal(entry.confidence, 4);
  assert.deepEqual(entry.selfGrades, [{ status: "got_it" }, { status: "got_it" }]);
  assert.equal(entry.pendingAnswer, undefined);
  assert.equal(result.session.currentQuestion, null);

  const topicAfter = await getTopicById(dir, topic.id);
  assert.equal(topicAfter.fsrs.reps, 1);
});

test("submitReadySelfGrade finalizes with an again rating when a point is missed", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await submitReadyAnswer(dir, session.id, { answerText: "not sure", confidence: 1 });

  const result = await submitReadySelfGrade(dir, session.id, {
    selfGrades: [{ status: "missed" }, { status: "partly" }],
  });
  assert.equal(result.session.history[0].rating, "again");
});

test("submitReadySelfGrade reports a confidence mismatch note on an unsure-but-right self-grade", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await submitReadyAnswer(dir, session.id, { answerText: "not sure, guessing", confidence: 1 });

  const result = await submitReadySelfGrade(dir, session.id, {
    selfGrades: [{ status: "got_it" }, { status: "got_it" }],
  });
  assert.equal(result.mismatchNote, "You weren't sure here, and it's right.");
});

test("submitReadySelfGrade reports no mismatch note for a 'hard' (mixed) self-grade", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await submitReadyAnswer(dir, session.id, { answerText: "not sure, guessing", confidence: 1 });

  const result = await submitReadySelfGrade(dir, session.id, {
    selfGrades: [{ status: "got_it" }, { status: "partly" }],
  });
  assert.equal(result.session.history[0].rating, "hard");
  assert.equal(result.mismatchNote, null);
});

test("submitReadySelfGrade reports a milestone when a self-graded answer moves the topic to mastered", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await recordTopicReview(dir, topic.id, "good"); // Learning — one more "good" reaches Review/mastered
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await submitReadyAnswer(dir, session.id, { answerText: "it calls itself with a base case", confidence: 4 });

  const result = await submitReadySelfGrade(dir, session.id, {
    selfGrades: [{ status: "got_it" }, { status: "got_it" }],
  });
  assert.equal(result.milestone, `"${topic.name}" just reached mastered.`);
});

test("submitReadySelfGrade rejects a wrong number of selfGrades entries", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await submitReadyAnswer(dir, session.id, { answerText: "x", confidence: 3 });
  await assert.rejects(
    () => submitReadySelfGrade(dir, session.id, { selfGrades: [{ status: "got_it" }] }),
    /selfGrades must have exactly 2 entries/,
  );
});

test("submitReadySelfGrade rejects an invalid status value", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await submitReadyAnswer(dir, session.id, { answerText: "x", confidence: 3 });
  await assert.rejects(
    () => submitReadySelfGrade(dir, session.id, { selfGrades: [{ status: "got_it" }, { status: "nope" }] }),
    /selfGrades entries must have a status of/,
  );
});

test("submitReadySelfGrade rejects a question with no pending answer yet", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await assert.rejects(
    () => submitReadySelfGrade(dir, session.id, { selfGrades: [{ status: "got_it" }, { status: "got_it" }] }),
    /no pending answer to self-grade yet/,
  );
});

test("submitReadySelfGrade rejects an unknown session id", async () => {
  const dir = await scratchDir();
  await assert.rejects(() => submitReadySelfGrade(dir, "no-such-id", { selfGrades: [] }), /Session not found/);
});

// --- full round-trip: two topics, one self-graded + one auto-graded -----

test("full ready-mode round trip across two topics moves the session to waiting for a reflection naturally", async () => {
  const dir = await scratchDir();
  const subject = await createSubject(dir, { name: "Algorithms" });
  const [t1, t2] = await addPlannedTopics(dir, subject.id, ["Recursion", "Sorting"]);
  await addBankQuestions(dir, t1.id, subject.id, [shortAnswerQuestion()]);
  await addBankQuestions(dir, t2.id, subject.id, [
    { type: "multiple_choice", prompt: "Which is a stable sort?", difficulty: "medium", modelAnswer: "Merge sort", rubric: [], misconceptions: [], choices: ["Quicksort", "Merge sort"], correctIndex: 1 },
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [t1.id, t2.id] });

  const q1 = await generateNextReadyQuestion(dir, session.id);
  assert.equal(q1.session.currentQuestion.topicId, t1.id);
  await submitReadyAnswer(dir, session.id, { answerText: "it calls itself", confidence: 3 });
  await submitReadySelfGrade(dir, session.id, { selfGrades: [{ status: "got_it" }, { status: "got_it" }] });

  const q2 = await generateNextReadyQuestion(dir, session.id);
  assert.equal(q2.session.currentQuestion.topicId, t2.id);
  const a2 = await submitReadyAnswer(dir, session.id, { selectedIndex: 1, confidence: 5 });
  assert.equal(a2.isCorrect, true);

  const done = await generateNextReadyQuestion(dir, session.id);
  assert.equal(done.done, true);
  assert.equal(done.awaitingReflection, true);
  assert.equal(done.session.status, "waiting");
  assert.equal(done.session.reflectionPending, true);
  assert.equal(done.session.history.length, 2);
});

// --- Hybrid mode (issue #16) ---------------------------------------------

function gradingReply(rating, feedback = "Right idea, but no base case.") {
  return `Some reasoning.\n\n\`\`\`json athena-live-feedback\n${JSON.stringify({ feedback, rating })}\n\`\`\``;
}

test("hybrid: a free-form answer is graded by one model turn that sees the bank's answer key, and finalizes", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "hybrid", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);

  const prompts = [];
  const runTurn = async (prompt) => {
    prompts.push(prompt);
    return gradingReply("hard");
  };
  const result = await submitReadyAnswer(dir, session.id, { answerText: "it calls itself", confidence: 3 }, { runTurn });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /it calls itself/);
  assert.match(prompts[0], /A function that calls itself\./, "the bank's model answer is the grader's reference");
  assert.match(prompts[0], /mentions a base case/);

  assert.equal(result.ok, true);
  assert.equal(result.finalized, true);
  assert.equal(result.rating, "hard");
  assert.equal(result.feedback, "Right idea, but no base case.");
  assert.equal(result.modelAnswer, "A function that calls itself.");
  assert.equal(result.session.currentQuestion, null);
  assert.equal(result.session.history[0].rating, "hard");
  assert.equal(result.session.history[0].feedback, "Right idea, but no base case.");
  assert.equal(result.session.history[0].answerText, "it calls itself");
  assert.equal((await getTopicById(dir, topic.id)).fsrs.reps, 1);
});

test("hybrid: a failed grading turn returns a retryable failure and leaves the session and topic untouched", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "hybrid", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);

  for (const runTurn of [async () => { throw new Error("claude timed out"); }, async () => gradingReply("great")]) {
    const result = await submitReadyAnswer(dir, session.id, { answerText: "it calls itself", confidence: 3 }, { runTurn });
    assert.equal(result.ok, false);
    assert.ok(result.reason);
  }
  const after = await getSession(dir, session.id);
  assert.equal(after.history.length, 0);
  assert.ok(after.currentQuestion, "the question is still there to retry");
  assert.equal(after.currentQuestion.pendingAnswer, undefined);
  assert.equal((await getTopicById(dir, topic.id)).fsrs.reps, 0);

  const retried = await submitReadyAnswer(dir, session.id, { answerText: "it calls itself", confidence: 3 }, { runTurn: async () => gradingReply("good") });
  assert.equal(retried.ok, true);
  assert.equal(retried.rating, "good");
});

test("hybrid: multiple choice still grades locally with no model call", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [
    { type: "multiple_choice", prompt: "p", difficulty: "medium", modelAnswer: "b", rubric: [], misconceptions: [], choices: ["a", "b"], correctIndex: 1 },
  ]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "hybrid", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);

  const runTurn = async () => assert.fail("multiple choice must not call the model");
  const result = await submitReadyAnswer(dir, session.id, { selectedIndex: 0, confidence: 2 }, { runTurn });
  assert.equal(result.finalized, true);
  assert.equal(result.isCorrect, false);
  assert.equal(result.session.history[0].rating, "again");
});

test("hybrid: the served question's answer key stays hidden from the client until graded", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "hybrid", topicIds: [topic.id] });
  const served = await generateNextReadyQuestion(dir, session.id);
  const view = publicQuestionView(served.session.currentQuestion);
  assert.equal(view.prompt, "Explain recursion.");
  assert.equal(view.modelAnswer, undefined);
  assert.equal(view.rubric, undefined);
});

test("hybrid: self-grading is a Ready-only step", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  await addBankQuestions(dir, topic.id, subject.id, [shortAnswerQuestion()]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "hybrid", topicIds: [topic.id] });
  await generateNextReadyQuestion(dir, session.id);
  await assert.rejects(() => submitReadySelfGrade(dir, session.id, { selfGrades: [{ status: "got_it" }, { status: "got_it" }] }), /ready-mode/);
});

test("asking about a topic twice in a session only reschedules it once, unless the repeat is missed (issue #26)", async () => {
  const dir = await scratchDir();
  const { subject, topic } = await seedSubjectWithTopic(dir);
  const cloze = (prompt) => ({ type: "cloze", prompt, difficulty: "medium", modelAnswer: "stack", clozeAnswer: "stack" });
  await addBankQuestions(dir, topic.id, subject.id, [cloze("A _____"), cloze("B _____"), cloze("C _____")]);
  const session = await createSession(dir, { subjectIds: [subject.id], mode: "ready", topicIds: [topic.id, topic.id, topic.id] });
  const reps = [];
  for (const answerText of ["stack", "stack", "queue"]) {
    await generateNextReadyQuestion(dir, session.id);
    await submitReadyAnswer(dir, session.id, { answerText, confidence: 3 });
    reps.push((await getTopicById(dir, topic.id)).fsrs.reps);
  }
  assert.deepEqual(reps, [1, 1, 2]);
  assert.equal((await generateNextReadyQuestion(dir, session.id)).done, true);
});
