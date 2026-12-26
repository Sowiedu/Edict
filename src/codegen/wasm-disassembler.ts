// =============================================================================
// Pure-JS WASM Binary-to-WAT Disassembler
// =============================================================================
// Decodes a standard WebAssembly binary (`Uint8Array`) into readable WAT text
// without mutating the input bytes. Supports WASM 1.0, sign-extension ops,
// saturating float-to-int conversions, reference ops, and bulk-memory (0xFC).
//
// Zero native or Node.js dependencies - safe in Node, browser, and QuickJS.

const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });

// =============================================================================
// Binary Reader
// =============================================================================

class WasmReader {
    pos: number;
    readonly end: number;

    constructor(
        readonly buf: Uint8Array,
        start = 0,
        end = buf.length,
    ) {
        this.pos = start;
        this.end = end;
    }

    get remaining(): number {
        return this.end - this.pos;
    }

    readU8(): number {
        if (this.pos >= this.end) {
            throw new Error("wasm_disassemble: unexpected end of binary");
        }
        return this.buf[this.pos++]!;
    }

    readU32(): number {
        let result = 0;
        let shift = 0;
        for (;;) {
            const byte = this.readU8();
            result |= (byte & 0x7f) << shift;
            if ((byte & 0x80) === 0) return result >>> 0;
            shift += 7;
            if (shift >= 35) throw new Error("wasm_disassemble: u32 LEB128 overflow");
        }
    }

    readI32(): number {
        let result = 0;
        let shift = 0;
        for (;;) {
            const byte = this.readU8();
            result |= (byte & 0x7f) << shift;
            shift += 7;
            if ((byte & 0x80) === 0) {
                if (shift < 32 && (byte & 0x40) !== 0) {
                    result |= -(1 << shift);
                }
                return result | 0;
            }
            if (shift >= 35) throw new Error("wasm_disassemble: i32 LEB128 overflow");
        }
    }

    readS33(): number {
        let result = 0n;
        let shift = 0n;
        for (;;) {
            const byte = this.readU8();
            result |= BigInt(byte & 0x7f) << shift;
            shift += 7n;
            if ((byte & 0x80) === 0) {
                if (shift < 33n && (byte & 0x40) !== 0) {
                    result |= -(1n << shift);
                }
                return Number(result);
            }
            if (shift >= 35n) throw new Error("wasm_disassemble: s33 LEB128 overflow");
        }
    }

    readI64(): bigint {
        let result = 0n;
        let shift = 0n;
        for (;;) {
            const byte = this.readU8();
            result |= BigInt(byte & 0x7f) << shift;
            shift += 7n;
            if ((byte & 0x80) === 0) {
                if (shift < 64n && (byte & 0x40) !== 0) {
                    result |= -(1n << shift);
                }
                return BigInt.asIntN(64, result);
            }
            if (shift >= 70n) throw new Error("wasm_disassemble: i64 LEB128 overflow");
        }
    }

    readF32(): number {
        if (this.pos + 4 > this.end) {
            throw new Error("wasm_disassemble: unexpected end reading f32");
        }
        const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4);
        this.pos += 4;
        return view.getFloat32(0, true);
    }

    readF64(): number {
        if (this.pos + 8 > this.end) {
            throw new Error("wasm_disassemble: unexpected end reading f64");
        }
        const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
        this.pos += 8;
        return view.getFloat64(0, true);
    }

    readBytes(n: number): Uint8Array {
        if (this.pos + n > this.end) {
            throw new Error("wasm_disassemble: unexpected end reading bytes");
        }
        const slice = this.buf.subarray(this.pos, this.pos + n);
        this.pos += n;
        return slice;
    }

    readName(): string {
        const len = this.readU32();
        return TEXT_DECODER.decode(this.readBytes(len));
    }

    readLimits(): Limits {
        const flags = this.readU8();
        const min = this.readU32();
        const hasMax = (flags & 0x01) !== 0;
        const max = hasMax ? this.readU32() : undefined;
        const shared = (flags & 0x02) !== 0;
        return { min, max, shared };
    }
}

// =============================================================================
// Parsed WASM Module Structures
// =============================================================================

interface Limits {
    min: number;
    max?: number;
    shared: boolean;
}

interface FuncType {
    params: number[];
    results: number[];
}

interface ImportEntry {
    module: string;
    name: string;
    kind: number;
    typeIdx?: number;
    tableElemType?: number;
    tableLimits?: Limits;
    memLimits?: Limits;
    globalType?: number;
    globalMutable?: boolean;
}

interface TableEntry {
    elemType: number;
    limits: Limits;
}

interface GlobalEntry {
    valType: number;
    mutable: boolean;
    initBytes: Uint8Array;
}

interface ExportEntry {
    name: string;
    kind: number;
    index: number;
}

interface ElemEntry {
    mode: "active" | "passive" | "declarative";
    tableIdx: number;
    offsetBytes?: Uint8Array;
    funcIndices: number[];
}

interface FuncBody {
    locals: number[];
    code: Uint8Array;
}

interface DataEntry {
    mode: "active" | "passive";
    memIdx: number;
    offsetBytes?: Uint8Array;
    bytes: Uint8Array;
}

interface ParsedWasmModule {
    types: FuncType[];
    imports: ImportEntry[];
    funcTypeIndices: number[];
    tables: TableEntry[];
    memories: Limits[];
    globals: GlobalEntry[];
    exports: ExportEntry[];
    startFunc?: number;
    elements: ElemEntry[];
    bodies: FuncBody[];
    dataSegments: DataEntry[];
    customFuncNames: Map<number, string>;
    customGlobalNames: Map<number, string>;
}

// =============================================================================
// Type & String Formatting Helpers
// =============================================================================

function valTypeName(t: number): string {
    switch (t) {
        case 0x7f: return "i32";
        case 0x7e: return "i64";
        case 0x7d: return "f32";
        case 0x7c: return "f64";
        case 0x7b: return "v128";
        case 0x70: return "funcref";
        case 0x6f: return "externref";
        default: return `0x${t.toString(16)}`;
    }
}

function formatFloat(v: number): string {
    if (Number.isNaN(v)) return "nan";
    if (!Number.isFinite(v)) return v < 0 ? "-inf" : "inf";
    if (Object.is(v, -0)) return "-0.0";
    return String(v);
}

function escapeWatString(s: string): string {
    let out = "";
    for (let i = 0; i < s.length; i++) {
        const ch = s.charCodeAt(i);
        if (ch === 0x22) out += '\\"';
        else if (ch === 0x5c) out += "\\\\";
        else if (ch === 0x0a) out += "\\n";
        else if (ch === 0x0d) out += "\\r";
        else if (ch === 0x09) out += "\\t";
        else if (ch < 0x20 || ch >= 0x7f) out += "\\" + ch.toString(16).padStart(2, "0");
        else out += s[i]!;
    }
    return out;
}

function escapeWatBytes(bytes: Uint8Array): string {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i]!;
        if (b === 0x22) out += '\\"';
        else if (b === 0x5c) out += "\\\\";
        else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
        else out += "\\" + b.toString(16).padStart(2, "0");
    }
    return out;
}

function sanitizeWatId(name: string): string {
    const cleaned = name.replace(/[^A-Za-z0-9!#$%&'*+\-./:<=>?@\\^_`|~]/g, "_");
    return cleaned.length > 0 ? cleaned : "unnamed";
}

function formatLimits(lim: Limits): string {
    let out = `${lim.min}`;
    if (lim.max !== undefined) out += ` ${lim.max}`;
    if (lim.shared) out += " shared";
    return out;
}

function formatFuncSignature(ft: FuncType): string {
    const parts: string[] = [];
    if (ft.params.length > 0) {
        parts.push(`(param ${ft.params.map(valTypeName).join(" ")})`);
    }
    if (ft.results.length > 0) {
        parts.push(`(result ${ft.results.map(valTypeName).join(" ")})`);
    }
    return parts.join(" ");
}

// =============================================================================
// Constant-Expression Scanner (for Globals, Elements, Data)
// =============================================================================

function skipConstExpr(r: WasmReader): Uint8Array {
    const start = r.pos;
    let depth = 0;
    for (;;) {
        const op = r.readU8();
        if (op === 0x0b) {
            if (depth === 0) {
                return r.buf.subarray(start, r.pos);
            }
            depth--;
            continue;
        }
        switch (op) {
            case 0x41: r.readI32(); break;
            case 0x42: r.readI64(); break;
            case 0x43: r.readF32(); break;
            case 0x44: r.readF64(); break;
            case 0x23: r.readU32(); break;
            case 0xd0: r.readU8(); break;
            case 0xd2: r.readU32(); break;
            case 0x6a: case 0x6b: case 0x6c: // i32.add/sub/mul (extended const)
            case 0x7c: case 0x7d: case 0x7e: // i64.add/sub/mul
                break;
            default:
                throw new Error(`wasm_disassemble: unsupported opcode 0x${op.toString(16)} in const expr`);
        }
    }
}

// =============================================================================
// Binary Module Parser
// =============================================================================

function parseNameSection(r: WasmReader, mod: ParsedWasmModule): void {
    while (r.remaining > 0) {
        const subId = r.readU8();
        const subLen = r.readU32();
        const subEnd = r.pos + subLen;
        if (subId === 1 || subId === 7) {
            const count = r.readU32();
            const target = subId === 1 ? mod.customFuncNames : mod.customGlobalNames;
            for (let i = 0; i < count && r.pos < subEnd; i++) {
                const idx = r.readU32();
                const name = r.readName();
                target.set(idx, name);
            }
        }
        r.pos = subEnd;
    }
}

function parseWasmModule(wasm: Uint8Array): ParsedWasmModule {
    const r = new WasmReader(wasm);
    if (wasm.length < 8) {
        throw new Error("wasm_disassemble: binary too short");
    }
    const m0 = r.readU8(), m1 = r.readU8(), m2 = r.readU8(), m3 = r.readU8();
    if (m0 !== 0x00 || m1 !== 0x61 || m2 !== 0x73 || m3 !== 0x6d) {
        throw new Error("wasm_disassemble: invalid WASM magic header");
    }
    const v0 = r.readU8(), v1 = r.readU8(), v2 = r.readU8(), v3 = r.readU8();
    if (v0 !== 1 || v1 !== 0 || v2 !== 0 || v3 !== 0) {
        throw new Error("wasm_disassemble: unsupported WASM binary version");
    }

    const mod: ParsedWasmModule = {
        types: [],
        imports: [],
        funcTypeIndices: [],
        tables: [],
        memories: [],
        globals: [],
        exports: [],
        elements: [],
        bodies: [],
        dataSegments: [],
        customFuncNames: new Map(),
        customGlobalNames: new Map(),
    };

    while (r.remaining > 0) {
        const sectionId = r.readU8();
        const sectionSize = r.readU32();
        const sectionEnd = r.pos + sectionSize;

        switch (sectionId) {
            case 0: {
                const secName = r.readName();
                if (secName === "name") {
                    try {
                        parseNameSection(new WasmReader(wasm, r.pos, sectionEnd), mod);
                    } catch {
                        // Ignore malformed custom name sections
                    }
                }
                break;
            }
            case 1: {
                const count = r.readU32();
                for (let i = 0; i < count; i++) {
                    const form = r.readU8();
                    if (form !== 0x60) {
                        throw new Error(`wasm_disassemble: expected 0x60 func type, got 0x${form.toString(16)}`);
                    }
                    const paramCount = r.readU32();
                    const params: number[] = [];
                    for (let j = 0; j < paramCount; j++) params.push(r.readU8());
                    const resultCount = r.readU32();
                    const results: number[] = [];
                    for (let j = 0; j < resultCount; j++) results.push(r.readU8());
                    mod.types.push({ params, results });
                }
                break;
            }
            case 2: {
                const count = r.readU32();
                for (let i = 0; i < count; i++) {
                    const impMod = r.readName();
                    const impName = r.readName();
                    const kind = r.readU8();
                    const entry: ImportEntry = { module: impMod, name: impName, kind };
                    if (kind === 0) {
                        entry.typeIdx = r.readU32();
                    } else if (kind === 1) {
                        entry.tableElemType = r.readU8();
                        entry.tableLimits = r.readLimits();
                    } else if (kind === 2) {
                        entry.memLimits = r.readLimits();
                    } else if (kind === 3) {
                        entry.globalType = r.readU8();
                        entry.globalMutable = r.readU8() === 1;
                    }
                    mod.imports.push(entry);
                }
                break;
            }
            case 3: {
                const count = r.readU32();
                for (let i = 0; i < count; i++) {
                    mod.funcTypeIndices.push(r.readU32());
                }
                break;
            }
            case 4: {
                const count = r.readU32();
                for (let i = 0; i < count; i++) {
                    const elemType = r.readU8();
                    const limits = r.readLimits();
                    mod.tables.push({ elemType, limits });
                }
                break;
            }
            case 5: {
                const count = r.readU32();
                for (let i = 0; i < count; i++) {
                    mod.memories.push(r.readLimits());
                }
                break;
            }
            case 6: {
                const count = r.readU32();
                for (let i = 0; i < count; i++) {
                    const valType = r.readU8();
                    const mutable = r.readU8() === 1;
                    const initBytes = skipConstExpr(r);
                    mod.globals.push({ valType, mutable, initBytes });
                }
                break;
            }
            case 7: {
                const count = r.readU32();
                for (let i = 0; i < count; i++) {
                    const name = r.readName();
                    const kind = r.readU8();
                    const index = r.readU32();
                    mod.exports.push({ name, kind, index });
                }
                break;
            }
            case 8: {
                mod.startFunc = r.readU32();
                break;
            }
            case 9: {
                const count = r.readU32();
                for (let i = 0; i < count; i++) {
                    const flags = r.readU32();
                    if (flags === 0) {
                        const offsetBytes = skipConstExpr(r);
                        const fnCount = r.readU32();
                        const funcIndices: number[] = [];
                        for (let j = 0; j < fnCount; j++) funcIndices.push(r.readU32());
                        mod.elements.push({ mode: "active", tableIdx: 0, offsetBytes, funcIndices });
                    } else if (flags === 2) {
                        const tableIdx = r.readU32();
                        const offsetBytes = skipConstExpr(r);
                        r.readU8(); // elemkind
                        const fnCount = r.readU32();
                        const funcIndices: number[] = [];
                        for (let j = 0; j < fnCount; j++) funcIndices.push(r.readU32());
                        mod.elements.push({ mode: "active", tableIdx, offsetBytes, funcIndices });
                    } else if (flags === 1 || flags === 3) {
                        r.readU8(); // elemkind
                        const fnCount = r.readU32();
                        const funcIndices: number[] = [];
                        for (let j = 0; j < fnCount; j++) funcIndices.push(r.readU32());
                        mod.elements.push({
                            mode: flags === 1 ? "passive" : "declarative",
                            tableIdx: 0,
                            funcIndices,
                        });
                    } else {
                        // Skip extended expression-based element segments cleanly
                        r.pos = sectionEnd;
                        break;
                    }
                }
                break;
            }
            case 10: {
                const count = r.readU32();
                for (let i = 0; i < count; i++) {
                    const bodySize = r.readU32();
                    const bodyEnd = r.pos + bodySize;
                    const localDeclCount = r.readU32();
                    const locals: number[] = [];
                    for (let j = 0; j < localDeclCount; j++) {
                        const n = r.readU32();
                        const t = r.readU8();
                        for (let k = 0; k < n; k++) locals.push(t);
                    }
                    const code = wasm.subarray(r.pos, bodyEnd);
                    r.pos = bodyEnd;
                    mod.bodies.push({ locals, code });
                }
                break;
            }
            case 11: {
                const count = r.readU32();
                for (let i = 0; i < count; i++) {
                    const flags = r.readU32();
                    if (flags === 0) {
                        const offsetBytes = skipConstExpr(r);
                        const len = r.readU32();
                        const bytes = r.readBytes(len);
                        mod.dataSegments.push({ mode: "active", memIdx: 0, offsetBytes, bytes });
                    } else if (flags === 1) {
                        const len = r.readU32();
                        const bytes = r.readBytes(len);
                        mod.dataSegments.push({ mode: "passive", memIdx: 0, bytes });
                    } else if (flags === 2) {
                        const memIdx = r.readU32();
                        const offsetBytes = skipConstExpr(r);
                        const len = r.readU32();
                        const bytes = r.readBytes(len);
                        mod.dataSegments.push({ mode: "active", memIdx, offsetBytes, bytes });
                    }
                }
                break;
            }
            case 12: {
                // DataCount section - skip
                break;
            }
            default:
                break;
        }
        r.pos = sectionEnd;
    }

    return mod;
}

// =============================================================================
// Instruction Decoding Tables
// =============================================================================

const MEM_OPS: Record<number, { name: string; natAlign: number }> = {
    0x28: { name: "i32.load", natAlign: 2 },
    0x29: { name: "i64.load", natAlign: 3 },
    0x2a: { name: "f32.load", natAlign: 2 },
    0x2b: { name: "f64.load", natAlign: 3 },
    0x2c: { name: "i32.load8_s", natAlign: 0 },
    0x2d: { name: "i32.load8_u", natAlign: 0 },
    0x2e: { name: "i32.load16_s", natAlign: 1 },
    0x2f: { name: "i32.load16_u", natAlign: 1 },
    0x30: { name: "i64.load8_s", natAlign: 0 },
    0x31: { name: "i64.load8_u", natAlign: 0 },
    0x32: { name: "i64.load16_s", natAlign: 1 },
    0x33: { name: "i64.load16_u", natAlign: 1 },
    0x34: { name: "i64.load32_s", natAlign: 2 },
    0x35: { name: "i64.load32_u", natAlign: 2 },
    0x36: { name: "i32.store", natAlign: 2 },
    0x37: { name: "i64.store", natAlign: 3 },
    0x38: { name: "f32.store", natAlign: 2 },
    0x39: { name: "f64.store", natAlign: 3 },
    0x3a: { name: "i32.store8", natAlign: 0 },
    0x3b: { name: "i32.store16", natAlign: 1 },
    0x3c: { name: "i64.store8", natAlign: 0 },
    0x3d: { name: "i64.store16", natAlign: 1 },
    0x3e: { name: "i64.store32", natAlign: 2 },
};

const SIMPLE_OPS: Record<number, string> = {
    0x00: "unreachable",
    0x01: "nop",
    0x0f: "return",
    0x1a: "drop",
    0x1b: "select",
    0x45: "i32.eqz",
    0x46: "i32.eq",
    0x47: "i32.ne",
    0x48: "i32.lt_s",
    0x49: "i32.lt_u",
    0x4a: "i32.gt_s",
    0x4b: "i32.gt_u",
    0x4c: "i32.le_s",
    0x4d: "i32.le_u",
    0x4e: "i32.ge_s",
    0x4f: "i32.ge_u",
    0x50: "i64.eqz",
    0x51: "i64.eq",
    0x52: "i64.ne",
    0x53: "i64.lt_s",
    0x54: "i64.lt_u",
    0x55: "i64.gt_s",
    0x56: "i64.gt_u",
    0x57: "i64.le_s",
    0x58: "i64.le_u",
    0x59: "i64.ge_s",
    0x5a: "i64.ge_u",
    0x5b: "f32.eq",
    0x5c: "f32.ne",
    0x5d: "f32.lt",
    0x5e: "f32.gt",
    0x5f: "f32.le",
    0x60: "f32.ge",
    0x61: "f64.eq",
    0x62: "f64.ne",
    0x63: "f64.lt",
    0x64: "f64.gt",
    0x65: "f64.le",
    0x66: "f64.ge",
    0x67: "i32.clz",
    0x68: "i32.ctz",
    0x69: "i32.popcnt",
    0x6a: "i32.add",
    0x6b: "i32.sub",
    0x6c: "i32.mul",
    0x6d: "i32.div_s",
    0x6e: "i32.div_u",
    0x6f: "i32.rem_s",
    0x70: "i32.rem_u",
    0x71: "i32.and",
    0x72: "i32.or",
    0x73: "i32.xor",
    0x74: "i32.shl",
    0x75: "i32.shr_s",
    0x76: "i32.shr_u",
    0x77: "i32.rotl",
    0x78: "i32.rotr",
    0x79: "i64.clz",
    0x7a: "i64.ctz",
    0x7b: "i64.popcnt",
    0x7c: "i64.add",
    0x7d: "i64.sub",
    0x7e: "i64.mul",
    0x7f: "i64.div_s",
    0x80: "i64.div_u",
    0x81: "i64.rem_s",
    0x82: "i64.rem_u",
    0x83: "i64.and",
    0x84: "i64.or",
    0x85: "i64.xor",
    0x86: "i64.shl",
    0x87: "i64.shr_s",
    0x88: "i64.shr_u",
    0x89: "i64.rotl",
    0x8a: "i64.rotr",
    0x8b: "f32.abs",
    0x8c: "f32.neg",
    0x8d: "f32.ceil",
    0x8e: "f32.floor",
    0x8f: "f32.trunc",
    0x90: "f32.nearest",
    0x91: "f32.sqrt",
    0x92: "f32.add",
    0x93: "f32.sub",
    0x94: "f32.mul",
    0x95: "f32.div",
    0x96: "f32.min",
    0x97: "f32.max",
    0x98: "f32.copysign",
    0x99: "f64.abs",
    0x9a: "f64.neg",
    0x9b: "f64.ceil",
    0x9c: "f64.floor",
    0x9d: "f64.trunc",
    0x9e: "f64.nearest",
    0x9f: "f64.sqrt",
    0xa0: "f64.add",
    0xa1: "f64.sub",
    0xa2: "f64.mul",
    0xa3: "f64.div",
    0xa4: "f64.min",
    0xa5: "f64.max",
    0xa6: "f64.copysign",
    0xa7: "i32.wrap_i64",
    0xa8: "i32.trunc_f32_s",
    0xa9: "i32.trunc_f32_u",
    0xaa: "i32.trunc_f64_s",
    0xab: "i32.trunc_f64_u",
    0xac: "i64.extend_i32_s",
    0xad: "i64.extend_i32_u",
    0xae: "i64.trunc_f32_s",
    0xaf: "i64.trunc_f32_u",
    0xb0: "i64.trunc_f64_s",
    0xb1: "i64.trunc_f64_u",
    0xb2: "f32.convert_i32_s",
    0xb3: "f32.convert_i32_u",
    0xb4: "f32.convert_i64_s",
    0xb5: "f32.convert_i64_u",
    0xb6: "f32.demote_f64",
    0xb7: "f64.convert_i32_s",
    0xb8: "f64.convert_i32_u",
    0xb9: "f64.convert_i64_s",
    0xba: "f64.convert_i64_u",
    0xbb: "f64.promote_f32",
    0xbc: "i32.reinterpret_f32",
    0xbd: "i64.reinterpret_f64",
    0xbe: "f32.reinterpret_i32",
    0xbf: "f64.reinterpret_i64",
    0xc0: "i32.extend8_s",
    0xc1: "i32.extend16_s",
    0xc2: "i64.extend8_s",
    0xc3: "i64.extend16_s",
    0xc4: "i64.extend32_s",
    0xd1: "ref.is_null",
};

const FC_TRUNC_SAT_OPS: Record<number, string> = {
    0: "i32.trunc_sat_f32_s",
    1: "i32.trunc_sat_f32_u",
    2: "i32.trunc_sat_f64_s",
    3: "i32.trunc_sat_f64_u",
    4: "i64.trunc_sat_f32_s",
    5: "i64.trunc_sat_f32_u",
    6: "i64.trunc_sat_f64_s",
    7: "i64.trunc_sat_f64_u",
};

// =============================================================================
// Name Resolution (from Imports, Exports, Name Section & Edict Structure)
// =============================================================================

interface ResolvedNames {
    funcNames: Map<number, string>;
    globalNames: Map<number, string>;
}

/**
 * Check if a defined function body is a pure getter `(global.get N)` and return `N`.
 */
function matchGlobalGetter(body: FuncBody): number | null {
    if (body.locals.length !== 0 || body.code.length < 3) return null;
    const r = new WasmReader(body.code);
    if (r.readU8() !== 0x23) return null; // global.get
    const globalIdx = r.readU32();
    if (r.remaining === 1 && r.readU8() === 0x0b) {
        return globalIdx;
    }
    return null;
}

/**
 * Check if a defined function body is an `__env`-free export trampoline:
 * `i32.const 0; local.get 0; ...; local.get k-1; call targetIdx; end`
 */
function matchExportTrampoline(body: FuncBody, paramCount: number): number | null {
    if (body.locals.length !== 0 || body.code.length < 4) return null;
    const r = new WasmReader(body.code);
    if (r.readU8() !== 0x41 || r.readI32() !== 0) return null; // i32.const 0
    for (let i = 0; i < paramCount; i++) {
        if (r.remaining < 2 || r.readU8() !== 0x20 || r.readU32() !== i) return null;
    }
    if (r.remaining < 2 || r.readU8() !== 0x10) return null; // call
    const targetIdx = r.readU32();
    if (r.remaining === 1 && r.readU8() === 0x0b) {
        return targetIdx;
    }
    return null;
}

/**
 * Identify Edict's small, self-contained, zero-call bounds-checked reader helpers
 * when disassembling a WASM binary that omits a custom `name` section.
 */
function matchBuiltinBoundsHelper(body: FuncBody, ft: FuncType): string | null {
    if (ft.params.length !== 2 || ft.params[0] !== 0x7f || ft.params[1] !== 0x7f) return null;
    if (ft.results.length !== 1) return null;
    const resType = ft.results[0]!;
    if (resType !== 0x7f && resType !== 0x7e) return null;
    if (body.code.length > 110) return null;

    const r = new WasmReader(body.code);
    let hasCall = false;
    let hasI32LoadOff4 = false;
    let hasI32Load8Off4 = false;
    let hasI32Load8Off5 = false;
    let hasI32Load8Off6 = false;
    let hasI32Load8Off7 = false;
    let hasI32Load16Off4 = false;
    let hasI64Load32Off4 = false;
    let hasShl2 = false;
    let hasNegOneI32 = false;
    let hasNegOneI64 = false;
    let hasZeroI32 = false;
    let shl8BeforeOff5 = false;
    let lastConstI32 = NaN;

    try {
        let depth = 0;
        while (r.remaining > 0) {
            const op = r.readU8();
            if (op === 0x0b) {
                if (depth === 0) break;
                depth--;
                continue;
            }
            if (op === 0x02 || op === 0x03 || op === 0x04) {
                r.readS33();
                depth++;
                continue;
            }
            if (op === 0x05) continue;
            if (op === 0x10 || op === 0x11) {
                hasCall = true;
                break;
            }
            if (op === 0x0c || op === 0x0d || op === 0x20 || op === 0x21 || op === 0x22 || op === 0x23 || op === 0x24) {
                r.readU32();
                continue;
            }
            if (op === 0x41) {
                const v = r.readI32();
                lastConstI32 = v;
                if (v === -1) hasNegOneI32 = true;
                if (v === 0) hasZeroI32 = true;
                continue;
            }
            if (op === 0x42) {
                const v = r.readI64();
                if (v === -1n) hasNegOneI64 = true;
                continue;
            }
            if (op === 0x43) { r.readF32(); continue; }
            if (op === 0x44) { r.readF64(); continue; }
            if (op === 0x74) {
                if (lastConstI32 === 2) hasShl2 = true;
                if (lastConstI32 === 8 && !hasI32Load8Off5) shl8BeforeOff5 = true;
                continue;
            }
            const memOp = MEM_OPS[op];
            if (memOp) {
                r.readU32(); // align
                const offset = r.readU32();
                if (op === 0x28 && offset === 4) hasI32LoadOff4 = true;
                if (op === 0x2d && offset === 4) hasI32Load8Off4 = true;
                if (op === 0x2d && offset === 5) hasI32Load8Off5 = true;
                if (op === 0x2d && offset === 6) hasI32Load8Off6 = true;
                if (op === 0x2d && offset === 7) hasI32Load8Off7 = true;
                if (op === 0x2f && offset === 4) hasI32Load16Off4 = true;
                if (op === 0x35 && offset === 4) hasI64Load32Off4 = true;
                continue;
            }
            if (op === 0x3f || op === 0x40) { r.readU8(); continue; }
            if (op === 0xfc) {
                const sub = r.readU32();
                if (sub === 10) { r.readU8(); r.readU8(); }
                else if (sub === 11) { r.readU8(); }
                continue;
            }
        }
    } catch {
        return null;
    }

    if (hasCall) return null;

    if (resType === 0x7f) {
        if (hasI32LoadOff4 && hasShl2 && hasZeroI32 && !hasNegOneI32) {
            return "array_get";
        }
        if (hasNegOneI32 && hasI32Load8Off4 && !hasI32Load8Off5) {
            return "bytes_byte_at";
        }
        if (hasNegOneI32 && hasI32Load16Off4 && !hasI32Load8Off4) {
            return "bytes_u16_le_at";
        }
        if (hasNegOneI32 && hasI32Load8Off4 && hasI32Load8Off5 && !hasI32Load8Off6) {
            return shl8BeforeOff5 ? "bytes_u16_be_at" : "bytes_u16_le_at";
        }
    } else if (resType === 0x7e && hasNegOneI64) {
        if ((hasI32LoadOff4 || hasI64Load32Off4) && !hasI32Load8Off5) {
            return "bytes_u32_le_at";
        }
        if (hasI32Load8Off4 && hasI32Load8Off5 && hasI32Load8Off6 && hasI32Load8Off7) {
            return "bytes_u32_be_at";
        }
    }

    return null;
}

function resolveNames(mod: ParsedWasmModule): ResolvedNames {
    const funcNames = new Map<number, string>();
    const globalNames = new Map<number, string>();
    const usedFuncNames = new Set<string>();
    const usedGlobalNames = new Set<string>();

    const assignFunc = (idx: number, rawName: string): void => {
        if (funcNames.has(idx)) return;
        const base = sanitizeWatId(rawName);
        let name = base;
        let suffix = 1;
        while (usedFuncNames.has(name)) {
            name = `${base}_${suffix++}`;
        }
        funcNames.set(idx, name);
        usedFuncNames.add(name);
    };

    const assignGlobal = (idx: number, rawName: string): void => {
        if (globalNames.has(idx)) return;
        const base = sanitizeWatId(rawName);
        let name = base;
        let suffix = 1;
        while (usedGlobalNames.has(name)) {
            name = `${base}_${suffix++}`;
        }
        globalNames.set(idx, name);
        usedGlobalNames.add(name);
    };

    // 1. Custom `name` section entries take highest priority
    for (const [idx, name] of mod.customFuncNames) assignFunc(idx, name);
    for (const [idx, name] of mod.customGlobalNames) assignGlobal(idx, name);

    // 2. Imported functions and globals
    let importFuncCount = 0;
    let importGlobalCount = 0;
    for (const imp of mod.imports) {
        if (imp.kind === 0) {
            assignFunc(importFuncCount++, imp.name);
        } else if (imp.kind === 3) {
            assignGlobal(importGlobalCount++, imp.name);
        }
    }

    const getDefinedBody = (fnIdx: number): FuncBody | undefined => {
        const localIdx = fnIdx - importFuncCount;
        return localIdx >= 0 ? mod.bodies[localIdx] : undefined;
    };

    const getDefinedType = (fnIdx: number): FuncType | undefined => {
        const localIdx = fnIdx - importFuncCount;
        if (localIdx < 0 || localIdx >= mod.funcTypeIndices.length) return undefined;
        return mod.types[mod.funcTypeIndices[localIdx]!];
    };

    // 3. Exported functions & globals (including trampoline & getter inference)
    for (const exp of mod.exports) {
        if (exp.kind === 0) {
            const body = getDefinedBody(exp.index);
            const ft = getDefinedType(exp.index);
            if (body && exp.name.startsWith("__get_")) {
                const gIdx = matchGlobalGetter(body);
                if (gIdx !== null) {
                    assignGlobal(gIdx, `__${exp.name.slice("__get_".length)}`);
                }
            }
            if (body && ft) {
                const targetIdx = matchExportTrampoline(body, ft.params.length);
                if (targetIdx !== null && targetIdx >= importFuncCount && !funcNames.has(targetIdx)) {
                    assignFunc(exp.index, `__export_${exp.name}`);
                    assignFunc(targetIdx, exp.name);
                    continue;
                }
            }
            assignFunc(exp.index, exp.name);
        } else if (exp.kind === 3) {
            assignGlobal(exp.index, exp.name);
        }
    }

    // 4. Identify unnamed Edict runtime helpers that are not in the element table
    const tableFuncSet = new Set<number>();
    for (const elem of mod.elements) {
        for (const fnIdx of elem.funcIndices) tableFuncSet.add(fnIdx);
    }

    if (
        funcNames.get(importFuncCount) === "__alloc" &&
        funcNames.get(importFuncCount + 2) === "__get_heap_ptr" &&
        !funcNames.has(importFuncCount + 1)
    ) {
        const ft = getDefinedType(importFuncCount + 1);
        if (ft && ft.params.length === 2 && ft.results.length === 1 && ft.results[0] === 0x7f) {
            assignFunc(importFuncCount + 1, "__string_eq");
        }
    }

    for (let i = 0; i < mod.bodies.length; i++) {
        const fnIdx = importFuncCount + i;
        if (funcNames.has(fnIdx) || tableFuncSet.has(fnIdx)) continue;
        const ft = getDefinedType(fnIdx);
        if (!ft) continue;
        const helperName = matchBuiltinBoundsHelper(mod.bodies[i]!, ft);
        if (helperName) {
            assignFunc(fnIdx, helperName);
        }
    }

    // 5. Fallback names for any remaining unnamed functions and globals
    const totalFuncs = importFuncCount + mod.bodies.length;
    for (let i = 0; i < totalFuncs; i++) {
        if (!funcNames.has(i)) assignFunc(i, `func_${i}`);
    }
    const totalGlobals = importGlobalCount + mod.globals.length;
    for (let i = 0; i < totalGlobals; i++) {
        if (!globalNames.has(i)) assignGlobal(i, `global_${i}`);
    }

    return { funcNames, globalNames };
}

// =============================================================================
// Instruction Disassembler
// =============================================================================

function formatBlockType(blockType: number): string {
    if (blockType === -64) return "";
    if (blockType === -1) return " (result i32)";
    if (blockType === -2) return " (result i64)";
    if (blockType === -3) return " (result f32)";
    if (blockType === -4) return " (result f64)";
    if (blockType >= 0) return ` (type ${blockType})`;
    return "";
}

function disassembleInstructions(
    bytes: Uint8Array,
    names: ResolvedNames,
    baseIndent: number,
    isConstExpr: boolean,
): string[] {
    const r = new WasmReader(bytes);
    const lines: string[] = [];
    let depth = 0;

    const pad = (d: number): string => "  ".repeat(baseIndent + d);

    while (r.remaining > 0) {
        const op = r.readU8();

        if (op === 0x0b) {
            if (depth === 0) break;
            depth--;
            lines.push(`${pad(depth)}end`);
            continue;
        }

        if (op === 0x05) {
            const d = Math.max(0, depth - 1);
            lines.push(`${pad(d)}else`);
            continue;
        }

        if (op === 0x02 || op === 0x03 || op === 0x04) {
            const kw = op === 0x02 ? "block" : op === 0x03 ? "loop" : "if";
            const bt = r.readS33();
            lines.push(`${pad(depth)}${kw}${formatBlockType(bt)}`);
            depth++;
            continue;
        }

        if (op === 0x0c) {
            lines.push(`${pad(depth)}br ${r.readU32()}`);
            continue;
        }
        if (op === 0x0d) {
            lines.push(`${pad(depth)}br_if ${r.readU32()}`);
            continue;
        }
        if (op === 0x0e) {
            const count = r.readU32();
            const targets: number[] = [];
            for (let i = 0; i < count; i++) targets.push(r.readU32());
            const defTarget = r.readU32();
            lines.push(`${pad(depth)}br_table ${[...targets, defTarget].join(" ")}`);
            continue;
        }
        if (op === 0x10) {
            const fnIdx = r.readU32();
            const fnName = names.funcNames.get(fnIdx);
            lines.push(`${pad(depth)}call ${fnName ? `$${fnName}` : fnIdx}`);
            continue;
        }
        if (op === 0x11) {
            const typeIdx = r.readU32();
            const tableIdx = r.readU32();
            const tbl = tableIdx !== 0 ? ` ${tableIdx}` : "";
            lines.push(`${pad(depth)}call_indirect${tbl} (type ${typeIdx})`);
            continue;
        }
        if (op === 0x1c) {
            const count = r.readU32();
            const types: string[] = [];
            for (let i = 0; i < count; i++) types.push(valTypeName(r.readU8()));
            lines.push(`${pad(depth)}select (result ${types.join(" ")})`);
            continue;
        }
        if (op === 0x20) {
            lines.push(`${pad(depth)}local.get ${r.readU32()}`);
            continue;
        }
        if (op === 0x21) {
            lines.push(`${pad(depth)}local.set ${r.readU32()}`);
            continue;
        }
        if (op === 0x22) {
            lines.push(`${pad(depth)}local.tee ${r.readU32()}`);
            continue;
        }
        if (op === 0x23) {
            const gIdx = r.readU32();
            const gName = names.globalNames.get(gIdx);
            lines.push(`${pad(depth)}global.get ${gName ? `$${gName}` : gIdx}`);
            continue;
        }
        if (op === 0x24) {
            const gIdx = r.readU32();
            const gName = names.globalNames.get(gIdx);
            lines.push(`${pad(depth)}global.set ${gName ? `$${gName}` : gIdx}`);
            continue;
        }
        if (op === 0x25) {
            lines.push(`${pad(depth)}table.get ${r.readU32()}`);
            continue;
        }
        if (op === 0x26) {
            lines.push(`${pad(depth)}table.set ${r.readU32()}`);
            continue;
        }

        const memOp = MEM_OPS[op];
        if (memOp) {
            const align = r.readU32();
            const offset = r.readU32();
            let line = `${pad(depth)}${memOp.name}`;
            if (offset !== 0) line += ` offset=${offset}`;
            if (align !== memOp.natAlign) line += ` align=${1 << align}`;
            lines.push(line);
            continue;
        }

        if (op === 0x3f) {
            const memIdx = r.readU8();
            lines.push(`${pad(depth)}memory.size${memIdx !== 0 ? ` ${memIdx}` : ""}`);
            continue;
        }
        if (op === 0x40) {
            const memIdx = r.readU8();
            lines.push(`${pad(depth)}memory.grow${memIdx !== 0 ? ` ${memIdx}` : ""}`);
            continue;
        }
        if (op === 0x41) {
            lines.push(`${pad(depth)}i32.const ${r.readI32()}`);
            continue;
        }
        if (op === 0x42) {
            lines.push(`${pad(depth)}i64.const ${r.readI64().toString()}`);
            continue;
        }
        if (op === 0x43) {
            lines.push(`${pad(depth)}f32.const ${formatFloat(r.readF32())}`);
            continue;
        }
        if (op === 0x44) {
            lines.push(`${pad(depth)}f64.const ${formatFloat(r.readF64())}`);
            continue;
        }
        if (op === 0xd0) {
            const refType = r.readU8();
            lines.push(`${pad(depth)}ref.null ${refType === 0x70 ? "func" : refType === 0x6f ? "extern" : valTypeName(refType)}`);
            continue;
        }
        if (op === 0xd2) {
            const fnIdx = r.readU32();
            const fnName = names.funcNames.get(fnIdx);
            lines.push(`${pad(depth)}ref.func ${fnName ? `$${fnName}` : fnIdx}`);
            continue;
        }
        if (op === 0xfc) {
            const sub = r.readU32();
            const satName = FC_TRUNC_SAT_OPS[sub];
            if (satName) {
                lines.push(`${pad(depth)}${satName}`);
            } else if (sub === 8) {
                const dataIdx = r.readU32();
                const memIdx = r.readU8();
                lines.push(`${pad(depth)}memory.init${memIdx !== 0 ? ` ${memIdx}` : ""} ${dataIdx}`);
            } else if (sub === 9) {
                lines.push(`${pad(depth)}data.drop ${r.readU32()}`);
            } else if (sub === 10) {
                const dstMem = r.readU8();
                const srcMem = r.readU8();
                lines.push(`${pad(depth)}memory.copy${dstMem !== 0 || srcMem !== 0 ? ` ${dstMem} ${srcMem}` : ""}`);
            } else if (sub === 11) {
                const memIdx = r.readU8();
                lines.push(`${pad(depth)}memory.fill${memIdx !== 0 ? ` ${memIdx}` : ""}`);
            } else if (sub === 12) {
                const elemIdx = r.readU32();
                const tableIdx = r.readU32();
                lines.push(`${pad(depth)}table.init${tableIdx !== 0 ? ` ${tableIdx}` : ""} ${elemIdx}`);
            } else if (sub === 13) {
                lines.push(`${pad(depth)}elem.drop ${r.readU32()}`);
            } else if (sub === 14) {
                const dstTable = r.readU32();
                const srcTable = r.readU32();
                lines.push(`${pad(depth)}table.copy${dstTable !== 0 || srcTable !== 0 ? ` ${dstTable} ${srcTable}` : ""}`);
            } else if (sub === 15) {
                lines.push(`${pad(depth)}table.grow ${r.readU32()}`);
            } else if (sub === 16) {
                lines.push(`${pad(depth)}table.size ${r.readU32()}`);
            } else if (sub === 17) {
                lines.push(`${pad(depth)}table.fill ${r.readU32()}`);
            } else {
                lines.push(`${pad(depth)};; unknown_opcode 0xfc ${sub}`);
            }
            continue;
        }

        const simple = SIMPLE_OPS[op];
        if (simple) {
            lines.push(`${pad(depth)}${simple}`);
            continue;
        }

        lines.push(`${pad(depth)};; unknown_opcode 0x${op.toString(16).padStart(2, "0")}`);
    }

    if (!isConstExpr && lines.length === 0) {
        lines.push(`${pad(0)}nop`);
    }

    return lines;
}

function formatConstExpr(bytes: Uint8Array, names: ResolvedNames): string {
    const lines = disassembleInstructions(bytes, names, 0, true);
    if (lines.length === 1) return `(${lines[0]!})`;
    return lines.map(l => `(${l})`).join(" ");
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Disassemble a valid WebAssembly binary (`Uint8Array`) into readable WAT text.
 *
 * Parses Types, Imports, Functions, Tables, Memory, Globals, Exports, Start,
 * Elements, Code bodies (full WASM 1.0 + saturating trunc + bulk memory `0xFC`),
 * and Data segments. Never mutates the input buffer.
 *
 * @param wasm - WebAssembly binary bytes
 * @returns Formatted WAT string starting with `(module`
 */
export function disassembleWasmToWat(wasm: Uint8Array): string {
    const mod = parseWasmModule(wasm);
    const names = resolveNames(mod);
    const out: string[] = ["(module"];

    // 1. Types
    for (let i = 0; i < mod.types.length; i++) {
        const sig = formatFuncSignature(mod.types[i]!);
        out.push(`  (type (;${i};) (func${sig ? ` ${sig}` : ""}))`);
    }

    // 2. Imports
    let impFuncIdx = 0;
    let impGlobalIdx = 0;
    for (const imp of mod.imports) {
        const modStr = escapeWatString(imp.module);
        const nameStr = escapeWatString(imp.name);
        if (imp.kind === 0) {
            const fnIdx = impFuncIdx++;
            const fnName = names.funcNames.get(fnIdx);
            const ft = mod.types[imp.typeIdx!];
            const sig = ft ? formatFuncSignature(ft) : "";
            out.push(`  (import "${modStr}" "${nameStr}" (func $${fnName}${sig ? ` ${sig}` : ""}))`);
        } else if (imp.kind === 1) {
            out.push(`  (import "${modStr}" "${nameStr}" (table ${formatLimits(imp.tableLimits!)} ${valTypeName(imp.tableElemType!)}))`);
        } else if (imp.kind === 2) {
            out.push(`  (import "${modStr}" "${nameStr}" (memory ${formatLimits(imp.memLimits!)}))`);
        } else if (imp.kind === 3) {
            const gIdx = impGlobalIdx++;
            const gName = names.globalNames.get(gIdx);
            const gType = imp.globalMutable
                ? `(mut ${valTypeName(imp.globalType!)})`
                : valTypeName(imp.globalType!);
            out.push(`  (import "${modStr}" "${nameStr}" (global $${gName} ${gType}))`);
        }
    }

    // 3. Tables
    for (let i = 0; i < mod.tables.length; i++) {
        const tbl = mod.tables[i]!;
        out.push(`  (table (;${i};) ${formatLimits(tbl.limits)} ${valTypeName(tbl.elemType)})`);
    }

    // 4. Memories
    for (let i = 0; i < mod.memories.length; i++) {
        const mem = mod.memories[i]!;
        out.push(`  (memory (;${i};) ${formatLimits(mem)})`);
    }

    // 5. Globals
    for (let i = 0; i < mod.globals.length; i++) {
        const g = mod.globals[i]!;
        const gIdx = impGlobalIdx + i;
        const gName = names.globalNames.get(gIdx);
        const gType = g.mutable ? `(mut ${valTypeName(g.valType)})` : valTypeName(g.valType);
        const init = formatConstExpr(g.initBytes, names);
        out.push(`  (global $${gName} ${gType} ${init})`);
    }

    // 6. Exports
    for (const exp of mod.exports) {
        const nameStr = escapeWatString(exp.name);
        if (exp.kind === 0) {
            const fnName = names.funcNames.get(exp.index);
            out.push(`  (export "${nameStr}" (func ${fnName ? `$${fnName}` : exp.index}))`);
        } else if (exp.kind === 1) {
            out.push(`  (export "${nameStr}" (table ${exp.index}))`);
        } else if (exp.kind === 2) {
            out.push(`  (export "${nameStr}" (memory ${exp.index}))`);
        } else if (exp.kind === 3) {
            const gName = names.globalNames.get(exp.index);
            out.push(`  (export "${nameStr}" (global ${gName ? `$${gName}` : exp.index}))`);
        }
    }

    // 7. Start
    if (mod.startFunc !== undefined) {
        const fnName = names.funcNames.get(mod.startFunc);
        out.push(`  (start ${fnName ? `$${fnName}` : mod.startFunc})`);
    }

    // 8. Elements
    for (const elem of mod.elements) {
        const refs = elem.funcIndices.map(idx => {
            const fnName = names.funcNames.get(idx);
            return fnName ? `$${fnName}` : `${idx}`;
        }).join(" ");
        if (elem.mode === "active" && elem.offsetBytes) {
            const off = formatConstExpr(elem.offsetBytes, names);
            const tbl = elem.tableIdx !== 0 ? `(table ${elem.tableIdx}) ` : "";
            out.push(`  (elem ${tbl}${off} func${refs ? ` ${refs}` : ""})`);
        } else {
            out.push(`  (elem func${refs ? ` ${refs}` : ""})`);
        }
    }

    // 9. Functions (Code bodies)
    for (let i = 0; i < mod.bodies.length; i++) {
        const fnIdx = impFuncIdx + i;
        const fnName = names.funcNames.get(fnIdx);
        const typeIdx = mod.funcTypeIndices[i]!;
        const ft = mod.types[typeIdx];
        const sig = ft ? formatFuncSignature(ft) : "";
        const body = mod.bodies[i]!;

        out.push(`  (func $${fnName}${sig ? ` ${sig}` : ""}`);
        if (body.locals.length > 0) {
            out.push(`    (local ${body.locals.map(valTypeName).join(" ")})`);
        }
        const instrLines = disassembleInstructions(body.code, names, 2, false);
        for (const line of instrLines) out.push(line);
        out.push("  )");
    }

    // 10. Data segments
    for (const seg of mod.dataSegments) {
        const lit = escapeWatBytes(seg.bytes);
        if (seg.mode === "active" && seg.offsetBytes) {
            const off = formatConstExpr(seg.offsetBytes, names);
            const mem = seg.memIdx !== 0 ? `(memory ${seg.memIdx}) ` : "";
            out.push(`  (data ${mem}${off} "${lit}")`);
        } else {
            out.push(`  (data "${lit}")`);
        }
    }

    out.push(")");
    return out.join("\n");
}
