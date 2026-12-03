import { AssetLoadError, AssetSource } from "./AssetSource";
import { BlockState, Model, TextureAsset } from "../../model";
import type { RequestConfig, RequestResponse } from "../../request";
import { Maybe } from "../../util";
import { logger } from "../../util/log";
import { MinecraftTextureMeta } from "../../MinecraftTextureMeta";
import { NBTAsset, NBTHelper } from "../../nbt";
import { ImageLoader } from "../../image";
import { ListAsset } from "../../ListAsset";
import { MinecraftAsset } from "../../MinecraftAsset";
import { AssetKey } from "../AssetKey";
import { DEFAULT_NAMESPACE } from "../AssetDefaults";
import { RequestError, Requests } from "../../request";
import { AssetLoader } from "../AssetLoader";
import { AssetParser } from "./parser";
import { ResponseParser } from "./parser";
import { merge } from "../../util/_internal/merge";
import { Caching } from "../../cache/Caching";

const BINARY_TIMEOUT = 60_000;

const VANILLA_HOST = "https://assets.mcasset.cloud/";
// Every namespace in the vanilla client's assets and data directories.
const VANILLA_NAMESPACES = [DEFAULT_NAMESPACE, "realms", "icons"];
// Cached for a directory whose list is missing, so its other files don't request the list again.
const NO_LIST = {} as ListAsset;

const log = logger("HostedAssetSource");

const DEFAULT_OPTIONS: HostedAssetSourceOptions = {
    retryDefaults: true
}

/** Loads assets over HTTP from a Minecraft directory tree rooted at the constructor's URL. */
export class HostedAssetSource extends AssetSource {

    static readonly MODEL: ResponseParser<Model> = {
        config(request: RequestConfig) {
        },
        parse(response: RequestResponse): Maybe<Model> {
            return response.data as Model;
        }
    }
    static readonly BLOCKSTATE: ResponseParser<BlockState> = {
        config(request: RequestConfig) {
        },
        parse(response: RequestResponse): Maybe<BlockState> {
            return response.data as BlockState;
        }
    }
    static readonly META: ResponseParser<MinecraftTextureMeta> = {
        config(request: RequestConfig) {
            // request.responseType = "arraybuffer";
        },
        parse(response: RequestResponse): Maybe<MinecraftTextureMeta> {
            return response.data as MinecraftTextureMeta;
        }
    }
    static readonly NBT: ResponseParser<NBTAsset> = {
        config(request: RequestConfig) {
            request.responseType = "arraybuffer";
        },
        parse(response: RequestResponse): Promise<Maybe<NBTAsset>> {
            return NBTHelper.fromBuffer(response.data);
        }
    }
    static readonly IMAGE: ResponseParser<TextureAsset> = {
        config(request: RequestConfig) {
            request.responseType = "arraybuffer";
        },
        async parse(response: RequestResponse): Promise<Maybe<TextureAsset>> {
            return await ImageLoader.processResponse(response) as TextureAsset;
        }
    }
    static readonly LIST: ResponseParser<ListAsset> = {
        config(request: RequestConfig) {
        },
        parse(response: RequestResponse): Maybe<ListAsset> {
            return response.data as ListAsset;
        }
    }
    static readonly JSON: ResponseParser<any> = {
        config(request: RequestConfig) {
        },
        parse(response: RequestResponse): Maybe<any> {
            return response.data;
        }
    }
    static readonly BINARY: ResponseParser<BinaryAsset> = {
        config(request: RequestConfig) {
            request.timeout = BINARY_TIMEOUT;
            request.responseType = "arraybuffer";
        },
        parse(response: RequestResponse): BinaryAsset {
            return { data: new Uint8Array(response.data as ArrayBuffer) };
        }
    }

    static readonly PARSER_MAP: Map<AssetParser, ResponseParser<any>> = new Map<AssetParser, ResponseParser<any>>([
        [AssetParser.MODEL, HostedAssetSource.MODEL],
        [AssetParser.BLOCKSTATE, HostedAssetSource.BLOCKSTATE],
        [AssetParser.META, HostedAssetSource.META],
        [AssetParser.NBT, HostedAssetSource.NBT],
        [AssetParser.IMAGE, HostedAssetSource.IMAGE],
        [AssetParser.LIST, HostedAssetSource.LIST],
        [AssetParser.JSON, HostedAssetSource.JSON],
        [AssetParser.BINARY, HostedAssetSource.BINARY],
    ]);

    /** Retries missing assets with the `minecraft` namespace and default root. Other failures reject. */
    public async loadOrRetryWithDefaults<T extends MinecraftAsset>(key: AssetKey, parser: ResponseParser<T>): Promise<Maybe<T>> {
        const direct = await this.load<T>(key, parser);
        if (typeof direct !== "undefined") {
            return direct;
        }
        if (key.namespace !== DEFAULT_NAMESPACE) {
            log.debug("Retrying", key, "with default namespace");
            // Try on the same host but with default minecraft: namespace
            const namespaceKey = new AssetKey(DEFAULT_NAMESPACE, key.path, key.assetType, key.type, key.rootType, key.extension, key.root);
            const namespaced = await this.load<T>(namespaceKey, parser);
            if (typeof namespaced !== "undefined") {
                return namespaced;
            }
            if ((typeof key.root !== "undefined" && key.root !== AssetLoader.ROOT) || (typeof this.root !== "undefined" && this.root !== AssetLoader.ROOT)) {
                log.debug("Retrying", key, "with default root+namespace");
                // Try both defaults
                const namespacedRootedKey = new AssetKey(DEFAULT_NAMESPACE, key.path, key.assetType, key.type, key.rootType, key.extension, AssetLoader.ROOT);
                const namespacedRooted = await this.load<T>(namespacedRootedKey, parser);
                if (typeof namespacedRooted !== "undefined") {
                    return namespacedRooted;
                }
            }
        } else if ((typeof key.root !== "undefined" && key.root !== AssetLoader.ROOT) || (typeof this.root !== "undefined" && this.root !== AssetLoader.ROOT)) {
            log.debug("Retrying", key, "with default root");
            // Try on default root
            const rootKey = new AssetKey(key.namespace, key.path, key.assetType, key.type, key.rootType, key.extension, AssetLoader.ROOT);
            const rooted = await this.load<T>(rootKey, parser);
            if (typeof rooted !== "undefined") {
                return rooted;
            }
        }
        return undefined;
    }


    protected async load<T extends MinecraftAsset>(key: AssetKey, parser: ResponseParser<T>): Promise<Maybe<T>> {
        const basePath = this.assetBasePath(key);
        const vanilla = basePath.startsWith(VANILLA_HOST);
        // The vanilla host has no files in a resource pack's own namespace, so those lookups miss without a request.
        if ((key.rootType === "assets" || key.rootType === "data") && !VANILLA_NAMESPACES.includes(key.namespace)
            && vanilla) {
            return undefined;
        }
        const url = `${ basePath }${ key.type !== undefined ? key.type + '/' : '' }${ key.path }${ key.extension }`;
        if (key.extension?.endsWith(".mcmeta") && (vanilla || (key.root ?? this.root) === AssetLoader.ROOT)) {
            const directoryEnd = url.lastIndexOf("/") + 1;
            const listUrl = `${url.slice(0, directoryEnd)}_list.json`;
            const list = await Caching.listAssetCache.get(listUrl, async () => {
                const index = await this.request({ url: listUrl }, HostedAssetSource.LIST);
                if (index !== undefined) return index;
                // A missing list on mcasset.cloud means the directory itself is missing. Other hosts may have no lists.
                return vanilla ? { files: [], directories: [] } : NO_LIST;
            }).catch(() => undefined);
            if (Array.isArray(list?.files) && !list.files.includes(url.slice(directoryEnd))) return undefined;
        }
        const request: RequestConfig = { url };
        try {
            return await this.request(request, parser);
        } catch (cause) {
            throw new AssetLoadError(this, key, request.url, cause);
        }
    }

    private async request<T extends MinecraftAsset>(request: RequestConfig, parser: ResponseParser<T>): Promise<Maybe<T>> {
        log.debug("Loading", request.url);
        parser.config(request);
        let response: RequestResponse;
        try {
            response = await Requests.mcAssetRequest(request);
        } catch (cause) {
            // HTTP 404 is the only request failure that permits source fallback.
            if (cause instanceof RequestError && cause.response?.status === 404) {
                return undefined;
            }
            throw cause;
        }
        if (response.data === undefined) {
            throw new Error("Asset response has no data");
        }
        return parser.parse(response);
    }

    public assetBasePath(key: AssetKey) {
        return `${ key.root ?? this.root ?? AssetLoader.ROOT }/${ key.rootType !== undefined ? key.rootType + '/' : '' }${ key.namespace !== undefined ? key.namespace + '/' : '' }${ key.assetType !== undefined ? key.assetType + '/' : '' }`;
    }

    private readonly _root: string;
    private readonly _options: HostedAssetSourceOptions;

    /**
     * Creates a hosted source for {@link AssetLoader.addSource}.
     * Set `options.retryDefaults` to `false` to restrict lookups to the requested namespace and root.
     */
    public constructor(root: string, options?: Partial<HostedAssetSourceOptions>) {
        super();
        this._root = root;
        this._options = merge({}, DEFAULT_OPTIONS, options ?? {});
    }

    public get root(): string {
        return this._root;
    }

    public get cacheId(): string {
        return `hosted:${this._root}`;
    }

    public get options(): HostedAssetSourceOptions {
        return this._options;
    }

    public get<T extends MinecraftAsset>(key: AssetKey, parser: AssetParser): Promise<Maybe<T>> {
        const responseParser = HostedAssetSource.PARSER_MAP.get(parser) as ResponseParser<T>;
        if (this.options.retryDefaults && !(key.rootType === undefined && key.namespace === "minerender-data")) {
            return this.loadOrRetryWithDefaults(key, responseParser);
        }
        return this.load(key, responseParser);
    }

}

interface HostedAssetSourceOptions {
    retryDefaults: boolean;
}

/** Encoded asset bytes loaded without JSON or image decoding. */
export interface BinaryAsset extends MinecraftAsset {
    data: Uint8Array;
}
