import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const WORKSPACE_ROOT_ENV = "CAD_MCP_WORKSPACE_ROOT";

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

export function isWithinRoot(canonicalRoot: string, targetPath: string): boolean {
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
  if (rawPath.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return rawPath;
}

/**
 * Resolve the single shared read/write root, retaining the configured spelling
 * so absolute paths under an explicitly configured directory alias still work.
 */
export async function resolveWorkspaceRoot(overrideRoot?: string): Promise<{
  rawRoot: string;
  canonicalRoot: string;
}> {
  const configured = overrideRoot ?? process.env[WORKSPACE_ROOT_ENV];
  const root = configured === undefined || configured.trim().length === 0
    ? process.cwd()
    : assertValidRawPath(configured, "workspace root");
  const rawRoot = path.resolve(root);
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(rawRoot);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Workspace root "${root}" could not be resolved: ${detail}`);
  }
  if (!(await stat(canonicalRoot)).isDirectory()) {
    throw new Error(`Workspace root "${root}" is not a directory.`);
  }
  return { rawRoot, canonicalRoot };
}

export async function getWorkspaceRoot(overrideRoot?: string): Promise<string> {
  return (await resolveWorkspaceRoot(overrideRoot)).canonicalRoot;
}

async function resolveConfinedTarget(
  rawPath: string,
  root: string | undefined,
  mode: "file" | "dir",
): Promise<string> {
  const label = mode === "dir" ? "output directory" : "output path";
  assertValidRawPath(rawPath, label);
  // Win32 can normalize these suffixes to a different file name on open.
  if (process.platform === "win32" && rawPath.split(/[\\/]/).some(
    (part) => part !== "." && part !== ".." && /[ .]$/.test(part),
  )) {
    throw new Error(`Invalid ${label}: Windows path components cannot end with a space or dot.`);
  }
  const { rawRoot, canonicalRoot } = await resolveWorkspaceRoot(root);
  const candidate = path.resolve(canonicalRoot, rawPath);
  const resolved = path.isAbsolute(rawPath) && isWithinRoot(rawRoot, candidate)
    ? path.resolve(canonicalRoot, path.relative(rawRoot, candidate))
    : candidate;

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
