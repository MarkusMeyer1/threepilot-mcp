import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const app = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1d2230);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
camera.position.set(3, 2, 5);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.target.set(0, 0.8, 0);

scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.5));
const sun = new THREE.DirectionalLight(0xffffff, 2.5);
sun.position.set(4, 6, 3);
scene.add(sun);

const ground = new THREE.Mesh(new THREE.CircleGeometry(4, 64), new THREE.MeshStandardMaterial({ color: 0x3a4256 }));
ground.name = 'Ground';
ground.rotation.x = -Math.PI / 2;
scene.add(ground);

const model = new THREE.Mesh(new THREE.TorusKnotGeometry(0.5, 0.18, 160, 24), new THREE.MeshStandardMaterial({ color: 0xff7a45, roughness: 0.35 }));
model.name = 'Model';
model.position.y = 1;
scene.add(model);

// Size from the #app element, so the scene also works inside a page layout.
function resize() {
  const w = app.clientWidth, h = app.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(app);
resize();

const timer = new THREE.Timer();
timer.connect(document);
renderer.setAnimationLoop(time => {
  timer.update(time);
  model.rotation.y = timer.getElapsed() * 0.6;
  controls.update();
  renderer.render(scene, camera);
});
