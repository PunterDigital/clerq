import { z } from "zod";

import { RELEASE_TAG } from "@/lib/semver";

// What one Clerq install reports about itself (#8161), for the sender
// (./send.ts) and the receiver (./receive.ts). Nothing outside this file's
// schema is ever sent or stored, and report.test.ts holds the full list of
// fields. Never names, email addresses, clients, amounts or the instance's URL.

export const SERVER_TYPES = ["docker", "kubernetes", "other"] as const;
export const USER_RANGES = ["1", "2-5", "6-20", "21-100", "more than 100"] as const;

const word = z.string().regex(/^[a-z0-9_]{1,20}$/);

export const reportSchema = z.object({
  // A random number, made by the install for this purpose only.
  installId: z.uuid(),
  version: z.string().max(20).regex(RELEASE_TAG),
  // Only after a platform admin switched it on.
  details: z
    .object({
      os: word,
      architecture: word,
      serverType: z.enum(SERVER_TYPES),
      databaseVersion: z.string().regex(/^\d{1,3}$/),
      users: z.enum(USER_RANGES),
    })
    .optional(),
});

export type Report = z.infer<typeof reportSchema>;
export type ReportDetails = NonNullable<Report["details"]>;

export function userRange(count: number): (typeof USER_RANGES)[number] {
  if (count <= 1) return "1";
  if (count <= 5) return "2-5";
  if (count <= 20) return "6-20";
  return count <= 100 ? "21-100" : "more than 100";
}
