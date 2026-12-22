// Hafif ekran-uzayı yansıma geçişi. three.js örnek SSRPass'i sahneyi ayrıca
// üç kez (beauty/normal/metalness) yeniden çiziyor ve her karede tüm gölge
// haritalarını tekrar üretiyor; entegre GPU'larda bu 30 fps'yi ~8 fps'ye
// düşürüyordu. Bu geçiş, GTAOPass'in zaten ürettiği yarım çözünürlüklü normal
// ve derinlik tamponlarını girdi alır; sahne yalnızca küçük bir yansıma
// maskesi için çizilir. Yarım çözünürlüklü tek yansıma geçişi, ayrık yatay/
// dikey bulanıklaştırma ve tam çözünürlüklü tek bir birleştirme çalıştırır.
import * as THREE from '/vendor/three.module.js';
import { Pass, FullScreenQuad } from '/vendor/jsm/postprocessing/Pass.js';
import { SSRShader } from '/vendor/jsm/shaders/SSRShader.js';

// Layer 2'yi taşıyan yansıtıcı mesh'ler (su, cam, metal/parlak yüzeyler).
const reflectiveMeshes = new Set();

// Verilen Object3D ağacındaki tüm mesh'lerde 2. layer'ı açar. Böylece SSR
// maskesi yalnızca gerçekten yansıtıcı yüzeyleri seçer.
export function markReflective(root) {
  if (!root) return root;
  const mark = (o) => {
    if (!o || !o.isMesh) return;
    o.layers.enable(2);
    reflectiveMeshes.add(o);
  };
  if (typeof root.traverse === 'function') root.traverse(mark);
  else mark(root);
  return root;
}

export function unmarkReflective(root) {
  if (!root) return root;
  const unmark = (o) => {
    if (!o || !o.isMesh) return;
    o.layers.disable(2);
    reflectiveMeshes.delete(o);
  };
  if (typeof root.traverse === 'function') root.traverse(unmark);
  else unmark(root);
  return root;
}

const SSR_FRAG = SSRShader.fragmentShader
  .replace(
    'uniform sampler2D tMetalness;',
    'uniform sampler2D tMetalness;\n\t\tuniform sampler2D tMask;',
  )
  .replace(
    'void main(){',
    'void main(){\n\t\t\tgl_FragColor = vec4( 0.0 );\n\t\t\tif ( texture2D( tMask, vUv ).a < 0.005 ) return;',
  )
  .replace(
    'float xLen=d1.x-d0.x;',
    'float edgeFade = 1.0;\n\t\t\tfloat xLen=d1.x-d0.x;',
  )
  .replace(
    'if(xy.x<0.||xy.x>resolution.x||xy.y<0.||xy.y>resolution.y) break;',
    `if(xy.x<0.||xy.x>resolution.x||xy.y<0.||xy.y>resolution.y) {
					vec2 clampedXY = clamp(xy, vec2(0.0), resolution);
					float overshoot = max(max(-xy.x, xy.x - resolution.x), max(-xy.y, xy.y - resolution.y));
					edgeFade *= max(0.0, 1.0 - overshoot / max(1.0, resolution.y * 0.12));
					if (edgeFade <= 0.001) break;
					xy = clampedXY;
				}`,
  )
  .replace(
    'float op=opacity;',
    'float op=opacity * edgeFade;',
  );

const QUAD_VERT = /* glsl */`
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
  }
`;

// Ayrık 5 örnekli Gauss bulanıklaştırma; direction yatay (1,0) veya dikey (0,1).
const BLUR_FRAG = /* glsl */`
  uniform sampler2D tDiffuse;
  uniform vec2 resolution;
  uniform vec2 direction;
  varying vec2 vUv;
  void main() {
    vec2 stepUv = direction / resolution;
    vec4 s0 = texture2D( tDiffuse, vUv );
    vec4 s1 = texture2D( tDiffuse, vUv + stepUv );
    vec4 s2 = texture2D( tDiffuse, vUv - stepUv );
    vec4 s3 = texture2D( tDiffuse, vUv + stepUv * 2.0 );
    vec4 s4 = texture2D( tDiffuse, vUv - stepUv * 2.0 );
    float a = s0.a * 0.375 + ( s1.a + s2.a ) * 0.25 + ( s3.a + s4.a ) * 0.0625;
    if ( a < 0.0001 ) {
      gl_FragColor = vec4( 0.0 );
      return;
    }
    vec3 rgb = ( s0.rgb * s0.a * 0.375
      + ( s1.rgb * s1.a + s2.rgb * s2.a ) * 0.25
      + ( s3.rgb * s3.a + s4.rgb * s4.a ) * 0.0625 ) / a;
    gl_FragColor = vec4( rgb, a );
  }
`;

const COMPOSITE_FRAG = /* glsl */`
  uniform sampler2D tScene;
  uniform sampler2D tReflect;
  uniform sampler2D tMask;
  uniform float intensity;
  varying vec2 vUv;
  void main() {
    vec4 scene = texture2D( tScene, vUv );
    vec4 refl = texture2D( tReflect, vUv );
    float mask = clamp( texture2D( tMask, vUv ).a, 0.0, 1.0 );
    float a = clamp( refl.a * intensity * mask, 0.0, 0.85 );
    gl_FragColor = vec4( mix( scene.rgb, refl.rgb, a ), scene.a );
  }
`;

export class SSRLitePass extends Pass {
  constructor({ camera, width, height, opacity = 0.55, maxDistance = 70, thickness = 0.55, intensity = 1.0 }) {
    super();
    this.camera = camera;
    this.width = Math.max(2, Math.floor(width * 0.5));
    this.height = Math.max(2, Math.floor(height * 0.5));
    this.maskWidth = Math.max(2, Math.floor(width * 0.25));
    this.maskHeight = Math.max(2, Math.floor(height * 0.25));
    this.needsSwap = true;
    this.opacity = opacity;
    this.maxDistance = maxDistance;
    // Dünya ölçekli kalınlık metre cinsindendir; 0.03 m ekran-uzayı ışın
    // karşılaştırmasında neredeyse görünmez kalıyordu.
    this.thickness = Math.max(0.4, Number.isFinite(thickness) ? thickness : 0.55);

    const halfOpts = { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter };
    this.ssrTarget = new THREE.WebGLRenderTarget(this.width, this.height, halfOpts);
    this.blurA = new THREE.WebGLRenderTarget(this.width, this.height, halfOpts);
    this.blurB = new THREE.WebGLRenderTarget(this.width, this.height, halfOpts);
    // Yansıma hedefleri yarım çözünürlük; doğrusal süzme örneklemesi tam
    // çözünürlüklü birleştirmede yumuşak geçiş sağlar.
    this.maskTarget = new THREE.WebGLRenderTarget(this.maskWidth, this.maskHeight, halfOpts);
    this.maskBlurA = new THREE.WebGLRenderTarget(this.maskWidth, this.maskHeight, halfOpts);
    this.maskBlurB = new THREE.WebGLRenderTarget(this.maskWidth, this.maskHeight, halfOpts);

    // Maske geçişi: önce yansıtıcı olmayan sahneden yalnız derinlik yazılır,
    // ardından yalnızca layer 2 nesneleri beyaz çizilir. Böylece arkalarındaki
    // yansıtıcı yüzeyler yanlışlıkla maske dışına taşmaz.
    this.maskOccluderMaterial = new THREE.MeshBasicMaterial({
      color: 0x000000,
      colorWrite: false,
      depthWrite: true,
      depthTest: true,
      fog: false,
      toneMapped: false,
    });
    this.maskMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      depthWrite: true,
      depthTest: true,
      fog: false,
      toneMapped: false,
      side: THREE.DoubleSide,
    });

    this.ssrMaterial = new THREE.ShaderMaterial({
      defines: {
        MAX_STEP: 72,
        PERSPECTIVE_CAMERA: true,
        DISTANCE_ATTENUATION: true,
        FRESNEL: true,
        INFINITE_THICK: false,
        SELECTIVE: false,
      },
      uniforms: THREE.UniformsUtils.clone(SSRShader.uniforms),
      vertexShader: SSRShader.vertexShader,
      fragmentShader: SSR_FRAG,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
    });
    // Şeffaf geçişlerden gelen düşük metal parlaklıkları yansımayı boğmasın.
    this.ssrMaterial.uniforms.tDiffuse.value = null;
    this.ssrMaterial.uniforms.tMask = { value: null };

    this.blurMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        resolution: { value: new THREE.Vector2(this.width, this.height) },
        direction: { value: new THREE.Vector2(1, 0) },
      },
      vertexShader: QUAD_VERT,
      fragmentShader: BLUR_FRAG,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
    });

    this.compositeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tScene: { value: null },
        tReflect: { value: null },
        tMask: { value: null },
        intensity: { value: intensity },
      },
      vertexShader: QUAD_VERT,
      fragmentShader: COMPOSITE_FRAG,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
    });

    this.fsQuad = new FullScreenQuad(null);
    this._hiddenReflectors = [];
  }

  setSize(width, height) {
    this.width = Math.max(2, Math.floor(width * 0.5));
    this.height = Math.max(2, Math.floor(height * 0.5));
    this.maskWidth = Math.max(2, Math.floor(width * 0.25));
    this.maskHeight = Math.max(2, Math.floor(height * 0.25));
    this.ssrTarget.setSize(this.width, this.height);
    this.blurA.setSize(this.width, this.height);
    this.blurB.setSize(this.width, this.height);
    this.maskTarget.setSize(this.maskWidth, this.maskHeight);
    this.maskBlurA.setSize(this.maskWidth, this.maskHeight);
    this.maskBlurB.setSize(this.maskWidth, this.maskHeight);
    this.blurMaterial.uniforms.resolution.value.set(this.width, this.height);
    this.ssrMaterial.uniforms.resolution.value.set(this.width, this.height);
  }

  collectReflectors(scene) {
    const list = [];
    for (const mesh of reflectiveMeshes) {
      if (!mesh.parent) {
        reflectiveMeshes.delete(mesh);
        continue;
      }
      if (!mesh.layers.isEnabled(2)) continue;
      let p = mesh;
      while (p && p !== scene) p = p.parent;
      if (p === scene) list.push(mesh);
    }
    return list;
  }

  renderReflectivityMask(renderer, scene, reflectors) {
    const camera = this.camera;
    const prevLayerMask = camera.layers.mask;
    const prevOverride = scene.overrideMaterial;
    const prevBackground = scene.background;
    const prevAutoClear = renderer.autoClear;
    const prevClearColor = new THREE.Color();
    renderer.getClearColor(prevClearColor);
    const prevClearAlpha = renderer.getClearAlpha();
    const shadowMap = renderer.shadowMap;
    const prevShadowNeeds = shadowMap ? shadowMap.needsUpdate : false;

    const hidden = this._hiddenReflectors;
    hidden.length = 0;
    try {
      if (shadowMap) shadowMap.needsUpdate = false;
      renderer.autoClear = false;
      renderer.setRenderTarget(this.maskTarget);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, true);

      // 1) Yansıtıcı olmayan geometri yalnız derinlik yazar (renk kanalına dokunmaz).
      scene.overrideMaterial = this.maskOccluderMaterial;
      scene.background = null;
      for (const mesh of reflectors) {
        if (mesh.visible) {
          mesh.visible = false;
          hidden.push(mesh);
        }
      }
      camera.layers.set(0);
      renderer.render(scene, camera);

      // 2) Yalnızca layer 2 nesneleri beyaz olarak çizilir; derinlik testi
      //    gerçek engelleyicilere karşı çalışır.
      for (const mesh of hidden) mesh.visible = true;
      hidden.length = 0;
      scene.overrideMaterial = this.maskMaterial;
      camera.layers.set(2);
      renderer.render(scene, camera);
    } finally {
      for (const mesh of hidden) mesh.visible = true;
      hidden.length = 0;
      scene.overrideMaterial = prevOverride;
      scene.background = prevBackground;
      camera.layers.mask = prevLayerMask;
      renderer.autoClear = prevAutoClear;
      renderer.setClearColor(prevClearColor, prevClearAlpha);
      if (shadowMap) shadowMap.needsUpdate = prevShadowNeeds;
    }
  }

  blurTwoPass(renderer, sourceTexture, targetA, targetB, width, height) {
    this.blurMaterial.uniforms.resolution.value.set(width, height);
    this.fsQuad.material = this.blurMaterial;

    this.blurMaterial.uniforms.tDiffuse.value = sourceTexture;
    this.blurMaterial.uniforms.direction.value.set(1, 0);
    this.renderTo(renderer, targetA);

    this.blurMaterial.uniforms.tDiffuse.value = targetA.texture;
    this.blurMaterial.uniforms.direction.value.set(0, 1);
    this.renderTo(renderer, targetB);
  }

  render(renderer, writeBuffer, readBuffer) {
    // Normal ve derinlik tamponları GTAO geçişinden gelir (aynı çözünürlük).
    const gtao = this.gtaoPass;
    if (!gtao || !gtao.normalRenderTarget || !gtao.normalRenderTarget.depthTexture) {
      this.needsSwap = false;
      return;
    }
    const scene = gtao.scene;
    if (!scene) {
      this.needsSwap = false;
      return;
    }
    const reflectors = this.collectReflectors(scene);
    if (!reflectors.length) {
      // Hiç yansıtıcı yüzey yoksa pahalı SSR geçişini tamamen atla.
      this.needsSwap = false;
      return;
    }
    this.needsSwap = true;

    const normalTex = gtao.normalRenderTarget.texture;
    const depthTex = gtao.normalRenderTarget.depthTexture;
    const u = this.ssrMaterial.uniforms;

    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      this.renderReflectivityMask(renderer, scene, reflectors);
      this.blurTwoPass(
        renderer,
        this.maskTarget.texture,
        this.maskBlurA,
        this.maskBlurB,
        this.maskWidth,
        this.maskHeight,
      );

      u.tDiffuse.value = readBuffer.texture;
      u.tNormal.value = normalTex;
      u.tDepth.value = depthTex;
      u.tMetalness.value = normalTex;
      u.tMask.value = this.maskBlurB.texture;
      u.cameraNear.value = this.camera.near;
      u.cameraFar.value = this.camera.far;
      u.opacity.value = this.opacity;
      u.maxDistance.value = this.maxDistance;
      u.thickness.value = this.thickness;
      u.resolution.value.set(this.width, this.height);
      u.cameraProjectionMatrix.value.copy(this.camera.projectionMatrix);
      u.cameraInverseProjectionMatrix.value.copy(this.camera.projectionMatrixInverse);

      this.fsQuad.material = this.ssrMaterial;
      this.renderTo(renderer, this.ssrTarget);

      // Ayrık yatay/dikey yumuşatma (her geçiş bir önceki hedefi okur).
      this.blurTwoPass(
        renderer,
        this.ssrTarget.texture,
        this.blurA,
        this.blurB,
        this.width,
        this.height,
      );

      this.compositeMaterial.uniforms.tScene.value = readBuffer.texture;
      this.compositeMaterial.uniforms.tReflect.value = this.blurB.texture;
      this.compositeMaterial.uniforms.tMask.value = this.maskBlurB.texture;
      this.fsQuad.material = this.compositeMaterial;
      this.renderTo(renderer, this.renderToScreen ? null : writeBuffer);
    } finally {
      renderer.autoClear = prevAutoClear;
    }
  }

  renderTo(renderer, target) {
    renderer.setRenderTarget(target);
    this.fsQuad.render(renderer);
  }

  dispose() {
    this.ssrTarget.dispose();
    this.blurA.dispose();
    this.blurB.dispose();
    this.maskTarget.dispose();
    this.maskBlurA.dispose();
    this.maskBlurB.dispose();
    this.maskOccluderMaterial.dispose();
    this.maskMaterial.dispose();
    this.ssrMaterial.dispose();
    this.blurMaterial.dispose();
    this.compositeMaterial.dispose();
    this.fsQuad.dispose();
  }
}

SSRLitePass.markReflective = markReflective;
