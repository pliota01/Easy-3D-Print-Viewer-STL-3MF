import { Color, DoubleSide, MeshStandardMaterial, Plane, ShaderMaterial, Texture } from 'three';

/** Uniforms shared by every part, so a display change is one assignment. */
export const shared = {
  uLines: { value: 0 }, // 0 none, 1 triangle lines over the surface, 2 only the lines
  uLineColor: { value: new Color('#000') },
  uCut: { value: 0 }, // 1 while a section is active
};

/**
 * Standard shading plus three additions done in the shader, so they cost no memory:
 * triangle outlines from the vertex number, a tint on inside faces, and a flat fill
 * for inside faces during a section, which makes a cut solid look solid.
 * Defining PART_COLORS switches on the colors stored per corner.
 */
export function partMaterial(map?: Texture): MeshStandardMaterial {
  const uDim = { value: 0 }; // 1 while something else is selected
  const material = new MeshStandardMaterial({
    flatShading: true,
    side: DoubleSide,
    roughness: 0.62,
    metalness: 0,
    map: map ?? null,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, shared, { uDim });
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vCorner;
        #ifdef PART_COLORS
          attribute vec4 partColor;
          varying vec4 vPartColor;
        #endif`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        int cornerIndex = gl_VertexID % 3;
        vCorner = vec3(cornerIndex == 0, cornerIndex == 1, cornerIndex == 2);
        #ifdef PART_COLORS
          vPartColor = partColor;
        #endif`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uLines;
        uniform vec3 uLineColor;
        uniform float uCut;
        uniform float uDim;
        varying vec3 vCorner;
        #ifdef PART_COLORS
          varying vec4 vPartColor;
        #endif
        vec3 toLinear(vec3 c) { return mix(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, vec3(lessThanEqual(c, vec3(0.04045)))); }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        #ifdef PART_COLORS
          if (vPartColor.a > 0.5) diffuseColor.rgb = toLinear(vPartColor.rgb)
          #ifdef USE_MAP
            * sampledDiffuseColor.rgb
          #endif
          ;
        #endif
        // Pure black filament would otherwise hide every shape.
        diffuseColor.rgb = max(diffuseColor.rgb, vec3(0.012));
        if (!gl_FrontFacing && uCut < 0.5 && uLines < 1.5) diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.42, 0.10, 0.07), 0.55);`,
      )
      .replace(
        '#include <opaque_fragment>',
        `if (uCut > 0.5 && !gl_FrontFacing) {
          // Drawn like the cut faces in a technical drawing: flat, with thin diagonal lines.
          float hatch = abs(fract((gl_FragCoord.x + gl_FragCoord.y) / 11.0) - 0.5) * 11.0;
          outgoingLight = diffuseColor.rgb * mix(0.36, 0.62, smoothstep(0.4, 1.4, hatch));
        }
        outgoingLight = mix(outgoingLight, vec3(dot(outgoingLight, vec3(0.3, 0.6, 0.1))) * 0.35 + 0.015, uDim * 0.82);
        #include <opaque_fragment>
        if (uLines > 0.5) {
          vec3 d = fwidth(vCorner);
          vec3 a = smoothstep(d * 0.35, d * 1.25, vCorner);
          float line = 1.0 - min(min(a.x, a.y), a.z);
          if (uLines > 1.5) {
            if (line < 0.35) discard;
            gl_FragColor.rgb = mix(outgoingLight, uLineColor, 0.55);
          } else {
            // Fade out where triangles are smaller than the lines between them.
            float density = clamp(1.4 - 1.6 * max(max(d.x, d.y), d.z), 0.12, 1.0);
            gl_FragColor.rgb = mix(gl_FragColor.rgb, uLineColor, line * 0.6 * density);
          }
        }`,
      );
  };
  material.userData.uDim = uDim;
  material.customProgramCacheKey = () => 'part';
  return material;
}

/** Writes "which triangle is here" as a color, for picking. `uBase` is set per part. */
export function pickMaterial(planes: Plane[]): ShaderMaterial {
  return new ShaderMaterial({
    side: DoubleSide,
    clipping: true,
    clippingPlanes: planes,
    uniforms: { uBase: { value: 0 } },
    vertexShader: `
      uniform int uBase;
      flat out highp int vId;
      #include <common>
      #include <clipping_planes_pars_vertex>
      void main() {
        vId = uBase + gl_VertexID / 3;
        #include <begin_vertex>
        #include <project_vertex>
        #include <clipping_planes_vertex>
      }`,
    fragmentShader: `
      flat in highp int vId;
      #include <common>
      #include <clipping_planes_pars_fragment>
      void main() {
        #include <clipping_planes_fragment>
        gl_FragColor = vec4(float(vId & 255), float((vId >> 8) & 255), float((vId >> 16) & 255), float((vId >> 24) & 255)) / 255.0;
      }`,
  });
}

/** An anti-aliased ground grid that fades out with distance. */
export function gridMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
    uniforms: {
      uStep: { value: 10 },
      uOffset: { value: [0, 0] }, // model center within the grid, modulo ten steps
      uOrigin: { value: [0, 0] }, // file origin relative to the center
      uRadius: { value: 100 },
      uColor: { value: new Color('#888') },
      uAxisX: { value: new Color('#e5534b') },
      uAxisY: { value: new Color('#57ab5a') },
    },
    vertexShader: `
      varying vec2 vAt;
      void main() { vAt = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `
      uniform float uStep, uRadius;
      uniform vec2 uOffset, uOrigin;
      uniform vec3 uColor, uAxisX, uAxisY;
      varying vec2 vAt;
      float lines(vec2 p, float step) {
        vec2 q = p / step;
        vec2 w = fwidth(q);
        vec2 g = abs(fract(q - 0.5) - 0.5) / max(w, vec2(1e-6));
        // Lines closer than a few pixels blend into nothing instead of flickering.
        vec2 a = (1.0 - min(g, 1.0)) * clamp(1.6 - 4.0 * w, 0.0, 1.0);
        return max(a.x, a.y);
      }
      float axis(float d) { return 1.0 - min(abs(d) / max(fwidth(d) * 1.2, 1e-6), 1.0); }
      void main() {
        float fade = 1.0 - smoothstep(0.35, 1.0, length(vAt) / uRadius);
        vec2 p = vAt + uOffset;
        float a = max(lines(p, uStep) * 0.16, lines(p, uStep * 10.0) * 0.38);
        vec3 c = uColor;
        vec2 o = vAt - uOrigin;
        float ax = axis(o.y), ay = axis(o.x);
        c = mix(c, uAxisX, ax); a = max(a, ax * 0.7);
        c = mix(c, uAxisY, ay); a = max(a, ay * 0.7);
        a *= fade;
        if (a < 0.004) discard;
        gl_FragColor = vec4(c, a);
        #include <colorspace_fragment>
      }`,
  });
}
