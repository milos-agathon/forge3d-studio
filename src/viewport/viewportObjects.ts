import * as THREE from "three";
import type { Camera, MaterialInput, VectorLayers } from "@forge3d/web";
import { objectParentWorld, localMatrix, scatterGeometry, runtimeMatrix, worldXAxis, type Triple, type UniformTransform } from "./forge3dWebMapping.ts";
import { buildCameraGizmo, buildLightGizmo, primitiveGeometry } from "./viewportGeometry.ts";
import type { ViewportFrame, ViewportObject } from "./viewportState";
import { auxiliaryUvAttributes, physicalUvAttributes, reliefUvAttributes, specularUvAttributes, type ImportedPrimitive, type ThinPrimitive } from "./gltfPrimitives.ts";
import { rasterizedPrimitive } from "./viewportRasterPrimitives.ts";

type WebModule = typeof import("@forge3d/web");
type Segment = [Triple, Triple];
export interface DisplayedObject {
  object: ViewportObject;
  parent: THREE.Matrix4;
  world: THREE.Matrix4;
  axis: ReturnType<typeof worldXAxis>;
  center: Triple;
  bounds: THREE.Box3;
  segments: Segment[];
  helperColor: Triple;
  opacity: number;
  draws: DisplayedDraw[];
}

export interface DisplayedDraw {
  object: ViewportObject;
  bounds: THREE.Box3;
  sortCenter?: Triple;
  imported?: { node: string; origin: Triple; thin?: ThinPrimitive };
  modelViewSource?: { positions: ReturnType<THREE.BufferGeometry["getAttribute"]>; world: THREE.Matrix4; placement: UniformTransform };
  surface: { id: string; geometry: THREE.BufferGeometry; kind: "cube" | "mesh" | "light" };
  scatter: { local: THREE.BufferGeometry; transforms: Float32Array; inverse: THREE.Matrix4;
    doubleSided: boolean; backFacing?: boolean; fullBulb?: boolean; material: MaterialInput; tint: [number,number,number,number] };
}

// The pinned scatter pipeline draws both windings. Test outward faces against
// the object-local eye before upload so mirroring preserves Field's front faces.
// Flattened geometry already has its linear part baked.
function frontIndices(geometry: THREE.BufferGeometry, eye: THREE.Vector3, back?: number[]) {
  const index = geometry.index!, positions = geometry.attributes.position;
  const a = new THREE.Vector3(), ab = new THREE.Vector3(), ac = new THREE.Vector3(), toEye = new THREE.Vector3();
  const visible: number[] = [];
  for (let i = 0; i < index.count; i += 3) {
    const ia = index.getX(i), ib = index.getX(i + 1), ic = index.getX(i + 2);
    a.fromBufferAttribute(positions, ia);
    ab.fromBufferAttribute(positions, ib).sub(a);
    ac.fromBufferAttribute(positions, ic).sub(a);
    if (ab.cross(ac).dot(toEye.copy(eye).sub(a)) > 0) visible.push(ia, ib, ic);
    else back?.push(ia, ib, ic);
  }
  return visible;
}

export function buildObjects(module: WebModule, objects: ViewportObject[], hierarchy: Map<string, ViewportObject>,
  placement: UniformTransform, clay: THREE.Color, settings: Pick<ViewportFrame["settings"], "mode" | "exposure">,
  imports?: ReadonlyMap<string, readonly ImportedPrimitive[]>) {
  const solid = settings.mode === "solid";
  const records = new Map<string, DisplayedObject>();
  const clayMaterial: MaterialInput = { id: "import-clay", baseColor: [clay.r, clay.g, clay.b, 1],
    metallic: 0, roughness: .62, alphaMode: "opaque", doubleSided: true,
    displayToneMapping: "aces", environmentLighting: true };
  for (const object of objects) {
    const { id, kind } = object;
    const ancestor = object.parent ? objectParentWorld(object.parent, hierarchy) : undefined;
    const parent = ancestor?.matrix ?? new THREE.Matrix4();
    const world = localMatrix(object).premultiply(parent);
    const relative = runtimeMatrix(world, placement);
    const record: DisplayedObject = { object, parent, world, axis: ancestor?.singular ? undefined : worldXAxis(parent),
      center: new THREE.Vector3().setFromMatrixPosition(relative).toArray(), bounds: new THREE.Box3(),
      segments: [], helperColor: [1,1,1], opacity: 1, draws: [] };
    records.set(id, record);
    if (kind.type === "mesh" && kind.source.type === "gltf") {
      for (const primitive of imports?.get(id) ?? []) {
        const placed = world.clone().multiply(primitive.matrix);
        const origin = new THREE.Vector3().setFromMatrixPosition(placed).toArray();
        const useClay = solid && !primitive.thin;
        let material = useClay ? clayMaterial : primitive.material;
        if (material.thicknessFactor) {
          const volumeScale = new THREE.Vector3().setFromMatrixScale(placed).divideScalar(placement.scale).toArray();
          material = { ...material, volumeScale, attenuationDistance: material.attenuationDistance &&
            material.attenuationDistance / placement.scale };
        }
        const geometry = primitive.geometry.clone();
        if (useClay) {
          geometry.deleteAttribute("color");
          if (primitive.instanceTint) {
            // Field keeps the mesh's instance tint when it swaps in the clay material.
            const count = geometry.getAttribute("position").count;
            const color = new THREE.Float32BufferAttribute(new Float32Array(count * 4), 4);
            for (let i = 0; i < count; i++) color.setXYZW(i, ...primitive.instanceTint, 1);
            geometry.setAttribute("color", color);
          }
        }
        const sortCenter = primitive.sortCenter && new THREE.Vector3(...primitive.sortCenter).applyMatrix4(relative).toArray();
        addDraw(record, geometry, material, runtimeMatrix(placed, placement), "mesh",
          !!material.doubleSided, !!ancestor?.singular || object.scale.includes(0),
          { node: primitive.node, origin, thin: primitive.thin }, sortCenter,
          { positions: primitive.geometry.getAttribute("position"), world: placed, placement });
      }
      continue;
    }
    let geometry: THREE.BufferGeometry | undefined, material: MaterialInput | undefined;
    let surfaceKind: "cube" | "mesh" | "light" = "mesh";
    let doubleSided = false;
    if (kind.type === "mesh" && kind.source.type === "primitive") {
      const primitive = kind.source.primitive;
      geometry = primitiveGeometry(primitive);
      doubleSided = primitive.type === "plane";
      surfaceKind = primitive.type === "cube" ? "cube" : "mesh";
      const rgb = solid ? clay.toArray() : kind.material.baseColor;
      material = { id, baseColor: [rgb[0],rgb[1],rgb[2],1], metallic: solid ? 0 : kind.material.metallic,
        roughness: solid ? .62 : kind.material.roughness };
    } else if (kind.type === "camera" || kind.type === "light") {
      const helper = kind.type === "camera" ? buildCameraGizmo(kind) : buildLightGizmo(kind);
      if (kind.type === "light") {
        const authored = new THREE.Color(...kind.color);
        record.helperColor = vectorDisplayColor(authored, settings.exposure);
      }
      helper.traverse(child => {
        if (child instanceof THREE.Line) {
          child.geometry.computeBoundingBox();
          record.bounds.union(child.geometry.boundingBox!.clone().applyMatrix4(relative));
          const pos = child.geometry.attributes.position;
          const line = child.material as THREE.LineBasicMaterial;
          if (kind.type === "camera") record.helperColor = vectorDisplayColor(line.color.clone(), settings.exposure);
          record.opacity = line.opacity;
          for (let i = 0; i + 1 < pos.count; i += 2) {
            const endpoints = [i,i+1].map(j => new THREE.Vector3().fromBufferAttribute(pos,j).applyMatrix4(relative));
            record.segments.push([endpoints[0].toArray(), endpoints[1].toArray()]);
          }
          child.geometry.dispose();
          line.dispose();
        } else if (child instanceof THREE.Mesh && kind.type === "light") {
          geometry = child.geometry;
          surfaceKind = "light";
          material = { id, baseColor: [0,0,0,1], roughness: 1, metallic: 0 };
          child.material.dispose();
        }
      });
    }
    if (!geometry || !material) continue;
    addDraw(record, geometry, material, relative, surfaceKind, doubleSided, !!ancestor?.singular || object.scale.includes(0));
  }
  const slots = new module.MaterialCollection().snapshot();
  return { records, solid, drawn: [] as DisplayedDraw[], materials: slots,
    drawSlots: new Map<DisplayedDraw, number>(),
    batches: [] as import("@forge3d/web").ScatterBatchSnapshot[] };
}

function addDraw(record: DisplayedObject, geometry: THREE.BufferGeometry, material: MaterialInput,
  relative: THREE.Matrix4, kind: DisplayedDraw["surface"]["kind"], doubleSided: boolean, singular: boolean,
  imported?: DisplayedDraw["imported"], sortCenter?: Triple, source?: DisplayedDraw["modelViewSource"]) {
  geometry.computeBoundingBox();
  const bounds = geometry.boundingBox!.clone().applyMatrix4(relative);
  // Retain model-space positions when float32 model-view rounding is large
  // enough to change the reference footprint. Editor bounds use world space.
  const modelViewSource = source && [...geometry.boundingBox!.min, ...geometry.boundingBox!.max]
    .some(value => Math.abs(value) >= 2 ** 20) ? source : undefined;
  record.bounds.union(bounds);
  const identity = new THREE.Matrix4();
  if (imported?.thin) {
    const local = geometry.applyMatrix4(relative);
    record.draws.push({ object: record.object, bounds, sortCenter, imported, modelViewSource,
      scatter: { local, transforms: new Float32Array(identity.elements), inverse: identity,
        doubleSided: true, material, tint: material.baseColor! },
      surface: { id: record.object.id, kind, geometry: new THREE.BufferGeometry() } });
    return;
  }
  // glTF can pair large local coordinates with an opposing node translation.
  // Compose them in double precision before packing the submitted vertices.
  const transforms = imported ? new Float32Array(identity.elements) : scatterGeometry(geometry, relative, singular).transforms;
  const instance = imported ? relative : new THREE.Matrix4().fromArray(transforms).transpose();
  const baked = (imported ? geometry : geometry.clone()).applyMatrix4(instance);
  if (imported) {
    const determinant = instance.determinant();
    if (determinant < 0) {
      const index = baked.index!;
      for (let i = 0; i < index.count; i += 3) {
        const second = index.getX(i + 1);
        index.setX(i + 1, index.getX(i + 2));
        index.setX(i + 2, second);
      }
      const tangent = baked.getAttribute("tangent");
      for (let i = 0; tangent && i < tangent.count; i++) tangent.setW(i, -tangent.getW(i));
    }
    if (singular || determinant === 0) baked.computeVertexNormals();
  }
  const surface = new THREE.BufferGeometry();
  for (const [name, attribute] of Object.entries(baked.attributes)) surface.setAttribute(name, attribute);
  surface.setIndex([]);
  const inverse = imported ? identity : instance.clone().invert();
  record.draws.push({ object: record.object, bounds, sortCenter, imported, modelViewSource,
    scatter: { local: geometry, transforms, inverse, doubleSided, material, tint: material.baseColor! },
    surface: { id: record.object.id, kind, geometry: surface } });
}

/** Refresh coverage and order from the canonical indices at the current camera. */
export function updateFaces(scene: ReturnType<typeof buildObjects>, eye: Triple,
  camera?: Pick<Camera, "forward" | "near">, eyeChanged = true) {
  let changed = false;
  for (const draw of [...scene.records.values()].flatMap(record => record.draws)) {
    if (draw.imported?.thin) continue;
    const { scatter, surface } = draw;
    const bulb = surface.kind === "light";
    if (!bulb && !eyeChanged) continue;
    const { local, inverse } = scatter;
    // Field submits back-facing triangles before front-facing triangles in
    // a two-sided BLEND draw. Each pass keeps the authored index order.
    const back = scatter.doubleSided && scatter.material.alphaMode === "blend" ? [] as number[] : undefined;
    // The closed, opaque bulb hides its back faces behind its front faces.
    // Keep its indices stable during orbit while the near plane clears the bulb.
    const stableBulb = bulb && camera !== undefined && camera.forward.reduce((distance, direction, axis) =>
      distance + direction * ((direction >= 0 ? draw.bounds.min : draw.bounds.max).getComponent(axis) - eye[axis]), 0) > camera.near;
    if (bulb && scatter.fullBulb === stableBulb && (stableBulb || !eyeChanged)) continue;
    if (bulb) scatter.fullBulb = stableBulb;
    const front = stableBulb ? [] : frontIndices(local, new THREE.Vector3(...eye).applyMatrix4(inverse), back);
    const indices = back ? back.concat(front) : scatter.doubleSided || stableBulb ? local.index!.array : front;
    // Three's DoubleSide lights the reverse side with reversed normals.
    const backFacing = !draw.imported && scatter.doubleSided && !front.length;
    const previous = surface.geometry.index!;
    if (scatter.backFacing === backFacing && indices.length === previous.count &&
        indices.every((value,i) => value === previous.getX(i))) continue;
    scatter.backFacing = backFacing;
    surface.geometry.setIndex(new THREE.Uint32BufferAttribute(indices, 1));
    changed = true;
  }
  return changed;
}

export function updateRasterPrimitives(scene: ObjectScene, camera: Camera, size: { width: number; height: number }) {
  let changed = false;
  for (const record of scene.records.values()) for (const draw of record.draws) {
    let local = draw.scatter.local;
    if (draw.modelViewSource) {
      const { positions, world, placement } = draw.modelViewSource;
      const origin = new THREE.Vector3(...placement.translation);
      const toWorld = (value: Triple) => new THREE.Vector3(...value).multiplyScalar(placement.scale).add(origin);
      const eye = toWorld(camera.position), target = toWorld(camera.target);
      const inverseView = new THREE.Matrix4().lookAt(eye, target, new THREE.Vector3(...camera.up)).setPosition(eye);
      const modelView = inverseView.clone().invert().multiply(world);
      for (let i = 0; i < modelView.elements.length; i++) modelView.elements[i] = Math.fround(modelView.elements[i]);
      const rounded = new Float32Array(positions.count * 3), point = new THREE.Vector3();
      for (let i = 0; i < positions.count; i++) {
        point.fromBufferAttribute(positions, i).applyMatrix4(modelView);
        point.set(Math.fround(point.x), Math.fround(point.y), Math.fround(point.z))
          .applyMatrix4(inverseView).sub(origin).divideScalar(placement.scale).toArray(rounded, 3 * i);
      }
      const attribute = new THREE.BufferAttribute(rounded, 3);
      if (draw.imported?.thin) local = local.clone().setAttribute("position", attribute);
      else draw.surface.geometry.setAttribute("position", attribute);
      changed = true;
    }
    if (draw.imported?.thin) {
      draw.surface.geometry = rasterizedPrimitive(local, draw.imported.thin, camera, size);
      changed = true;
    }
  }
  return changed;
}

type ObjectScene = ReturnType<typeof buildObjects>;

export function orderedObjectDraws(scene: ObjectScene, forward: Triple) {
  // Keep authored draws resident across frustum crossings. Replacing the scatter
  // batches rebuilds WebGPU pipelines. The GPU clips off-screen triangles.
  const records = [...scene.records.values()].flatMap(record => record.draws)
    .filter(draw => draw.surface.geometry.index?.count);
  const layer = ({ scatter: { material } }: DisplayedDraw) =>
    (material.transmissionFactor ?? 0) > 0 ? 1 : material.alphaMode === "blend" ? 2 : 0;
  const transparent = records.filter(draw => layer(draw) !== 0);
  if (transparent.length) {
    const center = new THREE.Vector3(), direction = new THREE.Vector3(...forward);
    const ordered = transparent.map(draw => ({ draw,
      layer: layer(draw),
      depth: (draw.sortCenter ? center.fromArray(draw.sortCenter) : draw.bounds.getCenter(center)).dot(direction) }));
    ordered.sort((a, b) => a.layer - b.layer || b.depth - a.depth);
    records.splice(0, records.length, ...records.filter(draw => layer(draw) === 0), ...ordered.map(item => item.draw));
  }
  return records;
}

const white: [number,number,number,number] = [1,1,1,1];

// Concatenate in scene order. Equal-depth fragments must resolve identically
// in the display, mask and depth passes, including across material changes.
function joinedBatch(module: WebModule, records: DisplayedDraw[], materialIndex: number,
  palette?: { width:number; height:number; sun:Triple; first:number }, castsShadow = false) {
  const vertices = records.reduce((sum,r) => sum+r.surface!.geometry.attributes.position.count,0);
  const elements = records.reduce((sum,r) => sum+r.surface!.geometry.index!.count,0);
  const positions = new Float32Array(vertices*3), normals = new Float32Array(vertices*3);
  const indices = new Uint32Array(elements);
  const uvs = (palette || records.some(draw => draw.imported && draw.surface.geometry.hasAttribute("uv")))
    ? new Float32Array(vertices*2) : undefined;
  const hasUvs = (names: readonly string[]) =>
    records.some(draw => names.some(name => draw.surface.geometry.hasAttribute(name)));
  // Transmission uses the last pair of the base scatter UV layout.
  const extended = hasUvs(physicalUvAttributes);
  const uvChannels = hasUvs(reliefUvAttributes) ? [...auxiliaryUvAttributes, ...specularUvAttributes, ...physicalUvAttributes, ...reliefUvAttributes]
    : extended ? [...auxiliaryUvAttributes, ...specularUvAttributes, ...physicalUvAttributes]
    : hasUvs(specularUvAttributes) ? [...auxiliaryUvAttributes, ...specularUvAttributes] : auxiliaryUvAttributes;
  const textureUvStride = uvChannels.length * 2;
  const textureUvs = hasUvs(uvChannels)
    ? new Float32Array(vertices * textureUvStride) : undefined;
  const tangents = records.some(draw => draw.surface.geometry.hasAttribute("tangent"))
    ? new Float32Array(vertices*4) : undefined;
  const colors = records.some(draw => draw.surface.geometry.hasAttribute("color"))
    ? new Float32Array(vertices*4).fill(1) : undefined;
  let vertex = 0, element = 0;
  for (const [i,record] of records.entries()) {
    const geometry = record.surface!.geometry;
    positions.set(geometry.attributes.position.array,vertex*3);
    normals.set(geometry.attributes.normal.array,vertex*3);
    const next = vertex + geometry.attributes.position.count;
    if (record.scatter!.backFacing) for (let j = vertex*3; j < next*3; j++) normals[j] *= -1;
    if (uvs && !palette && geometry.hasAttribute("uv")) uvs.set(geometry.attributes.uv.array, vertex*2);
    if (textureUvs) for (const [channel, name] of uvChannels.entries()) {
      const attribute = geometry.getAttribute(name) ?? geometry.getAttribute("uv");
      if (attribute) for (let j = vertex; j < next; j++) {
        const offset = j * textureUvStride + channel * 2;
        textureUvs[offset] = attribute.getX(j - vertex);
        textureUvs[offset + 1] = attribute.getY(j - vertex);
      }
    }
    if (tangents && geometry.hasAttribute("tangent")) tangents.set(geometry.attributes.tangent.array, vertex*4);
    if (colors && geometry.hasAttribute("color")) colors.set(geometry.attributes.color.array, vertex*4);
    if (palette && uvs) {
      const columns = palette.width / 2;
      const index = palette.first+i;
      const u = (2*(index%columns)+.5+filterFraction)/palette.width;
      const v = (2*Math.floor(index/columns)+.5+filterFraction)/palette.height;
      for (let j = vertex; j < next; j++) {
        uvs[j*2] = u;
        uvs[j*2+1] = v;
        // A bulb shares this draw's PBR route. With zero ambient occlusion
        // and zero incident cosine its only contribution is emission.
        if (record.surface!.kind === "light") normals.set(palette.sun,j*3);
      }
    }
    for (const idx of geometry.index!.array) indices[element++] = vertex+idx;
    vertex = next;
  }
  if (colors || textureUvs) return new module.TerrainScatterBatch({ materialIndex, color: white, castsShadow,
    levels: [{ mesh: { positions, normals, indices, uvs, textureUvs, tangents, colors } }],
    transforms: new Float32Array(new THREE.Matrix4().elements) }).snapshot();
  const layer = new module.MeshLayer({positions,normals,indices,uvs,tangents},{materialIndex,color:white,castsShadow});
  const batch = layer.toBatch().snapshot();
  layer.dispose();
  return batch;
}

// Each material channel is the bilinear sum of four texels. Power-of-two
// dimensions keep the sample weights independent of the number of objects.
// The sRGB texture is decoded by the GPU before filtering in linear light.
const filterFraction = 1/64;
const weights = [(1-filterFraction)**2, filterFraction*(1-filterFraction),
  filterFraction*(1-filterFraction), filterFraction**2];
const linearLevels = Array.from({length:256},(_,i) => i/255);
const srgbLevels = linearLevels.map(v => new THREE.Color(v,0,0).convertSRGBToLinear().r);

function encodeChannel(data: Uint8Array, offsets: number[], channel: number, value: number, levels: number[]) {
  // Prefer a constant channel when one texel already represents its float
  // value. This also preserves exact roughness steps in environment lookups.
  value = THREE.MathUtils.clamp(value,0,1);
  const nearest = levels === linearLevels ? Math.round(value*255)
    : Math.round(new THREE.Color(value,0,0).convertLinearToSRGB().r*255);
  if (Math.fround(value) === Math.fround(levels[nearest])) {
    for (const offset of offsets) data[offset+channel] = nearest;
    return;
  }
  let remaining = value;
  for (let tap=0; tap<4; tap++) {
    const target = remaining/weights[tap];
    let low=0, high=255;
    while (low < high) {
      const mid = (low+high+1) >>> 1;
      if (levels[mid] <= target) low=mid;
      else high=mid-1;
    }
    if (tap===3 && low<255 && target-levels[low] > levels[low+1]-target) low++;
    data[offsets[tap]+channel] = low;
    remaining -= weights[tap]*levels[low];
  }
}

// Field applies Three's ACES and output transfer to the camera and light
// materials before blending their strokes. BoxHelper disables tone mapping.
const acesInput = new THREE.Matrix3().set(
  .59719, .35458, .04823,
  .07600, .90834, .01566,
  .02840, .13383, .83777,
);
const acesOutput = new THREE.Matrix3().set(
  1.60475, -.53108, -.07367,
  -.10208, 1.10813, -.00605,
  -.00327, -.07276, 1.07602,
);

export function vectorDisplayColor(color: THREE.Color, exposure: number): Triple {
  color.multiplyScalar(exposure / .6).applyMatrix3(acesInput);
  const fit = (v: number) =>
    (v * (v + .0245786) - .000090537) / (v * (.983729 * v + .432951) + .238081);
  color.setRGB(fit(color.r), fit(color.g), fit(color.b)).applyMatrix3(acesOutput).convertLinearToSRGB();
  return color.toArray().map(channel => THREE.MathUtils.clamp(channel, 0, 1)) as Triple;
}

/** Keep the same geometry and material encoding at every draw count.
 * Each object's material is independent of its neighbours and their values. */
export function submitObjectBatches(module: WebModule, scene: ObjectScene, draws: DisplayedDraw[],
  sun: Triple) {
  const castsShadow = (draw: DisplayedDraw) => draw.object.kind.type === "mesh" && !draw.imported?.thin;
  scene.drawn = draws;
  scene.drawSlots.clear();
  const records = draws.filter(draw => !draw.imported);
  const importedMaterials = new Set(draws.filter(draw => draw.imported).map(draw => draw.scatter.material));
  const materials = new module.MaterialCollection(Math.max(256, 1 + Number(!!records.length) + importedMaterials.size));
  scene.batches = [];
  let palette: Parameters<typeof joinedBatch>[3];
  if (records.length) {
    const columns = THREE.MathUtils.ceilPowerOfTwo(Math.ceil(Math.sqrt(records.length)));
    const width = 2*columns, height = 2*THREE.MathUtils.ceilPowerOfTwo(Math.ceil(records.length/columns));
    const texture = (srgb: boolean) => ({width,height,generateMipmaps:false,
      format:srgb ? "rgba8unorm-srgb" as const : "rgba8unorm" as const,
      colorSpace:srgb ? "srgb" as const : "linear" as const, data:new Uint8Array(4*width*height)});
    const baseColor = texture(true), metallicRoughness = texture(false);
    const emissive = texture(!scene.solid), occlusion = texture(false);
    for (const [i,record] of records.entries()) {
      const {material,tint} = record.scatter!;
      const start = 8*((i%columns)+Math.floor(i/columns)*width);
      const offsets = [start,start+4,start+4*width,start+4*(width+1)];
      const kind = record.object.kind;
      for (let c=0; c<3; c++) {
        encodeChannel(baseColor.data,offsets,c,tint[c],srgbLevels);
      }
      if (kind.type === "light") {
        if (!scene.solid) {
          // Material applies exposure and the display transform in the GPU post pass.
          for (let c = 0; c < 3; c++) encodeChannel(emissive.data, offsets, c, kind.color[c], srgbLevels);
        } else {
          const helper = scene.records.get(record.object.id)!;
          const pixel = [...helper.helperColor.map(channel => Math.round(255 * channel)), 255];
          for (const offset of offsets) emissive.data.set(pixel, offset);
        }
      }
      encodeChannel(metallicRoughness.data,offsets,1,material.roughness!,linearLevels);
      encodeChannel(metallicRoughness.data,offsets,2,material.metallic!,linearLevels);
      for (const offset of offsets) {
        baseColor.data[offset+3] = 255;
        occlusion.data[offset] = kind.type==="light" ? 0 : 255;
      }
    }
    materials.set("surfaces",{id:"surfaces",baseColor:white,roughness:1,metallic:1,textures:{
      baseColor,metallicRoughness,emissive,occlusion,sampler:{minFilter:"linear",magFilter:"linear"} }});
    palette = {width,height,sun,first:0};
  }
  if (palette && draws.length === records.length) {
    for (const draw of records) scene.drawSlots.set(draw, 1);
    for (let first = 0; first < records.length;) {
      const caster = castsShadow(records[first]);
      let end = first + 1;
      while (records.length > 256 && end < records.length && castsShadow(records[end]) === caster) end++;
      scene.batches.push(joinedBatch(module, records.slice(first, end), 1, { ...palette, first }, caster));
      first = end;
    }
  } else {
    const slots = new Map<MaterialInput, number>();
    let first = 0;
    let nextSlot = palette ? 2 : 1;
    for (const draw of draws) {
      if (!draw.imported) {
        scene.drawSlots.set(draw, 1);
        scene.batches.push(joinedBatch(module, [draw], 1, { ...palette!, first: first++ }, castsShadow(draw)));
        continue;
      }
      const material = draw.scatter.material;
      let slot = slots.get(material);
      if (slot === undefined) {
        const key = `import-${slots.size}`;
        materials.set(key, material);
        slot = nextSlot++;
        slots.set(material, slot);
      }
      scene.drawSlots.set(draw, slot);
      scene.batches.push(joinedBatch(module, [draw], slot, undefined, castsShadow(draw)));
    }
  }
  scene.materials = materials.snapshot();
}

export function objectMaskBatches(module: WebModule, scene: ObjectScene, marked: (id:string)=>boolean, blackSlot = 0) {
  const records = scene.drawn;
  const batches = [];
  for (let first=0; first<records.length;) {
    const value = marked(records[first].object.id);
    let end = first+1;
    while (end<records.length && marked(records[end].object.id) === value) end++;
    batches.push(joinedBatch(module,records.slice(first,end),value ? 1 : blackSlot));
    first=end;
  }
  return batches;
}

// Marker colours and marker geometry are data. The material feature union
// is identical for the depth triangle and every object ownership mask.
export function warmMarkerPass(module: WebModule, scene: ObjectScene) {
  return objectMaskPass(module, scene, () => false);
}

/** Force depth writes and emit a marker only after the display shader's
 * sidedness and sampled-alpha tests. Each alpha-blended surface that
 * contributes is eligible to win against both terrain and other objects. */
export function objectMaskPass(module: WebModule, scene: ObjectScene, marked: (id:string)=>boolean, ground = false) {
  const importedMaterials = [new Set<MaterialInput>(), new Set<MaterialInput>()];
  for (const draw of scene.drawn) {
    if (draw.imported) importedMaterials[Number(marked(draw.object.id))].add(draw.scatter.material);
  }
  const firstImported = ground ? 3 : 2;
  const materials = new module.MaterialCollection(Math.max(256, firstImported + importedMaterials[0].size + importedMaterials[1].size));
  materials.set("default", { id: "pick-terrain", baseColor: [0,0,0,1], coverageColor: ground ? "red" : "black" });
  materials.set("marker", { id: "pick-red", baseColor: [0,0,0,1], coverageColor: "red" });
  if (ground) materials.set("background", { id: "pick-black", baseColor: [0,0,0,1], coverageColor: "black" });
  const blackSlot = ground ? 2 : 0;
  if (!scene.drawn.some(draw => draw.imported)) return { batches: objectMaskBatches(module, scene, marked, blackSlot), materials: materials.snapshot() };
  const slots = [new Map<MaterialInput, number>(), new Map<MaterialInput, number>()];
  let next = firstImported;
  const batches = scene.drawn.map(draw => {
    const mark = Number(marked(draw.object.id));
    if (!draw.imported) return joinedBatch(module, [draw], mark ? 1 : blackSlot);
    const material = draw.scatter.material;
    let slot = slots[mark].get(material);
    if (slot === undefined) {
      slot = next++;
      materials.set(`pick-${slot}`, { ...material, coverageColor: mark ? "red" : "black" });
      slots[mark].set(material, slot);
    }
    return joinedBatch(module, [draw], slot);
  });
  return { batches, materials: materials.snapshot() };
}

// The vector facade admits coordinates within ±1e12. A distant helper can
// exceed that range after terrain rebasing. Clip crossing strokes and omit
// ones wholly outside, so neither can invalidate the rest of the scene.
function vectorSegment(segment: Segment): Segment | undefined {
  const limit = 1e12;
  const [a, b] = segment;
  if ([...a, ...b].every(value => Math.abs(value) <= limit)) return segment;
  let enter = 0, leave = 1;
  for (let axis = 0; axis < 3; axis++) {
    const delta = b[axis] - a[axis];
    if (!delta) {
      if (Math.abs(a[axis]) > limit) return;
      continue;
    }
    const low = (-limit - a[axis]) / delta, high = (limit - a[axis]) / delta;
    enter = Math.max(enter, Math.min(low, high));
    leave = Math.min(leave, Math.max(low, high));
    if (enter > leave) return;
  }
  const at = (t: number) => a.map((v,i) => THREE.MathUtils.clamp(v + t * (b[i] - v), -limit, limit)) as Triple;
  return [at(enter), at(leave)];
}

export function helperVectors(module: WebModule, records: Map<string, DisplayedObject>, boxes: ReadonlyMap<string, THREE.Box3>) {
  const owners = new Map<number, string>();
  const vectors = new module.VectorLayers();
  type Feature = Parameters<VectorLayers["add"]>[0]["features"][number];
  const features: Extract<Feature,{kind:"line"}>[] = [];
  let id = 0;
  const add = (segment: Segment, rgb: Triple, opacity: number, owner?: string) => {
    const positions = vectorSegment(segment);
    if (!positions) return;
    features.push({ id: ++id, kind: "line", positions, style: { color: [...rgb,1], opacity } });
    if (owner) owners.set(id,owner);
  };
  for (const [uuid, record] of records) {
    for (const edge of record.segments) add(edge, record.helperColor, record.opacity, uuid);
  }
  const amber = new THREE.Color(0xefa026).convertLinearToSRGB().toArray() as Triple;
  for (const bounds of boxes.values()) {
    if (bounds.isEmpty()) continue;
    const corner = (i: number): Triple => [i & 1 ? bounds.max.x : bounds.min.x,
      i & 2 ? bounds.max.y : bounds.min.y, i & 4 ? bounds.max.z : bounds.min.z];
    for (let i = 0; i < 8; i++) for (const bit of [1,2,4]) {
      if (!(i & bit)) add([corner(i),corner(i|bit)],amber,1);
    }
  }
  if (features.length) vectors.add({ name: "Studio helpers", style: { lineWidth: 1, depthBias: .01 }, features });
  return { vectors: features.length ? vectors : null, owners, features };
}
