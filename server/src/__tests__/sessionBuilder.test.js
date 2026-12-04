import { test } from "node:test";
import assert from "node:assert/strict";
import { addPlannedTopics, recordTopicReview, markBankGenerated } from "../topics.js";
import { buildSessionTopicIds, repeatTopicsToSize, shuffleWithinGroups, MAX_SESSION_TOPICS } from "../sessionBuilder.js";
import { makeTempDir } from "../testHelpers/tempDir.js";

async function scratchDir() {
  return makeTempDir("athena-session-builder-");
}

test("buildSessionTopicIds returns nothing for an empty subject list", async () => {
  const dir = await scratchDir();
  assert.deepEqual(await buildSessionTopicIds(dir, []), []);
});

test("buildSessionTopicIds returns nothing when a subject has no topics", async () => {
  const dir = await scratchDir();
  assert.deepEqual(await buildSessionTopicIds(dir, ["subject-1"]), []);
});

test("buildSessionTopicIds returns a single subject's due topics, newly-seeded topics included (always due)", async () => {
  const dir = await scratchDir();
  const added = await addPlannedTopics(dir, "subject-1", ["A", "B", "C"]);
  const topicIds = await buildSessionTopicIds(dir, ["subject-1"]);
  assert.deepEqual(topicIds.sort(), added.map((t) => t.id).sort());
});

test("buildSessionTopicIds excludes a topic reviewed as 'good' (no longer due)", async () => {
  const dir = await scratchDir();
  const [a, b] = await addPlannedTopics(dir, "subject-1", ["A", "B"]);
  await recordTopicReview(dir, a.id, "good");
  const topicIds = await buildSessionTopicIds(dir, ["subject-1"]);
  assert.deepEqual(topicIds, [b.id]);
});

test("buildSessionTopicIds interleaves round-robin across multiple subjects", async () => {
  const dir = await scratchDir();
  const s1 = await addPlannedTopics(dir, "subject-1", ["A1", "A2", "A3"]);
  const s2 = await addPlannedTopics(dir, "subject-2", ["B1", "B2"]);
  const topicIds = await buildSessionTopicIds(dir, ["subject-1", "subject-2"]);
  // One from each subject per pass: s1[0], s2[0], s1[1], s2[1], s1[2]
  // (subject-2 runs out after its 2 topics, subject-1 keeps contributing).
  assert.deepEqual(topicIds, [s1[0].id, s2[0].id, s1[1].id, s2[1].id, s1[2].id]);
});

test("buildSessionTopicIds caps at the given limit", async () => {
  const dir = await scratchDir();
  const s1 = await addPlannedTopics(dir, "subject-1", ["A1", "A2", "A3"]);
  const topicIds = await buildSessionTopicIds(dir, ["subject-1"], { limit: 2 });
  assert.deepEqual(topicIds, [s1[0].id, s1[1].id]);
});

test("buildSessionTopicIds defaults to MAX_SESSION_TOPICS, not unbounded", async () => {
  const dir = await scratchDir();
  const names = Array.from({ length: MAX_SESSION_TOPICS + 5 }, (_, i) => `Topic ${i}`);
  await addPlannedTopics(dir, "subject-1", names);
  const topicIds = await buildSessionTopicIds(dir, ["subject-1"]);
  assert.equal(topicIds.length, MAX_SESSION_TOPICS);
});

test("buildSessionTopicIds de-duplicates a repeated subject id in the input", async () => {
  const dir = await scratchDir();
  const s1 = await addPlannedTopics(dir, "subject-1", ["A1", "A2"]);
  const topicIds = await buildSessionTopicIds(dir, ["subject-1", "subject-1"]);
  assert.deepEqual(topicIds.sort(), s1.map((t) => t.id).sort());
});

test("buildSessionTopicIds with reviewAhead includes not-yet-due topics, soonest-due first", async () => {
  const dir = await scratchDir();
  const [a, b] = await addPlannedTopics(dir, "subject-1", ["A", "B"]);
  await recordTopicReview(dir, a.id, "easy");
  await recordTopicReview(dir, b.id, "hard");
  assert.deepEqual(await buildSessionTopicIds(dir, ["subject-1"]), [], "nothing due without reviewAhead");
  // "hard" schedules sooner than "easy".
  assert.deepEqual(await buildSessionTopicIds(dir, ["subject-1"], { reviewAhead: true }), [b.id, a.id]);
});

test("preferBanked (Ready mode) puts topics that already have questions first, keeping due order (issue #10)", async () => {
  const dir = await makeTempDir("athena-prefer-banked-");
  const [a, b, c] = await addPlannedTopics(dir, "s1", ["A", "B", "C"]);
  await markBankGenerated(dir, [c.id]);
  assert.deepEqual(await buildSessionTopicIds(dir, ["s1"], { preferBanked: true }), [c.id, a.id, b.id]);
  assert.deepEqual(await buildSessionTopicIds(dir, ["s1"]), [a.id, b.id, c.id], "Live: plain due order");
});

test("repeatTopicsToSize goes round the topics again, up to a few questions each (issue #26)", () => {
  assert.deepEqual(repeatTopicsToSize(["a", "b", "c"], 5), ["a", "b", "c", "a", "b"]);
  assert.equal(repeatTopicsToSize(["a", "b"], 50).length, 8);
  assert.deepEqual(repeatTopicsToSize(["a", "b", "c"], 2), ["a", "b", "c"]);
  assert.deepEqual(repeatTopicsToSize([], 5), []);
});

test("shuffleWithinGroups reorders topics but keeps each group's places (issue #29)", () => {
  const ids = ["a1", "b1", "a2", "b2", "a3"];
  const shuffled = shuffleWithinGroups(ids, (id) => id[0], () => 0);
  assert.notDeepEqual(shuffled, ids);
  assert.deepEqual([...shuffled].sort(), [...ids].sort());
  assert.deepEqual(shuffled.map((id) => id[0]), ids.map((id) => id[0]));
});
