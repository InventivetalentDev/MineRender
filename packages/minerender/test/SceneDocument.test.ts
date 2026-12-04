import { installMineRenderDataFixtures } from "./helpers/minerender-data";
import test, { ExecutionContext } from "ava";
import { Box3, Group, Matrix4, MeshBasicMaterial, Object3D } from "three";
import { AssetKey } from "../src/assets/AssetKey";
import { AssetLoader } from "../src/assets/AssetLoader";
import { BlockEntities } from "../src/assets/BlockEntities";
import { BlockStates } from "../src/assets/BlockStates";
import { Entities } from "../src/assets/Entities";
import { ItemModelContext, Models } from "../src/assets/Models";
import { Caching } from "../src/cache/Caching";
import { EntityObject } from "../src/entity/scene/EntityObject";
import type { EntityAnimation } from "../src/entity/EntityAnimation";
import type { EntityModel } from "../src/entity/EntityModel";
import { Materials } from "../src/Materials";
import { BlockObject } from "../src/model/block/scene/BlockObject";
import { ModelObject } from "../src/model/scene/ModelObject";
import { MineRenderScene } from "../src/renderer/MineRenderScene";
import { SceneDocument, SceneEntityDefinition, SceneObjectDefinition, SceneSkinDefinition } from "../src/scene/SceneDocument";
import { SceneDocumentLoader } from "../src/scene/SceneDocumentLoader";
import { SkinTextures } from "../src/skin/SkinTextures";
import { SkinObject } from "../src/skin/scene/SkinObject";
import { GuiObject } from "../src/gui/scene/GuiObject";
import type { GuiItemLayer } from "../src/gui/GuiLayer";

let restoreData: () => void;
test.before(() => { restoreData = installMineRenderDataFixtures(); });
test.after.always(() => restoreData());

function document(objects: SceneObjectDefinition[] = []): SceneDocument {
    return { format: "minerender-scene", version: 1, objects };
}

function stub<T extends object, K extends keyof T>(t: ExecutionContext, target: T, key: K, value: T[K]): void {
    const original = target[key];
    target[key] = value;
    t.teardown(() => { target[key] = original; });
}

function gate() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
}

test("scene documents round-trip portable options and copy the caller's data", t => {
    const input = document([
        { id: "player", type: "skin", skin: "data:image/png;base64,AA==", hiddenParts: ["hat", "leftSleeve", "rightEar"], options: { slim: true, ears: true, upsideDown: true }, pose: { head: [0.2, -0.4, 0], cape: [0, 0.3, 0] } },
        { id: "block", type: "block", asset: "minecraft:oak_stairs", state: { facing: "east" }, position: [16, 0, 0] },
        { id: "item", type: "item", asset: "minecraft:diamond", options: { tints: { 0: 0xff0000 } } },
        { id: "bundle", type: "item", asset: "minecraft:bundle", context: { displayContext: "none", count: 3, properties: { "minecraft:bundle/has_selected_item": true },
            components: { "minecraft:bundle_contents": [{ id: "minecraft:apple", count: 1 }] }, itemReferences: { "minecraft:bundle/selected_item": "minecraft:apple" } } },
        { id: "entity", type: "entity", asset: "minecraft:bat", layers: ["main"], animation: { name: "flying", paused: true, speed: 2 } },
        { id: "blend", type: "entity", asset: "minecraft:bat", animation: {
            clips: [{ name: "flying", weight: 0.25 }, { name: "looking" }], loop: false, time: 1, speed: 2, paused: true
        } },
        { id: "gui", type: "gui", layers: [{ text: [{ text: "Hello", color: 0xff0000 }], position: [0, 9] },
            { item: "minecraft:item/diamond" }, { item: "minecraft:leather_helmet", context: { components: { "minecraft:dyed_color": 0x3f76e4 } } }] }
    ]);
    input.camera = { position: [60, 40, 60], target: [0, 16, 0] };
    const parsed = SceneDocumentLoader.parse(JSON.stringify(input));
    t.deepEqual(parsed, input);
    const copy = SceneDocumentLoader.parse(input);
    copy.objects[1].position![0] = 64;
    t.is(input.objects[1].position![0], 16);
});

test("scene animations require one named clip or a nonempty blend with finite nonnegative weights", t => {
    const invalid: [unknown, RegExp][] = [
        [{}, /animation: expected exactly one/],
        [{ name: "walk", clips: [{ name: "walk" }] }, /animation: expected exactly one/],
        [{ clips: [{ name: "walk" }, { name: "walk", weight: 0 }] }, /animation.clips\[1\].name: duplicate clip "walk"/],
        [{ clips: [] }, /animation.clips: expected at least one clip/],
        [{ clips: "walk" }, /animation.clips: expected an array/],
        [{ clips: [{}] }, /animation.clips\[0\].name: required/],
        [{ clips: [{ name: " " }] }, /animation.clips\[0\].name/],
        [{ clips: [{ name: "walk", speed: 2 }] }, /animation.clips\[0\].speed: unsupported/],
        [{ clips: [{ name: "walk" }], time: -1 }, /animation.time/],
        [{ clips: [{ name: "walk" }], loop: 1 }, /animation.loop/],
        [{ clips: [{ name: "walk" }], paused: "true" }, /animation.paused/]
    ];
    for (const weight of [-1, NaN, Infinity, -Infinity, "1", null]) {
        invalid.push([{ clips: [{ name: "walk", weight }] }, /animation.clips\[0\].weight/]);
    }
    for (const [animation, message] of invalid) {
        t.throws(() => SceneDocumentLoader.parse({ ...document(), objects: [{ id: "bad", type: "entity", asset: "pig", animation }] }), { message });
    }
});

test("skin armor accepts equipment state and rejects unknown slots, missing assets, invalid colours, and incomplete trims", t => {
    const input = document([{ id: "player", type: "skin", armor: {
        head: "minecraft:diamond", chest: { asset: "minecraft:leather", color: 0x3c44aa,
            trim: { pattern: "minecraft:sentry", material: "minecraft:iron" }, glint: true },
        legs: { asset: "iron", color: 0 }, feet: "gold"
    } }]);
    t.deepEqual(SceneDocumentLoader.parse(input), input);
    const invalid: [unknown, RegExp][] = [
        [{ hand: "diamond" }, /armor.hand/], [{ head: {} }, /armor.head.asset/],
        [{ head: "minecraft:../x" }, /armor.head/],
        [{ head: { asset: "minecraft:../x" } }, /armor.head.asset/],
        [{ head: { asset: "iron", trim: { pattern: "minecraft:../x", material: "iron" } } }, /trim.pattern/],
        [{ head: { asset: "iron", trim: { pattern: "sentry", material: "minecraft:../x" } } }, /trim.material/],
        [{ chest: { asset: "leather", color: -1 } }, /armor.chest.color/],
        [{ chest: { asset: "leather", color: 0x1000000 } }, /armor.chest.color/],
        [{ chest: { asset: "leather", color: 1.5 } }, /armor.chest.color/],
        [{ head: { asset: "iron", trim: { pattern: "sentry" } } }, /trim.material/],
        [{ head: { asset: "iron", trim: { material: "iron" } } }, /trim.pattern/],
        [{ head: { asset: "iron", glint: 1 } }, /glint/]
    ];
    for (const [armor, message] of invalid) {
        t.throws(() => SceneDocumentLoader.parse({ ...document(), objects: [{ id: "bad", type: "skin", armor }] }), { message });
    }
});

test.serial("skin documents load armor after the cape", async t => {
    const material = new MeshBasicMaterial(), calls: string[] = [];
    t.teardown(() => { material.dispose(); Caching.clear(); });
    stub(t, SkinTextures, "get", async () => ({ material, slim: false, legacy: false }));
    stub(t, SkinObject.prototype, "setCapeTexture", async () => { calls.push("cape"); });
    const armor = { head: "minecraft:diamond" };
    stub(t, SkinObject.prototype, "setArmor", async value => { t.deepEqual(value, armor); calls.push("armor"); });
    const loaded = await SceneDocumentLoader.loadObject(new MineRenderScene(), {
        id: "player", type: "skin", skin: "data:image/png;base64,AA==", cape: { texture: "data:image/png;base64,AA==" }, armor
    });
    t.teardown(() => loaded.dispose());
    t.deepEqual(calls, ["cape", "armor"]);
});

test("scene validation reports the malformed field before requesting assets", t => {
    const cases: [unknown, RegExp][] = [
        ["{", /invalid JSON/],
        [{ ...document(), version: 2 }, /scene.version/],
        [document([{ id: "same", type: "skin" }, { id: "same", type: "skin" }]), /objects\[1\].id: duplicate/],
        [document([{ id: "bad", type: "skin", position: [0, NaN, 0] }]), /position\[1\]/],
        [document([{ id: "bad", type: "skin", hiddenParts: ["missing"] }]), /hiddenParts\[0\]/],
        [document([{ id: "bad", type: "skin", pose: { head: [0, Infinity, 0] } }]), /pose.head\[1\]/],
        [{ ...document(), objects: [{ id: "bad", type: "skin", pose: { hat: [0, 0, 0] } }] }, /pose.hat/],
        [{ ...document(), objects: [{ id: "bad", type: "skin", pose: { unknown: [0, 0, 0] } }] }, /pose.unknown/],
        [{ ...document(), objects: [{ id: "bad", type: "skin", pose: { body: [0, 0] } }] }, /pose.body/],
        [{ ...document(), objects: [{ id: "bad", type: "skin", pose: { leftArm: new Array(3) } }] }, /pose.leftArm\[0\]/],
        [{ ...document(), objects: [{ id: "bad", type: "skin", pose: [] }] }, /pose/],
        [document([{ id: "bad", type: "block", asset: "../secret" }]), /asset/],
        [document([{ id: "bad", type: "entity", asset: "pig", animation: { name: "walk", speed: -1 } }]), /animation.speed/],
        [document([{ id: "bad", type: "item", asset: "minecraft:bundle", context: { count: -1 } }]), /context.count/],
        [document([{ id: "bad", type: "item", asset: "minecraft:bundle", context: { components: { "minecraft:dyed_color": NaN } } }]), /context.components.minecraft:dyed_color/],
        [document([{ id: "bad", type: "item", asset: "minecraft:bundle", context: { itemReferences: { "minecraft:bundle/selected_item": "../apple" } } }]), /itemReferences/],
        [document([{ id: "bad", type: "model", asset: "minecraft:block/stone", context: {} }]), /context: unsupported/],
        [{ ...document(), objects: [{ id: "bad", type: "gui", layers: [{ item: "minecraft:item/diamond", context: { displayContext: "gui" } }] }] }, /context.displayContext/],
        [{ ...document(), objects: [{ id: "bad", type: "skin", options: { instanceMeshes: true } }] }, /options.instanceMeshes/],
        [{ ...document(), objects: [{ id: "bad", type: "skin", options: { wireframe: true } }] }, /options.wireframe/],
        [{ ...document(), objects: [{ id: "bad", type: "gui", layers: [], options: { wireframe: true } }] }, /objects\[0\].options/],
        [{ ...document(), objects: [{ id: "bad", type: "gui", layers: [{ text: "hello", texture: "minecraft:gui/a" }] }] }, /exactly one/],
        [{ ...document(), objects: [{ id: "bad", type: "skin", position: new Array(3) }] }, /position\[0\]/],
        [JSON.parse('{"format":"minerender-scene","version":1,"objects":[],"__proto__":{}}'), /unsupported property/]
    ];
    for (const [input, message] of cases) t.throws(() => SceneDocumentLoader.parse(input), { message });
});

function modelFixture(t: ExecutionContext) {
    const created: ModelObject[] = [];
    const disposed: ModelObject[] = [];
    const originalDispose = ModelObject.prototype.dispose;
    stub(t, Models, "getMerged", async key => ({ key, elements: [], textures: {} }));
    stub(t, ModelObject.prototype, "init", async function () {
        created.push(this);
        this.add(new Object3D());
    });
    stub(t, ModelObject.prototype, "dispose", function () {
        disposed.push(this);
        originalDispose.call(this);
    });
    return { created, disposed };
}

test.serial("multipart blocks retain variant rotations under the document transform and later state changes", async t => {
    const { created, disposed } = modelFixture(t);
    stub(t, Models, "getMerged", async key => ({ key, elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: {} }], textures: {} }));
    stub(t, BlockEntities, "getIndex", async () => ({}));
    stub(t, BlockStates, "getDefaultState", async () => undefined);
    stub(t, BlockStates, "get", async key => ({ key, multipart: [
        { apply: { model: "minecraft:block/first", y: 90 } },
        { when: { open: "true" }, apply: { model: "minecraft:block/second", x: 90 } }
    ] }));
    const scene = new MineRenderScene();
    const loaded = await SceneDocumentLoader.loadObject(scene, {
        id: "multipart", type: "block", asset: "minecraft:fixture", state: { open: "true" },
        position: [16, 8, -16], rotation: [0, Math.PI / 4, 0], scale: [2, 2, 2]
    });
    t.teardown(() => loaded.dispose());
    t.deepEqual(scene.children, [loaded.root]);
    t.is(created.length, 2);
    t.true(created.every(object => object.options.instanceMeshes === false && object.parent?.parent === loaded.root));
    t.not(created[0].rotation.y, 0);
    t.not(created[1].rotation.x, 0);
    scene.updateMatrixWorld(true);
    const expected = new Matrix4().multiplyMatrices(loaded.root.matrixWorld, created[0].matrix);
    t.deepEqual(created[0].matrixWorld.elements, expected.elements);

    scene.dirty = false;
    await (loaded.object as BlockObject).setState({ open: "false" });
    t.true(scene.dirty);
    t.deepEqual(scene.children, [loaded.root]);
    t.is(created.length, 3);
    t.is(created[2].parent?.parent, loaded.root);
    t.deepEqual(disposed, created.slice(0, 2));

    loaded.dispose();
    loaded.dispose();
    t.deepEqual(scene.children, []);
    t.deepEqual(disposed, created);
});

test.serial("documents load objects in parallel and preserve document order when they finish out of order", async t => {
    const { created, disposed } = modelFixture(t);
    const scene = new MineRenderScene();
    const existing = new Group();
    scene.add(existing);
    const names = ["first", "second", "third"];
    const gates = Object.fromEntries(names.map(name => [name, gate()]));
    const started: string[] = [];
    stub(t, Models, "getMerged", async key => {
        started.push(key.path);
        await gates[key.path].promise;
        return { key, elements: [], textures: {} };
    });
    const pending = SceneDocumentLoader.load(scene, document(names.map(id => ({ id, type: "model", asset: `minecraft:block/${id}` }))));
    t.deepEqual(started, names);
    gates.third.release();
    await new Promise(resolve => setImmediate(resolve));
    t.deepEqual(created.map(object => object.originalModel.key!.path), ["third"]);
    gates.second.release();
    await new Promise(resolve => setImmediate(resolve));
    t.deepEqual(created.map(object => object.originalModel.key!.path), ["third", "second"]);
    t.deepEqual(scene.children, [existing]);
    gates.first.release();
    const loaded = await pending;
    t.teardown(() => loaded.dispose());
    t.deepEqual(loaded.objects.map(object => object.definition.id), names);
    t.deepEqual(loaded.root.children.map(object => object.userData.sceneObjectId), names);
    t.deepEqual(scene.children, [existing, loaded.root]);
    loaded.dispose();
    t.deepEqual(scene.children, [existing]);
    t.is(disposed.length, created.length);
    t.true(created.every(object => disposed.includes(object) && object.parent === null));
});

test.serial("failed parallel documents wait for every load, dispose successes, and report the first error in document order", async t => {
    const { created, disposed } = modelFixture(t);
    const scene = new MineRenderScene();
    const existing = new Group();
    scene.add(existing);
    const names = ["first-failure", "early-success", "later-failure", "late-success"];
    const gates = Object.fromEntries(names.map(name => [name, gate()]));
    const started: string[] = [];
    stub(t, Models, "getMerged", async key => {
        started.push(key.path);
        await gates[key.path].promise;
        if (key.path.endsWith("failure")) throw new Error(`${key.path} download failed`);
        return { key, elements: [], textures: {} };
    });
    let settled = false;
    const pending = SceneDocumentLoader.load(scene, document(names.map(id => ({ id, type: "model", asset: `minecraft:block/${id}` }))));
    pending.then(() => { settled = true; }, () => { settled = true; });
    t.deepEqual(started, names);
    gates["early-success"].release();
    gates["later-failure"].release();
    await new Promise(resolve => setImmediate(resolve));
    t.deepEqual(created.map(object => object.originalModel.key!.path), ["early-success"]);
    t.false(settled);
    t.deepEqual(disposed, []);
    t.deepEqual(scene.children, [existing]);
    gates["first-failure"].release();
    await new Promise(resolve => setImmediate(resolve));
    t.false(settled);
    t.deepEqual(disposed, []);
    gates["late-success"].release();
    await t.throwsAsync(pending, { message: /Scene object "first-failure": first-failure download failed/ });
    t.deepEqual(created.map(object => object.originalModel.key!.path), ["early-success", "late-success"]);
    t.deepEqual(scene.children, [existing]);
    t.deepEqual(disposed, created);
    t.true(created.every(object => object.parent === null && object.children.length === 0));
});

test.serial("object init failures release the partially initialized model", async t => {
    const { created, disposed } = modelFixture(t);
    stub(t, ModelObject.prototype, "init", async function () {
        created.push(this);
        this.add(new Object3D());
        throw new Error("geometry failed");
    });
    const scene = new MineRenderScene();
    await t.throwsAsync(SceneDocumentLoader.loadObject(scene, { id: "broken", type: "model", asset: "minecraft:block/stone" }), { message: /geometry failed/ });
    t.deepEqual(disposed, created);
    t.deepEqual(created[0].children, []);
    t.deepEqual(scene.children, []);
});

test.serial("short item IDs select item models and GUI display without changing the configured version", async t => {
    const { created } = modelFixture(t);
    const scene = new MineRenderScene();
    stub(t, AssetLoader, "ROOT", "https://assets.mcasset.cloud/1.21.11");
    const originalRoot = AssetLoader.ROOT;
    const loaded = await SceneDocumentLoader.load(scene, document([
        { id: "short", type: "item", asset: "minecraft:diamond" },
        { id: "full", type: "item", asset: "minecraft:item/diamond" }
    ]));
    t.teardown(() => loaded.dispose());
    t.deepEqual(created.map(object => object.originalModel.key!.toNamespacedString()), ["minecraft:item/diamond", "minecraft:item/diamond"]);
    t.true(created.every(object => object.options.displayPosition === "gui"));
    await t.throwsAsync(SceneDocumentLoader.load(scene, { ...document(), minecraftVersion: "different-version" }), { message: /AssetLoader.setVersion/ });
    t.is(AssetLoader.ROOT, originalRoot);
    t.deepEqual(scene.children, [loaded.root]);
});

test.serial("item definitions and GUI item layers pass their item state with item-model references", async t => {
    const { created } = modelFixture(t);
    const contexts: unknown[] = [];
    stub(t, Models, "getMerged", async (key, context) => { contexts.push(context); return { key, elements: [], textures: {} }; });
    const guiLayers: unknown[] = [];
    stub(t, GuiObject.prototype, "init", async function () { guiLayers.push(...this.textureLayers); this.add(new Object3D()); });
    const scene = new MineRenderScene();
    const loaded = await SceneDocumentLoader.load(scene, document([
        { id: "bundle", type: "item", asset: "minecraft:bundle", context: { count: 2, properties: { "minecraft:bundle/has_selected_item": true },
            itemReferences: { "minecraft:bundle/selected_item": "minecraft:apple" } } },
        { id: "plain", type: "item", asset: "minecraft:diamond" },
        { id: "gui", type: "gui", layers: [{ item: "minecraft:item/bundle", context: { itemReferences: { "minecraft:bundle/selected_item": "minecraft:item/apple" } } }] }
    ]));
    t.teardown(() => loaded.dispose());
    t.is(created.length, 2);
    const [bundle, plain] = contexts as ItemModelContext[];
    t.is(bundle.count, 2);
    t.deepEqual(bundle.properties, { "minecraft:bundle/has_selected_item": true });
    t.is(bundle.itemReferences!["minecraft:bundle/selected_item"].toNamespacedString(), "minecraft:item/apple");
    t.deepEqual(plain, {});
    const layer = guiLayers[0] as GuiItemLayer;
    t.is(layer.context!.itemReferences!["minecraft:bundle/selected_item"].toNamespacedString(), "minecraft:item/apple");
});

function entityFixture(t: ExecutionContext) {
    const material = new MeshBasicMaterial();
    stub(t, Materials, "getImage", () => material);
    Caching.clear();
    t.teardown(() => { material.dispose(); Caching.clear(); });
    const key = new AssetKey("minecraft", "fixture");
    const model: EntityModel = { id: "minecraft:fixture", key,
        layer: { texture: [16, 16], root: { pose: { offset: [0, 0, 0], rotation: [0, 0, 0] }, cubes: [], children: {} } }
    };
    const created: EntityObject[] = [], disposed: EntityObject[] = [];
    const originalDispose = EntityObject.prototype.dispose;
    stub(t, Entities, "getEntity", async () => model);
    stub(t, EntityObject.prototype, "init", async function () { created.push(this); this["createMeshes"](); });
    stub(t, EntityObject.prototype, "dispose", function () { disposed.push(this); originalDispose.call(this); });
    stub(t, Entities, "getAnimations", async () => ({ walk: { length: 4, loop: true, bones: {} } }));
    return { model, created, disposed };
}

test.serial("entity animations load by name, start at saved time, and respect pause and disposal", async t => {
    entityFixture(t);
    const scene = new MineRenderScene();
    const loaded = await SceneDocumentLoader.loadObject(scene, {
        id: "animated", type: "entity", asset: "minecraft:fixture", animation: { name: "walk", time: 1, speed: 2, paused: true }
    });
    t.teardown(() => loaded.dispose());
    const entity = loaded.object as EntityObject;
    loaded.advanceAnimation(0.25);
    t.is(entity.animationTime, 1);
    if (loaded.definition.type === "entity") loaded.definition.animation!.paused = false;
    scene.dirty = false;
    loaded.advanceAnimation(0.25);
    t.is(entity.animationTime, 1.5);
    t.true(scene.dirty);
    loaded.dispose();
    loaded.advanceAnimation(1);
    t.is(entity.animation, undefined);
    t.deepEqual(entity.children, []);
});

test.serial("entity blends retain clip order and additive weights across layers with a shared paused clock", async t => {
    const { model } = entityFixture(t);
    model.layers = Object.fromEntries(["main", "main#2", "wool", "wool#2", "overlay"].map(name => [name, { key: model.key, layer: model.layer }]));
    const walk: EntityAnimation = { length: 2, loop: true, bones: { root: { position: [
        { time: 0, value: [0, 0, 0], interpolation: "linear" }, { time: 2, value: [4, 0, 0], interpolation: "linear" }
    ] } } };
    const look: EntityAnimation = { length: 4, loop: false, bones: { root: { rotation: [
        { time: 0, value: [0, 0, 0], interpolation: "linear" }, { time: 4, value: [0, 0, 4], interpolation: "linear" }
    ] } } };
    const wool: EntityAnimation = { length: 4, loop: false, layer: "wool", bones: { root: { position: [
        { time: 0, value: [0, 0, 0], interpolation: "linear" }, { time: 4, value: [0, 8, 0], interpolation: "linear" }
    ] } } };
    stub(t, Entities, "getAnimations", async () => ({ walk, look, wool }));
    const scene = new MineRenderScene();
    const loaded = await SceneDocumentLoader.load(scene, document([{ id: "blended", type: "entity", asset: "minecraft:fixture", animation: {
        clips: [{ name: "walk", weight: 0.75 }, { name: "look" }, { name: "wool", weight: 2 }],
        loop: true, time: 1, speed: 2, paused: true
    } }]));
    t.teardown(() => loaded.dispose());
    const entity = loaded.objects[0].object as EntityObject;
    t.deepEqual(entity.activeAnimations, [walk, look, wool]);
    t.deepEqual(entity.animationWeights, [0.75, 1, 2]);
    t.is(entity.getGroupByName("root", "main")!.position.x, 1.5);
    loaded.advanceAnimations(0.25);
    t.is(entity.animationTime, 1);
    if (loaded.objects[0].definition.type === "entity") loaded.objects[0].definition.animation!.paused = false;
    scene.dirty = false;
    loaded.advanceAnimations(0.25);
    t.is(entity.animationTime, 1.5);
    t.true(scene.dirty);
    loaded.advanceAnimations(1.5);
    t.is(entity.animationTime, 4.5);
    for (const layer of ["main", "main#2", "overlay"]) {
        const root = entity.getGroupByName("root", layer)!;
        t.deepEqual(root.position.toArray(), [0.75, 0, 0]);
        t.is(root.rotation.z, 0.5);
    }
    for (const layer of ["wool", "wool#2"]) t.deepEqual(entity.getGroupByName("root", layer)!.position.toArray(), [0, 2, 0]);
    loaded.dispose();
    loaded.advanceAnimations(1);
    t.deepEqual(entity.activeAnimations, []);
    t.deepEqual(entity.children, []);
    t.deepEqual(scene.children, []);
});

test.serial("scene animations reject inherited clip names", async t => {
    entityFixture(t);
    for (const [animation, name] of [
        [{ clips: [{ name: "walk" }, { name: "constructor", weight: 0 }] }, "constructor"],
        [{ name: "toString" }, "toString"]
    ] as [NonNullable<SceneEntityDefinition["animation"]>, string][]) {
        await t.throwsAsync(SceneDocumentLoader.loadObject(new MineRenderScene(), {
            id: "inherited", type: "entity", asset: "minecraft:fixture", animation
        }), { message: `Scene object "inherited": Entity minecraft:fixture has no animation "${name}"` });
    }
});

test.serial("a missing blend clip rejects the whole document and disposes staged objects before starting partial playback", async t => {
    const models = modelFixture(t);
    const entities = entityFixture(t);
    const played: EntityObject[] = [];
    const originalPlay = EntityObject.prototype.playAnimations;
    stub(t, EntityObject.prototype, "playAnimations", function (clips, options) { played.push(this); originalPlay.call(this, clips, options); });
    const scene = new MineRenderScene();
    const existing = new Group();
    scene.add(existing);
    await t.throwsAsync(SceneDocumentLoader.load(scene, document([
        { id: "model", type: "model", asset: "minecraft:block/stone" },
        { id: "valid", type: "entity", asset: "minecraft:fixture", animation: { clips: [{ name: "walk" }] } },
        { id: "missing", type: "entity", asset: "minecraft:fixture", animation: { clips: [{ name: "walk" }, { name: "absent", weight: 0 }] } }
    ])), { message: /Scene object "missing": Entity minecraft:fixture has no animation "absent"/ });
    t.deepEqual(played, [entities.created[0]]);
    t.is(entities.created.length, 2);
    t.is(entities.disposed.length, 2);
    t.true(entities.created.every(entity => entities.disposed.includes(entity) && entity.parent === null && entity.children.length === 0 && !entity.animation));
    t.deepEqual(models.disposed, models.created);
    t.deepEqual(scene.children, [existing]);
});

test.serial("embedded skin and cape textures stay portable and base parts hide independently of overlays", async t => {
    const material = new MeshBasicMaterial();
    let materialDisposed = false;
    material.addEventListener("dispose", () => { materialDisposed = true; });
    t.teardown(() => { material.dispose(); Caching.clear(); });
    const texture = "data:image/png;base64,AA==";
    stub(t, SkinTextures, "get", async source => {
        t.is(source, texture);
        return { material, slim: false, legacy: false };
    });
    stub(t, SkinTextures, "getCape", async (source, layout) => {
        t.is(source, texture);
        t.is(layout, "optifine");
        return material;
    });
    const scene = new MineRenderScene();
    const loaded = await SceneDocumentLoader.loadObject(scene, {
        id: "player", type: "skin", skin: texture, cape: { texture, layout: "optifine" }, hiddenParts: ["head", "leftSleeve", "cape"]
    });
    t.teardown(() => loaded.dispose());
    for (const name of ["head", "leftSleeve", "cape"]) t.false(loaded.object.getMeshByName(name)!.visible);
    for (const name of ["hat", "leftArm", "body"]) t.true(loaded.object.getMeshByName(name)!.visible);
    loaded.dispose();
    t.false(materialDisposed);
    t.deepEqual(scene.children, []);
});

test.serial("players without a skin source use the active version's Steve or Alex texture", async t => {
    const material = new MeshBasicMaterial();
    t.teardown(() => { material.dispose(); Caching.clear(); });
    stub(t, AssetLoader, "ROOT", "https://assets.example.test/1.21.11");
    const sources: string[] = [];
    stub(t, SkinTextures, "get", async source => {
        sources.push(source);
        return { material, slim: source.includes("slim/alex"), legacy: false };
    });
    const scene = new MineRenderScene();
    const loaded = await SceneDocumentLoader.load(scene, document([
        { id: "steve", type: "skin" }, { id: "alex", type: "skin", options: { slim: true } }
    ]));
    t.teardown(() => loaded.dispose());
    t.deepEqual(sources, [
        "https://assets.example.test/1.21.11/assets/minecraft/textures/entity/player/wide/steve.png",
        "https://assets.example.test/1.21.11/assets/minecraft/textures/entity/player/slim/alex.png"
    ]);
    t.true(loaded.objects.every(object => object.object.getMeshByName("head")!.material === material));
});

test.serial("saved skin options add ears that hidden parts can hide and turn the player upside down", async t => {
    const material = new MeshBasicMaterial();
    t.teardown(() => { material.dispose(); Caching.clear(); });
    stub(t, SkinTextures, "get", async () => ({ material, slim: false, legacy: false }));
    const scene = new MineRenderScene();
    const loaded = await SceneDocumentLoader.load(scene, document([
        { id: "player", type: "skin", skin: "data:image/png;base64,AA==", hiddenParts: ["rightEar"], options: { ears: true, upsideDown: true } }
    ]));
    t.teardown(() => loaded.dispose());
    const skin = loaded.objects[0].object;
    t.is(skin.getMeshByName("leftEar")!.material, material);
    t.false(skin.getMeshByName("rightEar")!.visible);
    scene.updateMatrixWorld(true);
    t.true(new Box3().setFromObject(skin.getMeshByName("head")!).max.y < 9);
});

test.serial("saved skin poses rotate actual joint groups and their overlays for classic, slim, and legacy skins", async t => {
    const material = new MeshBasicMaterial();
    t.teardown(() => { material.dispose(); Caching.clear(); });
    const texture = "data:image/png;base64,AA==";
    const layouts: (boolean | undefined)[] = [];
    stub(t, SkinTextures, "get", async (source, legacy) => {
        t.is(source, texture);
        layouts.push(legacy);
        return { material, slim: false, legacy: legacy ?? false };
    });
    const pose: SceneSkinDefinition["pose"] = {
        head: [0.2, -0.4, 0.1], body: [0.3, 0.2, 0], leftArm: [-1.2, 0.1, 0.2],
        rightArm: [0.5, 0, -0.1], leftLeg: [0.4, 0.2, 0], rightLeg: [-0.4, -0.2, 0]
    };
    const scene = new MineRenderScene();
    const loaded = await SceneDocumentLoader.load(scene, document([
        { id: "classic", type: "skin", skin: texture, pose },
        { id: "slim", type: "skin", skin: texture, pose, options: { slim: true } },
        { id: "legacy", type: "skin", skin: texture, pose, options: { legacy: true } }
    ]));
    t.teardown(() => loaded.dispose());
    t.deepEqual(layouts, [undefined, undefined, true]);
    scene.updateMatrixWorld(true);
    for (const loadedObject of loaded.objects) {
        for (const [name, rotation] of Object.entries(pose)) {
            const group = loadedObject.object.getGroupByName(name)!;
            t.deepEqual(group.rotation.toArray(), [...rotation, "XYZ"]);
        }
        for (const [part, overlay] of [["head", "hat"], ["body", "jacket"], ["leftArm", "leftSleeve"],
            ["rightArm", "rightSleeve"], ["leftLeg", "leftTrousers"], ["rightLeg", "rightTrousers"]]) {
            const group = loadedObject.object.getGroupByName(part)!;
            const mesh = loadedObject.object.getMeshByName(overlay)!;
            t.is(loadedObject.object.getMeshByName(part)!.parent, group);
            t.is(mesh.parent, group);
            t.deepEqual(mesh.matrixWorld.elements, new Matrix4().multiplyMatrices(group.matrixWorld, mesh.matrix).elements);
        }
    }
    const armWidths = loaded.objects.map(object => {
        const mesh = object.object.getMeshByName("leftArm")!;
        mesh.geometry.computeBoundingBox();
        return Math.round((mesh.geometry.boundingBox!.max.x - mesh.geometry.boundingBox!.min.x) * 10) / 10;
    });
    t.deepEqual(armWidths, [4, 3, 4]);
});

test.serial("cape poses override the built-in angle and survive a saved scene without a cape texture", async t => {
    const material = new MeshBasicMaterial();
    t.teardown(() => { material.dispose(); Caching.clear(); });
    const texture = "data:image/png;base64,AA==";
    stub(t, SkinTextures, "get", async () => ({ material, slim: false, legacy: false }));
    stub(t, SkinTextures, "getCape", async () => material);
    const scene = new MineRenderScene();
    const loaded = await SceneDocumentLoader.load(scene, document([
        { id: "default", type: "skin", skin: texture, cape: { texture } },
        { id: "posed", type: "skin", skin: texture, cape: { texture }, pose: { body: [0.2, 0.3, 0], cape: [-0.4, 0.1, 0.2] } },
        { id: "saved", type: "skin", skin: texture, pose: { cape: [0, 0, 0] } }
    ]));
    t.teardown(() => loaded.dispose());
    t.deepEqual(loaded.objects[0].object.getGroupByName("cape")!.rotation.toArray(), [Math.PI / 30, 0, 0, "XYZ"]);
    const posed = loaded.objects[1].object;
    t.deepEqual(posed.getGroupByName("cape")!.rotation.toArray(), [-0.4, 0.1, 0.2, "XYZ"]);
    t.is(posed.getGroupByName("cape")!.parent, posed.getGroupByName("body"));
    const saved = loaded.objects[2];
    t.is(saved.object.getGroupByName("cape"), undefined);
    const definition = saved.definition as SceneSkinDefinition;
    t.deepEqual(definition.pose, { cape: [0, 0, 0] });
    const restored = await SceneDocumentLoader.loadObject(scene, { ...definition, cape: { texture } });
    t.teardown(() => restored.dispose());
    t.deepEqual(restored.object.getGroupByName("cape")!.rotation.toArray(), [0, 0, 0, "XYZ"]);
    t.deepEqual(restored.object.getGroupByName("head")!.rotation.toArray(), [0, 0, 0, "XYZ"]);
});
