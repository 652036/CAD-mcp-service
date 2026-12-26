import type { Entity } from "../core/types.js";

export interface McpMeshSummary {
  vertexCount: number;
  triangleCount: number;
}

export interface McpTopologySummary {
  faceCount: number;
  edgeCount: number;
  vertexCount: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeOcctMetrics(rawMetrics: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...rawMetrics };

  if ("mesh" in sanitized) {
    const rawMesh = sanitized.mesh;
    delete sanitized.mesh;
    if (isPlainRecord(rawMesh)) {
      const positionsLen = Array.isArray(rawMesh.positions) ? rawMesh.positions.length : 0;
      const indicesLen = Array.isArray(rawMesh.indices) ? rawMesh.indices.length : 0;
      const meshSummary: McpMeshSummary = {
        vertexCount: Math.floor(positionsLen / 3),
        triangleCount: Math.floor(indicesLen / 3),
      };
      sanitized.meshSummary = meshSummary;
    }
  }

  if ("topology" in sanitized) {
    const rawTopology = sanitized.topology;
    delete sanitized.topology;
    if (isPlainRecord(rawTopology)) {
      const topologySummary: McpTopologySummary = {
        faceCount: Array.isArray(rawTopology.faces) ? rawTopology.faces.length : 0,
        edgeCount: Array.isArray(rawTopology.edges) ? rawTopology.edges.length : 0,
        vertexCount: Array.isArray(rawTopology.vertices) ? rawTopology.vertices.length : 0,
      };
      sanitized.topologySummary = topologySummary;
    }
  }

  return sanitized;
}

/**
 * Returns a shallow-copied Entity safe for MCP JSON serialization without mutating
 * the internal SceneGraph entity. Strips large 3D blobs (`properties.occtBrep`,
 * `properties.occtMetrics.mesh`, `properties.occtMetrics.topology`) and replaces
 * them with compact summary metadata.
 */
export function sanitizeEntityForMcp<T extends Entity>(entity: T): T {
  const props = entity.properties;
  if (!isPlainRecord(props)) {
    return { ...entity };
  }

  const hasBrepKey = "occtBrep" in props;
  const hasMetricsKey = "occtMetrics" in props && isPlainRecord(props.occtMetrics);
  if (!hasBrepKey && !hasMetricsKey) {
    return { ...entity };
  }

  const sanitizedProps: Record<string, unknown> = { ...props };

  if (hasBrepKey) {
    const rawBrep = sanitizedProps.occtBrep;
    delete sanitizedProps.occtBrep;
    if (typeof rawBrep === "string") {
      sanitizedProps.hasOcctBrep = rawBrep.length > 0;
      sanitizedProps.occtBrepBytes = Buffer.byteLength(rawBrep, "utf8");
    } else {
      sanitizedProps.hasOcctBrep = false;
      sanitizedProps.occtBrepBytes = 0;
    }
  }

  if (hasMetricsKey) {
    sanitizedProps.occtMetrics = sanitizeOcctMetrics(props.occtMetrics as Record<string, unknown>);
  }

  return {
    ...entity,
    properties: sanitizedProps,
  };
}

export function sanitizeEntitiesForMcp<T extends Entity>(entities: readonly T[]): T[] {
  return entities.map((entity) => sanitizeEntityForMcp(entity));
}
