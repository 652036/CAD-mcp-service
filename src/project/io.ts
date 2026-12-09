import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { resolveSafeWritePath } from "../utils/pathConfinement.js";
import { parseProjectFileJson } from "./codec.js";
import type { CadProjectFileV1 } from "./format.js";

export async function readProjectFile(path: string): Promise<CadProjectFileV1> {
  const body = await readFile(path, "utf8");
  return parseProjectFileJson(body);
}

export async function writeProjectFile(
  path: string,
  file: CadProjectFileV1,
): Promise<void> {
  const safePath = await resolveSafeWritePath(path);
  const dir = dirname(safePath);
  if (dir && dir !== ".") {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(safePath, JSON.stringify(file, null, 2), "utf8");
}
