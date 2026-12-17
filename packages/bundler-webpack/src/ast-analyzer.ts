import { createHash } from "node:crypto";
import path from "node:path";
import ts from "typescript";
import type {
  DisabledRuleMeta,
  PropSchemaMeta,
  RouteMeta,
  SidecarComponentMeta,
} from "@wa11y/protocol";

export interface ModuleAnalysisResult {
  transformedCode: string;
  components: SidecarComponentMeta[];
  routes: RouteMeta[];
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function shortComponentId(relPath: string, symbolName: string): string {
  const digest = createHash("sha1")
    .update(`${relPath.replace(/\\/g, "/")}#${symbolName}`)
    .digest("hex")
    .slice(0, 6);
  return `c_${digest}`;
}

function containsJsx(node: ts.Node): boolean {
  let found = false;
  function visit(n: ts.Node) {
    if (found) return;
    if (
      ts.isJsxElement(n) ||
      ts.isJsxSelfClosingElement(n) ||
      ts.isJsxFragment(n)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
  return found;
}

function getJsDocComment(node: ts.Node): string | undefined {
  const docs = ts.getJSDocCommentsAndTags(node);
  for (const d of docs) {
    if (ts.isJSDoc(d) && d.comment) {
      return typeof d.comment === "string"
        ? d.comment.trim()
        : d.comment.map((p) => p.text).join("").trim();
    }
  }
  return undefined;
}

function extractJsxStaticText(node: ts.JsxElement | ts.JsxSelfClosingElement, sf: ts.SourceFile): string {
  const attrs = ts.isJsxElement(node)
    ? node.openingElement.attributes.properties
    : node.attributes.properties;
  for (const attr of attrs) {
    if (ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name)) {
      if ((attr.name.text === "aria-label" || attr.name.text === "title") && attr.initializer) {
        if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text.trim();
      }
    }
  }
  if (ts.isJsxSelfClosingElement(node)) return "";
  const parts: string[] = [];
  for (const child of node.children) {
    if (ts.isJsxText(child)) {
      const t = child.getText(sf).replace(/\s+/g, " ").trim();
      if (t) parts.push(t);
    }
  }
  return parts.join(" ").trim();
}

function collectTypeDeclarations(sf: ts.SourceFile): Map<string, ts.TypeNode | ts.InterfaceDeclaration> {
  const map = new Map<string, ts.TypeNode | ts.InterfaceDeclaration>();
  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      map.set(stmt.name.text, stmt);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      map.set(stmt.name.text, stmt.type);
    }
  }
  return map;
}

function parsePropsFromType(
  typeNode: ts.TypeNode | undefined,
  typeMap: Map<string, ts.TypeNode | ts.InterfaceDeclaration>,
  sf: ts.SourceFile,
): Record<string, PropSchemaMeta> | undefined {
  if (!typeNode) return undefined;
  let members: ts.NodeArray<ts.TypeElement> | undefined;

  if (ts.isTypeLiteralNode(typeNode)) {
    members = typeNode.members;
  } else if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const target = typeMap.get(typeNode.typeName.text);
    if (target) {
      if (ts.isInterfaceDeclaration(target)) members = target.members;
      else if (ts.isTypeLiteralNode(target)) members = target.members;
    }
  }

  if (!members || members.length === 0) return undefined;
  const out: Record<string, PropSchemaMeta> = {};

  for (const m of members) {
    if (ts.isPropertySignature(m) && m.name && ts.isIdentifier(m.name)) {
      const propName = m.name.text;
      const propType = m.type ? m.type.getText(sf).replace(/\s+/g, " ").trim() : "unknown";
      const enumValues: string[] = [];
      if (m.type && ts.isUnionTypeNode(m.type)) {
        for (const ut of m.type.types) {
          if (ts.isLiteralTypeNode(ut) && ts.isStringLiteral(ut.literal)) {
            enumValues.push(ut.literal.text);
          }
        }
      }
      const doc = getJsDocComment(m);
      out[propName] = {
        type: propType,
        ...(m.questionToken ? { optional: true } : {}),
        ...(doc ? { doc } : {}),
        ...(enumValues.length > 0 ? { enumValues } : {}),
      };
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function analyzeComponentBody(
  fnNode: ts.FunctionLikeDeclaration,
  typeMap: Map<string, ts.TypeNode | ts.InterfaceDeclaration>,
  sf: ts.SourceFile,
): Pick<SidecarComponentMeta, "props" | "stateVars" | "disabledRules" | "links"> & {
  routes: RouteMeta[];
} {
  const firstParam = fnNode.parameters[0];
  const props = parsePropsFromType(firstParam?.type, typeMap, sf);
  const stateVars: string[] = [];
  const disabledRules: DisabledRuleMeta[] = [];
  const links = new Set<string>();
  const routes: RouteMeta[] = [];

  function walk(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isArrayBindingPattern(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      const callee = node.initializer.expression;
      const calleeName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (calleeName === "useState" || calleeName === "useReducer") {
        const firstElem = node.name.elements[0];
        if (firstElem && ts.isBindingElement(firstElem) && ts.isIdentifier(firstElem.name)) {
          stateVars.push(firstElem.name.text);
        }
      }
    }

    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tagName = opening.tagName.getText(sf);
      const attrs = opening.attributes.properties;

      let routePath: string | undefined;
      let routeComp: string | undefined;

      for (const attr of attrs) {
        if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name)) continue;
        const attrName = attr.name.text;

        if (attrName === "disabled" && attr.initializer && ts.isJsxExpression(attr.initializer)) {
          const exprNode = attr.initializer.expression;
          if (
            exprNode &&
            exprNode.kind !== ts.SyntaxKind.TrueKeyword &&
            exprNode.kind !== ts.SyntaxKind.FalseKeyword
          ) {
            const exprText = exprNode.getText(sf).replace(/\s+/g, " ").trim();
            const hint = extractJsxStaticText(node, sf);
            disabledRules.push({
              ...(hint ? { controlHint: hint } : {}),
              expr: exprText,
            });
          }
        }

        if ((tagName === "Link" || tagName === "NavLink") && attrName === "to" && attr.initializer) {
          if (ts.isStringLiteral(attr.initializer)) {
            links.add(attr.initializer.text);
          } else if (
            ts.isJsxExpression(attr.initializer) &&
            attr.initializer.expression &&
            ts.isTemplateExpression(attr.initializer.expression)
          ) {
            links.add(attr.initializer.expression.getText(sf).replace(/`/g, ""));
          }
        }

        if (tagName === "Route") {
          if (attrName === "path" && attr.initializer && ts.isStringLiteral(attr.initializer)) {
            routePath = attr.initializer.text;
          }
          if (attrName === "element" && attr.initializer && ts.isJsxExpression(attr.initializer)) {
            const raw = attr.initializer.expression?.getText(sf) ?? "";
            const compMatches = [...raw.matchAll(/<([A-Z][A-Za-z0-9_]*)/g)].map((m) => m[1]);
            const targetComp =
              compMatches.find((c) => c !== "LoadingPage" && c !== "Suspense" && c !== "Navigate") ??
              compMatches[0];
            if (targetComp && targetComp !== "Navigate") routeComp = targetComp;
          }
        }
      }

      if (tagName === "Route" && routePath && routePath !== "*") {
        routes.push({ path: routePath, ...(routeComp ? { component: routeComp } : {}) });
      }
    }

    ts.forEachChild(node, walk);
  }

  if (fnNode.body) walk(fnNode.body);

  return {
    ...(props ? { props } : {}),
    ...(stateVars.length > 0 ? { stateVars } : {}),
    ...(disabledRules.length > 0 ? { disabledRules } : {}),
    ...(links.size > 0 ? { links: [...links] } : {}),
    routes,
  };
}

function unwrapReactComponentInitializer(expr: ts.Expression): ts.FunctionLikeDeclaration | undefined {
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
    return expr;
  }
  if (ts.isCallExpression(expr) && expr.arguments.length > 0) {
    const calleeText = expr.expression.getText();
    if (/(?:^|\.)(?:memo|forwardRef)$/.test(calleeText)) {
      return unwrapReactComponentInitializer(expr.arguments[0]!);
    }
  }
  return undefined;
}

function applyEdits(source: string, edits: TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = source;
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return out;
}

export function analyzeAndTransformModule(
  sourceCode: string,
  absoluteFilePath: string,
  rootContext: string,
): ModuleAnalysisResult {
  const relPath = path.relative(rootContext, absoluteFilePath).replace(/\\/g, "/");
  const scriptKind = absoluteFilePath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : absoluteFilePath.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(
    relPath,
    sourceCode,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );

  const typeMap = collectTypeDeclarations(sf);
  const components: SidecarComponentMeta[] = [];
  const allRoutes: RouteMeta[] = [];
  const edits: TextEdit[] = [];
  const hoistedBindings: string[] = [];

  let lastImportEnd = 0;
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      lastImportEnd = stmt.getEnd();
    }
  }

  for (const stmt of sf.statements) {
    // 1. Top-level function declaration: [export] [default] function OrderList(...)
    if (ts.isFunctionDeclaration(stmt) && stmt.name && /^[A-Z]/.test(stmt.name.text) && stmt.body) {
      if (containsJsx(stmt.body)) {
        const compName = stmt.name.text;
        const innerName = `__wa11y_${compName}`;
        const aid = shortComponentId(relPath, compName);
        const doc = getJsDocComment(stmt);
        const details = analyzeComponentBody(stmt, typeMap, sf);
        allRoutes.push(...details.routes);
        components.push({
          aid,
          name: compName,
          file: relPath,
          ...(doc ? { doc } : {}),
          ...(details.props ? { props: details.props } : {}),
          ...(details.stateVars ? { stateVars: details.stateVars } : {}),
          ...(details.disabledRules ? { disabledRules: details.disabledRules } : {}),
          ...(details.links ? { links: details.links } : {}),
        });

        const modifiers = ts.getModifiers(stmt) ?? [];
        const hasExport = modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        const hasDefault = modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

        // Strip export / default from hoisted inner function declaration and rename to __wa11y_<Name>
        const fnKeywordStart = stmt.getStart(sf);
        const nameEnd = stmt.name.getEnd();
        const isAsync = modifiers.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
        edits.push({
          start: fnKeywordStart,
          end: nameEnd,
          replacement: `${isAsync ? "async " : ""}function ${innerName}`,
        });

        // Bind const <Name> = /*#__PURE__*/ __wa11yTag(__wa11y_<Name>, "c_xxxxxx") right after imports
        // so both hoisted call-sites AND full dead-code tree-shaking work seamlessly!
        if (hasExport && hasDefault) {
          hoistedBindings.push(
            `const ${compName} = /*#__PURE__*/ __wa11yTag(${innerName}, "${aid}"); export default ${compName};`,
          );
        } else if (hasExport) {
          hoistedBindings.push(
            `export const ${compName} = /*#__PURE__*/ __wa11yTag(${innerName}, "${aid}");`,
          );
        } else {
          hoistedBindings.push(
            `const ${compName} = /*#__PURE__*/ __wa11yTag(${innerName}, "${aid}");`,
          );
        }
      }
    }

    // 2. Top-level variable statement: [export] const OrderList = memo((...) => ...)
    if (ts.isVariableStatement(stmt)) {
      const doc = getJsDocComment(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && /^[A-Z]/.test(decl.name.text) && decl.initializer) {
          const fnNode = unwrapReactComponentInitializer(decl.initializer);
          if (fnNode && containsJsx(fnNode)) {
            const compName = decl.name.text;
            const aid = shortComponentId(relPath, compName);
            const details = analyzeComponentBody(fnNode, typeMap, sf);
            allRoutes.push(...details.routes);
            components.push({
              aid,
              name: compName,
              file: relPath,
              ...(doc ? { doc } : {}),
              ...(details.props ? { props: details.props } : {}),
              ...(details.stateVars ? { stateVars: details.stateVars } : {}),
              ...(details.disabledRules ? { disabledRules: details.disabledRules } : {}),
              ...(details.links ? { links: details.links } : {}),
            });

            const initStart = decl.initializer.getStart(sf);
            const initEnd = decl.initializer.getEnd();
            const origExpr = sourceCode.slice(initStart, initEnd);
            edits.push({
              start: initStart,
              end: initEnd,
              replacement: `/*#__PURE__*/ __wa11yTag((${origExpr}), "${aid}")`,
            });
          }
        }
      }
    }
  }

  if (components.length === 0) {
    return { transformedCode: sourceCode, components: [], routes: allRoutes };
  }

  const helperHeader = [
    "",
    "/*#__NO_SIDE_EFFECTS__*/ function __wa11yTag<T>(c: T, id: string): T {",
    "  if (!c || (typeof c !== 'function' && typeof c !== 'object')) return c;",
    "  try {",
    "    Object.defineProperty(c, '__aid', { value: id, configurable: true });",
    "    const anyC = c as Record<string, unknown>;",
    "    if (typeof anyC.type === 'function') Object.defineProperty(anyC.type, '__aid', { value: id, configurable: true });",
    "    if (typeof anyC.render === 'function') Object.defineProperty(anyC.render, '__aid', { value: id, configurable: true });",
    "  } catch {}",
    "  return c;",
    "}",
    ...hoistedBindings,
    "",
  ].join("\n");

  const helperHeaderJs =
    scriptKind === ts.ScriptKind.JSX
      ? helperHeader.replace("<T>(c: T, id: string): T", "(c, id)").replace(" as Record<string, unknown>", "")
      : helperHeader;

  edits.push({
    start: lastImportEnd,
    end: lastImportEnd,
    replacement: helperHeaderJs,
  });

  return {
    transformedCode: applyEdits(sourceCode, edits),
    components,
    routes: allRoutes,
  };
}
