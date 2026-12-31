import { CONNECT_OAUTH_SCOPES, DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import type { RelayClientTracingConfig } from "@t3tools/shared/relayTracing";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";

import { hasCloudPublicConfig } from "./hasCloudPublicConfig.ts";

export { hasCloudPublicConfig };

/** The dormant Connect code reads only these values; see hasCloudPublicConfig.ts. */
const connectUnavailable = Config.fail(
  new ConfigProvider.SourceError({ message: "T3 Connect is not available in iglo.code." }),
);

export const relayUrlConfig: Config.Config<string> = connectUnavailable;

export const hostedAppUrlConfig = Config.succeed(DEFAULT_HOSTED_APP_URL);

export const agentApprovalAppUrlConfig = hostedAppUrlConfig;

export const clerkPublishableKeyConfig: Config.Config<string> = connectUnavailable;

export interface CloudCliOAuthConfig {
  readonly tokenEndpoint: string;
  readonly deviceAuthorizationEndpoint: string;
  readonly clientId: string;
  readonly loopbackPort: number;
  readonly redirectUri: string;
  readonly scopes: typeof CONNECT_OAUTH_SCOPES;
}

export const cloudCliOAuthConfig: Config.Config<CloudCliOAuthConfig> = connectUnavailable;

export function resolveRelayClientTracingConfig(): RelayClientTracingConfig | null {
  return null;
}
