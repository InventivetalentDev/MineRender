import test from "ava";
import { BoxGeometry, Float32BufferAttribute } from "three";
import { Env, EnvProvider } from "../src/Env";
import { AssetKey } from "../src/assets/AssetKey";
import { ModelTextures } from "../src/assets/ModelTextures";
import { Caching } from "../src/cache/Caching";
import { UVMapper } from "../src/UVMapper";
import { WrappedImage } from "../src/WrappedImage";
import { CUBE_FACES } from "../src/CubeFace";
import { ModelCulling } from "../src/model/ModelCulling";
import type { Model } from "../src/model/Model";
import type { CompatCanvas } from "../src/canvas/CanvasCompat";
import type { ExtractableImageData } from "../src/ExtractableImageData";

import type { ExecutionContext } from "ava";

function stubTextures(t: ExecutionContext, alpha = 255): ExtractableImageData {
    const originals = { provider: Env["_provider"], get: ModelTextures.get, meta: ModelTextures.getMeta };
    t.teardown(() => {
        Env["_provider"] = originals.provider;
        ModelTextures.get = originals.get;
        ModelTextures.getMeta = originals.meta;
    });
    const pixels = { width: 16, height: 16, data: new Uint8ClampedArray(16 * 16 * 4).fill(255) };
    pixels.data[3] = alpha;
    Env.register({
        name: "test",
        createCanvas: (width, height) => ({
            width, height,
            getContext: () => ({
                createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
                putImageData() {}, clearRect() {}
            }),
            toDataURL: () => ""
        } as unknown as CompatCanvas)
    } as EnvProvider);
    const image = { width: 16, height: 16, data: { getImageData: () => pixels } } as ExtractableImageData;
    ModelTextures.get = async () => image;
    ModelTextures.getMeta = async () => undefined;
    return image;
}

for (const alpha of [0, 128, 255]) {
    test.serial(`image and atlas distinguish transparency from translucency for alpha ${alpha}`, async t => {
        const image = new WrappedImage(stubTextures(t, alpha));
        const atlas = (await UVMapper.createAtlas({
            textures: { side: "block/stone" },
            elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: { east: { texture: "#side" } } }]
        }))!;
        t.teardown(() => atlas.dispose());

        t.is(image.hasTransparency, alpha < 255);
        t.is(image.hasTranslucency, alpha > 0 && alpha < 255);
        t.is(atlas.hasTransparency, image.hasTransparency);
        t.is(atlas.hasTranslucency, image.hasTranslucency);
    });
}

test.serial("faces without texture references keep fallback UVs while textured faces map normally", async t => {
    stubTextures(t);
    const model: Model = {
        textures: { side: "block/stone" },
        elements: [{
            from: [0, 0, 0], to: [16, 16, 16],
            faces: { east: {}, west: { texture: "#side" } }
        }]
    };

    const atlas = (await UVMapper.createAtlas(model))!;
    const uv = atlas.model.elements![0].mappedUv!;
    t.is(uv.length, 48);
    t.true(uv.every(Number.isFinite));
    t.deepEqual(uv.slice(0, 8), [0, 0, 0.25, 0, 0, 0.25, 0.25, 0.25]);
    t.deepEqual(uv.slice(8, 16), [0.5, 1, 1, 1, 0.5, 0.5, 1, 0.5]);
    t.deepEqual(uv.slice(16, 24), [0, 1, 0.25, 1, 0, 0.75, 0.25, 0.75]);
});

test.serial("faces accept a texture variable without the # prefix", async t => {
    stubTextures(t);
    const atlas = async (texture: string) => {
        const model: Model = {
            textures: { all: "block/heavy_core" },
            elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: Object.fromEntries(CUBE_FACES.map(face => [face, { texture }])) }]
        };
        const atlas = (await UVMapper.createAtlas(model))!;
        t.is(model.elements![0].faces.east!.texture, texture);
        return atlas;
    };
    const plain = await atlas("all"), prefixed = await atlas("#all");
    t.deepEqual(plain.model.elements, prefixed.model.elements);
    t.true(ModelCulling.isOpaqueFullCube(plain));
});

test.serial("faces resolve texture references through other variables", async t => {
    stubTextures(t);
    // block/template_chain uses "#all" -> "#texture"; block/orientable uses "#down" -> "#bottom" -> "#top".
    const atlas = (await UVMapper.createAtlas({
        textures: { texture: "block/iron_chain", all: "#texture", top: "block/furnace_top", bottom: "#top", down: "#bottom", loop: "#loop" },
        elements: [{
            from: [0, 0, 0], to: [16, 16, 16],
            faces: { east: { texture: "#all" }, down: { texture: "#down" } }
        }]
    }))!;

    t.deepEqual(atlas.positions.texture, [16, 0]);
    t.deepEqual(atlas.positions.all, [16, 0]);
    t.deepEqual(atlas.positions.top, [0, 16]);
    t.deepEqual(atlas.positions.down, [0, 16]);
    t.is(atlas.positions.loop, undefined);
    t.deepEqual(atlas.model.elements![0].mappedUv!.slice(0, 8), [0.5, 1, 1, 1, 0.5, 0.5, 1, 0.5]);
});

test.serial("atlases bake UVs onto their own element copies, not onto elements shared through a parent", async t => {
    stubTextures(t);
    // Both merged models reference the same element objects, as models inheriting block/cube do.
    const shared = [{
        from: [0, 0, 0] as [number, number, number], to: [16, 16, 16] as [number, number, number],
        faces: { up: { texture: "#top" }, north: { texture: "#side" } }
    }];
    const single: Model = { textures: { top: "block/planks", side: "#top" }, elements: shared };
    const several: Model = { textures: { top: "block/furnace_top", side: "block/furnace_side", extra: "block/furnace_front" }, elements: shared };

    const first = (await UVMapper.createAtlas(single))!;
    const firstUv = [...first.model.elements![0].mappedUv!];
    const second = (await UVMapper.createAtlas(several))!;

    t.not(first.model.elements![0], shared[0]);
    t.not(second.model.elements![0], shared[0]);
    t.is(shared[0].mappedUv, undefined);
    t.deepEqual(first.model.elements![0].mappedUv, firstUv);
    t.notDeepEqual(second.model.elements![0].mappedUv, firstUv);
});

for (const changed of ["textures", "elements"]) {
    test.serial(`models with the same key and different ${changed} get separate atlases`, async t => {
        stubTextures(t);
        t.teardown(() => Caching.clear());
        const model: Model = {
            key: AssetKey.parse("models", "minecraft:block/stone"),
            textures: { side: "block/stone" },
            elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: { east: { texture: "#side", uv: [0, 0, 16, 16] } } }]
        };
        const changedModel: Model = changed === "textures"
            ? { ...model, textures: { side: "block/dirt" } }
            : { ...model, elements: [{ ...model.elements![0], to: [8, 16, 16] }] };

        t.not(await UVMapper.getAtlas(model), await UVMapper.getAtlas(changedModel));
    });
}

test.serial("faces without UVs reuse the same atlas and keep the original face unchanged", async t => {
    stubTextures(t);
    t.teardown(() => Caching.clear());
    const model: Model = {
        key: AssetKey.parse("models", "minecraft:block/stone"),
        textures: { side: "block/stone" },
        elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: { east: { texture: "#side" } } }]
    };
    const first = (await UVMapper.getAtlas(model))!;

    t.is(await UVMapper.getAtlas(model), first);
    t.deepEqual(first.model.elements![0].faces.east?.uv, [0, 0, 16, 16]);
    t.is(model.elements![0].faces.east?.uv, undefined);
});

test.serial("atlas keys ignore other element data, which may refer back to the model", async t => {
    stubTextures(t);
    t.teardown(() => Caching.clear());
    const element = {
        from: [0, 0, 0] as [number, number, number], to: [16, 16, 16] as [number, number, number],
        faces: { east: { texture: "#side" } }, metadata: {} as { model?: Model }
    };
    const model: Model = { key: AssetKey.parse("models", "minecraft:block/stone"), textures: { side: "block/stone" }, elements: [element] };
    element.metadata.model = model;

    const atlas = (await UVMapper.getAtlas(model))!;
    t.is(atlas.model.elements![0].mappedUv!.length, 48);
    t.is(await UVMapper.getAtlas({ ...model, elements: [{ ...element, metadata: {} } as typeof element] }), atlas);
});

test.serial("atlas keys read each field only where it is declared", async t => {
    stubTextures(t);
    t.teardown(() => Caching.clear());
    const model = (rotation?: 0 | 90): Model => {
        const face = { texture: "#side", rotation };
        const element = { from: [0, 0, 0] as [number, number, number], to: [16, 16, 16] as [number, number, number], faces: { east: face } };
        // `origin` belongs to an element's rotation, not to a face.
        Object.assign(face, { origin: element });
        return { key: AssetKey.parse("models", "minecraft:block/stone"), textures: { side: "block/stone" }, elements: [element] };
    };

    const atlas = await UVMapper.getAtlas(model());
    t.is(await UVMapper.getAtlas(model()), atlas);
    t.not(await UVMapper.getAtlas(model(90)), atlas);
});

test.serial("atlas keys distinguish multi-axis element rotations", async t => {
    stubTextures(t);
    t.teardown(() => Caching.clear());
    const model = (rotation?: { x?: number; y?: number; z?: number }): Model => ({
        key: AssetKey.parse("models", "minecraft:block/stone"), textures: { side: "block/stone" },
        elements: [{
            from: [0, 0, 0], to: [16, 16, 16], faces: { east: { texture: "#side" } },
            rotation: rotation && { origin: [8, 8, 8], ...rotation }
        }]
    });

    const atlas = await UVMapper.getAtlas(model({ x: 22.5 }));
    t.is(await UVMapper.getAtlas(model({ x: 22.5 })), atlas);
    t.not(await UVMapper.getAtlas(model({ y: 22.5 })), atlas);
    t.not(await UVMapper.getAtlas(model({ x: 22.5, z: 45 })), atlas);
});

test.serial("faces provided through getters are mapped and distinguish atlases", async t => {
    stubTextures(t);
    t.teardown(() => Caching.clear());
    class Faces {
        constructor(private readonly face: { texture: string; tintindex?: number }) {}
        get east() { return this.face; }
    }
    const model = (faces: Faces): Model => ({
        key: AssetKey.parse("models", "minecraft:block/stone"), textures: { side: "block/stone" },
        elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces }]
    });

    const atlas = (await UVMapper.getAtlas(model(new Faces({ texture: "#side" }))))!;
    t.deepEqual(atlas.model.elements![0].mappedUv!.slice(0, 8), [0.5, 1, 1, 1, 0.5, 0.5, 1, 0.5]);
    t.is(atlas.model.elements![0].faces.east?.texture, "#side");
    t.not(await UVMapper.getAtlas(model(new Faces({ texture: "#side", tintindex: 0 }))), atlas);
});

test.serial("atlas bounds preserve narrow crops and constrain missing faces", async t => {
    stubTextures(t);
    const atlas = (await UVMapper.createAtlas({
        textures: { side: "block/stone", west: "#side" },
        elements: [{
            from: [0, 0, 0], to: [16, 16, 16],
            faces: { east: {}, west: { texture: "#west", uv: [0, 0, 0.125, 0.125] } }
        }]
    }))!;
    const element = atlas.model.elements![0];
    const geometry = new BoxGeometry(16, 16, 16);
    const uv = new Float32BufferAttribute(element.mappedUv!, 2);
    for (let vertex = 20; vertex < 24; vertex++) uv.setXY(vertex, 0.25, 0.75);
    geometry.setAttribute("uv", uv);
    const originalUv = uv.array.slice();

    UVMapper.setAtlasUvBounds(geometry, element.faces, atlas);

    const bounds = geometry.getAttribute("uvBounds").array;
    t.deepEqual(Array.from(bounds.slice(0, 4)), [0.015625, 0.015625, 0.234375, 0.234375]);
    t.deepEqual(Array.from(bounds.slice(16, 32)), Array(4).fill([0.515625, 0.515625, 0.984375, 0.984375]).flat());
    t.deepEqual(Array.from(bounds.slice(32, 36)), [0.015625, 0.765625, 0.234375, 0.984375]);
    t.deepEqual(Array.from(bounds.slice(80, 84)), [0.25, 0.75, 0.25, 0.75]);
    t.deepEqual(uv.array, originalUv);
});
