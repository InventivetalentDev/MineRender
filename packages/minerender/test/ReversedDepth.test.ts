import test from "ava";
import { readFileSync } from "node:fs";
import { EqualDepth, NotEqualDepth } from "three";
import type { BufferGeometry, Camera, Material, Object3D, Scene, WebGLRenderer } from "three";
import { Materials } from "../src/Materials";
import { SpecialItems } from "../src/model/SpecialItems";

const threeSource = (path: string) => readFileSync(require.resolve(`three/src/${path}`), "utf8");

function beforeRender(material: Material, reversed: boolean): void {
    const renderer = { state: { buffers: { depth: { getReversed: () => reversed } } } } as unknown as WebGLRenderer;
    material.onBeforeRender(renderer, {} as Scene, {} as Camera, {} as BufferGeometry, {} as Object3D, {} as never);
}

// When one of these fails after a three update, remove the matching onBeforeRender workaround.
test("three still needs the reversed-depth workarounds for equal depth tests and polygon offsets", t => {
    const functions = threeSource("utils.js").match(/const ReversedDepthFuncs = \{[^}]*\}/)?.[0];
    t.regex(functions ?? "", /\[ EqualDepth \]: NotEqualDepth/);
    t.regex(functions ?? "", /\[ NotEqualDepth \]: EqualDepth/);
    const offset = threeSource("renderers/webgl/WebGLState.js").match(/function setPolygonOffset\([\s\S]*?gl\.polygonOffset\([^)]*\)/)?.[0];
    t.regex(offset ?? "", /factor = - factor;/);
    t.notRegex(offset ?? "", /units = - units|- units/);
});

test("z-offset entity materials pull towards the camera with standard and reversed depth", t => {
    const material = Materials.createEntityCanvasMaterial({} as HTMLCanvasElement, "cutout_z_offset");
    const item = SpecialItems.createMaterial(material, true);
    t.teardown(() => { material.map!.dispose(); material.dispose(); item.dispose(); });
    for (const reversed of [true, false]) {
        for (const target of [material, item]) {
            beforeRender(target, reversed);
            t.is(target.polygonOffsetFactor, -1);
            t.is(target.polygonOffsetUnits, reversed ? 10 : -10);
        }
    }
});
