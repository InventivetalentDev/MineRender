import { Euler, Matrix4, Quaternion, Vector3 } from "three";
import type { EntityLayer, EntityModelCube, EntityModelPart } from "../EntityModel";
import type { TripleArray } from "../../model/Model";
import { COPLANAR_STEP } from "../../util/_internal/coplanarStep";

/** Faces closer than this share a plane. Must be smaller than {@link COPLANAR_STEP}, so separated cubes stay separated. */
const PLANE_TOLERANCE = 0.001;
/** Cubes that only touch along an edge do not overlap. */
const OVERLAP_TOLERANCE = 0.01;

/** A cube posed in its layer's space. Each array holds one entry per cube axis. */
interface PosedCube {
    center: Vector3;
    directions: Vector3[];
    normals: Vector3[];
    halfSizes: number[];
    step: number;
}

function poseCube(cube: EntityModelCube, matrix: Matrix4): PosedCube {
    const directions = [new Vector3(), new Vector3(), new Vector3()];
    matrix.extractBasis(directions[0], directions[1], directions[2]);
    const halfSizes = directions.map((direction, axis) => {
        const scale = direction.length();
        direction.normalize();
        return (cube.size[axis] / 2 + (cube.grow?.[axis] ?? 0)) * scale;
    });
    return {
        center: new Vector3(...cube.origin.map((value, axis) => value + cube.size[axis] / 2) as TripleArray).applyMatrix4(matrix),
        directions, halfSizes,
        normals: directions.map((_, axis) => new Vector3().crossVectors(directions[(axis + 1) % 3], directions[(axis + 2) % 3]).normalize()),
        step: 0
    };
}

function isSameCube(a: PosedCube, b: PosedCube): boolean {
    return a.center.distanceToSquared(b.center) < 1e-10 && a.directions.every((direction, axis) =>
        direction.distanceToSquared(b.directions[axis]) < 1e-10 && Math.abs(a.halfSizes[axis] - b.halfSizes[axis]) < 1e-5);
}

/** Whether a face of one cube overlaps a face of the other in the same plane, whichever way the faces point. */
function sharesPlane(a: PosedCube, b: PosedCube): boolean {
    const offset = new Vector3().subVectors(b.center, a.center);
    for (let axisA = 0; axisA < 3; axisA++) for (let axisB = 0; axisB < 3; axisB++) {
        const normal = a.normals[axisA];
        if (Math.abs(normal.dot(b.normals[axisB])) < 0.99999) continue;
        const distance = Math.abs(normal.dot(offset));
        const depthA = Math.abs(normal.dot(a.directions[axisA])) * a.halfSizes[axisA];
        const depthB = Math.abs(normal.dot(b.directions[axisB])) * b.halfSizes[axisB];
        if (Math.abs(distance - Math.abs(depthA - depthB)) > PLANE_TOLERANCE && Math.abs(distance - depthA - depthB) > PLANE_TOLERANCE) continue;
        const edges = [a, b].flatMap((cube, index) => [1, 2].map(next => {
            const axis = ((index ? axisB : axisA) + next) % 3;
            return { direction: cube.directions[axis], halfSize: cube.halfSizes[axis] };
        }));
        // Two rectangles in one plane overlap unless an edge direction separates them.
        if (edges.every(({ direction }) => edges.reduce((reach, edge) => reach + Math.abs(direction.dot(edge.direction)) * edge.halfSize, 0)
            - Math.abs(direction.dot(offset)) > OVERLAP_TOLERANCE)) return true;
    }
    return false;
}

/**
 * Grows cubes slightly where faces of different cubes overlap in one plane, such as a player's legs or sleeves and jacket.
 * Depth rounding would otherwise pick the visible face per pixel, which flickers as the camera moves. Later cubes end up
 * on top, as they do in vanilla's draw order. Cubes in the same place keep the same size, so overlays still cover their base.
 * The baked pose decides which cubes overlap. The input is not modified.
 */
export function separateCoplanarCubes(layers: Record<string, EntityLayer>): Record<string, EntityLayer> {
    const placed: PosedCube[] = [];
    const separatePart = (part: EntityModelPart, parent: Matrix4): EntityModelPart => {
        const { offset, rotation, scale } = part.pose;
        const matrix = new Matrix4().compose(new Vector3(...offset), new Quaternion().setFromEuler(new Euler(...rotation, "ZYX")),
            new Vector3(...(scale ?? [1, 1, 1]))).premultiply(parent);
        const cubes = part.cubes.map(cube => {
            const posed = poseCube(cube, matrix);
            const same = placed.find(other => isSameCube(posed, other));
            if (same) {
                posed.step = same.step;
            } else {
                for (const other of placed) {
                    if (other.step >= posed.step && sharesPlane(posed, other)) posed.step = other.step + 1;
                }
                placed.push(posed);
            }
            if (!posed.step) return cube;
            // Flat cubes stay flat: thickness would give them side faces.
            return { ...cube, grow: cube.size.map((size, axis) => {
                const grow = cube.grow?.[axis] ?? 0;
                return size + grow * 2 > 0 ? grow + posed.step * COPLANAR_STEP : grow;
            }) as TripleArray };
        });
        const children = Object.fromEntries(Object.entries(part.children).map(([name, child]) => [name, separatePart(child, matrix)]));
        return { ...part, cubes, children };
    };
    return Object.fromEntries(Object.entries(layers).map(([name, layer]) =>
        [name, { ...layer, layer: { ...layer.layer, root: separatePart(layer.layer.root, new Matrix4()) } }]));
}
