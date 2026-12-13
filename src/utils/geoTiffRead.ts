import { open, type FileHandle } from "node:fs/promises";
import { GeoTIFF, type GeoTIFFImage } from "geotiff";

const MAX_SOURCE_BYTES = 128 * 1024 * 1024;
const defaultPreviewReadLimits = {
  encodedBytes: MAX_SOURCE_BYTES,
  decodedBytes: MAX_SOURCE_BYTES,
  blockReads: 16_384,
};

type Source = Parameters<typeof GeoTIFF.fromSource>[0];
type Slice = Parameters<Source["fetchSlice"]>[0];
type SourceBudget = { readonly fileSize: number; readonly remainingBytes: number };

class GeoTiffFileSource implements Source {
  #remainingBytes = MAX_SOURCE_BYTES;

  constructor(private readonly file: FileHandle, readonly fileSize: number) {}

  get remainingBytes(): number {
    return this.#remainingBytes;
  }

  async fetch(slices: Slice[], signal?: AbortSignal): Promise<ArrayBuffer[]> {
    return Promise.all(slices.map(async (slice) => (await this.fetchSlice(slice, signal)).data));
  }

  async fetchSlice({ offset, length }: Slice, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.fileSize ||
        !Number.isSafeInteger(length) || length < 0) {
      throw new Error("Invalid GeoTIFF file read range.");
    }
    // GeoTIFF probes a full header or directory slice even for short files.
    const readable = Math.min(length, this.fileSize - offset);
    if (readable > this.#remainingBytes) {
      throw new Error("GeoTIFF exceeds the 128 MiB file read limit.");
    }
    this.#remainingBytes -= readable;
    const bytes = new Uint8Array(readable);
    let position = 0;
    while (position < readable) {
      const { bytesRead } = await this.file.read(bytes, position, readable - position, offset + position);
      if (bytesRead === 0) throw new Error("GeoTIFF file ended during a read.");
      position += bytesRead;
    }
    return { offset, length: readable, data: bytes.buffer };
  }

  close(): Promise<void> {
    return this.file.close();
  }
}

export async function withGeoTiffImage<T>(
  filePath: string,
  callback: (image: GeoTIFFImage, source: SourceBudget) => Promise<T> | T,
): Promise<T> {
  const file = await open(filePath, "r");
  try {
    const stats = await file.stat();
    if (!stats.isFile() || !Number.isSafeInteger(stats.size)) {
      throw new Error("GeoTIFF source must be a regular file with a supported size.");
    }
    const tiffSource = new GeoTiffFileSource(file, stats.size);
    const tiff = await GeoTIFF.fromSource(tiffSource);
    return await callback(await tiff.getImage(), tiffSource);
  } finally {
    await file.close();
  }
}

export async function validateGeoTiffPreviewRead(
  image: GeoTIFFImage,
  source: SourceBudget,
  limits = defaultPreviewReadLimits,
): Promise<number[]> {
  const width = image.getWidth();
  const height = image.getHeight();
  const blockWidth = image.getTileWidth();
  const blockHeight = image.getTileHeight();
  const sampleCount = image.getSamplesPerPixel();
  if (![width, height, blockWidth, blockHeight, sampleCount].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error("Invalid GeoTIFF dimensions or sample count.");
  }

  const samples = sampleCount >= 3 ? [0, 1, 2] : [0];
  const columns = Math.ceil(width / blockWidth);
  const rows = Math.ceil(height / blockHeight);
  if (columns > Math.floor(limits.blockReads / rows / samples.length)) {
    throw new Error("GeoTIFF preview exceeds the source block work limit. Use a cropped or downsampled GeoTIFF.");
  }
  const blockCount = columns * rows;

  // GeoTIFF materializes the full native window before resampling. Its block
  // reads run concurrently across this window, including padding on tiled edges.
  const separatePlanes = image.planarConfiguration === 2;
  const windowPixelBytes = samples.reduce(
    (total, sample) => total + image.getArrayForSample(sample, 0).BYTES_PER_ELEMENT, 0,
  );
  const storagePixelBytes = separatePlanes
    ? samples.reduce((total, sample) => total + image.getSampleByteSize(sample), 0)
    : image.getBytesPerPixel();
  const normalizedPixelBytes = image.getBitsPerSample() % 8 !== 0
    ? image.getArrayForSample(0, 0).BYTES_PER_ELEMENT * (separatePlanes ? samples.length : sampleCount)
    : 0;
  const decodedBlockPixelBytes = storagePixelBytes + normalizedPixelBytes;
  if (!Number.isSafeInteger(decodedBlockPixelBytes) || decodedBlockPixelBytes <= 0) {
    throw new Error("Invalid GeoTIFF sample size.");
  }
  const decodedLimitError = "GeoTIFF preview exceeds the decoded source window limit. Use a cropped or downsampled GeoTIFF.";
  if (width > Math.floor(limits.decodedBytes / height / windowPixelBytes)) {
    throw new Error(decodedLimitError);
  }
  const remainingDecodedBytes = limits.decodedBytes - width * height * windowPixelBytes;
  const paddedHeight = image.isTiled ? rows * blockHeight : height;
  if (blockWidth > Math.floor(remainingDecodedBytes / columns / paddedHeight / decodedBlockPixelBytes)) {
    throw new Error(decodedLimitError);
  }

  // Chunky blocks are shared by the selected bands. Planar-separated TIFFs
  // store a complete grid of blocks for each band.
  const offsets = image.isTiled ? "TileOffsets" : "StripOffsets";
  const byteCounts = image.isTiled ? "TileByteCounts" : "StripByteCounts";
  const [offsetTable, byteCountTable] = await Promise.all([
    image.fileDirectory.loadValue(offsets),
    image.fileDirectory.loadValue(byteCounts),
  ]);
  let encodedBytes = 0;
  for (const plane of separatePlanes ? samples : [0]) {
    for (let block = 0; block < blockCount; block++) {
      const index = plane * blockCount + block;
      const offset = Number(offsetTable?.[index]);
      const length = Number(byteCountTable?.[index]);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 ||
          (length > 0 && length > source.fileSize - offset)) {
        throw new Error("Invalid GeoTIFF source block range.");
      }
      encodedBytes += length;
      if (encodedBytes > limits.encodedBytes || encodedBytes > source.remainingBytes) {
        throw new Error("GeoTIFF preview exceeds the encoded source window limit. Use a cropped or downsampled GeoTIFF.");
      }
    }
  }

  return samples;
}
