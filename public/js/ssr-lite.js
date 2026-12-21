// Hafif ekran-uzayı yansıma geçişi. three.js örnek SSRPass'i sahneyi ayrıca
// üç kez (beauty/normal/metalness) yeniden çiziyor ve her karede tüm gölge
// haritalarını tekrar üretiyor; entegre GPU'larda bu 30 fps'yi ~8 fps'ye
// düşürüyordu. Bu geçiş, GTAOPass'in zaten ürettiği yarım çözünürlüklü normal
// ve derinlik tamponlarını girdi alır; sahne ek çizim yapılmaz. Yalnızca
// yarım çözünürlüklü bir yansıma geçişi, iki bulanıklaştırma ve tam
// çözünürlüklü tek bir birleştirme geçişi çalıştırır.
import * as THREE from '/vendor/three.module.js';
import { Pass, FullScreenQuad } from '/vendor/jsm/postprocessing/Pass.js';
import { SSRShader } from '/vendor/jsm/shaders/SSRShader.js';

const SSR_FRAG = SSRShader.fragmentShader.replace(
  'void main(){',
  'void main(){\n\t\t\tgl_FragColor = vec4( 0.0 );',
);

const BLUR_VERT = /* glsl */`
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
  }
`;

const BLUR_FRAG = /* glsl */`
  uniform sampler2D tDiffuse;
  uniform vec2 resolution;
  varying vec2 vUv;
  void main() {
    vec2 texel = 1.0 / resolution;
    vec4 c = texture2D( tDiffuse, vUv );
    vec4 cl = texture2D( tDiffuse, vUv + vec2( -texel.x, 0.0 ) );
    vec4 cr = texture2D( tDiffuse, vUv + vec2( texel.x, 0.0 ) );
    vec4 cb = texture2D( tDiffuse, vUv + vec2( 0.0, -texel.y ) );
    vec4 ct = texture2D( tDiffuse, vUv + vec2( 0.0, texel.y ) );
    float a = c.a * 0.2 + ( cl.a + cr.a + cb.a + ct.a ) * 0.2;
    if ( a < 0.0001 ) {
      gl_FragColor = vec4( 0.0 );
      return;
    }
    vec3 rgb = ( c.rgb * c.a + cl.rgb * cl.a + cr.rgb * cr.a + cb.rgb * cb.a + ct.rgb * ct.a ) / ( 5.0 * a );
    gl_FragColor = vec4( rgb, a );
  }
`;

const COMPOSITE_FRAG = /* glsl */`
  uniform sampler2D tScene;
  uniform sampler2D tReflect;
  uniform float intensity;
  varying vec2 vUv;
  void main() {
    vec4 scene = texture2D( tScene, vUv );
    vec4 refl = texture2D( tReflect, vUv );
    float a = clamp( refl.a * intensity, 0.0, 0.85 );
    gl_FragColor = vec4( mix( scene.rgb, refl.rgb, a ), scene.a );
  }
`;

export class SSRLitePass extends Pass {
  constructor({ camera, width, height, opacity = 0.55, maxDistance = 70, thickness = 0.03, intensity = 1.0 }) {
    super();
    this.camera = camera;
    this.width = Math.max(2, Math.floor(width * 0.5));
    this.height = Math.max(2, Math.floor(height * 0.5));
    this.needsSwap = true;
    this.opacity = opacity;
    this.maxDistance = maxDistance;
    this.thickness = thickness;

    const halfOpts = { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter };
    this.ssrTarget = new THREE.WebGLRenderTarget(this.width, this.height, halfOpts);
    this.blurA = new THREE.WebGLRenderTarget(this.width, this.height, halfOpts);
    this.blurB = new THREE.WebGLRenderTarget(this.width, this.height, halfOpts);
    // Yansıma hedefleri yarım çözünürlük; doğrusal süzme örneklemesi tam
    // çözünürlüklü birleştirmede yumuşak geçiş sağlar.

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

    this.blurMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        resolution: { value: new THREE.Vector2(this.width, this.height) },
      },
      vertexShader: BLUR_VERT,
      fragmentShader: BLUR_FRAG,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
    });

    this.compositeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tScene: { value: null },
        tReflect: { value: null },
        intensity: { value: intensity },
      },
      vertexShader: BLUR_VERT,
      fragmentShader: COMPOSITE_FRAG,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
    });

    this.fsQuad = new FullScreenQuad(null);
  }

  setSize(width, height) {
    this.width = Math.max(2, Math.floor(width * 0.5));
    this.height = Math.max(2, Math.floor(height * 0.5));
    this.ssrTarget.setSize(this.width, this.height);
    this.blurA.setSize(this.width, this.height);
    this.blurB.setSize(this.width, this.height);
    this.blurMaterial.uniforms.resolution.value.set(this.width, this.height);
    this.ssrMaterial.uniforms.resolution.value.set(this.width, this.height);
  }

  render(renderer, writeBuffer, readBuffer) {
    // Normal ve derinlik tamponları GTAO geçişinden gelir (aynı çözünürlük).
    const gtao = this.gtaoPass;
    if (!gtao || !gtao.normalRenderTarget || !gtao.normalRenderTarget.depthTexture) return;
    const normalTex = gtao.normalRenderTarget.texture;
    const depthTex = gtao.normalRenderTarget.depthTexture;
    const u = this.ssrMaterial.uniforms;

    u.tDiffuse.value = readBuffer.texture;
    u.tNormal.value = normalTex;
    u.tDepth.value = depthTex;
    u.tMetalness.value = normalTex;
    u.cameraNear.value = this.camera.near;
    u.cameraFar.value = this.camera.far;
    u.opacity.value = this.opacity;
    u.maxDistance.value = this.maxDistance;
    u.thickness.value = this.thickness;
    u.resolution.value.set(this.width, this.height);
    u.cameraProjectionMatrix.value.copy(this.camera.projectionMatrix);
    u.cameraInverseProjectionMatrix.value.copy(this.camera.projectionMatrixInverse);

    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    this.fsQuad.material = this.ssrMaterial;
    this.renderTo(renderer, this.ssrTarget);

    // İki geçişli yatay/dikey yumuşatma (yarım çözünürlük).
    this.fsQuad.material = this.blurMaterial;
    for (let i = 0; i < 2; i++) {
      this.blurMaterial.uniforms.tDiffuse.value = this.ssrTarget.texture;
      this.renderTo(renderer, this.blurA);
      this.blurMaterial.uniforms.tDiffuse.value = this.blurA.texture;
      this.renderTo(renderer, this.blurB);
    }

    this.compositeMaterial.uniforms.tScene.value = readBuffer.texture;
    this.compositeMaterial.uniforms.tReflect.value = this.blurB.texture;
    this.fsQuad.material = this.compositeMaterial;
    this.renderTo(renderer, this.renderToScreen ? null : writeBuffer);

    renderer.autoClear = prevAutoClear;
  }

  renderTo(renderer, target) {
    renderer.setRenderTarget(target);
    this.fsQuad.render(renderer);
  }

  dispose() {
    this.ssrTarget.dispose();
    this.blurA.dispose();
    this.blurB.dispose();
    this.ssrMaterial.dispose();
    this.blurMaterial.dispose();
    this.compositeMaterial.dispose();
    this.fsQuad.dispose();
  }
}
