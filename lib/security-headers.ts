// Response headers for every route (next.config.ts headers()), from the
// #5473 audit (#5584). Imported by next.config.ts with a relative path, so
// keep this file free of "@/" imports.
//
// The CSP keeps 'unsafe-inline' for scripts and styles: the App Router
// streams its flight data in inline <script> tags and the UI sets inline
// styles. noncePolicy() below is the stricter one for scripts, which only
// reports for now. What this one does buy:
// no framing (clickjacking), no <base> or form hijacking, and every fetch,
// image, font and frame limited to this origin (plus data:/blob: for
// logos, receipts and the PDF previews). Dev mode needs eval and the HMR
// websocket.
const isDev = process.env.NODE_ENV === "development";

const CSP = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${isDev ? " ws: wss:" : ""}`,
  "frame-src 'self' blob:",
  "worker-src 'self' blob:",
  "object-src 'self' blob:",
  "media-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

// Scripts run only with this page's own value, or when such a script loads
// them. Sent by proxy.ts as a report-only policy next to the one above (#7285).
export function noncePolicy(nonce: string): string {
  return [
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    // Left out, a browser holds workers to script-src.
    "worker-src 'self' blob:",
  ].join("; ");
}

export const SECURITY_HEADERS: { key: string; value: string }[] = [
  // Browsers ignore HSTS on plain http, so a self-hosted instance on a LAN
  // without TLS is unaffected.
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
  { key: "Content-Security-Policy", value: CSP },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
];
