import type { Metadata } from "next";

import { listCountryOptions } from "@/lib/countries";
import { getRequestPermissions } from "@/server/request-scope";
import { caller } from "@/server/trpc/server";

import { ClientForm } from "../client-form";

export const metadata: Metadata = {
  title: "New client - Clerq",
};

export const dynamic = "force-dynamic";

export default async function NewClientPage() {
  const business = await caller.business.current();
  const permissions = await getRequestPermissions();
  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
      <h1 className="text-2xl">New client</h1>
      <ClientForm
        countryOptions={listCountryOptions()}
        einvoicingEnabled={business?.einvoicingEnabled ?? false}
        canManageRates={permissions.has("clients.manageRates")}
      />
    </div>
  );
}
