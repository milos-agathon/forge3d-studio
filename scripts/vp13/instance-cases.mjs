import { binaryGltf } from "./fixture.mjs";

function fixture(width) {
  const positions = [-.45,-.55,0,.45,-.55,0,0,.55,0];
  const translations = [-.68,0,0,.68,0,0];
  const colors = width === 3 ? [1,0,0,0,1,0] : [1,0,0,1,0,1,0,1];
  const bytes = Buffer.from(new Float32Array([...positions,...translations,...colors]).buffer);
  const doc = {
    asset:{version:"2.0"}, extensionsUsed:["EXT_mesh_gpu_instancing","KHR_materials_unlit"],
    scene:0, scenes:[{nodes:[0]}],
    nodes:[{name:"Face",mesh:0,extensions:{EXT_mesh_gpu_instancing:{attributes:{TRANSLATION:1,_COLOR_0:2}}}}],
    meshes:[{primitives:[{attributes:{POSITION:0},material:0}]}],
    materials:[{name:"White", extensions:{KHR_materials_unlit:{}},pbrMetallicRoughness:{baseColorFactor:[1,1,1,1],metallicFactor:0}}],
    buffers:[{byteLength:bytes.length}],
    bufferViews:[[0,36],[36,24],[60,colors.length*4]].map(([byteOffset,byteLength])=>({buffer:0,byteOffset,byteLength,target:34962})),
    accessors:[{bufferView:0,componentType:5126,count:3,type:"VEC3",min:[-.45,-.55,0],max:[.45,.55,0]},
      {bufferView:1,componentType:5126,count:2,type:"VEC3"},{bufferView:2,componentType:5126,count:2,type:"VEC"+width}]
  };
  return binaryGltf(doc,bytes);
}
export const instanceAssets = Object.fromEntries([3,4].map(width=>["instance-"+width+".glb",fixture(width)]));
