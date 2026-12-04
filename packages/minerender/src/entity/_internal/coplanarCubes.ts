import { Euler, Matrix4, Quaternion, Vector3 } from "three";
import type { EntityLayer, EntityModelCube, EntityModelPart } from "../EntityModel";
import type { TripleArray } from "../../model/Model";
import { COPLANAR_STEP } from "../../util/_internal/coplanarStep";

/** Faces closer than this share a plane. Vanilla sets some cubes back by 0.001 units on purpose, which still flickers at a distance. */
const PLANE_TOLERANCE = 0.0005;
/** Faces that overlap by less than this only touch along an edge. */
const EDGE_TOLERANCE = 0.01;
/** Faces never move farther than this, so only faces closer to each other can meet. */
const MAX_AMOUNT = 0.1;

/** One side of a cube. Distances are in the layer's space, along the outward normal. */
interface Face {
    /** How far the face moves outward. */
    amount: number;
    /** Faces that must stay in front of this one, and how much farther this one may move than they do. */
    front: [face: Face, room: number][];
    /** The same limits, seen from the faces in front. */
    behind: [face: Face, room: number][];
    /** The other side of a flat cube. It lies in the same plane, so it moves the opposite way. */
    reverse?: Face;
}

/** A cube posed in its layer's space. Each array holds one entry per cube axis. */
interface PosedCube {
    center: Vector3;
    directions: Vector3[];
    normals: Vector3[];
    halfSizes: number[];
    /** No part of the cube is farther than this from the center. */
    radius: number;
    /** Distance from the center to the faces. */
    depths: number[];
    /** How far a face moves along its normal per unit of cube growth. */
    scales: number[];
    /** The faces on the negative and positive side. */
    faces: [Face, Face][];
}

function poseCube(cube: EntityModelCube, matrix: Matrix4): PosedCube {
    const directions = [new Vector3(), new Vector3(), new Vector3()];
    matrix.extractBasis(directions[0], directions[1], directions[2]);
    const lengths = directions.map(direction => direction.length());
    directions.forEach(direction => direction.normalize());
    const halfSizes = directions.map((_, axis) => (cube.size[axis] / 2 + (cube.grow?.[axis] ?? 0)) * lengths[axis]);
    const normals = directions.map((direction, axis) => {
        const normal = new Vector3().crossVectors(directions[(axis + 1) % 3], directions[(axis + 2) % 3]).normalize();
        return normal.dot(direction) < 0 ? normal.negate() : normal;
    });
    const slants = directions.map((direction, axis) => direction.dot(normals[axis]));
    return {
        center: new Vector3(...cube.origin.map((value, axis) => value + cube.size[axis] / 2) as TripleArray).applyMatrix4(matrix),
        directions, normals, halfSizes,
        radius: halfSizes.reduce((sum, halfSize) => sum + halfSize, 0),
        depths: halfSizes.map((halfSize, axis) => halfSize * slants[axis]),
        scales: lengths.map((length, axis) => length * slants[axis]),
        faces: halfSizes.map(halfSize => {
            const faces: [Face, Face] = [{ amount: 0, front: [], behind: [] }, { amount: 0, front: [], behind: [] }];
            if (halfSize <= 0) [faces[0].reverse, faces[1].reverse] = [faces[1], faces[0]];
            return faces;
        })
    };
}

function isSameCube(a: PosedCube, b: PosedCube): boolean {
    return a.center.distanceToSquared(b.center) < 1e-10 && a.directions.every((direction, axis) =>
        direction.distanceToSquared(b.directions[axis]) < 1e-10 && Math.abs(a.halfSizes[axis] - b.halfSizes[axis]) < 1e-5);
}

/** How far the rectangles of two parallel faces overlap when seen along their normal; negative if they are apart. */
function getOverlap(a: PosedCube, axisA: number, b: PosedCube, axisB: number, offset: Vector3): number {
    const edges = [a, b].flatMap((cube, index) => [1, 2].map(next => {
        const axis = ((index ? axisB : axisA) + next) % 3;
        return { direction: cube.directions[axis], halfSize: cube.halfSizes[axis] };
    }));
    // A side of a flat cube has no area.
    if (edges.some(edge => edge.halfSize <= 0)) return -Infinity;
    return Math.min(...edges.map(({ direction }) =>
        edges.reduce((reach, edge) => reach + Math.abs(direction.dot(edge.direction)) * edge.halfSize, 0) - Math.abs(direction.dot(offset))));
}

/**
 * Calls back for each pair of overlapping parallel faces that could meet. For faces that point the same way, `gap` is the distance
 * of b's face in front of a's; for faces that point at each other, it is the space between them.
 */
function forEachFacePair(a: PosedCube, b: PosedCube, callback: (a: Face, b: Face, gap: number, opposed: boolean) => void): void {
    const offset = new Vector3().subVectors(b.center, a.center);
    if (offset.length() > a.radius + b.radius + MAX_AMOUNT) return;
    for (let axisA = 0; axisA < 3; axisA++) for (let axisB = 0; axisB < 3; axisB++) {
        const facing = a.normals[axisA].dot(b.normals[axisB]);
        if (Math.abs(facing) < 0.99999) continue;
        const distance = a.normals[axisA].dot(offset);
        let overlap: number | undefined;
        for (const side of [0, 1]) for (const opposed of [false, true]) {
            const gap = (side ? distance : -distance) + (opposed ? -b.depths[axisB] : b.depths[axisB]) - a.depths[axisA];
            if (Math.abs(gap) >= MAX_AMOUNT) continue;
            overlap ??= getOverlap(a, axisA, b, axisB, offset);
            // The sides of stacked cubes touch along an edge, and overlap once the faces between them move.
            if (overlap <= (opposed ? EDGE_TOLERANCE : -EDGE_TOLERANCE)) continue;
            callback(a.faces[axisA][side], b.faces[axisB][facing > 0 !== opposed ? side : 1 - side], gap, opposed);
        }
    }
}

/** Keeps `front` in front of `back`. */
function limit(back: Face, front: Face, room: number): void {
    back.front.push([front, room]);
    front.behind.push([back, room]);
}

/** Moves a face outward, along with the faces that must stay in front of it. Moves none of them if one cannot move. */
function raise(target: Face, targetAmount: number, blocked?: Face): boolean {
    const moved: [Face, number][] = [];
    const set = (face: Face, amount: number) => {
        face.amount = amount;
        if (face.reverse) face.reverse.amount = -amount;
    };
    const move = (face: Face, amount: number): boolean => {
        if (amount <= face.amount + 1e-9) return true;
        if (face === blocked || amount >= MAX_AMOUNT) return false;
        // A flat cube has one side to move to, and must not fall behind a face on its other side.
        if (face.reverse && (face.reverse.amount > 0 || face.reverse.behind.some(([back, room]) => back.amount - room > -amount))) return false;
        moved.push([face, face.amount]);
        set(face, amount);
        return face.front.every(([front, room]) => move(front, amount - room));
    };
    if (move(target, targetAmount)) return true;
    for (const [face, amount] of moved.reverse()) set(face, amount);
    return false;
}

/**
 * Moves cube faces outward slightly where faces of different cubes overlap in one plane, such as a player's legs or sleeves
 * and jacket. Depth rounding would otherwise pick the visible face per pixel, which flickers as the camera moves. Later cubes
 * end up on top, as they do in vanilla's draw order. Faces that are already in front of others stay in front, and cubes in the
 * same place keep the same size, so details and overlays still cover their base. The baked pose decides which faces overlap.
 * The input is not modified.
 */
export function separateCoplanarCubes(layers: Record<string, EntityLayer>): Record<string, EntityLayer> {
    const cubes: PosedCube[] = [];
    const unique: PosedCube[] = [];
    const pose = (part: EntityModelPart, parent: Matrix4): void => {
        const { offset, rotation, scale } = part.pose;
        const matrix = new Matrix4().compose(new Vector3(...offset), new Quaternion().setFromEuler(new Euler(...rotation, "ZYX")),
            new Vector3(...(scale ?? [1, 1, 1]))).premultiply(parent);
        for (const cube of part.cubes) {
            const posed = poseCube(cube, matrix);
            const same = unique.find(other => isSameCube(posed, other));
            if (same) posed.faces = same.faces;
            else unique.push(posed);
            cubes.push(posed);
        }
        Object.values(part.children).forEach(child => pose(child, matrix));
    };
    for (const { layer } of Object.values(layers)) pose(layer.root, new Matrix4());

    const narrow: [back: Face, front: Face, gap: number][] = [];
    const shared: [earlier: Face, later: Face, gap: number][] = [];
    const opposing: [earlier: Face, later: Face, gap: number][] = [];
    unique.forEach((later, index) => unique.slice(0, index).forEach(earlier => forEachFacePair(earlier, later, (a, b, gap, opposed) => {
        // Both sides of a flat cube are compared with faces that point the same way.
        if (opposed) { if (!a.reverse && !b.reverse) opposing.push([a, b, gap]); return; }
        if (Math.abs(gap) < PLANE_TOLERANCE) { shared.push([a, b, gap]); return; }
        const [back, front] = gap > 0 ? [a, b] : [b, a];
        limit(back, front, Math.max(Math.abs(gap) - COPLANAR_STEP, 0));
        if (Math.abs(gap) < COPLANAR_STEP) narrow.push([back, front, Math.abs(gap)]);
    })));
    // Every limit has to be known before the first face moves.
    for (const [back, front, gap] of [...narrow, ...shared]) {
        const room = gap - COPLANAR_STEP;
        if (raise(front, back.amount - room, back)) limit(back, front, room);
    }
    // Faces that point at each other show through holes in the texture, such as a skeleton's arms and ribs.
    for (let moved = true; moved;) {
        moved = false;
        for (const [earlier, later, gap] of opposing) {
            if (Math.abs(gap - earlier.amount - later.amount) < PLANE_TOLERANCE && raise(later, gap + COPLANAR_STEP - earlier.amount)) moved = true;
        }
    }

    let index = 0;
    const movePart = (part: EntityModelPart): EntityModelPart => ({
        ...part,
        cubes: part.cubes.map(cube => {
            const { faces, scales } = cubes[index++];
            if (faces.every(sides => sides.every(face => !face.amount))) return cube;
            const amounts = faces.map((sides, axis) => sides.map(face => face.amount && face.amount / scales[axis]));
            return {
                ...cube,
                origin: cube.origin.map((value, axis) => value + (amounts[axis][1] - amounts[axis][0]) / 2) as TripleArray,
                grow: amounts.map(([low, high], axis) => (cube.grow?.[axis] ?? 0) + (low + high) / 2) as TripleArray
            };
        }),
        children: Object.fromEntries(Object.entries(part.children).map(([name, child]) => [name, movePart(child)]))
    });
    return Object.fromEntries(Object.entries(layers).map(([name, layer]) =>
        [name, { ...layer, layer: { ...layer.layer, root: movePart(layer.layer.root) } }]));
}
