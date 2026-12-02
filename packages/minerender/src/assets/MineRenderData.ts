import { parseRelease, nearestRelease } from "./_versions/DatasetVersions";
import { AssetKey } from "./AssetKey";
import { AssetLoader } from "./AssetLoader";
import { AssetParser } from "./source/parser/AssetParsers";
import { Caching } from "../cache/Caching";
import type { BlockStatePropertyDefaults } from "../model/block/BlockStateProperties";
import type { BiomeColorKind } from "./Biomes";
import type { RenameKind } from "./Renames";

export interface MineRenderDatasets {
    itemDefaults: Record<string, Record<string, unknown>>;
    potionColors: {
        effects: Record<string, number>;
        potions: Record<string, { id: string; amplifier: number }[]>;
    };
    blockStates: Record<string, BlockStatePropertyDefaults>;
    blockTints: Record<string, ({ source: "constant"; color: number } | { source: "grass" | "stem" | "redstone" }) & {
        untinted?: number[];
        biome?: BiomeColorKind;
    }>;
    blockCulling: {
        profiles: { type: string; group?: string; kind?: string }[];
        blocks: Record<string, number>;
        groups?: Record<string, string[]>;
    };
    fluids: Record<string, { kind: "water" | "lava"; renderModel: boolean; levelProperty?: string }>;
    dyes: Record<string, { id: number; textureDiffuseColor: number; fireworkColor: number; textColor: number }>;
    legacyBlocks: { blocks: Record<string, string> };
    legacyItems: {
        format: "data-fixer-legacy-items";
        /** Item IDs by numeric ID, or by `id:damage` for variants. */
        items: Record<string, string>;
        /** Numeric IDs whose damage value selects a variant. */
        variants: number[];
        /** Numeric IDs whose damage value is durability. */
        durable: number[];
        /** Items for unlisted damage values of a variant ID, where they differ from damage 0. */
        fallbacks: Record<string, string>;
        potions: Record<string, string>;
        spawnEggs: Record<string, string>;
    };
    renames: { format: "data-fixer-renames"; baseDataVersion: number }
        & Record<RenameKind, Record<string, { registered: boolean; ranges: { before: number; to: string }[] }>>;
}

export interface MineRenderDataManifest {
    schemaVersion: 1;
    minecraftVersion: string;
    dataVersion: number;
    datasets: Partial<Record<keyof MineRenderDatasets, { file: string; sha256: string; bytes: number; provenance: Record<string, unknown> }>>;
    unavailable: Record<string, string>;
    extractor: { repository: string; revision: string; sha256: string };
}

/** The requested asset version and the published data version used for its registries. */
export interface ResolvedMineRenderData {
    requestedVersion: string;
    version: string;
    /** Registry lookup root. Rootless requests still allow registered sources to override this URL. */
    root: string;
    manifest: MineRenderDataManifest;
}

const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Loads extracted Minecraft registries from the active asset sources and version. */
export class MineRenderData {
    /** Loads one registry. Missing files and invalid data reject the request. */
    public static async get<K extends keyof MineRenderDatasets>(dataset: K, root?: string): Promise<MineRenderDatasets[K]> {
        root = root?.replace(/\/+$/, "");
        const scope = AssetLoader.persistentScope;
        const defaultRoot = AssetLoader.ROOT;
        const resolved = await this.resolve(root);
        const entry = resolved.manifest.datasets[dataset];
        if (!entry) throw new Error(`MineRender ${dataset} data is unavailable for ${resolved.version}: ${resolved.manifest.unavailable[dataset] ?? "not listed in the manifest"}`);
        const file = entry.file;
        const requestRoot = resolved.root === (root ?? defaultRoot).replace(/\/+$/, "") ? root : resolved.root;
        return await this.cached(`${requestRoot === undefined ? "sources" : "explicit"}:${resolved.root}/${file}:${entry.sha256}`, scope, defaultRoot, async () => {
            const data = await this.load(file.slice(0, -5), requestRoot);
            if (!this.validDataset(dataset, data)) throw new Error(`Invalid MineRender ${dataset} data at ${resolved.root}/minerender-data/${file}`);
            return data as MineRenderDatasets[K];
        });
    }

    /**
     * Uses the exact version when published. Otherwise, selects the nearest patch in the same
     * release line (older on ties), then the latest earlier release or the oldest published release.
     * Unpublished snapshots reject.
     */
    public static async resolve(root?: string): Promise<ResolvedMineRenderData> {
        const requestRoot = root?.replace(/\/+$/, "");
        const defaultRoot = AssetLoader.ROOT;
        root = (root ?? defaultRoot).replace(/\/+$/, "");
        const scope = AssetLoader.persistentScope;
        return this.cached(`resolve:${requestRoot === undefined ? "sources" : "explicit"}:${root}`, scope, defaultRoot, async () => {
            const requestedVersion = root.slice(root.lastIndexOf("/") + 1);
            let manifest = await this.manifest(root, requestRoot !== undefined && parseRelease(requestedVersion) ? requestedVersion : undefined, requestRoot);
            if (manifest) return { requestedVersion, version: manifest.minecraftVersion, root, manifest };
            const requested = parseRelease(requestedVersion);
            if (!requested) {
                throw new Error(`No MineRender data is published for ${requestedVersion}; automatic fallback requires a release`);
            }
            const base = root.slice(0, root.lastIndexOf("/"));
            const index = await this.cached(`versions:${base}`, scope, defaultRoot, async () => {
                const value = await this.load("versions", base);
                if (!object(value) || !Array.isArray(value.versions)
                    || !value.versions.every(entry => object(entry) && typeof entry.name === "string")) {
                    throw new Error(`Invalid MineRender version index at ${base}/minerender-data/versions.json`);
                }
                return value.versions as { name: string }[];
            });
            const selected = nearestRelease(requestedVersion, index.map(entry => entry.name));
            if (!selected) throw new Error(`No compatible MineRender data is published for ${requestedVersion}`);
            const resolvedRoot = `${base}/${selected}`;
            manifest = await this.manifest(resolvedRoot, selected, resolvedRoot);
            if (!manifest) throw new Error(`Missing MineRender manifest for published version ${selected}`);
            return { requestedVersion, version: selected, root: resolvedRoot, manifest };
        });
    }

    private static async manifest(root: string, expectedVersion: string | undefined, requestRoot?: string): Promise<MineRenderDataManifest | undefined> {
        const data = await this.load("manifest", requestRoot);
        if (data === undefined) return undefined;
        if (!object(data) || data.schemaVersion !== 1 || typeof data.minecraftVersion !== "string" || !Number.isInteger(data.dataVersion)
            || !object(data.unavailable) || !Object.values(data.unavailable).every(value => typeof value === "string")
            || !object(data.datasets) || !Object.values(data.datasets).every(entry => {
                return object(entry) && typeof entry.file === "string" && /^[a-z0-9][a-z0-9._-]*\.json$/.test(entry.file)
                    && typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/.test(entry.sha256);
            }) || (expectedVersion !== undefined && data.minecraftVersion !== expectedVersion)) {
            throw new Error(`Invalid MineRender manifest at ${root}/minerender-data/manifest.json`);
        }
        return data as unknown as MineRenderDataManifest;
    }

    private static load(file: string, root?: string): Promise<unknown> {
        const key = new AssetKey("minerender-data", file, undefined, undefined, undefined, ".json", root);
        key.rootType = undefined!;
        return AssetLoader.get(key, AssetParser.JSON);
    }

    private static async cached<T>(key: string, scope: string, defaultRoot: string, loader: () => Promise<T>): Promise<T> {
        const checkSources = () => {
            if (AssetLoader.persistentScope !== scope || AssetLoader.ROOT !== defaultRoot) throw new Error("Asset sources changed while loading MineRender data; retry the request");
        };
        checkSources();
        return await Caching.mineRenderDataCache.get(scope ? `${scope}\n${key}` : key, async () => {
            const value = await loader();
            checkSources();
            return value;
        }) as T;
    }

    private static validDataset(dataset: keyof MineRenderDatasets, data: unknown): boolean {
        if (!object(data)) return false;
        if (dataset === "potionColors") return object(data.effects) && Object.values(data.effects).every(Number.isInteger)
            && object(data.potions) && Object.values(data.potions).every(effects => Array.isArray(effects)
                && effects.every(effect => object(effect) && typeof effect.id === "string" && Number.isInteger(effect.amplifier)));
        if (dataset === "renames") return data.format === "data-fixer-renames" && Number.isInteger(data.baseDataVersion)
            && ["blocks", "items", "entities"].every(kind => object(data[kind]) && Object.values(data[kind]).every(entry =>
                object(entry) && typeof entry.registered === "boolean" && Array.isArray(entry.ranges) && entry.ranges.length > 0
                && entry.ranges.every(range => object(range) && Number.isInteger(range.before) && typeof range.to === "string")));
        if (dataset === "legacyBlocks") return object(data.blocks) && Object.values(data.blocks).every(value => typeof value === "string");
        if (dataset === "legacyItems") return data.format === "data-fixer-legacy-items"
            && [data.items, data.fallbacks, data.potions, data.spawnEggs].every(table =>
                object(table) && Object.values(table).every(value => typeof value === "string"))
            && [data.variants, data.durable].every(ids => Array.isArray(ids) && ids.every(Number.isInteger));
        if (dataset === "blockCulling") return Array.isArray(data.profiles)
            && data.profiles.every(profile => object(profile) && typeof profile.type === "string")
            && object(data.blocks) && Object.values(data.blocks).every(index => Number.isInteger(index) && index >= 0 && index < data.profiles.length)
            && (data.groups === undefined || object(data.groups) && Object.values(data.groups).every(group =>
                Array.isArray(group) && group.every(type => typeof type === "string")));
        return Object.values(data).every(value => {
            if (!object(value)) return false;
            switch (dataset) {
                case "itemDefaults": return true;
                case "blockStates": return Object.values(value).every(property => object(property) && "default" in property && Array.isArray(property.values));
                case "blockTints": return ["constant", "grass", "stem", "redstone"].includes(value.source)
                    && (value.source !== "constant" || Number.isInteger(value.color))
                    && (value.biome === undefined || ["grass", "foliage", "dry_foliage", "water"].includes(value.biome));
                case "fluids": return ["water", "lava"].includes(value.kind) && typeof value.renderModel === "boolean"
                    && (value.levelProperty === undefined || typeof value.levelProperty === "string");
                case "dyes": return [value.id, value.textureDiffuseColor, value.fireworkColor, value.textColor].every(Number.isInteger);
                default: return false;
            }
        });
    }
}
