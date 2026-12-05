// <Forbidden /> (#343): organizer-or-admin copy by default vs admin-only copy when
// adminOnly is set from requirePermission().
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import { Forbidden } from "./forbidden";

function renderForbidden(adminOnly?: boolean): string {
  const Stub = createRoutesStub([
    { path: "/forbidden", Component: () => createElement(Forbidden, adminOnly === undefined ? undefined : { adminOnly }) },
  ]);
  return renderToStaticMarkup(createElement(Stub, { initialEntries: ["/forbidden"] }));
}

describe("Forbidden component (#343)", () => {
  it("shows organizer + admin copy by default and admin-only copy when adminOnly is true", () => {
    const orgHtml = renderForbidden();
    expect(orgHtml).toContain("Ezt az oldalt csak a szervezők és az admin látják.");
    expect(orgHtml).not.toContain("csak az admin látja.");

    const adminHtml = renderForbidden(true);
    expect(adminHtml).toContain("Ezt az oldalt csak az admin látja.");
    expect(adminHtml).not.toContain("szervezők és az admin");
  });
});
