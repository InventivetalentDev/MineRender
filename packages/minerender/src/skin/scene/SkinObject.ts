import { SceneObject } from "../../renderer/SceneObject";
import { BoxGeometry, Material, Object3D } from "three";
import { SKIN_PARTS, SkinPart } from "../SkinPart";
import { classicSkinTextureCoordinates, SkinTextureCoordinates, slimSkinTextureCoordinates } from "../SkinTextureCoordinates";
import { classicSkinGeometries, SkinGeometries, slimSkinGeometries } from "../SkinGeometries";
import { Axis } from "../../Axis";
import { Materials } from "../../Materials";
import { merge } from "../../util/_internal/merge";
import { COPLANAR_STEP } from "../../util/_internal/coplanarStep";
import { SceneObjectOptions } from "../../renderer/SceneObjectOptions";
import { DeepPartial, toRadians } from "../../util/util";
import { SkinTextures } from "../SkinTextures";
import { CapeLayout, capeTextureSizes } from "../CapeLayout";
import type { Armor, ArmorSet } from "../../armor/Armor";
import type { EntityObject } from "../../entity/scene/EntityObject";
import type { EntityLayer, EntityModelPart } from "../../entity/EntityModel";

let ArmorClass: typeof Armor | undefined;
let EntityObjectClass: typeof EntityObject | undefined;

function hasCubes(part: EntityModelPart): boolean {
    return part.cubes.length > 0 || Object.values(part.children).some(hasCubes);
}

/**
 * Vanilla's limbs overlap each other and the body in the same planes, which flickers.
 * These parts grow by this many steps, so later parts in vanilla's draw order end up on top.
 */
const COPLANAR_STEPS: Partial<Record<SkinPart, number>> = {
    rightArm: 1, rightSleeve: 1, leftArm: 1, leftSleeve: 1,
    rightLeg: 2, rightTrousers: 2, leftLeg: 3, leftTrousers: 3
};

// Vanilla raises upside-down players by their 1.8-block height plus 0.1, before the 15/16 player scale.
const UPSIDE_DOWN_OFFSET = (1.8 + 0.1) * 16 / 0.9375;

/** A player model facing +Z. Left and right parts are the player's own: left is +X, right is -X. */
export class SkinObject extends SceneObject {

    public readonly options: SkinObjectOptions;

    private slim: boolean = false;
    private detectedSlim: boolean = false;
    private skinTextureSrc?: string;
    private skinMaterial?: Material;
    private skinLoad: number = 0;

    private capeLoad: number = 0;
    private armorLoad: number = 0;
    private armorObjects: { part: string; object: EntityObject }[] = [];

    private model?: Object3D;


    constructor(options?: DeepPartial<SkinObjectOptions>) {
        super();
        this.options = merge({}, SceneObject.DEFAULT_OPTIONS, options ?? {});
        this.slim = this.options.slim ?? false;
    }

    async init(): Promise<void> {
        const cape = this.getGroupByName(SkinPart.CAPE);
        const capeOnBody = cape?.parent === this.getGroupByName(SkinPart.BODY);
        this.createMeshes();
        if (cape) {
            const body = this.getGroupByName(SkinPart.BODY)!;
            // Existing capes keep their body-relative pose; pre-init capes use skin coordinates.
            if (capeOnBody) body.add(cape);
            else body.attach(cape);
        }
        for (const { part, object } of this.armorObjects) this.getGroupByName(part)!.add(object);
        this.updateEars();
        this.updateUpsideDown();
    }

    protected removeMeshes(): void {

    }

    protected createMeshes() {
        const mat = this.skinMaterial ?? Materials.MISSING_TEXTURE;
        // The parts share one root so the upside-down transform keeps caller placement and joint poses.
        this.model?.removeFromParent();
        const model = this.model = new Object3D();
        this.add(model);

        {
            const headGroup = this.createGroup("head", 0, 28, 0, Axis.Y, -4);
            model.add(headGroup);

            const headGeo = this.getBoxGeometry(SkinPart.HEAD);
            const head = this.createAndAddMesh("head", headGroup, headGeo, mat, Axis.Y, 4);

            const hatGeo = this.getBoxGeometry(SkinPart.HAT);
            const hat = this.createAndAddMesh("hat", headGroup, hatGeo, mat, Axis.Y, 4);
        }

        {
            const bodyGroup = this.createGroup("body", 0, 24, 0);
            model.add(bodyGroup);

            const bodyGeo = this.getBoxGeometry(SkinPart.BODY);
            const body = this.createAndAddMesh("body", bodyGroup, bodyGeo, mat, Axis.Y, -6);

            const jacketGeo = this.getBoxGeometry(SkinPart.JACKET);
            const jacket = this.createAndAddMesh("jacket", bodyGroup, jacketGeo, mat, Axis.Y, -6);
        }

        {
            {
                const leftArmGroup = this.createGroup("leftArm", 5, 22, 0);
                model.add(leftArmGroup);

                const leftArmGeo = this.getBoxGeometry(SkinPart.LEFT_ARM);
                const leftArm = this.createAndAddMesh("leftArm", leftArmGroup, leftArmGeo, mat, Axis.Y, -4);
                leftArm.position.x = this.slim ? 0.5 : 1;

                const leftSleeveGeo = this.getBoxGeometry(SkinPart.LEFT_SLEEVE);
                const leftSleeve = this.createAndAddMesh("leftSleeve", leftArmGroup, leftSleeveGeo, mat, Axis.Y, -4);
                leftSleeve.position.x = this.slim ? 0.5 : 1;
            }
            {
                const rightArmGroup = this.createGroup("rightArm", -5, 22, 0);
                model.add(rightArmGroup);

                const rightArmGeo = this.getBoxGeometry(SkinPart.RIGHT_ARM);
                const rightArm = this.createAndAddMesh("rightArm", rightArmGroup, rightArmGeo, mat, Axis.Y, -4);
                rightArm.position.x = this.slim ? -0.5 : -1;

                const rightSleeveGeo = this.getBoxGeometry(SkinPart.RIGHT_SLEEVE);
                const rightSleeve = this.createAndAddMesh("rightSleeve", rightArmGroup, rightSleeveGeo, mat, Axis.Y, -4);
                rightSleeve.position.x = this.slim ? -0.5 : -1;
            }
        }

        {
            {
                const leftLegGroup = this.createGroup("leftLeg", 1.9, 12, 0);
                model.add(leftLegGroup);

                const leftLegGeo = this.getBoxGeometry(SkinPart.LEFT_LEG);
                const leftLeg = this.createAndAddMesh("leftLeg", leftLegGroup, leftLegGeo, mat, Axis.Y, -6);

                const leftTrousersGeo = this.getBoxGeometry(SkinPart.LEFT_TROUSERS);
                const leftTrousers = this.createAndAddMesh("leftTrousers", leftLegGroup, leftTrousersGeo, mat, Axis.Y, -6);
            }
            {
                const rightLegGroup = this.createGroup("rightLeg", -1.9, 12, 0);
                model.add(rightLegGroup);

                const rightLegGeo = this.getBoxGeometry(SkinPart.RIGHT_LEG);
                const rightLeg = this.createAndAddMesh("rightLeg", rightLegGroup, rightLegGeo, mat, Axis.Y, -6);

                const rightTrousersGeo = this.getBoxGeometry(SkinPart.RIGHT_TROUSERS);
                const rightTrousers = this.createAndAddMesh("rightTrousers", rightLegGroup, rightTrousersGeo, mat, Axis.Y, -6);
            }
        }


    }


    /**
     * Loads a skin texture, detecting slim arms and legacy layouts by default.
     * To override detection, set `slim` or `legacy` in the options passed to
     * `new SkinObject(options)` or `scene.addSkin(src, options)`.
     * Use {@link setSlim} or {@link setLegacy} to change these settings later.
     *
     * @param src - URL of the skin texture.
     */
    public async setSkinTexture(src: string): Promise<void> {
        if (typeof src === "undefined") return;
        this.skinTextureSrc = src;
        const load = ++this.skinLoad;
        const texture = await SkinTextures.get(src, this.options.legacy);
        if (load !== this.skinLoad) return;

        this.skinMaterial = texture.material;
        this.detectedSlim = texture.slim;
        this.updateSlim(this.options.slim ?? this.detectedSlim);
        for (const part of SKIN_PARTS) {
            if (part === SkinPart.CAPE) continue;
            const mesh = this.getMeshByName(part);
            if (mesh) {
                mesh.material = texture.material;
            }
        }
        this.notifyDirty();
    }

    /** Load a cape texture in the selected layout, or pass undefined to remove the cape. */
    public async setCapeTexture(src?: string, layout: CapeLayout = "minecraft"): Promise<void> {
        const load = ++this.capeLoad;
        if (src === undefined) {
            const group = this.getGroupByName(SkinPart.CAPE);
            group?.removeFromParent();
            this.notifyDirty();
            return;
        }

        const material = await SkinTextures.getCape(src, layout);
        if (load !== this.capeLoad) return;
        const size = capeTextureSizes[layout];
        const geometry = this._getBoxGeometryFromDimensions(
            classicSkinGeometries.cape, classicSkinTextureCoordinates.cape, size, size);
        const mesh = this.getMeshByName(SkinPart.CAPE);
        if (mesh) {
            mesh.material = material;
            mesh.geometry = geometry;
        } else {
            const body = this.getGroupByName(SkinPart.BODY);
            const group = this.createGroup(SkinPart.CAPE);
            group.position.set(0, body ? 0 : 24, -2);
            (body ?? this).add(group);
            group.rotation.x = toRadians(6);
            const cape = this.createAndAddMesh(SkinPart.CAPE, group, geometry, material);
            cape.position.set(0, -8, -0.5);
        }
        this.notifyDirty();
    }

    /**
     * Loads armor from 1.21.4+ equipment assets, or pass undefined to remove it.
     * Each piece moves with the skin part it covers.
     */
    public async setArmor(armor?: ArmorSet): Promise<void> {
        const load = ++this.armorLoad;
        const objects: { part: string; object: EntityObject }[] = [];
        if (armor) {
            const Armor = ArmorClass ??= (await import("../../armor/Armor")).Armor;
            const EntityObject = EntityObjectClass ??= (await import("../../entity/scene/EntityObject")).EntityObject;
            const { separateCoplanarCubes } = await import("../../entity/_internal/coplanarCubes");
            const model = await Armor.getEntity(armor);
            if (model) {
                // Each part becomes its own object, so pieces on different parts are separated first.
                const armorLayers = separateCoplanarCubes(model.layers!);
                const parts = { head: "head", body: "body", left_arm: "leftArm", right_arm: "rightArm", left_leg: "leftLeg", right_leg: "rightLeg" };
                for (const [name, part] of Object.entries(parts)) {
                    const layers: Record<string, EntityLayer> = {};
                    for (const [draw, layer] of Object.entries(armorLayers)) {
                        const child = layer.layer.root.children[name];
                        if (!child || !hasCubes(child)) continue;
                        // The skin group supplies the dataset part's pivot; nested parts retain their own poses.
                        const pose: EntityModelPart["pose"] = { offset: [0, 0, 0], rotation: [0, 0, 0] };
                        layers[draw] = { ...layer, layer: { ...layer.layer, root: {
                            pose, cubes: [], children: { [name]: { ...child, pose } }
                        } } };
                    }
                    const first = Object.values(layers)[0];
                    if (!first) continue;
                    const object = new EntityObject({ ...first, id: model.id, layers }, { flip: false });
                    object.rotation.x = Math.PI;
                    objects.push({ part, object });
                }
            }
        }
        const results = await Promise.allSettled(objects.map(({ object }) => object.init()));
        const failure = results.find(result => result.status === "rejected");
        if (load !== this.armorLoad || failure) {
            for (const { object } of objects) object.dispose();
            if (load === this.armorLoad && failure?.status === "rejected") throw failure.reason;
            return;
        }
        for (const { object } of this.armorObjects) { object.dispose(); object.removeFromParent(); }
        this.armorObjects = objects;
        for (const { part, object } of objects) this.getGroupByName(part)?.add(object);
        this.notifyDirty();
    }

    /** Select the arm model, or pass undefined to use texture detection. */
    public setSlim(slim?: boolean): void {
        this.options.slim = slim;
        this.updateSlim(slim ?? this.detectedSlim);
    }

    private updateSlim(slim: boolean): void {
        if (slim === this.slim) return;
        this.slim = slim;

        const offset = slim ? -0.5 : 0.5;
        for (const part of [SkinPart.LEFT_ARM, SkinPart.LEFT_SLEEVE, SkinPart.RIGHT_ARM, SkinPart.RIGHT_SLEEVE]) {
            const mesh = this.getMeshByName(part);
            if (mesh) {
                mesh.geometry = this.getBoxGeometry(part);
                mesh.position.x += part === SkinPart.LEFT_ARM || part === SkinPart.LEFT_SLEEVE ? offset : -offset;
            }
        }
        this.notifyDirty();
    }

    /** Shows or hides deadmau5's ears, which vanilla draws from the skin texture at 24,0 for that player only. */
    public setEars(ears: boolean): void {
        if (ears === (this.options.ears ?? false)) return;
        this.options.ears = ears;
        this.updateEars();
    }

    private updateEars(): void {
        const head = this.getGroupByName(SkinPart.HEAD);
        if (!head) return;
        // Vanilla's left_ear is on the player's right; these names follow the player's own sides, like the arms.
        for (const [part, x] of [[SkinPart.LEFT_EAR, 6], [SkinPart.RIGHT_EAR, -6]] as const) {
            const ear = this.getMeshByName(part);
            if (!this.options.ears) {
                ear?.removeFromParent();
            } else if (!ear) {
                const mesh = this.createAndAddMesh(part, head, this.getBoxGeometry(part), this.skinMaterial ?? Materials.MISSING_TEXTURE);
                mesh.position.set(x, 9, 0.5);
            }
        }
        this.notifyDirty();
    }

    /** Turns the player upside down, as vanilla does for players named Dinnerbone or Grumm. */
    public setUpsideDown(upsideDown: boolean): void {
        if (upsideDown === (this.options.upsideDown ?? false)) return;
        this.options.upsideDown = upsideDown;
        this.updateUpsideDown();
    }

    private updateUpsideDown(): void {
        if (!this.model) return;
        const upsideDown = this.options.upsideDown ?? false;
        this.model.position.y = upsideDown ? UPSIDE_DOWN_OFFSET : 0;
        this.model.rotation.z = upsideDown ? Math.PI : 0;
        this.notifyDirty();
    }

    /** Select the texture layout, or pass undefined to detect it from image dimensions. */
    public async setLegacy(legacy?: boolean): Promise<void> {
        if (legacy === this.options.legacy) return;
        this.options.legacy = legacy;
        if (this.skinTextureSrc) await this.setSkinTexture(this.skinTextureSrc);
    }

    public dispose(): void {
        this.skinLoad++;
        this.capeLoad++;
        this.armorLoad++;
        for (const { object } of this.armorObjects.splice(0)) { object.dispose(); object.removeFromParent(); }
        super.dispose();
    }

    //TODO: layer toggles


    protected getBoxGeometry(part: SkinPart): BoxGeometry {
        const coordinates: SkinTextureCoordinates = this.slim ? slimSkinTextureCoordinates : classicSkinTextureCoordinates;
        const geometries: SkinGeometries = this.slim ? slimSkinGeometries : classicSkinGeometries;
        const grow = (COPLANAR_STEPS[part] ?? 0) * COPLANAR_STEP * 2;
        const [width, height, depth] = geometries[part];
        return this._getBoxGeometryFromDimensions([width + grow, height + grow, depth + grow], coordinates[part], [64, 64], [64, 64]);
    }


}

/** Player settings passed to `new SkinObject(options)` or `scene.addSkin(src, options)`. */
export interface SkinObjectOptions extends SceneObjectOptions {
    /** Forces slim (`true`) or classic (`false`) arms. Omit it to detect the model from the texture. */
    slim?: boolean;
    /** Forces the legacy (`true`) or modern (`false`) texture layout. Omit it to detect the layout. */
    legacy?: boolean;
    /** Draws deadmau5's ears from the skin texture. Vanilla shows them only for that player name. */
    ears?: boolean;
    /** Turns the player upside down. Vanilla does this for players named Dinnerbone or Grumm. */
    upsideDown?: boolean;
}
