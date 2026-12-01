import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CadSession } from "../session/index.js";
import {
  ansiStandardResource,
  blocksLibraryPlaceholder,
  dimensionStylesLibrary,
  isoStandardResource,
  linetypesLibrary,
  materialsLibraryPlaceholder,
  textStylesLibrary,
} from "./libraries.js";
import { listDrawingTemplates, readDrawingTemplate } from "./templates.js";
import { SERVER_VERSION } from "../version.js";

function jsonResourceBody(data: unknown): string {
  return JSON.stringify(data, null, 0);
}

function visibleEntities(session: CadSession) {
  const layers = session.sceneGraph.getLayers();
  return session.sceneGraph.listEntities().filter((entity) => {
    const layerName = entity.layer ?? "0";
    return layers.get(layerName)?.visible !== false;
  });
}

export function registerResources(server: McpServer, session: CadSession): void {
  const sceneGraph = session.sceneGraph;
  server.registerResource(
    "cad-templates-list",
    "cad://templates/list",
    {
      title: "Drawing templates",
      description: "Available drawing/map template files (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody({
            templates: await listDrawingTemplates(),
          }),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-templates-a3-landscape",
    "cad://templates/a3-landscape",
    {
      title: "A3 landscape template",
      description: "A3 landscape engineering drawing layout template (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(await readDrawingTemplate("a3-landscape.json")),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-templates-thesis-a3-map",
    "cad://templates/thesis-a3-map",
    {
      title: "Thesis A3 map template",
      description: "A3 thesis map layout template (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(await readDrawingTemplate("thesis-a3-map.json")),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-templates-thesis-a4-figure",
    "cad://templates/thesis-a4-figure",
    {
      title: "Thesis A4 figure template",
      description: "A4 thesis figure layout template (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(await readDrawingTemplate("thesis-a4-figure.json")),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-project-current",
    "cad://project/current",
    {
      title: "Current project",
      description: "Project metadata and server version (JSON)",
      mimeType: "application/json",
    },
    async (uri) => {
      const backend = await session.geometryEngine.getBackendStatus();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: jsonResourceBody({
              ...sceneGraph.getProjectMetadata(),
              version: SERVER_VERSION,
              geometryBackend: backend,
            }),
          },
        ],
      };
    },
  );

  server.registerResource(
    "cad-project-georef",
    "cad://project/georef",
    {
      title: "Project georeference",
      description: "CRS, origin, extent, and drawing scale metadata (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(sceneGraph.getGeoReference()),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-project-extent",
    "cad://project/extent",
    {
      title: "Project extent",
      description: "Active project extent for mapping and layout workflows (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody({
            extent: sceneGraph.getGeoReference().extent ?? null,
          }),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-entities-list",
    "cad://entities/list",
    {
      title: "Entities list",
      description: "All entities in the current scene (JSON array)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(sceneGraph.listEntities()),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-domain-sampling-points",
    "cad://domain/sampling_points",
    {
      title: "Sampling points",
      description: "Sampling point entities and attributes in the current scene (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(
            visibleEntities(session).filter(
              (entity) => entity.properties?.kind === "sampling_point",
            ),
          ),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-domain-profile-lines",
    "cad://domain/profile_lines",
    {
      title: "Profile lines",
      description: "Profile line entities used for section and transect work (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(
            visibleEntities(session).filter(
              (entity) => entity.properties?.kind === "profile_line",
            ),
          ),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-layers-list",
    "cad://layers/list",
    {
      title: "Layers list",
      description: "Layer definitions for the current scene (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody([...sceneGraph.listLayers()]),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-preview-current",
    "cad://preview/current",
    {
      title: "Current preview",
      description: "Current SVG preview for the active scene",
      mimeType: "image/svg+xml",
    },
    async (uri) => {
      const layerColors = new Map<string, string>();
      for (const layer of sceneGraph.listLayers()) {
        if (typeof layer.color === "string" && layer.color.trim().length > 0) {
          layerColors.set(layer.name, layer.color);
        }
      }
      const visualStyleParam = session.parametricEngine.getParameter("visual_style");
      const viewStandardParam = session.parametricEngine.getParameter("view_standard");
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "image/svg+xml",
            text: session.renderer.renderSvg(visibleEntities(session), {
              layerColors,
              visualStyle:
                typeof visualStyleParam?.value === "string"
                  ? visualStyleParam.value
                  : undefined,
              viewStandard:
                typeof viewStandardParam?.value === "string"
                  ? viewStandardParam.value
                  : undefined,
            }),
          },
        ],
      };
    },
  );

  server.registerResource(
    "cad-parametrics-variables",
    "cad://parametrics/variables",
    {
      title: "Parametric variables",
      description: "Named parameters driving the model (JSON object)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody({
            parameters: session.parametricEngine.listParameters(),
            constraints: session.constraintSolver.listConstraints(),
          }),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-history-undo-stack",
    "cad://history/undo_stack",
    {
      title: "Undo / redo stack depths",
      description: "Current undo and redo stack sizes (JSON)",
      mimeType: "application/json",
    },
    async (uri) => {
      const d = session.getUndoRedoDepths();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: jsonResourceBody({
              undo_depth: d.undo,
              redo_depth: d.redo,
            }),
          },
        ],
      };
    },
  );

  server.registerResource(
    "cad-blocks-library",
    "cad://blocks/library",
    {
      title: "Block library",
      description: "Static block catalog placeholder (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody({
            ...blocksLibraryPlaceholder,
            blocks: [
              ...blocksLibraryPlaceholder.blocks,
              ...session.organizationManager.listBlocks(),
            ],
          }),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-materials-library",
    "cad://materials/library",
    {
      title: "Materials library",
      description: "Static materials catalog placeholder (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(materialsLibraryPlaceholder),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-linetypes-list",
    "cad://linetypes/list",
    {
      title: "Linetypes",
      description: "Built-in line type definitions (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(linetypesLibrary),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-text-styles",
    "cad://styles/text",
    {
      title: "Text styles",
      description: "Built-in text styles (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(textStylesLibrary),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-dimension-styles",
    "cad://styles/dimension",
    {
      title: "Dimension styles",
      description: "Built-in dimension styles (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(dimensionStylesLibrary),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-standards-iso",
    "cad://standards/iso",
    {
      title: "ISO drafting guidance",
      description: "Starter ISO drafting rules (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(isoStandardResource),
        },
      ],
    }),
  );

  server.registerResource(
    "cad-standards-ansi",
    "cad://standards/ansi",
    {
      title: "ANSI drafting guidance",
      description: "Starter ANSI drafting rules (JSON)",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: jsonResourceBody(ansiStandardResource),
        },
      ],
    }),
  );
}
