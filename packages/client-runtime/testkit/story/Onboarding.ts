import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as TokenStore from "../../src/authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
} from "../../src/connection/catalog.ts";
import { BearerConnectionTarget, type ConnectionBlockedError } from "../../src/connection/model.ts";
import { prepareBearerConnectionUpdate } from "../../src/connection/onboarding.ts";
import { doStep, expectStep } from "./Actors.ts";
import { createStoryStore, type ClientStoryState, type HostRef, type StoryStep } from "./Runner.ts";

const onboardingStore = createStoryStore(() => ({
  rememberedRelayGenerations: new Map<
    string,
    { readonly generation: number; readonly learnedRouteId: string }
  >(),
}));

const allRoutes = (entry: ConnectionCatalogEntry) => [
  { target: entry.target, profile: entry.profile },
  ...(entry.alternateRoutes ?? []),
];

const findLearnedRouteId = (entry: ConnectionCatalogEntry): string => {
  const learned = allRoutes(entry).find(
    (r) =>
      Option.isSome(r.profile) &&
      r.profile.value._tag === "BearerConnectionProfile" &&
      r.profile.value.learned === true,
  );
  expect(learned).toBeDefined();
  if (learned === undefined || learned.target._tag !== "BearerConnectionTarget") {
    throw new Error(`No learned BearerConnectionTarget found for '${entry.target.environmentId}'`);
  }
  return learned.target.connectionId;
};

const requireEntry = Effect.fn("OnboardingStory.requireEntry")(function* (
  state: ClientStoryState,
  ref: HostRef,
) {
  const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(ref.environmentId);
  if (entry === undefined) throw new Error(`Environment '${ref.environmentId}' is not registered`);
  return entry;
});

export const Onboarding = {
  expectPairBlocked(
    ref: HostRef,
    options: {
      readonly host?: string;
      readonly pairingCode: string;
      readonly expectedEnvironmentId?: EnvironmentId;
      readonly reason: ConnectionBlockedError["reason"];
      readonly traceId?: string;
      readonly expectZeroTokenExchanges?: boolean;
    },
  ): StoryStep {
    return expectStep(`pairing ${ref.environmentId} blocked (${options.reason})`, (state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          state.onboarding().registerPairing({
            host: options.host ?? ref.options.httpBaseUrl,
            pairingCode: options.pairingCode,
            ...(options.expectedEnvironmentId === undefined
              ? {}
              : { expectedEnvironmentId: options.expectedEnvironmentId }),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const fail = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
        expect(fail?._tag).toBe("Fail");
        if (fail?._tag === "Fail") {
          expect(fail.error).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: options.reason,
            ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
          });
        }
        if (options.expectZeroTokenExchanges === true) {
          expect(
            state.host(ref).httpRequests.filter((r) => r.pathname === "/oauth/token"),
          ).toHaveLength(0);
        }
      }),
    );
  },

  expectTokenExchangeRequest(
    ref: HostRef,
    expected: {
      readonly subjectToken: string;
      readonly omitScope?: boolean;
      readonly clientLabel?: string;
      readonly clientDeviceType?: string;
      readonly clientOs?: string;
    },
  ): StoryStep {
    return expectStep(`verify /oauth/token request on ${ref.environmentId}`, (state) => {
      const tokenReq = state.host(ref).httpRequests.find((r) => r.pathname === "/oauth/token");
      expect(tokenReq).toBeDefined();
      const form = new URLSearchParams(tokenReq?.body ?? "");
      expect(form.get("subject_token")).toBe(expected.subjectToken);
      if (expected.omitScope === true) expect(form.has("scope")).toBe(false);
      if (expected.clientLabel !== undefined)
        expect(form.get("client_label")).toBe(expected.clientLabel);
      if (expected.clientDeviceType !== undefined) {
        expect(form.get("client_device_type")).toBe(expected.clientDeviceType);
      }
      if (expected.clientOs !== undefined) expect(form.get("client_os")).toBe(expected.clientOs);
    });
  },

  expectBearerUrlUpdate(
    ref: HostRef,
    options: {
      readonly connectionId?: string;
      readonly httpBaseUrl: string;
      readonly expectedHttpBaseUrl: string;
      readonly expectedWsBaseUrl: string;
    },
  ): StoryStep {
    return expectStep(`prepareBearerConnectionUpdate normalizes ${options.httpBaseUrl}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        const connectionId =
          options.connectionId ?? `bearer:${ref.environmentId}:${ref.options.httpBaseUrl}`;
        const cred = state.storage.credentials.get(connectionId);
        if (cred === undefined) throw new Error(`No credential found for '${connectionId}'`);
        const updated = yield* prepareBearerConnectionUpdate({
          input: { environmentId: ref.environmentId, httpBaseUrl: options.httpBaseUrl },
          entry: Option.some(entry),
          credential: Option.some(cred),
        });
        expect(updated.profile).toMatchObject({
          httpBaseUrl: options.expectedHttpBaseUrl,
          wsBaseUrl: options.expectedWsBaseUrl,
        });
        expect(updated.target.environmentId).toBe(ref.environmentId);
      }),
    );
  },

  pairDirectly(
    ref: HostRef,
    options?: {
      readonly expectFailure?: boolean;
      readonly expectRevokedPairingLinks?: ReadonlyArray<string>;
      readonly expectZeroPairingMints?: boolean;
    },
  ): StoryStep {
    return doStep(
      `pairDirectly ${options?.expectFailure ? "fails " : ""}on ${ref.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const routeId = findLearnedRouteId(yield* requireEntry(state, ref));
          const call = state
            .onboarding()
            .pairDirectly({ environmentId: ref.environmentId, routeId });
          if (options?.expectFailure === true) {
            expect(Exit.isFailure(yield* Effect.exit(call))).toBe(true);
            if (options.expectRevokedPairingLinks !== undefined) {
              expect(state.host(ref).revokedPairingLinks).toEqual(
                options.expectRevokedPairingLinks,
              );
            }
            if (options.expectZeroPairingMints === true) {
              expect(
                state
                  .host(ref)
                  .httpRequests.filter((r) => r.pathname === "/api/auth/pairing-token"),
              ).toHaveLength(0);
            }
            return;
          }
          yield* call;
        }),
    );
  },

  rememberRelayGeneration(ref: HostRef, as: string): StoryStep {
    return doStep(`remember relayGeneration '${as}' for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const learnedRouteId = findLearnedRouteId(yield* requireEntry(state, ref));
        const generation = yield* state.registry().relayGeneration;
        onboardingStore
          .get(state)
          .rememberedRelayGenerations.set(as, { generation, learnedRouteId });
      }),
    );
  },

  expectStaleDirectPairingRejected(
    ref: HostRef,
    options: {
      readonly rememberedKey: string;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
    },
  ): StoryStep {
    return expectStep(
      `stale directPairing registration rejected for ${ref.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const saved = onboardingStore
            .get(state)
            .rememberedRelayGenerations.get(options.rememberedKey);
          if (saved === undefined)
            throw new Error(`No remembered relay generation '${options.rememberedKey}'`);
          const label = state.host(ref).descriptor.label;
          const connectionId = "bearer:stale-direct";
          const registered = yield* state.registry().register(
            new BearerConnectionRegistration({
              target: new BearerConnectionTarget({
                environmentId: ref.environmentId,
                label,
                connectionId,
              }),
              profile: new BearerConnectionProfile({
                connectionId,
                environmentId: ref.environmentId,
                label,
                httpBaseUrl: options.httpBaseUrl,
                wsBaseUrl: options.wsBaseUrl,
                pairedOver: "t3-connect",
              }),
              credential: new BearerConnectionCredential({ token: "stale-tok" }),
            }),
            { directPairing: { generation: saved.generation, routeId: saved.learnedRouteId } },
          );
          expect(registered).toBe(false);
        }),
    );
  },

  prepareRoute(ref: HostRef, options?: { readonly expectFailure?: boolean }): StoryStep {
    return doStep(`resolver.prepare ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const call = state.resolver().prepare(yield* requireEntry(state, ref));
        if (options?.expectFailure === true)
          expect(Exit.isFailure(yield* Effect.exit(call))).toBe(true);
        else yield* call;
      }),
    );
  },

  seedStaleDpopToken(ref: HostRef): StoryStep {
    return doStep(`seed stale DPoP token for ${ref.environmentId}`, (state) => {
      const host = state.host(ref);
      state.storage.dpopTokens.set(
        ref.environmentId,
        new TokenStore.RemoteDpopAccessToken({
          environmentId: ref.environmentId,
          accountId: "account-1",
          label: host.descriptor.label,
          endpoint: {
            httpBaseUrl: host.httpBaseUrl,
            wsBaseUrl: host.wsBaseUrl,
            providerKind: "cloudflare_tunnel",
          },
          accessToken: "stale-dpop",
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
          dpopThumbprint: "thumbprint-1",
        }),
      );
    });
  },

  expectRoutes(
    ref: HostRef,
    expected: {
      readonly pairedOverConnect?: boolean;
      readonly includes?: ReadonlyArray<ConnectionCatalogEntry["target"]["_tag"]>;
      readonly excludes?: ReadonlyArray<ConnectionCatalogEntry["target"]["_tag"]>;
      readonly serverUpdateRequiredCleared?: boolean;
    },
  ): StoryStep {
    return expectStep(`verify onboarding routes for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        if (expected.serverUpdateRequiredCleared === true) {
          expect(entry.serverUpdateRequired).toBeUndefined();
        }
        if (expected.pairedOverConnect === true) {
          const paired = allRoutes(entry).find(
            (r) =>
              Option.isSome(r.profile) &&
              r.profile.value._tag === "BearerConnectionProfile" &&
              r.profile.value.pairedOver === "t3-connect",
          );
          expect(paired).toBeDefined();
          if (
            paired !== undefined &&
            Option.isSome(paired.profile) &&
            paired.profile.value._tag === "BearerConnectionProfile"
          ) {
            expect(paired.profile.value.learned).toBeUndefined();
          }
        }
        const tags = allRoutes(entry).map((r) => r.target._tag);
        for (const tag of expected.includes ?? []) expect(tags).toContain(tag);
        for (const tag of expected.excludes ?? []) expect(tags).not.toContain(tag);
      }),
    );
  },

  expectStorage(
    ref: HostRef,
    expected: {
      readonly routeCount?: number;
      readonly credential?: {
        readonly connectionId?: string;
        readonly tag: "DpopConnectionCredential" | "BearerConnectionCredential";
      };
      readonly someCredentialTag?: "DpopConnectionCredential" | "BearerConnectionCredential";
      readonly storedBearerToken?: string;
      readonly removedCleanly?: true;
    },
  ): StoryStep {
    return expectStep(`verify onboarding storage for ${ref.environmentId}`, (state) => {
      if (expected.routeCount !== undefined) {
        if (expected.routeCount === 0)
          expect(state.storage.targetsByEnv.has(ref.environmentId)).toBe(false);
        else
          expect(state.storage.targetsByEnv.get(ref.environmentId) ?? []).toHaveLength(
            expected.routeCount,
          );
      }
      if (expected.credential !== undefined) {
        const connectionId =
          expected.credential.connectionId ??
          `bearer:${ref.environmentId}:${ref.options.httpBaseUrl}`;
        expect(state.storage.credentials.get(connectionId)?._tag).toBe(expected.credential.tag);
      }
      if (expected.someCredentialTag !== undefined) {
        expect(
          Array.from(state.storage.credentials.values()).some(
            (c) => c._tag === expected.someCredentialTag,
          ),
        ).toBe(true);
      }
      if (expected.storedBearerToken !== undefined) {
        const storedCred = Array.from(state.storage.credentials.values())[0];
        expect(storedCred?._tag === "BearerConnectionCredential" && storedCred.token).toBe(
          expected.storedBearerToken,
        );
      }
      if (expected.removedCleanly !== undefined) {
        expect(state.storage.profiles.size).toBe(0);
        expect(state.storage.credentials.size).toBe(0);
        expect(state.storage.dpopTokens.has(ref.environmentId)).toBe(false);
      }
    });
  },
};
