import { MCP_PROTOCOL_VERSIONS } from "@/lib/agent/public-mcp";
import { SITE_ORIGIN } from "@/lib/seo/structured-data";

/** Schema: github.com/modelcontextprotocol/ext-server-card, schema.json (v1). */
export const MCP_SERVER_CARD = {
  $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
  name: "app.restoreassist/public",
  title: "RestoreAssist",
  description:
    "Read-only RestoreAssist product facts: overview, features, pricing, FAQ and the free-trial link.",
  version: "1.0.0",
  websiteUrl: `${SITE_ORIGIN}/`,
  remotes: [
    {
      type: "streamable-http",
      url: `${SITE_ORIGIN}/api/mcp`,
      supportedProtocolVersions: [...MCP_PROTOCOL_VERSIONS],
    },
  ],
} as const;
