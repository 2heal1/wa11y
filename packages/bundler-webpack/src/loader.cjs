const path = require("node:path");
const { pathToFileURL } = require("node:url");

let cachedModulePromise = null;

function loadPluginModule() {
  if (!cachedModulePromise) {
    const distIndex = path.resolve(__dirname, "./index.js");
    cachedModulePromise = import(pathToFileURL(distIndex).href);
  }
  return cachedModulePromise;
}

module.exports = function wa11yPreLoader(source) {
  const callback = this.async();
  const options = typeof this.getOptions === "function" ? this.getOptions() : {};
  const resourcePath = this.resourcePath;
  const fallbackRoot = this.rootContext || process.cwd();

  loadPluginModule()
    .then((mod) => {
      const transformed = mod.runWa11yLoaderTransform(
        String(source),
        resourcePath,
        options.registryId || "",
        options.rootContext || fallbackRoot,
      );
      callback(null, transformed);
    })
    .catch((err) => {
      callback(err);
    });
};
