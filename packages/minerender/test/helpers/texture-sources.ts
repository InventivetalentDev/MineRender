import type { ExecutionContext } from "ava";
import { AssetLoader } from "../../src/assets/AssetLoader";
import { AssetParser } from "../../src/assets/source/parser/AssetParsers";
import { ModelTextures } from "../../src/assets/ModelTextures";

/** Answers `AssetLoader.getFirst` for images from the test's `ModelTextures.preload` stub. */
export function installPreloadedTextureSource(t: ExecutionContext) {
    const getFirst = AssetLoader.getFirst;
    AssetLoader.getFirst = (async (keys, parser) => {
        if (parser !== AssetParser.IMAGE) return getFirst.call(AssetLoader, keys, parser);
        for (const key of keys) {
            const asset = await ModelTextures.preload(key);
            if (asset) return { key, asset };
        }
        return undefined;
    }) as typeof AssetLoader.getFirst;
    t.teardown(() => { AssetLoader.getFirst = getFirst; });
}
