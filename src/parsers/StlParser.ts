import type { Entity, NewEntity3D } from "../core/types.js";
import { is3dEntity } from "../utils/entityKinds.js";
import { buildStoreZip, buildStoreZipAsync, escapeXml } from "../utils/common.js";
import {
  getBoundingBox3D,
  getStoredOcctMetrics,
  type BoundingBox3D,
} from "../utils/solidMetrics.js";

export type CadEntityLike = Pick<Entity, "type" | "coords"> & {
  id?: string;
  layer?: string;
  properties?: Record<string, unknown>;
};

export type TriangleMesh = { positions: number[]; indices: number[] };

const snapZero = (n: number): number => (!Number.isFinite(n) || Math.abs(n) < 1e-11 ? 0 : n);
const fmtNum = (n: number): string => {
  const v = snapZero(n);
  return Number.isInteger(v) ? String(v) : Number(v.toFixed(6)).toString();
};

function computeTriNormal(
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
): [number, number, number] {
  const ax = p1[0] - p0[0], ay = p1[1] - p0[1], az = p1[2] - p0[2];
  const bx = p2[0] - p0[0], by = p2[1] - p0[1], bz = p2[2] - p0[2];
  const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
  const len = Math.hypot(nx, ny, nz);
  return len <= 1e-12 ? [0, 0, 1] : [snapZero(nx / len), snapZero(ny / len), snapZero(nz / len)];
}

function makeBoxMesh(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): TriangleMesh {
  return {
    positions: [
      minX, minY, minZ, maxX, minY, minZ, maxX, maxY, minZ, minX, maxY, minZ,
      minX, minY, maxZ, maxX, minY, maxZ, maxX, maxY, maxZ, minX, maxY, maxZ,
    ],
    indices: [
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4,
      3, 6, 2, 3, 7, 6, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
    ],
  };
}

function makeSphereMesh(cx: number, cy: number, cz: number, radius: number, lat = 16, lon = 24): TriangleMesh {
  const positions: number[] = [], indices: number[] = [];
  for (let i = 0; i <= lat; i++) {
    const theta = (i * Math.PI) / lat, sT = Math.sin(theta), cT = Math.cos(theta);
    for (let j = 0; j < lon; j++) {
      const phi = (j * 2 * Math.PI) / lon;
      positions.push(snapZero(cx + radius * sT * Math.cos(phi)), snapZero(cy + radius * sT * Math.sin(phi)), snapZero(cz + radius * cT));
    }
  }
  for (let i = 0; i < lat; i++) {
    for (let j = 0; j < lon; j++) {
      const nj = (j + 1) % lon, a = i * lon + j, b = (i + 1) * lon + j, c = (i + 1) * lon + nj, d = i * lon + nj;
      if (i > 0) indices.push(a, b, d);
      if (i < lat - 1) indices.push(b, c, d);
    }
  }
  return { positions, indices };
}

function makeCylinderOrConeMesh(cx: number, cy: number, cz: number, bR: number, tR: number, h: number, segs = 24): TriangleMesh {
  const positions: number[] = [cx, cy, cz, cx, cy, cz + h], indices: number[] = [];
  const z0 = cz, z1 = cz + h, botStart = 2, topStart = 2 + segs;
  for (let i = 0; i < segs; i++) {
    const a = (i * 2 * Math.PI) / segs;
    positions.push(snapZero(cx + bR * Math.cos(a)), snapZero(cy + bR * Math.sin(a)), z0);
  }
  for (let i = 0; i < segs; i++) {
    const a = (i * 2 * Math.PI) / segs;
    positions.push(snapZero(cx + tR * Math.cos(a)), snapZero(cy + tR * Math.sin(a)), z1);
  }
  for (let i = 0; i < segs; i++) {
    const next = (i + 1) % segs;
    const b0 = botStart + i, b1 = botStart + next, t0 = topStart + i, t1 = topStart + next;
    if (bR > 1e-9 && tR > 1e-9) indices.push(b0, b1, t1, b0, t1, t0);
    else if (bR > 1e-9) indices.push(b0, b1, 1);
    else if (tR > 1e-9) indices.push(0, t1, t0);
    if (bR > 1e-9) indices.push(0, b1, b0);
    if (tR > 1e-9) indices.push(1, t0, t1);
  }
  return { positions, indices };
}

function makeTorusMesh(cx: number, cy: number, cz: number, majorR: number, minorR: number, uSegs = 24, vSegs = 16): TriangleMesh {
  const positions: number[] = [], indices: number[] = [];
  for (let i = 0; i < uSegs; i++) {
    const u = (i * 2 * Math.PI) / uSegs, cU = Math.cos(u), sU = Math.sin(u);
    for (let j = 0; j < vSegs; j++) {
      const v = (j * 2 * Math.PI) / vSegs, r = majorR + minorR * Math.cos(v);
      positions.push(snapZero(cx + r * cU), snapZero(cy + r * sU), snapZero(cz + minorR * Math.sin(v)));
    }
  }
  for (let i = 0; i < uSegs; i++) {
    const ni = (i + 1) % uSegs;
    for (let j = 0; j < vSegs; j++) {
      const nj = (j + 1) % vSegs;
      const a = i * vSegs + j, b = ni * vSegs + j, c = ni * vSegs + nj, d = i * vSegs + nj;
      indices.push(a, b, c, a, c, d);
    }
  }
  return { positions, indices };
}

export function tessellateEntity3D(entity: CadEntityLike): TriangleMesh {
  const stored = getStoredOcctMetrics(entity as Entity)?.mesh;
  if (stored && stored.positions.length >= 9 && stored.indices.length >= 3) {
    return { positions: stored.positions, indices: stored.indices };
  }
  const c = entity.coords ?? [];
  const segProp = typeof entity.properties?.segments === "number" ? entity.properties.segments : undefined;
  switch (entity.type) {
    case "box":
    case "boolean_result": {
      const [x = 0, y = 0, z = 0, w = 0, h = 0, d = 0] = c;
      if (Math.abs(w) <= 1e-12 || Math.abs(h) <= 1e-12 || Math.abs(d) <= 1e-12) return { positions: [], indices: [] };
      return makeBoxMesh(Math.min(x, x + w), Math.min(y, y + h), Math.min(z, z + d), Math.max(x, x + w), Math.max(y, y + h), Math.max(z, z + d));
    }
    case "sphere": {
      const [cx = 0, cy = 0, cz = 0, r = 0] = c;
      if (r <= 1e-12) return { positions: [], indices: [] };
      const segs = segProp ? Math.max(8, Math.min(48, Math.round(segProp))) : 24;
      return makeSphereMesh(cx, cy, cz, Math.abs(r), Math.max(8, Math.round(segs / 2)), segs);
    }
    case "cylinder": {
      const [cx = 0, cy = 0, cz = 0, r = 0, h = 0] = c;
      if (r <= 1e-12 || h <= 1e-12) return { positions: [], indices: [] };
      const segs = segProp ? Math.max(8, Math.min(64, Math.round(segProp))) : 24;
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
      if (Math.abs(w) <= 1e-12 || Math.abs(h) <= 1e-12 || Math.abs(d) <= 1e-12) return { positions: [], indices: [] };
      return makeBoxMesh(Math.min(x, x + w), Math.min(y, y + h), Math.min(0, d), Math.max(x, x + w), Math.max(y, y + h), Math.max(0, d));
    }
    case "revolution": {
      const [cx = 0, cy = 0, r = 0, h = 0] = c;
      if (r <= 1e-12 || h <= 1e-12) return { positions: [], indices: [] };
      return makeCylinderOrConeMesh(cx, cy, 0, Math.abs(r), Math.abs(r), h, 24);
    }
    default: {
      const bb = getBoundingBox3D(entity as Entity);
      const dz = Math.max(bb.max[2] - bb.min[2], 0);
      if (bb.max[0] - bb.min[0] <= 1e-12 && bb.max[1] - bb.min[1] <= 1e-12 && dz <= 1e-12) return { positions: [], indices: [] };
      return makeBoxMesh(bb.min[0], bb.min[1], bb.min[2], bb.max[0], bb.max[1], dz > 1e-12 ? bb.max[2] : bb.min[2] + 0.001);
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
    return { bbox: { min: [0, 0, 0], max: [0, 0, 0] }, volume: 0, surfaceArea: 0, centroid: [0, 0, 0], triangleCount: 0 };
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  let signedVol6 = 0, totalArea = 0, cxAcc = 0, cyAcc = 0, czAcc = 0;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i] * 3, i1 = indices[i + 1] * 3, i2 = indices[i + 2] * 3;
    const x0 = positions[i0], y0 = positions[i0 + 1], z0 = positions[i0 + 2];
    const x1 = positions[i1], y1 = positions[i1 + 1], z1 = positions[i1 + 2];
    const x2 = positions[i2], y2 = positions[i2 + 1], z2 = positions[i2 + 2];
    const v6 = x0 * (y1 * z2 - z1 * y2) - y0 * (x1 * z2 - z1 * x2) + z0 * (x1 * y2 - y1 * x2);
    signedVol6 += v6;
    cxAcc += (x0 + x1 + x2) * v6; cyAcc += (y0 + y1 + y2) * v6; czAcc += (z0 + z1 + z2) * v6;
    const ex1 = x1 - x0, ey1 = y1 - y0, ez1 = z1 - z0;
    const ex2 = x2 - x0, ey2 = y2 - y0, ez2 = z2 - z0;
    totalArea += 0.5 * Math.hypot(ey1 * ez2 - ez1 * ey2, ez1 * ex2 - ex1 * ez2, ex1 * ey2 - ey1 * ex2);
  }
  const centroid: [number, number, number] =
    Math.abs(signedVol6) > 1e-12
      ? [snapZero(cxAcc / (4 * signedVol6)), snapZero(cyAcc / (4 * signedVol6)), snapZero(czAcc / (4 * signedVol6))]
      : [snapZero((minX + maxX) / 2), snapZero((minY + maxY) / 2), snapZero((minZ + maxZ) / 2)];
  return {
    bbox: { min: [snapZero(minX), snapZero(minY), snapZero(minZ)], max: [snapZero(maxX), snapZero(maxY), snapZero(maxZ)] },
    volume: snapZero(Math.abs(signedVol6 / 6)),
    surfaceArea: snapZero(totalArea),
    centroid,
    triangleCount: Math.floor(indices.length / 3),
  };
}

function meshToImportedEntity(mesh: TriangleMesh, source: string, name?: string): NewEntity3D {
  const m = computeMeshMetrics(mesh);
  const { min, max } = m.bbox;
  return {
    type: "boolean_result",
    coords: [min[0], min[1], min[2], snapZero(max[0] - min[0]), snapZero(max[1] - min[1]), snapZero(max[2] - min[2])],
    properties: {
      source,
      ...(name ? { name } : {}),
      triangleCount: m.triangleCount,
      vertexCount: Math.floor(mesh.positions.length / 3),
      occtMetrics: {
        volume: m.volume,
        surfaceArea: m.surfaceArea,
        centroid: m.centroid,
        bbox: m.bbox,
        mesh: { positions: mesh.positions, indices: mesh.indices },
      },
    },
  };
}

function tryParseBinaryStl(buf: Buffer): TriangleMesh | null {
  if (buf.length < 84) return null;
  const triCount = buf.readUInt32LE(80);
  if (triCount === 0 || 84 + triCount * 50 !== buf.length) return null;
  const positions = new Array<number>(triCount * 9);
  const indices = new Array<number>(triCount * 3);
  let off = 84;
  for (let i = 0; i < triCount; i++) {
    off += 12;
    const pBase = i * 9, vBase = i * 3;
    for (let v = 0; v < 3; v++) {
      positions[pBase + v * 3] = snapZero(buf.readFloatLE(off));
      positions[pBase + v * 3 + 1] = snapZero(buf.readFloatLE(off + 4));
      positions[pBase + v * 3 + 2] = snapZero(buf.readFloatLE(off + 8));
      off += 12;
    }
    indices[vBase] = vBase; indices[vBase + 1] = vBase + 1; indices[vBase + 2] = vBase + 2;
    off += 2;
  }
  return { positions, indices };
}

export function parseStlLikeContent(content: string | Buffer): NewEntity3D[] {
  if (Buffer.isBuffer(content)) {
    const bin = tryParseBinaryStl(content);
    return bin ? [meshToImportedEntity(bin, "stl-binary-import")] : parseStlLikeContent(content.toString("utf8"));
  }
  const trimmed = content.trim();
  if (!trimmed) return [];
  const maybeBin = tryParseBinaryStl(Buffer.from(content, "latin1"));
  if (maybeBin && !trimmed.toLowerCase().startsWith("solid")) {
    return [meshToImportedEntity(maybeBin, "stl-binary-import")];
  }
  const solids: Array<{ name: string; positions: number[]; indices: number[]; hasFacet: boolean }> = [];
  let cur: { name: string; positions: number[]; indices: number[]; hasFacet: boolean } | null = null;
  let verts: [number, number, number][] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const low = line.toLowerCase();
    if (low.startsWith("solid") && !low.startsWith("solid_")) {
      cur = { name: line.slice(5).trim() || `stl_solid_${solids.length + 1}`, positions: [], indices: [], hasFacet: false };
      solids.push(cur); verts = [];
    } else if (low.startsWith("endsolid")) {
      cur = null; verts = [];
    } else if (low.startsWith("facet normal")) {
      if (!cur) { cur = { name: `stl_solid_${solids.length + 1}`, positions: [], indices: [], hasFacet: true }; solids.push(cur); }
      cur.hasFacet = true; verts = [];
    } else if (low.startsWith("vertex ")) {
      const p = line.split(/\s+/);
      if (p.length >= 4) {
        const x = Number(p[1]), y = Number(p[2]), z = Number(p[3]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) verts.push([x, y, z]);
      }
    } else if ((low.startsWith("endfacet") || low.startsWith("endloop")) && cur && verts.length >= 3) {
      const base = cur.positions.length / 3;
      for (const [vx, vy, vz] of verts) cur.positions.push(vx, vy, vz);
      for (let k = 1; k + 1 < verts.length; k++) cur.indices.push(base, base + k, base + k + 1);
      verts = [];
    }
  }
  const withTris = solids.filter((s) => s.indices.length >= 3);
  if (withTris.length > 0) return withTris.map((s) => meshToImportedEntity({ positions: s.positions, indices: s.indices }, "stl-ascii-import", s.name));
  const emptyHeader = solids.filter((s) => s.hasFacet);
  if (emptyHeader.length > 0) return emptyHeader.map((s) => meshToImportedEntity({ positions: [], indices: [] }, "stl-empty-mesh", s.name));
  throw new Error("Invalid STL content: no ASCII STL facets/vertices or valid binary STL triangles found");
}

export function exportStlLikeContent(entities: CadEntityLike[]): string {
  const lines: string[] = ["solid cad_mcp"];
  for (const solid of entities) {
    if (!is3dEntity(solid as Entity)) continue;
    const { positions, indices } = tessellateEntity3D(solid);
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const i0 = indices[i] * 3, i1 = indices[i + 1] * 3, i2 = indices[i + 2] * 3;
      const p0: [number, number, number] = [positions[i0], positions[i0 + 1], positions[i0 + 2]];
      const p1: [number, number, number] = [positions[i1], positions[i1 + 1], positions[i1 + 2]];
      const p2: [number, number, number] = [positions[i2], positions[i2 + 1], positions[i2 + 2]];
      const n = computeTriNormal(p0, p1, p2);
      lines.push(
        `  facet normal ${fmtNum(n[0])} ${fmtNum(n[1])} ${fmtNum(n[2])}`,
        "    outer loop",
        `      vertex ${fmtNum(p0[0])} ${fmtNum(p0[1])} ${fmtNum(p0[2])}`,
        `      vertex ${fmtNum(p1[0])} ${fmtNum(p1[1])} ${fmtNum(p1[2])}`,
        `      vertex ${fmtNum(p2[0])} ${fmtNum(p2[1])} ${fmtNum(p2[2])}`,
        "    endloop",
        "  endfacet",
      );
    }
  }
  lines.push("endsolid cad_mcp");
  return lines.join("\n");
}

export function exportObjContent(entities: CadEntityLike[]): string {
  const lines: string[] = ["# Wavefront OBJ exported by cad-mcp-server"];
  let vOff = 0, nOff = 0, idx = 0;
  for (const solid of entities) {
    if (!is3dEntity(solid as Entity)) continue;
    const { positions, indices } = tessellateEntity3D(solid);
    if (positions.length < 9 || indices.length < 3) { idx++; continue; }
    lines.push(`o ${solid.type}_${solid.id ?? idx}`);
    const vCount = Math.floor(positions.length / 3);
    for (let i = 0; i < vCount; i++) {
      lines.push(`v ${fmtNum(positions[i * 3])} ${fmtNum(positions[i * 3 + 1])} ${fmtNum(positions[i * 3 + 2])}`);
    }
    const tCount = Math.floor(indices.length / 3);
    for (let t = 0; t < tCount; t++) {
      const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
      const n = computeTriNormal(
        [positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2]],
        [positions[b * 3], positions[b * 3 + 1], positions[b * 3 + 2]],
        [positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]],
      );
      const vn = nOff + t + 1;
      lines.push(`vn ${fmtNum(n[0])} ${fmtNum(n[1])} ${fmtNum(n[2])}`);
      lines.push(`f ${vOff + a + 1}//${vn} ${vOff + b + 1}//${vn} ${vOff + c + 1}//${vn}`);
    }
    vOff += vCount; nOff += tCount; idx++;
  }
  return lines.join("\n");
}

export function parseObjContent(content: string): NewEntity3D[] {
  if (!content.trim()) return [];
  const allV: [number, number, number][] = [];
  const groups: Array<{ name: string; faces: [number, number, number][] }> = [];
  let cur: { name: string; faces: [number, number, number][] } | null = null;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const p = line.split(/\s+/);
    if (p[0] === "o" || p[0] === "g") {
      cur = { name: p.slice(1).join(" ") || `obj_mesh_${groups.length + 1}`, faces: [] };
      groups.push(cur);
    } else if (p[0] === "v" && p.length >= 4) {
      const x = Number(p[1]), y = Number(p[2]), z = Number(p[3]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) allV.push([x, y, z]);
    } else if (p[0] === "f" && p.length >= 4) {
      if (!cur) { cur = { name: `obj_mesh_${groups.length + 1}`, faces: [] }; groups.push(cur); }
      const idxs: number[] = [];
      for (let i = 1; i < p.length; i++) {
        const r = Number(p[i].split("/")[0]);
        if (!Number.isInteger(r) || r === 0) continue;
        const resolved = r > 0 ? r - 1 : allV.length + r;
        if (resolved >= 0 && resolved < allV.length) idxs.push(resolved);
      }
      for (let k = 1; k + 1 < idxs.length; k++) cur.faces.push([idxs[0], idxs[k], idxs[k + 1]]);
    }
  }
  const nonEmpty = groups.filter((g) => g.faces.length > 0);
  if (nonEmpty.length === 0) throw new Error("Invalid OBJ content: no valid vertices and faces found");
  return nonEmpty.map((g) => {
    const map = new Map<number, number>();
    const positions: number[] = [], indices: number[] = [];
    const getIdx = (gi: number): number => {
      let li = map.get(gi);
      if (li === undefined) {
        li = positions.length / 3;
        const v = allV[gi];
        positions.push(v[0], v[1], v[2]);
        map.set(gi, li);
      }
      return li;
    };
    for (const [a, b, c] of g.faces) indices.push(getIdx(a), getIdx(b), getIdx(c));
    return meshToImportedEntity({ positions, indices }, "obj-import", g.name);
  });
}

export function exportGltfContent(entities: CadEntityLike[]): string {
  const chunks: Buffer[] = [];
  let byteOffset = 0;
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const meshes: Record<string, unknown>[] = [];
  const nodes: Record<string, unknown>[] = [];
  const rootNodes: number[] = [];

  const appendBv = (buf: Buffer, target: number): number => {
    const pad = (4 - (byteOffset % 4)) % 4;
    if (pad > 0) { chunks.push(Buffer.alloc(pad)); byteOffset += pad; }
    const id = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: buf.byteLength, target });
    chunks.push(buf);
    byteOffset += buf.byteLength;
    return id;
  };

  let idx = 0;
  for (const solid of entities) {
    if (!is3dEntity(solid as Entity)) continue;
    const mesh = tessellateEntity3D(solid);
    if (mesh.positions.length < 9 || mesh.indices.length < 3) { idx++; continue; }
    const triCount = Math.floor(mesh.indices.length / 3), vertCount = triCount * 3;
    const posArr = new Float32Array(vertCount * 3);
    const normArr = new Float32Array(vertCount * 3);
    const idxArr = new Uint32Array(vertCount);
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let t = 0; t < triCount; t++) {
      const a = mesh.indices[t * 3] * 3, b = mesh.indices[t * 3 + 1] * 3, c = mesh.indices[t * 3 + 2] * 3;
      const p0: [number, number, number] = [mesh.positions[a], mesh.positions[a + 1], mesh.positions[a + 2]];
      const p1: [number, number, number] = [mesh.positions[b], mesh.positions[b + 1], mesh.positions[b + 2]];
      const p2: [number, number, number] = [mesh.positions[c], mesh.positions[c + 1], mesh.positions[c + 2]];
      const n = computeTriNormal(p0, p1, p2);
      const pts = [p0, p1, p2];
      for (let k = 0; k < 3; k++) {
        const vi = t * 3 + k;
        const px = snapZero(pts[k][0] * 0.001), py = snapZero(pts[k][1] * 0.001), pz = snapZero(pts[k][2] * 0.001);
        posArr[vi * 3] = px; posArr[vi * 3 + 1] = py; posArr[vi * 3 + 2] = pz;
        normArr[vi * 3] = n[0]; normArr[vi * 3 + 1] = n[1]; normArr[vi * 3 + 2] = n[2];
        idxArr[vi] = vi;
        if (px < minX) minX = px; if (px > maxX) maxX = px;
        if (py < minY) minY = py; if (py > maxY) maxY = py;
        if (pz < minZ) minZ = pz; if (pz > maxZ) maxZ = pz;
      }
    }
    const posBv = appendBv(Buffer.from(posArr.buffer, posArr.byteOffset, posArr.byteLength), 34962);
    const normBv = appendBv(Buffer.from(normArr.buffer, normArr.byteOffset, normArr.byteLength), 34962);
    const idxBv = appendBv(Buffer.from(idxArr.buffer, idxArr.byteOffset, idxArr.byteLength), 34963);
    const posAcc = accessors.push({ bufferView: posBv, componentType: 5126, count: vertCount, type: "VEC3", min: [snapZero(minX), snapZero(minY), snapZero(minZ)], max: [snapZero(maxX), snapZero(maxY), snapZero(maxZ)] }) - 1;
    const normAcc = accessors.push({ bufferView: normBv, componentType: 5126, count: vertCount, type: "VEC3" }) - 1;
    const idxAcc = accessors.push({ bufferView: idxBv, componentType: 5125, count: vertCount, type: "SCALAR" }) - 1;
    const name = `${solid.type}_${solid.id ?? idx}`;
    const meshIndex = meshes.push({ name, primitives: [{ attributes: { POSITION: posAcc, NORMAL: normAcc }, indices: idxAcc, mode: 4 }] }) - 1;
    rootNodes.push(nodes.push({ name, mesh: meshIndex }) - 1);
    idx++;
  }
  const combined = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
  return JSON.stringify(
    {
      asset: { version: "2.0", generator: "cad-mcp-server" },
      scene: 0,
      scenes: [{ name: "Scene", nodes: rootNodes }],
      nodes,
      meshes,
      accessors,
      bufferViews,
      buffers: combined.byteLength > 0 ? [{ byteLength: combined.byteLength, uri: `data:application/octet-stream;base64,${combined.toString("base64")}` }] : [],
    },
    null,
    2,
  );
}

/** Fast zero-alloc typed-array spatial-hash mesh welder with NaN/Infinity guard (INV-15). */
export function weldTriangleMesh(mesh: TriangleMesh, tolerance = 1e-5): TriangleMesh {
  const pos = mesh.positions, idx = mesh.indices;
  const vertCount = Math.floor(pos.length / 3);
  if (vertCount === 0 || idx.length < 3) return { positions: [], indices: [] };

  const tol = Math.max(tolerance, 1e-9), tolSq = tol * tol;
  const invCell = 1 / (tol * 4);
  let cellTableSize = 16;
  const targetCellSize = vertCount * 2;
  while (cellTableSize < targetCellSize && cellTableSize < 0x40000000) cellTableSize <<= 1;
  const cellMask = cellTableSize - 1;
  const cellHead = new Int32Array(cellTableSize).fill(-1);
  const cellTail = new Int32Array(cellTableSize).fill(-1);
  const cellNext = new Int32Array(vertCount).fill(-1);
  const cellHashes = new Int32Array(vertCount);
  const weldedPos = new Float64Array(vertCount * 3);
  let weldedCount = 0;
  const remap = new Int32Array(vertCount).fill(-1);

  for (let i = 0; i < vertCount; i++) {
    const i3 = i * 3;
    const rx = pos[i3], ry = pos[i3 + 1], rz = pos[i3 + 2];
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz)) continue;
    const x = snapZero(rx), y = snapZero(ry), z = snapZero(rz);
    const gx0 = Math.floor((x - tol) * invCell), gx1 = Math.floor((x + tol) * invCell);
    const gy0 = Math.floor((y - tol) * invCell), gy1 = Math.floor((y + tol) * invCell);
    const gz0 = Math.floor((z - tol) * invCell), gz1 = Math.floor((z + tol) * invCell);
    let matched = -1;
    outer: for (let gx = gx0; gx <= gx1; gx++) {
      const hx = Math.imul(gx, 73856093);
      for (let gy = gy0; gy <= gy1; gy++) {
        const hxy = hx ^ Math.imul(gy, 19349663);
        for (let gz = gz0; gz <= gz1; gz++) {
          const hash = hxy ^ Math.imul(gz, 83492791);
          const slot = hash & cellMask;
          for (let c = cellHead[slot]; c !== -1; c = cellNext[c]) {
            if (cellHashes[c] !== hash) continue;
            const c3 = c * 3;
            const dx = x - weldedPos[c3], dy = y - weldedPos[c3 + 1], dz = z - weldedPos[c3 + 2];
            if (dx * dx + dy * dy + dz * dz <= tolSq) { matched = c; break outer; }
          }
        }
      }
    }
    if (matched !== -1) {
      remap[i] = matched;
    } else {
      const nextIdx = weldedCount++;
      const w3 = nextIdx * 3;
      weldedPos[w3] = x;
      weldedPos[w3 + 1] = y;
      weldedPos[w3 + 2] = z;
      remap[i] = nextIdx;
      const gx = Math.floor(x * invCell), gy = Math.floor(y * invCell), gz = Math.floor(z * invCell);
      const hash = Math.imul(gx, 73856093) ^ Math.imul(gy, 19349663) ^ Math.imul(gz, 83492791);
      cellHashes[nextIdx] = hash;
      const slot = hash & cellMask;
      const tail = cellTail[slot];
      if (tail === -1) {
        cellHead[slot] = nextIdx;
      } else {
        cellNext[tail] = nextIdx;
      }
      cellTail[slot] = nextIdx;
    }
  }

  const triCount = Math.floor(idx.length / 3);
  let triTableSize = 16;
  const targetTriSize = triCount * 2;
  while (triTableSize < targetTriSize && triTableSize < 0x40000000) triTableSize <<= 1;
  const triMask = triTableSize - 1;
  const triK0 = new Int32Array(triTableSize).fill(-1);
  const triK1 = new Int32Array(triTableSize);
  const triK2 = new Int32Array(triTableSize);
  const rawIndices = new Int32Array(triCount * 3);
  let rawIdxCount = 0;

  for (let t = 0; t < triCount; t++) {
    const t3 = t * 3;
    const i0 = idx[t3], i1 = idx[t3 + 1], i2 = idx[t3 + 2];
    if (i0 < 0 || i0 >= vertCount || i1 < 0 || i1 >= vertCount || i2 < 0 || i2 >= vertCount) continue;
    const a = remap[i0], b = remap[i1], c = remap[i2];
    if (a < 0 || b < 0 || c < 0 || a === b || b === c || a === c) continue;
    const a3 = a * 3, b3 = b * 3, c3 = c * 3;
    const ax = weldedPos[a3], ay = weldedPos[a3 + 1], az = weldedPos[a3 + 2];
    const abx = weldedPos[b3] - ax, aby = weldedPos[b3 + 1] - ay, abz = weldedPos[b3 + 2] - az;
    const acx = weldedPos[c3] - ax, acy = weldedPos[c3 + 1] - ay, acz = weldedPos[c3 + 2] - az;
    const cx = aby * acz - abz * acy, cy = abz * acx - abx * acz, cz = abx * acy - aby * acx;
    if (cx * cx + cy * cy + cz * cz <= 1e-24) continue;
    let k0: number, k1: number, k2: number;
    if (a < b && a < c) { k0 = a; k1 = b; k2 = c; }
    else if (b < a && b < c) { k0 = b; k1 = c; k2 = a; }
    else { k0 = c; k1 = a; k2 = b; }
    let slot = (Math.imul(k0, 73856093) ^ Math.imul(k1, 19349663) ^ Math.imul(k2, 83492791)) & triMask;
    let dup = false;
    while (true) {
      const existing0 = triK0[slot];
      if (existing0 === -1) {
        triK0[slot] = k0;
        triK1[slot] = k1;
        triK2[slot] = k2;
        break;
      }
      if (existing0 === k0 && triK1[slot] === k1 && triK2[slot] === k2) {
        dup = true;
        break;
      }
      slot = (slot + 1) & triMask;
    }
    if (dup) continue;
    rawIndices[rawIdxCount++] = a;
    rawIndices[rawIdxCount++] = b;
    rawIndices[rawIdxCount++] = c;
  }

  const compactMap = new Int32Array(weldedCount).fill(-1);
  const finalPositions: number[] = [];
  const finalIndices = new Array<number>(rawIdxCount);
  for (let i = 0; i < rawIdxCount; i++) {
    const oldIdx = rawIndices[i];
    let newIdx = compactMap[oldIdx];
    if (newIdx === -1) {
      newIdx = finalPositions.length / 3;
      compactMap[oldIdx] = newIdx;
      const o3 = oldIdx * 3;
      finalPositions.push(weldedPos[o3], weldedPos[o3 + 1], weldedPos[o3 + 2]);
    }
    finalIndices[i] = newIdx;
  }
  return { positions: finalPositions, indices: finalIndices };
}

function build3mfZipEntries(
  entities: CadEntityLike[],
): Array<{ name: string; data: Buffer }> {
  const objectBlocks: string[] = [], buildItems: string[] = [];
  let objectId = 1;
  for (const solid of entities) {
    if (!is3dEntity(solid as Entity)) continue;
    const rawMesh = tessellateEntity3D(solid);
    if (rawMesh.positions.length < 9 || rawMesh.indices.length < 3) continue;
    const mesh = weldTriangleMesh(rawMesh, 1e-5);
    if (mesh.positions.length < 9 || mesh.indices.length < 3) continue;
    const vLines: string[] = [], tLines: string[] = [];
    for (let i = 0; i < mesh.positions.length; i += 3) {
      vLines.push(`          <vertex x="${fmtNum(mesh.positions[i])}" y="${fmtNum(mesh.positions[i + 1])}" z="${fmtNum(mesh.positions[i + 2])}" />`);
    }
    for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
      tLines.push(`          <triangle v1="${mesh.indices[i]}" v2="${mesh.indices[i + 1]}" v3="${mesh.indices[i + 2]}" />`);
    }
    const nameAttr = solid.id ? ` name="${escapeXml(`${solid.type}_${solid.id}`)}"` : "";
    objectBlocks.push(
      `      <object id="${objectId}" type="model"${nameAttr}>\n        <mesh>\n          <vertices>\n${vLines.join("\n")}\n          </vertices>\n          <triangles>\n${tLines.join("\n")}\n          </triangles>\n        </mesh>\n      </object>`,
    );
    buildItems.push(`    <item objectid="${objectId}" />`);
    objectId++;
  }
  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />\n  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />\n</Types>';
  const relsXml =
    '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />\n</Relationships>';
  const modelXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n  <resources>\n${objectBlocks.join("\n")}\n  </resources>\n  <build>\n${buildItems.join("\n")}\n  </build>\n</model>`;
  return [
    { name: "[Content_Types].xml", data: Buffer.from(contentTypesXml, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(relsXml, "utf8") },
    { name: "3D/3dmodel.model", data: Buffer.from(modelXml, "utf8") },
  ];
}

export function export3mfBuffer(entities: CadEntityLike[]): Buffer {
  return buildStoreZip(build3mfZipEntries(entities), true);
}

export async function export3mfBufferAsync(entities: CadEntityLike[]): Promise<Buffer> {
  return buildStoreZipAsync(build3mfZipEntries(entities), true);
}
