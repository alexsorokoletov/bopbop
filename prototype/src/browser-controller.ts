// What the MCP tools call on a browser. The Chrome Controller and the FirefoxController both have these members,
// with the same signatures, so buildServer() serves either one without a cast.
import type { Controller } from './controller.ts';
import type { OverlayTab } from './overlay.ts';

type ToolMethods =
  | 'act'
  | 'closeOthers'
  | 'closeTab'
  | 'console'
  | 'current'
  | 'duplicateTab'
  | 'emulate'
  | 'evaluate'
  | 'extract'
  | 'fetch'
  | 'listTabs'
  | 'navigate'
  | 'network'
  | 'perf'
  | 'requestTab'
  | 'screenshot'
  | 'selectTab'
  | 'setLabel'
  | 'snapshot'
  | 'tabLine'
  | 'takeNotice'
  | 'text'
  | 'wait';

export type BrowserController = Pick<Controller, ToolMethods> & {
  /** The session's tabs by id (t1, t2, ...); the overlay needs the tab object. */
  tabs: Map<string, { tab: OverlayTab | null }>;
  /** Opens a tab in the agent's group and makes it current; returns its id. */
  newTab(url?: string): Promise<string>;
  /** After the debugger session dropped (Chrome): attach to the tab again. */
  reattachTab(sid?: string): Promise<void>;
};
