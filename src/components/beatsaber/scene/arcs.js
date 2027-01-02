import * as THREE from 'three';
import { DIR_VEC, gridX, gridY } from './chains.js';

export const ARC_RADIUS = 0.092;

// Endpoints lie on the note planes. Leave the head along its cut direction,
// curve into depth, and arrive along the tail's cut direction.
export function createArcGeometry(sl, length) {
  const head = new THREE.Vector3(gridX(sl.x), gridY(sl.y), 0);
  const tail = new THREE.Vector3(gridX(sl.tx), gridY(sl.ty), -length);
  const [hx, hy] = DIR_VEC[sl.d] ?? [0, 0];
  const [tx, ty] = DIR_VEC[sl.tc] ?? [0, 0];
  const reach = Math.min(1.78, 0.52 * length);
  const a = (sl.mu ?? 1) * reach;
  const b = (sl.tmu ?? 1) * reach;
  const p1 = new THREE.Vector3(head.x + hx * a, head.y + hy * a, 0);
  const p2 = new THREE.Vector3(tail.x - tx * b, tail.y - ty * b, -length);
  const curve = new THREE.CubicBezierCurve3(head, p1, p2, tail);
  const rings = THREE.MathUtils.clamp(Math.ceil(curve.getLength() * 8), 40, 112);
  const sides = 12;
  const geo = new THREE.TubeGeometry(curve, rings, ARC_RADIUS, sides, false);
  // XYZ holds the ring tangent for spectator and mirror passes. W stores tail
  // distance so all arcs of one color share a single animated material.
  const axes = new Float32Array(geo.attributes.position.count * 4);
  let offset = 0;
  for (const tangent of geo.tangents) {
    for (let i = 0; i <= sides; i++) {
      tangent.toArray(axes, offset);
      axes[offset + 3] = length;
      offset += 4;
    }
  }
  geo.setAttribute('arcTangent', new THREE.BufferAttribute(axes, 4));
  return geo;
}
