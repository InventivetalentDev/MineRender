import test from "ava";
import { AssetKey } from "../src/assets/AssetKey";
import { AssetLoader } from "../src/assets/AssetLoader";
import { AssetSource } from "../src/assets/source/AssetSource";
import { Models } from "../src/assets/Models";
import { Caching } from "../src/cache/Caching";
import type { PersistentCache } from "../src/cache/PersistentCache";
import type { MinecraftAsset } from "../src/MinecraftAsset";
import { ModelMerger } from "../src/model/ModelMerger";
import type { ItemModel, Model, SpecialItemRenderer } from "../src/model/Model";
import type { ModelElement } from "../src/model/ModelElement";
import { RequestError, Requests } from "../src/request/Requests";
import { installMineRenderDataFixtures } from "./helpers/minerender-data";

const originalGetRaw = Models.getRaw;
test.afterEach.always(() => { Models.getRaw = originalGetRaw; });

function element(size: number): ModelElement {
    return { from: [0, 0, 0], to: [size, size, size], faces: { north: { texture: "#side" } } };
}

function parents(models: Record<string, Model>) {
    Models.getRaw = async key => models[key.toNamespacedString()];
}

test.serial("builtin/generated stays in the hierarchy without a hosted lookup", async t => {
    const request = Requests.mcAssetRequest, cache = Models["_persistentCache"];
    t.teardown(() => {
        Requests.mcAssetRequest = request;
        Models["_persistentCache"] = cache;
    });
    Models["_persistentCache"] = { getOrLoad: async (key, loader) => loader(key) } as PersistentCache;
    const urls: string[] = [];
    Requests.mcAssetRequest = async ({ url }) => {
        urls.push(url);
        throw new RequestError("Not Found", { url, status: 404, statusText: "Not Found", headers: new Headers(), data: undefined });
    };

    for (const parent of ["builtin/generated", "minecraft:builtin/generated"]) {
        t.deepEqual((await ModelMerger.mergeWithParents({ parent })).hierarchy, [parent]);
    }
    t.deepEqual(urls, []);
});

test.serial("child geometry replaces ancestor elements while texture dictionaries inherit and override", async t => {
    const grandparent: Model = {
        elements: [element(16)],
        textures: { particle: "#side", side: "block/stone", bottom: "block/dirt" }
    };
    const parent: Model = {
        parent: "minecraft:block/base",
        elements: [element(8)],
        textures: { side: "block/andesite" }
    };
    const child: Model = {
        parent: "minecraft:block/parent",
        elements: [element(4)],
        textures: { bottom: "block/grass_block_top" }
    };
    const originals = structuredClone([grandparent, parent, child]);
    parents({ "minecraft:block/base": grandparent, "minecraft:block/parent": parent });

    const merged = await ModelMerger.mergeWithParents(child);
    t.deepEqual(merged.elements, [element(4)]);
    t.deepEqual(merged.textures, { particle: "#side", side: "block/andesite", bottom: "block/grass_block_top" });
    t.deepEqual([grandparent, parent, child], originals);
});

test.serial("omitted elements inherit the nearest ancestor geometry", async t => {
    const grandparent: Model = { elements: [element(16)] };
    const parent: Model = { parent: "minecraft:block/base", elements: [element(8)] };
    parents({ "minecraft:block/base": grandparent, "minecraft:block/parent": parent });

    const merged = await ModelMerger.mergeWithParents({ parent: "minecraft:block/parent" });
    t.deepEqual(merged.elements, [element(8)]);

    parents({ "minecraft:block/base": grandparent, "minecraft:block/parent": { parent: "minecraft:block/base" } });
    t.deepEqual((await ModelMerger.mergeWithParents({ parent: "minecraft:block/parent" })).elements, [element(16)]);
});

test.serial("explicit empty elements clear inherited geometry and remain empty in descendants", async t => {
    const parent: Model = { elements: [element(16)], textures: { side: "block/stone" } };
    const empty: Model = { parent: "minecraft:block/base", elements: [] };
    parents({ "minecraft:block/base": parent, "minecraft:block/empty": empty });

    const merged = await ModelMerger.mergeWithParents(empty);
    t.deepEqual(merged.elements, []);
    t.deepEqual(merged.textures, parent.textures);
    t.deepEqual((await ModelMerger.mergeWithParents({ parent: "minecraft:block/empty" })).elements, []);
    t.deepEqual(parent.elements, [element(16)]);
});

test.serial("display contexts inherit as whole entries, including explicit empty and identity poses", async t => {
    const parent: Model = { display: {
        gui: { translation: [1, 2, 3], rotation: [30, 45, 0], scale: [2, 2, 2] },
        ground: { translation: [0, 4, 0], scale: [0.5, 0.5, 0.5] },
        head: { rotation: [0, 90, 0] },
        fixed: { translation: [3, 4, 5] }
    } };
    const child: Model = { parent: "test:item/base", display: {
        gui: { translation: [6, 7, 8] },
        head: {},
        fixed: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }
    } };
    const originals = structuredClone([parent, child]);
    parents({ "test:item/base": parent, "test:item/child": child });

    const merged = await ModelMerger.mergeWithParents({ parent: "test:item/child" });
    t.deepEqual(merged.display, { ...child.display, ground: parent.display!.ground });
    t.deepEqual([parent, child], originals);
});

test.serial("left-hand fallback uses each raw model's right-hand pose before parent inheritance", async t => {
    const parent: Model = { display: {
        firstperson_righthand: { translation: [1, 2, 3] },
        firstperson_lefthand: { translation: [4, 5, 6] },
        thirdperson_righthand: { rotation: [0, 30, 0] }
    } };
    const child: Model = { parent: "test:item/base", display: {
        firstperson_righthand: { scale: [2, 2, 2] },
        thirdperson_lefthand: {}
    } };
    const originals = structuredClone([parent, child]);
    parents({ "test:item/base": parent, "test:item/child": child });

    const merged = await ModelMerger.mergeWithParents({ parent: "test:item/child" });
    t.deepEqual(merged.display, {
        firstperson_righthand: { scale: [2, 2, 2] },
        firstperson_lefthand: { scale: [2, 2, 2] },
        thirdperson_righthand: { rotation: [0, 30, 0] },
        thirdperson_lefthand: {}
    });
    const inherited = await ModelMerger.mergeWithParents({ parent: "test:item/base" });
    t.deepEqual(inherited.display!.thirdperson_lefthand, parent.display!.thirdperson_righthand);
    t.deepEqual([parent, child], originals);
});

test.serial("26.1 texture objects merge as texture names", async t => {
    const glass = { sprite: "minecraft:block/glass", force_translucent: true };
    const parent = { textures: { all: glass, particle: "#all" } } as unknown as Model;
    const original = structuredClone(parent);
    parents({ "minecraft:block/glass": parent });

    t.deepEqual((await ModelMerger.mergeWithParents({ parent: "minecraft:block/glass" })).textures, { all: "minecraft:block/glass", particle: "#all" });
    t.is((await ModelMerger.mergeWithParents({ parent: "minecraft:block/glass", textures: { all: "block/stone" } })).textures!.all, "block/stone");
    t.deepEqual(parent, original);
});

test.serial("legacy item models use special renderers only when their parent chain ends at builtin/entity", async t => {
    const defaults = AssetLoader["_SOURCES"], cache = Models["_persistentCache"];
    t.teardown(installMineRenderDataFixtures());
    t.teardown(() => { AssetLoader["_SOURCES"] = defaults; Models["_persistentCache"] = cache; Caching.clear(); });
    Models["_persistentCache"] = { getOrLoad: async (key, loader) => loader(key) } as PersistentCache;
    AssetLoader["_SOURCES"] = [];
    class Source extends AssetSource {
        constructor(private readonly models: Record<string, ItemModel>) { super(); }
        async get<T extends MinecraftAsset>(key: AssetKey): Promise<T | undefined> {
            return key.assetType === "models" ? this.models[key.getFullPath()] as T | undefined : undefined;
        }
    }
    const renderers: Record<string, SpecialItemRenderer | undefined> = {
        chest: { type: "chest", texture: "minecraft:normal" },
        trapped_chest: { type: "chest", texture: "minecraft:trapped" },
        ender_chest: { type: "chest", texture: "minecraft:ender" },
        light_blue_bed: { type: "bed", texture: "minecraft:light_blue" },
        red_banner: { type: "banner", color: "red" },
        shulker_box: { type: "shulker_box", texture: "minecraft:shulker" },
        purple_shulker_box: { type: "shulker_box", texture: "minecraft:shulker_purple" },
        wither_skeleton_skull: { type: "head", kind: "wither_skeleton" },
        dragon_head: { type: "head", kind: "dragon" },
        player_head: { type: "player_head" }, shield: { type: "shield" },
        conduit: { type: "conduit" }, decorated_pot: { type: "decorated_pot" }, trident: undefined
    };
    AssetLoader.addSource("legacy-fixture", new Source({
        ...Object.fromEntries(Object.keys(renderers).map(id => [`item/${id}`, { parent: id === "chest" ? "builtin/entity" : "item/base" }])),
        "item/base": { parent: "minecraft:builtin/entity" }
    }));
    const load = (id: string) => Models.getMerged(
        new AssetKey("minecraft", id, "models", "item", "assets", ".json", "https://example.test/1.20.1")
    ) as Promise<ItemModel>;
    for (const [id, renderer] of Object.entries(renderers)) t.deepEqual((await load(id)).special, renderer, id);

    const replacement = { parent: "builtin/generated", textures: { layer0: "item/pack_chest" } };
    AssetLoader.addSource("pack-fixture", new Source({ "item/chest": replacement }));
    Caching.clear();
    const chest = await load("chest");
    t.is(chest.special, undefined);
    t.deepEqual(chest.textures, replacement.textures);
});
