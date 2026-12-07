import { randomUUID } from "node:crypto";
import type { DrawingRecord, DrawingState, DrawingViewRecord } from "./types.js";
import { fastClone } from "../utils/common.js";

export class DrawingManager {
  private readonly drawings = new Map<string, DrawingRecord>();

  private requireDrawing(id: string): DrawingRecord {
    const d = this.drawings.get(id);
    if (!d) throw new Error(`Drawing not found: ${id}`);
    return d;
  }

  exportState(): DrawingState {
    return { drawings: this.drawings.size === 0 ? [] : Array.from(this.drawings.values(), fastClone) };
  }

  restoreState(state: DrawingState): void {
    this.drawings.clear();
    for (const d of state.drawings) this.drawings.set(d.id, fastClone(d));
  }

  createDrawing(name: string, template?: string): DrawingRecord {
    const drawing: DrawingRecord = {
      id: randomUUID(),
      name,
      template,
      views: [],
      annotations: [],
      layoutOptions: {},
      exportOptions: {},
    };
    this.drawings.set(drawing.id, drawing);
    return fastClone(drawing);
  }

  listDrawings = (): DrawingRecord[] => Array.from(this.drawings.values(), fastClone);
  getDrawing = (id: string): DrawingRecord | undefined => {
    const d = this.drawings.get(id);
    return d ? fastClone(d) : undefined;
  };

  addView(
    drawingId: string,
    sourceId: string,
    viewType: string,
    scale: number,
    position: [number, number],
    options?: Record<string, unknown>,
  ): DrawingViewRecord {
    const drawing = this.requireDrawing(drawingId);
    const view: DrawingViewRecord = {
      id: randomUUID(),
      sourceId,
      viewType,
      scale,
      position,
      options: options ? fastClone(options) : undefined,
    };
    drawing.views.push(view);
    return fastClone(view);
  }

  updateViewOptions(drawingId: string, viewId: string, patch: Record<string, unknown>): DrawingViewRecord {
    const view = this.requireDrawing(drawingId).views.find((v) => v.id === viewId);
    if (!view) throw new Error(`View not found: ${viewId}`);
    view.options = { ...(view.options ?? {}), ...fastClone(patch) };
    return fastClone(view);
  }

  refreshDrawingViews(
    drawingId: string,
    computePatch: (view: DrawingViewRecord) => Record<string, unknown>,
    layoutPatch?: Record<string, unknown>,
  ): DrawingRecord {
    const drawing = this.requireDrawing(drawingId);
    for (const view of drawing.views) {
      view.options = { ...(view.options ?? {}), ...fastClone(computePatch(fastClone(view))) };
    }
    if (layoutPatch) drawing.layoutOptions = { ...(drawing.layoutOptions ?? {}), ...fastClone(layoutPatch) };
    return fastClone(drawing);
  }

  setSheetSize(drawingId: string, sheetSize: string): DrawingRecord {
    const d = this.requireDrawing(drawingId);
    d.sheetSize = sheetSize;
    return fastClone(d);
  }

  setTemplate(drawingId: string, template: string): DrawingRecord {
    const d = this.requireDrawing(drawingId);
    d.template = template;
    return fastClone(d);
  }

  setLayoutOptions(drawingId: string, patch: Record<string, unknown>): DrawingRecord {
    const d = this.requireDrawing(drawingId);
    d.layoutOptions = { ...(d.layoutOptions ?? {}), ...fastClone(patch) };
    return fastClone(d);
  }

  setExportOptions(drawingId: string, patch: Record<string, unknown>): DrawingRecord {
    const d = this.requireDrawing(drawingId);
    d.exportOptions = { ...(d.exportOptions ?? {}), ...fastClone(patch) };
    return fastClone(d);
  }

  addAnnotation(drawingId: string, entityId: string): DrawingRecord {
    const d = this.requireDrawing(drawingId);
    d.annotations.push(entityId);
    return fastClone(d);
  }
}
