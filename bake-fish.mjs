import { readFileSync, writeFileSync } from 'node:fs';
import { AnimationMixer, Box3, Matrix4, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// Images are exported directly from the GLB below; the loader only needs the skeleton here.
globalThis.self = globalThis;
globalThis.createImageBitmap = async () => ({ width: 1, height: 1 });
const assets = new URL('./assets/', import.meta.url);
const src = readFileSync(new URL('goldfish_variety_3.glb', assets));
const jsonEnd = 20 + src.readUInt32LE(12);
const doc = JSON.parse(src.toString('utf8', 20, jsonEnd));
const material = doc.materials[0];
const albedo = doc.images[doc.textures[material.pbrMetallicRoughness.baseColorTexture.index].source];
const image = doc.bufferViews[albedo.bufferView];
const imageStart = jsonEnd + 8 + (image.byteOffset ?? 0);
const imageName = albedo.mimeType === 'image/png' ? 'fish-color.png' : 'fish-color.jpg';
writeFileSync(new URL(imageName, assets), src.subarray(imageStart, imageStart + image.byteLength));

const gltf = await new GLTFLoader().parseAsync(Uint8Array.from(src).buffer, '');
let mesh;
gltf.scene.traverse(object => { if (object.isSkinnedMesh) mesh = object; });
const clip = gltf.animations.find(c => c.name === 'Swim_Slow');
const mixer = new AnimationMixer(gltf.scene);
mixer.clipAction(clip).play();
const { position, normal, skinIndex, skinWeight, uv } = mesh.geometry.attributes;
const index = mesh.geometry.index.array;
const count = position.count;
const width = 1024;
const frames = 48;
const poses = new Float32Array(Math.ceil(frames * count * 2 / width) * width * 4);
const bounds = new Float32Array(count * 6);
for (let i = 0; i < count; i++) bounds.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], i * 6);
const point = new Vector3(), n = new Vector3(), wn = new Vector3();
const bone = new Matrix4(), blended = new Matrix4(), world = new Matrix4();
const base = new Box3(), center = new Vector3();
mixer.setTime(clip.duration * .43);
gltf.scene.updateMatrixWorld(true);
for (let i = 0; i < count; i++) base.expandByPoint(mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld));
base.getCenter(center);
const inverseLength = 1 / (base.max.x - base.min.x);

// Bake the moving part of the clip. Blend its final half-second back to the first pose.
for (let f = 0; f < frames; f++) {
  mixer.setTime(clip.duration * (.406 + .278 * f / frames));
  gltf.scene.updateMatrixWorld(true);
  world.multiplyMatrices(mesh.matrixWorld, mesh.bindMatrixInverse);
  for (let i = 0; i < count; i++) {
    mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld).sub(center).multiplyScalar(inverseLength);
    blended.elements.fill(0);
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k);
      if (!w) continue;
      const j = skinIndex.getComponent(i, k);
      bone.multiplyMatrices(mesh.skeleton.bones[j].matrixWorld, mesh.skeleton.boneInverses[j]);
      for (let c = 0; c < 16; c++) blended.elements[c] += w * bone.elements[c];
    }
    bone.multiplyMatrices(blended, mesh.bindMatrix).premultiply(world);
    wn.fromBufferAttribute(normal, i).transformDirection(bone);
    const off = (f * count + i) * 8;
    const blend = Math.max(0, (f - (frames - 5)) / 5);
    n.fromArray(poses, i * 8 + 4);
    wn.lerp(n, blend).normalize();
    point.lerp(n.fromArray(poses, i * 8), blend);
    poses.set([point.x, point.y, point.z, uv.getX(i), wn.x, wn.y, wn.z, uv.getY(i)], off);
    for (let c = 0; c < 3; c++) {
      bounds[i * 6 + c] = Math.min(bounds[i * 6 + c], point.getComponent(c) - .00002);
      bounds[i * 6 + c + 3] = Math.max(bounds[i * 6 + c + 3], point.getComponent(c) + .00002);
    }
  }
}

const triangles = [];
for (let i = 0; i < index.length; i += 3) {
  const ids = [index[i], index[i+1], index[i+2]];
  const low = [0, 1, 2].map(c => Math.min(...ids.map(v => bounds[v * 6 + c])));
  const high = [0, 1, 2].map(c => Math.max(...ids.map(v => bounds[v * 6 + c + 3])));
  triangles.push({ids, low, high, center: low.map((v, c) => (v + high[c]) * .5)});
}
const tree = [], sorted = [];
function partition(items) {
  const slot = tree.length;
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (const t of items) for (let c = 0; c < 3; c++) {
    low[c] = Math.min(low[c], t.low[c]); high[c] = Math.max(high[c], t.high[c]);
  }
  tree.push(0);
  let first = -1;
  if (items.length <= 4) {
    first = sorted.length;
    sorted.push(...items.map(t => t.ids));
  } else {
    const extent = high.map((v, c) => v - low[c]);
    const axis = extent.indexOf(Math.max(...extent));
    items.sort((a,b)=>a.center[axis]-b.center[axis]);
    const half = items.length >> 1;
    partition(items.slice(0, half)); partition(items.slice(half));
  }
  tree[slot] = [...low, first, ...high, tree.length];
  if (first >= 0) sorted[sorted.length - 1].last = true;
}
partition(triangles);
const layout = new Float32Array(Math.ceil((tree.length * 2 + sorted.length) / width) * width * 4);
tree.forEach((a,i)=>layout.set(a, i*8));
sorted.forEach((a,i)=>layout.set([...a, a.last ? 1 : 0], (tree.length*2+i)*4));
const header = Uint32Array.of(width, frames, count, tree.length, poses.length, layout.length);
writeFileSync(new URL('fish-motion.bin', assets), Buffer.concat([header, poses, layout].map(a=>Buffer.from(a.buffer))));
console.log({ vertices:count, triangles:sorted.length, nodes:tree.length, frames, imageName, root:tree[0] });

