/**
 * Check of the `packages` list of the deploy_package and deploy_update
 * templates.
 *
 * Both templates take `packages` as single-key maps
 * `{"<package_id>": "<version string>"}` (spec examples
 * instance_deploy_package and instance_deploy_update_specified). A
 * software repository package version has an `id` such as
 * "1.7_1797267560685" (the version string, "_" and a 13-digit
 * millisecond timestamp) next to its `version` "1.7". Action1 accepts
 * the id in `packages` without an error, but the agent then gets no
 * installer and fails minutes later ("Failed to download the
 * installation package"). The id is therefore rejected before anything
 * is sent; it is not translated silently.
 */

const VERSION_ID = /^(.+)_(\d{13})$/;
const DEPLOY_TEMPLATES = new Set(["deploy_package", "deploy_update"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Error text when `params.packages` of a deploy_package / deploy_update
 * action holds a version ID instead of a version string, else null.
 * Other templates and params without a `packages` array pass.
 */
export function packageVersionIdError(templateId: string, params: unknown): string | null {
  if (!DEPLOY_TEMPLATES.has(templateId) || !isRecord(params)) return null;
  const packages = params.packages;
  if (!Array.isArray(packages)) return null;
  for (const entry of packages) {
    if (!isRecord(entry)) continue;
    for (const [packageId, value] of Object.entries(entry)) {
      if (typeof value !== "string") continue;
      const match = VERSION_ID.exec(value);
      if (!match) continue;
      return (
        `Version "${value}" for package "${packageId}" is a software repository version ID. ` +
        `${templateId} expects the version string (the version's \`version\` field, not its \`id\`). ` +
        `Did you mean "${match[1]}"? Nothing was sent.`
      );
    }
  }
  return null;
}

/**
 * Same check over a request body with an `actions` array (policy or
 * automation instance, automation schedule). Returns the first error,
 * prefixed with the action index, or null.
 */
export function actionsPackageVersionIdError(body: unknown): string | null {
  if (!isRecord(body) || !Array.isArray(body.actions)) return null;
  for (const [index, action] of body.actions.entries()) {
    if (!isRecord(action) || typeof action.template_id !== "string") continue;
    const error = packageVersionIdError(action.template_id, action.params);
    if (error) return `actions[${index}]: ${error}`;
  }
  return null;
}
