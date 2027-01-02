// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createServerReference,
  decodeActionReference,
  setActionInterceptor,
  setActionNavigator,
  setClientHooks,
  type ActionResponseError,
} from "@farm.js/islx/client";

type Sent = { headers: Record<string, string>; body: BodyInit };

function mockFetch(respond: (sent: Sent, index: number) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const entry = { headers: init.headers as Record<string, string>, body: init.body! };
      sent.push(entry);
      return respond(entry, sent.length - 1);
    }),
  );
  return sent;
}

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
  });

afterEach(() => {
  vi.unstubAllGlobals();
  setActionNavigator({});
  setActionInterceptor(undefined);
  setClientHooks(undefined);
});

describe("client references", () => {
  it("forget references the page stopped using, and keep the ones still in use", () => {
    // Sealed values differ per render, so a long session would otherwise keep every one it saw.
    const kept = createServerReference("kept-id", "kept-token");
    const first = createServerReference("old-id", "old-token-0");
    for (let index = 1; index <= 1500; index++) {
      createServerReference("old-id", `old-token-${index}`);
      if (index % 100 === 0) expect(createServerReference("kept-id", "kept-token")).toBe(kept);
    }
    expect(createServerReference("kept-id", "kept-token")).toBe(kept);
    expect(createServerReference("old-id", "old-token-0")).not.toBe(first);
    expect(createServerReference("old-id", "old-token-1500")).toBe(
      createServerReference("old-id", "old-token-1500"),
    );
  });

  it("send typed arguments with the sealed values, and decode the result", async () => {
    const sent = mockFetch(() =>
      json({ result: { at: { $: "D", v: "2026-01-01T00:00:00.000Z" } } }),
    );
    const save = createServerReference("save-id", "sealed-token");
    const result = (await save(new Date("2026-02-02T00:00:00.000Z"), 5n)) as { at: Date };
    expect(result.at).toEqual(new Date("2026-01-01T00:00:00.000Z"));
    expect(sent[0]!.headers["F-Action"]).toBe("save-id");
    expect(JSON.parse(sent[0]!.body as string)).toEqual({
      a: [
        { $: "D", v: "2026-02-02T00:00:00.000Z" },
        { $: "B", v: "5" },
      ],
      b: "sealed-token",
    });
  });

  it("send a form's fields as a form, with the sealed values in one field", async () => {
    const sent = mockFetch(() => json({ result: null }));
    const form = new FormData();
    form.append("title", "Buy milk");
    await createServerReference("form-id", "tok")(form);
    const body = sent[0]!.body as FormData;
    expect(body.get("title")).toBe("Buy milk");
    expect(body.get("$F_BOUND")).toBe("tok");
    // The caller's form is left as it was.
    expect(form.has("$F_BOUND")).toBe(false);
  });

  it("go to the page they were made on, also after a navigation", async () => {
    const page = { href: "https://app.test/form" };
    vi.stubGlobal("location", page);
    const urls: string[] = [];
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        await answered;
        return json({ result: "saved" });
      }),
    );
    const save = createServerReference("page-id");
    const first = save(1);
    // Waits for the first call, which ends after the user left the page.
    const second = save(2);
    await vi.waitFor(() => expect(urls).toHaveLength(1));
    page.href = "https://app.test/static";
    answer();
    expect(await Promise.all([first, second])).toEqual(["saved", "saved"]);
    expect(urls).toEqual(["https://app.test/form", "https://app.test/form"]);
    await save(3);
    expect(urls[2]).toBe("https://app.test/static");
  });

  it("run calls one at a time, in order, even when one fails", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    mockFetch(async (sent, index) => {
      const [name] = JSON.parse(sent.body as string).a;
      order.push(`start ${name}`);
      if (index === 0) await gate;
      order.push(`end ${name}`);
      return index === 1 ? new Response("no", { status: 500 }) : json({ result: name });
    });
    const action = createServerReference("queued");
    const first = action("a");
    const second = action("b");
    const third = action("c");
    await Promise.resolve();
    expect(order).toEqual(["start a"]);
    release();
    expect(await first).toBe("a");
    await expect(second).rejects.toThrow("500");
    expect(await third).toBe("c");
    expect(order).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  });

  it("refresh the page after an action, and navigate on a redirect", async () => {
    const refresh = vi.fn();
    const navigate = vi.fn();
    setActionNavigator({ refresh, navigate });
    mockFetch((_sent, index) => (index === 0 ? json({ result: 1 }) : json({ redirect: "/done" })));
    const action = createServerReference("nav");
    expect(await action()).toBe(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await action()).toBeUndefined();
    expect(navigate).toHaveBeenCalledWith("/done");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("reload the page for an action this deploy does not know", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, href: "https://app.test/", reload });
    mockFetch(() => new Response("Stale", { status: 404, headers: { "F-Action-Stale": "1" } }));
    const pending = createServerReference("old")();
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    let settled = false;
    void pending.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
  });

  it("prepend arguments bound in the browser", async () => {
    const sent = mockFetch(() => json({ result: null }));
    await createServerReference("bound").bind(null, 1, 2)(3);
    expect(JSON.parse(sent[0]!.body as string).a).toEqual([1, 2, 3]);
  });

  it("keep one function per action, so props keep their identity", () => {
    expect(createServerReference("same")).toBe(createServerReference("same"));
    expect(createServerReference("same", "t")).not.toBe(createServerReference("same"));
    expect(decodeActionReference({ $: "a", v: "same" })).toBe(createServerReference("same"));
    expect(decodeActionReference({ $: "s", v: "x" })).toBeUndefined();
  });

  it("send an action back as an argument", async () => {
    const sent = mockFetch(() => json({ result: null }));
    await createServerReference("outer")(createServerReference("inner", "tok"));
    expect(JSON.parse(sent[0]!.body as string).a).toEqual([{ $: "a", v: "inner", b: "tok" }]);
  });
});

describe("an action interceptor", () => {
  it("wraps every call, references decoded from props included, and shapes the result", async () => {
    mockFetch(() => json({ result: { wrapped: { value: 3 }, extra: ["key"] } }));
    const seen: unknown[] = [];
    setActionInterceptor(async (call, next) => {
      seen.push(call);
      const result = (await next()) as { wrapped: unknown; extra: string[] };
      return result.wrapped;
    });
    const save = createServerReference("intercepted-id", undefined, "save").bind(null, "bound");
    expect(await save("arg")).toEqual({ value: 3 });
    const decoded = decodeActionReference({ $: "a", v: "decoded-id" })!;
    expect(await decoded()).toEqual({ value: 3 });
    expect(seen).toEqual([
      { id: "intercepted-id", name: "save", args: ["bound", "arg"] },
      { id: "decoded-id", name: undefined, args: [] },
    ]);
  });

  it("sees each call when it is made, and keeps calls in order", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const order: string[] = [];
    mockFetch(async (sent, index) => {
      if (index === 0) await gate;
      return json({ result: (sent.headers["F-Action"] ?? "") + index });
    });
    let active = "";
    setActionInterceptor(async (call, next) => {
      order.push(`start ${call.id} during ${active}`);
      const value = await next();
      order.push(`end ${call.id}`);
      return value;
    });
    active = "first";
    const first = createServerReference("one")();
    active = "second";
    const second = createServerReference("two")();
    active = "";
    release();
    expect(await Promise.all([first, second])).toEqual(["one0", "two1"]);
    expect(order).toEqual([
      "start one during first",
      "start two during second",
      "end one",
      "end two",
    ]);
  });

  it("adds headers to the request, for calls that wait their turn and for forms too", async () => {
    const sent = mockFetch(() => json({ result: null }));
    setActionInterceptor((call, next) =>
      next({ headers: { "x-release": `for ${call.id}`, "F-Action": "not-the-action" } }),
    );
    const form = new FormData();
    form.append("title", "x");
    await Promise.all([createServerReference("one")(1), createServerReference("two")(form)]);
    expect(sent.map(({ headers }) => headers)).toEqual([
      { "x-release": "for one", "F-Action": "one", "content-type": "text/plain;charset=UTF-8" },
      // The browser writes a form's content type, with its boundary.
      { "x-release": "for two", "F-Action": "two" },
    ]);
  });

  it("runs calls that only read together, after the writes before them", async () => {
    const order: string[] = [];
    const release = new Map<string, () => void>();
    mockFetch(async ({ headers }) => {
      const id = headers["F-Action"]!;
      order.push(`send ${id}`);
      await new Promise<void>((resolve) => release.set(id, resolve));
      return id === "gone" ? json({ redirect: "/login" }) : json({ result: id });
    });
    setActionNavigator({
      refresh: () => void order.push("refresh"),
      navigate: (href) => void order.push(`navigate ${href}`),
    });
    setActionInterceptor((call, next) => next({ readOnly: !call.id.startsWith("save") }));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    const save = createServerReference("save")();
    const orders = createServerReference("orders")();
    const totals = createServerReference("totals")();
    await settle();
    expect(order).toEqual(["send save"]);
    release.get("save")!();
    expect(await save).toBe("save");
    await settle();
    expect(order.splice(0)).toEqual(["send save", "refresh", "send orders", "send totals"]);
    // A write does not wait for the reads, which may end in any order.
    const second = createServerReference("save2")();
    await settle();
    expect(order.splice(0)).toEqual(["send save2"]);
    release.get("totals")!();
    expect(await totals).toBe("totals");
    release.get("orders")!();
    expect(await orders).toBe("orders");
    expect(order).toEqual([]);
    release.get("save2")!();
    await second;
    // A redirect still navigates.
    const gone = createServerReference("gone")();
    await settle();
    release.get("gone")!();
    expect(await gone).toBeUndefined();
    expect(order).toEqual(["refresh", "send gone", "navigate /login"]);
  });

  it("gets the answer before the page follows a redirect, refreshes or throws", async () => {
    const steps: string[] = [];
    mockFetch(
      (_sent, index) =>
        [
          json({ redirect: "/done" }, { "x-changed": "first" }),
          json({ result: 2 }, { "x-changed": "second" }),
          new Response("", { status: 500, headers: { "x-changed": "third" } }),
        ][index]!,
    );
    setActionNavigator({
      navigate: (href) => void steps.push(`navigate ${href}`),
      refresh: () => void steps.push("refresh"),
    });
    setActionInterceptor((_call, next) =>
      next({
        async fetch(url, init) {
          const response = await fetch(url, init);
          steps.push(response.headers.get("x-changed")!);
          return response;
        },
      }),
    );
    const save = createServerReference("save-answered");
    await save();
    expect(await save()).toBe(2);
    await expect(save()).rejects.toThrow("Server action failed: 500");
    expect(steps).toEqual(["first", "navigate /done", "second", "refresh", "third"]);
  });

  it("reports the redirect of each read of one action", async () => {
    const release: (() => void)[] = [];
    mockFetch(async (_sent, index) => {
      await new Promise<void>((resolve) => (release[index] = resolve));
      return index === 0 ? json({ redirect: "/login" }) : json({ result: index });
    });
    setActionNavigator({ navigate: () => {} });
    setActionInterceptor((_call, next) => next({ readOnly: true }));
    const ended: unknown[] = [];
    setClientHooks({ actionEnd: (event) => void ended.push(event.redirect) });
    const read = createServerReference("read-twice");
    const first = read(1);
    await vi.waitFor(() => expect(release).toHaveLength(1));
    const second = read(2);
    await vi.waitFor(() => expect(release).toHaveLength(2));
    // The redirect of the first is not told of the second, which ends after it.
    release[0]!();
    await first;
    release[1]!();
    expect(await second).toBe(1);
    expect(ended).toEqual(["/login", undefined]);
  });

  it("gets the response of a call the server refused", async () => {
    mockFetch(() => new Response("", { status: 409, headers: { "x-release": "b" } }));
    const refused: unknown[] = [];
    setActionInterceptor((_call, next) =>
      next().catch((error: ActionResponseError) => {
        refused.push(error.response.status, error.response.headers.get("x-release"));
        throw error;
      }),
    );
    await expect(createServerReference("refused")()).rejects.toThrow("Server action failed: 409");
    expect(refused).toEqual([409, "b"]);
  });

  it("does not hold the page back from reloading for an action this deploy does not know", async () => {
    mockFetch(() => new Response("", { status: 409, headers: { "F-Action-Stale": "1" } }));
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload, href: location.href });
    setActionInterceptor(async (_call, next) => ({ shaped: await next() }));
    const pending = createServerReference("stale-intercepted")();
    let settled = false;
    void pending.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reload).toHaveBeenCalled();
    expect(settled).toBe(false);
  });
});

describe("arguments with form data and files", () => {
  it("send them as multipart fields named in the JSON", async () => {
    const sent = mockFetch(() => json({ result: null }));
    const form = new FormData();
    form.append("by", "2");
    const file = new Blob(["hello"], { type: "text/plain" });
    await createServerReference("vote", "tok")({ votes: 1 }, form, file);
    const body = sent[0]!.body as FormData;
    expect(JSON.parse(body.get("$F_CALL") as string)).toEqual({
      a: [{ votes: 1 }, { $: "F", v: 0 }, { $: "K", v: 1 }],
      b: "tok",
    });
    expect(body.get("$F_0_by")).toBe("2");
    expect(body.get("$F_1")).toBeInstanceOf(Blob);
  });
});

describe("server-component forms", () => {
  it("submit as a call once JavaScript runs, without the runtime's fields", async () => {
    const { enhanceForms } = await import("@farm.js/islx/client");
    const sent = mockFetch(() => json({ result: null }));
    enhanceForms();
    document.body.innerHTML = `<form action="" method="POST">
      <input type="hidden" name="$F_REF_R_1_"><input type="hidden" name="$F_R_1_:A" value="add">
      <input type="hidden" name="$F_R_1_:B" value="tok"><input name="title" value="milk"><button>Add</button></form>`;
    const form = document.querySelector("form")!;
    const event = new Event("submit", { bubbles: true, cancelable: true });
    form.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.headers["F-Action"]).toBe("add");
    const body = sent[0]!.body as FormData;
    expect([...body.keys()]).toEqual(["title", "$F_BOUND"]);
    expect(body.get("$F_BOUND")).toBe("tok");
  });

  it("leave forms that post no action to the browser", async () => {
    const { enhanceForms } = await import("@farm.js/islx/client");
    enhanceForms();
    document.body.innerHTML = `<form action="/search"><input name="q"></form>`;
    const event = new Event("submit", { bubbles: true, cancelable: true });
    document.querySelector("form")!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});
