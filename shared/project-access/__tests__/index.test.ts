import { expect, it } from "vitest";
import { resolveResourceAccess, isProjectRole } from "../index";
it("takes the highest direct and public role without changing its sources", () => {
  const sources = [
    { type: "project" as const, id: "project", role: "maintainer" as const },
    { type: "public" as const, id: "project", role: "guest" as const },
  ];
  const result = resolveResourceAccess(sources);
  expect(result.effectiveRole).toBe("maintainer");
  expect(result.sources).toEqual(sources);
  expect(result.capabilities).toContain("manageSettings");
  expect(result.capabilities).not.toContain("delete");
  expect(resolveResourceAccess([]).effectiveRole).toBeNull();
  expect(resolveResourceAccess([], { isSystemAdmin: true }).effectiveRole).toBe(
    "owner",
  );
  for (const old of ["manager", "writer", "viewer", "admin", null, {}])
    expect(isProjectRole(old)).toBe(false);
});

it("grants only project capabilities to an owner", () => {
  expect(resolveResourceAccess([{ type: "project", id: "p", role: "owner" }]).capabilities).toEqual([
    "read", "downloadSource", "readDraft", "upload", "publish", "writeData",
    "manageSettings", "manageMembers", "manageOwners", "delete",
  ]);
});
