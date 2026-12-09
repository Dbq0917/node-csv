import "should";
import dedent from "dedent";
import { stringify } from "../lib/index.js";

describe("Option `escape_formulas`", function () {
  it("default to `false`", function (next) {
    const stringifier = stringify([["abc", "def"]], () => {
      stringifier.options.escape_formulas.should.be.false();
      next();
    });
  });

  it("escape =, +, -, @, \\t, \\r and unicode equivalent signs", function (next) {
    stringify(
      [
        ["=a", 1],
        ["+b", 2],
        ["-c", 3],
        ["@d", 4],
        ["\te", 5],
        ["\rf", 6],
        ["g", 7],
        ["\uFF1Dh", 8],
        ["\uFF0Bi", 9],
        ["\uFF0Dj", 10],
        ["\uFF20k", 11],
        ["\uFF0Cl", 12], // \uFF0C is 'full width comma' and should not be escaped
        ["'m", 13],
        [" =n", 14],
        ["  @o", 15],
        ["\t=p", 16],
      ],
      {
        escape_formulas: true,
        eof: false,
      },
      (err, data) => {
        if (err) return next(err);
        data.should.eql(
          [
            "'=a,1",
            "'+b,2",
            "'-c,3",
            "'@d,4",
            // A bare leading tab is itself a trigger; it also forces quoting
            // so the marker round-trips through `parse`.
            '"\'\te",5',
            // The carriage return forces quoting so the field round-trips.
            '"\'\rf",6',
            "g,7",
            "'\uFF1Dh,8",
            "'\uFF0Bi,9",
            "'\uFF0Dj,10",
            "'\uFF20k,11",
            "\uFF0Cl,12",
            // The marker itself is doubled and the field is encoded so the
            // transform stays reversible.
            "'''m,13",
            // Leading spaces are skipped before testing for a trigger.
            "' =n,14",
            "'  @o,15",
            // The leading tab is a trigger and the embedded tab forces
            // quoting, so the marker ends up inside the quotes.
            '"\'\t=p",16',
          ].join("\n"),
        );
        next();
      },
    );
  });

  it("preserves negative numeric values", function (next) {
    stringify(
      [[-1.5, -2n, "-3.5"]],
      {
        escape_formulas: true,
        eof: false,
      },
      (err, data) => {
        if (err) return next(err);
        data.should.eql("-1.5,-2,'-3.5");
        next();
      },
    );
  });

  it("with `quoted` option", function (next) {
    stringify(
      [
        ["=a", 1],
        ["b", 2],
      ],
      {
        escape_formulas: true,
        quoted: true,
        eof: false,
      },
      (err, data) => {
        if (err) return next(err);
        data.should.eql(dedent`
          "'=a","1"
          "b","2"
        `);
        next();
      },
    );
  });
});
