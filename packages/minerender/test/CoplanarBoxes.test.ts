import test from "ava";
import { Euler, Matrix4, Quaternion, Vector3 } from "three";
import { separateCoplanarBoxes } from "../src/util/coplanarBoxes";
import type { TripleArray } from "../src/model/Model";

const place = (offset: TripleArray = [0, 0, 0], rotation: TripleArray = [0, 0, 0], scale: TripleArray = [1, 1, 1]) =>
    new Matrix4().compose(new Vector3(...offset), new Quaternion().setFromEuler(new Euler(...rotation)), new Vector3(...scale));
const round = (values: number[]) => values.map(value => Math.round(value * 1e6) / 1e6);

test("later boxes move in front where faces share a plane, in each box's own space", t => {
    const boxes = [
        { from: [0, 0, 0] as TripleArray, to: [4, 4, 4] as TripleArray, matrix: place() },
        // Turned a quarter around y, so its own x axis runs along the shared z axis. It covers x 2 to 6, y 0 to 4 and z 0 to 4.
        { from: [-4, 0, 0] as TripleArray, to: [0, 4, 4] as TripleArray, matrix: place([2, 0, 0], [0, Math.PI / 2, 0]) },
        { from: [10, 0, 0] as TripleArray, to: [12, 2, 2] as TripleArray, matrix: place() }
    ];
    const snapshot = JSON.stringify(boxes);
    const [first, second, away] = separateCoplanarBoxes(boxes);
    t.deepEqual(first, { from: [0, 0, 0], to: [4, 4, 4] });
    // Its own x sides lie in the first box's z planes, and its y sides in its y planes. Its own z sides lie in no shared plane.
    t.deepEqual(round(second.from), [-4.002, -0.002, 0]);
    t.deepEqual(round(second.to), [0.002, 4.002, 4]);
    t.deepEqual(away, { from: [10, 0, 0], to: [12, 2, 2] });
    t.is(JSON.stringify(boxes), snapshot);
});

test("steps are measured in the shared space", t => {
    const [, scaled] = separateCoplanarBoxes([
        { from: [0, 0, 0], to: [4, 4, 4], matrix: place() },
        { from: [1, 0, 0], to: [3, 1, 1], matrix: place([0, 0, 2], [0, 0, 0], [1, 2, 2]) }
    ]);
    t.deepEqual(round(scaled.to), [3, 1, 1.001]);
});

test("boxes are returned unchanged when one is skewed or nearly collapsed", t => {
    const overlapping = [
        { from: [0, 0, 0] as TripleArray, to: [4, 4, 4] as TripleArray, matrix: place() },
        { from: [2, 0, 0] as TripleArray, to: [6, 4, 4] as TripleArray, matrix: place() }
    ];
    t.notDeepEqual(separateCoplanarBoxes(overlapping)[1].to, [6, 4, 4]);
    const skew = place([50, 0, 0], [0, 0, 0], [3, 1, 1]).multiply(place([0, 0, 0], [0, 0.5, 0]));
    for (const matrix of [skew, place([50, 0, 0], [0, 0, 0], [1, 1, 0.001])]) {
        const result = separateCoplanarBoxes([...overlapping, { from: [0, 0, 0], to: [1, 1, 1], matrix }]);
        t.deepEqual(result.map(({ from, to }) => [from, to]), [...overlapping, { from: [0, 0, 0], to: [1, 1, 1] }].map(({ from, to }) => [from, to]));
    }
});
