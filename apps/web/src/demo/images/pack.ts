import { BlobReader, BlobWriter, TextReader, ZipWriter } from "@zip.js/zip.js";
import { ArchiveAssetSource, AssetLoadError, BrowserArchiveProxy, type AssetKey,
    type MinecraftAsset, type RequestConfig, type ResponseParser } from "minerender";
import { timeAsync } from "./timing";

export function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
    return new Promise((resolve, reject) => {
        canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Could not encode the canvas")));
    });
}

class DirectSource extends ArchiveAssetSource {
    protected async load<T extends MinecraftAsset>(key: AssetKey, parser: ResponseParser<T>) {
        const path = this.assetBasePath(key) + key.getFullPath() + key.extension;
        try {
            const entry = await this.getEntry(path);
            if (!entry) return undefined;
            const blob = await entry.getData();
            const request: RequestConfig = { url: "" };
            parser.config(request);
            const data = request.responseType === "arraybuffer" ? await blob.arrayBuffer() : JSON.parse(await blob.text());
            return await parser.parse({ data, url: "", status: 200, statusText: "OK", headers: new Headers() });
        } catch (cause) {
            throw new AssetLoadError(this, key, path, cause);
        }
    }
}

let archive: Promise<Blob> | undefined;
async function makePack(ids: readonly string[]) {
    const zip = new ZipWriter(new BlobWriter());
    const json = (path: string, value: unknown) => zip.add(path, new TextReader(JSON.stringify(value)));
    await json("pack.mcmeta", { pack: { pack_format: 75, description: "Image benchmark fixtures" } });
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const context = canvas.getContext("2d")!;
    for (const id of ids) {
        const model = `minecraft:item/${id}`, base = "assets/minecraft";
        await json(`${base}/items/${id}.json`, { model: { type: "minecraft:model", model } });
        await json(`${base}/models/item/${id}.json`, { parent: "minecraft:item/generated", textures: { layer0: model } });
        const hue = [...id].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 360, 0);
        context.fillStyle = `hsl(${hue} 75% 55%)`;
        context.fillRect(0, 0, 32, 32);
        await zip.add(`${base}/textures/item/${id}.png`, new BlobReader(await canvasBlob(canvas)));
    }
    for (let i = 0; i < 4000; i++) await json(`assets/benchmark/models/${i}.json`, {});
    return zip.close();
}

export async function packSource(ids: readonly string[], reader: "queue" | "direct") {
    archive ??= makePack(ids).catch(error => { archive = undefined; throw error; });
    const proxy = new BrowserArchiveProxy(await archive, "image-benchmark-v1");
    return new (reader === "direct" ? DirectSource : ArchiveAssetSource)({
        id: proxy.id,
        async getEntries() {
            return (await proxy.getEntries()).map(entry => ({
                ...entry, getData() { return timeAsync("zip", () => entry.getData()); }
            }));
        }
    });
}
