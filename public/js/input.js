// Klavye, fare, dokunmatik ve pointer-lock yönetimi.
const GAME_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyE', 'KeyF', 'KeyR', 'KeyC', 'KeyM', 'KeyN', 'KeyT',
  'KeyV', 'KeyJ', 'KeyH', 'KeyQ',
  'Digit1', 'Digit2', 'Digit3', 'Digit4',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Space', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'Tab', 'Escape', 'Enter', 'F3',
]);

// Dokunmatik buton adı -> klavye kodu eşlemesi
const TOUCH_TO_KEY = {
  jump: 'Space',
  crouch: 'ControlLeft',
  vehicle: 'KeyE',
  reload: 'KeyR',
  sprint: 'ShiftLeft',
  view: 'KeyV',
  interact: 'KeyF',
};

export class Input {
  constructor(canvas) {
    this.canvas = canvas;
    this.keys = new Set();
    this.justPressed = new Set();
    this.touchKeys = new Set();
    this.mouseDX = 0;
    this.mouseDY = 0;
    this.wheelDelta = 0;
    this.left = false;
    this.right = false;
    this.leftJust = false;
    this.locked = false;
    this.ignoreLookUntil = 0;
    // Pointer lock alınamadığında (tarayıcı reddi / dokunmatik) fare-dokunmatik
    // bakışını yine de çalıştırır. Oyunu duraklatma anlamına gelmez.
    this.fallbackLook = false;
    this.touchMode = false;
    this.touchMoveX = 0;
    this.touchMoveY = 0;
    this.lockListeners = [];
    this.enabled = false;
    this.chatOpen = false;

    document.addEventListener('keydown', (e) => {
      // Sohbet açıkken tuşlar metin kutusuna gider, oyun girdisi sayılmaz.
      if (this.chatOpen) return;
      if (GAME_KEYS.has(e.code) && this.enabled) e.preventDefault();
      if (!e.repeat) this.justPressed.add(e.code);
      this.keys.add(e.code);
    });

    document.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
    });

    document.addEventListener('mousemove', (e) => {
      if (!this.locked && !this.fallbackLook) return;
      if (this.fallbackLook && !this.locked && !this.enabled) return;
      if (performance.now() < this.ignoreLookUntil) return;
      // Tarayıcı pointer-lock sıçramalarını kırp (+35° gökyüzüne fırlamayı önler).
      const dx = Math.max(-140, Math.min(140, e.movementX || 0));
      const dy = Math.max(-140, Math.min(140, e.movementY || 0));
      this.mouseDX += dx;
      this.mouseDY += dy;
    });

    document.addEventListener('mousedown', (e) => {
      if ((!this.locked && !this.fallbackLook) || !this.enabled) return;
      if (this.fallbackLook && !this.locked) {
        // Arayüz düğmelerine tıklamalar oyun ateşi sayılmasın.
        if (e.target !== this.canvas) return;
      }
      if (e.button === 0) {
        this.left = true;
        this.leftJust = true;
      }
      if (e.button === 2) this.right = true;
    });

    document.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.left = false;
      if (e.button === 2) this.right = false;
    });

    document.addEventListener('wheel', (e) => {
      if ((!this.locked && !this.fallbackLook) || !this.enabled || this.chatOpen) return;
      if (Math.abs(e.deltaY) > 0) {
        this.wheelDelta += e.deltaY > 0 ? 1 : -1;
      }
    }, { passive: true });

    document.addEventListener('contextmenu', (e) => e.preventDefault());

    document.addEventListener('pointerlockchange', () => {
      const locked = document.pointerLockElement === this.canvas;
      if (locked === this.locked) return;
      this.locked = locked;
      if (locked) {
        this.fallbackLook = false;
        // Pointer lock geçişinde tarayıcının gönderdiği ilk büyük fare sıçramasını yoksay.
        this.ignoreLookUntil = performance.now() + 90;
        this.mouseDX = 0;
        this.mouseDY = 0;
      }
      if (!locked) {
        this.left = false;
        this.right = false;
      }
      for (const fn of this.lockListeners) fn(this.locked);
    });

    window.addEventListener('blur', () => {
      this.keys.clear();
      this.touchKeys.clear();
      this.left = false;
      this.right = false;
      this.touchMoveX = 0;
      this.touchMoveY = 0;
      for (const k of Object.values(TOUCH_TO_KEY)) this.touchKeys.delete(k);
    });
  }

  onLockChange(fn) {
    this.lockListeners.push(fn);
  }

  setFallbackLook(on) {
    this.fallbackLook = !!on;
  }

  setTouchMode(on) {
    this.touchMode = !!on;
    if (on) this.fallbackLook = true;
  }

  setTouchMove(x, y) {
    this.touchMoveX = Math.max(-1, Math.min(1, x));
    this.touchMoveY = Math.max(-1, Math.min(1, y));
  }

  addLook(dx, dy) {
    this.mouseDX += dx;
    this.mouseDY += dy;
  }

  // ad: 'fire' | 'aim' | TOUCH_TO_KEY anahtarları ('jump', 'crouch', ...)
  setTouchButton(name, down) {
    if (name === 'fire') {
      if (down) {
        if (!this.left) this.leftJust = true;
        this.left = true;
      } else {
        this.left = false;
      }
      return;
    }
    if (name === 'aim') {
      this.right = !!down;
      return;
    }
    const code = TOUCH_TO_KEY[name];
    if (!code) return;
    if (down) {
      if (!this.touchKeys.has(code)) this.justPressed.add(code);
      this.touchKeys.add(code);
    } else {
      this.touchKeys.delete(code);
    }
  }

  lock() {
    if (this.locked || this.touchMode) return;
    try {
      const p = this.canvas.requestPointerLock();
      if (p && p.catch) p.catch(() => {});
    } catch {
      // tarayıcı reddetti
    }
  }

  unlock(force = false) {
    if (this.touchMode && !force) return;
    if (document.pointerLockElement) document.exitPointerLock();
  }

  down(code) {
    return this.keys.has(code) || this.touchKeys.has(code);
  }

  pressed(code) {
    return this.justPressed.has(code);
  }

  consumeMouse() {
    const dx = this.mouseDX;
    const dy = this.mouseDY;
    this.mouseDX = 0;
    this.mouseDY = 0;
    return { dx, dy };
  }

  consumeWheel() {
    const w = this.wheelDelta;
    this.wheelDelta = 0;
    return w;
  }

  endFrame() {
    this.justPressed.clear();
    this.leftJust = false;
    this.wheelDelta = 0;
  }

  reset() {
    this.keys.clear();
    this.touchKeys.clear();
    this.justPressed.clear();
    this.left = false;
    this.right = false;
    this.mouseDX = 0;
    this.mouseDY = 0;
    this.wheelDelta = 0;
    this.touchMoveX = 0;
    this.touchMoveY = 0;
  }
}
