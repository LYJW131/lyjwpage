// Beat Saber stage controller and lighting event engine.
// Evaluates basicBeatmapEvents (channels 0..4, boost 5, ring spin/zoom 8/9,
// laser speeds 12/13) and drives fixtures, volumetric lasers, skybox, and line lights.

import * as THREE from 'three';
import { normalizeLightEvents } from './protocol.js';
import { MAX_LINE_LIGHTS, createFixtureMaterial, createPlatformMaterial } from './shaders.js';
import {
  RUNWAY_Y,
  buildChromaStage,
  buildCloudStage,
  buildNativeArena,
  createRunway,
  enableBloomFogLayer,
  makeHdrEmissiveMat,
  reflectOnRunway,
} from './stage-builders.js';

export { reflectOnRunway };

export function readLightEvents(map) {
  return normalizeLightEvents(map);
}

export class BeatSaberStage {
  constructor(scene, bloomFog, lightUniforms, runwayTextures) {
    this.scene = scene;
    this.bloomFog = bloomFog;
    this.lightUniforms = lightUniforms;
    this.runwayTextures = runwayTextures;

    this.root = new THREE.Group();
    this.scene.add(this.root);

    this.envLeft = new THREE.Color(0xd81f48);
    this.envRight = new THREE.Color(0x1e88ff);
    this.envLeftBoost = new THREE.Color(0xee3890);
    this.envRightBoost = new THREE.Color(0x28d6ff);
    this.whiteLight = new THREE.Color(0xeef6ff);

    this._railChannel = 4;
    this.channelMats = { 0: [], 1: [], 2: [], 3: [], 4: [] };
    this.volLasers = { 0: [], 2: [], 3: [] };
    this.rings = [];
    this.leftLaserPivots = [];
    this.rightLaserPivots = [];
    this.backLaserPivots = [];
    this.chromaLights = [];
    this.stageMeshCount = 0;
    this.hasCustomChroma = false;
    this.clouds = false;
    this.suspended = false;

    this._beat = { value: 0 };

    this._ringAngle = Math.PI / 4;
    this._ringTargetAngle = Math.PI / 4;
    this._ringStepAngle = 0.085;
    this._ringTargetStep = 0.085;
    this._ringSpacing = 3.8;
    this._ringTargetSpacing = 3.8;
    this._lastRingSpinIdx = -1;
    this._lastRingZoomIdx = -1;
    this._leftLaserPhase = 0;
    this._rightLaserPhase = 0;
    this._lastUpdateTime = null;

    this._tmpCol = new THREE.Color();
    this._chCols = [
      new THREE.Color(),
      new THREE.Color(),
      new THREE.Color(),
      new THREE.Color(),
      new THREE.Color(),
    ];
    this._chIntensities = [0.4, 0.4, 0.4, 0.4, 0.4];
    this._tmpPos = new THREE.Vector3();
    this._tmpDir = new THREE.Vector3();
  }

  setPalette(cs) {
    this.envLeft.setHex(0xd81f48);
    this.envRight.setHex(0x1e88ff);
    this.envLeftBoost.setHex(0xf23892);
    this.envRightBoost.setHex(0x28d6ff);

    if (cs?.envLeft) this.envLeft.setRGB(cs.envLeft.r, cs.envLeft.g, cs.envLeft.b, THREE.SRGBColorSpace);
    if (cs?.envRight) this.envRight.setRGB(cs.envRight.r, cs.envRight.g, cs.envRight.b, THREE.SRGBColorSpace);
    if (cs?.envLeftBoost) {
      this.envLeftBoost.setRGB(cs.envLeftBoost.r, cs.envLeftBoost.g, cs.envLeftBoost.b, THREE.SRGBColorSpace);
    } else {
      this.envLeftBoost.copy(this.envLeft).offsetHSL(0.06, 0.05, 0.08);
    }
    if (cs?.envRightBoost) {
      this.envRightBoost.setRGB(cs.envRightBoost.r, cs.envRightBoost.g, cs.envRightBoost.b, THREE.SRGBColorSpace);
    } else {
      this.envRightBoost.copy(this.envRight).offsetHSL(-0.06, 0.05, 0.08);
    }
  }

  clear() {
    const disposedGeos = new Set();
    const disposedMats = new Set();
    while (this.root.children.length) {
      const obj = this.root.children[0];
      this.root.remove(obj);
      obj.traverse((c) => {
        if (c.isInstancedMesh) c.dispose();
        if (c.geometry && !disposedGeos.has(c.geometry)) {
          disposedGeos.add(c.geometry);
          c.geometry.dispose();
        }
        if (c.isReflector) {
          c.dispose();
        } else if (c.material) {
          const mats = Array.isArray(c.material) ? c.material : [c.material];
          for (const m of mats) {
            if (!disposedMats.has(m)) {
              disposedMats.add(m);
              m.dispose();
            }
          }
        }
      });
    }
    this.channelMats = { 0: [], 1: [], 2: [], 3: [], 4: [] };
    this.volLasers = { 0: [], 2: [], 3: [] };
    this.rings = [];
    this.leftLaserPivots = [];
    this.rightLaserPivots = [];
    this.backLaserPivots = [];
    this.chromaLights = [];
    this.stageMeshCount = 0;
    this.hasCustomChroma = false;
    this.clouds = false;
    this.suspended = false;
    this._lastUpdateTime = null;
    this.bloomFog.skyboxMat.uniforms.uCloudSky.value = false;
    this.bloomFog.skyboxMat.uniforms.uSkySpread.value.set(6.4, 4.2);
    this.bloomFog.skyboxMat.uniforms.uHorizonLight.value.setScalar(0);

    this._ringAngle = Math.PI / 4;
    this._ringTargetAngle = Math.PI / 4;
    this._ringStepAngle = 0.075;
    this._ringTargetStep = 0.075;
    this._ringSpacing = 3.8;
    this._ringTargetSpacing = 3.8;
    this._lastRingSpinIdx = -1;
    this._lastRingZoomIdx = -1;
    this._leftLaserPhase = 0;
    this._rightLaserPhase = 0;
  }

  _fixture(channel, mult, baseDim) {
    const mat = createFixtureMaterial(this._beat);
    this.channelMats[channel].push({ color: mat.uniforms.uLight.value, mult, baseDim });
    return mat;
  }

  build(envName, chromaEnv = [], chromaMats = {}) {
    this.clear();
    this.hasCustomChroma = Array.isArray(chromaEnv) && chromaEnv.some((item) => item?.geometry);
    const theatre = !this.hasCustomChroma && (envName === 'PanicEnvironment' || envName === 'Panic2Environment');
    this.clouds = !this.hasCustomChroma && envName === 'BillieEnvironment';
    this.suspended = !this.hasCustomChroma && envName === 'DefaultEnvironment';
    this.bloomFog.skyboxMat.uniforms.uCloudSky.value = this.clouds;
    if (this.suspended) this.bloomFog.skyboxMat.uniforms.uSkySpread.value.set(3.3, 3.1);
    this._railChannel = theatre ? 0 : 4;

    const deckTop = createRunway();
    createPlatformMaterial(this.bloomFog.uniforms, this.lightUniforms, {
      reflector: deckTop,
      baseColor: 0x0b101b,
      albedoMap: this.runwayTextures?.albedo,
      normalMap: this.runwayTextures?.normal,
      specMap: this.runwayTextures?.specular,
      uvScaleX: 1.0,
      uvScaleY: 1.0,
      normalStrength: 0.34,
      normalDistance: 34.0,
      texDistance: 46.0,
      reflectionStrength: 0.62,
      lightingStrength: 1.08,
      ambientStrength: 0.28,
      fogStartOffset: 10.0,
      fogScale: 0.9,
      fogHeightOffset: 0.0,
      fogHeightScale: 1.0,
    });

    const structureMat = createPlatformMaterial(this.bloomFog.uniforms, this.lightUniforms, {
      baseColor: 0x090d16,
      reflectionStrength: 0.85,
      lightingStrength: 0.82,
      ambientStrength: 0.22,
      fogStartOffset: 6.0,
      fogScale: 0.95,
      fogHeightOffset: 0.0,
      fogHeightScale: 1.0,
    });

    this.root.add(deckTop);

    const deckBody = new THREE.Mesh(new THREE.BoxGeometry(3.16, 0.34, 72), structureMat);
    deckBody.position.set(0, RUNWAY_Y - 0.18, -33.5);
    this.root.add(deckBody);

    const spine = new THREE.Mesh(new THREE.BoxGeometry(1.15, 16, 70), structureMat);
    spine.position.set(0, RUNWAY_Y - 8.35, -33.5);
    this.root.add(spine);

    for (const sx of [-1.54, 1.54]) {
      const stripMat = makeHdrEmissiveMat(0x2090ff);
      this.channelMats[this._railChannel].push({
        color: stripMat.color,
        mult: theatre ? 1.9 : this.clouds ? 0.55 : 1.24,
        baseDim: 0.14,
      });
      const strip = new THREE.Mesh(new THREE.BoxGeometry(0.048, 0.036, 72), stripMat);
      strip.position.set(sx, RUNWAY_Y + 0.014, -33.5);
      enableBloomFogLayer(strip);
      this.root.add(strip);

      const rail = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.14, 72), structureMat);
      rail.position.set(sx * 1.07, RUNWAY_Y - 0.05, -33.5);
      this.root.add(rail);
    }

    const stanceMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(0.06, 0.12, 0.19),
      transparent: true,
      opacity: 0.36,
      toneMapped: false,
    });
    const stanceRing = new THREE.Mesh(new THREE.RingGeometry(0.46, 0.475, 64), stanceMat);
    stanceRing.rotation.x = -Math.PI / 2;
    stanceRing.position.set(0, RUNWAY_Y + 0.012, 0);
    this.root.add(stanceRing);

    const ribGeo = new THREE.BoxGeometry(6.8, 0.22, 0.36);
    for (let i = 0; i < 12; i++) {
      const rib = new THREE.Mesh(ribGeo, structureMat);
      rib.position.set(0, RUNWAY_Y - 0.58, -4.5 - i * 5.6);
      this.root.add(rib);
    }

    if (this.clouds) {
      this.bloomFog.setFogParams({ brightnessMult: 0.3, horizonColor: 0x07121b });
      buildCloudStage(this, structureMat);
    } else if (!this.hasCustomChroma) {
      this.bloomFog.setFogParams(theatre ? { brightnessMult: 0.36, horizonColor: 0x100c0b } : {});
      buildNativeArena(this, structureMat, envName, theatre);
    } else {
      this.bloomFog.setFogParams({
        offset: 120.0,
        attenuation: 0.00018,
        heightStartY: -22.0,
        heightSpan: 18.0,
        brightnessMult: 0.72,
      });
      buildChromaStage(this, chromaEnv, chromaMats);
    }
  }

  update(songTime, beat, mapEvents, dtWall = 0.016) {
    const dt = Math.min(0.05, Math.max(0.001, dtWall));
    this.lightUniforms.uTime.value = songTime;
    this._beat.value = beat;

    let boostOn = false;
    let leftSpeed = 1.2;
    let rightSpeed = 1.2;
    let ringSpinCount = 0;
    let ringZoomState = false;
    const lastEv = [null, null, null, null, null];
    const nextEv = [null, null, null, null, null];
    const lastLit = [null, null, null, null, null];

    for (let i = 0; i < mapEvents.length; i++) {
      const ev = mapEvents[i];
      if (ev.b - beat > 1e-9) {
        if (ev.et >= 0 && ev.et <= 4 && !nextEv[ev.et]) nextEv[ev.et] = ev;
        continue;
      }
      if (ev.et >= 0 && ev.et <= 4) {
        lastEv[ev.et] = ev;
        if (ev.i !== 0) lastLit[ev.et] = ev;
      } else if (ev.et === 5) boostOn = ev.i === 1;
      else if (ev.et === 8) ringSpinCount++;
      else if (ev.et === 9) ringZoomState = !ringZoomState;
      else if (ev.et === 12) leftSpeed = ev.i;
      else if (ev.et === 13) rightSpeed = ev.i;
    }

    const activeLeft = boostOn ? this.envLeftBoost : this.envLeft;
    const activeRight = boostOn ? this.envRightBoost : this.envRight;

    const resolveEventColor = (ev, out) => {
      if (!ev || ev.i === 0) return out.setRGB(0, 0, 0);
      if (ev.rgb) return out.setRGB(ev.rgb[0], ev.rgb[1], ev.rgb[2], THREE.SRGBColorSpace);
      if (ev.i >= 1 && ev.i <= 4) return out.copy(activeRight);
      if (ev.i >= 5 && ev.i <= 8) return out.copy(activeLeft);
      return out.copy(this.whiteLight);
    };

    for (let ch = 0; ch < 5; ch++) {
      const ev = lastEv[ch];
      const outCol = this._chCols[ch];
      let intensity;

      if (!ev) {
        outCol.copy(ch === 2 ? activeLeft : activeRight);
        intensity = ch === 4 ? 0.55 : ch === 1 ? 0.35 : 0.28;
      } else if (ev.i === 0) {
        if (!this.hasCustomChroma && lastLit[ch]) resolveEventColor(lastLit[ch], outCol);
        else outCol.copy(ch === 2 ? activeLeft : activeRight);
        intensity = 0.04;
      } else {
        resolveEventColor(ev, outCol);
        const dtB = Math.max(0, beat - ev.b);
        const fScale = ev.f ?? 1;
        const mode = ((ev.i - 1) % 4) + 1;
        if (mode === 1) {
          intensity = 1.0 * fScale;
        } else if (mode === 2) {
          intensity = (1.0 + 0.95 * Math.exp(-dtB * 3.8)) * fScale;
        } else if (mode === 3) {
          intensity = (0.04 + 1.76 * Math.exp(-dtB * 2.4)) * fScale;
        } else {
          const nxt = nextEv[ch];
          if (nxt && nxt.b > ev.b) {
            const frac = Math.min(1, Math.max(0, (beat - ev.b) / (nxt.b - ev.b)));
            resolveEventColor(nxt, this._tmpCol);
            outCol.lerp(this._tmpCol, frac);
            const targetInt = nxt.i === 0 ? 0.05 : nxt.f ?? 1;
            intensity = fScale + (targetInt - fScale) * frac;
          } else {
            intensity = 1.0 * fScale;
          }
        }
      }

      this._chIntensities[ch] = intensity;
    }

    const sky = this.bloomFog.skyboxMat.uniforms;
    if (this.clouds) {
      const elapsed = songTime - this._lastUpdateTime;
      const mix =
        this._lastUpdateTime === null || elapsed < 0 || elapsed > 0.2
          ? 1
          : 1 - Math.exp(-elapsed / 0.055);
      this._lastUpdateTime = songTime;
      sky.uSkyTime.value = songTime;
      const rays = Math.min(1, 0.39 * (this._chIntensities[1] + this._chIntensities[2]));
      sky.uRayStrength.value += (rays - sky.uRayStrength.value) * mix;
      this._tmpCol
        .copy(this._chCols[4])
        .multiplyScalar(0.96)
        .addScalar(0.54)
        .multiply(this._chCols[4])
        .multiplyScalar(0.36 + 0.78 * this._chIntensities[4] + 0.19 * this._chIntensities[0]);
      sky.uHorizonLight.value.lerp(this._tmpCol, mix);
    } else {
      const power = this.suspended ? 0.045 + 0.13 * this._chIntensities[0] : this._chIntensities[0] * 0.045;
      sky.uHorizonLight.value.copy(this._chCols[0]).multiplyScalar(this.hasCustomChroma ? 0 : power);
    }

    for (let ch = 0; ch < 5; ch++) {
      const col = this._chCols[ch];
      const inten = this._chIntensities[ch];
      for (const item of this.channelMats[ch]) {
        const eff = Math.max(item.baseDim, inten) * item.mult;
        item.color.copy(col).multiplyScalar(eff).addScalar(0.06 * Math.max(0, eff - 0.38));
      }
      if (this.volLasers[ch]) {
        for (const vMat of this.volLasers[ch]) {
          vMat.uniforms.uColor.value.copy(col);
          vMat.uniforms.uIntensity.value = inten * (ch === 0 ? 1.35 : 1.5);
        }
      }
    }

    for (const cl of this.chromaLights) {
      const ch = Math.max(0, Math.min(4, cl.type));
      const col = this._chCols[ch];
      const inten = this._chIntensities[ch];
      cl.material.color.copy(cl.baseColor).lerp(col, 0.55).multiplyScalar(0.65 + inten * 0.55);
    }

    this.lightUniforms.uEnvLightL.value.copy(this._chCols[2]).multiplyScalar(0.45 + this._chIntensities[2] * 0.85);
    this.lightUniforms.uEnvLightR.value.copy(this._chCols[3]).multiplyScalar(0.45 + this._chIntensities[3] * 0.85);
    this.lightUniforms.uEnvBack.value.copy(this._chCols[0]).multiplyScalar(0.35 + this._chIntensities[0] * 0.95);

    if (ringSpinCount !== this._lastRingSpinIdx) {
      if (this._lastRingSpinIdx >= 0) {
        const dir = ringSpinCount % 2 === 0 ? 1 : -1;
        this._ringTargetAngle += dir * (Math.PI * 0.5);
        this._ringTargetStep = dir * (0.055 + ((ringSpinCount * 37) % 10) * 0.012);
      }
      this._lastRingSpinIdx = ringSpinCount;
    }
    if (ringZoomState !== this._lastRingZoomIdx) {
      this._ringTargetSpacing = ringZoomState ? 2.55 : 4.15;
      this._lastRingZoomIdx = ringZoomState;
    }

    const ringLerp = 1 - Math.exp(-dt * 4.2);
    this._ringAngle += (this._ringTargetAngle - this._ringAngle) * ringLerp;
    this._ringStepAngle += (this._ringTargetStep - this._ringStepAngle) * ringLerp;
    this._ringSpacing += (this._ringTargetSpacing - this._ringSpacing) * (1 - Math.exp(-dt * 3.4));

    for (const r of this.rings) {
      const targetA = this._ringAngle + r.index * this._ringStepAngle;
      const targetZ = r.firstZ - r.index * this._ringSpacing;
      const perRingLerp = 1 - Math.exp(-dt * (5.2 - r.index * 0.16));
      r.currentAngle += (targetA - r.currentAngle) * perRingLerp;
      r.currentZ += (targetZ - r.currentZ) * ringLerp;
      r.group.rotation.z = r.currentAngle;
      r.group.position.z = r.currentZ;
    }

    const speedFactorL = leftSpeed > 0 ? 0.35 + Math.min(8, leftSpeed) * 0.32 : 0.12;
    const speedFactorR = rightSpeed > 0 ? 0.35 + Math.min(8, rightSpeed) * 0.32 : 0.12;
    this._leftLaserPhase += dt * speedFactorL;
    this._rightLaserPhase += dt * speedFactorR;

    for (const lp of this.leftLaserPivots) {
      lp.pivot.rotation.z = lp.baseTilt + Math.sin(this._leftLaserPhase + lp.index * 0.72) * 0.28;
    }
    for (const rp of this.rightLaserPivots) {
      rp.pivot.rotation.z = rp.baseTilt - Math.sin(this._rightLaserPhase + rp.index * 0.72) * 0.28;
    }
    for (const bp of this.backLaserPivots) {
      bp.pivot.rotation.z = bp.baseZ + Math.sin(songTime * 0.45 + bp.phaseOffset) * 0.12;
    }

    this._syncAnalyticLineLights();
  }

  _syncAnalyticLineLights() {
    const colors = this.lightUniforms.uLineLightColor.value;
    const origins = this.lightUniforms.uLineLightOrigin.value;
    const dirs = this.lightUniforms.uLineLightDir.value;
    const params = this.lightUniforms.uLineLightParams.value;

    let idx = 0;
    const pushLine = (col, inten, ox, oy, oz, dx, dy, dz, halfLen, cap, falloff, steep) => {
      if (idx >= MAX_LINE_LIGHTS) return;
      colors[idx].set(col.r, col.g, col.b, inten);
      origins[idx].set(ox, oy, oz, 0);
      dirs[idx].set(dx, dy, dz, 0);
      params[idx].set(halfLen, cap, falloff, steep);
      idx++;
    };

    const cCenter = this._chCols[this._railChannel];
    const iCenter = Math.max(0.18, this._chIntensities[this._railChannel]) * 0.45;
    pushLine(cCenter, iCenter, -1.55, RUNWAY_Y + 0.12, -26, 0, 0, 1, 34, 0.65, 2.2, 2.8);
    pushLine(cCenter, iCenter, 1.55, RUNWAY_Y + 0.12, -26, 0, 0, 1, 34, 0.65, 2.2, 2.8);

    const cLeft = this._chCols[2];
    const iLeft = Math.max(0.08, this._chIntensities[2]) * 1.15;
    for (let k = 0; k < Math.min(2, this.leftLaserPivots.length); k++) {
      const lp = this.leftLaserPivots[k];
      lp.pivot.updateMatrixWorld();
      this._tmpDir.set(0, 1, 0).applyQuaternion(lp.pivot.quaternion).normalize();
      this._tmpPos.copy(lp.pivot.position).addScaledVector(this._tmpDir, 14);
      pushLine(
        cLeft,
        iLeft,
        this._tmpPos.x,
        this._tmpPos.y,
        this._tmpPos.z,
        this._tmpDir.x,
        this._tmpDir.y,
        this._tmpDir.z,
        18,
        0.9,
        10.5,
        5.5,
      );
    }

    const cRight = this._chCols[3];
    const iRight = Math.max(0.08, this._chIntensities[3]) * 1.15;
    for (let k = 0; k < Math.min(2, this.rightLaserPivots.length); k++) {
      const rp = this.rightLaserPivots[k];
      rp.pivot.updateMatrixWorld();
      this._tmpDir.set(0, 1, 0).applyQuaternion(rp.pivot.quaternion).normalize();
      this._tmpPos.copy(rp.pivot.position).addScaledVector(this._tmpDir, 14);
      pushLine(
        cRight,
        iRight,
        this._tmpPos.x,
        this._tmpPos.y,
        this._tmpPos.z,
        this._tmpDir.x,
        this._tmpDir.y,
        this._tmpDir.z,
        18,
        0.9,
        10.5,
        5.5,
      );
    }

    const cRing = this._chCols[1];
    const iRing = Math.max(0.12, this._chIntensities[1]) * 0.95;
    pushLine(cRing, iRing, 0, 7.6, -18, 0, 0, 1, 16, 1.0, 12.0, 6.0);

    const cBack = this._chCols[0];
    const iBack = Math.max(0.1, this._chIntensities[0]) * 1.1;
    pushLine(cBack, iBack, 0, 3.2, -50, 1, 0, 0, 10, 1.0, 18.0, 7.0);

    while (idx < MAX_LINE_LIGHTS) {
      colors[idx].set(0, 0, 0, 0);
      idx++;
    }
  }
}
