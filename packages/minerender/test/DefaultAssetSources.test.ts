import test from "ava";
import { AssetKey, AssetLoader, AssetParser, HostedAssetSource, Requests, shutdown } from "../src";

test.after.always(() => shutdown());

test.serial("changing the version updates hosted requests and serialized asset keys", async t => {
    const originalRoot = AssetLoader.ROOT;
    const originalSources = [...AssetLoader["_SOURCES"]];
    const originalRequest = Requests.mcAssetRequest;
    t.teardown(() => {
        AssetLoader.ROOT = originalRoot;
        AssetLoader["_SOURCES"] = originalSources;
        Requests.mcAssetRequest = originalRequest;
    });

    const urls: string[] = [];
    Requests.mcAssetRequest = async request => {
        urls.push(request.url);
        return { data: {}, status: 200, statusText: "OK", headers: new Headers(), url: request.url };
    };
    const key = new AssetKey("minecraft", "stone", "models", "block");
    const originalKey = key.serialize();
    await AssetLoader.get(key, AssetParser.MODEL);

    AssetLoader.setVersion("1.20.4");
    await AssetLoader.get(key, AssetParser.MODEL);

    t.is(AssetLoader.version, "1.20.4");
    t.deepEqual(urls, [
        `${originalRoot}/assets/minecraft/models/block/stone.json`,
        "https://assets.mcasset.cloud/1.20.4/assets/minecraft/models/block/stone.json"
    ]);
    t.not(key.serialize(), originalKey);
    t.is(key.serialize(), "https://assets.mcasset.cloud/1.20.4/assets/models/block/minecraft/stone");
});

test.serial("the vanilla host skips pack namespaces while datasets, explicit roots, and added hosts still load", async t => {
    const originalRoot = AssetLoader.ROOT;
    const originalSources = [...AssetLoader["_SOURCES"]];
    const originalRequest = Requests.mcAssetRequest;
    t.teardown(() => {
        AssetLoader.ROOT = originalRoot;
        AssetLoader["_SOURCES"] = originalSources;
        Requests.mcAssetRequest = originalRequest;
    });

    const urls: string[] = [];
    Requests.mcAssetRequest = async request => {
        urls.push(request.url);
        return { data: {}, status: 200, statusText: "OK", headers: new Headers(), url: request.url };
    };
    AssetLoader.setVersion("1.21.11");
    const root = AssetLoader.ROOT;
    t.truthy(await AssetLoader.get(new AssetKey("minecraft", "stone", "models", "block"), AssetParser.MODEL));
    t.truthy(await AssetLoader.get(new AssetKey("realms", "news", "textures", "gui", "assets", ".png"), AssetParser.JSON));
    t.truthy(await AssetLoader.get(new AssetKey("icons", "icon_16x16", undefined, undefined, "assets", ".png"), AssetParser.JSON));
    for (const key of [
        new AssetKey("example", "blade", "models", "item"),
        new AssetKey("example", "blade", "textures", "item", "assets", ".png.mcmeta"),
        new AssetKey("example", "tools", "tags", "item", "data", ".json"),
        new AssetKey("example", "blade", "models", "item", "assets", ".json", "https://assets.mcasset.cloud/1.20.4")
    ]) {
        t.is(await AssetLoader.get(key, AssetParser.JSON), undefined);
    }
    // Dataset keys clear the default `assets` root type, as MineRenderData does.
    const manifest = new AssetKey("minerender-data", "manifest", undefined, undefined, undefined, ".json");
    manifest.rootType = undefined!;
    t.truthy(await AssetLoader.get(manifest, AssetParser.JSON));
    t.truthy(await AssetLoader.get(new AssetKey("example", "blade", undefined, undefined, "entity-models", ".json"), AssetParser.JSON));
    t.deepEqual(urls, [
        `${root}/assets/minecraft/models/block/stone.json`,
        `${root}/assets/realms/textures/gui/news.png`,
        `${root}/assets/icons/icon_16x16.png`,
        `${root}/minerender-data/manifest.json`,
        `${root}/entity-models/example/blade.json`
    ]);

    urls.length = 0;
    t.truthy(await AssetLoader.get(new AssetKey("example", "blade", "models", "item", "assets", ".json", "https://mirror.invalid"), AssetParser.JSON));
    t.deepEqual(urls, ["https://mirror.invalid/assets/example/models/item/blade.json"]);

    urls.length = 0;
    AssetLoader.addSource("mirror", new HostedAssetSource("https://mirror.invalid", { retryDefaults: false }));
    t.truthy(await AssetLoader.get(new AssetKey("example", "blade", "models", "item"), AssetParser.JSON));
    t.deepEqual(urls, ["https://mirror.invalid/assets/example/models/item/blade.json"]);
});
