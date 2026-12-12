import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { importSupplierFile } from "./supplier-reconcile.mjs";

function temporaryDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "supplier-reconcile-test-"));
}

function databaseFor(storeDir) {
  return new DatabaseSync(path.join(storeDir, "suppliers.sqlite"));
}

test("preserves quoted newlines, relaxed quotes, and oversized cells", async () => {
  const directory = temporaryDirectory();
  const input = path.join(directory, "suppliers.csv");
  const store = path.join(directory, "store");
  const multilineRemark = "第一行\n第二行-逐字节";
  const largeRemark = "x".repeat(200_000);
  const csv = [
    "供应商ID,供应商名称,金额,备注",
    `1,供应商甲,10.00,"${multilineRemark}"`,
    '2,供应商乙,20.00,未成对引号"BAD',
    `3,供应商丙,30.00,${largeRemark}`,
    "",
  ].join("\n");
  fs.writeFileSync(input, csv, "utf8");

  try {
    const report = await importSupplierFile({ input, storeDir: store });
    assert.equal(report.ok, true);
    assert.equal(report.dataRecords, 3);
    assert.equal(report.committed, 3);
    assert.equal(report.quarantined, 0);
    assert.equal(report.parserSkips, 0);

    const database = databaseFor(store);
    try {
      const totals = database
        .prepare(
          "SELECT COUNT(*) AS total, COUNT(DISTINCT key) AS uniqueKeys FROM supplier_records",
        )
        .get();
      assert.equal(Number(totals.total), 3);
      assert.equal(Number(totals.uniqueKeys), 3);

      const first = database
        .prepare(
          "SELECT line_number, c2 AS amount, c3 AS remark FROM supplier_records WHERE key = ?",
        )
        .get("1");
      assert.equal(first.amount, "10.00");
      assert.equal(first.remark, multilineRemark);
      assert.ok(first.remark.includes("\n"));
      assert.equal(
        Buffer.byteLength(first.remark, "utf8"),
        Buffer.byteLength(multilineRemark, "utf8"),
      );

      const second = database
        .prepare("SELECT c3 AS remark FROM supplier_records WHERE key = ?")
        .get("2");
      assert.equal(second.remark, '未成对引号"BAD');

      const third = database
        .prepare(
          "SELECT c2 AS amount, length(c3) AS remarkLength FROM supplier_records WHERE key = ?",
        )
        .get("3");
      assert.equal(third.amount, "30.00");
      assert.equal(Number(third.remarkLength), 200_000);
    } finally {
      database.close();
    }

    const replay = await importSupplierFile({ input, storeDir: store });
    assert.equal(replay.ok, true);
    assert.equal(replay.committed, 0);
    assert.equal(replay.duplicates, 3);

    const databaseAfterReplay = databaseFor(store);
    try {
      const totals = databaseAfterReplay
        .prepare(
          "SELECT COUNT(*) AS total, COUNT(DISTINCT key) AS uniqueKeys FROM supplier_records",
        )
        .get();
      assert.equal(Number(totals.total), 3);
      assert.equal(Number(totals.uniqueKeys), 3);
    } finally {
      databaseAfterReplay.close();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("maps resumed rows by header position instead of physical line offset", async () => {
  const directory = temporaryDirectory();
  const firstInput = path.join(directory, "first.csv");
  const tailInput = path.join(directory, "tail.csv");
  const store = path.join(directory, "store");
  fs.writeFileSync(
    firstInput,
    [
      "供应商ID,供应商名称,金额,备注",
      "1,甲,10000.00,R1",
      "2,乙,10001.00,R2",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    tailInput,
    [
      "供应商ID,供应商名称,金额,备注",
      "3,丙,10002.00,R3",
      "4,丁,10003.00,R4",
      "",
    ].join("\n"),
    "utf8",
  );

  try {
    const first = await importSupplierFile({
      input: firstInput,
      storeDir: store,
    });
    assert.equal(first.committed, 2);
    const tail = await importSupplierFile({
      input: tailInput,
      storeDir: store,
    });
    assert.equal(tail.committed, 2);
    assert.equal(tail.duplicates, 0);

    const database = databaseFor(store);
    try {
      const rows = database
        .prepare(
          "SELECT key, c2 AS amount, c3 AS remark FROM supplier_records ORDER BY CAST(key AS INTEGER)",
        )
        .all();
      assert.deepEqual(
        rows.map((row) => [row.key, row.amount, row.remark]),
        [
          ["1", "10000.00", "R1"],
          ["2", "10001.00", "R2"],
          ["3", "10002.00", "R3"],
          ["4", "10003.00", "R4"],
        ],
      );
    } finally {
      database.close();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
