import type { Entity } from "../core/types.js";
import { materialsLibraryPlaceholder } from "../resources/libraries.js";

export type MaterialDefinition = { id: string; name: string; densityKgM3: number };

const CUBIC_MM_PER_M3 = 1_000_000_000;
const norm = (v: string) => v.trim().toLowerCase();

function parsePositiveDensity(value: unknown, allowString = false): number | undefined {
  const n = typeof value === "number" ? value : allowString && typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function cubicMillimetresToCubicMetres(volumeMm3: number): number {
  return volumeMm3 / CUBIC_MM_PER_M3;
}

export function findMaterialDefinition(value: string | undefined): MaterialDefinition | undefined {
  if (!value) return undefined;
  const token = norm(value);
  return materialsLibraryPlaceholder.materials.find((m) => norm(m.id) === token || norm(m.name) === token);
}

export function buildMaterialPropertiesPatch(value: string, customDensityKgM3?: number): Record<string, unknown> {
  const material = findMaterialDefinition(value);
  const custom = parsePositiveDensity(customDensityKgM3);
  return material
    ? { material: material.name, materialId: material.id, densityKgM3: custom ?? material.densityKgM3 }
    : { material: value, materialId: undefined, densityKgM3: custom };
}

export function applyMaterialProperties(
  existingProperties: Record<string, unknown> | undefined,
  materialName: string,
  customDensityKgM3?: number,
): { properties: Record<string, unknown>; known: boolean; densityKgM3?: number; warning?: string } {
  const next: Record<string, unknown> = { ...(existingProperties ?? {}) };
  delete next.materialId;
  delete next.densityKgM3;

  const material = findMaterialDefinition(materialName);
  const custom = parsePositiveDensity(customDensityKgM3);
  if (material) {
    const density = custom ?? material.densityKgM3;
    next.material = material.name;
    next.materialId = material.id;
    next.densityKgM3 = density;
    return { properties: next, known: true, densityKgM3: density };
  }
  next.material = materialName;
  if (custom !== undefined) {
    next.densityKgM3 = custom;
    return { properties: next, known: false, densityKgM3: custom };
  }
  const knownIds = materialsLibraryPlaceholder.materials.map((m) => m.id).join(", ");
  return {
    properties: next,
    known: false,
    warning: `Unknown material "${materialName}": density is not in built-in library. Provide density_kg_m3 or use a known material (${knownIds}).`,
  };
}

export function resolveMaterialInfo(entity: Entity): {
  densityKgM3: number;
  source: "explicit" | "library" | "default";
  materialName?: string;
  warning?: string;
} {
  const props = entity.properties;
  const mat = typeof props?.material === "string" ? props.material : undefined;
  const matId = typeof props?.materialId === "string" ? props.materialId : undefined;
  const materialName = mat ?? matId;
  const explicit = parsePositiveDensity(props?.densityKgM3, true);
  if (explicit !== undefined) return { densityKgM3: explicit, source: "explicit", materialName };
  const matched = findMaterialDefinition(matId ?? mat);
  if (matched) return { densityKgM3: matched.densityKgM3, source: "library", materialName: matched.name };
  return {
    densityKgM3: 1,
    source: "default",
    materialName,
    warning: materialName
      ? `Material "${materialName}" has no known density; defaulting to 1 kg/m³. Use set_material with a known material or explicit density_kg_m3.`
      : "No material assigned to solid; defaulting density to 1 kg/m³. Use set_material to assign a material.",
  };
}

export function resolveMaterialDensityKgM3(entity: Entity): number {
  return resolveMaterialInfo(entity).densityKgM3;
}
