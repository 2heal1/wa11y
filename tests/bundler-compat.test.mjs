import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { rspack } from "@rspack/core";
import webpack from "webpack";
import { Wa11yPlugin } from "../packages/bundler-webpack/dist/index.js";

// Tiny inline TS->JS loader for Webpack 5 test so Webpack needs zero external native loaders
const tsPkgPath = path.resolve(process.cwd(), "node_modules/typescript");
const tsTranspileLoaderPath = path.join(os.tmpdir(), "wa11y-ts-loader.cjs");
fs.writeFileSync(
  tsTranspileLoaderPath,
  `const ts = require(${JSON.stringify(tsPkgPath)});
module.exports = function(source) {
  const out = ts.transpileModule(String(source), {
    fileName: this.resourcePath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  return out.outputText;
};`,
);

function createFixtureProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa11y-bundler-test-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });

  // Module 1: Multiple components in one file + hoisted function + UNUSED component for tree-shaking check
  fs.writeFileSync(
    path.join(dir, "src/widgets.tsx"),
    `import React, { memo, useState } from "react";

interface BadgeProps {
  /** Order payment state */
  status: "pending" | "paid" | "refunded";
}

export const StatusBadge = memo(({ status }: BadgeProps) => {
  return <span className="badge">{status}</span>;
});

export function OrderEditor({ initial }: { initial: string }) {
  const [val, setVal] = useState(initial);
  const [confirmed, setConfirmed] = useState(false);
  return (
    <div>
      <HelperFooter text={val} />
      <input value={val} onChange={(e) => setVal(e.target.value)} />
      <button disabled={!confirmed || val === initial}>保存修改</button>
    </div>
  );
}

function HelperFooter({ text }: { text: string }) {
  return <footer>{text}</footer>;
}

export function UnusedDeadSecretWidget() {
  return <div>THIS_SHOULD_BE_TREE_SHAKEN</div>;
}
`,
  );

  // Module 2: Async lazy-loaded chunk
  fs.writeFileSync(
    path.join(dir, "src/LazyRefundModal.tsx"),
    `import React, { useState } from "react";

export default function LazyRefundModal() {
  const [reason, setReason] = useState("");
  return (
    <div role="dialog" aria-modal="true">
      <input value={reason} onChange={(e) => setReason(e.target.value)} />
      <button disabled={reason.trim().length < 5}>确认退款</button>
    </div>
  );
}
`,
  );

  // Module 3: Entry joining multiple chunks + Routes
  fs.writeFileSync(
    path.join(dir, "src/index.tsx"),
    `import React, { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { OrderEditor, StatusBadge } from "./widgets";

const LazyRefundModal = lazy(() => import("./LazyRefundModal"));

function AppRoot() {
  return (
    <BrowserRouter>
      <StatusBadge status="paid" />
      <Routes>
        <Route path="/orders/edit" element={<OrderEditor initial="A" />} />
        <Route path="/orders/refund" element={<Suspense fallback={null}><LazyRefundModal /></Suspense>} />
      </Routes>
    </BrowserRouter>
  );
}

const el = document.getElementById("root");
if (el) createRoot(el).render(<AppRoot />);
`,
  );

  return dir;
}

function runCompiler(compiler) {
  return new Promise((resolve, reject) => {
    compiler.run((err, stats) => {
      if (err) return reject(err);
      if (stats?.hasErrors()) {
        return reject(new Error(stats.toString({ errors: true })));
      }
      compiler.close(() => resolve(stats));
    });
  });
}

async function verifyBundler(name, buildFn) {
  const fixtureDir = createFixtureProject();
  const outDir = path.join(fixtureDir, "dist-" + name);
  await buildFn(fixtureDir, outDir);

  const files = fs.readdirSync(outDir);
  const jsFiles = files.filter((f) => f.endsWith(".js"));
  assert.ok(jsFiles.length >= 2, `${name}: expected multiple code-split JS chunks, got ${jsFiles.join(", ")}`);
  assert.ok(files.includes("agent-map.json"), `${name}: expected agent-map.json sidecar`);

  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "agent-map.json"), "utf8"));
  const compNames = Object.values(manifest.components).map((c) => c.name);

  // 1. Live components across main chunk, shared module, hoisted internal component, and lazy chunk must ALL be stitched
  for (const expected of ["AppRoot", "StatusBadge", "OrderEditor", "HelperFooter", "LazyRefundModal"]) {
    assert.ok(compNames.includes(expected), `${name}: missing live component ${expected} in ${compNames.join(", ")}`);
  }

  // 2. Unused dead component must be tree-shaken out of BOTH JS bundle AND agent-map.json!
  const allJs = jsFiles.map((f) => fs.readFileSync(path.join(outDir, f), "utf8")).join("\n");
  assert.ok(!allJs.includes("THIS_SHOULD_BE_TREE_SHAKEN"), `${name}: UnusedDeadSecretWidget was not tree-shaken from JS!`);
  assert.ok(!compNames.includes("UnusedDeadSecretWidget"), `${name}: UnusedDeadSecretWidget should be pruned from agent-map.json!`);

  // 3. Verify AST semantic extraction (Props enum, JSDoc, disabledRules, Routes)
  const badgeMeta = Object.values(manifest.components).find((c) => c.name === "StatusBadge");
  assert.deepEqual(badgeMeta.props.status.enumValues, ["pending", "paid", "refunded"]);
  assert.equal(badgeMeta.props.status.doc, "Order payment state");

  const editorMeta = Object.values(manifest.components).find((c) => c.name === "OrderEditor");
  assert.deepEqual(editorMeta.stateVars, ["val", "confirmed"]);
  assert.equal(editorMeta.disabledRules[0].controlHint, "保存修改");
  assert.equal(editorMeta.disabledRules[0].expr, "!confirmed || val === initial");

  const lazyMeta = Object.values(manifest.components).find((c) => c.name === "LazyRefundModal");
  assert.equal(lazyMeta.disabledRules[0].expr, "reason.trim().length < 5");

  const routePaths = manifest.routes.map((r) => `${r.path}->${r.component}`);
  assert.ok(routePaths.includes("/orders/edit->OrderEditor"), `${name}: missing route /orders/edit`);
  assert.ok(routePaths.includes("/orders/refund->LazyRefundModal"), `${name}: missing lazy route /orders/refund`);

  console.log(`✓ ${name} passed: ${jsFiles.length} chunks, ${compNames.length} live components stitched, dead component tree-shaken, sidecar size=${fs.statSync(path.join(outDir, "agent-map.json")).size}B`);
}

await verifyBundler("rspack", async (fixtureDir, outDir) => {
  const compiler = rspack({
    mode: "production",
    context: fixtureDir,
    entry: "./src/index.tsx",
    output: { path: outDir, filename: "[name].[contenthash:6].js", chunkFilename: "async.[name].[contenthash:6].js" },
    resolve: {
      extensions: [".tsx", ".ts", ".jsx", ".js"],
      modules: [path.resolve(process.cwd(), "node_modules")],
    },
    module: {
      rules: [
        {
          test: /\.[jt]sx?$/,
          exclude: /node_modules/,
          loader: "builtin:swc-loader",
          options: {
            jsc: {
              parser: { syntax: "typescript", tsx: true },
              transform: { react: { runtime: "automatic" } },
            },
          },
        },
      ],
    },
    plugins: [new Wa11yPlugin({ rootContext: fixtureDir })],
  });
  await runCompiler(compiler);
});

await verifyBundler("webpack5", async (fixtureDir, outDir) => {
  const compiler = webpack({
    mode: "production",
    context: fixtureDir,
    entry: "./src/index.tsx",
    output: { path: outDir, filename: "[name].[contenthash:6].js", chunkFilename: "async.[name].[contenthash:6].js" },
    resolve: {
      extensions: [".tsx", ".ts", ".jsx", ".js"],
      modules: [path.resolve(process.cwd(), "node_modules")],
    },
    module: {
      rules: [
        {
          test: /\.[jt]sx?$/,
          exclude: /node_modules/,
          loader: tsTranspileLoaderPath,
        },
      ],
    },
    plugins: [new Wa11yPlugin({ rootContext: fixtureDir })],
  });
  await runCompiler(compiler);
});

void ts;
