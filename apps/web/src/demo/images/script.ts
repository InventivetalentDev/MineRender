import { dispose, outputs, run as measure, verify as check, type Preview, type RunOptions } from "./benchmark";
import { stages } from "./timing";

const form = document.querySelector<HTMLFormElement>("#image-benchmark")!;
const status = document.querySelector("#status")!;
const summary = document.querySelector("#summary")!;
const table = document.querySelector<HTMLTableElement>("table")!;
const gallery = document.querySelector("#images")!;
const raw = document.querySelector<HTMLTextAreaElement>("#results")!;
const buttons = document.querySelectorAll<HTMLButtonElement>("button");
const defaults: RunOptions = { content: "icons", count: 24, source: "vanilla", cache: "cold", loads: 1,
    reader: "queue", output: "toDataURL", keepPrograms: false };
type Result = Awaited<ReturnType<typeof measure>> & { minTotalMs?: number; maxTotalMs?: number };
const results: Result[] = [];
let busy = false;

function show(images: Preview[]) {
    for (const image of gallery.querySelectorAll("img")) URL.revokeObjectURL(image.src);
    gallery.replaceChildren(...images.map(({ id, url }) => {
        const image = new Image();
        image.src = url;
        image.alt = id;
        return image;
    }));
}

function describe(options: RunOptions) {
    return `${options.count} ${options.content}, ${options.source}, ${options.cache}, ${options.loads} loads, ${options.reader}, ${options.output}, keep programs ${options.keepPrograms ? "on" : "off"}`;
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
const readers = ["queue", "direct"] as const;
const sets: Record<string, Partial<RunOptions>[]> = {
    split: [...counts.flatMap(count => (["vanilla", "pack"] as const).flatMap(source => caches.map(cache => ({ count, source, cache })))),
        ...(["cold", "memory"] as const).map(cache => ({ content: "tooltips" as const, count: 8, cache }))],
    reader: counts.flatMap(count => readers.flatMap(reader => [1, 8].map(loads => ({ count, source: "pack", reader, loads })))),
    programs: [false, true].map(keepPrograms => ({ count: 200, cache: "memory", keepPrograms })),
    outputs: outputs.map(output => ({ count: 200, cache: "memory", output })),
    loads: [1, 4, 8, 16].flatMap(loads => readers.map(reader => ({ count: 200, source: "pack", reader, loads }))),
    memory: [{ count: 500 }, { content: "skins", count: 500 }]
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

const run = (options: RunOptions) => execute(async () => {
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
        const next = outputs[outputs.indexOf(options.output) + 1];
        status.textContent = `Checking ${options.output}. Next: ${next ?? "none"}.`;
        return record(await measure(options, show, inspect));
    });
    const { failed, blank, mismatches } = result;
    summary.textContent = failed.length || blank.length || mismatches.length
        ? `FAIL: ${failed.length} failed, ${blank.length} blank, ${mismatches.length} pixel mismatches.`
        : "PASS: All four output modes match pixel for pixel.";
    return result;
});

form.addEventListener("submit", event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    void run({ ...data, count: Number(data.count), loads: Number(data.loads), keepPrograms: data.keepPrograms === "on" } as RunOptions).catch(() => {});
});
for (const button of buttons) {
    if (button.dataset.set) button.addEventListener("click", () => { void runSet(button.dataset.set!).catch(() => {}); });
}
document.querySelector("#verify")!.addEventListener("click", () => { void verify().catch(() => {}); });
Object.assign(window, { imageBenchmark: { run, runSet, verify, results } });
window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    show([]);
    dispose();
});
