import { describe, expect, it } from "vitest";
import {
  actionsPackageVersionIdError,
  packageVersionIdError,
} from "../../src/payloads/deployPackages.js";

// Shape of a software repository package version (anonymized from a
// read-only live check): `id` is the version string, "_" and a 13-digit
// millisecond timestamp; `version` is what deploy_package expects.
const VERSION = { id: "2.4.1_1790000000123", version: "2.4.1" };

describe("packageVersionIdError", () => {
  it("rejects a version ID in deploy_package packages and names the version string", () => {
    const err = packageVersionIdError("deploy_package", {
      packages: [{ Example_Pkg_1690000000000: VERSION.id }],
    });
    expect(err).toMatch(/software repository version ID/);
    expect(err).toMatch(/deploy_package expects the version string/);
    expect(err).toContain('Did you mean "2.4.1"?');
    expect(err).toContain("Example_Pkg_1690000000000");
  });

  it("rejects a version ID in deploy_update packages", () => {
    const err = packageVersionIdError("deploy_update", {
      packages: [{ a: "1.0" }, { b: "1.7_1797267560685" }],
    });
    expect(err).toMatch(/deploy_update expects the version string/);
    expect(err).toContain('Did you mean "1.7"?');
  });

  it("accepts version strings, Latest and the spec example", () => {
    expect(
      packageVersionIdError("deploy_package", {
        packages: [{ Google_Google_Chrome_1570243626751_builtin: "125.0.6422.142" }],
      }),
    ).toBeNull();
    expect(packageVersionIdError("deploy_update", { packages: [{ p: "Latest" }] })).toBeNull();
    expect(packageVersionIdError("deploy_package", { packages: [{ p: VERSION.version }] })).toBe(
      null,
    );
    // 12 or 14 digits are not the version ID shape.
    expect(packageVersionIdError("deploy_package", { packages: [{ p: "1_123456789012" }] })).toBe(
      null,
    );
    expect(
      packageVersionIdError("deploy_package", { packages: [{ p: "1_12345678901234" }] }),
    ).toBeNull();
  });

  it("ignores other templates and params without a packages array", () => {
    expect(packageVersionIdError("uninstall_program", { packages: [{ p: VERSION.id }] })).toBe(
      null,
    );
    expect(packageVersionIdError("deploy_package", {})).toBeNull();
    expect(packageVersionIdError("deploy_package", undefined)).toBeNull();
    expect(packageVersionIdError("deploy_package", { packages: ["x", null, { p: 1 }] })).toBe(null);
  });
});

describe("actionsPackageVersionIdError", () => {
  it("finds a version ID in any action of an automation body", () => {
    const err = actionsPackageVersionIdError({
      actions: [
        { template_id: "run_powershell", params: { script_text: "x" } },
        { template_id: "deploy_package", params: { packages: [{ p: VERSION.id }] } },
      ],
    });
    expect(err).toMatch(/^actions\[1\]: /);
    expect(err).toContain('Did you mean "2.4.1"?');
  });

  it("passes bodies without actions or with valid versions", () => {
    expect(actionsPackageVersionIdError(undefined)).toBeNull();
    expect(actionsPackageVersionIdError([{ actions: [] }])).toBeNull();
    expect(
      actionsPackageVersionIdError({
        actions: [{ template_id: "deploy_package", params: { packages: [{ p: "2.4.1" }] } }],
      }),
    ).toBeNull();
  });
});
