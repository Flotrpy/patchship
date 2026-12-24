import MagicString from "magic-string";
import { parseSync } from "oxc-parser";
import { transformSync } from "oxc-transform";

/** The parts of the syntax tree that are used here. */
interface Node {
  type: string;
  start: number;
  end: number;
  // biome-ignore lint/suspicious/noExplicitAny: the parser's full types are not needed
  [key: string]: any;
}

export interface Import {
  source: string;
  /** Imported name to local name. `*` is the whole module. */
  names: [imported: string, local: string][];
  start: number;
  end: number;
}

export interface Unwrapped {
  code: MagicString;
  useClient: boolean;
  useServer: boolean;
  imports: Import[];
  /** Exported name to an expression that gives its value. */
  exports: [name: string, value: string][];
  /** `export * from` sources. */
  stars: string[];
}

const nameOf = (node: Node): string => node.name ?? node.value;

function patternNames(node: Node | null): string[] {
  switch (node?.type) {
    case "Identifier":
      return [node.name];
    case "ObjectPattern":
      return node.properties.flatMap((p: Node) => patternNames(p.value ?? p.argument));
    case "ArrayPattern":
      return node.elements.flatMap((element: Node | null) => patternNames(element));
    case "AssignmentPattern":
      return patternNames(node.left);
    case "RestElement":
      return patternNames(node.argument);
    default:
      return [];
  }
}

/**
 * Reads plain JavaScript and takes the `export` keywords off, so that the
 * caller can export something else under the same names.
 */
export function unwrapExports(filename: string, source: string): Unwrapped {
  const parsed = parseSync(filename, source, { lang: "jsx", sourceType: "module" });
  const [error] = parsed.errors;
  if (error) throw new Error(`${filename}: ${error.message}`);
  const program = parsed.program as unknown as Node;
  const code = new MagicString(source);
  const result: Unwrapped = {
    code,
    useClient: false,
    useServer: false,
    imports: [],
    exports: [],
    stars: [],
  };
  let extra = 0;

  for (const node of program.body as Node[]) {
    if (node.type === "ExpressionStatement" && node.directive) {
      result.useClient ||= node.directive === "use client";
      result.useServer ||= node.directive === "use server";
    } else if (node.type === "ImportDeclaration") {
      const names = node.specifiers.map((specifier: Node): [string, string] => {
        if (specifier.type === "ImportNamespaceSpecifier") return ["*", specifier.local.name];
        if (specifier.type === "ImportDefaultSpecifier") return ["default", specifier.local.name];
        return [nameOf(specifier.imported), specifier.local.name];
      });
      result.imports.push({ source: node.source.value, names, start: node.start, end: node.end });
    } else if (node.type === "ExportAllDeclaration") {
      if (node.exported) {
        const local = `__ps_all${extra++}`;
        code.overwrite(node.start, node.end, `import * as ${local} from ${node.source.raw};`);
        const { start, end } = node;
        result.imports.push({ source: node.source.value, names: [["*", local]], start, end });
        result.exports.push([nameOf(node.exported), local]);
      } else {
        result.stars.push(node.source.value);
        code.remove(node.start, node.end);
      }
    } else if (node.type === "ExportNamedDeclaration" && node.declaration) {
      code.remove(node.start, node.declaration.start);
      const names =
        node.declaration.type === "VariableDeclaration"
          ? node.declaration.declarations.flatMap((item: Node) => patternNames(item.id))
          : [node.declaration.id.name];
      for (const name of names) result.exports.push([name, name]);
    } else if (node.type === "ExportNamedDeclaration" && node.source) {
      const names = node.specifiers.map((specifier: Node): [string, string] => {
        const local = `__ps_from${extra++}`;
        result.exports.push([nameOf(specifier.exported), local]);
        return [nameOf(specifier.local), local];
      });
      const list = names.map(([from, to]: [string, string]) => `${from} as ${to}`).join(", ");
      code.overwrite(node.start, node.end, `import { ${list} } from ${node.source.raw};`);
      result.imports.push({ source: node.source.value, names, start: node.start, end: node.end });
    } else if (node.type === "ExportNamedDeclaration") {
      for (const specifier of node.specifiers) {
        result.exports.push([nameOf(specifier.exported), nameOf(specifier.local)]);
      }
      code.remove(node.start, node.end);
    } else if (node.type === "ExportDefaultDeclaration") {
      const { declaration } = node;
      const isNamed = /^(Function|Class)Declaration$/.test(declaration.type) && declaration.id;
      if (isNamed) {
        code.remove(node.start, declaration.start);
        result.exports.push(["default", declaration.id.name]);
      } else {
        code.overwrite(node.start, declaration.start, "const __ps_default = ");
        result.exports.push(["default", "__ps_default"]);
      }
    }
  }
  return result;
}

/** Removes the types, which also drops imports that are only used as types. */
export function stripTypes(
  filename: string,
  source: string,
  jsx: "preserve" | "automatic",
  define: Record<string, string> = {},
) {
  const result = transformSync(filename, source, {
    lang: /\.[cm]?ts$/.test(filename) ? "ts" : "tsx",
    jsx: jsx === "preserve" ? "preserve" : { runtime: "automatic", development: false },
    target: "es2022",
    define,
  });
  const [error] = result.errors;
  if (error) throw new Error(error.codeframe ?? error.message);
  return result.code;
}
