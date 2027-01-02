/* global document */
// Shared light uniforms, procedural runway PBR textures, architectural platform
// shader, and barrel re-exports for note/effect shaders.

import * as THREE from 'three';
import { BLOOM_FOG_GLSL } from './bloomfog.js';
import {
  DitherOutputShader,
  createArcMaterial,
  createCutSlashMaterial,
  createFixtureMaterial,
  createSaberBladeMaterial,
  createSaberTrailMaterial,
  createVolumetricLaserMaterial,
  createWallMaterial,
} from './shaders-effects.js';
import {
  MAX_LINE_LIGHTS,
  NOTE_SCALE,
  PANEL_DEPTH,
  STAGE_LIGHTS_GLSL,
  createChainLinkGeometry,
  createCutCapMaterial,
  createNoteGeometry,
  createNoteMaterial,
} from './shaders-note.js';

export {
  DitherOutputShader,
  MAX_LINE_LIGHTS,
  NOTE_SCALE,
  PANEL_DEPTH,
  createArcMaterial,
  createChainLinkGeometry,
  createCutCapMaterial,
  createCutSlashMaterial,
  createFixtureMaterial,
  createNoteGeometry,
  createNoteMaterial,
  createSaberBladeMaterial,
  createSaberTrailMaterial,
  createVolumetricLaserMaterial,
  createWallMaterial,
};

let _dummyWhiteTex = null;
let _dummyNormalTex = null;
function getDummyWhiteTex() {
  if (!_dummyWhiteTex) {
    _dummyWhiteTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
    _dummyWhiteTex.needsUpdate = true;
  }
  return _dummyWhiteTex;
}
function getDummyNormalTex() {
  if (!_dummyNormalTex) {
    _dummyNormalTex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, THREE.RGBAFormat);
    _dummyNormalTex.needsUpdate = true;
  }
  return _dummyNormalTex;
}

export function createSharedLightUniforms() {
  const colors = [];
  const origins = [];
  const dirs = [];
  const params = [];
  for (let i = 0; i < MAX_LINE_LIGHTS; i++) {
    colors.push(new THREE.Vector4(0, 0, 0, 0));
    origins.push(new THREE.Vector4(0, 0, 0, 0));
    dirs.push(new THREE.Vector4(0, 1, 0, 0));
    params.push(new THREE.Vector4(10, 1.0, 9.0, 4.0));
  }
  return {
    uLineLightColor: { value: colors },
    uLineLightOrigin: { value: origins },
    uLineLightDir: { value: dirs },
    uLineLightParams: { value: params },
    uEnvLightL: { value: new THREE.Color(0xc82048) },
    uEnvLightR: { value: new THREE.Color(0x1e88ff) },
    uEnvBack: { value: new THREE.Color(0x14284a) },
    uTime: { value: 0 },
  };
}

export function createRunwayTextures(renderer) {
  const size = 512;
  const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

  const albCanvas = document.createElement('canvas');
  albCanvas.width = size;
  albCanvas.height = size;
  const aCtx = albCanvas.getContext('2d');

  aCtx.fillStyle = '#141824';
  aCtx.fillRect(0, 0, size, size);

  for (let x = 0; x < size; x += 2) {
    const v = 18 + Math.round(Math.sin(x * 0.37) * 3 + Math.cos(x * 1.13) * 2);
    aCtx.fillStyle = `rgb(${v}, ${v + 4}, ${v + 12})`;
    aCtx.fillRect(x, 0, 2, size);
  }
  aCtx.fillStyle = '#080b12';
  for (let y = 0; y < size; y += 128) {
    aCtx.fillRect(0, y, size, 3);
    aCtx.fillStyle = 'rgba(130, 165, 220, 0.08)';
    aCtx.fillRect(0, y + 3, size, 2);
    aCtx.fillStyle = '#080b12';
  }
  for (const frac of [0.25, 0.5, 0.75]) {
    const gx = Math.round(size * frac);
    aCtx.fillStyle = '#070a10';
    aCtx.fillRect(gx - 2, 0, 4, size);
    aCtx.fillStyle = 'rgba(150, 180, 235, 0.09)';
    aCtx.fillRect(gx + 2, 0, 1, size);
  }

  const normCanvas = document.createElement('canvas');
  normCanvas.width = size;
  normCanvas.height = size;
  const nCtx = normCanvas.getContext('2d');
  const nImg = nCtx.createImageData(size, size);
  const nd = nImg.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const microX =
        Math.sin(x * 0.24 + y * 0.03) * 0.035 +
        Math.sin(x * 0.71 - y * 0.05) * 0.02;
      const microY =
        Math.cos(y * 0.19 + x * 0.02) * 0.025 +
        Math.sin(y * 0.53) * 0.015;

      const seamY = y % 128;
      let dy = microY;
      if (seamY === 1) dy -= 0.42;
      else if (seamY === 3) dy += 0.32;

      let dx = microX;
      for (const frac of [0.25, 0.5, 0.75]) {
        const gx = Math.round(size * frac);
        if (x === gx - 2) dx -= 0.36;
        else if (x === gx + 2) dx += 0.36;
      }

      const len = Math.sqrt(dx * dx + dy * dy + 1.0);
      const idx = (y * size + x) * 4;
      nd[idx + 0] = Math.round(((dx / len) * 0.5 + 0.5) * 255);
      nd[idx + 1] = Math.round(((dy / len) * 0.5 + 0.5) * 255);
      nd[idx + 2] = Math.round(((1.0 / len) * 0.5 + 0.5) * 255);
      nd[idx + 3] = 255;
    }
  }
  nCtx.putImageData(nImg, 0, 0);

  const specCanvas = document.createElement('canvas');
  specCanvas.width = size;
  specCanvas.height = size;
  const sCtx = specCanvas.getContext('2d');
  sCtx.fillStyle = '#d4d4d4';
  sCtx.fillRect(0, 0, size, size);
  for (let x = 0; x < size; x += 4) {
    const v = 195 + Math.round(Math.sin(x * 0.31) * 22);
    sCtx.fillStyle = `rgb(${v},${v},${v})`;
    sCtx.fillRect(x, 0, 4, size);
  }
  sCtx.fillStyle = '#242424';
  for (let y = 0; y < size; y += 128) sCtx.fillRect(0, y, size, 4);
  for (const frac of [0.25, 0.5, 0.75]) {
    sCtx.fillRect(Math.round(size * frac) - 2, 0, 5, size);
  }

  const makeTex = (canvas, repeatX, repeatY, isColor) => {
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeatX, repeatY);
    tex.anisotropy = maxAniso;
    tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    return tex;
  };

  return {
    albedo: makeTex(albCanvas, 1, 18, true),
    normal: makeTex(normCanvas, 1, 18, false),
    specular: makeTex(specCanvas, 1, 18, false),
  };
}

export function createPlatformMaterial(bloomFogUniforms, lightUniforms, opts = {}) {
  const hasTex = Boolean(opts.albedoMap);
  const albedoMap = opts.albedoMap || getDummyWhiteTex();
  const normalMap = opts.normalMap || getDummyNormalTex();
  const specMap = opts.specMap || getDummyWhiteTex();

  // Preserve Reflector's live texture and projection matrix when shading the deck.
  const material = opts.reflector?.material ?? new THREE.ShaderMaterial();
  material.setValues({
    defines: opts.reflector ? { PLANAR_REFLECTION: 1 } : opts.backlit ? { BACKLIT_GATE: 1 } : {},
    uniforms: {
      ...material.uniforms,
      ...bloomFogUniforms,
      ...lightUniforms,
      uBaseColor: { value: new THREE.Color(opts.baseColor ?? 0x0b0f19) },
      uUseTextures: { value: hasTex ? 1.0 : 0.0 },
      uAlbedoMap: { value: albedoMap },
      uNormalMap: { value: normalMap },
      uSpecMap: { value: specMap },
      uUvScale: { value: new THREE.Vector2(opts.uvScaleX ?? 1, opts.uvScaleY ?? 1) },
      uNormalStrength: { value: opts.normalStrength ?? 0.32 },
      uNormalDistance: { value: opts.normalDistance ?? 36.0 },
      uTexDistance: { value: opts.texDistance ?? 48.0 },
      uReflectionStrength: { value: opts.reflectionStrength ?? 1.25 },
      uLightingStrength: { value: opts.lightingStrength ?? 0.92 },
      uAmbientStrength: { value: opts.ambientStrength ?? 0.24 },
      uFogStartOffset: { value: opts.fogStartOffset ?? 0.0 },
      uFogScale: { value: opts.fogScale ?? 1.0 },
      uFogHeightOffset: { value: opts.fogHeightOffset ?? 0.0 },
      uFogHeightScale: { value: opts.fogHeightScale ?? 1.0 },
      uLaserTint: { value: new THREE.Color(0x000000) },
      uLaserTintMult: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      #ifdef PLANAR_REFLECTION
        uniform mat4 textureMatrix;
        varying vec4 vMirror;
      #endif
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      varying vec4 vClipPos;

      void main() {
        #ifdef PLANAR_REFLECTION
          vMirror = textureMatrix * vec4(position, 1.0);
        #endif
        vUv = uv;
        mat4 world = modelMatrix;
        #ifdef USE_INSTANCING
          world *= instanceMatrix;
        #endif
        vec4 wp = world * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vWorldNormal = normalize(mat3(world) * normal);
        vClipPos = projectionMatrix * viewMatrix * wp;
        gl_Position = vClipPos;
      }
    `,
    fragmentShader: /* glsl */ `
      ${BLOOM_FOG_GLSL}

      ${STAGE_LIGHTS_GLSL}
      #ifdef PLANAR_REFLECTION
        uniform sampler2D tDiffuse;
        varying vec4 vMirror;
      #endif
      uniform vec3 uEnvBack;

      uniform vec3 uBaseColor;
      uniform float uUseTextures;
      uniform sampler2D uAlbedoMap;
      uniform sampler2D uNormalMap;
      uniform sampler2D uSpecMap;
      uniform vec2 uUvScale;
      uniform float uNormalStrength;
      uniform float uNormalDistance;
      uniform float uTexDistance;
      uniform float uReflectionStrength;
      uniform float uLightingStrength;
      uniform float uAmbientStrength;
      uniform float uFogStartOffset;
      uniform float uFogScale;
      uniform float uFogHeightOffset;
      uniform float uFogHeightScale;
      uniform vec3 uLaserTint;
      uniform float uLaserTintMult;

      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      varying vec4 vClipPos;

      vec3 evalLineLight(
        vec3 wp, vec3 N, vec3 V,
        vec4 colInt, vec4 origin, vec4 dir, vec4 params
      ) {
        if (colInt.a < 0.001) return vec3(0.0);
        vec3 rel = wp - origin.xyz;
        float proj = clamp(dot(rel, dir.xyz), -params.x, params.x);
        vec3 closest = origin.xyz + dir.xyz * proj;
        vec3 toLight = closest - wp;
        float dist = max(length(toLight), 0.08);
        vec3 L = toLight / dist;

        float f = dist / params.z;
        float atten = 1.0 / (params.y + (dist / params.w) + f * f);

        float ndl = max(dot(N, L), 0.0) * 0.78 + 0.22;
        vec3 H = normalize(L + V);
        float spec = pow(max(dot(N, H), 0.0), 28.0) * 0.42;
        return colInt.rgb * colInt.a * atten * (ndl + spec);
      }

      void main() {
        vec2 uv = vUv * uUvScale;
        vec3 camVec = cameraPosition - vWorldPos;
        float camDist = max(length(camVec), 0.001);
        vec3 V = camVec / camDist;

        vec3 N = normalize(vWorldNormal);

        float specMask = 0.78;
        vec3 albedo = uBaseColor;
        if (uUseTextures > 0.5) {
          float normFade = 1.0 - clamp(camDist / uNormalDistance, 0.0, 1.0);
          vec3 mapN = texture2D(uNormalMap, uv).xyz * 2.0 - 1.0;
          vec3 upRef = abs(N.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, -1.0);
          vec3 T = normalize(cross(upRef, N));
          vec3 B = cross(N, T);
          N = normalize(N + (T * mapN.x + B * mapN.y) * (uNormalStrength * normFade));

          float texFade = clamp(camDist / uTexDistance, 0.0, 1.0);
          vec3 texCol = texture2D(uAlbedoMap, uv).rgb;
          albedo = mix(uBaseColor * (texCol * 4.5 + 0.32), uBaseColor, texFade);
          specMask = mix(texture2D(uSpecMap, uv).r, 0.72, texFade);
        }

        vec3 diffuseLight = vec3(0.0);
        for (int i = 0; i < MAX_LINE_LIGHTS; i++) {
          diffuseLight += evalLineLight(
            vWorldPos, N, V,
            uLineLightColor[i], uLineLightOrigin[i], uLineLightDir[i], uLineLightParams[i]
          );
        }

        vec2 fogUV = bsScreenToFogUV(vClipPos);
        float ndv = clamp(dot(V, N), 0.0, 1.0);
        float fresnel = pow(1.0 - ndv, 2.35);

        #ifdef PLANAR_REFLECTION
          vec2 mirrorUV = vMirror.xy / vMirror.w;
          mirrorUV += (N.xz * vec2(0.040, 0.075)) * (1.0 - ndv);
          float lod = 1.05 + 1.7 * (1.0 - specMask);
          vec3 specular = textureLod(tDiffuse, mirrorUV, lod).rgb;
          vec2 h = vec2(0.0, 0.0055);
          specular = specular * 0.54 + 0.23 * (
            textureLod(tDiffuse, mirrorUV + h, lod + 0.85).rgb +
            textureLod(tDiffuse, mirrorUV - h, lod + 0.85).rgb);
          specular *= (0.26 + 0.74 * fresnel) * (1.0 - smoothstep(10.0, 36.0, camDist));
        #else
          vec3 viewN = normalize(mat3(viewMatrix) * N);
          vec2 reflUV = clamp(fogUV + viewN.xy * (0.07 + 0.12 * ndv), 0.002, 0.998);
          vec2 floorUV = vec2(reflUV.x, clamp(1.0 - reflUV.y * 0.82, 0.02, 0.98));
          float floorBias = smoothstep(0.6, 0.95, abs(N.y));
          vec3 specular = mix(bsSampleBloomFog(reflUV), bsSampleBloomFog(floorUV), floorBias * 0.55);
          specular *= 0.16 + 0.84 * fresnel;
        #endif

        vec3 skyAmb = mix(vec3(0.04, 0.07, 0.14), (uEnvLightL + uEnvLightR) * 0.16, 0.55);
        vec3 eqAmb = vec3(0.025, 0.035, 0.065) + uEnvBack * 0.08;
        vec3 grdAmb = vec3(0.008, 0.012, 0.022);
        vec3 ambient =
          skyAmb * max(N.y, 0.0) +
          eqAmb * (1.0 - abs(N.y)) +
          grdAmb * max(-N.y, 0.0);

        vec3 col = uVoidHorizonColor * (0.30 + 0.16 * N.y);
        col += albedo * ((ambient + 0.045) * uAmbientStrength + diffuseLight * uLightingStrength * 0.45);
        col += diffuseLight * uLightingStrength * (0.012 + 0.038 * specMask);
        col += specular * uReflectionStrength * specMask;
        col += uLaserTint * uLaserTintMult;
        #ifdef USE_INSTANCING
          vec2 inset = min(vUv, 1.0 - vUv) / max(fwidth(vUv), vec2(0.0001));
          float lip = 1.0 - smoothstep(0.0, 1.55, min(inset.x, inset.y));
          vec3 bounce = mix(uEnvLightL, uEnvLightR, smoothstep(-4.0, 4.0, vWorldPos.x));
          float height = smoothstep(-3.0, 3.0, vWorldPos.y);
          col *= 0.50 + 0.40 * height;
          col += (diffuseLight + bounce * 0.22) * (lip * 0.045 + 0.019 * fresnel * height);
        #endif

        col = bsApplyBloomHeightFog(
          col, vWorldPos, fogUV,
          uFogStartOffset, uFogScale, uFogHeightOffset, uFogHeightScale
        );
        #ifdef BACKLIT_GATE
          col += uEnvBack * (0.086 * smoothstep(13.0, 56.0, -vWorldPos.z));
        #endif

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  return material;
}
