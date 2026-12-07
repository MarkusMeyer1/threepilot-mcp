import { useRef, useState } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';

function Model(props) {
  const ref = useRef();
  const [hovered, setHovered] = useState(false);
  // useFrame runs every frame; delta keeps the speed the same at any frame rate.
  useFrame((_, delta) => {
    ref.current.rotation.y += delta * 0.6;
  });
  return (
    <mesh
      {...props}
      ref={ref}
      name="Model"
      onPointerOver={() => setHovered(true)}
      onPointerOut={() => setHovered(false)}
    >
      <torusKnotGeometry args={[0.5, 0.18, 160, 24]} />
      <meshStandardMaterial color={hovered ? '#ffb36b' : '#ff7a45'} roughness={0.35} />
    </mesh>
  );
}

export default function App() {
  return (
    <Canvas dpr={[1, 2]} camera={{ position: [3, 2, 5], fov: 50 }}>
      <color attach="background" args={['#1d2230']} />
      <hemisphereLight args={['#ffffff', '#334455', 1.5]} />
      <directionalLight position={[4, 6, 3]} intensity={2.5} />
      <Model position={[0, 1, 0]} />
      <mesh name="Ground" rotation-x={-Math.PI / 2}>
        <circleGeometry args={[4, 64]} />
        <meshStandardMaterial color="#3a4256" />
      </mesh>
      <OrbitControls makeDefault target={[0, 0.8, 0]} enableDamping />
    </Canvas>
  );
}
