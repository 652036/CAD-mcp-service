import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import type { Entity, Entity2D } from "../src/core/types.js";
import { CadSession } from "../src/session/CadSession.js";
import { is2dEntity } from "../src/utils/entityKinds.js";
import { distance } from "../src/utils/math2d.js";
import {
  computeAverageElevation,
  computeCutFillVolumeFromArea,
  computeGridSurfaceVolume,
  computeSectionArea,
  getEntityElevation,
  getEntityLineworkPoints,
  getEntityPlanarArea,
  getProfileLength,
  sampleProfileFromPoints,
  selectEntitiesInsidePolygon,
  type SampledProfilePoint,
} from "../src/utils/terrainMath.js";

function bruteForceSampleProfileFromPoints(
  profile: Entity2D,
  entities: readonly Entity[],
  maxOffset = Infinity,
): SampledProfilePoint[] {
  const pts = getEntityLineworkPoints(profile);
  if (pts.length < 2 || maxOffset < 0 || Number.isNaN(maxOffset)) return [];
  const segLen: number[] = [];
  const segCum: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    const d = distance(pts[i - 1], pts[i]);
    segLen.push(d);
    segCum.push(segCum[i - 1] + d);
  }
  const samples: SampledProfilePoint[] = [];
  for (const entity of entities) {
    if (!is2dEntity(entity) || entity.type !== "point") continue;
    const elevation = getEntityElevation(entity);
    if (elevation === null) continue;
    const px = entity.coords[0];
    const py = entity.coords[1];
    let bestOffset = Infinity;
    let bestStation = 0;
    for (let i = 0; i < segLen.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq));
      const qx = a.x + t * dx;
      const qy = a.y + t * dy;
      const off = Math.hypot(px - qx, py - qy);
      if (off < bestOffset) {
        bestOffset = off;
        bestStation = segCum[i] + t * segLen[i];
      }
    }
    if (bestOffset <= maxOffset) {
      samples.push({ entityId: entity.id, station: bestStation, offset: bestOffset, elevation, x: px, y: py });
    }
  }
  return samples.sort((a, b) => a.station - b.station);
}

function assertSamplesMatch(actual: readonly SampledProfilePoint[], expected: readonly SampledProfilePoint[]): void {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < actual.length; i++) {
    assert.equal(actual[i].entityId, expected[i].entityId);
    assert.equal(actual[i].elevation, expected[i].elevation);
    assert.equal(actual[i].x, expected[i].x);
    assert.equal(actual[i].y, expected[i].y);
    assert.ok(Math.abs(actual[i].station - expected[i].station) <= 1e-12);
    assert.ok(Math.abs(actual[i].offset - expected[i].offset) <= 1e-12);
  }
}

test("terrain helpers compute profile length and section samples", () => {
  const session = new CadSession();
  const profileId = session.sceneGraph.createPolyline([0, 0, 10, 0, 20, 0], {
    properties: { kind: "profile_line" },
  });
  const pointA = session.sceneGraph.createPoint([0, 1], {
    properties: { kind: "sampling_point", elevation: 100 },
  });
  const pointB = session.sceneGraph.createPoint([10, 1], {
    properties: { kind: "sampling_point", elevation: 110 },
  });
  const pointC = session.sceneGraph.createPoint([20, 1], {
    properties: { kind: "sampling_point", elevation: 120 },
  });

  const profile = session.sceneGraph.getEntity(profileId)!;
  const samples = sampleProfileFromPoints(profile, [
    session.sceneGraph.getEntity(pointA)!,
    session.sceneGraph.getEntity(pointB)!,
    session.sceneGraph.getEntity(pointC)!,
  ]);
  const section = computeSectionArea(samples, 90);

  assert.equal(getProfileLength(profile as never), 20);
  assert.equal(samples.length, 3);
  assert.equal(samples[1]?.station, 10);
  assert.equal(section.area, 400);
  assert.equal(section.signedArea, 400);
});

test("terrain helpers compute area and select elevated points inside boundary", () => {
  const session = new CadSession();
  const boundaryId = session.sceneGraph.createPolygon([0, 0, 10, 0, 10, 10, 0, 10], {
    properties: { kind: "boundary_polygon", closed: true },
  });
  const inside = session.sceneGraph.createPoint([2, 2], {
    properties: { kind: "sampling_point", elevation: 12 },
  });
  session.sceneGraph.createPoint([20, 20], {
    properties: { kind: "sampling_point", elevation: 30 },
  });

  const boundary = session.sceneGraph.getEntity(boundaryId)!;
  const selected = selectEntitiesInsidePolygon(
    boundary as never,
    session.sceneGraph.listEntities(),
  );
  const { average, count } = computeAverageElevation(selected);
  const cutFill = computeCutFillVolumeFromArea(
    getEntityPlanarArea(boundary),
    average,
    10,
  );

  assert.equal(getEntityPlanarArea(boundary), 100);
  assert.equal(selected.length, 1);
  assert.equal(selected[0]?.id, inside);
  assert.equal(count, 1);
  assert.equal(average, 12);
  assert.equal(cutFill.cutVolume, 200);
  assert.equal(cutFill.fillVolume, 0);
});

test("terrain helpers compute grid surface volume from sample elevations", () => {
  const session = new CadSession();
  session.sceneGraph.createPoint([0, 0], {
    properties: { kind: "sampling_point", elevation: 8 },
  });
  session.sceneGraph.createPoint([10, 0], {
    properties: { kind: "sampling_point", elevation: 10 },
  });
  session.sceneGraph.createPoint([20, 0], {
    properties: { kind: "sampling_point", elevation: 12 },
  });

  const result = computeGridSurfaceVolume(
    session.sceneGraph.listEntities(),
    25,
    9,
  );

  assert.equal(result.sampleCount, 3);
  assert.equal(result.averageElevation, 10);
  assert.equal(result.volume, 75);
  assert.equal(result.cutVolume, 100);
  assert.equal(result.fillVolume, 25);
});

test("sampleProfileFromPoints matches brute-force reference for finite and infinite maxOffset", () => {
  const session = new CadSession();
  const coords: number[] = [];
  for (let i = 0; i <= 120; i++) {
    coords.push(i * 5, Math.sin(i * 0.2) * 20);
  }
  const profileId = session.sceneGraph.createPolyline(coords, {
    properties: { kind: "profile_line" },
  });
  const profile = session.sceneGraph.getEntity(profileId)! as Entity2D;

  const entities: Entity[] = [];
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let i = 0; i < 300; i++) {
    const x = -30 + rand() * 660;
    const y = -50 + rand() * 100;
    const id = session.sceneGraph.createPoint([x, y], {
      properties: { kind: "sampling_point", elevation: 10 + i * 0.5 },
    });
    entities.push(session.sceneGraph.getEntity(id)!);
  }
  // Include a point with no elevation and a non-point entity to verify predicates remain unchanged
  const noElevId = session.sceneGraph.createPoint([10, 0], { properties: { kind: "sampling_point" } });
  entities.push(session.sceneGraph.getEntity(noElevId)!);
  entities.push(profile);

  // Exact boundary point at offset = 5 from vertex (0, 0)
  const boundaryPtId = session.sceneGraph.createPoint([-5, 0], {
    properties: { kind: "sampling_point", elevation: 99 },
  });
  entities.push(session.sceneGraph.getEntity(boundaryPtId)!);

  // Exact on-profile point for maxOffset = 0
  const onProfileId = session.sceneGraph.createPoint([0, 0], {
    properties: { kind: "sampling_point", elevation: 55 },
  });
  entities.push(session.sceneGraph.getEntity(onProfileId)!);

  for (const maxOffset of [Infinity, 25, 5, 0]) {
    const actual = sampleProfileFromPoints(profile, entities, maxOffset);
    const expected = bruteForceSampleProfileFromPoints(profile, entities, maxOffset);
    assertSamplesMatch(actual, expected);
  }
});

test("sampleProfileFromPoints handles zero-length segments, shared-vertex ties, and equidistant ties", () => {
  const session = new CadSession();
  // Build > 16 segments containing consecutive zero-length segments and a U-shaped fold for equidistant ties
  const coords: number[] = [
    0, 0,
    0, 0, // zero-length segment 0
    10, 0,
    10, 0, // zero-length segment 2
    10, 0, // zero-length segment 3
    20, 0,
    20, 10,
    10, 10,
    0, 10,
  ];
  for (let i = 1; i <= 20; i++) {
    coords.push(i * 5, 10);
  }
  const profileId = session.sceneGraph.createPolyline(coords, {
    properties: { kind: "profile_line" },
  });
  const profile = session.sceneGraph.getEntity(profileId)! as Entity2D;

  const testPoints: Array<[number, number, number]> = [
    [0, 0, 10], // on zero-length segment 0
    [10, 0, 11], // shared vertex between segment 1, zero-length 2, 3, and segment 4
    [5, 5, 12], // equidistant to y=0 (lower segIdx) and y=10 (higher segIdx)
    [15, 5, 13], // equidistant to y=0, x=20, and y=10
    [10, 5, 14], // equidistant to y=0 and y=10
    [-3, 0, 15], // closest to (0, 0) on segment 0
    [25, 10, 16], // shared vertex on upper run
  ];

  const entities = testPoints.map(([x, y, elevation]) => {
    const id = session.sceneGraph.createPoint([x, y], {
      properties: { kind: "sampling_point", elevation },
    });
    return session.sceneGraph.getEntity(id)!;
  });

  for (const maxOffset of [Infinity, 10, 5, 0]) {
    const actual = sampleProfileFromPoints(profile, entities, maxOffset);
    const expected = bruteForceSampleProfileFromPoints(profile, entities, maxOffset);
    assertSamplesMatch(actual, expected);
  }
});

test("sampleProfileFromPoints matches brute-force on vertical transects and degenerate profiles", () => {
  const session = new CadSession();
  // Vertical transect with 40 segments (all x === 12.5)
  const verticalCoords: number[] = [];
  for (let i = 0; i <= 40; i++) {
    verticalCoords.push(12.5, i * 2);
  }
  const verticalId = session.sceneGraph.createPolyline(verticalCoords, {
    properties: { kind: "profile_line" },
  });
  const verticalProfile = session.sceneGraph.getEntity(verticalId)! as Entity2D;

  const entities: Entity[] = [];
  for (let i = 0; i < 60; i++) {
    const id = session.sceneGraph.createPoint([12.5 + ((i % 7) - 3) * 1.5, i * 1.5 - 5], {
      properties: { kind: "sampling_point", elevation: 20 + i },
    });
    entities.push(session.sceneGraph.getEntity(id)!);
  }

  for (const maxOffset of [Infinity, 3, 0]) {
    const actual = sampleProfileFromPoints(verticalProfile, entities, maxOffset);
    const expected = bruteForceSampleProfileFromPoints(verticalProfile, entities, maxOffset);
    assertSamplesMatch(actual, expected);
  }

  // Degenerate profiles with fewer than 2 vertices and invalid maxOffset
  const singleVertexProfile: Entity2D = {
    id: "single-v",
    type: "polyline",
    layer: "0",
    coords: [5, 5],
    closed: false,
  };
  const emptyProfile: Entity2D = {
    id: "empty-v",
    type: "polyline",
    layer: "0",
    coords: [],
    closed: false,
  };

  assert.deepEqual(sampleProfileFromPoints(singleVertexProfile, entities, Infinity), []);
  assert.deepEqual(sampleProfileFromPoints(emptyProfile, entities, 10), []);
  assert.deepEqual(sampleProfileFromPoints(verticalProfile, entities, -1), []);
  assert.deepEqual(sampleProfileFromPoints(verticalProfile, entities, Number.NaN), []);
});

test("sampleProfileFromPoints scales efficiently on large profiles and point clouds", () => {
  const session = new CadSession();
  const numSegments = 500;
  const numPoints = 5000;
  const coords: number[] = [];
  for (let i = 0; i <= numSegments; i++) {
    coords.push(i * 10, Math.sin(i * 0.1) * 50);
  }
  const profileId = session.sceneGraph.createPolyline(coords, {
    properties: { kind: "profile_line" },
  });
  const profile = session.sceneGraph.getEntity(profileId)! as Entity2D;

  const entities: Entity[] = [];
  let seed = 987654321;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let i = 0; i < numPoints; i++) {
    const id = session.sceneGraph.createPoint([rand() * numSegments * 10, (rand() - 0.5) * 400], {
      properties: { kind: "sampling_point", elevation: 100 + rand() * 50 },
    });
    entities.push(session.sceneGraph.getEntity(id)!);
  }

  const t0 = performance.now();
  const samples = sampleProfileFromPoints(profile, entities, Infinity);
  const elapsedMs = performance.now() - t0;

  assert.equal(samples.length, numPoints);
  assert.ok(elapsedMs < 250, `Expected < 250ms for ${numPoints}x${numSegments}, got ${elapsedMs.toFixed(2)}ms`);

  // Spot-check exact equivalence on a deterministic subset
  const subset = entities.slice(0, 100);
  assertSamplesMatch(
    sampleProfileFromPoints(profile, subset, Infinity),
    bruteForceSampleProfileFromPoints(profile, subset, Infinity),
  );
  assertSamplesMatch(
    sampleProfileFromPoints(profile, subset, 30),
    bruteForceSampleProfileFromPoints(profile, subset, 30),
  );
});
