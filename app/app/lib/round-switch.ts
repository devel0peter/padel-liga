// The round switch's wording and small rules for the Csoportok page (#35,
// spec 10, D107). Pure, so every rule is unit tested; the D1 side is
// round-switch.server.ts.

import type { LeaveReason, MoveReason } from "@padel-liga/rules";

import { withArticle } from "./groups";

/** Why a pair of the ending phase is not in the next phase's draft (packages/rules leaveReason). */
export type { LeaveReason, MoveReason };

export const MOVE_REASON_LABELS: Record<MoveReason, string | null> = {
  promoted: null,
  relegated: null,
  stayed: null,
  extra_promoted: "Pótfeljutás",
  shifted_for_new_pair: "Új pár miatti átsorolás",
  new: null,
};

export function moveTone(reason: MoveReason): "up" | "down" | "stay" | "new" {
  if (reason === "promoted" || reason === "extra_promoted") return "up";
  if (reason === "relegated" || reason === "shifted_for_new_pair") return "down";
  if (reason === "new") return "new";
  return "stay";
}

export function switchBalance(counts: { staying: number; leaving: number; incoming: number }) {
  return {
    staying: counts.staying,
    before: counts.staying + counts.leaving,
    leaving: counts.leaving,
    incoming: counts.incoming,
    total: counts.staying + counts.incoming,
  };
}

export function switchRuleLabel(fast: boolean): string {
  return fast ? "2 fel / 2 le (gyors kalibrálás)" : "1 fel / 1 le";
}

export const LEAVE_REASONS: Record<LeaveReason, string> = {
  withdrawn: "visszalépett a kör közben",
  strikes: "3 fekete pont",
  // A player opted out on Ligáim before the deadline (#395).
  opted_out: "nem folytatja",
  dissolved: "a pár megszűnt",
  taken_out: "kivetted a szezonból",
};

/** Where a pair of the draft comes from: its group and place in the ending phase's table, or a new pair. */
export type Origin = { kind: "continuing"; group: number; place: number } | { kind: "new" };

/** The move a draft pair makes: up, down, stays, or new. */
export function movement(origin: Origin, to: number): "up" | "down" | "stay" | "new" {
  if (origin.kind === "new") return "new";
  return to < origin.group ? "up" : to > origin.group ? "down" : "stay";
}

// A pair formed by a permanent partner change (#403): "Partnercsere: <távozó>
// helyett <új partner>", on the draft and the preview; null for any other.
export function changeText(change: { leaving: string; partner: string } | undefined): string | null {
  return change ? `Partnercsere: ${change.leaving} helyett ${change.partner}` : null;
}

// "3. csoport, 1. hely", or "Új pár".
export function originText(origin: Origin): string {
  return origin.kind === "new" ? "Új pár" : `${origin.group}. csoport, ${origin.place}. hely`;
}

// The page's line before the draft exists.
export function waitingText(state: "running" | "resolving", endingPhase: number): string {
  return state === "running"
    ? `A tervezet ${withArticle(endingPhase)} kör határideje után, hétfőn reggel készül el.`
    : `${withArticle(endingPhase).replace(/^a/, "A")} kör le nem játszott meccseit még rendezzük (hétfő 6:00-tól). Utána készül el a tervezet.`;
}

/**
 * The round Csoportok shows: the one asked for (`?phase=`), else the newest
 * round with groups, or the round after it once that one's deadline has
 * passed (its draft, or why there is none yet); round 1 when there are no
 * groups.
 */
export function shownPhase(
  phases: readonly { number: number; deadline: Date }[],
  withGroups: readonly { phase: number; published: boolean }[],
  requested: number | null,
  now: Date,
): number {
  if (requested !== null && phases.some((p) => p.number === requested)) return requested;
  const latest = withGroups.at(-1);
  if (!latest) return 1;
  const deadline = phases.find((p) => p.number === latest.phase)?.deadline;
  const hasNext = phases.some((p) => p.number === latest.phase + 1);
  return latest.published && hasNext && deadline && deadline < now ? latest.phase + 1 : latest.phase;
}

// The next round's preview on Csoportok (#363, D163).
export const PREVIEW_TITLE = "Előzetes beosztás: ha most érne véget a kör";

export function previewText(nextPhase: number, endingPhase: number): string {
  return `${withArticle(nextPhase).replace(/^a/, "A")} kör csoportjai, ha ${withArticle(endingPhase)} kör most érne véget: a le nem játszott meccsek azzal az eredménnyel számítanak, amit most a határidő adna nekik. Minden eredménnyel változik a határidőig; az igazi tervezet a határidő utáni reggel készül el.`;
}

export function undecidedText(count: number): string {
  return count === 0 ? "Minden meccs eldőlt." : `${count} meccs még nem dőlt el, ezek eredménye még változtathat rajta.`;
}

export const DISPUTES_BLOCK = "Közzététel előtt döntsd el ezeket:";
export const DISPUTES_FIRST = "Előbb döntsd el a vitatott eredményeket és a meg nem jelenés bejelentéseket.";
export const BLOCKER_KINDS = { disputed: "vitatott eredmény", no_show: "meg nem jelenés bejelentése" } as const;
export const RECOMPUTE_HINT = "Az újraszámolás a mostani eredményekből készül, az áthelyezéseid ilyenkor elvesznek.";
export const OUTDATED_DRAFT = "Az eredmények vagy a párok változtak a tervezet óta. Előbb számold újra a tervezetet.";
export const NOT_READY = "A kör még nem zárult le, a tervezet még nem készíthető el.";
export const NOTHING_TO_DRAFT = "Nincs pár a következő körre.";
export const LAST_PHASE = "Ez a szezon utolsó köre: a következő szezon beosztása később jön.";
