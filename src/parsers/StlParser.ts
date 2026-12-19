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
  if (Number.isInteger(v)) return String(v);
  const abs = Math.abs(v);
  if (abs < 1e9) {
    const scaled = abs * 1e6;
    const rounded = Math.round(scaled);
    if (Math.abs(scaled - rounded) < 0.499999) {
      if (rounded === 0) return "0";
      return String(v < 0 ? -rounded / 1e6 : rounded / 1e6);
    }
  }
  return Number(v.toFixed(6)).toString();
};

const isWsCode = (c: number): boolean =>
  c === 32 || c === 9 || c === 13 || c === 10 || c === 11 || c === 12 ||
  c === 0xa0 || c === 0xfeff || (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000;

function skipWs(str: string, pos: number, end: number): number {
  while (pos < end && isWsCode(str.charCodeAt(pos))) pos++;
  return pos;
}

function skipNonWs(str: string, pos: number, end: number): number {
  while (pos < end && !isWsCode(str.charCodeAt(pos))) pos++;
  return pos;
}

function startsWithAsciiCI(str: string, start: number, end: number, lowerPrefix: string): boolean {
  const len = lowerPrefix.length;
  if (end - start < len) return false;
  for (let i = 0; i < len; i++) {
    let c = str.charCodeAt(start + i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== lowerPrefix.charCodeAt(i)) return false;
  }
  return true;
}

function parseObjFaceIndex(str: string, start: number, end: number): number {
  let slash = start;
  while (slash < end && str.charCodeAt(slash) !== 47) slash++;
  if (slash === start) return 0;
  let i = start;
  let neg = false;
  if (str.charCodeAt(i) === 45) {
    neg = true;
    i++;
    if (i === slash) return NaN;
  }
  let val = 0;
  for (; i < slash; i++) {
    const d = str.charCodeAt(i) - 48;
    if (d < 0 || d > 9) {
      return Number(str.slice(start, slash));
    }
    val = val * 10 + d;
  }
  return neg ? -val : val;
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
  const len = content.length;
  const firstNonWs = skipWs(content, 0, len);
  if (firstNonWs >= len) return [];
  const startsWithSolid = startsWithAsciiCI(content, firstNonWs, len, "solid");
  if (!startsWithSolid && len >= 84) {
    const maybeBin = tryParseBinaryStl(Buffer.from(content, "latin1"));
    if (maybeBin) {
      return [meshToImportedEntity(maybeBin, "stl-binary-import")];
    }
  }
  const solids: Array<{ name: string; positions: number[]; indices: number[]; hasFacet: boolean }> = [];
  let cur: { name: string; positions: number[]; indices: number[]; hasFacet: boolean } | null = null;
  const verts: number[] = [];
  let pos = 0;
  while (pos < len) {
    const nl = content.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    let e = lineEnd;
    if (e > pos && content.charCodeAt(e - 1) === 13) e--;
    const s = skipWs(content, pos, e);
    while (e > s && isWsCode(content.charCodeAt(e - 1))) e--;
    pos = nl === -1 ? len : nl + 1;
    if (s >= e) continue;

    if (startsWithAsciiCI(content, s, e, "solid") && !(e - s >= 6 && content.charCodeAt(s + 5) === 95)) {
      const nameStart = skipWs(content, s + 5, e);
      const name = nameStart < e ? content.slice(nameStart, e) : `stl_solid_${solids.length + 1}`;
      cur = { name, positions: [], indices: [], hasFacet: false };
      solids.push(cur);
      verts.length = 0;
    } else if (startsWithAsciiCI(content, s, e, "endsolid")) {
      cur = null;
      verts.length = 0;
    } else if (startsWithAsciiCI(content, s, e, "facet normal")) {
      if (!cur) {
        cur = { name: `stl_solid_${solids.length + 1}`, positions: [], indices: [], hasFacet: true };
        solids.push(cur);
      }
      cur.hasFacet = true;
      verts.length = 0;
    } else if (startsWithAsciiCI(content, s, e, "vertex ")) {
      const p1 = skipWs(content, s + 7, e);
      if (p1 < e) {
        const e1 = skipNonWs(content, p1, e);
        const p2 = skipWs(content, e1, e);
        if (p2 < e) {
          const e2 = skipNonWs(content, p2, e);
          const p3 = skipWs(content, e2, e);
          if (p3 < e) {
            const e3 = skipNonWs(content, p3, e);
            const x = Number(content.slice(p1, e1));
            const y = Number(content.slice(p2, e2));
            const z = Number(content.slice(p3, e3));
            if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
              verts.push(x, y, z);
            }
          }
        }
      }
    } else if (
      (startsWithAsciiCI(content, s, e, "endfacet") || startsWithAsciiCI(content, s, e, "endloop")) &&
      cur &&
      verts.length >= 9
    ) {
      const base = cur.positions.length / 3;
      const vCount = verts.length / 3;
      for (let k = 0; k < verts.length; k++) cur.positions.push(verts[k]);
      for (let k = 1; k + 1 < vCount; k++) cur.indices.push(base, base + k, base + k + 1);
      verts.length = 0;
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
      const x0 = positions[i0], y0 = positions[i0 + 1], z0 = positions[i0 + 2];
      const x1 = positions[i1], y1 = positions[i1 + 1], z1 = positions[i1 + 2];
      const x2 = positions[i2], y2 = positions[i2 + 1], z2 = positions[i2 + 2];
      const ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
      const bx = x2 - x0, by = y2 - y0, bz = z2 - z0;
      const cnx = ay * bz - az * by, cny = az * bx - ax * bz, cnz = ax * by - ay * bx;
      const len = Math.hypot(cnx, cny, cnz);
      let nx = 0, ny = 0, nz = 1;
      if (len > 1e-12) {
        nx = snapZero(cnx / len);
        ny = snapZero(cny / len);
        nz = snapZero(cnz / len);
      }
      lines.push(
        `  facet normal ${fmtNum(nx)} ${fmtNum(ny)} ${fmtNum(nz)}\n` +
        `    outer loop\n` +
        `      vertex ${fmtNum(x0)} ${fmtNum(y0)} ${fmtNum(z0)}\n` +
        `      vertex ${fmtNum(x1)} ${fmtNum(y1)} ${fmtNum(z1)}\n` +
        `      vertex ${fmtNum(x2)} ${fmtNum(y2)} ${fmtNum(z2)}\n` +
        `    endloop\n` +
        `  endfacet`,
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
      const i3 = i * 3;
      lines.push(`v ${fmtNum(positions[i3])} ${fmtNum(positions[i3 + 1])} ${fmtNum(positions[i3 + 2])}`);
    }
    const tCount = Math.floor(indices.length / 3);
    for (let t = 0; t < tCount; t++) {
      const t3 = t * 3;
      const a = indices[t3], b = indices[t3 + 1], c = indices[t3 + 2];
      const a3 = a * 3, b3 = b * 3, c3 = c * 3;
      const x0 = positions[a3], y0 = positions[a3 + 1], z0 = positions[a3 + 2];
      const x1 = positions[b3], y1 = positions[b3 + 1], z1 = positions[b3 + 2];
      const x2 = positions[c3], y2 = positions[c3 + 1], z2 = positions[c3 + 2];
      const ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
      const bx = x2 - x0, by = y2 - y0, bz = z2 - z0;
      const cnx = ay * bz - az * by, cny = az * bx - ax * bz, cnz = ax * by - ay * bx;
      const len = Math.hypot(cnx, cny, cnz);
      let nx = 0, ny = 0, nz = 1;
      if (len > 1e-12) {
        nx = snapZero(cnx / len);
        ny = snapZero(cny / len);
        nz = snapZero(cnz / len);
      }
      const vn = nOff + t + 1;
      lines.push(
        `vn ${fmtNum(nx)} ${fmtNum(ny)} ${fmtNum(nz)}\n` +
        `f ${vOff + a + 1}//${vn} ${vOff + b + 1}//${vn} ${vOff + c + 1}//${vn}`,
      );
    }
    vOff += vCount; nOff += tCount; idx++;
  }
  return lines.join("\n");
}

export function parseObjContent(content: string): NewEntity3D[] {
  const len = content.length;
  if (skipWs(content, 0, len) >= len) return [];
  const allV: number[] = [];
  const groups: Array<{ name: string; faces: number[] }> = [];
  let cur: { name: string; faces: number[] } | null = null;
  const faceIdxs: number[] = [];
  let pos = 0;
  while (pos < len) {
    const nl = content.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    let e = lineEnd;
    if (e > pos && content.charCodeAt(e - 1) === 13) e--;
    const s = skipWs(content, pos, e);
    while (e > s && isWsCode(content.charCodeAt(e - 1))) e--;
    pos = nl === -1 ? len : nl + 1;
    if (s >= e) continue;

    const c0 = content.charCodeAt(s);
    if (c0 === 35) continue; // '#' comment
    if (c0 === 118) { // 'v' (skip 'vn', 'vt', 'vp', etc. before tokenizing)
      if (s + 1 >= e || !isWsCode(content.charCodeAt(s + 1))) continue;
      const p1 = skipWs(content, s + 2, e);
      if (p1 < e) {
        const e1 = skipNonWs(content, p1, e);
        const p2 = skipWs(content, e1, e);
        if (p2 < e) {
          const e2 = skipNonWs(content, p2, e);
          const p3 = skipWs(content, e2, e);
          if (p3 < e) {
            const e3 = skipNonWs(content, p3, e);
            const x = Number(content.slice(p1, e1));
            const y = Number(content.slice(p2, e2));
            const z = Number(content.slice(p3, e3));
            if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
              allV.push(x, y, z);
            }
          }
        }
      }
    } else if (c0 === 102) { // 'f'
      if (s + 1 >= e || !isWsCode(content.charCodeAt(s + 1))) continue;
      faceIdxs.length = 0;
      const vCount = allV.length / 3;
      let tokCount = 0;
      let p = skipWs(content, s + 2, e);
      while (p < e) {
        const tokEnd = skipNonWs(content, p, e);
        tokCount++;
        const r = parseObjFaceIndex(content, p, tokEnd);
        if (Number.isInteger(r) && r !== 0) {
          const resolved = r > 0 ? r - 1 : vCount + r;
          if (resolved >= 0 && resolved < vCount) faceIdxs.push(resolved);
        }
        p = skipWs(content, tokEnd, e);
      }
      if (tokCount >= 3) {
        if (!cur) {
          cur = { name: `obj_mesh_${groups.length + 1}`, faces: [] };
          groups.push(cur);
        }
        for (let k = 1; k + 1 < faceIdxs.length; k++) {
          cur.faces.push(faceIdxs[0], faceIdxs[k], faceIdxs[k + 1]);
        }
      }
    } else if ((c0 === 111 || c0 === 103) && (s + 1 === e || isWsCode(content.charCodeAt(s + 1)))) { // 'o' or 'g'
      const rawName = s + 1 < e ? content.slice(s + 1, e).trim().replace(/\s+/g, " ") : "";
      cur = { name: rawName || `obj_mesh_${groups.length + 1}`, faces: [] };
      groups.push(cur);
    }
  }
  const nonEmpty = groups.filter((g) => g.faces.length > 0);
  if (nonEmpty.length === 0) throw new Error("Invalid OBJ content: no valid vertices and faces found");
  const totalVerts = allV.length / 3;
  const remap = new Int32Array(totalVerts);
  return nonEmpty.map((g) => {
    remap.fill(-1);
    const positions: number[] = [];
    const faces = g.faces;
    const indices = new Array<number>(faces.length);
    for (let i = 0; i < faces.length; i++) {
      const gi = faces[i];
      let li = remap[gi];
      if (li === -1) {
        li = positions.length / 3;
        remap[gi] = li;
        const v3 = gi * 3;
        positions.push(allV[v3], allV[v3 + 1], allV[v3 + 2]);
      }
      indices[i] = li;
    }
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
    const positions = mesh.positions;
    const indices = mesh.indices;
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let t = 0; t < triCount; t++) {
      const t3 = t * 3;
      const a = indices[t3] * 3, b = indices[t3 + 1] * 3, c = indices[t3 + 2] * 3;
      const x0 = positions[a], y0 = positions[a + 1], z0 = positions[a + 2];
      const x1 = positions[b], y1 = positions[b + 1], z1 = positions[b + 2];
      const x2 = positions[c], y2 = positions[c + 1], z2 = positions[c + 2];
      const ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
      const bx = x2 - x0, by = y2 - y0, bz = z2 - z0;
      const cnx = ay * bz - az * by, cny = az * bx - ax * bz, cnz = ax * by - ay * bx;
      const len = Math.hypot(cnx, cny, cnz);
      let nx = 0, ny = 0, nz = 1;
      if (len > 1e-12) {
        nx = snapZero(cnx / len);
        ny = snapZero(cny / len);
        nz = snapZero(cnz / len);
      }
      const px0 = snapZero(x0 * 0.001), py0 = snapZero(y0 * 0.001), pz0 = snapZero(z0 * 0.001);
      const px1 = snapZero(x1 * 0.001), py1 = snapZero(y1 * 0.001), pz1 = snapZero(z1 * 0.001);
      const px2 = snapZero(x2 * 0.001), py2 = snapZero(y2 * 0.001), pz2 = snapZero(z2 * 0.001);
      const base = t * 9;
      posArr[base] = px0; posArr[base + 1] = py0; posArr[base + 2] = pz0;
      posArr[base + 3] = px1; posArr[base + 4] = py1; posArr[base + 5] = pz1;
      posArr[base + 6] = px2; posArr[base + 7] = py2; posArr[base + 8] = pz2;
      normArr[base] = nx; normArr[base + 1] = ny; normArr[base + 2] = nz;
      normArr[base + 3] = nx; normArr[base + 4] = ny; normArr[base + 5] = nz;
      normArr[base + 6] = nx; normArr[base + 7] = ny; normArr[base + 8] = nz;
      if (px0 < minX) minX = px0; if (px0 > maxX) maxX = px0;
      if (py0 < minY) minY = py0; if (py0 > maxY) maxY = py0;
      if (pz0 < minZ) minZ = pz0; if (pz0 > maxZ) maxZ = pz0;
      if (px1 < minX) minX = px1; if (px1 > maxX) maxX = px1;
      if (py1 < minY) minY = py1; if (py1 > maxY) maxY = py1;
      if (pz1 < minZ) minZ = pz1; if (pz1 > maxZ) maxZ = pz1;
      if (px2 < minX) minX = px2; if (px2 > maxX) maxX = px2;
      if (py2 < minY) minY = py2; if (py2 > maxY) maxY = py2;
      if (pz2 < minZ) minZ = pz2; if (pz2 > maxZ) maxZ = pz2;
    }
    const posBv = appendBv(Buffer.from(posArr.buffer, posArr.byteOffset, posArr.byteLength), 34962);
    const normBv = appendBv(Buffer.from(normArr.buffer, normArr.byteOffset, normArr.byteLength), 34962);
    const posAcc = accessors.push({ bufferView: posBv, componentType: 5126, count: vertCount, type: "VEC3", min: [snapZero(minX), snapZero(minY), snapZero(minZ)], max: [snapZero(maxX), snapZero(maxY), snapZero(maxZ)] }) - 1;
    const normAcc = accessors.push({ bufferView: normBv, componentType: 5126, count: vertCount, type: "VEC3" }) - 1;
    const name = `${solid.type}_${solid.id ?? idx}`;
    const meshIndex = meshes.push({ name, primitives: [{ attributes: { POSITION: posAcc, NORMAL: normAcc }, mode: 4 }] }) - 1;
    rootNodes.push(nodes.push({ name, mesh: meshIndex }) - 1);
    idx++;
  }
  const combined = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
  return JSON.stringify({
    asset: { version: "2.0", generator: "cad-mcp-server" },
    scene: 0,
    scenes: [{ name: "Scene", nodes: rootNodes }],
    nodes,
    meshes,
    accessors,
    bufferViews,
    buffers: combined.byteLength > 0 ? [{ byteLength: combined.byteLength, uri: `data:application/octet-stream;base64,${combined.toString("base64")}` }] : [],
  });
}

function isSafeWeldGridBounds(
  gx0: number,
  gx1: number,
  gy0: number,
  gy1: number,
  gz0: number,
  gz1: number,
  invCell: number,
): boolean {
  return (
    Number.isFinite(invCell) &&
    invCell > 0 &&
    Number.isSafeInteger(gx0) &&
    Number.isSafeInteger(gx1) &&
    Number.isSafeInteger(gy0) &&
    Number.isSafeInteger(gy1) &&
    Number.isSafeInteger(gz0) &&
    Number.isSafeInteger(gz1) &&
    gx0 <= gx1 &&
    gy0 <= gy1 &&
    gz0 <= gz1 &&
    gx1 < Number.MAX_SAFE_INTEGER &&
    gy1 < Number.MAX_SAFE_INTEGER &&
    gz1 < Number.MAX_SAFE_INTEGER &&
    gx1 - gx0 <= 2 &&
    gy1 - gy0 <= 2 &&
    gz1 - gz0 <= 2
  );
}

/** Fast zero-alloc typed-array spatial-hash mesh welder with NaN/Infinity guard (INV-15). */
export function weldTriangleMesh(mesh: TriangleMesh, tolerance = 1e-5): TriangleMesh {
  const pos = mesh.positions, idx = mesh.indices;
  const vertCount = Math.floor(pos.length / 3);
  if (vertCount === 0 || idx.length < 3) return { positions: [], indices: [] };

  const tol = Number.isFinite(tolerance) ? Math.max(tolerance, 1e-9) : 1e-5, tolSq = tol * tol;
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
    const canHash = isSafeWeldGridBounds(gx0, gx1, gy0, gy1, gz0, gz1, invCell);
    let matched = -1;
    if (canHash) {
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
      if (canHash) {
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
