import test from "ava";
import { readFileSync } from "node:fs";
import type { BufferGeometry, Camera, Object3D, Scene, WebGLRenderer } from "three";
import { Materials } from "../src/Materials";
import { SpecialItems } from "../src/model/SpecialItems";

const threeSource = (path: string) => readFileSync(require.resolve(`three/src/${path}`), "utf8");

// When one of these fails after a three update, remove the matching onBeforeRender workaround.
test("three still needs the reversed-depth workarounds for equal depth tests and polygon offsets", t => {
    const functions = threeSource("utils.js").match(/const ReversedDepthFuncs = \{[^}]*\}/)?.[0];
    t.regex(functions ?? "", /\[ EqualDepth \]: NotEqualDepth/);
    t.regex(functions ?? "", /\[ NotEqualDepth \]: EqualDepth/);
    const offset = threeSource("renderers/webgl/WebGLState.js").match(/function setPolygonOffset\([\s\S]*?gl\.polygonOffset\([^)]*\)/)?.[0];
    // The workaround sends its own values after three has cached these.
    t.regex(offset ?? "", /if \( currentPolygonOffsetFactor !== factor \|\| currentPolygonOffsetUnits !== units \)/);
    t.regex(offset ?? "", /factor = - factor;/);
    t.notRegex(offset ?? "", /units = - units|- units/);
});

test("z-offset entity materials negate both offset values with reversed depth without changing the material", t => {
    const material = Materials.createEntityCanvasMaterial({} as HTMLCanvasElement, "cutout_z_offset");
    const item = SpecialItems.createMaterial(material, true);
    t.teardown(() => { material.map!.dispose(); material.dispose(); item.dispose(); });
    item.polygonOffsetFactor = 2;
    item.polygonOffsetUnits = -3;
    for (const [target, factor, units] of [[material, -1, -10], [item, 2, -3]] as const) for (const reversed of [true, false]) {
        const calls: unknown[][] = [];
        const renderer = {
            state: { buffers: { depth: { getReversed: () => reversed } }, setPolygonOffset: (...values: unknown[]) => calls.push(["three", ...values]) },
            getContext: () => ({ polygonOffset: (...values: unknown[]) => calls.push(["gl", ...values]) })
        } as unknown as WebGLRenderer;
        target.onBeforeRender(renderer, {} as Scene, {} as Camera, {} as BufferGeometry, {} as Object3D, {} as never);
        t.deepEqual(calls, reversed ? [["three", true, factor, units], ["gl", -factor, -units]] : []);
        t.deepEqual([target.polygonOffsetFactor, target.polygonOffsetUnits], [factor, units]);
    }
});
