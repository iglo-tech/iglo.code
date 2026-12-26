import {
  type ArdiaProfile,
  type PreviewOpenInput,
  type PreviewSessionSnapshot,
  PreviewProfileError,
} from "@t3tools/contracts/preview";
import type * as Effect from "effect/Effect";

export interface ProfileResolver {
  readonly list: Effect.Effect<ReadonlyArray<ArdiaProfile>, PreviewProfileError>;
  readonly resolve: (input: PreviewOpenInput) => Effect.Effect<
    {
      readonly profileId: string;
      readonly native: ArdiaProfile;
    },
    PreviewProfileError
  >;
}

type Sessions = ReadonlyMap<string, PreviewSessionSnapshot>;

export function profileConflict(
  sessions: Sessions,
  profile: string,
  threadId: string | null,
  exclusive: boolean,
) {
  return Array.from(sessions.values()).some(
    (session) =>
      session.ardiaProfile?.id === profile &&
      session.threadId !== threadId &&
      (exclusive || session.ardiaProfile.exclusive),
  );
}

// Only publish the change in use. No thread names, IDs or page details cross threads.
export function updateSharing(sessions: Map<string, PreviewSessionSnapshot>) {
  const firstOwner = new Map<string, string>();
  const shared = new Set<string>();
  for (const { ardiaProfile, threadId } of sessions.values()) {
    if (!ardiaProfile) continue;
    const owner = firstOwner.get(ardiaProfile.id);
    if (owner === undefined) firstOwner.set(ardiaProfile.id, threadId);
    else if (owner !== threadId) shared.add(ardiaProfile.id);
  }
  const changed: PreviewSessionSnapshot[] = [];
  for (const [key, session] of sessions) {
    const profile = session.ardiaProfile;
    if (!profile || profile.shared === shared.has(profile.id)) continue;
    const next = { ...session, ardiaProfile: { ...profile, shared: !profile.shared } };
    sessions.set(key, next);
    changed.push(next);
  }
  return changed;
}
