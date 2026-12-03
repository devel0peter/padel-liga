// In-app notifications and web push: which kinds exist, who gets them, and
// their Hungarian text. Pure; storage and sending are in
// notifications.server.ts, encryption in push/webpush.ts.

import type { SetGames } from "@padel-liga/rules";

import type { Actor } from "./auth/permissions";
import type { MessageKind } from "./email/budget";
import { formatDeadline, formatShortDate, formatWeekdayDate } from "./format";
import { withArticle } from "./groups";
import { walkoverScoreTo } from "./results";

// "Az 1." / "A 2.": the article and number, starting a sentence.
const capitalArticle = (n: number) => withArticle(n).replace(/^a/, "A");
import { PAIR_SECTION_PATH } from "./pairs";
import { formatPreviousRoundNotice, type PreviousRoundSummary } from "./round-summary";
import { WAITING_START } from "./season-entries";

// The kinds a user can switch off on the profile page. "test" (the profile's
// "Próba" button) is always on.
export const NOTIFICATION_KINDS = {
  result_disputed: {
    label: "Vitatott eredmény",
    description: "Ha egy pár vitatja a ligád egy meccsének eredményét, és te döntesz róla.",
  },
  no_show_reported: {
    label: "Nem jöttek el",
    description: "Ha egy pár jelzi, hogy az ellenfele nem jött el a ligád egy meccsére, és te döntesz róla.",
  },
  partner_change_waiting: {
    label: "Partnercsere jóváhagyásra vár",
    description: "Ha a ligádban egy állandó partnercserét az új partner elfogadott, és te hagyod jóvá vagy utasítod el.",
  },
  round_draft_ready: {
    label: "Körváltás tervezete",
    description: "Ha elkészült a következő kör csoportbeosztásának tervezete, és átnézheted, közzéteheted.",
  },
  new_signup: {
    label: "Új jelentkező",
    description: "Ha új játékos csatlakozik a ligádhoz, párt keres, új pár alakul, vagy egy pár benevez.",
  },
} as const;

export type NotificationKind = keyof typeof NOTIFICATION_KINDS;
// Player notifications have no per-kind switch (#115): the channels, and for
// push one switch per topic (KIND_TOPIC, #349).
export type PlayerKind =
  | "season_entry_decision"
  | "groups_published"
  | "pair_intro"
  // Scheduling (#26, spec 13). Instant: also by email.
  | "match_proposal"
  | "match_agreed_time"
  // Daily-digest items (#31 builds the digest email from these): in the app
  // and by push only for now.
  | "match_scheduled"
  | "match_declined"
  | "match_cancelled"
  // Reminders (#31): digest items, except "holnap meccs", which is instant.
  | "match_no_proposal"
  | "match_week_end"
  | "match_deadline_soon"
  | "match_tomorrow"
  // Result reminder (#430) and Sunday 18:00 / Monday 08:00 nudges (#454):
  // in-app, push (Emlékeztetők) and standalone email.
  | "match_result_reminder"
  | "match_result_nudge_sun"
  | "match_result_nudge_mon"
  // Results (#28): waiting for confirmation is instant (also by email); a
  // confirmed or auto-accepted result and an organizer's decision (#29) are
  // digest items.
  | "match_result"
  | "match_result_confirmed"
  | "match_decided"
  // A dispute (#178): the recording pair is told at once, in the app and by
  // push, not in the digest (D83). The organizers' kind is `result_disputed`.
  | "match_result_disputed"
  // A pair withdrawn mid-phase (#34): to its players and the group's other
  // pairs, in the app and by push only, never by email.
  | "pair_withdrawn"
  // "Nem folytatom" and "Mégis folytatom" on Ligáim (#395): to the partner of
  // the player who pressed it, in the app and by push only, never by email.
  | "pair_opt_out"
  // A strike (#294, spec 13), with the count; from the 3rd on that the pair
  // leaves at the end of the phase. In the app and by push; the 2nd also
  // sends the warning email (strike_warning). Not a digest item: that email
  // is its own.
  | "strike"
  // A temporary substitute (#400, D175): a player marked as not playing a
  // match, or the mark taken back; to the match's other three players, in
  // the app and by push only, never by email.
  | "absence_marked"
  // No-shows (#33, D108): the organizer's decision on a report, to both
  // pairs, in the app and by push only, never by email. The organizers' kind
  // is `no_show_reported`; the strike's notice is its own kind.
  | "no_show_confirmed"
  | "no_show_rejected"
  // A league's first season reached its minimum entries (D124, #335): every
  // entered player, in the app and by push, plus one email (season_start).
  | "season_start"
  // The organizer extended the running round (#356, D151): every player of
  // the round, in the app and by push, plus one email (round_extended).
  | "round_extended"
  // A permanent partner change (#402, D178), in the app and by push: the
  // new partner is asked (plus one email), the starter hears the answer, the
  // leaving player that it is final (plus one email), all three about an
  // organizer's undo, the new partner about a request taken back.
  | "partner_change";

// --- Push topics (#349, D159) ------------------------------------------------
// A player chooses by topic which pushes they get, on the profile under the
// push switch; all on by default. Like a channel, a topic is stored (a
// notification_opt_outs row "topic:<topic>") only once switched off, so it
// holds on every device. Topics decide only the push: emails follow the
// email switch alone, and the in-app list keeps everything.

export const PUSH_TOPICS = {
  scheduling: {
    label: "Időpont-egyeztetés",
    description: "Ha időpontot ajánlanak vagy rögzítenek nektek, és ha elfogadják, nem erősítik meg vagy lemondják.",
  },
  reminders: {
    label: "Emlékeztetők",
    description: "Ha még nincs időpont-ajánlat, véget ér a hét, közeleg a határidő, holnap meccsetek van, vagy még hiányzik az eredmény.",
  },
  results: {
    label: "Eredmények",
    description: "Ha eredményt kell megerősítened, és ha egy eredmény végleges, a szervező döntött, vagy vitatják.",
  },
  season: {
    label: "Csoport és szezon",
    description: "Nevezés, a szezon kezdete, az új csoportod, a párod, egy visszalépett pár a csoportodban, a kör hosszabbítása.",
  },
  absences: {
    label: "Helyettesek és mulasztások",
    description: "Ha helyettes játszik valaki helyett a meccseden, döntés egy „nem jöttek el” bejelentésről, fekete pontok.",
  },
} as const;

export type PushTopic = keyof typeof PUSH_TOPICS;

// Every player kind in exactly one topic: a new kind without one doesn't
// compile, and notifications.test.ts checks every stored kind too.
export const KIND_TOPIC: Readonly<Record<PlayerKind, PushTopic>> = {
  match_proposal: "scheduling",
  match_agreed_time: "scheduling",
  match_scheduled: "scheduling",
  match_declined: "scheduling",
  match_cancelled: "scheduling",
  match_no_proposal: "reminders",
  match_week_end: "reminders",
  match_deadline_soon: "reminders",
  match_tomorrow: "reminders",
  match_result_reminder: "reminders",
  match_result_nudge_sun: "reminders",
  match_result_nudge_mon: "reminders",
  match_result: "results",
  match_result_confirmed: "results",
  match_decided: "results",
  match_result_disputed: "results",
  season_entry_decision: "season",
  season_start: "season",
  groups_published: "season",
  pair_intro: "season",
  pair_withdrawn: "season",
  pair_opt_out: "season",
  round_extended: "season",
  partner_change: "season",
  absence_marked: "absences",
  no_show_confirmed: "absences",
  no_show_rejected: "absences",
  strike: "absences",
};

export function isPushTopic(value: unknown): value is PushTopic {
  return typeof value === "string" && Object.hasOwn(PUSH_TOPICS, value);
}

// The opt-out row of a topic; no notification kind has a colon.
export const topicKey = (topic: PushTopic) => `topic:${topic}` as const;

export function topicEnabled(disabled: ReadonlySet<string>, topic: PushTopic): boolean {
  return !disabled.has(topicKey(topic));
}

// The topic of a stored kind; null for the organizers' kinds (their own
// switches) and the profile's "Próba".
export function topicOf(kind: StoredKind): PushTopic | null {
  return Object.hasOwn(KIND_TOPIC, kind) ? KIND_TOPIC[kind as PlayerKind] : null;
}

// Whether a notification of this kind is pushed to this user: the push
// switch on, and the kind's topic on (#349). The one rule every push path
// applies (notifications.server.ts).
export function pushWanted(disabled: ReadonlySet<string>, kind: StoredKind): boolean {
  const topic = topicOf(kind);
  return channelEnabled(disabled, "push") && (topic === null || topicEnabled(disabled, topic));
}

// The kinds the daily digest email (#31) collects; push sends them one by one.
// The digest is built from this list alone, so a kind added here is in it.
export const DIGEST_KINDS: readonly PlayerKind[] = [
  "match_scheduled",
  "match_declined",
  "match_cancelled",
  "match_no_proposal",
  "match_week_end",
  "match_deadline_soon",
  "match_result_confirmed",
  "match_decided",
];
export type StoredKind = NotificationKind | PlayerKind | "test";

export function isNotificationKind(value: unknown): value is NotificationKind {
  return typeof value === "string" && Object.hasOwn(NOTIFICATION_KINDS, value);
}

// The kinds that can reach this user, so the profile only offers those.
export function kindsFor(actor: Pick<Actor, "platformRole" | "leagues">): NotificationKind[] {
  if (actor.platformRole !== "superadmin" && actor.leagues.length === 0) return [];
  return ["result_disputed", "no_show_reported", "partner_change_waiting", "round_draft_ready", "new_signup"];
}

// No row means on: a setting is stored only once someone changes it.
export function isEnabled(disabled: ReadonlySet<string>, kind: StoredKind): boolean {
  return kind === "test" || !disabled.has(kind);
}

// --- Channels (#115) --------------------------------------------------------
// Every user chooses on the profile whether notifications also come by email,
// by push, or both. Both are on by default: like a kind, a channel is stored
// (a notification_opt_outs row) only once it is switched off. The in-app list
// (/notifications) always gets every notification.

export const CHANNELS = {
  email: {
    label: "E-mail",
    description: "Levélben is megkapod az értesítéseket. A belépési kódot mindig elküldjük.",
  },
  push: {
    label: "Push értesítés",
    description: "A telefonod vagy a géped is szól, akkor is, ha nincs nyitva az oldal.",
  },
} as const;

export type Channel = keyof typeof CHANNELS;

// The opt-out row of a channel; no notification kind has a colon.
export const channelKey = (channel: Channel) => `channel:${channel}` as const;

export function isChannel(value: unknown): value is Channel {
  return typeof value === "string" && Object.hasOwn(CHANNELS, value);
}

export function channelEnabled(disabled: ReadonlySet<string>, channel: Channel): boolean {
  return !disabled.has(channelKey(channel));
}

// "Nem kérek tippeket" (#444): stored with the other per-account switches;
// present, Kezdőlap offers the account no tip on any device.
export const TIPS_OFF = "tips:off";

export const tipsOff = (disabled: ReadonlySet<string>): boolean => disabled.has(TIPS_OFF);

// Emails that go out whatever the email switch says: only login codes
// (#115; Peter, 2026-10-29; the signup confirmation went with the interest
// list, #334). Every other kind, a new one too, broadcasts included, is
// skipped for an address whose account switched email off.
export const EMAIL_ALWAYS: readonly MessageKind[] = ["login_code"];

export function followsEmailSwitch(kind: MessageKind): boolean {
  return !EMAIL_ALWAYS.includes(kind);
}

export type Message = { title: string; body: string; url: string };

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// The pair's season entry counts (#153): one of them clicked "Nevezünk", or
// the organizer entered them from Párok (#154); or the organizer took them
// out of the season (#154). No names (a lock screen is not a private place).
export function seasonEntryMessage(
  input: {
    league: string;
    season: string;
    // Where the pair starts; null: the next season; startsAt null: a first
    // season still waiting for its minimum entries (D124). Not used for
    // "removed".
    joins: { phase: number; startsAt: Date | null } | null;
  },
  event: "entered" | "entered_by_organizer" | "removed" = "entered",
): Message {
  const where = `${input.season}, ${input.league}.`;
  if (event === "removed")
    return { title: "A szervező kivett titeket a szezonból", body: `${where} Ha kérdésetek van, írjatok neki.`, url: PAIR_SECTION_PATH };
  const start =
    input.joins === null
      ? "A következő szezontól játszotok."
      : input.joins.startsAt === null
        ? WAITING_START
        : `${capitalize(withArticle(input.joins.phase))} körtől játszotok (kezdés: ${formatShortDate(input.joins.startsAt)}).`;
  return {
    title: event === "entered" ? "Beneveztetek" : "A szervező benevezett titeket",
    body: `${where} ${start}`,
    url: PAIR_SECTION_PATH,
  };
}

// The start of a league's first season is fixed (D124, #335): to every
// entered player. The groups come out by the morning of the first day.
export function seasonStartMessage(input: { league: string; season: string; start: Date }): Message {
  return {
    title: "Indul a szezon",
    body: `${input.season}, ${input.league}. Az 1. kör kezdete: ${formatWeekdayDate(input.start)}. A csoportbeosztást legkésőbb aznap reggel megkapjátok.`,
    url: "/home",
  };
}

// The organizer extended the running round (#356, D151): to every player of
// the round, with the new deadline. No names.
export function roundExtendedMessage(input: { league: string; season: string; phase: number; deadline: Date }): Message {
  return {
    title: "Meghosszabbítottuk a kört",
    body: `Meghosszabbítottuk ${withArticle(input.phase)} kört: új határidő ${formatDeadline(input.deadline)}. ${input.season}, ${input.league}.`,
    url: "/home",
  };
}

// A pair withdrawn mid-phase (#34). To its own players, with the
// organizer's reason; to the group's other pairs, no names (a lock screen is
// not a private place) and no reason (it may be about someone's health).
export function pairWithdrawnMessage(
  input: { league: string; season: string; phase: number; group: number; reason: string },
  to: "pair" | "group",
): Message {
  const where = `${input.group}. csoport, ${input.phase}. kör, ${input.season}, ${input.league}.`;
  if (to === "pair")
    return {
      title: "A szervező visszaléptetett titeket a körből",
      body: `${where} A meccseitek nem számítanak, és a szezonból is kikerültetek. Ha újra játszanátok, szóljatok a szervezőnek. Indok: ${input.reason}`,
      url: PAIR_SECTION_PATH,
    };
  return {
    title: "Visszalépett egy pár a csoportodból",
    body: `${where} A meccseik kikerültek a tabellából, a lejátszottak is. A csoport nélkülük folytatja.`,
    url: "/home",
  };
}

// The groups are published (#24): the group and the deadline. The opponents
// are on the home page and in the email. For round 2+ (#452), starts with a
// short line on the previous round's place and movement (no names).
export function groupsPublishedMessage(input: {
  league: string;
  season: string;
  phase: number;
  group: number;
  deadline: Date;
  previousRound?: Pick<PreviousRoundSummary, "previousGroup" | "newGroup" | "place" | "movement">;
}): Message {
  const details = `${input.phase}. kör, ${input.season}, ${input.league}. Határidő: ${formatDeadline(input.deadline)}.`;
  return {
    title: `Itt a csoportod: ${input.group}. csoport`,
    body: input.previousRound ? `${formatPreviousRoundNotice(input.previousRound)}\n${details}` : details,
    url: "/home",
  };
}

// A Szervező paired two registered players who asked for a partner ("Párt
// keresek", D59; Párok, #260). In the app and as a push; the email is
// pairCreated. Párod shows the partner, with address and phone (D121).
export function partnerFoundMessage(league: string): Message {
  return {
    title: "Párt találtunk neked",
    body: `A szervező párba tett valakivel (${league}). A Profil oldalon látod, ki az.`,
    url: PAIR_SECTION_PATH,
  };
}

// --- Scheduling a match (#26, spec 13) ---------------------------------------
// No names (a lock screen is not a private place): the match page shows them.
// Each links to the match page, where the action is.

const matchUrl = (matchId: number) => `/matches/${matchId}`;

// To the other pair: a proposal or counter-proposal arrived (instant).
// `days`: on how many days their ranges are (D144).
export function matchProposalMessage(input: { matchId: number; week: number; counter: boolean; days: number }): Message {
  return {
    title: input.counter ? "Új időpontokat ajánlottak" : "Időpontokat ajánlottak",
    body: `Az ellenfeleitek megírták, mikor érnek rá ${withArticle(input.week)} heti meccsetekre (${input.days} nap). Válasszatok egy időpontot, vagy ajánljatok mást.`,
    url: matchUrl(input.matchId),
  };
}

// To the other pair: an agreed time waits for confirmation (instant).
// It becomes fixed by itself at `fixesAt` unless they say otherwise (D148).
export function matchAgreedTimeMessage(input: { matchId: number; slot: Date; fixesAt: Date }): Message {
  return {
    title: "Megbeszélt időpont",
    body: `Az ellenfeletek rögzítette a megbeszélt időpontot: ${formatDeadline(input.slot)}. Fix lesz ${formatDeadline(input.fixesAt)}-kor, ha nem jelzitek, hogy nem így beszéltétek.`,
    url: matchUrl(input.matchId),
  };
}

// To the pair that proposed or recorded: the match is scheduled (digest item).
// `auto`: to both pairs, the agreed time became fixed by itself (D148).
export function matchScheduledMessage(input: { matchId: number; slot: Date; confirmed: boolean; auto?: boolean }): Message {
  return {
    title: "Lefixálva a meccsetek",
    body: input.auto
      ? `Magától fix lett a megbeszélt időpont: ${formatDeadline(input.slot)}.`
      : `Az ellenfeletek ${input.confirmed ? "megerősítette a megbeszélt időpontot" : "elfogadta az időpontot"}: ${formatDeadline(input.slot)}.`,
    url: matchUrl(input.matchId),
  };
}

// To the pair that recorded an agreed time the other pair declined (digest item).
export function matchDeclinedMessage(input: { matchId: number; slot: Date }): Message {
  return {
    title: "Nem erősítették meg az időpontot",
    body: `Az ellenfeletek szerint nem ${formatDeadline(input.slot)} a meccs. Egyeztessetek újra.`,
    url: matchUrl(input.matchId),
  };
}

// To the other pair: the scheduled slot was cancelled (#27, digest item). A
// late cancellation says the cancelling pair proposes next (spec 6.6).
export function matchCancelledMessage(input: { matchId: number; slot: Date; late: boolean }): Message {
  return {
    title: "Lemondták a meccset",
    body: input.late
      ? `Az ellenfeletek 24 órán belül lemondta a ${formatDeadline(input.slot)} időpontot. Nekik kell új időpontokat ajánlaniuk.`
      : `Az ellenfeletek lemondta a ${formatDeadline(input.slot)} időpontot. Egyeztessetek újra.`,
    url: matchUrl(input.matchId),
  };
}

// --- Results (#28) and organizer decisions (#29, spec 13) --------------------
// No names; the score from the recipient's side ("ti" first).

// To the other pair: a result waits for confirmation (instant).
export function matchResultMessage(input: { matchId: number; score: string }): Message {
  return {
    title: "Erősítsd meg az eredményt",
    body: `Az ellenfeletek rögzítette az eredményt: ${input.score}. Erősítsd meg, vagy jelezd, ha nem így volt. 48 óra múlva magától elfogadjuk.`,
    url: matchUrl(input.matchId),
  };
}

// To both pairs: the result counts (digest item).
export function matchResultConfirmedMessage(input: { matchId: number; score: string; auto: boolean }): Message {
  return {
    title: "Végleges az eredmény",
    body: input.auto ? `48 óra után magától elfogadtuk az eredményt: ${input.score}.` : `Megerősítették az eredményt: ${input.score}.`,
    url: matchUrl(input.matchId),
  };
}

// To the pair that recorded the result: the other pair disputes it (instant,
// #178). No names and no score: the match page has both versions.
export function matchResultDisputedMessage(input: { matchId: number }): Message {
  return {
    title: "Vitatják az eredményt",
    body: "Az ellenfeletek nem ért egyet a rögzített eredménnyel. A szervező dönt, szólunk, ha megvan.",
    url: matchUrl(input.matchId),
  };
}

// A dispute goes to the league's Szervezők and to every Admin, once each
// (#178). All of them open the league's decision page. The player who
// disputed is left out even if they organize: no notice about their own step (#221).
export function disputeRecipients(organizerIds: readonly string[], adminIds: readonly string[], disputedBy: string): string[] {
  return [...new Set([...adminIds, ...organizerIds])].filter((id) => id !== disputedBy);
}

// To the organizers and Admins (app and push, never email). No names: the
// decision page shows both versions.
export function resultDisputedMessage(input: { matchId: number; leagueSlug: string; leagueName: string; week: number }): Message {
  return {
    title: `Vitatott eredmény · ${input.leagueName}`,
    body: `${capitalArticle(input.week)} heti meccsek egyikének eredményét vitatják. A döntés rád vár.`,
    url: `/admin/leagues/${input.leagueSlug}/matches/${input.matchId}/decide`,
  };
}

// --- Temporary substitutes (#400, D175) --------------------------------------

// To the match's other three players when a player is marked as not playing
// (`played`: marked with the result, after the match) or the mark is taken back.
// `substitute`: the new partner of a permanent partner change (#402), named.
export function absenceMarkedMessage(input: { matchId: number; name: string; played?: boolean; withdrawn?: boolean; substitute?: string }): Message {
  if (input.withdrawn) return { title: "Mégsem jön helyettes", body: `Mégis ${input.name} játszik a meccseteken.`, url: matchUrl(input.matchId) };
  return {
    title: "Helyettes a meccseteken",
    body: input.played
      ? `${input.name} helyett helyettes játszott a meccseteken. Az eredménnyel együtt ezt is megerősítitek.`
      : `${input.name} helyett ${input.substitute ?? "helyettes"} játszik a meccseteken.`,
    url: matchUrl(input.matchId),
  };
}

// To the league's Szervezők and the Admins (app and push, never email): an
// accepted permanent partner change waits for them (#416). No names: Párok
// shows them.
export function partnerChangeWaitingMessage(input: { leagueSlug: string; leagueName: string }): Message {
  return {
    title: `Partnercsere jóváhagyásra vár · ${input.leagueName}`,
    body: "Egy állandó partnercserét az új partner elfogadott. Te döntesz róla a Döntések oldalon.",
    url: `/admin/leagues/${input.leagueSlug}/disputes`,
  };
}

// --- Permanent partner change (#402, D178) ------------------------------------
// Names, never an email or phone; each links to the league's card on Ligáim.

type League = { slug: string; name: string };
const leagueCard = (league: League) => `/leagues/${league.slug}`;

/** "a 2. körtől", "mostantól", "a következő szezontól". */
function changeFrom(from: number | "now" | null): string {
  return from === "now" ? "mostantól" : from === null ? "a következő szezontól" : `${withArticle(from)} körtől`;
}

export type PartnerChangeNotice =
  | { kind: "asked"; league: League; starter: string; leaving: string }
  | { kind: "withdrawn"; league: League; starter: string }
  // The new partner accepted: it waits for the organizer (#416).
  | { kind: "accepted"; league: League; partner: string }
  // The organizer rejected it, with the optional reason (#416).
  | { kind: "rejected"; league: League; staying: string; leaving: string; partner: string; reason: string | null }
  // Approved: to the new partner (#416).
  | { kind: "final_partner"; league: League; staying: string; leaving: string; from: number | "now" | null }
  | { kind: "declined"; league: League; partner: string }
  | { kind: "final_leaving"; league: League; staying: string; partner: string; from: number | "now" | null }
  | { kind: "final_staying"; league: League; partner: string; from: number | "now" | null }
  | { kind: "undone"; league: League; staying: string; leaving: string; partner: string }
  // It couldn't start: the old pair is gone (dissolved, taken out, opted out),
  // at its round switch or when the organizer tried to approve it.
  | { kind: "not_started"; league: League; staying: string; leaving: string; partner: string }
  // A player of it deleted their account (section 3).
  | { kind: "ended"; league: League };

export function partnerChangeMessage(n: PartnerChangeNotice): Message {
  const url = leagueCard(n.league);
  switch (n.kind) {
    case "asked":
      return { title: "Állandó partnernek hívnak", body: `${n.starter} állandó partnernek hív ${n.leaving} helyett (${n.league.name}). A Ligáim oldalon válaszolhatsz.`, url };
    case "accepted":
      return { title: "Jóváhagyásra vár", body: `${n.partner} elfogadta az állandó partnercserét (${n.league.name}). A szervező dönt róla.`, url };
    case "rejected":
      return {
        title: "Elutasított partnercsere",
        body: `A szervező nem hagyta jóvá az állandó partnercserét: ${n.staying} párja továbbra is ${n.leaving}, ${n.partner} nem játszik helyette (${n.league.name}).${n.reason ? ` Indoklás: ${n.reason}` : ""}`,
        url,
      };
    case "final_partner":
      return {
        title: "Jóváhagyták a partnercserét",
        body:
          n.from === "now"
            ? `Mostantól ${n.staying} párja vagy (${n.league.name}).`
            : `A kör hátralévő meccsein ${n.leaving} helyett játszol, ${changeFrom(n.from)} pedig ${n.staying} párja vagy (${n.league.name}).`,
        url,
      };
    case "withdrawn":
      return { title: "Visszavont partnercsere", body: `${n.starter} visszavonta az állandó partnercserét (${n.league.name}).`, url };
    case "declined":
      return { title: "Nem fogadta el", body: `${n.partner} nem fogadta el az állandó partnercserét (${n.league.name}).`, url };
    case "final_leaving":
      return {
        title: "Új partner a helyeden",
        body: `${n.partner} játszik helyetted ${n.staying} mellett (${n.league.name}). ${capitalize(changeFrom(n.from))} nincs párod ebben a ligában.`,
        url,
      };
    case "final_staying":
      return {
        title: "Elfogadta",
        body:
          n.from === "now"
            ? `${n.partner} elfogadta: mostantól ő a párod (${n.league.name}).`
            : `${n.partner} elfogadta: a kör hátralévő meccsein ő játszik, ${changeFrom(n.from)} pedig ő a párod (${n.league.name}).`,
        url,
      };
    case "not_started":
      return {
        title: "Nem indult el a partnercsere",
        body: `Az állandó partnercsere nem jöhet létre, mert a régi pár már nem játszik így tovább: ${n.partner} nem lesz ${n.staying} párja ${n.leaving} helyett (${n.league.name}). Kérdés esetén írj a szervezőnek.`,
        url,
      };
    case "ended":
      return { title: "Véget ért a partnercsere", body: `Az állandó partnercsere véget ért, mert az egyik játékos törölte a fiókját (${n.league.name}).`, url };
    case "undone":
      return {
        title: "Visszavont partnercsere",
        body: `A szervező visszavonta az állandó partnercserét: ${n.staying} párja továbbra is ${n.leaving}, ${n.partner} nem játszik helyette (${n.league.name}).`,
        url,
      };
  }
}


// --- No-shows (#33, D108) ---------------------------------------------------

// To the league's Szervezők and the Admins (app and push, never email), the
// reporting player left out. No names: the decision page shows them.
export function noShowReportedMessage(input: { matchId: number; leagueSlug: string; leagueName: string; week: number }): Message {
  return {
    title: `Nem jöttek el · ${input.leagueName}`,
    body: `Egy pár jelezte, hogy az ellenfele nem jött el ${withArticle(input.week)} heti meccsre. A döntés rád vár.`,
    url: `/admin/leagues/${input.leagueSlug}/matches/${input.matchId}/decide`,
  };
}

// The organizer's decision, to each pair from its own side: `reported` is
// the pair that made the report. The reason is on the match page only.
export function noShowDecidedMessage(input: { matchId: number; confirmed: boolean; reported: boolean; setGames: SetGames }): Message {
  const url = matchUrl(input.matchId);
  if (input.confirmed)
    return input.reported
      ? { title: "Jóváhagyta a szervező: nem jöttek el", body: `${walkoverScoreTo(input.setGames)} megnyertétek a meccset. A részletek a meccs oldalán.`, url }
      : {
          title: "A szervező szerint nem jöttetek el",
          body: `A meccset ${walkoverScoreTo(input.setGames, false)} elvesztettétek, és fekete pontot kaptatok. A részletek a meccs oldalán.`,
          url,
        };
  return input.reported
    ? { title: "A szervező elutasította a bejelentésed", body: "A meccs ott tart, ahol a bejelentés előtt. Az indoklást a meccs oldalán látod.", url }
    : { title: "A szervező elutasította az ellenfeleitek bejelentését", body: "Nem kaptok érte semmit: a meccs ott tart, ahol előtte.", url };
}

// To both pairs: the organizer decided or overrode the outcome (digest item).
// The reason is on the match page only.
export function matchDecidedMessage(input: { matchId: number; outcome: string }): Message {
  return {
    title: "A szervező döntött a meccsetekről",
    body: `${input.outcome}. Az indoklást a meccs oldalán látod.`,
    url: matchUrl(input.matchId),
  };
}

// To each player of the pair that ended the phase unplayed (#11, D103): the
// outcome the deadline set, from this pair's side. Digest item.
export function matchResolvedMessage(input: { matchId: number; outcome: string }): Message {
  return {
    title: "Lejárt a határidő: eldőlt a meccsetek",
    body: `${input.outcome}. A részletek a meccs oldalán.`,
    url: matchUrl(input.matchId),
  };
}

// A strike (#294, #453, spec 8 and 13), with the season's count. No automatic
// removal on 3rd strike: strikes stay visible with reasons for the organizer,
// who may remove persistently inactive pairs from the next round. No names.
export function strikeMessage(input: { count: number; leaving: boolean; source: "deadline" | "no_show"; matchId: number | null }): Message {
  const why =
    input.source === "no_show"
      ? "Nem jelentetek meg egy lefixált meccsen."
      : "A határidőig nem próbáltatok egyeztetni a meccsre (vagy 24 órán belül lemondtátok, és nem pótoltátok).";
  const url = input.matchId ? matchUrl(input.matchId) : "/home";
  const info =
    "A fekete pontokat indoklással látja a szervező, aki tartós inaktivitás esetén kiveheti a párotokat a következő körből (később újra nevezhettek). Ha betegség vagy pályalemondás miatt kaptad, szólj a szervezőnek.";
  if (input.count >= 3)
    return {
      title: `${input.count}. fekete pont`,
      body: `${why} Ebben a szezonban már ${input.count} fekete pontod van. ${info}`,
      url,
    };
  return {
    title: input.count === 2 ? "2. fekete pont: figyelmeztetés" : "Fekete pontot kaptál",
    body: `${why} Ebben a szezonban ${input.count} fekete pontod van. ${info}`,
    url,
  };
}

export const TEST_MESSAGE: Message = {
  title: "Próba értesítés",
  body: "Ha ezt látod, működnek az értesítések ezen az eszközön.",
  url: "/notifications",
};

// What the service worker (public/sw.js) shows. `url` opens the
// notification through /notifications/<id>, which marks it read.
export type PushPayload = { title: string; body: string; url: string; tag: string };

export function pushPayload(id: number, m: Message): PushPayload {
  return { title: m.title, body: m.body, url: `/notifications/${id}`, tag: `n${id}` };
}

// Only paths on this site, so a stored link can't send anyone elsewhere.
export function safeTarget(url: string): string {
  return url.startsWith("/") && !url.startsWith("//") ? url : "/notifications";
}

// "most", "5 perce", "3 órája", "tegnap", "4 napja", then the date.
export function timeAgo(date: Date, now: Date, formatDate: (d: Date) => string): string {
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
  if (minutes < 1) return "most";
  if (minutes < 60) return `${minutes} perce`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} órája`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "tegnap";
  if (days < 7) return `${days} napja`;
  return formatDate(date);
}

// The browser push services we deliver to. The endpoint comes from the
// browser, and the server POSTs to it, so nothing else is accepted.
const PUSH_HOSTS = [
  "fcm.googleapis.com", // Chrome, Edge, Android
  ".push.services.mozilla.com", // Firefox
  ".push.apple.com", // Safari, iPhone
  ".notify.windows.com", // older Edge
];

export function isPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return url.protocol === "https:" && !url.port && PUSH_HOSTS.some((h) => (h.startsWith(".") ? url.hostname.endsWith(h) || url.hostname === h.slice(1) : url.hostname === h));
}

export type SubscriptionInput = { endpoint: string; p256dh: string; auth: string };

// PushSubscription.toJSON() as posted by the profile page: a P-256 public key
// (65 bytes) and a 16-byte auth secret, both base64url.
export function parseSubscription(form: FormData): SubscriptionInput | null {
  const [endpoint, p256dh, auth] = ["endpoint", "p256dh", "auth"].map((k) => form.get(k));
  if (typeof endpoint !== "string" || typeof p256dh !== "string" || typeof auth !== "string") return null;
  if (!isPushEndpoint(endpoint) || endpoint.length > 1000) return null;
  if (!/^[A-Za-z0-9_-]{87}$/.test(p256dh) || !/^[A-Za-z0-9_-]{22}$/.test(auth)) return null;
  return { endpoint, p256dh, auth };
}

/** An item's colour on Értesítések (#423, docs/ui-guidelines.md): what it asks of the player. */
export type NoticeTone = "warning" | "info" | "success" | "danger" | "neutral";

const TONES: Record<string, NoticeTone> = {
  // Waits on the player: a result or an agreed time to answer, a deadline.
  match_result: "warning",
  match_agreed_time: "warning",
  match_deadline_soon: "warning",
  match_no_proposal: "warning",
  match_result_reminder: "warning",
  match_result_nudge_sun: "warning",
  match_result_nudge_mon: "warning",
  partner_change_waiting: "warning",
  round_draft_ready: "warning",
  new_signup: "info",
  // A time to pick.
  match_proposal: "info",
  match_tomorrow: "info",
  // Done.
  match_result_confirmed: "success",
  match_decided: "success",
  // A problem.
  match_declined: "danger",
  match_cancelled: "danger",
  match_result_disputed: "danger",
  result_disputed: "danger",
  strike: "danger",
  no_show_reported: "danger",
  pair_withdrawn: "danger",
};

export const noticeTone = (kind: string): NoticeTone => TONES[kind] ?? "neutral";

// To the league's Szervezők and Admins when the Monday cron drafts the next
// round's groups (#432). No names.
export function roundDraftReadyMessage(input: {
  leagueSlug: string;
  leagueName: string;
  seasonId: number;
  phase: number;
  blockers: number;
  url?: string;
}): Message {
  const base = "Nézd át és tedd közzé.";
  return {
    title: `${input.leagueName}: kész ${withArticle(input.phase)} kör tervezete`,
    body: input.blockers > 0 ? `${base} Előtte ${input.blockers} döntés vár rád.` : base,
    url: input.url ?? `/admin/leagues/${input.leagueSlug}/seasons/${input.seasonId}/rounds/${input.phase}?tab=groups`,
  };
}

export type SignupEventKind = "player_joined" | "partner_search" | "pair_formed" | "pair_entered";

// To the league's Szervezők and Admins when a sign-up event happens (#382).
// No names and no contact data (lock screens).
export function newSignupMessage(input: {
  leagueSlug: string;
  leagueName: string;
  event: SignupEventKind;
  joinsPhase?: number | null;
  suppressed?: number;
}): Message {
  let title: string;
  switch (input.event) {
    case "player_joined":
      title = `${input.leagueName}: új játékos csatlakozott`;
      break;
    case "partner_search":
      title = `${input.leagueName}: egy játékos párt keres`;
      break;
    case "pair_formed":
      title = `${input.leagueName}: új pár alakult`;
      break;
    case "pair_entered":
      title =
        input.joinsPhase && input.joinsPhase > 1
          ? `${input.leagueName}: új pár nevezett, ${withArticle(input.joinsPhase)} körben kezd`
          : `${input.leagueName}: új pár nevezett`;
      break;
  }
  const extra = input.suppressed && input.suppressed > 0 ? ` (+${input.suppressed} új jelentkező)` : "";
  return {
    title,
    body: `Nézd meg a várakozók listáját.${extra}`,
    url: `/admin/leagues/${input.leagueSlug}/players?tab=waiting`,
  };
}

// Organizer opt-out key for the morning new sign-ups summary email (#383).
export const NEW_SIGNUPS_DAILY_EMAIL_KEY = "email:new_signups_daily" as const;

export function newSignupsDailyEmailEnabled(disabled: ReadonlySet<string>): boolean {
  return channelEnabled(disabled, "email") && !disabled.has(NEW_SIGNUPS_DAILY_EMAIL_KEY);
}
