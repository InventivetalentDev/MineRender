import test from "ava";
import { gzipSync } from "node:zlib";
import { comp, int, writeUncompressed } from "prismarine-nbt";
import type { NBT } from "prismarine-nbt";
import { NBTHelper } from "../src/nbt/NBTHelper";

const bytes = (...parts: (number | string | number[])[]) => Uint8Array.from(parts.flatMap(part => typeof part === "string" ? [...Buffer.from(part)] : part));
/** A big-endian root compound around already encoded child tags. */
const root = (...children: number[]) => bytes(10, 0, 0, children, 0);

for (const format of ["big", "little", "littleVarint"] as const) {
    test(`NBT reading decodes every tag type (${format})`, async t => {
        const expected = {
            byte: { type: "byte", value: -128 },
            short: { type: "short", value: -32768 },
            int: { type: "int", value: -2147483648 },
            long: { type: "long", value: [-1, 5] },
            float: { type: "float", value: 0.5 },
            double: { type: "double", value: -1.1 },
            string: { type: "string", value: "§ é 漢" },
            byteArray: { type: "byteArray", value: [-128, 0, 127] },
            intArray: { type: "intArray", value: [-2147483648, 2147483647] },
            longArray: { type: "longArray", value: [[-1, 2], [3, -4]] },
            empty: { type: "list", value: { type: "end", value: [] } },
            lists: { type: "list", value: { type: "list", value: [{ type: "string", value: ["a"] }] } },
            compounds: { type: "list", value: { type: "compound", value: [{ nested: { type: "int", value: 1 } }, {}] } }
        };
        // prismarine-nbt writes varint longs only from a bigint: -1 * 2 ** 32 + 5.
        const source = { ...expected, long: { type: "long", value: -4294967291n } };
        const raw = writeUncompressed({ type: "compound", name: "root", value: source } as unknown as NBT, format);
        for (const requested of [format, undefined]) {
            const result = await NBTHelper.fromBuffer(raw, requested);
            t.is(result.name, "root");
            t.is(result.format, format);
            t.is(result.metadata!.size, raw.length);
            t.deepEqual(result.value as unknown, expected);
        }
    });
}

test("NBT format detection rejects a wrong format that reads binary data as a tag name", async t => {
    // With these lengths, "big" reads the first document and "little" reads the second as a 256-character name and nothing else.
    for (const [format, length] of [["little", 247], ["littleVarint", 248]] as const) {
        const value = { a: { type: "byte", value: 5 }, b: { type: "byteArray", value: Array(length).fill(0) } };
        const raw = writeUncompressed({ type: "compound", name: "", value } as unknown as NBT, format);
        const result = await NBTHelper.fromBuffer(raw);
        t.is(result.format, format);
        t.is(result.metadata!.size, raw.length);
        t.deepEqual(result.value as unknown, value);
    }
});

test("NBT strings accept Java's modified UTF-8 and standard UTF-8", async t => {
    const decode = async (...text: number[]) => (await NBTHelper.fromBuffer(root(8, 0, 1, 97, 0, text.length, ...text), "big")).value.a!.value;
    t.is(await decode(0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80), "😀");
    t.is(await decode(0xf0, 0x9f, 0x98, 0x80), "😀");
    t.is(await decode(97, 0xc0, 0x80, 98), "a\0b");
    t.deepEqual(Object.keys((await NBTHelper.fromBuffer(root(1, 0, 3, 97, 0xc0, 0x80, 5), "big")).value), ["a\0"]);
    // Malformed bytes do not consume the characters after them.
    t.is(await decode(0xa7, 97, 0xe9, 98), "�a�b");
    t.is(await decode(97, 0xe6, 0xbc), "a�");
});

test("NBT reading skips Bedrock's level.dat header", async t => {
    const raw = writeUncompressed(comp({ a: int(7) }) as unknown as NBT, "little");
    const result = await NBTHelper.fromBuffer(bytes(10, 0, 0, 0, raw.length, 0, 0, 0, [...raw]));
    t.is(result.format, "little");
    t.is(result.metadata!.size, raw.length);
    t.is(result.value.a!.value, 7);
});

test("NBT reading rejects malformed data", async t => {
    const malformed: [string, Uint8Array, RegExp][] = [
        ["truncated payload", root(3, 0, 1, 97, 0).subarray(0, 8), /Unexpected end of NBT data/],
        ["missing end tag", root(1, 0, 1, 97, 5).subarray(0, 8), /Unexpected end of NBT data/],
        ["unknown tag type", root(13, 0, 1, 97), /Invalid NBT tag type 13/],
        ["negative array length", root(7, 0, 1, 97, 255, 255, 255, 255), /Invalid NBT length -1/],
        ["array length beyond the data", root(12, 0, 1, 97, 127, 255, 255, 255), /Invalid NBT length 2147483647/],
        ["list without an element type", root(9, 0, 1, 97, 0, 0, 0, 0, 1), /without an element type/],
        ["zero byte in a tag name", root(1, 0, 1, 0, 5), /Zero byte in NBT tag name at byte 6/],
        ["root that is not a compound", bytes(1, 0, 0, 5), /root must be a compound, not byte/]
    ];
    for (const [label, data, message] of malformed) {
        await t.throwsAsync(NBTHelper.fromBuffer(data, "big"), { message }, label);
    }
    await t.throwsAsync(NBTHelper.fromBuffer(bytes([...root(1, 0, 1, 97, 5)], 99)), { message: /Unexpected data after NBT root/ });
    await t.throwsAsync(NBTHelper.fromBuffer(gzipSync(root()).subarray(0, 12)), { message: /Invalid gzip data/ });
    await t.throwsAsync(NBTHelper.fromBuffer(root(), "java" as never), { message: /Unrecognized NBT format: java/ });
});
