import { Matrix4, Vector3 } from "three";
import type { TripleArray } from "../model/Model";
import { COPLANAR_STEP } from "./_internal/coplanarStep";

/** Faces closer than this share a plane. Vanilla sets some boxes back by 0.001 units on purpose, which still flickers at a distance. */
const PLANE_TOLERANCE = 0.0005;
/** Faces that overlap by less than this only touch along an edge. */
const EDGE_TOLERANCE = 0.01;
/** Faces never move farther than this. Faces farther apart than this are not compared. */
const MAX_AMOUNT = 0.1;
/** Smallest cosine between the normals of parallel faces. Leaves room for rounded right angles only. */
const PARALLEL = 1 - 1e-9;
/** Boxes scaled down further than this leave every box unchanged: a small step would be large in the box's own units, and show once an animation scales it up. */
const MIN_SCALE = 0.1;

/** One side of a box. Distances are in the shared space, along the outward normal. */
interface Face {
    /** How far the face moves outward. */
    amount: number;
    /** Faces that must stay in front of this one, and how much farther this one may move than they do. */
    front: [face: Face, room: number][];
    /** The same limits, seen from the faces in front. */
    behind: [face: Face, room: number][];
    /** Faces that point at this one, and the space between them. */
    opposite: [face: Face, gap: number][];
    /** The other side of a flat box. It lies in the same plane, so it moves the opposite way. */
    reverse?: Face;
}

/** A box placed in the shared space. Each array holds one entry per box axis. */
interface PosedBox {
    center: Vector3;
    directions: Vector3[];
    halfSizes: number[];
    /** No part of the box is farther than this from the center. */
    radius: number;
    /** Size in the shared space per unit of the box's own space. */
    scales: number[];
    /** The faces on the negative and positive side. */
    faces: [Face, Face][];
}

function poseBox({ from, to, matrix }: CoplanarBox): PosedBox {
    const directions = [0, 1, 2].map(axis => new Vector3().setFromMatrixColumn(matrix, axis));
    const scales = directions.map(direction => direction.length());
    directions.forEach(direction => direction.normalize());
    const halfSizes = scales.map((scale, axis) => (to[axis] - from[axis]) / 2 * scale);
    return {
        center: new Vector3(...from.map((value, axis) => (value + to[axis]) / 2) as TripleArray).applyMatrix4(matrix),
        directions, halfSizes, scales,
        radius: halfSizes.reduce((sum, halfSize) => sum + halfSize, 0),
        faces: halfSizes.map(halfSize => {
            const faces: [Face, Face] = [{ amount: 0, front: [], behind: [], opposite: [] }, { amount: 0, front: [], behind: [], opposite: [] }];
            if (halfSize === 0) [faces[0].reverse, faces[1].reverse] = [faces[1], faces[0]];
            return faces;
        })
    };
}

/** Whether the box stays a box in the shared space: not skewed, nearly collapsed or turned inside out. */
function isBox({ directions, scales, halfSizes }: PosedBox): boolean {
    return directions.every((direction, axis) =>
        scales[axis] >= MIN_SCALE && halfSizes[axis] >= 0 && Math.abs(direction.dot(directions[(axis + 1) % 3])) < 1e-6);
}

function isSameBox(a: PosedBox, b: PosedBox): boolean {
    return a.center.distanceToSquared(b.center) < 1e-10 && a.directions.every((direction, axis) =>
        direction.distanceToSquared(b.directions[axis]) < 1e-10 && Math.abs(a.halfSizes[axis] - b.halfSizes[axis]) < 1e-5);
}

/** How far the rectangles of two parallel faces overlap when seen along their normal; negative if they are apart. */
function getOverlap(a: PosedBox, axisA: number, b: PosedBox, axisB: number, offset: Vector3): number {
    const edges = [a, b].flatMap((box, index) => [1, 2].map(next => {
        const axis = ((index ? axisB : axisA) + next) % 3;
        return { direction: box.directions[axis], halfSize: box.halfSizes[axis] };
    }));
    // A side of a flat box has no area.
    if (edges.some(edge => edge.halfSize <= 0)) return -Infinity;
    return Math.min(...edges.map(({ direction }) =>
        edges.reduce((reach, edge) => reach + Math.abs(direction.dot(edge.direction)) * edge.halfSize, 0) - Math.abs(direction.dot(offset))));
}

/**
 * Calls back for each pair of overlapping parallel faces that could meet. For faces that point the same way, `gap` is the distance
 * of b's face in front of a's; for faces that point at each other, it is the space between them.
 */
function forEachFacePair(a: PosedBox, b: PosedBox, callback: (a: Face, b: Face, gap: number, opposed: boolean) => void): void {
    const offset = new Vector3().subVectors(b.center, a.center);
    if (offset.length() > a.radius + b.radius + MAX_AMOUNT) return;
    for (let axisA = 0; axisA < 3; axisA++) for (let axisB = 0; axisB < 3; axisB++) {
        const facing = a.directions[axisA].dot(b.directions[axisB]);
        if (Math.abs(facing) < PARALLEL) continue;
        const distance = a.directions[axisA].dot(offset);
        let overlap: number | undefined;
        for (const side of [0, 1]) for (const opposed of [false, true]) {
            const gap = (side ? distance : -distance) + (opposed ? -b.halfSizes[axisB] : b.halfSizes[axisB]) - a.halfSizes[axisA];
            if (Math.abs(gap) >= MAX_AMOUNT) continue;
            overlap ??= getOverlap(a, axisA, b, axisB, offset);
            // The sides of stacked boxes touch along an edge, and overlap once the faces between them move.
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
        if (face.opposite.some(([other, gap]) => gap - other.amount - amount < PLANE_TOLERANCE)) return false;
        // A flat box has one side to move to, and must not fall behind a face on its other side.
        if (face.reverse && (face.reverse.amount > 0 || face.reverse.behind.some(([back, room]) => back.amount - room > -amount))) return false;
        moved.push([face, face.amount]);
        set(face, amount);
        return face.front.every(([front, room]) => move(front, amount - room));
    };
    if (move(target, targetAmount)) return true;
    for (const [face, amount] of moved.reverse()) set(face, amount);
    return false;
}

/** Two opposite corners of a box in its own space. `from` holds the smaller coordinate on each axis. */
export interface BoxCorners {
    from: TripleArray;
    to: TripleArray;
}

/** A box for {@link separateCoplanarBoxes}. */
export interface CoplanarBox extends BoxCorners {
    /** Places the box in a space shared by all boxes, such as its mesh's transform relative to the model root. */
    matrix: Matrix4;
}

/**
 * Moves box faces outward slightly where faces of different boxes overlap in one plane, such as a character's legs or
 * sleeves and jacket. Depth rounding would otherwise pick the visible face per pixel, which flickers as the camera moves.
 * `EntityObject`, worn armor and `SkinObject` already do this; use this function for boxes built outside MineRender.
 *
 * Pass the boxes in draw order: later boxes end up in front where they share a plane. Faces that are already in front of
 * others stay in front, and boxes with the same corners and placement keep the same size, so details and overlays still
 * cover their base. Distances assume Minecraft model units, 16 per block: faces move 0.002 units at a time and never more
 * than 0.1 units in the shared space.
 *
 * Returns the new corners of each box in its own space, in the same order. Faces that cannot be separated within that
 * distance, or without passing a face that points at them, keep their position. If any box is skewed, scaled below 0.1 or
 * has `from` greater than `to`, every box is returned unchanged. The input is not modified.
 *
 * Only the placement passed in counts, usually the rest pose. Faces that meet only in an animated pose can still flicker.
 * Three sorts transparent meshes by the center of `geometry.boundingSphere`; keep the original box center there, so that
 * nested transparent boxes keep their draw order.
 */
export function separateCoplanarBoxes(boxes: readonly CoplanarBox[]): BoxCorners[] {
    const posed = boxes.map(poseBox);
    const unique: PosedBox[] = [];
    for (const box of posed) {
        const same = unique.find(other => isSameBox(box, other));
        if (same) box.faces = same.faces;
        else unique.push(box);
    }
    if (!posed.every(isBox)) return boxes.map(({ from, to }) => ({ from: [...from], to: [...to] }));

    const narrow: [back: Face, front: Face, gap: number][] = [];
    const shared: [earlier: Face, later: Face, gap: number][] = [];
    const opposing: [earlier: Face, later: Face, gap: number][] = [];
    unique.forEach((later, index) => unique.slice(0, index).forEach(earlier => forEachFacePair(earlier, later, (a, b, gap, opposed) => {
        // Both sides of a flat box are compared with faces that point the same way.
        if (opposed) {
            if (a.reverse || b.reverse) return;
            if (gap < PLANE_TOLERANCE) { opposing.push([a, b, gap]); return; }
            a.opposite.push([b, gap]);
            b.opposite.push([a, gap]);
            return;
        }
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

    return boxes.map(({ from, to }, index) => {
        const { faces, scales } = posed[index];
        return {
            from: from.map((value, axis) => value - faces[axis][0].amount / scales[axis]) as TripleArray,
            to: to.map((value, axis) => value + faces[axis][1].amount / scales[axis]) as TripleArray
        };
    });
}
