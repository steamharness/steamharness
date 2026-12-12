import path from "node:path";

// GNU tar from Git/MSYS treats the colon in an absolute Windows archive path as a remote host separator.
export const tarCommand = process.platform === "win32"
  ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
  : "tar";
