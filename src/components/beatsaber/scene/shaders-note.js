// Procedural beveled note geometry, solid chain-link slab geometry,
// recessed lacquered note shader, and SDF-clipped cut cross-section cap shader.

import * as THREE from 'three';
import { BLOOM_FOG_GLSL } from './bloomfog.js';

export const MAX_LINE_LIGHTS = 8;
export const NOTE_SCALE = 1.62;
const NOTE_HALF = 0.15;
const CORNER = 0.037;
const BEVEL = 0.019;
// Keep straight sides at the same distance from center as corner radius changes.
const PANEL = 0.085;
const LIP_IN = 0.107 - PANEL;
const LIP_OUT = 0.13 - PANEL;
export const PANEL_DEPTH = 0.0055;

export const STAGE_LIGHTS_GLSL = /* glsl */ `
  const int MAX_LINE_LIGHTS = ${MAX_LINE_LIGHTS};
  uniform vec4 uLineLightColor[MAX_LINE_LIGHTS];
  uniform vec4 uLineLightOrigin[MAX_LINE_LIGHTS];
  uniform vec4 uLineLightDir[MAX_LINE_LIGHTS];
  uniform vec4 uLineLightParams[MAX_LINE_LIGHTS];
  uniform vec3 uEnvLightL;
  uniform vec3 uEnvLightR;
`;

// Sweep a rounded rectangle from the inset face over the shoulder to the back.
// All intact notes and sliced halves share one indexed mesh.
export function createNoteGeometry() {
  const positions = [];
  const normals = [];
  const indices = [];
  const steps = 6;
  const count = 4 * (steps + 1);
  function ring(half, radius, z, radial, axial) {
    const base = positions.length / 3;
    for (let corner = 0; corner < 4; corner++) {
      const cx = (corner === 0 || corner === 3 ? 1 : -1) * (half - radius);
      const cy = (corner < 2 ? 1 : -1) * (half - radius);
      for (let j = 0; j <= steps; j++) {
        const a = ((corner + j / steps) * Math.PI) / 2;
        const x = Math.cos(a);
        const y = Math.sin(a);
        positions.push(cx + x * radius, cy + y * radius, z);
        normals.push(radial * x, radial * y, axial);
      }
    }
    if (base > 0) {
      for (let i = 0; i < count; i++) {
        const a = base + i;
        const b = base + ((i + 1) % count);
        indices.push(a - count, a, b, a - count, b, b - count);
      }
    }
  }

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const r = THREE.MathUtils.lerp(LIP_IN, LIP_OUT, t);
    const z = NOTE_HALF - PANEL_DEPTH * (1 - t * t * (3 - 2 * t));
    const slope = (PANEL_DEPTH * 6 * t * (1 - t)) / (LIP_OUT - LIP_IN);
    const nz = 1 / Math.hypot(1, slope);
    ring(PANEL + r, r, z, -slope * nz, nz);
  }
  const flat = NOTE_HALF - BEVEL;
  for (const side of [1, -1]) {
    for (let i = 0; i <= steps; i++) {
      const angle = ((side > 0 ? i : steps - i) * Math.PI) / (2 * steps);
      const radial = Math.sin(angle);
      const axial = side * Math.cos(angle);
      const half = flat + BEVEL * radial;
      ring(half, half - (NOTE_HALF - CORNER), flat * side + BEVEL * axial, radial, axial);
    }
  }
  const last = positions.length / 3 - count;
  for (let i = 1; i < count - 1; i++) {
    indices.push(0, i, i + 1, last, last + i + 1, last + i);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setIndex(indices);
  return geo;
}

const NOTE_SURFACE_GLSL = /* glsl */ `
float bsHash3(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float bsNoise3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(bsHash3(i + vec3(0,0,0)), bsHash3(i + vec3(1,0,0)), f.x),
        mix(bsHash3(i + vec3(0,1,0)), bsHash3(i + vec3(1,1,0)), f.x), f.y),
    mix(mix(bsHash3(i + vec3(0,0,1)), bsHash3(i + vec3(1,0,1)), f.x),
        mix(bsHash3(i + vec3(0,1,1)), bsHash3(i + vec3(1,1,1)), f.x), f.y),
    f.z
  );
}
// Both halves and their caps use the same field in scaled, unrotated cube space.
float dissolveEdge(vec3 p, vec3 seed, float amount) {
  if (amount <= 0.005) return 0.0;
  float field = 0.72 * bsNoise3(p * 3.8 + seed) + 0.28 * bsNoise3(p * 7.6 - seed * 0.7);
  float remaining = field * 0.82 + (p.y / ${NOTE_SCALE} + 0.16) * 0.55 - amount;
  if (remaining < 0.0) discard;
  return 1.0 - smoothstep(0.0, 0.035, remaining);
}

uniform float uCutHeat;
vec3 cutFinish(vec3 surface, vec3 color, float dist, float burn) {
  // World-space width is shared by the cap and its adjoining shell.
  float width = mix(0.006, 0.024, uCutHeat);
  float rim = 1.0 - smoothstep(width * 0.54, width * 1.18, dist);
  vec3 seam = mix(color * 0.65, vec3(1.25) + color * 0.32, uCutHeat);
  return mix(mix(surface, color * 0.42, burn * 0.55), seam, rim);
}
`;

// Extrude the head's solid XZ silhouette so the visible link slab and clipped
// cut cross-section agree.
const CHAIN_FLAT = 0.111214;
const CHAIN_RADIUS = 0.036475;
const LINK_HALF = 0.02;

export function createChainLinkGeometry() {
  const outline = new THREE.Shape();
  const a = CHAIN_FLAT;
  for (const [i, [x, y]] of [
    [a, a],
    [-a, a],
    [-a, -a],
    [a, -a],
  ].entries()) {
    outline.absarc(x, y, CHAIN_RADIUS, (i * Math.PI) / 2, ((i + 1) * Math.PI) / 2);
  }
  outline.closePath();
  const slab = new THREE.ExtrudeGeometry(outline, {
    depth: 2 * LINK_HALF,
    bevelEnabled: false,
    curveSegments: 4,
  });
  return slab.translate(0, 0, -LINK_HALF).rotateX(-Math.PI / 2);
}

export function createNoteMaterial(bloomFogUniforms, lightUniforms, colorHex, opts = {}) {
  const enableClip = Boolean(opts.clippable);
  return new THREE.ShaderMaterial({
    side: enableClip ? THREE.DoubleSide : THREE.FrontSide,
    transparent: Boolean(opts.transparent),
    uniforms: {
      ...bloomFogUniforms,
      ...lightUniforms,
      uBaseColor: { value: new THREE.Color(colorHex) },
      uDot: { value: Boolean(opts.dot) },
      uLink: { value: Boolean(opts.link) },
      uOpacity: { value: opts.opacity ?? 1.0 },
      uClipEnabled: { value: enableClip ? 1.0 : 0.0 },
      uClipPlane: { value: new THREE.Vector4(1, 0, 0, 0) },
      uCutHeat: { value: 0 },
      uDissolve: { value: 0.0 },
      uSeedOffset: { value: new THREE.Vector3(1.7, 3.1, 2.3) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      varying vec3 vLocalPos;
      varying vec3 vLocalNormal;
      varying vec4 vClipPos;

      void main() {
        vLocalPos = position;
        vLocalNormal = normal;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vClipPos = projectionMatrix * viewMatrix * wp;
        gl_Position = vClipPos;
      }
    `,
    fragmentShader: /* glsl */ `
      ${BLOOM_FOG_GLSL}
      ${NOTE_SURFACE_GLSL}

      ${STAGE_LIGHTS_GLSL}
      uniform vec3 uBladeStart[2];
      uniform vec3 uBladeEnd[2];
      uniform vec3 uBladeColor[2];
      uniform sampler2D uStageImage;
      uniform mat4 uStageProjection;
      uniform mat4 modelMatrix;
      uniform vec3 uBaseColor;
      uniform bool uDot;
      uniform bool uLink;
      uniform float uOpacity;
      uniform float uClipEnabled;
      uniform vec4 uClipPlane;
      uniform float uDissolve;
      uniform vec3 uSeedOffset;

      varying vec3 vWorldPos;
      varying vec3 vLocalPos;
      varying vec3 vLocalNormal;
      varying vec4 vClipPos;

      // Project the reflected ray into the wide stage-light pass.
      vec3 stageReflection(vec3 R, vec3 front) {
        vec3 ray = R - 2.0 * max(dot(R, front), 0.0) * front;
        vec4 clip = uStageProjection * vec4(ray, 0.0);
        vec2 ndc = clip.xy / max(0.05, clip.w);
        float coverage = (1.0 - smoothstep(0.72, 0.98, max(abs(ndc.x), abs(ndc.y))))
                       * smoothstep(0.05, 0.25, clip.w);
        vec2 uv = ndc * 0.5 + 0.5;
        vec2 footprint = fwidth(uv) / uFogTexelSize;
        float blur = smoothstep(1.0, 6.0, max(footprint.x, footprint.y));
        return mix(texture2D(uStageImage, uv).rgb, bsSampleBloomFog(uv), blur) * coverage;
      }

      // Closest point on a finite light segment to the reflected view ray.
      vec2 lineLight(vec3 N, vec3 R, vec3 start, vec3 axis, float reach) {
        vec3 a = start - vWorldPos;
        vec3 perp = axis - R * dot(axis, R);
        float t = clamp(-dot(a, perp) / max(dot(perp, perp), 0.0001), 0.0, 1.0);
        vec3 toLight = a + t * axis;
        float depth = dot(toLight, R);
        vec3 offset = toLight - R * depth;
        float width = 0.018 + 0.048 * abs(depth);
        float glint = exp(-dot(offset, offset) / (width * width)) * smoothstep(0.0, 0.06, depth);
        float facing = smoothstep(0.0, 0.14, dot(toLight, N));
        float falloff = facing / (1.0 + dot(toLight, toLight) / (reach * reach));
        return vec2(falloff, falloff * glint);
      }

      void main() {
        vec3 localN = normalize(vLocalNormal);
        vec2 corner = max(abs(vLocalPos.xy) - vec2(${PANEL}), 0.0);
        float radius = length(corner);
        vec2 pixel = fwidth(vLocalPos.xy);
        float detail = 1.0 - smoothstep(0.008, 0.024, max(pixel.x, pixel.y));

        float face = smoothstep(0.36, 0.94, localN.z);
        float panel = face * (1.0 - smoothstep(${LIP_IN - 0.01}, ${LIP_OUT}, radius));
        float inner = face * (1.0 - smoothstep(${LIP_OUT - 0.006}, ${LIP_OUT}, radius));
        vec2 p = vLocalPos.xy / ${PANEL};
        float turn = smoothstep(0.10, 1.34, abs(p.x * p.y));
        localN.xy *= mix(1.0, detail * (0.88 + 0.20 * turn), inner);
        vec2 tangent = vec2(-localN.y, localN.x);
        localN.xy -= 0.72 * dot(p, tangent) * tangent * inner;
        localN.xy += 0.062 * p * panel;
        vec3 N = normalize(mat3(modelMatrix) * localN);
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 R = reflect(-V, N);

        vec2 uv = vLocalPos.xy / ${PANEL + LIP_OUT};
        vec2 uv2 = uv * uv;
        vec2 curl = uv * uv2 * uv2;
        vec3 coatN = normalize(mat3(modelMatrix) * vec3(uv * 0.07 + 0.30 * curl, 1.0));
        vec3 coatR = reflect(-V, coatN);
        vec3 front = normalize(modelMatrix[2].xyz);
        vec3 lights = stageReflection(mix(R, coatR, inner), front);
        float strip = abs(coatR.y - 0.42 * coatR.x) - 0.70;
        float width = 0.040 + 0.45 * fwidth(strip);

        float planeDist = dot(vWorldPos, uClipPlane.xyz) + uClipPlane.w;
        if (uClipEnabled > 0.5 && planeDist < 0.0) discard;

        float burn = dissolveEdge(vLocalPos * ${NOTE_SCALE}, uSeedOffset, uDissolve);

        // Prevent close tumbling debris from blinding the 1st-person lens
        float camFade = uClipEnabled > 0.5 ? smoothstep(0.38, 0.92, length(vWorldPos - cameraPosition)) : 1.0;
        float finalAlpha = uOpacity * camFade;
        if (finalAlpha < 0.02) discard;

        if (!gl_FrontFacing) {
          vec3 core = vec3(0.007, 0.009, 0.015) + uBaseColor * 0.03;
          gl_FragColor = vec4(cutFinish(core, uBaseColor, planeDist, burn), finalAlpha);
          return;
        }

        float sky = smoothstep(-0.72, 0.84, R.y - R.x * 0.4);
        float shutter = smoothstep(0.13, 0.50, abs(R.y + 0.14 * R.x) + 0.33 * abs(R.x));
        float slope = smoothstep(0.12, 0.303, length(localN.xy)) * inner;
        float shade = 1.0 - 0.97 * slope * shutter;
        float key = max(0.0, dot(N, normalize(vec3(-0.48, 0.7, 0.67))));
        float diffuse = (0.045 + 0.08 * max(N.z, 0.0) + 0.070 * key) * (0.65 + 0.59 * sky);
        vec2 fromMark = uDot ? vLocalPos.xy * 11.6
          : (vLocalPos.xy - vec2(0.0, 0.072)) * vec2(7.4, 11.6);
        if (uLink) fromMark *= 2.8;
        float emission = exp(-dot(fromMark, fromMark));
        diffuse += panel * (0.15 + 1.78 * emission);
        vec3 sideLight = mix(uEnvLightL, uEnvLightR, smoothstep(-0.55, 0.55, R.x));
        vec3 enamel = uBaseColor * (0.10 + 1.02 * uBaseColor);
        vec3 col = enamel * (diffuse + sideLight * (0.024 + 0.15 * panel * sky));

        vec2 horizon = (abs(R.xy) - vec2(0.0, 0.19)) * vec2(7.4, 10.6);
        float bank = abs(R.y + 0.25 * R.x) - 0.29;
        float sheen = exp(-100.0 * bank * bank) * max(R.z, 0.0);
        float roll = exp(-42.0 * (R.z - 0.22) * (R.z - 0.22));
        vec3 tint = mix(enamel, vec3(1.0), 0.006);
        col += tint * (0.17 + 0.52 * sideLight) * (sheen + 1.15 * roll * sky) * detail;
        col *= 1.0 - 0.56 * panel * exp(-dot(horizon, horizon));

        float crossLight = R.x - 0.38 * R.y + 0.12;
        vec3 spec = (0.065 + 0.10 * sideLight) * slope * exp(-96.0 * crossLight * crossLight);
        spec += lights * detail * (1.14 + 0.5 * slope);
        float glint = exp(-strip * strip / (width * width)) * (0.040 / width) * face * detail;
        float shaft = abs(coatR.x + coatR.y * 0.125) - 0.53;
        float side = exp(-32.0 * shaft * shaft);
        col += tint * (0.16 + 0.26 * sideLight) * side * face * detail;
        float pool = coatR.x + 0.27 * coatR.y + 0.09;
        float wash = exp(-44.0 * pool * pool) * panel * detail;
        col *= 1.0 - 0.38 * panel * exp(-62.0 * (pool - 0.18) * (pool - 0.18));
        col += (0.33 * tint + 0.015 * sideLight) * wash;
        col = mix(0.031 * uBaseColor, col, shade);
        col += (tint + 0.08) * (0.66 + 0.88 * sideLight) * glint * side;
        for (int i = 0; i < MAX_LINE_LIGHTS; i++) {
          vec4 light = uLineLightColor[i];
          if (light.a < 0.001) continue;
          vec3 halfLine = uLineLightDir[i].xyz * uLineLightParams[i].x;
          vec2 response = lineLight(N, R, uLineLightOrigin[i].xyz - halfLine, 2.0 * halfLine, uLineLightParams[i].z);
          spec += light.rgb * light.a * response.y * 1.85;
        }

        float grazing = 1.0 - clamp(dot(N, V), 0.0, 1.0);
        col += (tint + vec3(0.028 + 0.24 * grazing * grazing)) * spec;
        for (int i = 0; i < 2; i++) {
          vec2 response = lineLight(N, R, uBladeStart[i], uBladeEnd[i] - uBladeStart[i], 0.62);
          col += uBladeColor[i] * 0.067 * response.x + (uBladeColor[i] + 0.22) * 1.28 * response.y;
        }

        if (uClipEnabled > 0.5) col = cutFinish(col, uBaseColor, planeDist, burn);

        vec2 fogUV = bsScreenToFogUV(vClipPos);
        col = bsApplyBloomDistanceFog(col, vWorldPos, fogUV, 140.0, 0.22);

        gl_FragColor = vec4(col, finalAlpha);
      }
    `,
  });
}

// Cap fills the open plane between the clipped shell walls.
export function createCutCapMaterial(colorHex) {
  return new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: true,
    uniforms: {
      uColor: { value: new THREE.Color(colorHex) },
      uCutHeat: { value: 0 },
      uOpacity: { value: 1.0 },
      uDissolve: { value: 0.0 },
      uSeedOffset: { value: new THREE.Vector3(1.7, 3.1, 2.3) },
      uChainPart: { value: 0 }, // 0 cube, 1 half-height head, 2 link
      uLocalToCube: { value: new THREE.Matrix4() },
    },
    vertexShader: /* glsl */ `
      uniform mat4 uLocalToCube;
      varying vec3 vCubePos;
      varying vec3 vWorldPos;
      void main() {
        vCubePos = (uLocalToCube * vec4(position, 1.0)).xyz;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${NOTE_SURFACE_GLSL}

      uniform int uChainPart;
      uniform vec3 uColor;
      uniform float uOpacity;
      uniform float uDissolve;
      uniform vec3 uSeedOffset;
      varying vec3 vCubePos;
      varying vec3 vWorldPos;

      void main() {
        vec3 p = vCubePos / ${NOTE_SCALE};
        vec2 xy = abs(p.xy) - ${NOTE_HALF - CORNER};
        float side = length(max(xy, 0.0)) + min(max(xy.x, xy.y), 0.0) - ${CORNER - BEVEL};
        vec2 q = vec2(side, abs(p.z) - ${NOTE_HALF - BEVEL});
        float shell = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - ${BEVEL};
        float r = length(max(abs(p.xy) - ${PANEL}, 0.0));
        float panel = p.z - ${NOTE_HALF} + ${PANEL_DEPTH} * (1.0 - smoothstep(${LIP_IN}, ${LIP_OUT}, r));
        float d = max(shell, panel);
        if (uChainPart != 0) {
          vec3 qBox = abs(p) - ${CHAIN_FLAT};
          float box = length(max(qBox, 0.0)) + min(max(qBox.x, max(qBox.y, qBox.z)), 0.0) - ${CHAIN_RADIUS};
          d = max(box, uChainPart == 1 ? -p.y : abs(p.y) - ${LINK_HALF});
        }
        d *= ${NOTE_SCALE};
        float aa = clamp(0.5 * fwidth(d), 0.0001, 0.003);
        if (d > aa) discard;

        float camFade = smoothstep(0.38, 0.92, length(vWorldPos - cameraPosition));
        float finalAlpha = uOpacity * camFade * (1.0 - smoothstep(0.0, aa, d));
        if (finalAlpha < 0.02) discard;

        float burn = dissolveEdge(vCubePos, uSeedOffset, uDissolve);
        vec3 core = vec3(0.005, 0.007, 0.012) + uColor * (0.02 + 0.17 * smoothstep(-0.031, -0.004, d));
        vec3 col = cutFinish(core, uColor, -d, burn);
        gl_FragColor = vec4(col, finalAlpha);
      }
    `,
  });
}
