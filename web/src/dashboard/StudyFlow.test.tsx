import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { StudyFlow } from "./StudyFlow";
import * as api from "./api";

vi.mock("./api");

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const SUBJECTS: api.Subject[] = [
  { id: "s1", name: "Biology", archived: false, createdAt: "2026-01-01" },
  { id: "s2", name: "Chemistry", archived: false, createdAt: "2026-01-02" },
];

function baseSession(overrides: Partial<api.Session> = {}): api.Session {
  return {
    id: "sess-1",
    subjectIds: ["s1"],
    mode: "ready",
    status: "active",
    endedAt: null,
    archived: false,
    currentQuestion: null,
    history: [],
    ...overrides,
  };
}

function mcQuestion(overrides: Partial<api.SessionQuestion> = {}): api.SessionQuestion {
  return {
    topicId: "t1",
    subjectId: "s1",
    type: "multiple_choice",
    prompt: "Which organelle produces ATP?",
    difficulty: "intro",
    choices: ["Nucleus", "Mitochondrion", "Ribosome"],
    askedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function freeRecallQuestion(overrides: Partial<api.SessionQuestion> = {}): api.SessionQuestion {
  return {
    topicId: "t2",
    subjectId: "s1",
    type: "free_recall",
    prompt: "Explain photosynthesis in your own words.",
    difficulty: "medium",
    askedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("the mode picker pre-selects the clicked subject and defaults to Ready, with Live selectable", async () => {
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  expect(screen.getByRole("checkbox", { name: "Biology" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Chemistry" })).not.toBeChecked();
  expect(screen.getByRole("radio", { name: /Ready/ })).toBeChecked();
  expect(screen.getByRole("radio", { name: /Live/ })).toBeEnabled();
  expect(screen.getByRole("radio", { name: /Live/ })).not.toBeChecked();
});

test("starting a session creates it with the selected subjects in ready mode and loads the first question", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    session: baseSession({ currentQuestion: mcQuestion(), status: "waiting" }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  await user.click(screen.getByRole("checkbox", { name: "Chemistry" }));
  await user.click(screen.getByRole("button", { name: "Start session" }));

  expect(api.createSession).toHaveBeenCalledWith(["s1", "s2"], "ready");
  expect(await screen.findByText("Which organelle produces ATP?")).toBeInTheDocument();
});

test("picking Live and starting a session creates it in live mode and loads the first question", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession({ mode: "live" }));
  vi.mocked(api.generateNextLiveQuestion).mockResolvedValue({
    ok: true,
    session: baseSession({ mode: "live", currentQuestion: freeRecallQuestion(), status: "waiting" }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  await user.click(screen.getByRole("radio", { name: /Live/ }));
  await user.click(screen.getByRole("button", { name: "Start session" }));

  expect(api.createSession).toHaveBeenCalledWith(["s1"], "live");
  expect(await screen.findByText("Explain photosynthesis in your own words.")).toBeInTheDocument();
});

test("Live: submitting an answer shows the model's real-time feedback, then Next question fetches the next one", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession({ mode: "live" }));
  vi.mocked(api.generateNextLiveQuestion)
    .mockResolvedValueOnce({ ok: true, session: baseSession({ mode: "live", currentQuestion: freeRecallQuestion(), status: "waiting" }) })
    .mockResolvedValueOnce({
      ok: true,
      session: baseSession({ mode: "live", currentQuestion: freeRecallQuestion({ prompt: "What is a chloroplast?", topicId: "t3" }), status: "waiting" }),
    });
  vi.mocked(api.submitLiveAnswer).mockResolvedValue({
    ok: true,
    session: baseSession({
      mode: "live",
      status: "active",
      history: [{ ...freeRecallQuestion(), answerText: "sunlight to sugar", confidence: 4, rating: "good", feedback: "Solid, specific answer.", answeredAt: "2026-01-01T00:01:00.000Z" }],
    }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("radio", { name: /Live/ }));
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText("Explain photosynthesis in your own words.");

  await user.click(screen.getByRole("button", { name: "4" }));
  await user.type(screen.getByPlaceholderText("Your answer…"), "sunlight to sugar");
  await user.click(screen.getByRole("button", { name: "Submit answer" }));

  expect(api.submitLiveAnswer).toHaveBeenCalledWith("sess-1", { answerText: "sunlight to sugar", confidence: 4 });
  expect(await screen.findByText("Solid, specific answer.")).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Next question" }));
  expect(await screen.findByText("What is a chloroplast?")).toBeInTheDocument();
});

test("Live: a question-generation failure shows the reason with a Try again button", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession({ mode: "live" }));
  vi.mocked(api.generateNextLiveQuestion)
    .mockResolvedValueOnce({ ok: false, reason: "claude exited with code 1: rate limited" })
    .mockResolvedValueOnce({ ok: true, session: baseSession({ mode: "live", currentQuestion: freeRecallQuestion(), status: "waiting" }) });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("radio", { name: /Live/ }));
  await user.click(screen.getByRole("button", { name: "Start session" }));

  expect(await screen.findByText(/couldn't get a question from Claude/)).toBeInTheDocument();
  expect(screen.getByText(/claude exited with code 1: rate limited/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Explain photosynthesis in your own words.")).toBeInTheDocument();
});

test("Live: an answer-grading failure keeps the typed answer and shows a Try again button", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession({ mode: "live" }));
  vi.mocked(api.generateNextLiveQuestion).mockResolvedValue({
    ok: true,
    session: baseSession({ mode: "live", currentQuestion: freeRecallQuestion(), status: "waiting" }),
  });
  vi.mocked(api.submitLiveAnswer).mockResolvedValue({ ok: false, reason: "the reply was empty" });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("radio", { name: /Live/ }));
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText("Explain photosynthesis in your own words.");

  await user.click(screen.getByRole("button", { name: "3" }));
  await user.type(screen.getByPlaceholderText("Your answer…"), "sunlight to sugar");
  await user.click(screen.getByRole("button", { name: "Submit answer" }));

  expect(await screen.findByText("the reply was empty")).toBeInTheDocument();
  expect(screen.getByPlaceholderText("Your answer…")).toHaveValue("sunlight to sugar");
  expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
});

test("resuming a Live session with a question already up skips the mode picker and shows it directly", async () => {
  render(
    <StudyFlow
      subjects={SUBJECTS}
      resumeSession={baseSession({ mode: "live", currentQuestion: freeRecallQuestion(), status: "waiting" })}
      onExit={() => {}}
    />,
  );

  expect(screen.queryByRole("button", { name: "Start session" })).not.toBeInTheDocument();
  expect(await screen.findByText("Explain photosynthesis in your own words.")).toBeInTheDocument();
  expect(api.generateNextLiveQuestion).not.toHaveBeenCalled();
});

// Issue #7: answer first, then rate confidence in that answer, then feedback.
test("multiple-choice: the answer comes first, Submit waits for a confidence rating, and a correct pick shows immediate feedback", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValueOnce({
    ok: true,
    session: baseSession({ currentQuestion: mcQuestion(), status: "waiting" }),
  });
  vi.mocked(api.submitReadyAnswer).mockResolvedValue({
    ok: true,
    finalized: true,
    isCorrect: true,
    correctAnswer: "Mitochondria",
    modelAnswer: "Mitochondria.",
    session: baseSession({ status: "active", history: [{}] }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText("Which organelle produces ATP?");

  // The choices are there straight away; the confidence question sits below them.
  const choice = screen.getByRole("radio", { name: "Mitochondrion" });
  const confidencePrompt = screen.getByText(/How confident are you in your answer\?/);
  expect(choice.compareDocumentPosition(confidencePrompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await user.click(choice);
  expect(screen.getByRole("button", { name: "Submit answer" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "4" }));
  await user.click(screen.getByRole("button", { name: "Submit answer" }));

  expect(api.submitReadyAnswer).toHaveBeenCalledWith("sess-1", { confidence: 4, answerText: undefined, selectedIndex: 1 });
  expect(await screen.findByText("Correct!")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Next question" })).toBeEnabled();
});

test("free-form: submitting an answer reveals the rubric, and self-grading every point finalizes", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValueOnce({
    ok: true,
    session: baseSession({ currentQuestion: freeRecallQuestion(), status: "waiting" }),
  });
  vi.mocked(api.submitReadyAnswer).mockResolvedValue({
    ok: true,
    finalized: false,
    modelAnswer: "Plants convert light energy into chemical energy.",
    rubric: ["Mentions chlorophyll", "Mentions glucose/oxygen output"],
    misconceptions: ["Confusing it with respiration"],
    session: baseSession({ status: "waiting" }),
  });
  vi.mocked(api.submitReadySelfGrade).mockResolvedValue({
    ok: true,
    finalized: true,
    session: baseSession({ status: "active", history: [{}] }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText("Explain photosynthesis in your own words.");

  await user.click(screen.getByRole("button", { name: "3" }));
  await user.type(screen.getByPlaceholderText("Your answer…"), "It makes sugar from sunlight.");
  await user.click(screen.getByRole("button", { name: "Submit answer" }));

  expect(api.submitReadyAnswer).toHaveBeenCalledWith("sess-1", {
    confidence: 3,
    answerText: "It makes sugar from sunlight.",
    selectedIndex: undefined,
  });
  expect(await screen.findByText(/Plants convert light energy/)).toBeInTheDocument();
  // Issue #15: the user's own answer stays visible while they grade it.
  expect(screen.getByText("Your answer:").parentElement).toHaveTextContent("Your answer: It makes sugar from sunlight.");

  const submitSelfGrade = screen.getByRole("button", { name: "Submit self-grade" });
  expect(submitSelfGrade).toBeDisabled();

  const gotItButtons = screen.getAllByRole("button", { name: "Got it" });
  await user.click(gotItButtons[0]);
  await user.click(gotItButtons[1]);
  expect(submitSelfGrade).toBeEnabled();
  await user.click(submitSelfGrade);

  expect(api.submitReadySelfGrade).toHaveBeenCalledWith("sess-1", [{ status: "got_it" }, { status: "got_it" }]);
  expect(await screen.findByText("Self-grade recorded.")).toBeInTheDocument();
});

test("Hybrid: a written answer to a pre-generated question is graded by Athena, showing feedback and the model answer", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession({ mode: "hybrid" }));
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValueOnce({
    ok: true,
    session: baseSession({ mode: "hybrid", currentQuestion: freeRecallQuestion(), status: "waiting" }),
  });
  vi.mocked(api.submitReadyAnswer)
    .mockResolvedValueOnce({ ok: false, reason: "claude timed out" })
    .mockResolvedValueOnce({
      ok: true,
      finalized: true,
      feedback: "Right about sugar; you left out where the energy comes from.",
      rating: "hard",
      modelAnswer: "Plants convert light energy into chemical energy.",
      session: baseSession({ mode: "hybrid", status: "active", history: [{}] }),
    });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  await user.click(screen.getByRole("radio", { name: /Hybrid/ }));
  await user.click(screen.getByRole("button", { name: "Start session" }));
  expect(api.createSession).toHaveBeenCalledWith(["s1"], "hybrid");
  await screen.findByText("Explain photosynthesis in your own words.");

  await user.click(screen.getByRole("button", { name: "3" }));
  await user.type(screen.getByPlaceholderText("Your answer…"), "It makes sugar.");
  await user.click(screen.getByRole("button", { name: "Submit answer" }));

  expect(await screen.findByText(/claude timed out/)).toBeInTheDocument();
  expect(screen.getByPlaceholderText("Your answer…")).toHaveValue("It makes sugar.");
  await user.click(screen.getByRole("button", { name: "Try again" }));

  expect(await screen.findByText(/you left out where the energy comes from/)).toBeInTheDocument();
  expect(screen.getByText(/Plants convert light energy/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Submit self-grade" })).not.toBeInTheDocument();
  expect(api.submitReadySelfGrade).not.toHaveBeenCalled();
});

test("clicking Next question fetches and shows the next served question", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion)
    .mockResolvedValueOnce({ ok: true, session: baseSession({ currentQuestion: mcQuestion(), status: "waiting" }) })
    .mockResolvedValueOnce({
      ok: true,
      session: baseSession({
        currentQuestion: mcQuestion({ prompt: "What pigment absorbs light?", topicId: "t3" }),
        status: "waiting",
      }),
    });
  vi.mocked(api.submitReadyAnswer).mockResolvedValue({
    ok: true,
    finalized: true,
    isCorrect: false,
    correctAnswer: "Mitochondria",
    modelAnswer: "Mitochondria run cellular respiration, which makes most of the cell's ATP.",
    session: baseSession({ status: "active", history: [{}] }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText("Which organelle produces ATP?");

  await user.click(screen.getByRole("button", { name: "2" }));
  await user.click(screen.getByRole("radio", { name: "Nucleus" }));
  await user.click(screen.getByRole("button", { name: "Submit answer" }));
  expect(await screen.findByText("Not quite.")).toBeInTheDocument();
  expect(screen.getByText("Mitochondria")).toBeInTheDocument();
  expect(screen.getByText(/run cellular respiration/)).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Next question" }));
  expect(await screen.findByText("What pigment absorbs light?")).toBeInTheDocument();
});

test("shows the no-bank message without crashing when the next topic has nothing to serve yet", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: false,
    noBank: true,
    topicId: "t1",
    reason: 'No bank questions available yet for topic "Cell biology"',
  });
  const onExit = vi.fn();
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={onExit} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));

  expect(await screen.findByText(/No bank questions available yet/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Back to dashboard" }));
  expect(onExit).toHaveBeenCalled();
});

test("the no-bank screen's Generate now button writes questions for the session's own topics, then retries", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession({ topicIds: ["t1", "t2"] }));
  vi.mocked(api.generateNextReadyQuestion)
    .mockResolvedValueOnce({
      ok: false,
      noBank: true,
      topicId: "t1",
      reason: 'No bank questions available yet for topic "Cell biology"',
    })
    .mockResolvedValueOnce({ ok: true, session: baseSession({ currentQuestion: mcQuestion() }) });
  vi.mocked(api.scanBank).mockResolvedValue({ ok: true, skipped: false, topicsProcessed: 1, questionsAdded: 4, errors: [] });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText(/No bank questions available yet/);

  await user.click(screen.getByRole("button", { name: "Generate question bank now" }));

  expect(api.scanBank).toHaveBeenCalledWith("s1", { topicIds: ["t1", "t2"] });
  expect(await screen.findByText("Which organelle produces ATP?")).toBeInTheDocument();
});

test("the no-bank screen says why when writing questions failed (issue #26)", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession({ topicIds: ["t1"] }));
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({ ok: false, noBank: true, topicId: "t1", reason: "No bank questions available yet" });
  vi.mocked(api.scanBank).mockResolvedValue({ ok: false, skipped: false, topicsProcessed: 0, questionsAdded: 0, errors: ["Not logged in"] });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await user.click(await screen.findByRole("button", { name: "Generate question bank now" }));
  expect(await screen.findByText("Not logged in")).toBeInTheDocument();
});

test("the no-bank screen's Switch to Live instead button starts a live session for the same subjects", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession)
    .mockResolvedValueOnce(baseSession())
    .mockResolvedValueOnce(baseSession({ mode: "live" }));
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: false,
    noBank: true,
    topicId: "t1",
    reason: 'No bank questions available yet for topic "Cell biology"',
  });
  vi.mocked(api.generateNextLiveQuestion).mockResolvedValue({
    ok: true,
    session: baseSession({ mode: "live", currentQuestion: freeRecallQuestion() }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText(/No bank questions available yet/);

  await user.click(screen.getByRole("button", { name: "Switch to Live instead" }));

  expect(api.createSession).toHaveBeenLastCalledWith(["s1"], "live");
  expect(await screen.findByText("Explain photosynthesis in your own words.")).toBeInTheDocument();
  // The abandoned, never-answered Ready session is closed and tidied away.
  expect(api.endSession).toHaveBeenCalledWith(baseSession().id);
  expect(api.archiveSession).toHaveBeenCalledWith(baseSession().id);
});

test("shows the reflection prompt once every due topic has been asked", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    done: true,
    awaitingReflection: true,
    session: baseSession({ status: "waiting" }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));

  expect(await screen.findByText(/everything due right now/)).toBeInTheDocument();
  for (const label of ["What did you learn?", "What surprised you?", "What does this connect to?", "What will you do differently?"]) {
    expect(screen.getByText(label)).toBeInTheDocument();
  }
});

test("Submit reflection stays disabled until at least one field has content, then exits on success", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    done: true,
    awaitingReflection: true,
    session: baseSession({ status: "waiting" }),
  });
  vi.mocked(api.submitSessionReflection).mockResolvedValue({
    reflection: {
      id: "r1",
      sessionId: "sess-1",
      subjectIds: ["s1"],
      learned: "FSRS spaces reviews by confidence.",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    session: baseSession({ status: "completed" }),
  });
  const onExit = vi.fn();
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={onExit} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText(/everything due right now/);

  const submitButton = screen.getByRole("button", { name: "Submit reflection" });
  expect(submitButton).toBeDisabled();

  await user.type(screen.getByLabelText("What did you learn?"), "FSRS spaces reviews by confidence.");
  expect(submitButton).toBeEnabled();
  await user.click(submitButton);

  expect(api.submitSessionReflection).toHaveBeenCalledWith("sess-1", { learned: "FSRS spaces reviews by confidence." });
  expect(onExit).toHaveBeenCalled();
});

test("Skip finalizes the session without requiring any reflection field", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    done: true,
    awaitingReflection: true,
    session: baseSession({ status: "waiting" }),
  });
  vi.mocked(api.skipSessionReflection).mockResolvedValue(baseSession({ status: "completed" }));
  const onExit = vi.fn();
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={onExit} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText(/everything due right now/);

  await user.click(screen.getByRole("button", { name: "Skip" }));

  expect(api.skipSessionReflection).toHaveBeenCalledWith("sess-1");
  expect(onExit).toHaveBeenCalled();
});

test("with the big-ideas setting on, the reflection is followed by a one-click-skippable big-ideas prompt", async () => {
  const user = userEvent.setup();
  vi.mocked(api.getSettings).mockResolvedValue({ bigIdeasPromptEnabled: true });
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    done: true,
    awaitingReflection: true,
    session: baseSession({ status: "waiting" }),
  });
  vi.mocked(api.skipSessionReflection).mockResolvedValue(baseSession({ status: "completed" }));
  const onExit = vi.fn();
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={onExit} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText(/everything due right now/);
  await user.click(screen.getByRole("button", { name: "Skip" }));

  // The reflection is done; now the big-ideas prompt for the one subject
  // this session covered, and onExit hasn't fired yet — ending a session
  // never silently jumps past it once the setting is on.
  expect(await screen.findByText("Want to revise your big ideas for Biology?")).toBeInTheDocument();
  expect(onExit).not.toHaveBeenCalled();

  // One click skips it, same as the reflection step itself.
  await user.click(screen.getByRole("button", { name: "Skip" }));
  expect(onExit).toHaveBeenCalled();
});

test("Revise opens the big-ideas editor; saving moves to the next subject and exits after the last one", async () => {
  const user = userEvent.setup();
  vi.mocked(api.getSettings).mockResolvedValue({ bigIdeasPromptEnabled: true });
  vi.mocked(api.createSession).mockResolvedValue(baseSession({ subjectIds: ["s1", "s2"] }));
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    done: true,
    awaitingReflection: true,
    session: baseSession({ subjectIds: ["s1", "s2"], status: "waiting" }),
  });
  vi.mocked(api.skipSessionReflection).mockResolvedValue(baseSession({ subjectIds: ["s1", "s2"], status: "completed" }));
  vi.mocked(api.getBigIdeas).mockResolvedValue({ subjectId: "s1", text: "", updatedAt: null, history: [] });
  vi.mocked(api.setBigIdeas).mockResolvedValue({
    subjectId: "s1",
    text: "Osmosis moves water toward solute.",
    updatedAt: "2026-02-01T00:00:00.000Z",
    history: [],
  });
  const onExit = vi.fn();
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={onExit} />);
  await user.click(screen.getByRole("checkbox", { name: "Chemistry" }));
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText(/everything due right now/);
  await user.click(screen.getByRole("button", { name: "Skip" }));

  await screen.findByText("Want to revise your big ideas for Biology?");
  await user.click(screen.getByRole("button", { name: "Revise" }));
  await user.type(screen.getByPlaceholderText(/handful of ideas/), "Osmosis moves water toward solute.");
  await user.click(screen.getByRole("button", { name: "Save" }));

  expect(api.setBigIdeas).toHaveBeenCalledWith("s1", "Osmosis moves water toward solute.");
  // Moved on to the session's second subject; the first click didn't exit.
  expect(await screen.findByText("Want to revise your big ideas for Chemistry?")).toBeInTheDocument();
  expect(onExit).not.toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: "Skip" }));
  expect(onExit).toHaveBeenCalled();
});

test("resuming a session with a question already up skips the mode picker and shows it directly", async () => {
  render(
    <StudyFlow
      subjects={SUBJECTS}
      resumeSession={baseSession({ currentQuestion: mcQuestion(), status: "waiting" })}
      onExit={() => {}}
    />,
  );

  expect(screen.queryByRole("button", { name: "Start session" })).not.toBeInTheDocument();
  expect(await screen.findByText("Which organelle produces ATP?")).toBeInTheDocument();
  expect(api.generateNextReadyQuestion).not.toHaveBeenCalled();
});

test("resuming a self-graded question with a pending answer reopens straight into the self-grade step", async () => {
  const user = userEvent.setup();
  vi.mocked(api.submitReadySelfGrade).mockResolvedValue({
    ok: true,
    finalized: true,
    session: baseSession({ status: "active", history: [{}] }),
  });
  render(
    <StudyFlow
      subjects={SUBJECTS}
      resumeSession={baseSession({
        status: "waiting",
        currentQuestion: freeRecallQuestion({
          modelAnswer: "Plants convert light energy into chemical energy.",
          rubric: ["Mentions chlorophyll", "Mentions glucose/oxygen output"],
          misconceptions: ["Confusing it with respiration"],
          pendingAnswer: { answerText: "It makes sugar.", confidence: 3, answeredAt: "2026-01-01T00:00:00.000Z" },
        }),
      })}
      onExit={() => {}}
    />,
  );

  expect(await screen.findByText(/Plants convert light energy/)).toBeInTheDocument();
  expect(screen.queryByPlaceholderText("Your answer…")).not.toBeInTheDocument();
  expect(screen.getByText("Your answer:").parentElement).toHaveTextContent("Your answer: It makes sugar.");
  expect(api.generateNextReadyQuestion).not.toHaveBeenCalled();

  const gotItButtons = screen.getAllByRole("button", { name: "Got it" });
  await user.click(gotItButtons[0]);
  await user.click(gotItButtons[1]);
  await user.click(screen.getByRole("button", { name: "Submit self-grade" }));

  expect(api.submitReadySelfGrade).toHaveBeenCalledWith("sess-1", [{ status: "got_it" }, { status: "got_it" }]);
  expect(await screen.findByText("Self-grade recorded.")).toBeInTheDocument();
});

test("resuming a session awaiting reflection shows the same end-of-session message", async () => {
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    done: true,
    awaitingReflection: true,
    session: baseSession({ status: "waiting", reflectionPending: true }),
  });
  render(
    <StudyFlow
      subjects={SUBJECTS}
      resumeSession={baseSession({ status: "waiting", reflectionPending: true, currentQuestion: null })}
      onExit={() => {}}
    />,
  );

  expect(await screen.findByText(/everything due right now/)).toBeInTheDocument();
});

test("surfaces the server's error message if starting the session fails", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockRejectedValue(new Error("subjectIds must be a non-empty array"));
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  await user.click(screen.getByRole("button", { name: "Start session" }));
  expect(await screen.findByText("subjectIds must be a non-empty array")).toBeInTheDocument();
});

test("a failed question fetch offers Try again instead of 'Loading question…' forever", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion)
    .mockRejectedValueOnce(new Error("POST /api/sessions/sess-1/ready/question responded 500"))
    .mockResolvedValueOnce({ ok: true, session: baseSession({ currentQuestion: mcQuestion(), status: "waiting" }) });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));

  await user.click(await screen.findByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Which organelle produces ATP?")).toBeInTheDocument();
  expect(screen.queryByText("Loading question…")).not.toBeInTheDocument();
});

test("End session mid-way goes to the reflection prompt (after confirming)", async () => {
  const user = userEvent.setup();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    session: baseSession({ currentQuestion: mcQuestion(), status: "waiting" }),
  });
  vi.mocked(api.finishSession).mockResolvedValue({ reflection: true, session: baseSession({ reflectionPending: true }) });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText("Which organelle produces ATP?");

  await user.click(screen.getByRole("button", { name: "End session" }));
  expect(api.finishSession).toHaveBeenCalledWith(baseSession().id);
  expect(await screen.findByText("What did you learn?")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "End session" })).not.toBeInTheDocument();
});

test("End session with nothing answered just leaves", async () => {
  const user = userEvent.setup();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    session: baseSession({ currentQuestion: mcQuestion(), status: "waiting" }),
  });
  vi.mocked(api.finishSession).mockResolvedValue({ reflection: false, session: baseSession({ status: "completed" }) });
  const onExit = vi.fn();
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={onExit} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText("Which organelle produces ATP?");
  await user.click(screen.getByRole("button", { name: "End session" }));
  expect(onExit).toHaveBeenCalled();
});

test("resuming a session that's waiting on its reflection shows the reflection, with no question fetch (no Live model turn)", async () => {
  render(
    <StudyFlow
      subjects={SUBJECTS}
      resumeSession={baseSession({ mode: "live", status: "waiting", reflectionPending: true })}
      onExit={() => {}}
    />,
  );
  expect(await screen.findByText("What did you learn?")).toBeInTheDocument();
  expect(api.generateNextLiveQuestion).not.toHaveBeenCalled();
});

test("when nothing is due, offers Review ahead anyway, which starts a session from not-yet-due topics", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession)
    .mockRejectedValueOnce(Object.assign(new Error("You're all caught up: nothing is due right now. The next topic is due in about 3 days."), { nothingDue: true }))
    .mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    session: baseSession({ currentQuestion: mcQuestion(), status: "waiting" }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  await user.click(screen.getByRole("button", { name: "Start session" }));
  expect(await screen.findByText(/all caught up/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Review ahead anyway" }));

  expect(api.createSession).toHaveBeenLastCalledWith(["s1"], "ready", { reviewAhead: true });
  expect(await screen.findByText("Which organelle produces ATP?")).toBeInTheDocument();
});

test("no Review ahead button for other start errors (e.g. no topics at all)", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockRejectedValue(Object.assign(new Error("There's nothing to study here yet."), { nothingDue: false }));
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  expect(await screen.findByText(/nothing to study here yet/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Review ahead anyway" })).not.toBeInTheDocument();
});

test("shows 'Question N of M', which doesn't jump ahead until Next", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession({ topicIds: ["t1", "t2", "t3"] }));
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    session: baseSession({ topicIds: ["t1", "t2", "t3"], currentQuestion: mcQuestion(), status: "waiting" }),
  });
  vi.mocked(api.submitReadyAnswer).mockResolvedValue({
    ok: true,
    finalized: true,
    isCorrect: true,
    correctAnswer: "Mitochondrion",
    modelAnswer: "Mitochondrion",
    session: baseSession({ topicIds: ["t1", "t2", "t3"], status: "active", history: [{}] }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));

  expect(await screen.findByText("Question 1 of 3")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "4" }));
  await user.click(screen.getByRole("radio", { name: "Mitochondrion" }));
  await user.click(screen.getByRole("button", { name: "Submit answer" }));
  await screen.findByText("Correct!");
  expect(screen.getByText("Question 1 of 3")).toBeInTheDocument();
});

test("keyboard: type the answer, Enter moves to confidence, a 1–5 key rates it, Enter submits", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    session: baseSession({
      currentQuestion: mcQuestion({ type: "cloze", prompt: "The powerhouse of the cell is the ____.", choices: undefined }),
      status: "waiting",
    }),
  });
  vi.mocked(api.submitReadyAnswer).mockResolvedValue({
    ok: true,
    finalized: true,
    isCorrect: true,
    correctAnswer: "mitochondrion",
    modelAnswer: "mitochondrion",
    session: baseSession({ status: "active", history: [{}] }),
  });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await screen.findByText("The powerhouse of the cell is the ____.");

  const input = screen.getByPlaceholderText("Fill in the blank…");
  expect(input).toHaveFocus();
  // Digits typed into the answer are text, not a confidence rating.
  await user.keyboard("mitochondrion 2");
  expect(input).toHaveValue("mitochondrion 2");
  expect(document.querySelector(".study-confidence-selected")).toBeNull();
  // Enter without a rating moves to the rating instead of submitting.
  await user.keyboard("{Enter}");
  expect(api.submitReadyAnswer).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "1" })).toHaveFocus();
  await user.keyboard("3");
  expect(screen.getByRole("button", { name: "3" })).toHaveClass("study-confidence-selected");
  await waitFor(() => expect(screen.getByRole("button", { name: "Submit answer" })).toHaveFocus());
  await user.keyboard("{Enter}");
  expect(api.submitReadyAnswer).toHaveBeenCalledWith("sess-1", { confidence: 3, answerText: "mitochondrion 2", selectedIndex: undefined });
  expect(await screen.findByRole("button", { name: "Next question" })).toHaveFocus();
});

test("the end of a session shows what happened before the reflection questions", async () => {
  render(
    <StudyFlow
      subjects={SUBJECTS}
      resumeSession={baseSession({
        status: "waiting",
        reflectionPending: true,
        history: [
          { prompt: "Which organelle produces ATP?", rating: "good" },
          { prompt: "Explain photosynthesis.", rating: "again" },
        ],
      })}
      onExit={() => {}}
    />,
  );
  expect(await screen.findByText("2 questions answered: 1 got it · 0 shaky · 1 missed")).toBeInTheDocument();
  expect(screen.getByText("Which organelle produces ATP?")).toBeInTheDocument();
  expect(screen.getByText("Missed")).toBeInTheDocument();
  expect(screen.getByText("What did you learn?")).toBeInTheDocument();
});

function contentItem(overrides: Partial<api.ContentItem> = {}): api.ContentItem {
  return {
    id: "c1",
    subjectId: "s1",
    originalFilename: "lecture1.pdf",
    extension: ".pdf",
    source: "upload",
    sizeBytes: 10,
    addedAt: "2026-01-01T00:00:00.000Z",
    topicsExtractedAt: "2026-01-01T00:00:00.000Z",
    unreliablePages: [],
    ...overrides,
  };
}

test("studying only some files sends just the picked files, and their subjects", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({
    ok: true,
    session: baseSession({ currentQuestion: mcQuestion(), status: "waiting" }),
  });
  vi.mocked(api.listContent).mockImplementation(async (subjectId) =>
    subjectId === "s1"
      ? [contentItem(), contentItem({ id: "c2", originalFilename: "lecture2.pdf" }), contentItem({ id: "c3", originalFilename: "new.pdf", topicsExtractedAt: null })]
      : [contentItem({ id: "c9", subjectId: "s2", originalFilename: "chem.pdf" })],
  );
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  await user.click(screen.getByRole("checkbox", { name: "Chemistry" }));
  await user.click(screen.getByRole("radio", { name: /Only some files/ }));
  expect(screen.getByRole("button", { name: "Start session" })).toBeDisabled();
  expect(await screen.findByRole("checkbox", { name: /new\.pdf \(not read yet\)/ })).toBeDisabled();

  await user.click(screen.getByRole("checkbox", { name: "lecture2.pdf" }));
  await user.click(screen.getByRole("button", { name: "Start session" }));

  expect(api.createSession).toHaveBeenCalledWith(["s1"], "ready", { contentIds: ["c2"] });
});

test("going back to Everything starts a session over all content again", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({ ok: true, session: baseSession({ currentQuestion: mcQuestion() }) });
  vi.mocked(api.listContent).mockResolvedValue([contentItem()]);
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  await user.click(screen.getByRole("radio", { name: /Only some files/ }));
  await user.click(await screen.findByRole("checkbox", { name: "lecture1.pdf" }));
  await user.click(screen.getByRole("radio", { name: /Everything/ }));
  await user.click(screen.getByRole("button", { name: "Start session" }));

  expect(api.createSession).toHaveBeenCalledWith(["s1"], "ready");
});

test("choosing exam prep starts a session with no intro questions (issue #18)", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession({ focus: "exam" }));
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({ ok: true, session: baseSession({ currentQuestion: mcQuestion() }) });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  expect(screen.getByRole("radio", { name: /Still learning it/ })).toBeChecked();
  await user.click(screen.getByRole("radio", { name: /Already learned it/ }));
  await user.click(screen.getByRole("button", { name: "Start session" }));

  expect(api.createSession).toHaveBeenCalledWith(["s1"], "ready", { focus: "exam" });
});

test("choosing a longer session asks for that many questions, and the choice is remembered (issue #24)", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession).mockResolvedValue(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({ ok: true, session: baseSession({ currentQuestion: mcQuestion() }) });
  const { unmount } = render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  const length = screen.getByRole("combobox", { name: "Questions per session" });
  expect(length).toHaveValue("12");
  await user.selectOptions(length, "30");
  await user.click(screen.getByRole("button", { name: "Start session" }));
  expect(api.createSession).toHaveBeenCalledWith(["s1"], "ready", { size: 30 });
  unmount();

  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);
  expect(screen.getByRole("combobox", { name: "Questions per session" })).toHaveValue("30");
});

test("Review ahead keeps the chosen length", async () => {
  const user = userEvent.setup();
  vi.mocked(api.createSession)
    .mockRejectedValueOnce(Object.assign(new Error("You're all caught up."), { nothingDue: true }))
    .mockResolvedValueOnce(baseSession());
  vi.mocked(api.generateNextReadyQuestion).mockResolvedValue({ ok: true, session: baseSession({ currentQuestion: mcQuestion() }) });
  render(<StudyFlow subjects={SUBJECTS} initialSubjectId="s1" onExit={() => {}} />);

  await user.selectOptions(screen.getByRole("combobox", { name: "Questions per session" }), "5");
  await user.click(screen.getByRole("button", { name: "Start session" }));
  await user.click(await screen.findByRole("button", { name: "Review ahead anyway" }));
  expect(api.createSession).toHaveBeenLastCalledWith(["s1"], "ready", { reviewAhead: true, size: 5 });
});
