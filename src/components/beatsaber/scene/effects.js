/* global document */
// Pooled Beat Saber gameplay entities & VFX:
// notes, bombs, chains, BSOR cutNormal sliced halves + SDF caps, razor slash flashes,
// instanced radiating needle sparks, 3D floating score sprites, V3 energy arcs, and crystal walls.

import * as THREE from 'three';
import { createArcGeometry } from './arcs.js';
import { gridX, gridY } from './chains.js';
import {
  NOTE_SCALE,
  PANEL_DEPTH,
  createArcMaterial,
  createCutCapMaterial,
  createCutSlashMaterial,
  createNoteMaterial,
  createWallMaterial,
} from './shaders.js';
import { reflectOnRunway } from './stage.js';

const ARROW_OBJ_ANGLES = [
  Math.PI, // 0: Up
  0, // 1: Down
  -Math.PI / 2, // 2: Left
  Math.PI / 2, // 3: Right
  (-3 * Math.PI) / 4, // 4: Up-Left
  (3 * Math.PI) / 4, // 5: Up-Right
  -Math.PI / 4, // 6: Down-Left
  Math.PI / 4, // 7: Down-Right
];

const NOTE_POOL_SIZE = 96;
const SLICE_POOL_SIZE = 20;
const SLASH_POOL_SIZE = 16;
const NEEDLE_MAX = 360;
const POP_POOL_SIZE = 24;

function hash01(seed) {
  const s = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return s - Math.floor(s);
}

export class BeatSaberEffects {
  constructor(scene, bloomFogUniforms, lightUniforms, bladeUniforms, colors, bloomThreshold) {
    this.scene = scene;
    this.bloomFogUniforms = bloomFogUniforms;
    this.colorLeft = colors.left;
    this.colorRight = colors.right;
    this.wallColor = colors.wall;
    this.reducedDebris = false;

    this.notesGroup = new THREE.Group();
    this.slicedGroup = new THREE.Group();
    this.slashGroup = new THREE.Group();
    this.emberGroup = new THREE.Group();
    this.wallsGroup = new THREE.Group();
    this.arcsGroup = new THREE.Group();
    this.scorePopGroup = new THREE.Group();
    this.scene.add(
      this.notesGroup,
      this.slicedGroup,
      this.slashGroup,
      this.emberGroup,
      this.wallsGroup,
      this.arcsGroup,
      this.scorePopGroup,
    );

    this.noteLights = {
      ...lightUniforms,
      ...bladeUniforms,
      uBladeColor: { value: [this.colorLeft, this.colorRight] },
    };

    this.MAT_MINE = new THREE.MeshStandardMaterial({
      color: 0x68625b,
      emissive: 0x0e0e11,
      metalness: 0.32,
      roughness: 0.65,
    });
    this.MAT_MARK_WHITE = new THREE.MeshBasicMaterial({
      color: new THREE.Color().setScalar(bloomThreshold + 0.003),
      toneMapped: false,
    });
    this.MAT_WALL = createWallMaterial(bloomFogUniforms, lightUniforms, this.wallColor.getHex());
    this.MAT_ARC_L = createArcMaterial(lightUniforms, this.colorLeft.getHex());
    this.MAT_ARC_R = createArcMaterial(lightUniforms, this.colorRight.getHex());
    this.MAT_NOTE_L = createNoteMaterial(bloomFogUniforms, this.noteLights, this.colorLeft.getHex());
    this.MAT_NOTE_R = createNoteMaterial(bloomFogUniforms, this.noteLights, this.colorRight.getHex());
    this.MAT_NOTE_MISS = createNoteMaterial(bloomFogUniforms, this.noteLights, 0x992028, {
      transparent: true,
      opacity: 0.45,
    });

    const dotVariant = (arrow, link = false) => {
      const mat = createNoteMaterial(bloomFogUniforms, this.noteLights, 0, {
        dot: true,
        link,
        transparent: arrow.transparent,
        opacity: arrow.uniforms.uOpacity.value,
      });
      mat.uniforms.uBaseColor = arrow.uniforms.uBaseColor;
      return mat;
    };
    this.MAT_DOT_L = dotVariant(this.MAT_NOTE_L);
    this.MAT_DOT_R = dotVariant(this.MAT_NOTE_R);
    this.MAT_DOT_MISS = dotVariant(this.MAT_NOTE_MISS);
    this.MAT_LINK_L = dotVariant(this.MAT_NOTE_L, true);
    this.MAT_LINK_R = dotVariant(this.MAT_NOTE_R, true);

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
    this.wallGeoCache = new Map();
    this.activeArcs = new Map();
    this.notePool = [];
    this.slicePool = [];
    this.slashPool = [];
    this.popPool = [];
    this.wallPool = [];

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

  syncColors() {
    this.MAT_NOTE_L.uniforms.uBaseColor.value.copy(this.colorLeft);
    this.MAT_NOTE_R.uniforms.uBaseColor.value.copy(this.colorRight);
    this.MAT_WALL.uniforms.uWallColor.value.copy(this.wallColor);
    this.MAT_ARC_L.uniforms.uColor.value.copy(this.colorLeft);
    this.MAT_ARC_R.uniforms.uColor.value.copy(this.colorRight);
  }

  clearDynamic() {
    for (const mesh of this.activeArcs.values()) {
      this.arcsGroup.remove(mesh);
      mesh.geometry.dispose();
    }
    this.activeArcs.clear();
    this.wallsGroup.clear();
    this.wallPool.length = 0;
    for (const slot of this.notePool) slot.group.visible = false;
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

  _getCachedWallGeo(w, h, d) {
    const key = `${w.toFixed(2)}|${h.toFixed(2)}|${d.toFixed(2)}`;
    if (this.wallGeoCache.has(key)) return this.wallGeoCache.get(key);
    if (this.wallGeoCache.size > 48) {
      const firstKey = this.wallGeoCache.keys().next().value;
      this.wallGeoCache.get(firstKey).dispose();
      this.wallGeoCache.delete(firstKey);
    }
    const g = new THREE.BoxGeometry(w, h, d);
    this.wallGeoCache.set(key, g);
    return g;
  }

  _ensurePools(assets) {
    if (!this.notePool.length) {
      for (let i = 0; i < NOTE_POOL_SIZE; i++) {
        const group = new THREE.Group();
        const body = new THREE.Mesh(assets.beatGeo, this.MAT_NOTE_L);
        body.scale.setScalar(NOTE_SCALE);
        const arrow = new THREE.Mesh(assets.arrowGeo, this.MAT_MARK_WHITE);
        arrow.scale.set(1.1 * NOTE_SCALE, 1.13 * NOTE_SCALE, NOTE_SCALE);
        arrow.position.y = 0.004 * NOTE_SCALE;
        const dot = new THREE.Mesh(assets.dotGeo, this.MAT_MARK_WHITE);
        dot.scale.setScalar(NOTE_SCALE);
        arrow.position.z = dot.position.z = -PANEL_DEPTH * NOTE_SCALE;
        const mine = new THREE.Mesh(assets.mineGeo, this.MAT_MINE);
        mine.scale.setScalar(1.42);
        group.add(body, arrow, dot, mine);
        reflectOnRunway(group);
        group.visible = false;
        this.notesGroup.add(group);
        this.notePool.push({ group, body, arrow, dot, mine });
      }
    }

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

  _noteGeometry(assets, part) {
    if (!part) return assets.beatGeo;
    return part.link ? assets.sliderChainGeo : assets.sliderHeadGeo;
  }

  _showNote(assets, slot, n, part, x, y, z, pitch, angle, missed) {
    const mine = n.et === 3 || n.c === 3;
    const dot = part ? part.link : n.d === 8;
    slot.group.visible = true;
    slot.group.position.set(x, y, z);
    slot.mine.visible = mine;
    slot.body.visible = !mine;
    slot.arrow.visible = !mine && !dot;
    slot.dot.visible = !mine && dot;
    slot.group.rotation.set(pitch, 0, angle);
    if (mine) return;
    slot.body.geometry = this._noteGeometry(assets, part);
    if (missed) slot.body.material = dot ? this.MAT_DOT_MISS : this.MAT_NOTE_MISS;
    else if (part?.link) slot.body.material = n.c === 0 ? this.MAT_LINK_L : this.MAT_LINK_R;
    else if (dot) slot.body.material = n.c === 0 ? this.MAT_DOT_L : this.MAT_DOT_R;
    else slot.body.material = n.c === 0 ? this.MAT_NOTE_L : this.MAT_NOTE_R;
    const r = (part?.link ? 0.23 : 1) * NOTE_SCALE;
    slot.dot.scale.set(r, r, NOTE_SCALE);
    slot.dot.position.z = slot.arrow.position.z = part ? 0 : -PANEL_DEPTH * NOTE_SCALE;
  }

  renderFrame(stream, assets) {
    this._ensurePools(assets);
    const t = stream.playhead;
    const chartData = stream.chartData;
    const halfJumpDur = Math.max(0.45, Math.min(1.15, (stream.jumpDistance * 0.5) / Math.max(8, stream.njs)));

    let noteIdx = 0;
    let sliceIdx = 0;
    let slashIdx = 0;
    let needleCount = 0;
    let popIdx = 0;

    const layout = stream.getVisualLayout();
    const layoutNotes = layout.notes;
    const minSt = t - 1.1;
    const maxSt = t + halfJumpDur * 2.1;

    let startIdx = 0;
    let hiIdx = layoutNotes.length;
    while (startIdx < hiIdx) {
      const mid = (startIdx + hiIdx) >>> 1;
      if (layoutNotes[mid].st < minSt) startIdx = mid + 1;
      else hiIdx = mid;
    }

    for (let idx = startIdx; idx < layoutNotes.length; idx++) {
      const n = layoutNotes[idx];
      if (n.st > maxSt) break;
      const dtSpawn = n.st - t;
      const dtEvt = t - n.t;
      if (dtSpawn < -0.75 && dtEvt > 0.65) continue;

      const part = layout.parts.get(n);
      if (part === null) continue;
      const gx = part?.x ?? gridX(n.x);
      const gy = part?.y ?? gridY(n.y);
      const gzBs = 0.85 + dtSpawn * stream.njs;
      const noteRotZ = part?.angle ?? ARROW_OBJ_ANGLES[n.d] ?? 0;

      if (dtEvt < 0) {
        if (noteIdx < this.notePool.length) {
          const slot = this.notePool[noteIdx++];
          const jumpFrac = Math.max(0, (dtSpawn - halfJumpDur * 0.85) / (halfJumpDur * 0.95));
          const jumpDrop = -0.62 * jumpFrac * jumpFrac;
          const flipPitch = jumpFrac * jumpFrac * 0.35;
          this._showNote(assets, slot, n, part, gx, gy + jumpDrop, -gzBs, flipPitch, noteRotZ, false);
          if (slot.mine.visible) slot.group.rotation.set(t * 1.4 + n.x, t * 1.8 + n.st, 0);
        }
      } else if (n.et === 2 && dtEvt < 0.45) {
        if (noteIdx < this.notePool.length) {
          this._showNote(assets, this.notePool[noteIdx++], n, part, gx, gy, -gzBs, 0, noteRotZ, true);
        }
        if (popIdx < this.popPool.length && dtEvt < 0.62) {
          const sp = this.popPool[popIdx++];
          sp.visible = true;
          sp.material.map = this._getScoreSpriteTexture('MISS', '#f87171');
          sp.material.opacity = Math.max(0, 1 - dtEvt / 0.62);
          sp.position.set(gx, gy + 0.22 + dtEvt * 0.65, -0.85 - dtEvt * 1.7);
          sp.scale.set(0.56, 0.28, 1);
        }
      } else if ((n.et === 0 || n.et === 1) && dtEvt < 0.52) {
        const cutNoteZ = -(0.85 + (n.st - n.t) * stream.njs);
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
        if (!this.reducedDebris && sliceIdx < this.slicePool.length && dtEvt < debrisLife) {
          this._renderSlicePair(assets, this.slicePool[sliceIdx++], n, part, baseCol, gx, gy, cutNoteZ, noteRotZ, dtEvt, debrisLife);
        }

        if (!part?.link && slashIdx < this.slashPool.length && dtEvt < 0.11) {
          const sl = this.slashPool[slashIdx++];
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
          needleCount = this._emitNeedles(n, part, baseCol, fxX, fxY, fxZ, dtEvt, sparkLife, needleCount);
        }

        if (popIdx < this.popPool.length && dtEvt < 0.48) {
          const sp = this.popPool[popIdx++];
          const label = n.et === 1 ? 'BAD' : String(n.sc);
          const hex =
            n.et === 1 ? '#fbbf24' : n.sc >= 112 ? '#fef08a' : n.sc >= 100 ? '#f8fafc' : '#94a3b8';
          sp.visible = true;
          sp.material.map = this._getScoreSpriteTexture(label, hex);
          sp.material.opacity = Math.min(0.92, dtEvt * 14) * Math.max(0, 1 - Math.pow(dtEvt / 0.48, 2));
          sp.position.set(fxX, fxY + 0.14 + dtEvt * 0.58, fxZ - dtEvt * 2.1);
          const sc = part?.link ? 0.23 : n.sc >= 112 ? 0.44 : 0.37;
          sp.scale.set(sc, sc * 0.5, 1);
        }
      }
    }

    for (let i = noteIdx; i < this.notePool.length; i++) this.notePool[i].group.visible = false;
    for (let i = sliceIdx; i < this.slicePool.length; i++) {
      this.slicePool[i].wrapA.visible = false;
      this.slicePool[i].wrapB.visible = false;
    }
    for (let i = slashIdx; i < this.slashPool.length; i++) this.slashPool[i].mesh.visible = false;
    this.needleInstanced.count = needleCount;
    if (needleCount > 0) {
      this.needleInstanced.instanceMatrix.needsUpdate = true;
      if (this.needleInstanced.instanceColor) this.needleInstanced.instanceColor.needsUpdate = true;
    }
    for (let i = popIdx; i < this.popPool.length; i++) this.popPool[i].visible = false;

    this._renderArcs(chartData.sliders, t, stream.njs, halfJumpDur);
    this._renderWalls(chartData.obstacles, t, stream.njs);
  }

  _renderSlicePair(assets, pair, n, part, baseCol, gx, gy, cutNoteZ, noteRotZ, dtEvt, debrisLife) {
    const frac = dtEvt / debrisLife;
    const dissolve = Math.max(0, (frac - 0.48) / 0.52) * 1.18;
    const opacity = 1.0 - THREE.MathUtils.smoothstep(frac, 0.28, 0.93);
    const heat = 1 - THREE.MathUtils.smoothstep(dtEvt, 0.036, 0.128);
    pair.meshA.geometry = pair.meshB.geometry = this._noteGeometry(assets, part);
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

  _emitNeedles(n, part, baseCol, fxX, fxY, fxZ, dtEvt, sparkLife, needleCount) {
    const p = dtEvt / sparkLife;
    const dragT = (1 - Math.exp(-dtEvt * 6.5)) / 6.5;
    const needlesPerCut = part?.link ? 5 : this.reducedDebris ? 28 : 32;

    this._needleOrtho.crossVectors(this._swingDir, this._cutNormal);
    if (this._needleOrtho.lengthSq() < 0.01) this._needleOrtho.set(0, 0, 1);
    else this._needleOrtho.normalize();

    for (let k = 0; k < needlesPerCut && needleCount < NEEDLE_MAX; k++) {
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
      this.needleInstanced.setMatrixAt(needleCount, this._needleDummy.matrix);

      const whiteMix = (k % 3 === 0 ? 0.98 : 0.74) * (1 - p * 0.68);
      const fade = (1.35 - 0.85 * p) * (1 - p * p);
      this._needleCol.copy(baseCol).multiplyScalar(1.35).lerp(this._needleWhite, whiteMix).multiplyScalar(fade);
      this.needleInstanced.setColorAt(needleCount, this._needleCol);
      needleCount++;
    }
    return needleCount;
  }

  _renderArcs(sliders, t, njs, halfJumpDur) {
    this.MAT_ARC_L.uniforms.uMotion.value.set(njs, halfJumpDur);
    this.MAT_ARC_R.uniforms.uMotion.value.set(njs, halfJumpDur);
    for (const [sl, mesh] of this.activeArcs) {
      if (sl.tTail < t - 0.1 || sl.tHead > t + halfJumpDur * 2) {
        this.arcsGroup.remove(mesh);
        mesh.geometry.dispose();
        this.activeArcs.delete(sl);
      }
    }
    for (const sl of sliders) {
      if (sl.tTail < t - 0.1) continue;
      if (sl.tHead > t + halfJumpDur * 2) break;
      let mesh = this.activeArcs.get(sl);
      if (!mesh) {
        mesh = new THREE.Mesh(
          createArcGeometry(sl, (sl.tTail - sl.tHead) * njs),
          sl.c === 0 ? this.MAT_ARC_L : this.MAT_ARC_R,
        );
        reflectOnRunway(mesh);
        this.activeArcs.set(sl, mesh);
        this.arcsGroup.add(mesh);
      }
      mesh.position.z = -(0.85 + (sl.tHead - t) * njs);
    }
  }

  _renderWalls(obstacles, t, njs) {
    let wallCount = 0;
    for (let i = 0; i < obstacles.length; i++) {
      const w = obstacles[i];
      const startZ = (w.tStart - t) * njs + 0.85;
      const lenZ = Math.max(0.35, (w.tEnd - w.tStart) * njs);
      const endZ = startZ + lenZ;
      if (endZ < 0.35) continue;
      if (startZ > 36) break;
      const width = Math.max(0.45, w.w * 0.6);
      const height = Math.max(0.55, w.h * 0.52);
      const cx = (w.x - 1.5) * 0.6 + (width - 0.6) / 2;
      const cy = 0.35 + w.y * 0.48 + height / 2;
      const cz = -(startZ + lenZ / 2);
      const geometry = this._getCachedWallGeo(width, height, lenZ);
      let mesh = this.wallPool[wallCount++];
      if (!mesh) {
        mesh = new THREE.Mesh(geometry, this.MAT_WALL);
        reflectOnRunway(mesh);
        this.wallPool.push(mesh);
        this.wallsGroup.add(mesh);
      }
      mesh.geometry = geometry;
      mesh.visible = true;
      mesh.position.set(cx, cy, cz);
    }
    for (let i = wallCount; i < this.wallPool.length; i++) this.wallPool[i].visible = false;
  }

  dispose() {
    this.clearDynamic();
    for (const g of this.wallGeoCache.values()) g.dispose();
    this.wallGeoCache.clear();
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
    this.notePool.length = 0;

    this.capGeo.dispose();
    this.slashGeo.dispose();
    this.needleInstanced.dispose();
    this.needleGeo.dispose();
    this.needleMat.dispose();

    for (const mat of [
      this.MAT_MINE,
      this.MAT_MARK_WHITE,
      this.MAT_WALL,
      this.MAT_ARC_L,
      this.MAT_ARC_R,
      this.MAT_NOTE_L,
      this.MAT_NOTE_R,
      this.MAT_NOTE_MISS,
      this.MAT_DOT_L,
      this.MAT_DOT_R,
      this.MAT_DOT_MISS,
      this.MAT_LINK_L,
      this.MAT_LINK_R,
    ]) {
      mat.dispose();
    }
  }
}
