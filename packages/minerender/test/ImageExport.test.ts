import test, { ExecutionContext } from "ava";
import type { Camera, WebGLRenderer } from "three";
import type { EffectComposer } from "postprocessing";
import { Env, EnvProvider } from "../src/Env";
import type { CompatCanvas } from "../src/canvas/CanvasCompat";
import { Renderer } from "../src/renderer/Renderer";
import type { MineRenderScene } from "../src/renderer/MineRenderScene";
import type { OrbitControls } from "../src/three/OrbitControls";
import { shutdown } from "../src/shutdown";

function canvasFixture(width: number, height: number, onRead = () => {}) {
    const canvas = {
        width, height, clientWidth: width / 2, clientHeight: height / 2,
        pixels: new Uint8ClampedArray(width * height * 4),
        encodeNull: false,
        getContext: () => ({
            drawImage(source: typeof canvas) { canvas.pixels.set(source.pixels); },
            getImageData(x: number, y: number, width: number, height: number) {
                const data = new Uint8ClampedArray(width * height * 4);
                for (let row = 0; row < height; row++) {
                    const start = ((y + row) * canvas.width + x) * 4;
                    data.set(canvas.pixels.subarray(start, start + width * 4), row * width * 4);
                }
                return { width, height, data };
            },
            putImageData(image: { data: Uint8ClampedArray }) { canvas.pixels = image.data; }
        }),
        toDataURL(mime: string, quality?: number) {
            onRead();
            return JSON.stringify({ mime, quality, width: canvas.width, height: canvas.height,
                pixels: Array.from(canvas.pixels.subarray(0, canvas.width * canvas.height * 4)) });
        },
        toBlob(callback: (blob: Blob | null) => void, mime: string, quality?: number) {
            const image = canvas.toDataURL(mime, quality);
            queueMicrotask(() => callback(canvas.encodeNull ? null : new Blob([image], { type: mime })));
        }
    };
    return canvas;
}

class ImageRenderer extends Renderer {
    events: string[] = [];

    constructor(composer = false) {
        super({ render: { fpsLimit: 30, pixelRatio: 2 }, composer: { enabled: composer } });
        this.start();
    }

    protected createScene(): MineRenderScene { return { dirty: false } as MineRenderScene; }
    protected createCamera(): Camera { return {} as Camera; }
    protected createRenderer(): WebGLRenderer {
        return {
            domElement: canvasFixture(8, 6, () => this.events.push("read")),
            render: () => this.events.push("direct"),
            setAnimationLoop: () => this.events.push("loop")
        } as unknown as WebGLRenderer;
    }
    protected createComposer(): EffectComposer {
        return { render: () => this.events.push("composer") } as unknown as EffectComposer;
    }
    public init(): void {}
    tick(time: number): void { this["animate"](time); }
}

function fixture(t: ExecutionContext) {
    const provider = Env["_provider"];
    t.teardown(() => { Env["_provider"] = provider; });
    Env.register({ name: "test", createCanvas: (width, height) => canvasFixture(width, height) as unknown as CompatCanvas } as EnvProvider);
    const renderer = new ImageRenderer();
    const canvas = renderer.renderer.domElement as unknown as ReturnType<typeof canvasFixture>;
    return { renderer, canvas };
}

test.after.always(() => shutdown());

test("single frames and image exports draw while clean, frame-limited, or stopped", t => {
    for (const composer of [false, true]) {
        const renderer = new ImageRenderer(composer);
        renderer["_controls"] = { enabled: true, update: () => renderer.events.push("controls") } as unknown as OrbitControls;
        renderer.tick(0);
        let callbacks = 0;
        renderer.onFrame(() => { callbacks++; });
        const deadline = renderer["_nextFrameTime"];
        renderer.events.length = 0;
        renderer.renderOnce();
        t.deepEqual(renderer.events, ["controls", composer ? "composer" : "direct"]);
        t.is(renderer["_nextFrameTime"], deadline);
        t.is(callbacks, 0);
        renderer.events.length = 0;
        const image = JSON.parse(renderer.toImage(false, "image/jpeg", 0.7));
        t.deepEqual(renderer.events, ["controls", composer ? "composer" : "direct", "read"]);
        t.deepEqual([image.mime, image.quality, image.width, image.height], ["image/jpeg", 0.7, 8, 6]);
        t.is(renderer["_nextFrameTime"], deadline);
        renderer.dirty = true;
        renderer.tick(1);
        t.true(renderer.dirty);
        renderer.events.length = 0;
        renderer.toImage();
        t.deepEqual(renderer.events, ["controls", composer ? "composer" : "direct", "read"]);
        t.false(renderer.dirty);
        renderer.stop();
        renderer.events.length = 0;
        renderer.renderOnce();
        t.deepEqual(renderer.events, ["controls", composer ? "composer" : "direct"]);
        t.is(renderer["_nextFrameTime"], undefined);
        renderer.events.length = 0;
        t.is(JSON.parse(renderer.toImage()).mime, "image/png");
        t.deepEqual(renderer.events, ["controls", composer ? "composer" : "direct", "read"]);
        t.is(callbacks, 0);
        renderer["_disposed"] = true;
        t.throws(() => renderer.renderOnce(), { message: "Cannot render a disposed renderer" });
        t.throws(() => renderer.toImage(), { message: "Cannot export an image from a disposed renderer" });
    }
});

test.serial("trimming preserves inclusive buffer bounds and partially transparent single pixels", t => {
    const { renderer, canvas } = fixture(t);
    canvas.pixels.set([10, 20, 30, 1], (2 * canvas.width + 3) * 4);
    canvas.pixels.set([40, 50, 60, 255], (5 * canvas.width + 7) * 4);
    const image = JSON.parse(renderer.toImage(true, "image/webp", 0.8));
    t.deepEqual([image.mime, image.quality, image.width, image.height], ["image/webp", 0.8, 5, 4]);
    t.deepEqual(image.pixels.slice(0, 4), [10, 20, 30, 1]);
    t.deepEqual(image.pixels.slice(-4), [40, 50, 60, 255]);
    t.deepEqual([canvas.width, canvas.height], [8, 6]);

    canvas.pixels.fill(0);
    canvas.pixels.set([70, 80, 90, 1], (5 * canvas.width + 7) * 4);
    const single = JSON.parse(renderer.toImage(true));
    t.deepEqual([single.width, single.height, ...single.pixels], [1, 1, 70, 80, 90, 1]);
});

test.serial("trimming an empty or zero-sized image returns one transparent pixel", t => {
    const { renderer, canvas } = fixture(t);
    for (const width of [8, 0]) {
        canvas.width = width;
        const image = JSON.parse(renderer.toImage(true));
        t.deepEqual([image.width, image.height, ...image.pixels], [1, 1, 0, 0, 0, 0]);
    }
});

test.serial("toBlob draws and reads in the same task and passes encoding options", async t => {
    const { renderer, canvas } = fixture(t);
    renderer.stop();
    renderer.onFrame(() => renderer.events.push("frame"));
    renderer.events.length = 0;
    const pending = renderer.toBlob(false, "image/jpeg", 0.6);
    t.deepEqual(renderer.events, ["direct", "read"]);
    const full = await pending;
    t.is(full.type, "image/jpeg");
    t.like(JSON.parse(await full.text()), { mime: "image/jpeg", quality: 0.6, width: 8, height: 6 });

    canvas.pixels.set([5, 6, 7, 255], 4 * (2 * canvas.width + 3));
    const cropped = await renderer.toBlob(true, "image/webp", 0.8);
    t.deepEqual(JSON.parse(await cropped.text()), { mime: "image/webp", quality: 0.8, width: 1, height: 1,
        pixels: [5, 6, 7, 255] });
    t.false(renderer.events.includes("frame"));

    canvas.encodeNull = true;
    await t.throwsAsync(renderer.toBlob(), { message: "Canvas failed to encode an image" });
    renderer["_disposed"] = true;
    await t.throwsAsync(renderer.toBlob(), { message: "Cannot export an image from a disposed renderer" });
});

test.serial("an immediate toBlob encodes before it returns", async t => {
    const { renderer, canvas } = fixture(t);
    canvas.toBlob = () => t.fail("waited for the asynchronous encoder");
    canvas.toDataURL = (mime, quality) => {
        renderer.events.push("read");
        return `data:${mime};base64,${btoa(`quality ${quality}`)}`;
    };
    renderer.events.length = 0;
    const pending = renderer.toBlob(false, "image/jpeg", 0.6, true);
    t.deepEqual(renderer.events, ["direct", "read"]);
    const image = await pending;
    t.is(image.type, "image/jpeg");
    t.is(await image.text(), "quality 0.6");
    canvas.toDataURL = () => "data:,";
    await t.throwsAsync(renderer.toBlob(false, "image/png", undefined, true), { message: "Canvas failed to encode an image" });
});
