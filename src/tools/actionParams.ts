/**
 * Pre-flight check of action params, the one place that validates the
 * `actions` of an automation or policy instance or schedule before the
 * destructive guard. Action1's create call accepts params that are wrong
 * for the template and lets the action fail on the endpoint minutes
 * later, so a dry-run preview alone proves nothing.
 *
 * - deploy_package: the spec's required fields, and each version against
 *   the live software repository (one GET per distinct package).
 * - deploy_update: only a value shaped like a repository version ID is
 *   checked; `Latest` and normal versions cause no request.
 * - uninstall_program: the spec's required fields.
 * - run_script: run_script_params is a list, a script id or text exists.
 *
 * A repository version has an `id` such as "7.39.21108_1787098706695"
 * next to its `version` "7.39.21108.0". The templates take the
 * `version`. The ID without its timestamp is not reliably the version,
 * so it is never suggested.
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { Action1Client } from "../client/action1Client.js";
import { Action1ApiError } from "../client/errors.js";
import { assertOrgAllowed } from "../config.js";
import { currentRequestContext } from "../utils/requestContext.js";

/** The params would be accepted by the create call but cannot work. */
export class ActionParamsError extends Error {
  constructor(problems: string[]) {
    super(
      "Action params rejected before sending (nothing was started):\n" +
        problems.map((p) => `  - ${p}`).join("\n"),
    );
    this.name = "ActionParamsError";
  }
}

const VERSION_ID = /^.+_\d{13}$/;
const MAX_LISTED_VERSIONS = 20;
const READ_VERSION_FIELD =
  "Read the version's `version` field (not its `id`) with action1_get_software_repository_package and fields=versions";

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Org id of an action create or update path, undefined for any other
 * path. Segments are compared decoded and case-insensitively, so a
 * free-form raw_request path cannot skip the check by its spelling.
 */
export function orgIdFromActionPath(path: string): string | undefined {
  const [kind, collection, org] = (path.split(/[?#]/, 1)[0] ?? "")
    .split("/")
    .filter((s) => s !== "")
    .map(decodeSegment);
  if (!/^(?:automations|policies)$/i.test(kind ?? "")) return undefined;
  if (!/^(?:instances|schedules)$/i.test(collection ?? "")) return undefined;
  return org;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The [package id, version] pairs of `packages`; every deviation from the spec is a problem. */
function packageEntries(where: string, packages: unknown, problems: string[]): [string, string][] {
  if (!Array.isArray(packages) || packages.length === 0) {
    problems.push(
      `${where}.packages must be a non-empty list of {"<package id>": "<version>"} objects`,
    );
    return [];
  }
  const out: [string, string][] = [];
  packages.forEach((entry, i) => {
    if (!isRecord(entry) || Object.keys(entry).length === 0) {
      problems.push(`${where}.packages[${i}] must be an object {"<package id>": "<version>"}`);
      return;
    }
    for (const [id, version] of Object.entries(entry)) {
      if (typeof version === "string") out.push([id, version]);
      else {
        problems.push(
          `${where}.packages[${i}]["${id}"] must be a version string, got ${describeType(version)}`,
        );
      }
    }
  });
  return out;
}

function describeType(v: unknown): string {
  if (v === undefined) return "nothing";
  if (v === null) return "null";
  if (v === "") return "an empty string";
  if (Array.isArray(v)) return "a list";
  return typeof v === "object" ? "an object" : `a ${typeof v}`;
}

function requireCommon(where: string, params: Record<string, unknown>, problems: string[]): void {
  if (typeof params.display_summary !== "string") {
    problems.push(`${where}.display_summary is required (string)`);
  }
  if (!isRecord(params.reboot_options)) {
    problems.push(`${where}.reboot_options is required (object, e.g. {"auto_reboot": "no"})`);
  }
}

function checkRunScript(where: string, params: Record<string, unknown>, problems: string[]): void {
  if (!Array.isArray(params.run_script_params)) {
    // Only the type is reported: script parameters can carry credentials.
    problems.push(
      `${where}.run_script_params must be a list (send [] for a script without parameters), got ${describeType(params.run_script_params)}`,
    );
  }
  const filled = (v: unknown): boolean => typeof v === "string" && v !== "";
  if (!filled(params.run_script_id) && !filled(params.run_script_text)) {
    problems.push(
      `${where} needs run_script_id (a library script) or run_script_text with run_script_language`,
    );
  }
}

type RepoRead = { versions: Record<string, unknown>[] } | { missing: true } | { failed: string };

async function readVersions(
  client: Action1Client,
  orgId: string,
  packageId: string,
  signal: AbortSignal | undefined,
): Promise<RepoRead> {
  try {
    const pkg = await client.request<unknown>(
      `/software-repository/${encodeURIComponent(orgId)}/${encodeURIComponent(packageId)}`,
      {
        query: { fields: "versions" },
        // Best effort: a failed read must not hold up the deploy.
        retry: false,
        ...(signal ? { signal } : {}),
      },
    );
    // A package that is no longer in the repository is answered with
    // HTTP 200 and an empty text/html body, not with a 404.
    if (pkg === "" || pkg === undefined || pkg === null) return { missing: true };
    // The client returns a non-JSON body as text.
    if (!isRecord(pkg)) return { failed: "the answer was not a package record" };
    if (!Array.isArray(pkg.versions)) return { failed: "no versions list in the answer" };
    return { versions: pkg.versions.filter(isRecord) };
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
    if (err instanceof Action1ApiError) {
      if (err.status === 404) return { missing: true };
      return { failed: err.status === 0 ? "network error" : `HTTP ${err.status}` };
    }
    return { failed: err instanceof Error ? err.name : "unknown error" };
  }
}

/** Problem text for one deploy version, `{ note }` when it could not be verified, else null. */
function judgeVersion(
  template: "deploy_package" | "deploy_update",
  packageId: string,
  version: string,
  read: RepoRead,
): string | { note: string } | null {
  if ("versions" in read) {
    const texts = read.versions.map((v) => v.version).filter((v) => typeof v === "string");
    if (texts.includes(version)) return null;
    const byId = read.versions.find((v) => v.id === version);
    if (typeof byId?.version === "string") {
      return `"${version}" is the version ID of a version of "${packageId}"; ${template} takes the version string, and that version's version string is "${byId.version}"`;
    }
    const listed = texts.slice(0, MAX_LISTED_VERSIONS).map((t) => `"${t}"`);
    if (texts.length > listed.length) listed.push(`and ${texts.length - listed.length} more`);
    return `"${packageId}" has no version "${version}"; versions in the repository: ${listed.join(", ") || "none"}`;
  }
  if ("missing" in read && template === "deploy_package") {
    return `package "${packageId}" not found in the software repository`;
  }
  if (VERSION_ID.test(version)) {
    return `"${version}" for package "${packageId}" is a software repository version ID; ${template} takes the version string. ${READ_VERSION_FIELD}`;
  }
  const reason = "failed" in read ? read.failed : "package not found";
  return {
    note: `Version "${version}" of package "${packageId}" could not be verified against the software repository (${reason}). If it is wrong, Action1 accepts the action and it fails later on the endpoint. ${READ_VERSION_FIELD}.`,
  };
}

/**
 * Validate every action in `actions` and return notes on versions that
 * could not be verified. Throws ActionParamsError with every problem
 * found; templates without a check pass. A failed repository read never
 * blocks a deploy (a credential without view_software_repository can
 * deploy), except for a value shaped like a version ID. A cancelled
 * call is re-thrown.
 */
export async function checkActionParams(
  client: Action1Client,
  orgId: string,
  actions: unknown,
  signal: AbortSignal | undefined = currentRequestContext()?.signal,
): Promise<string[]> {
  if (!Array.isArray(actions)) return [];
  const problems: string[] = [];
  const notes = new Set<string>();
  const reads = new Map<string, RepoRead>();
  for (const [i, action] of actions.entries()) {
    if (!isRecord(action)) continue;
    const where = `actions[${i}].params`;
    const params = isRecord(action.params) ? action.params : {};
    const template = action.template_id;
    let versions: [string, string][] = [];
    if (template === "deploy_package" || template === "uninstall_program") {
      const entries = packageEntries(where, params.packages, problems);
      requireCommon(where, params, problems);
      if (template === "deploy_package") versions = entries;
    } else if (template === "deploy_update") {
      // Other deviations of this template pass as before.
      if (Array.isArray(params.packages)) versions = packageEntries(where, params.packages, []);
      versions = versions.filter(([, version]) => VERSION_ID.test(version));
    } else if (template === "run_script") {
      checkRunScript(where, params, problems);
    }
    for (const [packageId, version] of versions) {
      let read = reads.get(packageId);
      if (!read) {
        read = await readVersions(client, orgId, packageId, signal);
        reads.set(packageId, read);
      }
      const verdict = judgeVersion(
        template as "deploy_package" | "deploy_update",
        packageId,
        version,
        read,
      );
      if (typeof verdict === "string") problems.push(`${where}: ${verdict}`);
      else if (verdict) notes.add(verdict.note);
    }
  }
  if (problems.length > 0) throw new ActionParamsError(problems);
  return [...notes];
}

/**
 * checkActionParams for a request that may create or update an
 * automation or policy instance or schedule; any other request passes
 * without a check. The organization is held to ACTION1_ALLOWED_ORG_IDS
 * before the repository is read.
 */
export async function checkActionRequest(
  client: Action1Client,
  request: { method: string; path: string; body?: unknown },
): Promise<string[]> {
  if (!["POST", "PUT", "PATCH"].includes(request.method)) return [];
  const orgId = orgIdFromActionPath(request.path);
  if (orgId === undefined || !isRecord(request.body)) return [];
  assertOrgAllowed(orgId);
  return checkActionParams(client, orgId, request.body.actions);
}

/** Add the notes of a check to a preview or result, as text and as `version_check`. */
export function withVersionNotes(result: CallToolResult, notes: string[]): CallToolResult {
  if (notes.length === 0) return result;
  const text = notes.join("\n");
  return {
    ...result,
    content: [...result.content, { type: "text", text: `Note: ${text}` }],
    ...(result.structuredContent
      ? { structuredContent: { ...result.structuredContent, version_check: text } }
      : {}),
  };
}
