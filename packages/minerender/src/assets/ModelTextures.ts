import { Maybe } from "../util/util";
import { TextureAsset } from "../model/Model";
import { Caching } from "../cache/Caching";
import { AssetLoader } from "./AssetLoader";
import { CompatImage } from "../canvas/CanvasCompat";
import { ImageLoader } from "../image/ImageLoader";
import { ExtractableImageData } from "../ExtractableImageData";
import { MinecraftTextureMeta } from "../MinecraftTextureMeta";
import { PersistentCache } from "../cache/PersistentCache";
import { AssetKey } from "./AssetKey";
import { AssetParser } from "./source/parser/AssetParsers";

/** Loads texture pixels and `.mcmeta` files through the active asset sources. */
export class ModelTextures {

    private static _persistentMetaCache: PersistentCache | undefined;

    private static get PERSISTENT_META_CACHE(): PersistentCache {
        return this._persistentMetaCache ??= PersistentCache.open("minerender-texturemeta");
    }

    /** Loads and decodes a texture into a readable canvas, or returns `undefined` when missing. */
    public static async get(key: AssetKey): Promise<Maybe<ExtractableImageData>> {
        const keyStr = key.serialize();
        const pending = this.preload(key);
        const cached = Caching.textureAssetCache.getIfPresent(keyStr);
        try {
            const asset = await pending;
            if (asset) {
                return await ImageLoader.infoToCanvasData(asset);
            }
            return undefined;
        } catch (err) {
            // Discard corrupt encoded bytes, but preserve any newer load for this key.
            if (cached && Caching.textureAssetCache.getIfPresent(keyStr) === cached) {
                Caching.textureAssetCache.invalidate(keyStr);
            }
            throw err;
        }
    }

    /** Fetches and caches encoded texture bytes without decoding the pixels. */
    public static async preload(key: AssetKey): Promise<Maybe<TextureAsset>> {
        const keyStr = key.serialize();
        return Caching.textureAssetCache.get(keyStr, k => {
            return AssetLoader.get<TextureAsset>(key, AssetParser.IMAGE).then(asset => {
                if (asset)
                    asset.key = key;
                return asset;
            })
        })
    }

    /**
     * Returns the first key with a texture, trying every key in one asset source before the next source.
     * Returns the first key when none has a texture.
     * Minecraft 26.1 moved several entity textures, so one texture can have a different path in each version.
     */
    public static async findFirst(keys: readonly [AssetKey, ...AssetKey[]]): Promise<AssetKey> {
        const selected = await Caching.entityTextureCache.get(keys.map(key => key.serialize()).join(" "), async () => {
            const generation = Caching.generation;
            const found = await AssetLoader.getFirst<TextureAsset>(keys, AssetParser.IMAGE);
            if (!found) return undefined;
            found.asset.key = found.key;
            // A cache clear during the lookup must not restore an older source's texture.
            if (generation === Caching.generation) Caching.textureAssetCache.put(found.key.serialize(), found.asset);
            return found.key;
        });
        return selected || keys[0];
    }

    /** Loads a texture's `.mcmeta` file, or returns `undefined` when no metadata file exists. */
    public static async getMeta(key: AssetKey): Promise<Maybe<MinecraftTextureMeta>> {
        if (!key.extension || !key.extension.endsWith(".mcmeta")) {
            key = Object.assign(new AssetKey("", ""), key);
            key.extension += ".mcmeta";
        }
        const keyStr = key.serialize();

        const meta = await Caching.textureMetaCache.get(keyStr, k => {
            return this.PERSISTENT_META_CACHE.getOrLoad(AssetLoader.persistentKey(keyStr), async k1 => {
                const asset = await AssetLoader.get<MinecraftTextureMeta>(key, AssetParser.META);
                if (asset) asset.key = key;
                return asset ?? Caching.MISSING;
            }, AssetLoader.trackSources());
        });
        return meta === Caching.MISSING ? undefined : meta;
    }

    /** Clears persisted texture metadata. Use {@link Caching.clear} to discard in-memory textures and metadata. */
    public static async clearCache() {
        await this.PERSISTENT_META_CACHE.clear();
    }

}
