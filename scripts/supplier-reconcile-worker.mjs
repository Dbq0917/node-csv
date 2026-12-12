import {
  importSupplierFile,
  readHighWaterRssMb,
} from "../reconcile/supplier-reconcile.mjs";

function optionValue(name, fallback) {
  const argument = process.argv.find((item) => item.startsWith(`${name}=`));
  return argument ? argument.slice(name.length + 1) : fallback;
}

const input = optionValue("--input", null);
const storeDir = optionValue("--store", null);
const stopAfter = optionValue("--stop-after", null);

if (!input || !storeDir) {
  console.error(
    "usage: supplier-reconcile-worker.mjs --input=FILE --store=DIR [--stop-after=N]",
  );
  process.exit(2);
}

const startedAt = performance.now();
const report = await importSupplierFile({
  input,
  storeDir,
  ...(stopAfter === null ? {} : { stopAfterDataRecords: Number(stopAfter) }),
});
const elapsedMs = Number((performance.now() - startedAt).toFixed(2));
const peakRssMb = Number(readHighWaterRssMb().toFixed(2));

console.log(
  JSON.stringify({
    ok: report.ok,
    elapsedMs,
    peakRssMb,
    counts: {
      dataRecords: report.dataRecords,
      committed: report.committed,
      duplicates: report.duplicates,
      quarantined: report.quarantined,
      parserSkips: report.parserSkips,
      status: report.status,
    },
    report,
  }),
);

if (!report.ok) process.exitCode = 1;
