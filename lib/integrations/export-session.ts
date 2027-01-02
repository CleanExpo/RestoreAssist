/**
 * Sending to another system, for the one connection it began with. A business
 * connected meanwhile must never be given what was meant for the one before.
 */
import { ConnectionChangedError } from "./synced-marks";
import {
  getTokens,
  logSync,
  markIntegrationError,
  type IntegrationProvider,
} from "./oauth-handler";

type Tokens = Awaited<ReturnType<typeof getTokens>>;

/** The part of a client this needs. */
interface Renews {
  forConnection(config: string | null | undefined): unknown;
  refreshAccessToken(): Promise<void>;
}

export interface ExportSession {
  tokens: Tokens & { accessToken: string };
  /** Asked before each thing that is sent. Throws once it is another connection. */
  stillConnected(): Promise<void>;
  /** Notes a failure, or what was sent, on that connection and no other. */
  failed(message: string): Promise<void>;
  sent(unsent?: string): Promise<void>;
}

/** `began` is the connection the decision to send was made on, when there was one. */
export async function beginExport(
  integrationId: string,
  provider: IntegrationProvider,
  name: string,
  client: (tokens: Tokens) => Renews,
  began?: string | null,
): Promise<ExportSession> {
  let tokens = await getTokens(integrationId, provider);
  const config = began === undefined ? (tokens.config ?? null) : began;
  const same = (now: Tokens) => {
    if ((now.config ?? null) !== config) throw new ConnectionChangedError();
    return now;
  };
  same(tokens);
  if (!tokens.accessToken) throw new Error(`${name} not connected`);
  if (tokens.isExpired && tokens.refreshToken) {
    const renewing = client(tokens);
    renewing.forConnection(config);
    await renewing.refreshAccessToken();
    tokens = same(await getTokens(integrationId, provider));
  }
  const { accessToken } = tokens;
  if (!accessToken) throw new Error(`${name} token refresh failed`);
  return {
    tokens: { ...tokens, accessToken },
    stillConnected: async () => {
      if (!same(await getTokens(integrationId, provider)).accessToken) {
        throw new ConnectionChangedError();
      }
    },
    failed: (message) => markIntegrationError(integrationId, message, provider, { config }),
    sent: (unsent) =>
      logSync(
        integrationId,
        "FULL",
        unsent ? "PARTIAL" : "SUCCESS",
        1,
        unsent ? 1 : 0,
        unsent,
        provider,
        undefined,
        undefined,
        { config },
      ),
  };
}
