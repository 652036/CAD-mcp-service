import {
  AssemblyManager,
  ConstraintSolver,
  DrawingManager,
  GeometryEngine,
  OrganizationManager,
  ParametricEngine,
  Renderer,
  SceneGraph,
} from "../core/index.js";
import type { DrawingInternalSnapshot } from "../core/DrawingManager.js";
import type { SceneInternalSnapshot } from "../core/SceneGraph.js";
import { RasterStore, type RasterLayerMetadata } from "../core/RasterStore.js";
import type {
  AssemblyState,
  CadSessionSnapshotV1,
  DrawingState,
  OrganizationState,
  ParametricState,
  SceneSnapshotV1,
} from "../core/types.js";

export type CadSessionSnapshotWithRastersV1 = CadSessionSnapshotV1 & {
  rasters?: RasterLayerMetadata[];
};

type InternalSessionSnapshot = {
  scene: SceneInternalSnapshot;
  parametrics: ParametricState;
  organization: OrganizationState;
  assemblies: AssemblyState;
  drawings: DrawingInternalSnapshot;
  rasters: RasterLayerMetadata[];
};

type TransactionEntry = {
  snapshot: InternalSessionSnapshot;
  undoDepth: number;
};

const EMPTY_PARAMETRICS: ParametricState = { parameters: [], constraints: [] };
const EMPTY_ORG: OrganizationState = { blocks: [], groups: [] };
const EMPTY_ASM: AssemblyState = { assemblies: [] };
const EMPTY_DRAW: DrawingState = { drawings: [] };

export class CadSession {
  readonly sceneGraph = new SceneGraph();
  readonly geometryEngine = new GeometryEngine(this.sceneGraph);
  readonly parametricEngine = new ParametricEngine();
  readonly constraintSolver = new ConstraintSolver(
    this.parametricEngine,
    this.sceneGraph,
  );
  readonly organizationManager = new OrganizationManager();
  readonly assemblyManager = new AssemblyManager();
  readonly drawingManager = new DrawingManager();
  readonly renderer = new Renderer();
  readonly rasterStore = new RasterStore();

  private readonly txnStack: TransactionEntry[] = [];
  private undoStack: InternalSessionSnapshot[] = [];
  private redoStack: InternalSessionSnapshot[] = [];

  private captureInternal(): InternalSessionSnapshot {
    return {
      scene: this.sceneGraph.captureInternalSnapshot(),
      parametrics: this.parametricEngine.exportState(),
      organization: this.organizationManager.exportState(),
      assemblies: this.assemblyManager.exportState(),
      drawings: this.drawingManager.captureInternalSnapshot(),
      rasters: this.rasterStore.exportSnapshot(),
    };
  }

  private restoreInternal(snap: InternalSessionSnapshot): void {
    this.sceneGraph.restoreInternalSnapshot(snap.scene);
    this.geometryEngine.clearShapeCache();
    this.parametricEngine.restoreState(snap.parametrics);
    this.organizationManager.restoreState(snap.organization);
    this.assemblyManager.restoreState(snap.assemblies);
    this.drawingManager.restoreInternalSnapshot(snap.drawings);
    this.rasterStore.restoreSnapshot(snap.rasters, { preserveApprovedPaths: true });
  }

  exportSnapshot(): CadSessionSnapshotWithRastersV1 {
    return {
      version: 1,
      scene: this.sceneGraph.exportSnapshot(),
      parametrics: this.parametricEngine.exportState(),
      organization: this.organizationManager.exportState(),
      assemblies: this.assemblyManager.exportState(),
      drawings: this.drawingManager.exportState(),
      rasters: this.rasterStore.exportSnapshot(),
    };
  }

  restoreSnapshot(snapshot: CadSessionSnapshotWithRastersV1): void {
    if (snapshot.version !== 1) {
      throw new Error(`Unsupported session snapshot version: ${snapshot.version}`);
    }
    this.sceneGraph.restoreSnapshot(snapshot.scene);
    this.geometryEngine.clearShapeCache();
    this.parametricEngine.restoreState(snapshot.parametrics);
    this.organizationManager.restoreState(snapshot.organization);
    this.assemblyManager.restoreState(snapshot.assemblies);
    this.drawingManager.restoreState(snapshot.drawings);
    this.rasterStore.restoreSnapshot(snapshot.rasters ?? [], { preserveApprovedPaths: false });
  }

  beginTransaction(): void {
    this.txnStack.push({
      snapshot: this.captureInternal(),
      undoDepth: this.undoStack.length,
    });
  }

  commitTransaction(): void {
    if (this.txnStack.length === 0) throw new Error("No active transaction");
    this.txnStack.pop();
  }

  rollbackTransaction(): void {
    if (this.txnStack.length === 0) throw new Error("No active transaction");
    const entry = this.txnStack.pop()!;
    this.restoreInternal(entry.snapshot);
    if (this.undoStack.length > entry.undoDepth) {
      this.undoStack.length = entry.undoDepth;
    }
    this.redoStack = [];
  }

  pushUndoCheckpoint(): void {
    this.redoStack = [];
    this.undoStack.push(this.captureInternal());
  }

  undo(): void {
    if (this.undoStack.length === 0) throw new Error("Nothing to undo");
    this.redoStack.push(this.captureInternal());
    this.restoreInternal(this.undoStack.pop()!);
  }

  redo(): void {
    if (this.redoStack.length === 0) throw new Error("Nothing to redo");
    this.undoStack.push(this.captureInternal());
    this.restoreInternal(this.redoStack.pop()!);
  }

  getUndoRedoDepths(): { undo: number; redo: number } {
    return { undo: this.undoStack.length, redo: this.redoStack.length };
  }

  clearUndoRedo(): void {
    this.undoStack = [];
    this.redoStack = [];
  }

  clearTransactions(): void {
    this.txnStack.length = 0;
  }

  loadSceneSnapshot(snapshot: SceneSnapshotV1): void {
    this.sceneGraph.restoreSnapshot(snapshot);
    this.geometryEngine.clearShapeCache();
    this.rasterStore.clear();
    this.clearUndoRedo();
    this.clearTransactions();
  }

  loadSnapshot(snapshot: SceneSnapshotV1 | CadSessionSnapshotWithRastersV1): void {
    if ("scene" in snapshot) {
      this.restoreSnapshot(snapshot);
    } else {
      this.sceneGraph.restoreSnapshot(snapshot);
      this.parametricEngine.restoreState(EMPTY_PARAMETRICS);
      this.organizationManager.restoreState(EMPTY_ORG);
      this.assemblyManager.restoreState(EMPTY_ASM);
      this.drawingManager.restoreState(EMPTY_DRAW);
      this.rasterStore.clear();
    }
    this.geometryEngine.clearShapeCache();
    this.clearUndoRedo();
    this.clearTransactions();
  }

  newEmptyScene(name?: string): void {
    this.sceneGraph.restoreSnapshot({
      version: 1,
      projectName: name && name.length > 0 ? name : "Untitled",
      updatedAt: new Date().toISOString(),
      layers: [{ name: "0", visible: true, locked: false }],
      entities: [],
    });
    this.geometryEngine.clearShapeCache();
    this.parametricEngine.restoreState(EMPTY_PARAMETRICS);
    this.organizationManager.restoreState(EMPTY_ORG);
    this.assemblyManager.restoreState(EMPTY_ASM);
    this.drawingManager.restoreState(EMPTY_DRAW);
    this.rasterStore.clear();
    this.clearUndoRedo();
    this.clearTransactions();
  }
}
