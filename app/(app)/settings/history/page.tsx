import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { HistoryList } from "@/components/history-list";
import { Pager } from "@/components/pager";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { getRequestMembership, getRequestSession } from "@/server/request-scope";
import { caller } from "@/server/trpc/server";

export const metadata: Metadata = {
  title: "History - Clerq",
};

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

export default async function HistoryPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const session = await getRequestSession();
  const membership = session ? await getRequestMembership(session.user.id) : null;
  if (membership?.role !== "owner") {
    redirect("/settings");
  }
  const { page: pageParam } = await searchParams;
  const page = Math.min(100_000, Math.max(1, Math.floor(Number(pageParam)) || 1));
  const { items, total } = await caller.history.list({ page, pageSize: PAGE_SIZE });

  return (
    <Card>
      <CardHeader>
        <CardTitle>History</CardTitle>
        <CardDescription>
          Who changed roles, permissions, bank details and API keys, and who
          downloaded your data. Kept for two years, and only owners see it.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <HistoryList items={items} />
        <Pager page={page} pageSize={PAGE_SIZE} total={total} basePath="/settings/history" />
      </CardContent>
    </Card>
  );
}
