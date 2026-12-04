import { BUILTIN_ENTITY, BUILTIN_GENERATED, ItemModel, Model } from "./Model";
import { Models } from "../assets/Models";
import { merge } from "../util/_internal/merge";
import { Assets } from "../assets/Assets";
import { AssetKey } from "../assets/AssetKey";
import { DisplayTransforms } from "./DisplayTransforms";
import { getBuiltinItemRenderer } from "./BuiltinItems";

/** Resolves Java model inheritance, with child elements and display poses overriding their parents. */
export class ModelMerger {

    /** Loads the parent chain and returns a merged model without modifying the supplied definition. */
    public static async mergeWithParents(model: Model): Promise<Model> {
        const parts = (model as ItemModel).parts;
        if (parts) return { ...model, parts: await Promise.all(parts.map(part => this.mergeWithParents(part))) } as ItemModel;
        const models = await this.collectAllParents(model);
        let merged: Model = {};
        for (const definition of [...models, model]) {
            const source = { ...definition, ...(definition.textures && { textures: this.textureNames(definition.textures) }) };
            const inheritedDisplay = merged.display;
            merged = merge.withOptions({ mergeArrays: false }, merged, source);
            if (source.display) {
                // Each supplied pose replaces the parent's whole entry, including omitted components.
                merged.display = { ...inheritedDisplay, ...DisplayTransforms.withHandFallbacks(source.display) };
            }
        }
        merged.hierarchy = models.map(m => m.parent).filter(p => `${p}`) as string[];
        merged.hierarchy.push(`${merged.parent}`);
        if ((model as ItemModel).components) (merged as ItemModel).components = (model as ItemModel).components;
        const item = merged as ItemModel;
        const { itemId } = model as ItemModel;
        const builtin = (models[0] ?? model).parent;
        if ((builtin === BUILTIN_ENTITY || builtin === `minecraft:${BUILTIN_ENTITY}`) && itemId && !item.special) {
            const special = getBuiltinItemRenderer(itemId);
            if (special) item.special = special;
        }
        // delete merged.parent;
        return merged;
    }

    /**
     * Minecraft 26.1 allows `{ "sprite": "block/glass", "force_translucent": true }` in place of a texture name.
     * The flag only selects vanilla's translucent layer. MineRender blends by the texture's own alpha, so the name is enough.
     */
    private static textureNames(textures: NonNullable<Model["textures"]>): NonNullable<Model["textures"]> {
        return Object.fromEntries(Object.entries<string | { sprite: string }>(textures)
            .map(([key, texture]) => [key, typeof texture === "object" && texture ? texture.sprite : texture]));
    }

    protected static async collectAllParents(model: Model): Promise<Model[]> {
        if (!model.parent) {
            return [];
        }
        const models: Model[] = [];
        const parentKey = AssetKey.parse("models", model.parent);
        const parentPath = parentKey.getFullPath();
        if (parentKey.namespace === "minecraft" && (parentPath === BUILTIN_ENTITY || parentPath === BUILTIN_GENERATED)) return models;
        parentKey.root = model.key?.root;
        const parentModel = await Models.getRaw(parentKey);
        if (parentModel) {
            models.unshift(parentModel);
            models.unshift(...await this.collectAllParents(parentModel));
        }
        return models;
    }

}
