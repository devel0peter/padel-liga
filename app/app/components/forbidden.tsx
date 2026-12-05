import { Link } from "react-router";

import { AuthPage } from "~/components/auth";
import { Button } from "~/components/ui/button";
import { CONTACT_EMAIL } from "~/lib/site";

// The 403 page (app/lib/auth/admin.server.ts). Rendered by the root error
// boundary when the admin guard stops a request before any loader ran, and by
// the admin layout's boundary otherwise.
export function Forbidden({ adminOnly = false }: { adminOnly?: boolean }) {
  return (
    <AuthPage
      title="Ehhez nincs jogod"
      intro={adminOnly ? "Ezt az oldalt csak az admin látja." : "Ezt az oldalt csak a szervezők és az admin látják."}
    >
      <p className="text-muted-foreground">
        Ha szerinted tévedés, írj a{" "}
        <a href={`mailto:${CONTACT_EMAIL}`} className="underline">
          {CONTACT_EMAIL}
        </a>{" "}
        címre.
      </p>
      <div>
        <Button asChild variant="secondary" size="xl">
          <Link to="/profile">Vissza a profilodhoz</Link>
        </Button>
      </div>
    </AuthPage>
  );
}
