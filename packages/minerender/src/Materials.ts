import { MaterialKey, serializeMaterialKey } from "./cache/CacheKey";
import { Color, ColorRepresentation, CustomBlending, DoubleSide, OneFactor, OneMinusSrcAlphaFactor, RepeatWrapping, FrontSide, Material, MeshBasicMaterial, MeshLambertMaterial, MeshMatcapMaterial, MeshPhongMaterial, MeshStandardMaterial, MeshToonMaterial, ShaderChunk, ShaderMaterial } from "three";
import { Textures } from "./texture/Textures";
import { TextureLoader } from "./texture/TextureLoader";
import { Caching } from "./cache/Caching";
import { AssetKey } from "./assets/AssetKey";
import type { EntityRenderMode } from "./entity/EntityModel";
import { logger } from "./util/log";

const log = logger("Materials");

/** Creates Minecraft model, entity, and GUI materials, with shared caches for image materials. */
export class Materials {

    /** Shared checkerboard material, created on first access. */
    public static get MISSING_TEXTURE(): Material {
        return Caching.materialCache.get("builtin:missing-texture", () => new MeshBasicMaterial({
            map: Textures.getMissing(),
            alphaTest: 0.5
        }))!;
    }

    public static createImage(key: MaterialKey): Material {
        //TODO: type from key
        const transparent = key.transparent || false;
        return new MeshBasicMaterial({
            map: Textures.getImage(key.texture),
            transparent: transparent,
            side: transparent ? DoubleSide : FrontSide,
            alphaTest: 0.5
        });
        //TODO: params
    }


    public static createBasicCanvasMaterial(canvas: HTMLCanvasElement, transparent: boolean = false, shade: boolean = false): Material {
        if (shade) {
            return new MeshStandardMaterial({
                map: Textures.createCanvasTexture(canvas),
                transparent: transparent,
                side: transparent ? DoubleSide : FrontSide,
                alphaTest: 0.5,

            })
        }
        return new MeshBasicMaterial({
            map: Textures.createCanvasTexture(canvas),
            transparent: transparent,
            side: transparent ? DoubleSide : FrontSide,
            alphaTest: 0.5,

        })
    }

    /** Whether vanilla's render type for the mode culls back faces. */
    public static entityModeCulls(mode: EntityRenderMode = "cutout"): boolean {
        return mode === "cutout_cull" || mode === "solid" || mode === "eyes" || mode === "water_mask";
    }

    /** UV offset per tick of entity age for the scrolling modes, as vanilla's texture matrix applies it. */
    public static entityModeScroll(mode: EntityRenderMode = "cutout"): [number, number] | undefined {
        if (mode === "energy_swirl") return [0.01, 0.01];
        if (mode === "breeze_wind") return [0.02, 0];
        return undefined;
    }

    /**
     * Entity material for one of vanilla's render types. Entities are unlit here, so the lit and full-bright modes
     * differ only in blending and depth state. Culling is not a material property: {@link entityModeCulls} decides
     * whether the geometry gets inward faces.
     */
    public static createEntityCanvasMaterial(canvas: HTMLCanvasElement, mode: EntityRenderMode = "cutout", tint?: ColorRepresentation): MeshBasicMaterial {
        const material = Materials.createBasicCanvasMaterial(canvas) as MeshBasicMaterial;
        switch (mode) {
            case "cutout":
            case "cutout_cull":
                break;
            case "cutout_z_offset":
                material.polygonOffset = true;
                material.polygonOffsetFactor = -1;
                material.polygonOffsetUnits = -10;
                // With reversed depth, three negates only the factor. This sends both values negated, after three has cached
                // the original ones: three then skips its own call for this draw. test/ReversedDepth.test.ts checks both.
                // It uses `this` so that clones can share it.
                material.onBeforeRender = function(renderer) {
                    const { state } = renderer;
                    if (!state.buffers.depth.getReversed()) return;
                    state.setPolygonOffset(true, this.polygonOffsetFactor, this.polygonOffsetUnits);
                    renderer.getContext().polygonOffset(-this.polygonOffsetFactor, -this.polygonOffsetUnits);
                };
                break;
            case "solid":
                material.alphaTest = 0;
                break;
            case "translucent":
            case "breeze_wind":
                material.transparent = true;
                material.alphaTest = 0.1;
                break;
            case "translucent_emissive":
                material.transparent = true;
                material.alphaTest = 0.1;
                material.depthWrite = false;
                break;
            case "eyes":
            case "no_outline":
                material.transparent = true;
                material.alphaTest = 0;
                material.depthWrite = false;
                break;
            case "energy_swirl":
                material.transparent = true;
                material.alphaTest = 0.1;
                material.blending = CustomBlending;
                material.blendSrc = OneFactor;
                material.blendDst = OneFactor;
                // The canvas is premultiplied: a glow pixel needs alpha, or browsers and image exports drop it wherever
                // nothing opaque is behind it. Its brightness serves as coverage, so the glow stays visible outside the body.
                material.blendSrcAlpha = OneFactor;
                material.blendDstAlpha = OneMinusSrcAlphaFactor;
                // Edits three's built-in shader text: a replace that finds nothing fails silently. test/ShaderPatches.test.ts checks every target.
                material.onBeforeCompile = shader => {
                    shader.fragmentShader = shader.fragmentShader.replace("#include <dithering_fragment>",
                        "gl_FragColor.a = max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b));\n#include <dithering_fragment>");
                };
                material.customProgramCacheKey = () => "energy_swirl";
                // Vanilla submits the swirl with half-grey vertex colour.
                material.color.set(0x808080);
                break;
            case "water_mask":
                material.alphaTest = 0;
                material.colorWrite = false;
                break;
        }
        if (Materials.entityModeScroll(mode)) {
            material.map!.wrapS = material.map!.wrapT = RepeatWrapping;
        } else {
            Materials.boundUvs(material);
        }
        if (tint !== undefined) material.color.multiply(new Color(tint));
        return material;
    }

    /**
     * Keeps texture samples half a texel inside each face's `uvBounds` rectangle, as box geometry from `Geometries` carries it.
     * `Geometries.addUvBounds` adds the rectangles to other geometry. Antialiasing samples pixels that a triangle only partly
     * covers, which would otherwise read the neighbouring texture region. The rectangles are compared with the texture
     * coordinates after the texture's offset, repeat and rotation, so use it only where those keep their defaults; scrolling and
     * flipbook textures move samples outside the face on purpose. Runs after any shader patch the material already has;
     * `clone()` drops both, so apply it again to a clone.
     */
    public static boundUvs<T extends MeshBasicMaterial | MeshLambertMaterial | MeshPhongMaterial | MeshStandardMaterial | MeshToonMaterial | MeshMatcapMaterial>(material: T): T {
        const patch = material.onBeforeCompile, key = material.customProgramCacheKey();
        // Edits three's built-in shader text: a replace that finds nothing fails silently. test/ShaderPatches.test.ts checks every target.
        material.onBeforeCompile = (shader, renderer) => {
            patch.call(material, shader, renderer);
            shader.vertexShader = shader.vertexShader
                .replace("#include <uv_pars_vertex>", "#include <uv_pars_vertex>\nattribute vec4 uvBounds;\nflat out vec4 vUvBounds;")
                .replace("#include <uv_vertex>", "#include <uv_vertex>\nvUvBounds = uvBounds;");
            shader.fragmentShader = shader.fragmentShader
                .replace("#include <map_pars_fragment>", "#include <map_pars_fragment>\nflat in vec4 vUvBounds;")
                .replace("#include <map_fragment>", ShaderChunk.map_fragment.replace("vec4 sampledDiffuseColor = texture2D( map, vMapUv );", `
                    vec2 uvInset = min( 0.5 / vec2( textureSize( map, 0 ) ), ( vUvBounds.zw - vUvBounds.xy ) * 0.5 );
                    vec4 sampledDiffuseColor = texture2D( map, clamp( vMapUv, vUvBounds.xy + uvInset, vUvBounds.zw - uvInset ) );`));
        };
        material.customProgramCacheKey = () => `${key}:bound-uvs`;
        // Three reads default attribute values from any material: geometry without bounds samples the whole texture.
        (material as T & { defaultAttributeValues: Record<string, number[]> }).defaultAttributeValues = { uvBounds: [0, 0, 1, 1] };
        return material;
    }

    /** Creates an unlit, transparent GUI material without depth writes or tone mapping. */
    public static createGuiCanvasMaterial(canvas: HTMLCanvasElement): MeshBasicMaterial {
        const material = new MeshBasicMaterial({
            map: Textures.createCanvasTexture(canvas),
            transparent: true,
            depthWrite: false,
            side: DoubleSide,
            toneMapped: false
        });
        // Edits three's built-in shader text: a replace that finds nothing fails silently. test/ShaderPatches.test.ts checks every target.
        material.onBeforeCompile = shader => {
            // Keep MSAA edge pixels inside the layer's cropped texture region.
            for (const [stage, direction] of [["vertex", "out"], ["fragment", "in"]] as const) {
                const chunk = `uv_pars_${stage}` as const;
                shader[`${stage}Shader`] = shader[`${stage}Shader`].replace(`#include <${chunk}>`,
                    ShaderChunk[chunk].replace("varying vec2 vMapUv;", `
                        #if __VERSION__ >= 300
                        centroid ${direction} vec2 vMapUv;
                        #else
                        varying vec2 vMapUv;
                        #endif
                    `));
            }
        };
        return material;
    }

    public static createShadedCanvasMaterial(canvas: HTMLCanvasElement, transparent: boolean = false, shade:boolean=false, boundUvs: boolean = false):Material {
        //TODO
        //  this might help https://github.com/JannisX11/blockbench/blob/1701f764641376414d29100c4f6c7cd74997fad8/js/preview/canvas.js#L62


        // Based on https://github.com/JannisX11/blockbench/blob/cc73aa8a9c0494fd9fe1cee4d062d060af4db06d/js/texturing/textures.js#L59
        //  + support for instanced meshes
        const vertShader =`
            uniform bool SHADE;
            attribute float shade;
            
            // Keep MSAA edge pixels from sampling outside the face's atlas region.
            #if __VERSION__ >= 300
            centroid out vec2 vUv;
            #else
            varying vec2 vUv;
            #endif
            #ifdef BOUND_UVS
            attribute vec4 uvBounds;
            flat out vec4 vUvBounds;
            #endif
            varying vec3 vTint;
            varying float light;
            varying float lift;

            float AMBIENT = 0.5;
            float XFAC = -0.15;
            float ZFAC = 0.05;

            void main()
            {

                if (SHADE && shade > 0.5) {

                    #ifdef USE_INSTANCING
                        vec3 N = vec3( modelMatrix * instanceMatrix * vec4(normal, 0.0) );
                    #else
                        vec3 N = vec3( modelMatrix * vec4(normal, 0.0) );
                    #endif

                    float yLight = (1.0+N.y) * 0.5;
                    light = yLight * (1.0-AMBIENT) + N.x*N.x * XFAC + N.z*N.z * ZFAC + AMBIENT;

                } else {

                    light = 1.0;

                } 

                if (color.b > 1.1) {
                    lift = 0.1;
                } else {
                    lift = 0.0;
                }
                
                vUv = uv;
                #ifdef BOUND_UVS
                vUvBounds = uvBounds;
                #endif
                vTint = color;
               
                vec4 mvPosition = vec4(position, 1.0);
                #ifdef USE_INSTANCING
                    mvPosition = instanceMatrix * mvPosition;
                #endif
                mvPosition = modelViewMatrix * mvPosition;
                gl_Position = projectionMatrix * mvPosition;
                
            }
        `
        const fragShader = `
            #ifdef GL_ES
            precision highp float;
            #endif

            uniform sampler2D map;

            uniform bool SHADE;
            uniform bool EMISSIVE;
            uniform float BRIGHTNESS;

            #if __VERSION__ >= 300
            centroid in vec2 vUv;
            #else
            varying vec2 vUv;
            #endif
            #ifdef BOUND_UVS
            flat in vec4 vUvBounds;
            #endif
            varying vec3 vTint;
            varying float light;
            varying float lift;

            void main(void)
            {
                #ifdef BOUND_UVS
                // Keep edge samples inside their texture even without centroid interpolation.
                vec2 mapUv = clamp(vUv, vUvBounds.xy, vUvBounds.zw);
                #else
                vec2 mapUv = vUv;
                #endif
                vec4 color = texture2D(map, mapUv);
                color.rgb *= vTint;
                
                if (color.a < 0.01) discard;

                if (EMISSIVE == false) {

                    gl_FragColor = vec4(lift + color.rgb * light * BRIGHTNESS, color.a);

                } else {

                    float light2 = (light * BRIGHTNESS) + (1.0 - light * BRIGHTNESS) * (1.0 - color.a);
                    gl_FragColor = vec4(lift + color.rgb * light2, 1.0);

                }

                #include <tonemapping_fragment>
                #include <colorspace_fragment>
            }
        `
        //TODO: this does add the MC-like shading, but breaks when stuff is instanced (can't updated position)
        //  https://medium.com/@pailhead011/instancing-with-three-js-part-2-3be34ae83c57 might help with that

        try {
            const material = new ShaderMaterial({
                defines: boundUvs ? { BOUND_UVS: true } : {},
                uniforms: {
                    SHADE: { value: true },
                    BRIGHTNESS: { value: 1 },
                    EMISSIVE:{value:false},
                    base: { value: new Color(0xc1c1c1)/*TODO*/ },
                    map: {value:Textures.createCanvasTexture(canvas)}
                },
                vertexShader: vertShader,
                fragmentShader: fragShader,
                vertexColors: true,
                transparent: transparent,
                side: transparent ? DoubleSide : FrontSide,
                alphaTest: 0.5,
            });
            Object.assign(material.defaultAttributeValues, { shade: [1], uvBounds: [0, 0, 1, 1] });
            return material;
        } catch (e) {
            log.warn(e)
        }

        // fallback
        return this.createBasicCanvasMaterial(canvas, transparent, shade);
    }

    /** Returns a shared image material. Use {@link createImage} for a separate material instance. */
    public static getImage(key: MaterialKey): Material {
        const keyStr = serializeMaterialKey(key);
        const map = (Caching.materialCache.peek(keyStr) as MeshBasicMaterial | undefined)?.map;
        if (map && TextureLoader.hasFailed(map)) {
            Caching.materialCache.invalidate(keyStr);
        }
        return Caching.materialCache.get(keyStr, k => {
            return Materials.createImage(key);
        })!;
    }

    public static needsUpdate(mat: Material) {
        mat.needsUpdate = true;

        if (mat.type === 'ShaderMaterial') {
            let mat1=mat as ShaderMaterial;
            if ("map" in mat1.uniforms) {
                mat1.uniforms.map.value.needsUpdate = true;
            }
        }
        if (mat.type === 'MeshBasicMaterial' || mat.type === 'MeshStandardMaterial') {
            let mat1 = mat as (MeshBasicMaterial | MeshStandardMaterial);
            if (mat1.map) {
                mat1.map.needsUpdate = true;
            }
        }
    }

}
