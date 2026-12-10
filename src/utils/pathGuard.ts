import { lstat, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isWithinRoot, resolveWorkspaceRoot } from "./pathConfinement.js";

export const DEFAULT_PATH_ACCESS_ERROR =
  "Access denied: path is outside allowed workspace directories.";

export class PathAccessError extends Error {
  constructor(message = DEFAULT_PATH_ACCESS_ERROR) {
    super(message);
    this.name = "PathAccessError";
  }
}

export type PathGuardOptions = {
  workspaceRoot?: string;
  allowedDirs?: readonly string[];
  allowMissing?: boolean;
};

export type ResolvedAllowedRoots = {
  rawRoots: string[];
  canonicalRoots: string[];
  primaryRoot: string;
};

export function parseAllowedDirsEnv(raw = process.env.CAD_MCP_ALLOWED_DIRS): string[] {
  if (!raw) return [];
  return raw
    .split(path.delimiter)
    .filter((entry) => entry.trim().length > 0);
}

function isPathWithinAnyRoot(targetPath: string, roots: readonly string[]): boolean {
  return roots.some((root) => isWithinRoot(root, targetPath));
}

export async function getAllowedReadRoots(
  options: Pick<PathGuardOptions, "workspaceRoot" | "allowedDirs"> = {},
): Promise<ResolvedAllowedRoots> {
  let workspace: Awaited<ReturnType<typeof resolveWorkspaceRoot>>;
  try {
    workspace = await resolveWorkspaceRoot(options.workspaceRoot);
  } catch {
    // If the primary root cannot be resolved, don't fall back to another root.
    throw new PathAccessError();
  }

  const rawRoots = new Set([workspace.rawRoot]);
  const canonicalRoots = new Set([workspace.canonicalRoot]);

  for (const dir of options.allowedDirs ?? parseAllowedDirsEnv()) {
    if (typeof dir !== "string" || dir.trim().length === 0 || dir.includes("\0")) {
      continue;
    }
    const resolved = path.resolve(dir);
    try {
      const canonical = await realpath(resolved);
      if ((await stat(canonical)).isDirectory()) {
        rawRoots.add(resolved);
        canonicalRoots.add(canonical);
      }
    } catch {
      // Optional missing or unavailable directories do not grant access.
    }
  }

  return {
    rawRoots: [...rawRoots],
    canonicalRoots: [...canonicalRoots],
    primaryRoot: workspace.canonicalRoot,
  };
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

async function resolveMissingWithinRoots(
  resolvedCandidate: string,
  roots: ResolvedAllowedRoots,
): Promise<string> {
  // Check if the candidate itself is a broken symlink pointing outside allowed roots.
  try {
    const linkStats = await lstat(resolvedCandidate);
    if (linkStats.isSymbolicLink()) {
      const target = await readlink(resolvedCandidate);
      const resolvedTarget = path.resolve(path.dirname(resolvedCandidate), target);
      if (
        !isPathWithinAnyRoot(resolvedTarget, roots.canonicalRoots) &&
        !isPathWithinAnyRoot(resolvedTarget, roots.rawRoots)
      ) {
        throw new PathAccessError();
      }
    }
  } catch (err) {
    if (err instanceof PathAccessError) throw err;
    if (!isEnoent(err)) throw err;
  }

  // Walk up to the nearest existing ancestor and verify its canonical path stays within allowed roots.
  const trailingSegments: string[] = [];
  let current = resolvedCandidate;
  while (true) {
    try {
      const canonicalAncestor = await realpath(current);
      if (!isPathWithinAnyRoot(canonicalAncestor, roots.canonicalRoots)) {
        throw new PathAccessError();
      }
      return trailingSegments.length > 0
        ? path.join(canonicalAncestor, ...trailingSegments.reverse())
        : canonicalAncestor;
    } catch (err) {
      if (err instanceof PathAccessError) throw err;
      if (!isEnoent(err)) throw err;
      const parent = path.dirname(current);
      if (parent === current) {
        throw new PathAccessError();
      }
      trailingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

export async function resolveAllowedReadPath(
  candidatePath: string,
  options: PathGuardOptions = {},
): Promise<string> {
  if (
    typeof candidatePath !== "string" ||
    candidatePath.trim().length === 0 ||
    candidatePath.includes("\0")
  ) {
    throw new PathAccessError();
  }

  const roots = await getAllowedReadRoots(options);
  const resolvedCandidate = path.resolve(roots.primaryRoot, candidatePath);

  // Relative paths are workspace-relative, even when extra read roots exist.
  // Enforce the lexical boundary before probing the candidate on disk.
  if (!path.isAbsolute(candidatePath) && !isWithinRoot(roots.primaryRoot, resolvedCandidate)) {
    throw new PathAccessError();
  }
  if (
    !isPathWithinAnyRoot(resolvedCandidate, roots.canonicalRoots) &&
    !isPathWithinAnyRoot(resolvedCandidate, roots.rawRoots)
  ) {
    throw new PathAccessError();
  }

  try {
    const canonicalTarget = await realpath(resolvedCandidate);
    if (!isPathWithinAnyRoot(canonicalTarget, roots.canonicalRoots)) {
      throw new PathAccessError();
    }
    return canonicalTarget;
  } catch (err) {
    if (err instanceof PathAccessError) throw err;
    if (isEnoent(err)) {
      const safeMissingPath = await resolveMissingWithinRoots(resolvedCandidate, roots);
      if (options.allowMissing) {
        return safeMissingPath;
      }
      throw err;
    }
    throw err;
  }
}
