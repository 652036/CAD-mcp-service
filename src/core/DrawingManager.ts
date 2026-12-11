import { randomUUID } from "node:crypto";
import type { DrawingRecord, DrawingState, DrawingViewRecord } from "./types.js";
import { fastClone } from "../utils/common.js";

export const MAX_DRAWING_VIEWS = 64;
export const DRAWING_LIMITS = Object.freeze({
  maxViews: MAX_DRAWING_VIEWS,
});

export type DrawingInternalSnapshot = {
  drawings: Map<string, DrawingRecord>;
};

export class DrawingManager {
  private drawings = new Map<string, DrawingRecord>();
  private drawingsShared = false;

  private ensureOwnDrawings(): void {
    if (this.drawingsShared) {
      this.drawings = new Map(this.drawings);
      this.drawingsShared = false;
    }
  }

  private requireDrawing(id: string): DrawingRecord {
    const d = this.drawings.get(id);
    if (!d) throw new Error(`Drawing not found: ${id}`);
    return d;
  }

  private requireMutableDrawing(id: string): DrawingRecord {
    const existing = this.requireDrawing(id);
    this.ensureOwnDrawings();
    const copy = fastClone(existing);
    this.drawings.set(id, copy);
    return copy;
  }

  /** O(1) copy-on-write snapshot for internal undo/redo/transactions. */
  captureInternalSnapshot(): DrawingInternalSnapshot {
    this.drawingsShared = true;
    return { drawings: this.drawings };
  }

  /** O(1) restore from a copy-on-write internal snapshot. */
  restoreInternalSnapshot(snap: DrawingInternalSnapshot): void {
    this.drawings = snap.drawings;
    this.drawingsShared = true;
  }

  exportState(): DrawingState {
    return { drawings: this.drawings.size === 0 ? [] : Array.from(this.drawings.values(), fastClone) };
  }

  restoreState(state: DrawingState): void {
    this.drawings = new Map();
    this.drawingsShared = false;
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
    this.ensureOwnDrawings();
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
    const existing = this.requireDrawing(drawingId);
    if (existing.views.length >= MAX_DRAWING_VIEWS) {
      throw new Error(`Drawing "${existing.id}" exceeds maximum view limit (${MAX_DRAWING_VIEWS})`);
    }
    const drawing = this.requireMutableDrawing(drawingId);
    const view: DrawingViewRecord = {
      id: randomUUID(),
      sourceId,
      viewType,
      scale,
      position: [...position],
      options: options ? fastClone(options) : undefined,
    };
    drawing.views.push(view);
    return fastClone(view);
  }

  updateViewOptions(drawingId: string, viewId: string, patch: Record<string, unknown>): DrawingViewRecord {
    const existing = this.requireDrawing(drawingId);
    if (!existing.views.some((v) => v.id === viewId)) throw new Error(`View not found: ${viewId}`);
    const view = this.requireMutableDrawing(drawingId).views.find((v) => v.id === viewId)!;
    view.options = { ...(view.options ?? {}), ...fastClone(patch) };
    return fastClone(view);
  }

  refreshDrawingViews(
    drawingId: string,
    computePatch: (view: DrawingViewRecord) => Record<string, unknown>,
    layoutPatch?: Record<string, unknown>,
    obsoleteOptions?: { view: readonly string[]; layout: readonly string[] },
  ): DrawingRecord {
    const drawing = fastClone(this.requireDrawing(drawingId));
    for (const view of drawing.views) {
      view.options = { ...(view.options ?? {}), ...fastClone(computePatch(fastClone(view))) };
      for (const key of obsoleteOptions?.view ?? []) delete view.options[key];
    }
    if (layoutPatch) drawing.layoutOptions = { ...(drawing.layoutOptions ?? {}), ...fastClone(layoutPatch) };
    if (drawing.layoutOptions) {
      for (const key of obsoleteOptions?.layout ?? []) delete drawing.layoutOptions[key];
    }
    this.ensureOwnDrawings();
    this.drawings.set(drawingId, drawing);
    return fastClone(drawing);
  }

  setSheetSize(drawingId: string, sheetSize: string): DrawingRecord {
    const d = this.requireMutableDrawing(drawingId);
    d.sheetSize = sheetSize;
    return fastClone(d);
  }

  setTemplate(drawingId: string, template: string): DrawingRecord {
    const d = this.requireMutableDrawing(drawingId);
    d.template = template;
    return fastClone(d);
  }

  setLayoutOptions(drawingId: string, patch: Record<string, unknown>): DrawingRecord {
    const d = this.requireMutableDrawing(drawingId);
    d.layoutOptions = { ...(d.layoutOptions ?? {}), ...fastClone(patch) };
    return fastClone(d);
  }

  setExportOptions(drawingId: string, patch: Record<string, unknown>): DrawingRecord {
    const d = this.requireMutableDrawing(drawingId);
    d.exportOptions = { ...(d.exportOptions ?? {}), ...fastClone(patch) };
    return fastClone(d);
  }

  addAnnotation(drawingId: string, entityId: string): DrawingRecord {
    const d = this.requireMutableDrawing(drawingId);
    d.annotations.push(entityId);
    return fastClone(d);
  }

  addAnnotations(drawingId: string, entityIds: readonly string[]): DrawingRecord {
    const d = this.requireMutableDrawing(drawingId);
    if (entityIds.length > 0) {
      if (entityIds.length <= 10_000) {
        d.annotations.push(...entityIds);
      } else {
        for (let i = 0; i < entityIds.length; i++) d.annotations.push(entityIds[i]);
      }
    }
    return fastClone(d);
  }
}
