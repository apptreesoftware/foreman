import { describe, expect, it } from "vitest";
import {
  endpointClashes,
  isInside,
  parseCwd,
  parseListenerPids,
  type TunnelAnswer,
  tunnelVerdict,
} from "./endpoint.ts";

const URL = "https://app.example.dev";
const OFFLINE = { header: "X-Tunnel-Error", value: "OFFLINE_3200" };

describe("tunnelVerdict", () => {
  it("passes any answer from an application, whatever its status", () => {
    // Captured 2026-12-09 from a live tunnel with an application behind it.
    const app: TunnelAnswer = {
      kind: "response",
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8", "x-powered-by": "Express" },
    };
    expect(tunnelVerdict(URL, app, OFFLINE)).toBeNull();
    expect(tunnelVerdict(URL, { kind: "response", status: 502, headers: {} }, OFFLINE)).toBeNull();
  });
  it("fails the provider's offline answer, matching the header name without regard to case", () => {
    // Captured 2026-12-09 from an address with no tunnel behind it; the header name and value
    // are the provider's and are configured, never hardcoded.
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
  it("names both instances for a shared port and for a shared URL, ignoring case and a trailing slash", () => {
    expect(
      endpointClashes(mine, [
        { name: "b", endpoint: { url: "https://b.example.dev", port: 3101 } },
        { name: "c", endpoint: { url: "HTTPS://A.example.dev", port: 3103 } },
      ]),
    ).toEqual([
      "instances a and b both declare endpoint port 3101",
      "instances a and c both declare endpoint URL https://a.example.dev",
    ]);
  });
  it("is empty when this instance declares none", () => {
    expect(
      endpointClashes({ name: "a", endpoint: undefined }, [
        { name: "b", endpoint: { url: "https://b.example.dev", port: 3101 } },
      ]),
    ).toEqual([]);
  });
});
