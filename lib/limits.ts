import { z } from "zod";

// Limits nobody should meet in normal use (#7213).

// The most rows one list answers with. Pages and API clients read whole lists,
// so this is a ceiling and not a page size.
export const MAX_LIST_ROWS = 10_000;

// Calls to the site's own API in one request. The browser splits what is more
// (server/trpc/client.tsx).
export const MAX_BATCH_SIZE = 20;

export const searchSchema = z.string().max(200);

// "1234567.89", with room for more digits than any amount has.
export const MAX_AMOUNT_LENGTH = 40;

// A line made from tracked time can hold a whole list of tasks.
export const MAX_LINE_DESCRIPTION = 10_000;
