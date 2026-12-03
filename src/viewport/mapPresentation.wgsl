struct Frame {
  vp: mat4x4f,
  size: vec2f,

}
@group(0) @binding(0) var<uniform> frame: Frame;
struct StrokeVertex {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(linear) local: vec2f,
  @location(1) @interpolate(flat) dimensions: vec3f,
  @location(2) @interpolate(flat) color: vec4f,
}
@vertex fn stroke(@builtin(vertex_index) i: u32, @location(0) start: vec3f,
    @location(1) end: vec3f, @location(2) color: vec4f, @location(3) style: vec2f) -> StrokeVertex {
  var a = frame.vp * vec4(start, 1.);
  var b = frame.vp * vec4(end, 1.);
  // Trim a segment crossing the eye before computing its screen-space basis.
  let behind = max(a.w,b.w) <= 1e-5;
  if a.w < 1e-5 && b.w > 1e-5 { a = mix(a,b,(1e-5-a.w)/(b.w-a.w)); }
  if b.w < 1e-5 && a.w > 1e-5 { b = mix(b,a,(1e-5-b.w)/(a.w-b.w)); }
  let delta = (b.xy/max(b.w,1e-5)-a.xy/max(a.w,1e-5))*frame.size*.5;
  let len = length(delta);
  let along = select(vec2f(1.,0.),delta/max(len,1e-6),len>1e-6);
  let across = vec2f(-along.y,along.x);
  let radius = style.x*.5;
  let side = array<f32,6>(-1.,1.,1.,-1.,1.,-1.)[i];
  let atEnd = i==2u || i>=4u;
  let longitudinal = select(-1.,1.,atEnd)*(radius+1.)*style.y;
  var p = select(a,b,atEnd);
  p = vec4(p.xy + (across*side*(radius+1.)+along*longitudinal)*2.*p.w/frame.size,p.z-1e-7*p.w,p.w);
  if behind { p = vec4f(2.,2.,2.,1.); }
  return StrokeVertex(p, vec2f(select(0.,len,atEnd)+longitudinal,side*(radius+1.)),vec3f(len,radius,style.y),color);
}
struct CorrectedInk { @location(0) color: vec4f, @location(1) cap: f32 }
struct FillVertex { @builtin(position) pos: vec4f, @location(0) color: vec4f }
@vertex fn fillVertex(@location(0) point: vec3f, @location(1) color: vec4f) -> FillVertex {
  let p = frame.vp * vec4(point,1.);
  return FillVertex(vec4(p.xy,p.z-1e-7*p.w,p.w), color);
}
@fragment fn fillInk(v: FillVertex) -> CorrectedInk {
  return CorrectedInk(vec4(v.color.rgb * v.color.a, v.color.a), 0.);
}
fn strokeInk(v: StrokeVertex) -> CorrectedInk {
  let x = max(max(-v.local.x,v.local.x-v.dimensions.x),0.)*v.dimensions.z;
  let distance = length(vec2f(x,v.local.y))-v.dimensions.y;
  let aa = max(fwidth(distance),.0001);
  let alpha = v.color.a*(1.-smoothstep(-aa,aa,distance));
  if alpha<=.01 { discard; }
  let nearCap = min(abs(v.local.x),abs(v.local.x-v.dimensions.x)) <= v.dimensions.y+1.;
  return CorrectedInk(vec4(v.color.rgb*alpha,alpha),select(0.,1.,nearCap && v.dimensions.z>0. && v.color.a<.999999));
}
@fragment fn ink(v: StrokeVertex) -> CorrectedInk { return strokeInk(v); }
@vertex fn cover(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4(array<vec2f,3>(vec2f(-1.,-1.),vec2f(3.,-1.),vec2f(-1.,3.))[i],0.,1.);
}
@group(0) @binding(2) var strokes: texture_2d<f32>;
@group(0) @binding(3) var correction: texture_2d<f32>;
@group(0) @binding(4) var ordered: texture_2d<f32>;
@group(0) @binding(5) var opaque: texture_2d<f32>;
fn strokeAt(p: vec2i) -> vec4f {
  if textureLoad(correction,p,0).r>0. { return textureLoad(strokes,p,0); }
  let c=textureLoad(ordered,p,0);
  return c + textureLoad(opaque,p,0)*(1.-c.a);
}
@fragment fn overlay(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return strokeAt(vec2i(pos.xy));
}
@group(0) @binding(6) var editorDepth: texture_2d<f32>;
fn editorVisible(p: vec4f) -> bool {
  let sample = textureLoad(editorDepth,vec2i(p.xy),0);
  if sample.a == 0. { return true; }
  let bytes = round(sample.rgb * 255.);
  let distanceFromFar = exp2(-round(bytes.r / 8.)) * (1. + dot(bytes.gb, vec2f(256.,1.)) / 65535.);
  return p.z <= 1. - distanceFromFar;
}
@fragment fn editorFill(v: FillVertex) -> @location(0) vec4f {
  if !editorVisible(v.pos) { discard; }
  return vec4(v.color.rgb * v.color.a,v.color.a);
}
@fragment fn editorStroke(v: StrokeVertex) -> @location(0) vec4f {
  let c = strokeInk(v);
  if !editorVisible(v.pos) { discard; }
  return c.color;
}
