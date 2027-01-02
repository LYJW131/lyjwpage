/* global document */
import * as THREE from 'three';
import { NOTE_SCALE, createCutCapMaterial, createCutSlashMaterial, createNoteMaterial } from './shaders.js';
import { reflectOnRunway } from './stage.js';

const SLICE_POOL_SIZE = 20;
const SLASH_POOL_SIZE = 16;
const NEEDLE_MAX = 360;
const POP_POOL_SIZE = 24;

function hash01(seed) {
  const s = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return s - Math.floor(s);
}

export class BeatSaberCutEffects {
  constructor(scene, bloomFogUniforms, noteLights, colors) {
    this.bloomFogUniforms = bloomFogUniforms;
    this.noteLights = noteLights;
    this.colorLeft = colors.left;
    this.colorRight = colors.right;
    this.reducedDebris = false;

    this.slicedGroup = new THREE.Group();
    this.slashGroup = new THREE.Group();
    this.emberGroup = new THREE.Group();
    this.scorePopGroup = new THREE.Group();
    scene.add(this.slicedGroup, this.slashGroup, this.emberGroup, this.scorePopGroup);

    this.capGeo = new THREE.PlaneGeometry(0.74, 0.74);
    this.slashGeo = new THREE.PlaneGeometry(1.15, 0.36);

    this.needleGeo = new THREE.BoxGeometry(0.0052, 0.0052, 0.15);
    this.needleMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.needleInstanced = new THREE.InstancedMesh(this.needleGeo, this.needleMat, NEEDLE_MAX);
    this.needleInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.needleInstanced.frustumCulled = false;
    this.needleInstanced.count = 0;
    this.needleInstanced.renderOrder = 14;
    this.emberGroup.add(this.needleInstanced);

    this.scoreTexCache = new Map();
    this.slicePool = [];
    this.slashPool = [];
    this.popPool = [];

    this._sliceIdx = 0;
    this._slashIdx = 0;
    this._needleCount = 0;
    this._popIdx = 0;

    this._cutNormal = new THREE.Vector3();
    this._swingDir = new THREE.Vector3();
    this._rotAxis = new THREE.Vector3();
    this._capQuat = new THREE.Quaternion();
    this._zUnit = new THREE.Vector3(0, 0, 1);
    this._halfQuat = new THREE.Quaternion();
    this._invNoteRot = new THREE.Quaternion();
    this._localCutNorm = new THREE.Vector3();
    this._worldCutNormal = new THREE.Vector3();
    this._needleDummy = new THREE.Object3D();
    this._needleCol = new THREE.Color();
    this._needleWhite = new THREE.Color(1.9, 1.95, 2.05);
    this._needleDir = new THREE.Vector3();
    this._needleUp = new THREE.Vector3();
    this._needleOrtho = new THREE.Vector3();
  }

  ensurePools(assets) {
    if (!this.slicePool.length) {
      for (let i = 0; i < SLICE_POOL_SIZE; i++) {
        const matA = createNoteMaterial(this.bloomFogUniforms, this.noteLights, this.colorLeft.getHex(), {
          clippable: true,
          transparent: true,
        });
        const matB = createNoteMaterial(this.bloomFogUniforms, this.noteLights, this.colorLeft.getHex(), {
          clippable: true,
          transparent: true,
        });
        const capMatA = createCutCapMaterial(this.colorLeft.getHex());
        const capMatB = createCutCapMaterial(this.colorLeft.getHex());

        const wrapA = new THREE.Group();
        const pivotA = new THREE.Group();
        const meshA = new THREE.Mesh(assets.beatGeo, matA);
        meshA.scale.setScalar(NOTE_SCALE);
        const capA = new THREE.Mesh(this.capGeo, capMatA);
        pivotA.add(meshA, capA);
        wrapA.add(pivotA);
        wrapA.visible = false;

        const wrapB = new THREE.Group();
        const pivotB = new THREE.Group();
        const meshB = new THREE.Mesh(assets.beatGeo, matB);
        meshB.scale.setScalar(NOTE_SCALE);
        const capB = new THREE.Mesh(this.capGeo, capMatB);
        pivotB.add(meshB, capB);
        wrapB.add(pivotB);
        wrapB.visible = false;

        this.slicedGroup.add(wrapA, wrapB);
        reflectOnRunway(wrapA);
        reflectOnRunway(wrapB);
        this.slicePool.push({ wrapA, wrapB, pivotA, pivotB, meshA, meshB, capA, capB, matA, matB, capMatA, capMatB });
      }
    }

    if (!this.slashPool.length) {
      for (let i = 0; i < SLASH_POOL_SIZE; i++) {
        const mat = createCutSlashMaterial();
        const mesh = new THREE.Mesh(this.slashGeo, mat);
        mesh.visible = false;
        mesh.renderOrder = 15;
        this.slashGroup.add(mesh);
        this.slashPool.push({ mesh, mat });
      }
    }

    if (!this.popPool.length) {
      for (let i = 0; i < POP_POOL_SIZE; i++) {
        const mat = new THREE.SpriteMaterial({
          transparent: true,
          opacity: 0,
          depthWrite: false,
          depthTest: false,
          toneMapped: false,
        });
        const sp = new THREE.Sprite(mat);
        sp.visible = false;
        this.scorePopGroup.add(sp);
        this.popPool.push(sp);
      }
    }
  }

  beginFrame() {
    this._sliceIdx = 0;
    this._slashIdx = 0;
    this._needleCount = 0;
    this._popIdx = 0;
  }

  endFrame() {
    for (let i = this._sliceIdx; i < this.slicePool.length; i++) {
      this.slicePool[i].wrapA.visible = false;
      this.slicePool[i].wrapB.visible = false;
    }
    for (let i = this._slashIdx; i < this.slashPool.length; i++) {
      this.slashPool[i].mesh.visible = false;
    }
    this.needleInstanced.count = this._needleCount;
    if (this._needleCount > 0) {
      this.needleInstanced.instanceMatrix.needsUpdate = true;
      if (this.needleInstanced.instanceColor) this.needleInstanced.instanceColor.needsUpdate = true;
    }
    for (let i = this._popIdx; i < this.popPool.length; i++) {
      this.popPool[i].visible = false;
    }
  }

  clear() {
    for (const pair of this.slicePool) {
      pair.wrapA.visible = false;
      pair.wrapB.visible = false;
    }
    for (const sl of this.slashPool) sl.mesh.visible = false;
    this.needleInstanced.count = 0;
    for (const sp of this.popPool) sp.visible = false;
  }

  _getScoreSpriteTexture(label, colorHex) {
    const key = `${label}|${colorHex}`;
    if (this.scoreTexCache.has(key)) return this.scoreTexCache.get(key);
    const canvas = document.createElement('canvas');
    canvas.width = 192;
    canvas.height = 96;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, 192, 96);
    ctx.font = '700 44px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.72)';
    ctx.shadowBlur = 5;
    ctx.fillStyle = colorHex;
    ctx.fillText(label, 96, 50);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.scoreTexCache.set(key, tex);
    return tex;
  }

  renderMissPopup(gx, gy, dtEvt) {
    if (this._popIdx >= this.popPool.length || dtEvt >= 0.62) return;
    const sp = this.popPool[this._popIdx++];
    sp.visible = true;
    sp.material.map = this._getScoreSpriteTexture('MISS', '#f87171');
    sp.material.opacity = Math.max(0, 1 - dtEvt / 0.62);
    sp.position.set(gx, gy + 0.22 + dtEvt * 0.65, -0.85 - dtEvt * 1.7);
    sp.scale.set(0.56, 0.28, 1);
  }

  renderCut(noteGeo, n, part, gx, gy, cutNoteZ, noteRotZ, dtEvt) {
    const fxX = n.cp ? n.cp[0] : gx;
    const fxY = n.cp ? n.cp[1] : gy;
    const fxZ = n.cp ? -n.cp[2] : cutNoteZ;
    const baseCol = n.c === 0 ? this.colorLeft : this.colorRight;

    if (n.cn && (n.cn[0] !== 0 || n.cn[1] !== 0 || n.cn[2] !== 0)) {
      this._cutNormal.set(n.cn[0], n.cn[1], -n.cn[2]).normalize();
    } else {
      const fallbackAng = !part && n.d === 8 ? hash01(n.id) * Math.PI : noteRotZ;
      this._cutNormal.set(Math.cos(fallbackAng), Math.sin(fallbackAng), 0).normalize();
    }

    if (n.sd && (n.sd[0] !== 0 || n.sd[1] !== 0 || n.sd[2] !== 0)) {
      this._swingDir.set(n.sd[0], n.sd[1], -n.sd[2]).normalize();
    } else {
      this._swingDir.set(-this._cutNormal.y, this._cutNormal.x, 0).normalize();
    }

    const debrisLife = 0.235;
    if (!this.reducedDebris && this._sliceIdx < this.slicePool.length && dtEvt < debrisLife) {
      this._renderSlicePair(
        noteGeo,
        this.slicePool[this._sliceIdx++],
        n,
        part,
        baseCol,
        gx,
        gy,
        cutNoteZ,
        noteRotZ,
        dtEvt,
        debrisLife,
      );
    }

    if (!part?.link && this._slashIdx < this.slashPool.length && dtEvt < 0.11) {
      const sl = this.slashPool[this._slashIdx++];
      const p = dtEvt / 0.11;
      sl.mesh.visible = true;
      sl.mesh.position.set(fxX, fxY, fxZ);
      sl.mesh.rotation.set(0, 0, Math.atan2(this._swingDir.y, this._swingDir.x));
      sl.mesh.scale.set(0.75 + p * 0.9, 0.78 - p * 0.3, 1);
      sl.mat.uniforms.uColor.value.copy(baseCol);
      sl.mat.uniforms.uProgress.value = p;
    }

    const sparkLife = 0.172;
    if (n.et === 0 && dtEvt < sparkLife) {
      this._emitNeedles(n, part, baseCol, fxX, fxY, fxZ, dtEvt, sparkLife);
    }

    if (this._popIdx < this.popPool.length && dtEvt < 0.48) {
      const sp = this.popPool[this._popIdx++];
      const label = n.et === 1 ? 'BAD' : String(n.sc);
      const hex = n.et === 1 ? '#fbbf24' : n.sc >= 112 ? '#fef08a' : n.sc >= 100 ? '#f8fafc' : '#94a3b8';
      sp.visible = true;
      sp.material.map = this._getScoreSpriteTexture(label, hex);
      sp.material.opacity = Math.min(0.92, dtEvt * 14) * Math.max(0, 1 - Math.pow(dtEvt / 0.48, 2));
      sp.position.set(fxX, fxY + 0.14 + dtEvt * 0.58, fxZ - dtEvt * 2.1);
      const sc = part?.link ? 0.23 : n.sc >= 112 ? 0.44 : 0.37;
      sp.scale.set(sc, sc * 0.5, 1);
    }
  }

  _renderSlicePair(noteGeo, pair, n, part, baseCol, gx, gy, cutNoteZ, noteRotZ, dtEvt, debrisLife) {
    const frac = dtEvt / debrisLife;
    const dissolve = Math.max(0, (frac - 0.48) / 0.52) * 1.18;
    const opacity = 1.0 - THREE.MathUtils.smoothstep(frac, 0.28, 0.93);
    const heat = 1 - THREE.MathUtils.smoothstep(dtEvt, 0.036, 0.128);
    pair.meshA.geometry = pair.meshB.geometry = noteGeo;
    const shape = !part ? 0 : part.link ? 2 : 1;
    pair.capMatA.uniforms.uChainPart.value = pair.capMatB.uniforms.uChainPart.value = shape;
    pair.matA.uniforms.uDot.value = pair.matB.uniforms.uDot.value = n.d === 8;
    pair.matA.uniforms.uLink.value = pair.matB.uniforms.uLink.value = Boolean(part?.link);
    pair.matA.uniforms.uCutHeat.value = pair.capMatA.uniforms.uCutHeat.value = heat;
    pair.matB.uniforms.uCutHeat.value = pair.capMatB.uniforms.uCutHeat.value = heat;

    const seedX = hash01(n.id * 3.7) * 10.0;
    const seedY = hash01(n.id * 7.1) * 10.0;
    const seedZ = hash01(n.id * 11.3) * 10.0;

    pair.matA.uniforms.uBaseColor.value.copy(baseCol);
    pair.matA.uniforms.uOpacity.value = opacity;
    pair.matA.uniforms.uDissolve.value = dissolve;
    pair.matA.uniforms.uSeedOffset.value.set(seedX, seedY, seedZ);
    pair.matB.uniforms.uBaseColor.value.copy(baseCol);
    pair.matB.uniforms.uOpacity.value = opacity;
    pair.matB.uniforms.uDissolve.value = dissolve;
    pair.matB.uniforms.uSeedOffset.value.set(seedX + 2.1, seedY + 1.4, seedZ);

    pair.capMatA.uniforms.uColor.value.copy(baseCol);
    pair.capMatA.uniforms.uOpacity.value = opacity;
    pair.capMatA.uniforms.uDissolve.value = dissolve;
    pair.capMatA.uniforms.uSeedOffset.value.set(seedX, seedY, seedZ);
    pair.capMatB.uniforms.uColor.value.copy(baseCol);
    pair.capMatB.uniforms.uOpacity.value = opacity;
    pair.capMatB.uniforms.uDissolve.value = dissolve;
    pair.capMatB.uniforms.uSeedOffset.value.set(seedX + 2.1, seedY + 1.4, seedZ);

    const approachPassVelZ = 2.35;
    const sepVel = 3.25 + hash01(n.id * 11) * 0.75;
    const swingKick = Math.min(2.0, Math.max(0.7, (n.spd || 16) * 0.07));
    const gravDrop = -5.6 * dtEvt * dtEvt;

    this._rotAxis.set(-this._cutNormal.y, this._cutNormal.x, 0.28).normalize();
    this._invNoteRot.setFromAxisAngle(this._zUnit, -noteRotZ);
    this._localCutNorm.copy(this._cutNormal).applyQuaternion(this._invNoteRot).normalize();

    const vAx = this._cutNormal.x * sepVel + this._swingDir.x * swingKick * 0.55;
    const vAy = this._cutNormal.y * sepVel * 0.62 + this._swingDir.y * swingKick * 0.35 + 0.45;
    const vAz = approachPassVelZ + this._cutNormal.z * 0.55;
    pair.wrapA.visible = true;
    pair.wrapA.position.set(gx + vAx * dtEvt, gy + vAy * dtEvt + gravDrop, cutNoteZ + vAz * dtEvt);
    this._halfQuat.setFromAxisAngle(this._rotAxis, dtEvt * 5.2);
    pair.wrapA.quaternion.copy(this._halfQuat);
    pair.wrapA.scale.setScalar(1.0);
    pair.pivotA.rotation.set(0, 0, noteRotZ);

    this._worldCutNormal.copy(this._cutNormal).applyQuaternion(this._halfQuat).normalize();
    pair.matA.uniforms.uClipPlane.value.set(
      this._worldCutNormal.x,
      this._worldCutNormal.y,
      this._worldCutNormal.z,
      -this._worldCutNormal.dot(pair.wrapA.position),
    );
    this._capQuat.setFromUnitVectors(this._zUnit, this._localCutNorm);
    pair.capA.quaternion.copy(this._capQuat);
    pair.capA.position.set(0, 0, 0);
    pair.capA.updateMatrix();
    pair.capMatA.uniforms.uLocalToCube.value.copy(pair.capA.matrix);

    const vBx = -this._cutNormal.x * sepVel + this._swingDir.x * swingKick * 0.3;
    const vBy = -this._cutNormal.y * sepVel * 0.62 + this._swingDir.y * swingKick * 0.2 + 0.22;
    const vBz = approachPassVelZ * 0.88 - this._cutNormal.z * 0.55;
    pair.wrapB.visible = true;
    pair.wrapB.position.set(gx + vBx * dtEvt, gy + vBy * dtEvt + gravDrop, cutNoteZ + vBz * dtEvt);
    this._halfQuat.setFromAxisAngle(this._rotAxis, -dtEvt * 4.9);
    pair.wrapB.quaternion.copy(this._halfQuat);
    pair.wrapB.scale.setScalar(1.0);
    pair.pivotB.rotation.set(0, 0, noteRotZ);

    this._worldCutNormal.copy(this._cutNormal).negate().applyQuaternion(this._halfQuat).normalize();
    pair.matB.uniforms.uClipPlane.value.set(
      this._worldCutNormal.x,
      this._worldCutNormal.y,
      this._worldCutNormal.z,
      -this._worldCutNormal.dot(pair.wrapB.position),
    );
    this._capQuat.setFromUnitVectors(this._zUnit, this._localCutNorm.negate());
    pair.capB.quaternion.copy(this._capQuat);
    pair.capB.position.set(0, 0, 0);
    pair.capB.updateMatrix();
    pair.capMatB.uniforms.uLocalToCube.value.copy(pair.capB.matrix);
  }

  _emitNeedles(n, part, baseCol, fxX, fxY, fxZ, dtEvt, sparkLife) {
    const p = dtEvt / sparkLife;
    const dragT = (1 - Math.exp(-dtEvt * 6.5)) / 6.5;
    const needlesPerCut = part?.link ? 5 : this.reducedDebris ? 28 : 32;

    this._needleOrtho.crossVectors(this._swingDir, this._cutNormal);
    if (this._needleOrtho.lengthSq() < 0.01) this._needleOrtho.set(0, 0, 1);
    else this._needleOrtho.normalize();

    for (let k = 0; k < needlesPerCut && this._needleCount < NEEDLE_MAX; k++) {
      const ang = (k / needlesPerCut) * Math.PI * 2 + (hash01(n.id * 19 + k * 5.3) - 0.5) * 0.35;
      const speed = 5.8 + hash01(n.id * 31 + k * 7.9) * 5.2;
      const spreadN = (hash01(n.id * 43 + k * 3.7) - 0.5) * 0.82;

      this._needleDir
        .copy(this._swingDir)
        .multiplyScalar(Math.cos(ang) * 0.78 + 0.42)
        .addScaledVector(this._needleOrtho, Math.sin(ang) * 0.75)
        .addScaledVector(this._cutNormal, spreadN)
        .normalize();

      const dist = speed * dragT;
      const px = fxX + this._needleDir.x * dist;
      const py = fxY + this._needleDir.y * dist - 1.8 * dtEvt * dtEvt;
      const pz = fxZ + this._needleDir.z * dist;

      this._needleDummy.position.set(px, py, pz);
      this._needleUp.set(px + this._needleDir.x, py + this._needleDir.y - 3.6 * dtEvt, pz + this._needleDir.z);
      this._needleDummy.lookAt(this._needleUp);

      const lenScale = Math.max(0.15, (0.55 + hash01(n.id * 13 + k) * 0.95) * (1 - p * 0.72));
      const thickScale = Math.max(0.25, 1.0 - p * 0.7);
      this._needleDummy.scale.set(thickScale, thickScale, lenScale);
      this._needleDummy.updateMatrix();
      this.needleInstanced.setMatrixAt(this._needleCount, this._needleDummy.matrix);

      const whiteMix = (k % 3 === 0 ? 0.98 : 0.74) * (1 - p * 0.68);
      const fade = (1.35 - 0.85 * p) * (1 - p * p);
      this._needleCol.copy(baseCol).multiplyScalar(1.35).lerp(this._needleWhite, whiteMix).multiplyScalar(fade);
      this.needleInstanced.setColorAt(this._needleCount, this._needleCol);
      this._needleCount++;
    }
  }

  dispose() {
    this.clear();
    for (const tex of this.scoreTexCache.values()) tex.dispose();
    this.scoreTexCache.clear();

    for (const pair of this.slicePool) {
      pair.matA.dispose();
      pair.matB.dispose();
      pair.capMatA.dispose();
      pair.capMatB.dispose();
    }
    this.slicePool.length = 0;

    for (const sl of this.slashPool) sl.mat.dispose();
    this.slashPool.length = 0;

    for (const sp of this.popPool) sp.material.dispose();
    this.popPool.length = 0;

    this.capGeo.dispose();
    this.slashGeo.dispose();
    this.needleInstanced.dispose();
    this.needleGeo.dispose();
    this.needleMat.dispose();
  }
}
