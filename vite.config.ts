import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const threeBuild = decodeURIComponent(new URL("./node_modules/three/build/", import.meta.url).pathname)
  .replace(/^\/(?=[A-Za-z]:\/)/, "");

// Tauri drives the dev server: fixed port, no screen clearing, and the Rust
// tree excluded from the file watcher (Cargo owns those rebuilds).
export default defineConfig({
  plugins: [react(), {
    name: "studio-three-core",
    enforce: "pre",
    resolveId(source, importer) {
      if (source !== "three") return;
      // Share the same core constructors with the renderer and the loaders.
      // The WebGL build reexports them and supplies LineMaterial's shaders.
      const path = importer?.split(/[?#]/, 1)[0].replaceAll("\\", "/");
      const editor = path?.endsWith("/viewport/threeEditor.ts") || path?.endsWith("/lines/LineMaterial.js");
      return threeBuild + (editor ? "three.module.js" : "three.core.js");
    },
  }],
  optimizeDeps: { exclude: ["three"] },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // Same isolation as the shell. The Compatibility renderer shares memory
    // between threads only on an isolated page.
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
    watch: {
      ignored: ["**/src-tauri/**", "**/crates/**", "**/target/**", "**/node_modules/**"],
    },
  },
  build: {
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Keep the compatibility renderer's shared data helpers out of the
          // app chunk, which also owns the existing three.js camera and assets.
          if (/\/src\/(viewport\/(assetIdentity|colormap|viewMath|frameMemory)|state\/performanceProfile)\.ts$/.test(id.replaceAll("\\", "/"))) {
            return "viewport-shared";
          }
        },
      },
    },
  },
});
