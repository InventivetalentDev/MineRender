import { AxesHelper, Camera, EventDispatcher, GridHelper, OrthographicCamera, PCFShadowMap, PerspectiveCamera, SRGBColorSpace, Vector3, WebGLRenderer } from "three";
import {MineRenderScene} from "./MineRenderScene";
import { merge } from "../util/_internal/merge";
import Stats from "stats.js";
import { BloomEffect, EffectComposer,  RenderPass, SSAOEffect, } from "postprocessing";
import {DeepPartial, isVector3, Maybe} from "../util/util";
import {isTripleArray, TripleArray} from "../model/Model";
import {isOrthographicCamera, isPerspectiveCamera} from "../util/three";
import { Disposable } from "../Disposable";
import { OrbitControls } from "../three/OrbitControls";
import { FlyControls, isFlyControls } from "./FlyControls";
import { SceneExporter, SceneGLTFExportOptions } from "../export/SceneExporter";
import type { PLYExporterOptions } from "three/examples/jsm/exporters/PLYExporter.js";
import { trimCanvas } from "../canvas/trimCanvas";
import { VideoExporter, VideoExportOptions } from "../export/VideoExporter";
import { base64ToBytes } from "../util/_internal/base64";
import { logger } from "../util/log";

const log = logger("Renderer");

/**
 * Renders a Minecraft scene with a camera and an optional effects composer.
 * Uses a browser canvas by default, or a caller-supplied {@link RendererSurface}.
 * Call {@link start} for browser animation or {@link renderOnce} for a single frame.
 */
export class Renderer implements Disposable {

    public static readonly DEFAULT_OPTIONS: RendererOptions = merge({}, <RendererOptions>{
        camera: {
            type: "perspective",
            near: 1,
            far: 5000,
            perspective: {
                aspect: undefined,
                fov: 50,
            },
            orthographic: {
                left: undefined,
                right: undefined,
                top: undefined,
                bottom: undefined
            },
            position: new Vector3(50, 50, 50),
            lookingAt: new Vector3(0, 0, 0)
        },
        render: {
            fpsLimit: 60,
            pixelRatio: 1,
            stats: false,
            antialias: true,
            shade: true,
            autoResize: true,
            renderAlways: false,
            reversedDepth: false
        },
        composer: {
            enabled: true
        },
        controls: {
            enabled: false,
            mode: "orbit"
        },
        debug: {
            grid: false,
            axes: false
        }
    });
    public readonly options: RendererOptions;

    protected _element?: HTMLElement;

    private readonly _surface?: RendererSurface;
    private _width: number = 0;
    private _height: number = 0;

    protected _scene: MineRenderScene;
    protected _camera: Camera;
    protected _renderer: WebGLRenderer;
    protected _composer?: EffectComposer;
    protected _controls?: RendererControls;
    private _controlsTime?: number;
    private _orbitDistance?: number;

    protected _stats?: Stats;

    protected _dirty: boolean = true;

    protected _animationLoop;
    protected _frameInterval?: number;
    protected _resizeListener?: () => void = undefined;

    private _nextFrameTime?: number;
    private _running: boolean = false;
    private _inAnimationLoop: boolean = false;
    private _disposed: boolean = false;
    private _videoExporter?: VideoExporter;
    private readonly _frameCallbacks = new Map<FrameCallback, { previous?: number }>();
    private readonly _debugHelpers: Array<GridHelper | AxesHelper> = [];
    private readonly _eventDispatchers = new Map<EventDispatcher<any>, Set<string>>();
    private readonly _changeListener = () => {
        this._dirty = true;
    };

    constructor(options?: DeepPartial<RendererOptions>, surface?: RendererSurface) {
        this.options = merge({}, Renderer.DEFAULT_OPTIONS, options ?? {});
        const pixelRatio = this.options.render.pixelRatio ?? 1;
        if (!Number.isFinite(pixelRatio) || pixelRatio <= 0) {
            throw new RangeError("render.pixelRatio must be a finite positive number");
        }
        this._surface = surface;
        if (surface) {
            this.validateSurfaceSize(surface.width, surface.height);
            this._width = surface.width;
            this._height = surface.height;
        }
        if (typeof document === "undefined") {
            if (this.options.render.stats) throw new Error("Renderer stats require a browser DOM");
            if (this.options.controls?.enabled) throw new Error("Renderer controls require a browser DOM");
        }

        this._animationLoop = (time: number) => {
            this._inAnimationLoop = true;
            try {
                this.animate(time);
            } catch (error) {
                this._videoExporter?.cancel(error);
                throw error;
            } finally {
                this._inAnimationLoop = false;
            }
        };
        this._frameInterval = this.options.render.fpsLimit > 0 ? (1000 / this.options.render.fpsLimit) : undefined;

        this._scene = this.createScene();
        this._camera = this.createCamera();
        this._renderer = this.createRenderer();
        try {
            this._composer = this.createComposer();

            if (this.options.render.stats) {
                this._stats = new Stats();

                document.body.appendChild(this._stats.dom);//TODO
            }

            this.init();
            this._controls = this.createControls();
        } catch (error) {
            // Subclass resources are not initialized until this constructor returns.
            Renderer.prototype.dispose.call(this);
            throw error;
        }
    }

    //<editor-fold desc="INIT">

    protected createScene(): MineRenderScene {
        return new MineRenderScene();
    }

    protected createCamera(): Camera {
        switch (this.options.camera.type) {
            case "perspective":
            default:
                return new PerspectiveCamera(
                    this.options.camera.perspective.fov,
                    this.options.camera.perspective.aspect ?? (this.viewWidth / this.viewHeight),
                    this.options.camera.near,
                    this.options.camera.far
                );
            case "orthographic":
                return new OrthographicCamera(
                    this.options.camera.orthographic.left ?? (this.viewWidth / -2),
                    this.options.camera.orthographic.right ?? (this.viewWidth / 2),
                    this.options.camera.orthographic.top ?? (this.viewHeight / 2),
                    this.options.camera.orthographic.bottom ?? (this.viewHeight / -2),
                    this.options.camera.near,
                    this.options.camera.far
                )

        }

    }

    protected createRenderer(): WebGLRenderer {
        if (!this._surface && typeof document === "undefined") {
            throw new Error("Renderer requires a browser canvas or an injected RendererSurface");
        }
        const pixelRatio = this.options.render.pixelRatio ?? 1;
        this._surface?.resize?.(Math.floor(this.viewWidth * pixelRatio), Math.floor(this.viewHeight * pixelRatio));
        const renderer = new WebGLRenderer({
            canvas: this._surface?.canvas as HTMLCanvasElement | undefined,
            context: this._surface?.context,
            antialias: this.options.render.antialias,
            alpha: true,
            powerPreference: "high-performance",
            depth: true,
            reversedDepthBuffer: this.options.render.reversedDepth
        });

        renderer.setClearColor(0x000000, 0);

        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = PCFShadowMap;

        renderer.outputColorSpace = SRGBColorSpace;

        if (this._surface) {
            renderer.setDrawingBufferSize(this.viewWidth, this.viewHeight, pixelRatio);
        } else {
            renderer.setPixelRatio(pixelRatio);
            renderer.setSize(this.viewWidth, this.viewHeight);
        }

        return renderer;
    }

    protected createComposer(): Maybe<EffectComposer> {
        if (!this.options.composer.enabled) return undefined;

        const composer = new EffectComposer(this.renderer);

        composer.setSize(this.viewWidth, this.viewHeight, !this._surface);
        //TODO: options

        // // This one just tanks completely down to ~2fps (in structures at least, works pretty well for simpler stuff)
        // const ssaaPass = new SSAARenderPass(this.scene, this.camera, 0x000000, 0);//TODO: options
        // ssaaPass.unbiased = true;
        // composer.addPass(ssaaPass);


        composer.addPass(new RenderPass(this.scene, this.camera));

        // composer.addPass(new EffectPass(this.camera, new SSAOEffect(this.camera)))


        // composer.addPass(new SMAAPass(this.viewWidth, this.viewHeight));


        //
        // Makes movement sluggish
        // const ssaoPass = new SSAOPass(this.scene, this.camera, this.viewWidth, this.viewHeight);
        // composer.addPass(ssaoPass);

        // const saoPass = new SAOPass(this.scene, this.camera);
        // composer.addPass(saoPass);


        //
        // //
        // const shaderPass1 = new ShaderPass(CopyShader);
        // shaderPass1.renderToScreen = true;
        // composer.addPass(shaderPass1);

        return composer;
    }

    protected createControls(): Maybe<RendererControls> {
        if (!this.options.controls?.enabled) return undefined;
        return this.createControlsFor(this.options.controls.mode ?? "orbit", this.initialTarget());
    }

    private initialTarget(): Vector3 {
        const target = this.options.camera.lookingAt;
        if (isVector3(target)) return target.clone();
        if (isTripleArray(target)) return new Vector3(target[0], target[1], target[2]);
        return new Vector3();
    }

    private createControlsFor(mode: ControlsMode, target: Vector3): RendererControls {
        let controls: RendererControls;
        if (mode === "fly") {
            controls = new FlyControls(this.camera, this.renderer.domElement);
            controls.lookAt(target);
            controls.saveState();
        } else {
            // OrbitControls updates the camera around the origin during construction.
            const position = this.camera.position.clone();
            controls = new OrbitControls(this.camera, this.renderer.domElement);
            this.camera.position.copy(position);
            controls.target.copy(target);
            controls.update();
            controls.saveState();
        }
        this._controlsTime = undefined;
        this.registerEventDispatcher(controls);
        return controls;
    }

    /**
     * Replaces renderer-owned controls with the selected mode, keeping the camera where it is.
     * Switching to orbit controls targets the point the camera looks at, at the previous orbit distance.
     * The previous controls object is disposed, so its listeners and settings do not carry over.
     * Returns the new controls, or undefined when controls were disabled at construction or after disposal.
     */
    public setControlsMode(mode: ControlsMode): Maybe<RendererControls> {
        const current = this._controls;
        if (this._disposed || !current) return undefined;
        if (this.controlsMode === mode) return current;

        let target: Vector3;
        if (isFlyControls(current)) {
            const distance = this._orbitDistance ?? (this.camera.position.distanceTo(this.initialTarget()) || 1);
            target = new Vector3(0, 0, -distance).applyQuaternion(this.camera.quaternion).add(this.camera.position);
        } else {
            target = current.target.clone();
            this._orbitDistance = this.camera.position.distanceTo(target);
        }
        const enabled = current.enabled;
        this.disposeControls(current);
        this._controls = this.createControlsFor(mode, target);
        this._controls.enabled = enabled;
        this.dirty = true;
        return this._controls;
    }

    private disposeControls(controls: RendererControls): void {
        this._controls = undefined;
        this.unregisterEventDispatcher(controls);
        controls.enabled = false;
        controls.dispose();
    }

    /** Advances owned controls; without a frame time, flight movement does not progress. */
    private updateControls(time?: number): void {
        const controls = this._controls;
        if (!controls?.enabled) {
            this._controlsTime = undefined;
            return;
        }
        if (!isFlyControls(controls)) {
            controls.update();
            return;
        }
        const previous = this._controlsTime;
        if (time !== undefined) this._controlsTime = time;
        controls.update(time === undefined || previous === undefined ? 0 : (time - previous) / 1000);
    }

    //</editor-fold>

    public init() {
        if (this._disposed) return;

        if (typeof window !== "undefined" && typeof window["__THREE_DEVTOOLS__"] !== 'undefined') {
            window["__THREE_DEVTOOLS__"].dispatchEvent(new CustomEvent('observe', {detail: this.scene}));
        }

        /// DEBUG
        if (this.options.debug.grid) {
            const gridHelper = new GridHelper(128, 16);
            this._debugHelpers.push(gridHelper);
            this.scene.add(gridHelper);

            const gridHelper2 = new GridHelper(128, 16);
            this._debugHelpers.push(gridHelper2);
            gridHelper2.rotation.x = 90 * (Math.PI / 180)
            this.scene.add(gridHelper2);

            const gridHelper3 = new GridHelper(128, 16);
            this._debugHelpers.push(gridHelper3);
            gridHelper3.rotation.z = 90 * (Math.PI / 180)
            this.scene.add(gridHelper3);
        }
        if (this.options.debug.axes) {
            const axesHelper = new AxesHelper(64);
            this._debugHelpers.push(axesHelper);
            this.scene.add(axesHelper);
        }

        /// CAMERA
        if (this.options.camera.position) {
            if (isVector3(this.options.camera.position)) {
                this.camera.position.set(this.options.camera.position.x, this.options.camera.position.y, this.options.camera.position.z);
            } else if (isTripleArray(this.options.camera.position)) {
                this.camera.position.set(this.options.camera.position[0], this.options.camera.position[1], this.options.camera.position[2]);
            }
        }
        if (this.options.camera.lookingAt) {
            if (isVector3(this.options.camera.lookingAt)) {
                this.camera.lookAt(this.options.camera.lookingAt);
            } else if (isTripleArray(this.options.camera.lookingAt)) {
                this.camera.lookAt(this.options.camera.lookingAt[0], this.options.camera.lookingAt[1], this.options.camera.lookingAt[2]);
            }
        }

        if (this.options.render.autoResize && !this._resizeListener && typeof window !== "undefined") {
            this._resizeListener = () => {
                this.resize(this.viewWidth, this.viewHeight);
            };
            window.addEventListener('resize', this._resizeListener);
        }
    }

    public get element(): Maybe<HTMLElement> {
        return this._element;
    }

    /** Attaches the canvas to an element and sizes it to that element's dimensions. */
    public appendTo(element: HTMLElement): void {
        if (this._disposed) return;

        this._element = element;
        this._element.appendChild(this.renderer.domElement);
        if (this.viewWidth == 0) {
            log.warn('0 element width');
        }
        if (this.viewHeight == 0) {
            log.warn('0 element height');
        }
        this.resize(this.viewWidth, this.viewHeight);
    }

    /**
     * Redraws when the dispatcher emits the selected event. Registering the same pair twice has no effect.
     * The renderer removes its listener on disposal; the caller retains ownership of the dispatcher.
     */
    public registerEventDispatcher(dispatcher: EventDispatcher<any>, changeEvent: string = 'change') {
        if (this._disposed) return;

        let events = this._eventDispatchers.get(dispatcher);
        if (!events) {
            events = new Set<string>();
            this._eventDispatchers.set(dispatcher, events);
        }
        if (events.has(changeEvent)) return;

        events.add(changeEvent);
        dispatcher.addEventListener(changeEvent, this._changeListener);
    }

    private unregisterEventDispatcher(dispatcher: EventDispatcher<any>): void {
        const events = this._eventDispatchers.get(dispatcher);
        if (!events) return;
        for (const event of events) dispatcher.removeEventListener(event, this._changeListener);
        this._eventDispatchers.delete(dispatcher);
    }

    /** Updates the camera and canvas size. Width and height are in CSS pixels. */
    public resize(width: number, height: number) {
        if (this._disposed) return;
        if (this._surface) {
            this.validateSurfaceSize(width, height);
            const pixelRatio = this.renderer.getPixelRatio();
            this._surface.resize?.(Math.floor(width * pixelRatio), Math.floor(height * pixelRatio));
        }
        this._width = width;
        this._height = height;

        if (isPerspectiveCamera(this.camera)) {
            this.camera.aspect = width / height;
            this.camera.updateProjectionMatrix();
        } else if (isOrthographicCamera(this.camera)) {
            this.camera.left = width / -2;
            this.camera.right = width / 2;
            this.camera.top = height / 2;
            this.camera.bottom = height / -2;
            this.camera.updateProjectionMatrix();
        }

        this.renderer.setSize(width, height, !this._surface);
        this.composer?.setSize(width, height, !this._surface);
        this._dirty = true;
    }

    private validateSurfaceSize(width: number, height: number): void {
        const pixelRatio = this._renderer?.getPixelRatio() ?? this.options.render.pixelRatio ?? 1;
        for (const value of [width, height]) {
            if (!Number.isSafeInteger(value) || value <= 0 || !Number.isSafeInteger(Math.floor(value * pixelRatio)) || Math.floor(value * pixelRatio) <= 0) {
                throw new RangeError("RendererSurface dimensions must be positive integers with positive drawing-buffer dimensions");
            }
        }
    }

    //<editor-fold desc="RENDER">

    public get dirty(): boolean {
        return this._dirty || this.scene.dirty;
    }

    public set dirty(dirty: boolean) {
        this._dirty = dirty;
        this.scene.dirty = dirty;
    }

    /**
     * Calls a synchronous animation update before each FPS-limited draw while started.
     * Subscriptions keep the scene drawing without manual dirty flags. Returns an unsubscribe function.
     * Registering the same callback twice has no effect. Image exports do not invoke callbacks.
     */
    public onFrame(callback: FrameCallback): () => void {
        if (this._disposed) return () => {};
        const subscription = this._frameCallbacks.get(callback) ?? {};
        this._frameCallbacks.set(callback, subscription);
        return () => {
            if (this._frameCallbacks.get(callback) === subscription) this._frameCallbacks.delete(callback);
        };
    }

    /** Starts or resumes the animation loop and registered frame callbacks. Has no effect while running. */
    public start() {
        if (this._disposed || this._running) return;

        this.stop();
        this._running = true;
        if (!this._inAnimationLoop) this.renderer.setAnimationLoop(this._animationLoop);
    }

    /** Pauses rendering and frame callbacks, and cancels video export. Call {@link start} to resume. */
    public stop() {
        if (this._disposed) return;

        this._videoExporter?.cancel();
        this._videoExporter = undefined;
        this._running = false;
        if (this._inAnimationLoop) {
            // Three schedules its next frame after the callback; apply loop changes after that scheduling.
            queueMicrotask(() => {
                this.renderer.setAnimationLoop(null);
                if (this._running) this.renderer.setAnimationLoop(this._animationLoop);
            });
        } else {
            this.renderer.setAnimationLoop(null);
        }
        this._nextFrameTime = undefined;
        this._controlsTime = undefined;
        for (const subscription of this._frameCallbacks.values()) subscription.previous = undefined;
    }

    /**
     * Stops rendering and releases owned resources. Repeated calls have no effect, and a disposed
     * renderer cannot be restarted. Scene objects are detached; shared assets and caller-owned
     * controls must be managed by their owners.
     */
    public dispose(): void {
        if (this._disposed) return;

        this.stop();
        this._disposed = true;
        this._frameCallbacks.clear();

        if (this._resizeListener && typeof window !== "undefined") {
            window.removeEventListener('resize', this._resizeListener);
            this._resizeListener = undefined;
        }
        for (const [dispatcher, events] of this._eventDispatchers) {
            for (const event of events) {
                dispatcher.removeEventListener(event, this._changeListener);
            }
        }
        this._eventDispatchers.clear();

        this._stats?.dom.remove();
        this._stats = undefined;
        if (!this._surface || (this._element && this.renderer.domElement.parentElement === this._element)) {
            this.renderer.domElement.remove();
        }
        this._element = undefined;

        if (this._controls) {
            this.disposeControls(this._controls);
        }

        this.scene.clear();
        for (const helper of this._debugHelpers) {
            helper.geometry.dispose();
            const materials = Array.isArray(helper.material) ? helper.material : [helper.material];
            for (const material of materials) {
                material.dispose();
            }
        }
        this._debugHelpers.length = 0;

        this.composer?.dispose();
        this.renderer.dispose();
        if (!this._surface) this.renderer.forceContextLoss();
    }

    private animate(t: number = performance.now()): void {
        if (!this._running) return;

        // Damping, auto-rotation, and held movement keys can make a previously clean scene need another frame.
        this.updateControls(t);
        if (!this._running) return;
        if (!this.dirty && !this.options.render.renderAlways && !this._frameCallbacks.size && !this._videoExporter) return;

        const interval = this._frameInterval;
        if (interval) {
            const next = this._nextFrameTime;
            // Allow for rounded animation timestamps without losing a pending redraw.
            if (next !== undefined && t + 0.1 < next) return;
            // Keep fractional intervals, but do not catch up after idle periods or long frames.
            this._nextFrameTime = next !== undefined && t - next < interval ? next + interval : t + interval;
        }

        for (const [callback, subscription] of [...this._frameCallbacks]) {
            if (this._frameCallbacks.get(callback) !== subscription) continue;
            const previous = subscription.previous;
            subscription.previous = t;
            callback({ time: t / 1000, delta: previous === undefined ? 0 : (t - previous) / 1000 });
            if (!this._running) return;
        }
        this.drawFrame();
    }

    private drawFrame(): void {
        if (this._stats) {
            this._stats.begin();
        }

        if (this.options.render.reversedDepth) this.restoreReversedDepth();

        if (this.options.composer.enabled && this.composer) {
            this.composer.render();
        } else {
            this.renderer.render(this.scene, this.camera);
        }

        this._videoExporter?.capture();
        this.dirty = false;

        if (this._stats) {
            this._stats.end();
        }

    }

    /** three's `resetState()`, which callers need when they share the WebGL context, switches back to standard depth. */
    private restoreReversedDepth(): void {
        const { capabilities, state } = this.renderer;
        if (!capabilities.reversedDepthBuffer || state.buffers.depth.getReversed()) return;
        state.buffers.depth.setReversed(true);
        state.buffers.depth.setClear(1);
    }

    //</editor-fold>

    /** Draws a fresh frame without starting the animation loop or invoking frame callbacks. */
    public renderOnce(): void {
        if (this._disposed) throw new Error("Cannot render a disposed renderer");
        this.updateControls();
        this.drawFrame();
    }

    /**
     * Renders a fresh frame and returns an image data URL, including while the animation loop is stopped.
     * Trimming removes transparent borders; an empty image becomes one transparent pixel.
     * MIME type support and lossy quality (0–1) follow the canvas encoder.
     */
    public toImage(trim: boolean = false, mime: string = "image/png", quality?: number): string {
        return this.captureImageCanvas(trim).toDataURL(mime, quality);
    }

    /**
     * Like {@link toImage}, but returns the image as a Blob.
     * Chrome encodes PNGs only while the page is idle, so a busy page can delay them by up to a second.
     * With `immediate`, the image is encoded before this call returns, which blocks the page for that time.
     */
    public async toBlob(trim: boolean = false, mime: string = "image/png", quality?: number, immediate: boolean = false): Promise<Blob> {
        const canvas = this.captureImageCanvas(trim);
        if (immediate) {
            const [header, data] = canvas.toDataURL(mime, quality).split(",");
            if (!data) throw new Error("Canvas failed to encode an image");
            return new Blob([base64ToBytes(data)], { type: header.slice("data:".length, -";base64".length) });
        }
        return new Promise((resolve, reject) => {
            canvas.toBlob(blob => {
                if (blob) resolve(blob);
                else reject(new Error("Canvas failed to encode an image"));
            }, mime, quality);
        });
    }

    private captureImageCanvas(trim: boolean): HTMLCanvasElement {
        if (this._disposed) throw new Error("Cannot export an image from a disposed renderer");
        // Read the drawing buffer in the same task as the draw, before WebGL can clear it.
        this.renderOnce();
        return (trim ? trimCanvas(this.renderer.domElement) : this.renderer.domElement) as HTMLCanvasElement;
    }

    /**
     * Records a silent browser video in real time, including frame callbacks and animated textures.
     * Keep the tab visible; browser scheduling and `render.fpsLimit` limit the capture rate.
     * The video keeps the initial drawing-buffer size and fills transparent pixels with black.
     * Temporarily starts a stopped renderer. Stop, disposal, or `options.signal` cancels the export.
     * Only one export can run at a time. Use the returned Blob's type to select a file extension.
     */
    public async toVideo(options: VideoExportOptions): Promise<Blob> {
        if (this._disposed) throw new Error("Cannot export a video from a disposed renderer");
        if (this._videoExporter) throw new Error("A video export is already running");

        const exporter = new VideoExporter(this.renderer.domElement, options);
        const wasRunning = this._running;
        try {
            try {
                if (!wasRunning) this.start();
                this._videoExporter = exporter;
                this.updateControls();
                this.drawFrame();
            } catch (error) {
                exporter.cancel(error);
            }
            return await exporter.result;
        } finally {
            if (this._videoExporter === exporter) {
                this._videoExporter = undefined;
                if (!wasRunning) this.stop();
            }
        }
    }

    /** Exports visible scene meshes as OBJ text, without texture images. */
    public toObj(): string {
        return SceneExporter.toObj(this.scene);
    }

    /** Exports visible scene meshes as PLY. Set `options.binary` for an ArrayBuffer. */
    public toPLY(options?: PLYExporterOptions): string | ArrayBuffer {
        return SceneExporter.toPLY(this.scene, options);
    }

    /** Exports a static textured scene in the browser. Set `options.binary` for GLB output. */
    public toGLTF(options?: SceneGLTFExportOptions): Promise<Record<string, any> | ArrayBuffer> {
        return SceneExporter.toGLTF(this.scene, options);
    }

    ///

    protected get attachedToBody() {
        return typeof document !== "undefined" && this.element === document.body;
    }

    protected get viewWidth() {
        return typeof window !== "undefined" && this.attachedToBody ? window.innerWidth : this.element?.offsetWidth ?? this._width;
    }

    protected get viewHeight() {
        return typeof window !== "undefined" && this.attachedToBody ? window.innerHeight : this.element?.offsetHeight ?? this._height;
    }

    public get scene(): MineRenderScene {
        return this._scene;
    }

    public get camera(): Camera {
        return this._camera;
    }

    public get renderer(): WebGLRenderer {
        return this._renderer;
    }

    public get composer(): Maybe<EffectComposer> {
        return this._composer;
    }

    /** Renderer-owned controls, or undefined when disabled at construction or after disposal. */
    public get controls(): Maybe<RendererControls> {
        return this._controls;
    }

    /** Renderer-owned OrbitControls, or undefined in fly mode or without controls. */
    public get orbitControls(): Maybe<OrbitControls> {
        return this._controls && !isFlyControls(this._controls) ? this._controls : undefined;
    }

    /** Renderer-owned {@link FlyControls}, or undefined in orbit mode or without controls. */
    public get flyControls(): Maybe<FlyControls> {
        return isFlyControls(this._controls) ? this._controls : undefined;
    }

    /** The active renderer-owned controls mode, or undefined without controls. */
    public get controlsMode(): Maybe<ControlsMode> {
        if (!this._controls) return undefined;
        return isFlyControls(this._controls) ? "fly" : "orbit";
    }

    ///


}

/** Caller-owned canvas and WebGL 2 context for rendering without a browser DOM. */
export interface RendererSurface {
    canvas: Pick<HTMLCanvasElement, "width" | "height" | "addEventListener" | "removeEventListener">;
    context: WebGL2RenderingContext;
    /** Initial logical dimensions, before applying `render.pixelRatio`. */
    width: number;
    height: number;
    /** Resizes the native drawing buffer when assigning canvas dimensions is insufficient. */
    resize?: (drawingBufferWidth: number, drawingBufferHeight: number) => void;
}

/** Timing passed to callbacks registered with {@link Renderer.onFrame}. */
export interface RendererFrame {
    /** Animation-loop timestamp in seconds, relative to the browser's performance time origin. */
    readonly time: number;
    /** Seconds since this callback's previous update; zero on its first update after subscribing or starting. */
    readonly delta: number;
}

/** A synchronous scene update registered with {@link Renderer.onFrame}. */
export type FrameCallback = (frame: RendererFrame) => void;

/** Settings for `new Renderer(options)`. Omitted values use {@link Renderer.DEFAULT_OPTIONS}. */
export interface RendererOptions {
    camera: CameraOptions;
    render: RenderOptions;
    composer: ComposerOptions;
    controls?: ControlsOptions;
    debug: DebugOptions;
}

/** Camera settings passed as `camera` in the Renderer constructor options. Positions use scene units. */
export interface CameraOptions {
    type: "perspective" | "orthographic";
    near: number;
    far: number;
    perspective: {
        aspect: undefined | number;
        /** Vertical field of view in degrees. */
        fov: number;
    }
    orthographic: {
        left: undefined | number;
        right: undefined | number;
        top: undefined | number;
        bottom: undefined | number;
    }
    position: Vector3 | TripleArray;
    lookingAt: Vector3 | TripleArray;
}

/** Canvas and draw-loop settings passed as `render` in the Renderer constructor options. */
export interface RenderOptions {
    /** Maximum draw rate (60 by default); zero or a negative value disables the limit. */
    fpsLimit: number;
    /** Drawing-buffer pixels per CSS pixel (default 1); also scales toImage() output. */
    pixelRatio?: number;
    stats: boolean;
    antialias: boolean;
    shade: boolean;
    /** Resizes to the attached element when the browser window resizes. */
    autoResize: boolean;
    /** Draws even when the scene is unchanged, while still respecting `fpsLimit`. */
    renderAlways: boolean;
    /**
     * Stores depth with the far plane at 0 (default false), so thin layers such as rails and carpets stop flickering
     * against the block below in distant views. Needs the `EXT_clip_control` extension; without it, three.js logs a warning
     * and uses standard depth. `renderer.renderer.capabilities.reversedDepthBuffer` reports whether it is active.
     * Do not use the camera with another renderer that has standard depth.
     */
    reversedDepth?: boolean;
}

/** Effects settings passed as `composer` in the Renderer constructor options. */
export interface ComposerOptions {
    enabled: boolean;
}

/** Renderer-owned camera controls: orbiting around a target, or creative-style flight. */
export type ControlsMode = "orbit" | "fly";

/** Controls created through `controls.enabled`; narrow with `isFlyControls` or {@link Renderer.controlsMode}. */
export type RendererControls = OrbitControls | FlyControls;

/** Set `controls: { enabled: true }` in the Renderer constructor to create owned controls. */
export interface ControlsOptions {
    enabled: boolean;
    /** `orbit` (default) creates OrbitControls; `fly` creates {@link FlyControls}. */
    mode?: ControlsMode;
}

/** Scene helpers enabled through `debug` in the Renderer constructor options. */
export interface DebugOptions {
    grid: boolean;
    axes: boolean;
}
