module.exports = function wa11yAutoMountLoader() {
  const opts = typeof this.getOptions === "function" ? this.getOptions() : {};
  const runtimeSpecifier = opts.runtimeSpecifier || "@wa11y/react-runtime";
  const runtimeOptions = {
    manifestUrl: opts.manifestUrl || "./agent-map.json",
    enableWebMcp: opts.enableWebMcp !== false,
    failClosedOnDanger: opts.failClosedOnDanger !== false,
  };

  return `if (typeof window !== "undefined") {
  var __qs = new URLSearchParams(window.location.search);
  if (__qs.get("wa11y") !== "off") {
    var __boot = function () {
      import(/* webpackChunkName: "wa11y-runtime" */ ${JSON.stringify(runtimeSpecifier)})
        .then(function (m) {
          if (!window.__WA11Y_RUNTIME__ && m && typeof m.createWa11yRuntime === "function") {
            m.createWa11yRuntime(${JSON.stringify(runtimeOptions)});
          }
        })
        .catch(function () {});
    };
    if (
      (typeof document !== "undefined" && document.modelContext) ||
      (typeof navigator !== "undefined" && navigator.modelContext) ||
      __qs.has("wa11y") ||
      typeof window.requestIdleCallback !== "function"
    ) {
      __boot();
    } else {
      window.requestIdleCallback(__boot, { timeout: 1500 });
    }
  }
}
`;
};
