import { BrowserCache, ImageLoader, ModelTextures, Requests, UVMapper, type RequestConfig } from "minerender";

export const stages = ["queueWait", "network", "blobFetch", "zip", "storedReads", "storedWrites",
    "imageDecode", "atlas", "shader", "draw", "encode", "encodeBlocking"] as const;
type Stage = typeof stages[number];
type Interval = [number, number];
type Pending = { start: number; fetched?: number };
let active: Timing | undefined;
let textureSettled: (() => void) | undefined;

export class Timing {
    private intervals = new Map<Stage, Interval[]>();
    readonly requests = { zip: 0, http: 0, http404: 0 };
    readonly pending = new Map<string, Pending[]>();
    programsLinked = 0;

    constructor(readonly loads: number) { active = this; }
    stop() { active = undefined; }

    add(stage: Stage, start: number, end = performance.now()) {
        if (active !== this) return;
        const intervals = this.intervals.get(stage) ?? [];
        intervals.push([start, end]);
        this.intervals.set(stage, intervals);
    }

    summarize() {
        return Object.fromEntries([...this.intervals].map(([stage, intervals]) => {
            let busyMs = 0, end = 0;
            for (const [start, stop] of intervals.sort((a, b) => a[0] - b[0])) {
                busyMs += Math.max(0, stop - Math.max(start, end));
                end = Math.max(end, stop);
            }
            return [stage, { calls: intervals.length, busyMs }];
        }));
    }
}

export function time<T>(stage: Stage, action: () => T): T {
    const sample = active;
    if (!sample) return action();
    const start = performance.now();
    try { return action(); }
    finally { sample.add(stage, start); }
}

export function timeAsync<T>(stage: Stage, action: () => Promise<T>): Promise<T> {
    const sample = active;
    if (!sample) return action();
    const start = performance.now();
    if (stage === "zip") sample.requests.zip++;
    return action().finally(() => sample.add(stage, start));
}

function measureAsync<F extends (...args: any[]) => Promise<unknown>>(method: F, stage: Stage): F {
    return function (this: unknown, ...args: Parameters<F>) {
        return timeAsync(stage, () => method.apply(this, args));
    } as F;
}

export function installTiming(gl: WebGLRenderingContext | WebGL2RenderingContext) {
    BrowserCache.prototype.get = measureAsync(BrowserCache.prototype.get, "storedReads");
    BrowserCache.prototype.put = measureAsync(BrowserCache.prototype.put, "storedWrites");
    ImageLoader.infoToCanvasData = measureAsync(ImageLoader.infoToCanvasData, "imageDecode");

    for (const name of ["get", "getMeta"] as const) {
        const original = ModelTextures[name];
        Object.assign(ModelTextures, { [name]: function (this: typeof ModelTextures, ...args: Parameters<typeof original>) {
            const settled = textureSettled;
            const result = original.apply(this, args);
            return settled ? result.finally(settled) : result;
        } });
    }
    const createAtlas = UVMapper.createAtlas;
    UVMapper.createAtlas = function (...args) {
        const sample = active;
        if (sample?.loads !== 1) return createAtlas.apply(this, args);
        // Texture and metadata loads start before createAtlas first yields.
        let last = performance.now();
        textureSettled = () => { last = performance.now(); };
        try { return createAtlas.apply(this, args).finally(() => sample.add("atlas", last)); }
        finally { textureSettled = undefined; }
    };

    for (const name of ["genericRequest", "mcAssetRequest"] as const) {
        const original = Requests[name];
        Requests[name] = function (request: RequestConfig) {
            const sample = active;
            if (!sample) return original.call(this, request);
            const entry: Pending = { start: performance.now() };
            const url = new URL(request.url, document.baseURI).href;
            const queue = sample.pending.get(url) ?? [];
            queue.push(entry);
            sample.pending.set(url, queue);
            return original.call(this, request).finally(() => {
                if (entry.fetched !== undefined && url.startsWith("blob:")) sample.add("blobFetch", entry.fetched);
                queue.splice(queue.indexOf(entry), 1);
                if (!queue.length) sample.pending.delete(url);
            });
        };
    }
    const fetch = window.fetch;
    window.fetch = function (input, init) {
        if (!(input instanceof Request) || !active) return fetch.call(this, input, init);
        const sample = active, queue = sample.pending.get(input.url);
        if (!queue?.length) return fetch.call(this, input, init);
        const entry = queue.find(entry => entry.fetched === undefined);
        if (entry) {
            entry.fetched = performance.now();
            sample.add("queueWait", entry.start, entry.fetched);
        }
        if (!/^https?:/.test(input.url)) return fetch.call(this, input, init);
        sample.requests.http++;
        // Each attempt ends with its response body, so waits between retries don't count.
        const start = performance.now(), end = () => sample.add("network", start);
        return fetch.call(this, input, init).then(response => {
            if (active === sample && response.status === 404) sample.requests.http404++;
            if (!response.ok) end();
            else for (const name of ["json", "arrayBuffer"] as const) {
                const read = response[name];
                Object.assign(response, { [name]: () => read.call(response).finally(end) });
            }
            return response;
        }, error => { end(); throw error; });
    };
    for (const name of ["compileShader", "linkProgram", "getProgramParameter", "getProgramInfoLog",
        "getShaderParameter", "getShaderInfoLog"] as const) {
        const original = gl[name] as (...args: unknown[]) => unknown;
        gl[name] = function (this: typeof gl, ...args: unknown[]) {
            if (name === "linkProgram" && active) active.programsLinked++;
            return time("shader", () => original.apply(this, args));
        };
    }
}
