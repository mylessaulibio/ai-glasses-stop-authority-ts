/**
 * Canonical JSON that matches Python's
 *   json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)
 * byte for byte, so SHA-256 hashes match stop-authority 0.2.4.
 *
 * Differences from JSON.stringify that matter:
 * - Python writes floats with ".0" when they are whole (1.0), uses exponent
 *   form outside 1e-4 <= |x| < 1e16, and pads exponents to two digits (1e-05).
 * - Python escapes non-ASCII and DEL as \uXXXX (ensure_ascii).
 * - Python sorts object keys by Unicode code point.
 *
 * JavaScript has one number type, so a number is written as a Python int when
 * it is a safe integer, and as a Python float otherwise. Use pyFloat(x) to
 * force float formatting (timestamps, expiry times).
 */

export class PyFloat {
  constructor(public readonly value: number) {}
}

/** Mark a number so it is written with Python float formatting. */
export function pyFloat(value: number): PyFloat {
  return new PyFloat(value);
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | PyFloat
  | JsonValue[]
  | { [key: string]: JsonValue | undefined };

export function formatPyFloat(x: number): string {
  if (Object.is(x, -0)) return "-0.0";
  if (Number.isNaN(x)) return "NaN";
  if (!Number.isFinite(x)) return x > 0 ? "Infinity" : "-Infinity";
  const neg = x < 0;
  const s = Math.abs(x).toExponential();
  const m = /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) throw new Error("unexpected number format");
  const digits = m[1] + (m[2] ?? "");
  const exp10 = parseInt(m[3], 10);
  let out: string;
  if (exp10 >= 16 || exp10 < -4) {
    const mant = digits.length > 1 ? digits[0] + "." + digits.slice(1) : digits;
    out = mant + "e" + (exp10 < 0 ? "-" : "+") + String(Math.abs(exp10)).padStart(2, "0");
  } else if (exp10 >= 0) {
    if (digits.length <= exp10 + 1) out = digits + "0".repeat(exp10 + 1 - digits.length) + ".0";
    else out = digits.slice(0, exp10 + 1) + "." + digits.slice(exp10 + 1);
  } else {
    out = "0." + "0".repeat(-exp10 - 1) + digits;
  }
  return (neg ? "-" : "") + out;
}

function formatNumber(x: number): string {
  if (Number.isSafeInteger(x) && !Object.is(x, -0)) return String(x);
  return formatPyFloat(x);
}

export function pyString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ch = s[i];
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (c === 0x08) out += "\\b";
    else if (c === 0x09) out += "\\t";
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0c) out += "\\f";
    else if (c === 0x0d) out += "\\r";
    else if (c < 0x20 || c >= 0x7f) out += "\\u" + c.toString(16).padStart(4, "0");
    else out += ch;
  }
  return out + '"';
}

function compareCodePoints(a: string, b: string): number {
  const ai = Array.from(a);
  const bi = Array.from(b);
  const n = Math.min(ai.length, bi.length);
  for (let i = 0; i < n; i++) {
    const d = ai[i].codePointAt(0)! - bi[i].codePointAt(0)!;
    if (d !== 0) return d;
  }
  return ai.length - bi.length;
}

/** A parsed number keeps its original token so int and float stay distinct. */
export class RawNumber {
  constructor(public readonly token: string) {}
  get isFloat(): boolean {
    return /[.eE]/.test(this.token);
  }
}

export function canonical(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof PyFloat) return formatPyFloat(value.value);
  if (value instanceof RawNumber) {
    if (!value.isFloat) return value.token.replace(/^\+/, "");
    return formatPyFloat(Number(value.token));
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return formatNumber(value);
    case "bigint":
      return value.toString();
    case "string":
      return pyString(value);
  }
  if (Array.isArray(value)) return "[" + value.map((v) => canonical(v)).join(",") + "]";
  if (value instanceof Date) return pyString(value.toISOString());
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort(compareCodePoints);
    return "{" + keys.map((k) => pyString(k) + ":" + canonical(obj[k])).join(",") + "}";
  }
  return pyString(String(value));
}

/** Python json.dumps(entry, sort_keys=True): sorted keys, default separators. */
export function pyDumpsSorted(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof PyFloat) return formatPyFloat(value.value);
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return formatNumber(value);
    case "string":
      return pyString(value);
  }
  if (Array.isArray(value)) return "[" + value.map((v) => pyDumpsSorted(v)).join(", ") + "]";
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort(compareCodePoints);
    return "{" + keys.map((k) => pyString(k) + ": " + pyDumpsSorted(obj[k])).join(", ") + "}";
  }
  return pyString(String(value));
}

/** Parse JSON text, keeping number tokens so 1 and 1.0 stay distinct. */
export function parsePreservingNumbers(text: string): unknown {
  let i = 0;
  const n = text.length;
  const ws = () => {
    while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  function fail(msg: string): never {
    throw new SyntaxError(msg + " at position " + i);
  }
  function parseString(): string {
    i++; // opening quote
    let out = "";
    while (i < n) {
      const ch = text[i++];
      if (ch === '"') return out;
      if (ch === "\\") {
        const e = text[i++];
        switch (e) {
          case '"': out += '"'; break;
          case "\\": out += "\\"; break;
          case "/": out += "/"; break;
          case "b": out += "\b"; break;
          case "f": out += "\f"; break;
          case "n": out += "\n"; break;
          case "r": out += "\r"; break;
          case "t": out += "\t"; break;
          case "u": {
            const hex = text.slice(i, i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("bad unicode escape");
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
            break;
          }
          default: fail("bad escape");
        }
      } else {
        if (ch.charCodeAt(0) < 0x20) fail("control character in string");
        out += ch;
      }
    }
    return fail("unterminated string");
  }
  function parseValue(): unknown {
    ws();
    if (i >= n) fail("unexpected end");
    const ch = text[i];
    if (ch === "{") {
      i++;
      const obj: Record<string, unknown> = {};
      ws();
      if (text[i] === "}") { i++; return obj; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail("expected key");
        const key = parseString();
        ws();
        if (text[i] !== ":") fail("expected colon");
        i++;
        Object.defineProperty(obj, key, { value: parseValue(), enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return obj; }
        fail("expected comma or end of object");
      }
    }
    if (ch === "[") {
      i++;
      const arr: unknown[] = [];
      ws();
      if (text[i] === "]") { i++; return arr; }
      for (;;) {
        arr.push(parseValue());
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return arr; }
        fail("expected comma or end of array");
      }
    }
    if (ch === '"') return parseString();
    if (text.startsWith("true", i)) { i += 4; return true; }
    if (text.startsWith("false", i)) { i += 5; return false; }
    if (text.startsWith("null", i)) { i += 4; return null; }
    // Python's json module also accepts NaN, Infinity and -Infinity.
    for (const lit of ["NaN", "Infinity", "-Infinity"]) {
      if (text.startsWith(lit, i)) { i += lit.length; return new RawNumber(lit); }
    }
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (m) { i += m[0].length; return new RawNumber(m[0]); }
    return fail("unexpected character");
  }
  const v = parseValue();
  ws();
  if (i !== n) fail("extra data");
  return v;
}
