import { NextResponse, type NextRequest } from "next/server";

import { noncePolicy } from "@/lib/security-headers";

// Gives each page a script policy with a one-time value (#7285). Next reads the
// value from the request and puts it on its own scripts. The policy only reports
// for now: a browser lists in its console what it would block, and runs it.
// lib/security-headers.ts has the policy that counts.
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const headers = new Headers(request.headers);
  // Next would read the value from this one first, and a browser never sends it.
  headers.delete("content-security-policy");
  headers.set("content-security-policy-report-only", noncePolicy(nonce));
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy-report-only", noncePolicy(nonce));
  return response;
}

// Pages only. API routes stay out: a proxy cuts off a request body above 10 MB.
export const config = {
  matcher: [
    {
      source: "/((?!api/|_next/|version$|.*\\.).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
