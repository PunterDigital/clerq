import { visibleEntry } from "@/modules/authz/visibility";
import type { ApiContext } from "@/server/api/v1";

// Time entries carry the internal cost frozen at entry time, which is
// margin-sensitive, and the client rate, which contractors may not see (#7225).
// The API returns them only to keys whose creator may see them. The tRPC time
// router strips them too (#5583); this stays as a second guard.
export function publicEntry<T extends object>(entry: T, ctx: ApiContext<unknown>): T {
  return visibleEntry(entry, ctx.membership.permissions);
}
