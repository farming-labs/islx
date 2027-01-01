// @vitest-environment jsdom
import React, {
  act,
  Children,
  createContext,
  use,
  useCallback,
  useContext,
  useDebugValue,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getValueStore } from "@farm.js/islx/client";
import { createIsland, defineHostElement, IslandsProvider } from "@farm.js/islx/react";
import {
  createHydrationRuntime,
  createServerHtml,
  createServerTreeElement,
  createServerTreeLayout,
  withinClientRoot,
} from "@farm.js/islx/react/client";
import { parseHeldValues } from "@farm.js/islx/server";
import { fillTemplates } from "../src/client/streamed-script";
import { Outlet, renderServerTree } from "@farm.js/islx/react/server";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// --- client modules ("use client"), wrapped the way the compiler wraps them on the server ------

const Panel = createContext<{ open: boolean; toggle(): void } | null>(null);
function PanelProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Panel.Provider value={{ open, toggle: () => setOpen((value) => !value) }}>
      {children}
    </Panel.Provider>
  );
}
function usePanel() {
  const panel = useContext(Panel);
  if (!panel) throw new Error("usePanel must be used within PanelProvider");
  return panel;
}
function HeaderButton() {
  const panel = usePanel();
  return (
    <button id="header" onClick={panel.toggle}>
      {panel.open ? "open" : "closed"}
    </button>
  );
}

function PageButtonSource({ label }: { label: string }) {
  const panel = usePanel();
  const id = useId();
  return (
    <button id="page" data-uid={id} onClick={panel.toggle}>
      {label}:{panel.open ? "open" : "closed"}
    </button>
  );
}
function CardSource({ title, children }: { title: string; children: ReactNode }) {
  const [count, setCount] = useState(0);
  return (
    <section>
      <h2>{title}</h2>
      <button id="card" onClick={() => setCount((value) => value + 1)}>
        {count}
      </button>
      {children}
    </section>
  );
}
function StarsSource({ stars }: { stars: Promise<number> }) {
  return <output id="stars">{use(stars)}</output>;
}
function CallbackSource({ onPick }: { onPick: () => void }) {
  return (
    <button id="callback" onClick={onPick}>
      pick
    </button>
  );
}
function DisclosureSource({
  icon,
  children,
  defaultOpen = false,
}: {
  icon: ReactNode;
  children?: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div>
      <button className={open ? "" : "disclosure"} onClick={() => setOpen(true)}>
        {open ? icon : "closed"}
      </button>
      {open ? children : null}
    </div>
  );
}
function CounterSource() {
  const [count, setCount] = useState(0);
  return (
    <button id="island" onClick={() => setCount((value) => value + 1)}>
      {count}
    </button>
  );
}

// Clone their element with props of their own under the element's, as Base UI's `render` and
// Radix's `asChild` do.
function RenderButtonSource({
  render,
  children,
}: {
  render: React.ReactElement<Record<string, unknown>>;
  children: ReactNode;
}) {
  return React.cloneElement(render, { className: "button", children, ...render.props });
}
function SlotButtonSource({ children }: { children: React.ReactElement<Record<string, unknown>> }) {
  return React.cloneElement(children, { className: "slot", ...children.props });
}

const modules: Record<string, Record<string, unknown>> = {
  "/src/render-button.tsx": { RenderButton: RenderButtonSource },
  "/src/slot-button.tsx": { SlotButton: SlotButtonSource },
  "/src/page-button.tsx": { PageButton: PageButtonSource },
  "/src/card.tsx": { Card: CardSource },
  "/src/stars.tsx": { Stars: StarsSource },
  "/src/callback.tsx": { Callback: CallbackSource },
  "/src/counter.tsx": { Counter: CounterSource },
  "/src/disclosure.tsx": { Disclosure: DisclosureSource },
  "/src/panel.tsx": { PanelProvider, HeaderButton },
};
const PanelProviderIsland = createIsland(PanelProvider, "/src/panel.tsx", "PanelProvider", "load");
const HeaderButtonIsland = createIsland(HeaderButton, "/src/panel.tsx", "HeaderButton", "load");
const PageButton = createIsland(PageButtonSource, "/src/page-button.tsx", "PageButton", "load");
const Card = createIsland(CardSource, "/src/card.tsx", "Card", "load");
const Stars = createIsland(StarsSource, "/src/stars.tsx", "Stars", "load");
const Callback = createIsland(CallbackSource, "/src/callback.tsx", "Callback", "load");
const Counter = createIsland(CounterSource, "/src/counter.tsx", "Counter", "load");
const Disclosure = createIsland(DisclosureSource, "/src/disclosure.tsx", "Disclosure", "load");
const RenderButton = createIsland(
  RenderButtonSource,
  "/src/render-button.tsx",
  "RenderButton",
  "load",
);
const SlotButton = createIsland(SlotButtonSource, "/src/slot-button.tsx", "SlotButton", "load");

// --- server components --------------------------------------------------------------------------

function Layout({ children }: { children: ReactNode }) {
  return (
    <PanelProvider>
      <header>
        <HeaderButton />
      </header>
      {children}
    </PanelProvider>
  );
}

async function Highlight() {
  await new Promise((resolve) => setTimeout(resolve, 1));
  return <strong>42</strong>;
}

function Frame({ children }: { children: ReactNode }) {
  return <main className="frame">{children}</main>;
}

async function HomePage() {
  const heading = await Promise.resolve("Hello");
  return (
    <Frame>
      <h1>{heading}</h1>
      <PageButton label="page" />
      <Card title="card">
        <p>
          server child <Highlight />
        </p>
      </Card>
      <ul>
        {["a", "b"].map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </Frame>
  );
}

/** Server components read it, which a server tree cannot describe. */
const Locale = createContext("en");

// Reads a context, so a server tree keeps it as server HTML, as it keeps Farm's Link.
function ServerLink(props: React.ComponentProps<"a">) {
  useContext(Locale);
  return <a {...props} />;
}

async function LinkPage() {
  return (
    <>
      <RenderButton render={<ServerLink href="/docs" />}>Read the docs</RenderButton>
      <SlotButton>
        <ServerLink href="/blog">Blog</ServerLink>
      </SlotButton>
    </>
  );
}

// Reads it too, and declares the anchor it renders on the server, as Farm's Link does.
function NavLinkSource(props: React.ComponentProps<"a">) {
  useContext(Locale);
  return <a {...props} data-link="" />;
}
const NavLink = defineHostElement(NavLinkSource, (props) => <a {...props} data-link="" />);

const CLONED_LINKS = [
  '<a href="/docs" class="button">Read the docs</a>',
  '<a href="/blog" class="slot">Blog</a>',
];
const clonedLinks = (container: Element) =>
  Array.from(container.querySelectorAll("#page-root f-html > a"), (link) => link.outerHTML);

// --- harness ------------------------------------------------------------------------------------

const load = async (reference: string) => {
  const module = modules[reference];
  if (!module) throw new Error(`missing test module ${reference}`);
  return module;
};

function createClientRuntime() {
  const runtime = createHydrationRuntime({
    load,
    schedule: async ({ hydrate }) => hydrate(),
  });
  return { runtime, ServerHtml: createServerHtml(runtime) };
}

function routeTree(page: ReactNode) {
  return withinClientRoot(
    <Layout>
      <div id="page-root">{page}</div>
    </Layout>,
  );
}

async function renderPage(element: ReactNode) {
  const page = await renderServerTree(element, {});
  const stream = await renderToReadableStream(routeTree(page));
  await stream.allReady;
  return new Response(stream).text();
}

/** Runs the inline scripts of a page, as the parser does in a browser. */
function runScripts(container: Element) {
  for (const script of container.querySelectorAll<HTMLScriptElement>("script:not([type])")) {
    const current = vi.spyOn(document, "currentScript", "get").mockReturnValue(script);
    (0, eval)(script.textContent!);
    current.mockRestore();
    script.remove();
  }
}

async function hydratePage(html: string, streamed = false) {
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.append(container);
  if (streamed) runScripts(container);
  const { runtime, ServerHtml } = createClientRuntime();
  const page = await createServerTreeElement(container.querySelector("#page-root")!, {
    load,
    ServerHtml,
  });
  expect(page).not.toBeNull();
  const errors: unknown[] = [];
  let root!: ReturnType<typeof hydrateRoot>;
  await act(async () => {
    root = hydrateRoot(container, routeTree(page), {
      onRecoverableError: (error) => errors.push(error),
    });
  });
  mountedRoots.push(root);
  return { container, errors, root, runtime, ServerHtml };
}

const mountedRoots: Array<ReturnType<typeof hydrateRoot>> = [];

const click = (container: Element, selector: string) =>
  act(async () => (container.querySelector(selector) as HTMLButtonElement).click());

describe("server tree pages", () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) act(() => root.unmount());
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("hydrates an async page's client components inside the layout's React tree", async () => {
    const html = await renderPage(<HomePage />);
    expect(html).not.toContain("f-island");
    expect(html).toContain("<strong>42</strong>");

    const serverUid = /data-uid="([^"]+)"/.exec(html)?.[1];
    const { container, errors } = await hydratePage(html);
    expect(errors).toEqual([]);
    expect(container.querySelector("#page")!.getAttribute("data-uid")).toBe(serverUid);

    // One provider instance: the layout's header and the page's button share its state.
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("page:open");
    await click(container, "#page");
    expect(container.querySelector("#header")!.textContent).toBe("closed");

    // Server JSX passed as children reaches the client component and stays server output.
    await click(container, "#card");
    expect(container.querySelector("#card")!.textContent).toBe("1");
    expect(container.querySelector("section p")!.innerHTML).toBe(
      "server child <strong>42</strong>",
    );
    expect(container.querySelectorAll("li")).toHaveLength(2);
  });

  it("does not ask for keys in a server component's children, only in lists without them", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = () =>
      consoleError.mock.calls
        .map(([message]) => String(message))
        .filter((text) => /key/.test(text));
    const Titled = ({ children }: { children: ReactNode }) => (
      <section>
        <h2>title</h2>
        {children}
      </section>
    );
    const Page = ({ names }: { names: ReactNode }) => (
      <Titled>
        <Card title="card">first</Card>
        <ul>{names}</ul>
      </Titled>
    );
    const keyed = (
      <Page
        names={["a", "b"].map((name) => (
          <li key={name}>
            <Card title="card">{name}</Card>
          </li>
        ))}
      />
    );
    const { container, errors } = await hydratePage(await renderPage(keyed));
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect([...errors, ...warnings()]).toEqual([]);

    // The server reports this one, as React does for a page that it renders itself.
    const html = await renderPage(
      <Page
        names={["a", "b"].map((name) => (
          <li>
            <Card title="card">{name}</Card>
          </li>
        ))}
      />,
    );
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('unique "key" prop');
    await hydratePage(html);
    expect(warnings()).toHaveLength(1);

    // So it does for elements that got their keys from React.Children.
    const unkeyed = [["a", "b"].map((name) => <Card title={name}>{name}</Card>)];
    await hydratePage(await renderPage(<ol>{Children.toArray(unkeyed)}</ol>));
    expect(warnings()).toHaveLength(2);
  });

  it("passes resolved promises to client components without suspending hydration", async () => {
    async function Page() {
      return <Stars stars={Promise.resolve(7)} />;
    }
    const { container, errors } = await hydratePage(await renderPage(<Page />));
    expect(errors).toEqual([]);
    expect(container.querySelector("#stars")!.textContent).toBe("7");
  });

  it("streams Suspense content after its fallback and hydrates it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function Slow() {
      await gate;
      return <PageButton label="slow" />;
    }
    async function Page() {
      return (
        <React.Suspense fallback={<p id="fallback">loading</p>}>
          <Slow />
        </React.Suspense>
      );
    }

    const page = await renderServerTree(<Page />, {});
    const stream = await renderToReadableStream(routeTree(page));
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const first = decoder.decode((await reader.read()).value);
    expect(first).toContain('id="fallback"');
    expect(first).not.toContain("slow:");
    release();
    let rest = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      rest += decoder.decode(chunk.value);
    }
    expect(rest).toContain("slow<!-- -->:<!-- -->closed");
    expect(rest).toContain('type="f/chunk"');

    // A completed render, as the browser has it once the stream ends.
    const { container, errors } = await hydratePage(await renderPage(<Page />));
    expect(errors).toEqual([]);
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("slow:open");
  });

  it("describes a server component that calls the hooks of React Server Components", async () => {
    const calls: string[] = [];
    const load = async (name: string) => {
      calls.push(name);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return name;
    };
    // The React Compiler gives every component a memo cache.
    const { c } = (React as unknown as Record<string, { c(size: number): unknown[] }>)[
      "__COMPILER_RUNTIME"
    ]!;
    function Field({ label, children }: { label: Promise<string>; children: ReactNode }) {
      const [id, hint] = [useId(), useId()];
      const cache = c(1);
      if (cache[0] !== Symbol.for("react.memo_cache_sentinel")) throw new Error("a used cache");
      // Another call makes another promise. React reads the first one.
      const unit = use(load("unit"));
      const text = useMemo(() => `${use(label)} (${unit})`, [label, unit]);
      const same = useCallback(() => text, [text]);
      useDebugValue(text);
      return (
        <p>
          <label htmlFor={id}>{same()}</label>
          <input id={id} aria-describedby={hint} />
          <span id={hint}>{children}</span>
        </p>
      );
    }
    async function Name({ label }: { label: Promise<string> }) {
      const text = use(label);
      await Promise.resolve();
      return <b>{text}</b>;
    }
    async function Page() {
      const label = load("size");
      return (
        <>
          <Field label={label}>
            <PageButton label="one" />
          </Field>
          <Field label={label}>
            <PageButton label="two" />
          </Field>
          <Name label={label} />
        </>
      );
    }
    const html = await renderPage(<Page />);
    expect(html).not.toContain("<f-html");
    expect(calls).toEqual(["size", "unit", "unit", "unit", "unit"]);

    const { container, errors } = await hydratePage(html);
    expect(errors).toEqual([]);
    expect([...container.querySelectorAll("label")].map((label) => label.textContent)).toEqual([
      "size (unit)",
      "size (unit)",
    ]);
    expect(container.querySelector("b")!.textContent).toBe("size");
    const ids = Array.from(container.querySelectorAll('[id^="_S_"]'), ({ id }) => id);
    expect(ids).toEqual(["_S_1_", "_S_2_", "_S_3_", "_S_4_"]);
    expect(container.querySelector("label")!.control!.id).toBe("_S_1_");
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("one:open");
  });

  it("fails where a server component reads a promise that rejects", async () => {
    const Broken = ({ data }: { data: Promise<string> }) => <p>{use(data)}</p>;
    const Page = async () => <Broken data={Promise.reject(new Error("no data"))} />;
    await expect(renderPage(<Page />)).rejects.toThrow("no data");
  });

  it("handles every promise that a server component makes for use()", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const load = async (name: string) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (name === "stock") throw new Error("no stock");
      return name;
    };
    // Called again after each promise, it makes them again.
    const Product = () => <p>{`${use(load("name"))}: ${use(load("stock"))}`}</p>;
    try {
      await expect(renderPage(<Product />)).rejects.toThrow("no stock");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("keeps a server component that reads a context as server HTML whose client components are islands", async () => {
    function UsesHooks() {
      return (
        <div data-lang={useContext(Locale)}>
          <Counter />
        </div>
      );
    }
    async function Page() {
      return (
        <>
          <UsesHooks />
          <PageButton label="tree" />
        </>
      );
    }
    const html = await renderPage(<Page />);
    expect(html).toContain("<f-html");
    expect(html).toContain('<f-island src="/src/counter.tsx"');

    const { container, errors, runtime } = await hydratePage(html);
    expect(errors).toEqual([]);
    await vi.waitFor(() => expect(runtime.rootCount()).toBe(1));
    await click(container, "#island");
    expect(container.querySelector("#island")!.textContent).toBe("1");
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("tree:open");
  });

  it("holds a component declared with defineHostElement as its element, with no <f-html> around it", async () => {
    async function Page() {
      return (
        <>
          <nav className="links">
            {["docs", "blog"].map((name) => (
              <NavLink key={name} href={`/${name}`} className={name}>
                <strong>{name}</strong>
              </NavLink>
            ))}
          </nav>
          <PageButton label="tree" />
        </>
      );
    }
    const html = await renderPage(<Page />);
    expect(html).not.toContain("<f-html");
    expect(html).toMatch(
      /<nav class="links"[^>]*><a href="\/docs" class="docs" data-link=""><strong>docs<\/strong><\/a><a href="\/blog" class="blog" data-link="">/,
    );

    const { container, errors } = await hydratePage(html);
    expect(errors).toEqual([]);
    const links = Array.from(container.querySelectorAll("nav.links > a"), (link) => link.outerHTML);
    expect(links).toEqual([
      '<a href="/docs" class="docs" data-link=""><strong>docs</strong></a>',
      '<a href="/blog" class="blog" data-link=""><strong>blog</strong></a>',
    ]);
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("tree:open");
  });

  it("holds a memo of a component declared with defineHostElement as its element", async () => {
    const MemoNavLink = React.memo(NavLink);
    async function Page() {
      return (
        <nav>
          <MemoNavLink href="/docs">Docs</MemoNavLink>
        </nav>
      );
    }
    const html = await renderPage(<Page />);
    expect(html).not.toContain("<f-html");
    expect(html).toContain('<a href="/docs" data-link="">Docs</a>');
    const { errors } = await hydratePage(html);
    expect(errors).toEqual([]);
  });

  it("keeps a component declared with defineHostElement as server HTML when its element cannot be represented", async () => {
    async function Page() {
      return (
        <NavLink href="/docs" onClick={() => {}}>
          Docs
        </NavLink>
      );
    }
    const html = await renderPage(<Page />);
    expect(html).toMatch(/<f-html[^>]*><a href="\/docs" data-link="">Docs<\/a><\/f-html>/);

    const { errors } = await hydratePage(html);
    expect(errors).toEqual([]);
  });

  it("keeps server HTML a client component renders only later, such as a closed folder's icon", async () => {
    function Icon() {
      return (
        <svg data-lang={useContext(Locale)}>
          <title>icon</title>
        </svg>
      );
    }
    function Badge() {
      useState(0);
      return (
        <i id="badge">
          <Counter />
        </i>
      );
    }
    async function Page() {
      return (
        <>
          <Disclosure icon={<Icon />}>
            <Badge />
          </Disclosure>
          <Disclosure icon={<Icon />} defaultOpen />
          <PageButton label="tree" />
        </>
      );
    }
    const html = await renderPage(<Page />);
    expect(html.match(/<svg/g)).toHaveLength(2);

    const { container, errors, runtime } = await hydratePage(html);
    expect(errors).toEqual([]);
    expect(container.querySelectorAll("svg")).toHaveLength(1);
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("tree:open");

    await click(container, ".disclosure");
    expect(container.querySelectorAll("svg")).toHaveLength(2);
    // The island inside server HTML shown later hydrates too.
    await vi.waitFor(() => expect(runtime.rootCount()).toBe(1));
    await click(container, "#island");
    expect(container.querySelector("#island")!.textContent).toBe("1");
  });

  // Its context makes it server HTML, like a component of a library.
  function Skeleton() {
    return <i data-skeleton={useContext(Locale)}>skeleton</i>;
  }
  const LONG_TEXT = "Long enough to travel as the HTML of its element. ".repeat(3);
  async function Late({ children }: { children: ReactNode }) {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return <em>{children}</em>;
  }
  const textOf = (element: Element) => {
    const copy = element.cloneNode(true) as Element;
    for (const script of copy.querySelectorAll("script")) script.remove();
    return copy.textContent;
  };

  it("hydrates when a client component renders Suspense content only later", async () => {
    async function Page() {
      return (
        <>
          <Disclosure icon="icon">
            <React.Suspense fallback={<Skeleton />}>
              <Late>first </Late>
              <Skeleton />
              <p>
                <b>{LONG_TEXT}</b>
              </p>
              <React.Suspense fallback="loading">
                <Late> second</Late>
              </React.Suspense>
            </React.Suspense>
          </Disclosure>
          <PageButton label="tree" />
        </>
      );
    }
    const { container, errors } = await hydratePage(await renderPage(<Page />));
    expect(errors).toEqual([]);
    // The rest of the page works, and nothing of the content shows before the component opens.
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("tree:open");
    expect(container.querySelector("em")).toBeNull();

    await click(container, ".disclosure");
    expect(textOf(container.querySelector("em")!.parentElement!)).toBe(
      `iconfirst skeleton${LONG_TEXT} second`,
    );
  });

  it("shows Suspense content that streams into server HTML a client component renders later", async () => {
    function Section({ children }: { children: ReactNode }) {
      return <section lang={useContext(Locale)}>{children}</section>;
    }
    async function Broken(): Promise<never> {
      await new Promise((resolve) => setTimeout(resolve, 1));
      throw new Error("broken");
    }
    async function Page() {
      return (
        <>
          <Disclosure icon="icon">
            <Section>
              <React.Suspense fallback={<i>loading</i>}>
                <Late>
                  first <React.Suspense fallback="loading">{<Late>second</Late>}</React.Suspense>
                </Late>
              </React.Suspense>
            </Section>
            <Section>
              <React.Suspense fallback="failed">
                <Broken />
              </React.Suspense>
            </Section>
          </Disclosure>
          <PageButton label="tree" />
        </>
      );
    }
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const page = (
      <IslandsProvider nonce="secret">{await renderServerTree(<Page />, {})}</IslandsProvider>
    );
    const html = await new Response(await renderToReadableStream(routeTree(page))).text();
    expect(log.mock.calls).toEqual([[new Error("broken")]]);
    log.mockRestore();
    expect(html).toContain('<div hidden id="S:0">');
    expect(html).toContain('<script stand-in="" nonce="secret">');

    const { container, errors } = await hydratePage(html, true);
    expect(errors).toEqual([]);
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("tree:open");
    await click(container, ".disclosure");
    const sections = Array.from(container.querySelectorAll("section"), (section) =>
      textOf(section),
    );
    expect(sections).toEqual(["first second", "failed"]);
  });

  it("waits for the script that gives late content its place in a template", () => {
    const container = document.createElement("div");
    container.innerHTML = `<template name="0"><!--$?--><template id="B:0"></template>loading<!--/$--></template>`;
    document.body.append(container);
    const readyState = vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    expect(fillTemplates(container)).toBe(true);
    // A policy stopped it, and the parser went on.
    container.insertAdjacentHTML("beforeend", "<script stand-in></script><p></p>");
    expect(fillTemplates(container)).toBe(false);
    container.querySelector("script")!.remove();
    readyState.mockReturnValue("interactive");
    expect(fillTemplates(container)).toBe(false);
  });

  it("hydrates when Suspense content that a client component does not render fails", async () => {
    async function Broken(): Promise<never> {
      throw new Error("broken");
    }
    async function Page() {
      return (
        <>
          <Disclosure icon="icon">
            <React.Suspense fallback="loading">
              <Broken />
            </React.Suspense>
          </Disclosure>
          <PageButton label="tree" />
        </>
      );
    }
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const html = await renderPage(<Page />);
    expect(log.mock.calls).toEqual([[new Error("broken")]]);
    log.mockRestore();
    // What failed on the server stays there.
    expect(html).not.toContain("broken");
    const { container, errors } = await hydratePage(html);
    expect(errors).toEqual([]);
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("tree:open");
  });

  it("hydrates when Suspense content is ready and its fallback never rendered", async () => {
    const fallback = (
      <div>
        <Skeleton />
        <p>
          <b>{LONG_TEXT}</b>
        </p>
      </div>
    );
    async function Page() {
      return (
        <>
          <React.Suspense fallback={fallback}>
            <p id="ready">ready</p>
          </React.Suspense>
          <PageButton label="tree" />
        </>
      );
    }
    const html = await renderPage(<Page />);
    expect(html).not.toContain("<i data-skeleton");
    const { container, errors } = await hydratePage(html);
    expect(errors).toEqual([]);
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("tree:open");
    expect(container.querySelector("#ready")!.textContent).toBe("ready");
  });

  it("writes a promise in Suspense content once", async () => {
    const later = (element: React.ReactElement) =>
      new Promise<React.ReactElement>((resolve) => setTimeout(() => resolve(element), 1));
    const html = await renderPage(
      <React.Suspense fallback="loading">
        <div>
          {later(<b>first</b>)}
          <i>second</i>
        </div>
      </React.Suspense>,
    );
    const page = html.replace(/<script.*?<\/script>/g, "").replace(/<!--.*?-->/g, "");
    expect(page).toContain('<div id="page-root"><div><b>first</b><i>second</i></div></div>');
  });

  it("refuses a client component whose props cannot be sent, as React Server Components do", async () => {
    async function Page() {
      return (
        <>
          <Callback onPick={() => {}} />
          <PageButton label="tree" />
        </>
      );
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(renderPage(<Page />)).rejects.toThrow(
      "Callback (/src/callback.tsx) cannot get its props in the browser",
    );
  });

  it("sends a client component a prop that refers to itself, as React Server Components do", async () => {
    type Node = { name: string; self?: Node };
    function CycleSource({ node }: { node: Node }) {
      const [clicks, setClicks] = useState(0);
      return (
        <button id="cycle" onClick={() => setClicks(clicks + 1)}>
          {`${node.name} ${node.self === node} ${clicks}`}
        </button>
      );
    }
    modules["/src/cycle.tsx"] = { Cycle: CycleSource };
    const Cycle = createIsland(CycleSource, "/src/cycle.tsx", "Cycle", "load");
    const node: Node = { name: "root" };
    node.self = node;
    async function Page() {
      return (
        <>
          <Cycle node={node} />
          <PageButton label="tree" />
        </>
      );
    }
    const html = await renderPage(<Page />);
    expect(html).toContain('<f-island src="/src/cycle.tsx"');
    const { container, errors, runtime } = await hydratePage(html);
    expect(errors).toEqual([]);
    // Its props need the reviver, which loads before the island hydrates.
    await vi.waitFor(() => expect(runtime.rootCount()).toBe(1));
    await click(container, "#cycle");
    expect(container.querySelector("#cycle")!.textContent).toBe("root true 1");
  });

  it("wraps the nearest element outside a table when a cell cannot be represented", async () => {
    function Cell() {
      useState(0);
      return <td>cell</td>;
    }
    async function Page() {
      return (
        <section>
          <table>
            <tbody>
              <tr>
                <Cell />
              </tr>
            </tbody>
          </table>
          <PageButton label="tree" />
        </section>
      );
    }
    const html = await renderPage(<Page />);
    expect(html).toContain("<section><f-html");
    expect(html).toMatch(/<f-html[^>]*><table>/);
    const { container, errors } = await hydratePage(html);
    expect(errors).toEqual([]);
    expect(container.querySelector("td")!.textContent).toBe("cell");
  });

  it("propagates errors thrown by the page", async () => {
    const control = Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NOT_FOUND" });
    async function Missing(): Promise<ReactNode> {
      throw control;
    }
    async function Page() {
      return (
        <Frame>
          <Missing />
        </Frame>
      );
    }
    await expect(renderServerTree(<Page />, {})).rejects.toBe(control);
  });

  it("reports a synchronous throw without leaving an async sibling's rejection unhandled", async () => {
    const control = new Error("sync");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      async function Later(): Promise<ReactNode> {
        await new Promise((resolve) => setTimeout(resolve, 1));
        throw new Error("async");
      }
      function Now(): ReactNode {
        throw control;
      }
      const page = (
        <main>
          <Later />
          <Now />
        </main>
      );
      await expect(renderServerTree(page, {})).rejects.toBe(control);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("resolves a synchronous tree in one pass and an async one alongside it", async () => {
    async function Slow(): Promise<ReactNode> {
      await Promise.resolve();
      return <p id="slow">slow</p>;
    }
    const html = await renderPage(
      <Frame>
        <section>
          <p id="sync">sync</p>
          <Slow />
        </section>
      </Frame>,
    );
    expect(html).toContain('<p id="sync">sync</p>');
    expect(html).toContain('<p id="slow">slow</p>');
  });

  it("rebuilds a page from navigation HTML and re-renders it on a module update", async () => {
    const html = await renderPage(<HomePage />);
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.append(container);
    const { runtime, ServerHtml } = createClientRuntime();
    const page = await createServerTreeElement(container.querySelector("#page-root")!.innerHTML, {
      load,
      ServerHtml,
      key: "/",
    });
    let root!: ReturnType<typeof hydrateRoot>;
    await act(async () => {
      root = hydrateRoot(container, routeTree(page));
    });
    mountedRoots.push(root);
    expect(container.querySelector("#page")!.textContent).toBe("page:closed");

    function NextPageButton({ label }: { label: string }) {
      return <button id="page">{label}:updated</button>;
    }
    await act(async () => {
      expect(runtime.update("/src/page-button.tsx", { PageButton: NextPageButton })).toBe(1);
    });
    expect(container.querySelector("#page")!.textContent).toBe("page:updated");
  });

  it("updates the page on screen in place when the next page arrives, as React Server Components do", async () => {
    const { container, root, ServerHtml } = await hydratePage(
      await renderPage(<PageButton label="first" />),
    );
    const before = container.querySelector("#page");
    expect(before!.textContent).toBe("first:closed");
    const source = document.createElement("div");
    source.innerHTML = await renderPage(<PageButton label="second" />);
    const next = await createServerTreeElement(source.querySelector("#page-root")!.innerHTML, {
      load,
      ServerHtml,
    });
    await act(async () => root.render(routeTree(next)));
    expect(container.querySelector("#page")!.textContent).toBe("second:closed");
    // The same client component at the same place keeps its DOM node, as a Flight update does.
    expect(container.querySelector("#page")).toBe(before);
  });

  it("renders server HTML a client component clones with the props it gives, on load and on the next page", async () => {
    const html = await renderPage(<LinkPage />);
    const loaded = await hydratePage(html);
    expect(loaded.errors).toEqual([]);
    expect(clonedLinks(loaded.container)).toEqual(CLONED_LINKS);

    const { container, errors, root, ServerHtml } = await hydratePage(
      await renderPage(<PageButton label="first" />),
    );
    const source = document.createElement("div");
    source.innerHTML = html;
    const next = await createServerTreeElement(source.querySelector("#page-root")!.innerHTML, {
      load,
      ServerHtml,
    });
    await act(async () => root.render(routeTree(next)));
    expect(errors).toEqual([]);
    expect(clonedLinks(container)).toEqual(CLONED_LINKS);
  });

  it("returns null for a page without a server tree", async () => {
    const { ServerHtml } = createClientRuntime();
    expect(await createServerTreeElement("<p>static</p>", { load, ServerHtml })).toBe(null);
  });

  describe("with values sent once", () => {
    const items = Array.from({ length: 120 }, (_, index) => ({
      id: `item-${index}`,
      label: `Catalog entry ${index} with a description long enough to matter`,
    }));
    function CatalogSource({ items }: { items: Array<{ id: string; label: string }> }) {
      const panel = usePanel();
      return <p id="catalog">{`${items.length} items, ${panel.open ? "open" : "closed"}`}</p>;
    }
    modules["/src/catalog.tsx"] = { Catalog: CatalogSource };
    const Catalog = createIsland(CatalogSource, "/src/catalog.tsx", "Catalog", "load");
    async function ShopPage() {
      await Promise.resolve();
      return (
        <main>
          <h1>Shop</h1>
          <Catalog items={items} />
        </main>
      );
    }
    const valueKeys = (html: string) =>
      [...html.matchAll(/<script type="f\/value" name="([0-9a-z]{14})"/g)].map(
        (match) => match[1]!,
      );
    async function renderValuesPage(headers: Record<string, string> = {}) {
      const request = new Request("http://localhost/shop", { headers });
      const page = await renderServerTree(<ShopPage />, { held: parseHeldValues(request) });
      const stream = await renderToReadableStream(routeTree(page));
      await stream.allReady;
      return await new Response(stream).text();
    }

    afterEach(() => {
      getValueStore().clear();
    });

    it("sends a large prop once, before the payload, and hydrates with it", async () => {
      const html = await renderValuesPage();
      const payload = /<script type="f\/tree">([^<]*)<\/script>/.exec(html)![1]!;
      expect(payload).toContain('"$":"r"');
      expect(payload).not.toContain("Catalog entry 7 with");
      expect(valueKeys(html).length).toBeGreaterThan(0);
      expect(html.lastIndexOf('type="f/value"')).toBeLessThan(html.indexOf('type="f/tree"'));

      const container = document.createElement("div");
      container.innerHTML = html;
      document.body.append(container);
      const { ServerHtml } = createClientRuntime();
      const page = await createServerTreeElement(container.querySelector("#page-root")!, {
        load,
        ServerHtml,
        values: getValueStore(),
      });
      const errors: unknown[] = [];
      let root!: ReturnType<typeof hydrateRoot>;
      await act(async () => {
        root = hydrateRoot(container, routeTree(page), {
          onRecoverableError: (error) => errors.push(error),
        });
      });
      mountedRoots.push(root);
      expect(errors).toEqual([]);
      expect(container.querySelector("#catalog")!.textContent).toBe("120 items, closed");
      // The page's client component reads the layout's context.
      await click(container, "#header");
      expect(container.querySelector("#catalog")!.textContent).toBe("120 items, open");
    });

    it("rebuilds navigation HTML that leaves out the values the browser holds", async () => {
      const first = await renderValuesPage();
      const keys = valueKeys(first);
      const store = getValueStore();
      store.ingest(Object.assign(document.createElement("div"), { innerHTML: first }));

      const navigation = await renderValuesPage({ "F-Values": keys.join(",") });
      expect(valueKeys(navigation)).toEqual([]);
      expect(navigation.length).toBeLessThan(first.length - 5000);

      const page = await createServerTreeElement(
        Object.assign(document.createElement("div"), { innerHTML: navigation }).querySelector(
          "#page-root",
        )!,
        { load, ServerHtml: createClientRuntime().ServerHtml, values: store },
      );
      const container = document.createElement("div");
      document.body.append(container);
      const { createRoot } = await import("react-dom/client");
      const root = createRoot(container);
      await act(async () => root.render(routeTree(page)));
      mountedRoots.push(root as unknown as ReturnType<typeof hydrateRoot>);
      expect(container.querySelector("#catalog")!.textContent).toBe("120 items, closed");
    });
  });

  describe("payload-only navigations", () => {
    async function renderRoute(element: ReactNode, payloadOnly: boolean) {
      const page = await renderServerTree(element, {
        payloadOnly,
      });
      const stream = await renderToReadableStream(routeTree(page));
      await stream.allReady;
      return new Response(stream).text();
    }
    async function rebuild(html: string) {
      const source = Object.assign(document.createElement("div"), { innerHTML: html });
      const page = await createServerTreeElement(source.querySelector("#page-root")!, {
        load,
        ServerHtml: createClientRuntime().ServerHtml,
      });
      expect(page).not.toBeNull();
      const container = document.createElement("div");
      document.body.append(container);
      const { createRoot } = await import("react-dom/client");
      const root = createRoot(container);
      await act(async () => root.render(routeTree(page)));
      mountedRoots.push(root as unknown as ReturnType<typeof hydrateRoot>);
      return container;
    }

    it("sends the payload without the page's HTML, and the browser rebuilds the same page", async () => {
      const full = await renderRoute(<HomePage />, false);
      const payloadOnly = await renderRoute(<HomePage />, true);
      expect(full).toContain("<h1>Hello</h1>");
      expect(payloadOnly).not.toContain("<h1>Hello</h1>");
      expect(payloadOnly).not.toContain('id="card"');
      expect(payloadOnly).toContain('type="f/tree" partial');

      const fromFull = await rebuild(full);
      const fromPayload = await rebuild(payloadOnly);
      // The same page, but for useId, which counts per root.
      const page = (container: Element) =>
        container.querySelector("#page-root")!.innerHTML.replace(/data-uid="[^"]+"/g, "");
      expect(page(fromPayload)).toBe(page(fromFull));
      // A static element's children travel once, as HTML: in the page, or in a template of a
      // `partial` navigation's own.
      expect(full).toContain('<ul f-html="0"><li>a</li><li>b</li></ul>');
      expect(payloadOnly).toContain('<template f-html=""><ul f-html="0"><li>a</li><li>b</li></ul>');
      for (const html of [full, payloadOnly]) {
        expect(html).toContain('{"$":"h","t":"ul","p":{},"s":0}');
        expect(html).not.toContain('{"children":"a"}');
      }
      // Client components still read the layout's context.
      await click(fromPayload, "#header");
      expect(fromPayload.querySelector("#page")!.textContent).toBe("page:open");
    });

    it("waits for Suspense chunks and sends their payloads", async () => {
      async function Slow() {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return <PageButton label="slow" />;
      }
      async function Page() {
        return (
          <React.Suspense fallback={<p id="fallback">loading</p>}>
            <Slow />
          </React.Suspense>
        );
      }
      const payloadOnly = await renderRoute(<Page />, true);
      expect(payloadOnly).toContain('type="f/chunk"');
      // The fallback travels in the payload, not as HTML.
      expect(payloadOnly).not.toContain('<p id="fallback">');
      const container = await rebuild(payloadOnly);
      expect(container.querySelector("#page")!.textContent).toBe("slow:closed");
    });

    it("renders the page whole when a chunk fails, so its error boundary applies", async () => {
      async function Broken(): Promise<never> {
        throw new Error("chunk failed");
      }
      async function Page() {
        return (
          <React.Suspense fallback={<p>loading</p>}>
            <Broken />
          </React.Suspense>
        );
      }
      vi.spyOn(console, "error").mockImplementation(() => {});
      const page = await renderServerTree(<Page />, {
        payloadOnly: true,
      });
      const stream = await renderToReadableStream(routeTree(page), { onError: () => {} });
      await stream.allReady;
      const html = await new Response(stream).text();
      expect(html).not.toContain('type="f/tree" partial');
    });

    it("renders the page whole when a client component receives server HTML it may clone", async () => {
      const html = await renderRoute(<LinkPage />, true);
      expect(html).not.toContain('type="f/tree" partial');
      expect(clonedLinks(await rebuild(html))).toEqual(CLONED_LINKS);

      // Server HTML deeper inside a prop is not the element a clone changes.
      const nested = await renderRoute(
        <Card title="card">
          <p>
            <ServerLink href="/docs">docs</ServerLink>
          </p>
        </Card>,
        true,
      );
      expect(nested).toContain('type="f/tree" partial');
    });
  });
});

describe("server tree layouts", () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) act(() => root.unmount());
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  // A server layout around a client provider: its module stays on the server.
  async function SlowNote() {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return <small id="note">LAYOUT_SERVER_VALUE</small>;
  }
  function ServerLayout({ children }: { children: ReactNode }) {
    return (
      <PanelProviderIsland>
        <header>
          <HeaderButtonIsland />
          <React.Suspense fallback={<i>…</i>}>
            <SlowNote />
          </React.Suspense>
        </header>
        {children}
      </PanelProviderIsland>
    );
  }
  async function SlowPage() {
    return (
      <React.Suspense fallback={<i>…</i>}>
        <Highlight />
        <PageButton label="page" />
      </React.Suspense>
    );
  }
  const pageRoot = (page: ReactNode) => <div id="page-root">{page}</div>;

  async function renderRoute(
    layoutElement: ReactNode = (
      <ServerLayout>
        <Outlet />
      </ServerLayout>
    ),
  ) {
    const page = await renderServerTree(<SlowPage />, {});
    const layout = await renderServerTree(layoutElement, {
      outlets: { children: pageRoot(page) },
      scope: "/",
    });
    const stream = await renderToReadableStream(withinClientRoot(layout));
    await stream.allReady;
    return new Response(stream).text();
  }

  async function hydrateRoute(html: string) {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.append(container);
    const { ServerHtml } = createClientRuntime();
    const layout = await createServerTreeLayout(container, "/", { load, ServerHtml });
    const page = await createServerTreeElement(container.querySelector("#page-root")!, {
      load,
      ServerHtml,
    });
    expect(layout).not.toBeNull();
    const errors: unknown[] = [];
    let root!: ReturnType<typeof hydrateRoot>;
    await act(async () => {
      root = hydrateRoot(
        container,
        withinClientRoot(layout!.render({ children: pageRoot(page) })),
        {
          onRecoverableError: (error) => errors.push(error),
        },
      );
    });
    mountedRoots.push(root);
    return { container, errors, layout: layout!, root };
  }

  it("rebuilds the layout from its tree, so the page reads the provider's context", async () => {
    const html = await renderRoute();
    expect(html).toContain('<script type="f/tree" name="/">');
    // Both trees streamed a chunk numbered 0; the layout's is named by its scope.
    expect(html).toContain('type="f/chunk" name="/:0"');
    expect(html).toContain('type="f/chunk" name="0"');

    const { container, errors, layout } = await hydrateRoute(html);
    expect(errors).toEqual([]);
    expect(container.querySelector("#note")!.textContent).toBe("LAYOUT_SERVER_VALUE");
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("page:open");
    await click(container, "#page");
    expect(container.querySelector("#header")!.textContent).toBe("closed");
    layout.dispose();
  });

  it("keeps the provider's state when the page at its outlet changes", async () => {
    const { container, layout, root } = await hydrateRoute(await renderRoute());
    await click(container, "#header");
    expect(container.querySelector("#header")!.textContent).toBe("open");
    await act(async () => {
      root.render(
        withinClientRoot(layout.render({ children: pageRoot(<p id="next">next page</p>) })),
      );
    });
    expect(container.querySelector("#next")).not.toBeNull();
    expect(container.querySelector("#header")!.textContent).toBe("open");
    layout.dispose();
  });

  it("gives the trees of a page ids of their own", async () => {
    const Field = ({ name }: { name: string }) => <input id={useId()} name={name} />;
    const layout = async (scope: string, children: ReactNode) =>
      renderServerTree(
        <form>
          <Field name={scope} />
          <Outlet />
        </form>,
        { scope, outlets: { children } },
      );
    const page = await renderServerTree(<Field name="page" />);
    const tree = await layout("/shop/a", await layout("/shop-a", page));
    const stream = await renderToReadableStream(withinClientRoot(tree));
    const html = await new Response(stream).text();
    const ids = Array.from(html.matchAll(/<input id="([^"]+)"/g), ([, id]) => id);
    expect(ids).toEqual(["__2fshop_2faS_1_", "__2fshop_2daS_1_", "_S_1_"]);
  });

  it("keeps server HTML its client components render only later", async () => {
    function Icon() {
      useContext(Locale);
      return <svg />;
    }
    const html = await renderRoute(
      <ServerLayout>
        <Disclosure icon={<Icon />} />
        <Outlet />
      </ServerLayout>,
    );
    expect(html).toMatch(/<template name="\/:\d+"><f-html name="\/:\d+"/);

    const { container, errors, layout } = await hydrateRoute(html);
    expect(errors).toEqual([]);
    await click(container, ".disclosure");
    expect(container.querySelector("svg")).not.toBeNull();
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("page:open");
    layout.dispose();
  });

  it("puts the payload after the layout when it renders no outlet", async () => {
    const html = await renderRoute(<ServerLayout>{null}</ServerLayout>);
    expect(html).toMatch(/<\/header><script type="f\/tree" name="\/">/);
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.append(container);
    const { ServerHtml } = createClientRuntime();
    const layout = (await createServerTreeLayout(container, "/", { load, ServerHtml }))!;
    const errors: unknown[] = [];
    await act(async () => {
      mountedRoots.push(
        hydrateRoot(container, withinClientRoot(layout.render({})), {
          onRecoverableError: (error) => errors.push(error),
        }),
      );
    });
    expect(errors).toEqual([]);
    await click(container, "#header");
    expect(container.querySelector("#header")!.textContent).toBe("open");
    layout.dispose();
  });

  it("re-renders through onUpdate when one of its client modules changes", async () => {
    const container = document.createElement("div");
    container.innerHTML = await renderRoute();
    const { ServerHtml } = createClientRuntime();
    const onUpdate = vi.fn();
    const layout = (await createServerTreeLayout(container, "/", { load, ServerHtml, onUpdate }))!;
    const { updateServerTrees } = await import("@farm.js/islx/react/client");
    expect(updateServerTrees("/src/panel.tsx", modules["/src/panel.tsx"]!)).toBeGreaterThan(0);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    layout.dispose();
    expect(updateServerTrees("/src/panel.tsx", modules["/src/panel.tsx"]!)).toBe(0);
  });

  it("hydrates navigation HTML that leaves out the layout's values the browser holds", async () => {
    const items = Array.from({ length: 40 }, (_, index) => ({
      id: `nav-${index}`,
      label: `Entry ${index}`,
    }));
    function NavListSource({ items }: { items: Array<{ id: string }> }) {
      const panel = usePanel();
      return <p id="nav-list">{`${items.length} ${panel.open ? "open" : "closed"}`}</p>;
    }
    modules["/src/nav-list.tsx"] = { NavList: NavListSource };
    const NavList = createIsland(NavListSource, "/src/nav-list.tsx", "NavList", "load");
    function ValuesLayout({ children }: { children: ReactNode }) {
      return (
        <PanelProviderIsland>
          <header>
            <HeaderButtonIsland />
            <NavList items={items} />
          </header>
          <main>{children}</main>
        </PanelProviderIsland>
      );
    }
    const render = async (held: ReadonlySet<string> | null) => {
      const layout = await renderServerTree(
        <ValuesLayout>
          <Outlet />
        </ValuesLayout>,
        {
          outlets: { children: pageRoot(<p>page</p>) },
          scope: "/",
          held,
        },
      );
      const stream = await renderToReadableStream(withinClientRoot(layout));
      await stream.allReady;
      return new Response(stream).text();
    };
    const hydrate = async (html: string) => {
      const container = document.createElement("div");
      container.innerHTML = html;
      document.body.append(container);
      const { ServerHtml } = createClientRuntime();
      const layout = (await createServerTreeLayout(container, "/", {
        load,
        ServerHtml,
        values: getValueStore(),
      }))!;
      const errors: unknown[] = [];
      let root!: ReturnType<typeof hydrateRoot>;
      await act(async () => {
        root = hydrateRoot(
          container,
          withinClientRoot(layout.render({ children: pageRoot(<p>page</p>) })),
          { onRecoverableError: (error) => errors.push(error) },
        );
      });
      const text = container.querySelector("#nav-list")!.textContent;
      act(() => root.unmount());
      layout.dispose();
      return { text, errors };
    };

    const first = await render(null);
    const keys = [...first.matchAll(/<script type="f\/value" name="([0-9a-z]{14})"/g)].map(
      (m) => m[1]!,
    );
    expect(keys.length).toBeGreaterThan(0);
    expect((await hydrate(first)).errors).toEqual([]);

    // A navigation names the values it holds; the server leaves them out.
    const next = await render(new Set(keys));
    expect(next).not.toContain('type="f/value"');
    const { text, errors } = await hydrate(next);
    expect(errors).toEqual([]);
    expect(text).toBe("40 closed");
    getValueStore().clear();
  });

  it("returns null when the document has no tree for the layout", async () => {
    const container = document.createElement("div");
    container.innerHTML = await renderRoute();
    const { ServerHtml } = createClientRuntime();
    expect(await createServerTreeLayout(container, "/docs", { load, ServerHtml })).toBeNull();
  });
});

describe("static HTML in server trees", () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) act(() => root.unmount());
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  const PROSE = "Static prose the payload never repeats, ".repeat(4).trim();
  const payloadOf = (html: string, name = "") =>
    html.match(
      new RegExp(`<script type="f/tree"${name ? ` name="${name}"` : ""}>([^<]*)</script>`),
    )![1]!;

  it("sends an element's static children once, as HTML, and hydrates the element from it", async () => {
    async function Page() {
      return (
        <>
          <article>
            <h2>Guide</h2>
            <p>{PROSE}</p>
            <ul>
              <li>one</li>
              <li>two</li>
            </ul>
          </article>
          <PageButton label="tree" />
        </>
      );
    }
    const html = await renderPage(<Page />);
    expect(html.split(PROSE)).toHaveLength(2);
    // The outermost static element only: its children carry no names of their own.
    const id = payloadOf(html).match(/\{"\$":"h","t":"article","p":\{\},"s":(\d+)\}/)![1];
    expect(html).toContain(`<article f-html="${id}"><h2>Guide</h2><p>${PROSE}</p><ul><li>`);
    expect(html.match(/f-html=/g)).toHaveLength(1);

    const consoleError = vi.spyOn(console, "error");
    const { container, errors } = await hydratePage(html);
    expect(errors).toEqual([]);
    // React warns when hydration finds HTML other than what it renders.
    const warnings = consoleError.mock.calls.map((call) => String(call[0]));
    expect(warnings.filter((warning) => /hydrat|did not match/i.test(warning))).toEqual([]);
    const article = container.querySelector("article")!;
    expect(article.querySelector("p")!.textContent).toBe(PROSE);
    // The page around it still works: its client components read the layout's context.
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("tree:open");
    expect(container.querySelector("article")).toBe(article);
  });

  it("remembers the sizes of a static subtree's elements for one render only", async () => {
    const words = Array.from({ length: 200 }, (_, index) => `word${index}`);
    async function Page() {
      return (
        <>
          <article id="long">
            {words.map((word) => (
              <p key={word}>
                <em>{word}</em>
              </p>
            ))}
          </article>
          <PageButton label="tree" />
        </>
      );
    }
    const writes = vi.spyOn(WeakMap.prototype, "set");
    const page = await renderServerTree(<Page />, {});
    const count = writes.mock.calls.length;
    writes.mockRestore();
    // The article's 400 elements are sized once per render, in a Map that ends with it: a
    // module-wide WeakMap entry for each one cost a long page more than sizing it.
    expect(count).toBeLessThan(20);
    const stream = await renderToReadableStream(routeTree(page));
    await stream.allReady;
    const html = await new Response(stream).text();
    expect(html.split("<em>word199</em>")).toHaveLength(2);
    expect(html).toMatch(/<article id="long" f-html="\d+"><p><em>word0<\/em><\/p>/);
  });

  it("keeps static children a client component renders only later in its template", async () => {
    async function Page() {
      return (
        <Disclosure icon="icon">
          <section id="later">
            <p>{PROSE}</p>
          </section>
        </Disclosure>
      );
    }
    const html = await renderPage(<Page />);
    expect(payloadOf(html)).not.toContain(PROSE);
    expect(html).toMatch(/<template name="\d+"><section id="later" f-html="\d+">/);

    const { container, errors } = await hydratePage(html);
    expect(errors).toEqual([]);
    expect(container.querySelector("#later")).toBeNull();
    await click(container, ".disclosure");
    expect(container.querySelector("#later p")!.textContent).toBe(PROSE);
  });

  it("keeps in the payload what the browser renders itself or a client component reads", async () => {
    async function Page() {
      return (
        <>
          <form>
            <label>{PROSE}</label>
            <input name="q" defaultValue="query" />
          </form>
          <Disclosure icon={<b>{PROSE}</b>} defaultOpen />
          <p>small</p>
        </>
      );
    }
    const html = await renderPage(<Page />);
    const payload = payloadOf(html);
    // A form's fields keep their state in the DOM, so the form is not static; its label is.
    expect(payload).toContain('"t":"form"');
    expect(payload).toContain('"t":"input"');
    expect(html).toContain(`<label f-html=`);
    // A client component's other props are data it may read.
    expect(payload).toContain(`{"$":"h","t":"b","p":{"children":"${PROSE}"}}`);
    // Too small to be worth naming.
    expect(payload).toContain('{"$":"h","t":"p","p":{"children":"small"}}');

    const { container, errors } = await hydratePage(html);
    expect(errors).toEqual([]);
    expect(container.querySelector("input")!.value).toBe("query");
  });

  it("refuses a tree whose static HTML is missing from the page", async () => {
    async function Page() {
      return <p>{PROSE}</p>;
    }
    const html = (await renderPage(<Page />)).replace(/ f-html="0"/, "");
    const source = Object.assign(document.createElement("div"), { innerHTML: html });
    await expect(
      createServerTreeElement(source.querySelector("#page-root")!, {
        load,
        ServerHtml: createClientRuntime().ServerHtml,
      }),
    ).rejects.toThrow("static HTML 0 was not found");
  });

  it("renders static children as React does, written out or from a server component", async () => {
    function Para({ text }: { text: string }) {
      return (
        <p className="para" style={{ color: "red" }}>
          {text}
        </p>
      );
    }
    async function Page() {
      return (
        <>
          <section id="plain">
            <p className="para" style={{ color: "red" }}>
              {PROSE}
            </p>
            <span data-n={2}>{3}</span>
            {null}
            {false}
            <>
              <i>{"fragment"}</i>
            </>
          </section>
          <section id="composed">
            <Para text={PROSE} />
          </section>
          <PageButton label="tree" />
        </>
      );
    }
    const html = await renderPage(<Page />);
    const payload = payloadOf(html);
    expect(payload).not.toContain(PROSE);
    const plain = `<p class="para" style="color:red">${PROSE}</p><span data-n="2">3</span><i>fragment</i>`;
    expect(html).toMatch(new RegExp(`<section id="plain" f-html="\\d+">${plain}</section>`));
    // The server component's element is static itself; the section around it stays in the tree.
    expect(payload).toContain('"t":"section","p":{"id":"composed"');
    expect(html).toMatch(/<section id="composed"><p class="para" style="color:red" f-html="\d+">/);

    const consoleError = vi.spyOn(console, "error");
    const { container, errors } = await hydratePage(html);
    expect(errors).toEqual([]);
    const warnings = consoleError.mock.calls.map((call) => String(call[0]));
    expect(warnings.filter((warning) => /hydrat|did not match/i.test(warning))).toEqual([]);
    expect(container.querySelector("#plain")!.innerHTML).toBe(plain);
    expect(container.querySelector("#composed p")!.textContent).toBe(PROSE);
  });

  it("copies static elements from a navigation's parsed HTML instead of parsing them again", async () => {
    async function Page() {
      return (
        <>
          <article id="post">
            <p>{PROSE}</p>
          </article>
          <Disclosure icon="icon">
            <section id="later">
              <p>{PROSE}</p>
            </section>
          </Disclosure>
        </>
      );
    }
    const source = document.createElement("template");
    source.innerHTML = await renderPage(<Page />);
    const { ServerHtml } = createClientRuntime();
    const page = await createServerTreeElement(source.content.querySelector("#page-root")!, {
      load,
      ServerHtml,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const parsed: string[] = [];
    const innerHTML = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML")!;
    vi.spyOn(Element.prototype, "innerHTML", "set").mockImplementation(function (
      this: Element,
      html: string,
    ) {
      parsed.push(html);
      innerHTML.set!.call(this, html);
    });
    const root = createRoot(container);
    mountedRoots.push(root);
    await act(async () => root.render(routeTree(page)));
    expect(container.querySelector("#post p")!.textContent).toBe(PROSE);
    // An element a client component renders later comes from its template's parsed copy.
    expect(container.querySelector("#later")).toBeNull();
    await click(container, ".disclosure");
    expect(container.querySelector("#later p")!.textContent).toBe(PROSE);
    // Neither static element's children went through the HTML parser again.
    expect(parsed).not.toContain(`<p>${PROSE}</p>`);
    // Rendered again from the same source after it unmounts, the element gets its HTML again.
    await act(async () => root.render(routeTree(null)));
    expect(container.querySelector("#post")).toBeNull();
    await act(async () => root.render(routeTree(page)));
    expect(container.querySelector("#post p")!.textContent).toBe(PROSE);
    expect(source.content.querySelector("#post p")!.textContent).toBe(PROSE);
  });

  it("names a layout's static elements after its scope, apart from the page's", async () => {
    function StaticLayout({ children }: { children: ReactNode }) {
      return (
        <PanelProviderIsland>
          <header>
            <HeaderButtonIsland />
            <p id="layout-note">{PROSE}</p>
          </header>
          {children}
        </PanelProviderIsland>
      );
    }
    const page = await renderServerTree(
      <>
        <p id="page-note">{`${PROSE} (page)`}</p>
        <PageButton label="page" />
      </>,
      {},
    );
    const layout = await renderServerTree(
      <StaticLayout>
        <Outlet />
      </StaticLayout>,
      { outlets: { children: <div id="page-root">{page}</div> }, scope: "/" },
    );
    const stream = await renderToReadableStream(withinClientRoot(layout));
    await stream.allReady;
    const html = await new Response(stream).text();
    expect(html).toMatch(/<p id="layout-note" f-html="\/:\d+">/);
    expect(html).toMatch(/<p id="page-note" f-html="\d+">/);
    expect(payloadOf(html, "/")).not.toContain(PROSE);
    expect(payloadOf(html)).not.toContain(PROSE);

    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.append(container);
    const { ServerHtml } = createClientRuntime();
    const rebuiltLayout = await createServerTreeLayout(container, "/", { load, ServerHtml });
    const rebuiltPage = await createServerTreeElement(container.querySelector("#page-root")!, {
      load,
      ServerHtml,
    });
    const errors: unknown[] = [];
    let root!: ReturnType<typeof hydrateRoot>;
    await act(async () => {
      root = hydrateRoot(
        container,
        withinClientRoot(
          rebuiltLayout!.render({ children: <div id="page-root">{rebuiltPage}</div> }),
        ),
        { onRecoverableError: (error) => errors.push(error) },
      );
    });
    mountedRoots.push(root);
    expect(errors).toEqual([]);
    expect(container.querySelector("#layout-note")!.textContent).toBe(PROSE);
    expect(container.querySelector("#page-note")!.textContent).toBe(`${PROSE} (page)`);
    await click(container, "#header");
    expect(container.querySelector("#page")!.textContent).toBe("page:open");
  });
});
