import test from "ava";
import { resolveLegacyItem, shutdown } from "../src";
import { installMineRenderDataFixtures } from "./helpers/minerender-data";

test.after.always(() => shutdown());

test.serial("numeric items resolve by ID and damage", async t => {
    t.teardown(installMineRenderDataFixtures());
    for (const [id, damage, expected] of [
        [1, 0, "minecraft:stone"], [1, 1, "minecraft:granite"], [1, 99, "minecraft:stone"],
        [35, 14, "minecraft:red_wool"], [263, 1, "minecraft:charcoal"], [397, 3, "minecraft:player_head"],
        [355, 0, "minecraft:red_bed"], [355, 99, "minecraft:white_bed"], [383, 50, "minecraft:creeper_spawn_egg"],
        [276, 0, "minecraft:diamond_sword"], [280, 5, "minecraft:stick"]
    ] as const) {
        t.deepEqual(await resolveLegacyItem(id, damage), { id: expected, components: {} }, `${id}:${damage}`);
    }
    t.is((await resolveLegacyItem(1))?.id, "minecraft:stone");
    t.deepEqual(await resolveLegacyItem(276, 10), { id: "minecraft:diamond_sword", components: { "minecraft:damage": 10 } });
    const healing = { "minecraft:potion_contents": { potion: "minecraft:strong_healing" } };
    t.deepEqual(await resolveLegacyItem(373, 8229), { id: "minecraft:potion", components: healing });
    t.deepEqual(await resolveLegacyItem(373, 16421), { id: "minecraft:splash_potion", components: healing });
    for (const [id, damage] of [[9999, 0], [-1, 0], [383, 0], [373, NaN], [276, 1.5], [1.5, 0]]) t.is(await resolveLegacyItem(id, damage), undefined);
});
