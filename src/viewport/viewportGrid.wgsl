struct GridFrame {
  projection: mat4x4f,
  spacing: vec2f,
  datum: f32,
  exaggeration: f32,
  heightRange: vec2f,
  periods: vec2f,
  phase: vec2f,
  margin: f32,
  opacity: f32,
  measure: vec4f,
  line: vec4f,
  centre: vec4f,
  centreStart: u32,
}
@group(0) @binding(0) var<uniform> frame: GridFrame;
@group(0) @binding(1) var heights: texture_2d<f32>;

struct DrapeVertex {
  @builtin(position) pos: vec4f,
  @location(0) unit: vec2f,
}

@vertex fn drape(@builtin(vertex_index) vertex: u32) -> DrapeVertex {
  // The admitted dense mesh's NW–NE–SW and NE–SE–SW triangles. The grid
  // covers its surface only, leaving the vertical perimeter skirt bare.
  let cells = textureDimensions(heights) - vec2u(1);
  let cell = vertex / 6u;
  let corner = array<u32, 6>(0, 1, 2, 1, 3, 2)[vertex % 6u];
  let sample = vec2u(cell % cells.x, cell / cells.x) + vec2u(corner & 1u, corner >> 1u);
  let xz = vec2f(sample) * frame.spacing - vec2f(cells) * frame.spacing * .5;
  let raw = textureLoad(heights, vec2i(sample), 0).r;
  let range = frame.heightRange.y - frame.heightRange.x;
  let unitHeight = clamp((raw - frame.heightRange.x) / max(range, 1e-6), 0., 1.);
  let y = (frame.heightRange.x + unitHeight * range - frame.datum) * frame.exaggeration;
  return DrapeVertex(frame.projection * vec4f(xz.x, y, xz.y, 1.), vec2f(sample) / vec2f(cells));
}

@fragment fn drapeInk(v: DrapeVertex) -> @location(0) vec4f {
  let grid = frame.phase + v.unit * frame.periods * vec2f(1., -1.);
  let width = max(fwidth(grid), vec2f(1e-6));
  let distance = abs(fract(grid - .5) - .5) / width;
  let margin = frame.margin;
  let inside = vec2<bool>(v.unit.x >= margin && v.unit.x <= 1. - margin,
                          v.unit.y >= margin && v.unit.y <= 1. - margin);
  let d = select(vec2f(1e3), distance, inside);
  let line = 1. - clamp(min(d.x, d.y) - .35, 0., 1.);
  if line < .02 { discard; }
  let alpha = line * frame.opacity;
  return vec4f(frame.measure.rgb * alpha, alpha);
}

struct LineVertex {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) color: vec4f,
}

@vertex fn line(@builtin(vertex_index) index: u32, @location(0) p: vec3f) -> LineVertex {
  return LineVertex(frame.projection * vec4f(p, 1.), select(frame.line, frame.centre, index >= frame.centreStart));
}

@fragment fn lineInk(v: LineVertex) -> @location(0) vec4f {
  return vec4f(v.color.rgb * v.color.a, v.color.a);
}
