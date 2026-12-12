import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  ANOMALY_INDEX,
  ANOMALY_LINE,
  EXPECTED_PHYSICAL_LINE_BREAKS,
  FIXTURE_ROWS,
  LARGE_INDICES,
  MULTILINE_INDICES,
  TAIL_START,
  expectedAmount,
  generateSupplierFixture,
  multilineRemark,
  anomalyRemark,
  largeRemark,
} from "./generate-supplier-fixture.mjs";
import { importSupplierFile } from "../reconcile/supplier-reconcile.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const optionValue = (name, fallback) => {
  const argument = process.argv.find((item) => item.startsWith(`${name}=`));
  return argument ? argument.slice(name.length + 1) : fallback;
};

const fixtureDir = optionValue(
  "--fixture-dir",
  process.env.SUPPLIER_FIXTURE_DIR ??
    path.join(os.tmpdir(), "feedback-supplier-reconcile"),
);
const runs = Number(
  optionValue("--runs", process.env.SUPPLIER_BENCH_RUNS ?? "3"),
);
const reportPath = optionValue(
  "--report",
  path.join(root, "artifacts", "supplier-reconcile-report.json"),
);
const regenerate = !args.has("--no-generate");
const TIME_LIMIT_MS = Number(process.env.SUPPLIER_TIME_LIMIT_MS ?? 700);
const MEMORY_LIMIT_MB = Number(process.env.SUPPLIER_MEMORY_LIMIT_MB ?? 120);
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
const checks = [];

function check(name, condition, details = {}) {
  const ok = Boolean(condition);
  checks.push({ name, ok, ...details });
  if (!ok) {
    throw new Error(
      `verification check failed: ${name} ${JSON.stringify(details)}`,
    );
  }
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function runWorker({ input, storeDir, stopAfter = null }) {
  const workerPath = path.join(
    root,
    "scripts",
    "supplier-reconcile-worker.mjs",
  );
  const workerArgs = [workerPath, `--input=${input}`, `--store=${storeDir}`];
  if (stopAfter !== null) workerArgs.push(`--stop-after=${stopAfter}`);

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, workerArgs, {
      cwd: root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const lines = stdout.trim().split("\n").filter(Boolean);
      let result = null;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          result = JSON.parse(lines[index]);
          break;
        } catch {
          // Keep looking for the final JSON result.
        }
      }
      if (code !== 0 || signal || !result?.ok) {
        reject(
          new Error(
            `worker failed code=${code} signal=${signal}\n${stderr}\n${stdout}`,
          ),
        );
        return;
      }
      resolve({ ...result, stderr });
    });
  });
}

function openDatabase(storeDir) {
  return new DatabaseSync(path.join(storeDir, "suppliers.sqlite"), {
    readOnly: true,
  });
}

function validateFullDatabase(storeDir, manifest, label) {
  const database = openDatabase(storeDir);
  try {
    const totals = database
      .prepare(
        "SELECT COUNT(*) AS total, COUNT(DISTINCT key) AS unique_keys FROM supplier_records",
      )
      .get();
    check(
      `${label}:total-records`,
      Number(totals.total) === FIXTURE_ROWS,
      totals,
    );
    check(
      `${label}:unique-keys`,
      Number(totals.unique_keys) === FIXTURE_ROWS,
      totals,
    );

    const shiftedAmounts = database
      .prepare(
        "SELECT COUNT(*) AS count FROM supplier_records WHERE c2 NOT GLOB '?????.00'",
      )
      .get();
    check(
      `${label}:amount-column-aligned`,
      Number(shiftedAmounts.count) === 0,
      shiftedAmounts,
    );

    const shiftedIds = database
      .prepare(
        "SELECT COUNT(*) AS count FROM supplier_records WHERE c0 != CAST(record_index AS TEXT)",
      )
      .get();
    check(
      `${label}:id-column-aligned`,
      Number(shiftedIds.count) === 0,
      shiftedIds,
    );

    const widthRows = database
      .prepare(
        "SELECT COUNT(*) AS count FROM supplier_records WHERE c0 IS NULL OR c1 IS NULL OR c2 IS NULL OR c3 IS NULL",
      )
      .get();
    check(
      `${label}:four-columns-present`,
      Number(widthRows.count) === 0,
      widthRows,
    );

    const multilineRows = database
      .prepare(
        `SELECT record_index, line_number, c3 AS remark
         FROM supplier_records
         WHERE record_index IN (${MULTILINE_INDICES.map(() => "?").join(", ")})`,
      )
      .all(...MULTILINE_INDICES);
    check(
      `${label}:multiline-count`,
      multilineRows.length === MULTILINE_INDICES.length,
      {
        actual: multilineRows.length,
      },
    );
    const multilineByIndex = new Map(
      multilineRows.map((row) => [row.record_index, row]),
    );
    for (const index of MULTILINE_INDICES) {
      const row = multilineByIndex.get(index);
      const expected = multilineRemark(index);
      check(
        `${label}:multiline-byte-exact-${index}`,
        row?.remark === expected,
        {
          index,
          expectedBytes: Buffer.byteLength(expected, "utf8"),
          actualBytes: row ? Buffer.byteLength(row.remark, "utf8") : 0,
        },
      );
      check(
        `${label}:multiline-newline-${index}`,
        row?.remark?.includes("\n") === true,
      );
    }

    const anomaly = database
      .prepare(
        "SELECT record_index, line_number, c3 AS remark FROM supplier_records WHERE record_index = ?",
      )
      .get(ANOMALY_INDEX);
    check(
      `${label}:anomaly-line-number`,
      Number(anomaly?.line_number) === ANOMALY_LINE,
      anomaly,
    );
    check(
      `${label}:anomaly-unpaired-quote-preserved`,
      anomaly?.remark === anomalyRemark(),
      {
        actual: anomaly?.remark,
        expected: anomalyRemark(),
      },
    );

    const largeRows = database
      .prepare(
        `SELECT record_index, c2 AS amount, c3 AS remark
         FROM supplier_records
         WHERE record_index IN (${LARGE_INDICES.map(() => "?").join(", ")})`,
      )
      .all(...LARGE_INDICES);
    check(`${label}:large-count`, largeRows.length === LARGE_INDICES.length, {
      actual: largeRows.length,
    });
    for (const expectedCell of manifest.largeCells) {
      const row = largeRows.find(
        (item) => item.record_index === expectedCell.index,
      );
      const expected = largeRemark(expectedCell.index);
      check(
        `${label}:large-cell-not-truncated-${expectedCell.index}`,
        row?.remark?.length === expectedCell.bytes,
        {
          expectedLength: expectedCell.bytes,
          actualLength: row?.remark?.length ?? 0,
        },
      );
      check(
        `${label}:large-cell-exact-${expectedCell.index}`,
        row?.remark === expected,
      );
      check(
        `${label}:large-cell-sha256-${expectedCell.index}`,
        sha256(row?.remark ?? "") === expectedCell.sha256,
      );
      check(
        `${label}:large-amount-stays-aligned-${expectedCell.index}`,
        row?.amount === expectedAmount(expectedCell.index),
        {
          amount: row?.amount,
        },
      );
    }
  } finally {
    database.close();
  }
}

async function validateTailAlignment(storeDir, manifest) {
  const database = openDatabase(storeDir);
  try {
    const tailCount = database
      .prepare(
        "SELECT COUNT(*) AS count FROM supplier_records WHERE CAST(c0 AS INTEGER) BETWEEN ? AND ?",
      )
      .get(TAIL_START, FIXTURE_ROWS);
    check(
      "rerun:tail-row-count",
      Number(tailCount.count) === FIXTURE_ROWS - TAIL_START + 1,
      tailCount,
    );

    const badAmount = database
      .prepare(
        `SELECT c0, c2 AS amount
         FROM supplier_records
         WHERE CAST(c0 AS INTEGER) BETWEEN ? AND ?
           AND c2 != ?`,
      )
      .all(TAIL_START, FIXTURE_ROWS, "");
    const amountMismatches = badAmount.filter(
      (row) => row.amount !== expectedAmount(Number(row.c0)),
    );
    check("rerun:tail-amounts-not-shifted", amountMismatches.length === 0, {
      mismatches: amountMismatches.slice(0, 5),
    });

    const shifted = database
      .prepare(
        `SELECT COUNT(*) AS count FROM supplier_records
         WHERE CAST(c0 AS INTEGER) BETWEEN ? AND ?
           AND (c2 NOT GLOB '?????.00' OR c3 IS NULL)`,
      )
      .get(TAIL_START, FIXTURE_ROWS);
    check("rerun:tail-column-layout", Number(shifted.count) === 0, shifted);

    const tailMultiline = MULTILINE_INDICES.filter(
      (index) => index >= TAIL_START,
    );
    const rows = database
      .prepare(
        `SELECT c0, c3 AS remark FROM supplier_records WHERE c0 IN (${tailMultiline.map(() => "?").join(", ")})`,
      )
      .all(...tailMultiline.map(String));
    check("rerun:tail-multiline-count", rows.length === tailMultiline.length, {
      actual: rows.length,
    });
    const byId = new Map(rows.map((row) => [Number(row.c0), row.remark]));
    for (const index of tailMultiline) {
      check(
        `rerun:tail-multiline-${index}`,
        byId.get(index) === multilineRemark(index),
      );
    }

    for (const index of LARGE_INDICES) {
      const row = database
        .prepare("SELECT c3 AS remark FROM supplier_records WHERE c0 = ?")
        .get(String(index));
      check(`rerun:tail-large-${index}`, row?.remark?.length === 3_000_000);
      const expectedHash = manifest.largeCells.find(
        (item) => item.index === index,
      )?.sha256;
      check(
        `rerun:tail-large-hash-${index}`,
        sha256(row?.remark ?? "") === expectedHash,
      );
    }
  } finally {
    database.close();
  }
}

const startedAt = Date.now();
const report = {
  ok: false,
  startedAt: new Date(startedAt).toISOString(),
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    loadavg: os.loadavg(),
  },
  thresholds: { medianElapsedMs: TIME_LIMIT_MS, maxPeakRssMb: MEMORY_LIMIT_MB },
  checks,
};

try {
  const manifest = regenerate
    ? await generateSupplierFixture({ dir: fixtureDir })
    : JSON.parse(
        await fsp.readFile(
          path.join(fixtureDir, "fixture-manifest.json"),
          "utf8",
        ),
      );
  report.fixture = {
    directory: fixtureDir,
    fullPath:
      manifest.files?.full ?? path.join(fixtureDir, "suppliers-300k.csv"),
    tailPath:
      manifest.files?.tail ?? path.join(fixtureDir, "suppliers-tail-150k.csv"),
    bytes: manifest.fullBytes,
    mebibytes: Number((manifest.fullBytes / 1024 / 1024).toFixed(3)),
    physicalLineBreaks: manifest.fullPhysicalLineBreaks,
    expectedPhysicalLineBreaks: EXPECTED_PHYSICAL_LINE_BREAKS,
  };

  const rawBuffer = await fsp.readFile(report.fixture.fullPath);
  let countedLineBreaks = 0;
  for (const byte of rawBuffer) if (byte === 10) countedLineBreaks += 1;
  check(
    "fixture:physical-lines-300601",
    countedLineBreaks === EXPECTED_PHYSICAL_LINE_BREAKS,
    {
      countedLineBreaks,
    },
  );
  check(
    "fixture:size-around-14-6-mib",
    Math.abs(report.fixture.mebibytes - 14.6) <= 0.1,
    {
      mebibytes: report.fixture.mebibytes,
    },
  );
  check("fixture:tail-lines", manifest.tailPhysicalLineBreaks === 150_301, {
    actual: manifest.tailPhysicalLineBreaks,
  });

  const correctStore = path.join(fixtureDir, `verify-correct-${runId}`);
  const correctReport = await importSupplierFile({
    input: report.fixture.fullPath,
    storeDir: correctStore,
  });
  report.correctnessRun = {
    store: correctStore,
    elapsedMs: correctReport.elapsedMs,
    dataRecords: correctReport.dataRecords,
    committed: correctReport.committed,
    duplicates: correctReport.duplicates,
    quarantined: correctReport.quarantined,
    parserSkips: correctReport.parserSkips,
    storedRecords: correctReport.storedRecords,
    uniqueKeys: correctReport.uniqueKeys,
  };
  check("correct:report-ok", correctReport.ok);
  check(
    "correct:counts",
    correctReport.dataRecords === FIXTURE_ROWS &&
      correctReport.committed === FIXTURE_ROWS,
  );
  validateFullDatabase(correctStore, manifest, "correct");

  const benchmarkRuns = [];
  for (let index = 0; index < runs; index += 1) {
    const storeDir = path.join(
      fixtureDir,
      `verify-bench-${runId}-${index + 1}`,
    );
    const result = await runWorker({
      input: report.fixture.fullPath,
      storeDir,
    });
    benchmarkRuns.push({
      run: index + 1,
      store: storeDir,
      elapsedMs: result.elapsedMs,
      peakRssMb: result.peakRssMb,
      counts: result.counts,
    });
    check(
      `bench:run-${index + 1}-counts`,
      result.counts.dataRecords === FIXTURE_ROWS &&
        result.counts.committed === FIXTURE_ROWS,
    );
    check(
      `bench:run-${index + 1}-memory`,
      result.peakRssMb <= MEMORY_LIMIT_MB,
      {
        peakRssMb: result.peakRssMb,
        limitMb: MEMORY_LIMIT_MB,
      },
    );
  }
  const elapsedValues = benchmarkRuns
    .map((run) => run.elapsedMs)
    .sort((a, b) => a - b);
  const medianElapsedMs = elapsedValues[Math.floor(elapsedValues.length / 2)];
  const maxPeakRssMb = Math.max(...benchmarkRuns.map((run) => run.peakRssMb));
  report.benchmark = { runs: benchmarkRuns, medianElapsedMs, maxPeakRssMb };
  check("bench:median-time-under-700ms", medianElapsedMs <= TIME_LIMIT_MS, {
    medianElapsedMs,
    limitMs: TIME_LIMIT_MS,
    values: elapsedValues,
  });
  check("bench:max-memory-under-120mb", maxPeakRssMb <= MEMORY_LIMIT_MB, {
    maxPeakRssMb,
    limitMb: MEMORY_LIMIT_MB,
  });

  const rerunStore = path.join(fixtureDir, `verify-rerun-${runId}`);
  const partialReport = await importSupplierFile({
    input: report.fixture.fullPath,
    storeDir: rerunStore,
    stopAfterDataRecords: 150_000,
  });
  report.rerun = { partial: summarize(partialReport) };
  check(
    "rerun:partial-150k",
    partialReport.status === "partial" && partialReport.committed === 150_000,
  );

  const tailReport = await importSupplierFile({
    input: report.fixture.tailPath,
    storeDir: rerunStore,
  });
  report.rerun.tailAppend = summarize(tailReport);
  check(
    "rerun:tail-append-150k",
    tailReport.dataRecords === 150_000 &&
      tailReport.committed === 150_000 &&
      tailReport.duplicates === 0,
  );
  validateTailAlignment(rerunStore, manifest);

  const tailReplay = await importSupplierFile({
    input: report.fixture.tailPath,
    storeDir: rerunStore,
  });
  report.rerun.tailReplay = summarize(tailReplay);
  check(
    "rerun:tail-replay-zero-new",
    tailReplay.committed === 0 && tailReplay.duplicates === 150_000,
  );

  const fullReplay = await importSupplierFile({
    input: report.fixture.fullPath,
    storeDir: rerunStore,
  });
  report.rerun.fullReplay = summarize(fullReplay);
  check(
    "rerun:full-replay-zero-new",
    fullReplay.committed === 0 && fullReplay.duplicates === FIXTURE_ROWS,
  );

  const rerunDatabase = openDatabase(rerunStore);
  try {
    const totals = rerunDatabase
      .prepare(
        "SELECT COUNT(*) AS total, COUNT(DISTINCT key) AS unique_keys FROM supplier_records",
      )
      .get();
    report.rerun.finalTotals = totals;
    check(
      "rerun:final-300k-unique",
      Number(totals.total) === FIXTURE_ROWS &&
        Number(totals.unique_keys) === FIXTURE_ROWS,
      totals,
    );
  } finally {
    rerunDatabase.close();
  }

  report.ok = checks.every((checkItem) => checkItem.ok);
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - startedAt;
  await fsp.mkdir(path.dirname(reportPath), { recursive: true });
  await fsp.writeFile(
    reportPath,
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );

  console.log("== supplier reconciliation verification ==");
  console.log(
    `fixture: ${report.fixture.physicalLineBreaks} physical LF, ${report.fixture.mebibytes} MiB`,
  );
  console.log(
    `correctness: ${checks.filter((item) => item.name.startsWith("correct:") || item.name.startsWith("fixture:")).length} structural checks passed`,
  );
  console.log(
    `benchmark median: ${medianElapsedMs} ms (limit ${TIME_LIMIT_MS})`,
  );
  console.log(
    `benchmark peak RSS: ${maxPeakRssMb} MB (limit ${MEMORY_LIMIT_MB})`,
  );
  console.log(
    `rerun: partial 150k + tail 150k + replay duplicates ${tailReplay.duplicates}`,
  );
  console.log(`report: ${reportPath}`);
  if (!report.ok) process.exitCode = 1;
} catch (error) {
  report.ok = false;
  report.error = {
    message: error?.message ?? String(error),
    stack: error?.stack,
  };
  report.finishedAt = new Date().toISOString();
  await fsp.mkdir(path.dirname(reportPath), { recursive: true });
  await fsp.writeFile(
    reportPath,
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  console.error(error);
  console.error(`verification failed; report written to ${reportPath}`);
  process.exit(1);
}

function summarize(reportValue) {
  return {
    status: reportValue.status,
    elapsedMs: reportValue.elapsedMs,
    dataRecords: reportValue.dataRecords,
    committed: reportValue.committed,
    duplicates: reportValue.duplicates,
    quarantined: reportValue.quarantined,
    parserSkips: reportValue.parserSkips,
    storedRecords: reportValue.storedRecords,
    uniqueKeys: reportValue.uniqueKeys,
  };
}
