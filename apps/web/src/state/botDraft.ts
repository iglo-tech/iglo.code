import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";

/** iglo.code fork: whether a new-thread draft starts a bot. Every draft starts off. */
export const draftBotAtom = Atom.family((_draftId: string) =>
  Atom.make(false).pipe(Atom.keepAlive),
);

/** The draft's bot switch as a bootstrap field for the command that creates the thread. */
export function draftBotField(draftId: string | null): { readonly bot?: true } {
  if (draftId === null) return {};
  return appAtomRegistry.get(draftBotAtom(draftId)) ? { bot: true } : {};
}

/** A draft reused for the next thread, after a send or New thread, starts as a normal one again. */
export function resetDraftBot(draftId: string | null): void {
  if (draftId !== null) appAtomRegistry.set(draftBotAtom(draftId), false);
}
