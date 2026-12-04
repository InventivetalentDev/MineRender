import { dispose, examples, hover as measureHover, methods, outputs, run as measure, verify as check, type Preview, type RunOptions } from "./benchmark";
import { stages } from "./timing";

const form = document.querySelector<HTMLFormElement>("#image-benchmark")!;
const methodSelect = form.querySelector<HTMLSelectElement>('[name="method"]')!;
const manualControls = form.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[name="loads"], [name="output"], [name="keepPrograms"]');
const status = document.querySelector("#status")!;
const summary = document.querySelector("#summary")!;
const table = document.querySelector<HTMLTableElement>("table")!;
const gallery = document.querySelector("#images")!;
const raw = document.querySelector<HTMLTextAreaElement>("#results")!;
const buttons = document.querySelectorAll<HTMLButtonElement>("button");
const defaults: RunOptions = { method: "manual", content: "icons", count: 24, source: "vanilla", cache: "cold", loads: 1,
    output: "toDataURL", keepPrograms: false };
type Result = Awaited<ReturnType<typeof measure>> & { minTotalMs?: number; maxTotalMs?: number };
const results: Result[] = [];
let busy = false;

function show(images: Preview[], captioned = false) {
    for (const image of gallery.querySelectorAll("img")) URL.revokeObjectURL(image.src);
    gallery.replaceChildren(...images.map(({ id, url }) => {
        const image = new Image();
        image.src = url;
        image.alt = id;
        if (!captioned) return image;
        const figure = document.createElement("figure"), caption = document.createElement("figcaption");
        caption.textContent = id;
        figure.append(image, caption);
        return figure;
    }));
}

function describe(options: RunOptions) {
    const method = options.method === "ImageRenderer" ? options.method
        : `manual, ${options.loads} loads, ${options.output}, keep programs ${options.keepPrograms ? "on" : "off"}`;
    return `${options.count} ${options.content}, ${options.source}, ${options.cache}, ${method}`;
}

function record(result: Result) {
    results.push(result);
    const { options, totalMs, longTasks, programsLinked, failed, blank } = result;
    const values = [describe(options), totalMs.toFixed(2), (totalMs / options.count).toFixed(2), longTasks.longestMs.toFixed(2),
        ...stages.map(stage => result.stages[stage]?.busyMs.toFixed(2) ?? "-"), programsLinked, failed.length, blank.length];
    const row = table.tBodies[0].insertRow();
    for (const value of values) row.insertCell().textContent = String(value);
    raw.value = JSON.stringify(results, null, 2);
    return result;
}

const counts = [24, 200];
const caches = ["cold", "stored", "memory"] as const;
const sets: Record<string, Partial<RunOptions>[]> = {
    split: [...counts.flatMap(count => (["vanilla", "pack"] as const).flatMap(source => caches.map(cache => ({ count, source, cache })))),
        ...(["cold", "memory"] as const).map(cache => ({ content: "tooltips" as const, count: 8, cache }))],
    programs: [false, true].map(keepPrograms => ({ count: 200, cache: "memory", keepPrograms })),
    outputs: outputs.map(output => ({ count: 200, cache: "memory", output })),
    loads: [1, 4, 8, 16].map(loads => ({ count: 200, source: "pack", loads })),
    memory: [{ count: 500 }, { content: "skins", count: 500 }],
    methods: methods.flatMap(method => counts.flatMap(count => (["cold", "memory"] as const)
        .map(cache => ({ method, count, cache, source: "pack", loads: 8, output: "toBlob" }))))
};

async function execute<T>(action: () => Promise<T>) {
    if (busy) throw new Error("An image benchmark is already running");
    busy = true;
    buttons.forEach(button => { button.disabled = true; });
    summary.textContent = "";
    try {
        const result = await action();
        status.textContent = "Finished.";
        return result;
    } catch (error) {
        status.textContent = error instanceof Error ? error.message : String(error);
        throw error;
    } finally {
        busy = false;
        buttons.forEach(button => { button.disabled = false; });
    }
}

const run = (requested: Omit<RunOptions, "method"> & Partial<Pick<RunOptions, "method">>) => execute(async () => {
    const options = { ...defaults, ...requested };
    status.textContent = `Running ${describe(options)}. Next: none.`;
    return record(await measure({ ...options }, show));
});
const runSet = (name: string, { repeats = name === "memory" ? 1 : 3 } = {}) => execute(async () => {
    if (!Object.prototype.hasOwnProperty.call(sets, name)) throw new Error(`Unknown measurement set ${name}`);
    if (!Number.isSafeInteger(repeats) || repeats < 1) throw new Error("Repeats must be a positive integer");
    const scenarios = sets[name].map(options => ({ ...defaults, ...options }));
    const medians: Result[] = [];
    for (const [index, options] of scenarios.entries()) {
        const runs: Result[] = [];
        for (let repeat = 1; repeat <= repeats; repeat++) {
            const next = repeat < repeats ? options : scenarios[index + 1];
            status.textContent = `Running ${describe(options)} (${repeat}/${repeats}). Next: ${next ? describe(next) : "none"}.`;
            runs.push(await measure(options, show));
        }
        runs.sort((a, b) => a.totalMs - b.totalMs);
        medians.push(record({ ...runs[Math.floor(runs.length / 2)], minTotalMs: runs[0].totalMs, maxTotalMs: runs[runs.length - 1].totalMs }));
    }
    return medians;
});
const verify = () => execute(async () => {
    const result = await check(async (options, inspect) => {
        const output = options.method === "ImageRenderer" ? options.method : options.output;
        const targets = [...outputs, "ImageRenderer"];
        status.textContent = `Checking ${output}. Next: ${targets[targets.indexOf(output) + 1] ?? "none"}.`;
        return record(await measure(options, show, inspect));
    });
    const { failed, blank, mismatches } = result;
    summary.textContent = failed.length || blank.length || mismatches.length
        ? `FAIL: ${failed.length} failed, ${blank.length} blank, ${mismatches.length} pixel mismatches.`
        : "PASS: All outputs match pixel for pixel.";
    return result;
});

const hover = ({ repeats = 15 } = {}) => execute(async () => {
    const report = [];
    for (const fontLoaded of [false, true]) {
        const runs: Awaited<ReturnType<typeof measureHover>>[] = [];
        for (let repeat = 1; repeat <= repeats; repeat++) {
            status.textContent = `Requesting a tooltip ${fontLoaded ? "with a loaded font" : "that loads its font"} (${repeat}/${repeats}).`;
            runs.push(await measureHover(fontLoaded));
        }
        const median = (key: keyof typeof runs[number]) => runs.map(run => run[key]).sort((a, b) => a - b)[Math.floor(repeats / 2)];
        report.push({ fontLoaded, tooltipMs: median("tooltipMs"), iconsFinished: median("iconsFinished"), totalMs: median("totalMs"), runs });
    }
    summary.textContent = report.map(({ fontLoaded, tooltipMs, iconsFinished, totalMs }) =>
        `Tooltip ${fontLoaded ? "with a loaded font" : "that loads its font"}: ${tooltipMs.toFixed(1)} ms, `
        + `${iconsFinished} icons finished by then, all 24 after ${totalMs.toFixed(1)} ms.`).join(" ");
    return report;
});

function updateMethodControls() {
    manualControls.forEach(control => { control.disabled = methodSelect.value === "ImageRenderer"; });
}
methodSelect.addEventListener("change", updateMethodControls);
updateMethodControls();
form.addEventListener("submit", event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    void run({ ...data, count: Number(data.count), loads: Number(data.loads ?? defaults.loads),
        keepPrograms: data.keepPrograms === "on" } as RunOptions).catch(() => {});
});
for (const button of buttons) {
    if (button.dataset.set) button.addEventListener("click", () => { void runSet(button.dataset.set!).catch(() => {}); });
}
document.querySelector("#verify")!.addEventListener("click", () => { void verify().catch(() => {}); });
document.querySelector("#hover")!.addEventListener("click", () => { void hover().catch(() => {}); });
document.querySelector("#examples")!.addEventListener("click", () => {
    void execute(async () => {
        status.textContent = "Rendering examples.";
        show(await examples(), true);
    }).catch(() => {});
});
Object.assign(window, { imageBenchmark: { run, runSet, verify, hover, results } });
window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    show([]);
    dispose();
});
