import { MineRenderData, MineRenderDatasets } from "../assets/MineRenderData";

const POTION = 373, SPAWN_EGG = 383;

export interface LegacyItem {
    /** Item ID in the selected Minecraft version. */
    id: string;
    /** Durability damage and potion contents that the legacy damage value stored; pass them to `Models.getMerged`. */
    components: Record<string, unknown>;
}

/**
 * Resolves a numeric item ID and damage value from before Minecraft 1.13 for the selected asset version.
 * Blocks resolve to their item form. Returns `undefined` for IDs without an item and for values that are not integers.
 */
export async function resolveLegacyItem(id: number, damage: number = 0, root?: string): Promise<LegacyItem | undefined> {
    return resolveLegacyItemStack(id, damage, await MineRenderData.get("legacyItems", root));
}

/** Resolves a numeric item using a previously loaded `legacyItems` dataset. */
export function resolveLegacyItemStack(id: number, damage: number, data: MineRenderDatasets["legacyItems"]): LegacyItem | undefined {
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(damage)) return undefined;
    if (id === POTION) {
        const potion = data.potions[damage & 127];
        return potion ? { id: damage & 16384 ? "minecraft:splash_potion" : "minecraft:potion", components: { "minecraft:potion_contents": { potion } } } : undefined;
    }
    if (id === SPAWN_EGG) {
        const egg = data.spawnEggs[damage & 255];
        return egg ? { id: egg, components: {} } : undefined;
    }
    const base = data.items[id];
    if (!base) return undefined;
    if (data.variants.includes(id)) {
        return { id: damage === 0 ? base : data.items[`${id}:${damage}`] ?? data.fallbacks[id] ?? base, components: {} };
    }
    return { id: base, components: damage !== 0 && data.durable.includes(id) ? { "minecraft:damage": damage } : {} };
}
