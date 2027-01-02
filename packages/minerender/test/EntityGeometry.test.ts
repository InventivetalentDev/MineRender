import test, { ExecutionContext } from "ava";
import { Box3, Euler, LineSegments, Matrix4, Mesh, MeshBasicMaterial, Raycaster, Scene, Vector3 } from "three";
import { AssetKey, BasicAssetKey } from "../src/assets/AssetKey";
import { ModelTextures } from "../src/assets/ModelTextures";
import { Caching } from "../src/cache/Caching";
import { CubeFace } from "../src/CubeFace";
import { Geometries } from "../src/Geometries";
import { Materials } from "../src/Materials";
import { EntityObject, EntityObjectOptions } from "../src/entity/scene/EntityObject";
import type { EntityLayer, EntityModelCube, EntityModelPart, EntityTransformOp } from "../src/entity/EntityModel";
import { COPLANAR_STEP } from "../src/util/_internal/coplanarStep";
import type { DoubleArray } from "../src/model/Model";

const cube: EntityModelCube = { origin: [1, 2, 3], size: [2, 3, 4], uv: [5, 6] };
const part = (options: Partial<EntityModelPart> = {}): EntityModelPart => ({
    pose: { offset: [0, 0, 0], rotation: [0, 0, 0] }, cubes: [], children: {}, ...options
});
const coordinates = (vector: Vector3) => vector.toArray().map(value => Math.round(value * 1e6) / 1e6);

function fixture(t: ExecutionContext) {
    const original = Materials.getImage;
    const material = new MeshBasicMaterial();
    const objects: EntityObject[] = [];
    Materials.getImage = () => material;
    Caching.clear();
    t.teardown(() => {
        Materials.getImage = original;
        for (const object of objects) object.dispose();
        material.dispose();
        Caching.clear();
    });
    return (root: EntityModelPart, texture: DoubleArray = [64, 32], options?: Partial<EntityObjectOptions>, layers?: Record<string, EntityLayer>) => {
        const object = new EntityObject({ key: new BasicAssetKey("minecraft", "fixture"), id: "minecraft:fixture", layer: { texture, root }, layers }, options);
        object["createMeshes"]();
        objects.push(object);
        return object;
    };
}

function uvs(object: EntityObject, name: string): number[] {
    return Array.from(object.getMeshByName(name)!.geometry.getAttribute("uv").array);
}

const vanillaUvs = [
    [15, 13], [11, 13], [15, 10], [11, 10],
    [9, 13], [5, 13], [9, 10], [5, 10],
    [11, 10], [13, 10], [11, 6], [13, 6],
    [9, 6], [11, 6], [9, 10], [11, 10],
    [17, 13], [15, 13], [17, 10], [15, 10],
    [11, 13], [9, 13], [11, 10], [9, 10]
];
const normalized = (pixels: number[][], width = 64, height = 32) => pixels.flatMap(([u, v]) => [u / width, 1 - v / height]);

test.serial("nested parts compose local radian poses before the entity coordinate conversion and caller transforms", t => {
    const create = fixture(t);
    const model = part({
        pose: { offset: [2, 3, 4], rotation: [0, 0, Math.PI / 2], scale: [2, 1, 1] },
        children: { arm: part({
            pose: { offset: [3, 1, 2], rotation: [Math.PI / 2, Math.PI / 2, 0] }, cubes: [cube],
            children: { hand: part({ pose: { offset: [1, 2, 3], rotation: [0, 0, 0] }, cubes: [cube] }) }
        }) }
    });
    const object = create(model);
    const root = object.getGroupByName("root")!;
    const arm = object.getGroupByName("arm")!;
    const hand = object.getGroupByName("hand")!;
    t.is(arm.parent, root);
    t.is(hand.parent, arm);
    t.deepEqual(coordinates(arm.getWorldPosition(new Vector3())), [-1, -9, 6]);
    t.deepEqual(coordinates(hand.getWorldPosition(new Vector3())), [-4, -13, 5]);
    const meshes: Mesh[] = [];
    object.iterateAllMeshes(mesh => meshes.push(mesh));
    t.deepEqual(meshes.map(mesh => mesh.name), ["mesh:arm", "mesh:hand"]);

    object.setPositionRotationScale(new Vector3(10, 20, 30), new Euler(0, 0, Math.PI / 2), new Vector3(2, 3, 4));
    t.deepEqual(coordinates(hand.getWorldPosition(new Vector3())), [49, 12, 50]);
    t.deepEqual(object.scale.toArray(), [2, 3, 4]);
    t.is(root.parent, object.getLayerGroup("main"));
    t.deepEqual(root.parent!.parent!.scale.toArray(), [-1, -1, 1]);

    const unflipped = create(model, [64, 32], { flip: false });
    t.deepEqual(unflipped.getLayerGroup("main")!.parent!.scale.toArray(), [1, 1, 1]);
    t.deepEqual(coordinates(unflipped.getGroupByName("hand")!.getWorldPosition(new Vector3())), [4, 13, 5]);
});

test.serial("the dataset transform replaces the flip unless the caller sets it", t => {
    fixture(t);
    const corner = (transform: EntityTransformOp[] | undefined, options?: Partial<EntityObjectOptions>) => {
        const object = new EntityObject({ key: new BasicAssetKey("minecraft", "fixture"), id: "minecraft:fixture", transform, layer: { texture: [64, 32], root: part({ cubes: [cube] }) } }, options);
        object["createMeshes"]();
        t.teardown(() => object.dispose());
        // The cube spans [1, 2, 3]..[3, 5, 7] in model space.
        return coordinates(object.getLayerGroup("main")!.localToWorld(new Vector3(1, 2, 3)));
    };
    // Vanilla's living transform: face +Z, flip, then lift the model by 1.501 blocks.
    const living: EntityTransformOp[] = [{ rotate: [0, Math.PI, 0] }, { scale: [-1, -1, 1] }, { translate: [0, -24.016, 0] }];
    t.deepEqual(corner(living), [1, 22.016, -3]);
    t.deepEqual(corner([]), [1, 2, 3]);
    t.deepEqual(corner(undefined), [-1, -2, 3]);
    t.deepEqual(corner(living, { flip: true }), [-1, -2, 3]);
    t.deepEqual(corner(living, { flip: false }), [1, 2, 3]);
});

test.serial("entity transforms preserve nonuniform scale followed by rotation and translation", t => {
    fixture(t);
    const transform: EntityTransformOp[] = [{ scale: [1, 2, 1] }, { rotate: [0, 0, Math.PI / 4] }, { translate: [3, 0, 0] }];
    const object = new EntityObject({ key: new BasicAssetKey("minecraft", "fixture"), id: "minecraft:fixture", transform, layer: { texture: [64, 32], root: part({ cubes: [cube] }) } });
    object["createMeshes"]();
    t.teardown(() => object.dispose());
    const matrix = new Matrix4().makeScale(1, 2, 1)
        .multiply(new Matrix4().makeRotationZ(Math.PI / 4))
        .multiply(new Matrix4().makeTranslation(3, 0, 0));
    const corner = new Vector3(...cube.origin);
    t.deepEqual(coordinates(object.getLayerGroup("main")!.localToWorld(corner.clone())),
        coordinates(corner.applyMatrix4(matrix)));
});

test.serial("entity transforms with zero scale flatten bounds without NaN", t => {
    fixture(t);
    const transform: EntityTransformOp[] = [{ scale: [1, 0, 1] }, { translate: [0, 5, 0] }];
    const object = new EntityObject({ key: new BasicAssetKey("minecraft", "fixture"), id: "minecraft:fixture", transform, layer: { texture: [64, 32], root: part({ cubes: [cube] }) } });
    object["createMeshes"]();
    t.teardown(() => object.dispose());
    const bounds = new Box3().setFromObject(object);
    t.deepEqual(coordinates(bounds.min), [1, 0, 3]);
    t.deepEqual(coordinates(bounds.max), [3, 0, 7]);
});

test.serial("entity bounds follow caller transforms before the scene updates its matrices", t => {
    fixture(t);
    const living: EntityTransformOp[] = [{ rotate: [0, Math.PI, 0] }, { scale: [-1, -1, 1] }, { translate: [0, -24.016, 0] }];
    const object = new EntityObject({ key: new BasicAssetKey("minecraft", "fixture"), id: "minecraft:fixture", transform: living, layer: { texture: [64, 32], root: part({ cubes: [cube] }) } });
    object["createMeshes"]();
    t.teardown(() => object.dispose());
    const scene = new Scene();
    scene.add(object);

    const unscaled = new Box3().setFromObject(object);
    object.position.set(100, 10, 20);
    object.rotation.y = Math.PI;
    object.scale.setScalar(0.5);
    const bounds = new Box3().setFromObject(object);
    scene.updateMatrixWorld(true);
    const updated = new Box3().setFromObject(object);

    t.deepEqual(coordinates(bounds.min), coordinates(updated.min));
    t.deepEqual(coordinates(bounds.max), coordinates(updated.max));
    t.deepEqual(coordinates(bounds.getSize(new Vector3())), coordinates(unscaled.getSize(new Vector3()).multiplyScalar(0.5)));
    t.is(coordinates(bounds.min)[1], coordinates(unscaled.min)[1] * 0.5 + object.position.y);
});

test.serial("cube growth preserves vanilla UV dimensions and mirrored cubes swap side faces and reverse U", t => {
    const create = fixture(t);
    const object = create(part({ children: {
        plain: part({ cubes: [cube] }),
        grown: part({ cubes: [{ ...cube, grow: [0.5, 1, 1.5] }] }),
        mirrored: part({ cubes: [{ ...cube, mirror: true }] }),
        offset: part({ cubes: [{ ...cube, uv: [7, 9] }] })
    } }));
    const grown = object.getMeshByName("grown")!.geometry;
    grown.computeBoundingBox();
    t.deepEqual(coordinates(grown.boundingBox!.min), [0.5, 1, 1.5]);
    t.deepEqual(coordinates(grown.boundingBox!.max), [3.5, 6, 8.5]);
    t.deepEqual(uvs(object, "plain"), normalized(vanillaUvs));
    t.deepEqual(uvs(object, "grown"), normalized(vanillaUvs));
    t.deepEqual(uvs(object, "offset"), normalized(vanillaUvs.map(([u, v]) => [u + 2, v + 3])));
    t.deepEqual(uvs(object, "mirrored"), normalized([
        [5, 13], [9, 13], [5, 10], [9, 10],
        [11, 13], [15, 13], [11, 10], [15, 10],
        [13, 10], [11, 10], [13, 6], [11, 6],
        [11, 6], [9, 6], [11, 10], [9, 10],
        [15, 13], [17, 13], [15, 10], [17, 10],
        [9, 13], [11, 13], [9, 10], [11, 10]
    ]));
    t.deepEqual(Array.from(object.getMeshByName("mirrored")!.geometry.getAttribute("position").array),
        Array.from(object.getMeshByName("plain")!.geometry.getAttribute("position").array));
});

test.serial("every cube face carries its texture rectangle, including mirrored and zero-height cubes", t => {
    const create = fixture(t);
    const object = create(part({ children: {
        plain: part({ cubes: [cube] }),
        mirrored: part({ cubes: [{ ...cube, mirror: true }] }),
        flat: part({ cubes: [{ ...cube, size: [2, 0, 4] }] })
    } }));
    const bounds = (name: string) => Array.from(object.getMeshByName(name)!.geometry.getAttribute("uvBounds").array);
    const faces = (rects: number[][]) => rects.flatMap(([u0, v0, u1, v1]) => new Array(4).fill([u0 / 64, 1 - v1 / 32, u1 / 64, 1 - v0 / 32]).flat());
    const sides = [[11, 6, 13, 10], [9, 6, 11, 10], [15, 10, 17, 13], [9, 10, 11, 13]];
    t.deepEqual(bounds("plain"), faces([[11, 10, 15, 13], [5, 10, 9, 13], ...sides]));
    t.deepEqual(bounds("mirrored"), faces([[5, 10, 9, 13], [11, 10, 15, 13], ...sides]));
    const flat = bounds("flat");
    for (const face of [0, 1, 4, 5]) t.is(flat[face * 16 + 1], flat[face * 16 + 3], `face ${face}`);
});

test.serial("texture dimensions inherit within each part subtree without leaking to siblings", t => {
    const create = fixture(t);
    const object = create(part({ children: {
        large: part({ texture: [128, 64], cubes: [cube], children: {
            inherited: part({ cubes: [cube] }),
            small: part({ texture: [32, 16], cubes: [cube] })
        } }),
        sibling: part({ cubes: [cube] }),
        untextured: part({ texture: [0, 0], cubes: [cube] })
    } }));
    t.deepEqual(uvs(object, "large"), normalized(vanillaUvs, 128, 64));
    t.deepEqual(uvs(object, "inherited"), normalized(vanillaUvs, 128, 64));
    t.deepEqual(uvs(object, "small"), normalized(vanillaUvs, 32, 16));
    t.deepEqual(uvs(object, "sibling"), normalized(vanillaUvs));
    t.deepEqual(uvs(object, "untextured"), new Array(48).fill(0));
});

test.serial("entity layer face masks preserve selected UVs and leave shared full-cube geometry unchanged", t => {
    const create = fixture(t);
    const root = part({ children: { masked: part({ cubes: [cube] }) } });
    const planeRoot = part({ children: { plane: part({ cubes: [{ origin: [0, 0, 0], size: [14, 16, 0], uv: [1, 0] }] }) } });
    const key = new BasicAssetKey("minecraft", "fixture");
    const layer = { key, layer: { root, texture: [64, 32] as [number, number] } };
    const object = create(root, [64, 32], { flip: false, faces: {
        solid: [CubeFace.NORTH, CubeFace.UP], cutout: [CubeFace.NORTH, CubeFace.UP], empty: [], plane: [CubeFace.NORTH]
    } }, {
        solid: { ...layer, render: "solid" }, cutout: { ...layer, render: "cutout" }, empty: layer,
        ordinarySolid: { ...layer, render: "solid" }, ordinaryCutout: layer,
        plane: { key, layer: { root: planeRoot, texture: [16, 16] }, render: "solid" }
    });
    const masked = object.getMeshByName("masked", "solid")!.geometry;
    t.is(masked.getIndex()!.count, 12);
    t.deepEqual(Array.from(masked.getIndex()!.array).map(index => Math.floor(index / 4)), [...new Array(6).fill(2), ...new Array(6).fill(5)]);
    t.deepEqual(Array.from(masked.getAttribute("uv").array), normalized(vanillaUvs));
    t.is(object.getMeshByName("masked", "cutout")!.geometry.getIndex()!.count, 24);
    t.is(object.getMeshByName("masked", "empty")!.geometry.getIndex()!.count, 0);
    t.is(object.getMeshByName("masked", "ordinarySolid")!.geometry.getIndex()!.count, 36);
    t.is(object.getMeshByName("masked", "ordinaryCutout")!.geometry.getIndex()!.count, 72);
    const plane = object.getMeshByName("plane", "plane")!;
    object.updateMatrixWorld(true);
    t.is(plane.geometry.getIndex()!.count, 6);
    t.true(new Raycaster(new Vector3(7, 8, -10), new Vector3(0, 0, 1)).intersectObject(plane).length > 0);
    t.is(new Raycaster(new Vector3(7, 8, 10), new Vector3(0, 0, -1)).intersectObject(plane).length, 0);
    const subsequent = create(part({ cubes: [cube] }));
    t.is(subsequent.getMeshByName("root")!.geometry.getIndex()!.count, 72);
    t.is(Geometries.getBox({ width: 2, height: 3, depth: 4, uv: normalized(vanillaUvs) }).getIndex()!.count, 36);
    t.is(masked.groups.length, 0);
});

test.serial("entity disposal releases nested cube and wireframe geometry without disposing shared resources", t => {
    const create = fixture(t);
    const object = create(part({ cubes: [cube], children: { child: part({ cubes: [cube] }) } }), [64, 32], { wireframe: true });
    const meshes: Mesh[] = [];
    object.iterateAllMeshes(mesh => meshes.push(mesh));
    const helpers = meshes.flatMap(mesh => mesh.children as LineSegments[]);
    const geometries = [...meshes, ...helpers].map(mesh => mesh.geometry);
    const materials = helpers.flatMap(helper => helper.material);
    t.is(geometries.length, 6);
    t.is(materials.length, 4);
    const owned = [...geometries, ...materials];
    const disposals = owned.map(() => 0);
    owned.forEach((resource, index) => resource.addEventListener("dispose", () => disposals[index]++));
    const cached = Geometries.getBox({ width: 2, height: 3, depth: 4, uv: normalized(vanillaUvs) });
    t.true(meshes.every(mesh => mesh.geometry !== cached));
    let sharedDisposals = 0;
    cached.addEventListener("dispose", () => sharedDisposals++);
    (meshes[0].material as MeshBasicMaterial).addEventListener("dispose", () => sharedDisposals++);

    object.disposeAndRemoveAllChildren();
    object.dispose();
    t.deepEqual(disposals, owned.map(() => 1));
    t.is(sharedDisposals, 0);
    t.is(object.children.length, 0);
});

test.serial("cubes show their faces from inside without culling", t => {
    const create = fixture(t);
    // A chicken leg is only painted on its back and bottom faces, which the viewer sees from inside the cube.
    const object = create(part({ children: {
        leg: part({ cubes: [{ origin: [-1, 0, -3], size: [3, 5, 3], uv: [26, 0] }] })
    } }), [64, 32], { flip: false });
    object.updateMatrixWorld(true);
    const hits = new Raycaster(new Vector3(0, 1, -10), new Vector3(0, 0, 1))
        .intersectObject(object.getMeshByName("leg")!).map(hit => Math.round(hit.point.z) + 0);
    t.deepEqual(hits, [-3, 0]);
});

test.serial("flat cubes show the opposite face through their own from both sides, drawn first on the same triangles", t => {
    const create = fixture(t);
    // Allay and vex wings are painted on one face only; vanilla draws it without culling, so it shows from both sides.
    const object = create(part({ children: {
        wing: part({ cubes: [{ origin: [10, 0, 0], size: [2, 7, 0], uv: [12, 7] }] })
    } }), [64, 32], { flip: false });
    object.updateMatrixWorld(true);
    const mesh = object.getMeshByName("wing")!;
    const geometry = mesh.geometry;
    // Box UVs put the south face at u 14..16 and the north face at u 12..14 for this cube.
    const textures = (from: number) => new Raycaster(new Vector3(10.5, 1, from), new Vector3(0, 0, -Math.sign(from)))
        .intersectObject(mesh).map(hit => {
            t.true(Math.abs(hit.point.z) < 1e-6);
            return hit.uv!.x * 64 > 14 ? "south" : "north";
        }).sort();

    t.deepEqual(textures(10), ["north", "south"]);
    t.deepEqual(textures(-10), ["north", "south"]);

    // Each face's copy of the opposite texture comes first and repeats that face's own triangles, so the face wins the depth test.
    const index = Array.from(geometry.getIndex()!.array);
    const position = geometry.getAttribute("position"), uv = geometry.getAttribute("uv");
    const copies = index.slice(0, 12), original = index.slice(12);
    t.is(original.length, 36);
    t.true(copies.every(vertex => vertex >= 24) && original.every(vertex => vertex < 24));
    // The flat axis is Z: the south and north faces, vertices 16 to 23.
    const own = original.filter(vertex => vertex >= 16);
    copies.forEach((copy, corner) => {
        const host = own[corner];
        t.deepEqual([position.getX(copy), position.getY(copy), position.getZ(copy)], [position.getX(host), position.getY(host), position.getZ(host)]);
    });
    // The two textures meet at u = 14, so compare each triangle's middle.
    const middle = (vertices: number[], triangle: number) => vertices.slice(triangle, triangle + 3).reduce((sum, vertex) => sum + uv.getX(vertex) * 64, 0) / 3;
    for (let triangle = 0; triangle < copies.length; triangle += 3) {
        t.not(middle(copies, triangle) > 14, middle(own, triangle) > 14);
    }
});

test.serial("flat cubes in culling render modes keep one face per side", t => {
    const create = fixture(t);
    const object = create(part({ children: {
        wing: part({ cubes: [{ origin: [10, 0, 0], size: [2, 7, 0], uv: [12, 7] }] })
    } }), [64, 32], { flip: false }, {
        main: { key: new BasicAssetKey("minecraft", "fixture"), render: "cutout_cull", layer: { texture: [64, 32], root: part({ children: {
            wing: part({ cubes: [{ origin: [10, 0, 0], size: [2, 7, 0], uv: [12, 7] }] })
        } }) } }
    });
    object.updateMatrixWorld(true);
    const hits = new Raycaster(new Vector3(10.5, 1, -10), new Vector3(0, 0, 1))
        .intersectObject(object.getMeshByName("wing")!).map(hit => Math.round(hit.point.z) + 0);
    t.deepEqual(hits, [0]);
});

test.serial("entity layers keep independent textures, UVs and poses under one shared coordinate conversion", async t => {
    const create = fixture(t);
    const root = part({ children: { head: part({
        pose: { offset: [3, 4, 5], rotation: [0, 0, 0] }, cubes: [cube]
    }) } });
    const main: EntityLayer = {
        key: new BasicAssetKey("custom", "fixture"), texture: AssetKey.parse("textures", "custom:entity/base"),
        layer: { texture: [64, 32], root }
    };
    const wool: EntityLayer = {
        ...main, texture: AssetKey.parse("textures", "custom:entity/overlay"), layer: { texture: [128, 64], root }
    };
    const originalGet = ModelTextures.get;
    const originalMaterial = Materials.createBasicCanvasMaterial;
    const canvases = [{}, {}] as HTMLCanvasElement[];
    const materials = [new MeshBasicMaterial({ color: 0xff0000 }), new MeshBasicMaterial({ color: 0x0000ff })];
    const requested: string[] = [];
    ModelTextures.get = async key => {
        requested.push(key.getFullPath());
        return { width: 1, height: 1, data: { canvas: canvases[key === main.texture ? 0 : 1] } as CanvasRenderingContext2D };
    };
    Materials.createBasicCanvasMaterial = canvas => materials[canvases.indexOf(canvas)];
    t.teardown(() => {
        ModelTextures.get = originalGet;
        Materials.createBasicCanvasMaterial = originalMaterial;
        materials.forEach(material => material.dispose());
    });
    const layers = { main, wool };
    for (const texture of [main.texture!, wool.texture!]) {
        await Caching.textureAssetCache.get(texture.serialize(), async () => ({
            width: 1, height: 1, type: "png", data: Buffer.from([1])
        }));
    }
    const snapshot = JSON.stringify(layers);
    const object = create(root, [64, 32], undefined, layers);
    await object.init();
    const base = object.getMeshByName("head", "main")!;
    const overlay = object.getMeshByName("head", "wool")!;
    t.not(base, overlay);
    t.is(object.getMeshByName("head"), base);
    t.is(object.getGroupByName("head"), object.getGroupByName("head", "main"));
    t.is(object.getMeshByName("head", "missing"), undefined);
    t.is(object.getLayerGroup("main")!.parent, object.getLayerGroup("wool")!.parent);
    t.deepEqual([base.material, overlay.material], materials);
    t.deepEqual(requested, ["entity/base", "entity/overlay"]);
    t.deepEqual([base.renderOrder, overlay.renderOrder], [0, 1]);
    t.deepEqual(Array.from(base.geometry.getAttribute("uv").array), normalized(vanillaUvs));
    t.deepEqual(Array.from(overlay.geometry.getAttribute("uv").array), normalized(vanillaUvs, 128, 64));
    object.getGroupByName("head", "wool")!.rotation.z = Math.PI / 2;
    object.getLayerGroup("wool")!.visible = false;
    object.setPosition(new Vector3(10, 20, 30));
    object.updateMatrixWorld(true);
    t.deepEqual(coordinates(new Box3().setFromObject(base).getCenter(new Vector3())), [5, 12.5, 40]);
    t.deepEqual(coordinates(new Box3().setFromObject(overlay).getCenter(new Vector3())), [10.5, 14, 40]);
    t.true(object.getLayerGroup("main")!.visible);
    t.is(object.getGroupByName("head", "main")!.rotation.z, 0);
    const other = create(root, [64, 32], undefined, layers);
    await other.init();
    t.is(other.getMeshByName("head", "main")!.material, base.material);
    t.is(other.getMeshByName("head", "wool")!.material, overlay.material);
    t.is(requested.length, 2);
    t.is(JSON.stringify(layers), snapshot);
    const legacy = create(root);
    legacy.entity.key = AssetKey.parse("entities", "custom:boat/oak");
    await legacy.init();
    t.is(requested.at(-1), "entity/boat/oak");
});

/** How far the sides of a named cube moved outward, in steps: [-x, -y, -z, +x, +y, +z]. */
function steps(object: EntityObject, name: string, origin: number[], size: number[], layer = "main"): number[] {
    const { geometry } = object.getMeshByName(name, layer)!;
    geometry.computeBoundingBox();
    const { min, max } = geometry.boundingBox!;
    return [...min.toArray().map((value, axis) => origin[axis] - value), ...max.toArray().map((value, axis) => value - origin[axis] - size[axis])]
        .map(value => Math.round(value / COPLANAR_STEP * 100) / 100 + 0);
}

const box = (origin: [number, number, number], size: [number, number, number], pose: Partial<EntityModelPart["pose"]> = {}): EntityModelPart =>
    part({ pose: { offset: [0, 0, 0], rotation: [0, 0, 0], ...pose }, cubes: [{ origin, size, uv: [0, 0] }] });

test.serial("faces that overlap in a plane are separated in draw order without changing the model", t => {
    const create = fixture(t);
    const leg = (x: number) => box([-2, 0, -2], [4, 12, 4], { offset: [x, 12, 0] });
    const root = part({ children: { right_leg: leg(-1.9), left_leg: leg(1.9), away: leg(10) } });
    const snapshot = JSON.stringify(root);
    const object = create(root);
    t.deepEqual(steps(object, "right_leg", [-2, 0, -2], [4, 12, 4]), [0, 0, 0, 0, 0, 0]);
    // Its sides are in no plane of the other leg.
    t.deepEqual(steps(object, "left_leg", [-2, 0, -2], [4, 12, 4]), [0, 1, 1, 0, 1, 1]);
    t.deepEqual(steps(object, "away", [-2, 0, -2], [4, 12, 4]), [0, 0, 0, 0, 0, 0]);
    t.is(JSON.stringify(root), snapshot);
});

test.serial("stacked cubes are separated where they meet and where their sides are flush", t => {
    const create = fixture(t);
    const object = create(part({ children: { lower: box([0, 0, 0], [4, 4, 4]), upper: box([0, 4, 0], [4, 4, 4]) } }));
    t.deepEqual(steps(object, "lower", [0, 0, 0], [4, 4, 4]), [0, 0, 0, 0, 0, 0]);
    t.deepEqual(steps(object, "upper", [0, 4, 0], [4, 4, 4]), [1, 1, 1, 1, 0, 1]);
});

test.serial("coplanar faces are found through rotated, scaled and mirrored parts", t => {
    const create = fixture(t);
    const object = create(part({ children: {
        base: box([-4, -4, -4], [8, 8, 8]),
        turned: box([-10, -2, -2], [14, 4, 4], { rotation: [0, Math.PI / 2, 0] }),
        scaled: box([-0.75, 0, 1], [1.5, 0.5, 1], { scale: [2, 2, 2] }),
        mirrored: box([0, -3.5, 1], [1, 1, 3], { scale: [-1, 1, 1] }),
        tilted: box([-3, -3, -3], [6, 6, 6], { rotation: [0.3, 0, 0] })
    } }));
    // Its +x side faces the base's back.
    t.deepEqual(steps(object, "turned", [-10, -2, -2], [14, 4, 4]), [0, 0, 0, 1, 0, 0]);
    // Half a step of growth is one step after the part's scale.
    t.deepEqual(steps(object, "scaled", [-0.75, 0, 1], [1.5, 0.5, 1]), [0, 0, 0, 0, 0, 0.5]);
    t.deepEqual(steps(object, "mirrored", [0, -3.5, 1], [1, 1, 3]), [0, 0, 0, 0, 0, 1]);
    t.deepEqual(steps(object, "tilted", [-3, -3, -3], [6, 6, 6]), [0, 0, 0, 0, 0, 0]);
});

test.serial("faces in front of others stay in front, whichever is drawn first", t => {
    const create = fixture(t);
    // The backing moves forward because it shares the neighbor's plane.
    const neighbor = box([-2, 0, 0], [2.25, 4, 4]), backing = box([0, 0, 0], [4, 4, 4]);
    for (const rotation of [[0, 0, 0], [0.4, 0.7, -0.2]] as [number, number, number][]) {
        const fronts = (children: Record<string, EntityModelPart>) => {
            const object = create(part({ children: { turned: part({ pose: { offset: [1, 2, 3], rotation }, children }) } }));
            return Object.fromEntries(Object.keys(children).map(name => {
                const mesh = object.getMeshByName(name)!, scale = mesh.parent!.scale.z;
                mesh.geometry.computeBoundingBox();
                return [name, mesh.geometry.boundingBox!.max.z * scale];
            }));
        };
        const inFront = (children: Record<string, EntityModelPart>, gap: number, ...order: string[]) => {
            const z = fronts(children);
            order.slice(1).forEach((name, index) => t.true(z[name] - z[order[index]] > gap - 1e-5, `${order[index]} ${z[order[index]]}, ${name} ${z[name]}`));
        };
        inFront({ neighbor, backing, detail: box([1, 1, 3.0015], [2, 2, 1]) }, COPLANAR_STEP, "neighbor", "backing", "detail");
        inFront({ detail: box([1, 1, 3.0015], [2, 2, 1]), neighbor, backing }, COPLANAR_STEP, "neighbor", "backing", "detail");
        // Far enough away not to be widened, but close enough for the backing to pass it.
        inFront({ detail: box([1, 1, 3.0025], [2, 2, 1]), neighbor, backing }, COPLANAR_STEP, "neighbor", "backing", "detail");
        inFront({ neighbor, backing, flat: box([1, 1, 4], [2, 2, 0]) }, COPLANAR_STEP, "neighbor", "backing", "flat");
        inFront({ neighbor, backing, flat: box([1, 1, 4.0015], [2, 2, 0]), cover: box([1, 1, 3.003], [2, 2, 1]) }, COPLANAR_STEP, "backing", "flat", "cover");
        // Vanilla sets some later cubes back by 0.001, such as the wolf's muzzle.
        inFront({ backing, recessed: box([1, 1, 0], [2, 2, 3.999]) }, COPLANAR_STEP, "recessed", "backing");
        inFront({ backing, recessed: box([1, 1, 0], [2, 2, 3.999]), third: box([1, 1, 0], [1, 1, 3.999]) }, COPLANAR_STEP, "recessed", "third", "backing");
        inFront({ neighbor, backing, third: box([2, 1, 0], [1, 1, 4], { scale: [1, 1, 1.0005] }) }, COPLANAR_STEP, "neighbor", "backing", "third");
    }
});

test.serial("flat cubes move away from the cube behind them and stay flat", t => {
    const create = fixture(t);
    const object = create(part({ children: {
        base: box([0, 0, 0], [4, 4, 4]), front: box([1, 1, 4], [2, 2, 0]), back: box([1, 1, 0], [2, 2, 0])
    } }));
    t.deepEqual(steps(object, "front", [1, 1, 4], [2, 2, 0]), [0, 0, -1, 0, 0, 1]);
    t.deepEqual(steps(object, "back", [1, 1, 0], [2, 2, 0]), [0, 0, 1, 0, 0, -1]);
});

test.serial("layers that draw the same cube keep it the same size, also at another scale", t => {
    const create = fixture(t);
    const root = (size: number, scale: [number, number, number]) => part({ children: {
        a: box([0, 0, 0], [size, size, size], { scale }),
        b: box([size / 2, 0, 0], [size, size, size], { scale })
    } });
    const layer = (root: EntityModelPart): EntityLayer => ({ key: new BasicAssetKey("minecraft", "fixture"), layer: { texture: [64, 32], root } });
    const main = root(4, [1, 1, 1]);
    const object = create(main, [64, 32], undefined, { main: layer(main), eyes: layer(root(4, [1, 1, 1])), scaled: layer(root(8, [0.5, 0.5, 0.5])) });
    for (const [name, size, factor] of [["main", 4, 1], ["eyes", 4, 1], ["scaled", 8, 2]] as const) {
        t.deepEqual(steps(object, "a", [0, 0, 0], [size, size, size], name), [0, 0, 0, 0, 0, 0]);
        t.deepEqual(steps(object, "b", [size / 2, 0, 0], [size, size, size], name), [0, 1, 1, 0, 1, 1].map(step => step * factor));
    }
});

test.serial("faces that cannot all move stay where they are", t => {
    const create = fixture(t);
    const neighbor = box([-2, 0, 0], [2.25, 4, 4]), backing = box([0, 0, 0], [4, 4, 4]);
    const front = (object: EntityObject, name: string) => steps(object, name, [0, 0, 0], [4, 4, 4])[5];
    // The space between the backing and a face that points at it, seen through a hole in the texture.
    t.is(front(create(part({ children: { neighbor, backing, shell: box([1, 1, 4.001], [2, 2, 1]) } })), "backing"), 0);
    // The flat cube would pass the box behind its other side.
    const flat = box([1, 1, 4.0015], [2, 2, 0]);
    const between = create(part({ children: { neighbor, backing, flat, behind: box([1, 1, 4.003], [2, 2, 1]) } }));
    t.is(front(between, "backing"), 0);
    t.deepEqual(steps(between, "flat", [1, 1, 4.0015], [2, 2, 0]), [0, 0, 0, 0, 0, 0]);
    // Each later box would end up in front of the one before it, until one would move 0.1 units.
    const offsets = Array.from({ length: 60 }, (_, index) => index * 0.01);
    const stack = create(part({ children: Object.fromEntries(offsets.map(x => [`box${x}`, box([x, 0, 0], [4, 4, 4])])) }));
    const amounts = offsets.map(x => steps(stack, `box${x}`, [x, 0, 0], [4, 4, 4])[5] * COPLANAR_STEP);
    t.true(Math.max(...amounts) < 0.1);
});

test.serial("slightly tilted cubes are not treated as coplanar", t => {
    const create = fixture(t);
    const object = create(part({ children: { base: box([0, 0, 0], [4, 4, 4]), tilted: box([1, 1, 3], [2, 2, 1], { rotation: [0.0005, 0, 0] }) } }));
    t.deepEqual(steps(object, "tilted", [1, 1, 3], [2, 2, 1]), [0, 0, 0, 0, 0, 0]);
});

test.serial("models with skewed, nearly collapsed or inside-out cubes keep their geometry", t => {
    const create = fixture(t);
    const overlapping = { a: box([0, 0, 0], [4, 4, 4]), b: box([2, 0, 0], [4, 4, 4]) };
    const away = (options: Partial<EntityModelPart>) => part({ pose: { offset: [50, 0, 0], rotation: [0, 0, 0] }, ...options });
    const moved = (extra: EntityModelPart) => steps(create(part({ children: { ...overlapping, extra } })), "b", [2, 0, 0], [4, 4, 4]).some(step => step !== 0);
    t.true(moved(away({ cubes: [cube] })));
    t.false(moved(away({ pose: { offset: [50, 0, 0], rotation: [0, 0, 0], scale: [3, 1, 1] }, children: { child: box([0, 0, 0], [1, 1, 1], { rotation: [0, 0.5, 0] }) } })));
    for (const scale of [0, 0.001]) t.false(moved(away({ pose: { offset: [50, 0, 0], rotation: [0, 0, 0], scale: [1, 1, scale] }, cubes: [cube] })));
    t.false(moved(away({ cubes: [{ ...cube, grow: [0, 0, -3] }] })));
});

test.serial("nested cubes keep one sort center when their faces move by different amounts", t => {
    const create = fixture(t);
    const object = create(part({ children: {
        neighbor: box([-9, 0, -1], [2, 4, 2]), outer: box([-9, 0, -9], [18, 4, 18]), inner: box([-6, 0, -6], [12, 4, 12])
    } }));
    const spheres = ["outer", "inner"].map(name => object.getMeshByName(name)!.geometry.boundingSphere!);
    t.notDeepEqual(steps(object, "outer", [-9, 0, -9], [18, 4, 18]), steps(object, "inner", [-6, 0, -6], [12, 4, 12]));
    for (const { center } of spheres) t.deepEqual(center.toArray(), [0, 2, 0]);
    const position = object.getMeshByName("outer")!.geometry.getAttribute("position");
    for (let index = 0; index < position.count; index++) t.true(spheres[0].containsPoint(new Vector3().fromBufferAttribute(position, index)));
});
