#!/usr/bin/env node
/**
 * Pack, validate, and publish all @wa11y/* packages in topological order.
 * Supports npm Trusted Publishing (OIDC, npm >= 11.5.1, no NODE_AUTH_TOKEN)
 * as well as one-time local bootstrap publishes with `--otp <code>`.
 * Modeled after https://github.com/2heal1/divebell/blob/main/scripts/npm-release.mjs
 */
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REGISTRY = "https://registry.npmjs.org";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Topological publish order: protocol first, then dependents
const PACKAGE_DIRS = [
  "packages/protocol",
  "packages/bundler-webpack",
  "packages/react-runtime",
  "packages/agent",
];

const mode = process.argv[2];
if (!["check", "pack", "publish", "verify-version"].includes(mode)) {
  console.error(
    "Usage: node scripts/npm-release.mjs <check|pack|publish|verify-version> [--output-dir <path>] [--otp <code>] [--version <x.y.z>]",
  );
  process.exit(1);
}

function getOption(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

const otp = getOption("--otp");
const expectedVersionArg = getOption("--version")?.replace(/^v/, "");
if (otp !== undefined && mode !== "publish") {
  throw new Error("--otp is only supported in publish mode.");
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    cwd: opts.cwd ?? REPO_ROOT,
    stdio: opts.printOutput ? "inherit" : "pipe",
  });
  return res;
}

function runOrThrow(cmd, args, opts = {}) {
  const res = run(cmd, args, opts);
  if (res.status !== 0) {
    const safeArgs = args.map((a, i) => (args[i - 1] === "--otp" ? "***" : a));
    const detail = opts.printOutput ? "" : `\n${res.stdout || ""}${res.stderr || ""}`;
    throw new Error(`Command failed (${res.status}): ${cmd} ${safeArgs.join(" ")}${detail}`);
  }
  return res;
}

function compareSemver(a, b) {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

function requireNpmVersion(minVersion) {
  const out = runOrThrow("npm", ["--version"]).stdout.trim();
  if (compareSemver(out, minVersion) < 0) {
    throw new Error(`npm >= ${minVersion} is required for OIDC publishing (found ${out}).`);
  }
}

function isPublished(name, version) {
  const res = run("npm", ["view", `${name}@${version}`, "version", "--registry", REGISTRY]);
  return res.status === 0 && res.stdout.trim() === version;
}

async function readPackages() {
  const list = [];
  for (const dir of PACKAGE_DIRS) {
    const absDir = resolve(REPO_ROOT, dir);
    const pkg = JSON.parse(await readFile(join(absDir, "package.json"), "utf8"));
    list.push({ dir, absDir, pkg });
  }
  const versions = new Set(list.map((p) => p.pkg.version));
  if (versions.size !== 1) {
    throw new Error(
      `All @wa11y packages must share the same version. Found: ${list.map((p) => `${p.pkg.name}@${p.pkg.version}`).join(", ")}`,
    );
  }
  const rootPkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8"));
  const version = list[0].pkg.version;
  if (rootPkg.version !== version) {
    throw new Error(`Root package.json version (${rootPkg.version}) does not match packages (${version}).`);
  }
  // Verify internal @wa11y/* dependency pins match version
  for (const item of list) {
    for (const [dep, range] of Object.entries(item.pkg.dependencies ?? {})) {
      if (dep.startsWith("@wa11y/") && range !== version) {
        throw new Error(`${item.pkg.name} depends on ${dep}@${range}, expected ${version}.`);
      }
    }
  }
  return { version, packages: list };
}

async function validateArchive(archivePath, expectedName, expectedVersion) {
  const info = await stat(archivePath);
  if (!info.isFile() || info.size === 0) {
    throw new Error(`Missing or empty archive: ${archivePath}`);
  }
  const pkgRaw = runOrThrow("tar", ["-xOzf", archivePath, "package/package.json"]).stdout;
  const packed = JSON.parse(pkgRaw);
  if (packed.name !== expectedName || packed.version !== expectedVersion) {
    throw new Error(`Archive identity mismatch: got ${packed.name}@${packed.version}`);
  }
  const allDeps = Object.values({
    ...packed.dependencies,
    ...packed.optionalDependencies,
    ...packed.peerDependencies,
  });
  if (allDeps.some((v) => typeof v === "string" && (v.startsWith("workspace:") || v.startsWith("file:")))) {
    throw new Error(`${expectedName} archive contains unresolved workspace:/file: dependency.`);
  }
  const files = runOrThrow("tar", ["-tzf", archivePath]).stdout.split("\n").filter(Boolean);
  if (!files.includes("package/dist/index.js") || !files.includes("package/dist/index.d.ts")) {
    throw new Error(`${expectedName} archive missing compiled dist/index.js or dist/index.d.ts.`);
  }
  if (expectedName === "@wa11y/bundler-webpack") {
    for (const reqFile of [
      "package/dist/loader.cjs",
      "package/dist/auto-mount-loader.cjs",
      "package/dist/auto-mount-entry.mjs",
    ]) {
      if (!files.includes(reqFile)) {
        throw new Error(`${expectedName} archive missing ${reqFile}.`);
      }
    }
  }
}

async function waitForPublished(name, version) {
  for (let attempt = 1; attempt <= 10; attempt++) {
    if (isPublished(name, version)) return;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`Timed out waiting for ${name}@${version} to appear on ${REGISTRY}.`);
}

const { version, packages } = await readPackages();

if (expectedVersionArg && expectedVersionArg !== version) {
  throw new Error(`Expected version ${expectedVersionArg}, but packages are at ${version}.`);
}

if (mode === "verify-version") {
  console.log(JSON.stringify({ ok: true, version, packages: packages.map((p) => p.pkg.name) }, null, 2));
  process.exit(0);
}

if (mode === "check") {
  const status = packages.map((p) => ({
    name: p.pkg.name,
    version,
    published: isPublished(p.pkg.name, version),
  }));
  console.log(JSON.stringify({ ok: true, version, status }, null, 2));
  process.exit(0);
}

const outDir = resolve(REPO_ROOT, getOption("--output-dir") ?? "dist/npm-release");
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const archives = [];
for (const item of packages) {
  const filename = runOrThrow("npm", ["pack", "--pack-destination", outDir, "--silent"], {
    cwd: item.absDir,
  }).stdout
    .trim()
    .split("\n")
    .pop();
  const archivePath = join(outDir, filename);
  await validateArchive(archivePath, item.pkg.name, version);
  archives.push({ name: item.pkg.name, archivePath });
}

const published = [];
const skipped = [];

if (mode === "publish") {
  requireNpmVersion("11.5.1");
  for (const item of archives) {
    if (isPublished(item.name, version)) {
      console.log(`⏭️  Skipping ${item.name}@${version} (already published)`);
      skipped.push(item.name);
      continue;
    }
    console.log(`📦 Publishing ${item.name}@${version}...`);
    const publishArgs = [
      "publish",
      item.archivePath,
      "--access",
      "public",
      "--registry",
      REGISTRY,
      ...(otp === undefined ? [] : ["--otp", otp]),
    ];
    runOrThrow("npm", publishArgs, { printOutput: true });
    published.push(item.name);
  }
  for (const name of published) {
    await waitForPublished(name, version);
  }
}

console.log(JSON.stringify({ ok: true, version, outDir, archives, published, skipped }, null, 2));
