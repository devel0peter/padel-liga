import { SETS_TO_SIX } from "@padel-liga/rules";
import { describe, expect, it } from "vitest";

import { groupsPublished } from "./email/templates";
import { groupsPublishedMessage } from "./notifications";
import {
  formatPreviousRoundEmail,
  formatPreviousRoundNotice,
  previousRoundSummaries,
  type PreviousGroupInput,
} from "./round-summary";

const played = (sets: [number, number][]) => ({ kind: "played" as const, score: { sets } });

const groupOf4: PreviousGroupInput = {
  number: 3,
  setGames: 4,
  pairs: [
    { pairId: 1, playerIds: ["a1", "a2"], elo: 1400 },
    { pairId: 2, playerIds: ["b1", "b2"], elo: 1380 },
    { pairId: 3, playerIds: ["c1", "c2"], elo: 1350 },
    { pairId: 4, playerIds: ["d1", "d2"], elo: 1300 },
  ],
  matches: [
    // Pair 1 beats 2, 3, 4 (3/3) -> 1st
    { a: 1, b: 2, outcome: played([[4, 2], [4, 1]]) },
    { a: 1, b: 3, outcome: played([[4, 0], [4, 1]]) },
    { a: 1, b: 4, outcome: played([[4, 1], [4, 2]]) },
    // Pair 2 beats 3, 4 (2/3) -> 2nd
    { a: 2, b: 3, outcome: played([[4, 2], [4, 2]]) },
    { a: 2, b: 4, outcome: played([[4, 1], [4, 2]]) },
    // Pair 3 beats 4 (1/3) -> 3rd; Pair 4 -> 4th (0/3)
    { a: 3, b: 4, outcome: played([[4, 2], [4, 2]]) },
  ],
};

describe("previousRoundSummaries (#452)", () => {
  it("computes up, stay, and down movements with standings, Elo change, and own strikes only", () => {
    const summaries = previousRoundSummaries({
      previousPhase: 1,
      previousGroups: [groupOf4],
      newGroups: [
        { number: 2, pairs: [{ pairId: 2, playerIds: ["b1", "b2"] }] }, // up: 3 -> 2
        { number: 3, pairs: [{ pairId: 3, playerIds: ["c1", "c2"] }] }, // stay: 3 -> 3
        { number: 4, pairs: [{ pairId: 4, playerIds: ["d1", "d2"] }] }, // down: 3 -> 4
      ],
      eloChanges: [
        { userId: "b1", matchId: 1, ratingBefore: 1380, ratingAfter: 1372.5, delta: -7.5, at: 100 },
        { userId: "b1", matchId: 4, ratingBefore: 1372.5, ratingAfter: 1386.2, delta: 13.7, at: 200 },
        { userId: "b1", matchId: 5, ratingBefore: 1386.2, ratingAfter: 1398.4, delta: 12.2, at: 300 },
        { userId: "b2", matchId: 1, ratingBefore: 1380, ratingAfter: 1390, delta: 10, at: 100 },
        { userId: "c1", matchId: 2, ratingBefore: 1350, ratingAfter: 1341.5, delta: -8.5, at: 150 },
        { userId: "d1", matchId: 3, ratingBefore: 1300, ratingAfter: 1275.3, delta: -24.7, at: 150 },
      ],
      liveStrikes: new Map([
        ["b1", 1], // b1 has 1 strike, partner b2 has 0
        ["d1", 2],
      ]),
    });

    // b1: 2nd in group 3 -> promoted to group 2, 1 strike
    const b1 = summaries.get("b1")!;
    expect(b1).toEqual({
      previousPhase: 1,
      previousGroup: 3,
      newGroup: 2,
      place: 2,
      matches: 3,
      wins: 2,
      setDiff: 2, // 4 won - 2 lost
      gameDiff: 4, // (2+1+4+4+4+4)=19 won vs (4+4+2+2+1+2)=15 lost -> +4
      movement: "up",
      elo: { before: 1380, after: 1398.4, delta: 18.4 },
      strikes: 1,
    });
    expect(formatPreviousRoundEmail(b1)).toBe(
      [
        "Az 1. kör összefoglalója:",
        "A 3. csoportban 2. lettetek (2/3 győzelem, szettkülönbség +2, játékkülönbség +4) – feljutottatok a 2. csoportba.",
        "Élő-pontod: 1380 → 1398,4 (+18,4).",
        "Fekete pontod: 1.",
      ].join("\n"),
    );

    // b2: same pair, but 0 strikes -> no strike line (never shows b1's strike)
    const b2 = summaries.get("b2")!;
    expect(b2.strikes).toBe(0);
    expect(formatPreviousRoundEmail(b2)).not.toContain("Fekete pont");

    // c1: stayed in group 3
    const c1 = summaries.get("c1")!;
    expect(c1.movement).toBe("stay");
    expect(formatPreviousRoundEmail(c1)).toContain("maradtok a 3. csoportban");
    expect(formatPreviousRoundEmail(c1)).toContain("Élő-pontod: 1350 → 1341,5 (-8,5).");

    // d1: relegated to group 4
    const d1 = summaries.get("d1")!;
    expect(d1.movement).toBe("down");
    expect(formatPreviousRoundEmail(d1)).toContain("kiestetek a 4. csoportba");
    expect(formatPreviousRoundEmail(d1)).toContain("Fekete pontod: 2.");
  });

  it("handles a group of 3 (2 matches played)", () => {
    const groupOf3: PreviousGroupInput = {
      number: 2,
      setGames: SETS_TO_SIX,
      pairs: [
        { pairId: 10, playerIds: ["x1", "x2"], elo: 1200 },
        { pairId: 11, playerIds: ["y1", "y2"], elo: 1200 },
        { pairId: 12, playerIds: ["z1", "z2"], elo: 1200 },
      ],
      matches: [
        { a: 10, b: 11, outcome: played([[6, 3], [6, 4]]) },
        { a: 10, b: 12, outcome: played([[6, 2], [6, 1]]) },
        { a: 11, b: 12, outcome: played([[6, 4], [6, 3]]) },
      ],
    };
    const summaries = previousRoundSummaries({
      previousPhase: 2,
      previousGroups: [groupOf3],
      newGroups: [{ number: 1, pairs: [{ pairId: 10, playerIds: ["x1", "x2"] }] }],
      eloChanges: [{ userId: "x1", matchId: 1, ratingBefore: 1200, ratingAfter: 1222.5, delta: 22.5, at: 1 }],
    });
    const x1 = summaries.get("x1")!;
    expect(x1).toMatchObject({ previousPhase: 2, previousGroup: 2, newGroup: 1, place: 1, matches: 2, wins: 2, setDiff: 4, gameDiff: 14, movement: "up" });
    expect(formatPreviousRoundEmail(x1)).toContain("A 2. kör összefoglalója:");
    expect(formatPreviousRoundEmail(x1)).toContain("2/2 győzelem");
    expect(formatPreviousRoundEmail(x1)).toContain("feljutottatok az 1. csoportba");
  });

  it("handles a pair with walkovers and no rated matches (falls back to current Elo with 0 change)", () => {
    const group: PreviousGroupInput = {
      number: 1,
      setGames: 4,
      pairs: [
        { pairId: 1, playerIds: ["w1", "w2"], elo: 1400 },
        { pairId: 2, playerIds: ["l1", "l2"], elo: 1400 },
        { pairId: 3, playerIds: ["m1", "m2"], elo: 1400 },
      ],
      matches: [
        { a: 1, b: 2, outcome: { kind: "walkover", winner: "a" } },
        { a: 1, b: 3, outcome: { kind: "unplayed" } },
        { a: 2, b: 3, outcome: { kind: "both-inactive" } },
      ],
    };
    const summaries = previousRoundSummaries({
      previousPhase: 1,
      previousGroups: [group],
      newGroups: [{ number: 1, pairs: [{ pairId: 1, playerIds: ["w1", "w2"] }] }],
      eloChanges: [],
      currentElos: new Map([["w1", 1400]]),
    });
    const w1 = summaries.get("w1")!;
    // Walkover counts (1/1, +2 sets, +8 games); unplayed does not count in matches.
    expect(w1).toMatchObject({ matches: 1, wins: 1, setDiff: 2, gameDiff: 8, movement: "stay", elo: { before: 1400, after: 1400, delta: 0 } });
    expect(formatPreviousRoundEmail(w1)).toContain("Élő-pontod: 1400 → 1400 (0).");
  });

  it("handles a permanent partner change and a brand-new pair", () => {
    const summaries = previousRoundSummaries({
      previousPhase: 1,
      previousGroups: [groupOf4],
      newGroups: [
        // a1 kept the spot with new partner q1 (who didn't play in round 1)
        { number: 2, pairs: [{ pairId: 99, playerIds: ["a1", "q1"] }] },
        // Brand-new pair n1/n2
        { number: 4, pairs: [{ pairId: 100, playerIds: ["n1", "n2"] }] },
      ],
      eloChanges: [{ userId: "a1", matchId: 1, ratingBefore: 1400, ratingAfter: 1430, delta: 30, at: 1 }],
    });
    // Staying player a1 gets their old pair's summary (1st in group 3 -> promoted to group 2).
    expect(summaries.get("a1")).toMatchObject({ previousGroup: 3, newGroup: 2, place: 1, movement: "up" });
    // New partner q1 and brand-new pair n1/n2 have no previous round -> undefined.
    expect(summaries.has("q1")).toBe(false);
    expect(summaries.has("n1")).toBe(false);
    expect(summaries.has("n2")).toBe(false);
  });

  it("omits withdrawn pairs from the previous round even if they re-enter", () => {
    const withWithdrawn: PreviousGroupInput = {
      ...groupOf4,
      pairs: groupOf4.pairs.map((p) => (p.pairId === 4 ? { ...p, withdrawn: true } : p)),
    };
    const summaries = previousRoundSummaries({
      previousPhase: 1,
      previousGroups: [withWithdrawn],
      newGroups: [{ number: 3, pairs: [{ pairId: 4, playerIds: ["d1", "d2"] }] }],
      eloChanges: [],
    });
    expect(summaries.has("d1")).toBe(false);
    expect(summaries.has("d2")).toBe(false);
  });
});

describe("groupsPublished email and push/in-app integration (#452)", () => {
  const baseEmail = {
    to: "Anna",
    partnerName: "Béla",
    league: "Padelpárbaj Győr",
    season: "2026/27 tél",
    phase: 2,
    group: 2,
    weeks: [{ week: 1, range: "dec. 7–13.", opponents: ["Cili", "Dénes"] as [string, string] }],
    deadline: new Date("2026-12-27T22:59:00Z"),
  };

  it("starts the round 2+ email with the previous-round summary, before the new group and schedule", () => {
    const email = groupsPublished({
      ...baseEmail,
      previousRound: {
        previousPhase: 1,
        previousGroup: 3,
        newGroup: 2,
        place: 2,
        matches: 3,
        wins: 2,
        setDiff: 2,
        gameDiff: 5,
        movement: "up",
        elo: { before: 1400, after: 1418.4, delta: 18.4 },
        strikes: 1,
      },
    });
    const summaryIdx = email.text.indexOf("Az 1. kör összefoglalója:");
    const newGroupIdx = email.text.indexOf("Kész a 2. kör csoportbeosztása");
    expect(summaryIdx).toBeGreaterThan(0);
    expect(summaryIdx).toBeLessThan(newGroupIdx);
    expect(email.text).toContain("A 3. csoportban 2. lettetek (2/3 győzelem, szettkülönbség +2, játékkülönbség +5) – feljutottatok a 2. csoportba.");
    expect(email.text).toContain("Élő-pontod: 1400 → 1418,4 (+18,4).");
    expect(email.text).toContain("Fekete pontod: 1.");
  });

  it("leaves round 1 / new-pair emails unchanged when previousRound is omitted", () => {
    const email = groupsPublished({ ...baseEmail, phase: 1 });
    expect(email.text).not.toContain("összefoglalója");
    expect(email.text).toContain("Szia Anna!\n\nKész az 1. kör csoportbeosztása");
  });

  it("adds one short line without names to the push/in-app body when previousRound is given", () => {
    const notice = formatPreviousRoundNotice({ previousGroup: 3, newGroup: 2, place: 2, movement: "up" });
    expect(notice).toBe("A 3. csoportban 2. lettetek, feljutottatok a 2. csoportba.");

    const msg = groupsPublishedMessage({
      league: "Padelpárbaj Győr",
      season: "2026/27 tél",
      phase: 2,
      group: 2,
      deadline: new Date("2026-12-27T22:59:00Z"),
      previousRound: { previousGroup: 3, newGroup: 2, place: 2, movement: "up" },
    });
    expect(msg.body).toBe(
      "A 3. csoportban 2. lettetek, feljutottatok a 2. csoportba.\n2. kör, 2026/27 tél, Padelpárbaj Győr. Határidő: dec. 27., vasárnap 23:59.",
    );
  });
});
