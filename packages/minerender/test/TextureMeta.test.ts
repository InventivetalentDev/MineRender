import { installMineRenderDataFixtures } from "./helpers/minerender-data";
import test, { ExecutionContext } from "ava";
import { AssetKey } from "../src/assets/AssetKey";
import { AssetLoader } from "../src/assets/AssetLoader";
import { ModelTextures } from "../src/assets/ModelTextures";
import { HostedAssetSource } from "../src/assets/source/HostedAssetSource";
import { ArchiveAssetSource } from "../src/assets/source/archive/ArchiveAssetSource";
import { AssetParser } from "../src/assets/source/parser/AssetParsers";
import { Caching } from "../src/cache/Caching";
import { PersistentCache } from "../src/cache/PersistentCache";
import type { MinecraftTextureMeta } from "../src/MinecraftTextureMeta";
import { RequestError, Requests } from "../src/request/Requests";

class MemoryCache extends PersistentCache<Map<string, unknown>> {
    constructor() { super(new Map()); }
    async get<T>(key: string): Promise<T> { return this.backing.get(key) as T; }
    async put<T>(key: string, value: T): Promise<T> { this.backing.set(key, value); return value; }
    async delete(key: string): Promise<void> { this.backing.delete(key); }
    async clear(): Promise<void> { this.backing.clear(); }
    async length(): Promise<number> { return this.backing.size; }
    async keys(): Promise<string[]> { return [...this.backing.keys()]; }
    async forEach<T>(callback: (value: T, key: string) => void): Promise<void> { this.backing.forEach((v, k) => callback(v as T, k)); }
}

let restoreData: () => void;
test.before(() => { restoreData = installMineRenderDataFixtures(); });
test.after.always(() => restoreData());

function fixture(t: ExecutionContext) {
    const original = { get: AssetLoader.get, root: AssetLoader.ROOT, sources: [...AssetLoader["_SOURCES"]], cache: ModelTextures["_persistentMetaCache"] };
    const request = Requests.mcAssetRequest;
    const cache = new MemoryCache();
    ModelTextures["_persistentMetaCache"] = cache;
    Caching.clear();
    t.teardown(() => {
        AssetLoader.get = original.get;
        AssetLoader.ROOT = original.root;
        AssetLoader["_SOURCES"] = original.sources;
        ModelTextures["_persistentMetaCache"] = original.cache;
        Requests.mcAssetRequest = request;
        Caching.clear();
    });
    return cache;
}

function stubRequests(responses: Record<string, object | number>): string[] {
    const urls: string[] = [];
    Requests.mcAssetRequest = async ({ url }) => {
        urls.push(url);
        const data = responses[url] ?? 404;
        const response = { url, headers: new Headers(), statusText: "" };
        if (typeof data === "number") throw new RequestError(`HTTP ${data}`, { ...response, status: data, data: undefined });
        return { ...response, status: 200, data };
    };
    return urls;
}

test.serial("missing metadata is cached in memory and persists", async t => {
    const cache = fixture(t);
    const calls: (AssetParser | string)[] = [];
    AssetLoader.get = async (_key, parser) => { calls.push(parser); return undefined; };
    const key = AssetKey.parse("textures", "minecraft:block/stone");
    t.is(await ModelTextures.getMeta(key), undefined);
    t.is(await ModelTextures.getMeta(key), undefined);
    t.deepEqual(calls, [AssetParser.META]);
    t.is(await cache.get(key.serialize()), Caching.MISSING);
    Caching.clear();
    t.is(await ModelTextures.getMeta(key), undefined);
    t.deepEqual(calls, [AssetParser.META]);
});

test.serial("with an archive pack loaded, vanilla requests only listed metadata", async t => {
    fixture(t);
    AssetLoader.addSource("pack", new ArchiveAssetSource({ id: "fixture", getEntries: async () => [] }));
    const directory = `${AssetLoader.ROOT}/assets/minecraft/textures/item/custom`;
    const list = `${directory}/_list.json`;
    const listed = `${directory}/animated.png.mcmeta`;
    const meta: MinecraftTextureMeta = { texture: { blur: true } };
    const urls = stubRequests({ [list]: { files: ["animated.png.mcmeta"], directories: [] }, [listed]: meta });

    t.is(await ModelTextures.getMeta(AssetKey.parse("textures", "item/custom/first")), undefined);
    t.is(await ModelTextures.getMeta(AssetKey.parse("textures", "item/custom/second")), undefined);
    t.is(await ModelTextures.getMeta(AssetKey.parse("textures", "item/custom/animated")), meta);
    t.is(meta.key?.getFullPath(), "item/custom/animated");
    t.deepEqual(urls, [list, listed]);
});

test.serial("a missing vanilla directory list suppresses metadata requests for the directory", async t => {
    fixture(t);
    const urls = stubRequests({});
    t.is(await ModelTextures.getMeta(AssetKey.parse("textures", "item/missing/first")), undefined);
    t.is(await ModelTextures.getMeta(AssetKey.parse("textures", "item/missing/second")), undefined);
    t.deepEqual(urls, [`${AssetLoader.ROOT}/assets/minecraft/textures/item/missing/_list.json`]);
});

test.serial("failed directory lists fall back to metadata requests without caching the list failure", async t => {
    fixture(t);
    const directory = `${AssetLoader.ROOT}/assets/minecraft/textures/block`;
    const list = `${directory}/_list.json`;
    const listed = `${directory}/stone.png.mcmeta`;
    const meta: MinecraftTextureMeta = { texture: { blur: true } };
    const urls = stubRequests({ [list]: 500, [listed]: meta });
    t.is(await ModelTextures.getMeta(AssetKey.parse("textures", "minecraft:block/stone")), meta);
    t.is(await ModelTextures.getMeta(AssetKey.parse("textures", "minecraft:block/water_still")), undefined);
    t.deepEqual(urls, [list, listed, list, `${directory}/water_still.png.mcmeta`]);
});

test.serial("a malformed directory list falls back to metadata requests", async t => {
    fixture(t);
    const directory = `${AssetLoader.ROOT}/assets/minecraft/textures/block`;
    const meta: MinecraftTextureMeta = { texture: { blur: true } };
    const urls = stubRequests({ [`${directory}/_list.json`]: {}, [`${directory}/stone.png.mcmeta`]: meta });
    t.is(await ModelTextures.getMeta(AssetKey.parse("textures", "minecraft:block/stone")), meta);
    t.deepEqual(urls, [`${directory}/_list.json`, `${directory}/stone.png.mcmeta`]);
});

test.serial("a self-hosted default root uses its directory lists when it has them", async t => {
    fixture(t);
    AssetLoader.ROOT = "https://mirror.example/1.21.11";
    AssetLoader["_SOURCES"] = [{ key: "mcassets", source: new HostedAssetSource(AssetLoader.ROOT, { retryDefaults: false }) }];
    const textures = `${AssetLoader.ROOT}/assets/minecraft/textures`;
    const urls = stubRequests({ [`${textures}/item/_list.json`]: { files: ["apple.png"], directories: [] } });
    for (const path of ["item/apple", "item/bread", "block/stone", "block/dirt"]) {
        t.is(await ModelTextures.getMeta(AssetKey.parse("textures", path)), undefined);
    }
    t.deepEqual(urls, [`${textures}/item/_list.json`, `${textures}/block/_list.json`,
        `${textures}/block/stone.png.mcmeta`, `${textures}/block/dirt.png.mcmeta`]);
});

test.serial("an explicit root on another server gets direct metadata requests", async t => {
    fixture(t);
    AssetLoader.addSource("pack", new ArchiveAssetSource({ id: "fixture", getEntries: async () => [] }));
    const key = AssetKey.parse("textures", "minecraft:block/stone");
    key.root = "https://assets.example/custom";
    const directory = `${key.root}/assets/minecraft/textures/block`;
    const meta: MinecraftTextureMeta = { texture: { blur: true } };
    const urls = stubRequests({ [`${directory}/_list.json`]: { files: [], directories: [] }, [`${directory}/stone.png.mcmeta`]: meta });
    t.is(await ModelTextures.getMeta(key), meta);
    t.deepEqual(urls, [`${directory}/stone.png.mcmeta`]);
});

test.serial("a hosted pack requests metadata directly", async t => {
    fixture(t);
    const root = "https://pack.example/1.21.11";
    AssetLoader.addSource("pack", new HostedAssetSource(root, { retryDefaults: false }));
    const url = `${root}/assets/minecraft/textures/block/stone.png.mcmeta`;
    const meta: MinecraftTextureMeta = { texture: { clamp: true } };
    const urls = stubRequests({ [url]: meta });
    t.is(await ModelTextures.getMeta(AssetKey.parse("textures", "minecraft:block/stone")), meta);
    t.deepEqual(urls, [url]);
});

test.serial("texture metadata skips persistence when a pack is added during the cache read", async t => {
    const cache = fixture(t);
    let beginRead!: () => void;
    let resumeRead!: () => void;
    const reading = new Promise<void>(resolve => { beginRead = resolve; });
    const resume = new Promise<void>(resolve => { resumeRead = resolve; });
    cache.get = async () => {
        beginRead();
        await resume;
        return undefined as never;
    };
    const meta: MinecraftTextureMeta = { texture: { clamp: true } };
    AssetLoader.get = async (_key, parser) => {
        t.is(parser, AssetParser.META);
        t.not(AssetLoader.persistentScope, "");
        return meta as never;
    };

    const loading = ModelTextures.getMeta(AssetKey.parse("textures", "minecraft:block/stone"));
    await reading;
    AssetLoader.addSource("pack", new HostedAssetSource("https://pack.example/assets"));
    resumeRead();

    t.is(await loading, meta);
    t.deepEqual(await cache.keys(), []);
});
