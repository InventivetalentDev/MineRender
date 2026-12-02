import { MineRenderError } from "../../error/MineRenderError";
import type { NBT, NBTFormat, NBTPayloads, NBTTag, NBTTagType } from "../NBT";

// Tag IDs are indices into this list.
const TAG_TYPES = ["end", "byte", "short", "int", "long", "float", "double", "byteArray", "string", "list", "compound", "intArray", "longArray"] as const;

/** Reads uncompressed NBT. `offset` is the position after the last value read. */
export class NBTReader {

    private readonly view: DataView;
    private readonly littleEndian: boolean;
    private readonly varint: boolean;

    constructor(private readonly bytes: Uint8Array, format: NBTFormat, public offset = 0) {
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.littleEndian = format !== "big";
        this.varint = format === "littleVarint";
    }

    public readRoot(): NBT {
        const type = this.readType();
        if (type !== "compound") throw new MineRenderError(`NBT root must be a compound, not ${type}`);
        return { type, name: this.readString(true), value: this.readCompound() };
    }

    private readType(): NBTTagType | "end" {
        const start = this.take(1);
        const type = TAG_TYPES[this.bytes[start]];
        if (!type) throw new MineRenderError(`Invalid NBT tag type ${this.bytes[start]} at byte ${start}`);
        return type;
    }

    private readPayload(type: NBTTagType): NBTPayloads[NBTTagType] {
        switch (type) {
            case "byte": return this.view.getInt8(this.take(1));
            case "short": return this.view.getInt16(this.take(2), this.littleEndian);
            case "int": return this.readInt();
            case "long": return this.readLong();
            case "float": return this.view.getFloat32(this.take(4), this.littleEndian);
            case "double": return this.view.getFloat64(this.take(8), this.littleEndian);
            case "string": return this.readString();
            case "list": return this.readList();
            case "compound": return this.readCompound();
            // Chunks consist mostly of arrays, so these loops avoid Array.from and a callback per element.
            case "byteArray": {
                const length = this.readLength(1), start = this.take(length), values: number[] = [];
                for (let i = 0; i < length; i++) values.push(this.bytes[start + i] << 24 >> 24);
                return values;
            }
            case "intArray": {
                const length = this.readLength(4), start = this.take(length * 4), values: number[] = [];
                for (let i = 0; i < length; i++) values.push(this.view.getInt32(start + i * 4, this.littleEndian));
                return values;
            }
            case "longArray": {
                const length = this.readLength(8), values: [number, number][] = [];
                for (let i = 0; i < length; i++) values.push(this.readFixedLong());
                return values;
            }
        }
    }

    private readList(): NBTPayloads["list"] {
        const type = this.readType();
        const length = this.readLength(1), value: NBTPayloads[NBTTagType][] = [];
        if (type === "end") {
            if (length > 0) throw new MineRenderError(`NBT list without an element type at byte ${this.offset}`);
            return { type, value };
        }
        for (let i = 0; i < length; i++) value.push(this.readPayload(type));
        return { type, value };
    }

    private readCompound(): NBTPayloads["compound"] {
        const value: NBTPayloads["compound"] = {};
        for (let type = this.readType(); type !== "end"; type = this.readType()) {
            value[this.readString(true)] = { type, value: this.readPayload(type) } as NBTTag;
        }
        return value;
    }

    private readInt(): number {
        return this.varint ? Number(this.readZigzag(32)) : this.view.getInt32(this.take(4), this.littleEndian);
    }

    private readLong(): [number, number] {
        if (!this.varint) return this.readFixedLong();
        const value = this.readZigzag(64);
        return [Number(value >> 32n), Number(BigInt.asIntN(32, value))];
    }

    private readFixedLong(): [number, number] {
        const start = this.take(8);
        const first = this.view.getInt32(start, this.littleEndian), second = this.view.getInt32(start + 4, this.littleEndian);
        return this.littleEndian ? [second, first] : [first, second];
    }

    private readZigzag(bits: 32 | 64): bigint {
        const value = this.readVarint(bits);
        return (value >> 1n) ^ -(value & 1n);
    }

    private readVarint(bits: 32 | 64): bigint {
        let value = 0n;
        for (let shift = 0; shift < bits; shift += 7) {
            const byte = this.bytes[this.take(1)];
            value |= BigInt(byte & 127) << BigInt(shift);
            if (byte < 128) return BigInt.asUintN(bits, value);
        }
        throw new MineRenderError(`NBT varint exceeds ${bits} bits at byte ${this.offset}`);
    }

    /** Rejects lengths that cannot fit in the remaining bytes before reading any elements. */
    private readLength(elementSize: number): number {
        const length = this.readInt();
        if (length < 0 || length * elementSize > this.bytes.length - this.offset) {
            throw new MineRenderError(`Invalid NBT length ${length} at byte ${this.offset}`);
        }
        return length;
    }

    /**
     * Java Edition writes "modified UTF-8": NUL as two bytes and each surrogate half as three. Bedrock Edition
     * writes standard UTF-8. Decoding surrogates separately joins them into the same string, so this reads both.
     * A zero byte in a tag name means that the data has another format, whose lengths were misread.
     */
    private readString(isName = false): string {
        const length = this.varint ? Number(this.readVarint(32)) : this.view.getUint16(this.take(2), this.littleEndian);
        let position = this.take(length), text = "";
        while (position < this.offset) {
            const lead = this.bytes[position++];
            if (lead === 0 && isName) throw new MineRenderError(`Zero byte in NBT tag name at byte ${position - 1}`);
            if (lead < 0x80) {
                text += String.fromCharCode(lead);
                continue;
            }
            let remaining = lead >= 0xf0 ? 3 : lead >= 0xe0 ? 2 : lead >= 0xc0 ? 1 : 0;
            let code = remaining ? lead & (0x3f >> remaining) : Infinity;
            while (remaining > 0 && position < this.offset && (this.bytes[position] & 0xc0) === 0x80) {
                code = code << 6 | this.bytes[position++] & 0x3f;
                remaining--;
            }
            text += remaining || code > 0x10ffff ? "�" : String.fromCodePoint(code);
        }
        return text;
    }

    private take(length: number): number {
        const start = this.offset;
        if (length > this.bytes.length - start) throw new MineRenderError(`Unexpected end of NBT data at byte ${start}`);
        this.offset = start + length;
        return start;
    }

}
