import path from "node:path";

// Match spawn({ shell: true }), not the user's login shell or the tool's name.
export function localShell(platform = process.platform, comspec = process.env.comspec) {
  if (platform === "win32") {
    const executable = path.win32.basename(comspec || "cmd.exe").toLowerCase();
    if (/^cmd(?:\.exe)?$/.test(executable)) return {
      name: "cmd.exe",
      syntax: "Use cmd syntax from the first command: dir /a to list files, type to read text, and %NAME% for variables. Do not try Unix commands or PowerShell cmdlets first.",
    };
    if (/^(?:powershell|pwsh)(?:\.exe)?$/.test(executable)) return {
      name: "PowerShell",
      syntax: "Use PowerShell syntax: Get-ChildItem -Force to list files, Get-Content to read text, and $env:NAME for variables.",
    };
    // Never copy an arbitrary executable path or environment value into a prompt.
    return { name: "a custom Windows shell", syntax: "Do not assume cmd.exe, PowerShell or Bash syntax." };
  }
  return {
    name: platform === "android" ? "/system/bin/sh" : "/bin/sh",
    syntax: "Use POSIX sh syntax, not Bash or zsh extensions." + (platform === "darwin" ? " Use macOS BSD utilities; avoid GNU-only flags." : ""),
  };
}

export function localShellGuidance(tools: readonly { name: string }[], platform = process.platform, arch = process.arch, comspec = process.env.comspec): string | undefined {
  if (!tools.some(tool => tool.name === "bash")) return;
  const os = platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : platform;
  const shell = localShell(platform, comspec);
  return [
    `Local execution host: ${os} (${platform}, ${arch}). The bash tool runs commands through ${shell.name}.`,
    tools.some(tool => tool.name === "ls") && 'For directory listings, prefer the ls tool with {"path":"."} over a shell command.',
    shell.syntax,
  ].filter(Boolean).join(" ");
}
