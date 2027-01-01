import type { Metadata } from "next";

import { HistoryList } from "@/components/history-list";
import { Pager } from "@/components/pager";
import { caller } from "@/server/trpc/server";

export const metadata: Metadata = {
  title: "History - System Administration - Clerq",
};

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

export default async function SystemAdminHistoryPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const { page: pageParam } = await searchParams;
  const page = Math.min(100_000, Math.max(1, Math.floor(Number(pageParam)) || 1));
  const { items, total } = await caller.history.platform({ page, pageSize: PAGE_SIZE });

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl">History</h1>
        <p className="text-sm text-muted-foreground">
          What platform admins did: admin rights given and taken, and accounts and
          businesses suspended. Kept for two years.
        </p>
      </div>
      <div className="rounded-lg border bg-card p-4 shadow-sm">
        <HistoryList items={items} />
      </div>
      <Pager page={page} pageSize={PAGE_SIZE} total={total} basePath="/system-admin/history" />
    </div>
  );
}
