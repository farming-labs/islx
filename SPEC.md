# islx wire format

Version 1. This document is the contract between a islx server and a islx browser runtime.
Anything that writes and reads it, in any language or framework, is a islx implementation.

## Principles

- **HTML first.** A page is ordinary server HTML. Interactive parts are marked where they sit;
  nothing else is reserved.
- **One prefix.** Every element, script type and header islx owns starts with `f`. Custom
  elements need a hyphen (`f-island`), script types use a slash (`f/props`), headers start `F-`.
- **One reserved JSON key.** Inside JSON, `$` holds a short tag. App data that has its own `$`
  key is wrapped, so no key is off limits to apps.
- **Untrusted by default.** Everything the browser sends back (headers, action arguments, sealed
  values) is validated. References are never accepted from the browser unless the server checks
  them.

## HTML

```html
<f-island src="/src/toc.tsx" export="Toc" props="_R_b_" strategy="load">
  …the component's server HTML…
  <f-slot name="_R_5_s0">…server output passed as children…</f-slot>
</f-island>
<script type="f/value" name="04jiw29097x8ki">
  […a value sent once…]
</script>
<script type="f/props" for="_R_b_">
  {"headings":[…],"tree":{"$":"r","v":"04jiw29097x8ki"}}
</script>
```

| Name                                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<f-island>`                              | A client component's server HTML. `src` names the module the browser imports (its path from the app root; the runtime maps it to a URL), `export` the component's export name, `props` the id of its props script, `strategy` when it hydrates: `load`, `idle`, `visible` or `interaction`. A hydrated island gets a `hydrated` attribute.                                                                                                                                                                                                                                                                                                                                                |
| `<script type="f/props" for [ids]>`       | An island's props, as JSON. `for` names the island's `props` id. `ids` is the `useId` React gave a probe the server renders first in the island, at index 0 of a two-child array whose second child is the component: its bits and length are the island's id position, which the browser rebuilds before it hydrates the component at index 1, so the component's `useId` calls match its HTML. Without it the browser hydrates with React's own ids.                                                                                                                                                                                                                                    |
| `<script type="f/value" name>`            | A value sent once. `name` is its key. Written before the first island that uses it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `<f-slot name>`                           | Server output passed to an island as children (or any element prop), when it is plain HTML: the island renders it in place and keeps its HTML.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `<template for>`                          | After an island's props: the `<f-slot>`s of plain HTML the island did not place when the server rendered it (a closed panel, a tab not shown yet). `for` names the island's `props` id. The browser reads a slot from here when the island places it. A promise prop whose value holds elements writes them in one too, before its `f/promise` script; their slots are named `<island slot prefix>p<n>_<m>`. A stream prop does the same for each step that holds elements, with slots named `<island slot prefix>w<n>_<step>_<m>`.                                                                                                                                                       |
| `<f-slot name for hidden>`                | After an island's props: server output that the browser rebuilds, so its client components are the island's descendants and read its context. That is output holding client components, Suspense boundaries, actions or `<f-html>` parts, and output that needs its own parent element (a table row, a list item, an option, an SVG shape). It renders in the island as it is, with nothing around it, and this element carries its server tree (`<script type="f/tree" name>`, named after the slot). When the island did not place it, the parts and `late` chunks of the tree follow. It is not in a template, since React finds no Suspense boundary in there to stream content into. |
| `<script type="f/tree" [name] [partial]>` | A server tree, so the browser can rebuild the page inside an existing root without its HTML. A page's tree has no `name`; a layout's carries its scope and sits at its `children` outlet, or after the layout when it has none. `partial` marks a navigation that sent only the tree.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `<script type="f/chunk" name>`            | A part of a server tree that streamed in after the tree (a resolved Suspense boundary). `name` is its number, after `scope:` in a layout's tree. With `late`, one that a client component did not render when the server rendered it (a closed dialog): it follows that component in a Suspense boundary of its own, and the browser renders it when the component does. Its payload is `{"e":1}` when it failed on the server. While it waits, `<template late>` holds its place, with its name.                                                                                                                                                                                         |
| `<f-html name>`                           | Server HTML inside a server tree, named like a chunk. When a client component clones the element a part stands for (`asChild`, `render`), the server renders that element with the clone's props and the browser keeps the HTML; a navigation to a page that passes a part to a client component this way is never `partial`.                                                                                                                                                                                                                                                                                                                                                             |
| `<template name>`                         | After a client component in a server tree: the `<f-html>` parts its props carry that it did not render when the server rendered it (a closed folder's icon). `name` is its first part's. The browser reads a part from here when the component renders it. Suspense content that streams into such a part does not find its place in a template. So a `<script stand-in>` follows, which puts a hidden `<div id="S:B:n">` with a copy of each place `B:n` into the head and removes itself. It carries the nonce of the response's Content Security Policy. React puts the content there, and the browser moves it into the template before it reads the part.                            |
| `[f-html]`                                | On a host element inside a server tree: its children are plain HTML, left out of the payload, whose node for it is `{"$":"h","t":tag,"p":props,"s":n}` with no `children`. The value is its name, `n` after `scope:` in a layout's tree. The browser renders the element with the HTML the page shows for it, or the HTML a `<template name>` after its client component keeps.                                                                                                                                                                                                                                                                                                           |
| `<template f-html>`                       | In a `partial` navigation: the static elements of the page, as HTML, for the browser to read from.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `<script type="f/promise" name>`          | The outcome of a promise an island received, written when it settles: `{"v":value}`, or `{"e":1}` for a rejection (the reason stays on the server). `name` is the promise's name. It may land anywhere after the island, and stream in after the island hydrated.                                                                                                                                                                                                                                                                                                                                                                                                                         |

A value script's, props script's and promise script's JSON escapes `<`, U+2028 and U+2029.

## JSON tags

A tagged object is `{"$":tag}` or `{"$":tag,"v":data}`; an action may also carry `"b"`, and a slot
`"t":1` when it carries a server tree, or `"h":{"t":tag,"p":props}` when it is plain HTML of one
host element. A client component that clones such a slot (`asChild`) gives its props to that element,
whose own props are `p`. An object with any other keys is data.

| Tag | Stands for                                                                 | Data                                                                                                                                                                    |
| --- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `r` | a value sent once                                                          | its key                                                                                                                                                                 |
| `s` | a slot                                                                     | its name                                                                                                                                                                |
| `a` | a server action                                                            | its id; `b`, when present, holds its sealed captured values; `c`, on an argument, the arguments the browser bound it to                                                 |
| `x` | React elements a server action returned (results only)                     | `{"s":scope,"h":html}`: their server HTML, with the server tree named `scope` that the browser rebuilds them from                                                       |
| `o` | app data with a `$` key                                                    | the object                                                                                                                                                              |
| `u` | `undefined`                                                                |                                                                                                                                                                         |
| `n` | `NaN`, `Infinity`, `-Infinity`, `-0`                                       | the name                                                                                                                                                                |
| `B` | `BigInt`                                                                   | decimal digits                                                                                                                                                          |
| `D` | `Date`                                                                     | ISO string, `null` for an invalid date                                                                                                                                  |
| `M` | `Map`                                                                      | `[[key, value], …]`, both tagged                                                                                                                                        |
| `S` | `Set`                                                                      | `[value, …]`, tagged                                                                                                                                                    |
| `U` | `URL`                                                                      | `href`                                                                                                                                                                  |
| `R` | `RegExp`                                                                   | `[source, flags]`                                                                                                                                                       |
| `Y` | bytes                                                                      | `[type, base64]`; type is `ArrayBuffer`, `DataView` or a typed array name                                                                                               |
| `y` | a global symbol                                                            | its key: `Symbol.for(key)` in the browser                                                                                                                               |
| `Z` | an `Error`                                                                 | none: the browser gets an error whose message says the server kept its own, and so does an island's server render                                                       |
| `i` | an iterator that is its own iterable (a generator, `set.values()`)         | `[value, …]`, read once on the server; an iterator over them in the browser                                                                                             |
| `b` | a `Blob` the server sends (a `File` arrives as one)                        | `[type, base64]`, read before the value is encoded                                                                                                                      |
| `f` | a `FormData` the server sends                                              | `[[name, value], …]`, each value a string or `b`                                                                                                                        |
| `T` | a promise an island receives                                               | its name; its outcome arrives in the `f/promise` script of that name                                                                                                    |
| `W` | a stream an island receives (`ReadableStream`, async iterable or iterator) | its first step's promise name, and `k`: `r`, `i` or `t`; each step is `{"v":chunk,"n":next promise}`, or `{"d":1}` at the end (with the iterator's return value as `v`) |
| `C` | a value that contains itself                                               | how many levels up it is: 1 is the object, array, `Map` or `Set` holding it, and only those count                                                                       |
| `P` | a promise inside a server tree, resolved already                           | its value, tagged                                                                                                                                                       |
| `p` | a Suspense boundary inside a server tree                                   |                                                                                                                                                                         |
| `L` | a layout tree's outlet, where the page renders                             | `n`: the outlet's name, `children` for the page                                                                                                                         |
| `F` | a `FormData` action argument                                               | its index among the call's attachments                                                                                                                                  |
| `K` | a `Blob` or `File` action argument                                         | its index among the call's attachments                                                                                                                                  |
| `t` | a value an action argument held that the codec cannot carry                | its index in the call; the action receives a stand-in it can only return, and the browser gets its own value back                                                       |

The browser resolves `r` first (from its value store), then decodes the rest. Inside `o`, only
the object's properties are read; the object itself is never a tag. Unknown tags are errors.

Decoders build plain objects with own properties, so a `__proto__` key stays an ordinary key.

## Values sent once

A value whose JSON reaches 512 characters travels in its own `f/value` script, keyed by a 64-bit
hash of its JSON (14 base-36 characters), and props refer to it as `{"$":"r","v":key}`. Inner
values are addressed first, so a value that changed in one place shares its unchanged parts. A
thin wrapper around one addressed value is not addressed.

The browser keeps every value it reads, up to 1024, and names the most recently used 128 in each
navigation:

```http
GET /docs/p1
F-Values: 04jiw29097x8ki,1kq0d3f7xg2m9a
```

The server leaves those values out. A response that left values out belongs to one browser: it
must never enter a shared cache (CDN, ISR entry, PPR shell), and a cacheable response sends
`Vary: F-Values`.

## Navigations

| Header               | Meaning                                                                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `F-Values`           | value keys the browser holds                                                                                                                                          |
| `F-Layouts`          | the layouts on screen, as a JSON array of layout keys (pattern with params filled in)                                                                                 |
| `F-Render: tree`     | the browser can rebuild the page from its server tree; HTML may be left out                                                                                           |
| `F-Render: document` | a navigation: the browser puts the whole page in place with DOM methods, so the server sends it in one piece (every Suspense boundary resolved, no streaming scripts) |

Without a framework router, the browser runtime navigates itself: a same-site link click fetches
the page with `F-Render: document` and `F-Values`, swaps the body in, starts the next page's
islands, and handles history, scroll and focus. Anything unusual loads the page normally (another
site, `target`, `download`, `rel="external"`, modifier keys, a non-HTML answer, or a page whose
browser entry differs, as after a deploy).

A framework router may stream a navigation in: the shell first, then each Suspense boundary as
it completes. A renderer may hydrate a boundary that is still streaming only while the document
loads, so after that an island holding one waits, and the next hydration pass starts it once the
boundary is revealed. When the stream ends, boundaries it never completed are marked as rendered
in the browser, and the next pass hydrates their islands (React: a pending boundary is
`<!--$?-->`, marked `<!--$!-->` by `endStreamedContent(root)` from `@farm.js/islx/react/client`).

A server that leaves layouts out renders each kept layout as an empty boundary, and the browser
keeps its own. If the response does not fit what is on screen, the browser loads the full
document. All three headers make a response private, and the server sends `Vary` for each one
it read.

## Server actions

An action id names one server function: a hash of its module's path from the app root and its
export name (`inline:N` for the Nth inline action in the module). Ids are opaque to the browser.
Every registered action is a public endpoint: anyone can call it with any arguments, so an
action checks its inputs and the caller's rights like any other request handler.

An action's **bound values** are the variables an inline action captured, then arguments added
with `.bind` on the server. They travel sealed (below) and come before the call's own arguments.
Arguments bound in the browser travel with each call. An action the browser bound and sends as an
argument carries them as `c`, tagged like any argument, after its sealed values. The server runs
it with its opened sealed values first and `c` after, never in their place: a reference without
the sealed values its captured variables need is refused. Bound again on the server and sent back,
the action seals all of them again.

**Called from JavaScript:**

```http
POST /current/page
F-Action: nSaHH8FImEr_M6
Content-Type: text/plain;charset=UTF-8

{"a":[…arguments, tagged…],"b":"…sealed…"}
```

A single `FormData` argument is sent as `multipart/form-data` instead, with the sealed values in
the `$F_BOUND` field. Arguments that hold `FormData` or files anywhere (as `useActionState`'s
`(previousState, formData)`) are sent as multipart too: the JSON goes in the `$F_CALL` field,
attachment `n` is `{"$":"F","v":n}` or `{"$":"K","v":n}` in it, a file travels as field `$F_n`
and a `FormData`'s fields as `$F_n_<name>`. The response is JSON: `{"result":…tagged…}` or `{"redirect":"/path"}`. A result that holds promises or streams answers `application/x-ndjson` instead: the first line is `{"result":…}`, with each promise as `{"$":"T","v":name}` and each stream as `W` on the promise of its first step (as in props); each later line settles one promise, `{"p":name,"v":{"v":value}}` or `{"p":name,"e":1}` for a rejection, whose reason stays on the server. Elements in a settled value travel as `x`, rendered when the value settles. A promise or stream met again keeps its first name. A settled value continues the containers above the promise where it was first met, so a `C` inside counts up through them (the `{"v":…}` wrapper counts as one level); a stream's next step continues the stream's containers, not the step before it. In props, a promise or stream met again in the same island keeps its first name too, and its settled value (a `f/promise` script's `v`) continues the containers above it the same way.
Arguments may contain actions (`a`, with `b` when they carry sealed values) the server
registered; never `r` or `s`. A value the codec cannot carry (an element, a function that is not
an action, a class instance other than a promise or stream, a local symbol) travels as `t`, its
index in the call, as React Server Components send a temporary reference. The action receives a
stand-in: reading or changing it throws, and so does passing it to a client component's props. Returned, it goes
back as the same `t`, and the browser puts its own value there. A stand-in only goes back in the
result of the call that sent it. The browser runs calls one at a time, in order, and refreshes the
page after each one (a redirect navigates instead). A call that only reads (`readOnly` in the
interceptor's `next`) waits for the earlier calls that may write, and runs beside other reads; no
call waits for it, and no refresh follows it. The interceptor calls `next` before it returns:
after that, later calls wait for this one as for any other. A framework's server side can add to an
answer. The interceptor sends the call itself (`fetch`), takes what was added, and returns the
answer above before the refresh or the redirect's navigation.

**Posted by a form without JavaScript:** React writes the fields while it renders the form, for
`<form action>` and `<button formAction>`:

```html
<form action="" method="POST" enctype="multipart/form-data">
  <input type="hidden" name="$F_REF_R_1_" />
  <input type="hidden" name="$F_R_1_:A" value="…action id…" />
  <input type="hidden" name="$F_R_1_:B" value="…sealed…" />
  <button name="$F_REF_R_2_">Delete</button>
  <input type="hidden" name="$F_R_2_:A" value="…another action…" />
  …
</form>
```

The last `$F_REF_` field a submission carries names the action, so a clicked button wins over
its form. Every `$F_` field and `$ACTION_KEY` is removed before the action sees the form. The
server answers `303 See Other` back to the page, or to the action's redirect. A form posted from
a `useActionState` hook carries React's `$ACTION_KEY`; a server that can render the page renders
it with React's form state `[result, $ACTION_KEY, id, bound count - 1]` instead of redirecting,
and hydrates with the same.

**Checks the server makes**, before running anything:

- the method is `POST`, and the request names a same-origin source (`Origin`, then `Referer`,
  then `Sec-Fetch-Site: same-origin`), or one from an origin the app allows;
- the body is within the size limit (`413`); a form over the limit that does not post an action
  is left to the app;
- the id is registered; an unknown id is `404` with `F-Action-Stale: 1` for calls, and a `303`
  back to the page for forms, so the browser loads the page this deploy renders;
- arguments decode; malformed or unknown tags are `400`;
- sealed values open for this id: values sealed with a key the server does not have are stale
  (`409`, `F-Action-Stale: 1`), anything else that does not open is `400`, and so is an inline
  action that captured values posted without them.

A failing action answers `500` with no details; the error is reported on the server.

**Forms in server components** belong to no island. Once the browser runtime runs, a submit of a
form that posts an action is sent as a call (same fields, same checks) and the page refreshes,
keeping island state; without JavaScript it posts as above.

**Form state after a post.** A page rendered with React's form state carries it for hydration:
`<script type="f/form-state">…tagged JSON…</script>`. Every island root hydrates with it.

## Sealed captured values

An action written inside a component may read variables of the render around it. Those values
travel with the action, sealed, so the browser can neither read nor change them:

```
sealed = base64url( version ‖ key id ‖ IV ‖ AES-256-GCM(ciphertext ‖ tag) )
```

- `version` is `2` (one byte); `key id` is the first 4 bytes of SHA-256 of the key, big-endian;
  the IV is 12 random bytes;
- the additional data is `islx:action:<id>`, so values sealed for one action never open for
  another;
- the plaintext is the captured values as a tagged JSON array.

A value sealed with a key the server does not have, or in another `version`, is **stale** (the
page reloads); anything that does not open is **invalid** (`400`). Servers may hold previous keys,
so pages rendered before a key rotation keep working. Every server instance must share the keys.
Version 1 named the key with one byte, so one key rotation in 256 made values from open pages
invalid instead of stale; its values are stale now.

## Integration model

islx is layered so each framework needs only a thin integration:

| Layer                                                    | Package entry                                                                                  | Depends on         |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------ |
| Wire format and codec                                    | `@farm.js/islx`                                                                                | nothing (Web APIs) |
| Server: values, sealing, action handling                 | `@farm.js/islx/server`                                                                         | `@farm.js/islx`    |
| Browser: value store, hydration, navigation              | `@farm.js/islx/client`                                                                         | `@farm.js/islx`    |
| Islands for any renderer (experimental)                  | `@farm.js/islx/islands/server`, `@farm.js/islx/islands/client`: the renderer gives `hydrate`   | `@farm.js/islx`    |
| Renderer adapters                                        | `@farm.js/islx/react` (slots, promise props, server trees, form state)                         | the renderer       |
| Compiler: `"use client"`, `"use server"`, inline actions | `@farm.js/islx/compiler`                                                                       | a parser           |
| Bundler plugins                                          | `@farm.js/islx/vite`, `@farm.js/islx/webpack`, `@farm.js/islx/rollup`, `@farm.js/islx/esbuild` | the compiler       |
| Frameworks                                               | `@farm.js/islx/next`, `@farm.js/islx/astro`, `@farm.js/islx/nuxt`, …                           | the above          |

- **Request handling** is one function on Web `Request` and `Response`, so any server mounts it:
  a Next.js route handler or middleware, a Nitro event handler, Astro middleware, Hono, Express
  through an adapter.
- **The compiler** is a pure function from source and environment (`server` or `client`) to
  source, with no bundler in it. Each bundler plugin is a few lines around it, and Turbopack uses
  the webpack loader.
- **Conformance.** `@farm.js/islx/testing` will ship the contract suite: an implementation passes when its
  fixture app passes it, in development and production.
