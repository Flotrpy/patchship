"use client";

import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";

/** What the root layout tells the browser about the live version. */
export interface LivePatch {
  /** Names the patch. The same for the same code. */
  key: string;
  /** Modules whose exported components changed. */
  modules: string[];
  script: string;
}

type Exports = Record<string, unknown>;
type Module = (exports: Exports, require: (id: string) => Exports) => void;
type Modules = Record<string, Module>;

interface Shared {
  /** Exports of the modules in the deployed bundle, and of the packages they use. */
  provided: Map<string, Exports>;
  /** Modules of each newer version, set by its script. */
  patches: Record<string, Modules>;
  /** On the server: the same script as text, set by the root layout. */
  sources: Record<string, string>;
  instances: Map<string, Map<string, Exports>>;
  loading: Map<string, Promise<void>>;
}

const scope = globalThis as unknown as { __PATCHSHIP__?: Partial<Shared> };

function shared(): Shared {
  scope.__PATCHSHIP__ ??= {};
  const found = scope.__PATCHSHIP__;
  found.provided ??= new Map();
  found.patches ??= {};
  found.sources ??= {};
  found.instances ??= new Map();
  found.loading ??= new Map();
  return found as Shared;
}

/** Called by every prepared module, see the loader. */
export function provide(id: string, exports: Exports): void {
  const { provided } = shared();
  const known = provided.get(id);
  // Two modules may each import a different part of the same package.
  if (known && !/\.[cm]?[jt]sx?$/.test(id)) Object.assign(known, exports);
  else provided.set(id, exports);
}

provide("react", { ...React });
provide("react/jsx-runtime", { ...jsxRuntime });

const LiveContext = React.createContext<LivePatch | null>(null);

export function PatchShipProvider(props: { live: LivePatch | null; children: React.ReactNode }) {
  return <LiveContext.Provider value={props.live}>{props.children}</LiveContext.Provider>;
}

function instance(key: string, modules: Modules, id: string): Exports {
  const { instances, provided } = shared();
  let made = instances.get(key);
  if (!made) {
    made = new Map();
    instances.set(key, made);
  }
  const known = made.get(id);
  if (known) return known;
  const module = modules[id];
  if (module) {
    const exports: Exports = {};
    // Saved first, so that modules importing each other do not loop.
    made.set(id, exports);
    module(exports, (dependency) => instance(key, modules, dependency));
    return exports;
  }
  const original = provided.get(id);
  if (!original) throw new Error(`patchship: "${id}" is not part of the deployed site.`);
  return original;
}

/** After this long without the script, the deployed component is shown. */
const SCRIPT_TIMEOUT_MS = 10_000;

/**
 * Loads the newer code. The root layout only preloads it, so that this script
 * is the one that runs, and its result can never be missed. It always settles:
 * a missing script must not keep the page from working.
 */
function loadScript(live: LivePatch): Promise<void> {
  const { loading } = shared();
  const known = loading.get(live.key);
  if (known) return known;
  const settled = new Promise<void>((done) => {
    const script = document.createElement("script");
    script.addEventListener("load", () => done());
    script.addEventListener("error", () => done());
    setTimeout(done, SCRIPT_TIMEOUT_MS);
    script.src = live.script;
    script.async = true;
    document.head.append(script);
  });
  loading.set(live.key, settled);
  return settled;
}

function newer(live: LivePatch, id: string, name: string): unknown {
  const all = shared();
  const source = all.sources[live.key];
  if (!all.patches[live.key] && source) {
    // On the server. The script only fills `patches`, as it does in the browser.
    new Function(source)();
  }
  let modules = all.patches[live.key];
  if (!modules && typeof window !== "undefined") {
    // While this waits, React keeps the server's HTML on the screen.
    React.use(loadScript(live));
    modules = all.patches[live.key];
  }
  return modules && instance(live.key, modules, id)[name];
}

const isComponent = (value: unknown, name: string): value is React.ComponentType =>
  (typeof value === "function" && /^(?:[A-Z]|default$)/.test(name)) ||
  (typeof value === "object" && value !== null && "$$typeof" in value && !("Provider" in value));

/** Shows the newer version of a component when the live version has one. */
export function swappable<T>(id: string, name: string, original: T): T {
  if (!isComponent(original, name)) return original;
  const Original: React.ComponentType = original;
  // biome-ignore lint/correctness/noComponentHookFactories: runs once per module, never while rendering
  function Swappable(props: object) {
    const live = React.useContext(LiveContext);
    const changed = live?.modules.includes(id) ? newer(live, id, name) : undefined;
    const Component = (changed as React.ComponentType | undefined) ?? Original;
    return <Component {...props} />;
  }
  Swappable.displayName = `PatchShip(${Original.displayName ?? Original.name ?? name})`;
  return Swappable as T;
}
