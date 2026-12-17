import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rspack } from "@rspack/core";
import { Wa11yPlugin } from "../../packages/bundler-webpack/dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const distDir = path.join(__dirname, "dist");
const isServe = process.argv.includes("--serve");
const port = Number(process.env.PORT || "4173");

const config = {
  mode: "production",
  context: __dirname,
  entry: "./src/main.tsx",
  output: {
    path: distDir,
    publicPath: "./",
    filename: "assets/[name].[contenthash:6].js",
    chunkFilename: "assets/[name].[contenthash:6].js",
    cssFilename: "assets/[name].[contenthash:6].css",
    clean: true,
  },
  resolve: {
    extensions: [".tsx", ".ts", ".jsx", ".js"],
    modules: [path.join(repoRoot, "node_modules"), "node_modules"],
    alias: {
      "@wa11y/protocol": path.join(repoRoot, "packages/protocol/dist/index.js"),
      "@wa11y/react-runtime": path.join(repoRoot, "packages/react-runtime/dist/index.js"),
      "@wa11y/agent": path.join(repoRoot, "packages/agent/dist/index.js"),
    },
  },
  experiments: {
    css: true,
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
      {
        test: /\.css$/,
        type: "css",
      },
    ],
  },
  plugins: [
    new Wa11yPlugin({
      // Only instrument the sample business app; keep the inspector UI excluded.
      include: [path.join(__dirname, "src/CloudConsoleApp.tsx")],
    }),
    new rspack.HtmlRspackPlugin({
      template: path.join(__dirname, "index.html"),
      inject: "body",
    }),
  ],
};

function build() {
  return new Promise((resolve, reject) => {
    const compiler = rspack(config);
    compiler.run((err, stats) => {
      if (err) return reject(err);
      if (stats?.hasErrors()) {
        return reject(new Error(stats.toString({ errors: true, colors: false })));
      }
      compiler.close((closeErr) => {
        if (closeErr) return reject(closeErr);
        const manifestPath = path.join(distDir, "agent-map.json");
        const manifestBytes = fs.existsSync(manifestPath) ? fs.statSync(manifestPath).size : 0;
        console.log(`Built examples/playground -> ${distDir} (agent-map.json: ${manifestBytes} B)`);
        resolve();
      });
    });
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

await build();

if (isServe) {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    let rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "") || "index.html";
    let target = path.join(distDir, rel);
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      target = path.join(distDir, "index.html");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(target)] || "application/octet-stream" });
    fs.createReadStream(target).pipe(res);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`wa11y playground running at http://127.0.0.1:${port}`);
  });
}
