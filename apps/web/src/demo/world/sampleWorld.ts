import { ChunkData, type AnvilChunk, type Block } from "minerender";

// The sample world repeats one 48×48 block tile, so it streams in every direction and its light is computed only once.
// Tile coordinates start at the corner of chunk -1, -1, which puts the middle of chunk 0, 0 at 24, 24.
const SIZE = 48;
const HEIGHT = 32;
const WATER_LEVEL = 11;
const WATER: Block = { type: "minecraft:water", properties: { level: "0" } };
const LAVA: Block = { type: "minecraft:lava", properties: { level: "0" } };
const TORCH: Block = { type: "minecraft:torch" };

type Point = [x: number, y: number, z: number];
/** A chamber with lava on its floor, inside the hill. */
const CHAMBER: Point = [15, 13, 15];
const TUNNELS: { from: Point; to: Point; radius: number }[] = [
    { from: CHAMBER, to: CHAMBER, radius: 5.5 },
    { from: [15, 14, 17], to: [17, 15.5, 32], radius: 2.4 },
    { from: [18, 12, 14], to: [31, 8, 12], radius: 2.8 },
    { from: [31, 8, 12], to: [47, 6, 10], radius: 3.2 }
];
const TORCHES = [[14, 27], [20, 27], [25, 13], [34, 12], [44, 10]];
const TREES = [[5, 33], [10, 42], [25, 4], [38, 4], [44, 22], [43, 43]];
const MOBS = [
    { id: "sheep", x: 22, z: 38, yaw: -30 }, { id: "sheep", x: 18, z: 42, yaw: 60, color: 6 }, { id: "cow", x: 28, z: 24, yaw: -70 },
    { id: "pig", x: 35, z: 18, yaw: 20 }, { id: "chicken", x: 24, z: 44, yaw: -50 }
];

const wrap = (value: number) => (value % SIZE + SIZE) % SIZE;
/** Signed distance on one axis, the short way around the repeating tile. */
const offset = (value: number, center: number) => wrap(value - center + SIZE / 2) - SIZE / 2;
const cell = (x: number, y: number, z: number) => wrap(x) + wrap(z) * SIZE + y * SIZE * SIZE;
/** A repeatable pseudorandom number from 0 to 1. */
const random = (x: number, y: number, z: number) => {
    const value = Math.sin(x * 12.9898 + y * 37.719 + z * 78.233) * 43758.5453;
    return value - Math.floor(value);
};
const isSwamp = (x: number) => x >= 32;

function surface(x: number, z: number): number {
    const bump = (centerX: number, centerZ: number, radius: number) =>
        Math.exp(-(offset(x, centerX) ** 2 + offset(z, centerZ) ** 2) / (2 * radius ** 2));
    const waves = Math.sin(x / SIZE * Math.PI * 4) + Math.cos(z / SIZE * Math.PI * 4);
    return Math.round(13 + waves * 0.6 + 10 * bump(CHAMBER[0], CHAMBER[2], 6.5) + 5 * bump(7, 10, 5) + 3 * bump(22, 8, 4) - 8 * bump(34, 34, 5.5));
}

function isCave(x: number, y: number, z: number): boolean {
    return TUNNELS.some(({ from, to, radius }) => {
        const span = to.map((value, axis) => value - from[axis]);
        const point = [offset(x, (from[0] + to[0]) / 2) + span[0] / 2, y - from[1], offset(z, (from[2] + to[2]) / 2) + span[2] / 2];
        const length = span.reduce((sum, value) => sum + value * value, 0);
        const along = length && Math.max(0, Math.min(1, span.reduce((sum, value, axis) => sum + value * point[axis], 0) / length));
        return Math.hypot(...point.map((value, axis) => value - span[axis] * along)) < radius;
    });
}

function ground(x: number, y: number, z: number, top: number): Block {
    const shore = top <= WATER_LEVEL;
    if (y === top) return { type: shore ? "minecraft:sand" : "minecraft:grass_block" };
    if (y >= top - 2) return { type: shore ? "minecraft:sand" : "minecraft:dirt" };
    const ore = random(x, y, z);
    return { type: ore < 0.015 ? "minecraft:iron_ore" : ore < 0.04 ? "minecraft:coal_ore" : ore < 0.05 ? "minecraft:copper_ore" : "minecraft:stone" };
}

function plant(x: number, z: number): Block | undefined {
    const chance = random(x, 100, z);
    if (chance < 0.12) return { type: "minecraft:short_grass" };
    if (chance < 0.15) return { type: isSwamp(x) ? "minecraft:blue_orchid" : chance < 0.135 ? "minecraft:poppy" : "minecraft:dandelion" };
}

function createBlocks(): (Block | undefined)[] {
    const blocks: (Block | undefined)[] = new Array(SIZE * SIZE * HEIGHT);
    for (let z = 0; z < SIZE; z++) {
        for (let x = 0; x < SIZE; x++) {
            const top = surface(x, z);
            for (let y = 0; y <= Math.max(top, WATER_LEVEL); y++) {
                if (y > top) blocks[cell(x, y, z)] = WATER;
                else if (y === 0 || !isCave(x, y, z)) blocks[cell(x, y, z)] = ground(x, y, z, top);
                else if (y <= CHAMBER[1] - 4 && Math.hypot(x - CHAMBER[0], z - CHAMBER[2]) < 5) blocks[cell(x, y, z)] = LAVA;
            }
            if (top < WATER_LEVEL && isSwamp(x) && random(x, 100, z) < 0.12) blocks[cell(x, WATER_LEVEL + 1, z)] = { type: "minecraft:lily_pad" };
            else if (blocks[cell(x, top, z)]?.type === "minecraft:grass_block") blocks[cell(x, top + 1, z)] = plant(x, z);
        }
    }
    for (const [x, z] of TORCHES) {
        let y = 1;
        while (blocks[cell(x, y, z)]) y++;
        blocks[cell(x, y, z)] = TORCH;
    }
    for (const [x, z] of TREES) {
        const base = surface(x, z) + 1;
        for (let y = base + 2; y <= base + 5; y++) {
            const radius = y < base + 4 ? 2 : 1;
            for (let dz = -radius; dz <= radius; dz++) {
                for (let dx = -radius; dx <= radius; dx++) {
                    if (Math.abs(dx) === radius && Math.abs(dz) === radius && (y === base + 5 || random(x + dx, y, z + dz) < 0.5)) continue;
                    blocks[cell(x + dx, y, z + dz)] = { type: "minecraft:oak_leaves" };
                }
            }
        }
        for (let y = base; y < base + 5; y++) blocks[cell(x, y, z)] = { type: "minecraft:oak_log", properties: { axis: "y" } };
    }
    return blocks;
}

/** How much light a block takes away, as in the game: solid blocks stop it, water, lava, and leaves dim it. */
function opacity(block: Block | undefined): number {
    if (!block || /torch|grass$|poppy|dandelion|orchid|lily_pad/.test(block.type)) return 0;
    return /water|lava|leaves/.test(block.type) ? 1 : 15;
}

/** Spreads light to neighboring cells, one level darker per block. */
function spread(levels: Uint8Array, blocks: (Block | undefined)[]): void {
    const queue = [...levels.keys()].filter(index => levels[index] > 1);
    for (const index of queue) {
        const x = index % SIZE, z = Math.floor(index / SIZE) % SIZE, y = Math.floor(index / SIZE / SIZE);
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
            if (y + dy < 0 || y + dy >= HEIGHT) continue;
            const next = cell(x + dx, y + dy, z + dz);
            const level = levels[index] - Math.max(1, opacity(blocks[next]));
            if (level <= levels[next]) continue;
            levels[next] = level;
            queue.push(next);
        }
    }
}

function createLight(blocks: (Block | undefined)[]): { block: Uint8Array; sky: Uint8Array } {
    const block = Uint8Array.from(blocks, value => value === LAVA ? 15 : value === TORCH ? 14 : 0);
    const sky = new Uint8Array(blocks.length);
    for (let column = 0; column < SIZE * SIZE; column++) {
        for (let index = column + (HEIGHT - 1) * SIZE * SIZE; index >= 0 && !opacity(blocks[index]); index -= SIZE * SIZE) sky[index] = 15;
    }
    spread(block, blocks);
    spread(sky, blocks);
    return { block, sky };
}

function createTile() {
    const blocks = createBlocks();
    return { blocks, light: createLight(blocks) };
}
let tile: ReturnType<typeof createTile> | undefined;

/** Generates any chunk of the sample world in the form a save file would provide, with biomes, light, and mobs. */
export function sampleChunk(x: number, z: number): AnvilChunk {
    const { blocks, light } = tile ??= createTile();
    const startX = wrap(x * 16 + 16), startZ = wrap(z * 16 + 16);
    const sections = [0, 1].map(y => {
        const data = new ChunkData();
        const packed = { block: new Uint8Array(2048), sky: new Uint8Array(2048) };
        for (let index = 0; index < 4096; index++) {
            const source = cell(startX + index % 16, y * 16 + (index >> 8), startZ + (index >> 4) % 16);
            const block = blocks[source];
            if (block) data.set(index, block);
            for (const channel of ["block", "sky"] as const) packed[channel][index >> 1] |= light[channel][source] << (index & 1) * 4;
        }
        return { y, data, light: packed, biomes: new Array<string>(64).fill(isSwamp(startX) ? "minecraft:swamp" : "minecraft:plains") };
    });
    const entities = MOBS.filter(mob => Math.floor(mob.x / 16) === startX / 16 && Math.floor(mob.z / 16) === startZ / 16).map(mob => ({
        position: [x * 16 + mob.x % 16 + 0.5, surface(mob.x, mob.z) + 1, z * 16 + mob.z % 16 + 0.5] as [number, number, number],
        nbt: {
            type: "compound", value: {
                id: { type: "string", value: `minecraft:${mob.id}` },
                Rotation: { type: "list", value: { type: "float", value: [mob.yaw, 0] } },
                ...(mob.color !== undefined && { Color: { type: "byte", value: mob.color } })
            }
        }
    }));
    return { x, z, sections, lightValid: true, entities };
}
