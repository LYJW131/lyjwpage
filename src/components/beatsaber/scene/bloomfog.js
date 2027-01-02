// Real 2-Pass Wide-FOV HDR BloomFog Pipeline for Three.js WebGL2.
// Renders Layer 1 light emitters with a +20 deg wider FOV camera into an offscreen
// HDR HalfFloat render target, applies threshold + border vignette, then runs a
// 6-level 13-tap downsample + 9-tap tent upsample blur pyramid for `uBloomFogTex`.

import * as THREE from 'three';

export const LAYER_MAIN = 0;
export const LAYER_BLOOMFOG = 1;

const ARENA_FOG = {
  offset: 100, // squared distance, in m^2
  attenuation: 0.00032,
  heightStartY: -16,
  heightSpan: 16, // upper edge meets the deck at y = 0
  brightnessMult: 0.52,
  horizonColor: 0x181d2e,
};

export const BLOOM_FOG_GLSL = /* glsl */ `
uniform sampler2D uBloomFogTex;
uniform vec2 uFogUvScale;
uniform vec2 uFogTexelSize;
uniform float uFogOffset;
uniform float uFogAttenuation;
uniform float uHeightFogStartY;
uniform float uHeightFogHeight;
uniform vec3 uVoidTopColor;
uniform vec3 uVoidHorizonColor;
uniform vec3 uVoidBottomColor;

vec2 bsConvertFogUV(vec2 screenUV) {
  return (screenUV - 0.5) * uFogUvScale + 0.5;
}

vec2 bsScreenToFogUV(vec4 clipPos) {
  vec2 ndc = clipPos.xy / max(clipPos.w, 0.0001);
  vec2 uv = clamp(ndc * 0.5 + 0.5, 0.0, 1.0);
  return bsConvertFogUV(uv);
}

vec3 bsSampleBloomFog(vec2 fogUV) {
  return texture2D(uBloomFogTex, clamp(fogUV, 0.001, 0.999)).rgb;
}

float bsHeightFogVisibility(vec3 worldPos, float heightOffset, float heightScale) {
  // The span runs from the bottom of the fog bank up to its clear upper edge.
  float y = worldPos.y * heightScale + heightOffset;
  return smoothstep(uHeightFogStartY, uHeightFogStartY + max(uHeightFogHeight, 0.001), y);
}

float bsDistanceFogVisibility(vec3 worldPos, float startOffset, float fogScale) {
  vec3 diff = worldPos - cameraPosition;
  float distSq = max(dot(diff, diff) - startOffset, 0.0);
  float d = max(distSq * fogScale - uFogOffset, 0.0);
  return 1.0 / (d * uFogAttenuation + 1.0);
}

vec3 bsApplyBloomHeightFog(
  vec3 color,
  vec3 worldPos,
  vec2 fogUV,
  float startOffset,
  float fogScale,
  float heightOffset,
  float heightScale
) {
  float vis = bsDistanceFogVisibility(worldPos, startOffset, fogScale)
            * bsHeightFogVisibility(worldPos, heightOffset, heightScale);
  vec3 fogColor = bsSampleBloomFog(fogUV) + uVoidHorizonColor * 0.65;
  return mix(fogColor, color, clamp(vis, 0.0, 1.0));
}

vec3 bsApplyBloomDistanceFog(
  vec3 color,
  vec3 worldPos,
  vec2 fogUV,
  float startOffset,
  float fogScale
) {
  float vis = bsDistanceFogVisibility(worldPos, startOffset, fogScale);
  vec3 fogColor = bsSampleBloomFog(fogUV) + uVoidHorizonColor * 0.55;
  return mix(fogColor, color, clamp(vis, 0.0, 1.0));
}
`;

const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const PREPASS_FRAG = /* glsl */ `
uniform sampler2D tSource;
uniform float uThreshold;
uniform float uBrightnessMult;
uniform float uFadeStart;
uniform float uFadeEnd;
varying vec2 vUv;

void main() {
  vec3 col = texture2D(tSource, vUv).rgb;
  float peak = max(col.r, max(col.g, col.b));
  float soft = smoothstep(uThreshold, uThreshold + 0.12, peak);
  col *= soft * uBrightnessMult;

  // Smooth elliptical-box edge fadeout so off-screen lasers never pop in fog
  vec2 d = abs((vUv - 0.5) * 2.0);
  float edge = max(d.x, d.y);
  float vig = 1.0 - smoothstep(1.0 - uFadeStart, 1.0 - uFadeEnd, edge);
  col *= vig;

  // Soft HDR shoulder to keep ultra-bright flashes creamy rather than clipping harsh white
  col = col / (1.0 + col * 0.18);
  gl_FragColor = vec4(col, 1.0);
}
`;

// 13-tap Call-of-Duty energy-preserving downsample filter (eliminates box-blur ringing)
const DOWNSAMPLE_FRAG = /* glsl */ `
uniform sampler2D tInput;
uniform vec2 uTexelSize;
varying vec2 vUv;

void main() {
  vec2 t = uTexelSize;
  vec3 a = texture2D(tInput, vUv + vec2(-2.0,  2.0) * t).rgb;
  vec3 b = texture2D(tInput, vUv + vec2( 0.0,  2.0) * t).rgb;
  vec3 c = texture2D(tInput, vUv + vec2( 2.0,  2.0) * t).rgb;

  vec3 d = texture2D(tInput, vUv + vec2(-2.0,  0.0) * t).rgb;
  vec3 e = texture2D(tInput, vUv).rgb;
  vec3 f = texture2D(tInput, vUv + vec2( 2.0,  0.0) * t).rgb;

  vec3 g = texture2D(tInput, vUv + vec2(-2.0, -2.0) * t).rgb;
  vec3 h = texture2D(tInput, vUv + vec2( 0.0, -2.0) * t).rgb;
  vec3 i = texture2D(tInput, vUv + vec2( 2.0, -2.0) * t).rgb;

  vec3 j = texture2D(tInput, vUv + vec2(-1.0,  1.0) * t).rgb;
  vec3 k = texture2D(tInput, vUv + vec2( 1.0,  1.0) * t).rgb;
  vec3 l = texture2D(tInput, vUv + vec2(-1.0, -1.0) * t).rgb;
  vec3 m = texture2D(tInput, vUv + vec2( 1.0, -1.0) * t).rgb;

  vec3 col = e * 0.125;
  col += (a + c + g + i) * 0.03125;
  col += (b + d + f + h) * 0.0625;
  col += (j + k + l + m) * 0.125;

  gl_FragColor = vec4(col, 1.0);
}
`;

// 9-tap tent upsample blended with the current mip level
const UPSAMPLE_FRAG = /* glsl */ `
uniform sampler2D tLow;
uniform sampler2D tHigh;
uniform vec2 uTexelSize;
uniform float uBlendHigh;
varying vec2 vUv;

void main() {
  vec2 t = uTexelSize;
  vec3 low = texture2D(tLow, vUv).rgb * 4.0;
  low += (texture2D(tLow, vUv + vec2(-t.x,  0.0)).rgb +
          texture2D(tLow, vUv + vec2( t.x,  0.0)).rgb +
          texture2D(tLow, vUv + vec2( 0.0, -t.y)).rgb +
          texture2D(tLow, vUv + vec2( 0.0,  t.y)).rgb) * 2.0;
  low += (texture2D(tLow, vUv + vec2(-t.x, -t.y)).rgb +
          texture2D(tLow, vUv + vec2( t.x, -t.y)).rgb +
          texture2D(tLow, vUv + vec2(-t.x,  t.y)).rgb +
          texture2D(tLow, vUv + vec2( t.x,  t.y)).rgb);
  low /= 16.0;

  vec3 high = texture2D(tHigh, vUv).rgb;
  vec3 col = mix(low, high, uBlendHigh);
  gl_FragColor = vec4(col, 1.0);
}
`;

const SKYBOX_VERT = /* glsl */ `
varying vec2 vScreenUV;
varying vec3 vRayDir;

uniform mat4 uInvProj;
uniform mat4 uCamWorld;

void main() {
  vScreenUV = uv;
  vec4 clip = vec4(position.xy, 1.0, 1.0);
  vec4 viewPos = uInvProj * clip;
  viewPos /= max(viewPos.w, 0.0001);
  vRayDir = mat3(uCamWorld) * normalize(viewPos.xyz);
  gl_Position = vec4(position.xy, 0.9999, 1.0);
}
`;

const SKYBOX_FRAG = /* glsl */ `
${BLOOM_FOG_GLSL}
varying vec2 vScreenUV;
varying vec3 vRayDir;
uniform vec3 uHorizonLight;
uniform bool uCloudSky;
uniform vec2 uSkySpread;
uniform float uSkyTime;
uniform float uRayStrength;

float skyNoise(vec2 p) {
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec4 h = dot(floor(p), vec2(1.0, 157.0)) + vec4(0.0, 1.0, 157.0, 158.0);
  h = fract(h * 0.1031);
  h *= h + 33.33;
  h = fract(h * (h + h));
  return mix(mix(h.x, h.y, f.x), mix(h.z, h.w, f.x), f.y);
}

// Sky directions, not screen UVs, keep the light source and clouds fixed
// to the horizon through headset rotation and in the side cameras.
vec3 cloudSky(vec3 dir) {
  vec3 sun = normalize(vec3(0.0, 0.27, -1.0));
  vec2 ray = vec2(dir.x, dot(dir, vec3(0.0, -sun.z, sun.y)));
  float d = length(dir - sun);
  float halo = exp(-5.5 * d);
  vec2 p = vec2(dir.x - 0.37 * dir.z, dir.y + 0.13 * dir.z) * vec2(5.2, 10.5);
  p.x += 0.013 * uSkyTime;
  float weather = skyNoise(p * 0.5);
  p.y += weather * 1.25;
  float clouds = 0.0;
  float gain = 0.52;
  for (int i = 0; i < 7; i++) {
    clouds += gain * skyNoise(p);
    p = mat2(1.62, 1.23, -1.23, 1.62) * p + vec2(11.7, 3.3);
    gain *= 0.51;
  }
  float bank = smoothstep(0.01, 0.24, dir.y + weather * 0.18)
             * (1.0 - smoothstep(0.45, 0.85, dir.y));
  float body = smoothstep(0.31, 0.65, clouds);
  float silver = exp(-190.0 * (clouds - 0.454) * (clouds - 0.454));
  float sky = 0.015 + 0.051 * exp(-4.2 * abs(dir.y - 0.16));
  sky += bank * (silver * 0.027 + (1.0 - body) * 0.038 - body * 0.033);
  // Backlit ridges recede under the cloud bank. Wrap the landscape in
  // world directions so a free-camera turn has no texture seam.
  vec2 ground = dir.xz * 7.0;
  float ridge = -0.056 + 0.083 * skyNoise(ground)
              + 0.031 * skyNoise(ground * 3.7) + 0.009 * skyNoise(ground * 11.0);
  float valley = 0.008 + 0.026 * exp(-6.5 * abs(dir.y));
  sky = mix(valley, sky, smoothstep(ridge - 0.009, ridge + 0.002, dir.y));
  float nearRidge = -0.18 + 0.15 * skyNoise(ground * 1.8 + 73.0);
  sky *= 0.49 + 0.51 * smoothstep(nearRidge - 0.012, nearRidge + 0.002, dir.y);
  float angle = atan(ray.y, ray.x) + 0.022 * uSkyTime;
  float lobe = 0.5 + 0.5 * cos(18.0 * angle + 0.36 * sin(4.0 * angle));
  float shafts = pow(lobe, 8.0) * smoothstep(0.025, 0.14, d) * exp(-3.1 * d) * smoothstep(-0.45, 0.12, dir.y);
  float glow = halo * (0.49 + bank * (silver * 0.38 - body * 0.29))
             + 0.40 * uRayStrength * shafts + 1.6 * exp(-24.0 * d);
  glow *= smoothstep(ridge - 0.042, ridge + 0.066, dir.y);
  float disc = 1.0 - smoothstep(0.012, 0.015, d);
  return vec3(0.001, 0.002, 0.004) + uHorizonLight * (sky + glow)
       + vec3(0.32 * exp(-38.0 * d) + 2.1 * disc);
}

void main() {
  vec3 dir = normalize(vRayDir);
  float y = dir.y;

  // Deep cosmic-arena vertical gradient (smooth cubic, zero sharp horizon cut)
  float upT = smoothstep(-0.04, 0.65, y);
  float downT = 1.0 - smoothstep(-0.55, 0.05, y);
  vec3 voidCol = mix(uVoidHorizonColor, uVoidTopColor, upT);
  voidCol = mix(voidCol, uVoidBottomColor, downT);

  // Confine the back light to the far end of the track, behind all geometry.
  vec2 spot = (dir.xy - vec2(0.0, 0.025)) * uSkySpread;
  if (uCloudSky) voidCol = cloudSky(dir);
  else voidCol += uHorizonLight * exp(-dot(spot, spot)) * max(0.0, -dir.z);

  // Sample real wide-FOV HDR BloomFog glow
  vec2 fogUV = bsConvertFogUV(vScreenUV);
  gl_FragColor = vec4(voidCol + bsSampleBloomFog(fogUV), 1.0);
}
`;

export class BloomFogPipeline {
  constructor(renderer, opts = {}) {
    this.renderer = renderer;
    this.extraFov = opts.extraFov ?? 20;
    this.levels = opts.levels ?? 6;
    this.baseHeight = opts.baseHeight ?? 288;
    this.enabled = true;

    const rtOpts = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this._rtOpts = rtOpts;

    const blackData = new Uint8Array([0, 0, 0, 255]);
    this.blackTex = new THREE.DataTexture(blackData, 1, 1, THREE.RGBAFormat);
    this.blackTex.needsUpdate = true;

    this.uniforms = {
      uBloomFogTex: { value: this.blackTex },
      // Note lacquer samples the emitters before the wide fog blur.
      uStageImage: { value: this.blackTex },
      uStageProjection: { value: new THREE.Matrix4() },
      uFogUvScale: { value: new THREE.Vector2(1, 1) },
      uFogTexelSize: { value: new THREE.Vector2(1 / 256, 1 / 144) },
      uFogOffset: { value: ARENA_FOG.offset },
      uFogAttenuation: { value: ARENA_FOG.attenuation },
      uHeightFogStartY: { value: ARENA_FOG.heightStartY },
      uHeightFogHeight: { value: ARENA_FOG.heightSpan },
      uVoidTopColor: { value: new THREE.Color(0x0a0d19) },
      uVoidHorizonColor: { value: new THREE.Color(ARENA_FOG.horizonColor) },
      uVoidBottomColor: { value: new THREE.Color(0x080d1b) },
    };

    this.fogCamera = new THREE.PerspectiveCamera(84, 16 / 9, 0.2, 420);
    this.fogCamera.layers.set(LAYER_BLOOMFOG);

    this._quadScene = new THREE.Scene();
    this._quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._quadGeo = new THREE.PlaneGeometry(2, 2);

    this._prepassMat = new THREE.ShaderMaterial({
      uniforms: {
        tSource: { value: null },
        uThreshold: { value: 0.02 },
        uBrightnessMult: { value: ARENA_FOG.brightnessMult },
        uFadeStart: { value: 0.22 },
        uFadeEnd: { value: 0.04 },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: PREPASS_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this._downMat = new THREE.ShaderMaterial({
      uniforms: {
        tInput: { value: null },
        uTexelSize: { value: new THREE.Vector2(1 / 256, 1 / 144) },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: DOWNSAMPLE_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this._upMat = new THREE.ShaderMaterial({
      uniforms: {
        tLow: { value: null },
        tHigh: { value: null },
        uTexelSize: { value: new THREE.Vector2(1 / 128, 1 / 72) },
        uBlendHigh: { value: 0.0 },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: UPSAMPLE_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this._quadMesh = new THREE.Mesh(this._quadGeo, this._prepassMat);
    this._quadScene.add(this._quadMesh);

    this._captureRT = null;
    this._downRTs = [];
    this._upRTs = [];
    this._allocAspect = 0;

    this._invProj = new THREE.Matrix4();
    this.skyboxMat = new THREE.ShaderMaterial({
      uniforms: {
        ...this.uniforms,
        uInvProj: { value: this._invProj },
        uHorizonLight: { value: new THREE.Color(0) },
        uCloudSky: { value: false },
        uSkySpread: { value: new THREE.Vector2(6.4, 4.2) },
        uSkyTime: { value: 0 },
        uRayStrength: { value: 0 },
        uCamWorld: { value: new THREE.Matrix4() },
      },
      vertexShader: SKYBOX_VERT,
      fragmentShader: SKYBOX_FRAG,
      depthTest: true,
      depthWrite: false,
      side: THREE.FrontSide,
    });
    this.skyboxMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.skyboxMat);
    this.skyboxMesh.frustumCulled = false;
    this.skyboxMesh.renderOrder = -1000;
    this.skyboxMesh.layers.set(LAYER_MAIN);

    this._savedClearColor = new THREE.Color();
    this.resize(16 / 9);
  }

  resize(aspect) {
    const safeAspect = Math.max(0.5, Math.min(3.5, aspect || 16 / 9));
    if (Math.abs(safeAspect - this._allocAspect) < 0.04 && this._captureRT) return;
    this._allocAspect = safeAspect;

    this._disposeTargets();

    const capH = this.baseHeight;
    const capW = Math.max(64, Math.round(capH * safeAspect));
    this._captureRT = new THREE.WebGLRenderTarget(capW, capH, {
      ...this._rtOpts,
      depthBuffer: true,
    });

    this._downRTs = [];
    this._upRTs = [];
    let w = Math.max(32, Math.floor(capW / 2));
    let h = Math.max(32, Math.floor(capH / 2));
    for (let i = 0; i < this.levels; i++) {
      this._downRTs.push(new THREE.WebGLRenderTarget(w, h, this._rtOpts));
      this._upRTs.push(new THREE.WebGLRenderTarget(w, h, this._rtOpts));
      w = Math.max(4, Math.floor(w / 2));
      h = Math.max(4, Math.floor(h / 2));
    }

    this.uniforms.uFogTexelSize.value.set(
      1 / this._upRTs[0].width,
      1 / this._upRTs[0].height,
    );
  }

  // Rebuild from defaults on each scene change so a previous song's horizon
  // and visibility never leak into the next environment.
  setFogParams(overrides) {
    const fog = { ...ARENA_FOG, ...overrides };
    this.uniforms.uFogOffset.value = fog.offset;
    this.uniforms.uFogAttenuation.value = fog.attenuation;
    this.uniforms.uHeightFogStartY.value = fog.heightStartY;
    this.uniforms.uHeightFogHeight.value = fog.heightSpan;
    this.uniforms.uVoidHorizonColor.value.setHex(fog.horizonColor);
    this._prepassMat.uniforms.uBrightnessMult.value = fog.brightnessMult;
  }

  update(scene, mainCamera) {
    if (!this.enabled) {
      this.uniforms.uBloomFogTex.value = this.blackTex;
      this.uniforms.uStageImage.value = this.blackTex;
      return;
    }

    this.resize(mainCamera.aspect);

    const fogFov = Math.min(130, mainCamera.fov + this.extraFov);
    this.fogCamera.fov = fogFov;
    this.fogCamera.aspect = mainCamera.aspect;
    this.fogCamera.near = mainCamera.near;
    this.fogCamera.far = mainCamera.far;
    mainCamera.updateMatrixWorld();
    this.fogCamera.position.copy(mainCamera.position);
    this.fogCamera.quaternion.copy(mainCamera.quaternion);
    this.fogCamera.updateMatrixWorld();
    this.fogCamera.updateProjectionMatrix();
    this.uniforms.uStageProjection.value.multiplyMatrices(
      this.fogCamera.projectionMatrix,
      this.fogCamera.matrixWorldInverse,
    );

    const ratio =
      Math.tan(THREE.MathUtils.degToRad(mainCamera.fov * 0.5)) /
      Math.tan(THREE.MathUtils.degToRad(fogFov * 0.5));
    this.uniforms.uFogUvScale.value.set(ratio, ratio);

    this._invProj.copy(mainCamera.projectionMatrix).invert();
    this.skyboxMat.uniforms.uCamWorld.value.copy(mainCamera.matrixWorld);

    const renderer = this.renderer;
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevClearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this._savedClearColor);

    renderer.autoClear = true;
    renderer.setClearColor(0x000000, 0);

    // Pass 1: Render Layer 1 light emitters into wide-FOV HDR capture RT
    const prevBg = scene.background;
    scene.background = null;
    renderer.setRenderTarget(this._captureRT);
    renderer.clear();
    renderer.render(scene, this.fogCamera);
    scene.background = prevBg;

    // Pass 2: Prepass threshold + edge vignette -> downRT[0]
    this._prepassMat.uniforms.tSource.value = this._captureRT.texture;
    this._quadMesh.material = this._prepassMat;
    renderer.setRenderTarget(this._downRTs[0]);
    renderer.render(this._quadScene, this._quadCam);

    // Pass 3: 13-tap downsample pyramid
    this._quadMesh.material = this._downMat;
    for (let i = 1; i < this.levels; i++) {
      const prev = this._downRTs[i - 1];
      this._downMat.uniforms.tInput.value = prev.texture;
      this._downMat.uniforms.uTexelSize.value.set(1 / prev.width, 1 / prev.height);
      renderer.setRenderTarget(this._downRTs[i]);
      renderer.render(this._quadScene, this._quadCam);
    }

    // Pass 4: 9-tap tent upsample back to level 0
    this._quadMesh.material = this._upMat;
    let srcTex = this._downRTs[this.levels - 1].texture;
    let srcW = this._downRTs[this.levels - 1].width;
    let srcH = this._downRTs[this.levels - 1].height;

    for (let i = this.levels - 2; i >= 0; i--) {
      const dst = this._upRTs[i];
      this._upMat.uniforms.tLow.value = srcTex;
      this._upMat.uniforms.tHigh.value = this._downRTs[i].texture;
      this._upMat.uniforms.uTexelSize.value.set(1 / srcW, 1 / srcH);
      this._upMat.uniforms.uBlendHigh.value = i === 0 ? 0.0 : i === 1 ? 0.12 : 0.4;
      renderer.setRenderTarget(dst);
      renderer.render(this._quadScene, this._quadCam);
      srcTex = dst.texture;
      srcW = dst.width;
      srcH = dst.height;
    }

    this.uniforms.uBloomFogTex.value = this._upRTs[0].texture;
    this.uniforms.uStageImage.value = this._downRTs[0].texture;

    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(this._savedClearColor, prevClearAlpha);
    renderer.autoClear = prevAutoClear;
  }

  _disposeTargets() {
    this.uniforms.uBloomFogTex.value = this.blackTex;
    this.uniforms.uStageImage.value = this.blackTex;
    this._captureRT?.dispose();
    for (const rt of this._downRTs) rt.dispose();
    for (const rt of this._upRTs) rt.dispose();
    this._captureRT = null;
    this._downRTs = [];
    this._upRTs = [];
  }

  dispose() {
    this._disposeTargets();
    this.blackTex.dispose();
    this._quadGeo.dispose();
    this._prepassMat.dispose();
    this._downMat.dispose();
    this._upMat.dispose();
    this.skyboxMesh.geometry.dispose();
    this.skyboxMat.dispose();
  }
}
