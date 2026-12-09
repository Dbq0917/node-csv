// CSV formula injection (a.k.a. CSV injection) defense.
//
// Spreadsheet applications treat a field whose first significant character is
// one of the formula triggers below as a formula and may offer to execute it.
// The same is true after leading whitespace, which is ignored while the
// application decides how to interpret the field. See:
// https://owasp.org/www-community/attacks/CSV_Injection
//
// The defense is fully reversible. Every field that needs protection, as well
// as every field starting with the marker itself, is encoded as:
//
//   marker + field.replaceAll(marker, marker + marker)
//
// Doubling the marker makes the transform bijective: decoding consumes the
// first marker, turns every doubled marker back into one, and therefore always
// recovers the exact original field. Fields not encoded never start with the
// marker, so encoded output cannot be confused with untouched content.
const marker = "'";

// Formula triggers reached after one or more leading spaces. Spreadsheet
// applications ignore leading spaces while deciding whether a field is a
// formula, so `"  =cmd"` is executed just like `"=cmd"`.
const formula_triggers_after_space = new Set([
  "=",
  "+",
  "-",
  "@",
  "\uFF1D", // full width '='
  "\uFF0B", // full width '+'
  "\uFF0D", // full width '-'
  "\uFF20", // full width '@'
]);

// True when a field opens with a formula trigger. A leading tab or carriage
// return is itself a trigger; otherwise leading spaces are skipped before the
// remaining triggers are tested, because a tab reached after spaces is plain
// whitespace rather than a trigger.
const is_formula_field = function (value) {
  if (value.length === 0) return false;
  const first = value[0];
  if (first === "\t" || first === "\r") return true;
  let index = 0;
  while (value[index] === " ") index++;
  const significant = value[index];
  return (
    significant !== undefined && formula_triggers_after_space.has(significant)
  );
};

// Encode one field. Numeric and bigint values are never formulas: a number
// such as `-1.5` is interpreted numerically rather than as a formula, and
// prefixing it would turn it into text and lose the original type on restore.
const escape_formula = function (value, field) {
  if (
    value.length === 0 ||
    (value[0] !== marker && !is_formula_field(value)) ||
    typeof field === "number" ||
    typeof field === "bigint"
  ) {
    return value;
  }
  return marker + value.replaceAll(marker, marker + marker);
};

// Inverse of `escape_formula` for a single field parsed back from a CSV file.
// Fields without the leading marker are returned untouched.
const unescape_formula = function (value) {
  if (typeof value !== "string" || value[0] !== marker) {
    return value;
  }
  return value.slice(1).replaceAll(marker + marker, marker);
};

export { marker, is_formula_field, escape_formula, unescape_formula };
