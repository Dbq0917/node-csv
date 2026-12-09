import "should";
import { stringify, unescape_formula } from "../lib/sync.js";
import { parse } from "../../csv-parse/lib/sync.js";

describe("`escape_formulas` reversibility and injection safety", function () {
  it("decodes the leading apostrophe", function () {
    unescape_formula("'=1+1").should.eql("=1+1");
    unescape_formula("plain").should.eql("plain");
    unescape_formula("").should.eql("");
  });

  it("restores doubled apostrophes to single ones", function () {
    unescape_formula("''").should.eql("'");
    unescape_formula("'''").should.eql("'");
    unescape_formula("''a").should.eql("'a");
  });

  it("returns non-string values untouched", function () {
    (unescape_formula(null) === null).should.be.true();
    (unescape_formula(undefined) === undefined).should.be.true();
    unescape_formula(42).should.eql(42);
  });

  it("round-trips every field back to its exact original value", function () {
    const records = [
      ["=cmd", "+1", "-2", "@3"],
      [" =spaced", "  @spaced", "\ttab", "\rcr"],
      ["'apostrophe", "''two", "mid'quote", "normal text"],
      ["\uFF1Dfull", " \uFF0Bplus", "plain, with comma", "line\nbreak"],
      [-1.5, -2n, "-3.5", 42],
    ];
    const csv = stringify(records, { escape_formulas: true });
    const parsed = parse(csv);
    parsed.forEach((row, r) => {
      row.forEach((field, c) => {
        const original = records[r][c];
        const expected =
          typeof original === "string" ? original : String(original);
        unescape_formula(field).should.eql(expected);
      });
    });
  });

  it("never emits a text field a spreadsheet could execute", function () {
    const triggers = [
      "=",
      "+",
      "-",
      "@",
      "\uFF1D",
      "\uFF0B",
      "\uFF0D",
      "\uFF20",
    ];
    const records = triggers.flatMap((trigger) => [
      [trigger + "cmd"],
      ["  " + trigger + "cmd"],
      ["'" + trigger + "kept"],
    ]);
    const csv = stringify(records, { escape_formulas: true });
    const parsed = parse(csv);
    for (const [field] of parsed) {
      let index = 0;
      while (field[index] === " ") index++;
      triggers.should.not.containEql(field[index]);
      field[0].should.eql("'");
    }
  });

  it("leaves numeric values, including negatives, untouched", function () {
    const csv = stringify([[-1.5, -2n, 7]], {
      escape_formulas: true,
      eof: false,
    });
    csv.should.eql("-1.5,-2,7");
  });

  it("protects formula-like headers", function () {
    const csv = stringify([{ "=evil": 1, ok: 2 }], {
      header: true,
      escape_formulas: true,
      eof: false,
    });
    csv.should.eql("'=evil,ok\n1,2");
  });

  it("is a no-op when the option is disabled", function () {
    const csv = stringify([["=cmd", "x"]], { eof: false });
    csv.should.eql("=cmd,x");
  });
});
