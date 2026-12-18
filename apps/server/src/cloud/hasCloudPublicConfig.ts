/**
 * iglo.code does not run T3 Connect. No env var or build define configures the relay, Clerk, or
 * the hosted app, so relay or Clerk settings left in the environment for the upstream app cannot
 * turn it on. Kept in its own module so the CLI entry reads it without loading Connect config.
 */
export const hasCloudPublicConfig: boolean = false;
