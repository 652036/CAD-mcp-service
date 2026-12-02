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

type TransactionEntry = {
  snapshot: CadSessionSnapshotWithRastersV1;
  undoDepth: number;
};

function emptyParametricState(): ParametricState {
  return { parameters: [], constraints: [] };
}

function emptyOrganizationState(): OrganizationState {
  return { blocks: [], groups: [] };
}

function emptyAssemblyState(): AssemblyState {
  return { assemblies: [] };
}

function emptyDrawingState(): DrawingState {
  return { drawings: [] };
}

/**
 * CAD editing session: one SceneGraph plus parametric, organization, assembly,
 * drawing, preview, nested transactions, and undo/redo.
 */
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
  private undoStack: CadSessionSnapshotWithRastersV1[] = [];
  private redoStack: CadSessionSnapshotWithRastersV1[] = [];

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
    this.restoreSnapshotState(snapshot, false);
  }

  private restoreSnapshotState(
    snapshot: CadSessionSnapshotWithRastersV1,
    preserveApprovedRasterPaths: boolean,
  ): void {
    if (snapshot.version !== 1) {
      throw new Error(`Unsupported session snapshot version: ${snapshot.version}`);
    }
    this.sceneGraph.restoreSnapshot(snapshot.scene);
    this.geometryEngine.clearShapeCache();
    this.parametricEngine.restoreState(snapshot.parametrics);
    this.organizationManager.restoreState(snapshot.organization);
    this.assemblyManager.restoreState(snapshot.assemblies);
    this.drawingManager.restoreState(snapshot.drawings);
    this.rasterStore.restoreSnapshot(snapshot.rasters ?? [], {
      preserveApprovedPaths: preserveApprovedRasterPaths,
    });
  }

  beginTransaction(): void {
    this.txnStack.push({
      snapshot: this.exportSnapshot(),
      undoDepth: this.undoStack.length,
    });
  }

  commitTransaction(): void {
    if (this.txnStack.length === 0) {
      throw new Error("No active transaction");
    }
    this.txnStack.pop();
  }

  rollbackTransaction(): void {
    if (this.txnStack.length === 0) {
      throw new Error("No active transaction");
    }
    const entry = this.txnStack.pop()!;
    this.restoreSnapshotState(entry.snapshot, true);
    if (this.undoStack.length > entry.undoDepth) {
      this.undoStack.length = entry.undoDepth;
    }
    this.redoStack = [];
  }

  pushUndoCheckpoint(): void {
    this.redoStack = [];
    this.undoStack.push(this.exportSnapshot());
  }

  undo(): void {
    if (this.undoStack.length === 0) {
      throw new Error("Nothing to undo");
    }
    this.redoStack.push(this.exportSnapshot());
    this.restoreSnapshotState(this.undoStack.pop()!, true);
  }

  redo(): void {
    if (this.redoStack.length === 0) {
      throw new Error("Nothing to redo");
    }
    this.undoStack.push(this.exportSnapshot());
    this.restoreSnapshotState(this.redoStack.pop()!, true);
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
      this.parametricEngine.restoreState(emptyParametricState());
      this.organizationManager.restoreState(emptyOrganizationState());
      this.assemblyManager.restoreState(emptyAssemblyState());
      this.drawingManager.restoreState(emptyDrawingState());
      this.rasterStore.clear();
    }
    this.geometryEngine.clearShapeCache();
    this.clearUndoRedo();
    this.clearTransactions();
  }

  newEmptyScene(name?: string): void {
    const now = new Date().toISOString();
    const emptyScene: SceneSnapshotV1 = {
      version: 1,
      projectName: name !== undefined && name !== "" ? name : "Untitled",
      updatedAt: now,
      layers: [{ name: "0", visible: true, locked: false }],
      entities: [],
    };
    this.sceneGraph.restoreSnapshot(emptyScene);
    this.geometryEngine.clearShapeCache();
    this.parametricEngine.restoreState(emptyParametricState());
    this.organizationManager.restoreState(emptyOrganizationState());
    this.assemblyManager.restoreState(emptyAssemblyState());
    this.drawingManager.restoreState(emptyDrawingState());
    this.rasterStore.clear();
    this.clearUndoRedo();
    this.clearTransactions();
  }
}
