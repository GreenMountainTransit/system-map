// GMT 3D bus layer: draws the 3D buses (and the stop-view sign) with three.js in one Mapbox "custom" layer.
//
// Why not Mapbox's own "model" layers? Those draw each model out of map tiles, so whenever the tiles are swapped
// (zooming in or out, panning, new bus positions, a basemap change) a bus can blink out for a moment. This layer
// keeps every model in memory and draws it from a plain position on every frame -- no tiles -- so a bus never
// disappears, and it glides smoothly at the screen's full frame rate.
//
//   await GMTBusLayer.init(map)                      -> true if three.js loaded (false: the page uses Mapbox models)
//   await GMTBusLayer.model("key", glbUrl)           -> load a model once (from GMTBus3D.build); reuse it by key
//   GMTBusLayer.place("bus-12", "key", [lon, lat], heading, { scale, shadow })   -> add or move one object
//   GMTBusLayer.remove("bus-12") / removeWhere((id) => ...) / setLight("day" | "dawn" | "dusk" | "night")
//
// three.js (MIT license) lives in vendor/three/ and is loaded only when someone turns on the 3D view.
(function () {
  const LAYER = "gmt-3d-buses", VENDOR = "vendor/three/";
  const state = { status: "idle", ready: null }; // idle | loading | ok | failed
  let map = null, renderer = null, scene = null, camera = null, hemi = null, sun = null, shadowTex = null;
  const protos = new Map(); // key -> { promise, obj (when loaded), size: {len, wid} }
  const objs = new Map();   // id  -> { group, key, c, shadow }
  let mA, mB, sV; // reused each frame

  const script = (src) => new Promise((res, rej) => {
    const s = document.createElement("script"); s.src = src; s.async = false;
    s.onload = res; s.onerror = () => rej(new Error("could not load " + src)); document.head.appendChild(s);
  });

  function init(m) {
    map = m;
    if (state.ready) return state.ready;
    state.status = "loading";
    state.ready = (async () => {
      try {
        if (!globalThis.THREE) await script(VENDOR + "three.min.js");
        if (!THREE.GLTFLoader) await script(VENDOR + "GLTFLoader.js");
        scene = new THREE.Scene();
        camera = new THREE.Camera();
        hemi = new THREE.HemisphereLight(0xffffff, 0x8d8d86, 0.8); hemi.position.set(0, 0, 1); scene.add(hemi); // Z is up
        sun = new THREE.DirectionalLight(0xffffff, 0.6); sun.position.set(-0.5, -1, 1.6); scene.add(sun);
        mA = new THREE.Matrix4(); mB = new THREE.Matrix4(); sV = new THREE.Vector3();
        shadowTex = softShadow();
        state.status = "ok"; attach();
        return true;
      } catch (e) {
        console.warn("GMT 3D layer: three.js unavailable, using Mapbox models instead.", e);
        state.status = "failed"; return false;
      }
    })();
    return state.ready;
  }

  // A soft oval shadow under each bus (Mapbox's shadows don't fall from custom layers, so we draw our own).
  function softShadow() {
    const c = document.createElement("canvas"); c.width = c.height = 128;
    const g = c.getContext("2d"), grad = g.createRadialGradient(64, 64, 8, 64, 64, 64);
    grad.addColorStop(0, "rgba(0,0,0,0.42)"); grad.addColorStop(0.6, "rgba(0,0,0,0.22)"); grad.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
    const t = new THREE.CanvasTexture(c); return t;
  }

  // The custom layer itself. Mapbox removes all layers when the basemap changes, so the page calls attach() again
  // after every style load (it's safe to call any time).
  const layer = {
    id: LAYER, type: "custom", renderingMode: "3d",
    onAdd(m, gl) {
      if (!renderer) { // one renderer for the life of the page: the map keeps the same WebGL context across basemaps
        renderer = new THREE.WebGLRenderer({ canvas: m.getCanvas(), context: gl, antialias: true });
        renderer.autoClear = false;
        renderer.outputEncoding = THREE.sRGBEncoding;
      }
    },
    render(gl, matrix) {
      if (!objs.size) return;
      // Draw around a local origin at the map's center, in meters (east, north, up). Doing the big numbers in
      // double precision here, not on the graphics card, keeps the buses rock-steady even fully zoomed in.
      const o = mapboxgl.MercatorCoordinate.fromLngLat(map.getCenter(), 0), u = o.meterInMercatorCoordinateUnits();
      for (const ob of objs.values()) {
        const p = mapboxgl.MercatorCoordinate.fromLngLat(ob.c, 0);
        ob.group.position.set((p.x - o.x) / u, -(p.y - o.y) / u, 0);
      }
      camera.projectionMatrix.fromArray(matrix).multiply(mA.makeTranslation(o.x, o.y, o.z)).multiply(mB.makeScale(u, -u, u));
      renderer.resetState();
      renderer.render(scene, camera);
    },
  };
  function attach() {
    if (state.status !== "ok" || !map || map.getLayer(LAYER)) return;
    try {
      const standard = (map.getStyle()?.imports || []).length > 0; // slots exist only in the Standard (Map) basemap
      map.addLayer(standard ? { ...layer, slot: "top" } : layer);
    } catch (e) { /* style not ready yet; the page calls attach() again when it is */ }
  }

  // Load a model (a glTF/GLB URL, e.g. from GMTBus3D.build) once under a key.
  function model(key, url) {
    let p = protos.get(key);
    if (p) return p.promise;
    p = { obj: null, size: null };
    p.promise = fetch(url).then((r) => r.arrayBuffer()).then((buf) => new Promise((res, rej) => new THREE.GLTFLoader().parse(buf, "", (g) => {
      const obj = g.scene;
      obj.traverse((n) => { if (n.isMesh) n.frustumCulled = false; }); // never culled by mistake: always drawn
      const box = new THREE.Box3().setFromObject(obj), s = box.getSize(sV);
      p.obj = obj; p.size = { len: s.x, wid: s.z }; res(obj);
    }, rej)));
    protos.set(key, p);
    p.promise.catch(() => protos.delete(key));
    return p.promise;
  }
  const hasModel = (key) => !!protos.get(key)?.obj;

  // Add or move one object. heading: compass degrees the model's front (+X in the file) should face.
  // Returns false if that model isn't loaded yet (nothing changes, so whatever was showing stays).
  function place(id, key, c, heading, opt = {}) {
    const p = protos.get(key); if (!p?.obj) return false;
    let ob = objs.get(id);
    if (!ob) { ob = { group: new THREE.Group(), inner: null, key: null, shadowMesh: null, c }; scene.add(ob.group); objs.set(id, ob); }
    if (ob.key !== key) { // a new object, or a new look (night, doors open): swapped in place in the same frame
      if (ob.inner) ob.group.remove(ob.inner);
      const s = opt.scale || 1;
      ob.inner = p.obj.clone(); ob.inner.rotation.x = Math.PI / 2; ob.inner.scale.set(s, s, s); // glTF is Y-up; the map is Z-up
      ob.group.add(ob.inner); ob.key = key;
      if (opt.shadow && !ob.shadowMesh) {
        const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false }));
        m.scale.set(p.size.len * s * 1.12, p.size.wid * s * 1.9, 1); m.position.z = 0.06; m.renderOrder = -1; m.frustumCulled = false;
        ob.group.add(m); ob.shadowMesh = m;
      }
    }
    ob.c = c;
    ob.group.rotation.z = ((90 - heading) * Math.PI) / 180;
    map.triggerRepaint();
    return true;
  }
  function remove(id) {
    const ob = objs.get(id); if (!ob) return;
    scene.remove(ob.group); objs.delete(id);
    if (ob.shadowMesh) { ob.shadowMesh.geometry.dispose(); ob.shadowMesh.material.dispose(); }
    map?.triggerRepaint();
  }
  const removeWhere = (fn) => { for (const id of [...objs.keys()]) if (fn(id)) remove(id); };
  const has = (id) => objs.has(id);

  // Forget a model (frees its memory); anything still using it is removed first.
  function forget(key) {
    removeWhere((id) => objs.get(id)?.key === key);
    const p = protos.get(key); protos.delete(key);
    p?.obj?.traverse((n) => {
      if (!n.isMesh) return;
      n.geometry.dispose();
      for (const mt of [].concat(n.material)) { for (const k of ["map", "emissiveMap"]) mt[k]?.dispose(); mt.dispose(); }
    });
  }

  // Match the basemap's light: bright by day, warm at dawn and dusk, dim at night (lit windows and signs glow).
  function setLight(preset) {
    if (state.status !== "ok") return;
    const L = { day: [0xffffff, 0x8d8d86, 0.8, 0xffffff, 0.6], dawn: [0xffe2c8, 0x6f6a66, 0.55, 0xffb37a, 0.5],
      dusk: [0xffd8c0, 0x5f5a60, 0.5, 0xff9e6a, 0.42], night: [0x9fb2d8, 0x2a2f3a, 0.32, 0x8fa6d8, 0.1] }[preset] || null;
    if (!L) return;
    hemi.color.setHex(L[0]); hemi.groundColor.setHex(L[1]); hemi.intensity = L[2]; sun.color.setHex(L[3]); sun.intensity = L[4];
    map?.triggerRepaint();
  }

  globalThis.GMTBusLayer = {
    init, attach, model, hasModel, place, remove, removeWhere, has, forget, setLight, LAYER,
    get ok() { return state.status === "ok"; }, get status() { return state.status; }, whenReady: () => state.ready || Promise.resolve(false),
  };
})();
