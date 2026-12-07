import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import sharp from "sharp";

const REPO_ROOT = process.cwd();
const ASSETS_ROOT = path.resolve(REPO_ROOT, "..");
const OUT_DIR = path.join(REPO_ROOT, "tmp", "real-project-e2e");

class McpStdioClient {
  constructor() {
    this.proc = spawn(process.execPath, [path.join(REPO_ROOT, "dist", "index.js")], {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.buf = "";
    this.stderr = "";
    this.nextId = 1;
    this.pending = new Map();
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
            else resolve(msg.result);
          }
        } catch {
          // ignore non-json
        }
      }
    });
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (d) => (this.stderr += d));
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async init() {
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "real-project-e2e", version: "1.0.0" },
    });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }

  async call(name, args = {}) {
    const t0 = performance.now();
    const res = await this.request("tools/call", { name, arguments: args });
    const ms = performance.now() - t0;
    const text = res.content?.find((c) => c.type === "text")?.text ?? "{}";
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    return { parsed, raw: res, ms };
  }

  close() {
    this.proc.kill();
  }
}

async function countNonWhitePixels(pngBase64) {
  const buf = Buffer.from(pngBase64, "base64");
  const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  let nonWhite = 0;
  for (let i = 0; i < data.length; i += ch) {
    if (data[i] < 250 || data[i + 1] < 250 || data[i + 2] < 250) nonWhite++;
  }
  return { nonWhite, total: info.width * info.height, width: info.width, height: info.height };
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const client = new McpStdioClient();
  await client.init();

  const report = {
    dxfProjects: [],
    stepProjects: [],
    roundTripProject: null,
    stderr: "",
  };

  // =========================================================================
  // PART 1: ALL 6 REAL INDUSTRIAL DXF DRAWINGS
  // =========================================================================
  const dxfFiles = [
    "SKF-FY20TF.dxf",
    "HIWIN-HGH25CA-HGR25R.dxf",
    "Office-ICT-Cabling-Level-02.dxf",
    "Pump-Body-CBY-02-01-Redraw.dxf",
    "Reference-Floor-Plan.dxf",
    "Reference-Floor-Plan-AutoCAD.dxf",
  ];

  console.log("=== PART 1: REAL INDUSTRIAL DXF PROJECTS ===");
  for (const filename of dxfFiles) {
    const fullPath = path.join(ASSETS_ROOT, filename);
    const stat = await fs.stat(fullPath);
    await client.call("new_project", { name: filename.replace(/\.dxf$/i, "") });

    const imp = await client.call("import_dxf", { path: fullPath });
    const layersRes = await client.call("list_layers", {});
    const layers = layersRes.parsed.data?.layers ?? [];
    const firstNonZeroLayer = layers.find((l) => l.name !== "0")?.name ?? "0";

    const byLayer = await client.call("find_entities_by_layer", { layer_name: firstNonZeroLayer });
    const bbRes = await client.call("get_bounding_box", {});
    const bb = bbRes.parsed.data?.bbox;

    let regionHits = 0;
    let regionMs = 0;
    if (bb) {
      const midX = (bb.minX + bb.maxX) / 2;
      const midY = (bb.minY + bb.maxY) / 2;
      const spanX = (bb.maxX - bb.minX) * 0.25;
      const spanY = (bb.maxY - bb.minY) * 0.25;
      const reg = await client.call("find_entities_in_region", {
        x1: midX - spanX,
        y1: midY - spanY,
        x2: midX + spanX,
        y2: midY + spanY,
      });
      regionHits = reg.parsed.data?.count ?? 0;
      regionMs = reg.ms;
    }

    // Transaction + Undo stress check on real drawing
    const countBefore = (await client.call("list_entities", {})).parsed.data?.count ?? 0;
    const tx0 = performance.now();
    await client.call("begin_transaction", {});
    await client.call("push_undo_checkpoint", {});
    await client.call("create_circle", { center: { x: 0, y: 0 }, radius: 10 });
    await client.call("rollback_transaction", {});
    const txMs = performance.now() - tx0;
    const countAfter = (await client.call("list_entities", {})).parsed.data?.count ?? 0;

    // SVG & PNG Preview
    const svgRes = await client.call("render_preview_svg", {});
    const svgStr = svgRes.parsed.data?.svg ?? "";
    const pngRes = await client.call("render_preview", { width: 800, height: 600 });
    const pngB64 = pngRes.parsed.data?.mimeType === "image/png" ? pngRes.parsed.data?.imageBase64 : null;
    const pxStats = pngB64 ? await countNonWhitePixels(pngB64) : { nonWhite: 0, total: 0 };
    if (pngB64) {
      await fs.writeFile(path.join(OUT_DIR, `${filename}.png`), Buffer.from(pngB64, "base64"));
    }

    // DXF roundtrip export to disk
    const outDxf = path.join(OUT_DIR, `roundtrip-${filename}`);
    const expDxf = await client.call("export_dxf", { path: outDxf });
    const outDxfStat = await fs.stat(outDxf);

    // PDF export for first two drawings
    let pdfOk = null;
    if (filename === "SKF-FY20TF.dxf" || filename === "Pump-Body-CBY-02-01-Redraw.dxf") {
      const drw = await client.call("create_drawing", { name: filename, sheet_size: "A3" });
      const pdfRes = await client.call("generate_pdf", { drawing_id: drw.parsed.data.drawing.id, paper_size: "A3" });
      const pdfBuf = Buffer.from(pdfRes.parsed.data.pdf_base64, "base64");
      await fs.writeFile(path.join(OUT_DIR, `${filename}.pdf`), pdfBuf);
      const txt = pdfBuf.toString("latin1");
      const sx = Number(txt.match(/startxref\n(\d+)\n%%EOF/)?.[1] ?? -1);
      pdfOk = sx > 0 && pdfBuf.subarray(sx, sx + 5).toString("latin1") === "xref\n";
    }

    // Save & reload cross-check on largest drawing
    if (filename === "Reference-Floor-Plan-AutoCAD.dxf") {
      const projPath = path.join(OUT_DIR, "floor-plan.cad.json");
      const saveRes = await client.call("save_project", { path: projPath });
      const client2 = new McpStdioClient();
      await client2.init();
      const loadRes = await client2.call("load_project", { path: projPath });
      const reloadCount = (await client2.call("list_entities", {})).parsed.data?.count ?? 0;
      const reloadLayers = (await client2.call("list_layers", {})).parsed.data?.layers?.length ?? 0;
      client2.close();
      report.roundTripProject = {
        file: filename,
        saveMs: Number(saveRes.ms.toFixed(1)),
        loadMs: Number(loadRes.ms.toFixed(1)),
        origEntities: countBefore,
        reloadedEntities: reloadCount,
        origLayers: layers.length,
        reloadedLayers: reloadLayers,
        exactMatch: reloadCount === countBefore && reloadLayers === layers.length,
      };
    }

    const entry = {
      file: filename,
      sizeKB: Number((stat.size / 1024).toFixed(1)),
      importOk: imp.parsed.success === true,
      importMs: Number(imp.ms.toFixed(1)),
      entities: countBefore,
      layers: layers.length,
      textCount: imp.parsed.data?.imported?.text ?? 0,
      layerQueryMs: Number(byLayer.ms.toFixed(2)),
      layerHits: byLayer.parsed.data?.count ?? 0,
      regionQueryMs: Number(regionMs.toFixed(2)),
      regionHits,
      txRollbackMs: Number(txMs.toFixed(2)),
      txExactRollback: countBefore === countAfter,
      svgLen: svgStr.length,
      pngNonWhitePx: pxStats.nonWhite,
      pngRenderMs: Number(pngRes.ms.toFixed(1)),
      exportDxfOk: expDxf.parsed.success === true,
      exportDxfMs: Number(expDxf.ms.toFixed(1)),
      exportDxfKB: Number((outDxfStat.size / 1024).toFixed(1)),
      pdfXrefValid: pdfOk,
    };
    report.dxfProjects.push(entry);
    console.log(
      `  [DXF] ${filename.padEnd(34)} | ${String(entry.entities).padStart(4)} ents, ${String(entry.layers).padStart(2)} layers | imp ${entry.importMs}ms | layerQ ${entry.layerQueryMs}ms | regionQ ${entry.regionQueryMs}ms | tx ${entry.txRollbackMs}ms | PNG ${entry.pngNonWhitePx}px | expDXF ${entry.exportDxfMs}ms`
    );
  }

  // =========================================================================
  // PART 2: REAL INDUSTRIAL 3D STEP MODELS (1.84 MB - 4.56 MB)
  // =========================================================================
  console.log("\n=== PART 2: REAL INDUSTRIAL 3D STEP MODELS ===");
  const backend = await client.call("geometry_backend_status", {});
  console.log(`  3D Backend: ${JSON.stringify(backend.parsed.data)} (${backend.ms.toFixed(0)}ms)`);

  const stepFiles = [
    "Parallel-Jaw-Gripper.step",
    "Curved-Arm-Claw.step",
    "Five-Finger-Robot-Claw.step",
  ];

  for (const filename of stepFiles) {
    const fullPath = path.join(ASSETS_ROOT, filename);
    const stat = await fs.stat(fullPath);
    await client.call("new_project", { name: filename.replace(/\.step$/i, "") });

    const imp = await client.call("import_step", { path: fullPath });
    const ids = imp.parsed.entity_ids ?? [];
    const firstId = ids[0];

    let vol = null, area = null, massKg = null, faces = 0, edges = 0, stlKB = 0, gltfKB = 0, mfKB = 0, mfZipOk = false;
    let stlMs = 0, gltfMs = 0, mfMs = 0, pngPx = 0;
    if (firstId) {
      const vRes = await client.call("measure_volume", { solid_id: firstId });
      vol = vRes.parsed.data?.value ?? vRes.parsed.data?.volume ?? null;
      const aRes = await client.call("measure_surface_area", { solid_id: firstId });
      area = aRes.parsed.data?.value ?? aRes.parsed.data?.surface_area ?? null;
      await client.call("set_material", { solid_id: firstId, material_name: "aluminum_6061" });
      const mRes = await client.call("get_mass_properties", { solid_id: firstId });
      massKg = mRes.parsed.data?.mass ?? mRes.parsed.data?.mass_kg ?? null;
      const topo = await client.call("get_topology", { solid_id: firstId });
      faces = topo.parsed.data?.faces?.length ?? 0;
      edges = topo.parsed.data?.edges?.length ?? 0;

      // Export STL, glTF, 3MF on first model (Parallel-Jaw-Gripper) & preview on all
      const preview = await client.call("render_preview", { view: "isometric", width: 640, height: 480 });
      const stepPng = preview.parsed.data?.mimeType === "image/png" ? preview.parsed.data?.imageBase64 : null;
      if (stepPng) {
        pngPx = (await countNonWhitePixels(stepPng)).nonWhite;
        await fs.writeFile(path.join(OUT_DIR, `${filename}.png`), Buffer.from(stepPng, "base64"));
      }

      if (filename === "Parallel-Jaw-Gripper.step") {
        const stlOut = path.join(OUT_DIR, "gripper.stl");
        const stlRes = await client.call("export_stl", { path: stlOut });
        stlMs = stlRes.ms;
        stlKB = (await fs.stat(stlOut)).size / 1024;

        const gltfOut = path.join(OUT_DIR, "gripper.gltf");
        const gltfRes = await client.call("export_gltf", { path: gltfOut });
        gltfMs = gltfRes.ms;
        gltfKB = (await fs.stat(gltfOut)).size / 1024;

        const mfOut = path.join(OUT_DIR, "gripper.3mf");
        const mfRes = await client.call("export_3mf", { path: mfOut });
        mfMs = mfRes.ms;
        const mfBuf = await fs.readFile(mfOut);
        mfKB = mfBuf.length / 1024;
        mfZipOk = mfBuf[0] === 0x50 && mfBuf[1] === 0x4b;
      }
    }

    const entry = {
      file: filename,
      sizeMB: Number((stat.size / (1024 * 1024)).toFixed(2)),
      importOk: imp.parsed.success === true,
      error: imp.parsed.error ?? null,
      importMs: Number(imp.ms.toFixed(0)),
      solidsImported: ids.length,
      volumeMm3: vol !== null ? Number(vol.toFixed(2)) : null,
      surfaceAreaMm2: area !== null ? Number(area.toFixed(2)) : null,
      massAl6061Kg: massKg !== null ? Number(massKg.toFixed(4)) : null,
      faces,
      edges,
      isometricPngNonWhitePx: pngPx,
      ...(filename === "Parallel-Jaw-Gripper.step"
        ? {
            stlKB: Number(stlKB.toFixed(1)),
            stlMs: Number(stlMs.toFixed(0)),
            gltfKB: Number(gltfKB.toFixed(1)),
            gltfMs: Number(gltfMs.toFixed(0)),
            threemfKB: Number(mfKB.toFixed(1)),
            threemfMs: Number(mfMs.toFixed(0)),
            threemfZipValid: mfZipOk,
          }
        : {}),
    };
    report.stepProjects.push(entry);
    console.log(
      `  [STEP] ${filename.padEnd(28)} (${entry.sizeMB} MB) | ok=${entry.importOk} | imp ${entry.importMs}ms | solids=${entry.solidsImported} | V=${entry.volumeMm3} mm3 | faces=${entry.faces} | isoPNG=${entry.isometricPngNonWhitePx}px`
    );
  }

  report.stderr = client.stderr;
  client.close();

  await fs.writeFile(path.join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));
  console.log("\n=== CROSS-PROCESS PROJECT ROUNDTRIP ===");
  console.log(JSON.stringify(report.roundTripProject, null, 2));
  console.log("\nSTDERR:", report.stderr || "(empty)");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
