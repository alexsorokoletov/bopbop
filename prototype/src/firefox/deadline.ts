// A tool call past its deadline must not change the page: the agent already got an error and may retry. Both
// Firefox transports check each command when they send it (a step can pass the deadline while it waits for an
// answer). Only reads and cleanup still go out; anything not listed here counts as a change.
import { checkCall, callExpired } from '../call.ts';

/** Add-on link commands that only read, or clean up after the agent. */
const RELAY_SAFE = new Set(['tabs.list', 'viewport', 'screenshot', 'childFrame', 'mark', 'unmark', 'ov', 'label', 'input.backend', 'bidi.element']);
/** Page agent functions (method "call") that only read the page. */
const PAGE_READS = new Set([
  'canvasBox',
  'checked',
  'comboState',
  'effect',
  'fileInputIn',
  'frameBox',
  'info',
  'locate',
  'markdown',
  'modal',
  'optionRef',
  'origin',
  'point',
  'quietStart',
  'quietState',
  'rect',
  'scrollState',
  'snapshot',
  'takeDialogLog',
  'text',
  'waitFor',
]);
/** BiDi commands that only read, release held input or clean up (a dialog an earlier step opened would block the tab). */
const BIDI_SAFE = new Set([
  'session.new',
  'session.subscribe',
  'session.unsubscribe',
  'session.end',
  'browsingContext.getTree',
  'browsingContext.handleUserPrompt',
  'input.releaseActions',
  'script.disown',
  'network.getData',
  'network.disownData',
  'network.removeDataCollector',
]);

/** Throws when the running call has passed its deadline and this add-on command could change the page. */
export function checkRelayCommand(method: string, params: { fn?: unknown }): void {
  if (!callExpired()) return;
  const fn = String(params.fn);
  if (method === 'call' ? PAGE_READS.has(fn) : RELAY_SAFE.has(method)) return;
  checkCall(method === 'call' ? `${fn} in the page` : `sending ${method}`);
}

/** Throws when the running call has passed its deadline and this BiDi command could change the page. */
export function checkBidiCommand(method: string): void {
  if (!callExpired() || BIDI_SAFE.has(method)) return;
  checkCall(`sending ${method}`);
}
