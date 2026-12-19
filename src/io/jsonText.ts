import { types } from "node:util";

const isRawJson = (
  JSON as typeof JSON & {
    isRawJSON?: (value: unknown) => value is { rawJSON: string };
  }
).isRawJSON;

// Node 20 cannot emit raw JSON from a replacer. Track BigInts by their position
// among string values, then unquote only those tokens without revisiting the input.
export function stringifyJson(value: unknown, space?: number): string {
  const bigIntPositions = new Set<number>();
  let stringPosition = 0;
  const json = JSON.stringify(
    value,
    (_key, val: unknown) => {
      if (typeof val === "bigint") {
        bigIntPositions.add(stringPosition++);
        return val.toString();
      }
      if (
        typeof val === "string" ||
        types.isStringObject(val) ||
        (isRawJson?.(val) && val.rawJSON.startsWith('"'))
      ) {
        stringPosition++;
      }
      return val;
    },
    space,
  );
  if (bigIntPositions.size === 0) return json;

  stringPosition = 0;
  // Match whole JSON strings (including escapes); a following colon identifies a key.
  return json.replace(
    /"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/g,
    (token: string, key: string | undefined) => {
      if (key !== undefined) return token;
      return bigIntPositions.has(stringPosition++) ? token.slice(1, -1) : token;
    },
  );
}

// reformatJson re-indents JSON text the way JSON.stringify(JSON.parse(text), null, space)
// would, but copies every number and string token verbatim. A parse round trip turns
// integers above 2^53 into the nearest double, which silently changes ids in the views
// that only meant to change whitespace. Throws on invalid JSON, like JSON.parse.
export function reformatJson(text: string, space?: number): string {
  JSON.parse(text);
  const indent = space ? " ".repeat(space) : "";
  let out = "";
  let depth = 0;
  const newline = () => (indent ? "\n" + indent.repeat(depth) : "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      out += text.slice(i, end + 1);
      i = end;
    } else if (ch === "{" || ch === "[") {
      const close = ch === "{" ? "}" : "]";
      let next = i + 1;
      while (/\s/.test(text[next]!)) next++;
      if (text[next] === close) {
        out += ch + close;
        i = next;
      } else {
        depth++;
        out += ch + newline();
      }
    } else if (ch === "}" || ch === "]") {
      depth--;
      out += newline() + ch;
    } else if (ch === ",") {
      out += "," + newline();
    } else if (ch === ":") {
      out += indent ? ": " : ":";
    } else if (!/\s/.test(ch)) {
      out += ch;
    }
  }
  return out;
}
