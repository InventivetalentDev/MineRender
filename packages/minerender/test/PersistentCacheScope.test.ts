import { installMineRenderDataFixtures } from "./helpers/minerender-data";
import test from "ava";
import { AssetKey, AssetLoader, AssetParser, AssetSource, BlockStates, Caching, HostedAssetSource, Models, shutdown } from "../src";
import { ArchiveAssetSource } from "../src/assets/source/archive/ArchiveAssetSource";
import { PersistentCache } from "../src/cache/PersistentCache";
import type { ArchiveProxy } from "../src/assets/source/archive/ArchiveProxy";
import type { Maybe, MinecraftAsset } from "../src";

class StubSource extends AssetSource {
    constructor(private readonly id: Maybe<string>, private readonly asset: unknown = { variants: {} }) { super(); }
    get cacheId(): Maybe<string> { return this.id; }
    async get<T extends MinecraftAsset>(): Promise<Maybe<T>> { return this.asset as T; }
}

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

const originalSources = [...AssetLoader["_SOURCES"]];
const originalRoot = AssetLoader.ROOT;
test.afterEach.always(() => {
    AssetLoader["_SOURCES"] = [...originalSources];
    AssetLoader.ROOT = originalRoot;
    Caching.clear();
});
test.after.always(() => shutdown());

test.serial("only the default vanilla sources leave persistent keys unscoped", t => {
    t.is(AssetLoader.persistentScope, "");
    t.is(AssetLoader.persistentKey("asset"), "asset");

    AssetLoader.setVersion("1.20.4");
    t.is(AssetLoader.persistentScope, "");
});

test.serial("added sources scope persistent keys by their content identity", t => {
    AssetLoader.addSource("pack", new StubSource("archive:pack.zip:10:1"));
    t.is(AssetLoader.persistentScope, "pack=archive:pack.zip:10:1");
    t.is(AssetLoader.persistentKey("asset"), "pack=archive:pack.zip:10:1\nasset");

    AssetLoader.addSource("mirror", new HostedAssetSource("https://mirror.example/assets"));
    t.is(AssetLoader.persistentScope, "mirror=hosted:https://mirror.example/assets|pack=archive:pack.zip:10:1");

    AssetLoader.removeSource("mirror");
    AssetLoader.removeSource("pack");
    t.is(AssetLoader.persistentKey("asset"), "asset");
});

test.serial("a source without a content identity confines persisted entries to the session", t => {
    const source = new StubSource(undefined);
    AssetLoader.addSource("anonymous", source);
    const scope = AssetLoader.persistentScope;
    t.regex(scope, /^anonymous=session:/);
    t.is(AssetLoader.persistentScope, scope);
    AssetLoader.addSource("pack", new StubSource("archive:pack"));
    t.is(AssetLoader.persistentScope, `pack=archive:pack|${scope}`);
    AssetLoader.removeSource("anonymous");
    AssetLoader.addSource("anonymous", source);
    t.is(AssetLoader.persistentScope, `${scope}|pack=archive:pack`);
});

test.serial("archive sources identify themselves through their proxy", t => {
    const proxy = (id?: string): ArchiveProxy => ({ id, getEntries: async () => [] });
    t.is(new ArchiveAssetSource(proxy("pack.zip:10:1")).cacheId,
        `archive-metadata:1:pack.zip:10:1:${JSON.stringify([AssetLoader.version, AssetLoader.version])}`);
    t.is(new ArchiveAssetSource(proxy()).cacheId, undefined);
    t.is(new HostedAssetSource("https://cdn.example/root").cacheId, "hosted:https://cdn.example/root");
});

test.serial("blockstates loaded through a pack do not persist under the vanilla key", async t => {
    const cache = new MemoryCache();
    const originalCache = BlockStates["_persistentCache"];
    BlockStates["_persistentCache"] = cache;
    t.teardown(() => { BlockStates["_persistentCache"] = originalCache; });

    const key = AssetKey.parse("blockstates", "minecraft:stone");
    AssetLoader["_SOURCES"] = [];
    AssetLoader.addSource("mcassets", new StubSource(`hosted:${AssetLoader.ROOT}`, { variants: { "": { model: "block/stone" } } }));
    await BlockStates.get(key);
    t.deepEqual(await cache.keys(), [key.serialize()]);

    Caching.clear();
    AssetLoader.addSource("pack", new StubSource("archive:pack.zip:10:1", { variants: { "": { model: "block/stone7" } } }));
    const packed = await BlockStates.get(key);
    t.is(packed?.variants?.[""] && (packed.variants[""] as { model: string }).model, "block/stone7");
    t.deepEqual((await cache.keys()).sort(), [key.serialize(), `pack=archive:pack.zip:10:1\n${key.serialize()}`].sort());

    Caching.clear();
    AssetLoader.removeSource("pack");
    const vanilla = await BlockStates.get(key);
    t.is((vanilla!.variants![""] as { model: string }).model, "block/stone");
    t.is(await AssetLoader.get(key, AssetParser.BLOCKSTATE) !== undefined, true);
});

test.serial("replacing an anonymous source loads its own blockstate and stores neither", async t => {
    const originalCache = BlockStates["_persistentCache"];
    const cache = new MemoryCache();
    BlockStates["_persistentCache"] = cache;
    t.teardown(() => { BlockStates["_persistentCache"] = originalCache; });

    const key = AssetKey.parse("blockstates", "minecraft:stone");
    const first = { variants: { "": { model: "block/first" } } };
    const second = { variants: { "": { model: "block/second" } } };
    AssetLoader.addSource("pack", new StubSource(undefined, first));
    t.is(await BlockStates.get(key), first);

    AssetLoader.addSource("pack", new StubSource(undefined, second));
    Caching.clear();
    t.is(await BlockStates.get(key), second);
    t.deepEqual(await cache.keys(), []);
});

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

for (const { name, owner, load, asset } of [
    { name: "blockstate", owner: BlockStates, load: () => BlockStates.get(AssetKey.parse("blockstates", "minecraft:stone")), asset: { variants: {} } },
    { name: "raw model", owner: Models, load: () => Models.getRaw(AssetKey.parse("models", "minecraft:block/stone")), asset: { textures: { all: "block/stone" } } },
    { name: "item model", owner: Models, load: () => Models.getMerged(AssetKey.parse("models", "minecraft:item/stone")), asset: { model: { type: "minecraft:empty" } } },
]) {
    for (const remove of [false, true]) {
        test.serial(`${name} skips persistence when a pack is ${remove ? "added and removed" : "added"} during the load`, async t => {
            const cache = new MemoryCache();
            const originalCache = owner["_persistentCache"];
            owner["_persistentCache"] = cache;
            t.teardown(() => { owner["_persistentCache"] = originalCache; });

            const cacheRead = deferred();
            const resumeCache = deferred();
            const packRead = deferred();
            const resumePack = deferred();
            cache.get = async () => {
                cacheRead.resolve();
                await resumeCache.promise;
                return undefined as never;
            };
            const pack = new StubSource("archive:pack", asset);
            const readPack = pack.get.bind(pack);
            pack.get = async <T extends MinecraftAsset>() => {
                packRead.resolve();
                await resumePack.promise;
                return readPack<T>();
            };

            const loading = load();
            await cacheRead.promise;
            AssetLoader.addSource("pack", pack);
            resumeCache.resolve();
            await packRead.promise;
            if (remove) AssetLoader.removeSource("pack");
            resumePack.resolve();

            t.truthy(await loading);
            t.deepEqual(await cache.keys(), []);
        });
    }
}

for (const { name, change } of [
    { name: "a pack is removed", change: () => { AssetLoader.removeSource("pack"); } },
    { name: "the version changes and is restored", change: () => {
        const version = AssetLoader.version;
        AssetLoader.setVersion("1.20.4");
        AssetLoader.setVersion(version);
    } },
]) {
    test.serial(`raw model skips persistence when ${name} during the load`, async t => {
        const cache = new MemoryCache();
        const originalCache = Models["_persistentCache"];
        Models["_persistentCache"] = cache;
        t.teardown(() => { Models["_persistentCache"] = originalCache; });

        const cacheRead = deferred();
        const resumeCache = deferred();
        cache.get = async () => {
            cacheRead.resolve();
            await resumeCache.promise;
            return undefined as never;
        };
        AssetLoader.addSource("lower", new StubSource("archive:lower", { textures: { all: "block/stone" } }));
        AssetLoader.addSource("pack", new StubSource("archive:pack", { textures: { all: "block/stone" } }));

        const loading = Models.getRaw(AssetKey.parse("models", "minecraft:block/stone"));
        await cacheRead.promise;
        change();
        resumeCache.resolve();

        t.truthy(await loading);
        t.deepEqual(await cache.keys(), []);
    });
}
