import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const WORKSPACE_ROOT_ENV = "CAD_MCP_WORKSPACE_ROOT";

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function isWithinRoot(canonicalRoot: string, targetPath: string): boolean {
  const rel = path.relative(canonicalRoot, targetPath);
  if (rel === "") return true;
  if (rel === "..") return false;
  if (rel.startsWith(`..${path.sep}`) || rel.startsWith("../") || rel.startsWith("..\\")) {
    return false;
  }
  if (path.isAbsolute(rel)) return false;
  return true;
}

function assertValidRawPath(rawPath: string, label: string): string {
  if (typeof rawPath !== "string") {
    throw new Error(`${label} must be a non-empty string.`);
  }
  if (rawPath.includes("\0")) {
    throw new Error(`Invalid ${label}: null bytes are not allowed.`);
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return trimmed;
}

/**
 * Resolve and canonicalize the workspace root directory.
 * Uses `overrideRoot` when supplied, otherwise `CAD_MCP_WORKSPACE_ROOT`,
 * defaulting to `realpath(process.cwd())`.
 */
export async function getWorkspaceRoot(overrideRoot?: string): Promise<string> {
  const configured =
    overrideRoot !== undefined
      ? overrideRoot
      : process.env[WORKSPACE_ROOT_ENV];

  if (configured !== undefined && configured.trim().length > 0) {
    const trimmed = assertValidRawPath(configured, "workspace root");
    const resolved = path.resolve(trimmed);
    let canonical: string;
    try {
      canonical = await realpath(resolved);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Workspace root "${configured}" could not be resolved: ${detail}`);
    }
    const stats = await stat(canonical).catch(() => null);
    if (!stats?.isDirectory()) {
      throw new Error(`Workspace root "${configured}" is not a directory.`);
    }
    return canonical;
  }

  return realpath(process.cwd());
}

async function resolveConfinedTarget(
  rawPath: string,
  root: string | undefined,
  mode: "file" | "dir",
): Promise<string> {
  const label = mode === "dir" ? "output directory" : "output path";
  const trimmed = assertValidRawPath(rawPath, label);
  const canonicalRoot = await getWorkspaceRoot(root);
  const resolved = path.resolve(canonicalRoot, trimmed);

  if (!isWithinRoot(canonicalRoot, resolved)) {
    throw new Error(
      `Refusing to write to ${label} "${rawPath}": path escapes workspace root "${canonicalRoot}".`,
    );
  }

  if (mode === "file" && path.relative(canonicalRoot, resolved) === "") {
    throw new Error(
      `Refusing to write to ${label} "${rawPath}": cannot overwrite workspace root directory.`,
    );
  }

  // Walk up from the resolved target to find the deepest existing path segment,
  // checking lstat at the target itself and resolving the deepest existing ancestor via realpath.
  let current = resolved;
  const missingSegments: string[] = [];
  let existingStats: Awaited<ReturnType<typeof lstat>> | null = null;

  while (true) {
    try {
      existingStats = await lstat(current);
      break;
    } catch (err) {
      if (isErrnoException(err) && err.code === "ENOENT") {
        const parent = path.dirname(current);
        if (parent === current) {
          throw new Error(
            `Refusing to write to ${label} "${rawPath}": unable to resolve existing ancestor within workspace root.`,
          );
        }
        missingSegments.unshift(path.basename(current));
        current = parent;
        continue;
      }
      throw err;
    }
  }

  let realExisting: string;
  if (existingStats.isSymbolicLink()) {
    try {
      realExisting = await realpath(current);
    } catch {
      throw new Error(
        `Refusing to write to ${label} "${rawPath}": symbolic link "${current}" is dangling or cannot be resolved within workspace root.`,
      );
    }
    if (!isWithinRoot(canonicalRoot, realExisting)) {
      throw new Error(
        `Refusing to write to ${label} "${rawPath}": symbolic link escapes workspace root "${canonicalRoot}".`,
      );
    }
  } else {
    realExisting = await realpath(current);
    if (!isWithinRoot(canonicalRoot, realExisting)) {
      throw new Error(
        `Refusing to write to ${label} "${rawPath}": resolved ancestor escapes workspace root "${canonicalRoot}".`,
      );
    }
  }

  if (missingSegments.length === 0) {
    const targetStats = existingStats.isSymbolicLink()
      ? await stat(realExisting)
      : existingStats;
    if (mode === "file" && targetStats.isDirectory()) {
      throw new Error(
        `Refusing to write to ${label} "${rawPath}": target path is a directory.`,
      );
    }
    if (mode === "dir" && !targetStats.isDirectory()) {
      throw new Error(
        `Refusing to write to ${label} "${rawPath}": target path exists and is not a directory.`,
      );
    }
  }

  const canonicalTarget =
    missingSegments.length > 0
      ? path.join(realExisting, ...missingSegments)
      : realExisting;

  if (!isWithinRoot(canonicalRoot, canonicalTarget)) {
    throw new Error(
      `Refusing to write to ${label} "${rawPath}": resolved path escapes workspace root "${canonicalRoot}".`,
    );
  }

  if (mode === "file" && path.relative(canonicalRoot, canonicalTarget) === "") {
    throw new Error(
      `Refusing to write to ${label} "${rawPath}": cannot overwrite workspace root directory.`,
    );
  }

  return canonicalTarget;
}

/**
 * Validate and resolve a client-supplied file write path inside the canonical workspace root.
 * Rejects null bytes, relative traversal, outside absolute paths, and symlink escapes.
 */
export async function resolveSafeWritePath(
  rawPath: string,
  root?: string,
): Promise<string> {
  return resolveConfinedTarget(rawPath, root, "file");
}

/**
 * Validate and resolve a client-supplied output directory inside the canonical workspace root.
 * Rejects null bytes, relative traversal, outside absolute paths, and symlink escapes.
 */
export async function resolveSafeWriteDir(
  rawDir: string,
  root?: string,
): Promise<string> {
  return resolveConfinedTarget(rawDir, root, "dir");
}
