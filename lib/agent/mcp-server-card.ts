import { MCP_PROTOCOL_VERSIONS } from "@/lib/agent/public-mcp";
import { SITE_ORIGIN } from "@/lib/seo/structured-data";

/** https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json */
export const MCP_SERVER_CARD = {
  $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
  name: "app.restoreassist/public",
  title: "RestoreAssist",
  description:
    "Public, read-only product facts for RestoreAssist: overview, features, pricing, FAQ, and the free-trial link. No customer data.",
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
