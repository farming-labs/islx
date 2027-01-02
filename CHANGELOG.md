# Changelog

## 0.0.35

- A framework's action interceptor can read the headers of the server's answer:
  `next({ onResponse(response) {} })`. It runs before the page refreshes or follows a redirect, for
  every answer but the one to an action from an older deploy, which reloads the page. An answer that
  redirects had no other way to tell the browser which data the action changed, so the next page
  could show cached data from before.

## 0.0.34

- A framework's action interceptor can mark a call that only reads: `next({ readOnly: true })`. Such
  calls run together instead of one at a time, no later call waits for them, and the page does not
  refresh after them. They still wait for the earlier calls that may write, so a read sees what those
  wrote. A page that reads data through several server functions gets it in the time of the slowest.
  The interceptor must call `next` before it returns; later calls wait for a call marked after that.

## 0.0.33

- A page hydrates when a client component does not render the Suspense content it got, such as the
  content of a closed dialog, tab or menu. The browser looked for that content's part of the server
  tree, did not find it, and left the whole page as server HTML. The server now sends the part
  after the component, in a Suspense boundary of its own (`late`). When the part failed, the page
  still hydrates, and the component that shows it later gets the error.
- A page hydrates when Suspense content was ready at once and its fallback holds a server component
  that calls hooks, such as a skeleton, or static HTML. React never rendered that fallback, and the
  browser missed its HTML.
- A promise among the children of `<Suspense>` renders once. The server's HTML repeated the content
  around it.
- An island works while Suspense content in its children still streams. The browser rebuilt the
  children when the island hydrated, missed the content that had not arrived, and failed the island:
  the fallback stayed for good, and the island hydrated again with every node the page added. It now
  hydrates at once and shows the content when it arrives.
- An island that was closed on the server, such as a dialog, shows Suspense content that streams.
  Children it does not show went into a `<template>`, where React cannot put streamed content. Those
  that the browser rebuilds now come as `<f-slot name for hidden>`, without their HTML.
- So does one around server HTML (`<f-html>`) with Suspense content in it, such as a server component
  that reads a context. That HTML stays in its template, and a small inline script gives React a
  place in the document for the content. Give `IslandsProvider` the `nonce` of a Content Security
  Policy for it. `renderToStream` and the TanStack Start handler do that themselves.
- An island that fails while the page streams stays server HTML, with the content that arrives later.
- Table rows and SVG shapes that stream count as streamed content. React sends them in a hidden
  `<table>` or `<svg>`, and only a hidden `<div>` was looked for, so their islands could start early.
- Server output in an island keeps its parent element. `<f-slot>` stood between a client component's
  `<table>` and its rows, where the HTML parser moves it out: the table was empty and the island
  failed. Options, SVG shapes and `ul > li` selectors broke the same way. Output that the browser
  rebuilds now renders with nothing around it, and its payload follows the island. Plain rows, list
  items, options and shapes are rebuilt too.
- A client component that clones such output (`asChild`) gives its props to the element itself, as it
  did for plain HTML.
- A server tree describes server components that call the hooks of React Server Components: `use()`
  with a promise, `useId`, `useMemo`, `useCallback` and `useDebugValue`, and the memo cache of the
  React Compiler. Such a component stayed server HTML (`<f-html>`), and its client components became
  islands that do not read the context around them. A component that calls another hook, such as
  `useContext`, resolves as before.
- React no longer asks for keys, in development, in the `children` that a server component puts beside
  other elements. It reports a list that has no keys once, where the server renders it.
- The server makes a server tree and its payload in about half the time. The HTML is the same.

## 0.0.32

- An action interceptor can add headers to the request it sends: `next({ headers })`. A framework
  uses it to name the deployment that rendered the page, so its server can refuse a call from a
  page left open across a deploy before the action runs. islx's own headers win. When the server
  answers a call with an error status, the error it rejects with carries the `response`. Calling
  `next()` works as before.
- An island and a promise wait for all of their data when the network splits a streamed page inside
  it. The browser could read a script the parser had added before its text, or with a part of it: a
  promise that resolved on the server then rejected for good, and an island failed to hydrate or
  hydrated with empty props. Values shared between islands are read once an island uses them.
- An action call goes to the page it was made on. A call that waited for an earlier one was sent to
  the page the browser had moved to by then, where a static host answered it with a 405 and the
  call failed.

## 0.0.31

- `defineHostElement(Component, render)` (`@farm.js/islx/react`) declares the one element a
  component renders on the server, such as a framework link's anchor that its router drives without
  hydrating it. A server tree holds that element in place of the component, which it used to keep
  as server HTML in an `<f-html>` part with `display: contents` whenever the component called
  hooks. A parent's child selectors (`> *`, `:first-child`, Tailwind's `divide-x` and `first:`)
  now reach the element. `getHostElement(type)` reads the declaration, for a framework with a
  resolver of its own. Components that are not declared resolve as before.

## 0.0.30

- `dispose(scope)` on the runtime from `createIslandRuntime` (`@farm.js/islx/islands/client`)
  unmounts only the islands under `scope`, and drops the ones there still waiting for their
  strategy. Islands already removed from the document go too. A framework that swaps part of a
  page on navigation disposes that part and keeps the rest running. Without a scope it disposes
  every island, as before.

## 0.0.29

- `resolveIslandMarkup` (`@farm.js/islx/islands/server`) returns an island's markup in parts: the
  value scripts to write first, the `<f-island>` element with its attributes unescaped, and the
  props script with its text escaped. A renderer that builds elements, or renders an island inside
  its page's own render, can write the wire format without going through a string.
  `renderIslandMarkup` joins the same parts, and its output is unchanged.

## 0.0.28

- A page whose islands take plain JSON props hydrates without the code that revives the rest:
  slots, server trees, actions, promises, streams, tagged values and form state. The runtime loads
  it with the first island, form state or action result that needs it. A form in a server
  component loads the action call path on its first submit. The dist has one chunk per browser
  module, so an app's bundler can leave both out of a page's first load. On the dash page of
  Farm's islands benchmark, islx's first-load code goes from 13.2 to 6.2 KB brotli, and the page
  is fully hydrated 32 ms sooner at 1.6 Mbit/s.
- Islands for any renderer. `@farm.js/islx/islands/server` wraps HTML from any renderer's string
  renderer in the island element and its props (`renderIslandMarkup`), and
  `@farm.js/islx/islands/client` hydrates it with a renderer's one `hydrate` function
  (`createIslandRuntime`, `defineIslandRenderer`). Strategies, held clicks, the codec's tagged
  values, values sent once and server actions work as they do with React. `examples/renderers`
  has adapters for Preact, Vue, Svelte and Solid. Slots, promise props, server trees and form
  state stay in `@farm.js/islx/react`, which is unchanged.

## 0.0.27

- Islands of one response encode a value they all receive once. A docs layout that passes its
  navigation tree to a sidebar and a mobile menu no longer encodes the tree twice. Only values that
  hold no action, slot, promise or cycle are reused, and never across responses. On the docs section
  of Farm's islands benchmark, server CPU per request drops by about 15%.

## 0.0.26

- An island carries React's client reference marker (`$$typeof` is
  `Symbol.for("react.client.reference")`), as a `"use client"` export does under React Server
  Components. Code written for Server Components that walks an element tree outside a render, such
  as an MDX-to-Markdown converter, skips it instead of calling it and failing on its hooks.
- A server tree keeps the sizes of its static elements for one render in a map that ends with it,
  instead of writing every element of every page into a module-wide `WeakMap`. On a long guide page
  in Farm's islands benchmark, server CPU per request drops by about a tenth.

## 0.0.25

- A server tree sends static markup once. A host element whose children are plain HTML (no client
  components, Suspense boundaries, actions, form fields or media) leaves its children out of the
  payload and carries `f-html="<name>"`; the browser renders it with the HTML the page already
  shows. A `partial` navigation sends those elements as HTML in a `<template f-html>`. On a
  blog-length post under a client provider, the document goes from 20.8 to 9.4 KB brotli and a
  navigation from 14.8 to 9.4 KB.
- A server tree resolves its synchronous parts without a microtask per element, and decides which
  elements are static HTML in one pass instead of re-walking each subtree. Children made only of
  host elements and text are not resolved at all: the server renders them as they came. On that
  post, the server renders about twice as many requests per second.
- A server tree rebuilt from a navigation's HTML copies its static elements from the parsed
  document instead of setting their HTML again, so the browser parses that markup once.

## 0.0.24

- A client component in a server tree that clones server HTML it receives, as Base UI's `render`
  and Radix's `asChild` do, renders it with the props it gives. `<Button render={<Link />}>Read
  the docs</Button>`, where `Link` is server HTML (Farm's `Link`), renders the styled link with its
  text. Before, the server dropped those props and rendered an empty link, and a navigation to such
  a page threw React error #60 in the browser.
- A payload-only navigation to a page whose client component receives server HTML as a prop sends
  the whole page, so that HTML arrives with the props the clone gives it.
- An island that clones a slot of one host element with children of its own, as Base UI's `render`
  does, renders those children in the browser. Before, the island threw React error #60 when it
  rendered again, and its server HTML was restored.

## 0.0.23

- A rebuilt server tree page keeps its component type across navigations, so the next page of the
  same layout updates the page on screen in place, as React Server Components do. Before, React
  unmounted and remounted the whole page on every navigation, losing client state and DOM nodes.
- A client component whose props hold nothing to split (no server elements, promises or streams)
  gets them without a copy. Server rendering of island-heavy pages takes about 29% less time on a
  300-page docs app.

## 0.0.22

- A client component can receive server HTML in a prop it does not render on the server, such as a
  closed folder's icon. That HTML now follows the component in a `<template name>`, so it hydrates
  when the component renders it instead of rendering empty.

## 0.0.21

Server actions take and return what React Server Components let them.

- A value the codec cannot carry (an element, a plain function, a class instance, a local symbol)
  can be an action argument. The action gets a stand-in it can only return, and the browser gets
  the same object back, as a temporary reference. Reading or changing the stand-in throws.
- An action bound with `.bind` in the browser can be sent to another action, and an action the
  browser sent can be bound again on the server and returned.
- An action can return an inline action that captured values. Before, the call answered 500.

## 0.0.20

- An island whose props hold server output with client components inside keeps its state when the
  page refreshes after an action. Before, it remounted ("the server tree of slot … was not
  prepared").

## 0.0.19

More of what React Server Components send travels, in props and action results.

- A `Map` or `Set` can hold elements and promises: elements render with their client components
  live. Before, an island failed its render and an action answered 500.
- Global symbols (`Symbol.for`), errors, generators and other self-iterators, `Blob`s and
  `FormData` travel. An error arrives without its message, as in a React production build, and an
  island's server render sees the same error. A `File` arrives as a `Blob`.
- Wire: new tags `y`, `Z`, `i`, `b` and `f` (see SPEC).

## 0.0.18

- With the React renderer installed (as in Farm), a server action that returns an object whose
  promise settles to that object answers, and the promise gives back the same object. Before, the
  response never ended. A result that holds itself and an element or a promise keeps its cycle
  too: before, `result.self` was a separate copy.

## 0.0.17

A promise that settles to the object holding it works, as under React Server Components.

- A server action can return an object whose promise settles to that object: the promise
  settles to the same object in the browser. Before, the server sent it again without end and its
  event loop stalled. A stream's chunks can refer to the object holding the stream too.
- A client component can receive such a prop, and its promise (or stream chunk) gives back the
  same object, on the server render and in the browser. Before, React's server render overflowed
  its stack.
- A promise or stream that appears twice in a result, or twice in one island's props, is one
  promise or stream in the browser.

## 0.0.16

Elements that arrive later render, as under React Server Components.

- A client component given a promise that resolves to elements renders them, client components
  inside included, and they hydrate. Before, the promise rejected in the browser.
- A client component that reads a stream prop while rendering on the server gets its own copy of
  the stream, and elements in its chunks render and hydrate. Before, the server render failed
  with "ReadableStream is locked".
- A server action's promises and streams can settle to elements. They render inside the
  framework's `run`, with the request's context. Before, the browser got a rejection.
- An island in Suspense content that React reveals after the document is parsed hydrates. React
  batches reveals, and before, such an island stayed inert.

## 0.0.15

Values that refer to themselves travel, as under React Server Components.

- A client component can receive a prop that refers to itself: a node whose `self` is the node,
  children that point at their parent, a `Map` or `Set` holding itself. The browser gets the same
  cycle. Before, the island rendered without hydration and logged a warning.
- A server action can take and return such values, in its arguments, its result and the promises
  and streams in it. Before, the call failed with "circular values are not serializable".
- Wire: a new `C` tag, `{"$":"C","v":levels}`, stands for the object, array, `Map` or `Set` that
  many levels up. `CIRCULAR_VALUE` is deprecated; nothing throws it now.

## 0.0.14

Islands take what React Server Components send, and refuse what they refuse.

- A client component can receive a `ReadableStream` or an async iterable. Its chunks stream in
  after the page, as the server reads them, and an error reaches the browser without the
  server's reason. Before, the island rendered without hydration.
- A server action can return promises, `ReadableStream`s and async iterables. The call returns
  first, and they settle as the server resolves them (`application/x-ndjson`). Before, the action
  ran and then answered 500.
- A client component given a plain function, a class instance or a symbol fails the render, with
  an error that names the component and the prop, as under React Server Components. Before, it
  rendered without hydration and logged a warning. A circular prop still renders without
  hydration.

## 0.0.13

- The browser keeps at most 1000 server action references, dropping the least recently used. Each
  action with captured values gets a new reference per render, so a long session kept every one
  it saw. A reference still in use keeps its identity.

## 0.0.12

Two fixes for frameworks on islx.

- A server action that returns elements, under a framework whose `run` wraps the result, now
  sends that result wrapped once. Before, the elements rendered through `run` a second time and
  the browser got the wrapper as the value.
- The browser's value store keeps the values a page has not used yet when it grows past its
  limit. It drops the oldest resolved values instead of all of them, so an island that hydrates
  late still finds its props.

## 0.0.11

Islands behave as React Server Components do in two more cases, and one prop no longer breaks a
page.

- A server action can return React elements (JSX), alone or inside arrays and plain objects. They
  render on the server as a server tree, so client components in them are live in the browser and
  async server components have run. Before, the action ran and then answered 500.
- A client component that clones its server child (`asChild`, Radix's `Slot`, `cloneElement`)
  gives its props to that child when the child is one host element, instead of to the `<f-slot>`
  around it. The child gets the classes, state attributes, handlers and ref, as under React Server
  Components.
- An island whose prop refers to itself renders without hydration, with the reason in a warning,
  as any prop that cannot be sent does. Before, the render overflowed the stack.

## 0.0.10

Islands keep the right state and every click, in three cases they did not.

- An island keeps its state with its item when a list changes after an action or a refresh, as
  React keys do. Islands whose props did not change keep their live root first; the rest pair up
  in document order, as before. Before, removing the first item of a list moved its state onto the
  next one.
- A streamed island whose props script has not arrived yet waits for it while the page loads,
  instead of failing, restoring its server HTML and failing again in a loop.
- Every click made on an `interaction` island while its code loads is replayed, in order, so two
  clicks on a counter count two. A repeated submit of a form, or click on its submit button, is
  still held and replayed once.

## 0.0.9

Islands behave as React Server Components do in four cases they did not.

- `useId` in an island returns the ids its server HTML has, and two islands no longer share ids.
  The props script carries the island's id position (`ids`), which the browser rebuilds before it
  hydrates. The island wrapper no longer calls `useId` inside another island, where it moved every
  id below it.
- Client components in server output passed to an island (`children`, or any element prop) are
  the island's descendants: they read its context, as a consumer below a provider does, and keep
  their own state. Such output travels as a server tree named after its slot; plain HTML still
  travels as HTML only.
- An element prop the island does not render at first (a tab, a closed panel) renders when it
  does. The server writes the slots it did not place in a `<template>` after the props.
- `useFormStatus` in a client component inside a server component's `<form>` reports that form's
  submit. The compiler points `useFormStatus` from `react-dom` at `@farm.js/islx/react`'s, which
  is React's anywhere else; `rewriteFormStatusImports` in `@farm.js/islx/compiler` does it for
  other plugins. A namespace import (`ReactDOM.useFormStatus`) keeps React's.

## 0.0.8

Pages load the runtime only when they first need it, and islands that only react to clicks wait
for one.

- Pages start with a 1.4 KB boot script (`@farm.js/islx/boot`) instead of the browser entry
  (65.6 KB on the React example). It loads the entry at once when an island hydrates at load (such
  an island also preloads it), and otherwise on an island's trigger, a click, press or focus on a
  waiting island, a pointer over a link, or a focus in a form. A link clicked before then is held
  and followed once navigation runs. `islx({ boot: false })` starts every page with the entry.
- A `"use client"` module without a `hydrate` export waits for a click when its code, and the app
  files it imports, provably do nothing before one: no effect, external store or `use()`, no
  handler but `onClick` and `onSubmit` on its elements, no form field, `ref` or `autoFocus`, no
  props spread onto an element, and imports only from React, stylesheets and the app. The click is
  held and replayed once it hydrates. A render that passes such an island `children` hydrates at
  load. `islx({ infer: false })` keeps every island at load; `inferStrategy` in
  `@farm.js/islx/compiler` runs the checks for other plugins.
- A click on a same-page link (`#…`) in an island that has not hydrated is held and replayed, as a
  button's is, so a table of contents that marks its heading still sees it.
- Changed defaults: an island whose module declares nothing and passes the checks above now
  waits for a click. Add `export const hydrate = "load"` to keep one hydrating at load.

## 0.0.7

Cloudflare Workers start, and sealed captured values name their key with 4 bytes.

- `@farm.js/islx/react/server` no longer generates random values while it loads. It made the
  promise-name prefix with `crypto.getRandomValues` at module scope, which Workers reject
  ("Disallowed operation called within global scope"), so no islx app started on Cloudflare
  since promise props (0.0.4). The prefix is made at the first render now.
- An inline `"use server"` function's captured values are sealed with format version 2: the key id
  is the first 4 bytes of the key's SHA-256 instead of the first byte. With one byte, a deploy that
  changed keys without keeping the old one gave the new key the same id one time in 256, and
  values from pages rendered before it failed as invalid (`400`) instead of stale (the page
  reloads). An app that does not set `ISLX_ACTIONS_KEY` gets a new key on every build, so this hit
  about one deploy in 256.
- Values sealed by 0.0.6 or earlier (format version 1) are stale: forms on pages open across the
  upgrade reload once.

## 0.0.6

Server action interceptor, early clicks on TanStack Start, library islands under pnpm.

- `setActionInterceptor((call, next) => …)` from `@farm.js/islx/client` wraps every server
  action call, references decoded from props included. It sees the call when it is made
  (`{ id, name, args }`) and `next` sends it in queue order, so a framework can unwrap what its
  server side adds to a result (cache invalidations, a query's cache entry, a declared failure).
- TanStack Start: a click on a button, or a form submit, in an island before it hydrates is held
  and replayed, as in a plain islx app (the pre-hydration script goes in the root route's head).
- A library's `"use client"` components (islands the Vite plugin makes in a bundled server build)
  import islx's island runtime from the app instead of from the library's folder. Under pnpm the
  library's folder in the store cannot see `@farm.js/islx`, so the server build failed to resolve
  `@farm.js/islx/react`; now it gets the same copy the app's pages use.

## 0.0.5

TanStack Start.

- `@farm.js/islx/tanstack-start`: `islxTanstackStart()` next to `tanstackStart()` runs a Start app
  as islands, with configuration only. Routes, loaders and layouts render on the server; the
  browser loads islx and the `"use client"` components a page uses (the modules under `src/`), not
  the router, the route tree or loader data. Start's client entry becomes islx's and the router is
  not dehydrated. Links move between routes without loading a document; a loader's promise passed
  unawaited to a client component streams in; islands call Start server functions and islx server
  actions. An app with its own `src/server.ts` uses `islandsHandler` from
  `@farm.js/islx/tanstack-start/server`. Needs Node 22.12 or later (Start's own requirement).

## 0.0.4

Promise props, and islands in a page that streams after it loaded.

- A server component can pass an unawaited promise to a client component, which reads it with
  `use()`. The promise travels as `{"$":"T","v":name}`; when it settles, a Suspense boundary after
  the island writes `<script type="f/promise" name>` with `{"v":value}` (the same codec and values
  sent once) or `{"e":1}`. A rejection's reason stays on the server. In the browser the prop is a
  thenable: settled already when its outcome is on the page, so hydration does not suspend, and
  settled when it streams in otherwise.
- An island holding a Suspense boundary that is still streaming, after the document has loaded (a
  framework router that streams navigations), hydrates once React reveals the boundary instead of
  React rendering it again in the browser (error #419). `endStreamedContent(root)` from
  `@farm.js/islx/react/client` marks boundaries a stream never completed as rendered in the
  browser, so their islands hydrate on the next pass.

## 0.0.3

Server layouts as trees.

- A server layout around a client provider renders as a server tree, so a framework no longer
  ships the layout's module to hydrate it. On the server, `renderServerTree(layout, { outlets,
scope })` with `<Outlet />` where the page goes; in the browser, `createServerTreeLayout(source,
scope, { load, ServerHtml, onUpdate })` and `layout.render({ children: page })`. Rendering it
  again with another page keeps the provider's state.
- A layout's tree names its payload, chunks and server HTML by its scope (`f/chunk name="/:0"`),
  so it and the page's tree at its outlet never read each other's parts. New tag `L` (outlet).

## 0.0.2

Streaming and hydration fixes.

- Islands inside Suspense content that streams in after the browser entry has run now hydrate.
  While the document streams, the runtime watches it: an island hydrates once React moves it out
  of its hidden staging `<div>`, an island React removes (a replaced fallback) is released, and
  watching stops once the document is parsed and every staged boundary is revealed. React 19.2
  can reveal boundaries after parsing ends.
- Islands that share a value decode it once and share the result. Props and values without tags
  skip decoding, and decoded objects are built with plain assignment (`__proto__` stays data).

## 0.0.1

The first release: the islx wire format, server actions, React islands, and the Vite plugin.

### Wire format (`@farm.js/islx`)

- `f-` vocabulary: `<f-island>`, `f/props`, `f/value`, `<f-slot>`, `f/tree`, `f/chunk`, `<f-html>`,
  `f/form-state`; headers `F-Values`, `F-Layouts`, `F-Render`, `F-Action`.
- One reserved JSON key, `$`, with short tags: `Date`, `Map`, `Set`, `BigInt`, `URL`, `RegExp`,
  bytes, `undefined`, special numbers, `FormData` and file arguments; app data with a `$` key
  travels wrapped. Decoding refuses unknown tags and keeps `__proto__` an ordinary key.

### Server (`@farm.js/islx/server`)

- Values sent once: large props keyed by a hash of their JSON, left out for browsers that hold
  them.
- Server actions: `"use server"` modules and inline `"use server"` functions. Captured variables
  and `.bind` arguments travel sealed (AES-GCM, bound to the action, key rotation).
- `handleAction(request)`: calls and forms without JavaScript, `<button formAction>`,
  `useActionState` form state, origin checks, a body limit, stale-deploy answers, errors that
  never reach the browser.
- Lifecycle hooks: `defineServerHooks({ action, actionError, error })`.

### Browser (`@farm.js/islx/client`)

- Action references: calls in order, refresh after each, redirects, stale-deploy reloads.
- Client navigation, view transitions, server-component forms without reloads.
- Lifecycle hooks and `f:` DOM events; the pre-hydration script that holds early interactions.

### React (`@farm.js/islx/react`, `/react/server`, `/react/client`)

- `createIsland`, `renderToStream`, the hydration runtime (`load`, `idle`, `visible`,
  `interaction`), carry-over across refreshes, server HTML restored on failure.
- Server trees for layouts that hydrate as one root, payload-only navigations.
- For frameworks: `IslandsProvider`, `withinClientRoot`, `isolateIslands`, `createServerHtml`.

### Build (`@farm.js/islx/compiler`, `@farm.js/islx/vite`)

- `transformActions` and `transformClientModule`, with errors that say where and what to do.
- `islx()` for Vite 6+: discovery, one chunk per client module, preloads, dev reloads,
  `directives`, `hooks`, `navigation`, `clientComponents`.
