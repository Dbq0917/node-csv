import { stringify } from "csv-stringify/sync";
import assert from "node:assert";

const records = stringify(
  [
    ["=1", "@2", "3"],
    ["=4", "@5", "6"],
  ],
  { escape_formulas: true },
);

assert.equal(records, "'=1,'@2,3\n'=4,'@5,6\n");

// The encoding is reversible: parse the CSV, then decode every field with
// `unescape_formula` to recover the original values byte for byte.
import { parse } from "csv-parse/sync";
import { unescape_formula } from "csv-stringify/sync";

const restored = parse(records).map((record) =>
  record.map((field) => unescape_formula(field)),
);
assert.deepEqual(restored, [
  ["=1", "@2", "3"],
  ["=4", "@5", "6"],
]);
