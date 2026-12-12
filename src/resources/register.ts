import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { assertPreviewSvgSize } from "../core/Renderer.js";
import type { CadSession } from "../session/index.js";
import { DEFAULT_LAYER } from "../utils/common.js";
import {
  ansiStandardResource, blocksLibraryPlaceholder, dimensionStylesLibrary,
  isoStandardResource, linetypesLibrary, materialsLibraryPlaceholder, textStylesLibrary,
} from "./libraries.js";
import { listDrawingTemplates, readDrawingTemplate } from "./templates.js";
import { SERVER_VERSION } from "../version.js";

function visibleEntities(session: CadSession) {
  const layers = session.sceneGraph.getLayers();
  return session.sceneGraph
    .listEntities()
    .filter((entity) => layers.get(entity.layer ?? DEFAULT_LAYER)?.visible !== false);
}

type JsonSpec = readonly [string, string, string, string, () => unknown | Promise<unknown>];

export function registerResources(server: McpServer, session: CadSession): void {
  const sg = session.sceneGraph;
  const jsonResources: JsonSpec[] = [
    ["cad-templates-list", "cad://templates/list", "Drawing templates", "Available drawing/map template files (JSON)",
      async () => ({ templates: await listDrawingTemplates() })],
    ["cad-templates-a3-landscape", "cad://templates/a3-landscape", "A3 landscape template", "A3 landscape engineering drawing layout template (JSON)",
      () => readDrawingTemplate("a3-landscape.json")],
    ["cad-templates-thesis-a3-map", "cad://templates/thesis-a3-map", "Thesis A3 map template", "A3 thesis map layout template (JSON)",
      () => readDrawingTemplate("thesis-a3-map.json")],
    ["cad-templates-thesis-a4-figure", "cad://templates/thesis-a4-figure", "Thesis A4 figure template", "A4 thesis figure layout template (JSON)",
      () => readDrawingTemplate("thesis-a4-figure.json")],
    ["cad-project-current", "cad://project/current", "Current project", "Project metadata and server version (JSON)",
      async () => ({ ...sg.getProjectMetadata(), version: SERVER_VERSION, geometryBackend: await session.geometryEngine.getBackendStatus() })],
    ["cad-project-georef", "cad://project/georef", "Project georeference", "CRS, origin, extent, and drawing scale metadata (JSON)",
      () => sg.getGeoReference()],
    ["cad-project-extent", "cad://project/extent", "Project extent", "Active project extent for mapping and layout workflows (JSON)",
      () => ({ extent: sg.getGeoReference().extent ?? null })],
    ["cad-entities-list", "cad://entities/list", "Entities list", "All entities in the current scene (JSON array)",
      () => sg.listEntities()],
    ["cad-domain-sampling-points", "cad://domain/sampling_points", "Sampling points", "Sampling point entities and attributes in the current scene (JSON)",
      () => visibleEntities(session).filter((e) => e.properties?.kind === "sampling_point")],
    ["cad-domain-profile-lines", "cad://domain/profile_lines", "Profile lines", "Profile line entities used for section and transect work (JSON)",
      () => visibleEntities(session).filter((e) => e.properties?.kind === "profile_line")],
    ["cad-layers-list", "cad://layers/list", "Layers list", "Layer definitions for the current scene (JSON)",
      () => [...sg.listLayers()]],
    ["cad-parametrics-variables", "cad://parametrics/variables", "Parametric variables", "Named parameters driving the model (JSON object)",
      () => ({ parameters: session.parametricEngine.listParameters(), constraints: session.constraintSolver.listConstraints() })],
    ["cad-history-undo-stack", "cad://history/undo_stack", "Undo / redo stack depths", "Current undo and redo stack sizes (JSON)",
      () => { const d = session.getUndoRedoDepths(); return { undo_depth: d.undo, redo_depth: d.redo }; }],
    ["cad-blocks-library", "cad://blocks/library", "Block library", "Static block catalog placeholder (JSON)",
      () => ({ ...blocksLibraryPlaceholder, blocks: [...blocksLibraryPlaceholder.blocks, ...session.organizationManager.listBlocks()] })],
    ["cad-materials-library", "cad://materials/library", "Materials library", "Static materials catalog placeholder (JSON)",
      () => materialsLibraryPlaceholder],
    ["cad-linetypes-list", "cad://linetypes/list", "Linetypes", "Built-in line type definitions (JSON)",
      () => linetypesLibrary],
    ["cad-text-styles", "cad://styles/text", "Text styles", "Built-in text styles (JSON)",
      () => textStylesLibrary],
    ["cad-dimension-styles", "cad://styles/dimension", "Dimension styles", "Built-in dimension styles (JSON)",
      () => dimensionStylesLibrary],
    ["cad-standards-iso", "cad://standards/iso", "ISO drafting guidance", "Starter ISO drafting rules (JSON)",
      () => isoStandardResource],
    ["cad-standards-ansi", "cad://standards/ansi", "ANSI drafting guidance", "Starter ANSI drafting rules (JSON)",
      () => ansiStandardResource],
  ];

  for (const [name, uri, title, description, getData] of jsonResources) {
    server.registerResource(name, uri, { title, description, mimeType: "application/json" }, async (reqUri) => ({
      contents: [{ uri: reqUri.href, mimeType: "application/json", text: JSON.stringify(await getData()) }],
    }));
  }

  server.registerResource(
    "cad-preview-current",
    "cad://preview/current",
    { title: "Current preview", description: "Current SVG preview for the active scene", mimeType: "image/svg+xml" },
    async (uri) => {
      const layerColors = new Map<string, string>();
      for (const layer of sg.listLayers()) {
        if (typeof layer.color === "string" && layer.color.trim().length > 0) layerColors.set(layer.name, layer.color);
      }
      const visualStyle = session.parametricEngine.getParameter("visual_style")?.value;
      const viewStandard = session.parametricEngine.getParameter("view_standard")?.value;
      const svg = session.renderer.renderSvg(visibleEntities(session), {
        layerColors,
        visualStyle: typeof visualStyle === "string" ? visualStyle : undefined,
        viewStandard: typeof viewStandard === "string" ? viewStandard : undefined,
      });
      assertPreviewSvgSize(svg);
      return {
        contents: [{
          uri: uri.href,
          mimeType: "image/svg+xml",
          text: svg,
        }],
      };
    },
  );
}
