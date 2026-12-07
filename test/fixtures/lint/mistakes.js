// Deliberate mistakes for the lint test. Each line is one rule.
import * as THREE from 'three';
import { OrbitControls } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { FlyControl } from 'three/addons/controls/FlyControl.js';

const renderer = new THREE.WebGLRenderer();
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 100);
const clock = new THREE.Clock();

const box = new THREE.Mesh(new THREE.BoxBufferGeometry(1, 1, 1), new THREE.MeshStandardMaterial(0xff0000));
box.position = new THREE.Vector3(0, 1, 0);
box.rotation.y = 90;
box.rotation.set(0, 45, 0);
scene.add(box);

const tint = new THREE.Color(255, 128, 0);
const where = box.getWorldPosition();

const sun = new THREE.DirectionalLight(0xffffff, 2);
sun.target.position.set(5, 0, 0);
scene.add(sun);

const shader = new THREE.ShaderMaterial({ uniforms: { time: 0 } });
shader.uniforms.time = 1;

const ray = new THREE.Raycaster();
const pointer = new THREE.Vector2();
addEventListener('pointermove', e => {
  pointer.set(e.clientX, e.clientY);
  ray.setFromCamera(pointer, camera);
});

function zoom() {
  camera.fov = 30;
}

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
});

addEventListener('keydown', e => {
  if (e.code === 'Space') jump();
});

const trees = new THREE.InstancedMesh(new THREE.ConeGeometry(), new THREE.MeshStandardMaterial(), 10);
function animate() {
  const ring = new THREE.TorusGeometry(1, 0.2);
  const tmp = new THREE.Vector3();
  trees.setMatrixAt(0, new THREE.Matrix4());
  renderer.render(scene, camera);
}
renderer.setAnimationLoop(animate);
