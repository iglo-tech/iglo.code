import { defineRule, type ESTree } from "@oxlint/plugins";

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "document", "frames", "top"]);
// Nothing else has properties of these names, so an alias of `window` does not hide them.
const UNIQUE_NAMES = new Set(["localStorage", "sessionStorage", "indexedDB", "cookieStore"]);
const STORAGE_NAMES = new Set([...UNIQUE_NAMES, "caches", "cookie"]);

const MESSAGE =
  "Browser storage goes through ~/browserStorage, where every key states why it stays in one browser. " +
  "A preference does not belong there: add it to ClientSettingsSchema and read it with useSharedPreference.";

const textOf = (node: ESTree.Node | null | undefined): string | undefined => {
  if (!node) return undefined;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
};

const withoutTypes = (node: ESTree.Node): ESTree.Node =>
  node.type === "TSAsExpression" ||
  node.type === "TSNonNullExpression" ||
  node.type === "TSSatisfiesExpression" ||
  node.type === "ParenthesizedExpression"
    ? withoutTypes(node.expression)
    : node;

const isGlobalObject = (node: ESTree.Node): boolean => {
  const object = withoutTypes(node);
  return object.type === "Identifier"
    ? GLOBAL_OBJECTS.has(object.name)
    : object.type === "MemberExpression" && GLOBAL_OBJECTS.has(textOf(object.property) ?? "");
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require every browser storage key of the web client to be registered.",
    },
  },
  create(context) {
    const report = (node: ESTree.Node) => context.report({ node, message: MESSAGE });
    return {
      MemberExpression(node) {
        const name =
          node.computed && node.property.type === "Identifier" ? undefined : textOf(node.property);
        if (!name || !STORAGE_NAMES.has(name)) return;
        if (UNIQUE_NAMES.has(name) || isGlobalObject(node.object)) report(node);
      },
      ObjectPattern(node) {
        const { parent } = node;
        const ofGlobal =
          parent.type === "VariableDeclarator" && parent.init && isGlobalObject(parent.init);
        for (const property of node.properties) {
          if (property.type !== "Property") continue;
          const name = textOf(property.key) ?? "";
          if (UNIQUE_NAMES.has(name) || (ofGlobal && STORAGE_NAMES.has(name))) report(property);
        }
      },
      // A bare global. A local variable of the same name resolves to its own scope.
      "Program:exit"(node) {
        const scope = context.sourceCode.getScope(node);
        for (const reference of scope.through) {
          const { identifier } = reference;
          if (!STORAGE_NAMES.has(identifier.name) || identifier.name === "cookie") continue;
          report(identifier);
        }
      },
      CallExpression(node) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "persist") return;
        const options = node.arguments[1];
        if (options?.type !== "ObjectExpression") return;
        const name = options.properties.find(
          (property) => property.type === "Property" && textOf(property.key) === "name",
        );
        if (name?.type !== "Property") return;
        const { value } = name;
        if (
          value.type !== "CallExpression" ||
          value.callee.type !== "Identifier" ||
          value.callee.name !== "storageKey"
        )
          report(value);
      },
      TSAsExpression(node) {
        const { typeAnnotation } = node;
        if (
          typeAnnotation.type === "TSTypeReference" &&
          typeAnnotation.typeName.type === "Identifier" &&
          typeAnnotation.typeName.name === "BrowserStorageKey"
        )
          report(node);
      },
    };
  },
});
