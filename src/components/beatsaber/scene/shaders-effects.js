// Saber blade/trail, stage fixture, volumetric laser, crystal wall,
// V3 flowing arc, cut slash flash, and ACES filmic dither output shaders.

import * as THREE from 'three';
import { ARC_RADIUS } from './arcs.js';
import { BLOOM_FOG_GLSL } from './bloomfog.js';

export function createSaberBladeMaterial(colorHex) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(colorHex) },
      uCoreBoost: { value: 1.35 },
      uEdgeBoost: { value: 2.35 },
      uFresnelPow: { value: 1.05 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      varying vec2 vUv;

      void main() {
        vUv = uv;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uCoreBoost;
      uniform float uEdgeBoost;
      uniform float uFresnelPow;
      uniform mat4 modelMatrix;

      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      varying vec2 vUv;

      void main() {
        vec3 N = normalize(vWorldNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 axis = normalize(modelMatrix[1].xyz);
        vec3 radialView = V - axis * dot(axis, V);
        float ndv = clamp(abs(dot(N, V)) / max(length(radialView), 0.001), 0.0, 1.0);

        float edge = pow(1.0 - ndv, uFresnelPow);
        vec3 whiteCore = mix(uColor, vec3(1.0), 0.84) * uCoreBoost;
        vec3 colorRim = uColor * uEdgeBoost;
        vec3 col = mix(whiteCore, colorRim, smoothstep(0.045, 0.42, edge));

        float emitterGlow = (1.0 - smoothstep(0.0, 0.10, vUv.y)) * 0.22;
        col += uColor * emitterGlow;

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

export function createSaberTrailMaterial(colorHex) {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
    uniforms: {
      uColor: { value: new THREE.Color(colorHex) },
      uIntensity: { value: 0.94 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying float vDepth;
      void main() {
        vUv = uv;
        vec4 viewPos = modelViewMatrix * vec4(position, 1.0);
        vDepth = -viewPos.z;
        gl_Position = projectionMatrix * viewPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uIntensity;
      varying vec2 vUv;
      varying float vDepth;

      void main() {
        // Clamp base >= 0 so MSAA subpixel extrapolation never produces NaNs in bloom mips.
        float ageFade = pow(max(0.0, 1.0 - vUv.x), 1.75);
        float bladeMask = smoothstep(0.02, 0.16, vUv.y) * (1.0 - smoothstep(0.94, 1.0, vUv.y));

        float leadWhite = 1.0 - smoothstep(0.0, 0.14, vUv.x);
        vec3 col = mix(uColor, vec3(1.0), leadWhite * leadWhite * 0.18);
        float proximity = mix(0.18, 1.0, smoothstep(0.2, 2.1, vDepth));
        float alpha = (0.60 * ageFade + 0.16 * leadWhite) * bladeMask * uIntensity * proximity;
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
}

export function createFixtureMaterial(beat) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uBeat: beat,
      uLight: { value: new THREE.Color(0) },
    },
    vertexShader: /* glsl */ `
      uniform float uBeat;
      varying vec2 vUv;
      varying float vGain;

      void main() {
        vec4 center = modelMatrix * instanceMatrix[3];
        vec4 world = modelMatrix * instanceMatrix * vec4(position, 1.0);
        float phase = 3.141593 * uBeat + center.z * 0.43;
        float pulse = 0.5 + 0.5 * cos(phase);
        vGain = (0.68 + pulse * pulse * 0.53) * (1.0 - abs(normal.x) * 0.48);
        vUv = uv;
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uLight;
      varying float vGain;
      varying vec2 vUv;

      void main() {
        vec2 q = vUv * 2.0 - 1.0;
        float center = 1.0 - 0.28 * dot(q, q);
        vec3 light = uLight * vGain;
        gl_FragColor = vec4(light * (0.68 + 0.62 * center) + light * light * 0.15 * center, 1.0);
      }
    `,
  });
}

export function createVolumetricLaserMaterial(bloomFogUniforms, colorHex, opts = {}) {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    uniforms: {
      ...bloomFogUniforms,
      uColor: { value: new THREE.Color(colorHex) },
      uIntensity: { value: opts.intensity ?? 1.0 },
      uCorePower: { value: opts.corePower ?? 2.6 },
      uWhiteCore: { value: opts.whiteCore ?? 0.55 },
      uFogStartOffset: { value: opts.fogStartOffset ?? 10.0 },
      uFogScale: { value: opts.fogScale ?? 0.45 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      varying vec2 vUv;
      varying vec4 vClipPos;

      void main() {
        vUv = uv;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        vClipPos = projectionMatrix * viewMatrix * wp;
        gl_Position = vClipPos;
      }
    `,
    fragmentShader: /* glsl */ `
      ${BLOOM_FOG_GLSL}

      uniform vec3 uColor;
      uniform float uIntensity;
      uniform float uCorePower;
      uniform float uWhiteCore;
      uniform float uFogStartOffset;
      uniform float uFogScale;

      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      varying vec2 vUv;
      varying vec4 vClipPos;

      void main() {
        if (uIntensity < 0.004) discard;
        vec3 N = normalize(vWorldNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);

        float radial = clamp(abs(dot(N, V)), 0.0, 1.0);
        float halo = pow(radial, uCorePower);
        float shaft = pow(radial, uCorePower * 11.0);
        float hotCore = pow(radial, uCorePower * 52.0);

        float lenFade = smoothstep(0.0, 0.045, vUv.y) * (1.0 - smoothstep(0.55, 1.0, vUv.y));
        float emitterFlare = exp(-vUv.y * 14.0) * 0.6;

        float vis = bsDistanceFogVisibility(vWorldPos, uFogStartOffset, uFogScale);
        vec3 col = uColor * (halo * (0.065 + emitterFlare * 0.26) + shaft * 0.52)
                 + mix(uColor, vec3(1.0), uWhiteCore) * hotCore * 1.18;
        col *= uIntensity * lenFade * (0.35 + 0.65 * vis);

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

export function createWallMaterial(bloomFogUniforms, lightUniforms, colorHex) {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      ...bloomFogUniforms,
      uTime: lightUniforms.uTime,
      uWallColor: { value: new THREE.Color(colorHex) },
      uThickness: { value: 2.35 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      varying vec4 vClipPos;

      void main() {
        vUv = uv;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        vClipPos = projectionMatrix * viewMatrix * wp;
        gl_Position = vClipPos;
      }
    `,
    fragmentShader: /* glsl */ `
      ${BLOOM_FOG_GLSL}

      uniform float uTime;
      uniform vec3 uWallColor;
      uniform float uThickness;

      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      varying vec4 vClipPos;

      float edgeFactor(vec2 p) {
        vec2 grid = abs(fract(p - 0.5) - 0.5) / max(fwidth(p), vec2(0.0005));
        return min(grid.x, grid.y);
      }

      void main() {
        vec3 N = normalize(vWorldNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float ndv = clamp(abs(dot(N, V)), 0.0, 1.0);
        float fresnel = pow(1.0 - ndv, 2.2);

        vec2 fogUV = bsScreenToFogUV(vClipPos);
        vec3 refracted = bsSampleBloomFog(fogUV + N.xy * 0.03);
        float shimmer = 0.92 + 0.08 * sin(vWorldPos.y * 8.0 + vWorldPos.z * 2.5 - uTime * 3.0);

        float edge = edgeFactor(vUv);
        float borderGlow = 1.0 - smoothstep(0.0, uThickness * 2.4, edge);
        float sharpBorder = 1.0 - smoothstep(0.0, uThickness, edge);

        vec3 bodyCol = (uWallColor * 0.45 + refracted * 0.45) * shimmer
                     + mix(uWallColor, vec3(1.0), 0.35) * fresnel * 0.55;
        vec3 edgeCol = mix(uWallColor * 1.9, vec3(1.95, 1.98, 2.05), sharpBorder * 0.78);

        vec3 col = mix(bodyCol, edgeCol, max(sharpBorder, borderGlow * 0.45));
        float alpha = clamp(0.14 + fresnel * 0.24 + borderGlow * 0.38 + sharpBorder * 0.56, 0.0, 0.96);

        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
}

export function createArcMaterial(lightUniforms, colorHex) {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: lightUniforms.uTime,
      uMotion: { value: new THREE.Vector2(18, 0.5) },
      uColor: { value: new THREE.Color(colorHex) },
    },
    vertexShader: /* glsl */ `
      attribute vec4 arcTangent;
      uniform vec2 uMotion; // approach speed and half-jump duration
      varying float vAcross;
      varying float vAlong;
      varying float vFade;
      void main() {
        vec3 local = position - normal * ${ARC_RADIUS};
        float toHead = (-modelMatrix[3].z - 0.85) / uMotion.x;
        float toTail = toHead + arcTangent.w / uMotion.x;
        float remaining = toHead - local.z / uMotion.x;

        float jump = clamp((remaining / uMotion.y - 0.85) / 0.95, 0.0, 1.4);
        float drop = 0.62 * jump * jump;
        vec3 center = (modelViewMatrix * vec4(local, 1.0)).xyz;
        center -= drop * modelViewMatrix[1].xyz;
        vec3 tangent = normalMatrix * arcTangent.xyz;
        vec3 across = cross(tangent, center);
        vAcross = dot(normalMatrix * normal, across) * inversesqrt(max(dot(across, across), 1e-7));
        vAlong = uv.x;
        vFade = smoothstep(-0.05, 0.012, toTail)
              * (1.0 - smoothstep(1.85, 2.1, remaining / uMotion.y))
              * smoothstep(0.40, 1.18, -center.z);
        gl_Position = projectionMatrix * vec4(center + normalMatrix * normal * ${ARC_RADIUS}, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uColor;
      varying float vAcross;
      varying float vAlong;
      varying float vFade;

      float strand(float x, float width, float pixel) {
        float w = sqrt(width * width + 0.18 * pixel * pixel);
        return width / w * exp(-x * x / (w * w));
      }

      void main() {
        float x = abs(vAcross);
        float pixel = fwidth(vAcross);
        float core = strand(x, 0.094, pixel);
        float sides = strand(x - 0.26, 0.043, pixel) + 0.44 * strand(x - 0.50, 0.034, pixel);
        float glow = exp(-5.8 * x * x) * (1.0 - smoothstep(0.72, 1.0, x));
        float flow = 0.88 + 0.12 * cos(19.0 * vAlong - 7.0 * uTime);
        float fade = smoothstep(0.0, 0.055, min(vAlong, 1.0 - vAlong))
                   * vFade;
        vec3 light = uColor * (0.42 * glow + 0.49 * sides + 1.32 * core);
        light += vec3(0.32 * core + 0.038 * sides);
        gl_FragColor = vec4(light, fade * flow);
      }
    `,
  });
}

export function createCutSlashMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uColor: { value: new THREE.Color(0xffffff) },
      uProgress: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uProgress;
      varying vec2 vUv;

      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float slashCore = exp(-abs(p.y) * (12.0 + uProgress * 22.0)) * (1.0 - smoothstep(0.06, 1.0, abs(p.x)));
        float burst = exp(-dot(p * vec2(1.6, 2.8), p * vec2(1.6, 2.8)) * 4.2);
        float fade = pow(1.0 - clamp(uProgress, 0.0, 1.0), 1.7);

        vec3 col = mix(uColor * 1.5, vec3(2.3, 2.35, 2.45), clamp(slashCore * 0.85, 0.0, 1.0));
        float a = (slashCore * 1.05 + burst * 0.35) * fade;
        gl_FragColor = vec4(col * a, a);
      }
    `,
  });
}

export const DitherOutputShader = {
  uniforms: {
    tDiffuse: { value: null },
    uExposure: { value: 1.06 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uExposure;
    varying vec2 vUv;

    vec3 acesFilm(vec3 x) {
      const float a = 2.51;
      const float b = 0.03;
      const float c = 2.43;
      const float d = 0.59;
      const float e = 0.14;
      return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
    }

    vec3 linearToSrgb(vec3 c) {
      vec3 lo = c * 12.92;
      vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
      return mix(lo, hi, step(vec3(0.0031308), c));
    }

    float ign(vec2 p) {
      return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
    }

    void main() {
      vec4 tex = texture2D(tDiffuse, vUv);
      vec3 col = acesFilm(max(tex.rgb, vec3(0.0)) * uExposure);
      col = linearToSrgb(col);

      float n1 = ign(gl_FragCoord.xy);
      float n2 = ign(gl_FragCoord.xy + vec2(17.0, 31.0));
      float dither = (n1 + n2 - 1.0) / 255.0;
      col = clamp(col + vec3(dither), 0.0, 1.0);

      gl_FragColor = vec4(col, 1.0);
    }
  `,
};
