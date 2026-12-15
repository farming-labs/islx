/**
 * @farm.js/islx/react: islands for React. `createIsland` is what the compiler wraps client
 * components with; rendering lives in `@farm.js/islx/react/server`, hydration in
 * `@farm.js/islx/react/client`.
 */
export {
  IslandsProvider,
  createIsland,
  defineHostElement,
  getHostElement,
  isolateIslands,
  withinClientRoot,
  type HostElementRender,
  type IslandRenderState,
} from "./react/island";
export type { IslandStrategy } from "./client/schedule";
/** Server trees, shared by the framework's server and browser code (server code needs `react/server` imported). */
export { Outlet, renderServerTree, type ServerTreeRenderOptions } from "./react/tree";
/** React's `useFormStatus`, which also reports a server component's form around an island. */
export { useFormStatus } from "./react/form-status";
