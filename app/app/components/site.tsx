import { Link, useLocation, useRouteLoaderData } from "react-router";

import { FEEDBACK_LINK, FeedbackDialog } from "~/components/feedback-form";
import { APP_VERSION } from "~/lib/app-version";
import { CONTACT_EMAIL, FACEBOOK_URL, SITE_NAME } from "~/lib/site";

export function Wrap({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`mx-auto w-full max-w-6xl px-5 ${className}`}>{children}</div>;
}

// The wordmark: one word, as Hungarian spells it (a compound, like
// "teniszpálya"), with "Padel" heavy and "párbaj" light so both parts read at
// a glance. Text stays "Padelpárbaj" for screen readers and copy-paste.
export function Wordmark() {
  return (
    <span className="[font-stretch:120%]">
      <span className="font-extrabold">Padel</span>
      <span className="font-light">párbaj</span>
    </span>
  );
}

// The ball and the wordmark. `size` sets the text size; the ball follows it.
export function Logo({ className = "" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-[0.45em] ${className}`}>
      <span
        aria-hidden="true"
        className="inline-block size-[0.78em] shrink-0 rounded-full bg-ball shadow-[inset_-0.17em_-0.11em_0_rgba(0,0,0,0.12)]"
      />
      <Wordmark />
    </span>
  );
}

const headerLink = "rounded-full border-2 border-foreground px-4 py-2 font-bold no-underline sm:px-5";

// `cta`: the "Nevezés" button to the landing's league card (landing and rules). "Belépés" is on every
// public page; someone logged in gets "Saját oldalam" (the app's home, which the app
// itself calls Kezdőlap) instead of both. The login page itself has no link to itself.
export function SiteHeader({ cta = true }: { cta?: boolean }) {
  const signedIn = useRouteLoaderData<{ signedIn?: boolean }>("root")?.signedIn ?? false;
  const { pathname } = useLocation();
  return (
    <header className="py-4">
      <Wrap className="flex items-center justify-between gap-3">
        <Link to="/" className="text-lg no-underline" aria-label={SITE_NAME}>
          <Logo />
        </Link>
        <nav className="flex items-center gap-2">
          {signedIn ? (
            <Link to="/home" className={headerLink}>
              Saját oldalam
            </Link>
          ) : (
            <>
              {cta && (
                // Not on a phone: two buttons don't fit beside the logo at 360 px,
                // and the landing has the league card (the way in) on top.
                <a href="/" className={`${headerLink} max-sm:hidden`}>
                  Nevezés
                </a>
              )}
              {pathname !== "/login" && (
                <Link to="/login" className={headerLink}>
                  Belépés
                </Link>
              )}
            </>
          )}
        </nav>
      </Wrap>
    </header>
  );
}

export function SiteFooter() {
  // The feedback form gets the page it was opened from (#240, spec 19).
  const { pathname, search } = useLocation();
  return (
    <footer className="py-10 text-sm text-muted-foreground">
      <Wrap className="flex flex-wrap justify-between gap-4">
        <span>
          {SITE_NAME}{" "}
          <span className="ml-1 text-xs text-muted-foreground/70" aria-label={`Verzió: ${APP_VERSION}`}>
            {APP_VERSION}
          </span>
        </span>
        <span>
          Kapcsolat: <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
        </span>
        <span className="flex flex-wrap gap-x-4 gap-y-2">
          <a href={FACEBOOK_URL}>Facebook</a>
          <Link to="/rules">Szabályzat</Link>
          <Link to="/privacy">Adatkezelési tájékoztató</Link>
          {/* In a dialog, without leaving the page (#444). */}
          {pathname !== "/feedback" && (
            <FeedbackDialog from={pathname + search}>
              <button type="button" className="cursor-pointer underline-offset-4 hover:underline">
                {FEEDBACK_LINK}
              </button>
            </FeedbackDialog>
          )}
        </span>
      </Wrap>
    </footer>
  );
}
