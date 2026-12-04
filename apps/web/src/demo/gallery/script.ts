import { AssetLoader, BlockStates, Entities, GuiHelper, ImageRenderer, Models, type ImageContent, type ImageOptions } from "minerender";

interface Entry { id: string; content: ImageContent; options: ImageOptions; href: string }
interface Cell { entry: Entry; link: HTMLAnchorElement; abort?: AbortController; url?: string; settled?: boolean }

const images = new ImageRenderer();
const gallery = document.getElementById("gallery")!;
const status = document.getElementById("status")!;
const kind = document.getElementById("kind") as HTMLSelectElement;
const filter = document.getElementById("filter") as HTMLInputElement;
const tooltip = document.getElementById("tooltip") as HTMLImageElement;
/** Image width and height; twice the displayed size for high-density screens. */
const SIZE = 128;

/** Blocks that are invisible in the game, and blocks whose special renderers MineRender does not support in a world. */
const HIDDEN_BLOCKS = /^(air|cave_air|void_air|barrier|light|moving_piston|structure_void|end_portal|end_gateway|.*copper_golem_statue)$/;
/** Models that need a chosen texture, or have no main layer to draw by default. */
const HIDDEN_ENTITIES = /(_armor|_harness)(_baby)?$|^(player|player_slim|shield|zombie_nautilus_coral|copper_golem_(running|sitting|star)|boat|conduit|camel_husk(_baby)?)$/;

const title = (id: string) => id.replace(/^.*\//, "").replace(/_/g, " ").replace(/\b[a-z]/g, letter => letter.toUpperCase());
/** Opens a playground with its own defaults and the given content. */
const playground = (page: string, content: object) =>
    `../${page}/#config=${encodeURIComponent(JSON.stringify({ schema: 1, demo: `/demo/${page}`, content }))}`;

async function ids(list: Promise<string[]>, hidden = /^air$/): Promise<string[]> {
    return [...new Set((await list).map(file => file.replace(/\.json$/, "")))].filter(id => !id.startsWith("_") && !hidden.test(id)).sort();
}

const kinds: Record<string, () => Promise<Entry[]>> = {
    items: async () => (await ids(Models.getItemList())).map(id => ({
        id, content: [{ item: `minecraft:item/${id}`, size: [16, 16] }], options: { size: [SIZE, SIZE], frame: [0, 0, 16, 16] },
        href: playground("item", { item: `minecraft:${id}` })
    })),
    blocks: async () => (await ids(BlockStates.getList(), HIDDEN_BLOCKS)).map(id => ({
        id, content: { type: "block", asset: `minecraft:${id}` }, options: { size: [SIZE, SIZE] }, href: playground("block", { block: `minecraft:${id}` })
    })),
    entities: async () => (await ids(Entities.getEntityList(), HIDDEN_ENTITIES)).map(id => ({
        id, content: { type: "entity", asset: `minecraft:${id}` }, options: { size: [SIZE, SIZE] }, href: playground("entity", { entity: id })
    })),
    players: async () => ["steve", "alex", "ari", "efe", "kai", "makena", "noor", "sunny", "zuri"].flatMap(name => ["wide", "slim"].map(model => {
        const skin = `${AssetLoader.ROOT}/assets/minecraft/textures/entity/player/${model}/${name}.png`;
        return { id: `${name}_${model}`, content: { type: "skin", skin } as const, options: { size: [SIZE, SIZE] as const }, href: playground("skin", { skin }) };
    }))
};

let cells = new Map<Element, Cell>();
let observed = false;
let generation = 0;
let tooltipAbort: AbortController | undefined;

function report(): void {
    const all = [...cells.values()], waiting = all.filter(cell => cell.abort).length;
    const shown = all.filter(cell => !cell.link.hidden).length;
    status.textContent = waiting || !observed ? `Loading ${waiting || ""} pictures…`
        : `Ready · ${shown.toLocaleString()} shown · ${all.filter(cell => cell.url).length.toLocaleString()} rendered`;
}

async function render(cell: Cell): Promise<void> {
    const abort = cell.abort = new AbortController();
    try {
        const { blob } = await images.render(cell.entry.content, { ...cell.entry.options, signal: abort.signal });
        if (abort.signal.aborted) return;
        const image = new Image();
        image.alt = "";
        image.src = cell.url = URL.createObjectURL(blob);
        cell.link.replaceChildren(image);
        cell.settled = true;
    } catch (error) {
        if (abort.signal.aborted) return;
        console.warn(`No picture for ${cell.entry.id}:`, error);
        cell.link.textContent = "No picture";
        cell.settled = true;
    } finally {
        if (cell.abort === abort) cell.abort = undefined;
        if (cells.get(cell.link) === cell) report();
    }
}

const observer = new IntersectionObserver(entries => {
    observed = true;
    for (const { target, isIntersecting } of entries) {
        const cell = cells.get(target);
        if (!cell || cell.settled) continue;
        if (!isIntersecting) {
            cell.abort?.abort();
            cell.abort = undefined;
        } else if (!cell.abort) void render(cell);
    }
    report();
}, { rootMargin: "200px" });

function clear(): void {
    observer.disconnect();
    observed = false;
    hideTooltip();
    for (const cell of cells.values()) {
        cell.abort?.abort();
        if (cell.url) URL.revokeObjectURL(cell.url);
    }
    cells = new Map();
    gallery.replaceChildren();
}

async function show(): Promise<void> {
    const current = ++generation;
    clear();
    status.classList.remove("error");
    status.textContent = "Loading list…";
    try {
        const entries = await kinds[kind.value]();
        if (current !== generation) return;
        for (const entry of entries) {
            const link = document.createElement("a");
            link.href = entry.href;
            link.setAttribute("aria-label", title(entry.id));
            cells.set(link, { entry, link });
        }
        gallery.replaceChildren(...cells.keys());
        applyFilter();
        for (const link of cells.keys()) observer.observe(link);
    } catch (error) {
        if (current !== generation) return;
        status.classList.add("error");
        status.textContent = `Could not load the list: ${error instanceof Error ? error.message : error}`;
    }
}

function applyFilter(): void {
    const words = filter.value.toLowerCase().split(/[\s_]+/).filter(Boolean);
    for (const { entry, link } of cells.values()) link.hidden = !words.every(word => entry.id.includes(word));
    report();
}

function hideTooltip(): void {
    tooltipAbort?.abort();
    tooltipAbort = undefined;
    if (tooltip.src) URL.revokeObjectURL(tooltip.src);
    tooltip.removeAttribute("src");
    tooltip.hidden = true;
}

async function showTooltip(cell: Cell): Promise<void> {
    hideTooltip();
    const { signal } = tooltipAbort = new AbortController();
    const density = Math.ceil(devicePixelRatio);
    try {
        const layers = await GuiHelper.tooltip([title(cell.entry.id), [{ text: `minecraft:${cell.entry.id}`, color: 0x555555 }]]);
        const { blob, width, height } = await images.render(layers, { scale: 2 * density, priority: 10, signal });
        if (signal.aborted) return;
        tooltip.src = URL.createObjectURL(blob);
        tooltip.style.height = `${height / density}px`;
        const anchor = cell.link.getBoundingClientRect(), shownWidth = width / density, shownHeight = height / density;
        const left = Math.max(8, Math.min(anchor.left + anchor.width / 2 - shownWidth / 2, document.documentElement.clientWidth - shownWidth - 8));
        const top = anchor.top - shownHeight - 4 >= 0 ? anchor.top - shownHeight - 4 : anchor.bottom + 4;
        tooltip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
        tooltip.hidden = false;
    } catch (error) {
        if (!signal.aborted) console.warn("Could not render the tooltip:", error);
    }
}

const cellOf = (event: Event) => cells.get((event.target as Element).closest("a")!);
gallery.addEventListener("mouseover", event => {
    const cell = cellOf(event);
    if (cell && !cell.link.contains((event as MouseEvent).relatedTarget as Node | null)) void showTooltip(cell);
});
gallery.addEventListener("mouseout", event => {
    const cell = cellOf(event);
    if (cell && !cell.link.contains((event as MouseEvent).relatedTarget as Node | null)) hideTooltip();
});
gallery.addEventListener("focusin", event => {
    const cell = cellOf(event);
    if (cell?.link.matches(":focus-visible")) void showTooltip(cell);
});
gallery.addEventListener("focusout", hideTooltip);
window.addEventListener("scroll", hideTooltip, { passive: true });
kind.addEventListener("change", () => void show());
filter.addEventListener("input", applyFilter);
window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    clear();
    images.dispose();
});
void show();
