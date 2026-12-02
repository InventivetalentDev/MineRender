import { MineRenderError } from "../error/MineRenderError";
import { MinecraftAsset } from "../MinecraftAsset";
import { NBTReader } from "./_binary/NBTReader";
import type { NBT, NBTFormat } from "./NBT";

const FORMATS: readonly NBTFormat[] = ["big", "little", "littleVarint"];

/** Decodes Named Binary Tag (NBT) data for structure and world parsers. */
export class NBTHelper {

    /** Parses NBT bytes and preserves format and compression metadata. Omit `format` for automatic detection. */
    public static async fromBuffer(data: Uint8Array | ArrayBuffer, format?: NBTFormat): Promise<NBTAsset> {
        if (format && !FORMATS.includes(format)) throw new MineRenderError(`Unrecognized NBT format: ${format}`);
        let buffer = data instanceof Uint8Array ? data : new Uint8Array(data);
        let start = 0;
        // Bedrock's level.dat has an 8-byte header, a little-endian version and length, before the root tag.
        if (!format && buffer[1] === 0 && buffer[2] === 0 && buffer[3] === 0) {
            start = 8;
            format = "little";
        }
        const compression = buffer[0] === 0x1f && buffer[1] === 0x8b ? "gzip" : "none";
        if (compression === "gzip") {
            // Browsers reject Blob parts backed by shared or resizable memory, so copy the input.
            const stream = new Blob([new Uint8Array(buffer)]).stream().pipeThrough(new DecompressionStream("gzip"));
            try {
                buffer = new Uint8Array(await new Response(stream).arrayBuffer());
            } catch {
                throw new MineRenderError("Invalid gzip data: damaged, incomplete, or followed by other bytes");
            }
        }
        let firstError: unknown;
        for (const candidate of format ? [format] : FORMATS) {
            try {
                const reader = new NBTReader(buffer, candidate, start);
                const root = reader.readRoot();
                // Only another root compound may follow when detecting the format; anything else means a wrong guess.
                if (!format && reader.offset < buffer.length && buffer[reader.offset] !== 10) {
                    throw new MineRenderError(`Unexpected data after NBT root at byte ${reader.offset}`);
                }
                return Object.assign(root, { format: candidate, metadata: { buffer, size: reader.offset - start }, compression } as const);
            } catch (error) {
                firstError ??= error;
            }
        }
        throw firstError;
    }

}

/** Decoded NBT with the source format and parser metadata attached. */
export interface NBTAsset extends MinecraftAsset, NBT {
    format?: NBTFormat;
    metadata?: {
        /** Decompressed bytes. Uncompressed input is not copied. */
        buffer: Uint8Array;
        /** Length of the root tag in bytes. */
        size: number;
    };
    compression?: "gzip" | "none";
}
