import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { SUPPLIER_HEADERS } from "../reconcile/supplier-reconcile.mjs";

export const FIXTURE_ROWS = 300_000;
export const MULTILINE_COUNT = 600;
export const MULTILINE_START = 250;
export const MULTILINE_STEP = 500;
export const ANOMALY_INDEX = 7;
export const ANOMALY_LINE = 8;
export const LARGE_INDICES = [180_000, 270_000];
export const LARGE_REMARK_BYTES = 3_000_000;
export const TAIL_START = 150_001;
export const EXPECTED_PHYSICAL_LINE_BREAKS = 300_601;

export const MULTILINE_INDICES = Array.from(
  { length: MULTILINE_COUNT },
  (_, offset) => MULTILINE_START + offset * MULTILINE_STEP,
);

const multilineIndexSet = new Set(MULTILINE_INDICES);
const largeIndexSet = new Set(LARGE_INDICES);

export function padIndex(index, width = 7) {
  return String(index).padStart(width, "0");
}

export function expectedAmount(index) {
  return `${10_000 + (index % 90_000)}.00`;
}

export function normalRemark(index) {
  return `R${index}`;
}

export function multilineRemark(index) {
  return `LINE_A-${padIndex(index)}\nLINE_B-换行还原-${padIndex(index)}`;
}

export function anomalyRemark() {
  return 'BAD_QUOTE_AT_LINE_8"';
}

export function largeRemark(index) {
  const prefix = `LARGE_REMARK_${padIndex(index)}_`;
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const filler = "0123456789ABCDEF";
  const bodyLength = LARGE_REMARK_BYTES - prefixBytes;
  const body = filler
    .repeat(Math.ceil(bodyLength / filler.length))
    .slice(0, bodyLength);
  return prefix + body;
}

export function csvCell(value) {
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function serializeSupplierRow(index) {
  const id = String(index);
  const name = `S${index}`;
  const amount = expectedAmount(index);

  if (index === ANOMALY_INDEX) {
    return [id, name, amount, anomalyRemark()].join(",") + "\n";
  }

  let remark;
  if (multilineIndexSet.has(index)) {
    remark = csvCell(multilineRemark(index));
  } else if (largeIndexSet.has(index)) {
    remark = csvCell(largeRemark(index));
  } else {
    remark = normalRemark(index);
  }

  return [id, name, amount, remark].join(",") + "\n";
}

async function writeLine(stream, line) {
  if (!stream.write(line)) {
    await once(stream, "drain");
  }
}

function closeStream(stream) {
  return new Promise((resolve, reject) => {
    stream.once("error", reject);
    stream.end(() => resolve());
  });
}

async function writeRange(filePath, start, end, includeHeader) {
  const stream = fs.createWriteStream(filePath, { encoding: "utf8" });
  const counts = { bytes: 0, lineBreaks: 0, rows: 0 };
  try {
    if (includeHeader) {
      const headerLine = `${SUPPLIER_HEADERS.join(",")}\n`;
      counts.bytes += Buffer.byteLength(headerLine, "utf8");
      counts.lineBreaks += 1;
      await writeLine(stream, headerLine);
    }
    for (let index = start; index <= end; index += 1) {
      const line = serializeSupplierRow(index);
      counts.bytes += Buffer.byteLength(line, "utf8");
      counts.lineBreaks += (line.match(/\n/g) ?? []).length;
      counts.rows += 1;
      await writeLine(stream, line);
    }
  } finally {
    await closeStream(stream);
  }
  return counts;
}

export async function generateSupplierFixture(options = {}) {
  const dir =
    options.dir ?? path.join(os.tmpdir(), "feedback-supplier-reconcile");
  await fsp.mkdir(dir, { recursive: true });

  const fullPath = path.join(dir, "suppliers-300k.csv");
  const tailPath = path.join(dir, "suppliers-tail-150k.csv");
  const manifestPath = path.join(dir, "fixture-manifest.json");

  const fullCounts = await writeRange(fullPath, 1, FIXTURE_ROWS, true);
  const tailCounts = await writeRange(tailPath, TAIL_START, FIXTURE_ROWS, true);

  const manifest = {
    generatedAt: new Date().toISOString(),
    directory: dir,
    files: {
      full: fullPath,
      tail: tailPath,
      manifest: manifestPath,
    },
    header: SUPPLIER_HEADERS,
    rows: FIXTURE_ROWS,
    tailRows: FIXTURE_ROWS - TAIL_START + 1,
    fullBytes: fullCounts.bytes,
    tailBytes: tailCounts.bytes,
    fullPhysicalLineBreaks: fullCounts.lineBreaks,
    tailPhysicalLineBreaks: tailCounts.lineBreaks,
    expectedPhysicalLineBreaks: EXPECTED_PHYSICAL_LINE_BREAKS,
    multilineCount: MULTILINE_COUNT,
    multilineIndices: MULTILINE_INDICES,
    multiline: MULTILINE_INDICES.map((index) => ({
      index,
      expectedRemark: multilineRemark(index),
    })),
    anomaly: {
      index: ANOMALY_INDEX,
      physicalLine: ANOMALY_LINE,
      expectedRemark: anomalyRemark(),
    },
    largeCells: LARGE_INDICES.map((index) => {
      const remark = largeRemark(index);
      return {
        index,
        bytes: LARGE_REMARK_BYTES,
        sha256: createHash("sha256").update(remark, "utf8").digest("hex"),
      };
    }),
    amountFormula: "10000 + (index % 90000), formatted with two decimals",
  };

  await fsp.writeFile(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  return manifest;
}

async function main() {
  const dirArgument = process.argv.find((argument) =>
    argument.startsWith("--dir="),
  );
  const dir = dirArgument ? dirArgument.slice("--dir=".length) : undefined;
  const manifest = await generateSupplierFixture({ dir });
  console.log(
    JSON.stringify(
      {
        ok: true,
        full: manifest.files.full,
        tail: manifest.files.tail,
        manifest: manifest.manifestPath,
        fullBytes: manifest.fullBytes,
        fullPhysicalLineBreaks: manifest.fullPhysicalLineBreaks,
        expectedPhysicalLineBreaks: manifest.expectedPhysicalLineBreaks,
      },
      null,
      2,
    ),
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
