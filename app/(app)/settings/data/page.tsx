import { eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { getDb, schema } from "@/db";
import { getRequestMembership, getRequestSession } from "@/server/request-scope";

import { DownloadInvoices } from "./download-invoices";

export const metadata: Metadata = {
  title: "Data - Clerq",
};

export const dynamic = "force-dynamic";

export default async function DataSettingsPage() {
  // Exporting the whole business is a high-trust action (owner/admin only),
  // so the card is shown only to callers who actually hold the permission.
  const session = await getRequestSession();
  const membership = session
    ? await getRequestMembership(session.user.id)
    : null;
  const canExport = membership?.permissions.has("data.export") ?? false;
  const [business] =
    canExport && membership
      ? await getDb()
          .select({ einvoicingEnabled: schema.business.einvoicingEnabled })
          .from(schema.business)
          .where(eq(schema.business.id, membership.businessId))
      : [];

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Import data</CardTitle>
          <CardDescription>
            Bring clients over from another tool&apos;s CSV export
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" asChild>
            <Link href="/settings/import">Import clients from CSV</Link>
          </Button>
        </CardContent>
      </Card>
      {canExport ? (
        <Card>
          <CardHeader>
            <CardTitle>Download all invoices</CardTitle>
            <CardDescription>
              Every invoice and credit note as files you can keep: PDFs or
              e-invoice XML in one zip, or a spreadsheet with a row per line.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <DownloadInvoices einvoicingEnabled={business?.einvoicingEnabled ?? false} />
          </CardContent>
        </Card>
      ) : null}
      {canExport ? (
        <Card>
          <CardHeader>
            <CardTitle>Export your data</CardTitle>
            <CardDescription>
              Download everything in this business - clients, projects, tasks,
              time, invoices, expenses, team and settings - as one portable
              JSON file. Your data is yours to take with you, any time.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" asChild>
              <a href="/api/export" download>
                Export all data
              </a>
            </Button>
          </CardContent>
        </Card>
      ) : null}
    </>
  );
}
