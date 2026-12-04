import { Matrix3, MeshBasicMaterial, NoColorSpace, RepeatWrapping, Texture } from "three";
import { AssetKey } from "../../../assets/AssetKey";
import { AssetLoader } from "../../../assets/AssetLoader";
import { AssetParser } from "../../../assets/source/parser/AssetParsers";
import { Caching } from "../../../cache/Caching";
import { CubeFace } from "../../../CubeFace";
import { EntityObject } from "../../../entity/scene/EntityObject";
import { MineRenderError } from "../../../error/MineRenderError";
import { ImageLoader } from "../../../image/ImageLoader";
import { Textures } from "../../../texture/Textures";
import { Ticker } from "../../../Ticker";
import type { EndPortalBlock } from "../../../assets/BlockEntities";
import type { TextureAsset } from "../../Model";
import type { SceneObjectOptions } from "../../../renderer/SceneObjectOptions";

/** Layers of drifting points that vanilla adds up, from `RenderPipelines`. */
const LAYERS: Record<EndPortalBlock, number> = { "minecraft:end_portal": 15, "minecraft:end_gateway": 16 };

/** Sky colour, shared with the first layer, and the colour of each further layer. */
const COLORS = [
    [0.022087, 0.098399, 0.110818], [0.011892, 0.095924, 0.089485], [0.027636, 0.101689, 0.100326], [0.046564, 0.109883, 0.114838],
    [0.064901, 0.117696, 0.097189], [0.063761, 0.086895, 0.123646], [0.084817, 0.111994, 0.166380], [0.097489, 0.154120, 0.091064],
    [0.106152, 0.131144, 0.195191], [0.097721, 0.110188, 0.187229], [0.133516, 0.138278, 0.148582], [0.070006, 0.243332, 0.235792],
    [0.196766, 0.142899, 0.214696], [0.047281, 0.315338, 0.321970], [0.204675, 0.390010, 0.302066], [0.080955, 0.314821, 0.661491]
];

/**
 * Draws the starfield of an end portal or end gateway as Minecraft 1.17 and later do: the pattern is fixed to the
 * view instead of the block, and neighboring portals continue it. The beam of an active gateway is not drawn.
 */
export class EndPortalObject extends EntityObject {

    private ticker?: number;
    private portalMaterial?: MeshBasicMaterial;
    private loads = 0;

    constructor(readonly block: EndPortalBlock, private readonly root?: string, options?: Partial<SceneObjectOptions>) {
        const gateway = block === "minecraft:end_gateway";
        super({
            key: new AssetKey("minecraft", block.split(":")[1], undefined, undefined, undefined, undefined, root),
            id: block,
            transform: [],
            render: "solid",
            layer: { texture: [0, 0], root: {
                pose: { offset: [0, 0, 0], rotation: [0, 0, 0] },
                cubes: [gateway ? { origin: [0, 0, 0], size: [16, 16, 16], uv: [0, 0] } : { origin: [0, 6, 0], size: [16, 6, 16], uv: [0, 0] }],
                children: {}
            } }
        }, { ...options, faces: gateway ? undefined : { main: [CubeFace.UP, CubeFace.DOWN] } });
        this.addEventListener("added", () => this.updateTicker());
        this.addEventListener("removed", () => this.updateTicker());
    }

    async init(): Promise<void> {
        const load = ++this.loads;
        const material = await EndPortalObject.getMaterial(this.block, this.root);
        // The object was disposed while the textures loaded.
        if (load !== this.loads) return;
        this.portalMaterial = material;
        EndPortalObject.updateTime(material);
        await super.init(material);
        this.updateTicker();
    }

    public disposeAndRemoveAllChildren() {
        this.loads++;
        this.portalMaterial = undefined;
        this.updateTicker();
        super.disposeAndRemoveAllChildren();
    }

    private updateTicker() {
        if (this.parent && this.portalMaterial) {
            this.ticker ??= Ticker.add(() => {
                if (!this.visible) return;
                EndPortalObject.updateTime(this.portalMaterial!);
                this.notifyDirty();
            });
        } else {
            Ticker.remove(this.ticker);
            this.ticker = undefined;
        }
    }

    /** All portals share one clock, so that neighboring blocks show one continuous pattern. */
    private static updateTime(material: MeshBasicMaterial) {
        const day = Date.now() / 50 % 24000 / 24000; // 50 ms per tick
        (material.userData.layers as Matrix3[]).forEach((matrix, index) => this.layerMatrix(index + 1, day, matrix));
    }

    /**
     * Maps a position on the screen (0 to 1 from the bottom left) to a layer's texture coordinates, which point down in vanilla.
     * @param day - Fraction of a 24,000-tick day
     * @internal
     */
    public static layerMatrix(layer: number, day: number, matrix: Matrix3 = new Matrix3()): Matrix3 {
        const angle = (layer * layer * 4321 + layer * 9) * 2 * Math.PI / 180;
        const scale = 4.5 - layer / 4;
        const cos = Math.cos(angle) * scale, sin = Math.sin(angle) * scale;
        return matrix.set(
            cos, -sin, 8.5 / layer + 0.25,
            sin, cos, (2 + layer / 1.5) * day * 0.75 + 0.25,
            0, 0, 1
        );
    }

    private static async getMaterial(block: EndPortalBlock, root?: string): Promise<MeshBasicMaterial> {
        // 26.1 moved the portal texture into a directory.
        const [sky, portal] = await Promise.all([
            this.getTexture(root, "environment", "end_sky"), this.getTexture(root, "entity", "end_portal", "end_portal/end_portal")
        ]);
        return Caching.materialCache.get(`end-portal:${block}:${sky.uuid}:${portal.uuid}`, () => this.createMaterial(LAYERS[block], sky, portal)) as MeshBasicMaterial;
    }

    /** Loads the first path that exists, trying every path in one asset source before the next source. */
    private static async getTexture(root: string | undefined, type: string, ...paths: string[]): Promise<Texture> {
        const keys = paths.map(path => new AssetKey("minecraft", path, "textures", type, "assets", ".png", root));
        const cacheKey = `end-portal:${keys[0].serialize()}`;
        const cached = Caching.textureCache.getIfPresent(cacheKey);
        if (cached) return cached;
        const generation = Caching.generation;
        const image = await Caching.canvasImageDataCache.get(cacheKey, async () => {
            const found = await AssetLoader.getFirst<TextureAsset>(keys, AssetParser.IMAGE);
            return found && ImageLoader.infoToCanvasData(found.asset);
        });
        if (!image) throw new MineRenderError(`Missing end portal texture ${paths[0]}`);
        const create = () => {
            const texture = Textures.createCanvasTexture((image.data as CanvasRenderingContext2D).canvas);
            texture.wrapS = texture.wrapT = RepeatWrapping;
            // Vanilla adds the stored values up without decoding them.
            texture.colorSpace = NoColorSpace;
            return texture;
        };
        // A cache clear during the load must not store an older source's texture.
        return generation === Caching.generation ? Caching.textureCache.get(cacheKey, create)! : create();
    }

    private static createMaterial(count: number, sky: Texture, portal: Texture): MeshBasicMaterial {
        // Exports drop the shader patch and keep this colour, the pattern's average.
        const material = new MeshBasicMaterial({ color: 0x06101a });
        const layers = Array.from({ length: count }, () => new Matrix3());
        material.userData.layers = layers;
        const colors = COLORS.map(color => `vec3(${color.join(", ")})`);
        // Edits three's built-in shader text: a replace that finds nothing fails silently. test/ShaderPatches.test.ts checks every target.
        material.onBeforeCompile = shader => {
            Object.assign(shader.uniforms, { endSky: { value: sky }, endPortal: { value: portal }, endLayers: { value: layers } });
            shader.vertexShader = shader.vertexShader
                .replace("#include <common>", "#include <common>\nvarying vec4 vScreen;")
                .replace("#include <project_vertex>", "#include <project_vertex>\nvScreen = gl_Position;");
            shader.fragmentShader = shader.fragmentShader
                .replace("#include <common>", `#include <common>
                    varying vec4 vScreen;
                    uniform sampler2D endSky;
                    uniform sampler2D endPortal;
                    uniform mat3 endLayers[${count}];
                    vec3 endSample(sampler2D map, vec2 position) { return texture2D(map, vec2(position.x, 1.0 - position.y)).rgb; }`)
                .replace("#include <map_fragment>", `
                    vec3 screen = vec3(vScreen.xy / vScreen.w * 0.5 + 0.5, 1.0);
                    vec3 endColor = endSample(endSky, screen.xy) * ${colors[0]};
                    ${layers.map((_, index) => `endColor += endSample(endPortal, (endLayers[${index}] * screen).xy) * ${colors[index]};`).join("\n")}
                    diffuseColor.rgb = sRGBTransferEOTF(vec4(min(endColor, 1.0), 1.0)).rgb;`);
        };
        material.customProgramCacheKey = () => `end-portal:${count}`;
        return material;
    }

}
