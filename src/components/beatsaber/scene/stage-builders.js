// Geometry builders for Beat Saber native arenas, Billie cloud gallery,
// planar reflective runway deck, and custom Chroma stages.

import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { LAYER_BLOOMFOG } from './bloomfog.js';
import { createPlatformMaterial, createVolumetricLaserMaterial } from './shaders.js';

export const LAYER_RUNWAY = 2;
export const RUNWAY_Y = -0.66;

export function reflectOnRunway(obj) {
  obj.traverse((child) => child.layers.enable(LAYER_RUNWAY));
}

export function enableBloomFogLayer(obj) {
  obj.layers.enable(LAYER_BLOOMFOG);
  obj.traverse((c) => c.layers.enable(LAYER_BLOOMFOG));
}

export function makeHdrEmissiveMat(colorHex) {
  return new THREE.MeshBasicMaterial({
    color: new THREE.Color(colorHex),
    toneMapped: false,
  });
}

export function createRunway() {
  const deck = new Reflector(new THREE.PlaneGeometry(3.04, 72), {
    multisample: 0,
    clipBias: 0.001,
  });
  deck.rotation.x = -Math.PI / 2;
  deck.position.set(0, RUNWAY_Y, -33.5);

  const target = deck.getRenderTarget();
  target.texture.generateMipmaps = true;
  target.texture.minFilter = THREE.LinearMipmapLinearFilter;
  const size = new THREE.Vector2();
  const renderMirror = deck.onBeforeRender.bind(deck);
  deck.onBeforeRender = (renderer, scene, camera) => {
    const mirror = deck.getReflectionCamera(camera);
    mirror.layers.set(LAYER_RUNWAY);
    mirror.layers.enable(LAYER_BLOOMFOG);
    renderer.getDrawingBufferSize(size);
    const scale = Math.min(0.625, 960 / Math.max(size.x, size.y));
    target.setSize(Math.max(1, Math.round(size.x * scale)), Math.max(1, Math.round(size.y * scale)));
    renderMirror(renderer, scene, camera);
  };
  return deck;
}

// Keep small fixtures in a single draw call per moving assembly and channel.
// Each row is [x, y, z, width, height, depth, roll] in parent local space.
export function addBank(parent, material, rows, luminous = false) {
  const bank = new THREE.InstancedMesh(new THREE.BoxGeometry(), material, rows.length);
  const transform = new THREE.Matrix4();
  const scale = new THREE.Vector3();
  rows.forEach(([x, y, z, w, h, d, roll = 0], i) => {
    transform.makeRotationZ(roll).scale(scale.set(w, h, d)).setPosition(x, y, z);
    bank.setMatrixAt(i, transform);
  });
  if (luminous) enableBloomFogLayer(bank);
  parent.add(bank);
}

export function buildCloudStage(stage, structureMat) {
  const ribs = [];
  const curls = [];
  const filaments = [];
  const sills = [];
  for (const side of [-1, 1]) {
    for (let i = 0; i < 11; i++) {
      const z = -8.4 - i * 2.5;
      const x = side * (3.65 + 0.19 * i);
      const lift = 0.46 * Math.cos(i * 0.84);
      const r = 0.57 + 0.19 * Math.cos(i * 0.84);
      const points = [new THREE.Vector3(x, -8, z), new THREE.Vector3(x, -1.6, z)];
      for (let j = 0; j <= 44; j++) {
        const a = j * 0.17;
        const radius = r * (1 - 0.018 * j);
        points.push(new THREE.Vector3(x + side * (radius * Math.cos(a) - r), lift + radius * Math.sin(a), z));
      }
      const curve = new THREE.CatmullRomCurve3(points);
      curls.push(new THREE.TubeGeometry(curve, 100, 0.089, 8));
      ribs.push([x, -0.65, z - 1.25, 0.18, 0.24, 2.5]);
    }
  }
  for (let i = 0; i < 2; i++) {
    const z = -8.4 - i * 8;
    const span = 2.0 + i * 0.62;
    for (const side of [-1, 1]) {
      const center = side * (1.64 + span / 2);
      ribs.push([center, -0.68, z, span, 0.3, 0.52]);
      sills.push([center, -0.51, z + 0.25, span * 0.86, 0.045, 0.06]);
    }
    for (let k = 0; k < 40; k++) {
      const x = (k / 39 - 0.5) * (7.2 + i * 1.2);
      if (Math.abs(x) < 1.76) continue;
      const h = 0.55 + 4.7 * Math.sin(7.13 * k + i) ** 4;
      filaments.push([x, -0.82 - h / 2, z + 0.08 * Math.sin(k * 2.49), 0.047, h, 0.049]);
    }
  }
  stage.root.add(new THREE.Mesh(mergeGeometries(curls), structureMat));
  for (const curve of curls) curve.dispose();
  addBank(stage.root, structureMat, ribs);
  addBank(stage.root, stage._fixture(4, 1.26, 0.07), sills, true);
  const glow = stage._fixture(0, 0.1, 0.32);
  glow.transparent = true;
  glow.blending = THREE.AdditiveBlending;
  glow.depthWrite = false;
  addBank(stage.root, glow, filaments);
}

export function buildNativeArena(stage, structureMat, envName, theatre) {
  const sides = theatre
    ? 32
    : envName === 'TriangleEnvironment'
      ? 3
      : envName === 'KaleidoscopeEnvironment'
        ? 6
        : 4;

  const supports = [];
  const markers = [];
  for (const side of [-1, 1]) {
    const fixtures = [];
    const ch = side < 0 ? 2 : 3;
    if (stage.suspended) {
      for (let i = 0; i < 5; i++) {
        const z = -7.8 - 7.3 * i;
        const x = 3.55 + 0.25 * i;
        supports.push([side * x, -4.45, z, 0.34, 8.1, 0.47]);
        supports.push([side * (x + 1.64) * 0.5, -0.64, z, x - 1.64, 0.28, 0.44]);
        supports.push([side * (x - 0.63), -1.4, z, 0.15, 1.95, 0.29, side * 0.79]);
        markers.push([side * (x - 0.75), -0.8, z + 0.12, 1.5, 0.038, 0.12]);
        fixtures.push([side * (x - 0.19), -3.6, z, 0.034, 2.4, 0.038]);
      }
      fixtures.push([side * 5.54, -1.8, -25, 0.045, 0.045, 75]);
    }
    const finCount = stage.suspended ? 0 : 32;
    for (let i = 0; i < finCount; i++) {
      const z = -2.1 - i * 1.65;
      const major = i % 4 === 0;
      const x = side * (3.25 + (major ? 0.3 : 0));
      const y = RUNWAY_Y - (major ? 0.11 : 0.46);
      const roll = -side * 0.36;
      supports.push([x - side * 1.02, y - 2.76, z, 0.32, 5.9, 0.66, roll]);
      if (i % 2 === 0) markers.push([x, y, z, 0.3, major ? 0.115 : 0.07, 0.48, roll]);
      if (major) fixtures.push([x - side * 0.28, y - 0.78, z + 0.34, 0.045, 1.26, 0.045, roll]);
    }
    for (let i = 0; i < 18; i += stage.suspended ? 2 : 1) {
      const z = -6.5 - i * 2.9;
      const x = side * (8.1 + i * 0.24);
      const roll = -side * (theatre ? 0.07 : 0.34);
      const crown = theatre ? 1.6 + 5.3 * Math.sin(i * 0.37) ** 2 : 2.8 + 1.2 * Math.cos(i * 0.9);
      supports.push([x, crown - 7.0, z, 0.54, 14, 0.76, roll]);
      for (const k of [1, 2]) {
        supports.push([x - side * k * 0.38, crown - 7.0 - k * 0.49, z - k * 0.6, 0.17, 14, 0.29, roll]);
      }
      const slitHeight = i % 3 === 0 ? 4.6 : 0.76;
      const offset = 6.74 - slitHeight * 0.5;
      fixtures.push([
        x - Math.sin(roll) * offset,
        crown - 7.0 + Math.cos(roll) * offset,
        z + 0.39,
        0.1,
        slitHeight,
        0.05,
        roll,
      ]);
    }
    addBank(stage.root, stage._fixture(ch, 1.05, 0.048), fixtures, true);
  }
  addBank(stage.root, structureMat, supports);
  addBank(stage.root, stage._fixture(1, 1.26, 0.066), markers, true);

  const frameMat = createPlatformMaterial(stage.bloomFog.uniforms, stage.lightUniforms, {
    backlit: stage.suspended,
    baseColor: 0x161d2c,
    reflectionStrength: 1.15,
    lightingStrength: 1.24,
    ambientStrength: 0.36,
    fogStartOffset: 10.0,
    fogScale: 0.85,
  });

  const firstZ = theatre ? -16.5 : -11.5;
  for (let i = 0; i < 14; i += 2) {
    const group = new THREE.Group();
    const baseZ = firstZ - i * stage._ringSpacing;
    group.position.set(0, 2.25, baseZ);
    group.rotation.z = stage._ringAngle + i * stage._ringStepAngle;
    const radius = (theatre ? 6.25 : sides === 3 ? 4.4 : 5.85) + i * 0.1;
    const span = 2 * radius * Math.tan(Math.PI / sides);
    const frame = [];
    const glass = [];
    for (let j = 0; j < sides; j++) {
      const a = (j * 2 * Math.PI) / sides;
      const x = Math.cos(a);
      const y = Math.sin(a);
      const bar = (r, t, z, w, h, d) => [r * x - t * y, r * y + t * x, z, w, h, d, a];
      frame.push(bar(radius, 0, 0, 0.48, span * 0.97, 0.74));
      if (theatre) {
        const accent = (j + i) % 4 === 0;
        if (i % 4 === 0) {
          const length = 0.58 + 2.15 * Math.sin(3 * a + i) ** 2;
          frame.push(bar(radius + length / 2, 0, -0.18, length, span * 0.27, 0.44));
        }
        if (accent || (i % 6 === 0 && j % 4 !== 3)) {
          glass.push(bar(radius, 0, 0.4, accent ? 0.27 : 0.15, span * 0.86, 0.1));
        }
      } else if (stage.suspended) {
        frame.push(bar(radius + 0.16, 0, -1.84, 0.24, span, 0.36));
        glass.push(bar(radius - 0.14, 0, 0.38, 0.062, span * 0.89, 0.062));
      } else {
        const lead = (j + i / 2) % 2 ? 1 : -1;
        frame.push(bar(radius + 0.43, 0, -0.22, 0.18, span * 0.87, 0.32));
        glass.push(bar(radius - 0.11, lead * span * 0.115, 0.38, 0.095, span * 0.64, 0.08));
        for (let k = 0; k < 3; k++) {
          glass.push(bar(radius - 0.11, -lead * (span * 0.33 + k * 0.37), 0.38, 0.1, 0.21, 0.08));
        }
      }
    }
    addBank(group, frameMat, frame);
    addBank(group, stage._fixture(1, (theatre ? 1.48 : 1.12) / (1 + i * (theatre ? 0.48 : 0.17)), 0.065), glass, true);
    stage.root.add(group);
    stage.rings.push({ group, firstZ, index: i, currentAngle: group.rotation.z, currentZ: baseZ });
  }

  const canopy = [];
  const panes = [];
  if (theatre) {
    for (const cx of [-1.68, 1.68]) {
      for (let j = -3; j <= 3; j++) {
        const x = cx + j * 0.41;
        const h = 5.9 - 0.16 * j * j;
        canopy.push([x, 4.3 + h / 2, -45, 0.42, h + 0.4, 0.38]);
        panes.push([x, 4.3 + h / 2, -44.78, 0.41, h, 0.07]);
      }
      for (const y of [5.8, 7.5]) canopy.push([cx, y, -44.64, 2.9, 0.14, 0.11]);
      canopy.push([cx, 6.0, -44.64, 0.18, 3.42, 0.12]);
      for (const side of [-1, 1]) {
        canopy.push([cx + side * 0.6, 8.5, -44.64, 0.15, 2.4, 0.12, -side * 0.55]);
      }
    }
  } else {
    for (let i = -6; i <= 6; i++) {
      const u = Math.abs(i) / 6;
      const h = 1.0 + 2.7 * u;
      const y = 4.5 + u * 2.6 + h / 2;
      canopy.push([i * 0.68, y, -45, 0.63, h + 0.44, 0.5]);
      panes.push([i * 0.68, y, -44.72, 0.12, h, 0.1]);
    }
  }
  addBank(stage.root, frameMat, canopy);
  addBank(stage.root, theatre ? stage._fixture(4, 0.32, 0.08) : stage._fixture(0, 0.68, 0.12), panes, true);

  const backBeamGeo = new THREE.CylinderGeometry(0.82, 0.65, 52, 24, 1, true);
  backBeamGeo.translate(0, 26, 0);
  for (const side of [-1, 1]) {
    for (let k = 0; k < 2; k++) {
      const pivot = new THREE.Group();
      pivot.position.set(side * (2.5 + k * 3.5), -5.2, -53 - k * 3.5);
      const baseTilt = -side * (0.31 + k * 0.33);
      pivot.rotation.z = baseTilt;
      pivot.rotation.x = 0.08;

      const mat = createVolumetricLaserMaterial(stage.bloomFog.uniforms, 0x2090ff, {
        intensity: 0.82,
        corePower: 2.35,
        whiteCore: 0.12,
        fogStartOffset: 30.0,
        fogScale: 0.22,
      });
      const beam = new THREE.Mesh(backBeamGeo, mat);
      enableBloomFogLayer(beam);
      pivot.add(beam);
      stage.root.add(pivot);
      stage.volLasers[0].push(mat);
      stage.backLaserPivots.push({ pivot, baseZ: baseTilt, phaseOffset: k * 0.85 + (side > 0 ? 0.3 : 0) });
    }
  }

  const sideBeamGeo = new THREE.CylinderGeometry(0.75, 0.42, 46, 24, 1, true);
  sideBeamGeo.translate(0, 23, 0);
  const podGeo = new THREE.CylinderGeometry(0.24, 0.32, 0.72, 12);

  for (let i = 0; i < 5; i += 2) {
    const z = -18 - i * 8.2;
    const xOff = 5.25 + i * 0.46;

    for (const side of [-1, 1]) {
      const ch = side < 0 ? 2 : 3;
      const pivot = new THREE.Group();
      pivot.position.set(side * xOff, -3.4, z);
      const baseTilt = -side * (0.33 + i * 0.095);
      pivot.rotation.z = baseTilt;
      pivot.rotation.x = -0.14;

      const pod = new THREE.Mesh(podGeo, structureMat);
      pod.position.set(0, -0.22, 0);
      pivot.add(pod);

      const mat = createVolumetricLaserMaterial(stage.bloomFog.uniforms, side < 0 ? 0xe62050 : 0x1e88ff, {
        intensity: 0.88,
        corePower: 2.5,
        whiteCore: 0.25,
        fogStartOffset: 18.0,
        fogScale: 0.32,
      });
      const beam = new THREE.Mesh(sideBeamGeo, mat);
      enableBloomFogLayer(beam);
      pivot.add(beam);

      stage.root.add(pivot);
      stage.volLasers[ch].push(mat);
      const rec = { pivot, side, baseTilt, index: i, z, x: side * xOff };
      if (side < 0) stage.leftLaserPivots.push(rec);
      else stage.rightLaserPivots.push(rec);
    }
  }
}

export function buildChromaStage(stage, chromaEnv, chromaMats) {
  for (const item of chromaEnv) {
    if (!item?.geometry) continue;
    const geoSpec = item.geometry;
    const matDef = typeof geoSpec.material === 'string' ? chromaMats[geoSpec.material] : geoSpec.material;
    const colArr = matDef?.color ?? [1, 1, 1, 1];
    const shader = matDef?.shader ?? 'Standard';
    const isQuestGlowing =
      shader === 'Standard' && Array.isArray(matDef?.shaderKeywords) && matDef.shaderKeywords.length === 0;
    const isLightBar = shader === 'OpaqueLight' || shader === 'TransparentLight';
    const isEmissive = isLightBar || isQuestGlowing;
    const baseColor = new THREE.Color().setRGB(colArr[0], colArr[1], colArr[2], THREE.SRGBColorSpace);

    let material;
    if (isEmissive) {
      material = new THREE.MeshBasicMaterial({
        color: baseColor.clone().multiplyScalar(isLightBar ? 1.2 : 1.18),
        transparent: shader === 'TransparentLight' || (colArr[3] ?? 1) < 0.99,
        opacity: colArr[3] ?? 1,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
    } else {
      material = createPlatformMaterial(stage.bloomFog.uniforms, stage.lightUniforms, {
        baseColor: baseColor.getHex(),
        reflectionStrength: 0.55,
        lightingStrength: 0.65,
        ambientStrength: 0.32,
        fogStartOffset: 120.0,
        fogScale: 0.25,
      });
    }

    let geometry;
    if (geoSpec.type === 'Cube') geometry = new THREE.BoxGeometry(1, 1, 1);
    else if (geoSpec.type === 'Sphere') geometry = new THREE.SphereGeometry(0.5, 20, 14);
    else if (geoSpec.type === 'Cylinder') geometry = new THREE.CylinderGeometry(0.5, 0.5, 2, 16);
    else if (geoSpec.type === 'Quad' || geoSpec.type === 'Plane') geometry = new THREE.PlaneGeometry(1, 1);
    else if (geoSpec.type === 'Capsule') geometry = new THREE.CapsuleGeometry(0.5, 1, 6, 12);
    else geometry = new THREE.BoxGeometry(1, 1, 1);

    const mesh = new THREE.Mesh(geometry, material);
    if (item.position) mesh.position.set(item.position[0], item.position[1], -item.position[2]);
    if (item.scale) mesh.scale.set(item.scale[0], item.scale[1], item.scale[2]);
    if (item.rotation) {
      mesh.rotation.set(
        THREE.MathUtils.degToRad(item.rotation[0]),
        THREE.MathUtils.degToRad(-item.rotation[1]),
        THREE.MathUtils.degToRad(item.rotation[2]),
      );
    }

    if (isLightBar || item.components?.ILightWithId) enableBloomFogLayer(mesh);

    stage.root.add(mesh);
    stage.stageMeshCount++;

    const lightComp = item.components?.ILightWithId;
    if (lightComp && typeof lightComp.type === 'number' && isEmissive) {
      stage.chromaLights.push({ type: lightComp.type, material, baseColor });
    }
  }
}
