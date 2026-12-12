#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { importSupplierFile } from "../reconcile/supplier-reconcile.mjs";

const { values } = parseArgs({
  options: {
    input: { type: "string", short: "i" },
    store: { type: "string", short: "s" },
    "key-column": { type: "string" },
    "stop-after": { type: "string" },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help || !values.input) {
  console.log(`Usage:
  node bin/reconcile-suppliers.mjs --input suppliers.csv --store .reconcile-store [--key-column 供应商ID] [--stop-after 150000] [--json]

Streams a supplier CSV through csv-parse with multiline quotes preserved,
relaxed unpaired quotes, no record size cap, and an idempotent JSONL ledger.`);
  process.exit(values.help ? 0 : 2);
}

const storeDir =
  values.store ??
  path.join(
    path.dirname(path.resolve(values.input)),
    ".supplier-reconcile-store",
  );
const report = await importSupplierFile({
  input: path.resolve(values.input),
  storeDir: path.resolve(storeDir),
  keyColumn: values["key-column"],
  ...(values["stop-after"] === undefined
    ? {}
    : { stopAfterDataRecords: Number(values["stop-after"]) }),
});

if (values.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`supplier reconciliation ${report.status}`);
  console.log(`input: ${report.input} (${report.inputBytes} bytes)`);
  console.log(`header: ${report.header?.join(" | ")}`);
  console.log(`records: ${report.dataRecords} data rows`);
  console.log(`committed: ${report.committed}`);
  console.log(`duplicates skipped: ${report.duplicates}`);
  console.log(`quarantined: ${report.quarantined}`);
  console.log(`parser skips: ${report.parserSkips}`);
  console.log(`elapsed: ${report.elapsedMs} ms`);
  console.log(`database: ${report.databasePath}`);
  if (report.quarantine.length > 0) {
    console.log(`quarantine file: ${report.quarantinePath}`);
  }
}

if (!report.ok) process.exitCode = 1;
