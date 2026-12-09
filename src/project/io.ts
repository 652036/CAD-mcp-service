import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { resolveAllowedReadPath } from "../utils/pathGuard.js";
import { parseProjectFileJson } from "./codec.js";
import type { CadProjectFileV1 } from "./format.js";

export async function readProjectFile(path: string): Promise<CadProjectFileV1> {
  const safePath = await resolveAllowedReadPath(path);
  const body = await readFile(safePath, "utf8");
  return parseProjectFileJson(body);
}

export async function writeProjectFile(
  path: string,
  file: CadProjectFileV1,
): Promise<void> {
  const dir = dirname(path);
  if (dir && dir !== ".") {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(path, JSON.stringify(file, null, 2), "utf8");
}
