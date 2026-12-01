import { deflateRawSync } from "node:zlib";
import type { Entity, Entity3D, NewEntity3D } from "../core/types.js";
import { is3dEntity } from "../utils/entityKinds.js";
import {
  getBoundingBox3D,
  getStoredOcctMetrics,
  type BoundingBox3D,
  type SolidMeshData,
} from "../utils/solidMetrics.js";

export type CadEntityLike = Pick<Entity, "type" | "coords"> & {
  id?: string;
  layer?: string;
  properties?: Record<string, unknown>;
};

export type TriangleMesh = {
  /** Flat vertex positions [x0,y0,z0, x1,y1,z1, ...] */
  positions: number[];
  /** Flat triangle vertex indices [a0,b0,c0, ...] */
  indices: number[];
};

function snapZero(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.abs(n) < 1e-11 ? 0 : n;
}

function fmtNum(n: number): string {
  const v = snapZero(n);
  return Number.isInteger(v) ? String(v) : Number(v.toFixed(6)).toString();
}

function computeTriNormal(
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
): [number, number, number] {
  const ax = p1[0] - p0[0];
  const ay = p1[1] - p0[1];
  const az = p1[2] - p0[2];
  const bx = p2[0] - p0[0];
  const by = p2[1] - p0[1];
  const bz = p2[2] - p0[2];
  const nx = ay * bz - az * by;
  const ny = az * bx - ax * bz;
  const nz = ax * by - ay * bx;
  const len = Math.hypot(nx, ny, nz);
  if (len <= 1e-12) return [0, 0, 1];
  return [snapZero(nx / len), snapZero(ny / len), snapZero(nz / len)];
}

function makeBoxMesh(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): TriangleMesh {
  const positions = [
    minX, minY, minZ, // 0
    maxX, minY, minZ, // 1
    maxX, maxY, minZ, // 2
    minX, maxY, minZ, // 3
    minX, minY, maxZ, // 4
    maxX, minY, maxZ, // 5
    maxX, maxY, maxZ, // 6
    minX, maxY, maxZ, // 7
  ];
  const indices = [
    // bottom (-Z)
    0, 2, 1, 0, 3, 2,
    // top (+Z)
    4, 5, 6, 4, 6, 7,
    // front (-Y)
    0, 1, 5, 0, 5, 4,
    // back (+Y)
    3, 6, 2, 3, 7, 6,
    // left (-X)
    0, 4, 7, 0, 7, 3,
    // right (+X)
    1, 2, 6, 1, 6, 5,
  ];
  return { positions, indices };
}

function makeSphereMesh(
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  latSegs = 16,
  lonSegs = 24,
): TriangleMesh {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= latSegs; i++) {
    const theta = (i * Math.PI) / latSegs;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    for (let j = 0; j < lonSegs; j++) {
      const phi = (j * 2 * Math.PI) / lonSegs;
      positions.push(
        snapZero(cx + radius * sinT * Math.cos(phi)),
        snapZero(cy + radius * sinT * Math.sin(phi)),
        snapZero(cz + radius * cosT),
      );
    }
  }
  for (let i = 0; i < latSegs; i++) {
    for (let j = 0; j < lonSegs; j++) {
      const nextJ = (j + 1) % lonSegs;
      const a = i * lonSegs + j;
      const b = (i + 1) * lonSegs + j;
      const c = (i + 1) * lonSegs + nextJ;
      const d = i * lonSegs + nextJ;
      if (i > 0) indices.push(a, b, d);
      if (i < latSegs - 1) indices.push(b, c, d);
    }
  }
  return { positions, indices };
}

function makeCylinderOrConeMesh(
  cx: number,
  cy: number,
  cz: number,
  bottomR: number,
  topR: number,
  height: number,
  segs = 24,
): TriangleMesh {
  const positions: number[] = [];
  const indices: number[] = [];
  const z0 = cz;
  const z1 = cz + height;

  // Bottom center = 0, top center = 1
  positions.push(cx, cy, z0, cx, cy, z1);
  const botStart = 2;
  for (let i = 0; i < segs; i++) {
    const a = (i * 2 * Math.PI) / segs;
    positions.push(
      snapZero(cx + bottomR * Math.cos(a)),
      snapZero(cy + bottomR * Math.sin(a)),
      z0,
    );
  }
  const topStart = botStart + segs;
  for (let i = 0; i < segs; i++) {
    const a = (i * 2 * Math.PI) / segs;
    positions.push(
      snapZero(cx + topR * Math.cos(a)),
      snapZero(cy + topR * Math.sin(a)),
      z1,
    );
  }

  for (let i = 0; i < segs; i++) {
    const next = (i + 1) % segs;
    const b0 = botStart + i;
    const b1 = botStart + next;
    const t0 = topStart + i;
    const t1 = topStart + next;
    // Lateral surface
    if (bottomR > 1e-9 && topR > 1e-9) {
      indices.push(b0, b1, t1, b0, t1, t0);
    } else if (bottomR > 1e-9) {
      indices.push(b0, b1, 1);
    } else if (topR > 1e-9) {
      indices.push(0, t1, t0);
    }
    // Bottom cap (-Z)
    if (bottomR > 1e-9) {
      indices.push(0, b1, b0);
    }
    // Top cap (+Z)
    if (topR > 1e-9) {
      indices.push(1, t0, t1);
    }
  }
  return { positions, indices };
}

function makeTorusMesh(
  cx: number,
  cy: number,
  cz: number,
  majorR: number,
  minorR: number,
  uSegs = 24,
  vSegs = 16,
): TriangleMesh {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i < uSegs; i++) {
    const u = (i * 2 * Math.PI) / uSegs;
    const cosU = Math.cos(u);
    const sinU = Math.sin(u);
    for (let j = 0; j < vSegs; j++) {
      const v = (j * 2 * Math.PI) / vSegs;
      const cosV = Math.cos(v);
      const sinV = Math.sin(v);
      const r = majorR + minorR * cosV;
      positions.push(
        snapZero(cx + r * cosU),
        snapZero(cy + r * sinU),
        snapZero(cz + minorR * sinV),
      );
    }
  }
  for (let i = 0; i < uSegs; i++) {
    const nextI = (i + 1) % uSegs;
    for (let j = 0; j < vSegs; j++) {
      const nextJ = (j + 1) % vSegs;
      const a = i * vSegs + j;
      const b = nextI * vSegs + j;
      const c = nextI * vSegs + nextJ;
      const d = i * vSegs + nextJ;
      indices.push(a, b, c, a, c, d);
    }
  }
  return { positions, indices };
}

export function tessellateEntity3D(entity: CadEntityLike): TriangleMesh {
  const stored = getStoredOcctMetrics(entity as Entity)?.mesh;
  if (
    stored &&
    stored.positions.length >= 9 &&
    stored.indices.length >= 3
  ) {
    return { positions: stored.positions, indices: stored.indices };
  }

  const c = entity.coords ?? [];
  switch (entity.type) {
    case "box":
    case "boolean_result": {
      const [x = 0, y = 0, z = 0, w = 0, h = 0, d = 0] = c;
      if (Math.abs(w) <= 1e-12 || Math.abs(h) <= 1e-12 || Math.abs(d) <= 1e-12) {
        return { positions: [], indices: [] };
      }
      return makeBoxMesh(
        Math.min(x, x + w),
        Math.min(y, y + h),
        Math.min(z, z + d),
        Math.max(x, x + w),
        Math.max(y, y + h),
        Math.max(z, z + d),
      );
    }
    case "sphere": {
      const [cx = 0, cy = 0, cz = 0, r = 0] = c;
      if (r <= 1e-12) return { positions: [], indices: [] };
      const segs =
        typeof entity.properties?.segments === "number"
          ? Math.max(8, Math.min(48, Math.round(entity.properties.segments)))
          : 24;
      return makeSphereMesh(cx, cy, cz, Math.abs(r), Math.max(8, Math.round(segs / 2)), segs);
    }
    case "cylinder": {
      const [cx = 0, cy = 0, cz = 0, r = 0, h = 0] = c;
      if (r <= 1e-12 || h <= 1e-12) return { positions: [], indices: [] };
      const segs =
        typeof entity.properties?.segments === "number"
          ? Math.max(8, Math.min(64, Math.round(entity.properties.segments)))
          : 24;
      return makeCylinderOrConeMesh(cx, cy, cz, Math.abs(r), Math.abs(r), h, segs);
    }
    case "cone": {
      const [cx = 0, cy = 0, cz = 0, br = 0, tr = 0, h = 0] = c;
      if (h <= 1e-12 || (br <= 1e-12 && tr <= 1e-12)) return { positions: [], indices: [] };
      return makeCylinderOrConeMesh(cx, cy, cz, Math.abs(br), Math.abs(tr), h, 24);
    }
    case "torus": {
      const [cx = 0, cy = 0, cz = 0, R = 0, r = 0] = c;
      if (R <= 1e-12 || r <= 1e-12) return { positions: [], indices: [] };
      return makeTorusMesh(cx, cy, cz, Math.abs(R), Math.abs(r), 24, 16);
    }
    case "prism": {
      const [x = 0, y = 0, w = 0, h = 0, d = 0] = c;
      if (Math.abs(w) <= 1e-12 || Math.abs(h) <= 1e-12 || Math.abs(d) <= 1e-12) {
        return { positions: [], indices: [] };
      }
      return makeBoxMesh(
        Math.min(x, x + w),
        Math.min(y, y + h),
        Math.min(0, d),
        Math.max(x, x + w),
        Math.max(y, y + h),
        Math.max(0, d),
      );
    }
    case "revolution": {
      const [cx = 0, cy = 0, r = 0, h = 0] = c;
      if (r <= 1e-12 || h <= 1e-12) return { positions: [], indices: [] };
      return makeCylinderOrConeMesh(cx, cy, 0, Math.abs(r), Math.abs(r), h, 24);
    }
    default: {
      const bbox = getBoundingBox3D(entity as Entity);
      const dx = bbox.max[0] - bbox.min[0];
      const dy = bbox.max[1] - bbox.min[1];
      const dz = Math.max(bbox.max[2] - bbox.min[2], 0);
      if (dx <= 1e-12 && dy <= 1e-12 && dz <= 1e-12) {
        return { positions: [], indices: [] };
      }
      return makeBoxMesh(
        bbox.min[0],
        bbox.min[1],
        bbox.min[2],
        bbox.max[0],
        bbox.max[1],
        dz > 1e-12 ? bbox.max[2] : bbox.min[2] + 0.001,
      );
    }
  }
}

export function computeMeshMetrics(mesh: TriangleMesh): {
  bbox: BoundingBox3D;
  volume: number;
  surfaceArea: number;
  centroid: [number, number, number];
  triangleCount: number;
} {
  const { positions, indices } = mesh;
  if (positions.length < 3 || indices.length < 3) {
    return {
      bbox: { min: [0, 0, 0], max: [0, 0, 0] },
      volume: 0,
      surfaceArea: 0,
      centroid: [0, 0, 0],
      triangleCount: 0,
    };
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  let signedVol6 = 0;
  let totalArea = 0;
  let cxAcc = 0;
  let cyAcc = 0;
  let czAcc = 0;

  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i] * 3;
    const i1 = indices[i + 1] * 3;
    const i2 = indices[i + 2] * 3;
    const x0 = positions[i0], y0 = positions[i0 + 1], z0 = positions[i0 + 2];
    const x1 = positions[i1], y1 = positions[i1 + 1], z1 = positions[i1 + 2];
    const x2 = positions[i2], y2 = positions[i2 + 1], z2 = positions[i2 + 2];

    const v6 =
      x0 * (y1 * z2 - z1 * y2) -
      y0 * (x1 * z2 - z1 * x2) +
      z0 * (x1 * y2 - y1 * x2);
    signedVol6 += v6;
    cxAcc += (x0 + x1 + x2) * v6;
    cyAcc += (y0 + y1 + y2) * v6;
    czAcc += (z0 + z1 + z2) * v6;

    const ex1 = x1 - x0, ey1 = y1 - y0, ez1 = z1 - z0;
    const ex2 = x2 - x0, ey2 = y2 - y0, ez2 = z2 - z0;
    const crx = ey1 * ez2 - ez1 * ey2;
    const cry = ez1 * ex2 - ex1 * ez2;
    const crz = ex1 * ey2 - ey1 * ex2;
    totalArea += 0.5 * Math.hypot(crx, cry, crz);
  }

  const volume = Math.abs(signedVol6 / 6);
  const centroid: [number, number, number] =
    Math.abs(signedVol6) > 1e-12
      ? [
          snapZero(cxAcc / (4 * signedVol6)),
          snapZero(cyAcc / (4 * signedVol6)),
          snapZero(czAcc / (4 * signedVol6)),
        ]
      : [
          snapZero((minX + maxX) / 2),
          snapZero((minY + maxY) / 2),
          snapZero((minZ + maxZ) / 2),
        ];

  return {
    bbox: {
      min: [snapZero(minX), snapZero(minY), snapZero(minZ)],
      max: [snapZero(maxX), snapZero(maxY), snapZero(maxZ)],
    },
    volume: snapZero(volume),
    surfaceArea: snapZero(totalArea),
    centroid,
    triangleCount: Math.floor(indices.length / 3),
  };
}

function meshToImportedEntity(
  mesh: TriangleMesh,
  source: string,
  name?: string,
): NewEntity3D {
  const metrics = computeMeshMetrics(mesh);
  const { min, max } = metrics.bbox;
  const meshData: SolidMeshData = {
    positions: mesh.positions,
    indices: mesh.indices,
  };
  return {
    type: "boolean_result",
    coords: [
      min[0],
      min[1],
      min[2],
      snapZero(max[0] - min[0]),
      snapZero(max[1] - min[1]),
      snapZero(max[2] - min[2]),
    ],
    properties: {
      source,
      ...(name ? { name } : {}),
      triangleCount: metrics.triangleCount,
      vertexCount: Math.floor(mesh.positions.length / 3),
      occtMetrics: {
        volume: metrics.volume,
        surfaceArea: metrics.surfaceArea,
        centroid: metrics.centroid,
        bbox: metrics.bbox,
        mesh: meshData,
      },
    },
  };
}

function tryParseBinaryStl(buf: Buffer): TriangleMesh | null {
  if (buf.length < 84) return null;
  const triCount = buf.readUInt32LE(80);
  if (triCount === 0 || 84 + triCount * 50 !== buf.length) {
    return null;
  }
  const positions: number[] = [];
  const indices: number[] = [];
  let offset = 84;
  for (let i = 0; i < triCount; i++) {
    // skip 12 bytes normal
    offset += 12;
    const base = positions.length / 3;
    for (let v = 0; v < 3; v++) {
      const x = buf.readFloatLE(offset);
      const y = buf.readFloatLE(offset + 4);
      const z = buf.readFloatLE(offset + 8);
      offset += 12;
      positions.push(snapZero(x), snapZero(y), snapZero(z));
    }
    indices.push(base, base + 1, base + 2);
    offset += 2; // attribute byte count
  }
  return { positions, indices };
}

export function parseStlLikeContent(content: string | Buffer): NewEntity3D[] {
  if (Buffer.isBuffer(content)) {
    const binMesh = tryParseBinaryStl(content);
    if (binMesh) {
      return [meshToImportedEntity(binMesh, "stl-binary-import")];
    }
    return parseStlLikeContent(content.toString("utf8"));
  }

  const trimmed = content.trim();
  if (trimmed === "") {
    return [];
  }

  // Check if string actually encodes a binary STL payload (latin1/utf8 fallback)
  const asBuf = Buffer.from(content, "latin1");
  const maybeBin = tryParseBinaryStl(asBuf);
  if (maybeBin && !trimmed.toLowerCase().startsWith("solid")) {
    return [meshToImportedEntity(maybeBin, "stl-binary-import")];
  }

  const lines = content.split(/\r?\n/);
  const solids: Array<{ name: string; positions: number[]; indices: number[]; hasFacet: boolean }> = [];
  let current: { name: string; positions: number[]; indices: number[]; hasFacet: boolean } | null = null;
  let facetVerts: [number, number, number][] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const lower = line.toLowerCase();

    if (lower.startsWith("solid") && !lower.startsWith("solid_")) {
      const name = line.slice(5).trim() || `stl_solid_${solids.length + 1}`;
      current = { name, positions: [], indices: [], hasFacet: false };
      solids.push(current);
      facetVerts = [];
      continue;
    }

    if (lower.startsWith("endsolid")) {
      current = null;
      facetVerts = [];
      continue;
    }

    if (lower.startsWith("facet normal")) {
      if (!current) {
        current = { name: `stl_solid_${solids.length + 1}`, positions: [], indices: [], hasFacet: true };
        solids.push(current);
      }
      current.hasFacet = true;
      facetVerts = [];
      continue;
    }

    if (lower.startsWith("vertex ")) {
      const parts = line.split(/\s+/);
      if (parts.length >= 4) {
        const x = Number(parts[1]);
        const y = Number(parts[2]);
        const z = Number(parts[3]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          facetVerts.push([x, y, z]);
        }
      }
      continue;
    }

    if (lower.startsWith("endfacet") || lower.startsWith("endloop")) {
      if (current && facetVerts.length >= 3) {
        const base = current.positions.length / 3;
        for (const [vx, vy, vz] of facetVerts) {
          current.positions.push(vx, vy, vz);
        }
        // Fan triangulate if >3 verts
        for (let k = 1; k + 1 < facetVerts.length; k++) {
          current.indices.push(base, base + k, base + k + 1);
        }
        facetVerts = [];
      }
    }
  }

  const parsedWithTris = solids.filter((s) => s.indices.length >= 3);
  if (parsedWithTris.length > 0) {
    return parsedWithTris.map((s) =>
      meshToImportedEntity(
        { positions: s.positions, indices: s.indices },
        "stl-ascii-import",
        s.name,
      ),
    );
  }

  // Handle structurally valid header-only STL (solid ... facet normal ... endsolid with 0 vertices)
  // without fabricating a bogus 10x10x10 box.
  const emptyHeaderSolids = solids.filter((s) => s.hasFacet);
  if (emptyHeaderSolids.length > 0) {
    return emptyHeaderSolids.map((s) =>
      meshToImportedEntity({ positions: [], indices: [] }, "stl-empty-mesh", s.name),
    );
  }

  throw new Error(
    "Invalid STL content: no ASCII STL facets/vertices or valid binary STL triangles found",
  );
}

export function exportStlLikeContent(entities: CadEntityLike[]): string {
  const solids = entities.filter((e) => is3dEntity(e as Entity));
  const lines: string[] = ["solid cad_mcp"];

  for (const solid of solids) {
    const mesh = tessellateEntity3D(solid);
    const { positions, indices } = mesh;
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const i0 = indices[i] * 3;
      const i1 = indices[i + 1] * 3;
      const i2 = indices[i + 2] * 3;
      const p0: [number, number, number] = [positions[i0], positions[i0 + 1], positions[i0 + 2]];
      const p1: [number, number, number] = [positions[i1], positions[i1 + 1], positions[i1 + 2]];
      const p2: [number, number, number] = [positions[i2], positions[i2 + 1], positions[i2 + 2]];
      const n = computeTriNormal(p0, p1, p2);

      lines.push(`  facet normal ${fmtNum(n[0])} ${fmtNum(n[1])} ${fmtNum(n[2])}`);
      lines.push("    outer loop");
      lines.push(`      vertex ${fmtNum(p0[0])} ${fmtNum(p0[1])} ${fmtNum(p0[2])}`);
      lines.push(`      vertex ${fmtNum(p1[0])} ${fmtNum(p1[1])} ${fmtNum(p1[2])}`);
      lines.push(`      vertex ${fmtNum(p2[0])} ${fmtNum(p2[1])} ${fmtNum(p2[2])}`);
      lines.push("    endloop");
      lines.push("  endfacet");
    }
  }

  lines.push("endsolid cad_mcp");
  return lines.join("\n");
}

export function exportObjContent(entities: CadEntityLike[]): string {
  const solids = entities.filter((e) => is3dEntity(e as Entity));
  const lines: string[] = ["# Wavefront OBJ exported by cad-mcp-server"];
  let globalVertexOffset = 0;
  let globalNormalOffset = 0;

  solids.forEach((solid, idx) => {
    const mesh = tessellateEntity3D(solid);
    if (mesh.positions.length < 9 || mesh.indices.length < 3) {
      return;
    }
    const name = `${solid.type}_${solid.id ?? idx}`;
    lines.push(`o ${name}`);

    const vertCount = Math.floor(mesh.positions.length / 3);
    for (let i = 0; i < vertCount; i++) {
      lines.push(
        `v ${fmtNum(mesh.positions[i * 3])} ${fmtNum(mesh.positions[i * 3 + 1])} ${fmtNum(mesh.positions[i * 3 + 2])}`,
      );
    }

    const triCount = Math.floor(mesh.indices.length / 3);
    for (let t = 0; t < triCount; t++) {
      const a = mesh.indices[t * 3];
      const b = mesh.indices[t * 3 + 1];
      const c = mesh.indices[t * 3 + 2];
      const p0: [number, number, number] = [
        mesh.positions[a * 3],
        mesh.positions[a * 3 + 1],
        mesh.positions[a * 3 + 2],
      ];
      const p1: [number, number, number] = [
        mesh.positions[b * 3],
        mesh.positions[b * 3 + 1],
        mesh.positions[b * 3 + 2],
      ];
      const p2: [number, number, number] = [
        mesh.positions[c * 3],
        mesh.positions[c * 3 + 1],
        mesh.positions[c * 3 + 2],
      ];
      const n = computeTriNormal(p0, p1, p2);
      const vnIdx = globalNormalOffset + t + 1;
      lines.push(`vn ${fmtNum(n[0])} ${fmtNum(n[1])} ${fmtNum(n[2])}`);
      lines.push(
        `f ${globalVertexOffset + a + 1}//${vnIdx} ${globalVertexOffset + b + 1}//${vnIdx} ${globalVertexOffset + c + 1}//${vnIdx}`,
      );
    }

    globalVertexOffset += vertCount;
    globalNormalOffset += triCount;
  });

  return lines.join("\n");
}

export function parseObjContent(content: string): NewEntity3D[] {
  const trimmed = content.trim();
  if (!trimmed) return [];

  const allVertices: [number, number, number][] = [];
  const groups: Array<{ name: string; faces: [number, number, number][] }> = [];
  let currentGroup: { name: string; faces: [number, number, number][] } | null = null;

  const ensureGroup = () => {
    if (!currentGroup) {
      currentGroup = { name: `obj_mesh_${groups.length + 1}`, faces: [] };
      groups.push(currentGroup);
    }
    return currentGroup;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    const cmd = parts[0];

    if (cmd === "o" || cmd === "g") {
      const name = parts.slice(1).join(" ") || `obj_mesh_${groups.length + 1}`;
      currentGroup = { name, faces: [] };
      groups.push(currentGroup);
    } else if (cmd === "v" && parts.length >= 4) {
      const x = Number(parts[1]);
      const y = Number(parts[2]);
      const z = Number(parts[3]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        allVertices.push([x, y, z]);
      }
    } else if (cmd === "f" && parts.length >= 4) {
      const group = ensureGroup();
      const idxList: number[] = [];
      for (let i = 1; i < parts.length; i++) {
        const rawIdx = Number(parts[i].split("/")[0]);
        if (!Number.isInteger(rawIdx) || rawIdx === 0) continue;
        const resolved = rawIdx > 0 ? rawIdx - 1 : allVertices.length + rawIdx;
        if (resolved >= 0 && resolved < allVertices.length) {
          idxList.push(resolved);
        }
      }
      for (let k = 1; k + 1 < idxList.length; k++) {
        group.faces.push([idxList[0], idxList[k], idxList[k + 1]]);
      }
    }
  }

  const nonEmptyGroups = groups.filter((g) => g.faces.length > 0);
  if (nonEmptyGroups.length === 0) {
    throw new Error("Invalid OBJ content: no valid vertices and faces found");
  }

  return nonEmptyGroups.map((group) => {
    const localMap = new Map<number, number>();
    const positions: number[] = [];
    const indices: number[] = [];

    const mapVertex = (globalIdx: number): number => {
      const existing = localMap.get(globalIdx);
      if (existing !== undefined) return existing;
      const next = positions.length / 3;
      const v = allVertices[globalIdx];
      positions.push(v[0], v[1], v[2]);
      localMap.set(globalIdx, next);
      return next;
    };

    for (const [a, b, c] of group.faces) {
      indices.push(mapVertex(a), mapVertex(b), mapVertex(c));
    }
    return meshToImportedEntity({ positions, indices }, "obj-import", group.name);
  });
}

export function exportGltfContent(entities: CadEntityLike[]): string {
  const solids = entities.filter((e) => is3dEntity(e as Entity));
  const chunks: Buffer[] = [];
  let byteOffset = 0;

  const bufferViews: Array<Record<string, unknown>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const meshes: Array<Record<string, unknown>> = [];
  const nodes: Array<Record<string, unknown>> = [];
  const rootNodeIndices: number[] = [];

  const appendAlignedBuffer = (buf: Buffer, target: number): number => {
    const pad = (4 - (byteOffset % 4)) % 4;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad));
      byteOffset += pad;
    }
    const bvIndex = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength: buf.byteLength,
      target,
    });
    chunks.push(buf);
    byteOffset += buf.byteLength;
    return bvIndex;
  };

  const MM_TO_METRES = 0.001;

  solids.forEach((solid, idx) => {
    const mesh = tessellateEntity3D(solid);
    if (mesh.positions.length < 9 || mesh.indices.length < 3) {
      return;
    }

    // Expand per-triangle flat vertices for crisp normals in glTF 2.0 (positions converted mm -> m per glTF 2.0 spec)
    const triCount = Math.floor(mesh.indices.length / 3);
    const vertCount = triCount * 3;
    const posArr = new Float32Array(vertCount * 3);
    const normArr = new Float32Array(vertCount * 3);
    const idxArr = new Uint32Array(vertCount);

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    for (let t = 0; t < triCount; t++) {
      const a = mesh.indices[t * 3] * 3;
      const b = mesh.indices[t * 3 + 1] * 3;
      const c = mesh.indices[t * 3 + 2] * 3;
      const p0: [number, number, number] = [mesh.positions[a], mesh.positions[a + 1], mesh.positions[a + 2]];
      const p1: [number, number, number] = [mesh.positions[b], mesh.positions[b + 1], mesh.positions[b + 2]];
      const p2: [number, number, number] = [mesh.positions[c], mesh.positions[c + 1], mesh.positions[c + 2]];
      const n = computeTriNormal(p0, p1, p2);
      const pts = [p0, p1, p2];

      for (let k = 0; k < 3; k++) {
        const vi = t * 3 + k;
        const [rawX, rawY, rawZ] = pts[k];
        posArr[vi * 3] = snapZero(rawX * MM_TO_METRES);
        posArr[vi * 3 + 1] = snapZero(rawY * MM_TO_METRES);
        posArr[vi * 3 + 2] = snapZero(rawZ * MM_TO_METRES);
        const px = posArr[vi * 3];
        const py = posArr[vi * 3 + 1];
        const pz = posArr[vi * 3 + 2];
        normArr[vi * 3] = n[0];
        normArr[vi * 3 + 1] = n[1];
        normArr[vi * 3 + 2] = n[2];
        idxArr[vi] = vi;

        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (pz < minZ) minZ = pz;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
        if (pz > maxZ) maxZ = pz;
      }
    }

    const posBuf = Buffer.from(posArr.buffer, posArr.byteOffset, posArr.byteLength);
    const normBuf = Buffer.from(normArr.buffer, normArr.byteOffset, normArr.byteLength);
    const idxBuf = Buffer.from(idxArr.buffer, idxArr.byteOffset, idxArr.byteLength);

    const posBv = appendAlignedBuffer(posBuf, 34962); // ARRAY_BUFFER
    const normBv = appendAlignedBuffer(normBuf, 34962);
    const idxBv = appendAlignedBuffer(idxBuf, 34963); // ELEMENT_ARRAY_BUFFER

    const posAcc = accessors.length;
    accessors.push({
      bufferView: posBv,
      componentType: 5126, // FLOAT
      count: vertCount,
      type: "VEC3",
      min: [snapZero(minX), snapZero(minY), snapZero(minZ)],
      max: [snapZero(maxX), snapZero(maxY), snapZero(maxZ)],
    });

    const normAcc = accessors.length;
    accessors.push({
      bufferView: normBv,
      componentType: 5126, // FLOAT
      count: vertCount,
      type: "VEC3",
    });

    const idxAcc = accessors.length;
    accessors.push({
      bufferView: idxBv,
      componentType: 5125, // UNSIGNED_INT
      count: vertCount,
      type: "SCALAR",
    });

    const meshIndex = meshes.length;
    const nodeName = solid.id ? `${solid.type}_${solid.id}` : `${solid.type}_${idx}`;
    meshes.push({
      name: nodeName,
      primitives: [
        {
          attributes: {
            POSITION: posAcc,
            NORMAL: normAcc,
          },
          indices: idxAcc,
          mode: 4, // TRIANGLES
        },
      ],
    });

    const nodeIndex = nodes.length;
    nodes.push({
      name: nodeName,
      mesh: meshIndex,
    });
    rootNodeIndices.push(nodeIndex);
  });

  const combinedBuffer = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
  const gltf: Record<string, unknown> = {
    asset: {
      version: "2.0",
      generator: "cad-mcp-server",
    },
    scene: 0,
    scenes: [{ name: "Scene", nodes: rootNodeIndices }],
    nodes,
    meshes,
    accessors,
    bufferViews,
    buffers:
      combinedBuffer.byteLength > 0
        ? [
            {
              byteLength: combinedBuffer.byteLength,
              uri: `data:application/octet-stream;base64,${combinedBuffer.toString("base64")}`,
            },
          ]
        : [],
  };

  return JSON.stringify(gltf, null, 2);
}

// ============================================================================
// Standard ZIP / OPC (.3mf) writer using Node built-in zlib
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const uncompressed = entry.data;
    const compressed = deflateRawSync(uncompressed);
    const crc = crc32(uncompressed);

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature PK\x03\x04
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(0, 6); // general purpose bit flag
    localHeader.writeUInt16LE(8, 8); // compression method: deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, compressed);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature PK\x01\x02
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0, 8); // flags
    centralHeader.writeUInt16LE(8, 10); // compression: deflate
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0, 14); // mod date
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // signature PK\x05\x06
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function weldTriangleMesh(
  mesh: TriangleMesh,
  tolerance = 1e-5,
): TriangleMesh {
  const vertCount = Math.floor(mesh.positions.length / 3);
  if (vertCount === 0 || mesh.indices.length < 3) {
    return { positions: [], indices: [] };
  }

  const tol = Math.max(tolerance, 1e-9);
  const tolSq = tol * tol;
  const cellMap = new Map<string, number[]>();
  const weldedPos: number[] = [];
  const remap = new Int32Array(vertCount);

  for (let i = 0; i < vertCount; i++) {
    const x = snapZero(mesh.positions[i * 3]);
    const y = snapZero(mesh.positions[i * 3 + 1]);
    const z = snapZero(mesh.positions[i * 3 + 2]);
    const gx = Math.floor(x / tol);
    const gy = Math.floor(y / tol);
    const gz = Math.floor(z / tol);

    let matched = -1;
    outer: for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = cellMap.get(`${gx + dx},${gy + dy},${gz + dz}`);
          if (!bucket) continue;
          for (const candidate of bucket) {
            const cx = weldedPos[candidate * 3];
            const cy = weldedPos[candidate * 3 + 1];
            const cz = weldedPos[candidate * 3 + 2];
            const distSq =
              (x - cx) * (x - cx) + (y - cy) * (y - cy) + (z - cz) * (z - cz);
            if (distSq <= tolSq) {
              matched = candidate;
              break outer;
            }
          }
        }
      }
    }

    if (matched !== -1) {
      remap[i] = matched;
    } else {
      const nextIdx = weldedPos.length / 3;
      weldedPos.push(x, y, z);
      remap[i] = nextIdx;
      const key = `${gx},${gy},${gz}`;
      const bucket = cellMap.get(key);
      if (bucket) {
        bucket.push(nextIdx);
      } else {
        cellMap.set(key, [nextIdx]);
      }
    }
  }

  const rawIndices: number[] = [];
  const seenTris = new Set<string>();
  const triCount = Math.floor(mesh.indices.length / 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = mesh.indices[t * 3];
    const i1 = mesh.indices[t * 3 + 1];
    const i2 = mesh.indices[t * 3 + 2];
    if (
      i0 < 0 ||
      i0 >= vertCount ||
      i1 < 0 ||
      i1 >= vertCount ||
      i2 < 0 ||
      i2 >= vertCount
    ) {
      continue;
    }
    const a = remap[i0];
    const b = remap[i1];
    const c = remap[i2];
    if (a === b || b === c || a === c) {
      continue;
    }

    // Cull zero-area degenerate triangles
    const ax = weldedPos[a * 3], ay = weldedPos[a * 3 + 1], az = weldedPos[a * 3 + 2];
    const bx = weldedPos[b * 3], by = weldedPos[b * 3 + 1], bz = weldedPos[b * 3 + 2];
    const cx = weldedPos[c * 3], cy = weldedPos[c * 3 + 1], cz = weldedPos[c * 3 + 2];
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const crossX = aby * acz - abz * acy;
    const crossY = abz * acx - abx * acz;
    const crossZ = abx * acy - aby * acx;
    if (crossX * crossX + crossY * crossY + crossZ * crossZ <= 1e-24) {
      continue;
    }

    // Canonical cyclic key to skip duplicate directed triangles
    let triKey: string;
    if (a < b && a < c) {
      triKey = `${a},${b},${c}`;
    } else if (b < a && b < c) {
      triKey = `${b},${c},${a}`;
    } else {
      triKey = `${c},${a},${b}`;
    }
    if (seenTris.has(triKey)) {
      continue;
    }
    seenTris.add(triKey);
    rawIndices.push(a, b, c);
  }

  // Compact vertex list so no unreferenced vertices remain
  const compactMap = new Int32Array(weldedPos.length / 3).fill(-1);
  const finalPositions: number[] = [];
  const finalIndices: number[] = [];
  for (let i = 0; i < rawIndices.length; i++) {
    const oldIdx = rawIndices[i];
    let newIdx = compactMap[oldIdx];
    if (newIdx === -1) {
      newIdx = finalPositions.length / 3;
      compactMap[oldIdx] = newIdx;
      finalPositions.push(
        weldedPos[oldIdx * 3],
        weldedPos[oldIdx * 3 + 1],
        weldedPos[oldIdx * 3 + 2],
      );
    }
    finalIndices.push(newIdx);
  }

  return { positions: finalPositions, indices: finalIndices };
}

export function export3mfBuffer(entities: CadEntityLike[]): Buffer {
  const solids = entities.filter((e) => is3dEntity(e as Entity));

  const objectBlocks: string[] = [];
  const buildItems: string[] = [];
  let objectId = 1;

  for (const solid of solids) {
    const rawMesh = tessellateEntity3D(solid);
    if (rawMesh.positions.length < 9 || rawMesh.indices.length < 3) {
      continue;
    }
    // Weld shared face-local vertices and remove degenerate triangles to satisfy 3MF manifold edge spec
    const mesh = weldTriangleMesh(rawMesh, 1e-5);
    if (mesh.positions.length < 9 || mesh.indices.length < 3) {
      continue;
    }
    const vertLines: string[] = [];
    for (let i = 0; i < mesh.positions.length; i += 3) {
      vertLines.push(
        `          <vertex x="${fmtNum(mesh.positions[i])}" y="${fmtNum(mesh.positions[i + 1])}" z="${fmtNum(mesh.positions[i + 2])}" />`,
      );
    }
    const triLines: string[] = [];
    for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
      triLines.push(
        `          <triangle v1="${mesh.indices[i]}" v2="${mesh.indices[i + 1]}" v3="${mesh.indices[i + 2]}" />`,
      );
    }
    const nameAttr = solid.id ? ` name="${escapeXml(`${solid.type}_${solid.id}`)}"` : "";
    objectBlocks.push(
      [
        `      <object id="${objectId}" type="model"${nameAttr}>`,
        "        <mesh>",
        "          <vertices>",
        ...vertLines,
        "          </vertices>",
        "          <triangles>",
        ...triLines,
        "          </triangles>",
        "        </mesh>",
        "      </object>",
      ].join("\n"),
    );
    buildItems.push(`    <item objectid="${objectId}" />`);
    objectId++;
  }

  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />',
    '  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />',
    "</Types>",
  ].join("\n");

  const relsXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />',
    "</Relationships>",
  ].join("\n");

  const modelXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    "  <resources>",
    ...objectBlocks,
    "  </resources>",
    "  <build>",
    ...buildItems,
    "  </build>",
    "</model>",
  ].join("\n");

  return buildZipBuffer([
    { name: "[Content_Types].xml", data: Buffer.from(contentTypesXml, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(relsXml, "utf8") },
    { name: "3D/3dmodel.model", data: Buffer.from(modelXml, "utf8") },
  ]);
}
