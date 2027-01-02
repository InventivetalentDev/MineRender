import { TripleArray } from "./Model";
import { Axis } from "../Axis";
import { CubeFace } from "../CubeFace";
import { ElementFace } from "./ElementFace";

export interface FromTo {
    from: TripleArray;
    to: TripleArray;
}

/** A cuboid in model units, where 16 units equal one block. */
export interface ModelElement extends FromTo {
    rotation?: ElementRotation;

    shade?: boolean;

    faces: ModelFaces;

    mappedUv?: number[];
}

export type ModelFaces = Partial<Record<CubeFace, Partial<ElementFace>>>;

/**
 * Rotates one cuboid around an origin in model units. Angles are in degrees.
 * Either `axis` and `angle` turn it around one axis, or, since Minecraft 1.21.11, `x`, `y` and `z`
 * turn it around several: first X, then Y, then Z. When both are present, `axis` and `angle` win.
 */
export interface ElementRotation {
    origin: TripleArray;
    axis?: Axis;
    angle?: number;
    rescale?: boolean;
    /** Degrees around the X axis, applied first. Ignored when `axis` and `angle` are set. */
    x?: number;
    /** Degrees around the Y axis, applied second. Ignored when `axis` and `angle` are set. */
    y?: number;
    /** Degrees around the Z axis, applied last. Ignored when `axis` and `angle` are set. */
    z?: number;
}


