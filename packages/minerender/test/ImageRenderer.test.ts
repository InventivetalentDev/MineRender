import test, { ExecutionContext } from "ava";
import { BoxGeometry, BufferGeometry, Group, InstancedMesh, LineBasicMaterial, LineSegments, Matrix4, Mesh, MeshBasicMaterial, OrthographicCamera,
    PlaneGeometry, PerspectiveCamera, Vector3 } from "three";
import { AssetKey } from "../src/assets/AssetKey";
import { Caching } from "../src/cache/Caching";
import { ImageRenderer, type ImageOptions } from "../src/export/ImageRenderer";
import { MineRenderScene } from "../src/renderer/MineRenderScene";
import { Renderer } from "../src/renderer/Renderer";
import { SceneObject } from "../src/renderer/SceneObject";
import { shutdown } from "../src/shutdown";
import { yieldToEventLoop } from "../src/util/util";

const front = { direction: [0, 0, 1] } satisfies ImageOptions;
const size = { size: [32, 32] } satisfies ImageOptions;
const blank = async () => {};
const slot = (x = 0) => [{ item: "minecraft:item/stone", position: [x, 0] as [number, number], context: { count: 0 } }];
const png = () => new Blob([], { type: "image/png" });

function gate<T = void>() {
    let release!: (value: T) => void;
    const promise = new Promise<T>(resolve => { release = resolve; });
    return { release, promise };
}

function fixture(t: ExecutionContext) {
    const scene = new MineRenderScene(), camera = new OrthographicCamera();
    const resizes: number[][] = [], draws: { scratch: MineRenderScene; frustum: number[]; position: number[]; immediate?: boolean }[] = [];
    const settings = { lost: false, limited: false, disposals: 0, encode: async () => png() };
    const context = { drawingBufferWidth: 1, drawingBufferHeight: 1, isContextLost: () => settings.lost };
    const target = {
        scene, camera, controls: undefined,
        renderer: { getPixelRatio: () => 1, getContext: () => context, properties: { get: () => ({}) }, capabilities: { maxTextureSize: 4096 } },
        resize(width: number, height: number) {
            resizes.push([width, height]);
            if (settings.limited) return;
            context.drawingBufferWidth = width;
            context.drawingBufferHeight = height;
            camera.left = camera.right = camera.top = camera.bottom = 0;
        },
        toBlob(_trim?: boolean, _mime?: string, _quality?: number, immediate?: boolean) {
            const scratch = scene.children[0] as MineRenderScene;
            draws.push({ scratch, frustum: [camera.left, camera.right, camera.bottom, camera.top, camera.near, camera.far],
                position: camera.position.toArray(), immediate });
            return settings.encode();
        },
        dispose() { settings.disposals++; }
    };
    const images = new ImageRenderer(target as unknown as Renderer);
    t.teardown(() => images.dispose());
    return { images, target, settings, resizes, draws };
}

function stubGui(t: ExecutionContext, before: (layers: Parameters<MineRenderScene["addGui"]>[0]) => void | Promise<void>) {
    const original = MineRenderScene.prototype.addGui;
    MineRenderScene.prototype.addGui = async function (...args) {
        await before(args[0]);
        return original.apply(this, args);
    };
    t.teardown(() => { MineRenderScene.prototype.addGui = original; });
}

test.after.always(() => shutdown());

test("size, scale and frame fit the visible content and retain its depth", async t => {
    const { images, draws, resizes } = fixture(t);
    const geometry = new BoxGeometry(4, 2, 6), material = new MeshBasicMaterial();
    const content = async (scene: MineRenderScene) => {
        const mesh = new Mesh(geometry, material);
        mesh.position.set(3, -2, 10);
        scene.add(mesh);
    };
    t.teardown(() => { geometry.dispose(); material.dispose(); });
    const sized = await images.render(content, { ...front, size: [20.4, 20.2] });
    t.deepEqual([sized.width, sized.height], [20, 20]);
    t.deepEqual(draws[0].frustum, [1, 5, -4, 0, 0, 8]);
    t.deepEqual(draws[0].position, [0, 0, 14]);
    const scaled = await images.render(content, { ...front, scale: 3 });
    t.deepEqual([scaled.width, scaled.height], [12, 6]);
    t.deepEqual(draws[1].frustum, [1, 5, -3, -1, 0, 8]);
    await images.render(content, { ...front, size: [12, 6], scale: 6 });
    t.deepEqual(draws[2].frustum, [2, 4, -2.5, -1.5, 0, 8]);
    await images.render(content, { ...front, size: [12, 6], frame: [2, 4, 8, 4] });
    t.deepEqual(draws[3].frustum, [2, 10, -8, -4, 0, 8]);
    t.deepEqual(resizes, [[20, 20], [12, 6]]);
});

test("fits projected vertices with a side view, a rotated part, and hidden geometry", async t => {
    const { images, draws } = fixture(t);
    const rectangle = new PlaneGeometry(4, 2), material = new MeshBasicMaterial();
    t.teardown(() => { rectangle.dispose(); material.dispose(); });
    const result = await images.render(async scene => {
        const mesh = new Mesh(rectangle, material), hidden = mesh.clone();
        mesh.rotation.y = Math.PI / 4;
        hidden.position.x = 100;
        hidden.visible = false;
        scene.add(mesh, hidden);
    }, { scale: 5, direction: [1, 0, -1] });
    t.deepEqual([result.width, result.height], [1, 10]);
    t.true(Math.abs(draws[0].frustum[0] + 0.1) < 1e-10);
    t.true(Math.abs(draws[0].frustum[5] - 6) < 1e-10);
});

test("fits each live instance and skips freed slots", async t => {
    const { images, draws } = fixture(t);
    const geometry = new BoxGeometry(2, 2, 2), material = new MeshBasicMaterial();
    const mesh = new InstancedMesh(geometry, material, 3);
    mesh.setMatrixAt(0, new Matrix4().makeTranslation(-4, 0, 0));
    mesh.setMatrixAt(1, new Matrix4().makeTranslation(3, 0, 0));
    mesh.setMatrixAt(2, new Matrix4().makeScale(0, 0, 0).setPosition(100, 100, 100));
    t.teardown(() => { mesh.dispose(); geometry.dispose(); material.dispose(); });
    const image = await images.render(async scene => { scene.add(mesh); }, { ...front, scale: 1 });
    t.deepEqual([image.width, image.height], [9, 2]);
    t.deepEqual(draws[0].frustum, [-5, 4, -1, 1, 0, 4]);
});

test("fits only the parts of meshes and lines that are drawn", async t => {
    const { images } = fixture(t);
    const material = new MeshBasicMaterial(), hidden = new MeshBasicMaterial({ visible: false }), stroke = new LineBasicMaterial();
    // The first three indices draw a triangle of 4×3 units. The others reach x = 100.
    const triangles = new BufferGeometry().setFromPoints([[0, 0], [4, 0], [4, 3], [100, 0]].map(([x, y]) => new Vector3(x, y)));
    triangles.setIndex([0, 1, 2, 0, 3, 2]);
    const grouped = triangles.clone(), limited = triangles.clone();
    grouped.addGroup(0, 3, 0);
    grouped.addGroup(3, 3, 1);
    limited.setDrawRange(0, 3);
    t.teardown(() => [material, hidden, stroke, triangles, grouped, limited].forEach(resource => resource.dispose()));
    const fit = async (...objects: (Mesh | LineSegments)[]) => {
        const { width, height } = await images.render(async scene => { scene.add(...objects); }, { ...front, scale: 1 });
        return [width, height];
    };

    t.deepEqual(await fit(new Mesh(triangles, material)), [100, 3]);
    const otherLayer = new Mesh(triangles, material);
    otherLayer.layers.set(1);
    t.deepEqual(await fit(new Mesh(limited, material), new Mesh(triangles, hidden), otherLayer), [4, 3]);
    t.deepEqual(await fit(new Mesh(grouped, [material, hidden])), [4, 3]);
    t.deepEqual(await fit(new LineSegments(triangles, stroke)), [100, 3]);
    t.deepEqual(await fit(new LineSegments(limited, stroke)), [4, 3]);
});

test("GUI layers and definitions use slot bounds even without a mesh", async t => {
    const { images, draws } = fixture(t);
    const layers = slot(6);
    t.like(await images.render(layers, { scale: 1.1 }), { width: 18, height: 18 });
    t.like(await images.render(layers, { scale: 1.06250001 }), { width: 17, height: 17 });
    t.like(await images.render({ type: "gui", layers }, { scale: 1 }), { width: 16, height: 16 });
    t.deepEqual(draws[2].frustum, [6, 22, -16, 0, 0, 2]);
    await t.throwsAsync(images.render({ type: "gui", layers: [], scale: [NaN, 1, 1] }, size), { message: /finite number/ });
});

test.serial("limits loads to eight and starts waiting jobs by priority, then in request order", async t => {
    const { images } = fixture(t);
    const occupied = gate(), started: number[] = [];
    const running = Array.from({ length: 8 }, () => images.render(() => occupied.promise, { ...size, priority: 5 }));
    stubGui(t, layers => { started.push(layers[0].position![0]); });
    const waiting = [images.render(slot(0), size), images.render(slot(1), { ...size, priority: 2 }),
        images.render(slot(2), { ...size, priority: 2 }), images.render(slot(3), size),
        images.render(slot(3), { ...size, priority: 3 }), images.render(slot(4), { ...size, priority: 5 })];
    t.deepEqual(started, []);
    occupied.release();
    await Promise.all([...running, ...waiting]);
    t.deepEqual(started, [4, 3, 1, 2, 0]);
});

test.serial("a higher priority starts while lower ones fill the limit, up to sixteen loads", async t => {
    const { images } = fixture(t);
    const lower = gate(), higher = gate(), started: number[] = [];
    stubGui(t, layers => {
        const [x] = layers[0].position!;
        started.push(x);
        return (x < 10 ? lower : higher).promise;
    });
    const request = (from: number, count: number, priority: number) =>
        Array.from({ length: count }, (_, index) => images.render(slot(from + index), { ...size, priority }));
    const low = request(0, 9, 0);
    t.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7]);
    const raised = images.render(slot(8), { ...size, priority: 1 });
    t.deepEqual(started.slice(8), [8]);
    const high = request(10, 8, 2);
    t.deepEqual(started.slice(9), [10, 11, 12, 13, 14, 15, 16]);
    higher.release();
    await Promise.all(high);
    t.is(started.length, 17);
    lower.release();
    await Promise.all([...low, raised]);
});

test.serial("draws loaded images by priority and encodes those ahead of lower ones immediately", async t => {
    const { images, draws } = fixture(t);
    const load = gate(), layers = [0, 1, 2, 3].map(slot), drawn: number[] = [];
    stubGui(t, () => load.promise);
    const priorities = [0, 1, 0, 2];
    const results = layers.map((content, index) => images.render(content, { ...size, priority: priorities[index] })
        .then(() => drawn.push(index)));
    // A second request raises the priority of an image that is already loading.
    results.push(images.render(layers[2], { ...size, priority: 3 }).then(() => 0));
    load.release();
    await Promise.all(results);
    t.deepEqual(drawn, [2, 3, 1, 0]);
    t.deepEqual(draws.map(({ immediate }) => immediate), [true, true, true, false]);
});

test.serial("equal requests share a load and one caller can abort independently", async t => {
    const { images, draws } = fixture(t);
    const load = gate(), controller = new AbortController();
    let loads = 0;
    stubGui(t, () => { loads++; return load.promise; });
    const first = images.render(slot(), { size: [31.9, 32], signal: controller.signal });
    const second = images.render(slot(), { ...size, ...front, priority: 3 });
    const cancelled = t.throwsAsync(first, { name: "AbortError" });
    controller.abort();
    await cancelled;
    t.is(loads, 1);
    load.release();
    const image = await second;
    t.true(Object.isFrozen(image));
    t.is(await images.render(slot(), size), image);
    t.is(draws.length, 1);
});

test.serial("a request keeps its content when the caller changes it, and property order doesn't matter", async t => {
    const { images, draws } = fixture(t);
    const load = gate(), controller = new AbortController(), items: unknown[] = [];
    stubGui(t, layers => { items.push((layers[0] as { item: unknown }).item); return load.promise; });
    const layer = (width: number) => ({ item: AssetKey.parse("models", "minecraft:item/stone"), size: [width, 8] as [number, number], context: { count: 0 } });
    const edited = [layer(8)];
    const first = t.throwsAsync(images.render(edited, { scale: 1, signal: controller.signal }), { name: "AbortError" });
    const second = images.render([layer(8)], { scale: 1 });
    controller.abort();
    edited[0].size[0] = 29;
    load.release();
    await first;
    const image = await second;
    t.like(image, { width: 8, height: 8 });
    t.deepEqual(items, [layer(8).item]);
    t.true(items[0] instanceof AssetKey);
    const { item, size, context } = layer(8);
    t.is(await images.render([{ context, size, item }], { scale: 1 }), image);
    t.like(await images.render(edited, { scale: 1 }), { width: 29, height: 8 });
    t.is(draws.length, 2);
});

test.serial("dropping the last caller evicts a loading job immediately and skips its draw", async t => {
    const { images, draws } = fixture(t);
    const firstLoad = gate(), replacementLoad = gate();
    let loads = 0;
    stubGui(t, () => (++loads === 1 ? firstLoad : replacementLoad).promise);
    const first = new AbortController(), second = new AbortController();
    const callers = [first, second].map(({ signal }) => t.throwsAsync(images.render(slot(), { ...size, signal }), { name: "AbortError" }));
    first.abort();
    second.abort();
    const replacement = images.render(slot(), size);
    t.is(loads, 2);
    firstLoad.release();
    await Promise.all(callers);
    await yieldToEventLoop();
    t.is(draws.length, 0);
    replacementLoad.release();
    await replacement;
    t.is(draws.length, 1);
});

test("a request aborted before it starts never loads", async t => {
    const { images } = fixture(t);
    const controller = new AbortController(), active = gate();
    let starts = 0;
    const content = async () => { starts++; };
    const running = Array.from({ length: 8 }, () => images.render(() => active.promise, size));
    const waiting = t.throwsAsync(images.render(content, { ...size, signal: controller.signal }), { name: "AbortError" });
    controller.abort();
    await waiting;
    await t.throwsAsync(images.render(content, { ...size, signal: controller.signal }), { name: "AbortError" });
    active.release();
    await Promise.all(running);
    t.is(starts, 0);
});

test.serial("a failed load is removed before rejection so the next request can retry", async t => {
    const { images, draws } = fixture(t);
    let loads = 0;
    stubGui(t, () => { if (++loads === 1) throw new Error("load failed"); });
    await t.throwsAsync(images.render(slot(), size), { message: "load failed" });
    await images.render(slot(), size);
    t.is(loads, 2);
    t.is(draws.length, 1);
});

test("a callback that rejects disposes scene objects it already added", async t => {
    const { images, draws } = fixture(t);
    let disposals = 0, scratch: MineRenderScene | undefined;
    class Tracked extends SceneObject {
        dispose() { disposals++; super.dispose(); }
    }
    await t.throwsAsync(images.render(async scene => {
        scratch = scene;
        const group = new Group();
        group.add(new Tracked());
        scene.add(group);
        throw new Error("callback failed");
    }, size), { message: "callback failed" });
    t.is(disposals, 1);
    t.is(scratch?.children.length, 0);
    t.is(draws.length, 0);
});

for (const attached of [false, true]) {
    test(`a returned scene object is disposed once, ${attached ? "after the objects inside it" : "even outside the scene"}`, async t => {
        const { images } = fixture(t);
        const disposals: string[] = [];
        class Tracked extends SceneObject {
            dispose() { disposals.push(this.name); super.dispose(); }
        }
        await images.render(async scene => {
            const outer = new Tracked(), inner = new Tracked();
            outer.name = "outer";
            inner.name = "inner";
            outer.add(new Group().add(inner));
            if (attached) scene.add(outer);
            return outer;
        }, size);
        t.deepEqual(disposals, attached ? ["inner", "outer"] : ["outer"]);
    });
}

for (const fails of [false, true]) {
    test.serial(`a cache clear during a ${fails ? "failed" : "successful"} load reloads before drawing`, async t => {
        const { images, draws } = fixture(t);
        const load = gate();
        let loads = 0;
        stubGui(t, async () => {
            if (++loads !== 1) return;
            await load.promise;
            if (fails) throw new Error("old assets");
        });
        const pending = images.render(slot(), size);
        Caching.clear();
        load.release();
        const image = await pending;
        t.is(loads, 2);
        t.is(draws.length, 1);
        t.is(await images.render(slot(), size), image);
        Caching.clear();
        t.not(await images.render(slot(), size), image);
        t.is(loads, 3);
        t.is(draws.length, 2);
    });
}

test.serial("an encoder failure reloads the image only if the caches were cleared in the meantime", async t => {
    const { images, settings, draws } = fixture(t);
    const encodings = [gate<Blob>(), gate<Blob>()];
    const encodingStarted = gate();
    settings.encode = () => {
        encodingStarted.release();
        return encodings[draws.length - 1]?.promise ?? Promise.resolve(png());
    };
    const reloaded = images.render(blank, size);
    await encodingStarted.promise;
    Caching.clear();
    encodings[0].release(Promise.reject(new Error("old encoder failure")) as never);
    encodings[1].release(png());
    t.like(await reloaded, { width: 32, height: 32 });
    t.is(draws.length, 2);
    settings.encode = async () => { throw new Error("encoder failed"); };
    await t.throwsAsync(images.render(blank, size), { message: "encoder failed" });
});

test("a context lost before or during the draw rejects and leaves the image uncached", async t => {
    const { images, settings, draws } = fixture(t);
    settings.lost = true;
    await t.throwsAsync(images.render(slot(), size), { message: /context lost/ });
    t.is(draws.length, 0);
    settings.lost = false;
    settings.encode = async () => { settings.lost = true; throw new Error("encoder failed"); };
    await t.throwsAsync(images.render(slot(), size), { message: /context lost/ });
    settings.lost = false;
    settings.encode = async () => png();
    await images.render(slot(), size);
    t.is(draws.length, 2);
});

test("each draw gets its own task and detaches and disposes content before encoding completes", async t => {
    const { images, target, settings, draws } = fixture(t);
    const blob = gate<Blob>(), secondDraw = gate();
    const events: string[] = [];
    const content = async () => ({ dispose: () => { events.push("dispose"); } });
    settings.encode = () => {
        events.push("draw");
        if (draws.length === 1) {
            void yieldToEventLoop().then(() => events.push("task"));
            return blob.promise;
        }
        secondDraw.release();
        return Promise.resolve(png());
    };
    const results = [images.render(content, size), images.render(content, size)];
    await secondDraw.promise;
    t.deepEqual(events, ["draw", "dispose", "task", "draw", "dispose"]);
    t.true(draws.every(({ scratch }) => !scratch.parent && scratch.children.length === 0));
    t.is(target.scene.children.length, 0);
    blob.release(png());
    await Promise.all(results);
});

test("disposal rejects running and waiting jobs and leaves a supplied renderer alive", async t => {
    const { images, settings, draws } = fixture(t);
    const active = gate(), cleaned = gate();
    let loads = 0;
    const calls = Array.from({ length: 9 }, () => t.throwsAsync(images.render(async () => {
        loads++;
        await active.promise;
        return { dispose: () => cleaned.release() };
    }, size), { message: /disposed/ }));
    images.dispose();
    images.dispose();
    await Promise.all(calls);
    await t.throwsAsync(images.render(blank, size), { message: /disposed/ });
    t.is(loads, 8);
    t.is(settings.disposals, 0);
    active.release();
    await cleaned.promise;
    t.is(draws.length, 0);
});

test.serial("disposal releases an owned renderer once", t => {
    const createRenderer = Renderer.prototype["createRenderer"];
    t.teardown(() => { Renderer.prototype["createRenderer"] = createRenderer; });
    let disposed = 0;
    Renderer.prototype["createRenderer"] = () => ({
        getPixelRatio: () => 1, setAnimationLoop() {}, domElement: { remove() {} },
        dispose() { disposed++; }, forceContextLoss() {}
    }) as unknown as Renderer["renderer"];
    const images = new ImageRenderer();
    images.dispose();
    images.dispose();
    t.is(disposed, 1);
});

test("rejects invalid options, a scale without bounds, and an unsupported drawing buffer size", async t => {
    const { images, settings, resizes } = fixture(t);
    await t.throwsAsync(images.render(blank, {}), { message: /size or scale/ });
    await t.throwsAsync(images.render(blank, { size: [Infinity, 2] }), { message: /size/ });
    await t.throwsAsync(images.render(blank, { size: [0.1, 2] }), { message: /size/ });
    await t.throwsAsync(images.render(blank, { scale: -1 }), { message: /scale/ });
    await t.throwsAsync(images.render(blank, { ...size, frame: [0, 0, 0, 1] }), { message: /frame/ });
    await t.throwsAsync(images.render(blank, { ...size, frame: [NaN, 0, 1, 1] }), { message: /frame/ });
    await t.throwsAsync(images.render(blank, { ...size, direction: [0, 0, 0] }), { message: /direction/ });
    await t.throwsAsync(images.render(blank, { ...size, direction: [0, Infinity, 1] }), { message: /direction/ });
    await t.throwsAsync(images.render(blank, { scale: 1 }), { message: /bounds or a frame/ });
    t.like(await images.render(blank, { scale: 1, frame: [-2, 0, 4, 5] }), { width: 4, height: 5 });
    await t.throwsAsync(images.render(blank, { size: [4097, 8] }), { message: /4097×8.*4096/ });
    t.deepEqual(resizes, [[4, 5]]);
    settings.limited = true;
    await t.throwsAsync(images.render(blank, size), { message: /32×32.*4×5/ });
});

test("checks the supplied renderer camera, pixel ratio and controls", t => {
    const { target } = fixture(t);
    t.throws(() => new ImageRenderer({ ...target, camera: new PerspectiveCamera() } as unknown as Renderer), { message: /orthographic/ });
    t.throws(() => new ImageRenderer({ ...target, renderer: { getPixelRatio: () => 2 } } as unknown as Renderer), { message: /pixel ratio/ });
    t.throws(() => new ImageRenderer({ ...target, controls: {} } as unknown as Renderer), { message: /controls/ });
});
