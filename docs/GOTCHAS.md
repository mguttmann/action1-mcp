# Action1 API gotchas

## Endpoint group membership: one POST does both add and remove

`POST /endpoints/groups/{org}/{group}/contents` is add **and** remove. The body is
an **array** of items discriminated by a `method` field
(`EndpointGroupContentsPayload` in the pinned spec):

- add → `[{ "method": "POST", "data": { "endpoint_id": "<uuid>", "type": "Endpoint" } }]`
- remove → `[{ "method": "DELETE", "endpoint_id": "<uuid>" }]`

There is **no** DELETE verb and **no** `/contents/{endpointId}` sub-path. Wrong
field names (`action`, `add`/`remove`, `items`, `endpoints`, `members`, `join`)
return `400 "Property name 'X' is invalid or cannot be set"`.

### Spec-vs-live divergence (unverified)

A live add was observed to also accept a bare object `{ "id": "<uuid>", "type":
"Endpoint" }` (field `id`, not array, not `endpoint_id`). The curated tools send
the **spec** array shape. The array remove shape is **not yet live-proven** -
PSAction1 also leaves the per-member remove body to the caller. If a live smoke
test 400s, capture the real body from the web console network tab and patch
`src/payloads/groupContents.ts`.

**Deferred smoke checklist:** create a throwaway group → add a test endpoint →
remove it → delete the group, against a non-production org with
`ACTION1_ALLOW_DESTRUCTIVE=true`.

## Custom endpoint attributes

Set via `PATCH /endpoints/managed/{org}/{endpoint}` (the `action1_update_endpoint`
tool) with a `custom:<name>` key, e.g. `{ "custom:AssetTag": "ASSET-0001" }`.

## Endpoints the curated tools use outside the pinned spec

Two paths that curated tools call are not in the pinned OpenAPI spec. They are
listed in `src/codegen/spec/known-undocumented-endpoints.json`;
`tests/unit/curatedPaths.test.ts` fails if a curated tool starts using another
undocumented path, and `npm run spec:check` reports whether a listed path shows
up in the live spec.

### `POST /policies/instances/{orgId}` (Windows run-now)

`action1_run_powershell`, `action1_run_script` (Windows branch),
`action1_reboot_endpoint`, the deploy / uninstall / data-collection tools and
`action1_execute_and_wait` (Windows) post to `/policies/instances/{org}`. The spec
only documents `/automations/instances/{orgId}`; `/policies/...` is the older
name that PSAction1 still uses. It is not a guess: the live smokes in
`TESTING.md` (rows 12 and 14) ran Windows scripts through this path, and the
macOS payload is known to need the documented `/automations/instances` path
(see `src/payloads/macOsBash.ts`). Moving the Windows tools to the documented
path is the long-term fix, but it changes the request of the most destructive
tools and needs a live re-test against a sacrificial endpoint first, so it is
not done blind. If Action1 retires the alias, these tools fail with a 404 while
macOS keeps working; switch the path in `src/tools/execution.ts` and
`src/tools/workflows.ts` and re-run the smokes.

### `GET /endpoints/managed/{orgId}/{endpointId}/vulnerabilities` (unverified)

`action1_list_vulnerabilities` reads per-endpoint vulnerabilities from this
path. It is not in the spec, and the only live observation (`TESTING.md` row
8) was a 403 from a key without the vulnerabilities permission, so it is not
proven that the path returns data. The documented equivalent is
`GET /vulnerabilities/{orgId}?endpoint_id=<id>` (`action1_list_org_vulnerabilities`
with `endpoint_id`). `action1_cve_remediation_plan` (with `endpoint_id`) uses
the documented list and falls back to this path only when that answers 404.

## Record shapes: spec first, assumed names second

Curated tools read Action1 records through `src/spec/entities.ts`, by the
field names and enum values of the pinned spec (for example
`reboot_required: "Yes"`, audit events with `user_name`, `event`,
`object_name` and `timestamp` in `YYYY-MM-DD_HH-MM-SS`, installed software
under `fields.Name`, the automation status `Warning`). Each reader also
accepts the name the tools assumed before (`yes`, `user`, `event_type`,
`time`, top-level `name`, `Failed`). A read-only live check on
2026-10-26 found the spec shape for every record it covered and none of
the legacy names; audit events were not covered
([TESTING](../TESTING.md#live-shape-check-2026-10-26)). The legacy
fallbacks stay because none of them can shadow a spec field the live
records carry. `npm run live:shapes` (see `TESTING.md`) repeats the
check without exposing record values.

## Deploy update version `Latest` (unverified)

`action1_deploy_update` sends each `updates[]` entry as
`{ "<package_id>": "<version>" }` in the `deploy_update` params
(`DeployUpdateSpecified.packages`), unchanged. The spec describes that
value only as "Update version to be deployed"; it documents no empty
string for "newest". It does list `Latest` as the only version of
repository-package missing updates, and the live vulnerability rows
carry `available_updates[].version: "Latest"` for Windows updates, which
`action1_cve_remediation_plan` hands on as a candidate. Whether a deploy
with `Latest` (or with an empty string) succeeds has not been tried: it
needs a real deploy against a test endpoint.

## Version ID vs version string

A software repository package version has two similar values:
`action1_get_software_repository_package` with `fields: "versions"`
returns each version with an `id` such as `7.39.21108_1787098706695` (it
ends in `_` and a 13-digit millisecond timestamp) and a `version` such
as `7.39.21108.0`. The `packages` maps of the `deploy_package` and
`deploy_update` templates take the `version`:
`[{ "<package_id>": "7.39.21108.0" }]`, as in the spec examples and in
automations created in the console. As this example shows, the `id`
without its timestamp is not always the version, so read the `version`
field and do not shorten the `id`.

With the `id` instead, Action1 accepts the request without an error, but
the agent gets no installer and the action fails minutes later with
"Failed to download the installation package". The server refuses it, see
the next section.

## Action params Action1 accepts and then fails

Action1's create call takes an action whose params are wrong for the
template and lets it fail on the endpoint later, so the guard's preview
alone proves nothing. `src/tools/actionParams.ts` therefore checks the
`actions` before the guard, in a preview and in an execution alike, on
every tool that creates or updates an automation or policy instance or
schedule: the template tools, `action1_execute_and_wait` in template
mode, the generated automation instance and schedule tools, and
`action1_raw_request` with POST, PUT or PATCH on those paths.

- **`deploy_package`**: `packages`, `display_summary` and
  `reboot_options` are required, as in the spec. Each version is compared
  with the live repository
  (`GET /software-repository/{orgId}/{packageId}?fields=versions`, one
  read per distinct package, also in a dry run). A version ID is refused
  with the `version` of that record, a version the package does not have
  with the list of versions, and a package that is not in the repository
  as not found (Action1 answers a deleted package with `200` and an empty
  `text/html` body).
- **`deploy_update`**: only a value with the shape of a version ID
  (`<text>_<13 digits>`) is looked up and refused. `Latest` and normal
  versions pass unchanged and cause no read.
- **`uninstall_program`**: `packages`, `display_summary` and
  `reboot_options` are required; versions such as `*` or `< 2.0` are not
  compared.
- **`run_script`**: `run_script_params` must be a list (`[]` for a script
  without parameters; `""` is accepted by Action1 and fails later), and a
  `run_script_id` or `run_script_text` must be present. A wrong
  `run_script_params` is reported by type only, because script parameters
  can carry credentials.

**When the repository cannot be read** (for example a `403` for a
credential without `view_software_repository`, a 5xx, a timeout or an
unexpected answer), the deploy is not blocked. The preview and the result
then carry a note, also as `version_check`, that the version could not be
verified. A value with the shape of a version ID is still refused.

A schedule update that resends its actions is checked too, so a schedule
whose package version has left the repository needs a valid version
first. Params of `update_ring`, `reboot`, `run_powershell` and
`run_data_collection` are not checked.

## Create POST answered with 400 although the run was created

`POST /policies/instances/{orgId}` was once (2026-11-16, reported by the
[psd401 fork](https://github.com/psd401/action1-mcp)) answered with HTTP
400 and `developer_message` "automation instance with id=<id> not found",
although Action1 had created and started that run. Treating this 400 as
"nothing started" invites a duplicate run.

When a run create fails with exactly that 400, the start tools
(`src/tools/startAction.ts`), `action1_execute_and_wait` and
`action1_create_automation_instance` read the named run back once with
`GET /automations/instances/{orgId}/{id}`. If the run exists, the tool
reports it as started, with a `warning`. If the read-back finds nothing or
fails, the error names the run and says that it may have started. The POST
is never sent again. A call cancelled during the read-back reports the
cancellation. Stop and schedule requests keep Action1's answer, and so
does `action1_raw_request`: after that 400, check
`action1_list_recent_automations` before sending the request again. The
cause on Action1's side is unknown.
