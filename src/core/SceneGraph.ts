import { v4 as uuidv4 } from "uuid";
import type {
  Entity, Entity2D, EntityId, GeoReferenceMetadata, Layer, NewEntity, PolylineEntity,
  ProjectMetadata, SceneSnapshotV1,
} from "./types.js";
import { DEFAULT_LAYER, cloneEntityFast, cloneLayerFast, fastClone } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { get2dEntityBoundingBox } from "../utils/solidMetrics.js";

export type { ProjectMetadata };
export type SceneInternalSnapshot = {
  entities: Map<EntityId, Entity>; layers: Map<string, Layer>;
  projectName: string; updatedAt: number; geo: GeoReferenceMetadata;
};

type SpatialEntry = { id: EntityId; minX: number; minY: number; maxX: number; maxY: number };
type SpatialIndex = { cellSize: number; cells: Map<number, SpatialEntry[]>; large: SpatialEntry[] };
type Entity2dOpts = { layer?: string; properties?: Record<string, unknown> };
const cellHash = (gx: number, gy: number) => (Math.imul(gx, 73856093) ^ Math.imul(gy, 19349663)) | 0;
function isSafeSpatialGridBounds(
  gx0: number,
  gx1: number,
  gy0: number,
  gy1: number,
  cellSize: number,
  inv: number,
): boolean {
  return (
    Number.isFinite(cellSize) &&
    cellSize > 0 &&
    Number.isFinite(inv) &&
    inv > 0 &&
    Number.isSafeInteger(gx0) &&
    Number.isSafeInteger(gx1) &&
    Number.isSafeInteger(gy0) &&
    Number.isSafeInteger(gy1) &&
    gx0 <= gx1 &&
    gy0 <= gy1 &&
    gx1 < Number.MAX_SAFE_INTEGER &&
    gy1 < Number.MAX_SAFE_INTEGER
  );
}
const cloneGeo = (m: GeoReferenceMetadata): GeoReferenceMetadata => ({
  crs: m.crs ? fastClone(m.crs) : undefined, origin: m.origin ? fastClone(m.origin) : undefined,
  extent: m.extent ? fastClone(m.extent) : undefined, drawingScale: m.drawingScale,
});

export class SceneGraph {
  private entities = new Map<EntityId, Entity>();
  private layers = new Map<string, Layer>();
  private layerIndex: Map<string, Set<EntityId>> | null = null;
  private entitiesShared = false;
  private layersShared = false;
  private listCache: readonly Entity[] | null = null;
  private spatialIndex: SpatialIndex | null = null;
  private projectName = "Untitled";
  private updatedAt = Date.now();
  private geo: GeoReferenceMetadata = {};
  constructor() { this.ensureDefaultLayer(); }

  private ensureOwnEntities(): void {
    if (this.entitiesShared) { this.entities = new Map(this.entities); this.entitiesShared = false; }
    this.listCache = null; this.spatialIndex = null;
  }
  private ensureOwnLayers(): void {
    if (!this.layersShared) return;
    const next = new Map<string, Layer>();
    for (const [k, v] of this.layers) next.set(k, cloneLayerFast(v));
    this.layers = next; this.layersShared = false;
  }
  private indexAdd(layer: string, id: EntityId): void {
    if (!this.layerIndex) return;
    let set = this.layerIndex.get(layer);
    if (!set) this.layerIndex.set(layer, (set = new Set()));
    set.add(id);
  }
  private indexMove(oldLayer: string, newLayer: string, id: EntityId): void {
    if (oldLayer !== newLayer) { this.layerIndex?.get(oldLayer)?.delete(id); this.indexAdd(newLayer, id); }
  }
  private ensureLayerIndex(): Map<string, Set<EntityId>> {
    if (!this.layerIndex) {
      this.layerIndex = new Map();
      for (const [id, e] of this.entities) this.indexAdd(e.layer ?? DEFAULT_LAYER, id);
    }
    return this.layerIndex;
  }
  private touch(): void { this.updatedAt = Date.now(); }
  private isLayerHidden(layer?: string): boolean { return this.layers.get(layer ?? DEFAULT_LAYER)?.visible === false; }
  private assertLayerUnlocked(name: string): void { if (this.layers.get(name)?.locked) throw new Error(`Layer "${name}" is locked`); }
  private resolveLayerName(name: string | undefined): string | undefined {
    if (name !== undefined && !this.layers.has(name)) throw new Error(`Unknown layer "${name}"`);
    return name;
  }
  private ensureDefaultLayer(): void {
    if (!this.layers.has(DEFAULT_LAYER)) {
      this.ensureOwnLayers();
      this.layers.set(DEFAULT_LAYER, { name: DEFAULT_LAYER, visible: true, locked: false });
    }
  }
  private updateLayer(name: string, patch: Partial<Layer>): void {
    const layer = this.layers.get(name);
    if (!layer) throw new Error(`Unknown layer "${name}"`);
    this.ensureOwnLayers(); this.layers.set(name, { ...layer, ...patch }); this.touch();
  }

  /** O(1) copy-on-write snapshot for internal undo/redo/transactions. */
  captureInternalSnapshot(): SceneInternalSnapshot {
    this.entitiesShared = true; this.layersShared = true;
    return { entities: this.entities, layers: this.layers, projectName: this.projectName, updatedAt: this.updatedAt, geo: this.geo };
  }
  /** O(1) restore from a copy-on-write internal snapshot. */
  restoreInternalSnapshot(snap: SceneInternalSnapshot): void {
    this.entities = snap.entities; this.layers = snap.layers; this.entitiesShared = true; this.layersShared = true;
    this.listCache = null; this.spatialIndex = null; this.layerIndex = null;
    this.projectName = snap.projectName; this.updatedAt = snap.updatedAt; this.geo = snap.geo;
    this.ensureDefaultLayer();
  }
  setProjectName(name: string): void { this.projectName = name; this.touch(); }
  setGeoReference(meta: GeoReferenceMetadata): void { this.geo = cloneGeo(meta); this.touch(); }
  getGeoReference(): GeoReferenceMetadata { return cloneGeo(this.geo); }
  exportSnapshot(): SceneSnapshotV1 {
    const layers: Layer[] = [], entities: Entity[] = [];
    for (const l of this.layers.values()) layers.push(cloneLayerFast(l));
    for (const e of this.entities.values()) entities.push(cloneEntityFast(e));
    return { version: 1, projectName: this.projectName, updatedAt: new Date(this.updatedAt).toISOString(), ...cloneGeo(this.geo), layers, entities };
  }

  restoreSnapshot(snapshot: SceneSnapshotV1): void {
    if (snapshot.version !== 1) throw new Error(`Unsupported scene snapshot version: ${String(snapshot.version)}`);
    this.entities = new Map(); this.layers = new Map();
    this.layerIndex = null; this.entitiesShared = false; this.layersShared = false;
    this.listCache = null; this.spatialIndex = null;
    this.projectName = snapshot.projectName; this.updatedAt = new Date(snapshot.updatedAt).getTime(); this.geo = cloneGeo(snapshot);
    for (const layer of snapshot.layers) if (layer.name.trim() !== "") this.layers.set(layer.name, cloneLayerFast(layer));
    this.ensureDefaultLayer();
    for (const raw of snapshot.entities) {
      const cloned = cloneEntityFast(raw);
      const layerName = cloned.layer && cloned.layer.trim() !== "" ? cloned.layer : DEFAULT_LAYER;
      cloned.layer = layerName;
      // INV-17: Preserve layer referential integrity across snapshots
      if (!this.layers.has(layerName)) this.layers.set(layerName, { name: layerName, visible: true, locked: false });
      this.entities.set(cloned.id, cloned); this.indexAdd(layerName, cloned.id);
    }
  }

  createLayer(name: string, opts?: Partial<Pick<Layer, "color" | "visible" | "locked">>): void {
    // INV-18: Reject empty/whitespace layer names
    if (!name || name.trim() === "") throw new Error("Layer name must be non-empty");
    if (this.layers.has(name)) throw new Error(`Layer "${name}" already exists`);
    this.ensureOwnLayers();
    this.layers.set(name, { name, color: opts?.color, visible: opts?.visible ?? true, locked: opts?.locked ?? false });
    this.touch();
  }

  deleteLayer(name: string): void {
    if (name === DEFAULT_LAYER) throw new Error(`Cannot delete default layer "${DEFAULT_LAYER}"`);
    if (!this.layers.has(name)) throw new Error(`Unknown layer "${name}"`);
    this.assertLayerUnlocked(name);
    const layerIdx = this.ensureLayerIndex(), ids = layerIdx.get(name);
    if (ids && ids.size > 0) {
      this.assertLayerUnlocked(DEFAULT_LAYER); this.ensureOwnEntities();
      for (const id of ids) { const e = this.entities.get(id); if (e) { this.entities.set(id, { ...e, layer: DEFAULT_LAYER }); this.indexAdd(DEFAULT_LAYER, id); } }
      layerIdx.delete(name);
    }
    this.ensureOwnLayers(); this.layers.delete(name); this.touch();
  }

  renameLayer(oldName: string, newName: string): void {
    if (oldName === DEFAULT_LAYER) throw new Error(`Cannot rename default layer "${DEFAULT_LAYER}"`);
    if (!newName || newName.trim() === "") throw new Error("Layer name must be non-empty");
    const layer = this.layers.get(oldName);
    if (!layer) throw new Error(`Unknown layer "${oldName}"`);
    this.assertLayerUnlocked(oldName);
    if (oldName === newName) return;
    if (this.layers.has(newName)) throw new Error(`Layer "${newName}" already exists`);
    this.ensureOwnLayers(); this.layers.delete(oldName); this.layers.set(newName, { ...layer, name: newName });
    const layerIdx = this.ensureLayerIndex(), ids = layerIdx.get(oldName);
    if (ids && ids.size > 0) {
      this.ensureOwnEntities();
      for (const id of ids) { const e = this.entities.get(id); if (e) this.entities.set(id, { ...e, layer: newName }); }
      layerIdx.delete(oldName); layerIdx.set(newName, ids);
    }
    this.touch();
  }

  setLayerVisible(name: string, visible: boolean): void { this.updateLayer(name, { visible }); }
  setLayerLocked(name: string, locked: boolean): void { this.updateLayer(name, { locked }); }
  setLayerColor(name: string, color: string | undefined): void { this.updateLayer(name, { color }); }
  getLayers(): ReadonlyMap<string, Layer> { return this.layers; }
  listLayers(): Layer[] { return Array.from(this.layers.values()); }

  addEntity(input: NewEntity): EntityId {
    const layerName = this.resolveLayerName(!input.layer ? DEFAULT_LAYER : input.layer)!;
    this.assertLayerUnlocked(layerName);
    const id = input.id ?? uuidv4();
    if (this.entities.has(id)) throw new Error(`Entity "${id}" already exists`);
    this.ensureOwnEntities();
    this.entities.set(id, cloneEntityFast({ ...input, id, layer: layerName } as Entity));
    this.indexAdd(layerName, id); this.touch();
    return id;
  }

  /** Batch entity insertion with single CoW ensureOwnEntities/touch and optional ownership transfer. */
  addEntities(inputs: readonly NewEntity[], options?: { takeOwnership?: boolean }): EntityId[] {
    const count = inputs.length;
    if (count === 0) return [];
    const takeOwnership = options?.takeOwnership === true;
    const ids = new Array<EntityId>(count);
    const layerNames = new Array<string>(count);
    const checkedLayers = new Set<string>();
    const seenIds = new Set<EntityId>();

    for (let i = 0; i < count; i++) {
      const input = inputs[i];
      const rawLayer = !input.layer ? DEFAULT_LAYER : input.layer;
      if (!checkedLayers.has(rawLayer)) {
        this.resolveLayerName(rawLayer);
        this.assertLayerUnlocked(rawLayer);
        checkedLayers.add(rawLayer);
      }
      const id = input.id ?? uuidv4();
      if (this.entities.has(id) || seenIds.has(id)) {
        throw new Error(`Entity "${id}" already exists`);
      }
      seenIds.add(id);
      ids[i] = id;
      layerNames[i] = rawLayer;
    }

    this.ensureOwnEntities();
    for (let i = 0; i < count; i++) {
      const input = inputs[i];
      const id = ids[i];
      const layerName = layerNames[i];
      const entity = takeOwnership
        ? ({ ...input, id, layer: layerName } as Entity)
        : cloneEntityFast({ ...input, id, layer: layerName } as Entity);
      this.entities.set(id, entity);
      this.indexAdd(layerName, id);
    }
    this.touch();
    return ids;
  }

  private create2d(type: "point" | "line" | "circle" | "arc" | "rectangle" | "polygon", coords: number[], opts?: Entity2dOpts): EntityId {
    return this.addEntity({ type, coords: coords.slice(), layer: opts?.layer ?? DEFAULT_LAYER, properties: opts?.properties } as NewEntity);
  }
  createPoint = (c: number[], o?: Entity2dOpts) => this.create2d("point", c, o);
  createLine = (c: number[], o?: Entity2dOpts) => this.create2d("line", c, o);
  createCircle = (c: number[], o?: Entity2dOpts) => this.create2d("circle", c, o);
  createArc = (c: number[], o?: Entity2dOpts) => this.create2d("arc", c, o);
  createRectangle = (c: number[], o?: Entity2dOpts) => this.create2d("rectangle", c, o);
  createPolygon = (c: number[], o?: Entity2dOpts) => this.create2d("polygon", c, o);
  createPolyline(coords: number[], opts?: Entity2dOpts & { closed?: boolean }): EntityId {
    const poly: Omit<PolylineEntity, "id"> = { type: "polyline", coords: coords.slice(), closed: opts?.closed, layer: opts?.layer ?? DEFAULT_LAYER, properties: opts?.properties };
    return this.addEntity(poly as NewEntity);
  }

  /** Fast read-only entity view (cached immutable array; zero cloning on repeated reads). */
  listEntities(): readonly Entity[] { return (this.listCache ??= Array.from(this.entities.values())); }
  /** Fast direct read-only reference without cloning. */
  getEntityRef(id: EntityId): Entity | undefined { return this.entities.get(id); }
  getEntity(id: EntityId): Entity | undefined { const e = this.entities.get(id); return e ? cloneEntityFast(e) : undefined; }

  /** O(K) indexed layer query. */
  listEntitiesByLayer(layerName: string, includeHidden = false): Entity[] {
    if (!includeHidden && this.isLayerHidden(layerName)) return [];
    const ids = this.ensureLayerIndex().get(layerName);
    if (!ids || ids.size === 0) return [];
    const out: Entity[] = [];
    for (const id of ids) { const e = this.entities.get(id); if (e) out.push(e); }
    return out;
  }

  private ensureSpatialIndex(): SpatialIndex {
    if (this.spatialIndex) return this.spatialIndex;
    const entries: SpatialEntry[] = []; let sumSpan = 0;
    for (const e of this.entities.values()) {
      if (!is2dEntity(e)) continue;
      const bb = get2dEntityBoundingBox(e);
      entries.push({ id: e.id, minX: bb.min[0], minY: bb.min[1], maxX: bb.max[0], maxY: bb.max[1] });
      sumSpan += Math.max(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1]);
    }
    const avgSpan = entries.length > 0 && Number.isFinite(sumSpan) ? sumSpan / entries.length : 100;
    const rawCellSize = avgSpan * 2;
    const cellSize = Number.isFinite(rawCellSize) ? Math.max(1, rawCellSize) : 100;
    const inv = 1 / cellSize;
    const cells = new Map<number, SpatialEntry[]>(), large: SpatialEntry[] = [];
    for (const entry of entries) {
      const gx0 = Math.floor(entry.minX * inv), gy0 = Math.floor(entry.minY * inv);
      const gx1 = Math.floor(entry.maxX * inv), gy1 = Math.floor(entry.maxY * inv);
      if (
        !isSafeSpatialGridBounds(gx0, gx1, gy0, gy1, cellSize, inv) ||
        (gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 16
      ) {
        large.push(entry);
        continue;
      }
      for (let gx = gx0; gx <= gx1; gx++) for (let gy = gy0; gy <= gy1; gy++) {
        const h = cellHash(gx, gy); let b = cells.get(h);
        if (!b) cells.set(h, (b = []));
        b.push(entry);
      }
    }
    return (this.spatialIndex = { cellSize, cells, large });
  }

  /** O(K) spatial-grid region query for 2D entities. */
  findEntitiesInRegion(x1: number, y1: number, x2: number, y2: number, includeHidden = false): Entity2D[] {
    const minX = Math.min(x1, x2), minY = Math.min(y1, y2), maxX = Math.max(x1, x2), maxY = Math.max(y1, y2);
    const idx = this.ensureSpatialIndex(), inv = 1 / idx.cellSize;
    const gx0 = Math.floor(minX * inv), gy0 = Math.floor(minY * inv), gx1 = Math.floor(maxX * inv), gy1 = Math.floor(maxY * inv);
    const results: Entity2D[] = [];
    if (
      !isSafeSpatialGridBounds(gx0, gx1, gy0, gy1, idx.cellSize, inv) ||
      (gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 4096
    ) {
      for (const e of this.entities.values()) {
        if (!is2dEntity(e) || (!includeHidden && this.isLayerHidden(e.layer))) continue;
        const bb = get2dEntityBoundingBox(e);
        if (bb.max[0] >= minX && bb.min[0] <= maxX && bb.max[1] >= minY && bb.min[1] <= maxY) results.push(e);
      }
      return results;
    }
    const seen = new Set<EntityId>();
    const check = (entry: SpatialEntry) => {
      if (entry.maxX < minX || entry.minX > maxX || entry.maxY < minY || entry.minY > maxY || seen.has(entry.id)) return;
      const e = this.entities.get(entry.id);
      if (!e || !is2dEntity(e) || (!includeHidden && this.isLayerHidden(e.layer))) return;
      seen.add(entry.id); results.push(e);
    };
    for (let gx = gx0; gx <= gx1; gx++) for (let gy = gy0; gy <= gy1; gy++) {
      const b = idx.cells.get(cellHash(gx, gy));
      if (b) for (let i = 0; i < b.length; i++) check(b[i]);
    }
    for (let i = 0; i < idx.large.length; i++) check(idx.large[i]);
    return results;
  }

  replaceEntity(entity: Entity): void { this.replaceEntities([entity]); }
  replaceEntities(entities: readonly Entity[]): void {
    const targetLayers = entities.map((entity) => {
      const existing = this.entities.get(entity.id);
      if (!existing) throw new Error(`Entity "${entity.id}" not found`);
      this.assertLayerUnlocked(existing.layer ?? DEFAULT_LAYER);
      const layerName = entity.layer ?? DEFAULT_LAYER;
      this.resolveLayerName(layerName); this.assertLayerUnlocked(layerName);
      return layerName;
    });
    this.ensureOwnEntities();
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i], oldLayer = this.entities.get(entity.id)!.layer ?? DEFAULT_LAYER, layerName = targetLayers[i];
      this.entities.set(entity.id, cloneEntityFast({ ...entity, layer: layerName }));
      this.indexMove(oldLayer, layerName, entity.id);
    }
    this.touch();
  }

  deleteEntity(id: EntityId): boolean {
    const entity = this.entities.get(id);
    if (!entity) return false;
    const layerName = entity.layer ?? DEFAULT_LAYER;
    this.assertLayerUnlocked(layerName); this.ensureOwnEntities();
    this.entities.delete(id); this.layerIndex?.get(layerName)?.delete(id); this.touch();
    return true;
  }

  setEntityLayer(entityIds: string[], layerName: string): { updated: string[]; notFound: string[]; missingLayer: boolean } {
    if (!this.layers.has(layerName)) return { updated: [], notFound: entityIds, missingLayer: true };
    this.assertLayerUnlocked(layerName);
    const toUpdate: Entity[] = [], notFound: string[] = [];
    for (const id of entityIds) {
      const e = this.entities.get(id);
      if (!e) { notFound.push(id); continue; }
      this.assertLayerUnlocked(e.layer ?? DEFAULT_LAYER); toUpdate.push(e);
    }
    const updated: string[] = [];
    if (toUpdate.length > 0) {
      this.ensureOwnEntities();
      for (const e of toUpdate) {
        this.entities.set(e.id, { ...e, layer: layerName });
        this.indexMove(e.layer ?? DEFAULT_LAYER, layerName, e.id);
        updated.push(e.id);
      }
      this.touch();
    }
    return { updated, notFound, missingLayer: false };
  }
  getProjectMetadata(): ProjectMetadata {
    return { name: this.projectName, units: "mm", entityCount: this.entities.size, layerCount: this.layers.size, updatedAt: new Date(this.updatedAt).toISOString(), ...cloneGeo(this.geo) };
  }
}
