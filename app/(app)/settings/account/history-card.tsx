import { HistoryList } from "@/components/history-list";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { HistoryItem } from "@/modules/history/service";

// Changes to someone's own sign-in (#8761).
export function HistoryCard({ items }: { items: HistoryItem[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Changes to your sign-in</CardTitle>
        <CardDescription>
          Only you can see this. Something you didn&apos;t do? Change your password. Kept for
          two years.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <HistoryList items={items} />
      </CardContent>
    </Card>
  );
}
