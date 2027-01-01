"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

// Every invoice and credit note as files (#7928). The server is asked first
// whether the download can start, so a refusal shows up here; the download
// itself is an ordinary browser download, which doesn't need the whole file in
// the page's memory.
export function DownloadInvoices({ einvoicingEnabled }: { einvoicingEnabled: boolean }) {
  const [format, setFormat] = useState("pdf");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function download(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const params = new URLSearchParams({ format });
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      const check = await fetch(`/api/invoices/download?${params}&check=1`);
      if (!check.ok) {
        setError(await check.text());
        return;
      }
      const link = document.createElement("a");
      link.href = `/api/invoices/download?${params}`;
      link.download = "";
      link.click();
    } catch {
      setError("The download didn't start. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={download} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="invoice-download-format">Format</Label>
          <select
            id="invoice-download-format"
            value={format}
            onChange={(e) => setFormat(e.target.value)}
            className="h-9 rounded-md border bg-transparent px-3 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40"
          >
            <option value="pdf">PDF files (zip)</option>
            {einvoicingEnabled ? (
              <option value="xml">E-invoice XML files (zip)</option>
            ) : null}
            <option value="csv">Spreadsheet, one row per line (CSV)</option>
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="invoice-download-from">Issued from</Label>
          <Input
            id="invoice-download-from"
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="invoice-download-to">Issued up to</Label>
          <Input
            id="invoice-download-to"
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </div>
        <Button type="submit" variant="outline" disabled={busy}>
          {busy ? "Preparing..." : "Download all invoices"}
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        Leave the dates empty for everything. Drafts are left out.
        {einvoicingEnabled
          ? " An e-invoice you download counts as sent, so it can be credited but no longer voided."
          : ""}
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}
