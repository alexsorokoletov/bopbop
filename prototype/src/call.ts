// The state of the tool call that is running: a call that passed its deadline must stop before its next
// browser action (the agent already got an error and may retry). AsyncLocalStorage follows the call through awaits.
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage<{ expired: boolean }>();

export const runCall = <T>(state: { expired: boolean }, fn: () => T): T => store.run(state, fn);

/** True when the running tool call has passed its deadline. */
export const callExpired = (): boolean => store.getStore()?.expired === true;

/** Throws when the running tool call has passed its deadline: call it before each browser action. */
export function checkCall(what: string): void {
  if (callExpired()) throw new Error(`stopped before ${what}: this call passed its deadline`);
}

/** Runs fn outside any tool call: shared work (creating the controller, pairing) must not stop with one call. */
export const outsideCall = <T>(fn: () => T): T => store.exit(fn);
