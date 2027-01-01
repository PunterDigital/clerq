import { TRPCError } from "@trpc/server";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { logError } from "@/lib/log-error";
import { isUnexpectedError, publicErrorMessage } from "@/server/trpc/errors";

// How the tool layer speaks back to the model. Successful tool calls return
// the procedure's data as pretty JSON; failures come back as a readable
// `isError` result rather than throwing, so the model sees the reason and can
// correct itself instead of the whole MCP request blowing up.

// Drizzle returns bigserial columns (e.g. activity.seq) as strings, but guard
// against any stray bigint so JSON.stringify never throws mid-tool.
function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export function toolJson(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, jsonReplacer, 2) }],
  };
}

export function toolError(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

// tRPC error codes carry intent; surface them as something the model can act
// on. NOT_FOUND on a business-scoped id also means "belongs to another
// business" - the procedures deliberately make those indistinguishable.
const CODE_PREFIX: Record<string, string> = {
  UNAUTHORIZED: "Not authenticated",
  FORBIDDEN: "Not allowed",
  NOT_FOUND: "Not found",
  BAD_REQUEST: "Invalid request",
  PRECONDITION_FAILED: "Precondition failed",
  CONFLICT: "Conflict",
};

// An unexpected error's text is never handed to the model (#5584, #7261).
export function describeError(error: unknown): string {
  const message = publicErrorMessage(error);
  if (isUnexpectedError(error)) {
    logError("MCP tool", error);
    return message;
  }
  if (error instanceof TRPCError) {
    const label = CODE_PREFIX[error.code] ?? error.code;
    return `${label}: ${message}`;
  }
  return message;
}

// Wraps a tool body so any thrown error (tRPC or otherwise) becomes an
// `isError` result instead of rejecting the JSON-RPC request.
export async function runTool(
  body: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    return toolError(describeError(error));
  }
}
