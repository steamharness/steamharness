import assert from "node:assert/strict";
import test from "node:test";
import { localShellGuidance } from "../agent/local-shell";

const tools = [{ name: "ls" }, { name: "bash" }];

test("Windows distinguishes the ls tool from commands run by cmd.exe", () => {
  for (const comspec of ["", "C:\\Windows\\System32\\CMD.EXE"]) {
    const guidance = localShellGuidance(tools, "win32", "x64", comspec)!;
    assert.match(guidance, /Windows \(win32, x64\).*cmd\.exe/);
    assert.match(guidance, /prefer the ls tool/);
    assert.match(guidance, /dir \/a/);
    assert.doesNotMatch(guidance, /ls -l|System32|\/bin\/sh/);
  }
});

test("a Windows shell override selects matching syntax without disclosing its path", () => {
  const powershell = localShellGuidance(tools, "win32", "arm64", "C:\\private\\pwsh.exe")!;
  assert.match(powershell, /PowerShell.*Get-ChildItem/);
  assert.doesNotMatch(powershell, /private|dir \/a/);
  const custom = localShellGuidance(tools, "win32", "x64", "C:\\private\\other.exe")!;
  assert.match(custom, /custom Windows shell/);
  assert.doesNotMatch(custom, /private|other\.exe|dir \/a|Get-ChildItem/);
});

test("macOS and Linux use sh regardless of Windows settings; only suggest available tools", () => {
  const mac = localShellGuidance(tools, "darwin", "arm64", "cmd.exe")!;
  assert.match(mac, /macOS \(darwin, arm64\).*\/bin\/sh.*POSIX.*BSD/);
  assert.doesNotMatch(mac, /cmd\.exe|dir \/a/);
  const linux = localShellGuidance([{ name: "bash" }], "linux", "x64")!;
  assert.match(linux, /Linux .*\/bin\/sh/);
  assert.doesNotMatch(linux, /BSD|ls tool/);
  assert.equal(localShellGuidance([{ name: "ls" }]), undefined);
});
