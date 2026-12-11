import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readTextFileBounded } from "../utils/boundedRead.js";
import { resolveSafeWritePath } from "../utils/pathConfinement.js";
import { resolveAllowedReadPath } from "../utils/pathGuard.js";
import { parseProjectFileJson } from "./codec.js";
import type { CadProjectFileV1 } from "./format.js";

export async function readProjectFile(path: string): Promise<CadProjectFileV1> {
  const safePath = await resolveAllowedReadPath(path);
  const body = await readTextFileBounded(safePath, { label: "Project file" });
  return parseProjectFileJson(body);
}

export async function writeProjectFile(
  path: string,
  file: CadProjectFileV1,
): Promise<void> {
  // Validate exactly what the loader will see before touching the destination.
  // The checked string is the one we write, so there is only one serialization.
  const body = JSON.stringify(file, null, 2);
  parseProjectFileJson(body);

  // The guard resolves existing in-workspace links to the canonical target.
  // Use that checked path for staging and replacement; do not re-follow the input.
  const safePath = await resolveSafeWritePath(path);
  const metadata = await lstat(safePath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  if (metadata) {
    if (!metadata.isFile()) throw new Error("Project destination is not a regular file");
    // Replacing a directory entry must not bypass an existing file's write permission.
    await access(safePath, constants.W_OK);
  }

  const dir = dirname(safePath);
  await mkdir(dir, { recursive: true });

  // An exclusive temporary file in the same directory keeps rename on one volume.
  const tempPath = join(dir, `.cad-project-${randomUUID()}.tmp`);
  const handle = await open(tempPath, "wx", 0o600);
  try {
    try {
      await handle.writeFile(body, "utf8");
      await handle.chmod(metadata ? metadata.mode & 0o777 : 0o666 & ~process.umask());
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, safePath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}
