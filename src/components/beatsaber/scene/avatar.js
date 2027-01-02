// Player avatar: Quest headset shell, plasma Fresnel sabers, 4x Catmull-Rom
// cubic spline ribbon trails, Unity-to-Three pose transform, and tip speed calculation.

import * as THREE from 'three';
import { FRAME_STRIDE } from './protocol.js';
import { createSaberBladeMaterial, createSaberTrailMaterial } from './shaders.js';
import { reflectOnRunway } from './stage.js';

const TRAIL_HIST_FRAMES = 15;
const TRAIL_SUBDIV = 3;
const TRAIL_COLS = (TRAIL_HIST_FRAMES - 1) * TRAIL_SUBDIV + 1;

function catmullRom1D(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

// Convert Unity left-handed pose (x, y, z, qx, qy, qz, qw) to Three.js right-handed.
export function bsPoseToThree(frames, idx, offsetInFrame, outPos, outQuat) {
  const o = idx * FRAME_STRIDE + offsetInFrame;
  outPos.set(frames[o], frames[o + 1], -frames[o + 2]);
  outQuat.set(-frames[o + 3], -frames[o + 4], frames[o + 5], frames[o + 6]).normalize();
}

export class BeatSaberAvatar {
  constructor(scene, colorLeft, colorRight) {
    this.scene = scene;
    this.pommelMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(1.065, 1.065, 1.065),
      toneMapped: false,
    });

    this.headMesh = new THREE.Group();
    this.scene.add(this.headMesh);
    this._headsetDisposables = [];

    this.leftSaber = this._createSaber(colorLeft.getHex());
    this.rightSaber = this._createSaber(colorRight.getHex());
    this.leftTrail = this._createSplineTrail(colorLeft.getHex());
    this.rightTrail = this._createSplineTrail(colorRight.getHex());

    this._pA = new THREE.Vector3();
    this._qA = new THREE.Quaternion();
    this._pB = new THREE.Vector3();
    this._qB = new THREE.Quaternion();
    this._tmpPos = new THREE.Vector3();
    this._tmpQuat = new THREE.Quaternion();
    this._tmpFwd = new THREE.Vector3();
    this._tipA = new THREE.Vector3();
    this._tipB = new THREE.Vector3();
    this._tipQA = new THREE.Quaternion();
    this._tipQB = new THREE.Quaternion();
    this._tipFwd = new THREE.Vector3();

    this.setVisible(false);
  }

  get bladeUniforms() {
    return {
      uBladeStart: { value: [this.leftTrail.histBase[0], this.rightTrail.histBase[0]] },
      uBladeEnd: { value: [this.leftTrail.histTip[0], this.rightTrail.histTip[0]] },
    };
  }

  upgradeHeadset(questGeo) {
    while (this.headMesh.children.length) this.headMesh.remove(this.headMesh.children[0]);
    for (const d of this._headsetDisposables) d.dispose();
    this._headsetDisposables = [];

    if (questGeo) {
      const visorMat = new THREE.MeshStandardMaterial({
        color: 0x182030,
        emissive: 0x080e1c,
        metalness: 0.55,
        roughness: 0.3,
      });
      this._headsetDisposables.push(visorMat);
      const visorShell = new THREE.Mesh(questGeo, visorMat);
      visorShell.scale.setScalar(0.76);
      visorShell.position.set(0, -0.04, -0.04);
      this.headMesh.add(visorShell);
    }

    const stripGeo = new THREE.BoxGeometry(0.115, 0.016, 0.012);
    const stripMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(0.65, 1.1, 1.45),
      toneMapped: false,
    });
    this._headsetDisposables.push(stripGeo, stripMat);
    const strip = new THREE.Mesh(stripGeo, stripMat);
    strip.position.set(0, 0.004, -0.088);
    this.headMesh.add(strip);
  }

  _createSaber(hexColor) {
    const group = new THREE.Group();
    const disposables = [];

    const hiltMat = new THREE.MeshStandardMaterial({ color: 0x171d2a, metalness: 0.88, roughness: 0.28 });
    const gripMat = new THREE.MeshStandardMaterial({
      color: 0x0d111a,
      emissive: hexColor,
      emissiveIntensity: 0.078,
      metalness: 0.45,
      roughness: 0.65,
    });
    const accentMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(hexColor).multiplyScalar(1.45),
      toneMapped: false,
    });
    const sleeveMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(hexColor),
      emissive: hexColor,
      emissiveIntensity: 0.17,
      metalness: 0.72,
      roughness: 0.28,
    });
    const bladeMat = createSaberBladeMaterial(hexColor);
    disposables.push(hiltMat, gripMat, accentMat, sleeveMat, bladeMat);

    const addPart = (geo, mat, z) => {
      disposables.push(geo);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.rotation.x = Math.PI / 2;
      mesh.position.set(0, 0, z);
      group.add(mesh);
      return mesh;
    };

    addPart(new THREE.CylinderGeometry(0.015, 0.017, 0.165, 18), hiltMat, 0.072);
    addPart(new THREE.CylinderGeometry(0.0168, 0.0172, 0.072, 18), sleeveMat, 0.048);
    addPart(new THREE.CylinderGeometry(0.0158, 0.0166, 0.064, 18), gripMat, 0.112);
    addPart(new THREE.CylinderGeometry(0.015, 0.015, 0.008, 18), this.pommelMat, 0.155);
    addPart(new THREE.CylinderGeometry(0.021, 0.017, 0.026, 18), hiltMat, -0.006);
    addPart(new THREE.CylinderGeometry(0.0192, 0.0192, 0.012, 18), accentMat, 0.01);
    addPart(new THREE.CapsuleGeometry(0.0135, 0.985, 8, 18), bladeMat, -0.505);

    reflectOnRunway(group);
    this.scene.add(group);

    return {
      group,
      setColor(c) {
        bladeMat.uniforms.uColor.value.copy(c);
        sleeveMat.color.copy(c);
        sleeveMat.emissive.copy(c);
        gripMat.emissive.copy(c);
        accentMat.color.copy(c).multiplyScalar(1.5);
      },
      dispose() {
        for (const d of disposables) d.dispose();
      },
    };
  }

  _createSplineTrail(hexColor) {
    const geom = new THREE.BufferGeometry();
    const pos = new Float32Array(TRAIL_COLS * 2 * 3);
    const uvs = new Float32Array(TRAIL_COLS * 2 * 2);
    const idx = [];

    for (let i = 0; i < TRAIL_COLS; i++) {
      const u = i / (TRAIL_COLS - 1);
      uvs[i * 4 + 0] = u;
      uvs[i * 4 + 1] = 0.0;
      uvs[i * 4 + 2] = u;
      uvs[i * 4 + 3] = 1.0;
      if (i < TRAIL_COLS - 1) {
        const a = i * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }

    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geom.setIndex(idx);

    const mat = createSaberTrailMaterial(hexColor);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.frustumCulled = false;
    mesh.renderOrder = 12;
    reflectOnRunway(mesh);
    this.scene.add(mesh);

    const histBase = Array.from({ length: TRAIL_HIST_FRAMES }, () => new THREE.Vector3());
    const histTip = Array.from({ length: TRAIL_HIST_FRAMES }, () => new THREE.Vector3());

    return {
      mesh,
      geom,
      mat,
      posAttr: geom.getAttribute('position'),
      histBase,
      histTip,
      setColor(c) {
        mat.uniforms.uColor.value.copy(c);
      },
      dispose() {
        geom.dispose();
        mat.dispose();
      },
    };
  }

  setColors(colorLeft, colorRight) {
    this.leftSaber.setColor(colorLeft);
    this.rightSaber.setColor(colorRight);
    this.leftTrail.setColor(colorLeft);
    this.rightTrail.setColor(colorRight);
  }

  setVisible(visible, showHead = visible) {
    this.headMesh.visible = showHead;
    this.leftSaber.group.visible = visible;
    this.rightSaber.group.visible = visible;
    this.leftTrail.mesh.visible = visible;
    this.rightTrail.mesh.visible = visible;
  }

  tipSpeedAt(frames, fi, offsetInFrame) {
    const fiPrev = Math.max(0, fi - 4);
    const dt = Math.max(0.01, frames[fi * FRAME_STRIDE] - frames[fiPrev * FRAME_STRIDE]);
    bsPoseToThree(frames, fiPrev, offsetInFrame, this._tipA, this._tipQA);
    bsPoseToThree(frames, fi, offsetInFrame, this._tipB, this._tipQB);
    this._tipA.add(this._tipFwd.set(0, 0, -1).applyQuaternion(this._tipQA));
    this._tipB.add(this._tipFwd.set(0, 0, -1).applyQuaternion(this._tipQB));
    return this._tipA.distanceTo(this._tipB) / dt;
  }

  updatePose(frames, fiPrev, fi, alpha, leftSpeed, rightSpeed, showHead) {
    bsPoseToThree(frames, fiPrev, 2, this._pA, this._qA);
    bsPoseToThree(frames, fi, 2, this._pB, this._qB);
    this.headMesh.position.copy(this._pA).lerp(this._pB, alpha);
    this.headMesh.quaternion.copy(this._qA).slerp(this._qB, alpha);

    bsPoseToThree(frames, fiPrev, 9, this._pA, this._qA);
    bsPoseToThree(frames, fi, 9, this._pB, this._qB);
    this.leftSaber.group.position.copy(this._pA).lerp(this._pB, alpha);
    this.leftSaber.group.quaternion.copy(this._qA).slerp(this._qB, alpha);

    bsPoseToThree(frames, fiPrev, 16, this._pA, this._qA);
    bsPoseToThree(frames, fi, 16, this._pB, this._qB);
    this.rightSaber.group.position.copy(this._pA).lerp(this._pB, alpha);
    this.rightSaber.group.quaternion.copy(this._qA).slerp(this._qB, alpha);

    this.setVisible(true, showHead);
    this._updateSplineTrail(frames, this.leftTrail, fi, 9, this.leftSaber.group.position, this.leftSaber.group.quaternion, leftSpeed);
    this._updateSplineTrail(frames, this.rightTrail, fi, 16, this.rightSaber.group.position, this.rightSaber.group.quaternion, rightSpeed);
  }

  _updateSplineTrail(frames, trailObj, baseIdx, offsetInFrame, liveBasePos, liveQuat, speed) {
    const hb = trailObj.histBase;
    const ht = trailObj.histTip;

    hb[0].copy(liveBasePos);
    this._tmpFwd.set(0, 0, -1).applyQuaternion(liveQuat);
    ht[0].copy(liveBasePos).add(this._tmpFwd);

    for (let k = 1; k < TRAIL_HIST_FRAMES; k++) {
      const fi = Math.max(0, baseIdx - k);
      bsPoseToThree(frames, fi, offsetInFrame, this._tmpPos, this._tmpQuat);
      hb[k].copy(this._tmpPos);
      this._tmpFwd.set(0, 0, -1).applyQuaternion(this._tmpQuat);
      ht[k].copy(this._tmpPos).add(this._tmpFwd);
    }

    const arr = trailObj.posAttr.array;
    let col = 0;
    for (let seg = 0; seg < TRAIL_HIST_FRAMES - 1; seg++) {
      const i0 = Math.max(0, seg - 1);
      const i1 = seg;
      const i2 = seg + 1;
      const i3 = Math.min(TRAIL_HIST_FRAMES - 1, seg + 2);
      const steps = seg === TRAIL_HIST_FRAMES - 2 ? TRAIL_SUBDIV + 1 : TRAIL_SUBDIV;
      for (let s = 0; s < steps; s++) {
        const u = s / TRAIL_SUBDIV;
        const bi = col * 6;
        arr[bi + 0] = catmullRom1D(hb[i0].x, hb[i1].x, hb[i2].x, hb[i3].x, u);
        arr[bi + 1] = catmullRom1D(hb[i0].y, hb[i1].y, hb[i2].y, hb[i3].y, u);
        arr[bi + 2] = catmullRom1D(hb[i0].z, hb[i1].z, hb[i2].z, hb[i3].z, u);
        arr[bi + 3] = catmullRom1D(ht[i0].x, ht[i1].x, ht[i2].x, ht[i3].x, u);
        arr[bi + 4] = catmullRom1D(ht[i0].y, ht[i1].y, ht[i2].y, ht[i3].y, u);
        arr[bi + 5] = catmullRom1D(ht[i0].z, ht[i1].z, ht[i2].z, ht[i3].z, u);
        col++;
      }
    }
    trailObj.posAttr.needsUpdate = true;

    const velFactor = Math.max(0.28, Math.min(0.95, 0.36 + (speed - 1.5) * 0.055));
    trailObj.mat.uniforms.uIntensity.value = velFactor;
  }

  dispose() {
    this.leftSaber.dispose();
    this.rightSaber.dispose();
    this.leftTrail.dispose();
    this.rightTrail.dispose();
    this.pommelMat.dispose();
    for (const d of this._headsetDisposables) d.dispose();
    this._headsetDisposables = [];
  }
}
