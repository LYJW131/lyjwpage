import * as THREE from 'three';
import { createArcGeometry } from './arcs.js';
import { gridX, gridY } from './chains.js';
import { BeatSaberCutEffects } from './effects-cut.js';
import { NOTE_SCALE, PANEL_DEPTH, createArcMaterial, createNoteMaterial, createWallMaterial } from './shaders.js';
import { reflectOnRunway } from './stage.js';

// Beat Saber cutDirection 0..7 mapped to arrow.obj rotation around +Z (0=Up..7=DownRight).
const ARROW_OBJ_ANGLES = [
  Math.PI,
  0,
  -Math.PI / 2,
  Math.PI / 2,
  (-3 * Math.PI) / 4,
  (3 * Math.PI) / 4,
  -Math.PI / 4,
  Math.PI / 4,
];

const NOTE_POOL_SIZE = 96;

export class BeatSaberEffects {
  constructor(scene, bloomFogUniforms, lightUniforms, bladeUniforms, colors, bloomThreshold) {
    this.colorLeft = colors.left;
    this.colorRight = colors.right;
    this.wallColor = colors.wall;

    this.notesGroup = new THREE.Group();
    this.wallsGroup = new THREE.Group();
    this.arcsGroup = new THREE.Group();
    scene.add(this.notesGroup, this.wallsGroup, this.arcsGroup);

    this.noteLights = {
      ...lightUniforms,
      ...bladeUniforms,
      uBladeColor: { value: [this.colorLeft, this.colorRight] },
    };

    this.cutEffects = new BeatSaberCutEffects(scene, bloomFogUniforms, this.noteLights, colors);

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

    this.wallGeoCache = new Map();
    this.activeArcs = new Map();
    this.notePool = [];
    this.wallPool = [];
  }

  get reducedDebris() {
    return this.cutEffects.reducedDebris;
  }

  set reducedDebris(value) {
    this.cutEffects.reducedDebris = Boolean(value);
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
    this.cutEffects.clear();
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
    this.cutEffects.ensurePools(assets);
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
    this.cutEffects.beginFrame();

    const t = stream.playhead;
    const chartData = stream.chartData;
    const halfJumpDur = Math.max(0.45, Math.min(1.15, (stream.jumpDistance * 0.5) / Math.max(8, stream.njs)));

    let noteIdx = 0;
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
        this.cutEffects.renderMissPopup(gx, gy, dtEvt);
      } else if ((n.et === 0 || n.et === 1) && dtEvt < 0.52) {
        const cutNoteZ = -(0.85 + (n.st - n.t) * stream.njs);
        this.cutEffects.renderCut(this._noteGeometry(assets, part), n, part, gx, gy, cutNoteZ, noteRotZ, dtEvt);
      }
    }

    for (let i = noteIdx; i < this.notePool.length; i++) this.notePool[i].group.visible = false;
    this.cutEffects.endFrame();

    this._renderArcs(chartData.sliders, t, stream.njs, halfJumpDur);
    this._renderWalls(chartData.obstacles, t, stream.njs);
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
    this.cutEffects.dispose();
    for (const g of this.wallGeoCache.values()) g.dispose();
    this.wallGeoCache.clear();
    this.notePool.length = 0;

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
