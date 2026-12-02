/** Java Edition saves `big`. Bedrock Edition saves `little` and sends `littleVarint` over the network. */
export type NBTFormat = "big" | "little" | "littleVarint";

/** Decoded value of each tag type. */
export interface NBTPayloads {
    byte: number;
    short: number;
    int: number;
    /** Signed high and low 32-bit halves. */
    long: [number, number];
    float: number;
    double: number;
    byteArray: number[];
    string: string;
    /** Elements share one type and have no tags of their own. An empty list can have the type `end`. */
    list: { type: NBTTagType | "end"; value: NBTPayloads[NBTTagType][] };
    compound: Record<string, NBTTag | undefined>;
    intArray: number[];
    longArray: [number, number][];
}

export type NBTTagType = keyof NBTPayloads;

/** A decoded tag, or a union of all tag types when `T` is omitted. */
export type NBTTag<T extends NBTTagType = NBTTagType> = { [K in T]: { type: K; value: NBTPayloads[K] } }[T];

export type NBTCompound = NBTTag<"compound">;

/** The named compound at the root of an NBT file. */
export type NBT = NBTCompound & { name: string };
