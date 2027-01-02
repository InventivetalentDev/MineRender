import test from "ava";
import { BufferGeometry, Vector3 } from "three";
import { Axis } from "../src/Axis";
import type { ElementRotation } from "../src/model/ModelElement";
import { applyElementRotation } from "../src/util/model";

test("JSON x-axis element rotations rotate geometry around their origin", t => {
    const rotation: ElementRotation = JSON.parse('{"origin":[8,8,8],"axis":"x","angle":45}');
    const geometry = new BufferGeometry().setFromPoints([new Vector3(8, 10, 8)]);

    applyElementRotation(rotation, geometry);

    const actual = new Vector3().fromBufferAttribute(geometry.getAttribute("position"), 0);
    const expected = new Vector3(8, 8 + Math.SQRT2, 8 + Math.SQRT2);
    t.true(actual.distanceTo(expected) < 1e-6);
});

for (const axis of [Axis.X, Axis.Y, Axis.Z]) {
    test(`${axis}-axis element rescaling preserves the pivot and rotation-axis length`, t => {
        for (const angle of [-90, -45, -22.5, 0, 22.5, 30, 45, 60]) {
            for (const rescale of [false, true]) {
                const rotation: ElementRotation = { origin: [8, 8, 8], axis, angle, rescale };
                const radians = angle * Math.PI / 180;
                const scale = rescale ? 1 / Math.max(Math.abs(Math.cos(radians)), Math.abs(Math.sin(radians))) : 1;
                const cosine = 3 * Math.cos(radians) * scale;
                const sine = 3 * Math.sin(radians) * scale;
                const points = {
                    [Axis.X]: new Vector3(10, 11, 8),
                    [Axis.Y]: new Vector3(8, 10, 11),
                    [Axis.Z]: new Vector3(11, 8, 10)
                };
                const expected = {
                    [Axis.X]: new Vector3(10, 8 + cosine, 8 + sine),
                    [Axis.Y]: new Vector3(8 + sine, 10, 8 + cosine),
                    [Axis.Z]: new Vector3(8 + cosine, 8 + sine, 10)
                };
                const geometry = new BufferGeometry().setFromPoints([new Vector3(8, 8, 8), points[axis]]);

                applyElementRotation(rotation, geometry);

                const position = geometry.getAttribute("position");
                t.deepEqual(new Vector3().fromBufferAttribute(position, 0).toArray(), [8, 8, 8]);
                t.true(new Vector3().fromBufferAttribute(position, 1).distanceTo(expected[axis]) < 1e-6,
                    `${angle} degrees, rescale=${rescale}`);
            }
        }
    });
}

function rotatedPoint(rotation: ElementRotation, point: Vector3): Vector3 {
    const geometry = new BufferGeometry().setFromPoints([point]);
    applyElementRotation(rotation, geometry);
    return new Vector3().fromBufferAttribute(geometry.getAttribute("position"), 0);
}

test("JSON multi-axis element rotations turn around X, then Y, then Z", t => {
    const rotation: ElementRotation = JSON.parse('{"origin":[8,8,8],"x":90,"y":90}');

    // X first takes +Y to +Z, then Y takes +Z to +X. The reverse order would end at +Z.
    const actual = rotatedPoint(rotation, new Vector3(8, 10, 8));

    t.true(actual.distanceTo(new Vector3(10, 8, 8)) < 1e-6, actual.toArray().join(","));
});

test("multi-axis element rotations match single-axis rotations for one non-zero field", t => {
    const point = new Vector3(11, 10, 9);
    for (const axis of [Axis.X, Axis.Y, Axis.Z]) {
        for (const angle of [-37.5, 22.5, 60]) {
            const multi = rotatedPoint({ origin: [8, 8, 8], [axis]: angle }, point);
            const single = rotatedPoint({ origin: [8, 8, 8], axis, angle, rescale: false }, point);
            t.true(multi.distanceTo(single) < 1e-6, `${axis} ${angle}`);
        }
    }
});

test("multi-axis element rotations keep their origin and default missing angles to zero", t => {
    const rotation: ElementRotation = JSON.parse('{"origin":[4,2,6],"z":-15}');

    t.deepEqual(rotatedPoint(rotation, new Vector3(4, 2, 6)).toArray(), [4, 2, 6]);
    t.true(rotatedPoint({ origin: [4, 2, 6] }, new Vector3(1, 2, 3)).distanceTo(new Vector3(1, 2, 3)) < 1e-6);
});

test("rescaled multi-axis element rotations scale each element axis before rotating", t => {
    const rotation: ElementRotation = JSON.parse('{"origin":[8,8,8],"x":30,"y":0,"z":45,"rescale":true}');
    // Each axis keeps its unrotated length along the grid axis it ends up closest to.
    const axes: [Vector3, Vector3][] = [
        [new Vector3(1, 0, 0), new Vector3(1, 1, 0)],
        [new Vector3(0, 1, 0), new Vector3(-1, 1, Math.SQRT2 / Math.sqrt(3))],
        [new Vector3(0, 0, 1), new Vector3(Math.SQRT2 / Math.sqrt(12), -Math.SQRT2 / Math.sqrt(12), 1)]
    ];

    for (const [axis, expected] of axes) {
        const actual = rotatedPoint(rotation, axis.clone().addScalar(8)).subScalar(8);
        t.true(actual.distanceTo(expected) < 1e-5, `${axis.toArray()}: ${actual.toArray()}`);
    }
});

test("rescaled multi-axis element rotations match single-axis rotations for one non-zero field", t => {
    const point = new Vector3(11, 10, 9);
    for (const axis of [Axis.X, Axis.Y, Axis.Z]) {
        for (const angle of [-37.5, 22.5, 60]) {
            const multi = rotatedPoint({ origin: [8, 8, 8], [axis]: angle, rescale: true }, point);
            const single = rotatedPoint({ origin: [8, 8, 8], axis, angle, rescale: true }, point);
            t.true(multi.distanceTo(single) < 1e-5, `${axis} ${angle}`);
        }
    }
});

test("axis and angle take precedence over multi-axis fields", t => {
    const rotation: ElementRotation = JSON.parse('{"origin":[8,8,8],"axis":"x","angle":45,"y":90,"z":30}');

    const actual = rotatedPoint(rotation, new Vector3(8, 10, 8));

    t.true(actual.distanceTo(new Vector3(8, 8 + Math.SQRT2, 8 + Math.SQRT2)) < 1e-6);
});
