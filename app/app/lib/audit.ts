// The audit log's vocabulary (#225, #226, D91): every action an organizer,
// the Admin, a script or the system can record, with the Hungarian name
// Napló shows. Pure; the writes are in audit.server.ts.

export const AUDIT_ACTIONS = {
  // Leagues and Szervezők
  "league.create": "Liga létrehozása",
  "league.min_entries": "Minimum nevezés módosítása",
  "league.contact": "Kapcsolattartó módosítása",
  "league.local_rules": "Helyi kiegészítés módosítása",
  "league.register_link_shared": "Regisztrációs link megosztva",
  "league_admin.grant": "Szervező kinevezése",
  "league_admin.invite": "Szervező meghívása",
  "league_admin.revoke": "Szervező elvétele",
  "league_admin.invite_cancel": "Szervezői meghívó visszavonása",
  "league_admin.privacy_agreement": "Adatvédelmi megállapodás rögzítve",
  // Admin role and account invites (command line)
  "superadmin.grant": "Admin jog adása",
  "superadmin.revoke": "Admin jog elvétele",
  "account_invite.create": "Fiókmeghívó",
  // Cities and clubs
  "city.create": "Város létrehozása",
  "city.update": "Város módosítása",
  "city.delete": "Város törlése",
  "club.create": "Klub létrehozása",
  "club.update": "Klub módosítása",
  "club.activate": "Klub aktiválása",
  "club.deactivate": "Klub inaktiválása",
  "club.delete": "Klub törlése",
  // Seasons and groups
  "season.create": "Szezon létrehozása",
  "season.update": "Szezon módosítása",
  "season.delete": "Szezon törlése",
  "groups.draft": "Csoporttervezet",
  "groups.move": "Pár áthelyezése a tervezetben",
  "groups.publish": "Csoportok közzététele",
  "phase.extend": "Kör meghosszabbítása",
  // Pairs and entries
  "pair.create": "Pár létrehozása",
  "pair.dissolve": "Pár felbontása",
  "pair.change": "Partnercsere",
  "pair.link": "Pár párlinkkel",
  // Permanent partner change (#402): the players' steps, the organizer's
  // undo and the new pair's start at the round switch publish (#403).
  "partner_change.request": "Állandó partnercsere kérése",
  "partner_change.withdraw": "Állandó partnercsere: kérés visszavonva",
  "partner_change.accept": "Állandó partnercsere elfogadva",
  "partner_change.decline": "Állandó partnercsere elutasítva",
  "partner_change.approve": "Állandó partnercsere jóváhagyása",
  "partner_change.reject": "Állandó partnercsere elutasítása",
  "partner_change.undo": "Állandó partnercsere visszavonása",
  "partner_change.start": "Állandó partnercsere: az új pár indul",
  "season_entry.enter": "Benevezés",
  "season_entry.remove": "Kivétel a szezonból",
  "season_entry.withdraw": "Kivétel kihirdetett csoportból",
  // A player on Ligáim (#395).
  "season_entry.opt_out": "Nem folytatja a következő körben",
  "season_entry.opt_out_undo": "Mégis folytatja",
  "partner_search.on": "Párkeresés be",
  "partner_search.off": "Párkeresés ki",
  "league.join": "Csatlakozás ligához",
  // Interest list
  "signup.update": "Jelentkezés módosítása",
  "signup.delete": "Jelentkezés törlése",
  "solo.pair": "Párkeresők összepárosítása",
  "solo.unpair": "Párosítás visszavonása",
  "interest_list.delete": "Jelentkezési lista törlése",
  // Matches
  "match.decide": "Meccs eldöntése",
  "result.auto_accept": "Eredmény automatikus elfogadása",
  "match.agreed_auto_fix": "Megbeszélt időpont magától fix",
  "match.deadline": "Határidős döntés",
  "match.no_show_confirm": "Nem jöttek el: jóváhagyás",
  "match.no_show_reject": "Nem jöttek el: elutasítás",
  "match.result_reminder": "Eredmény-emlékeztető küldése",
  "strike.cancel": "Fekete pont törlése",
  // The organizer's approval of a named substitute (D109), retired by #400: older entries only.
  "substitute.approve": "Helyettes jóváhagyása",
  "substitute.reject": "Helyettes elutasítása",
  "substitute.revoke": "Helyettes visszavonása",
  // Emails and reminders
  "broadcast.send": "Körlevél küldése",
  "outbox.retry": "Hibás levelek újraküldése",
  "registration_invites.send": "Regisztrációs meghívók",
  "reminders.on": "Emlékeztetők be",
  "reminders.off": "Emlékeztetők ki",
  // Accounts
  "account.delete": "Fiók törlése",
  "account.anonymize": "Fiók anonimizálása",
  "user.update": "Játékos adatainak módosítása",
  // Feedback (#241, spec 19)
  "feedback.done": "Visszajelzés kész",
  "feedback.reopen": "Visszajelzés újranyitása",
} as const;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

// The Hungarian name; an unknown code (from an older version) as it is.
export function actionLabel(code: string): string {
  return Object.hasOwn(AUDIT_ACTIONS, code) ? AUDIT_ACTIONS[code as AuditAction] : code;
}

export const SYSTEM_ACTOR = "Rendszer";

// The actions written without an account: the cron and the command line.
// Any other entry without an actor lost it when its account was deleted.
export const SYSTEM_ACTIONS: readonly string[] = ["result.auto_accept", "match.agreed_auto_fix", "match.deadline", "interest_list.delete", "superadmin.grant", "superadmin.revoke", "account_invite.create"];

export function isSystemAction(code: string): boolean {
  return SYSTEM_ACTIONS.includes(code);
}

// "pair:12" -> { kind: "pair", id: "12" }. Anything else (an older row's
// email address, say): kind null.
export function parseRef(ref: string): { kind: string | null; id: string } {
  const m = /^([a-z_]+):(.+)$/.exec(ref);
  return m ? { kind: m[1]!, id: m[2]! } : { kind: null, id: ref };
}
