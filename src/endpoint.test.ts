import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkEndpoint,
  clashCheck,
  type EndpointDeps,
  endpointClashes,
  isInside,
  otherEndpoints,
  parseCwd,
  parseListenerPids,
  realTunnelFetch,
  type TunnelAnswer,
  tunnelVerdict,
} from "./endpoint.ts";
import type { Endpoint } from "./repo-config.ts";

const URL = "https://app.example.dev";
const OFFLINE = { header: "X-Tunnel-Error", value: "OFFLINE_3200" };

describe("tunnelVerdict", () => {
  it("passes any answer from an application, whatever its status", () => {
    // The shape (the status, which headers are present) is from a real response of a tunnel with
    // an application behind it.
    const app: TunnelAnswer = {
      kind: "response",
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8", "x-powered-by": "Express" },
    };
    expect(tunnelVerdict(URL, app, OFFLINE)).toBeNull();
    expect(tunnelVerdict(URL, { kind: "response", status: 502, headers: {} }, OFFLINE)).toBeNull();
  });
  it("fails the provider's offline answer, matching the header name without regard to case", () => {
    // The shape (the status, which headers are present) is from a real response of an address
    // with no tunnel behind it. The provider's header name and value are replaced by
    // placeholders, because the source names no product; the real ones come from the config.
    const offline: TunnelAnswer = {
      kind: "response",
      status: 404,
      headers: { "content-type": "text/html", "x-tunnel-error": "OFFLINE_3200" },
    };
    expect(tunnelVerdict(URL, offline, OFFLINE)).toBe(
      "tunnel offline: https://app.example.dev (X-Tunnel-Error: OFFLINE_3200)",
    );
  });
  it("cannot tell an offline address from an application's 404 without a configured marker", () => {
    const offline: TunnelAnswer = {
      kind: "response",
      status: 404,
      headers: { "x-tunnel-error": "OFFLINE_3200" },
    };
    expect(tunnelVerdict(URL, offline, undefined)).toBeNull();
  });
  it("fails a connection that never answered", () => {
    expect(tunnelVerdict(URL, { kind: "error", message: "getaddrinfo ENOTFOUND" }, OFFLINE)).toBe(
      "tunnel offline: https://app.example.dev (getaddrinfo ENOTFOUND)",
    );
  });
});

describe("lsof parsers", () => {
  it("reads listener pids from -Fp output, each once", () => {
    expect(parseListenerPids("p4021\nf23\np4021\nf24\np977\nf8\n")).toEqual([4021, 977]);
    expect(parseListenerPids("")).toEqual([]);
  });
  it("reads a process's working directory from -Fn output", () => {
    expect(parseCwd("p4021\nfcwd\nn/work/clone/.worktrees/12\n")).toBe("/work/clone/.worktrees/12");
    expect(parseCwd("p4021\n")).toBeNull();
  });
  it("knows a path inside a directory from a sibling that shares its prefix", () => {
    expect(isInside("/work/clone/.worktrees/12", "/work/clone/.worktrees")).toBe(true);
    expect(isInside("/work/clone/.worktrees", "/work/clone/.worktrees")).toBe(true);
    expect(isInside("/work/clone/.worktrees-old/12", "/work/clone/.worktrees")).toBe(false);
    expect(isInside("/work/clone", "/work/clone/.worktrees")).toBe(false);
  });
});

describe("endpointClashes", () => {
  const mine = { name: "a", endpoint: { url: "https://a.example.dev/", port: 3101 } };
  it("is empty when no other instance declares the same URL or port", () => {
    expect(
      endpointClashes(mine, [
        { name: "b", endpoint: { url: "https://b.example.dev", port: 3102 } },
        { name: "c", endpoint: undefined },
      ]),
    ).toEqual([]);
  });
  it("names both instances for a shared port and for a shared host, ignoring case and a trailing slash", () => {
    expect(
      endpointClashes(mine, [
        { name: "b", endpoint: { url: "https://b.example.dev", port: 3101 } },
        { name: "c", endpoint: { url: "HTTPS://A.example.dev", port: 3103 } },
      ]),
    ).toEqual([
      "instances a and b both declare endpoint port 3101",
      "instances a and c both declare endpoint host a.example.dev",
    ]);
  });
  it("treats one host as one address, whatever the path, the scheme or an explicit default port", () => {
    const clash = ["instances a and b both declare endpoint host a.example.dev"];
    for (const url of [
      "https://a.example.dev/x",
      "http://a.example.dev",
      "https://a.example.dev:443/x",
    ])
      expect(endpointClashes(mine, [{ name: "b", endpoint: { url, port: 3102 } }]), url).toEqual(
        clash,
      );
    expect(
      endpointClashes(mine, [
        { name: "b", endpoint: { url: "https://a.example.dev:8443", port: 3102 } },
      ]),
    ).toEqual([]);
  });
  it("compares a URL it cannot parse as written, without regard to case", () => {
    expect(
      endpointClashes({ name: "a", endpoint: { url: "Not A URL", port: 3101 } }, [
        { name: "b", endpoint: { url: "not a url", port: 3102 } },
      ]),
    ).toEqual(["instances a and b both declare endpoint host not a url"]);
  });
  it("is empty when this instance declares none", () => {
    expect(
      endpointClashes({ name: "a", endpoint: undefined }, [
        { name: "b", endpoint: { url: "https://b.example.dev", port: 3101 } },
      ]),
    ).toEqual([]);
  });
});

describe("clashCheck", () => {
  it("is null when nothing clashes, so the real check runs", () => {
    expect(clashCheck([])).toBeNull();
  });
  it("answers every check with the clash text, without probing anything", async () => {
    const check = clashCheck([
      "instances a and b both declare endpoint port 3101",
      "instances a and c both declare endpoint host a.example.dev",
    ]);
    expect(await check?.()).toBe(
      "instances a and b both declare endpoint port 3101; instances a and c both declare endpoint host a.example.dev",
    );
  });
});

describe("checkEndpoint", () => {
  const endpoint: Endpoint = {
    url: URL,
    port: 3101,
    roles: ["builder", "validator"],
    offline: OFFLINE,
  };
  const up: TunnelAnswer = { kind: "response", status: 502, headers: {} };
  /** `listeners` maps a pid on the port to its working directory. */
  const deps = (
    answer: TunnelAnswer,
    listeners: Record<number, string> = {},
    over: Partial<EndpointDeps> = {},
  ) => {
    const ran: string[] = [];
    const d: EndpointDeps = {
      fetch: async (url, timeoutMs) => {
        ran.push(`GET ${url} ${timeoutMs}`);
        return answer;
      },
      exec: async (cmd, args, opts) => {
        ran.push(`${cmd} ${args.join(" ")} timeoutMs=${opts?.timeoutMs}`);
        if (args.includes("-sTCP:LISTEN")) {
          const out = Object.keys(listeners)
            .map((p) => `p${p}\nf9\n`)
            .join("");
          // lsof exits 1 when nothing matches.
          return { code: out ? 0 : 1, stdout: out, stderr: "" };
        }
        const pid = Number(args[args.indexOf("-p") + 1]);
        return { code: 0, stdout: `p${pid}\nfcwd\nn${listeners[pid]}\n`, stderr: "" };
      },
      worktreesDir: "/work/clone/.worktrees",
      ...over,
    };
    return { d, ran };
  };

  it("passes when the tunnel answers and nothing listens on the port", async () => {
    const { d, ran } = deps(up);
    expect(await checkEndpoint(endpoint, d)).toBeNull();
    expect(ran).toEqual([
      "GET https://app.example.dev 5000",
      "lsof -nP -iTCP:3101 -sTCP:LISTEN -Fp timeoutMs=5000",
    ]);
  });
  it("passes when the listener was started from one of this instance's worktrees", async () => {
    const { d, ran } = deps(up, { 4021: "/work/clone/.worktrees/12" });
    expect(await checkEndpoint(endpoint, d)).toBeNull();
    expect(ran).toEqual([
      "GET https://app.example.dev 5000",
      "lsof -nP -iTCP:3101 -sTCP:LISTEN -Fp timeoutMs=5000",
      "lsof -a -p 4021 -d cwd -Fn timeoutMs=5000",
    ]);
  });
  it("knows its own listener when the worktrees directory is reached through a symlink", async () => {
    // lsof reports the canonical path, whatever path the instance was configured with.
    const canonical: Record<string, string> = { "/link/.worktrees": "/real/.worktrees" };
    const asked: string[] = [];
    const over: Partial<EndpointDeps> = {
      worktreesDir: "/link/.worktrees",
      realpath: (p) => {
        asked.push(p);
        return canonical[p] ?? p;
      },
    };
    const { d } = deps(up, { 4021: "/real/.worktrees/12", 4022: "/real/.worktrees/13" }, over);
    expect(await checkEndpoint(endpoint, d)).toBeNull();
    expect(asked).toEqual(["/link/.worktrees"]);
    const foreign = deps(up, { 977: "/real/elsewhere" }, over);
    expect(await checkEndpoint(endpoint, foreign.d)).toBe(
      "port 3101 held by pid 977 (/real/elsewhere)",
    );
  });
  it("falls back to the configured path when the worktrees directory does not exist yet", async () => {
    const { d } = deps(
      up,
      { 4021: "/no/such/dir/.worktrees/12" },
      {
        worktreesDir: "/no/such/dir/.worktrees",
      },
    );
    expect(await checkEndpoint(endpoint, d)).toBeNull();
  });
  it("fails, naming the process and where it runs, when something else holds the port", async () => {
    const { d } = deps(up, { 4021: "/work/clone/.worktrees/12", 977: "/Users/someone/other" });
    expect(await checkEndpoint(endpoint, d)).toBe(
      "port 3101 held by pid 977 (/Users/someone/other)",
    );
  });
  it("fails on an offline tunnel without looking at the port", async () => {
    const { d, ran } = deps({ kind: "error", message: "timed out" }, { 977: "/elsewhere" });
    expect(await checkEndpoint(endpoint, d)).toBe(
      "tunnel offline: https://app.example.dev (timed out)",
    );
    expect(ran).toEqual(["GET https://app.example.dev 5000"]);
  });
});

describe("realTunnelFetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("makes one plain GET, follows no redirect, and carries the status and lowercased headers", async () => {
    const calls: Array<{ url: unknown; init: Record<string, unknown> }> = [];
    let cancelled = false;
    vi.stubGlobal("fetch", async (url: unknown, init: Record<string, unknown>) => {
      calls.push({ url, init });
      return {
        status: 404,
        headers: {
          forEach: (each: (value: string, key: string) => void) => {
            each("OFFLINE_3200", "X-Tunnel-Error");
            each("text/html", "Content-Type");
          },
        },
        body: {
          cancel: async () => {
            cancelled = true;
          },
        },
      };
    });
    expect(await realTunnelFetch(URL, 5_000)).toEqual({
      kind: "response",
      status: 404,
      headers: { "x-tunnel-error": "OFFLINE_3200", "content-type": "text/html" },
    });
    expect(cancelled).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL);
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
    // Nothing else goes out: no credentials, no headers, no body.
    expect(Object.keys(calls[0]?.init ?? {}).sort()).toEqual(["method", "redirect", "signal"]);
  });
  it("names the connection error's code when the request never got an answer", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("getaddrinfo ENOTFOUND app.example.dev"), {
          code: "ENOTFOUND",
        }),
      });
    });
    expect(await realTunnelFetch(URL, 5_000)).toEqual({
      kind: "error",
      message: "fetch failed (ENOTFOUND)",
    });
  });
  it("keeps the bare message when the error has no coded cause", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed", { cause: { code: 42 } });
    });
    expect(await realTunnelFetch(URL, 5_000)).toEqual({ kind: "error", message: "fetch failed" });
  });
  it("says how long it waited when the request timed out", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    expect(await realTunnelFetch(URL, 5_000)).toEqual({
      kind: "error",
      message: "no answer in 5000 ms",
    });
  });
});

describe("otherEndpoints", () => {
  it("reads each other instance's repository config, skipping this one and any it cannot read", () => {
    const configs: Record<string, { endpoint?: { url: string; port: number } } | null> = {
      "/clones/b": { endpoint: { url: "https://b.example.dev", port: 3102 } },
      "/clones/c": {},
      "/clones/d": null,
    };
    const got = otherEndpoints(
      "a",
      [
        { name: "a", repoDir: "/clones/a" },
        { name: "b", repoDir: "/clones/b" },
        { name: "c", repoDir: "/clones/c" },
        { name: "d", repoDir: "/clones/d" },
        { name: "e", repoDir: null },
      ],
      (dir) => configs[dir] ?? null,
    );
    expect(got).toEqual([
      { name: "b", endpoint: { url: "https://b.example.dev", port: 3102 } },
      { name: "c", endpoint: undefined },
    ]);
  });
});
