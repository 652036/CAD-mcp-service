import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import proj4 from "proj4";
import type { GeoReferenceMetadata } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { toolError } from "../utils/common.js";
import { normalizeProjectCrs, normalizeProjectExtent, normalizeProjectOrigin, transformBetweenLocalAndWorld } from "../utils/crs.js";
import { mcpJson } from "./mcpJson.js";

// Pre-register CGCS2000 (4490/4479), Web Mercator (3857), and 3-degree Gauss-Kruger
// zones 25..45 with zone prefix (EPSG:4513..4533) and without zone prefix (EPSG:4534..4554).
const cgcs2000Zones = (baseEpsg: number, withZonePrefix: boolean): Array<[string, string]> =>
  Array.from({ length: 21 }, (_, i) => {
    const zone = 25 + i;
    const x0 = withZonePrefix ? zone * 1_000_000 + 500_000 : 500_000;
    return [`EPSG:${baseEpsg + i}`, `+proj=tmerc +lat_0=0 +lon_0=${zone * 3} +k=1 +x_0=${x0} +y_0=0 +ellps=GRS80 +units=m +no_defs +type=crs`];
  });

proj4.defs([
  ["EPSG:4490", "+proj=longlat +ellps=GRS80 +no_defs +type=crs"],
  ["EPSG:4479", "+proj=geocent +ellps=GRS80 +units=m +no_defs +type=crs"],
  ["EPSG:3857", "+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs +type=crs"],
  ...cgcs2000Zones(4513, true),
  ...cgcs2000Zones(4534, false),
]);

const createPoint3dSchema = (desc: string) => z.object({ x: z.number(), y: z.number(), z: z.number().optional() }).describe(desc);

function createReprojector(from: string, to: string) {
  let converter: proj4.Converter | undefined;
  return (point: { x: number; y: number; z?: number }) => {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || (point.z !== undefined && !Number.isFinite(point.z))) {
      throw new Error("Input coordinates must be finite numbers");
    }
    const input = point.z !== undefined ? [point.x, point.y, point.z] : [point.x, point.y];
    const result = (converter ??= proj4(from, to)).forward(input);
    const [x, y] = result;
    const zVal = result.length >= 3 && result[2] !== undefined ? result[2] : point.z;
    if (!Number.isFinite(x) || !Number.isFinite(y) || (zVal !== undefined && !Number.isFinite(zVal))) {
      throw new Error(`Reprojection from ${from} to ${to} produced non-finite coordinates for (${point.x}, ${point.y}${point.z !== undefined ? `, ${point.z}` : ""})`);
    }
    return { x, y, z: zVal };
  };
}

function normalizeCrsKey(input: string): string {
  const t = input.trim();
  if (/^\d+$/.test(t)) return `EPSG:${t}`;
  return t.toUpperCase().startsWith("EPSG:") ? `EPSG:${t.slice(5).trim()}` : t;
}

function isCrsDefinitionKey(code: string): boolean {
  if (code.startsWith("EPSG:")) return /^EPSG:[1-9][0-9]{0,8}$/.test(code);
  return /^[a-z][a-z0-9_-]{0,31}:[a-z0-9][a-z0-9_.-]{0,63}$/i.test(code);
}

export const GIS_TOOL_NAMES = [
  "set_project_crs", "get_project_crs", "set_map_extent", "set_drawing_scale",
  "transform_coords", "reproject_point", "reproject_points", "register_crs_definition", "list_known_crs",
] as const;

export function registerGisTools(server: McpServer, session: CadSession): void {
  const reg = <T extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: T,
    fn: (args: z.infer<z.ZodObject<T>>) => unknown,
  ) => {
    server.registerTool(name, { description, inputSchema: inputSchema as z.ZodRawShape }, async (args) => {
      try { return mcpJson({ success: true, data: fn(args as unknown as z.infer<z.ZodObject<T>>) }); } catch (err) { return toolError(err); }
    });
  };

  const patchGeo = (fn: (cur: GeoReferenceMetadata) => GeoReferenceMetadata) => {
    session.sceneGraph.setGeoReference(fn(session.sceneGraph.getGeoReference()));
    return session.sceneGraph.getGeoReference();
  };

  reg(
    "set_project_crs",
    "Set project CRS and optional origin metadata for resource/environment mapping workflows.",
    {
      code: z.string().optional().describe("CRS code (e.g., EPSG:4326 or EPSG:4527)."),
      name: z.string().optional().describe("Human-readable CRS name."),
      wkt: z.string().optional().describe("Optional Well-Known Text (WKT) CRS definition."),
      units: z.string().optional().describe("CRS coordinate units (e.g., m, deg)."),
      origin: createPoint3dSchema("Optional world origin ({x, y, z?}) corresponding to local (0, 0).").optional(),
    },
    (args) => patchGeo((cur) => ({ ...cur, crs: normalizeProjectCrs(args), origin: args.origin ? normalizeProjectOrigin(args.origin) : cur.origin })),
  );

  reg("get_project_crs", "Return current project georeferencing metadata.", {}, () => session.sceneGraph.getGeoReference());

  reg(
    "set_map_extent",
    "Set the current map extent used for paper layout, grids, and exports.",
    {
      minX: z.number().describe("Minimum X bound of the map extent."),
      minY: z.number().describe("Minimum Y bound of the map extent."),
      maxX: z.number().describe("Maximum X bound of the map extent."),
      maxY: z.number().describe("Maximum Y bound of the map extent."),
    },
    (args) => patchGeo((cur) => ({ ...cur, extent: normalizeProjectExtent(args) })),
  );

  reg(
    "set_drawing_scale",
    "Set a drawing scale factor between local drawing units and world coordinates.",
    { scale: z.number().positive().describe("Positive scale factor between local drawing units and world coordinates.") },
    (args) => patchGeo((cur) => ({ ...cur, drawingScale: args.scale })),
  );

  reg(
    "transform_coords",
    "Transform coordinates between local drawing space and world space using project origin and drawing scale.",
    {
      point: createPoint3dSchema("Input 2D/3D point ({x, y, z?}) to transform."),
      direction: z.enum(["local_to_world", "world_to_local"]).describe("Transform direction: local_to_world or world_to_local."),
    },
    (args) => {
      const georef = session.sceneGraph.getGeoReference();
      return { point: transformBetweenLocalAndWorld(args.point, georef, args.direction), georef };
    },
  );

  reg(
    "reproject_point",
    "Reproject a single point between two CRSes using proj4. `from`/`to` accept EPSG codes (e.g. 'EPSG:4326', '4326') or full proj4 strings. Common CN CRSes (EPSG:4326/3857/4479/4490/4513-4554) are pre-registered.",
    {
      from: z.string().min(1).describe("Source CRS code (e.g., EPSG:4326) or proj4 definition string."),
      to: z.string().min(1).describe("Target CRS code (e.g., EPSG:3857) or proj4 definition string."),
      point: createPoint3dSchema("Input point ({x, y, z?}) in the source CRS."),
    },
    (args) => {
      const from = normalizeCrsKey(args.from), to = normalizeCrsKey(args.to);
      return { point: createReprojector(from, to)(args.point), from, to };
    },
  );

  reg(
    "reproject_points",
    "Reproject many points between two CRSes in one call. Same `from`/`to` semantics as reproject_point.",
    {
      from: z.string().min(1).describe("Source CRS code (e.g., EPSG:4326) or proj4 definition string."),
      to: z.string().min(1).describe("Target CRS code (e.g., EPSG:3857) or proj4 definition string."),
      points: z.array(createPoint3dSchema("Input point ({x, y, z?}) in the source CRS.")).min(1).describe("Non-empty list of points ({x, y, z?}) to reproject."),
    },
    (args) => {
      const from = normalizeCrsKey(args.from), to = normalizeCrsKey(args.to);
      const points = args.points.map(createReprojector(from, to));
      return { points, count: points.length, from, to };
    },
  );

  reg(
    "register_crs_definition",
    "Register a CRS definition with proj4 for later reprojection. `code` can be an EPSG number or a qualified identifier such as 'EPSG:4548' or 'CUSTOM:LOCAL_GRID'. `definition` is a proj4 string.",
    {
      code: z.string().min(1).describe("CRS identifier (EPSG number/code or qualified key like CUSTOM:LOCAL_GRID)."),
      definition: z.string().min(1).describe("proj4 definition string for the CRS."),
    },
    (args) => {
      const code = normalizeCrsKey(args.code);
      if (!isCrsDefinitionKey(code)) {
        throw new Error("CRS code must be a positive EPSG number or a qualified identifier such as CUSTOM:LOCAL_GRID.");
      }
      proj4.defs(code, args.definition);
      return { code, definition: args.definition };
    },
  );

  reg(
    "list_known_crs",
    "List CRS codes currently registered with proj4 in this session (pre-registered defaults plus any added via register_crs_definition).",
    {},
    () => {
      const defs = (proj4 as unknown as { defs: Record<string, unknown> }).defs;
      const codes = Object.keys(defs).filter((k) => k !== "self");
      return { codes, count: codes.length };
    },
  );
}
