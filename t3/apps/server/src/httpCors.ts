export {
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  browserApiCorsExposedHeaders,
} from "@t3tools/shared/browserApiCors";

export const DESKTOP_RENDERER_ORIGINS = ["quotient://app", "quotient-dev://app"] as const;

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
