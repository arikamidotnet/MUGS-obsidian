const esbuild = require("esbuild")
const path = require("path")
const fs = require("fs")
const builtins = require("builtin-modules").default || require("builtin-modules")

// Embed the plugin stylesheet into main.js so the UI is self-contained (no
// separate styles.css to copy when installing). Missing file -> empty string.
const cssPath = path.join(__dirname, "styles.css")
let __MUGS_CSS__ = ""
try { __MUGS_CSS__ = fs.readFileSync(cssPath, "utf8") } catch (e) { /* optional */ }

// Optional built-in GitLab OAuth Application ID (gitlab.com distribution app).
// Set MUGS_GITLAB_CLIENT_ID at build time to make GitLab OAuth a one-button
// flow; unset -> users enter their own Application ID (self-hosted instances).
const __MUGS_GITLAB_CLIENT_ID__ = process.env.MUGS_GITLAB_CLIENT_ID || ""

const banner = `/*
MUGS — Multi-User Git Sync.
This bundle is the development build (unminified). Run "npm run dev" to watch.
*/`

const context = await esbuild.context({
  banner: { js: banner },
  entryPoints: ["src/main.ts"],
  define: { __MUGS_CSS__: JSON.stringify(__MUGS_CSS__), __MUGS_GITLAB_CLIENT_ID__: JSON.stringify(__MUGS_GITLAB_CLIENT_ID__) },
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    // node:-prefixed built-ins (e.g. node:child_process) resolve from the
    // Electron/Node runtime at load time; leave them external.
    "node:*",
    ...builtins,
  ],
  format: "cjs",
  target: "es2018",
  logLevel: "info",
  sourcemap: "inline",
  treeShaking: true,
  outfile: "main.js",
  watch: true,
})

await context.watch()
