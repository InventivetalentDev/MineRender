/**
 * How far to move boxes apart, in model units, when they would otherwise have faces in the same plane.
 * Too small to see, and larger than the depth buffer's rounding at usual camera distances.
 */
export const COPLANAR_STEP = 0.002;
