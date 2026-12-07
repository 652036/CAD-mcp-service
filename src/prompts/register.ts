import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const opt = (desc: string) => z.string().optional().describe(desc);
type Args = Record<string, string | undefined>;
type PromptTuple = [
  name: string,
  title: string | undefined,
  description: string,
  argsSchema: Record<string, z.ZodOptional<z.ZodString>> | undefined,
  render: (a: Args) => string,
];

const PROMPTS: PromptTuple[] = [
  [
    "cad-session-intro",
    undefined,
    "Overview of cad-mcp-server capabilities, tool families, and MCP resources.",
    undefined,
    () => [
      "You are connected to cad-mcp-server, a full-featured CAD/GIS MCP service.\n",
      "Available capabilities include:",
      "- 2D drafting, layer management, editing (trim, extend, fillet, chamfer, mirror, offset, arrays), parametric constraints, blocks, groups, and transactions.",
      "- 3D solid modeling, boolean operations, features, topology queries, assemblies, and mass/interference analysis.",
      "- Engineering annotations (dimensions, text/mtext, leaders, tables, GD&T/weld/surface symbols), multi-view drawings, SVG/PNG previews, and PDF export.",
      "- File I/O for DXF, DWG (via LibreDWG), STEP, IGES, STL, OBJ, glTF, 3MF, SVG, and PDF underlays.",
      "- GIS & terrain workflows: CRS reprojection, GeoJSON/Shapefile/CSV (`import_csv_points`), GeoTIFF rasters, cut/fill & section analysis, and thesis map layouts.",
      "- Live AutoCAD COM bridge (`autocad_*`) on Windows.\n",
      "Inspect live session state with resources such as `cad://project/current`, `cad://entities/list`, `cad://layers/list`, `cad://preview/current`, and `cad://templates/list`.",
    ].join("\n"),
  ],
  [
    "design_part",
    "Design a mechanical part",
    "Guide the model through requirements, material choice, critical dimensions, and CAD-friendly modeling steps.",
    {
      requirements: opt("Functional requirements, environment, or standards (e.g. load, temperature)."),
      target_process: opt("Intended manufacturing process (e.g. CNC milling, 3D printing, sheet metal)."),
    },
    ({ requirements, target_process }) => [
      "You are assisting with mechanical part design in a CAD workflow connected to cad-mcp-server.",
      requirements ? `Requirements / constraints:\n${requirements}` : "Infer reasonable requirements if the user has not specified them; state assumptions clearly.",
      target_process ? `Target manufacturing process: ${target_process}` : "Discuss suitable manufacturing processes and how they affect geometry and tolerances.",
      "Deliver: (1) a concise concept, (2) main dimensions and tolerances to model, (3) layering/naming suggestions, (4) next MCP tool or resource steps (e.g. read cad://project/current, list entities).",
    ].join("\n\n"),
  ],
  [
    "generate_drawing",
    "Generate a 2D drawing from the model",
    "Produce drawing views, sheet layout, and annotation strategy from the current 3D or 2D scene.",
    {
      sheet_size: opt("Drawing sheet (e.g. A3, ANSI B)."),
      primary_views: opt("Requested views (e.g. front, top, section A-A)."),
    },
    ({ sheet_size, primary_views }) => [
      "You are preparing a 2D engineering drawing based on the active CAD scene (cad-mcp-server).\n",
      sheet_size ? `Target sheet: ${sheet_size}.` : "Choose an appropriate sheet size and justify briefly.",
      primary_views ? `Required views: ${primary_views}.\n` : "Propose orthographic views, sections, and detail views as needed.\n",
      "Include: title block fields to fill, scale per view, dimensioning scheme, datums, surface/finish notes, and ballooning if assemblies apply.",
      "Use resources cad://entities/list and cad://layers/list where helpful; for preview output remind to use the render_preview_svg tool when available.",
    ].join("\n"),
  ],
  [
    "dimension_drawing",
    "Dimension an existing drawing",
    "Plan complete, standards-aware dimensions and notes for the current drawing or layout.",
    {
      standard: opt("Dimensioning standard hint (e.g. ISO, ASME)."),
      focus: opt("Areas or features to emphasize (e.g. bores, weldments)."),
    },
    ({ standard, focus }) => [
      "You are dimensioning a CAD drawing in cad-mcp-server.\n",
      standard ? `Follow this dimensioning standard where applicable: ${standard}.` : "State which dimensioning standard you are applying (e.g. ISO or ASME) and stay consistent.",
      focus ? `Pay special attention to: ${focus}.\n` : "Cover all features needed for fabrication and inspection.\n",
      "Output: datum reference frame, size vs. location dimensions, tolerances (general and specific), hole callouts, threads, welds if relevant, and a short checklist the drafter can verify against the model.",
    ].join("\n"),
  ],
  [
    "create_assembly",
    "Create an assembly plan",
    "Plan component structure, mates, and assembly order from a parts list or current scene.",
    {
      parts_list: opt("Known parts, quantities, or purchased components."),
      target_behavior: opt("How the assembly should move or behave."),
    },
    ({ parts_list, target_behavior }) => [
      "You are planning a CAD assembly using cad-mcp-server.",
      parts_list ? `Known parts list:\n${parts_list}` : "Infer a practical part breakdown and state assumptions clearly.",
      target_behavior ? `Required behavior or motion:\n${target_behavior}` : "Describe fixed, moving, and flexible subassemblies if relevant.",
      "Output: (1) assembly tree, (2) reference datums/origins, (3) suggested mate strategy, (4) likely interference risks, (5) next MCP actions or resources to inspect.",
    ].join("\n\n"),
  ],
  [
    "optimize_design",
    "Optimize the current design",
    "Review the model for weight, manufacturability, maintainability, and simplification opportunities.",
    { objective: opt("Primary goal such as lower mass, lower cost, or higher stiffness.") },
    ({ objective }) => [
      "You are analyzing the active CAD design connected to cad-mcp-server.",
      objective ? `Primary optimization objective: ${objective}.` : "Balance performance, manufacturability, and modeling simplicity.",
      "Use current entities, layers, and drawing context where helpful.\nDeliver: bottlenecks, specific geometry changes, tradeoffs, and a short prioritized action list.",
    ].join("\n\n"),
  ],
  [
    "check_manufacturability",
    "Check manufacturability",
    "Review the design for process-specific manufacturing risks and documentation gaps.",
    {
      process: opt("Manufacturing process such as CNC, sheet metal, casting, or FDM."),
      material: opt("Target material or material family."),
    },
    ({ process, material }) => [
      "You are performing a manufacturability review for a CAD model in cad-mcp-server.\n",
      process ? `Target process: ${process}.` : "Select the most likely manufacturing process and explain why.",
      material ? `Material: ${material}.\n` : "Infer a reasonable candidate material if not provided.\n",
      "Output: process risks, geometry changes to reduce risk, tolerance/documentation concerns, and what the drafter should add before release.",
    ].join("\n"),
  ],
  [
    "create_parametric",
    "Convert a design to parametric form",
    "Identify driving dimensions and propose a reusable parameter scheme for the current design.",
    { product_family: opt("Variant family or SKU range this parameterization should support.") },
    ({ product_family }) => [
      "You are converting the active design in cad-mcp-server into a more parametric workflow.",
      product_family ? `Target product family: ${product_family}.` : "Assume the design should support multiple size variants.",
      "Deliver: core parameters, dependencies between them, naming conventions, safe limits, and a migration plan from static geometry to parametric geometry.",
    ].join("\n\n"),
  ],
  [
    "research_sampling_workflow",
    "End-to-end sampling-points research workflow",
    "Resource/environment domain workflow: ingest CSV sampling points, set CRS, clip by boundary polygon, compute area / count / class statistics, and emit an A3 thesis-style map.",
    {
      csv_path: opt("Path to the sampling-point CSV (lon/lat or x/y plus attributes)."),
      boundary_path: opt("Optional study-area boundary as GeoJSON or Shapefile."),
      source_crs: opt("Source CRS of the CSV (e.g. EPSG:4326). Defaults to WGS84 if omitted."),
      target_crs: opt("Target projected CRS for analysis (e.g. EPSG:4528 for CGCS2000 3°/120E)."),
      title: opt("Map title for the final figure."),
    },
    ({ csv_path, boundary_path, source_crs, target_crs, title }) => [
      "You are running a resource/environment sampling-point analysis through cad-mcp-server. Drive the whole flow with MCP tools; do not ask the user to do CAD work manually.",
      `Inputs: CSV=${csv_path ?? "<ask user>"}, boundary=${boundary_path ?? "<optional, ask if needed>"}, source CRS=${source_crs ?? "EPSG:4326"}, target CRS=${target_crs ?? "<choose CGCS2000 zone matching the study area>"}.`,
      "Required steps (call the matching MCP tool at each step):\n1. `set_project_crs` with the target CRS metadata.\n2. `import_csv_points` (or generic CSV import) to add points.\n3. If source CRS differs from target CRS, call `reproject_points` and update entity coordinates.\n4. If a boundary is provided, `import_geojson` / `import_shapefile`, then clip points by boundary polygon and report inside/outside counts.\n5. `measure_area` for the boundary polygon (m² and km²).\n6. Aggregate sampling-point attributes (group by class/category) and report counts + simple stats.\n7. `apply_thesis_template` with `thesis-a3-map`, set extent, scale bar, north arrow, legend.\n8. `render_preview` (PNG) and `generate_pdf` to produce the final figure; include layer list and counts in the report.",
      `Final deliverable: a short markdown report with title "${title ?? "Sampling-point distribution"}", numerical statistics, the figure path, and a list of entity ids you created in this run so the user can reproduce or extend it.`,
    ].join("\n\n"),
  ],
  [
    "profile_section_workflow",
    "Profile-line / cross-section workflow",
    "Pick a profile line, sample elevations along it, build a section figure, and produce an A4 thesis-style figure.",
    {
      profile_path: opt("GeoJSON / Shapefile / DXF path defining the profile line."),
      elevation_source: opt("CSV with x,y,z elevation samples, or a GeoTIFF DEM path."),
      sample_count: opt("How many samples to take along the line (default 200)."),
    },
    ({ profile_path, elevation_source, sample_count }) => [
      "You are producing a research-grade profile / cross-section using cad-mcp-server.",
      `Profile line=${profile_path ?? "<ask user>"}, elevation source=${elevation_source ?? "<ask user>"}, samples=${sample_count ?? "200"}.`,
      "Steps:\n1. Import the profile line as a polyline entity (use `import_geojson` / `import_shapefile` / `import_dxf` as appropriate).\n2. Load the elevation source: CSV via `import_csv_points`, or GeoTIFF via `attach_raster_layer` + `render_raster_layer_png` for visual context.\n3. Call `compute_section_area` / terrain helpers to sample elevations along the profile at the requested density.\n4. Compute total length (`get_curve_length`), elevation range, slope statistics.\n5. Build a 2D section figure: polyline of (chainage, elevation) on an A4 layout via `apply_thesis_template` with `thesis-a4-figure`.\n6. Add labelled vertical exaggeration, scale bar, north arrow on the inset map, and a small legend.\n7. Export PNG + PDF with `render_preview` / `generate_pdf` and report key numbers.",
      "Deliverable: figure path(s), profile length (m), min/max/mean elevation, mean slope, and a short paragraph the user can paste into a thesis chapter.",
    ].join("\n\n"),
  ],
  [
    "cut_fill_report",
    "Cut/fill volume estimation report",
    "Estimate simplified cut/fill between an existing-surface DEM and a design-surface DEM (or a flat target elevation) within a boundary, and produce a short report.",
    {
      existing_surface: opt("Existing surface: GeoTIFF DEM path or CSV grid."),
      design_surface: opt("Design surface: GeoTIFF DEM path, CSV grid, or a flat target elevation as a number."),
      boundary_path: opt("Boundary polygon (GeoJSON or Shapefile) limiting the calculation area."),
      grid_size: opt("Grid cell size in metres for the simplified estimate (default 5)."),
    },
    ({ existing_surface, design_surface, boundary_path, grid_size }) => [
      "You are producing a simplified cut/fill estimate via cad-mcp-server. State up front that the result is a research-grade approximation, not a survey-grade engineering volume.",
      `Existing surface=${existing_surface ?? "<ask user>"}, design surface=${design_surface ?? "<ask user>"}, boundary=${boundary_path ?? "<ask user>"}, grid=${grid_size ?? "5m"}.`,
      "Steps:\n1. Load the boundary polygon (`import_geojson` / `import_shapefile`). Compute its area with `measure_area`.\n2. Load the existing surface. If it is a GeoTIFF, `attach_raster_layer` first and use it as a basemap; sample elevations at the grid centres.\n3. Load the design surface (DEM or constant elevation).\n4. Call `compute_cut_fill_volume` (or `compute_grid_surface_volume`) with the requested cell size, restricted to the boundary.\n5. Report total cut volume, fill volume, net volume, and the assumed cell size.\n6. Render an A3 figure with both surfaces colour-banded and the boundary outlined.",
      "Deliverable: short markdown report with the four volumes, area, cell size, figure paths, and an explicit caveat about the approximation.",
    ].join("\n\n"),
  ],
  [
    "georeferenced_basemap_setup",
    "Set up a georeferenced basemap from a GeoTIFF",
    "Walk through attaching a GeoTIFF as a raster basemap, aligning it with the project CRS, and overlaying vector layers on top.",
    {
      geotiff_path: opt("Path to the GeoTIFF basemap."),
      target_crs: opt("CRS the rest of the project should use (e.g. EPSG:3857 for tile alignment)."),
    },
    ({ geotiff_path, target_crs }) => [
      "You are configuring a raster basemap and a matching project CRS in cad-mcp-server.",
      `GeoTIFF=${geotiff_path ?? "<ask user>"}, target CRS=${target_crs ?? "<ask user, default EPSG:4326 if WGS84 imagery>"}.`,
      "Steps:\n1. `import_geotiff_metadata` to inspect the file's bbox, origin, resolution, and embedded CRS.\n2. If the GeoTIFF CRS differs from the requested project CRS, call `reproject_point` on the bbox corners to confirm overlap with the working area; if drastically different, advise the user to reproject the raster offline (gdalwarp).\n3. `attach_raster_layer` to bind it to the session. Note the assigned id.\n4. `set_project_crs` and `set_map_extent` so vector layers align with the raster.\n5. `render_raster_layer_png` to verify the basemap renders.\n6. Suggest concrete vector tools the user can run next (e.g. `import_csv_points`, `import_geojson`).",
      "Deliverable: confirmed raster id, project CRS, map extent, basemap PNG path, and an annotated step list for the next analysis stage.",
    ].join("\n\n"),
  ],
  [
    "dwg_dxf_round_trip",
    "DWG/DXF round-trip check",
    "Verify that a DWG file can be imported via LibreDWG, edited, and exported back without losing layers or core entities.",
    {
      dwg_path: opt("Path to the source DWG."),
      export_path: opt("Where to write the round-tripped DWG (defaults to *_roundtrip.dwg)."),
    },
    ({ dwg_path, export_path }) => [
      "You are validating DWG round-trip support in cad-mcp-server (LibreDWG-backed).",
      `Source=${dwg_path ?? "<ask user>"}, export target=${export_path ?? "<auto>"}.`,
      "Steps:\n1. `dwg_tools_status` first; if not available, instruct the user how to install LibreDWG and stop.\n2. `import_dwg` with the source path. Capture warnings and skipped entity types.\n3. `list_layers` and `list_entities` (with a small kind filter) to confirm core data survived.\n4. Apply a single benign edit (e.g. `create_layer` with a marker name) so the round-trip is observable.\n5. `export_dwg` to the target path.\n6. Re-`import_dwg` the exported file in a fresh session and compare layer / entity counts.",
      "Deliverable: source counts vs round-tripped counts, list of skipped types, list of warnings, and a verdict: lossless / lossy-but-acceptable / broken.",
    ].join("\n\n"),
  ],
];

export function registerPrompts(server: McpServer): void {
  const msg = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });
  for (const [name, title, description, argsSchema, render] of PROMPTS) {
    if (argsSchema) server.registerPrompt(name, { title, description, argsSchema }, async (args) => msg(render(args as Args)));
    else server.registerPrompt(name, { description }, async () => msg(render({})));
  }
}
