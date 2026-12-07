import test from "ava";
import { BoxGeometry, BufferGeometry, Float32BufferAttribute } from "three";
import { Geometries } from "../src/Geometries";

test("each run of vertices gets its face's UV rectangle, whatever the index order", t => {
    const geometry = new BufferGeometry();
    geometry.setAttribute("uv", new Float32BufferAttribute([0.5, 0.25, 0, 0.25, 0, 0, 0.5, 0, 1, 1, 0.75, 1, 0.75, 0.5, 1, 0.5], 2));
    geometry.setIndex([0, 3, 2, 0, 2, 1, 4, 7, 6, 4, 6, 5]);
    const bounds = Geometries.addUvBounds(geometry);
    t.is(geometry.getAttribute("uvBounds"), bounds);
    t.deepEqual(Array.from(bounds.array), [
        ...Array(4).fill([0, 0, 0.5, 0.25]).flat(),
        ...Array(4).fill([0.75, 0.5, 1, 1]).flat()
    ]);
    t.deepEqual(Array.from(Geometries.addUvBounds(geometry, 8).array.slice(0, 4)), [0, 0, 1, 1]);
});

test("box geometry gets one rectangle per side, and other layouts are rejected", t => {
    const box = new BoxGeometry();
    t.deepEqual(Array.from(Geometries.addUvBounds(box).array.slice(0, 8)), [0, 0, 1, 1, 0, 0, 1, 1]);
    t.throws(() => Geometries.addUvBounds(box, 5), { message: "24 vertices do not form faces of 5 vertices" });
    t.throws(() => Geometries.addUvBounds(new BufferGeometry()), { message: "Geometry needs a two-component uv attribute" });
});
