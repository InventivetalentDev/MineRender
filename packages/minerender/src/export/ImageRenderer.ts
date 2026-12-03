import { Box3, Matrix4, Vector3 } from "three";
import type { OrthographicCamera } from "three";
import { Caching } from "../cache/Caching";
import type { Disposable } from "../Disposable";
import type { GuiLayer } from "../gui/GuiLayer";
import type { GuiObject } from "../gui/scene/GuiObject";
import type { TripleArray } from "../model/Model";
import { MineRenderScene } from "../renderer/MineRenderScene";
import { Renderer } from "../renderer/Renderer";
import { isSceneObject, SceneObject } from "../renderer/SceneObject";
import type { SceneObjectDefinition } from "../scene/SceneDocument";
import { abortable } from "../util/_internal/abortable";
import { isInstancedMesh, isMesh, isOrthographicCamera } from "../util/three";
import { yieldToEventLoop } from "../util/util";

type WithoutId<T> = T extends SceneObjectDefinition ? Omit<T, "id"> : never;
/** A scene document object without its `id`. */
export type ImageObjectDefinition = WithoutId<SceneObjectDefinition>;
/**
 * GUI layers, a scene object, or a callback that adds objects to the given scene.
 * Callback images are not cached. A callback runs again if `Caching.clear()` is called before its image is done.
 * ImageRenderer disposes the callback's result and every MineRender object in the scene after drawing.
 */
export type ImageContent = readonly GuiLayer[] | ImageObjectDefinition | ((scene: MineRenderScene) => Promise<Disposable | void>);

export interface ImageOptions {
    /** Image size in pixels, rounded to integers. Content is centred and scaled to fit unless scale is set. */
    size?: readonly [width: number, height: number];
    /** Pixels per scene unit (one GUI pixel or 1/16 of a block). With size, content outside the image is clipped. Without size, the image follows the content. */
    scale?: number;
    /** Area to show in scene units, with y growing down from the view-plane origin. A shared frame keeps images at the same scale. */
    frame?: readonly [x: number, y: number, width: number, height: number];
    /** Direction towards the camera. Defaults to [0, 0, 1] for GUI layers, GUI definitions and items in their GUI pose, or [1, 0.75, 1] otherwise. */
    direction?: TripleArray;
    /** Higher priorities load first. Equal priorities load in request order. Defaults to 0. */
    priority?: number;
    /** Cancels this call. Other calls sharing the image continue. */
    signal?: AbortSignal;
}

export interface RenderedImage { blob: Blob; width: number; height: number; }

const LOAD_LIMIT = 8;
const CACHE_LIMIT = 500;
const retainedPrograms = new WeakSet<object>();

interface Job {
    key: string | undefined;
    content: ImageContent;
    options: Omit<ImageOptions, "priority" | "signal"> & { direction: TripleArray };
    priority: number;
    started: boolean;
    callers: number;
    result: Promise<RenderedImage>;
    resolve: (image: RenderedImage) => void;
    reject: (error: unknown) => void;
}

function isLayers(content: ImageContent): content is readonly GuiLayer[] {
    return Array.isArray(content);
}

/**
 * Renders still PNGs of items, GUIs, blocks, entities and skins through one orthographic renderer.
 * Equal requests share one image. Up to 500 finished images are reused until `Caching.clear()` is called.
 */
export class ImageRenderer implements Disposable {
    /** Settings that a supplied renderer needs. */
    public static readonly RENDERER_OPTIONS = {
        camera: { type: "orthographic" }, render: { autoResize: false }, composer: { enabled: false }
    } as const;

    private readonly renderer: Renderer;
    private readonly camera: OrthographicCamera;
    private readonly ownsRenderer: boolean;
    private readonly entries = new Map<string, Job | { image: RenderedImage; generation: number }>();
    private readonly jobs = new Set<Job>();
    private running = 0;
    private drawTurn = Promise.resolve();
    private disposed = false;

    /** Dedicate the supplied renderer to this queue. Objects and lights in its scene appear in every image. */
    constructor(renderer?: Renderer) {
        this.ownsRenderer = renderer === undefined;
        this.renderer = renderer ?? new Renderer(ImageRenderer.RENDERER_OPTIONS);
        const { camera } = this.renderer;
        if (!isOrthographicCamera(camera)) throw new Error("ImageRenderer requires an orthographic camera");
        if (this.renderer.renderer.getPixelRatio() !== 1) throw new Error("ImageRenderer requires a pixel ratio of 1");
        if (this.renderer.controls) throw new Error("ImageRenderer requires a renderer without controls");
        this.camera = camera;
    }

    /** Renders a PNG. Supply size, scale, or both, and keep content unchanged until the promise resolves. */
    public async render(content: ImageContent, options: ImageOptions): Promise<RenderedImage> {
        if (this.disposed) throw new Error("ImageRenderer is disposed");
        const { size: requestedSize, scale, priority = 0, signal } = options;
        signal?.throwIfAborted();
        const size = requestedSize && [Math.round(requestedSize[0]), Math.round(requestedSize[1])] as const;
        const frame = options.frame && [...options.frame] as const;
        const direction: TripleArray = options.direction ? [...options.direction] : (isLayers(content) || (typeof content !== "function"
            && (content.type === "gui" || content.type === "item")) ? [0, 0, 1] : [1, 0.75, 1]);
        if (size === undefined && scale === undefined) throw new Error("ImageRenderer requires a size or scale");
        if (requestedSize !== undefined && (requestedSize.length !== 2 || ![...requestedSize].every(Number.isFinite)
            || size!.some(value => value <= 0))) {
            throw new Error("Image size must round to finite positive dimensions");
        }
        if (scale !== undefined && (!Number.isFinite(scale) || scale <= 0)) throw new Error("Image scale must be finite and positive");
        if (frame !== undefined && (frame.length !== 4 || !frame.every(Number.isFinite) || frame[2] <= 0 || frame[3] <= 0)) {
            throw new Error("Image frame must have finite coordinates and positive dimensions");
        }
        if (direction.length !== 3 || !direction.every(Number.isFinite) || direction.every(value => value === 0)) {
            throw new Error("Image direction must be finite and nonzero");
        }

        const key = typeof content === "function" ? undefined : JSON.stringify([content, size, scale, frame, direction]);
        const entry = key === undefined ? undefined : this.entries.get(key);
        if (entry && "image" in entry && entry.generation === Caching.generation) {
            this.entries.delete(key!);
            this.entries.set(key!, entry);
            return entry.image;
        }
        let job: Job;
        if (entry && "result" in entry) {
            job = entry;
            job.priority = Math.max(job.priority, priority);
        } else {
            let resolve!: Job["resolve"], reject!: Job["reject"];
            const result = new Promise<RenderedImage>((yes, no) => { resolve = yes; reject = no; });
            job = { key, content, options: { size, scale, frame, direction }, priority, started: false, callers: 0, result, resolve, reject };
            this.jobs.add(job);
            if (key !== undefined) this.entries.set(key, job);
        }
        job.callers++;
        const onAbort = () => {
            if (--job.callers === 0 && this.removeJob(job)) job.reject(signal?.reason);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const image = abortable(job.result, signal);
        try {
            this.startJobs();
            return await image;
        } finally {
            signal?.removeEventListener("abort", onAbort);
        }
    }

    /** Rejects pending images. A supplied renderer stays usable. */
    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const job of this.jobs) job.reject(new Error("ImageRenderer is disposed"));
        this.jobs.clear();
        this.entries.clear();
        if (this.ownsRenderer) this.renderer.dispose();
    }

    private removeJob(job: Job): boolean {
        if (!this.jobs.delete(job)) return false;
        if (job.key !== undefined) this.entries.delete(job.key);
        return true;
    }

    private startJobs(): void {
        while (this.running < LOAD_LIMIT) {
            let next: Job | undefined;
            for (const job of this.jobs) {
                if (!job.started && (!next || job.priority > next.priority)) next = job;
            }
            if (!next) return;
            next.started = true;
            this.running++;
            void this.run(next);
        }
    }

    private async run(job: Job): Promise<void> {
        try {
            while (this.jobs.has(job)) {
                const generation = Caching.generation;
                const scene = new MineRenderScene();
                let loaded: Disposable | void = undefined, capture: ReturnType<ImageRenderer["capture"]>;
                try {
                    try {
                        if (isLayers(job.content)) await scene.addGui(job.content);
                        else if (typeof job.content === "function") loaded = await job.content(scene);
                        else {
                            const { SceneDocumentLoader } = await import("../scene/SceneDocumentLoader");
                            loaded = await SceneDocumentLoader.loadObject(scene, { ...job.content, id: "image" });
                        }
                    } catch (error) {
                        if (generation !== Caching.generation) continue;
                        throw error;
                    }
                    if (!this.jobs.has(job)) return;
                    await (this.drawTurn = this.drawTurn.then(yieldToEventLoop));
                    if (!this.jobs.has(job)) return;
                    if (generation !== Caching.generation) continue;
                    capture = this.capture(scene, job.options);
                } finally {
                    this.clean(scene, loaded);
                }
                const image = { ...capture, blob: await capture.blob };
                if (generation !== Caching.generation) continue;
                if (!this.removeJob(job)) return;
                if (job.key !== undefined) this.store(job.key, image, generation);
                job.resolve(image);
                return;
            }
        } catch (error) {
            if (this.removeJob(job)) job.reject(error);
        } finally {
            this.running--;
            // A callback that throws synchronously must not recurse into queue dispatch.
            queueMicrotask(() => this.startJobs());
        }
    }

    private store(key: string, image: RenderedImage, generation: number): void {
        this.entries.set(key, { image, generation });
        if (this.entries.size <= CACHE_LIMIT) return;
        const cached = [...this.entries].filter(([, entry]) => "image" in entry);
        for (let i = 0; i < cached.length - CACHE_LIMIT; i++) this.entries.delete(cached[i][0]);
    }

    private clean(scene: MineRenderScene, loaded: Disposable | void): void {
        try {
            loaded?.dispose();
        } finally {
            const objects: SceneObject[] = [];
            scene.traverse(object => { if (object !== loaded && isSceneObject(object)) objects.push(object); });
            try {
                for (const object of objects.reverse()) {
                    object.removeFromParent();
                    object.dispose();
                }
            } finally {
                scene.clear();
            }
        }
    }

    private capture(scene: MineRenderScene, options: Job["options"]): { blob: Promise<Blob>; width: number; height: number } {
        const { renderer } = this.renderer;
        const checkContext = () => {
            if (renderer.getContext().isContextLost()) throw new Error("WebGL context lost during image capture");
        };
        checkContext();
        const [width, height] = this.fit(scene, options);
        let blob: Promise<Blob>;
        try {
            this.renderer.scene.add(scene);
            blob = this.renderer.toBlob();
            void blob.catch(() => {}); // The encoder may finish after a lost context or a cleanup failure.
            checkContext();
        } finally {
            scene.removeFromParent();
        }
        // Three frees a program and the IDs of its shader sources with the last material that uses them. Items own their materials,
        // so each image would compile its shaders again. Three can't free them for a material it has no record of.
        scene.traverseVisible(object => {
            if (!isMesh(object)) return;
            for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
                const programs = [...(renderer.properties.get(material) as { programs?: Map<string, object> }).programs?.values() ?? []];
                if (programs.every(program => retainedPrograms.has(program))) continue;
                for (const program of programs) retainedPrograms.add(program);
                renderer.properties.remove(material);
            }
        });
        return { width, height, blob };
    }

    private fit(scene: MineRenderScene, { size, scale, frame, direction }: Job["options"]): [number, number] {
        const { camera } = this;
        const largest = Math.max(...direction.map(Math.abs));
        camera.position.set(direction[0] / largest, direction[1] / largest, direction[2] / largest).normalize();
        camera.lookAt(0, 0, 0);
        camera.zoom = 1;
        camera.updateMatrixWorld(true);
        scene.updateMatrixWorld(true);

        const bounds = new Box3(), point = new Vector3(), view = new Matrix4(), instance = new Matrix4(), matrix = new Matrix4();
        const { min, max } = bounds;
        scene.traverseVisible(object => {
            view.multiplyMatrices(camera.matrixWorldInverse, object.matrixWorld);
            if (isMesh(object)) {
                const instanced = isInstancedMesh(object);
                const vertices = object.geometry.getAttribute("position")?.count ?? 0;
                for (let slot = 0; slot < (instanced ? object.count : 1); slot++) {
                    if (instanced) {
                        object.getMatrixAt(slot, instance);
                        if (instance.determinant() === 0) continue;
                    }
                    const transform = instanced ? matrix.multiplyMatrices(view, instance) : view;
                    for (let i = 0; i < vertices; i++) bounds.expandByPoint(object.getVertexPosition(i, point).applyMatrix4(transform));
                }
            }
            const gui = object as GuiObject;
            if (gui.isGuiObject && !gui.bounds.isEmpty()) {
                for (const x of [gui.bounds.min.x, gui.bounds.max.x]) {
                    for (const y of [gui.bounds.min.y, gui.bounds.max.y]) {
                        point.set(x, -y, 0).applyMatrix4(view);
                        min.x = Math.min(min.x, point.x);
                        min.y = Math.min(min.y, point.y);
                        max.x = Math.max(max.x, point.x);
                        max.y = Math.max(max.y, point.y);
                    }
                }
            }
        });

        const empty = min.x > max.x;
        if (empty && !frame && !size) throw new Error("Cannot size an image without visible bounds or a frame");
        const [x, y, extentWidth, extentHeight] = frame ?? (empty ? [0, 0, 0, 0] : [min.x, -max.y, max.x - min.x, max.y - min.y]);
        const width = size?.[0] ?? Math.max(1, Math.ceil(extentWidth * scale! - 0.001));
        const height = size?.[1] ?? Math.max(1, Math.ceil(extentHeight * scale! - 0.001));
        const pixelsPerUnit = scale ?? (extentWidth || extentHeight ? Math.min(width / extentWidth, height / extentHeight) : 1);
        const context = this.renderer.renderer.getContext();
        const matchesSize = () => context.drawingBufferWidth === width && context.drawingBufferHeight === height;
        if (!matchesSize()) this.renderer.resize(width, height);
        if (!matchesSize()) {
            throw new Error(`Image size ${width}×${height} exceeds the WebGL drawing buffer (${context.drawingBufferWidth}×${context.drawingBufferHeight})`);
        }

        const centerX = x + extentWidth / 2, centerY = -y - extentHeight / 2;
        const halfWidth = width / pixelsPerUnit / 2, halfHeight = height / pixelsPerUnit / 2;
        camera.left = centerX - halfWidth;
        camera.right = centerX + halfWidth;
        camera.top = centerY + halfHeight;
        camera.bottom = centerY - halfHeight;
        camera.translateZ((max.z === -Infinity ? -1 : max.z) + 1);
        camera.near = 0;
        camera.far = max.z === -Infinity ? 2 : max.z - min.z + 2;
        camera.updateProjectionMatrix();
        return [width, height];
    }
}
