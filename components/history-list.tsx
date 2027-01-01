import { formatDateTime } from "@/lib/format";
import type { HistoryItem } from "@/modules/history/service";

// Who did what, newest first (#7889).
export function HistoryList({ items }: { items: HistoryItem[] }) {
  if (items.length === 0) {
    return <p className="text-sm text-muted-foreground">Nothing has been recorded yet.</p>;
  }
  return (
    <ul className="flex flex-col divide-y">
      {items.map((item) => (
        <li key={item.id} className="flex flex-col gap-0.5 py-3 first:pt-0 last:pb-0">
          <p className="text-sm break-words">
            {item.who ? <span className="font-medium">{item.who} </span> : null}
            {item.what}
          </p>
          <p className="text-xs text-muted-foreground">
            <time dateTime={item.at.toISOString()}>{formatDateTime(item.at)}</time>
            {item.ipAddress ? ` - from ${item.ipAddress}` : ""}
          </p>
        </li>
      ))}
    </ul>
  );
}
