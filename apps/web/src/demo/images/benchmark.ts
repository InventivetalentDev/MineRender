import { AssetLoader, BlockStates, Caching, GuiHelper, ImageRenderer, Models, ModelTextures, Renderer, shutdown,
    type GuiLayer, type GuiText, type ImageContent, type ImageOptions, type SceneObject } from "minerender";
import { Group, OrthographicCamera, Vector2 } from "three";
import { canvasBlob, packSource } from "./pack";
import { installGLTiming, installTiming, time, Timing } from "./timing";

export const outputs = ["toDataURL", "toBlob", "canvas", "imageBitmap"] as const;
export const methods = ["manual", "ImageRenderer"] as const;
export interface RunOptions {
    method: typeof methods[number];
    content: "icons" | "tooltips" | "skins";
    count: number;
    source: "vanilla" | "pack";
    cache: "cold" | "stored" | "memory";
    loads: number;
    output: typeof outputs[number];
    keepPrograms: boolean;
}

const icons = ["diamond", "apple", "bread", "iron_sword", "diamond_pickaxe", "stick", "string", "bow", "oak_planks",
    "stone", "cobblestone", "grass_block", "chest", "torch", "redstone", "gold_ingot", "emerald", "bone", "arrow", "book",
    "oak_log", "glass", "furnace", "bucket"];
const tooltips: GuiText[][] = [
    ["Diamond"], ["Iron Sword", "6 Attack Damage", "1.6 Attack Speed"],
    ["This tooltip wraps across multiple lines when its text exceeds the maximum width."],
    [[{ text: "Rare ", color: 0x55ffff, bold: true }, { text: "Treasure", italic: true }]]
];
const packKey = "image-benchmark";
type Output = string | Blob | HTMLCanvasElement | ImageBitmap;
type Failure = { id: string; message: string };
export type Preview = { id: string; url: string };
type Inspect = (id: string, pixels: ImageData) => void;

const renderers: Partial<Record<RunOptions["method"], Renderer>> = {};
let itemList: Promise<string[]> | undefined;
const listedItems = () => itemList ??= Models.getItemList().then(files =>
    [...new Set(files.map(file => file.replace(/\.json$/, "")))].filter(id => id !== "_list" && !icons.includes(id)).sort())
    .catch(error => { itemList = undefined; throw error; });

function getRenderer(method: RunOptions["method"]) {
    let renderer = renderers[method];
    if (!renderer) {
        renderer = new Renderer({ ...ImageRenderer.RENDERER_OPTIONS,
            render: { ...ImageRenderer.RENDERER_OPTIONS.render, antialias: false, pixelRatio: 1 } });
        installTiming();
        installGLTiming(renderer.renderer.getContext());
        renderers[method] = renderer;
    }
    return renderer;
}

const iconOptions: ImageOptions = { size: [96, 96], frame: [-2, -2, 20, 20] };
const iconLayers = (id: string): GuiLayer[] => [{ item: `minecraft:item/${id}`, size: [16, 16] }];
const tooltipLayers = (index: number) => GuiHelper.tooltip(tooltips[index % tooltips.length], { maxWidth: 130 });

function canvas(width: number, height: number) {
    const element = document.createElement("canvas");
    element.width = width;
    element.height = height;
    return element;
}

function skinTextures(count: number) {
    const texture = canvas(64, 64), context = texture.getContext("2d")!;
    return Array.from({ length: count }, (_, index) => {
        context.fillStyle = "#" + (Math.imul(index + 1, 0x9e3779) & 0xffffff).toString(16).padStart(6, "0");
        context.fillRect(0, 0, 64, 64);
        return texture.toDataURL();
    });
}

function capture(source: HTMLCanvasElement, output: RunOptions["output"]) {
    switch (output) {
        case "toDataURL": return source.toDataURL();
        case "toBlob": return canvasBlob(source);
        case "imageBitmap": return createImageBitmap(source);
        case "canvas": {
            const copy = canvas(source.width, source.height);
            copy.getContext("2d")!.drawImage(source, 0, 0);
            return copy;
        }
    }
}

async function pass(renderer: Renderer, options: RunOptions, ids: string[], skins: string[], timing?: Timing) {
    const { scene } = renderer, camera = renderer.camera as OrthographicCamera;
    const captured: Output[] = [], failed: Failure[] = [], pending: Promise<void>[] = [];
    let next = 0, first = Infinity, kept: SceneObject | undefined;
    function finish(index: number, output: Output, encoding?: number) {
        const end = performance.now();
        if (encoding !== undefined) timing?.add("encode", encoding, end);
        first = Math.min(first, end);
        captured[index] = output;
    }
    function fail(index: number, error: unknown) {
        failed[index] = { id: ids[index], message: error instanceof Error ? error.message : String(error) };
    }
    async function load() {
        for (let index = next++; index < ids.length; index = next++) {
            const holder = new Group();
            let object: SceneObject | undefined;
            try {
                let width = 48, height = 48, x = 8, y = -8, zoom = 48 / 20;
                if (options.content === "skins") {
                    object = await scene.addSkin(skins[index], {}, holder);
                    height = 96; x = 0; y = 16; zoom = 2.5;
                } else {
                    const gui = await scene.addGui(options.content === "icons" ? iconLayers(ids[index]) : await tooltipLayers(index), {}, holder);
                    object = gui;
                    if (options.content === "tooltips") {
                        const size = gui.bounds.getSize(new Vector2()), center = gui.bounds.getCenter(new Vector2());
                        zoom = 2; width = Math.ceil(size.x * zoom); height = Math.ceil(size.y * zoom);
                        x = center.x; y = -center.y;
                    }
                }
                renderer.resize(width * 2, height * 2);
                camera.position.set(x, y, 100);
                camera.lookAt(x, y, 0);
                camera.zoom = zoom * 2;
                camera.updateProjectionMatrix();
                scene.add(holder);
                time("draw", () => renderer.renderOnce());
                const encoding = performance.now();
                const output = time("encodeBlocking", () => capture(renderer.renderer.domElement as HTMLCanvasElement, options.output));
                if (output instanceof Promise) pending.push(output.then(result => finish(index, result, encoding), error => fail(index, error)));
                else finish(index, output, encoding);
                if (options.keepPrograms) kept ??= object;
            } catch (error) {
                fail(index, error);
            } finally {
                scene.remove(holder);
                if (object !== kept) object?.dispose();
                holder.clear();
            }
        }
    }

    const start = performance.now();
    if (options.method === "ImageRenderer") {
        const images = new ImageRenderer(renderer);
        try {
            await Promise.all(ids.map(async (id, index) => {
                try {
                    const image = options.content === "skins"
                        ? await images.render(scene => scene.addSkin(skins[index]),
                            { size: [96, 192], frame: [-9.6, -35.2, 19.2, 38.4], direction: [0, 0, 1] })
                        : options.content === "icons"
                            ? await images.render(iconLayers(id), iconOptions)
                            : await images.render(await tooltipLayers(index), { scale: 4 });
                    finish(index, image.blob);
                } catch (error) {
                    fail(index, error);
                }
            }));
        } finally {
            images.dispose();
        }
    } else {
        await Promise.all(Array.from({ length: Math.min(options.loads, ids.length) }, load));
        await Promise.all(pending);
    }
    const end = performance.now();
    const programs = renderer.renderer.info.programs?.length ?? 0;
    kept?.dispose();
    return { captured, failed: failed.filter(Boolean), start, end, totalMs: end - start,
        firstImageMs: first === Infinity ? null : first - start, programs };
}

function memory(renderer: Renderer) {
    (globalThis as typeof globalThis & { gc?: () => void }).gc?.();
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
    return { heap: heap ?? null, ...renderer.renderer.info.memory };
}

function clearAssets() {
    AssetLoader.removeSource(packKey);
    Caching.clear();
}

const clearStoredAssets = () => Promise.all([Models.clearCache(), BlockStates.clearCache(), ModelTextures.clearCache()]);

export async function run(options: RunOptions, show: (previews: Preview[]) => void, inspect?: Inspect) {
    const loads = options.method === "ImageRenderer" ? 8 : options.loads;
    if (![options.count, loads].every(value => Number.isSafeInteger(value) && value > 0)) {
        throw new Error("Count and concurrent loads must be positive integers");
    }
    const renderer = getRenderer(options.method);
    const extra = options.count - icons.length;
    const list = options.source === "pack" || (options.content === "icons" && extra > 0) ? await listedItems() : [];
    if (options.content === "icons" && extra > list.length) throw new Error(`Only ${icons.length + list.length} icons are available`);
    const ids = options.content === "icons" ? [...icons.slice(0, options.count),
        ...Array.from({ length: Math.max(0, extra) }, (_, index) => list[Math.floor(index * list.length / extra)])]
        : Array.from({ length: options.count }, (_, index) => `${options.content}-${index + 1}`);
    const skins = options.content === "skins" ? skinTextures(options.count) : [];
    const longTasks: PerformanceEntry[] = [], observer = new PerformanceObserver(entries => longTasks.push(...entries.getEntries()));
    const previews: Preview[] = [], blank: string[] = [];
    let before: ReturnType<typeof memory>, after: typeof before, measurement: Awaited<ReturnType<typeof pass>>;
    let timing: Timing, bytes = 0;
    try {
        if (options.source === "pack") AssetLoader.addSource(packKey, await packSource([...icons, ...list]));
        Caching.clear();
        if (options.cache === "cold") await clearStoredAssets();
        else {
            const warmup = await pass(renderer, options, ids, skins);
            warmup.captured.forEach(output => { if (output instanceof ImageBitmap) output.close(); });
            warmup.captured.length = 0;
            if (options.cache === "stored") Caching.clear();
        }
        before = memory(renderer);
        if (PerformanceObserver.supportedEntryTypes.includes("longtask")) observer.observe({ type: "longtask" });
        await new Promise(resolve => setTimeout(resolve, 0));
        timing = new Timing(loads);
        measurement = await pass(renderer, options, ids, skins, timing).finally(() => timing.stop());
        await new Promise(resolve => setTimeout(resolve, 0));
        longTasks.push(...observer.takeRecords());
        observer.disconnect();

        const { captured, failed } = measurement;
        const decoded = canvas(1, 1), context = decoded.getContext("2d")!;
        for (let index = 0; index < captured.length; index++) {
            const output = captured[index];
            if (output === undefined) continue;
            const id = ids[index];
            try {
                const blob = typeof output === "string" ? await (await fetch(output)).blob() : output instanceof Blob ? output : undefined;
                bytes += blob?.size ?? 0;
                const image = output instanceof HTMLCanvasElement ? output : decoded;
                if (image === decoded) {
                    const bitmap = blob ? await createImageBitmap(blob) : output as ImageBitmap;
                    decoded.width = bitmap.width;
                    decoded.height = bitmap.height;
                    context.drawImage(bitmap, 0, 0);
                    bitmap.close();
                }
                const pixels = image.getContext("2d")!.getImageData(0, 0, image.width, image.height);
                if (!pixels.data.some((value, i) => i % 4 === 3 && value > 0)) blank.push(id);
                inspect?.(id, pixels);
                if (previews.length < 24) previews.push({ id, url: URL.createObjectURL(blob ?? await canvasBlob(image)) });
            } catch (error) {
                failed.push({ id, message: error instanceof Error ? error.message : String(error) });
            }
        }
        captured.length = 0;
        decoded.width = decoded.height = 0;
        after = memory(renderer);
    } finally {
        observer.disconnect();
        clearAssets();
    }
    const afterClear = memory(renderer);
    show(previews);
    const { start, end, totalMs, firstImageMs, programs, failed } = measurement;
    const durations = longTasks.filter(entry => entry.startTime < end && entry.startTime + entry.duration > start).map(entry => entry.duration);
    return { options, totalMs, firstImageMs, longTasks: { count: durations.length, longestMs: Math.max(0, ...durations) },
        stages: timing.summarize(), requests: timing.requests, programsLinked: timing.programsLinked, programs, failed, blank,
        bytes: options.method === "ImageRenderer" || options.output === "toDataURL" || options.output === "toBlob" ? bytes : undefined,
        memory: { before, after, afterClear } };
}

export async function verify(execute: (options: RunOptions, inspect: Inspect) => ReturnType<typeof run>) {
    const reference = new Map<string, ImageData>(), failed: (Failure & { output: string })[] = [];
    const blank: { id: string; output: string }[] = [], mismatches: typeof blank = [];
    for (const output of [...outputs, "ImageRenderer"] as const) {
        const method = output === "ImageRenderer" ? output : "manual";
        const result = await execute({ content: "icons", count: icons.length, source: "vanilla", cache: "cold",
            loads: output === "toDataURL" ? 1 : 8, method, output: output === "ImageRenderer" ? "toDataURL" : output,
            keepPrograms: false }, (id, pixels) => {
            if (output === "toDataURL") {
                reference.set(id, pixels);
                return;
            }
            const expected = reference.get(id);
            if (expected && (expected.width !== pixels.width || expected.height !== pixels.height
                || pixels.data.some((byte, i) => byte !== expected.data[i]))) mismatches.push({ id, output });
        });
        failed.push(...result.failed.map(entry => ({ ...entry, output })));
        blank.push(...result.blank.map(id => ({ id, output })));
    }
    return { failed, blank, mismatches };
}

/** Requests 24 icons from a cold pack and, while the first ones load, a tooltip with a higher priority. */
export async function hover(fontLoaded: boolean) {
    const images = new ImageRenderer(getRenderer("ImageRenderer"));
    try {
        AssetLoader.addSource(packKey, await packSource([...icons, ...await listedItems()]));
        Caching.clear();
        await clearStoredAssets();
        if (fontLoaded) await images.render(await tooltipLayers(0), { scale: 4 });
        let finished = 0;
        const start = performance.now();
        const grid = Promise.all(icons.map(id => images.render(iconLayers(id), iconOptions).then(() => { finished++; })));
        await new Promise(resolve => setTimeout(resolve, 40));
        const hovered = performance.now();
        await images.render(await tooltipLayers(1), { scale: 4, priority: 10 });
        const tooltipMs = performance.now() - hovered, iconsFinished = finished;
        await grid;
        return { tooltipMs, iconsFinished, totalMs: performance.now() - start };
    } finally {
        images.dispose();
        clearAssets();
    }
}

export async function examples(): Promise<Preview[]> {
    const tooltip = await GuiHelper.tooltip(tooltips[1], { maxWidth: 130 });
    const samples: [string, ImageContent, ImageOptions][] = [
        ["Tooltip", tooltip, { scale: 3 }],
        ["Item with count and durability", [{ item: "minecraft:item/iron_sword",
            context: { count: 8, components: { damage: 120, max_damage: 250 } } }], { size: [96, 96], frame: [-2, -2, 20, 20] }],
        ["Grass block", { type: "block", asset: "minecraft:grass_block" }, { size: [96, 96] }],
        ["Skin with hidden hat", { type: "skin", hiddenParts: ["hat"] }, { size: [128, 128] }],
        ["Pig", { type: "entity", asset: "minecraft:pig" }, { size: [128, 128] }],
        ["Two skins from a callback", async scene => {
            const textures = `${AssetLoader.ROOT}/assets/minecraft/textures/entity/player`;
            (await scene.addSkin(`${textures}/wide/steve.png`)).position.x = -8;
            (await scene.addSkin(`${textures}/slim/alex.png`)).position.x = 8;
        }, { size: [160, 128] }]
    ];
    const images = new ImageRenderer(getRenderer("ImageRenderer"));
    try {
        const rendered = await Promise.all(samples.map(([, content, options]) => images.render(content, options)));
        return rendered.map(({ blob }, index) => ({ id: samples[index][0], url: URL.createObjectURL(blob) }));
    } finally {
        images.dispose();
    }
}

export function dispose() {
    for (const renderer of Object.values(renderers)) renderer.dispose();
    clearAssets();
    shutdown();
}
