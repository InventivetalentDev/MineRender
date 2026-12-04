import "../../playground/sectionWorker";
import {
    AnvilParser, AnvilWorldSource, AssetLoader, ChunkData, MineRenderWorld, Renderer, WorldStreamer,
    type AnvilChunk, type AnvilExternalChunkReader, type WorldChunkSource, type WorldEntityIntersection
} from "minerender";
import { Box3, Box3Helper, Color, Raycaster, Vector2, Vector3, type Mesh, type Object3D, type OrthographicCamera, type PerspectiveCamera } from "three";

interface RegionFile { x: number; z: number; file: File }
interface Dimension { label: string; regions: Map<string, RegionFile>; entityRegions: Map<string, RegionFile>; externalChunks: Map<string, File> }
interface Source { source: WorldChunkSource; label: string; dimension?: Dimension; clearCache?: () => void }

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => element<HTMLInputElement>(id);
const select = (id: string) => element<HTMLSelectElement>(id);
const status = element("status");
const retry = element<HTMLButtonElement>("retry");
const viewport = element("viewport");
const renderer = new Renderer({
    camera: { near: 1, far: 32000, position: [668, 680, 668], lookingAt: [128, 80, 128] },
    controls: { enabled: true }, composer: { enabled: false },
    render: { autoResize: false, fpsLimit: 30 }
});
renderer.scene.background = new Color("#8ebbe0");
renderer.appendTo(viewport);
renderer.orbitControls!.screenSpacePanning = false;
/** The point the streamer loads around: the orbit target, or the camera itself while flying. */
const viewCenter = (): Vector3 => renderer.orbitControls?.target ?? renderer.camera.position;
let world = new MineRenderWorld(renderer.scene, { sectionMeshing: true });
let active: Source | undefined;
let streamer: WorldStreamer | undefined;
let dimensions = new Map<string, Dimension>();
let switching = false;
let disposed = false;
let changeQueue = Promise.resolve();
let requestedCenter = "";
let updateId = 0;
let retryAction: (() => void) | undefined;
let lastStats = 0;
let selection: { kind: "block"; position: Vector3 } | { kind: "entity"; hit: WorldEntityIntersection } | undefined;
const selectionBounds = new Box3();
const selectionOutline = new Box3Helper(selectionBounds, 0xffe66b);
selectionOutline.name = "world-block-selection";
selectionOutline.visible = false;
renderer.scene.add(selectionOutline);
const raycaster = new Raycaster();
const pointer = new Vector2();
const canvas = renderer.renderer.domElement;
const activePointers = new Set<number>();
let gesture: { id: number; x: number; y: number; travel: number; locked: boolean; picks: boolean } | undefined;

function clearSelection(): void {
    selection = undefined;
    selectionOutline.visible = false;
    element("block-info").textContent = "Nothing selected.";
    renderer.scene.dirty = true;
}

function refreshSelection(): void {
    if (!selection) return;
    let text: string;
    if (selection.kind === "entity") {
        const { object, type, position } = selection.hit;
        let attached = false;
        for (let parent: Object3D | null = object; parent; parent = parent.parent) {
            if (!parent.visible) { clearSelection(); return; }
            if (parent === renderer.scene) { attached = true; break; }
        }
        if (!attached) { clearSelection(); return; }
        object.updateWorldMatrix(true, true);
        selectionBounds.makeEmpty();
        object.traverseVisible(child => {
            const mesh = child as Mesh;
            if (!mesh.isMesh || !renderer.camera.layers.test(mesh.layers)) return;
            if (!(Array.isArray(mesh.material) ? mesh.material : [mesh.material]).some(material => material.visible)) return;
            if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
            if (mesh.geometry.boundingBox) selectionBounds.union(mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld));
        });
        if (selectionBounds.isEmpty()) { clearSelection(); return; }
        selectionBounds.expandByScalar(.025);
        renderer.scene.dirty = true;
        text = `Entity: ${type}\nPosition: ${position.toArray().join(", ")}`;
    } else {
        const { position } = selection;
        const block = world.getBlockAt(position)?.block;
        if (!block || !world.getChunkAt(position)?.isBlockVisibleAt(position)) { clearSelection(); return; }
        const properties = Object.entries(block.properties ?? {}).sort(([a], [b]) => a.localeCompare(b));
        const biome = world.getBiomeAt(position);
        text = [`Block: ${block.type}`, `Coordinates: ${position.toArray().join(", ")}`,
            `Properties: ${properties.length ? properties.map(([name, value]) => `${name}=${value}`).join(", ") : "none"}`,
            ...(biome ? [`Biome: ${biome}`] : [])].join("\n");
    }
    if (element("block-info").textContent !== text) element("block-info").textContent = text;
}

function pickObject(event: PointerEvent, locked: boolean): void {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    if (!locked && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) return;
    pointer.set(locked ? 0 : (event.clientX - rect.left) / rect.width * 2 - 1,
        locked ? 0 : 1 - (event.clientY - rect.top) / rect.height * 2);
    const camera = renderer.camera as PerspectiveCamera | OrthographicCamera;
    camera.updateMatrixWorld();
    raycaster.setFromCamera(pointer, camera);
    raycaster.near = camera.near;
    raycaster.far = camera.far;
    const block = world.raycast(raycaster);
    const entity = world.raycastEntities(raycaster);
    if (entity && (!block || entity.distance < block.distance)) selection = { kind: "entity", hit: entity };
    else if (block) {
        selection = { kind: "block", position: block.position };
        selectionBounds.setFromCenterAndSize(MineRenderWorld.worldToScenePosition(block.position), new Vector3(16.05, 16.05, 16.05));
    } else { clearSelection(); return; }
    selectionOutline.visible = true;
    refreshSelection();
    renderer.scene.dirty = true;
}

function pointerDown(event: PointerEvent): void {
    activePointers.add(event.pointerId);
    if (!event.isPrimary || event.button !== 0 || activePointers.size !== 1 || switching || disposed) { gesture = undefined; return; }
    const locked = document.pointerLockElement === canvas;
    const capturesMouse = renderer.flyControls?.pointerLock && event.pointerType === "mouse" && !locked
        && typeof canvas.requestPointerLock === "function";
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, travel: 0, locked, picks: !capturesMouse };
}

function pointerMove(event: PointerEvent): void {
    if (!gesture || event.pointerId !== gesture.id) return;
    gesture.travel += gesture.locked ? Math.hypot(event.movementX, event.movementY)
        : Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y);
    gesture.x = event.clientX;
    gesture.y = event.clientY;
}

function pointerUp(event: PointerEvent): void {
    activePointers.delete(event.pointerId);
    if (!gesture || event.pointerId !== gesture.id) return;
    const click = gesture;
    gesture = undefined;
    if (!click.locked) click.travel += Math.hypot(event.clientX - click.x, event.clientY - click.y);
    if (click.picks && click.travel <= 4 && !activePointers.size && !switching && !disposed) pickObject(event, click.locked);
}

function cancelGesture(): void {
    gesture = undefined;
    activePointers.clear();
}

function pointerLockChanged(): void {
    cancelGesture();
    element("pick-crosshair").hidden = document.pointerLockElement !== canvas;
}

canvas.addEventListener("pointerdown", pointerDown, true);
canvas.addEventListener("pointermove", pointerMove, true);
canvas.addEventListener("pointerup", pointerUp, true);
canvas.addEventListener("pointercancel", cancelGesture);
canvas.addEventListener("lostpointercapture", cancelGesture);
document.addEventListener("pointerlockchange", pointerLockChanged);
window.addEventListener("blur", cancelGesture);

function report(message: string, error = false): void {
    status.textContent = message;
    status.classList.toggle("error", error);
    retry.hidden = !error || !retryAction;
}

function fail(error: unknown, action?: () => void): void {
    retryAction = action;
    report(error instanceof Error ? error.message : String(error), true);
}

function runChange(task: () => Promise<void>, message = "Loading world…"): void {
    cancelGesture();
    switching = true;
    updateId++;
    element<HTMLFieldSetElement>("source-controls").disabled = true;
    element<HTMLFieldSetElement>("view-controls").disabled = true;
    report(message);
    changeQueue = changeQueue.then(async () => {
        if (disposed) return;
        try {
            await task();
        } catch (error) {
            fail(error, () => runChange(task, message));
        } finally {
            switching = false;
            element<HTMLFieldSetElement>("source-controls").disabled = false;
            element<HTMLFieldSetElement>("view-controls").disabled = false;
            updateStats();
        }
    });
}

async function replaceSource(next: Source, center?: { x: number; z: number; y: number }, version?: string): Promise<void> {
    clearSelection();
    await streamer?.dispose();
    streamer = undefined;
    await world.clear();
    const dimension = select("dimension").value;
    world = new MineRenderWorld(renderer.scene, {
        sectionMeshing: true, renderEntities: input("render-entities").checked, savedLighting: input("saved-lighting").checked,
        ambientLight: dimension === "minecraft:the_nether" ? 0.1 : dimension === "minecraft:the_end" ? 0.25 : 0,
        ambientOcclusion: input("ambient-occlusion").checked,
        biomeBlendRadius: input("biome-blend-radius").valueAsNumber
    });
    if (active !== next) active?.clearCache?.();
    active = next;
    if (disposed) { next.clearCache?.(); return; }
    if (version !== undefined) AssetLoader.setVersion(version);
    streamer = new WorldStreamer(world, next.source, {
        loadRadius: Number(select("load-radius").value),
        unloadRadius: Number(select("load-radius").value) + 1
    });
    requestedCenter = "";
    if (center) moveTo(center.x, center.z, center.y);
    await updateWorld(true);
}

async function updateWorld(force = false, retryFailures = false): Promise<void> {
    const current = streamer;
    if (!current || disposed) return;
    const center = viewCenter();
    const x = Math.floor(center.x / 256);
    const z = Math.floor(center.z / 256);
    const key = `${x},${z}`;
    if (!force && requestedCenter === key) return;
    requestedCenter = key;
    const id = ++updateId;
    report(`Loading chunks near ${x}, ${z}…`);
    try {
        await current.updatePosition(viewCenter());
        if (retryFailures && id === updateId && current === streamer && !disposed) await current.retryFailedChunks();
        if (id !== updateId || current !== streamer || disposed) return;
        const count = current.loadedChunks.length;
        const failures = current.failedChunks;
        retryAction = failures.length ? () => void updateWorld(true, true) : undefined;
        const detail = failures.length
            ? ` · ${failures.length} failed: ${failures.slice(0, 3).map(({ x, z, error }) =>
                `chunk ${x}, ${z}: ${error instanceof Error ? error.message : String(error)}`).join("; ")}${failures.length > 3 ? "; more failures outside this list" : ""}`
            : count ? "" : " · no saved chunks at this location";
        report(`Ready · ${active!.label} · ${count} loaded chunks${detail}`, failures.length > 0);
    } catch (error) {
        if (id === updateId && current === streamer && !disposed) fail(error, () => void updateWorld(true));
    }
    updateStats();
}

function moveTo(x: number, z: number, y: number): void {
    if (![x, z, y].every(Number.isSafeInteger)) throw new Error("Enter integer chunk coordinates and a block height.");
    const target = new Vector3(x * 256 + 128, y * 16, z * 256 + 128);
    const orbit = renderer.orbitControls;
    if (orbit) {
        renderer.camera.position.add(target.clone().sub(orbit.target));
        orbit.target.copy(target);
        orbit.update();
    } else {
        renderer.camera.position.copy(target);
    }
    renderer.scene.dirty = true;
    input("chunk-x").value = String(x);
    input("chunk-z").value = String(z);
    input("block-y").value = String(y);
}

function updateStats(): void {
    refreshSelection();
    const info = renderer.renderer.info;
    const center = viewCenter();
    const x = Math.floor(center.x / 256);
    const z = Math.floor(center.z / 256);
    element("world-stats").textContent = `View center: chunk ${x}, ${z} · ${streamer?.loadedChunks.length ?? 0} loaded · ${streamer?.pendingChunks ?? 0} pending · ${streamer?.failedChunks.length ?? 0} failed · ${info.render.calls} draw calls · ${info.render.triangles.toLocaleString()} triangles`;
}

const sample: Source = {
    label: "Sample terrain",
    source: {
        async getChunk(x, z): Promise<AnvilChunk> {
            const data = new ChunkData();
            for (let localZ = 0; localZ < 16; localZ++) {
                for (let localX = 0; localX < 16; localX++) {
                    const height = 2 + Math.floor((Math.sin((x * 16 + localX) / 11) + Math.cos((z * 16 + localZ) / 15) + 2) * 1.25);
                    for (let y = 0; y <= height; y++) {
                        data.set(localX + localZ * 16 + y * 256, {
                            type: y === height ? "minecraft:grass_block" : y >= height - 2 ? "minecraft:dirt" : "minecraft:stone"
                        });
                    }
                }
            }
            const biomes = Array.from({ length: 64 }, (_, index) => x * 16 + (index % 4) * 4 < 8
                ? "minecraft:plains" : "minecraft:desert");
            return { x, z, sections: [{ y: 0, data, biomes }] };
        }
    }
};

function collectDimensions(files: File[]): Map<string, Dimension> {
    const result = new Map<string, Dimension>();
    for (const file of files) {
        const region = /^r\.(-?\d+)\.(-?\d+)\.mca$/i.exec(file.name);
        const match = region ?? /^c\.(-?\d+)\.(-?\d+)\.mcc$/i.exec(file.name);
        if (!match) continue;
        const external = !region;
        const x = Number(match[1]), z = Number(match[2]);
        if (![x, z].every(Number.isSafeInteger)) throw new Error(`Invalid ${external ? "chunk" : "region"} coordinates: ${file.name}`);
        const path = file.webkitRelativePath.replace(/\\/g, "/").split("/").slice(0, -1);
        const directory = path[path.length - 1];
        if (path.length && directory !== "region" && directory !== "entities") continue;
        if (external && directory === "entities") continue;
        let id = "minecraft:overworld", label = "Overworld";
        if (path[path.length - 2] === "DIM-1") { id = "minecraft:the_nether"; label = "Nether"; }
        else if (path[path.length - 2] === "DIM1") { id = "minecraft:the_end"; label = "End"; }
        else {
            const custom = path.lastIndexOf("dimensions");
            if (custom >= 0 && path.length - custom >= 4) {
                id = `${path[custom + 1]}:${path.slice(custom + 2, -1).join("/")}`;
                label = id;
            }
        }
        let dimension = result.get(id);
        if (!dimension) result.set(id, dimension = { label, regions: new Map(), entityRegions: new Map(), externalChunks: new Map() });
        const key = `${x},${z}`;
        if (external) {
            if (dimension.externalChunks.has(key)) throw new Error(`Duplicate external chunk ${file.name} in ${label}. Select files from one world.`);
            dimension.externalChunks.set(key, file);
        } else {
            const regions = directory === "entities" ? dimension.entityRegions : dimension.regions;
            if (regions.has(key)) throw new Error(`Duplicate ${directory === "entities" ? "entity " : ""}region ${file.name} in ${label}. Select files from one world.`);
            regions.set(key, { x, z, file });
        }
    }
    for (const [id, dimension] of result) if (!dimension.regions.size && !dimension.entityRegions.size) result.delete(id);
    if (!result.size) throw new Error("No region files found. Select a Java world folder or r.x.z.mca files.");
    return result;
}

async function openDimension(id: string, preserveCenter = false): Promise<void> {
    const dimension = dimensions.get(id);
    if (!dimension) throw new Error("Choose a dimension from the selected world.");
    const readExternalChunk: AnvilExternalChunkReader = async (x, z) => dimension.externalChunks.get(`${x},${z}`)?.arrayBuffer();
    const renderEntities = input("render-entities").checked;
    const source = new AnvilWorldSource(async (x, z) => dimension.regions.get(`${x},${z}`)?.file.arrayBuffer(), {
        readExternalChunk,
        readEntityRegion: renderEntities ? async (x, z) => dimension.entityRegions.get(`${x},${z}`)?.file.arrayBuffer() : undefined,
        maxCachedRegions: 4, maxCachedBytes: 64 * 1024 * 1024
    });
    try {
        const regions = [...new Set([
            ...dimension.regions.keys(),
            ...(renderEntities ? dimension.entityRegions.keys() : [])
        ])].map(key => (renderEntities ? dimension.entityRegions.get(key) : undefined) ?? dimension.regions.get(key)!)
            .sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z));
        let start: { x: number; z: number; y: number } | undefined;
        let failureCount = 0;
        let firstFailure: string | undefined;
        const recordFailure = (location: string, error: unknown) => {
            failureCount++;
            firstFailure ??= `${location}: ${error instanceof Error ? error.message : String(error)}`;
        };
        const keepCenter = preserveCenter && active?.dimension === dimension;
        for (const region of keepCenter ? [] : regions) {
            const key = `${region.x},${region.z}`;
            const positions = new Map<string, { x: number; z: number }>();
            for (const file of [dimension.regions.get(key)?.file, renderEntities ? dimension.entityRegions.get(key)?.file : undefined]) {
                if (!file) continue;
                try {
                    for (const position of AnvilParser.getChunkList(await file.arrayBuffer())) {
                        positions.set(`${position.x},${position.z}`, position);
                    }
                } catch (error) {
                    recordFailure(file.webkitRelativePath || file.name, error);
                }
            }
            for (const position of positions.values()) {
                const x = region.x * 32 + position.x, z = region.z * 32 + position.z;
                try {
                    const chunk = await source.getChunk(x, z);
                    const y = surfaceHeight(chunk) ?? (renderEntities && chunk?.entities?.length ? Math.floor(chunk.entities[0].position[1]) : undefined);
                    if (y !== undefined) { start = { x, z, y }; break; }
                } catch (error) {
                    recordFailure(`${region.file.name}, chunk ${x}, ${z}`, error);
                }
            }
            if (start) break;
        }
        if (!start && !keepCenter) {
            throw new Error(`${dimension.label} has no ${renderEntities ? "terrain or saved mobs" : "terrain"} to display.${!renderEntities && dimension.entityRegions.size ? " Enable Render saved mobs to load entity regions." : ""}${firstFailure
                ? ` ${failureCount} region or chunk reads failed. First failure: ${firstFailure}` : ""}`);
        }
        element("source-info").textContent = `${dimension.label} · ${dimension.regions.size} terrain / ${dimension.entityRegions.size} entity region files · ${dimension.externalChunks.size} external chunk files. Regions are read on demand; the cache holds up to 4 terrain and 4 entity files, with a shared 64 MiB limit.`;
        await replaceSource({ source, label: dimension.label, dimension, clearCache: () => source.clearCache() }, start);
    } catch (error) {
        source.clearCache();
        throw error;
    }
}

function surfaceHeight(chunk?: AnvilChunk): number | undefined {
    for (const section of [...chunk?.sections ?? []].sort((a, b) => b.y - a.y)) {
        for (let index = 4095; index >= 0; index--) {
            const block = section.data.get(index);
            if (block && !["minecraft:barrier", "minecraft:light", "minecraft:structure_void"].includes(block.type)) {
                return section.y * 16 + (index >> 8);
            }
        }
    }
}

function loadFiles(files: File[]): void {
    if (!files.length) return;
    runChange(async () => {
        dimensions = collectDimensions(files);
        select("dimension").replaceChildren(...[...dimensions].map(([id, value]) => new Option(value.label, id)));
        select("dimension").disabled = false;
        select("dimension").value = dimensions.has("minecraft:overworld") ? "minecraft:overworld" : dimensions.keys().next().value!;
        select("load-radius").value = "0";
        await openDimension(select("dimension").value);
    });
}

for (const id of ["world-folder", "region-files"]) input(id).addEventListener("change", () => {
    loadFiles(Array.from(input(id).files ?? []));
    input(id).value = "";
});
element("sample").addEventListener("click", () => runChange(async () => {
    select("dimension").replaceChildren(new Option("Sample terrain"));
    select("dimension").disabled = true;
    element("source-info").textContent = "Procedural terrain with a plains/desert biome border and no world download.";
    await replaceSource(sample, { x: 0, z: 0, y: 5 });
}));
select("dimension").addEventListener("change", () => {
    const id = select("dimension").value;
    runChange(() => openDimension(id));
});
select("load-radius").addEventListener("change", () => runChange(() => replaceSource(active!)));
input("saved-lighting").addEventListener("change", () => runChange(() => replaceSource(active!)));
input("ambient-occlusion").addEventListener("change", () => {
    const enabled = input("ambient-occlusion").checked;
    runChange(async () => {
        await world.setAmbientOcclusion(enabled);
        await updateWorld(true);
    }, "Updating ambient occlusion…");
});
input("biome-blend-radius").addEventListener("input", () => {
    element<HTMLOutputElement>("biome-blend-value").value = input("biome-blend-radius").value;
});
input("biome-blend-radius").addEventListener("change", () => {
    const radius = input("biome-blend-radius").valueAsNumber;
    runChange(async () => {
        await world.setBiomeBlendRadius(radius);
        await updateWorld(true);
    }, "Updating biome blending…");
});
input("render-entities").addEventListener("change", () => runChange(() => select("dimension").disabled
    ? replaceSource(active!) : openDimension(select("dimension").value, true)));
element("apply-version").addEventListener("click", () => runChange(async () => {
    const version = input("asset-version").value.trim();
    if (!/^[a-zA-Z0-9_.-]+$/.test(version)) throw new Error("Enter a Minecraft version such as 1.21.11.");
    await replaceSource(active!, undefined, version);
}));
function navigate(x: number, z: number, y: number): void {
    try { moveTo(x, z, y); void updateWorld(true); }
    catch (error) { fail(error); }
}
element("jump").addEventListener("click", () => navigate(input("chunk-x").valueAsNumber, input("chunk-z").valueAsNumber, input("block-y").valueAsNumber));
document.querySelectorAll<HTMLButtonElement>("[data-step-x], [data-step-z]").forEach(button => button.addEventListener("click", () => {
    const center = viewCenter();
    navigate(Math.floor(center.x / 256) + Number(button.dataset.stepX ?? 0),
        Math.floor(center.z / 256) + Number(button.dataset.stepZ ?? 0), Math.round(center.y / 16));
}));
select("camera-mode").addEventListener("change", () => {
    cancelGesture();
    const mode = select("camera-mode").value as "orbit" | "fly";
    renderer.setControlsMode(mode);
    element("fly-note").hidden = mode !== "fly";
    if (renderer.orbitControls) renderer.orbitControls.screenSpacePanning = false;
    void updateWorld(true);
});
input("follow").addEventListener("change", () => { if (input("follow").checked) void updateWorld(true); });
retry.addEventListener("click", () => retryAction?.());
element("panel-toggle").addEventListener("click", () => {
    const hidden = document.body.classList.toggle("controls-hidden");
    element("panel-toggle").textContent = hidden ? "Show controls" : "Hide controls";
    element("panel-toggle").setAttribute("aria-expanded", String(!hidden));
});
const resize = new ResizeObserver(() => renderer.resize(viewport.clientWidth, viewport.clientHeight));
resize.observe(viewport);
const stopFrame = renderer.onFrame(({ time }) => {
    if (!switching && input("follow").checked) void updateWorld();
    if (time - lastStats > .25) { updateStats(); lastStats = time; }
});
async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    cancelGesture();
    clearSelection();
    element("pick-crosshair").hidden = true;
    canvas.removeEventListener("pointerdown", pointerDown, true);
    canvas.removeEventListener("pointermove", pointerMove, true);
    canvas.removeEventListener("pointerup", pointerUp, true);
    canvas.removeEventListener("pointercancel", cancelGesture);
    canvas.removeEventListener("lostpointercapture", cancelGesture);
    document.removeEventListener("pointerlockchange", pointerLockChanged);
    window.removeEventListener("blur", cancelGesture);
    selectionOutline.removeFromParent();
    selectionOutline.dispose();
    stopFrame();
    resize.disconnect();
    renderer.stop();
    await changeQueue;
    await streamer?.dispose();
    active?.clearCache?.();
    await world.clear();
    renderer.dispose();
}
window.addEventListener("pagehide", event => { if (!event.persisted) void dispose().catch(console.error); });
Object.assign(window, { worldDemo: { renderer, get world() { return world; }, get streamer() { return streamer; }, dispose } });
input("asset-version").value = AssetLoader.version;
renderer.start();
runChange(() => replaceSource(sample, { x: 0, z: 0, y: 5 }));
