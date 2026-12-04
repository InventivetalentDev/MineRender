import { Matrix4 } from "three";
import { AssetKey } from "./AssetKey";
import { Entities } from "./Entities";
import { AssetLoader } from "./AssetLoader";
import { AssetParser } from "./source";
import { Caching } from "../cache/Caching";
import type { EntityLayer, EntityModel, EntityModelPart, EntityTransformOp } from "../entity/EntityModel";
import type { MinecraftAsset } from "../MinecraftAsset";
import type { BlockState } from "../model/block/BlockState";
import type { BlockStateProperties } from "../model/block/BlockStateProperties";
import { BlockStateResolver } from "../model/block/BlockStateResolver";
import type { TripleArray } from "../model/Model";
import type { Maybe } from "../util";
import { logger } from "../util/log";

const log = logger("BlockEntities");

/** One model drawn by a block-entity renderer. */
export interface BlockEntityPart {
    model: string;
    /** Model layer; defaults to "main". */
    layer?: string;
    /** Set only when the texture differs from the layer's default. */
    textureLocation?: string;
    /** Replaces the model's own root transform. */
    transform?: EntityTransformOp[];
    /** Replaces values in the baked poses of named model parts; `root` is the layer's root part. */
    pose?: Record<string, Partial<EntityModelPart["pose"]>>;
    /** Blockstate multipart syntax: every property must match, and "a|b" matches either value. */
    when?: Record<string, string>;
}

/** Degrees per property value, or degrees per unit of a numeric property. */
export type BlockEntityRotation = { property: string; degrees: Record<string, number> } | { property: string; step: number };

/** Models and state-dependent placement for one block ID in the block-entity index. */
export interface BlockEntityEntry {
    parts: BlockEntityPart[];
    rotation?: BlockEntityRotation;
    /** Offset in model units, applied before the rotation. */
    translation?: TripleArray;
}

/** The dataset's `blocks.json`: block ID to the models its block-entity renderer draws. */
export type BlockEntityIndex = MinecraftAsset & { [block: string]: BlockEntityEntry };

/** Parts and placement selected by {@link BlockEntities.resolve} for a block's properties. */
export interface ResolvedBlockEntity {
    parts: BlockEntityPart[];
    /** Degrees counter-clockwise seen from above, about the block's vertical centre axis. */
    rotation: number;
    translation: TripleArray;
}

/** Blocks whose renderer draws a screen-space starfield instead of an entity model. An index entry replaces it. */
export type EndPortalBlock = "minecraft:end_portal" | "minecraft:end_gateway";

/** Resolves blockstate properties into the entity models used to draw chests, beds, and other block entities. */
export class BlockEntities {

    /**
     * Loads the block index of a version. Versions and sources without one yield an empty index, and so does
     * a failed load: the index is optional, and blocks must not retry or fail with it one by one. The empty
     * result is cached like any other; `Caching.clear()` or `AssetLoader.setVersion()` forces a new attempt.
     */
    public static async getIndex(root?: string): Promise<BlockEntityIndex> {
        // The index sits next to the namespace directories, at <root>/entity-models/blocks.json.
        const key = new AssetKey("entity-models", "blocks", undefined, undefined, undefined, ".json", root);
        key.rootType = undefined!;
        const index = await Caching.blockEntityIndexCache.get(key.serialize(), async () => {
            try {
                key.root = await Entities.getDatasetRoot(root);
                return await AssetLoader.get<BlockEntityIndex>(key, AssetParser.JSON) ?? {};
            } catch (error) {
                log.warn("Could not load the block entity index; blocks such as chests, which have no block model geometry, are not drawn", error);
                return {};
            }
        });
        return index ?? {};
    }

    /** Whether the block ID, such as `minecraft:end_portal`, is drawn by the end portal renderer. */
    public static isEndPortal(index: BlockEntityIndex, block: string): block is EndPortalBlock {
        return (block === "minecraft:end_portal" || block === "minecraft:end_gateway") && !this.entry(index, block);
    }

    /**
     * Whether the block draws entity models in this state, in addition to its block model. Such blocks keep individual
     * objects in a world. Omitted properties take their default values.
     */
    public static async hasRenderer(blockState: BlockState, properties?: BlockStateProperties): Promise<boolean> {
        const key = blockState.key;
        if (!key) return false;
        const index = await this.getIndex(key.root), id = key.toNamespacedString();
        if (this.isEndPortal(index, id)) return true;
        return !!this.entry(index, id) && !!this.resolve(index, id, { ...await BlockStateResolver.defaults(blockState), ...properties });
    }

    /** The index entry of a block ID such as `minecraft:chest`. */
    public static entry(index: BlockEntityIndex, block: string): Maybe<BlockEntityEntry> {
        const entry = Object.prototype.hasOwnProperty.call(index, block) ? index[block] : undefined;
        return Array.isArray(entry?.parts) ? entry : undefined;
    }

    /** Selects the parts and placement for a block ID such as `minecraft:chest`; undefined when nothing is drawn. */
    public static resolve(index: BlockEntityIndex, block: string, state: BlockStateProperties = {}): Maybe<ResolvedBlockEntity> {
        const entry = this.entry(index, block);
        if (!entry) return undefined;
        // Default block states may hold booleans, numbers and upper-case enum names.
        const value = (property: string) => String(state[property]).toLowerCase();
        const parts = entry.parts.filter(part => Object.entries(part.when ?? {})
            .every(([property, values]) => String(values).split("|").includes(value(property))));
        if (!parts.length) return undefined;
        let rotation = 0;
        if (entry.rotation) {
            const selected = value(entry.rotation.property);
            rotation = "degrees" in entry.rotation ? entry.rotation.degrees[selected] : Number(selected) * entry.rotation.step;
            if (!Number.isFinite(rotation)) rotation = 0;
        }
        return { parts, rotation, translation: entry.translation ?? [0, 0, 0] };
    }

    /** Placement in block space (0..16 per axis), applied on top of the model's own transform. */
    public static matrix(resolved: ResolvedBlockEntity, matrix: Matrix4 = new Matrix4()): Matrix4 {
        return matrix.makeTranslation(8, 0, 8)
            .multiply(new Matrix4().makeRotationY(resolved.rotation * Math.PI / 180))
            .multiply(new Matrix4().makeTranslation(resolved.translation[0] - 8, resolved.translation[1], resolved.translation[2] - 8));
    }

    /** Copies a loaded model with the part's transform and pose, leaving the cached model unchanged. */
    public static applyPart(model: EntityModel, part: BlockEntityPart): EntityModel {
        const { transform = model.transform, pose } = part;
        if (!pose) return { ...model, transform };
        // As in animations, `root` is the layer's root part, even when a part further down has the same name.
        const { root, ...parts } = pose;
        const posePart = (source: EntityModelPart, override?: Partial<EntityModelPart["pose"]>): EntityModelPart => ({
            ...source, pose: { ...source.pose, ...override },
            children: Object.fromEntries(Object.entries(source.children).map(([name, child]) =>
                [name, posePart(child, Object.prototype.hasOwnProperty.call(parts, name) ? parts[name] : undefined)]))
        });
        const poseLayer = <T extends EntityLayer>(source: T): T => ({ ...source, layer: { ...source.layer, root: posePart(source.layer.root, root) } });
        return {
            ...poseLayer(model), transform,
            layers: model.layers && Object.fromEntries(Object.entries(model.layers).map(([name, layer]) => [name, poseLayer(layer)]))
        };
    }

}
