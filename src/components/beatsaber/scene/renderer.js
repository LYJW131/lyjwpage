/* global window */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';

import { loadSceneObjTexts } from './assets.js';
import { BeatSaberAvatar, bsPoseToThree } from './avatar.js';
import { BloomFogPipeline, LAYER_MAIN } from './bloomfog.js';
import { BeatSaberEffects } from './effects.js';
import { FRAME_STRIDE, mergeColorSchemes } from './protocol.js';
import {
  DitherOutputShader,
  createChainLinkGeometry,
  createNoteGeometry,
  createRunwayTextures,
  createSharedLightUniforms,
} from './shaders.js';
import { BeatSaberStage, reflectOnRunway } from './stage.js';

export { bsPoseToThree };

function parseFirstGeometry(loader, text) {
  const grp = loader.parse(text);
  let geo = null;
  grp.traverse((child) => {
    if (!geo && child.isMesh && child.geometry) {
      geo = child.geometry;
      if (!geo.attributes.normal) geo.computeVertexNormals();
    } else if (child.isMesh && child.geometry && child.geometry !== geo) {
      child.geometry.dispose();
    }
  });
  return geo;
}

const CAMERA_RIGS = {
  third: { fov: 64, eye: [1.22, 2.08, 3.48], target: [0.05, 0.88, -1.94] },
  behind: { fov: 64, eye: [0, 2.04, 3.5], target: [0, 0.86, -2.06] },
  side: { fov: 54, eye: [4.12, 1.5, -0.3], target: [0, 1.1, -0.55] },
};

const DEFAULT_LEFT = 0xc51a1e;
const DEFAULT_RIGHT = 0x299bd3;
const DEFAULT_WALL = 0xd02048;
const DEFAULT_HEAD_DISTANCE = 1.05;

function clampDolly(meters) {
  return THREE.MathUtils.clamp(meters, 0.65, 3.5);
}

export class BeatSaberRenderer {
  constructor(canvasHost, host, opts = {}) {
    this.canvasHost = canvasHost;
    this.host = host;
    this.onCamChange = opts.onCamChange ?? (() => {});
    this.onContextLost = opts.onContextLost ?? (() => {});
    this.onContextRestored = opts.onContextRestored ?? (() => {});

    this.disposed = false;
    this.contextLost = false;
    this.stillFrameReady = false;
    this.camMode = 'third';

    const { width, height } = this._measureSize();
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.75);

    this.renderer = new THREE.WebGLRenderer({
      antialias: false,
      depth: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(width, height, false);
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    canvasHost.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.matrixWorldAutoUpdate = false;
    this.camera = new THREE.PerspectiveCamera(64, width / height, 0.05, 420);
    this.camera.layers.set(LAYER_MAIN);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;

    const rtWidth = Math.max(1, Math.floor(width * pixelRatio));
    const rtHeight = Math.max(1, Math.floor(height * pixelRatio));
    this.hdrRT = new THREE.WebGLRenderTarget(rtWidth, rtHeight, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      samples: this.renderer.capabilities.isWebGL2 ? 4 : 0,
      resolveDepthBuffer: false,
    });

    this.composer = new EffectComposer(this.renderer, this.hdrRT);
    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(width, height);
    this.composer.addPass(new RenderPass(this.scene, this.camera));

    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(width, height), 0.15, 0.08, 1.05);
    this.composer.addPass(this.bloomPass);

    this.ditherOutputPass = new ShaderPass(DitherOutputShader);
    this.ditherOutputPass.needsSwap = false;
    this.composer.addPass(this.ditherOutputPass);

    this.bloomFog = new BloomFogPipeline(this.renderer, { extraFov: 20, levels: 6, baseHeight: 288 });
    this.scene.add(this.bloomFog.skyboxMesh);

    this.lightUniforms = createSharedLightUniforms();
    this.runwayTextures = createRunwayTextures(this.renderer);
    this.stage = new BeatSaberStage(this.scene, this.bloomFog, this.lightUniforms, this.runwayTextures);

    this.ambientLight = new THREE.AmbientLight(0x22304c, 0.9);
    this.keyDirLight = new THREE.DirectionalLight(0xd8e8ff, 1.0);
    this.keyDirLight.position.set(1.5, 10, 7);
    reflectOnRunway(this.ambientLight);
    reflectOnRunway(this.keyDirLight);
    this.scene.add(this.ambientLight, this.keyDirLight);

    this.colorLeft = new THREE.Color(DEFAULT_LEFT);
    this.colorRight = new THREE.Color(DEFAULT_RIGHT);
    this.wallColor = new THREE.Color(DEFAULT_WALL);

    this.avatar = new BeatSaberAvatar(this.scene, this.colorLeft, this.colorRight);
    this.effects = new BeatSaberEffects(
      this.scene,
      this.bloomFog.uniforms,
      this.lightUniforms,
      this.avatar.bladeUniforms,
      { left: this.colorLeft, right: this.colorRight, wall: this.wallColor },
      this.bloomPass.threshold,
    );

    this.swingCenter = new THREE.Vector3(0, 1.1, -0.35);
    this.camAnchorPos = new THREE.Vector3();
    this.camAnchorTarget = new THREE.Vector3();
    this.camSmoothHead = new THREE.Vector3(0, 1.45, 0);
    this.headDolly = DEFAULT_HEAD_DISTANCE;
    this.targetDolly = DEFAULT_HEAD_DISTANCE;

    this.assets = {
      ready: false,
      beatGeo: null,
      arrowGeo: null,
      dotGeo: null,
      mineGeo: null,
      sliderHeadGeo: null,
      sliderChainGeo: null,
      questGeo: null,
    };

    this._onControlsChange = () => this.requestRedraw();
    this._onControlsStart = () => {
      if (this.camMode !== 'first' && this.camMode !== 'free') {
        this.setCamMode('free', false);
      }
    };
    this._onWheel = (event) => {
      if (this.camMode !== 'first' || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
      this.targetDolly = clampDolly(this.targetDolly * Math.exp(event.deltaY * unit * 0.0016));
      this.requestRedraw();
    };
    this._onContextLost = (event) => {
      event.preventDefault();
      this.contextLost = true;
      this.onContextLost();
    };
    this._onContextRestored = () => {
      this.contextLost = false;
      this.requestRedraw();
      this.onContextRestored();
    };

    this.controls.addEventListener('change', this._onControlsChange);
    this.controls.addEventListener('start', this._onControlsStart);
    this.renderer.domElement.addEventListener('wheel', this._onWheel, { passive: false });
    this.renderer.domElement.addEventListener('webglcontextlost', this._onContextLost, false);
    this.renderer.domElement.addEventListener('webglcontextrestored', this._onContextRestored, false);

    this.applyColorScheme(null);
    this._currentEnvName = 'DefaultEnvironment';
    this.stage.build('DefaultEnvironment');
    this.setCamMode('third');
  }

  get reducedDebris() {
    return this.effects.reducedDebris;
  }

  set reducedDebris(value) {
    this.effects.reducedDebris = Boolean(value);
  }

  _measureSize() {
    const width = Math.max(1, Math.round(this.canvasHost.clientWidth || window.innerWidth || 1280));
    const height = Math.max(1, Math.round(this.canvasHost.clientHeight || window.innerHeight || 720));
    return { width, height };
  }

  requestRedraw() {
    this.stillFrameReady = false;
  }

  resize() {
    if (this.disposed) return;
    const { width, height } = this._measureSize();
    this.requestRedraw();
    this.camera.aspect = width / height;
    if (Object.hasOwn(CAMERA_RIGS, this.camMode)) {
      this.setCamMode(this.camMode);
    } else {
      this.camera.updateProjectionMatrix();
    }
    const pr = Math.min(window.devicePixelRatio || 1, 1.75);
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(width, height, false);
    this.composer.setPixelRatio(pr);
    this.composer.setSize(width, height);
    this.bloomFog.resize(this.camera.aspect);
  }

  setCamMode(mode, syncOrbit = true) {
    if (!['third', 'behind', 'first', 'side', 'free'].includes(mode)) return;
    this.requestRedraw();
    if (mode === 'free' && this.camMode === 'first') {
      this.camera.getWorldDirection(this.controls.target).multiplyScalar(this.headDolly).add(this.camera.position);
    }
    this.camMode = mode;
    this.onCamChange(mode);
    this.controls.enabled = mode !== 'first';
    if (!syncOrbit) return;
    if (Object.hasOwn(CAMERA_RIGS, mode)) {
      const rig = CAMERA_RIGS[mode];
      this.camera.fov = rig.fov;
      const scale = Math.max(1, 1.15 / this.camera.aspect);
      this.camAnchorPos.fromArray(rig.eye).sub(this.swingCenter).multiplyScalar(scale).add(this.swingCenter);
      this.camAnchorTarget.fromArray(rig.target).sub(this.swingCenter).multiplyScalar(scale).add(this.swingCenter);
      this.camera.position.copy(this.camAnchorPos);
      this.controls.target.copy(this.camAnchorTarget);
    } else if (mode === 'first') {
      this.headDolly = DEFAULT_HEAD_DISTANCE;
      this.targetDolly = DEFAULT_HEAD_DISTANCE;
      this.camera.fov = 79;
      this.camera.position.set(0, 1.32, this.headDolly);
      this.controls.target.set(0, 1.32, 0);
    } else if (mode === 'free') {
      this.camera.fov = 64;
    }
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  async loadAssets() {
    const texts = await loadSceneObjTexts();
    if (this.disposed) return;

    const loader = new OBJLoader();
    const [arrowGeo, dotGeo, mineGeo, sliderHeadGeo, questGeo] = texts.map((t) =>
      parseFirstGeometry(loader, t),
    );
    if (this.disposed) {
      for (const g of [arrowGeo, dotGeo, mineGeo, sliderHeadGeo, questGeo]) g?.dispose();
      return;
    }

    Object.assign(this.assets, {
      ready: true,
      beatGeo: createNoteGeometry(),
      arrowGeo,
      dotGeo,
      mineGeo,
      sliderHeadGeo,
      sliderChainGeo: createChainLinkGeometry(),
      questGeo,
    });

    this.avatar.upgradeHeadset(this.assets.questGeo);
    this.requestRedraw();
  }

  applyColorScheme(cs) {
    this.colorLeft.setHex(DEFAULT_LEFT);
    this.colorRight.setHex(DEFAULT_RIGHT);
    this.wallColor.setHex(DEFAULT_WALL);

    if (cs?.saberLeft) this.colorLeft.setRGB(cs.saberLeft.r, cs.saberLeft.g, cs.saberLeft.b, THREE.SRGBColorSpace);
    if (cs?.saberRight) this.colorRight.setRGB(cs.saberRight.r, cs.saberRight.g, cs.saberRight.b, THREE.SRGBColorSpace);
    if (cs?.obstacle) this.wallColor.setRGB(cs.obstacle.r, cs.obstacle.g, cs.obstacle.b, THREE.SRGBColorSpace);

    this.effects.syncColors();
    this.avatar.setColors(this.colorLeft, this.colorRight);
    this.stage.setPalette(cs);

    if (this.host?.style) {
      for (const [key, color] of [
        ['l', this.colorLeft],
        ['r', this.colorRight],
      ]) {
        const bright = color.clone().lerp(new THREE.Color(0xffffff), 0.065);
        this.host.style.setProperty('--bs-accent-' + key, '#' + bright.getHexString());
      }
    }
  }

  configureSessionStage(session) {
    this.clearDynamicEntities();
    this.applyColorScheme(session?.environment?.colorScheme);
    const patch = session?.environment?.chromaPatch;
    const envName = session?.environment?.environmentName || 'DefaultEnvironment';
    this._currentEnvName = envName;
    if (patch && (Array.isArray(patch.environment) || patch.materials)) {
      this.stage.build(envName, patch.environment || [], patch.materials || {});
    } else {
      this.stage.build(envName);
    }
    this.requestRedraw();
  }

  // Hot-upgrade the stage and color scheme mid-session without clearing saber trails or active judgments.
  applySessionPack(session, packResult) {
    if (this.disposed || !session) return;
    const mergedScheme = mergeColorSchemes(packResult?.mapColorScheme, session.environment?.colorScheme);
    this.applyColorScheme(mergedScheme);
    const packPatch = packResult?.chromaPatch;
    const sessPatch = session.environment?.chromaPatch;
    const envItems =
      Array.isArray(packPatch?.environment) && packPatch.environment.length > 0
        ? packPatch.environment
        : Array.isArray(sessPatch?.environment)
          ? sessPatch.environment
          : [];
    const mats =
      packPatch?.materials && Object.keys(packPatch.materials).length > 0
        ? packPatch.materials
        : sessPatch?.materials || {};
    const envName = packResult?.environmentName || session.environment?.environmentName || 'DefaultEnvironment';
    const hasCustom = envItems.length > 0 || Object.keys(mats).length > 0;
    if (hasCustom) {
      this._currentEnvName = envName;
      this.stage.build(envName, envItems, mats);
    } else if (this.stage.hasCustomChroma || envName !== this._currentEnvName) {
      this._currentEnvName = envName;
      this.stage.build(envName);
    }
    this.requestRedraw();
  }

  clearDynamicEntities() {
    this.effects.clearDynamic();
    this.requestRedraw();
  }

  tipSpeedAt(frames, fi, offsetInFrame) {
    return this.avatar.tipSpeedAt(frames, fi, offsetInFrame);
  }

  _findFrameIndex(frames, frameCount, t) {
    let lo = 0;
    let hi = frameCount - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (frames[m * FRAME_STRIDE] < t) lo = m + 1;
      else hi = m;
    }
    return lo;
  }

  renderSessionFrame(stream, hud, audioEngine, dtWall) {
    if (this.disposed || this.contextLost) return;
    if (stream.frameCount === 0 || !this.assets.ready) {
      this.avatar.setVisible(false);
      const nowSec = stream.now() * 0.001;
      this.stage.update(nowSec, nowSec * 2, [], dtWall);
      this.scene.updateMatrixWorld();
      const staticHud = stream.getStaticHudState?.();
      if (staticHud) {
        hud.render(staticHud.time, 0, staticHud.durationSec, staticHud.finalScore);
      }
      return;
    }

    const t = stream.playhead;
    const frames = stream.frames;
    const fi = this._findFrameIndex(frames, stream.frameCount, t);
    const fiPrev = Math.max(0, fi - 1);
    const t0 = frames[fiPrev * FRAME_STRIDE];
    const t1 = frames[fi * FRAME_STRIDE];
    const alpha = t1 > t0 ? Math.max(0, Math.min(1, (t - t0) / (t1 - t0))) : 0;

    const sample = hud.samples[fi] || { l: 0, r: 0 };
    this.avatar.updatePose(frames, fiPrev, fi, alpha, sample.l, sample.r, this.camMode !== 'first');

    if (this.camMode === 'first') {
      this.camera.quaternion.copy(this.avatar.headMesh.quaternion);
      this.headDolly = THREE.MathUtils.damp(this.headDolly, this.targetDolly, 16, dtWall);
      if (Math.abs(this.headDolly - this.targetDolly) > 1e-4) this.requestRedraw();
      const distance = this.headDolly * Math.max(1, 1.035 / this.camera.aspect);
      this.camera.position
        .set(0, 0, distance)
        .applyQuaternion(this.camera.quaternion)
        .add(this.avatar.headMesh.position);
      this.camera.position.y -= 0.13;
    } else if (this.camMode === 'third' || this.camMode === 'behind') {
      const followLerp = 1 - Math.exp(-dtWall * 5.0);
      this.camSmoothHead.lerp(this.avatar.headMesh.position, followLerp);
      this.camera.position.set(
        this.camAnchorPos.x + this.camSmoothHead.x * 0.22,
        this.camAnchorPos.y + (this.camSmoothHead.y - 1.45) * 0.14,
        this.camAnchorPos.z,
      );
      this.controls.target.set(
        this.camAnchorTarget.x + this.camSmoothHead.x * 0.12,
        this.camAnchorTarget.y,
        this.camAnchorTarget.z,
      );
    }

    const chartData = stream.chartData;
    const beat = chartData.beatClock.timeToBeat(t);
    this.stage.update(t, beat, chartData.events, dtWall);

    if (stream.status === 'live') {
      audioEngine.scheduleHits(t, stream.notes, stream.songTimeOffset);
    }

    this.effects.renderFrame(stream, this.assets);

    this.scene.updateMatrixWorld();
    const displayFinal = stream.status === 'ended' && stream.endedSettled ? stream.finalScore : null;
    hud.render(t, fi, stream.session?.song?.durationSec || 0, displayFinal);
  }

  renderPassFrame() {
    if (this.disposed || this.contextLost) return;
    if (this.camMode !== 'first') this.controls.update();
    this.bloomFog.update(this.scene, this.camera);
    this.composer.render();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;

    this.controls.removeEventListener('change', this._onControlsChange);
    this.controls.removeEventListener('start', this._onControlsStart);
    this.controls.dispose();

    const canvas = this.renderer.domElement;
    canvas.removeEventListener('wheel', this._onWheel);
    canvas.removeEventListener('webglcontextlost', this._onContextLost);
    canvas.removeEventListener('webglcontextrestored', this._onContextRestored);

    this.effects.dispose();
    this.avatar.dispose();
    this.stage.clear();
    this.bloomFog.dispose();
    this.scene.clear();

    for (const geo of [
      this.assets.beatGeo,
      this.assets.arrowGeo,
      this.assets.dotGeo,
      this.assets.mineGeo,
      this.assets.sliderHeadGeo,
      this.assets.sliderChainGeo,
      this.assets.questGeo,
    ]) {
      geo?.dispose();
    }

    this.runwayTextures.albedo.dispose();
    this.runwayTextures.normal.dispose();
    this.runwayTextures.specular.dispose();

    this.bloomPass.dispose();
    this.ditherOutputPass.dispose();
    this.composer.dispose();
    this.hdrRT.dispose();
    this.renderer.dispose();
    canvas.remove();

    if (this.host?.style) {
      this.host.style.removeProperty('--bs-accent-l');
      this.host.style.removeProperty('--bs-accent-r');
    }
  }
}
