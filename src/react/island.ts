/**
 * A client component, as the server renders it: its HTML inside `<f-island>`, and its props in
 * a script after it. Shared by the server and the browser: inside a hydrating island, a nested
 * client component is part of that island's React tree, not an island of its own.
 *
 * The compiler wraps every export of a `"use client"` module with `createIsland` in the server
 * build. The browser build keeps the module as it is.
 */
import * as React from "react";
// A namespace import: React 18's react-dom has no preloadModule, and a named import would fail
// to link in an app that only loads this module.
import * as ReactDOM from "react-dom";
import type { IslandStrategy } from "../client/schedule";
import { SERVER_ERROR_MESSAGE, readIterator, setIteratorEntries } from "../protocol/codec";
import { getBuildDefaults } from "../server/build";
import type { AddressMemo } from "../server/values";
import {
  fromStreamSteps,
  getStreamKind,
  toStreamSteps,
  type StreamKind,
  type StreamStep,
} from "../protocol/stream";
import { getContexts } from "./contexts";
import { IdProbe, type IdRecord } from "./ids";
import { renderSlotTree, withSlotProps, type SlotTree } from "./tree";
import {
  ID_POSITION_ATTRIBUTE,
  ISLAND_ELEMENT,
  PROMISE_SCRIPT_TYPE,
  PROPS_SCRIPT_TYPE,
  SLOT_ELEMENT,
  SLOT_HOST_FIELD,
  SLOT_TAG,
  SLOT_TEMPLATE_ELEMENT,
  SLOT_TREE_FIELD,
  TAG,
  TAG_VALUE,
  VALUE_SCRIPT_TYPE,
} from "../protocol/wire";

/** What one island's encodes share, from its props to the values its promises settle to. */
export interface IslandEncodeContext {
  /**
   * The tags of the promises and streams named so far, by value: one met again keeps its name, so
   * a promise that settles to the object holding it is sent once.
   */
  named: Map<object, Record<string, unknown>>;
  /** A stream step's next step, by promise: it continues the stream's ancestors, not the step's. */
  nextSteps: WeakMap<object, readonly object[]>;
  /** The response's encoded objects, which every island of it reuses (see `AddressMemo`). */
  addressed?: AddressMemo;
}

// By the response's `sent` set, which lasts as long as the response.
const responseMemos = new WeakMap<Set<string>, AddressMemo>();

function getResponseMemo(sent: Set<string>): AddressMemo {
  let memo = responseMemos.get(sent);
  if (!memo) responseMemos.set(sent, (memo = new Map()));
  return memo;
}

/** A promise in an island's props, and where its settled value continues. */
export interface IslandPromiseEntry {
  name: string;
  promise: PromiseLike<unknown>;
  /** The objects, arrays, maps and sets above the promise, outermost first. */
  ancestors?: readonly object[];
  /** Whether it is a stream's step. */
  step?: boolean;
}

/** What `@farm.js/islx/react/server` installs: encoding props needs server code. */
export interface IslandServerHook {
  /** Props as JSON with large values addressed, and the value scripts to send first. */
  encode(
    props: Record<string, unknown>,
    skip: ReadonlySet<string> | null,
    context?: IslandEncodeContext,
    /** The containers above the props, when they are a promise's settled value. */
    ancestors?: readonly object[],
  ): {
    json: string;
    values: Array<{ key: string; json: string }>;
    /** The promises in the props, by the name the JSON gives them. */
    promises: IslandPromiseEntry[];
  };
  /**
   * Reads what `encode` needs ready first (the bytes of blobs), or returns null when nothing is
   * left to read. The same value gives the same promise, so a render can suspend on it.
   */
  prepare?(value: unknown): Promise<void> | null;
  /** A value's JSON, safe in a script element. */
  escape(json: string): string;
  /** JSON that already carries its tags (a server tree's payload), with large values addressed. */
  address(
    payload: Record<string, unknown>,
    skip: ReadonlySet<string> | null,
  ): { json: string; values: Array<{ key: string; json: string }> };
  /** `{"$":"a","v":id,"b"?}` for a server action, or undefined for any other function. */
  action(value: Function): Record<string, unknown> | undefined;
}

// A client component the server renders: which module export it is, for server trees.
const CLIENT_REFERENCE = Symbol.for("islx.react.client-reference");

export interface ClientReference {
  src: string;
  exportName: string;
  Component: React.ComponentType<any>;
}

/** The module export an island component renders, or undefined for any other type. */
export function getClientReference(type: unknown): ClientReference | undefined {
  if (!type || (typeof type !== "function" && typeof type !== "object")) return undefined;
  return (type as Record<symbol, ClientReference | undefined>)[CLIENT_REFERENCE];
}

const HOST_ELEMENT = Symbol.for("islx.react.host-element");

/** The element a component renders on the server, from its props alone. */
export type HostElementRender = (props: Record<string, unknown>) => React.ReactElement;

/**
 * Declares the one host element a component renders on the server, such as a framework link's
 * anchor that its router drives without hydrating it. A server tree holds that element in place
 * of the component, which it would otherwise keep as server HTML in an `<f-html>` part when the
 * component calls hooks, so a parent's child selectors (`> *`, `:first-child`) still reach it.
 * Returns the component.
 */
export function defineHostElement<T extends object>(component: T, render: HostElementRender): T {
  Object.defineProperty(component, HOST_ELEMENT, { value: render });
  return component;
}

/** How a component declared with `defineHostElement` renders, or undefined for any other type. */
export function getHostElement(type: unknown): HostElementRender | undefined {
  if (!type || (typeof type !== "function" && typeof type !== "object")) return undefined;
  return (type as Record<symbol, HostElementRender | undefined>)[HOST_ELEMENT];
}

// Kept in their own module, so a page that hydrates islands loads them without the rest of this one.
export { getContexts, isolateIslands, withinClientRoot } from "./contexts";

const RENDER_STATE_RESOLVER = Symbol.for("islx.react.render-state");

/**
 * For a framework that knows the request being rendered without React context (a request store):
 * returns the render's settings when no `IslandsProvider` or `renderToStream` gave them. Keep the
 * same `sent` set for the whole response.
 */
export function setRenderStateResolver(
  resolve: (() => IslandRenderState | null) | undefined,
): void {
  (globalThis as typeof globalThis & Record<symbol, unknown>)[RENDER_STATE_RESOLVER] = resolve;
}

function resolveRenderState(): IslandRenderState | null {
  const resolve = (
    globalThis as typeof globalThis & Record<symbol, (() => IslandRenderState | null) | undefined>
  )[RENDER_STATE_RESOLVER];
  return resolve ? resolve() : null;
}

/**
 * Gives islands a render's settings when the framework renders the page itself (not through
 * `renderToStream`): which values the browser holds, which this render already wrote, and the
 * nonce of a Content Security Policy.
 */
export function IslandsProvider({
  held = null,
  nonce,
  children,
}: {
  held?: ReadonlySet<string> | null;
  nonce?: string;
  children?: React.ReactNode;
}): React.ReactElement {
  const state = React.useMemo<IslandRenderState>(
    () => ({ held: held && held.size > 0 ? held : null, sent: new Set(), nonce }),
    [held, nonce],
  );
  return React.createElement(getContexts().render.Provider, { value: state }, children);
}

const SERVER_HOOK = Symbol.for("islx.react.server");

/** @internal */
export function getIslandServerHook(): IslandServerHook | undefined {
  return (globalThis as typeof globalThis & Record<symbol, IslandServerHook | undefined>)[
    SERVER_HOOK
  ];
}

/** @internal */
export function setIslandServerHook(hook: IslandServerHook): void {
  (globalThis as typeof globalThis & Record<symbol, IslandServerHook | undefined>)[SERVER_HOOK] =
    hook;
}

/** The render's settings, from `renderToStream`. */
export interface IslandRenderState {
  /** Value keys the browser holds; null sends every value (a cacheable response). */
  held: ReadonlySet<string> | null;
  /**
   * Value keys this render already wrote. Every value script lands in the document before the
   * runtime runs, so an island later in the render, or in a boundary that streams later, finds it.
   */
  sent: Set<string>;
  /** The Content Security Policy nonce of the response, for the scripts of this render. */
  nonce?: string;
}

/** @internal The nonce for a script that a component renders. */
export function useNonce(): string | undefined {
  return (React.useContext(getContexts().render) ?? resolveRenderState())?.nonce;
}

/** Tagged objects the runtime made (slots), as opposed to app data with a "$" key. */
export const runtimeTagged = new WeakSet<object>();

function isElement(value: unknown): value is React.ReactElement {
  const type = (value as { $$typeof?: symbol } | null)?.$$typeof;
  return type === Symbol.for("react.transitional.element") || type === Symbol.for("react.element");
}

const slotStyle = { display: "contents" } as const;

/** An island's element props, by slot name, and the slots its render placed so far. */
interface IslandSlots {
  next: number;
  elements: Map<string, React.ReactElement>;
  /** The reference each slot travels as. */
  references: Map<string, Record<string, unknown>>;
  placed: Set<string>;
  /** Each slot resolved (`renderSlotTree`), once the island's render has them. */
  trees: Map<string, SlotTree>;
  /** The promises met so far in this render: the prefix of each one's slots. */
  promises: number;
  /** The value keys the browser holds, for the slots' trees. */
  held: ReadonlySet<string> | null;
}

function createSlots(held: ReadonlySet<string> | null): IslandSlots {
  return {
    next: 0,
    elements: new Map(),
    references: new Map(),
    placed: new Set(),
    trees: new Map(),
    promises: 0,
    held,
  };
}

/** Marks each slot reference with what the browser needs to show it (a tree, a host element). */
function markSlotReferences(slots: IslandSlots): void {
  for (const [name, reference] of slots.references) {
    const tree = slots.trees.get(name);
    if (tree?.rebuild) reference[SLOT_TREE_FIELD] = 1;
    else if (tree?.host) reference[SLOT_HOST_FIELD] = { t: tree.host.tag, p: tree.host.props };
  }
}

/**
 * A promise prop, split as its value settles: the island renders `render`'s value and the browser
 * gets `wire`'s, so elements in it render once inside `<f-slot>`, as element props do. One split
 * per promise: React renders the island again with the same props after it suspends.
 */
const splitPromises = new WeakMap<object, { render: Promise<unknown>; wire: Promise<unknown> }>();
/** The slots of a split promise's value, by its `wire` promise, for `IslandPromise` to write. */
const promiseSlots = new WeakMap<object, Promise<IslandSlots>>();

/**
 * A stream prop, read once and split chunk by chunk: the island's server render reads one copy
 * and the browser gets the other, as React Server Components give each their own.
 */
const splitStreams = new WeakMap<object, { render: unknown; wire: unknown }>();
/** The first step of a split stream's browser copy, by that copy, for the encoder. */
const wireSteps = new WeakMap<object, { first: Promise<StreamStep>; kind: StreamKind }>();

/** @internal The steps the browser gets for a stream an island received, if it was split. */
export function getWireSteps(
  value: object,
): { first: Promise<StreamStep>; kind: StreamKind } | undefined {
  return wireSteps.get(value);
}

/** Splits each step's chunk (and return value) as it arrives; see `splitSlots`' promises. */
function splitSteps(
  steps: PromiseLike<StreamStep>,
  prefix: string,
  held: ReadonlySet<string> | null,
  count: { next: number },
  // The copies of the objects above the stream, which each chunk continues.
  above: ReadonlyMap<object, { render: unknown; wire: unknown }>,
): { render: Promise<StreamStep>; wire: Promise<StreamStep> } {
  const parts = Promise.resolve(steps).then(async (step) => {
    const inner = createSlots(held);
    const split = (value: unknown) =>
      splitSlots(value, `${prefix}${count.next++}_`, inner, new Map(above));
    let render: StreamStep;
    let wire: StreamStep;
    if ("d" in step) {
      const part = step.v === undefined ? null : split(step.v);
      render = part ? { d: 1, v: part.render } : step;
      wire = part ? { d: 1, v: part.wire } : step;
    } else {
      const part = split(step.v);
      const next = splitSteps(step.n, prefix, held, count, above);
      render = { v: part.render, n: next.render };
      wire = { v: part.wire, n: next.wire };
    }
    if (inner.elements.size > 0) {
      inner.trees = await renderSlots(inner.elements, held);
      markSlotReferences(inner);
    }
    return { render, wire, inner };
  });
  const render = parts.then((part) => part.render);
  const wire = parts.then((part) => part.wire);
  render.catch(() => {});
  wire.catch(() => {});
  const inner = parts.then((part) => part.inner);
  inner.catch(() => {});
  promiseSlots.set(wire, inner);
  return { render, wire };
}

// One resolution per island render: React renders the island again with the same props once the
// slots resolved, and a render that runs twice for one request reuses them.
const resolvedSlots = new WeakMap<object, Promise<Map<string, SlotTree>>>();

function resolveSlots(
  props: object,
  elements: Map<string, React.ReactElement>,
  held: ReadonlySet<string> | null,
): Promise<Map<string, SlotTree>> {
  let resolved = resolvedSlots.get(props);
  if (!resolved) {
    resolved = renderSlots(elements, held);
    resolvedSlots.set(props, resolved);
  }
  return resolved;
}

function renderSlots(
  elements: Map<string, React.ReactElement>,
  held: ReadonlySet<string> | null,
): Promise<Map<string, SlotTree>> {
  return Promise.all(
    Array.from(
      elements,
      async ([name, element]) => [name, await renderSlotTree(element, name, held)] as const,
    ),
  ).then((entries) => new Map(entries));
}

/**
 * @internal The props of a slot's host element after a client component cloned the slot with
 * `given`: the clone's props win, and the classes and styles of both apply.
 */
export function mergeSlotHostProps(
  own: Record<string, unknown>,
  given: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...own, ...given };
  const className = [given.className, own.className].filter(Boolean).join(" ");
  if (className) merged.className = className;
  if (own.style || given.style) {
    merged.style = { ...(own.style as object), ...(given.style as object) };
  }
  return merged;
}

/**
 * Server output in an island, where the island placed it. What the browser rebuilds renders as it
 * is, with its payload after the island; plain HTML in an `<f-slot>`, for the browser to keep.
 */
function Slot({
  name,
  slots,
  ...given
}: { name: string; slots: IslandSlots } & Record<string, unknown>) {
  slots.placed.add(name);
  const tree = slots.trees.get(name);
  // A clone (`asChild`) gives its props to the slot's element, as on the server of RSC.
  if (tree?.rebuild) return withSlotProps(tree.content, given);
  const content =
    tree?.host && Object.keys(given).length > 0
      ? React.cloneElement(tree.host.element, mergeSlotHostProps(tree.host.props, given))
      : tree?.content;
  return React.createElement(SLOT_ELEMENT, { name, style: slotStyle }, content);
}

/**
 * Splits props into what renders on the server and what travels: server output passed to an
 * island (`children`, or any element prop) renders once inside `<f-slot>`, and travels as a
 * reference to it, so the browser reads its HTML from the page instead of receiving it twice.
 */
/**
 * Whether `value` is a primitive, or plain objects and arrays of them all the way down: nothing in
 * it is an element, a promise, a stream, an iterator, an error, a map or a set. `memo` holds the
 * answer for each object met in one walk. An object met again while it is being read is a cycle:
 * it counts as not plain, so cyclic props take the copying path, which keeps the cycle's copies.
 */
function isPlain(value: unknown, memo: Map<object, boolean>): boolean {
  if (!value || typeof value !== "object") return true;
  const known = memo.get(value);
  if (known !== undefined) return known;
  memo.set(value, false);
  if (Array.isArray(value)) {
    for (const entry of value) if (!isPlain(entry, memo)) return false;
    memo.set(value, true);
    return true;
  }
  const prototype = Object.getPrototypeOf(value);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    isElement(value) ||
    isThenable(value) ||
    Symbol.asyncIterator in value ||
    Symbol.iterator in value
  ) {
    return false;
  }
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (!isPlain((value as Record<string, unknown>)[key], memo)) return false;
  }
  memo.set(value, true);
  return true;
}

function splitSlots(
  value: unknown,
  prefix: string,
  slots: IslandSlots,
  // The copies of the objects above `value`: one that contains itself contains its copy, so the
  // props render and travel with the same cycle.
  copies: Map<object, { render: unknown; wire: unknown }> = new Map(),
  plain: Map<object, boolean> = new Map(),
): { render: unknown; wire: unknown } {
  // Most props hold nothing to split (a navigation tree, a product list): they render and travel
  // as they are, without two copies of every object in them.
  if (isPlain(value, plain)) return { render: value, wire: value };
  if (isElement(value)) {
    const name = `${prefix}${slots.next++}`;
    const reference: Record<string, unknown> = { [TAG]: SLOT_TAG, [TAG_VALUE]: name };
    runtimeTagged.add(reference);
    slots.elements.set(name, value);
    slots.references.set(name, reference);
    return {
      render: React.createElement(Slot, { key: value.key ?? name, name, slots }),
      wire: reference,
    };
  }
  if (!value || typeof value !== "object") return { render: value, wire: value };
  const copied = copies.get(value);
  if (copied) return copied;
  if (isThenable(value) && !runtimeTagged.has(value)) {
    const prefixed = `${prefix}p${slots.promises++}_`;
    let split = splitPromises.get(value);
    if (!split) {
      const held = slots.held;
      // The settled value continues where the promise is: an object above it is the same copy.
      const above = new Map(copies);
      const parts = Promise.resolve(value).then(async (resolved) => {
        const inner = createSlots(held);
        const part = splitSlots(resolved, prefixed, inner, above);
        if (inner.elements.size > 0) {
          inner.trees = await renderSlots(inner.elements, held);
          markSlotReferences(inner);
        }
        return { part, inner };
      });
      split = {
        render: parts.then(({ part }) => part.render),
        wire: parts.then(({ part }) => part.wire),
      };
      // Whoever reads them sees a rejection; one nobody reads reports none.
      split.render.catch(() => {});
      split.wire.catch(() => {});
      const inner = parts.then((part) => part.inner);
      inner.catch(() => {});
      promiseSlots.set(split.wire, inner);
      splitPromises.set(value, split);
    }
    return split;
  }
  if (Array.isArray(value)) {
    const copy = { render: [] as unknown[], wire: [] as unknown[] };
    copies.set(value, copy);
    for (const entry of value) {
      const part = splitSlots(entry, prefix, slots, copies, plain);
      copy.render.push(part.render);
      copy.wire.push(part.wire);
    }
    copies.delete(value);
    return copy;
  }
  if (value instanceof Map || value instanceof Set) {
    const copy =
      value instanceof Map
        ? { render: new Map<unknown, unknown>(), wire: new Map<unknown, unknown>() }
        : { render: new Set<unknown>(), wire: new Set<unknown>() };
    copies.set(value, copy);
    if (value instanceof Map) {
      for (const [key, entry] of value) {
        const k = splitSlots(key, prefix, slots, copies, plain);
        const v = splitSlots(entry, prefix, slots, copies, plain);
        (copy.render as Map<unknown, unknown>).set(k.render, v.render);
        (copy.wire as Map<unknown, unknown>).set(k.wire, v.wire);
      }
    } else {
      for (const entry of value) {
        const part = splitSlots(entry, prefix, slots, copies, plain);
        (copy.render as Set<unknown>).add(part.render);
        (copy.wire as Set<unknown>).add(part.wire);
      }
    }
    copies.delete(value);
    return copy;
  }
  // A stream travels as one, a plain object that is an async iterable too (symbol key and all).
  const kind = getStreamKind(value);
  if (kind) {
    const prefixed = `${prefix}w${slots.promises++}_`;
    let split = splitStreams.get(value);
    if (!split) {
      const steps = splitSteps(
        toStreamSteps(value, kind),
        prefixed,
        slots.held,
        { next: 0 },
        new Map(copies),
      );
      const wire = fromStreamSteps(steps.wire, kind) as object;
      wireSteps.set(wire, { first: steps.wire, kind });
      split = { render: fromStreamSteps(steps.render, kind), wire };
      splitStreams.set(value, split);
    }
    return split;
  }
  // The island renders the error the browser gets, not the server's own: its message stays here.
  if (value instanceof Error) return { render: new Error(SERVER_ERROR_MESSAGE), wire: value };
  // An iterator travels as its entries (read once): the island's server render reads its own
  // iterator over them, and the browser gets another.
  const entries = readIterator(value);
  if (entries) {
    const part = splitSlots(entries, prefix, slots, copies, plain) as {
      render: unknown[];
      wire: unknown[];
    };
    const wire = part.wire.values();
    setIteratorEntries(wire, part.wire);
    return { render: part.render.values(), wire };
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return { render: value, wire: value };
  const copy = {
    render: {} as Record<string, unknown>,
    wire: {} as Record<string, unknown>,
  };
  copies.set(value, copy);
  for (const [key, entry] of Object.entries(value)) {
    const part = splitSlots(entry, prefix, slots, copies, plain);
    copy.render[key] = part.render;
    copy.wire[key] = part.wire;
  }
  copies.delete(value);
  return copy;
}

type Outcome = { ok: true; value: unknown } | { ok: false; reason: unknown };
// One settled promise per promise, so React's retries read the same one.
const outcomes = new WeakMap<object, Promise<Outcome>>();

function settle(promise: PromiseLike<unknown>): Promise<Outcome> {
  let outcome = outcomes.get(promise);
  if (!outcome) {
    outcome = Promise.resolve(promise).then(
      (value): Outcome => ({ ok: true, value }),
      (reason): Outcome => ({ ok: false, reason }),
    );
    outcomes.set(promise, outcome);
  }
  return outcome;
}

const REJECTED = '{"e":1}';

/** Each promise an island received, in a boundary of its own: its outcome once it settles. */
function promiseBoundaries(
  promises: IslandPromiseEntry[],
  label: string,
  island: string,
  context: IslandEncodeContext,
): React.ReactNode[] {
  return promises.map((entry) =>
    React.createElement(
      React.Suspense,
      { key: entry.name, fallback: null },
      React.createElement(IslandPromise, { entry, label, island, context }),
    ),
  );
}

/**
 * A promise's outcome, written when it settles. Its values are sent whether or not the page wrote
 * them already: this script may land before an earlier island's, wherever React puts it.
 */
function IslandPromise({
  entry: { name, promise, ancestors, step },
  label,
  island,
  context,
}: {
  entry: IslandPromiseEntry;
  label: string;
  /** The island's props id, which a `<template>` of the value's slots names. */
  island: string;
  context: IslandEncodeContext;
}) {
  const outcome = React.use(settle(promise));
  const slotsOf = promiseSlots.get(promise);
  const slots = outcome.ok && slotsOf ? React.use(slotsOf) : null;
  const state = React.useContext(getContexts().render) ?? resolveRenderState();
  const hook = getIslandServerHook()!;
  const reading = outcome.ok ? hook.prepare?.(outcome.value) : null;
  if (reading) React.use(reading);
  let encoded: ReturnType<IslandServerHook["encode"]> = {
    json: REJECTED,
    values: [],
    promises: [],
  };
  if (outcome.ok) {
    try {
      const next = step ? (outcome.value as { n?: unknown } | null)?.n : undefined;
      if (next && typeof next === "object") context.nextSteps.set(next, ancestors ?? []);
      encoded = hook.encode({ v: outcome.value }, state?.held ?? null, context, ancestors);
    } catch (error) {
      console.warn(
        `[islx] A promise passed to ${label} resolved to a value that cannot be sent to the browser: it rejects there.`,
        error,
      );
    }
  } else {
    // The browser gets no details: the reason may hold server data.
    console.error(`[islx] A promise passed to ${label} rejected.`, outcome.reason);
  }
  return React.createElement(
    React.Fragment,
    null,
    ...encoded.values.map((value) =>
      React.createElement("script", {
        key: value.key,
        type: VALUE_SCRIPT_TYPE,
        name: value.key,
        dangerouslySetInnerHTML: { __html: hook.escape(value.json) },
      }),
    ),
    // The value's server output, before its outcome: the browser reads a slot from here when the
    // island did not place it where React wrote the island.
    slots ? slotData(slots, island) : null,
    React.createElement("script", {
      key: "outcome",
      type: PROMISE_SCRIPT_TYPE,
      name,
      dangerouslySetInnerHTML: { __html: hook.escape(encoded.json) },
    }),
    ...promiseBoundaries(encoded.promises, label, island, context),
  );
}

/**
 * The island's props. It renders after the island, so by then the island's id position (`ids`) is
 * known, and which of its element props it placed. The others (a closed panel, a tab not shown
 * yet) render once after the props, which the browser reads them from when the island shows them; a
 * slot placed later, by a part of the island that suspended first, renders in both places.
 */
function PropsScript({
  id,
  ids,
  slots,
  json,
}: {
  id: string;
  ids: IdRecord;
  slots: IslandSlots;
  json: string;
}) {
  const script = React.createElement("script", {
    key: "props",
    type: PROPS_SCRIPT_TYPE,
    htmlFor: id,
    [ID_POSITION_ATTRIBUTE]: ids.id,
    dangerouslySetInnerHTML: { __html: json },
  });
  if (slots.elements.size === 0) return script;
  return React.createElement(React.Fragment, null, script, slotData(slots, id, slots.placed));
}

/**
 * What the browser needs of an island's slots besides what the island placed, all naming its props
 * id. Plain HTML it did not place waits in a `<template>`. A slot that the browser rebuilds has an
 * element of its own, with its payload, and its parts when the island did not place it. That is
 * outside a template: React finds no boundary in there to stream Suspense content into.
 */
function slotData(slots: IslandSlots, island: string, placed?: Set<string>): React.ReactNode {
  const plain: React.ReactElement[] = [];
  const rebuilt: React.ReactElement[] = [];
  for (const [name, { content, rebuild }] of slots.trees) {
    if (rebuild) {
      rebuilt.push(
        React.createElement(
          SLOT_ELEMENT,
          { key: name, name, for: island, hidden: true },
          rebuild.payload,
          placed?.has(name) ? null : rebuild.parts,
        ),
      );
    } else if (!placed?.has(name)) {
      plain.push(React.createElement(SLOT_ELEMENT, { key: name, name, style: slotStyle }, content));
    }
  }
  return React.createElement(
    React.Fragment,
    null,
    plain.length > 0
      ? React.createElement(SLOT_TEMPLATE_ELEMENT, { htmlFor: island }, plain)
      : null,
    rebuilt,
  );
}

function isThenable(value: unknown): boolean {
  return !!value && typeof (value as { then?: unknown }).then === "function";
}

/**
 * Wraps a client component so the server renders it as an island. `src` is the module the browser
 * imports, `exportName` the component's export there.
 */
export function createIsland<P extends object>(
  Component: React.ComponentType<P>,
  src: string,
  exportName: string,
  declared: IslandStrategy = "load",
  /**
   * `inferred`: the compiler inferred `declared` (`"interaction"`). A render that passes the island
   * server output hydrates at load instead: islands inside that output would wait with it.
   */
  options: { inferred?: boolean } = {},
): React.ComponentType<P> {
  function Island(props: P) {
    const { graph, render } = getContexts();
    const insideIsland = React.useContext(graph);
    const state = React.useContext(render) ?? resolveRenderState();
    // Inside an island this is the component itself, and calls no useId: React gives a component
    // that calls it one more bit of id position, which would move the ids of everything below it
    // away from the server's (where the island renders the component bare). An instance stays
    // inside or outside an island for its whole life, so the hooks it calls never change.
    if (insideIsland) return React.createElement(Component, props);
    const id = React.useId();
    const hook = getIslandServerHook();
    if (!hook) {
      throw new Error(
        "islx: an island rendered on a server that did not import @farm.js/islx/react/server",
      );
    }

    let encoded: ReturnType<IslandServerHook["encode"]>;
    const context: IslandEncodeContext = {
      named: new Map(),
      nextSteps: new WeakMap(),
      addressed: state ? getResponseMemo(state.sent) : undefined,
    };
    let strategy = declared;
    const slots = createSlots(state?.held ?? null);
    const { render: renderProps, wire } = splitSlots(props, `${id}s`, slots);
    // Server output passed as props resolves first (outside the try: `use` suspends by throwing),
    // and so do the bytes of blobs in them.
    const reading = hook.prepare?.(props);
    if (reading) React.use(reading);
    if (slots.elements.size > 0) {
      slots.trees = React.use(resolveSlots(props, slots.elements, slots.held));
      markSlotReferences(slots);
    }
    try {
      if (options.inferred && slots.next > 0) strategy = "load";
      const skip = state ? new Set([...(state.held ?? []), ...state.sent]) : null;
      encoded = hook.encode(wire as Record<string, unknown>, skip, context);
      for (const value of encoded.values) state?.sent.add(value.key);
    } catch (error) {
      // An action's sealed values still sealing: React renders this part again once ready.
      if (isThenable(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      // React Server Components refuse a prop they cannot send, so a render fails here too.
      throw new TypeError(
        `${exportName} (${src}) cannot get its props in the browser: ${message}`,
        {
          cause: error,
        },
      );
    }

    // Where the island's component sits in the page, for its useId calls (see ./ids).
    const ids: IdRecord = {};

    // The island's code starts loading with the page, not after the entry runs. React writes the
    // links into the head, once each. Deferred islands keep their code for later.
    if (strategy === "load") {
      const defaults = getBuildDefaults();
      // A page that starts with the boot entry loads the browser entry for this island: fetch it
      // alongside the boot rather than after it.
      if (defaults.boot && defaults.entry)
        ReactDOM.preloadModule?.(defaults.entry, { as: "script" });
      for (const href of defaults.modules?.[src] ?? [])
        ReactDOM.preloadModule?.(href, { as: "script" });
    }

    return React.createElement(
      React.Fragment,
      null,
      ...encoded.values.map((value) =>
        React.createElement("script", {
          key: value.key,
          type: VALUE_SCRIPT_TYPE,
          name: value.key,
          dangerouslySetInnerHTML: { __html: hook.escape(value.json) },
        }),
      ),
      React.createElement(
        ISLAND_ELEMENT,
        { key: "island", src, export: exportName, props: id, strategy, style: slotStyle },
        React.createElement(graph.Provider, { value: true }, [
          React.createElement(IdProbe, { key: "ids", record: ids }),
          React.createElement(Component, { ...(renderProps as P), key: "component" }),
        ]),
      ),
      React.createElement(PropsScript, {
        key: "props",
        id,
        ids,
        slots,
        json: hook.escape(encoded.json),
      }),
      ...promiseBoundaries(encoded.promises, `${exportName} (${src})`, id, context),
    );
  }
  Island.displayName = `Island(${Component.displayName || Component.name || exportName})`;
  Object.defineProperty(Island, CLIENT_REFERENCE, { value: { src, exportName, Component } });
  // React's own marker, which code written for Server Components checks before it calls a
  // component outside a render. React renders a function component whatever its `$$typeof`.
  Object.defineProperty(Island, "$$typeof", { value: Symbol.for("react.client.reference") });
  return Island as React.ComponentType<P>;
}
