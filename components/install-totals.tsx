import type { InstallTotals } from "@/server/telemetry/receive";

// How many installs reported in the last seven days (#8161). Shown on the
// managed cloud only, where the reports arrive.
export function InstallTotalsSection({ totals }: { totals: InstallTotals }) {
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="text-lg">Self-hosted installs</h2>
        <p className="text-sm text-muted-foreground">
          {totals.total} {totals.total === 1 ? "install" : "installs"} reported in the last 7 days.
          Installs can switch this off, so the real number is higher.
        </p>
      </div>
      {totals.total > 0 ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {totals.groups.map((group) => (
            <div key={group.label} className="rounded-lg border bg-card p-4 shadow-sm">
              <h3 className="text-sm font-medium text-muted-foreground">{group.label}</h3>
              <ul className="mt-2 flex flex-col gap-1 text-sm">
                {group.rows.map((row) => (
                  <li key={row.value ?? ""} className="flex justify-between gap-4">
                    <span>{row.value ?? "Not shared"}</span>
                    <span className="tabular">{row.installs}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
