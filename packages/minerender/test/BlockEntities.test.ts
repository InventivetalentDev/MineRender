import { installMineRenderDataFixtures } from "./helpers/minerender-data";
import { installPreloadedTextureSource } from "./helpers/texture-sources";
import test, { ExecutionContext } from "ava";
import { Box3, BoxGeometry, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, Vector3 } from "three";
import { AssetKey } from "../src/assets/AssetKey";
import { AssetLoader } from "../src/assets/AssetLoader";
import { BlockEntities, BlockEntityIndex, BlockEntityPart } from "../src/assets/BlockEntities";
import { BannerPatterns, DYE_COLORS } from "../src/assets/BannerPatterns";
import { BlockStates } from "../src/assets/BlockStates";
import { Entities } from "../src/assets/Entities";
import { Models } from "../src/assets/Models";
import { ModelTextures } from "../src/assets/ModelTextures";
import { AssetSource } from "../src/assets/source/AssetSource";
import { HostedAssetSource } from "../src/assets/source/HostedAssetSource";
import { AssetParser } from "../src/assets/source/parser/AssetParsers";
import { Caching } from "../src/cache/Caching";
import { EntityObject } from "../src/entity/scene/EntityObject";
import { ImageLoader } from "../src/image/ImageLoader";
import type { EntityModelPart } from "../src/entity/EntityModel";
import type { InstanceReference } from "../src/instance/InstanceReference";
import type { ItemModel, TextureAsset } from "../src/model/Model";
import type { MinecraftAsset } from "../src/MinecraftAsset";
import { BlockObject } from "../src/model/block/scene/BlockObject";
import { EndPortalObject } from "../src/model/block/scene/EndPortalObject";
import { ModelObject } from "../src/model/scene/ModelObject";
import { MineRenderScene } from "../src/renderer/MineRenderScene";
import { Ticker } from "../src/Ticker";
import type { Maybe } from "../src/util";
import { MineRenderWorld, MineRenderWorldOptions } from "../src/world/MineRenderWorld";

class StubSource extends AssetSource {
    constructor(private readonly load: (key: AssetKey, parser: AssetParser | string) => unknown) { super(); }
    async get<T extends MinecraftAsset>(key: AssetKey, parser: AssetParser | string): Promise<Maybe<T>> {
        return this.load(key, parser) as Maybe<T>;
    }
}

const index: BlockEntityIndex = {
    "minecraft:trapped_chest": {
        parts: [
            { model: "minecraft:chest", textureLocation: "minecraft:textures/entity/chest/trapped.png", when: { type: "single" } },
            { model: "minecraft:double_chest_left", layer: "lid", when: { type: "left|right" } }
        ],
        rotation: { property: "facing", degrees: { east: 90, north: 180, south: 0, west: 270 } }
    },
    "minecraft:skeleton_wall_skull": {
        parts: [{ model: "minecraft:skeleton_skull" }],
        rotation: { property: "facing", degrees: { east: 270, north: 0, south: 180, west: 90 } },
        translation: [0, 4, 4]
    },
    "minecraft:oak_sign": { parts: [{ model: "minecraft:sign" }], rotation: { property: "rotation", step: 22.5 } },
    "minecraft:bell": { parts: [{ model: "minecraft:bell" }] }
};

const originalRoot = AssetLoader.ROOT;
const originalSources = [...AssetLoader["_SOURCES"]];
test.beforeEach(() => Caching.clear());
test.afterEach.always(() => {
    AssetLoader.ROOT = originalRoot;
    AssetLoader["_SOURCES"] = [...originalSources];
    Caching.clear();
});

test.serial("the block index is cached per root and read from next to the namespace directories", async t => {
    const keys: AssetKey[] = [];
    AssetLoader["_SOURCES"] = [];
    AssetLoader.addSource("test", new StubSource((key, parser) => {
        t.is(parser, AssetParser.JSON);
        keys.push(key);
        if (key.path === "version") return { id: "1.21.11" };
        return key.root === "https://example.test/old" ? undefined : index;
    }));
    AssetLoader.ROOT = "https://example.test/1.21.11";
    t.is(await BlockEntities.getIndex(), index);
    t.is(await BlockEntities.getIndex(), index);
    t.is(keys.length, 2);
    const hosted = new HostedAssetSource(AssetLoader.ROOT);
    t.is(hosted.assetBasePath(keys[1]) + keys[1].path + keys[1].extension, "https://example.test/1.21.11/entity-models/blocks.json");

    // Versions without an index have no block entities, and are asked only once.
    t.deepEqual(await BlockEntities.getIndex("https://example.test/old"), {});
    t.deepEqual(await BlockEntities.getIndex("https://example.test/old"), {});
    t.is(keys.length, 3);
    t.is(hosted.assetBasePath(keys[2]), "https://example.test/old/entity-models/");

    AssetLoader.ROOT = "https://example.test/1.21.10";
    await BlockEntities.getIndex();
    t.is(keys.length, 5);
});

test.serial("a failed index load yields no block entities instead of an error", async t => {
    const warn = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args) => warnings.push(args);
    t.teardown(() => console.warn = warn);
    let calls = 0;
    AssetLoader["_SOURCES"] = [];
    AssetLoader.addSource("test", new StubSource(() => { calls++; throw new Error("offline"); }));
    t.deepEqual(await BlockEntities.getIndex(), {});
    t.deepEqual(await BlockEntities.getIndex(), {});
    t.deepEqual([calls, warnings.length], [1, 1]);
});

test("block states select parts by multipart conditions", t => {
    const single = BlockEntities.resolve(index, "minecraft:trapped_chest", { type: "single", facing: "east" })!;
    t.deepEqual(single.parts.map(part => part.model), ["minecraft:chest"]);
    t.deepEqual([single.rotation, single.translation], [90, [0, 0, 0]]);
    for (const type of ["left", "right"]) {
        const double = BlockEntities.resolve(index, "minecraft:trapped_chest", { type, facing: "west" })!;
        t.deepEqual(double.parts, [index["minecraft:trapped_chest"].parts[1]]);
        t.is(double.rotation, 270);
    }
    t.is(BlockEntities.resolve(index, "minecraft:trapped_chest", { facing: "east" }), undefined);
    // Default states carry upper-case enum names and non-string values.
    const defaults = { type: "SINGLE", facing: "EAST", waterlogged: false } as unknown as Record<string, string>;
    t.deepEqual(BlockEntities.resolve(index, "minecraft:trapped_chest", defaults), single);
    t.is(BlockEntities.resolve(index, "minecraft:oak_sign", { rotation: 4 } as unknown as Record<string, string>)!.rotation, 90);
    t.is(BlockEntities.resolve(index, "minecraft:stone"), undefined);
    t.is(BlockEntities.resolve(index, "toString"), undefined);
    t.is(BlockEntities.resolve(index, "minecraft:bell")!.rotation, 0);
});

test("rotations come from a degrees table or a numeric step, and default to zero", t => {
    const sign = (rotation?: string) => BlockEntities.resolve(index, "minecraft:oak_sign", rotation === undefined ? {} : { rotation })!.rotation;
    t.deepEqual([sign("0"), sign("4"), sign("15"), sign(), sign("x")], [0, 90, 337.5, 0, 0]);
    t.is(BlockEntities.resolve(index, "minecraft:skeleton_wall_skull", { facing: "up" })!.rotation, 0);
});

test("placement turns the translated model about the block's vertical centre axis", t => {
    const skull = BlockEntities.resolve(index, "minecraft:skeleton_wall_skull", { facing: "east" })!;
    t.deepEqual(skull.translation, [0, 4, 4]);
    const matrix = BlockEntities.matrix(skull);
    const round = (v: Vector3) => v.toArray().map(n => Math.round(n * 1e6) / 1e6 + 0);
    // Facing east, the skull hangs on the block to its west and looks east.
    t.deepEqual(round(new Vector3(8, 0, 8).applyMatrix4(matrix)), [4, 4, 8]);
    t.deepEqual(round(new Vector3(0, 0, -1).transformDirection(matrix)), [1, 0, 0]);
    t.deepEqual(round(new Vector3(3, 2, 1).applyMatrix4(BlockEntities.matrix({ parts: [], rotation: 0, translation: [0, 0, 0] }))), [3, 2, 1]);
});

let restoreData: () => void;
test.before(() => { restoreData = installMineRenderDataFixtures(); });
test.after.always(() => restoreData());

function fixture(t: ExecutionContext, options?: Partial<MineRenderWorldOptions<boolean>>) {
    const originals = {
        state: BlockStates.get, defaults: BlockStates.getDefaultState, model: Models.getMerged, init: ModelObject.prototype.init,
        index: BlockEntities.getIndex, entity: Entities.getEntity, textures: EntityObject.prototype["applyTextures"], warn: console.warn
    };
    const geometry = new BoxGeometry(16, 16, 16);
    const material = new MeshBasicMaterial();
    const scene = new MineRenderScene();
    const world = new MineRenderWorld(scene, options);
    const models: ModelObject[] = [];
    const requests: { model: string; texture?: string; layer?: string }[] = [];
    const missing = new Set<string>();
    const part: EntityModelPart = { pose: { offset: [0, 0, 0], rotation: [0, 0, 0] }, cubes: [], children: {} };
    BlockStates.get = async key => ({ key, variants: { "": { model: key.path === "bell" ? "test:block/frame" : "test:block/empty" } } });
    BlockStates.getDefaultState = async () => undefined;
    Models.getMerged = async key => key.path === "frame" ? { key, elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: {} }] } : { key };
    ModelObject.prototype.init = async function () {
        this.add(this["createInstancedMesh"](undefined, geometry, material, this.options.maxInstanceCount));
        models.push(this);
    };
    BlockEntities.getIndex = async () => index;
    Entities.getEntity = async (key, texture, entityOptions) => {
        requests.push({ model: key.toNamespacedString(), texture: texture?.serialize(), layer: entityOptions?.layer });
        if (missing.has(key.path)) return undefined;
        return { id: key.toNamespacedString(), key, layer: { texture: [64, 64], root: structuredClone(part) }, transform: [{ translate: [8, 0, 8] }] };
    };
    EntityObject.prototype["applyTextures"] = async () => undefined;
    console.warn = () => undefined;
    t.teardown(async () => {
        await world.clear();
        BlockStates.get = originals.state;
        BlockStates.getDefaultState = originals.defaults;
        Models.getMerged = originals.model;
        ModelObject.prototype.init = originals.init;
        BlockEntities.getIndex = originals.index;
        Entities.getEntity = originals.entity;
        EntityObject.prototype["applyTextures"] = originals.textures;
        console.warn = originals.warn;
        for (const model of models) model.dispose();
        geometry.dispose();
        material.dispose();
    });
    const entities = () => scene.children.filter((child): child is EntityObject => (child as EntityObject).isEntityObject);
    return { world, scene, models, requests, missing, entities };
}

for (const sectionMeshing of [false, true]) {
    test.serial(`world blocks own their entity models through placement, replacement and clearing (sectionMeshing=${sectionMeshing})`, async t => {
        const { world, scene, models, requests, entities } = fixture(t, { sectionMeshing });
        const chest = await world.setBlockAt(1, 0, -2, { type: "minecraft:trapped_chest", properties: { type: "single", facing: "east" } });
        const object = chest!.object as BlockObject;
        t.deepEqual(requests, [{
            model: "minecraft:chest", layer: undefined,
            texture: AssetKey.parse("textures", "minecraft:entity/chest/trapped").serialize()
        }]);
        // The geometry-less block model is not drawn, so no placeholder cube appears.
        t.is(models.length, 0);
        t.deepEqual(entities(), [...object.blockEntities]);
        const entity = object.blockEntities[0];
        // Block models are centred on (16, 0, -32); the entity sits on the block's bottom centre, turned 90 degrees.
        t.deepEqual(entity.position.toArray().map(Math.round), [8, -8, -24]);
        t.true(Math.abs(entity.rotation.y - Math.PI / 2) < 1e-9);
        t.deepEqual(new Vector3(8, 0, 8).applyMatrix4(entity.matrixWorld.identity().compose(entity.position, entity.quaternion, entity.scale))
            .toArray().map(Math.round), [16, -8, -32]);

        object.setPosition(new Vector3(160, 16, 0));
        t.deepEqual(entity.position.toArray().map(Math.round), [152, 8, 8]);

        scene.dirty = false;
        const stone = await world.setBlockAt(1, 0, -2, { type: "minecraft:stone" });
        t.true(scene.dirty);
        t.deepEqual([entities().length, object.blockEntities.length, entity.parent], [0, 0, null]);
        t.is((stone?.object as Maybe<BlockObject>)?.blockEntities.length ?? 0, 0);

        await world.setBlockAt(0, 0, 0, { type: "minecraft:trapped_chest", properties: { type: "left", facing: "south" } });
        await world.setBlockAt(2, 0, 0, { type: "minecraft:oak_sign", properties: { rotation: "8" } });
        t.is(requests[1].layer, "lid");
        t.is(entities().length, 2);
        t.is(await world.setBlockAt(2, 0, 0, undefined), undefined);
        t.is(entities().length, 1);
        await world.clear();
        t.is(entities().length, 0);
    });
}

test.serial("block models with geometry stay next to the entity, and blocks without a loadable entity keep their block model", async t => {
    const { scene, models, missing, entities } = fixture(t);
    const state = async (name: string) => (await BlockStates.get(AssetKey.parse("blockstates", `minecraft:${name}`)))!;
    const bell = await scene.addBlock(await state("bell")) as BlockObject;
    t.deepEqual([bell.blockEntities.length, models.length], [1, 1]);
    bell.removeFromScene();
    t.deepEqual([entities().length, bell.blockEntities.length], [0, 0]);

    missing.add("sign");
    const sign = await scene.addBlock(await state("oak_sign"), { initialState: { rotation: "4" } }) as BlockObject;
    t.deepEqual([sign.blockEntities.length, entities().length, models.length], [0, 0, 2]);

    missing.clear();
    await sign.setState("rotation", "12");
    t.is(sign.blockEntities.length, 1);
    t.true(Math.abs(sign.blockEntities[0].rotation.y + Math.PI / 2) < 1e-9);
    const previous = sign.blockEntities[0];
    await sign.setState("rotation", "0");
    t.is(previous.parent, null);
    t.deepEqual(entities(), [...sign.blockEntities]);
    sign.dispose();
    t.is(entities().length, 0);
});

for (const sectionMeshing of [false, true]) {
    test.serial(`blocks whose model has no geometry draw nothing (sectionMeshing=${sectionMeshing})`, async t => {
        const { world, scene, models } = fixture(t, { sectionMeshing });
        const barrier = (await world.setBlockAt(0, 0, 0, { type: "minecraft:barrier" }))!;
        t.deepEqual([barrier.object!.models.length, models.length, scene.children.length], [0, 0, 0]);
        t.is(barrier.block.type, "minecraft:barrier");
        barrier.object!.setPosition(new Vector3(16, 0, 0));
        await world.setBlockVisibleAt(0, 0, 0, false);
        t.is(await world.setBlockAt(0, 0, 0, undefined), undefined);
    });
}

/** Serves the portal textures where Minecraft 26.1 keeps them. */
function portalTextures(t: ExecutionContext) {
    const originals = { getFirst: AssetLoader.getFirst, decode: ImageLoader.infoToCanvasData };
    t.teardown(() => { AssetLoader.getFirst = originals.getFirst; ImageLoader.infoToCanvasData = originals.decode; });
    const requested: string[] = [], decoded: string[] = [];
    AssetLoader.getFirst = (async keys => {
        requested.push(keys[0].getFullPath());
        const key = keys.find(key => key.getFullPath() !== "entity/end_portal")!;
        return { key, asset: { key } };
    }) as typeof AssetLoader.getFirst;
    ImageLoader.infoToCanvasData = async info => {
        decoded.push((info as TextureAsset).key!.getFullPath());
        return { width: 1, height: 1, data: { canvas: {} } } as unknown as Awaited<ReturnType<typeof originals.decode>>;
    };
    return { requested, decoded };
}

for (const sectionMeshing of [false, true]) {
    test.serial(`end portals and gateways keep animated objects without an index entry (sectionMeshing=${sectionMeshing})`, async t => {
        const { world, entities, models } = fixture(t, { sectionMeshing });
        const { requested, decoded } = portalTextures(t);
        await world.setBlockAt(0, 0, 0, { type: "minecraft:end_portal" });
        await world.setBlockAt(1, 0, 0, { type: "minecraft:end_portal" });
        await world.setBlockAt(0, 2, 0, { type: "minecraft:end_gateway" });
        // The old path is asked for once, and each texture is decoded once for all portals.
        t.deepEqual([requested.sort(), decoded.sort()], [["entity/end_portal", "environment/end_sky"], ["entity/end_portal/end_portal", "environment/end_sky"]]);
        t.is(models.length, 0);
        const bounds = entities().map(entity => new Box3().setFromObject(entity)).map(({ min, max }) => [min.toArray(), max.toArray()]);
        t.deepEqual(bounds, [[[-8, -2, -8], [8, 4, 8]], [[8, -2, -8], [24, 4, 8]], [[-8, 24, -8], [8, 40, 8]]]);
        const meshes = entities().map(entity => { let mesh!: Mesh; entity.iterateAllMeshes(child => { mesh = child; }); return mesh; });
        // A portal draws its top and bottom; a gateway draws all six faces.
        t.deepEqual(meshes.map(mesh => mesh.geometry.index!.count), [12, 12, 36]);
        t.is(meshes[0].material, meshes[1].material);
        t.not(meshes[0].material, meshes[2].material);
        t.is(Ticker.tickers.size, 3);
        await world.clear();
        t.deepEqual([entities().length, Ticker.tickers.size], [0, 0]);
    });
}

for (const sectionMeshing of [false, true]) {
    test.serial(`an index entry replaces the end portal renderer (sectionMeshing=${sectionMeshing})`, async t => {
        const { world, requests } = fixture(t, { sectionMeshing });
        const { requested } = portalTextures(t);
        BlockEntities.getIndex = async () => ({ "minecraft:end_portal": { parts: [{ model: "test:portal" }] } });
        await world.setBlockAt(0, 0, 0, { type: "minecraft:end_portal" });
        t.deepEqual([requests.map(request => request.model), requested], [["test:portal"], []]);
    });
}

for (const type of ["minecraft:end_portal", "minecraft:bell"]) {
    test.serial(`a block whose model fails to load leaves nothing in the scene (${type})`, async t => {
        const { scene } = fixture(t);
        portalTextures(t);
        let attached = 0;
        Models.getMerged = async () => {
            attached = scene.children.length;
            throw new Error("model unavailable");
        };
        const state = (await BlockStates.get(AssetKey.parse("blockstates", type)))!;
        await t.throwsAsync(scene.addBlock(state), { message: "model unavailable" });
        t.is(attached, 1);
        t.deepEqual([scene.children.length, Ticker.tickers.size], [0, 0]);
    });
}

test.serial("end portals animate only while attached and visible", async t => {
    portalTextures(t);
    const scene = new MineRenderScene();
    const portal = new EndPortalObject("minecraft:end_portal");
    scene.add(portal);
    await portal.init();
    const [tick] = [...Ticker.tickers.values()];
    const redraws = () => { scene.dirty = false; tick(); return scene.dirty; };
    t.true(redraws());
    portal.visible = false;
    t.false(redraws());
    portal.visible = true;
    t.true(redraws());
    portal.dispose();

    const pending = portal.init();
    portal.dispose();
    await pending;
    t.deepEqual([portal.children.length, Ticker.tickers.size], [0, 0]);
});

test.serial("a cache clear while a portal loads does not keep the old textures", async t => {
    portalTextures(t);
    const decode = ImageLoader.infoToCanvasData;
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    ImageLoader.infoToCanvasData = async info => { await held; return decode(info); };
    const old = new EndPortalObject("minecraft:end_portal"), current = new EndPortalObject("minecraft:end_portal");
    const pending = old.init();
    await new Promise(resolve => setImmediate(resolve));
    Caching.clear();
    finish();
    await pending;
    await current.init();
    t.not(old["portalMaterial"], current["portalMaterial"]);
    old.dispose();
    current.dispose();
});

test("end portal layers rotate, scale and drift as vanilla's shader matrices do", t => {
    // Vanilla multiplies the row vector (x, y, 0, 1) by scale * rotate, then translate, then a half scale with a quarter offset.
    for (const [layer, day] of [[1, 0], [7, 0.3], [16, 0.99]]) {
        const [x, y] = [0.2, 0.7], angle = (layer * layer * 4321 + layer * 9) * 2 * Math.PI / 180, scale = (4.5 - layer / 4) * 2;
        const expected = [
            ((x * Math.cos(angle) - y * Math.sin(angle)) * scale + 17 / layer) * 0.5 + 0.25,
            ((x * Math.sin(angle) + y * Math.cos(angle)) * scale + (2 + layer / 1.5) * (day * 1.5)) * 0.5 + 0.25
        ];
        const actual = new Vector3(x, y, 1).applyMatrix3(EndPortalObject.layerMatrix(layer, day)).toArray();
        for (const index of [0, 1]) t.true(Math.abs(actual[index] - expected[index]) < 1e-9);
    }
});

for (const [name, model] of Object.entries<ItemModel>({
    "item layers": { textures: { layer0: "minecraft:item/apple" } },
    "composite parts": { parts: [{ elements: [] }] },
    "a special renderer": { special: { type: "minecraft:shield" } }
})) {
    test.serial(`block models drawn from ${name} are kept`, async t => {
        const { scene, models } = fixture(t);
        Models.getMerged = async key => ({ ...model, key });
        await scene.addBlock((await BlockStates.get(AssetKey.parse("blockstates", "minecraft:apple")))!);
        t.is(models.length, 1);
    });
}

test.serial("placed player heads pass the default slim Steve texture to the entity loader", async t => {
    const { scene, requests } = fixture(t);
    const preload = ModelTextures.preload;
    t.teardown(() => { ModelTextures.preload = preload; });
    ModelTextures.preload = async key => ({ key, width: 64, height: 64, type: "png", data: Buffer.from([1]) });
    installPreloadedTextureSource(t);
    BlockEntities.getIndex = async () => ({ "minecraft:player_head": { parts: [{ model: "minecraft:player_head" }] } });
    const key = AssetKey.parse("blockstates", "minecraft:player_head");
    key.root = "https://example.test/1.21.11";
    const block = await scene.addBlock((await BlockStates.get(key))!) as BlockObject;
    t.is(block.blockEntities.length, 1);
    t.deepEqual(requests, [{
        model: "minecraft:player_head", layer: undefined,
        texture: new AssetKey("minecraft", "player/slim/steve", "textures", "entity", "assets", ".png", key.root).serialize()
    }]);
    block.dispose();
});

test.serial("a part's transform and pose replace the model's own without changing the loaded model", async t => {
    const { scene } = fixture(t);
    const transform = [{ translate: [8, 17, 8] as [number, number, number] }];
    const pose = { lid: { offset: [0, 0, -1], rotation: [0, 3, 0] }, root: { offset: [8, 1, 2] } } satisfies BlockEntityPart["pose"];
    const leaf = (): EntityModelPart => ({ pose: { offset: [1, 2, 3], rotation: [0, 0, 0], scale: [2, 1, 1] }, cubes: [], children: {} });
    const layer = { texture: [64, 64] as [number, number], root: { ...leaf(), children: { root: { ...leaf(), children: { lid: leaf() } } } } };
    const key = AssetKey.parse("entity-models", "minecraft:book");
    const model = { id: "minecraft:book", key, layer, transform: [], layers: { main: { key, layer } } };
    const roots: unknown[] = [];
    Entities.getEntity = async key => { roots.push((key as AssetKey).root); return model; };
    BlockEntities.getIndex = async () => ({
        "minecraft:lectern": { parts: [{ model: "minecraft:book", transform, pose, when: { has_book: "true" } }, { model: "minecraft:book" }] }
    });
    const blockKey = AssetKey.parse("blockstates", "minecraft:lectern");
    blockKey.root = "https://example.test/1.16.5";
    const block = await scene.addBlock((await BlockStates.get(blockKey))!, { initialState: { has_book: "true" } }) as BlockObject;
    // The entity model comes from the same version as the block.
    t.deepEqual(roots, [blockKey.root, blockKey.root]);
    t.teardown(() => block.dispose());
    const [posed, plain] = block.blockEntities.map(object => object.entity);
    t.is(posed.transform, transform);
    for (const { root } of [posed.layer, posed.layers!.main.layer]) {
        const lid = root.children.root.children.lid;
        t.deepEqual([root.pose, root.children.root.pose, lid.pose],
            [{ ...leaf().pose, offset: [8, 1, 2] }, leaf().pose, { ...pose.lid, scale: [2, 1, 1] }]);
    }
    t.deepEqual([plain.transform, plain.layer, layer.root.children.root.children.lid.pose], [[], layer, leaf().pose]);
});

test.serial("a listed block has a renderer only in states that draw a part", async t => {
    fixture(t);
    BlockEntities.getIndex = async () => ({
        "minecraft:lectern": { parts: [{ model: "minecraft:book", when: { has_book: "true" } }] }, "minecraft:bell": { parts: [{ model: "minecraft:bell" }] }
    });
    const hasRenderer = async (id: string, properties?: Record<string, string>) =>
        BlockEntities.hasRenderer((await BlockStates.get(AssetKey.parse("blockstates", id)))!, properties);
    t.deepEqual(await Promise.all([hasRenderer("minecraft:lectern", { has_book: "true" }), hasRenderer("minecraft:lectern", { has_book: "false" }),
        hasRenderer("minecraft:lectern"), hasRenderer("minecraft:bell"), hasRenderer("minecraft:stone")]), [true, false, false, true, false]);
    // An omitted property takes its default, as it does when the block is drawn.
    BlockStates.getDefaultState = async () => ({ has_book: { default: "true", options: ["true", "false"] } }) as unknown as Awaited<ReturnType<typeof BlockStates.getDefaultState>>;
    t.true(await hasRenderer("minecraft:lectern"));
});

test("banner NBT preserves valid pattern order and skips malformed entries and pre-1.13 colors", t => {
    const string = (value: string) => ({ type: "string", value });
    const int = (value: number) => ({ type: "int", value });
    const compound = (value: unknown) => ({ type: "compound", value });
    const list = (...value: unknown[]) => ({ type: "list", value: { type: "compound", value } });
    const blue = string("blue"), red = string("red");
    const inline = { asset_id: "pack:stripe", translation_key: "pattern.stripe" };
    t.deepEqual(BannerPatterns.fromNBT(compound({ patterns: list(
        { pattern: string("minecraft:creeper"), color: blue },
        { pattern: string("bad id"), color: red },
        { pattern: string("minecraft:cross"), color: string("unknown") },
        { pattern: compound({ asset_id: string(inline.asset_id) }), color: blue },
        { pattern: compound({ asset_id: string(inline.asset_id), translation_key: string(inline.translation_key) }), color: red }
    ) })), [{ pattern: "minecraft:creeper", color: "blue" }, { pattern: inline, color: "red" }]);
    const Patterns = list(
        { Pattern: string("cre"), Color: int(14) },
        { Pattern: string("toString"), Color: int(0) },
        { Pattern: string("cr"), Color: int(16) },
        null,
        { Pattern: string("bs"), Color: int(0) }
    );
    t.deepEqual(BannerPatterns.fromNBT(compound({ Patterns })), [
        { pattern: "minecraft:creeper", color: "red" }, { pattern: "minecraft:stripe_bottom", color: "white" }
    ]);
    t.is(BannerPatterns.fromNBT(compound({ Patterns, Base: int(0) })), undefined);
    t.is(BannerPatterns.fromNBT(compound({ Patterns: list(null) })), undefined);
});

test.serial("missing registries use stock textures only for known vanilla patterns", async t => {
    AssetLoader["_SOURCES"] = [];
    const root = "https://example.test/1.20.4";
    const [draw] = await BannerPatterns.getLayers([{ pattern: "minecraft:stripe_bottom", color: "red" }], "banner", root);
    t.is(draw.texture.serialize(), new AssetKey("minecraft", "banner/stripe_bottom", "textures", "entity", "assets", ".png", root).serialize());
    t.is(draw.color, DYE_COLORS.red);
    for (const pattern of ["pack:stripe_bottom", "minecraft:unknown"]) {
        await t.throwsAsync(BannerPatterns.getLayers([{ pattern, color: "red" }], "banner", root),
            { message: `Missing banner pattern ${pattern}` });
    }
});

test.serial("placed banners draw ordered patterns above the block's dye color", async t => {
    const { scene, entities } = fixture(t);
    const parts = [{ model: "minecraft:wall_banner" }, { model: "minecraft:wall_banner", layer: "flag" }];
    BlockEntities.getIndex = async () => ({ "minecraft:light_blue_wall_banner": { parts }, "minecraft:ominous_banner": { parts } });
    const key = AssetKey.parse("blockstates", "minecraft:light_blue_wall_banner");
    key.root = "https://example.test/1.21.11";
    const state = (await BlockStates.get(key))!;
    const pattern = { asset_id: "stripe_bottom", translation_key: "pattern.stripe" };
    const banner = await scene.addBlock(state, { bannerPatterns: [
        { pattern, color: "red" }, { pattern: { asset_id: "cross", translation_key: "pattern.cross" }, color: "black" }
    ] }) as BlockObject;
    pattern.asset_id = "skull";
    t.deepEqual(banner.options.bannerPatterns?.[0].pattern, { ...pattern, asset_id: "stripe_bottom" });
    const [main, flag] = banner.blockEntities.map(entity => entity.entity);
    t.is(main.layers, undefined);
    t.deepEqual(Object.keys(flag.layers!), ["flag", "flag#2", "flag#3", "flag#4"]);
    t.deepEqual([flag.layers!["flag#3"], flag.layers!["flag#4"]].map(draw => [draw.texture?.path, draw.color, draw.render]), [
        ["banner/stripe_bottom", DYE_COLORS.red, "no_outline"], ["banner/cross", DYE_COLORS.black, "no_outline"]
    ]);
    const { texture, color, render, layer } = flag.layers!["flag#2"];
    t.deepEqual([color, render], [DYE_COLORS.light_blue, "no_outline"]);
    t.is(layer, flag.layers!.flag.layer);
    t.is(texture!.serialize(), new AssetKey("minecraft", "banner/base", "textures", "entity", "assets", ".png", key.root).serialize());
    const object = banner.blockEntities[1];
    object.playAnimation({ layer: "flag", length: 1, loop: true, bones: { root: { rotation: [{ time: 0, value: [0.5, 0, 0], interpolation: "linear" }] } } });
    t.deepEqual(["flag", "flag#2", "flag#3", "flag#4"].map(name => object.getGroupByName("root", name)!.rotation.x), [0.5, 0.5, 0.5, 0.5]);
    banner.dispose();

    AssetLoader["_SOURCES"] = [];
    const warnings: unknown[] = [];
    console.warn = (...args) => { warnings.push(args); };
    const plain = await scene.addBlock(state, { bannerPatterns: [{ pattern: "pack:missing", color: "blue" }] }) as BlockObject;
    t.deepEqual(Object.keys(plain.blockEntities[1].entity.layers!), ["flag", "flag#2"]);
    t.is(warnings.length, 1);
    plain.dispose();

    // A name that is not a dye keeps the plain flag.
    await scene.addBlock((await BlockStates.get(AssetKey.parse("blockstates", "minecraft:ominous_banner")))!);
    t.deepEqual(entities().map(entity => entity.entity.layers), [undefined, undefined]);
});

test.serial("each block-entity part is placed while the next part is still loading", async t => {
    const { scene, entities } = fixture(t);
    BlockEntities.getIndex = async () => ({
        "minecraft:oak_sign": {
            parts: [{ model: "minecraft:sign" }, { model: "minecraft:sign_back" }],
            rotation: { property: "rotation", step: 22.5 }, translation: [0, 4, 4]
        }
    });
    const getEntity = Entities.getEntity;
    let release!: () => void, started!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const loading = new Promise<void>(resolve => { started = resolve; });
    Entities.getEntity = async (...args) => {
        if (args[0].path === "sign_back") { started(); await pending; }
        return getEntity(...args);
    };
    const block = new BlockObject((await BlockStates.get(AssetKey.parse("blockstates", "minecraft:oak_sign")))!, { initialState: { rotation: "4" } });
    block.scene = scene;
    block.setPosition(new Vector3(48, 32, -64));
    t.teardown(() => block.dispose());
    const placement = block.init();
    await loading;
    const first = entities()[0];
    try {
        t.is(entities().length, 1);
        t.deepEqual(first.position.toArray().map(Math.round), [44, 28, -56]);
        t.true(Math.abs(first.rotation.y - Math.PI / 2) < 1e-9);
        t.deepEqual(first.scale.toArray(), [1, 1, 1]);
    } finally {
        release();
        await placement;
    }
    t.deepEqual(entities().map(entity => entity.position.toArray()), [first.position.toArray(), first.position.toArray()]);
});

test.serial("block visibility preserves entity poses and hides only the matching frame instance", async t => {
    const { world, scene, models } = fixture(t, { sectionMeshing: true });
    const bell = (await world.setBlockAt(0, 0, 0, { type: "minecraft:bell" }))!;
    const sibling = (await world.setBlockAt(2, 0, 0, { type: "minecraft:bell" }))!.object!;
    const object = bell.object!, entity = object.blockEntities[0];
    const part = entity.getGroupByName("root")!;
    part.rotation.x = 0.7;
    const frame = object["_models"][0] as InstanceReference<ModelObject>;
    const siblingFrame = sibling["_models"][0] as InstanceReference<ModelObject>;
    const mesh = models[0].children[0] as InstancedMesh;
    const matrix = (index: number) => { const value = new Matrix4(); mesh.getMatrixAt(index, value); return value; };
    const original = matrix(frame.index), siblingMatrix = matrix(siblingFrame.index);
    scene.dirty = false;
    await world.setBlockVisibleAt(0, 0, 0, false);
    t.true(scene.dirty);
    t.false(entity.visible);
    t.true(sibling.blockEntities[0].visible);
    t.deepEqual(matrix(frame.index), new Matrix4().makeScale(0, 0, 0));
    t.deepEqual(matrix(siblingFrame.index), siblingMatrix);
    await world.setBlockVisibleAt(0, 0, 0, true);
    t.true(entity.visible);
    t.is(object.blockEntities[0], entity);
    t.is(entity.getGroupByName("root"), part);
    t.is(part.rotation.x, 0.7);
    t.is(object["_models"][0], frame);
    t.deepEqual(matrix(frame.index), original);
    t.is(world.getBlockAt(0, 0, 0), bell);
});
