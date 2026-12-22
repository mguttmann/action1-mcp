// Bad action params fail before any POST, end to end: MCP client, server,
// real Action1 client, stubbed fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "@modelcontextprotocol/client";

const ORG = "00000000-0000-0000-0000-000000000001";
const EP = "aaaa1111-2222-3333-4444-555555555555";
const PKG = "CrowdStrike_Falcon_Sensor_1787097061145";
const VERSION_ID = "7.39.21108_1787098706695";
const VERSION_TEXT = "7.39.21108.0";
const BASE = {
  ACTION1_BASE_URL: "https://app.eu.action1.test/api/3.0",
  ACTION1_CLIENT_ID: "client-id-test",
  ACTION1_CLIENT_SECRET: "client-secret-test",
  ACTION1_ORG_ID: ORG,
  ACTION1_ALLOW_DESTRUCTIVE: "true",
};

let saved: NodeJS.ProcessEnv;
let open: { client: Client; close: () => Promise<void> } | undefined;

beforeEach(() => {
  saved = { ...process.env };
  Object.assign(process.env, BASE);
  vi.resetModules();
});

afterEach(async () => {
  await open?.close();
  open = undefined;
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function connect(): Promise<Client> {
  const { resetConfigCache } = await import("../../src/config.js");
  resetConfigCache();
  const { buildServer } = await import("../../src/server.js");
  const { Client } = await import("@modelcontextprotocol/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/server");
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const built = buildServer();
  await built.server.connect(serverTx);
  const client = new Client({ name: "action-params-test", version: "0.0.0" });
  await client.connect(clientTx);
  open = {
    client,
    close: async () => {
      await client.close();
      await built.server.close();
    },
  };
  return client;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Stub Action1: token, one repository package, one Windows endpoint, and instance creation. */
function upstream(repoStatus = 200): string[] {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/oauth2/token")) return json({ access_token: "tkn", expires_in: 3600 });
      const method = init.method ?? "GET";
      const path = new URL(url).pathname;
      calls.push(`${method} ${path}`);
      if (path.endsWith(`/software-repository/${ORG}/Deleted_Package_1`)) {
        // Measured 2026-11-10: a package no longer in the repository answers
        // 200 with an empty text/html body.
        return new Response("", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=UTF-8" },
        });
      }
      if (path.endsWith(`/software-repository/${ORG}/${PKG}`)) {
        if (repoStatus !== 200) return json({ error: "refused" }, repoStatus);
        return json({ id: PKG, versions: [{ id: VERSION_ID, version: VERSION_TEXT }] });
      }
      if (path.endsWith(`/endpoints/managed/${ORG}/${EP}`)) {
        return json({ id: EP, name: "host", OS: "Windows 11", status: "Connected" });
      }
      if (method === "POST") return json({ id: "instance-1" });
      return json({ error: "no route" }, 404);
    }),
  );
  return calls;
}

function textOf(r: { content?: unknown }): string {
  return (r.content as { text?: string }[] | undefined)?.[0]?.text ?? "";
}

const deployParams = (version: string) => ({
  display_summary: "CrowdStrike",
  packages: [{ [PKG]: version }],
  reboot_options: { auto_reboot: "no" },
});

const posts = (calls: string[]) => calls.filter((c) => c.startsWith("POST "));

describe("action params are checked before the guard", () => {
  it("action1_deploy_package: a version id fails in the dry run and names the version text", async () => {
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_deploy_package",
      arguments: { endpoint_id: EP, params: deployParams(VERSION_ID) },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain(`version string is "${VERSION_TEXT}"`);
    expect(posts(calls)).toEqual([]);
  });

  it("action1_deploy_package: a version id fails with confirm YES too, and nothing is posted", async () => {
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_deploy_package",
      arguments: {
        endpoint_id: EP,
        params: deployParams(VERSION_ID),
        dry_run: false,
        confirm: "YES",
      },
    });
    expect(r.isError).toBe(true);
    expect(posts(calls)).toEqual([]);
  });

  it("action1_deploy_package: the version text passes the dry run", async () => {
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_deploy_package",
      arguments: { endpoint_id: EP, params: deployParams(VERSION_TEXT) },
    });
    expect(r.isError ?? false).toBe(false);
    expect(textOf(r)).toContain("dry_run");
    expect(posts(calls)).toEqual([]);
  });

  it("action1_execute_and_wait template mode: a version id fails before any POST", async () => {
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_execute_and_wait",
      arguments: {
        endpoint_id: EP,
        mode: "template",
        template_id: "deploy_package",
        params: deployParams(VERSION_ID),
        skip_connectivity_check: true,
        dry_run: false,
        confirm: "YES",
      },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("version ID");
    expect(posts(calls)).toEqual([]);
  });

  it('action1_create_automation_instance: run_script_params "" fails in the dry run', async () => {
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_create_automation_instance",
      arguments: {
        body: {
          name: "Run Script: SentinelOne - Uninstall",
          retry_minutes: "1440",
          endpoints: [{ id: EP, type: "Endpoint" }],
          actions: [
            {
              template_id: "run_script",
              name: "Run Script",
              params: {
                run_script_id: "SentinelOne___Uninstall_1787626092390",
                run_script_params: "",
              },
            },
          ],
        },
      },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/run_script_params must be a list/);
    expect(posts(calls)).toEqual([]);
  });

  it("action1_create_automation_instance: run_script_params [] passes the dry run", async () => {
    upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_create_automation_instance",
      arguments: {
        body: {
          name: "Run Script: SentinelOne - Uninstall",
          retry_minutes: "1440",
          endpoints: [{ id: EP, type: "Endpoint" }],
          actions: [
            {
              template_id: "run_script",
              name: "Run Script",
              params: {
                run_script_id: "SentinelOne___Uninstall_1787626092390",
                run_script_params: [],
              },
            },
          ],
        },
      },
    });
    expect(r.isError ?? false).toBe(false);
  });

  it("a deleted package (200, empty text/html) is reported as not found through the real client", async () => {
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_deploy_package",
      arguments: {
        endpoint_id: EP,
        params: {
          display_summary: "x",
          packages: [{ Deleted_Package_1: "1" }],
          reboot_options: { auto_reboot: "no" },
        },
      },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Deleted_Package_1.*not found in the software repository/s);
    expect(posts(calls)).toEqual([]);
  });

  it("action1_create_automation_schedule: a version id fails in the dry run", async () => {
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_create_automation_schedule",
      arguments: {
        body: {
          name: "Weekly CrowdStrike",
          settings: "ENABLED EVERY:360 AT:08-32-00 DATE:2026-11-11",
          retry_minutes: "1440",
          endpoints: [{ id: EP, type: "Endpoint" }],
          actions: [
            {
              template_id: "deploy_package",
              name: "Deploy Software",
              params: deployParams(VERSION_ID),
            },
          ],
        },
      },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain(`version string is "${VERSION_TEXT}"`);
    expect(posts(calls)).toEqual([]);
  });

  it("action1_update_automation: a PATCH that sends bad actions fails in the dry run", async () => {
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_update_automation",
      arguments: {
        automation_id: "sched-1",
        body: {
          actions: [
            {
              template_id: "run_script",
              name: "Run Script",
              params: {
                run_script_id: "SentinelOne___Uninstall_1787626092390",
                run_script_params: "",
              },
            },
          ],
        },
      },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/run_script_params must be a list/);
    expect(calls.filter((c) => c.startsWith("PATCH "))).toEqual([]);
  });

  it("action1_raw_request: a POST to automation instances with bad params fails in the dry run", async () => {
    process.env.ACTION1_ALLOW_ACCOUNT_OPS = "true";
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_raw_request",
      arguments: {
        method: "POST",
        path: `/automations/instances/${ORG}`,
        body: {
          name: "Run Script",
          retry_minutes: "1440",
          endpoints: [{ id: EP, type: "Endpoint" }],
          actions: [
            {
              template_id: "run_script",
              name: "Run Script",
              params: {
                run_script_id: "SentinelOne___Uninstall_1787626092390",
                run_script_params: "",
              },
            },
          ],
        },
      },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/run_script_params must be a list/);
    expect(posts(calls)).toEqual([]);
  });

  it("action1_uninstall_program: params without packages fail in the dry run", async () => {
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_uninstall_program",
      arguments: { endpoint_id: EP, params: { program: "AnyDesk" } },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/packages must be a non-empty list/);
    expect(posts(calls)).toEqual([]);
  });

  const rawDeploy = (org: string, version: string) => ({
    method: "POST",
    path: `/automations/instances/${org}`,
    body: { actions: [{ template_id: "deploy_package", params: deployParams(version) }] },
  });

  it("action1_raw_request: a version ID is rejected with the version string", async () => {
    const calls = upstream();
    const client = await connect();
    const r = await client.callTool({
      name: "action1_raw_request",
      arguments: rawDeploy(ORG, VERSION_ID),
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain(`version string is "${VERSION_TEXT}"`);
    expect(posts(calls)).toEqual([]);
  });

  it("no repository read happens for an organization outside the allowlist", async () => {
    process.env.ACTION1_ALLOWED_ORG_IDS = ORG;
    const calls = upstream();
    const client = await connect();
    const other = "00000000-0000-0000-0000-0000000000ff";
    const attempts = [
      { name: "action1_raw_request", arguments: rawDeploy(other, VERSION_TEXT) },
      {
        name: "action1_deploy_package",
        arguments: { org_id: other, endpoint_id: EP, params: deployParams(VERSION_TEXT) },
      },
      {
        name: "action1_raw_request",
        arguments: {
          ...rawDeploy(ORG, VERSION_TEXT),
          body: { ...rawDeploy(ORG, VERSION_TEXT).body, organization_id: other },
        },
      },
    ];
    for (const call of attempts) {
      const r = await client.callTool(call);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("ACTION1_ALLOWED_ORG_IDS");
    }
    expect(calls).toEqual([]);
  });
});

describe("a repository that cannot be read does not block a deploy", () => {
  const NOTE = /could not be verified.*HTTP 403/s;
  const allText = (r: { content?: unknown }): string =>
    (r.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
  const execute = { dry_run: false, confirm: "YES" };
  const instanceBody = {
    name: "Deploy",
    retry_minutes: "1440",
    endpoints: [{ id: EP, type: "Endpoint" }],
    actions: [
      { template_id: "deploy_package", name: "Deploy", params: deployParams(VERSION_TEXT) },
    ],
  };
  const CALLS: [string, Record<string, unknown>][] = [
    ["action1_deploy_package", { endpoint_id: EP, params: deployParams(VERSION_TEXT) }],
    ["action1_create_automation_instance", { body: instanceBody }],
    [
      "action1_raw_request",
      { method: "POST", path: `/automations/instances/${ORG}`, body: instanceBody },
    ],
  ];

  it.each(CALLS)("%s: the preview and the result carry the note", async (name, args) => {
    process.env.ACTION1_ALLOW_ACCOUNT_OPS = "true";
    const calls = upstream(403);
    const client = await connect();
    const preview = await client.callTool({ name, arguments: args });
    expect(preview.isError ?? false).toBe(false);
    expect(allText(preview)).toMatch(NOTE);
    expect((preview.structuredContent as { version_check: string }).version_check).toMatch(NOTE);
    expect(posts(calls)).toEqual([]);
    const result = await client.callTool({ name, arguments: { ...args, ...execute } });
    expect(result.isError ?? false).toBe(false);
    expect(allText(result)).toMatch(NOTE);
    expect(posts(calls)).toHaveLength(1);
  });

  it("action1_execute_and_wait: the preview carries the note", async () => {
    upstream(403);
    const client = await connect();
    const r = await client.callTool({
      name: "action1_execute_and_wait",
      arguments: {
        endpoint_id: EP,
        mode: "template",
        template_id: "deploy_package",
        params: deployParams(VERSION_TEXT),
        skip_connectivity_check: true,
      },
    });
    expect(r.isError ?? false).toBe(false);
    expect(allText(r)).toMatch(NOTE);
  });

  it("a version ID is still rejected, without the stripped prefix as the answer", async () => {
    const calls = upstream(403);
    const client = await connect();
    const r = await client.callTool({
      name: "action1_deploy_package",
      arguments: { endpoint_id: EP, params: deployParams(VERSION_ID), ...execute },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/version ID.*`version` field/s);
    expect(textOf(r).replaceAll(VERSION_ID, "")).not.toContain("7.39.21108");
    expect(posts(calls)).toEqual([]);
  });
});

describe("generated create tool: 400 'automation instance ... not found' after creating", () => {
  const RUN_ID = "Run_Script_test_1794871237344_2026-11-16_23-20-37";

  function upstreamCreated400(runExists: boolean): string[] {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        if (url.endsWith("/oauth2/token")) return json({ access_token: "tkn", expires_in: 3600 });
        const method = init.method ?? "GET";
        const path = new URL(url).pathname;
        calls.push(`${method} ${path}`);
        if (method === "POST" && path.endsWith(`/automations/instances/${ORG}`)) {
          return json(
            { status: 400, developer_message: `automation instance with id=${RUN_ID} not found` },
            400,
          );
        }
        if (method === "GET" && path.endsWith(`/automations/instances/${ORG}/${RUN_ID}`)) {
          return runExists
            ? json({ id: RUN_ID, type: "AutomationInstance", status: "Running" })
            : json({ status: 404, developer_message: "not found" }, 404);
        }
        return json({ error: "no route" }, 404);
      }),
    );
    return calls;
  }

  const args = {
    dry_run: false,
    confirm: "YES",
    body: {
      name: "Run Script: test",
      retry_minutes: "1440",
      endpoints: [{ id: EP, type: "Endpoint" }],
      actions: [
        {
          template_id: "run_script",
          name: "Run Script",
          params: { run_script_id: "Some_Script_1", run_script_params: [] },
        },
      ],
    },
  };

  it("reports the run it names when the read-back finds it, and posts once", async () => {
    const calls = upstreamCreated400(true);
    const client = await connect();
    const r = await client.callTool({
      name: "action1_create_automation_instance",
      arguments: args,
    });
    expect(r.isError ?? false).toBe(false);
    expect(textOf(r)).toContain(RUN_ID);
    expect(textOf(r)).toMatch(/HTTP 400/);
    expect(calls.filter((c) => c.startsWith("POST ")).length).toBe(1);
  });

  it("does not read back after a stop POST answered with that 400", async () => {
    const calls = upstreamCreated400(true);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        if (url.endsWith("/oauth2/token")) return json({ access_token: "tkn", expires_in: 3600 });
        const method = init.method ?? "GET";
        const path = new URL(url).pathname;
        calls.push(`${method} ${path}`);
        if (method === "POST" && path.endsWith(`/automations/instances/${ORG}/${RUN_ID}/stop`)) {
          return json(
            { status: 400, developer_message: `automation instance with id=${RUN_ID} not found` },
            400,
          );
        }
        return json({ id: RUN_ID, status: "Running" });
      }),
    );
    const client = await connect();
    const r = await client.callTool({
      name: "action1_stop_instance",
      arguments: { instance_id: RUN_ID, dry_run: false, confirm: "YES" },
    });
    expect(r.isError).toBe(true);
    expect(calls.filter((c) => c.startsWith("GET "))).toEqual([]);
  });

  it("says the run may have started when the read-back does not find it, and posts once", async () => {
    const calls = upstreamCreated400(false);
    const client = await connect();
    const r = await client.callTool({
      name: "action1_create_automation_instance",
      arguments: args,
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/HTTP 400/);
    expect(textOf(r)).toMatch(/may have started/i);
    expect(calls.filter((c) => c.startsWith("POST ")).length).toBe(1);
  });
});
