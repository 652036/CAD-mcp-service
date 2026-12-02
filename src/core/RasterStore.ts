import { randomUUID } from "node:crypto";

export type RasterLayerMetadata = {
  id: string;
  name: string;
  path: string;
  width: number;
  height: number;
  samplesPerPixel: number;
  bitsPerSample?: number;
  sampleFormat?: number;
  bbox: { minX: number; minY: number; maxX: number; maxY: number };
  origin?: [number, number];
  resolution?: [number, number];
  crs?: { code?: string; epsg?: number; description?: string };
  visible: boolean;
  attachedAt: string;
};

export type AttachRasterInput = Omit<RasterLayerMetadata, "id" | "attachedAt" | "visible"> & {
  id?: string;
  visible?: boolean;
};

export class RasterStore {
  private readonly layers = new Map<string, RasterLayerMetadata>();
  // Filesystem authority is session-local and must never be serialized with layer metadata.
  private readonly approvedPaths = new Map<string, Set<string>>();

  attach(input: AttachRasterInput): RasterLayerMetadata {
    const id = input.id ?? `raster_${randomUUID()}`;
    const existing = this.layers.get(id);
    if (existing && this.isPathApproved(id, existing.path)) {
      throw new Error(`Raster layer id already exists: ${id}`);
    }
    const layer: RasterLayerMetadata = {
      ...input,
      id,
      visible: input.visible !== false,
      attachedAt: new Date().toISOString(),
    };
    this.layers.set(id, layer);
    const paths = this.approvedPaths.get(id) ?? new Set<string>();
    paths.add(layer.path);
    this.approvedPaths.set(id, paths);
    return layer;
  }

  list(): RasterLayerMetadata[] {
    return Array.from(this.layers.values());
  }

  get(id: string): RasterLayerMetadata | undefined {
    return this.layers.get(id);
  }

  getApprovedPath(id: string): string | undefined {
    const layer = this.layers.get(id);
    if (!layer || !this.isPathApproved(id, layer.path)) {
      return undefined;
    }
    return layer.path;
  }

  remove(id: string): boolean {
    return this.layers.delete(id);
  }

  setVisible(id: string, visible: boolean): RasterLayerMetadata {
    const layer = this.layers.get(id);
    if (!layer) {
      throw new Error(`Raster layer not found: ${id}`);
    }
    layer.visible = visible;
    return layer;
  }

  rename(id: string, name: string): RasterLayerMetadata {
    const layer = this.layers.get(id);
    if (!layer) {
      throw new Error(`Raster layer not found: ${id}`);
    }
    layer.name = name;
    return layer;
  }

  exportSnapshot(): RasterLayerMetadata[] {
    return Array.from(this.layers.values()).map(
      (layer) => JSON.parse(JSON.stringify(layer)) as RasterLayerMetadata,
    );
  }

  restoreSnapshot(
    layers?: readonly RasterLayerMetadata[],
    options: { preserveApprovedPaths?: boolean } = {},
  ): void {
    this.layers.clear();
    if (options.preserveApprovedPaths !== true) {
      this.approvedPaths.clear();
    }
    if (!layers) {
      return;
    }
    for (const layer of layers) {
      const cloned = JSON.parse(JSON.stringify(layer)) as RasterLayerMetadata;
      this.layers.set(cloned.id, cloned);
    }
  }

  clear(): void {
    this.layers.clear();
    this.approvedPaths.clear();
  }

  private isPathApproved(id: string, filePath: string): boolean {
    return this.approvedPaths.get(id)?.has(filePath) === true;
  }
}
