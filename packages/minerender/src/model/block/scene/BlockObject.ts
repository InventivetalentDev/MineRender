import { SceneObject } from "../../../renderer/SceneObject";
import { BlockState, BlockStateVariant } from "../BlockState";
import { SceneObjectOptions } from "../../../renderer/SceneObjectOptions";
import { isModelObject, ModelObject, ModelObjectOptions } from "../../scene/ModelObject";
import { Caching } from "../../../cache/Caching";
import { Models } from "../../../assets/Models";
import { merge } from "../../../util/_internal/merge";
import { Euler, Matrix4, Quaternion, Vector3 } from "three";
import { Maybe } from "../../../util/util";
import { MineRenderError } from "../../../error/MineRenderError";
import { BlockStateProperties, BlockStatePropertyDefaults } from "../BlockStateProperties";
import { InstanceReference, isInstanceReference } from "../../../instance/InstanceReference";
import { AssetKey } from "../../../assets/AssetKey";
import { BlockTints } from "../BlockTints";
import { ModelCulling } from "../../ModelCulling";
import { BlockStateResolver } from "../BlockStateResolver";
import { buildFluidBackQuads, FluidFaces, FluidKind, FluidRules, FluidSampler, resolveBlockFluidState } from "../../fluid/FluidGeometry";
import { MineRenderData } from "../../../assets/MineRenderData";
import { BannerPatterns, type BannerPattern, type DyeColor } from "../../../assets/BannerPatterns";
import { BlockEntities, ResolvedBlockEntity } from "../../../assets/BlockEntities";
import { Entities } from "../../../assets/Entities";
import type { EntityModel } from "../../../entity/EntityModel";
import type { EntityObject } from "../../../entity/scene/EntityObject";
import { Biomes } from "../../../assets/Biomes";
import type { ItemModel, Model, TripleArray } from "../../Model";
import { logger } from "../../../util/log";

const log = logger("BlockObject");

/** Controls the model parts selected by a blockstate. Create it through {@link MineRenderScene.addBlock}. */
export class BlockObject extends SceneObject {

    public readonly isBlockObject: true = true;

    public static readonly DEFAULT_OPTIONS: BlockObjectOptions = merge({}, ModelObject.DEFAULT_OPTIONS, <BlockObjectOptions>{
        applyDefaultState: true
    });
    public readonly options: BlockObjectOptions;
    private readonly variantPosition?: TripleArray;

    private _previousState: BlockStateProperties = {};
    private _state: BlockStateProperties = {};
    private _variant: Maybe<BlockStateVariant> = undefined;

    private _instanceState: BlockStateProperties[] = [];
    private _instanceVariant: BlockStateVariant[][] = [];
    private _instanceModel: (ModelObject | InstanceReference<ModelObject>)[] = [];

    private _variants: BlockStateVariant[] = [];
    private _models: (ModelObject | InstanceReference<ModelObject>)[] = [];
    private _cullMask = 0;
    private _fluidKey?: string;
    private _fluidRules: FluidRules = {};
    private _fluidSampler?: FluidSampler;
    private readonly biomePosition?: TripleArray;
    private waterTint?: number;
    private _fluidModels: (ModelObject | InstanceReference<ModelObject>)[] = [];
    private _entities: EntityObject[] = [];
    private _entityPlacement = new Matrix4();
    private _entityGeneration = 0;

    constructor(readonly blockState: BlockState, options?: Partial<BlockObjectOptions>) {
        super(options);
        this.options = merge({}, BlockObject.DEFAULT_OPTIONS, options ?? {});
        if (options?.bannerPatterns !== undefined) this.options.bannerPatterns = structuredClone(options.bannerPatterns);
        this.variantPosition = options?.variantPosition ? [...options.variantPosition] : undefined;
        this.biomePosition = options?.biomePosition ? [...options.biomePosition] : undefined;
        //TODO
    }

    async init(): Promise<void> {
        this._fluidRules = await MineRenderData.get("fluids", this.blockState.key?.root);
        if (this.options.applyDefaultState) {
            this._setState(await BlockStateResolver.defaults(this.blockState));
        }
        if (this.options.initialState !== undefined) this._setState(this.options.initialState);
        await this.recreateModels();
        //TODO
    }

    dispose() {
        this.clearModels();
        super.dispose();
    }

    removeFromScene() {
        this.clearModels();
        super.removeFromScene();
    }

    private clearModels() {
        this.removeModels(this._models.splice(0));
        this._entityGeneration++;
        this.removeEntities(this._entities.splice(0));
        this._fluidKey = undefined;
        this._fluidModels = [];
        this._isInstanced = false;
        this._instanceCounter = 0;
    }

    private removeModels(models: (ModelObject | InstanceReference<ModelObject>)[]) {
        for (const model of models) {
            model.removeFromScene();
            if (!isInstanceReference(model)) model.dispose();
        }
    }

    private removeEntities(entities: EntityObject[]) {
        for (const entity of entities) {
            entity.removeFromScene();
            entity.dispose();
        }
    }

    /** Entity models drawn for this block instead of its block model; they are scene children, unlike the block. */
    public get blockEntities(): readonly EntityObject[] {
        return this._entities;
    }

    /** Model placements drawn for this block, including its fluid surface. */
    public get models(): readonly (ModelObject | InstanceReference<ModelObject>)[] {
        return this._models;
    }

    /** Sets visibility for this block's model instances and block entities. */
    public setVisible(visible: boolean): void {
        this.visible = visible;
        for (const model of this._models) {
            if (isInstanceReference(model)) {
                model.setVisible(visible);
            } else {
                model.visible = visible;
            }
        }
        for (const entity of this._entities) {
            entity.visible = visible;
        }
        this.notifyDirty();
    }

    /**
     * Draws the block through the dataset's block-entity index. Returns undefined when the block is not listed,
     * and false, leaving nothing behind, when its models are not drawn in a display pose or cannot be loaded.
     */
    private async createBlockEntities(): Promise<Maybe<boolean>> {
        const key = this.blockState.key;
        if (!key) return undefined;
        const generation = this._entityGeneration;
        const created: EntityObject[] = [];
        const placement = new Matrix4();
        const id = key.toNamespacedString();
        let resolved: Maybe<ResolvedBlockEntity>;
        try {
            const index = await BlockEntities.getIndex(key.root);
            const endPortal = BlockEntities.isEndPortal(index, id);
            resolved = BlockEntities.resolve(index, id, this.state);
            if (!resolved && !endPortal) return undefined;
            if (this.options.displayPosition) return false;
            if (endPortal) {
                const { EndPortalObject } = await import("./EndPortalObject");
                const object = new EndPortalObject(id, key.root, { wireframe: this.options.wireframe });
                await this.scene.addSceneObject(object.entity, () => object);
                this.placeEntity(object, placement);
                created.push(object);
            }
            if (resolved) BlockEntities.matrix(resolved, placement);
            for (const part of resolved?.parts ?? []) {
                const [namespace, path] = part.model.includes(":") ? part.model.split(":") : [key.namespace, part.model];
                let texture = part.textureLocation === undefined ? undefined
                    : AssetKey.parse("textures", part.textureLocation.replace(/^([^:]+:)?textures\//, "$1"));
                if (part.textureLocation === undefined && namespace === "minecraft" && path === "player_head") {
                    const { PlayerHeadTextures } = await import("../../../skin/PlayerHeadTextures");
                    texture = (await PlayerHeadTextures.get(undefined, key.root)).texture;
                }
                if (texture) texture.root = key.root;
                const modelKey = new AssetKey(namespace, path, undefined, undefined, "entity-models", ".json", key.root);
                const entity = await Entities.getEntity(modelKey, texture, { layer: part.layer });
                if (!entity) throw new MineRenderError(`Missing entity model ${part.model}`);
                const cloth = part.layer === "flag" ? await BannerPatterns.getBlockBase(key.toNamespacedString(), key.root) : undefined;
                const posed = BlockEntities.applyPart(entity, part);
                let model = posed;
                if (cloth) {
                    // Further draws of the same layer are numbered, so that flag animations move them too.
                    const layers: NonNullable<EntityModel["layers"]> = {
                        ...posed.layers ?? { flag: posed },
                        "flag#2": { key: entity.key, layer: posed.layer, render: "no_outline", ...cloth }
                    };
                    try {
                        const patterns = await BannerPatterns.getLayers(this.options.bannerPatterns, "banner", key.root);
                        for (const [index, draw] of patterns.entries()) {
                            layers[`flag#${index + 3}`] = { key: entity.key, layer: posed.layer, render: "no_outline", ...draw };
                        }
                    } catch (error) {
                        log.warn(`Could not resolve banner patterns for ${key.toNamespacedString()}`, error);
                    }
                    model = { ...posed, layers };
                }
                const object = await this.scene.addEntity(model, { wireframe: this.options.wireframe }) as EntityObject;
                this.placeEntity(object, placement);
                created.push(object);
            }
        } catch (error) {
            log.warn(`Could not draw block entity ${id}, using its block model`, error);
            this.removeEntities(created);
            return false;
        }
        // The block was cleared while the models loaded.
        if (generation !== this._entityGeneration) {
            this.removeEntities(created);
            return true;
        }
        this._entityPlacement.copy(placement);
        this._entities = created;
        this.placeEntities();
        this.setVisible(this.visible);
        return true;
    }

    private placeEntities() {
        for (const entity of this._entities) {
            this.placeEntity(entity, this._entityPlacement);
        }
    }

    private placeEntity(entity: EntityObject, placement: Matrix4) {
        // Block models are centred on the block position; entity transforms use the block's 0..16 space.
        const matrix = new Matrix4().makeTranslation(this.position.x - 8, this.position.y - 8, this.position.z - 8).multiply(placement);
        matrix.decompose(entity.position, entity.quaternion, entity.scale);
    }

    public get isOccluding(): boolean {
        if (!this.visible) {
            return false;
        }
        return this._models.some(model => {
            const object = isInstanceReference(model) ? model.instanceable : model;
            return object.isOpaqueFullCube && this.getModelCullMask(model, 63) === 63;
        });
    }

    private getModelMatrix(model: ModelObject | InstanceReference<ModelObject>): Matrix4 {
        if (isInstanceReference(model)) return model.getMatrix();
        if (model.matrixAutoUpdate) model.updateMatrix();
        return model.matrix.clone();
    }

    private getModelCullMask(model: ModelObject | InstanceReference<ModelObject>, worldMask: number): number {
        const object = isInstanceReference(model) ? model.instanceable : model;
        if (object.options.displayPosition) return 0;
        const position = new Vector3();
        const rotation = new Quaternion();
        const scale = new Vector3();
        this.getModelMatrix(model).decompose(position, rotation, scale);
        if (position.distanceToSquared(this.position) > 1e-10
            || scale.distanceToSquared(new Vector3(1, 1, 1)) > 1e-10) return 0;
        return ModelCulling.toLocalMask(worldMask, new Euler().setFromQuaternion(rotation));
    }

    /** World-space face mask currently applied to this block. */
    public get cullMask(): number {
        return this._cullMask;
    }

    public async setCullMask(worldMask: number): Promise<void> {
        worldMask &= 63;
        const replacements: (ModelObject | InstanceReference<ModelObject>)[] = [];
        try {
            for (const model of this._models) {
                if (this._fluidModels.includes(model)) {
                    replacements.push(model);
                    continue;
                }
                const object = isInstanceReference(model) ? model.instanceable : model;
                const cullMask = this.getModelCullMask(model, worldMask);
                if (cullMask === (object.options.cullMask ?? 0)) {
                    replacements.push(model);
                    continue;
                }
                const matrix = this.getModelMatrix(model);
                const replacement = await this.scene.addModel(object.originalModel, { ...object.options, cullMask });
                replacements.push(replacement);
                if (isInstanceReference(replacement)) {
                    replacement.setMatrix(matrix);
                } else {
                    replacement.matrix.copy(matrix);
                    replacement.matrixWorldNeedsUpdate = true;
                    matrix.decompose(replacement.position, replacement.quaternion, replacement.scale);
                    replacement.matrixAutoUpdate = object.matrixAutoUpdate;
                    replacement.visible = object.visible;
                }
            }
        } catch (error) {
            this.removeModels(replacements.filter(model => !this._models.includes(model)));
            throw error;
        }
        const previous = this._models;
        this._models = replacements;
        this._cullMask = worldMask;
        this.removeModels(previous.filter(model => !replacements.includes(model)));
        if (!this.visible) {
            this.setVisible(false);
        }
        this.notifyDirty();
    }

    /** Selected property values. Use {@link setState} to change properties and rebuild the rendered models. */
    public get state(): { [key: string]: string; } {
        return this._state;
    }

    public get fluidKind(): FluidKind | undefined {
        return resolveBlockFluidState(this.blockState.key, this.state, this._fluidRules)?.kind;
    }

    public get fluidLevel(): number {
        return resolveBlockFluidState(this.blockState.key, this.state, this._fluidRules)?.level ?? 0;
    }

    /** Refreshes fluid surfaces from relative neighbors; standalone previews use air around the block. */
    public async updateFluid(sample?: FluidSampler): Promise<void> {
        const kind = this.fluidKind;
        if (!kind) return;
        const { FluidModelObject, sampleFluid } = await import("../../fluid/FluidModelObject");
        this._fluidSampler = sample;
        const surface = sampleFluid(kind, (x, y, z) => x === 0 && y === 0 && z === 0
            ? { fluid: kind, level: this.fluidLevel } : sample?.(x, y, z) ?? {});
        const tint = this.options.tints?.[0] ?? this.waterTint;
        const fluidKey = `${surface.key}|${tint ?? "default"}`;
        if (this._fluidKey === fluidKey) return;
        const options = { ...this.options, tints: tint === undefined ? this.options.tints : { ...this.options.tints, 0: tint } };
        // Translucent water draws its inner faces first from a separate pool. Lava writes depth, so draw order does not
        // matter and one pool holds both sides.
        const faces: FluidFaces[] = kind === "lava" ? ["both"]
            : buildFluidBackQuads(kind, surface.sample).sprites.length ? ["front", "back"] : ["front"];
        const replacements = await Promise.all(faces.map(face => this.scene.addSceneObject({
            key: new AssetKey("minecraft", `${kind}/${surface.key}${face === "front" ? "" : `/${face}`}`, "models", "fluid", "assets", ".json", this.blockState.key?.root)
        }, () => new FluidModelObject(kind, surface.sample, this.blockState.key, options, face))));
        const previous = this._fluidModels;
        const matrix = previous.length ? this.getModelMatrix(previous[0]) : new Matrix4().makeTranslation(...this.position.toArray());
        for (const replacement of replacements) {
            if (isInstanceReference(replacement)) replacement.setMatrix(matrix);
            else matrix.decompose(replacement.position, replacement.quaternion, replacement.scale);
        }
        this._models = this._models.filter(model => !previous.includes(model));
        this._models.push(...replacements);
        this._fluidModels = replacements;
        this._fluidKey = fluidKey;
        this._isInstanced ||= replacements.some(isInstanceReference);
        this._instanceCounter = this._isInstanced ? 1 : 0;
        if (previous.length) this.removeModels(previous);
        if (!this.visible) {
            this.setVisible(false);
        }
        this.notifyDirty();
    }

    nextInstance(): InstanceReference<SceneObject> {

        const ref = super.nextInstance();
        for (let child of this.children) {
            if (isModelObject(child)) {
                child._instanceCounter = this.instanceCounter;
            }
        }
        return ref;
    }

    protected async mapStateToVariant(state: BlockStateProperties): Promise<BlockStateVariant[]> {
        return BlockStateResolver.select(this.blockState, state, variants => this.getSingleVariant(variants));
    }

    public async recreateModels(): Promise<void> {
        //TODO: change this to create models once, and then modify rotations when updating the state

        // Remove all children
        // this.disposeAndRemoveAllChildren(); //TODO: just removes all children of all instances atm...

        // TODO: try to reuse models instead of just removing them and creating new ones
        this.clearModels();

        this.waterTint = this.fluidKind === "water" && this.options.biome && this.options.tints?.[0] === undefined
            ? await Biomes.getColor(this.options.biome, "water", this.blockState.key) : undefined;

        if (resolveBlockFluidState(this.blockState.key, this.state, this._fluidRules)?.renderModel === false) {
            await this.updateFluid(this._fluidSampler);
            return;
        }


        //TODO: might want to preload all possible states & cache their data
        //TODO: make sure to only instance stuff with different rotations together; i.e. not those with different multipart settings, or different models

        /*
        if (this.isInstanced) {
            //TODO: only map once per state
            for (let i = 0; i < this.instanceCounter; i++) {
                this._instanceVariant[i] = await this.mapStateToVariant(this._instanceState[i]);
                for (let variant of this._instanceVariant[i]) {
                    this._instanceModel[i] = await this.createVariant(variant);
                }
            }
            //TODO: actually create
            //TODO: group by model
            this._isInstanced = true;
        } else {
         */
        const generation = this._entityGeneration;
        try {
            const entitiesDrawn = await this.createBlockEntities();
            const variantsToCreate = await this.mapStateToVariant(this.state);
            this._variants = variantsToCreate;
            for (let blockStateVariant of variantsToCreate) {
                // As in vanilla, a model without geometry draws nothing: a barrier is invisible, and a chest is only its entity.
                // A block whose entity is missing keeps the model as a visible placeholder.
                if (entitiesDrawn !== false) {
                    const model = await this.getModel(blockStateVariant) as Maybe<ItemModel>;
                    // Item layers, composite parts and special renderers become geometry when the model is created.
                    const drawable = model && (model.elements?.length || model.textures?.layer0 || model.parts?.length || model.special);
                    if (model ? !drawable : entitiesDrawn) continue;
                }
                this._models.push(await this.createVariant(blockStateVariant));
            }
            await this.updateFluid(this._fluidSampler);
            this.setVisible(this.visible);
        } catch (error) {
            // Nobody else can remove what this attempt added to the scene. A newer attempt owns its own models.
            if (generation === this._entityGeneration) this.clearModels();
            throw error;
        }
        /*
    }

         */

    }

    private async getModel(variant: BlockStateVariant): Promise<Maybe<Model>> {
        // The model and its textures must come from the same asset root as the blockstate.
        const modelKey = AssetKey.parse("models", variant.model!);
        modelKey.root = this.blockState.key?.root;
        return Models.getMerged(modelKey);
    }

    protected getSingleVariant(variants: BlockStateVariant | BlockStateVariant[]): BlockStateVariant {
        return BlockStateResolver.choose(variants, this.variantPosition);
    }

    // @deprecated
    protected async createAVariant(variants: BlockStateVariant | BlockStateVariant[], instanceInfo: Matrix4[]) {
        const variant = this.getSingleVariant(variants);
        await this.createVariant(variant);
    }

    protected async createVariant(variant: BlockStateVariant): Promise<ModelObject | InstanceReference<ModelObject>> {
        const rotation = BlockStateResolver.rotation(variant);

        const model = await this.getModel(variant);
        const options: Partial<ModelObjectOptions> = {
            ...this.options,
            tints: model ? await BlockTints.get(this.blockState.key, this.state, model, this.options.tints,
                () => BlockTints.getBiomeColor(this.blockState.key, this.options.biome, this.biomePosition)) : this.options.tints,
            uvLockRotation: variant.uvlock && (rotation.x !== 0 || rotation.y !== 0)
                ? [rotation.x, rotation.y, rotation.z] : undefined,
            cullMask: this.options.displayPosition ? 0 : ModelCulling.toLocalMask(this._cullMask, rotation)
        };
        const obj = await this.scene.addModel(model!, options);
        if (isInstanceReference(obj) || (<ModelObject>obj).isInstanced) {
            this._isInstanced = true;
            this._instanceCounter = 1;//TODO: BlockObject itself isn't technically instanced, but needs the id for the get/setMatrix calls to work properly
        }
        obj.setRotation(rotation);
        obj.setPosition(this.position);
        return obj;
    }

    /** Clears selected properties and rebuilds models without reapplying property defaults. */
    public async resetState() {
        this._previousState = this._state;
        this._state = {};
        await this.recreateModels();
    }

    // TODO: support state per instance
    /**
     * Updates properties and rebuilds the selected models.
     * Accepts `"facing=north,open=true"`, a property object, or a key and value.
     * Properties omitted from the call keep their current values.
     */
    public async setState(string: string);
    public async setState(state: BlockStateProperties);
    public async setState(key: string, value: string);
    public async setState(stringOrKeyOrState: string | BlockStateProperties, value?: string) {
        this._setState(stringOrKeyOrState, value);
        await this.recreateModels();
    }

    protected _setState(stringOrKeyOrState: string | BlockStateProperties, value?: string): void {
        this._previousState = this._state;
        if (typeof value === "undefined") { // a=b,c=d,... or state object
            if (typeof stringOrKeyOrState === "string") {
                if (stringOrKeyOrState === "") return;
                const split = stringOrKeyOrState.split(",");
                for (let s of split) {
                    let [k, v] = s.split("=");
                    this._setState(k, v);
                }
            } else if (typeof stringOrKeyOrState === "object") {
                for (let k in stringOrKeyOrState) {
                    this._state[k] = stringOrKeyOrState[k];
                }
            }
        } else {
            this._state[stringOrKeyOrState as string] = value;
        }
    }

    /*
    public async setStateAt(index: number, string: string);
    public async setStateAt(index: number, state: BlockStateProperties);
    public async setStateAt(index: number, key: string, value: string);
    public async setStateAt(index: number, stringOrKeyOrState: string | BlockStateProperties, value?: string);
    public async setStateAt(index: number, stringOrKeyOrState: string | BlockStateProperties, value?: string) {
        this._setStateAt(index, stringOrKeyOrState, value);
        await this.recreateModels();
    }

    protected _setStateAt(index: number, stringOrKeyOrState: string | BlockStateProperties, value?: string): void {
        if (!this._instanceState[index]) this._instanceState[index] = {};
        if (typeof value === "undefined") { // a=b,c=d,... or state object
            if (typeof stringOrKeyOrState === "string") {
                if (stringOrKeyOrState === "") return;
                const split = stringOrKeyOrState.split(",");
                for (let s of split) {
                    let [k, v] = s.split("=");
                    this._setStateAt(index, k, v);
                }
            } else if (typeof stringOrKeyOrState === "object") {
                for (let k in stringOrKeyOrState) {
                    this._instanceState[index][k] = stringOrKeyOrState[k];
                }
            }
        } else {
            this._instanceState[index][stringOrKeyOrState as string] = value;
        }
    }

    _getStateAt(index: number): BlockStateProperties {
        return this._instanceState[index];
    }

     */

    setPositionRotationScaleAt(index: number, position?: Vector3, rotation?: Euler, scale?: Vector3) {
        super.setPositionRotationScaleAt(index, position, rotation, scale);
    }

    getMatrixAt(index: number, matrix: Matrix4 = new Matrix4()): Matrix4 {
        if (!this.isInstanced) throw new MineRenderError("Object is not instanced");
        const child = this._models[0];
        if (child && isModelObject(child)) {
            child.getMatrixAt(index, matrix);
        } else if (child && isInstanceReference(child)) {
            child.getMatrix(matrix);
        }
        /*
        const child = this.children[0];
        if (child && isModelObject(child)) {
            if (!child.isInstanced) throw new MineRenderError("Object is not instanced");
            child.getMatrixAt(index, matrix);
        }
        return matrix;
         */
        // return super.getMatrixAt(0, matrix);
        return matrix;
    }

    setMatrixAt(index: number, matrix: Matrix4) {
        if (!this.isInstanced) throw new MineRenderError("Object is not instanced");
        // const child = this._models[0];
        for(let child of this._models) {
            if (child && isModelObject(child)) {
                child.setMatrixAt(index, matrix);
            } else if (child && isInstanceReference(child)) {
                child.setMatrix(matrix);
            }
        }
        /*
      for (let child of this.children) {
          if (isModelObject(child)) {
              if (!child.isInstanced) throw new MineRenderError("Object is not instanced");
              child.setMatrixAt(index, matrix);
          }
      }
       */
    }

    setPosition(position: Vector3) {
        this.position.copy(position);
        // Each part keeps its own variant rotation when the block moves.
        for (let model of this._models) {
            model.setPosition(position);
        }
        this.placeEntities();
        this.notifyDirty();
    }

    //TODO: should override rotation + scale methods

    //TODO

}

/** Block settings passed to `scene.addBlock(blockState, options)` or the BlockObject constructor. */
export interface BlockObjectOptions extends ModelObjectOptions {
    /** Loads vanilla property defaults before applying `initialState`. Defaults to `true`. */
    applyDefaultState: boolean;
    /** Properties applied before model creation, overriding defaults when applyDefaultState is enabled. */
    initialState?: BlockStateProperties;
    /** Patterns of a placed banner in the form of the `banner_patterns` component, copied at construction. */
    bannerPatterns?: { pattern: string | BannerPattern; color: DyeColor }[];
    /** Absolute block coordinates for repeatable variants, copied at construction. Omit for random previews. */
    variantPosition?: TripleArray;
    /** Saved biome ID used for automatic grass, foliage, and water colors. */
    biome?: string;
    /** World block coordinates used by biome grass modifiers. Copied at construction; defaults to the origin. */
    biomePosition?: TripleArray;
}

export function isBlockObject(obj: any): obj is BlockObject {
    return (<BlockObject>obj).isBlockObject;
}
