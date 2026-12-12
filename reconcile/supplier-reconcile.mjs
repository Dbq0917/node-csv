import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parse as parseCsv } from "../packages/csv-parse/lib/index.js";

export const SUPPLIER_HEADERS = ["供应商ID", "供应商名称", "金额", "备注"];

export const RECOMMENDED_PARSE_OPTIONS = Object.freeze({
  bom: true,
  delimiter: ",",
  record_delimiter: ["\r\n", "\n", "\r"],
  relax_quotes: true,
  max_record_size: 0,
  skip_empty_lines: true,
  skip_records_with_error: true,
  relax_column_count: true,
});

const BATCH_SIZE = 100_000;

const HEADER_ALIASES = new Map([
  ["供应商id", "supplier_id"],
  ["供应商编号", "supplier_id"],
  ["供应商代码", "supplier_id"],
  ["id", "supplier_id"],
  ["supplierid", "supplier_id"],
  ["supplier_id", "supplier_id"],
  ["供应商名称", "supplier_name"],
  ["供应商名", "supplier_name"],
  ["名称", "supplier_name"],
  ["name", "supplier_name"],
  ["suppliername", "supplier_name"],
  ["金额", "amount"],
  ["对账金额", "amount"],
  ["交易金额", "amount"],
  ["amount", "amount"],
  ["金额元", "amount"],
  ["备注", "remark"],
  ["说明", "remark"],
  ["注释", "remark"],
  ["remark", "remark"],
  ["remarks", "remark"],
  ["notes", "remark"],
  ["note", "remark"],
]);

function normalizeHeaderName(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

export function resolveKeyIndex(header, keyColumn) {
  if (keyColumn !== undefined && keyColumn !== null && keyColumn !== "") {
    if (Number.isInteger(keyColumn)) return keyColumn;
    const wanted = normalizeHeaderName(keyColumn);
    const direct = header.findIndex(
      (name) => normalizeHeaderName(name) === wanted,
    );
    if (direct !== -1) return direct;
    const alias = HEADER_ALIASES.get(wanted);
    if (alias) {
      const byAlias = header.findIndex(
        (name) => HEADER_ALIASES.get(normalizeHeaderName(name)) === alias,
      );
      if (byAlias !== -1) return byAlias;
    }
    throw new Error(`key column not found: ${String(keyColumn)}`);
  }
  const byAlias = header.findIndex(
    (name) => HEADER_ALIASES.get(normalizeHeaderName(name)) === "supplier_id",
  );
  return byAlias === -1 ? 0 : byAlias;
}

function stableFallbackKey(row) {
  return `row:${createHash("sha256").update(JSON.stringify(row)).digest("hex").slice(0, 24)}`;
}

function closeWriteStream(stream) {
  return new Promise((resolve, reject) => {
    stream.once("error", reject);
    stream.end(() => resolve());
  });
}

export function readHighWaterRssMb() {
  try {
    const status = fs.readFileSync("/proc/self/status", "utf8");
    const match = /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
    if (match) return Number(match[1]) / 1024;
  } catch {
    // Non-Linux runtimes fall back to the current resident set.
  }
  return process.memoryUsage().rss / 1024 / 1024;
}

function ensureSupplierTable(database, header) {
  const existing = database
    .prepare("PRAGMA table_info(supplier_records)")
    .all();
  const dataColumns = existing
    .map((column) => column.name)
    .filter((name) => /^c\d+$/.test(name))
    .map((name) => Number(name.slice(1)));
  if (dataColumns.length > 0) {
    const existingWidth = Math.max(...dataColumns) + 1;
    if (existingWidth !== header.length) {
      throw new Error(
        `existing supplier table has ${existingWidth} columns but the CSV header has ${header.length}`,
      );
    }
    return;
  }
  const columnDefinitions = header
    .map((_, index) => `c${index} TEXT`)
    .join(", ");
  database.exec(
    `CREATE TABLE supplier_records (
      key TEXT PRIMARY KEY,
      record_index INTEGER NOT NULL,
      line_number INTEGER,
      ${columnDefinitions}
    )`,
  );
}

export async function importSupplierFile(options) {
  const {
    input,
    storeDir,
    keyColumn,
    stopAfterDataRecords = null,
    parseOptions = {},
    sourceName = path.basename(input),
  } = options;

  if (!input) throw new Error("input CSV path is required");
  if (!storeDir) throw new Error("store directory is required");

  await fsp.mkdir(storeDir, { recursive: true });
  const databasePath = path.join(storeDir, "suppliers.sqlite");
  const quarantinePath = path.join(storeDir, "quarantine.jsonl");
  const statePath = path.join(storeDir, "state.json");

  const inputStat = await fsp.stat(input);
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA journal_mode=MEMORY;
    PRAGMA synchronous=OFF;
    PRAGMA temp_store=MEMORY;
    PRAGMA cache_size=-4096;
    PRAGMA mmap_size=0;
  `);

  const quarantineStream = fs.createWriteStream(quarantinePath, { flags: "a" });
  let streamError = null;
  let cleanupError = null;
  quarantineStream.on("error", (error) => {
    streamError ??= error;
  });

  const report = {
    ok: false,
    input: path.resolve(input),
    sourceName,
    inputBytes: inputStat.size,
    storeDir: path.resolve(storeDir),
    databasePath: path.resolve(databasePath),
    quarantinePath: path.resolve(quarantinePath),
    statePath: path.resolve(statePath),
    header: null,
    keyColumnIndex: null,
    dataRecords: 0,
    committed: 0,
    duplicates: 0,
    quarantined: 0,
    parserSkips: 0,
    storedRecords: 0,
    uniqueKeys: 0,
    stopAfterDataRecords: stopAfterDataRecords ?? null,
    status: "running",
    elapsedMs: 0,
    quarantine: [],
    skips: [],
  };

  const startedAt = performance.now();
  const parserOptions = {
    ...RECOMMENDED_PARSE_OPTIONS,
    on_record: (record, context) => {
      record.lineNumber = context.lines;
      return record;
    },
    ...parseOptions,
  };
  if (stopAfterDataRecords !== null && parserOptions.to === undefined) {
    parserOptions.to = stopAfterDataRecords + 1;
  }

  const parser = parseCsv(parserOptions);
  const inputStream = fs.createReadStream(input);

  let header = null;
  let keyIndex = 0;
  let insertStatement = null;
  let transactionActive = false;
  let stoppedByLimit = false;
  let processingError = null;

  parser.on("skip", (error, raw) => {
    report.parserSkips += 1;
    report.skips.push({
      code: error?.code ?? null,
      message: error?.message ?? String(error),
      line: error?.lines ?? null,
      raw: typeof raw === "string" ? raw.slice(0, 1000) : null,
    });
  });
  parser.on("error", (error) => {
    if (stoppedByLimit && error?.code === "ABORT_ERR") return;
    report.parserError = {
      code: error?.code ?? null,
      message: error?.message ?? String(error),
    };
  });
  inputStream.on("error", (error) => {
    processingError ??= error;
    parser.destroy(error);
  });

  function commitTransaction() {
    if (!transactionActive) return;
    database.exec("COMMIT");
    transactionActive = false;
  }

  function beginTransaction() {
    database.exec("BEGIN");
    transactionActive = true;
  }

  function handleRecord(row) {
    if (processingError) return;
    try {
      if (header === null) {
        header = row.map((field) => String(field ?? ""));
        report.header = header;
        keyIndex = resolveKeyIndex(header, keyColumn);
        report.keyColumnIndex = keyIndex;
        ensureSupplierTable(database, header);
        const columnNames = [
          "key",
          "record_index",
          "line_number",
          ...header.map((_, index) => `c${index}`),
        ];
        insertStatement = database.prepare(
          `INSERT OR IGNORE INTO supplier_records (${columnNames.join(", ")})
           VALUES (${columnNames.map(() => "?").join(", ")})`,
        );
        beginTransaction();
        return;
      }

      report.dataRecords += 1;
      const lineNumber = Number.isInteger(row?.lineNumber)
        ? row.lineNumber
        : null;
      const expectedWidth = header.length;

      if (!Array.isArray(row) || row.length !== expectedWidth) {
        report.quarantined += 1;
        const issue = {
          recordIndex: report.dataRecords,
          lineNumber,
          reason: "CSV_RECORD_WIDTH_MISMATCH",
          message: `expected ${expectedWidth} columns, got ${Array.isArray(row) ? row.length : 0}`,
          expectedColumns: expectedWidth,
          actualColumns: Array.isArray(row) ? row.length : null,
          row: Array.isArray(row) ? row : null,
        };
        if (report.quarantine.length < 100) report.quarantine.push(issue);
        quarantineStream.write(`${JSON.stringify(issue)}\n`);
        return;
      }

      let key = String(row[keyIndex] ?? "");
      if (key === "") key = stableFallbackKey(row);

      const result = insertStatement.run(
        key,
        report.dataRecords,
        lineNumber,
        ...row,
      );
      const changes = Number(result.changes ?? 0);
      report.committed += changes;
      if (changes === 0) report.duplicates += 1;

      if (report.dataRecords % BATCH_SIZE === 0) {
        commitTransaction();
        beginTransaction();
      }
      if (
        stopAfterDataRecords !== null &&
        report.dataRecords >= stopAfterDataRecords
      ) {
        stoppedByLimit = true;
      }
    } catch (error) {
      processingError = error;
      parser.destroy(error);
    }
  }

  const finished = new Promise((resolve, reject) => {
    parser.once("end", resolve);
    parser.once("error", reject);
  });

  parser.on("data", handleRecord);
  inputStream.pipe(parser);

  try {
    await finished;
    if (processingError) throw processingError;
    if (header === null) throw new Error("CSV input contains no header record");
    commitTransaction();

    const totals = database
      .prepare(
        "SELECT COUNT(*) AS total, COUNT(DISTINCT key) AS uniqueKeys FROM supplier_records",
      )
      .get();
    report.storedRecords = Number(totals.total);
    report.uniqueKeys = Number(totals.uniqueKeys);
  } catch (error) {
    if (transactionActive) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // The original parsing or storage error is more relevant.
      }
      transactionActive = false;
    }
    throw error;
  } finally {
    try {
      inputStream.destroy();
      parser.destroy();
      database.close();
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      await closeWriteStream(quarantineStream);
    } catch (error) {
      cleanupError ??= error;
    }
    if (streamError) cleanupError ??= streamError;
  }

  if (cleanupError) throw cleanupError;

  report.elapsedMs = Number((performance.now() - startedAt).toFixed(2));
  report.status = stoppedByLimit ? "partial" : "complete";
  report.ok =
    report.quarantined === 0 &&
    report.parserSkips === 0 &&
    !report.parserError &&
    report.uniqueKeys === report.storedRecords;

  const state = {
    ...report,
    quarantine: undefined,
    skips: undefined,
    finishedAt: new Date().toISOString(),
  };
  const stateTmpPath = `${statePath}.tmp`;
  await fsp.writeFile(
    stateTmpPath,
    `${JSON.stringify(state, null, 2)}\n`,
    "utf8",
  );
  await fsp.rename(stateTmpPath, statePath);

  return report;
}
