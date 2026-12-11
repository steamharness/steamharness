import { lstatSync, promises as fs } from "node:fs";
import path from "node:path";
import type { ProjectRuntimeInfo } from "./runtime-info";
import type { ToolPermissionDefinition } from "./tool-permissions/index";

export const PROJECT_RESOURCE_SKILL = "project-resources";
export const PROJECT_RESOURCE_SKILLS = "skills";
const skillDefinition: ToolPermissionDefinition = { name: "skill", label: "Skills", enabled: true, autoApprove: true };

export function projectResourcesDirectory(projectDir: string): string | undefined {
  const directory = path.resolve(projectDir, "resources");
  return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ? directory : undefined;
}

/** Write protection reserves the path even before resources are added. */
export function botResourcesPath(info?: ProjectRuntimeInfo): string | undefined {
  return info?.project.entry.type === "bot" ? path.resolve(info.project.directory, "resources") : undefined;
}

export function botResourcesDirectory(info?: ProjectRuntimeInfo): string | undefined {
  return info?.project.entry.type === "bot" ? projectResourcesDirectory(info.project.directory) : undefined;
}

export function addProjectResourceSkill(
  definitions: ToolPermissionDefinition[] | undefined,
  directory: string | undefined,
): ToolPermissionDefinition[] | undefined {
  return directory && !definitions?.some(tool => tool.name === "skill") ? [...(definitions ?? []), { ...skillDefinition }] : definitions;
}

export function containsPath(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

/** Resolve symlinks even when the target (or some of its parent directories) does not exist yet. */
export async function resolveRealPathOrSelf(absolute: string): Promise<string> {
  const missing: string[] = [];
  let current = absolute;
  let links = 0;
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A dangling symlink can still be followed by a write that creates the target.
      const link = await fs.readlink(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "EINVAL" && error.code !== "UNKNOWN") throw error;
      });
      if (link !== undefined) {
        if (++links > 40) throw new Error("Too many symbolic links in the file path.");
        current = path.resolve(await fs.realpath(path.dirname(current)), link);
        continue;
      }
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

async function sharesResourceInode(directory: string, inode: bigint, device: bigint): Promise<boolean> {
  const entries = await fs.opendir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
  if (!entries) return false;
  for await (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && await sharesResourceInode(file, inode, device)) return true;
    if (entry.isFile()) {
      const info = await fs.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (info?.ino === inode && info.dev === device) return true;
    }
  }
  return false;
}

export async function assertProjectResourceWritable(directory: string | undefined, target: string): Promise<void> {
  if (!directory) return;
  const denied = () => new Error("Project resources are read-only. Write generated files in the Bot working directory.");
  if (containsPath(directory, target)) throw denied();
  const [realDirectory, realTarget] = await Promise.all([resolveRealPathOrSelf(directory), resolveRealPathOrSelf(target)]);
  if (containsPath(realDirectory, realTarget)) throw denied();

  // An external pathname can name the same file without using a symlink.
  const info = await fs.stat(realTarget, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info?.isFile() && info.nlink > 1n && await sharesResourceInode(realDirectory, info.ino, info.dev)) throw denied();
}
