// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { VALUES_HEADER, decode } from "@farm.js/islx";
import { createValueStore, getValueStore, valueHeaders } from "@farm.js/islx/client";
import {
  addressValues,
  escapeScriptJson,
  hashValue,
  parseHeldValues,
  selectValuesToSend,
} from "@farm.js/islx/server";

// A docs navigation tree: what a layout passes to its sidebar and its mobile menu.
const tree = Array.from({ length: 6 }, (_, section) => ({
  title: `Section ${section}`,
  items: Array.from({ length: 8 }, (_, item) => ({
    title: `Page ${section}.${item} about caching and rendering`,
    href: `/docs/${section}/${item}`,
  })),
}));

/** The HTML a server writes for addressed props: value scripts, then the props. */
function render(
  addressed: ReturnType<typeof addressValues>,
  held: ReadonlySet<string> | null = null,
) {
  return (
    selectValuesToSend(addressed, held)
      .map(
        ({ key, json }) =>
          `<script type="f/value" name="${key}">${escapeScriptJson(json)}</script>`,
      )
      .join("") + `<script type="f/props">${escapeScriptJson(addressed.json)}</script>`
  );
}

function read(html: string) {
  const store = createValueStore();
  const root = Object.assign(document.createElement("div"), { innerHTML: html });
  store.ingest(root);
  const props = JSON.parse(root.querySelector('script[type="f/props"]')!.textContent!);
  return { store, value: decode(store.resolve(props)) };
}

describe("values sent once", () => {
  it("hashes JSON to a stable 14-character key", () => {
    expect(hashValue('{"a":1}')).toMatch(/^[0-9a-z]{14}$/);
    expect(hashValue('{"a":1}')).toBe(hashValue('{"a":1}'));
    expect(hashValue('{"a":1}')).not.toBe(hashValue('{"a":2}'));
  });

  it("addresses large values and leaves small ones inline", () => {
    const addressed = addressValues({ tree, label: "Docs" });
    expect(addressed.json).toMatch(/^\{"tree":\{"\$":"r","v":"[0-9a-z]{14}"\},"label":"Docs"\}$/);
    expect(addressed.roots).toHaveLength(1);
    const { value } = read(render(addressed));
    expect(value).toEqual({ tree, label: "Docs" });
  });

  it("shares a value between islands and leaves out what the browser holds", () => {
    const sidebar = addressValues({ tree, label: "Sidebar" });
    const menu = addressValues({ tree, label: "Menu" });
    expect(sidebar.roots).toEqual(menu.roots);
    const held = new Set(sidebar.values.keys());
    expect(selectValuesToSend(menu, held)).toEqual([]);
    expect(selectValuesToSend(menu, null).length).toBeGreaterThan(0);
  });

  it("shares the unchanged parts of a value that changed in one place", () => {
    const before = addressValues({ tree });
    const changed = structuredClone(tree);
    changed[5]!.items[7]!.title = "Renamed";
    const after = addressValues({ tree: changed });
    const send = selectValuesToSend(after, new Set(before.values.keys()));
    // The changed section and the tree around it travel; the other five sections do not.
    expect(send.length).toBeLessThan(after.values.size);
    expect(send.length).toBeGreaterThan(0);
  });

  it("addresses typed values: a Map of dates shares like any value", () => {
    const stock = new Map(
      Array.from({ length: 40 }, (_, index) => [
        `sku-${index}`,
        new Date(Date.UTC(2026, 0, index + 1)),
      ]),
    );
    const addressed = addressValues({ stock, tags: new Set(["a"]), id: 1n });
    expect(addressed.roots.length).toBeGreaterThan(0);
    const { value } = read(render(addressed)) as { value: any };
    expect(value.stock).toBeInstanceOf(Map);
    expect(value.stock.get("sku-3")).toEqual(new Date(Date.UTC(2026, 0, 4)));
    expect(value.tags).toEqual(new Set(["a"]));
    expect(value.id).toBe(1n);
  });

  it("sends a value that contains itself as the number of levels up to it", () => {
    const node: Record<string, unknown> = { name: "root" };
    node.self = node;
    node.children = [{ parent: node }];
    const map = new Map<string, unknown>([["me", null]]);
    map.set("me", map);
    const set = new Set<unknown>();
    set.add([set]);
    const shared = { a: 1 };
    expect(addressValues({ node, map, set, pair: [shared, shared] }).json).toBe(
      '{"node":{"name":"root","self":{"$":"C","v":1},"children":[{"parent":{"$":"C","v":3}}]},' +
        '"map":{"$":"M","v":[["me",{"$":"C","v":1}]]},"set":{"$":"S","v":[[{"$":"C","v":2}]]},' +
        '"pair":[{"a":1},{"a":1}]}',
    );
  });

  it("wraps app data that looks like a tag", () => {
    const lookalike = { $: "r", v: "04jiw29097x8ki" };
    const { value } = read(
      render(addressValues({ lookalike, big: { $: "D", text: "x".repeat(600) } })),
    );
    expect(value).toEqual({ lookalike, big: { $: "D", text: "x".repeat(600) } });
  });

  it("remembers the values whose JSON depends only on what they hold", () => {
    const memo = new Map();
    const action = async () => {};
    const form = { onSave: action, note: "x".repeat(600) };
    const node: Record<string, unknown> = { name: "x".repeat(600) };
    node.self = node;
    const small = { label: "Docs" };
    const encodeSpecial = (value: unknown) => (value === action ? { $: "a", v: "abc" } : undefined);
    const props = { tree, form, node, small };
    addressValues(props, { memo, encodeSpecial });
    expect(memo.has(tree)).toBe(true);
    expect(memo.has(tree[0])).toBe(true);
    // An action's reference, a cycle and a value too small to address are encoded each time.
    expect(memo.has(form)).toBe(false);
    expect(memo.has(node)).toBe(false);
    expect(memo.has(small)).toBe(false);
    const again = addressValues({ ...props, label: "Menu" }, { memo, encodeSpecial });
    const fresh = addressValues({ ...props, label: "Menu" }, { encodeSpecial });
    expect(again).toEqual(fresh);
    // A call that finds the whole tree remembered still holds every value inside it.
    const hit = addressValues({ tree }, { memo });
    expect(hit.values.size).toBe(addressValues({ tree }).values.size);
    expect(read(render(hit)).value).toEqual({ tree });
  });

  it("encodes actions and slots through the adapter's hook", () => {
    const action = async () => {};
    const addressed = addressValues(
      { onSave: action },
      { encodeSpecial: (value) => (value === action ? { $: "a", v: "abc" } : undefined) },
    );
    expect(addressed.json).toBe('{"onSave":{"$":"a","v":"abc"}}');
    expect(() => addressValues({ onSave: action })).toThrow("functions are not serializable");
  });

  it("escapes script-breaking characters", () => {
    const { value } = read(render(addressValues({ html: "</script><script>alert(1)</script> " })));
    expect(value).toEqual({ html: "</script><script>alert(1)</script> " });
  });
});

describe("held values", () => {
  it("parses only well-formed keys, at most 128", () => {
    const keys = Array.from({ length: 200 }, (_, index) => hashValue(String(index)));
    const held = parseHeldValues(["bad key", "__proto__", ...keys].join(","));
    expect(held.size).toBe(128);
    expect(held.has("__proto__")).toBe(false);
    const request = new Request("https://app.test/", { headers: { [VALUES_HEADER]: keys[0]! } });
    expect([...parseHeldValues(request)]).toEqual([keys[0]]);
    expect(parseHeldValues(null).size).toBe(0);
  });

  it("names what the browser holds, most recently used last", () => {
    const store = getValueStore();
    expect(valueHeaders()).toEqual({});
    const addressed = addressValues({ tree });
    store.ingest(Object.assign(document.createElement("div"), { innerHTML: render(addressed) }));
    const header = valueHeaders()[VALUES_HEADER]!;
    expect(header.split(",")).toEqual(expect.arrayContaining(addressed.roots));
    store.clear();
    expect(valueHeaders()).toEqual({});
  });

  it("keeps the values a page has not used yet when the store grows past its limit", () => {
    const store = createValueStore();
    const scripts = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => {
        const value = `value ${from + index}`;
        return `<script type="f/value" name="${hashValue(value)}">${JSON.stringify(value)}</script>`;
      }).join("");
    const ingest = (html: string) =>
      store.ingest(Object.assign(document.createElement("div"), { innerHTML: html }));
    // A page whose islands wait: their values are stored, not used yet.
    ingest(scripts(0, 10));
    // Many values that islands used, from later navigations.
    ingest(scripts(10, 1100));
    for (let index = 10; index < 1110; index++) {
      store.resolve({ $: "r", v: hashValue(`value ${index}`) });
    }
    const header = store.heldHeader()!;
    // The waiting islands still find theirs, and the header still names what the browser holds.
    expect(store.resolve({ $: "r", v: hashValue("value 0") })).toBe("value 0");
    expect(header.split(",")).toHaveLength(128);
    for (const key of header.split(","))
      expect(() => store.resolve({ $: "r", v: key })).not.toThrow();
  });

  it("reads a value once it is used, when a split response has sent all of it", () => {
    const store = createValueStore();
    const value = "a value the response splits";
    const key = hashValue(value);
    const root = document.createElement("div");
    root.innerHTML = `<script type="f/value" name="${key}">"a val</script>`;
    // An island before it reads the page's values meanwhile.
    store.ingest(root);
    root.querySelector("script")!.textContent = JSON.stringify(value);
    store.ingest(root);
    expect(store.resolve({ $: "r", v: key })).toBe(value);
  });

  it("refuses a value that refers to itself", () => {
    const store = createValueStore();
    const key = hashValue("x");
    store.ingest(
      Object.assign(document.createElement("div"), {
        innerHTML: `<script type="f/value" name="${key}">{"$":"r","v":"${key}"}</script>`,
      }),
    );
    expect(() => store.resolve({ $: "r", v: key })).toThrow("refers to itself");
  });
});
