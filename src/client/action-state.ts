/**
 * What a framework installs for server actions when its page starts: the router actions refresh
 * and navigate through, and the interceptor every call goes through. Kept apart from the call
 * path (`./actions`), so a page that installs them loads that path only when it calls an action.
 */

type AnyFunction = (...args: any[]) => any;

/** How actions reach the framework's router. */
export interface ActionNavigator {
  /** Renders the current page again from the server, keeping client state and scroll. */
  refresh?(): Promise<void> | void;
  /** A client navigation to `href`, as the action's redirect. */
  navigate?(href: string): Promise<void> | void;
}

/** A call of a server action, as an interceptor sees it. */
export interface ActionCall {
  id: string;
  /** The export (or inline function) name, when known. */
  name?: string;
  /** The arguments, after any bound with `.bind`. */
  args: readonly unknown[];
}

/** What an interceptor adds to the request it sends. */
export interface ActionRequestInit {
  /** Headers sent with the call. islx's own headers win over one of the same name. */
  headers?: Record<string, string>;
  /**
   * The action only reads. The call waits for the calls made before it that may write, and runs
   * beside other reads; no later call waits for it, and the page does not refresh after it. Known
   * when `next` is called before the interceptor returns; otherwise later calls wait as usual.
   */
  readOnly?: boolean;
  /**
   * Sends the call, in place of the global `fetch`. A framework can add to the request and read its
   * own headers, or its own part of the body, off the answer before the page refreshes or follows
   * a redirect. It returns the answer islx's server made.
   */
  fetch?(url: string, init: RequestInit & { headers: Record<string, string> }): Promise<Response>;
}

/** What a call rejects with when the server answers it with an error status. */
export interface ActionResponseError extends Error {
  response: Response;
}

/**
 * Wraps every server action call: call `next` to make the request, and return what the caller
 * gets. A framework uses it to unwrap what its own server side adds to a result (cache
 * invalidations, a query's cache entry), to turn a returned error back into one it throws, or to
 * send a header its server checks before the action runs, such as the page's deployment.
 */
export type ActionInterceptor = (
  call: ActionCall,
  next: (request?: ActionRequestInit) => Promise<unknown>,
) => Promise<unknown>;

/** @internal A reference's id, sealed values, bound arguments and name. */
export interface ClientReference {
  id: string;
  token?: string;
  bound: unknown[];
  /** The action's name, for hooks: the export name of an imported action. */
  name?: string;
}

/** @internal The page's action state, shared by every copy of this module. */
export interface ClientState {
  interceptor?: ActionInterceptor;
  navigator: ActionNavigator;
  queue: Promise<unknown>;
  references: Map<string, AnyFunction>;
  info: WeakMap<object, ClientReference>;
}

const STATE_KEY = Symbol.for("islx.actions.client");

/** @internal */
export function state(): ClientState {
  const scope = globalThis as typeof globalThis & Record<symbol, ClientState | undefined>;
  return (scope[STATE_KEY] ??= {
    navigator: {},
    queue: Promise.resolve(),
    references: new Map(),
    info: new WeakMap(),
  });
}

/** Connects actions to the framework's router. */
export function setActionNavigator(navigator: ActionNavigator): void {
  state().navigator = navigator;
}

/** Installs the framework's interceptor for server action calls (one; a later call replaces it). */
export function setActionInterceptor(interceptor: ActionInterceptor | undefined): void {
  state().interceptor = interceptor;
}
