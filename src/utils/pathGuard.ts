import { lstat, readlink, realpath } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_PATH_ACCESS_ERROR =
  "Access denied: path is outside allowed workspace directories.";

export class PathAccessError extends Error {
  constructor(message = DEFAULT_PATH_ACCESS_ERROR) {
    super(message);
    this.name = "PathAccessError";
  }
}

export type PathGuardOptions = {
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
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath);
  if (rel === "") return true;
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\")
  ) {
    return false;
  }
  return !path.isAbsolute(rel);
}

function isPathWithinAnyRoot(targetPath: string, roots: readonly string[]): boolean {
  return roots.some((root) => isPathWithinRoot(targetPath, root));
}

export async function getAllowedReadRoots(
  options: Pick<PathGuardOptions, "allowedDirs"> = {},
): Promise<ResolvedAllowedRoots> {
  const configured = options.allowedDirs?.length
    ? [...options.allowedDirs]
    : parseAllowedDirsEnv();
  const effective = configured.length > 0 ? configured : [process.cwd()];

  const rawRoots: string[] = [];
  const canonicalRoots: string[] = [];
  const seenRaw = new Set<string>();
  const seenCanonical = new Set<string>();

  for (const dir of effective) {
    if (typeof dir !== "string" || dir.trim().length === 0 || dir.includes("\0")) {
      continue;
    }
    const resolved = path.resolve(dir);
    if (!seenRaw.has(resolved)) {
      seenRaw.add(resolved);
      rawRoots.push(resolved);
    }
    try {
      const canonical = await realpath(resolved);
      if (!seenCanonical.has(canonical)) {
        seenCanonical.add(canonical);
        canonicalRoots.push(canonical);
      }
    } catch {
      // Ignore non-existent configured roots; nothing can canonically reside inside them.
    }
  }

  if (rawRoots.length === 0) {
    const fallback = path.resolve(process.cwd());
    rawRoots.push(fallback);
    try {
      canonicalRoots.push(await realpath(fallback));
    } catch {
      // No existing fallback root.
    }
  }

  return {
    rawRoots,
    canonicalRoots,
    primaryRoot: canonicalRoots[0] ?? rawRoots[0],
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
  if (roots.canonicalRoots.length === 0) {
    throw new PathAccessError();
  }

  const resolvedCandidate = path.resolve(roots.primaryRoot, candidatePath);

  // Enforce workspace boundary lexically BEFORE touching the filesystem so
  // out-of-root paths cannot probe file existence.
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
