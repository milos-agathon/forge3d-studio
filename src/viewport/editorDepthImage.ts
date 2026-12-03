import { Color, CustomBlending, DstAlphaFactor, Material, Mesh, Line, NoBlending, OneFactor, Points, ShaderMaterial, ZeroFactor,
  type Scene, type WebGLRenderer } from "three";
import { polygonRenderOrder } from "./polygonMesh";

/** Replay the editor's visible materials so masks, displaced geometry and
 * helper coverage have the same silhouette in the depth and colour images. */
export class EditorDepthImage {
  private materials = new WeakMap<Material, Material>();
  private paneMasks = new WeakMap<Material, Material>();
  private readonly skipped = Object.assign(new Material(), {visible: false});

  private packed(source: Material, mode: "surface" | "pane" | "proxy" = "surface") {
    if (!source.colorWrite && mode !== "proxy") return source;
    const pane = mode === "pane";
    const cache = pane ? this.paneMasks : this.materials;
    let material = cache.get(source);
    if (!material) {
      material = source.clone();
      material.onBeforeCompile = (shader, renderer) => {
        source.onBeforeCompile.call(source, shader, renderer);
        // Keep clipping and alpha discard. Spacing the exponent codes apart
        // protects them when multisample coverage is resolved to eight bits.
        shader.fragmentShader = shader.fragmentShader.replace(/void\s+main\s*\(\s*(?:void)?\s*\)/, "void editorSurfaceMain()") + `
        void main() {
          editorSurfaceMain();
          if (gl_FragColor.a <= 0.) discard;
          float distanceFromFar = max(1. - ${pane ? "1." : source.depthTest ? "gl_FragCoord.z" : "0."}, exp2(-24.));
          float exponent = floor(log2(distanceFromFar));
          uint mantissa = uint(round((distanceFromFar * exp2(-exponent) - 1.) * 65535.));
          gl_FragColor = vec4(-exponent * 8., float(mantissa >> 8u), float(mantissa & 255u), 255.) / 255.;
        }`;
      };
      material.customProgramCacheKey = () => "studio-editor-depth-" + pane + source.depthTest + source.customProgramCacheKey();
      cache.set(source, material);
      const depth = material;
      const dispose = () => {
        depth.dispose();
        cache.delete(source);
        source.removeEventListener("dispose", dispose);
      };
      source.addEventListener("dispose", dispose);
    }
    // Material edits may update uniforms without recompiling the source.
    material.copy(source);
    if (source instanceof ShaderMaterial && material instanceof ShaderMaterial) material.uniforms = source.uniforms;
    material.depthWrite = !pane;
    material.blending = NoBlending;
    if (mode === "proxy") {
      // The WebGPU terrain and objects contribute depth beneath a pane, but
      // contribute no editor colour at uncovered multisample locations.
      material.colorWrite = true;
      material.blending = CustomBlending;
      material.blendSrc = DstAlphaFactor;
      material.blendDst = ZeroFactor;
      material.blendSrcAlpha = ZeroFactor;
      material.blendDstAlpha = OneFactor;
    }
    return material;
  }

  capture(renderer: WebGLRenderer, scene: Scene, beforeOrderedInk: boolean, draw: () => void) {
    const saved: { surface: Mesh | Line | Points; material: Material | Material[] }[] = [];
    const clear = renderer.getClearColor(new Color()), alpha = renderer.getClearAlpha();
    const shadows = renderer.shadowMap.autoUpdate;
    const autoClear = renderer.autoClear;
    const early = (m: Material, order: number) => m.visible && m.colorWrite && !m.depthWrite &&
      (!m.transparent || order < polygonRenderOrder);
    const substitute = (replacement: (source: Material, order: number) => Material) => {
      for (const {surface,material} of saved) {
        const replace = (m: Material) => replacement(m,surface.renderOrder);
        surface.material = Array.isArray(material) ? material.map(replace) : replace(material);
      }
    };
    try {
      let paneCoverage = false;
      scene.traverseVisible(surface => {
        if (!(surface instanceof Mesh || surface instanceof Line || surface instanceof Points)) return;
        const material = surface.material;
        saved.push({surface, material});
        if (beforeOrderedInk && !paneCoverage) paneCoverage = Array.isArray(material)
          ? material.some(m => early(m,surface.renderOrder)) : early(material,surface.renderOrder);
      });
      renderer.shadowMap.autoUpdate = false;
      // Uncovered samples contribute zero to colour and coverage. The GPU
      // import unpremultiplies the resolved values to recover surface depth.
      renderer.setClearColor(0,0);
      if (paneCoverage) {
        // A blended pane contributes colour before Field's translucent fills and strokes,
        // but does not write depth. Mark those samples at far depth first.
        substitute((m,order) => early(m,order) ? this.packed(m,"pane") : this.skipped);
        draw();
        renderer.autoClear = false;
      }
      substitute((m,order) => {
        if (paneCoverage && early(m,order)) return this.skipped;
        if (paneCoverage && !m.colorWrite && m.depthWrite) return this.packed(m,"proxy");
        return this.packed(m);
      });
      draw();
    } finally {
      for (const {surface,material} of saved) surface.material = material;
      renderer.shadowMap.autoUpdate = shadows;
      renderer.autoClear = autoClear;
      renderer.setClearColor(clear,alpha);
    }
  }
}
