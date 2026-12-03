// The state of the tool call that is running: a call that passed its deadline must stop before its next
// browser action (the agent already got an error and may retry). AsyncLocalStorage follows the call through awaits.
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage<{ expired: boolean }>();

const running = new Set<{ expired: boolean }>();
/** Tool calls in progress that have not passed their deadline (idle detach waits until there are none). A call
 *  past its deadline counts no more: its command may never be answered, and the agent already got an error. */
export const callsRunning = () => [...running].filter((s) => !s.expired).length;

export function runCall<T>(state: { expired: boolean }, fn: () => T): T {
  running.add(state);
  let r: T;
  try {
    r = store.run(state, fn);
  } catch (e) {
    running.delete(state);
    throw e;
  }
  if (r instanceof Promise) r.finally(() => running.delete(state)).catch(() => {});
  else running.delete(state);
  return r;
}

/** True when the running tool call has passed its deadline. */
export const callExpired = (): boolean => store.getStore()?.expired === true;

/** Throws when the running tool call has passed its deadline: call it before each browser action. */
export function checkCall(what: string): void {
  if (callExpired()) throw new Error(`stopped before ${what}: this call passed its deadline`);
}

const quiet = new AsyncLocalStorage<true>();
/** Runs fn as background work (the overlay heartbeat): its commands are not activity, so idle detach still
 *  lets go of the tabs. */
export const inBackground = <T>(fn: () => T): T => quiet.run(true, fn);
export const isBackground = (): boolean => quiet.getStore() === true;

/** Runs fn outside any tool call: shared work (creating the controller, pairing) must not stop with one call. */
export const outsideCall = <T>(fn: () => T): T => store.exit(fn);
