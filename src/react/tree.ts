/**
 * Server trees: a page as a serialized React tree, the role React Server Components' Flight
 * payload has, for pages under a layout that hydrates as one React root.
 *
 * A page that cannot hydrate (it is async, or it reads server data) used to keep its client
 * components as islands of their own, which cannot read the layout's context. Instead the server
 * resolves the page into host elements and client-component references, renders that tree, and
 * embeds it as JSON (`<script type="f/tree">`). The browser rebuilds the same tree inside the
 * layout's root, so the page's client components hydrate as the layout's descendants.
 *
 * Anything the resolver cannot represent (a server component that calls hooks, a class component,
 * an unknown element type) renders as server HTML inside `<f-html>`, whose own client components
 * hydrate as islands. A component declared with `defineHostElement` resolves to the element it
 * renders instead. A client component whose props cannot be sent fails the render there, as under
 * React Server Components.
 */
import * as React from "react";
import { NOT_A_VALUE, decodeTagged, encodeLeaf } from "../protocol/codec";
import {
  CHUNK_SCRIPT_TYPE,
  HTML_ELEMENT,
  HTML_TEMPLATE_ELEMENT,
  REFERENCE_TAG,
  STAND_IN_ATTRIBUTE,
  STAND_IN_PREFIX,
  TAG,
  TREE_SCRIPT_TYPE,
  VALUE_SCRIPT_TYPE,
} from "../protocol/wire";
import { createServerReference } from "../client/actions";
import {
  fillTemplates,
  hasArrived,
  hasPendingContent,
  whenStreamed,
} from "../client/streamed-script";
import { getValueStore, type ValueStore } from "../client/value-store";
import {
  getClientReference,
  getHostElement,
  getIslandServerHook,
  isolateIslands,
  mergeSlotHostProps,
  useNonce,
} from "./island";
import { treeListeners, type TreeUpdateListener } from "./tree-updates";

// A bundled server reads each export of a namespace through a getter. A tree reads these for every
// value.
const isValidElement = React.isValidElement;
const Fragment = React.Fragment;
const StrictMode = React.StrictMode;
const Suspense = React.Suspense;

const MEMO_TYPE = Symbol.for("react.memo");
const FORWARD_REF_TYPE = Symbol.for("react.forward_ref");
/** The element around server HTML a tree cannot represent; its `name` is the HTML's id. */
const SERVER_HTML_TAG = HTML_ELEMENT;
/**
 * Marks a navigation response that carries only the page's payload. The browser rebuilds such a
 * page in its layout's React root and never shows its HTML, so the server leaves the HTML out.
 */
export const PAYLOAD_ONLY_ATTRIBUTE = "partial";
/** Marks the script of a chunk that no component had rendered when it was sent. */
const LATE_CHUNK_ATTRIBUTE = "late";
const SERVER_HTML_ATTRIBUTE = "name";
/**
 * On a host element inside a server tree whose children are plain HTML: the payload leaves its
 * children out, and the browser renders the element with the HTML it already shows (or the HTML a
 * client component's template keeps). The value names it like an `<f-html>` part.
 */
const STATIC_HTML_ATTRIBUTE = HTML_ELEMENT;
/**
 * Children whose JSON is shorter than this stay in the payload: the attribute that names a static
 * element costs about as much.
 */
const STATIC_HTML_MIN_JSON = 64;
// Elements whose subtree never becomes static HTML: their state lives in the DOM or React reads
// their content (forms and their fields, media), the parser treats them specially, or they load
// something when created.
const DYNAMIC_HTML_TAGS = /* @__PURE__ */ new Set([
  "audio",
  "button",
  "canvas",
  "details",
  "dialog",
  "embed",
  "form",
  "iframe",
  "img",
  "input",
  "link",
  "math",
  "meta",
  "noscript",
  "object",
  "option",
  "picture",
  "script",
  "select",
  "source",
  "style",
  "svg",
  "template",
  "textarea",
  "title",
  "video",
]);
const OUTLET = Symbol.for("islx.react.outlet");

/**
 * Where a layout rendered as a server tree places the page (or another outlet, by `name`). The
 * tree records the outlet, and the server and the browser render what they are given there.
 */
export function Outlet(_props: { name?: string }): null {
  return null;
}
(Outlet as unknown as { [OUTLET]: true })[OUTLET] = true;

// The HTML parser moves or drops a custom element placed inside these, so a subtree that needs a
// `<f-html>` wrapper there is wrapped at the nearest ancestor outside them instead.
const PARSER_SENSITIVE_TAGS = /* @__PURE__ */ new Set([
  "caption",
  "colgroup",
  "datalist",
  "head",
  "html",
  "iframe",
  "math",
  "noscript",
  "optgroup",
  "option",
  "script",
  "select",
  "style",
  "svg",
  "table",
  "tbody",
  "td",
  "template",
  "textarea",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
]);

type TreeValue = null | boolean | number | string | TreeValue[] | { [key: string]: TreeValue };

/** Thrown where the resolver cannot represent a node; the node then renders as server HTML. */
class UnsupportedNode extends Error {}
/** An unsupported node inside a parser-sensitive element; its outermost such ancestor wraps. */
class UnsupportedInParserSensitiveElement extends Error {}

/** A promise that carries how it settled, the way React's `use` marks one. */
type SettledPromise<T> = Promise<T> & { status?: string; value?: T; reason?: unknown };

/** What a value needs from the page around its tree: server HTML and Suspense chunks, by id. */
interface TreeParts {
  html: number[];
  chunks: number[];
}

interface TreeResolver {
  component(reference: string, exportName: string): React.ComponentType<any>;
  chunk(id: number): SettledPromise<React.ReactNode>;
  serverHtml(id: number, key: React.Key | null): React.ReactElement;
  /**
   * After a client component: the `parts` its props carry that it did not render (the content of a
   * closed dialog), for the browser to render when the component does.
   */
  unrendered(parts: TreeParts): React.ReactNode;
  /** The server notes here that a Suspense boundary renders. */
  boundary?(id: number, key: React.Key | null, element: React.ReactElement): React.ReactElement;
  /** The browser's resolver for a fallback. Where the content was ready, its parts are not there. */
  fallback?: TreeResolver;
  /** A layout tree's outlet: where the layout renders the page, or another outlet by name. */
  outlet(name: string): React.ReactNode;
  /** The function a server action reference stands for. */
  action(id: string, sealed: string | undefined): unknown;
  /**
   * A host element whose children are static HTML (`s` on an `h` node): the server renders them,
   * and the browser renders the element with the HTML the page shows for it.
   */
  staticHtml?(id: number, type: string, props: Record<string, unknown>): React.ReactElement;
}

type ReactInternals = { H?: unknown; ReactCurrentDispatcher?: { current: unknown } };

function getHooksDispatcherSlot() {
  const runtime = React as unknown as Record<string, ReactInternals | undefined>;
  const react19 = runtime.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (react19 && "H" in react19) {
    return {
      get: () => react19.H,
      set: (value: unknown) => {
        react19.H = value;
      },
    };
  }
  const react18 =
    runtime.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED?.ReactCurrentDispatcher;
  if (react18) {
    return {
      get: () => react18.current,
      set: (value: unknown) => {
        react18.current = value;
      },
    };
  }
  return null;
}

/** One call of a server component, and what its hooks gave it. */
interface ComponentCall {
  state: ResolveState;
  render: (props: unknown, ref?: unknown) => unknown;
  props: unknown;
  forwardRef: boolean;
  promises?: SettledPromise<unknown>[];
  ids?: string[];
  /** How many promises and ids it has asked for since it started. */
  read: number;
  named: number;
  /** The promise that it cannot continue without. */
  waits?: Promise<unknown>;
}

let currentCall: ComponentCall;

const followed = /* @__PURE__ */ new WeakMap<object, SettledPromise<unknown>>();

/** What is known of a component's promise goes on one of our own. It can have properties itself. */
function followThenable(value: PromiseLike<unknown>): SettledPromise<unknown> {
  let promise = followed.get(value);
  if (!promise) {
    promise = followPromise(Promise.resolve(value).then((settled) => settled));
    followed.set(value, promise);
  }
  return promise;
}

/** Ends a component that reads a promise, as React does. It is called again with the value. */
const WAITS = /* @__PURE__ */ Symbol("islx.waits");

/** What the hooks that React Server Components support do there. */
const serverHooks: Record<string, (...args: any[]) => unknown> = {
  use(value: unknown) {
    if (!isThenable(value)) throw new UnsupportedNode("reads a context");
    // The component makes its promises again when it is called again. The first ones count. The
    // others can reject too, which stops the server when nothing follows them.
    const latest = followThenable(value);
    const promise = ((currentCall.promises ??= [])[currentCall.read++] ??= latest);
    if (promise.status === "fulfilled") return promise.value;
    if (promise.status === "rejected") throw promise.reason;
    currentCall.waits = promise;
    throw WAITS;
  },
  useId() {
    const { state } = currentCall;
    // Layouts, pages and islands are trees of their own in one document, each with its scope.
    return ((currentCall.ids ??= [])[currentCall.named++] ??=
      `_${state.idPrefix}S_${(state.nextHookId++).toString(32)}_`);
  },
  useCallback: (callback: unknown) => callback,
  useDebugValue() {},
  useMemo: (create: () => unknown) => create(),
  // What the React Compiler makes of a component. The values of an earlier render never exist here.
  useMemoCache: (size: number) =>
    Array.from({ length: size }, () => Symbol.for("react.memo_cache_sentinel")),
};

// Server components run outside React here. Any other hook reports the component as unsupported
// instead of failing with React's "invalid hook call", and the component renders as server HTML,
// where React runs it with its real dispatcher.
const serverHooksDispatcher = /* @__PURE__ */ new Proxy(serverHooks, {
  get(hooks, name) {
    return (
      hooks[String(name)] ??
      (() => {
        throw new UnsupportedNode(`calls ${String(name)}()`);
      })
    );
  },
});

function callServerComponent(call: ComponentCall): unknown {
  const { render, props } = call;
  const { slot } = call.state;
  const previous = slot?.get();
  const previousCall = currentCall;
  slot?.set(serverHooksDispatcher);
  currentCall = call;
  try {
    const output = call.forwardRef ? render(props, null) : render(props);
    return call.waits && isThenable(output)
      ? output.then(undefined, (error) => callAgain(call, error))
      : output;
  } catch (error) {
    return callAgain(call, error);
  } finally {
    currentCall = previousCall;
    slot?.set(previous);
  }
}

/** Calls a component again once the promise that it reads has settled. */
function callAgain(call: ComponentCall, error: unknown): unknown {
  if (error !== WAITS) throw error;
  const again = () => {
    call.read = call.named = 0;
    call.waits = undefined;
    return callServerComponent(call);
  };
  return call.waits!.then(again, again);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * A host element whose children are static HTML: its tag, its other props and its children, as
 * resolved values or, for children made only of host elements and text, as they were rendered.
 */
type StaticHtml =
  | { type: string; props: { [key: string]: TreeValue }; children: TreeValue; source?: never }
  | { type: string; props: { [key: string]: TreeValue }; source: unknown; children?: never };

/** An attribute value React renders as it is: text, a finite number, or a `style` object of them. */
function plainAttributeSize(value: unknown): number | null {
  if (value === null || typeof value === "boolean") return 5;
  if (typeof value === "string") return value.length + 2;
  if (typeof value === "number") return Number.isFinite(value) ? String(value).length : null;
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return null;
  let size = 2;
  for (const [name, entry] of Object.entries(value)) {
    if (entry !== null && typeof entry === "object") return null;
    const entrySize = plainAttributeSize(entry);
    if (entrySize === null) return null;
    size += name.length + entrySize + 4;
  }
  return size;
}

/**
 * The JSON length of a node's tree when it holds only host elements, fragments and text that React
 * renders as they are (no components, functions or tagged values), or null. The resolver leaves
 * such children unresolved: the server renders them as they came. `sizes` holds the answers for
 * the elements met so far in this render.
 */
function plainHostSize(node: unknown, sizes: Map<object, number | null>): number | null {
  if (node === null || node === undefined || typeof node === "boolean") return 5;
  if (typeof node === "string") return node.length + 2;
  if (typeof node === "number") return Number.isFinite(node) ? String(node).length : null;
  if (Array.isArray(node)) {
    let size = node.length + 1;
    for (const entry of node) {
      const entrySize = plainHostSize(entry, sizes);
      if (entrySize === null) return null;
      size += entrySize;
    }
    return size;
  }
  if (!isValidElement(node)) return null;
  const known = sizes.get(node);
  if (known !== undefined) return known;
  let size: number | null = null;
  const type = node.type;
  const props = (node.props ?? {}) as Record<string, unknown>;
  if (type === Fragment) {
    size = plainHostSize(props.children, sizes);
    if (size !== null) size += 12;
  } else if (typeof type === "string" && !DYNAMIC_HTML_TAGS.has(type)) {
    size = type.length + 30;
    for (const name of Object.keys(props)) {
      const value = props[name];
      if (value === undefined || (name === "ref" && value === null)) continue;
      const valueSize =
        name === "children"
          ? plainHostSize(value, sizes)
          : name === "ref" || typeof value === "function"
            ? null
            : plainAttributeSize(value);
      if (valueSize === null) {
        size = null;
        break;
      }
      size += name.length + valueSize + 4;
    }
  }
  sizes.set(node, size);
  return size;
}

interface ResolveContext {
  parserSensitive: boolean;
  /** Inside a client component's prop other than `children`, which it may read rather than render. */
  elementProp?: true;
}

interface ResolveState {
  nextId: number;
  /** Where React keeps the hooks that components call. */
  slot: ReturnType<typeof getHooksDispatcherSlot>;
  /** For the ids that `useId` makes. */
  idPrefix: string;
  nextHookId: number;
  components: Map<string, React.ComponentType<any>>;
  serverHtml: Map<number, React.ReactNode>;
  chunks: Map<number, { encoded: Promise<TreeValue>; chunk?: SettledPromise<React.ReactNode> }>;
  /** Server actions the tree passes, by id: the server renders them as themselves. */
  actions: Map<string, unknown>;
  /**
   * The children of host elements whose children are static HTML, by id, when this tree leaves
   * them out of its payload: a render whose HTML reaches the browser (not a `partial` navigation).
   */
  staticHtml?: Map<number, StaticHtml>;
  /**
   * Whether a client component receives a server HTML part as a prop, which it may clone with
   * props of its own (`asChild`, `render`): only rendering that component shows the part then.
   */
  clonableParts?: true;
  /**
   * plainHostSize's answers for this render, by element: the resolver asks again for the children
   * of every element it walks into. A Map that ends with the render costs about a quarter of what
   * writing every element of every page into a module-wide WeakMap did.
   */
  hostSizes?: Map<object, number | null>;
}

/** What the components of a tree get: their hooks, and the ids of a tree with this scope. */
function createComponentState(
  scope = "",
): Pick<ResolveState, "nextId" | "slot" | "idPrefix" | "nextHookId"> {
  return {
    slot: getHooksDispatcherSlot(),
    nextId: 0,
    // Any scope is part of an id that a CSS selector can name.
    idPrefix: scope.replace(/[^a-z0-9]/gi, (char) => `_${char.charCodeAt(0).toString(16)}`),
    nextHookId: 1,
  };
}

function isServerHtmlPart(value: TreeValue): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && value.$ === "x";
}

function serverHtmlNode(
  state: ResolveState,
  node: React.ReactNode,
  key: React.Key | null,
  context: ResolveContext,
): TreeValue {
  if (context.parserSensitive) throw new UnsupportedInParserSensitiveElement();
  const id = state.nextId++;
  state.serverHtml.set(id, node);
  return key === null ? { $: "x", i: id } : { $: "x", i: id, k: String(key) };
}

/**
 * Resolved host elements and fragments that are plain HTML (nothing to rebuild), with the JSON
 * length of their node once any static element inside is inlined. Children resolve before their
 * parent, so each node is classified once from its children's entries.
 */
const staticSizes = /* @__PURE__ */ new WeakMap<object, number>();

/** The JSON length of a resolved value that is plain HTML, or null when it holds anything else. */
function staticSize(value: TreeValue): number | null {
  if (value === null || typeof value !== "object") return JSON.stringify(value).length;
  if (Array.isArray(value)) {
    let size = value.length + 1;
    for (const entry of value) {
      const entrySize = staticSize(entry);
      if (entrySize === null) return null;
      size += entrySize;
    }
    return size;
  }
  return staticSizes.get(value) ?? null;
}

/** Records a fragment as plain HTML when its children are. */
function classifyStaticFragment(state: ResolveState, node: { [key: string]: TreeValue }) {
  if (!state.staticHtml) return node;
  const childrenSize = staticSize(node.c as TreeValue);
  if (childrenSize !== null) {
    const { c: _children, ...rest } = node;
    staticSizes.set(node, JSON.stringify(rest).length + 5 + childrenSize);
  }
  return node;
}

/** Data an attribute renders from as it is (a `style` object, a string): nothing tagged. */
function isPlainData(value: TreeValue): boolean {
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) return value.every(isPlainData);
  return !("$" in value) && Object.values(value).every(isPlainData);
}

/**
 * `value` with the static elements directly in it (through arrays and fragments) given their
 * children back, so only the outermost element is static. Deeper ones are inlined already: a
 * static element that is not itself one holds less than `STATIC_HTML_MIN_JSON`, so none inside.
 */
function inlineStaticHtml(staticHtml: Map<number, StaticHtml>, value: TreeValue): TreeValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => inlineStaticHtml(staticHtml, entry));
  if (value.$ === "f") return { ...value, c: inlineStaticHtml(staticHtml, value.c as TreeValue) };
  if (typeof value.s !== "number") return value;
  const { s: id, ...element } = value;
  // Only resolved entries are inlined: an element whose children stayed unresolved is not recorded
  // as static HTML, so its parent never inlines it.
  const children = staticHtml.get(id)!.children as TreeValue;
  staticHtml.delete(id);
  return { ...element, p: { ...(value.p as { [key: string]: TreeValue }), children } };
}

/**
 * Records a resolved host element as plain HTML when it is one, and returns the id under which its
 * children stay out of the payload, or null when they stay in: they hold anything to rebuild,
 * React manages the element's content, the parser treats it specially, or they are too small to be
 * worth the attribute that names them.
 */
function staticHtmlId(
  state: ResolveState,
  type: string,
  resolved: { [key: string]: TreeValue },
  stub: boolean,
): { size: number; id: number | null } | null {
  const staticHtml = state.staticHtml;
  if (!staticHtml || DYNAMIC_HTML_TAGS.has(type)) return null;
  const { children, ...props } = resolved;
  for (const prop of Object.values(props)) if (!isPlainData(prop)) return null;
  const childrenSize = children === undefined ? 0 : staticSize(children);
  if (childrenSize === null) return null;
  // The node's JSON: `{"$":"h","t":…,"p":{…,"children":…}}`, near enough for a threshold.
  const size = JSON.stringify(props).length + type.length + 30 + childrenSize;
  if (!stub || children === undefined || "dangerouslySetInnerHTML" in resolved) {
    return { size, id: null };
  }
  if (childrenSize < STATIC_HTML_MIN_JSON) return { size, id: null };
  const id = state.nextId++;
  staticHtml.set(id, { type, props, children: inlineStaticHtml(staticHtml, children) });
  return { size, id };
}

/**
 * A resolved value, or a promise of it while something in the subtree is async (an async
 * component, a promise prop). Synchronous subtrees resolve without a microtask per node.
 */
type MaybePromise<T> = T | Promise<T>;

function after<T, R>(value: MaybePromise<T>, next: (value: T) => MaybePromise<R>): MaybePromise<R> {
  return value instanceof Promise ? value.then(next) : next(value);
}

/** Runs `run`, passing its synchronous throw or its rejection to `onError`. */
function recover<T>(
  run: () => MaybePromise<T>,
  onError: (error: unknown) => MaybePromise<T>,
): MaybePromise<T> {
  let result: MaybePromise<T>;
  try {
    result = run();
  } catch (error) {
    return onError(error);
  }
  return result instanceof Promise ? result.catch(onError) : result;
}

/** Nobody reads these then: their rejection is not the one reported. */
function ignoreRejections(values: readonly unknown[]): void {
  for (const value of values) if (value instanceof Promise) value.catch(() => {});
}

/** Lists that the app gave no keys, in development. React reports them when the server renders. */
const unkeyedLists = /* @__PURE__ */ new WeakSet<readonly TreeValue[]>();

/**
 * Whether React would ask for the key of `item` in a list. It marks the children that JSX writes out
 * with 1, and with 2 those that `React.Children` gave a key because the app did not.
 */
function lacksKey(item: unknown): boolean {
  if (!React.isValidElement(item)) return false;
  const { _store: store } = item as { _store?: { validated?: unknown } };
  // No element has one in production.
  return store !== undefined && (store.validated === 2 || (!store.validated && item.key === null));
}

/** An array's entries, resolved together like `Promise.all(items.map(resolve))`. */
function resolveList(
  state: ResolveState,
  items: readonly unknown[],
  context: ResolveContext,
  above: Ancestors,
): MaybePromise<TreeValue[]> {
  const values: MaybePromise<TreeValue>[] = [];
  let pending = false;
  try {
    for (const item of items) {
      const value = resolveValue(state, item, context, above);
      if (value instanceof Promise) pending = true;
      values.push(value);
    }
  } catch (error) {
    ignoreRejections(values);
    throw error;
  }
  const note = (list: TreeValue[]) => {
    if (items.some(lacksKey)) unkeyedLists.add(list);
    return list;
  };
  return pending ? Promise.all(values).then(note) : note(values as TreeValue[]);
}

/** An object's properties, resolved together, but for those that `isLeftOut` leaves out. */
function resolveObject(
  state: ResolveState,
  object: Record<string, unknown>,
  context: ResolveContext,
  above?: Ancestors,
  isLeftOut?: (name: string, value: unknown) => boolean,
): MaybePromise<{ [key: string]: TreeValue }> {
  const resolved: { [key: string]: TreeValue } = {};
  let pending: Promise<void>[] | undefined;
  try {
    for (const name of Object.keys(object)) {
      const value = object[name];
      if (isLeftOut?.(name, value)) continue;
      const result = resolveValue(state, value, context, above);
      if (name === "__proto__") {
        // An ordinary key, as in JSON.
        Object.defineProperty(resolved, name, {
          value: null,
          configurable: true,
          enumerable: true,
          writable: true,
        });
      }
      if (result instanceof Promise) {
        // Its place among the others.
        resolved[name] = null;
        (pending ??= []).push(result.then((settled) => void (resolved[name] = settled)));
      } else {
        resolved[name] = result;
      }
    }
  } catch (error) {
    if (pending) ignoreRejections(pending);
    throw error;
  }
  return pending ? Promise.all(pending).then(() => resolved) : resolved;
}

/** The children of an element resolve on their own. */
function isLeftOutOfClient(name: string, value: unknown): boolean {
  if (name === "children") return true;
  if (name !== "ref") return false;
  if (value === null) return true;
  throw new UnsupportedNode("receives a ref");
}

function isLeftOutOfHost(name: string, value: unknown): boolean {
  // A client component's undefined prop keeps its key, as in RSC.
  if (value === undefined || isLeftOutOfClient(name, value)) return true;
  if (typeof value === "function") throw new UnsupportedNode(`passes a function to <${name}>`);
  return false;
}

/** The objects around a value, from the inside out. */
interface Ancestors {
  value: object;
  parent?: Ancestors;
}

function nestValue(value: object, parent: Ancestors | undefined): Ancestors {
  for (let ancestor = parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.value === value) throw new UnsupportedNode("passes a circular value");
  }
  return { value, parent };
}

async function resolveThenable(
  state: ResolveState,
  value: PromiseLike<unknown>,
  context: ResolveContext,
  above: Ancestors | undefined,
): Promise<TreeValue> {
  try {
    return { $: "P", v: await resolveValue(state, await value, context, above) };
  } catch (error) {
    if (error instanceof UnsupportedInParserSensitiveElement) throw error;
    throw new UnsupportedNode("passes a promise that does not resolve to a serializable value");
  }
}

function resolveValue(
  state: ResolveState,
  value: unknown,
  context: ResolveContext,
  above?: Ancestors,
): MaybePromise<TreeValue> {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "object") {
    if (isValidElement(value)) {
      return resolveElement(state, value as React.ReactElement<Record<string, unknown>>, context);
    }
    if (Array.isArray(value) && !isThenable(value)) {
      return resolveList(state, value, context, nestValue(value, above));
    }
  }
  // Values JSON cannot hold (Date, BigInt, undefined, …) travel tagged.
  const leaf = encodeLeaf(value);
  if (leaf) return leaf as TreeValue;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : { $: "n", v: String(value) };
  }
  if (typeof value === "function") {
    // A server action passes as a reference the browser can call.
    const reference = getIslandServerHook()?.action(value);
    if (reference) {
      state.actions.set(reference.v as string, value);
      return reference as TreeValue;
    }
  }
  if (typeof value !== "object") throw new UnsupportedNode(`passes a ${typeof value} value`);
  if (isThenable(value)) return resolveThenable(state, value, context, above);
  const own = nestValue(value, above);
  if (value instanceof Map) {
    return after(resolveValue(state, Array.from(value), context, own), (v) => ({ $: "M", v }));
  }
  if (value instanceof Set) {
    return after(resolveValue(state, Array.from(value), context, own), (v) => ({ $: "S", v }));
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new UnsupportedNode("passes a class instance");
  }
  // A key whose value is undefined stays, as `{"$":"u"}`.
  return after(
    resolveObject(state, value as Record<string, unknown>, context, own),
    (object): TreeValue =>
      Object.prototype.hasOwnProperty.call(object, "$") ? { $: "o", v: object } : object,
  );
}

function resolveElement(
  state: ResolveState,
  element: React.ReactElement<Record<string, unknown>>,
  context: ResolveContext,
): MaybePromise<TreeValue> {
  const key = element.key === null || element.key === undefined ? null : String(element.key);
  return recover(
    () => resolveElementType(state, element, key, context),
    (error) => {
      if (error instanceof UnsupportedNode) return serverHtmlNode(state, element, key, context);
      throw error;
    },
  );
}

function resolveElementType(
  state: ResolveState,
  element: React.ReactElement<Record<string, unknown>>,
  key: string | null,
  context: ResolveContext,
): MaybePromise<TreeValue> {
  const withKey = <T extends { [key: string]: TreeValue }>(node: T): T =>
    key === null ? node : { ...node, k: key };
  let type: unknown = element.type;
  const props = element.props ?? {};

  if (typeof type === "string") {
    const tag = type;
    const parserSensitive = context.parserSensitive || PARSER_SENSITIVE_TAGS.has(tag);
    const hostNode = (resolved: { [key: string]: TreeValue }): TreeValue => {
      const html = context.elementProp
        ? null
        : staticHtmlId(state, tag, resolved, !parserSensitive);
      const node =
        html?.id == null
          ? withKey({ $: "h", t: tag, p: resolved })
          : withKey({ $: "h", t: tag, p: state.staticHtml!.get(html.id)!.props, s: html.id });
      if (html) staticSizes.set(node, html.size);
      return node;
    };
    // Children made only of host elements and text stay as they are: the server renders them,
    // and the payload names the element (as `hostNode` would decide, without resolving them).
    const plainChildren =
      state.staticHtml &&
      !parserSensitive &&
      !context.elementProp &&
      !DYNAMIC_HTML_TAGS.has(tag) &&
      props.children !== undefined &&
      !("dangerouslySetInnerHTML" in props)
        ? plainHostSize(props.children, (state.hostSizes ??= new Map()))
        : null;
    return recover(
      () => {
        const { children } = props;
        return after(
          resolveObject(state, props, context, undefined, isLeftOutOfHost),
          (resolved) => {
            if (children === undefined) return hostNode(resolved);
            if (
              plainChildren !== null &&
              plainChildren >= STATIC_HTML_MIN_JSON &&
              Object.values(resolved).every(isPlainData)
            ) {
              const id = state.nextId++;
              state.staticHtml!.set(id, { type: tag, props: resolved, source: children });
              return withKey({ $: "h", t: tag, p: resolved, s: id });
            }
            const childContext: ResolveContext = context.elementProp
              ? { parserSensitive, elementProp: true }
              : { parserSensitive };
            return after(resolveValue(state, children, childContext), (value) => {
              resolved.children = value;
              return hostNode(resolved);
            });
          },
        );
      },
      (error) => {
        if (error instanceof UnsupportedInParserSensitiveElement && !context.parserSensitive) {
          return serverHtmlNode(state, element, key, context);
        }
        throw error;
      },
    );
  }

  if (type === Fragment || type === StrictMode) {
    return after(resolveValue(state, props.children, context), (c) =>
      classifyStaticFragment(state, withKey({ $: "f", c })),
    );
  }

  if (type === Suspense) {
    const id = state.nextId++;
    return after(resolveValue(state, props.fallback, context), (fallback) => {
      const encoded = new Promise<TreeValue>((resolve) =>
        resolve(resolveValue(state, props.children, context)),
      ).catch((error) => {
        if (error instanceof UnsupportedNode) {
          return serverHtmlNode(
            state,
            React.createElement(React.Fragment, null, props.children as React.ReactNode),
            null,
            { parserSensitive: false },
          );
        }
        throw error;
      });
      // Rendering reads the result; a rejection must not be reported before React sees it.
      encoded.catch(() => {});
      state.chunks.set(id, { encoded });
      return withKey({ $: "p", f: fallback, i: id });
    });
  }

  if (typeof type === "function" && (type as { [OUTLET]?: true })[OUTLET]) {
    return withKey({ $: "L", n: String(props.name ?? "children") });
  }

  const clientReference = getClientReference(type);
  if (clientReference) {
    const { children } = props;
    const clientNode = (resolved: { [key: string]: TreeValue }): TreeValue => {
      if (Object.values(resolved).some(isServerHtmlPart)) state.clonableParts = true;
      state.components.set(
        `${clientReference.src}#${clientReference.exportName}`,
        clientReference.Component,
      );
      return withKey({
        $: "c",
        r: clientReference.src,
        e: clientReference.exportName,
        p: resolved,
      });
    };
    return after(
      resolveObject(state, props, { ...context, elementProp: true }, undefined, isLeftOutOfClient),
      (resolved) => {
        if (children === undefined) return clientNode(resolved);
        return after(resolveValue(state, children, context), (value) => {
          resolved.children = value;
          return clientNode(resolved);
        });
      },
    );
  }

  const hostElement = getHostElement(type);
  if (hostElement) {
    const rendered = hostElement(props) as React.ReactElement<Record<string, unknown>>;
    return resolveElement(
      state,
      key === null ? rendered : React.cloneElement(rendered, { key }),
      context,
    );
  }

  let forwardRef = false;
  while (type && typeof type === "object") {
    const typeOf = (type as { $$typeof?: symbol }).$$typeof;
    if (typeOf === MEMO_TYPE) {
      type = (type as { type: unknown }).type;
      if (getClientReference(type) || getHostElement(type)) {
        return resolveElement(
          state,
          React.createElement(type as React.ComponentType<any>, {
            ...props,
            key: element.key,
          }) as React.ReactElement<Record<string, unknown>>,
          context,
        );
      }
      continue;
    }
    if (typeOf === FORWARD_REF_TYPE) {
      type = (type as { render: unknown }).render;
      forwardRef = true;
      break;
    }
    throw new UnsupportedNode("is not a function component");
  }

  if (typeof type !== "function") throw new UnsupportedNode("is not a function component");
  if ((type as { prototype?: { isReactComponent?: unknown } }).prototype?.isReactComponent) {
    throw new UnsupportedNode("is a class component");
  }
  const rendered = callServerComponent({
    state,
    render: type as ComponentCall["render"],
    props,
    forwardRef,
    read: 0,
    named: 0,
  });
  return after(isThenable(rendered) ? Promise.resolve(rendered) : rendered, (value) =>
    after(resolveValue(state, value, context), (resolved) =>
      key === null ? resolved : classifyStaticFragment(state, { $: "f", k: key, c: resolved }),
    ),
  );
}

const EMPTY_HTML = { __html: "" };

const clonedHtmlComponents = /* @__PURE__ */ new WeakMap<
  object,
  React.ComponentType<{ type: string; props: Record<string, unknown>; source: Element }>
>();

/**
 * A static element rebuilt from a parsed document (a navigation's): React renders the element and
 * its children are a copy of the parsed element's, put in before the browser paints. A copy, not
 * the nodes themselves, so the element can render again from the same source.
 */
function getClonedHtmlComponent() {
  const existing = clonedHtmlComponents.get(React.createElement);
  if (existing) return existing;
  function ClonedHtml({
    type,
    props,
    source,
  }: {
    type: string;
    props: Record<string, unknown>;
    source: Element;
  }): React.ReactNode {
    const ref = React.useRef<Element>(null);
    const mounted = React.useRef(false);
    React.useLayoutEffect(() => {
      const element = ref.current;
      if (!element) return;
      const hydrated = !mounted.current && element.firstChild !== null;
      mounted.current = true;
      // Hydrating, the element already shows the page's HTML for it.
      if (hydrated) return;
      element.replaceChildren(...Array.from(source.cloneNode(true).childNodes));
    }, [source]);
    // An empty inner HTML React leaves alone: hydration keeps what the server sent, and the
    // effect puts in the copy.
    return React.createElement(type, {
      ...props,
      ref,
      suppressHydrationWarning: true,
      dangerouslySetInnerHTML: EMPTY_HTML,
    });
  }
  clonedHtmlComponents.set(React.createElement, ClonedHtml);
  return ClonedHtml;
}

const chunkComponents = /* @__PURE__ */ new WeakMap<
  object,
  React.ComponentType<{ chunk: SettledPromise<React.ReactNode> }>
>();

function getChunkComponent() {
  const existing = chunkComponents.get(React.createElement);
  if (existing) return existing;
  // `use` also once the chunk is there. After an attempt that suspended, React takes the first
  // promise it meets for the one of that attempt: without it, a promise in the chunk's own content.
  const ServerTreeChunk = ({ chunk }: { chunk: SettledPromise<React.ReactNode> }) =>
    React.use(chunk as Promise<React.ReactNode>);
  chunkComponents.set(React.createElement, ServerTreeChunk);
  return ServerTreeChunk;
}

/** Notes on a promise how it settled, so `use` reads it at once from then on. */
function followPromise<T>(promise: SettledPromise<T>): SettledPromise<T> {
  promise.then(
    (value) => void Object.assign(promise, { status: "fulfilled", value }),
    (reason) => void Object.assign(promise, { status: "rejected", reason }),
  );
  return promise;
}

/** A promise that `use` reads at once, so rendering `value` does not suspend. */
function fulfilledPromise<T>(value: T): SettledPromise<T> {
  return Object.assign(Promise.resolve(value) as SettledPromise<T>, { status: "fulfilled", value });
}

function createTreeChildren(
  children: TreeValue | undefined,
  resolver: TreeResolver,
  inClient: boolean,
): React.ReactNode[] {
  if (children === undefined) return [];
  const node = createTreeValue(children, resolver, inClient);
  // Spread a static child list the way JSX does, so React does not ask for keys.
  return Array.isArray(children) && !unkeyedLists.has(children)
    ? (node as React.ReactNode[])
    : [node as React.ReactNode];
}

/**
 * In development, React asks for keys in a list, but not in the children that JSX writes out. Here,
 * the `{children}` of a server component are a list like any other. The server checked both, and
 * has React report only the lists that lack keys.
 */
function markKeysChecked(items: unknown[], lackKeys: boolean): unknown[] {
  for (const item of items) {
    if (!React.isValidElement(item)) continue;
    const { _store: store } = item as { _store?: { validated?: unknown } };
    if (!store) break;
    if (!lackKeys) store.validated = 1;
    else if (item.key !== null) store.validated = 2;
  }
  return items;
}

function createTreeProps(
  props: { [key: string]: TreeValue },
  resolver: TreeResolver,
  key: TreeValue | undefined,
  inClient: boolean,
): { props: Record<string, unknown>; children: React.ReactNode[] } {
  const { children, ...rest } = props;
  const created: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(rest)) {
    created[name] = createTreeValue(value, resolver, inClient);
  }
  if (typeof key === "string") created.key = key;
  return { props: created, children: createTreeChildren(children, resolver, inClient) };
}

/** Adds the parts and static elements that `value` needs to `parts`. */
function collectParts(value: TreeValue, parts: TreeParts = { html: [], chunks: [] }): TreeParts {
  if (value === null || typeof value !== "object") return parts;
  if (Array.isArray(value)) {
    for (const entry of value) collectParts(entry, parts);
    return parts;
  }
  if (value.$ === "x") {
    parts.html.push(value.i as number);
    return parts;
  }
  if (value.$ === "h" && typeof value.s === "number") parts.html.push(value.s);
  if (value.$ === "p") parts.chunks.push(value.i as number);
  const object = value.$ === "o" ? (value.v as { [key: string]: TreeValue }) : value;
  for (const entry of Object.values(object)) collectParts(entry, parts);
  return parts;
}

/**
 * `inClient`: inside a client component's props, whose server HTML parts the outermost client
 * component's template keeps when they do not render.
 */
function createTreeValue(value: TreeValue, resolver: TreeResolver, inClient = false): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const items = value.map((entry) => createTreeValue(entry, resolver, inClient));
    return markKeysChecked(items, unkeyedLists.has(value));
  }
  switch (value.$) {
    case "h": {
      const { props, children } = createTreeProps(
        value.p as { [key: string]: TreeValue },
        resolver,
        value.k,
        inClient,
      );
      if (typeof value.s === "number") {
        if (!resolver.staticHtml)
          throw new Error("islx: static HTML outside a page or layout tree");
        return resolver.staticHtml(value.s, value.t as string, props);
      }
      return React.createElement(value.t as string, props, ...children);
    }
    case "c": {
      const parts = inClient ? null : collectParts(value.p as TreeValue);
      const needsParts = parts !== null && parts.html.length + parts.chunks.length > 0;
      const { props, children } = createTreeProps(
        value.p as { [key: string]: TreeValue },
        resolver,
        needsParts ? undefined : value.k,
        true,
      );
      const element = React.createElement(
        resolver.component(value.r as string, value.e as string),
        props,
        ...children,
      );
      if (!needsParts) return element;
      return React.createElement(
        React.Fragment,
        typeof value.k === "string" ? { key: value.k } : null,
        element,
        resolver.unrendered(parts),
      );
    }
    case "f":
      return React.createElement(
        React.Fragment,
        typeof value.k === "string" ? { key: value.k } : null,
        ...createTreeChildren(value.c, resolver, inClient),
      );
    case "p": {
      const id = value.i as number;
      const key = typeof value.k === "string" ? value.k : null;
      const boundary = React.createElement(
        React.Suspense,
        {
          ...(key === null ? {} : { key }),
          fallback: createTreeValue(
            value.f as TreeValue,
            resolver.fallback ?? resolver,
            inClient,
          ) as React.ReactNode,
        },
        React.createElement(getChunkComponent(), { chunk: resolver.chunk(id) }),
      );
      return resolver.boundary ? resolver.boundary(id, key, boundary) : boundary;
    }
    case "x":
      return resolver.serverHtml(value.i as number, typeof value.k === "string" ? value.k : null);
    case "L":
      return resolver.outlet(value.n as string);
    case "n":
      return Number(value.v);
    case "a":
      return resolver.action(value.v as string, typeof value.b === "string" ? value.b : undefined);
    case "P":
      return fulfilledPromise(createTreeValue(value.v as TreeValue, resolver, inClient));
    case "o": {
      const object = value.v as { [key: string]: TreeValue };
      return Object.fromEntries(
        Object.entries(object).map(([name, entry]) => [
          name,
          createTreeValue(entry, resolver, inClient),
        ]),
      );
    }
    default: {
      if (value.$ !== undefined) {
        // A value JSON cannot hold: Date, Map, BigInt, …
        const decoded = decodeTagged(value as Record<string, unknown>, (child) =>
          createTreeValue(child as TreeValue, resolver, inClient),
        );
        if (decoded !== NOT_A_VALUE) return decoded;
      }
      return Object.fromEntries(
        Object.entries(value).map(([name, entry]) => [
          name,
          createTreeValue(entry, resolver, inClient),
        ]),
      );
    }
  }
}

/** A payload's JSON and the island values it sends with it (islands mode), as [key, json]. */
type TreeValueScripts = ReadonlyArray<readonly [key: string, json: string]>;

function createTreeScript(
  type: string,
  name: string,
  json: string,
  values: TreeValueScripts = [],
  attributes: Record<string, string> = {},
): React.ReactElement {
  const script = React.createElement("script", {
    type,
    ...(name ? { name } : {}),
    ...attributes,
    dangerouslySetInnerHTML: { __html: json },
  });
  if (values.length === 0) return script;
  // The values right before the payload: the browser re-renders exactly these, so hydration sees
  // the markup the server sent.
  return React.createElement(
    React.Fragment,
    null,
    ...values.map(([valueKey, valueJson]) =>
      React.createElement("script", {
        key: valueKey,
        type: VALUE_SCRIPT_TYPE,
        name: valueKey,
        dangerouslySetInnerHTML: { __html: valueJson },
      }),
    ),
    script,
  );
}

function createTreePage(
  tree: TreeValue,
  json: string,
  resolver: TreeResolver,
  key?: string,
  values: TreeValueScripts = [],
): React.ReactElement {
  return React.createElement(
    React.Fragment,
    key === undefined ? null : { key },
    createTreeValue(tree, resolver) as React.ReactNode,
    createTreeScript(TREE_SCRIPT_TYPE, "", json, values),
  );
}

/** The value scripts the server sent right before a payload script. */
function readTreeValueScripts(script: Element): TreeValueScripts {
  const values: Array<readonly [string, string]> = [];
  for (
    let node = script.previousElementSibling;
    node?.tagName === "SCRIPT" && node.getAttribute("type") === VALUE_SCRIPT_TYPE;
    node = node.previousElementSibling
  ) {
    values.unshift([node.getAttribute("name") ?? "", node.textContent ?? ""]);
  }
  return values;
}

/**
 * The page as a navigation the browser renders itself receives it: its payload, every chunk's
 * payload, and the server HTML parts, with none of the HTML the payload rebuilds. Waits for every
 * chunk, since a navigation reads the whole response anyway. Returns null when a chunk failed,
 * so the page renders as usual and its error boundaries apply, and when a client component
 * receives a server HTML part as a prop, which only rendering that component shows.
 */
async function createPayloadOnlyPage(
  state: ResolveState,
  payload: { json: string; values: TreeValueScripts },
  encode: (payload: Record<string, unknown>) => { json: string; values: TreeValueScripts },
  resolver: TreeResolver,
): Promise<React.ReactElement | null> {
  const chunks = new Map<number, TreeValue>();
  // A chunk can contain further chunks; settle until none are pending.
  for (let pending = [...state.chunks.keys()]; pending.length > 0; ) {
    const settled = await Promise.allSettled(
      pending.map(async (id) => [id, await state.chunks.get(id)!.encoded] as const),
    );
    for (const result of settled) {
      if (result.status === "rejected") return null;
      chunks.set(result.value[0], result.value[1]);
    }
    pending = [...state.chunks.keys()].filter((id) => !chunks.has(id));
  }
  if (state.clonableParts) return null;
  // Static elements arrive as HTML, which is smaller than their tree, in a template the browser
  // reads them from.
  const staticHtml = state.staticHtml;
  const staticElements =
    staticHtml && staticHtml.size > 0
      ? React.createElement(
          HTML_TEMPLATE_ELEMENT,
          { key: "static", [STATIC_HTML_ATTRIBUTE]: "" },
          Array.from(staticHtml, ([id, element]) =>
            resolver.staticHtml!(id, element.type, {
              ...createTreeProps(element.props, resolver, undefined, false).props,
              key: `s${id}`,
            }),
          ),
        )
      : null;
  return React.createElement(
    React.Fragment,
    null,
    staticElements,
    ...Array.from(state.serverHtml.keys(), (id) => resolver.serverHtml(id, `h${id}`)),
    React.createElement(
      React.Fragment,
      { key: "payload" },
      createTreeScript(TREE_SCRIPT_TYPE, "", payload.json, payload.values, {
        [PAYLOAD_ONLY_ATTRIBUTE]: "",
      }),
    ),
    ...Array.from(chunks, ([id, encoded]) => {
      const chunk = encode({ t: encoded });
      return React.createElement(
        React.Fragment,
        { key: `c${id}` },
        createTreeScript(CHUNK_SCRIPT_TYPE, String(id), chunk.json, chunk.values),
      );
    }),
  );
}

export interface ServerTreeRenderOptions {
  /**
   * Renders a part the resolver cannot represent, as server HTML whose client components are
   * islands. Default `isolateIslands`.
   */
  isolate?(element: React.ReactNode): React.ReactNode;
  /** Value keys the browser holds (`parseHeldValues(request)`): the payload leaves them out. */
  held?: ReadonlySet<string> | null;
  /**
   * A navigation the browser renders in its layout's React root: send the payload, the chunks it
   * streams and the server HTML parts it cannot represent, without the page's rendered HTML.
   */
  payloadOnly?: boolean;
  /**
   * A layout rendered as a server tree: what each `<Outlet>` renders, by name. The payload script
   * then sits at the `children` outlet, inside the layout's markup, so a layout that renders the
   * whole document keeps it in the body.
   */
  outlets?: Record<string, React.ReactNode>;
  /**
   * Names this tree's payload, chunks and server HTML parts, so a layout's tree and the trees at
   * its outlet do not read each other's. A page's tree has none.
   */
  scope?: string;
}

/** The name of a tree part: its number, after the tree's scope. */
function scopedName(scope: string | undefined, id: number): string {
  return scope ? `${scope}:${id}` : String(id);
}

/**
 * A server HTML part in the browser. A client component that clones the part (`asChild`, `render`)
 * gives its props to this component, so they never reach the part's `<f-html>`: the server already
 * rendered them into its HTML.
 */
function ServerHtmlPart({ element }: { element: React.ReactElement }): React.ReactNode {
  return element;
}

type EncodeTreePayload = (payload: Record<string, unknown>) => {
  json: string;
  values: TreeValueScripts;
};

/** The server's chunks: each renders with the script that the browser rebuilds it from. */
function createServerChunks(
  state: ResolveState,
  scope: string | undefined,
  encode: EncodeTreePayload,
  resolver: () => TreeResolver,
): TreeResolver["chunk"] {
  return (id) => {
    const entry = state.chunks.get(id)!;
    return (entry.chunk ??= followPromise(
      entry.encoded.then((encoded): React.ReactNode => {
        const { json, values } = encode({ t: encoded });
        return React.createElement(
          React.Fragment,
          null,
          createTreeValue(encoded, resolver()) as React.ReactNode,
          createTreeScript(CHUNK_SCRIPT_TYPE, scopedName(scope, id), json, values),
        );
      }),
    ));
  };
}

/** What a late chunk's boundary shows until the chunk arrives: its name, and nothing to see. */
const lateMarker = (scope: string | undefined, id: number) =>
  React.createElement(HTML_TEMPLATE_ELEMENT, { [LATE_CHUNK_ATTRIBUTE]: scopedName(scope, id) });

/** Notes that the server renders a Suspense boundary. */
function RenderedBoundary({
  id,
  rendered,
  children,
}: {
  id: number;
  rendered: Set<number>;
  children?: React.ReactNode;
}): React.ReactNode {
  rendered.add(id);
  return children;
}

/** Makes the stand-ins of a template (`STAND_IN_ATTRIBUTE`). `fillTemplates` reads them. */
const STAND_IN_SCRIPT = `(function(s){s.previousSibling.content.querySelectorAll('template[id^="B:"]').forEach(function(p){var d=document.createElement("div");d.hidden=true;d.id="${STAND_IN_PREFIX}"+p.id;d.append(p.previousSibling.cloneNode(),p.cloneNode(),document.createComment("/$"));document.head.append(d)});s.remove()})(document.currentScript)`;

/**
 * What client components skip: server HTML parts in a `<template>`, and each Suspense chunk in a
 * boundary of its own, so it can stream later.
 */
function createUnrenderedParts(
  state: ResolveState,
  scope: string | undefined,
  rendered: { html: Set<number>; chunks: Set<number> },
  part: (id: number, key: string) => React.ReactElement,
  encode: EncodeTreePayload,
): TreeResolver["unrendered"] {
  const lateScript = (id: number, payload: Record<string, unknown>) => {
    const { json, values } = encode(payload);
    return createTreeScript(CHUNK_SCRIPT_TYPE, scopedName(scope, id), json, values, {
      [LATE_CHUNK_ATTRIBUTE]: "",
    });
  };
  const lateChunks = new Map<number, SettledPromise<React.ReactNode>>();
  const lateChunk = (id: number): SettledPromise<React.ReactNode> => {
    let chunk = lateChunks.get(id);
    if (!chunk) {
      chunk = followPromise(
        state.chunks.get(id)!.encoded.then(
          (tree): React.ReactNode =>
            React.createElement(
              React.Fragment,
              null,
              lateScript(id, { t: tree }),
              unrendered(collectParts(tree)),
            ),
          (error) => {
            // The page works without it. The component that shows it later gets the error.
            console.error(error);
            return lateScript(id, { e: 1 });
          },
        ),
      );
      lateChunks.set(id, chunk);
    }
    return chunk;
  };
  // Renders after its client component, so the parts that component rendered are known by then; a
  // part rendered later, by a part of it that suspended first, renders in both places.
  function UnrenderedParts({ parts }: { parts: TreeParts }): React.ReactNode {
    const nonce = useNonce();
    const html = parts.html.filter((id) => !rendered.html.has(id));
    const chunks = parts.chunks.filter((id) => !rendered.chunks.has(id));
    return React.createElement(
      React.Fragment,
      null,
      html.length === 0
        ? null
        : React.createElement(
            React.Fragment,
            null,
            React.createElement(
              HTML_TEMPLATE_ELEMENT,
              { [SERVER_HTML_ATTRIBUTE]: scopedName(scope, html[0]!) },
              html.map((id) => part(id, `h${id}`)),
            ),
            React.createElement("script", {
              [STAND_IN_ATTRIBUTE]: "",
              nonce,
              dangerouslySetInnerHTML: { __html: STAND_IN_SCRIPT },
            }),
          ),
      chunks.map((id) =>
        React.createElement(
          React.Suspense,
          { key: id, fallback: lateMarker(scope, id) },
          React.createElement(getChunkComponent(), { chunk: lateChunk(id) }),
        ),
      ),
    );
  }
  const unrendered = (parts: TreeParts): React.ReactNode =>
    React.createElement(UnrenderedParts, { parts });
  return unrendered;
}

/** A server resolver's `<f-html>` parts, and the templates of the ones client components skip. */
/** A static element's children to render on the server: as they came, or rebuilt from the tree. */
function staticChildren(entry: StaticHtml, resolver: TreeResolver): React.ReactNode[] {
  if (entry.source !== undefined) return [entry.source as React.ReactNode];
  return createTreeChildren(entry.children!, resolver, false);
}

function createServerHtmlParts(
  state: ResolveState,
  scope: string | undefined,
  isolate: (element: React.ReactNode) => React.ReactNode,
  encode: EncodeTreePayload,
  resolver: () => TreeResolver,
): Pick<TreeResolver, "serverHtml" | "boundary" | "unrendered" | "staticHtml"> {
  const rendered = { html: new Set<number>(), chunks: new Set<number>() };
  // A static element renders its children with a marker before them, so the template after its
  // client component knows whether it rendered.
  const staticElement = (
    id: number,
    type: string,
    props: Record<string, unknown>,
  ): React.ReactElement =>
    React.createElement(
      type,
      { ...props, [STATIC_HTML_ATTRIBUTE]: scopedName(scope, id) },
      React.createElement(RenderedStaticHtml, { id, rendered: rendered.html }),
      ...staticChildren(state.staticHtml!.get(id)!, resolver()),
    );
  const part = (
    id: number,
    key: string | null,
    props?: Record<string, unknown>,
  ): React.ReactElement => {
    const unrenderedStatic = state.staticHtml?.get(id);
    if (unrenderedStatic) {
      const attributes = createTreeProps(
        unrenderedStatic.props,
        resolver(),
        undefined,
        false,
      ).props;
      return staticElement(
        id,
        unrenderedStatic.type,
        key === null ? attributes : { ...attributes, key },
      );
    }
    const node = state.serverHtml.get(id) as React.ReactNode;
    return React.createElement(
      SERVER_HTML_TAG,
      {
        ...(key === null ? {} : { key }),
        [SERVER_HTML_ATTRIBUTE]: scopedName(scope, id),
        style: { display: "contents" },
      },
      isolate(props && React.isValidElement(node) ? React.cloneElement(node, props) : node),
    );
  };
  // Each part renders through a component of its own that carries the props of the element it
  // stands for. A client component that clones the part merges its props with that element's, as
  // it would without the part, and the element renders with the result.
  const components = new Map<number, React.FunctionComponent<Record<string, unknown>>>();
  const component = (id: number) => {
    let Part = components.get(id);
    if (!Part) {
      Part = (props) => {
        rendered.html.add(id);
        return part(id, null, props);
      };
      components.set(id, Part);
    }
    return Part;
  };
  return {
    serverHtml: (id, key) => {
      const node = state.serverHtml.get(id);
      return React.createElement(component(id), {
        ...(React.isValidElement(node) ? (node.props as Record<string, unknown>) : {}),
        ...(key === null ? {} : { key }),
      });
    },
    boundary: (id, key, element) =>
      React.createElement(
        RenderedBoundary,
        { ...(key === null ? {} : { key }), id, rendered: rendered.chunks },
        element,
      ),
    unrendered: createUnrenderedParts(state, scope, rendered, part, encode),
    staticHtml: state.staticHtml ? staticElement : undefined,
  };
}

function RenderedStaticHtml({ id, rendered }: { id: number; rendered: Set<number> }): null {
  rendered.add(id);
  return null;
}

function hasChildrenOutlet(value: TreeValue): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasChildrenOutlet);
  if (value.$ === "L") return value.n === "children";
  return Object.values(value).some(hasChildrenOutlet);
}

/** What renders at a layout's outlet: its content, after the layout's payload at `children`. */
function outletContent(
  outlets: Record<string, React.ReactNode> | undefined,
  name: string,
  script: React.ReactElement | null | undefined,
): React.ReactNode {
  const content = outlets?.[name] ?? null;
  if (name !== "children" || !script) return content;
  return React.createElement(React.Fragment, null, script, content);
}

/**
 * Resolves a server page and returns what renders in its place: the resolved tree and its
 * payload. Errors from the page's own code (a framework's redirect or not-found) propagate
 * unchanged. Suspense children resolve concurrently and stream as React renders them.
 * Needs `@farm.js/islx/react/server` imported (large values and actions are encoded there).
 */
export async function renderServerTree(
  element: React.ReactNode,
  options: ServerTreeRenderOptions = {},
): Promise<React.ReactElement> {
  const hook = getIslandServerHook();
  if (!hook) throw new Error("islx: renderServerTree needs @farm.js/islx/react/server imported");
  const isolate = options.isolate ?? isolateIslands;
  const scope = options.scope;
  const state: ResolveState = {
    ...createComponentState(scope),
    components: new Map(),
    serverHtml: new Map(),
    chunks: new Map(),
    actions: new Map(),
    staticHtml: new Map(),
  };
  const tree = await resolveValue(state, element, { parserSensitive: false });
  const held = options.held && options.held.size > 0 ? options.held : null;
  const encode: EncodeTreePayload = (payload) => {
    const addressed = hook.address(payload, held);
    return {
      json: hook.escape(addressed.json),
      values: addressed.values.map((value) => [value.key, hook.escape(value.json)] as const),
    };
  };
  // A layout tree's payload script, rendered at its `children` outlet.
  let layoutScript: React.ReactElement | null = null;
  const resolver: TreeResolver = {
    component(reference, exportName) {
      const Component = state.components.get(`${reference}#${exportName}`);
      if (!Component)
        throw new Error(`client reference ${reference}#${exportName} was not resolved`);
      return Component;
    },
    chunk: createServerChunks(state, scope, encode, () => resolver),
    ...createServerHtmlParts(state, scope, isolate, encode, () => resolver),
    outlet(name) {
      return outletContent(options.outlets, name, layoutScript);
    },
    action(id) {
      return state.actions.get(id);
    },
  };
  const payload = encode({ v: 1, t: tree });
  if (options.outlets) {
    const script = createTreeScript(TREE_SCRIPT_TYPE, scope ?? "", payload.json, payload.values);
    // Decided from the tree itself, as the browser decides it: an outlet inside a streamed chunk
    // resolves later, so the script follows the layout then.
    const atOutlet = hasChildrenOutlet(tree);
    if (atOutlet) layoutScript = script;
    const layout = createTreeValue(tree, resolver) as React.ReactNode;
    const content = atOutlet ? layout : React.createElement(React.Fragment, null, layout, script);
    return React.createElement(function ServerTreeLayout() {
      return content;
    });
  }
  const page =
    (options.payloadOnly && (await createPayloadOnlyPage(state, payload, encode, resolver))) ||
    createTreePage(tree, payload.json, resolver, undefined, payload.values);
  // The browser renders the page through ServerTreePage; the server renders the same layer.
  return React.createElement(function ServerTreePage() {
    return page;
  });
}

function collectReferences(value: TreeValue, references: Set<string>): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const entry of value) collectReferences(entry, references);
    return;
  }
  if (value.$ === "c") references.add(`${value.r as string}#${value.e as string}`);
  for (const entry of Object.values(value)) collectReferences(entry, references);
}

export { updateServerTrees } from "./tree-updates";

export interface ServerTreeElementOptions {
  /** Imports a client module, as the hydration runtime's `load`. */
  load(src: string): Promise<Record<string, unknown>>;
  /**
   * Renders an `<f-html>` part from its server HTML and hydrates its islands:
   * `createServerHtml(runtime)`.
   */
  ServerHtml: React.ComponentType<any>;
  /** Remounts the page's client components when it changes, as a navigation does. */
  key?: string;
  /** The value store. Default: the page's. */
  values?: Pick<ValueStore, "ingest" | "resolve">;
}

function parseHtml(html: string): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content;
}

function exportOf(module: Record<string, unknown>, src: string, exportName: string) {
  const Component = module[exportName];
  if (typeof Component !== "function" && (typeof Component !== "object" || Component === null)) {
    throw new Error(`${src} has no export ${exportName}`);
  }
  return Component as React.ComponentType<any>;
}

interface PreparedTree {
  payload: TreeValue;
  json: string;
  values: TreeValueScripts;
  components: Map<string, React.ComponentType<any>>;
  resolver(outlets?: Record<string, React.ReactNode>, script?: React.ReactElement): TreeResolver;
  hasOutlet: boolean;
}

const serverComponentFailed = () =>
  new Error("A server component failed. The server log has its error.");

/**
 * Reads a tree's payload, chunks and server HTML and loads its client modules. The first of `roots`
 * holds the tree's HTML, if the server rendered it; the others hold only what belongs to it.
 */
async function prepareTree(
  roots: ParentNode[],
  scope: string | undefined,
  options: ServerTreeElementOptions,
): Promise<PreparedTree | null> {
  const queryAll = <T extends Element>(selector: string): T[] =>
    roots.flatMap((root) => Array.from(root.querySelectorAll<T>(selector)));
  // React hydrates what the server rendered: a part that waits outside is no element of it.
  const isRendered = (element: Element): boolean => roots[0]!.contains(element);
  const values = options.values ?? getValueStore();
  // A page's tree is unnamed; a layout's carries its scope.
  const script = Array.from(queryAll<HTMLScriptElement>(`script[type="${TREE_SCRIPT_TYPE}"]`)).find(
    (candidate) => (candidate.getAttribute("name") ?? undefined) === scope,
  );
  if (!script) return null;
  const json = script.textContent ?? "";
  // A payload that names values reads them from the page (or this navigation's HTML) and from
  // the values the browser already holds.
  let ingested = false;
  const parsePayload = (text: string): unknown => {
    const parsed = JSON.parse(text);
    if (!text.includes(`"${TAG}":"${REFERENCE_TAG}"`)) return parsed;
    if (!ingested) {
      for (const root of roots) values.ingest(root);
      ingested = true;
    }
    return values.resolve(parsed);
  };
  const payload = parsePayload(json) as { v?: number; t: TreeValue };
  if (payload.v !== 1) throw new Error("unsupported server tree payload version");
  const scripts = readTreeValueScripts(script);
  // The number in a part's name, or null for another tree's part.
  const partId = (name: string | null): number | null => {
    if (name === null) return null;
    const prefix = scope === undefined ? "" : `${scope}:`;
    if (!name.startsWith(prefix)) return null;
    const id = name.slice(prefix.length);
    return /^\d+$/.test(id) ? Number(id) : null;
  };

  interface ReadChunk {
    tree: TreeValue;
    /** Whether it failed on the server. */
    failed: boolean;
    json: string;
    values: TreeValueScripts;
  }
  const chunks = new Map<number, ReadChunk>();
  const lateChunks = new Set<number>();
  const serverHtml = new Map<number, string>();
  const readParts = (parts: Iterable<Element>) => {
    for (const container of parts) {
      if (container.localName !== SERVER_HTML_TAG) continue;
      const id = partId(container.getAttribute(SERVER_HTML_ATTRIBUTE));
      if (id !== null && !serverHtml.has(id)) serverHtml.set(id, container.innerHTML);
    }
  };
  // The parts client components did not render, by the first part's number.
  const templates = new Map<number, string>();
  // Static elements' HTML, from the page and from the templates of client components that did not
  // render them. From another document (a navigation's), the parsed element itself: the browser
  // clones its children instead of parsing its HTML again.
  const detached = (roots[0]!.ownerDocument ?? roots[0]) !== document;
  const staticHtml = new Map<number, string | Element>();
  const readStatic = (parent: ParentNode) => {
    for (const element of parent.querySelectorAll(`[${STATIC_HTML_ATTRIBUTE}]`)) {
      const id = partId(element.getAttribute(STATIC_HTML_ATTRIBUTE));
      if (id !== null && !staticHtml.has(id)) {
        staticHtml.set(id, detached ? element : element.innerHTML);
      }
    }
  };
  const components = new Map<string, React.ComponentType<any>>();
  const loadComponents = async (trees: Iterable<TreeValue>): Promise<void> => {
    const references = new Set<string>();
    for (const tree of trees) collectReferences(tree, references);
    await Promise.all(
      Array.from(references, async (key) => {
        if (components.has(key)) return;
        const separator = key.lastIndexOf("#");
        const src = key.slice(0, separator);
        components.set(key, exportOf(await options.load(src), src, key.slice(separator + 1)));
      }),
    );
  };

  /** Reads what `roots` hold and was not read yet. Returns the chunks among it. */
  const read = (): TreeValue[] => {
    const trees: TreeValue[] = [];
    // The values that late content names came with it.
    ingested = false;
    for (const element of queryAll<HTMLScriptElement>(`script[type="${CHUNK_SCRIPT_TYPE}"]`)) {
      const id = partId(element.getAttribute("name"));
      if (id === null || chunks.has(id)) continue;
      if (element.hasAttribute(LATE_CHUNK_ATTRIBUTE) && isRendered(element)) lateChunks.add(id);
      const chunkJson = element.textContent ?? "";
      const { t: chunkTree, e: failed } = parsePayload(chunkJson) as { t?: TreeValue; e?: number };
      const tree = chunkTree ?? null;
      trees.push(tree);
      chunks.set(id, {
        tree,
        failed: Boolean(failed),
        json: chunkJson,
        values: readTreeValueScripts(element),
      });
    }
    readParts(queryAll(`${SERVER_HTML_TAG}[${SERVER_HTML_ATTRIBUTE}]`));
    for (const root of roots) readStatic(root);
    for (const template of queryAll<HTMLTemplateElement>(HTML_TEMPLATE_ELEMENT)) {
      const late = partId(template.getAttribute(LATE_CHUNK_ATTRIBUTE));
      if (late !== null && isRendered(template)) lateChunks.add(late);
      const id = partId(template.getAttribute(SERVER_HTML_ATTRIBUTE));
      if (id !== null && !templates.has(id)) {
        // The parser ran the script after it, which is gone then, or a security policy stopped it. A
        // page that came whole, in a navigation, runs none.
        const script = template.nextElementSibling;
        if (script?.hasAttribute(STAND_IN_ATTRIBUTE) && hasArrived(script)) script.remove();
        if (isRendered(template)) templates.set(id, template.innerHTML);
        readParts(template.content.children);
        readStatic(template.content);
      }
      // A `partial` navigation sends its static elements in a template of their own.
      if (template.hasAttribute(STATIC_HTML_ATTRIBUTE)) readStatic(template.content);
    }
    return trees;
  };
  // An island hydrates while the page still streams Suspense content inside it.
  const streams = roots.some(hasPendingContent);
  // Not before the HTML its client components skipped is whole: they show it as it is now.
  const fill = () => !roots.map(fillTemplates).includes(true);
  const filled = async () => {
    if (!fill()) await whenStreamed(roots[0]!, fill);
  };
  await filled();
  await loadComponents([payload.t, ...read()]);

  const arrivals = new Map<number, Promise<void>>();
  /** Waits for a chunk that the page streams after its tree. */
  const arrive = (id: number): Promise<void> => {
    let arrival = arrivals.get(id);
    if (!arrival) {
      const selector = `script[type="${CHUNK_SCRIPT_TYPE}"][name="${scopedName(scope, id)}"]`;
      const arrived = () => queryAll(selector).length > 0;
      arrival = whenStreamed(roots[0]!, arrived).then(async () => {
        await filled();
        await loadComponents(read());
        if (!chunks.has(id)) throw serverComponentFailed();
      });
      arrivals.set(id, arrival);
    }
    return arrival;
  };
  /**
   * What `render` makes of a chunk once it arrives. React hydrates its HTML then, and a component
   * that shows it later does so at once.
   */
  const streamedChunk = (
    id: number,
    render: () => React.ReactNode,
  ): SettledPromise<React.ReactNode> =>
    followPromise(arrive(id).then(render) as SettledPromise<React.ReactNode>);

  const chunkScript = (id: number, attributes?: Record<string, string>) => {
    const { json, values } = chunks.get(id)!;
    return createTreeScript(CHUNK_SCRIPT_TYPE, scopedName(scope, id), json, values, attributes);
  };
  const resolver = (
    outlets?: Record<string, React.ReactNode>,
    outletScript?: React.ReactElement,
  ): TreeResolver => {
    const renderChunk = (id: number): React.ReactNode =>
      React.createElement(
        React.Fragment,
        null,
        createTreeValue(chunks.get(id)!.tree, treeResolver) as React.ReactNode,
        chunkScript(id),
      );
    const renderLateChunk = (id: number): React.ReactNode =>
      React.createElement(
        React.Fragment,
        null,
        chunkScript(id, { [LATE_CHUNK_ATTRIBUTE]: "" }),
        treeResolver.unrendered(collectParts(chunks.get(id)!.tree)),
      );
    const treeResolver: TreeResolver = {
      component(reference, exportName) {
        const Component = components.get(`${reference}#${exportName}`);
        if (!Component)
          throw new Error(`client reference ${reference}#${exportName} was not loaded`);
        return Component;
      },
      chunk(id) {
        const chunk = chunks.get(id);
        if (!chunk) {
          if (!streams) throw new Error(`server tree chunk ${id} was not found`);
          return streamedChunk(id, () => {
            if (chunks.get(id)!.failed) throw serverComponentFailed();
            return renderChunk(id);
          });
        }
        if (chunk.failed) return followPromise(Promise.reject(serverComponentFailed()));
        return fulfilledPromise(renderChunk(id));
      },
      serverHtml(id, key) {
        const html = serverHtml.get(id);
        if (html === undefined) throw new Error(`server HTML ${id} was not found`);
        return React.createElement(ServerHtmlPart, {
          ...(key === null ? {} : { key }),
          element: React.createElement(options.ServerHtml, {
            as: SERVER_HTML_TAG,
            [SERVER_HTML_ATTRIBUTE]: scopedName(scope, id),
            style: { display: "contents" },
            suppressHydrationWarning: true,
            dangerouslySetInnerHTML: { __html: html },
          }),
        });
      },
      unrendered(parts) {
        const id = parts.html.find((candidate) => templates.has(candidate));
        return React.createElement(
          React.Fragment,
          null,
          id === undefined
            ? null
            : React.createElement(HTML_TEMPLATE_ELEMENT, {
                [SERVER_HTML_ATTRIBUTE]: scopedName(scope, id),
                suppressHydrationWarning: true,
                dangerouslySetInnerHTML: { __html: templates.get(id)! },
              }),
          parts.chunks
            .filter((chunkId) => lateChunks.has(chunkId))
            .map((chunkId) =>
              React.createElement(
                React.Suspense,
                { key: chunkId, fallback: lateMarker(scope, chunkId) },
                chunks.has(chunkId)
                  ? renderLateChunk(chunkId)
                  : React.createElement(getChunkComponent(), {
                      chunk: streamedChunk(chunkId, () => renderLateChunk(chunkId)),
                    }),
              ),
            ),
        );
      },
      outlet(name) {
        return outletContent(outlets, name, outletScript);
      },
      action(id, sealed) {
        return createServerReference(id, sealed);
      },
      staticHtml(id, type, props) {
        const html = staticHtml.get(id);
        if (html === undefined) throw new Error(`static HTML ${id} was not found`);
        const name = scopedName(scope, id);
        if (typeof html !== "string") {
          return React.createElement(getClonedHtmlComponent(), {
            type,
            props: { ...props, [STATIC_HTML_ATTRIBUTE]: name },
            source: html,
          });
        }
        return React.createElement(type, {
          ...props,
          [STATIC_HTML_ATTRIBUTE]: name,
          suppressHydrationWarning: true,
          dangerouslySetInnerHTML: { __html: html },
        });
      },
    };
    treeResolver.fallback = {
      ...treeResolver,
      chunk: (id) => (chunks.has(id) ? treeResolver.chunk(id) : fulfilledPromise(null)),
      serverHtml: (id, key) =>
        serverHtml.has(id)
          ? treeResolver.serverHtml(id, key)
          : React.createElement(React.Fragment, key === null ? null : { key }),
      staticHtml: (id, type, props) =>
        staticHtml.has(id)
          ? treeResolver.staticHtml!(id, type, props)
          : React.createElement(type, props),
    };
    return treeResolver;
  };

  return {
    payload: payload.t,
    json,
    values: scripts,
    components,
    resolver,
    hasOutlet: hasChildrenOutlet(payload.t),
  };
}

/** Points a tree's loaded components at a hot-updated module; true when the tree renders it. */
function updateTreeComponents(
  components: Map<string, React.ComponentType<any>>,
  src: string,
  module: Record<string, unknown>,
): boolean {
  let changed = false;
  for (const key of components.keys()) {
    const separator = key.lastIndexOf("#");
    if (key.slice(0, separator) !== src) continue;
    components.set(key, exportOf(module, src, key.slice(separator + 1)));
    changed = true;
  }
  return changed;
}

/**
 * Rebuilds a server-tree page in the browser from its server HTML (an element, or the HTML of a
 * navigation), after loading its client modules. Returns null for a page without a tree.
 */
export async function createServerTreeElement(
  source: ParentNode | string,
  options: ServerTreeElementOptions,
): Promise<React.ReactElement | null> {
  const root = typeof source === "string" ? parseHtml(source) : source;
  const prepared = await prepareTree([root], undefined, options);
  if (!prepared) return null;
  const tree = prepared;
  const resolver = tree.resolver();

  // Validate the whole tree now, so a missing chunk or module falls back before hydration starts.
  const build = () => createTreePage(tree.payload, tree.json, resolver, undefined, tree.values);
  build();

  return React.createElement(ServerTreePage, {
    components: tree.components,
    build,
    ...(options.key === undefined ? {} : { key: options.key }),
  });
}

/**
 * Every rebuilt page is this one component type, so the next page of a layout updates the page on
 * screen in place, as a Flight update does, instead of replacing every node of it.
 */
function ServerTreePage({
  components,
  build,
}: {
  components: Map<string, React.ComponentType<any>>;
  build: () => React.ReactElement;
}): React.ReactNode {
  const [, setVersion] = React.useState(0);
  React.useEffect(() => {
    const listener: TreeUpdateListener = (src, module) => {
      const changed = updateTreeComponents(components, src, module);
      if (changed) setVersion((version) => version + 1);
      return changed;
    };
    const listeners = treeListeners();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [components]);
  return build();
}

/** A layout rebuilt from its server tree. */
export interface ServerTreeLayout {
  /** The layout around these outlets: plain elements, the same tree the server rendered. */
  render(outlets: Record<string, React.ReactNode>): React.ReactNode;
  /** Stops following hot module updates. */
  dispose(): void;
}

export interface ServerTreeLayoutOptions extends Omit<ServerTreeElementOptions, "key"> {
  /** Runs after a hot update to one of the layout's client modules: render the route again. */
  onUpdate?(): void;
}

/**
 * Rebuilds a layout the server rendered with `renderServerTree(..., { outlets, scope })`, from
 * its server HTML or a navigation's HTML. The layout's own module never reaches the browser: its
 * client components load from the tree, and `render(outlets)` places the page at its outlet.
 * Rendering it with the same component types at the same place keeps its client state across
 * navigations. Returns null when `source` has no tree for `scope`.
 */
export async function createServerTreeLayout(
  source: ParentNode | string,
  scope: string,
  options: ServerTreeLayoutOptions,
): Promise<ServerTreeLayout | null> {
  const root = typeof source === "string" ? parseHtml(source) : source;
  const tree = await prepareTree([root], scope, options);
  if (!tree) return null;
  // The script the server rendered, at the same place: the `children` outlet, or after the tree.
  const script = createTreeScript(TREE_SCRIPT_TYPE, scope, tree.json, tree.values);
  const render = (outlets: Record<string, React.ReactNode>): React.ReactNode => {
    const resolver = tree.resolver(outlets, tree.hasOutlet ? script : undefined);
    const layout = createTreeValue(tree.payload, resolver) as React.ReactNode;
    return tree.hasOutlet ? layout : React.createElement(React.Fragment, null, layout, script);
  };
  // Validate the whole tree now, so a missing chunk or module falls back before hydration starts.
  render({});
  const listener: TreeUpdateListener = (src, module) => {
    const changed = updateTreeComponents(tree.components, src, module);
    if (changed) options.onUpdate?.();
    return changed;
  };
  const listeners = treeListeners();
  listeners.add(listener);
  return {
    render,
    dispose: () => {
      listeners.delete(listener);
    },
  };
}

/** Whether a resolved tree needs the browser to rebuild it: it holds anything but plain HTML. */
function needsRebuild(value: TreeValue): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(needsRebuild);
  if (value.$ === "c" || value.$ === "p" || value.$ === "x" || value.$ === "a") return true;
  return Object.values(value).some(needsRebuild);
}

/**
 * Elements that work only as children of their own parent: the HTML parser moves a table row out of
 * an `<f-slot>`, an SVG shape does not draw in one, and `ul > li` stops matching.
 */
const PARENT_BOUND_TAGS = new Set(
  (
    "caption colgroup col thead tbody tfoot tr td th option optgroup li dt dd " +
    "circle clipPath defs desc ellipse feBlend filter foreignObject g image line linearGradient " +
    "marker mask path pattern polygon polyline radialGradient rect stop symbol text textPath tspan use"
  ).split(" "),
);

/** Whether an element at the root of `value` works only as a child of its own parent. */
function startsInParent(value: TreeValue): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(startsInParent);
  if (value.$ === "f") return value.c !== undefined && startsInParent(value.c);
  return value.$ === "h" && PARENT_BOUND_TAGS.has(value.t as string);
}

/** @internal An island's element prop, resolved on the server (see `createIsland`). */
export interface SlotTree {
  /** What renders where the island places the slot. */
  content: React.ReactNode;
  /** For a slot that the browser rebuilds; absent for plain server HTML. */
  rebuild?: {
    /** What it rebuilds the slot from. */
    payload: React.ReactElement;
    /** The parts and Suspense chunks the payload names, when the island did not place the slot. */
    parts: React.ReactNode;
  };
  /** Plain server HTML that is one host element: that element, which a clone gives its props. */
  host?: SlotHost;
}

/** @internal A slot's one host element: its tag and its props, other than its children. */
export interface SlotHost {
  element: React.ReactElement<Record<string, unknown>>;
  tag: string;
  props: Record<string, unknown>;
}

const isPrimitive = (value: unknown): boolean =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

/** The host element `node` is, when its props travel as JSON: strings, numbers, a style. */
function getSlotHost(node: React.ReactNode): SlotHost | undefined {
  if (!React.isValidElement(node) || typeof node.type !== "string") return undefined;
  const props: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node.props as Record<string, unknown>)) {
    if (key === "children" || value === undefined) continue;
    if (key === "dangerouslySetInnerHTML" || key === "ref") return undefined;
    if (key === "style") {
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
      if (!Object.values(value).every(isPrimitive)) return undefined;
    } else if (!isPrimitive(value)) {
      return undefined;
    }
    props[key] = value;
  }
  return {
    element: node as React.ReactElement<Record<string, unknown>>,
    tag: node.type,
    props,
  };
}

/**
 * @internal Resolves server output passed to an island. Plain HTML renders as it is, and the
 * browser keeps it. Output holding client components (or Suspense, actions, server HTML parts)
 * renders with its payload, scoped to the slot's name, so the browser rebuilds it inside the
 * island's root: its client components are then the island's descendants and read its context,
 * as in React Server Components.
 */
export async function renderSlotTree(
  element: React.ReactNode,
  scope: string,
  held: ReadonlySet<string> | null,
): Promise<SlotTree> {
  const hook = getIslandServerHook();
  if (!hook) throw new Error("islx: an island rendered without @farm.js/islx/react/server");
  const state: ResolveState = {
    ...createComponentState(scope),
    components: new Map(),
    serverHtml: new Map(),
    chunks: new Map(),
    actions: new Map(),
  };
  const tree = await resolveValue(state, element, { parserSensitive: false });
  const encode: EncodeTreePayload = (payload) => {
    const addressed = hook.address(payload, held);
    return {
      json: hook.escape(addressed.json),
      values: addressed.values.map((value) => [value.key, hook.escape(value.json)] as const),
    };
  };
  const resolver: TreeResolver = {
    component(reference, exportName) {
      const Component = state.components.get(`${reference}#${exportName}`);
      if (!Component)
        throw new Error(`client reference ${reference}#${exportName} was not resolved`);
      return Component;
    },
    chunk: createServerChunks(state, scope, encode, () => resolver),
    ...createServerHtmlParts(state, scope, isolateIslands, encode, () => resolver),
    outlet() {
      return null;
    },
    action(id) {
      return state.actions.get(id);
    },
  };
  const rendered = createTreeValue(tree, resolver) as React.ReactNode;
  if (!needsRebuild(tree) && !startsInParent(tree)) {
    const host = getSlotHost(rendered);
    return { content: rendered, ...(host ? { host } : {}) };
  }
  const { json, values } = encode({ v: 1, t: tree });
  return {
    content: rendered,
    rebuild: {
      payload: createTreeScript(TREE_SCRIPT_TYPE, scope, json, values),
      parts: resolver.unrendered(collectParts(tree)),
    },
  };
}

/**
 * @internal Rebuilds a slot the server rendered with `renderSlotTree`, from `roots`, after loading
 * its client modules: what the island rendered, then the element that holds the slot's payload.
 * Null when the slot has no payload there.
 */
export async function createSlotTree(
  roots: ParentNode[],
  scope: string,
  options: Omit<ServerTreeElementOptions, "key">,
): Promise<{ content: React.ReactNode } | null> {
  const tree = await prepareTree(roots, scope, options);
  if (!tree) return null;
  const resolver = tree.resolver();
  const build = () => createTreeValue(tree.payload, resolver) as React.ReactNode;
  // Validate the whole tree now, so a missing chunk or module fails before hydration starts.
  build();
  return { content: build() };
}

/** @internal A slot's content after a client component cloned the slot with `given`. */
export function withSlotProps(
  content: React.ReactNode,
  given: Record<string, unknown>,
): React.ReactNode {
  if (Object.keys(given).length === 0 || !React.isValidElement<Record<string, unknown>>(content)) {
    return content;
  }
  return React.cloneElement(content, mergeSlotHostProps(content.props, given));
}
