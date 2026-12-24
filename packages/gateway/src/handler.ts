import { Worker } from "node:worker_threads";
import { GatewayError } from "./errors.ts";

/** Handlers live in the version under this folder, as `<name>.wasm`. */
export const HANDLER_FOLDER = "_handlers/";

export interface HandlerLimits {
  /** Names of the variables that the handler may read. */
  env: string[];
  timeoutMs: number;
  memoryMb: number;
}

export const DEFAULT_LIMITS: HandlerLimits = { env: [], timeoutMs: 5_000, memoryMb: 128 };
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export function readLimits(text: string | null): HandlerLimits {
  const given = text ? (JSON.parse(text) as Partial<HandlerLimits>) : {};
  const between = (value: unknown, low: number, high: number, normal: number) =>
    typeof value === "number" && value >= low && value <= high ? value : normal;
  return {
    env: Array.isArray(given.env) ? given.env.filter((name) => typeof name === "string") : [],
    timeoutMs: between(given.timeoutMs, 1, 60_000, DEFAULT_LIMITS.timeoutMs),
    memoryMb: between(given.memoryMb, 1, 1024, DEFAULT_LIMITS.memoryMb),
  };
}

/**
 * Writes a memory limit into a module. A module declares its own memory, so
 * this is the only place where a limit holds.
 */
export function limitMemory(wasm: Uint8Array, memoryMb: number): Uint8Array {
  const pages = memoryMb * 16;
  const readNumber = (at: number): [value: number, next: number] => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = wasm[at++];
      if (byte === undefined) throw new Error("The handler is not a valid WebAssembly module.");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return [value, at];
    }
  };
  const writeNumber = (value: number): number[] => {
    const bytes: number[] = [];
    do {
      const rest = Math.floor(value / 128);
      bytes.push((value % 128) | (rest > 0 ? 0x80 : 0));
      value = rest;
    } while (value > 0);
    return bytes;
  };
  let at = 8;
  while (at < wasm.length) {
    const start = at;
    const id = wasm[at];
    const [size, body] = readNumber(at + 1);
    if (id === 5) {
      const [count, flagsAt] = readNumber(body);
      if (count !== 1) throw new Error("A handler must have exactly one memory.");
      const [flags, minimumAt] = readNumber(flagsAt);
      const [minimum, after] = readNumber(minimumAt);
      const declared = flags & 1 ? readNumber(after)[0] : pages;
      if (minimum > pages) throw new Error(`The handler needs more than ${memoryMb} MB of memory.`);
      const section = [1, 1, ...writeNumber(minimum), ...writeNumber(Math.min(declared, pages))];
      const head = [5, ...writeNumber(section.length), ...section];
      const out = new Uint8Array(start + head.length + wasm.length - (body + size));
      out.set(wasm.subarray(0, start));
      out.set(head, start);
      out.set(wasm.subarray(body + size), start + head.length);
      return out;
    }
    at = body + size;
  }
  return wasm;
}

/**
 * Runs inside a worker thread, so that a handler that never ends can be
 * stopped. It must not use anything from outside of itself, because only its
 * text is passed on. This works the same however the site is bundled.
 *
 * It provides the part of WASI (preview 1) that Rust and Go programs need for
 * input, output, time and random numbers. There is no file system and no
 * network.
 */
function runner(): void {
  const { parentPort, workerData } = require("node:worker_threads");
  const { randomFillSync } = require("node:crypto");
  const { module, input, env, maxBytes } = workerData;
  const OK = 0;
  const BAD_FILE = 8;
  const NOT_SUPPORTED = 52;
  let memory: WebAssembly.Memory;
  let inputAt = 0;
  let outputSize = 0;
  const output: Uint8Array[] = [];
  let errors = "";
  const view = () => new DataView(memory.buffer);
  const bytes = () => new Uint8Array(memory.buffer);
  class Exit extends Error {
    code: number;
    constructor(code: number) {
      super("exit");
      this.code = code;
    }
  }
  const writeList = (items: Uint8Array[], pointers: number, data: number) => {
    let at = data;
    items.forEach((item, index) => {
      view().setUint32(pointers + index * 4, at, true);
      bytes().set(item, at);
      at += item.length;
    });
    return OK;
  };
  const writeSizes = (items: Uint8Array[], count: number, size: number) => {
    view().setUint32(count, items.length, true);
    view().setUint32(
      size,
      items.reduce((sum, item) => sum + item.length, 0),
      true,
    );
    return OK;
  };
  const text = (value: string) => new TextEncoder().encode(`${value}\0`);
  const args = [text("handler")];
  const variables = Object.entries(env).map(([name, value]) => text(`${name}=${value}`));
  const wasi: Record<string, (...args: never[]) => number> = {
    args_get: (pointers: number, data: number) => writeList(args, pointers, data),
    args_sizes_get: (count: number, size: number) => writeSizes(args, count, size),
    environ_get: (pointers: number, data: number) => writeList(variables, pointers, data),
    environ_sizes_get: (count: number, size: number) => writeSizes(variables, count, size),
    clock_res_get: (_id: number, out: number) => {
      view().setBigUint64(out, 1_000_000n, true);
      return OK;
    },
    clock_time_get: (id: number, _precision: bigint, out: number) => {
      const now = id === 0 ? Date.now() : performance.now();
      view().setBigUint64(out, BigInt(Math.round(now * 1e6)), true);
      return OK;
    },
    fd_read: (fd: number, vectors: number, count: number, out: number) => {
      if (fd !== 0) return BAD_FILE;
      let read = 0;
      for (let i = 0; i < count; i++) {
        const at = view().getUint32(vectors + i * 8, true);
        const size = view().getUint32(vectors + i * 8 + 4, true);
        const part = input.subarray(inputAt, inputAt + size);
        bytes().set(part, at);
        inputAt += part.length;
        read += part.length;
      }
      view().setUint32(out, read, true);
      return OK;
    },
    fd_write: (fd: number, vectors: number, count: number, out: number) => {
      if (fd !== 1 && fd !== 2) return BAD_FILE;
      let written = 0;
      for (let i = 0; i < count; i++) {
        const at = view().getUint32(vectors + i * 8, true);
        const size = view().getUint32(vectors + i * 8 + 4, true);
        const part = bytes().slice(at, at + size);
        written += size;
        if (fd === 2) {
          if (errors.length < 4_000) errors += new TextDecoder().decode(part);
          continue;
        }
        outputSize += size;
        if (outputSize > maxBytes) throw new Error("The answer is larger than 4 MB.");
        output.push(part);
      }
      view().setUint32(out, written, true);
      return OK;
    },
    fd_fdstat_get: (fd: number, out: number) => {
      if (fd > 2) return BAD_FILE;
      bytes().fill(0, out, out + 24);
      // A character device, like a terminal or a pipe.
      view().setUint8(out, 2);
      view().setBigUint64(out + 8, 0xffffffffn, true);
      return OK;
    },
    // Go waits with this when all of its goroutines sleep.
    poll_oneoff: (subscriptions: number, events: number, count: number, out: number) => {
      let shortest = Number.POSITIVE_INFINITY;
      for (let i = 0; i < count; i++) {
        const at = subscriptions + i * 48;
        if (view().getUint8(at + 8) !== 0) continue;
        const timeout = Number(view().getBigUint64(at + 24, true)) / 1e6;
        const absolute = view().getUint16(at + 40, true) & 1;
        const now = view().getUint32(at + 16, true) === 0 ? Date.now() : performance.now();
        shortest = Math.min(shortest, absolute ? timeout - now : timeout);
      }
      if (shortest > 0 && Number.isFinite(shortest)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, shortest);
      }
      for (let i = 0; i < count; i++) {
        bytes().fill(0, events + i * 32, events + i * 32 + 32);
        bytes().copyWithin(events + i * 32, subscriptions + i * 48, subscriptions + i * 48 + 8);
        view().setUint8(events + i * 32 + 10, view().getUint8(subscriptions + i * 48 + 8));
      }
      view().setUint32(out, count, true);
      return OK;
    },
    proc_exit: (code: number) => {
      throw new Exit(code);
    },
    random_get: (at: number, size: number) => {
      randomFillSync(bytes(), at, size);
      return OK;
    },
    sched_yield: () => OK,
    fd_close: () => OK,
    fd_fdstat_set_flags: () => OK,
    // "No folder is open" is how a program learns that there are no files.
    fd_prestat_get: () => BAD_FILE,
    fd_prestat_dir_name: () => BAD_FILE,
  };
  const provided = new Proxy(wasi, {
    get: (all, name: string) => all[name] ?? (() => NOT_SUPPORTED),
  });
  const imports: WebAssembly.Imports = {};
  for (const { module: from } of WebAssembly.Module.imports(module)) {
    if (from === "wasi_snapshot_preview1") imports[from] = provided as WebAssembly.ModuleImports;
  }
  const finish = (error?: string) => {
    const size = output.reduce((sum, part) => sum + part.length, 0);
    const body = new Uint8Array(size);
    let at = 0;
    for (const part of output) {
      body.set(part, at);
      at += part.length;
    }
    parentPort.postMessage({ body, errors, error });
  };
  try {
    const instance = new WebAssembly.Instance(module, imports);
    memory = instance.exports.memory as WebAssembly.Memory;
    (instance.exports._start as () => void)();
    finish();
  } catch (error) {
    if (error instanceof Exit)
      finish(error.code === 0 ? undefined : `It ended with code ${error.code}.`);
    else finish(error instanceof Error ? error.message : String(error));
  }
}

const compiled = new Map<string, Promise<WebAssembly.Module>>();

/** Compiling is the slow part, so modules are kept by their content hash. */
export function compileHandler(
  hash: string,
  limits: HandlerLimits,
  read: () => Promise<Uint8Array>,
): Promise<WebAssembly.Module> {
  const key = `${hash} ${limits.memoryMb}`;
  const known = compiled.get(key);
  if (known) return known;
  const compiling = read().then((wasm) =>
    WebAssembly.compile(limitMemory(wasm, limits.memoryMb) as Uint8Array<ArrayBuffer>),
  );
  compiled.set(key, compiling);
  compiling.catch(() => compiled.delete(key));
  if (compiled.size > 20) compiled.delete(compiled.keys().next().value ?? "");
  return compiling;
}

interface Result {
  body: Uint8Array;
  errors: string;
  error?: string;
}

/** Runs one request. The handler gets JSON on stdin and answers on stdout. */
export async function runHandler(
  name: string,
  module: WebAssembly.Module,
  limits: HandlerLimits,
  request: Request,
  variables: Record<string, string | undefined>,
): Promise<Response> {
  const body = await request.text();
  if (body.length > MAX_REQUEST_BYTES) {
    throw new GatewayError(413, "too-large", "The request is larger than 1 MB.");
  }
  const url = new URL(request.url);
  const input = new TextEncoder().encode(
    JSON.stringify({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(
        // The developer cookie is for the gateway only.
        [...request.headers].filter(([header]) => !header.startsWith("x-patchship-")),
      ),
      body,
    }),
  );
  const env = Object.fromEntries(
    limits.env.flatMap((key) => (variables[key] === undefined ? [] : [[key, variables[key]]])),
  );
  const worker = new Worker(`(${runner.toString()})()`, {
    eval: true,
    env: {},
    workerData: { module, input, env, maxBytes: MAX_RESPONSE_BYTES },
  });
  let timer: NodeJS.Timeout | undefined;
  const result = await new Promise<Result>((done) => {
    const failed = (error: string) => done({ body: new Uint8Array(), errors: "", error });
    timer = setTimeout(
      () => failed(`It took longer than ${limits.timeoutMs} ms.`),
      limits.timeoutMs,
    );
    worker.once("message", done);
    worker.once("error", (error: Error) => failed(error.message));
  });
  clearTimeout(timer);
  void worker.terminate();
  if (result.errors) console.error(`patchship: handler ${name}: ${result.errors.trim()}`);
  if (result.error) {
    console.error(`patchship: handler ${name} failed: ${result.error}`);
    return Response.json({ error: "handler-failed" }, { status: 500 });
  }
  return toResponse(name, new TextDecoder().decode(result.body));
}

function toResponse(name: string, text: string): Response {
  try {
    const { status = 200, headers = {}, body = "" } = JSON.parse(text);
    const isText = typeof body === "string";
    const response = new Response(isText ? body : JSON.stringify(body), { status, headers });
    if (!isText && !("content-type" in headers)) {
      response.headers.set("content-type", "application/json");
    }
    return response;
  } catch {
    console.error(`patchship: handler ${name} did not answer with valid JSON.`);
    return Response.json({ error: "handler-failed" }, { status: 500 });
  }
}
