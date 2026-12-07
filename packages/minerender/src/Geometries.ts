import { BoxGeometry, BufferAttribute, Float32BufferAttribute } from "three";
import type { BufferGeometry } from "three";
import {  BoxGeometryKey, serializeBoxGeometryKey } from "./cache/CacheKey";
import { Caching } from "./cache/Caching";

/** Each face's UV rectangle (min u, min v, max u, max v) on its vertices. Faces are runs of `verticesPerFace` vertices. */
function faceUvBounds(uv: ArrayLike<number>, verticesPerFace: number): Float32BufferAttribute {
    const bounds = new Float32Array(uv.length * 2);
    for (let start = 0; start < uv.length / 2; start += verticesPerFace) {
        const corners = Array.from({ length: verticesPerFace }, (_, corner) => start + corner);
        const us = corners.map(vertex => uv[vertex * 2]), vs = corners.map(vertex => uv[vertex * 2 + 1]);
        const rectangle = [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)];
        for (const vertex of corners) bounds.set(rectangle, vertex * 4);
    }
    return new Float32BufferAttribute(bounds, 4);
}

/** Creates box geometry with optional face UVs and caches it by dimensions and UV values. */
export class Geometries {

    /**
     * Sets the `uvBounds` attribute that `Materials.boundUvs` reads: each face's UV rectangle on each of its vertices. A face is
     * a run of `verticesPerFace` consecutive vertices, such as the 4 of each quad in `BoxGeometry`; the index does not matter.
     * Reads the `uv` attribute as it is, so call it again after changing the UVs.
     */
    public static addUvBounds(geometry: BufferGeometry, verticesPerFace: number = 4): Float32BufferAttribute {
        const uv = geometry.getAttribute("uv");
        if (!uv || uv.itemSize !== 2) throw new Error("Geometry needs a two-component uv attribute");
        if (!Number.isInteger(verticesPerFace) || verticesPerFace < 1 || uv.count % verticesPerFace !== 0) {
            throw new Error(`${uv.count} vertices do not form faces of ${verticesPerFace} vertices`);
        }
        const values = Array.from({ length: uv.count * 2 }, (_, index) => index % 2 ? uv.getY(index >> 1) : uv.getX(index >> 1));
        const bounds = faceUvBounds(values, verticesPerFace);
        geometry.setAttribute("uvBounds", bounds);
        return bounds;
    }

    public static createBox(key: BoxGeometryKey): BoxGeometry {
        const geometry = new BoxGeometry(key.width, key.height, key.depth);
        geometry.computeBoundingBox();

        if (key.uv) {
            geometry.setAttribute("uv", new Float32BufferAttribute(key.uv, 2));
            // Model atlases replace these with bounds inset to texel centres (`UVMapper.setAtlasUvBounds`).
            geometry.setAttribute("uvBounds", faceUvBounds(key.uv, 4));
        }



        // if (key.coordinates) { // Create UV mappings
        //     const w = key.texWidth || 16;
        //     const h = key.texHeight || 16;
        //
        //     const index = geometry.getIndex();
        //     const uvAttributes = geometry.getAttribute("uv");
        //
        //     const faceUvs = [];
        //     const faceNames = Object.values(CubeFace);
        //     let j = 0;
        //     for (let i = 0; i < faceNames.length; i++) {
        //         const faceName = faceNames[i];
        //         const face = key.coordinates[faceName];
        //
        //         console.log(faceName);
        //         console.log(face)
        //
        //         const tx1 = face.x / w;
        //         const ty1 =  (face.y / h);
        //         const tx2 = (face.x + face.w) / w;
        //         const ty2 =  ((face.y + face.h) / h);
        //
        //
        //         uvAttributes.setXY(j + 0, tx1, ty1);
        //
        //         uvAttributes.setXY(j + 2, tx2, ty2);
        //
        //         // faceUvs[i] = [
        //         //     new THREE.Vector2(tx1, ty2),
        //         //     new THREE.Vector2(tx1, ty1),
        //         //     new THREE.Vector2(tx2, ty1),
        //         //     new THREE.Vector2(tx2, ty2)
        //         // ];
        //         //
        //         // const flipX = face.fx;
        //         // const flipY = face.fy;
        //         //
        //         // let temp;
        //         // if (flipY) {
        //         //     temp = faceUvs[i].slice(0);
        //         //     faceUvs[i][0] = temp[2];
        //         //     faceUvs[i][1] = temp[3];
        //         //     faceUvs[i][2] = temp[0];
        //         //     faceUvs[i][3] = temp[1]
        //         // }
        //         // if (flipX) {
        //         //     temp = faceUvs[i].slice(0);
        //         //     faceUvs[i][0] = temp[3];
        //         //     faceUvs[i][1] = temp[2];
        //         //     faceUvs[i][2] = temp[1];
        //         //     faceUvs[i][3] = temp[0]
        //         // }
        //
        //
        //
        //         j+=4;
        //     }
        //
        //
        //     for (let i = 0; i < faceUvs.length; i++) {
        //         // uvAttributes.array[j] = [faceUvs[i][0], faceUvs[i][1], faceUvs[i][3]];
        //         // uvAttributes.array[j + 1] = [faceUvs[i][1], faceUvs[i][2], faceUvs[i][3]];
        //         // j += 2;
        //     }
        //     uvAttributes.needsUpdate = true;
        //
        //
        // }


        return geometry;
    }

    /** Returns shared geometry. Use {@link createBox} when the caller needs to modify or dispose it independently. */
    public static getBox(key: BoxGeometryKey): BoxGeometry {
        const keyStr = serializeBoxGeometryKey(key)
        return Caching.boxGeometryCache.get(keyStr, k => {
            return Geometries.createBox(key);
        })!;
    }

}


