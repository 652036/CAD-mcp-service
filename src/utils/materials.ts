import type { Entity } from "../core/types.js";
import { materialsLibraryPlaceholder } from "../resources/libraries.js";

export type MaterialDefinition = {
  id: string;
  name: string;
  densityKgM3: number;
};

const CUBIC_MILLIMETRES_PER_CUBIC_METRE = 1_000_000_000;

function normalizeMaterialToken(value: string): string {
  return value.trim().toLowerCase();
}

export function cubicMillimetresToCubicMetres(volumeMm3: number): number {
  return volumeMm3 / CUBIC_MILLIMETRES_PER_CUBIC_METRE;
}

export function findMaterialDefinition(
  value: string | undefined,
): MaterialDefinition | undefined {
  if (!value) {
    return undefined;
  }
  const token = normalizeMaterialToken(value);
  return materialsLibraryPlaceholder.materials.find(
    (material) =>
      normalizeMaterialToken(material.id) === token ||
      normalizeMaterialToken(material.name) === token,
  );
}

export function buildMaterialPropertiesPatch(
  value: string,
  customDensityKgM3?: number,
): Record<string, unknown> {
  const material = findMaterialDefinition(value);
  if (!material) {
    const patch: Record<string, unknown> = {
      material: value,
      materialId: undefined,
      densityKgM3:
        typeof customDensityKgM3 === "number" &&
        Number.isFinite(customDensityKgM3) &&
        customDensityKgM3 > 0
          ? customDensityKgM3
          : undefined,
    };
    return patch;
  }
  return {
    material: material.name,
    materialId: material.id,
    densityKgM3:
      typeof customDensityKgM3 === "number" &&
      Number.isFinite(customDensityKgM3) &&
      customDensityKgM3 > 0
        ? customDensityKgM3
        : material.densityKgM3,
  };
}

export function applyMaterialProperties(
  existingProperties: Record<string, unknown> | undefined,
  materialName: string,
  customDensityKgM3?: number,
): {
  properties: Record<string, unknown>;
  known: boolean;
  densityKgM3?: number;
  warning?: string;
} {
  const next: Record<string, unknown> = { ...(existingProperties ?? {}) };
  // Clear previous material metadata so switching to an unknown material never leaks stale values.
  delete next.materialId;
  delete next.densityKgM3;

  const material = findMaterialDefinition(materialName);
  const validCustomDensity =
    typeof customDensityKgM3 === "number" &&
    Number.isFinite(customDensityKgM3) &&
    customDensityKgM3 > 0
      ? customDensityKgM3
      : undefined;

  if (material) {
    const density = validCustomDensity ?? material.densityKgM3;
    next.material = material.name;
    next.materialId = material.id;
    next.densityKgM3 = density;
    return { properties: next, known: true, densityKgM3: density };
  }

  next.material = materialName;
  if (validCustomDensity !== undefined) {
    next.densityKgM3 = validCustomDensity;
    return {
      properties: next,
      known: false,
      densityKgM3: validCustomDensity,
    };
  }

  return {
    properties: next,
    known: false,
    warning: `Unknown material "${materialName}": density is not in built-in library. Provide density_kg_m3 or use a known material (${materialsLibraryPlaceholder.materials.map((m) => m.id).join(", ")}).`,
  };
}

export function resolveMaterialInfo(entity: Entity): {
  densityKgM3: number;
  source: "explicit" | "library" | "default";
  materialName?: string;
  warning?: string;
} {
  const materialName =
    typeof entity.properties?.material === "string"
      ? entity.properties.material
      : typeof entity.properties?.materialId === "string"
        ? entity.properties.materialId
        : undefined;

  const explicitDensity = entity.properties?.densityKgM3;
  if (
    typeof explicitDensity === "number" &&
    Number.isFinite(explicitDensity) &&
    explicitDensity > 0
  ) {
    return {
      densityKgM3: explicitDensity,
      source: "explicit",
      materialName,
    };
  }
  if (typeof explicitDensity === "string") {
    const parsed = Number(explicitDensity);
    if (Number.isFinite(parsed) && parsed > 0) {
      return {
        densityKgM3: parsed,
        source: "explicit",
        materialName,
      };
    }
  }

  const materialToken =
    typeof entity.properties?.materialId === "string"
      ? entity.properties.materialId
      : typeof entity.properties?.material === "string"
        ? entity.properties.material
        : undefined;

  const matched = findMaterialDefinition(materialToken);
  if (matched) {
    return {
      densityKgM3: matched.densityKgM3,
      source: "library",
      materialName: matched.name,
    };
  }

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
