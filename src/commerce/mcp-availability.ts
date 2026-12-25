import { CommerceHostError } from "./mcp-client.js";

/** Availability only. A denial, invalid response or stale turn conveys no authority. */
export function mcpAvailabilityCode(
  error: unknown,
): "UNAVAILABLE" | "THROTTLED" | "DEADLINE" | undefined {
  if (!(error instanceof CommerceHostError) || !error.retryable) return;
  const diagnostic = error.diagnostic;
  if (
    !diagnostic ||
    ![
      "mcp.connection",
      "mcp.manifest",
      "mcp.tool_list",
      "mcp.tool_call",
      "mcp.tool_result",
    ].includes(diagnostic.stage)
  )
    return;
  const status = error.sourceFailure?.httpStatus ?? diagnostic.statusCode;
  if (status === 429) return "THROTTLED";
  if (status === 504) return "DEADLINE";
  if (status !== undefined) return status >= 500 ? "UNAVAILABLE" : undefined;
  switch (diagnostic.reasonCode) {
    case "MCP_CONNECTION_TIMED_OUT":
      return "DEADLINE";
    case "MCP_CONNECTION_REFUSED":
    case "MCP_DNS_TEMPORARY_FAILURE":
    case "MCP_TRANSPORT_FAILED":
      return "UNAVAILABLE";
  }
}
