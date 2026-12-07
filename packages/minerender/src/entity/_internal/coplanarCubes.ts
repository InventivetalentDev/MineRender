import { Euler, Matrix4, Quaternion, Vector3 } from "three";
import type { EntityLayer, EntityModelPart } from "../EntityModel";
import type { TripleArray } from "../../model/Model";
import { CoplanarBox, separateCoplanarBoxes } from "../../util/coplanarBoxes";

/** Applies {@link separateCoplanarBoxes} to the cubes of every layer in the baked pose. The input is not modified. */
export function separateCoplanarCubes(layers: Record<string, EntityLayer>): Record<string, EntityLayer> {
    const boxes: CoplanarBox[] = [];
    const collect = (part: EntityModelPart, parent: Matrix4): void => {
        const { offset, rotation, scale } = part.pose;
        const matrix = new Matrix4().compose(new Vector3(...offset), new Quaternion().setFromEuler(new Euler(...rotation, "ZYX")),
            new Vector3(...(scale ?? [1, 1, 1]))).premultiply(parent);
        for (const { origin, size, grow = [0, 0, 0] } of part.cubes) {
            boxes.push({ from: origin.map((value, axis) => value - grow[axis]) as TripleArray,
                to: origin.map((value, axis) => value + size[axis] + grow[axis]) as TripleArray, matrix });
        }
        Object.values(part.children).forEach(child => collect(child, matrix));
    };
    for (const { layer } of Object.values(layers)) collect(layer.root, new Matrix4());
    const separated = separateCoplanarBoxes(boxes);

    let index = 0;
    const movePart = (part: EntityModelPart): EntityModelPart => ({
        ...part,
        cubes: part.cubes.map(cube => {
            const { from, to } = boxes[index], moved = separated[index++];
            const low = from.map((value, axis) => value - moved.from[axis]), high = to.map((value, axis) => moved.to[axis] - value);
            if ([...low, ...high].every(amount => amount === 0)) return cube;
            return {
                ...cube,
                origin: cube.origin.map((value, axis) => value + (high[axis] - low[axis]) / 2) as TripleArray,
                grow: low.map((amount, axis) => (cube.grow?.[axis] ?? 0) + (amount + high[axis]) / 2) as TripleArray
            };
        }),
        children: Object.fromEntries(Object.entries(part.children).map(([name, child]) => [name, movePart(child)]))
    });
    return Object.fromEntries(Object.entries(layers).map(([name, layer]) =>
        [name, { ...layer, layer: { ...layer.layer, root: movePart(layer.layer.root) } }]));
}
