import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { InstallTotalsSection } from "@/components/install-totals";

it("shows the installs per version and who didn't share", () => {
  const html = renderToStaticMarkup(
    <InstallTotalsSection
      totals={{
        total: 3,
        groups: [
          { label: "Version", rows: [{ value: "1.12.0", installs: 3 }] },
          { label: "Users", rows: [{ value: null, installs: 3 }] },
        ],
      }}
    />,
  );
  expect(html).toContain("3 installs reported");
  expect(html).toContain("1.12.0");
  expect(html).toContain("Not shared");
});
