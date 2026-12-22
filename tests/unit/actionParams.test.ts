import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  ActionParamsError,
  checkActionParams,
  orgIdFromActionPath,
} from "../../src/tools/actionParams.js";
import { Action1ApiError, Action1TimeoutError } from "../../src/client/errors.js";
import { buildMacOsBashPayload } from "../../src/payloads/macOsBash.js";
import { buildWindowsPowerShellPayload } from "../../src/payloads/windowsPowerShell.js";
import type { Action1Client } from "../../src/client/action1Client.js";

const ORG = "11111111-1111-1111-1111-111111111111";
const PKG = "CrowdStrike_Falcon_Sensor_1787097061145";

function repoClient(packages: Record<string, { id: string; version: string }[]>): {
  client: Action1Client;
  request: ReturnType<typeof vi.fn>;
} {
  const request = vi.fn(async (path: string) => {
    const m = /^\/software-repository\/[^/]+\/([^/?]+)$/.exec(path);
    const id = m ? decodeURIComponent(m[1]!) : "";
    if (!(id in packages)) {
      throw new Action1ApiError({ status: 404, url: "https://x" + path, method: "GET", body: "" });
    }
    return { id, versions: packages[id] };
  });
  return { client: { request } as unknown as Action1Client, request };
}

const REPO = { [PKG]: [{ id: "7.39.21108_1787098706695", version: "7.39.21108.0" }] };

function deployAction(version: unknown): unknown {
  return {
    template_id: "deploy_package",
    name: "Deploy Software",
    params: {
      display_summary: "CrowdStrike",
      packages: [{ [PKG]: version }],
      reboot_options: { auto_reboot: "no" },
    },
  };
}

function libraryScriptAction(runScriptParams: unknown): unknown {
  return {
    template_id: "run_script",
    name: "Run Script",
    params: {
      run_script_id: "SentinelOne___Uninstall_1787626092390",
      run_script_params: runScriptParams,
    },
  };
}

// Pre-flight check of action params. The cases come from two live
// failures: a version ID sent as the version, and run_script_params "".

describe("checkActionParams: deploy_package", () => {
  it("accepts the version text from the software repository", async () => {
    const { client, request } = repoClient(REPO);
    await expect(checkActionParams(client, ORG, [deployAction("7.39.21108.0")])).resolves.toEqual(
      [],
    );
    expect(request).toHaveBeenCalledWith(
      `/software-repository/${ORG}/${PKG}`,
      expect.objectContaining({ query: { fields: "versions" } }),
    );
  });

  it("rejects a version id and names the version text to send instead", async () => {
    const { client } = repoClient(REPO);
    await expect(
      checkActionParams(client, ORG, [deployAction("7.39.21108_1787098706695")]),
    ).rejects.toThrow(/version ID.*"7\.39\.21108\.0"/s);
  });

  it("rejects a version the package does not have and lists the ones it has", async () => {
    const { client } = repoClient(REPO);
    await expect(checkActionParams(client, ORG, [deployAction("9.9.9")])).rejects.toThrow(
      /9\.9\.9.*7\.39\.21108\.0/s,
    );
  });

  it("rejects a package id the repository does not have", async () => {
    const { client } = repoClient({});
    await expect(checkActionParams(client, ORG, [deployAction("7.39.21108.0")])).rejects.toThrow(
      /not found in the software repository/,
    );
  });

  it("rejects a non-string version", async () => {
    const { client, request } = repoClient(REPO);
    await expect(checkActionParams(client, ORG, [deployAction(7)])).rejects.toThrow(/string/);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects missing or empty packages, display_summary and reboot_options", async () => {
    const { client } = repoClient(REPO);
    const bad = { template_id: "deploy_package", name: "x", params: { packages: [] } };
    await expect(checkActionParams(client, ORG, [bad])).rejects.toThrow(
      /packages.*display_summary.*reboot_options/s,
    );
  });
});

describe("checkActionParams: deleted package", () => {
  // Measured 2026-11-10: for a package no longer in the repository Action1
  // answers HTTP 200 with an empty text/html body, not 404. The client
  // returns that body as a string.
  it("treats an empty non-JSON answer as package not found", async () => {
    const client = { request: vi.fn(async () => "") } as unknown as Action1Client;
    await expect(checkActionParams(client, ORG, [deployAction("7.39.21108.0")])).rejects.toThrow(
      /not found in the software repository/,
    );
  });
});

describe("checkActionParams: repository read failures", () => {
  const VERSION_ID = "7.39.21108_1787098706695";
  const status = (code: number) =>
    vi.fn(async () => {
      throw new Action1ApiError({ status: code, url: "https://x/y", method: "GET", body: "" });
    });
  const FAILURES: [string, ReturnType<typeof vi.fn>, RegExp][] = [
    ["HTTP 403", status(403), /HTTP 403/],
    ["HTTP 503", status(503), /HTTP 503/],
    ["a timeout", vi.fn().mockRejectedValue(new Action1TimeoutError("t")), /Action1TimeoutError/],
    ["a non-JSON answer", vi.fn(async () => "<html>maintenance</html>"), /not a package record/],
    ["an answer without versions", vi.fn(async () => ({ id: PKG })), /no versions list/],
  ];

  it.each(FAILURES)("%s does not block a deploy, but adds a note", async (_n, request, reason) => {
    const client = { request } as unknown as Action1Client;
    const notes = await checkActionParams(client, ORG, [deployAction("7.39.21108.0")]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/could not be verified/);
    expect(notes[0]).toContain(PKG);
    expect(notes[0]).toMatch(reason);
  });

  it.each(FAILURES)("%s still rejects a version ID, without guessing", async (_n, request) => {
    const client = { request } as unknown as Action1Client;
    const err = await checkActionParams(client, ORG, [deployAction(VERSION_ID)]).catch(
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(ActionParamsError);
    const text = (err as Error).message;
    expect(text).toMatch(/version ID/);
    expect(text).toMatch(/`version` field/);
    // The ID without its timestamp is not the version (7.39.21108.0).
    expect(text.replaceAll(VERSION_ID, "")).not.toContain("7.39.21108");
  });

  it("does not retry the read, so a failing repository delays a deploy by one request", async () => {
    const { client, request } = repoClient(REPO);
    await checkActionParams(client, ORG, [deployAction("7.39.21108.0")]);
    expect(request).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ retry: false }),
    );
  });

  it("re-throws a cancellation instead of falling back", async () => {
    const controller = new AbortController();
    const abortError = new DOMException("Aborted", "AbortError");
    const client = {
      request: vi.fn(async () => {
        controller.abort();
        throw abortError;
      }),
    } as unknown as Action1Client;
    await expect(
      checkActionParams(client, ORG, [deployAction("1.0")], controller.signal),
    ).rejects.toBe(abortError);
  });

  it("passes the caller's abort signal to the version read", async () => {
    const { client, request } = repoClient(REPO);
    const signal = new AbortController().signal;
    await checkActionParams(client, ORG, [deployAction("7.39.21108.0")], signal);
    expect(request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal }));
  });

  it("reads a package listed twice only once", async () => {
    const { client, request } = repoClient(REPO);
    const twice = {
      template_id: "deploy_package",
      name: "Deploy Software",
      params: {
        display_summary: "CrowdStrike",
        packages: [{ [PKG]: "7.39.21108.0" }, { [PKG]: "7.39.21108.0" }],
        reboot_options: { auto_reboot: "no" },
      },
    };
    await expect(checkActionParams(client, ORG, [twice])).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("collects the problems of every action in one error", async () => {
    const { client } = repoClient(REPO);
    await expect(
      checkActionParams(client, ORG, [
        deployAction("7.39.21108_1787098706695"),
        libraryScriptAction(""),
      ]),
    ).rejects.toThrow(/actions\[0\].*version ID.*actions\[1\].*run_script_params/s);
  });
});

describe("checkActionParams: deploy_update", () => {
  const update = (...packages: unknown[]) => ({
    template_id: "deploy_update",
    name: "Deploy Update",
    params: { scope: "Specified", packages },
  });

  it("passes Latest and normal versions without a read, other scopes too", async () => {
    const { client, request } = repoClient({});
    await expect(
      checkActionParams(client, ORG, [
        update({ a: "Latest" }, { b: "126.0.6478.115" }, { c: "" }, { d: "1_123456789012" }),
        { template_id: "deploy_update", name: "u", params: { scope: "All" } },
        { template_id: "deploy_update", name: "u" },
      ]),
    ).resolves.toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects a version ID and names the real version from the repository", async () => {
    const { client, request } = repoClient(REPO);
    await expect(
      checkActionParams(client, ORG, [
        update({ a: "Latest" }, { [PKG]: "7.39.21108_1787098706695" }),
      ]),
    ).rejects.toThrow(/version ID.*"7\.39\.21108\.0"/s);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rejects a version ID of a package that is not in the repository", async () => {
    const { client } = repoClient({});
    await expect(
      checkActionParams(client, ORG, [update({ other: "1.7_1797267560685" })]),
    ).rejects.toThrow(/version ID.*`version` field/s);
  });
});

describe("checkActionParams: run_script", () => {
  it("accepts a library script with run_script_params []", async () => {
    const { client } = repoClient({});
    await expect(checkActionParams(client, ORG, [libraryScriptAction([])])).resolves.toEqual([]);
  });

  it('rejects run_script_params "" and says it must be a list', async () => {
    const { client } = repoClient({});
    await expect(checkActionParams(client, ORG, [libraryScriptAction("")])).rejects.toThrow(
      /run_script_params.*list/s,
    );
  });

  it("never echoes the run_script_params value, only its type", async () => {
    const { client } = repoClient({});
    const err = await checkActionParams(client, ORG, [
      libraryScriptAction({ api_key: "sk-SECRET-VALUE" }),
    ]).then(
      () => new Error("not rejected"),
      (e: unknown) => e as Error,
    );
    expect(err.message).toContain("got an object");
    expect(err.message).not.toContain("sk-SECRET-VALUE");
  });

  it("rejects a missing run_script_params", async () => {
    const { client } = repoClient({});
    await expect(checkActionParams(client, ORG, [libraryScriptAction(undefined)])).rejects.toThrow(
      /run_script_params/,
    );
  });

  it("rejects a run_script action with neither run_script_id nor run_script_text", async () => {
    const { client } = repoClient({});
    const bad = { template_id: "run_script", name: "x", params: { run_script_params: [] } };
    await expect(checkActionParams(client, ORG, [bad])).rejects.toThrow(
      /run_script_id.*run_script_text/s,
    );
  });
});

describe("checkActionParams: uninstall_program", () => {
  it("accepts name: entries with a '*' version", async () => {
    const { client } = repoClient({});
    const ok = {
      template_id: "uninstall_program",
      name: "Uninstall",
      params: {
        display_summary: "PDQ",
        packages: [{ "name:PDQConnectAgent.msi": "*" }],
        reboot_options: { auto_reboot: "no" },
      },
    };
    await expect(checkActionParams(client, ORG, [ok])).resolves.toEqual([]);
  });

  it("rejects a non-string version", async () => {
    const { client } = repoClient({});
    const bad = {
      template_id: "uninstall_program",
      name: "Uninstall",
      params: {
        display_summary: "PDQ",
        packages: [{ "name:PDQConnectAgent.msi": ["*"] }],
        reboot_options: { auto_reboot: "no" },
      },
    };
    await expect(checkActionParams(client, ORG, [bad])).rejects.toThrow(/string/);
  });
});

describe("checkActionParams: payloads of the tools' own builders and the spec examples", () => {
  it("passes the Windows and macOS script payloads", async () => {
    const { client, request } = repoClient({});
    const input = { endpointId: "e", scriptText: "x" };
    for (const payload of [buildWindowsPowerShellPayload(input), buildMacOsBashPayload(input)]) {
      await expect(checkActionParams(client, ORG, payload.actions)).resolves.toEqual([]);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("passes every automation instance and schedule example of the pinned spec", async () => {
    const spec = JSON.parse(
      readFileSync(new URL("../../src/codegen/spec/openapi.json", import.meta.url), "utf8"),
    ) as { components: { examples: Record<string, { value?: { actions?: Action[] } }> } };
    type Action = { template_id?: string; params?: { packages?: Record<string, string>[] } };
    const examples = Object.entries(spec.components.examples).filter(([name]) =>
      /^(instance|schedule)_/.test(name),
    );
    expect(examples.length).toBeGreaterThan(10);
    for (const [name, example] of examples) {
      const actions = example.value?.actions;
      const repo: Record<string, { id: string; version: string }[]> = {};
      for (const entry of actions?.flatMap((a) => a.params?.packages ?? []) ?? []) {
        for (const [id, version] of Object.entries(entry)) repo[id] = [{ id: "x", version }];
      }
      await expect(checkActionParams(repoClient(repo).client, ORG, actions), name).resolves.toEqual(
        [],
      );
    }
  });
});

describe("checkActionParams: other actions", () => {
  it("leaves templates it does not check alone and ignores a non-array", async () => {
    const { client, request } = repoClient({});
    await expect(
      checkActionParams(client, ORG, [{ template_id: "reboot", name: "r", params: {} }]),
    ).resolves.toEqual([]);
    await expect(checkActionParams(client, ORG, undefined)).resolves.toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("orgIdFromActionPath", () => {
  it("reads the org from the action create paths only", () => {
    expect(orgIdFromActionPath(`/policies/instances/${ORG}`)).toBe(ORG);
    expect(orgIdFromActionPath(`/automations/instances/${ORG}`)).toBe(ORG);
    expect(orgIdFromActionPath(`/automations/schedules/${ORG}`)).toBe(ORG);
    expect(orgIdFromActionPath(`/automations/schedules/${ORG}/abc`)).toBe(ORG);
    expect(orgIdFromActionPath(`/endpoints/managed/${ORG}`)).toBeUndefined();
  });

  it("matches percent-encoded and mixed-case spellings of the action paths", () => {
    expect(orgIdFromActionPath(`/%61utomations/instances/${ORG}`)).toBe(ORG);
    expect(orgIdFromActionPath(`/Automations/Instances/${ORG}`)).toBe(ORG);
    expect(orgIdFromActionPath(`/POLICIES/instances/${ORG}?x=1`)).toBe(ORG);
  });
});
