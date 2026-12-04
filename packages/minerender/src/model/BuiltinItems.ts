import { DYE_COLORS, type DyeColor } from "../assets/BannerPatterns";
import type { SpecialItemRenderer } from "./Model";

/**
 * The renderer of a vanilla item whose model ends at `builtin/entity`, as 1.21.4 and later name it in the item definition.
 * Undefined for other items.
 */
export function getBuiltinItemRenderer(itemId: string): SpecialItemRenderer | undefined {
    if (!itemId.startsWith("minecraft:")) return undefined;
    const id = itemId.slice("minecraft:".length);
    switch (id) {
        case "chest": return { type: "chest", texture: "minecraft:normal" };
        case "ender_chest": return { type: "chest", texture: "minecraft:ender" };
        case "trapped_chest": return { type: "chest", texture: "minecraft:trapped" };
        case "shulker_box": return { type: "shulker_box", texture: "minecraft:shulker" };
        case "shield":
        case "conduit":
        case "decorated_pot":
        case "player_head": return { type: id };
        case "skeleton_skull":
        case "wither_skeleton_skull":
        case "zombie_head":
        case "creeper_head":
        case "dragon_head":
        case "piglin_head": return { type: "head", kind: id.replace(/_(skull|head)$/, "") };
    }
    const match = /^(.*)_(banner|bed|shulker_box)$/.exec(id);
    if (!match || !Object.prototype.hasOwnProperty.call(DYE_COLORS, match[1])) return undefined;
    const color = match[1] as DyeColor;
    if (match[2] === "banner") return { type: "banner", color };
    if (match[2] === "bed") return { type: "bed", texture: `minecraft:${color}` };
    return { type: "shulker_box", texture: `minecraft:shulker_${color}` };
}
