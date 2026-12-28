// =============================================================================
// Pure-JS WASM MVP Interpreter — WebAssembly polyfill for QuickJS
// =============================================================================
// The dual of wasm-encoder.ts: the encoder writes WASM binaries, this
// interpreter reads and executes them. Scoped to the exact WASM MVP subset
// that Edict's codegen emits — not a general-purpose WASM runtime.
//
// No native dependencies, no WebAssembly API needed, runs in QuickJS.
//
// Architecture:
//   1. Parse WASM binary → module definition (types, funcs, memory, etc.)
//   2. Link imports from the provided import object
//   3. Execute instructions via a stack-based interpreter with step limiting

// =============================================================================
// Public API
// =============================================================================

export interface WasmInstance {
    exports: Record<string, unknown>;
}

export interface WasmInterpreterResult {
    instance: WasmInstance;
}

export interface WasmInterpreterOptions {
    /** Max instructions before aborting (default: 10_000_000) */
    maxSteps?: number;
}

// =============================================================================
// LEB128 Decoding
// =============================================================================

class BinaryReader {
    pos = 0;
    constructor(public buf: Uint8Array) {}

    get length(): number { return this.buf.length; }

    readByte(): number {
        if (this.pos >= this.buf.length) throw new Error("wasm_invalid: unexpected end of binary");
        return this.buf[this.pos++]!;
    }

    readU32(): number {
        let result = 0, shift = 0;
        for (;;) {
            const byte = this.readByte();
            result |= (byte & 0x7F) << shift;
            if ((byte & 0x80) === 0) return result >>> 0;
            shift += 7;
            if (shift >= 35) throw new Error("wasm_invalid: LEB128 overflow");
        }
    }

    readI32(): number {
        let result = 0, shift = 0;
        for (;;) {
            const byte = this.readByte();
            result |= (byte & 0x7F) << shift;
            shift += 7;
            if ((byte & 0x80) === 0) {
                if (shift < 32 && (byte & 0x40) !== 0) result |= -(1 << shift);
                return result | 0;
            }
            if (shift >= 35) throw new Error("wasm_invalid: LEB128 overflow");
        }
    }

    readI64(): bigint {
        let result = 0n, shift = 0n;
        for (;;) {
            const byte = this.readByte();
            result |= BigInt(byte & 0x7F) << shift;
            shift += 7n;
            if ((byte & 0x80) === 0) {
                if (shift < 64n && (byte & 0x40) !== 0) result |= -(1n << shift);
                return BigInt.asIntN(64, result);
            }
            if (shift >= 70n) throw new Error("wasm_invalid: i64 LEB128 overflow");
        }
    }

    readF32(): number {
        if (this.pos + 4 > this.buf.length) throw new Error("wasm_invalid: unexpected end");
        const bytes = this.buf.slice(this.pos, this.pos + 4);
        this.pos += 4;
        return new Float32Array(bytes.buffer, bytes.byteOffset, 1)[0]!;
    }

    readF64(): number {
        if (this.pos + 8 > this.buf.length) throw new Error("wasm_invalid: unexpected end");
        const bytes = this.buf.slice(this.pos, this.pos + 8);
        this.pos += 8;
        return new Float64Array(bytes.buffer, bytes.byteOffset, 1)[0]!;
    }

    readBytes(n: number): Uint8Array {
        if (this.pos + n > this.buf.length) throw new Error("wasm_invalid: unexpected end");
        const slice = this.buf.slice(this.pos, this.pos + n);
        this.pos += n;
        return slice;
    }

    readString(): string {
        const len = this.readU32();
        const bytes = this.readBytes(len);
        let str = "";
        for (let i = 0; i < bytes.length; i++) {
            str += String.fromCharCode(bytes[i]!);
        }
        return str;
    }
}

// =============================================================================
// Module Definition Types
// =============================================================================

interface FuncType { params: number[]; results: number[] }
interface ImportEntry { module: string; name: string; kind: number; typeIdx?: number; memInitial?: number; memMax?: number }
interface FuncBody { locals: number[]; code: Uint8Array }
interface ExportEntry { name: string; kind: number; index: number }
interface GlobalEntry { type: number; mutable: boolean; initExpr: Uint8Array }
interface ElemEntry { tableIdx: number; offsetExpr: Uint8Array; funcIndices: number[] }
interface DataEntry { memIdx: number; offsetExpr: Uint8Array | null; data: Uint8Array }
interface TableEntry { initial: number; max: number }
interface MemoryEntry { initial: number; max?: number }

interface ParsedModule {
    types: FuncType[];
    imports: ImportEntry[];
    funcTypeIndices: number[];
    tables: TableEntry[];
    memories: MemoryEntry[];
    globals: GlobalEntry[];
    exports: ExportEntry[];
    elements: ElemEntry[];
    bodies: FuncBody[];
    dataSegments: DataEntry[];
    importFuncCount: number;
    importMemCount: number;
}

// =============================================================================
// Binary Parser
// =============================================================================

function parseModule(bytes: Uint8Array): ParsedModule {
    const r = new BinaryReader(bytes);

    // Magic + version
    const magic = (r.readByte() << 24) | (r.readByte() << 16) | (r.readByte() << 8) | r.readByte();
    if (magic !== 0x0061736D) throw new Error("wasm_invalid: bad magic number");
    const version = r.readByte() | (r.readByte() << 8) | (r.readByte() << 16) | (r.readByte() << 24);
    if (version !== 1) throw new Error("wasm_invalid: unsupported version " + version);

    const mod: ParsedModule = {
        types: [], imports: [], funcTypeIndices: [], tables: [],
        memories: [],
        globals: [], exports: [], elements: [], bodies: [],
        dataSegments: [], importFuncCount: 0, importMemCount: 0,
    };

    while (r.pos < r.length) {
        const sectionId = r.readByte();
        const sectionLen = r.readU32();
        const sectionEnd = r.pos + sectionLen;

        switch (sectionId) {
            case 1: parseTypeSection(r, mod); break;
            case 2: parseImportSection(r, mod); break;
            case 3: parseFunctionSection(r, mod); break;
            case 4: parseTableSection(r, mod); break;
            case 5: parseMemorySection(r, mod); break;
            case 6: parseGlobalSection(r, mod); break;
            case 7: parseExportSection(r, mod); break;
            case 9: parseElementSection(r, mod); break;
            case 10: parseCodeSection(r, mod); break;
            case 11: parseDataSection(r, mod); break;
            default: r.pos = sectionEnd; break; // skip unknown/custom sections
        }

        if (r.pos !== sectionEnd) r.pos = sectionEnd; // ensure alignment
    }

    return mod;
}

function parseTypeSection(r: BinaryReader, mod: ParsedModule): void {
    const count = r.readU32();
    for (let i = 0; i < count; i++) {
        const form = r.readByte(); // 0x60 = func type
        if (form !== 0x60) throw new Error("wasm_invalid: expected func type 0x60");
        const paramCount = r.readU32();
        const params: number[] = [];
        for (let j = 0; j < paramCount; j++) params.push(r.readByte());
        const resultCount = r.readU32();
        const results: number[] = [];
        for (let j = 0; j < resultCount; j++) results.push(r.readByte());
        mod.types.push({ params, results });
    }
}

function parseImportSection(r: BinaryReader, mod: ParsedModule): void {
    const count = r.readU32();
    for (let i = 0; i < count; i++) {
        const module = r.readString();
        const name = r.readString();
        const kind = r.readByte();
        const entry: ImportEntry = { module, name, kind };
        if (kind === 0) { // function
            entry.typeIdx = r.readU32();
            mod.importFuncCount++;
        } else if (kind === 2) { // memory
            const limitsFlag = r.readByte();
            entry.memInitial = r.readU32();
            entry.memMax = (limitsFlag & 1) !== 0 ? r.readU32() : undefined;
            mod.importMemCount++;
        } else {
            throw new Error("wasm_invalid: unsupported import kind " + kind);
        }
        mod.imports.push(entry);
    }
}

function parseFunctionSection(r: BinaryReader, mod: ParsedModule): void {
    const count = r.readU32();
    for (let i = 0; i < count; i++) mod.funcTypeIndices.push(r.readU32());
}

function parseTableSection(r: BinaryReader, mod: ParsedModule): void {
    const count = r.readU32();
    for (let i = 0; i < count; i++) {
        r.readByte(); // 0x70 = funcref
        const limitsFlag = r.readByte();
        const initial = r.readU32();
        const max = limitsFlag === 1 ? r.readU32() : initial;
        mod.tables.push({ initial, max });
    }
}

function parseMemorySection(r: BinaryReader, mod: ParsedModule): void {
    const count = r.readU32();
    for (let i = 0; i < count; i++) {
        const limitsFlag = r.readByte();
        const initial = r.readU32();
        const max = (limitsFlag & 1) !== 0 ? r.readU32() : undefined;
        mod.memories.push({ initial, max });
    }
}

function readInitExpr(r: BinaryReader): Uint8Array {
    const start = r.pos;
    while (true) {
        const op = r.readByte();
        if (op === 0x0B) {
            return r.buf.slice(start, r.pos - 1);
        }
        switch (op) {
            case 0x41: // i32.const
                r.readI32();
                break;
            case 0x42: // i64.const
                r.readI64();
                break;
            case 0x43: // f32.const (4 bytes)
                r.readBytes(4);
                break;
            case 0x44: // f64.const (8 bytes)
                r.readBytes(8);
                break;
            case 0x23: // global.get
                r.readU32();
                break;
            case 0xFD: { // v128.const
                const subOp = r.readU32();
                if (subOp === 12) {
                    r.readBytes(16);
                } else {
                    throw new Error("wasm_invalid: unsupported 0xfd const expr sub-opcode " + subOp);
                }
                break;
            }
            default:
                throw new Error("wasm_invalid: unsupported const expr opcode 0x" + op.toString(16));
        }
    }
}

function parseGlobalSection(r: BinaryReader, mod: ParsedModule): void {
    const count = r.readU32();
    for (let i = 0; i < count; i++) {
        const type = r.readByte();
        const mutable = r.readByte() === 1;
        const initExpr = readInitExpr(r);
        mod.globals.push({ type, mutable, initExpr });
    }
}

function parseExportSection(r: BinaryReader, mod: ParsedModule): void {
    const count = r.readU32();
    for (let i = 0; i < count; i++) {
        const name = r.readString();
        const kind = r.readByte();
        const index = r.readU32();
        mod.exports.push({ name, kind, index });
    }
}

function parseElementSection(r: BinaryReader, mod: ParsedModule): void {
    const count = r.readU32();
    for (let i = 0; i < count; i++) {
        const tableIdx = r.readU32(); // always 0 for MVP active segments
        const offsetExpr = readInitExpr(r);
        const numFuncs = r.readU32();
        const funcIndices: number[] = [];
        for (let j = 0; j < numFuncs; j++) funcIndices.push(r.readU32());
        mod.elements.push({ tableIdx, offsetExpr, funcIndices });
    }
}

function parseCodeSection(r: BinaryReader, mod: ParsedModule): void {
    const count = r.readU32();
    for (let i = 0; i < count; i++) {
        const bodySize = r.readU32();
        const bodyEnd = r.pos + bodySize;
        const localDeclCount = r.readU32();
        const locals: number[] = [];
        for (let j = 0; j < localDeclCount; j++) {
            const n = r.readU32();
            const t = r.readByte();
            for (let k = 0; k < n; k++) locals.push(t);
        }
        const codeLen = bodyEnd - r.pos;
        const code = r.readBytes(codeLen);
        mod.bodies.push({ locals, code });
    }
}

function parseDataSection(r: BinaryReader, mod: ParsedModule): void {
    const count = r.readU32();
    for (let i = 0; i < count; i++) {
        const flags = r.readU32();
        if (flags === 0) {
            const offsetExpr = readInitExpr(r);
            const dataLen = r.readU32();
            const data = r.readBytes(dataLen);
            mod.dataSegments.push({ memIdx: 0, offsetExpr, data });
        } else if (flags === 1) {
            const dataLen = r.readU32();
            const data = r.readBytes(dataLen);
            mod.dataSegments.push({ memIdx: 0, offsetExpr: null, data });
        } else if (flags === 2) {
            const memIdx = r.readU32();
            const offsetExpr = readInitExpr(r);
            const dataLen = r.readU32();
            const data = r.readBytes(dataLen);
            mod.dataSegments.push({ memIdx, offsetExpr, data });
        } else {
            throw new Error("wasm_invalid: unsupported data segment flags " + flags);
        }
    }
}

// =============================================================================
// Constant Expression Evaluator (for globals, data offsets, elem offsets)
// =============================================================================

function evalConstExpr(expr: Uint8Array): WasmValue {
    const r = new BinaryReader(expr);
    const op = r.readByte();
    switch (op) {
        case 0x41: return r.readI32();  // i32.const
        case 0x42: return r.readI64();  // i64.const
        case 0x43: return r.readF32();  // f32.const
        case 0x44: return r.readF64();  // f64.const
        case 0xFD: {
            const subOp = r.readU32();
            if (subOp === 12) return r.readBytes(16); // v128.const
            throw new Error("wasm_invalid: unsupported 0xfd const expr sub-opcode " + subOp);
        }
        default: throw new Error("wasm_invalid: unsupported const expr opcode 0x" + op.toString(16));
    }
}

// =============================================================================
// Value Stack Types
// =============================================================================

// WASM value types
// const TYPE_I32 = 0x7F; // used only as opcode match values inline
const TYPE_I64 = 0x7E;
// const TYPE_F64 = 0x7C;
const TYPE_V128 = 0x7B;
const TYPE_VOID = 0x40;

type WasmValue = number | bigint | Uint8Array;

// Control frame for block/loop/if
interface ControlFrame {
    kind: "block" | "loop" | "if";
    startPc: number;       // PC at start of block body
    endPc: number;         // PC of the matching END
    elsePc: number;        // PC of ELSE (-1 if none)
    arity: number;         // number of result values
    stackHeight: number;   // value stack height at entry
}

// =============================================================================
// Instruction Executor
// =============================================================================

interface RuntimeFunc {
    type: FuncType;
    kind: "local" | "imported";
    body?: FuncBody;
    importFn?: Function;
}

interface RuntimeGlobal {
    value: WasmValue;
    mutable: boolean;
}

interface RuntimeMemory {
    buffer: ArrayBuffer;
    grow?: (delta: number) => number;
}

// =============================================================================
// Shared Numeric & WASM 1.0 SIMD Helpers
// =============================================================================

function dvOf(v: Uint8Array): DataView {
    return new DataView(v.buffer, v.byteOffset, 16);
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

function roundNearestEven(v: number): number {
    if (!Number.isFinite(v) || v === 0) return v;
    const fl = Math.floor(v);
    const diff = v - fl;
    let res = diff < 0.5 ? fl : diff > 0.5 ? fl + 1 : (fl % 2 === 0 ? fl : fl + 1);
    if (res === 0 && v < 0) res = -0;
    return res;
}

function truncSatI32S(v: number): number {
    if (Number.isNaN(v)) return 0;
    if (v <= -2147483648) return -2147483648;
    if (v >= 2147483647) return 2147483647;
    return Math.trunc(v) | 0;
}

function truncSatI32U(v: number): number {
    if (Number.isNaN(v) || v <= 0) return 0;
    if (v >= 4294967295) return 0xFFFFFFFF;
    return Math.trunc(v) >>> 0;
}

function popcnt8(x: number): number {
    x = x - ((x >>> 1) & 0x55);
    x = (x & 0x33) + ((x >>> 2) & 0x33);
    return (x + (x >>> 4)) & 0x0F;
}

function readI64Lane(dv: DataView, byteOffset: number): bigint {
    const lo = dv.getUint32(byteOffset, true);
    const hi = dv.getInt32(byteOffset + 4, true);
    return (BigInt(hi) << 32n) | BigInt(lo);
}

function writeI64Lane(dv: DataView, byteOffset: number, val: bigint): void {
    dv.setUint32(byteOffset, Number(val & 0xFFFFFFFFn), true);
    dv.setInt32(byteOffset + 4, Number((val >> 32n) & 0xFFFFFFFFn), true);
}

function cmpOrdered(a: number, b: number, op: number): boolean {
    switch (op) {
        case 0: return a === b;
        case 1: return a !== b;
        case 2: return a < b;
        case 3: return a > b;
        case 4: return a <= b;
        default: return a >= b;
    }
}

function simdIntCmp(a: Uint8Array, b: Uint8Array, width: 1 | 2 | 4, k: number): Uint8Array {
    const dvA = dvOf(a), dvB = dvOf(b);
    const out = new Uint8Array(16);
    const dvO = new DataView(out.buffer);
    const unsigned = k >= 2 && (k & 1) === 1;
    const op = k < 2 ? k : 2 + ((k - 2) >> 1);
    const lanes = 16 / width;
    for (let i = 0; i < lanes; i++) {
        const off = i * width;
        let x: number, y: number;
        if (width === 1) {
            x = unsigned ? a[off]! : dvA.getInt8(off);
            y = unsigned ? b[off]! : dvB.getInt8(off);
            out[off] = cmpOrdered(x, y, op) ? 0xFF : 0;
        } else if (width === 2) {
            x = unsigned ? dvA.getUint16(off, true) : dvA.getInt16(off, true);
            y = unsigned ? dvB.getUint16(off, true) : dvB.getInt16(off, true);
            dvO.setInt16(off, cmpOrdered(x, y, op) ? -1 : 0, true);
        } else {
            x = unsigned ? dvA.getUint32(off, true) : dvA.getInt32(off, true);
            y = unsigned ? dvB.getUint32(off, true) : dvB.getInt32(off, true);
            dvO.setInt32(off, cmpOrdered(x, y, op) ? -1 : 0, true);
        }
    }
    return out;
}

function simdFloatCmp(a: Uint8Array, b: Uint8Array, isF64: boolean, op: number): Uint8Array {
    const dvA = dvOf(a), dvB = dvOf(b);
    const out = new Uint8Array(16);
    const dvO = new DataView(out.buffer);
    if (isF64) {
        for (let i = 0; i < 2; i++) {
            const cond = cmpOrdered(dvA.getFloat64(i * 8, true), dvB.getFloat64(i * 8, true), op);
            const w = cond ? 0xFFFFFFFF : 0;
            dvO.setUint32(i * 8, w, true);
            dvO.setUint32(i * 8 + 4, w, true);
        }
    } else {
        for (let i = 0; i < 4; i++) {
            const cond = cmpOrdered(dvA.getFloat32(i * 4, true), dvB.getFloat32(i * 4, true), op);
            dvO.setInt32(i * 4, cond ? -1 : 0, true);
        }
    }
    return out;
}

function simdFloatUnary(a: Uint8Array, isF64: boolean, fn: (x: number) => number): Uint8Array {
    const dvA = dvOf(a);
    const out = new Uint8Array(16);
    const dvO = new DataView(out.buffer);
    if (isF64) {
        for (let i = 0; i < 2; i++) dvO.setFloat64(i * 8, fn(dvA.getFloat64(i * 8, true)), true);
    } else {
        for (let i = 0; i < 4; i++) dvO.setFloat32(i * 4, fn(dvA.getFloat32(i * 4, true)), true);
    }
    return out;
}

function simdFloatBin(a: Uint8Array, b: Uint8Array, isF64: boolean, k: number): Uint8Array {
    const dvA = dvOf(a), dvB = dvOf(b);
    const out = new Uint8Array(16);
    const dvO = new DataView(out.buffer);
    const lanes = isF64 ? 2 : 4;
    const step = isF64 ? 8 : 4;
    for (let i = 0; i < lanes; i++) {
        const off = i * step;
        const x = isF64 ? dvA.getFloat64(off, true) : dvA.getFloat32(off, true);
        const y = isF64 ? dvB.getFloat64(off, true) : dvB.getFloat32(off, true);
        let r: number;
        if (k === 0) r = x + y;
        else if (k === 1) r = x - y;
        else if (k === 2) r = x * y;
        else if (k === 3) r = x / y;
        else if (k === 4) r = Math.min(x, y);
        else if (k === 5) r = Math.max(x, y);
        else if (k === 6) r = y < x ? y : x;
        else r = x < y ? y : x;
        if (isF64) dvO.setFloat64(off, r, true);
        else dvO.setFloat32(off, r, true);
    }
    return out;
}

function execSimdPureOp(subOp: number, valueStack: WasmValue[]): void {
    // --- Comparisons ---
    if (subOp >= 35 && subOp <= 44) {
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        valueStack.push(simdIntCmp(a, b, 1, subOp - 35));
        return;
    }
    if (subOp >= 45 && subOp <= 54) {
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        valueStack.push(simdIntCmp(a, b, 2, subOp - 45));
        return;
    }
    if (subOp >= 55 && subOp <= 64) {
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        valueStack.push(simdIntCmp(a, b, 4, subOp - 55));
        return;
    }
    if (subOp >= 65 && subOp <= 70) {
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        valueStack.push(simdFloatCmp(a, b, false, subOp - 65));
        return;
    }
    if (subOp >= 71 && subOp <= 76) {
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        valueStack.push(simdFloatCmp(a, b, true, subOp - 71));
        return;
    }
    if (subOp >= 214 && subOp <= 219) { // i64x2.{eq,ne,lt_s,gt_s,le_s,ge_s}
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        const dvA = dvOf(a), dvB = dvOf(b);
        const out = new Uint8Array(16), dvO = new DataView(out.buffer);
        const k = subOp - 214;
        for (let i = 0; i < 2; i++) {
            const x = readI64Lane(dvA, i * 8), y = readI64Lane(dvB, i * 8);
            const cond = k === 0 ? x === y : k === 1 ? x !== y : k === 2 ? x < y : k === 3 ? x > y : k === 4 ? x <= y : x >= y;
            const w = cond ? 0xFFFFFFFF : 0;
            dvO.setUint32(i * 8, w, true);
            dvO.setUint32(i * 8 + 4, w, true);
        }
        valueStack.push(out);
        return;
    }

    // --- Float binary ops ---
    if (subOp >= 228 && subOp <= 235) {
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        valueStack.push(simdFloatBin(a, b, false, subOp - 228));
        return;
    }
    if (subOp >= 240 && subOp <= 247) {
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        valueStack.push(simdFloatBin(a, b, true, subOp - 240));
        return;
    }

    // --- Extending & extmul ops (uniform 4-op pattern: low_s, high_s, low_u, high_u) ---
    if (subOp >= 135 && subOp <= 138) { // i16x8.extend_{low,high}_i8x16_{s,u}
        const a = valueStack.pop()! as Uint8Array, dvA = dvOf(a);
        const out = new Uint8Array(16), dvO = new DataView(out.buffer);
        const base = (subOp - 135) & 1 ? 8 : 0;
        const unsigned = subOp >= 137;
        for (let i = 0; i < 8; i++) {
            if (unsigned) dvO.setUint16(i * 2, a[base + i]!, true);
            else dvO.setInt16(i * 2, dvA.getInt8(base + i), true);
        }
        valueStack.push(out);
        return;
    }
    if (subOp >= 156 && subOp <= 159) { // i16x8.extmul_{low,high}_i8x16_{s,u}
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        const dvA = dvOf(a), dvB = dvOf(b);
        const out = new Uint8Array(16), dvO = new DataView(out.buffer);
        const base = (subOp - 156) & 1 ? 8 : 0;
        const unsigned = subOp >= 158;
        for (let i = 0; i < 8; i++) {
            if (unsigned) dvO.setUint16(i * 2, a[base + i]! * b[base + i]!, true);
            else dvO.setInt16(i * 2, dvA.getInt8(base + i) * dvB.getInt8(base + i), true);
        }
        valueStack.push(out);
        return;
    }
    if (subOp >= 167 && subOp <= 170) { // i32x4.extend_{low,high}_i16x8_{s,u}
        const a = valueStack.pop()! as Uint8Array, dvA = dvOf(a);
        const out = new Uint8Array(16), dvO = new DataView(out.buffer);
        const base = (subOp - 167) & 1 ? 4 : 0;
        const unsigned = subOp >= 169;
        for (let i = 0; i < 4; i++) {
            const off = (base + i) * 2;
            if (unsigned) dvO.setUint32(i * 4, dvA.getUint16(off, true), true);
            else dvO.setInt32(i * 4, dvA.getInt16(off, true), true);
        }
        valueStack.push(out);
        return;
    }
    if (subOp >= 188 && subOp <= 191) { // i32x4.extmul_{low,high}_i16x8_{s,u}
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        const dvA = dvOf(a), dvB = dvOf(b);
        const out = new Uint8Array(16), dvO = new DataView(out.buffer);
        const base = (subOp - 188) & 1 ? 4 : 0;
        const unsigned = subOp >= 190;
        for (let i = 0; i < 4; i++) {
            const off = (base + i) * 2;
            if (unsigned) dvO.setUint32(i * 4, dvA.getUint16(off, true) * dvB.getUint16(off, true), true);
            else dvO.setInt32(i * 4, dvA.getInt16(off, true) * dvB.getInt16(off, true), true);
        }
        valueStack.push(out);
        return;
    }
    if (subOp >= 199 && subOp <= 202) { // i64x2.extend_{low,high}_i32x4_{s,u}
        const a = valueStack.pop()! as Uint8Array, dvA = dvOf(a);
        const out = new Uint8Array(16), dvO = new DataView(out.buffer);
        const base = (subOp - 199) & 1 ? 2 : 0;
        const unsigned = subOp >= 201;
        for (let i = 0; i < 2; i++) {
            const off = (base + i) * 4;
            writeI64Lane(dvO, i * 8, BigInt(unsigned ? dvA.getUint32(off, true) : dvA.getInt32(off, true)));
        }
        valueStack.push(out);
        return;
    }
    if (subOp >= 220 && subOp <= 223) { // i64x2.extmul_{low,high}_i32x4_{s,u}
        const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
        const dvA = dvOf(a), dvB = dvOf(b);
        const out = new Uint8Array(16), dvO = new DataView(out.buffer);
        const base = (subOp - 220) & 1 ? 2 : 0;
        const unsigned = subOp >= 222;
        for (let i = 0; i < 2; i++) {
            const off = (base + i) * 4;
            const x = BigInt(unsigned ? dvA.getUint32(off, true) : dvA.getInt32(off, true));
            const y = BigInt(unsigned ? dvB.getUint32(off, true) : dvB.getInt32(off, true));
            writeI64Lane(dvO, i * 8, x * y);
        }
        valueStack.push(out);
        return;
    }

    switch (subOp) {
        // --- Swizzle & Splats ---
        case 14: { // i8x16.swizzle
            const s = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
            const out = new Uint8Array(16);
            for (let i = 0; i < 16; i++) { const idx = s[i]!; out[i] = idx < 16 ? a[idx]! : 0; }
            valueStack.push(out);
            return;
        }
        case 15: { // i8x16.splat
            const out = new Uint8Array(16);
            out.fill((valueStack.pop()! as number) & 0xFF);
            valueStack.push(out);
            return;
        }
        case 16: { // i16x8.splat
            const v = valueStack.pop()! as number, out = new Uint8Array(16), dv = new DataView(out.buffer);
            for (let i = 0; i < 8; i++) dv.setInt16(i * 2, v, true);
            valueStack.push(out);
            return;
        }
        case 17: { // i32x4.splat
            const v = valueStack.pop()! as number, out = new Uint8Array(16), dv = new DataView(out.buffer);
            for (let i = 0; i < 4; i++) dv.setInt32(i * 4, v, true);
            valueStack.push(out);
            return;
        }
        case 18: { // i64x2.splat
            const v = valueStack.pop()! as bigint, out = new Uint8Array(16), dv = new DataView(out.buffer);
            writeI64Lane(dv, 0, v); writeI64Lane(dv, 8, v);
            valueStack.push(out);
            return;
        }
        case 19: { // f32x4.splat
            const v = valueStack.pop()! as number, out = new Uint8Array(16), dv = new DataView(out.buffer);
            for (let i = 0; i < 4; i++) dv.setFloat32(i * 4, v, true);
            valueStack.push(out);
            return;
        }
        case 20: { // f64x2.splat
            const v = valueStack.pop()! as number, out = new Uint8Array(16), dv = new DataView(out.buffer);
            dv.setFloat64(0, v, true); dv.setFloat64(8, v, true);
            valueStack.push(out);
            return;
        }

        // --- Bitwise & v128.any_true ---
        case 77: { // v128.not
            const a = valueStack.pop()! as Uint8Array, out = new Uint8Array(16);
            for (let i = 0; i < 16; i++) out[i] = (~a[i]!) & 0xFF;
            valueStack.push(out);
            return;
        }
        case 78: case 79: case 80: case 81: { // v128.{and,andnot,or,xor}
            const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
            const out = new Uint8Array(16);
            for (let i = 0; i < 16; i++) {
                out[i] = subOp === 78 ? (a[i]! & b[i]!)
                    : subOp === 79 ? (a[i]! & ((~b[i]!) & 0xFF))
                    : subOp === 80 ? (a[i]! | b[i]!)
                    : (a[i]! ^ b[i]!);
            }
            valueStack.push(out);
            return;
        }
        case 82: { // v128.bitselect
            const c = valueStack.pop()! as Uint8Array;
            const v2 = valueStack.pop()! as Uint8Array;
            const v1 = valueStack.pop()! as Uint8Array;
            const out = new Uint8Array(16);
            for (let i = 0; i < 16; i++) out[i] = (v1[i]! & c[i]!) | (v2[i]! & ((~c[i]!) & 0xFF));
            valueStack.push(out);
            return;
        }
        case 83: { // v128.any_true
            const a = valueStack.pop()! as Uint8Array;
            let any = 0;
            for (let i = 0; i < 16; i++) if (a[i] !== 0) { any = 1; break; }
            valueStack.push(any);
            return;
        }

        // --- Float demote / promote ---
        case 94: { // f32x4.demote_f64x2_zero
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            dvO.setFloat32(0, dvA.getFloat64(0, true), true);
            dvO.setFloat32(4, dvA.getFloat64(8, true), true);
            valueStack.push(out);
            return;
        }
        case 95: { // f64x2.promote_low_f32x4
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            dvO.setFloat64(0, dvA.getFloat32(0, true), true);
            dvO.setFloat64(8, dvA.getFloat32(4, true), true);
            valueStack.push(out);
            return;
        }

        // --- i8x16 unary, narrow, shifts, arithmetic ---
        case 96: case 97: case 98: { // i8x16.{abs,neg,popcnt}
            const a = valueStack.pop()! as Uint8Array, dvA = dvOf(a), out = new Uint8Array(16);
            for (let i = 0; i < 16; i++) {
                if (subOp === 96) { const x = dvA.getInt8(i); out[i] = (x < 0 ? -x : x) & 0xFF; }
                else if (subOp === 97) out[i] = (-a[i]!) & 0xFF;
                else out[i] = popcnt8(a[i]!);
            }
            valueStack.push(out);
            return;
        }
        case 99: { // i8x16.all_true
            const a = valueStack.pop()! as Uint8Array;
            let all = 1;
            for (let i = 0; i < 16; i++) if (a[i] === 0) { all = 0; break; }
            valueStack.push(all);
            return;
        }
        case 100: { // i8x16.bitmask
            const a = valueStack.pop()! as Uint8Array;
            let mask = 0;
            for (let i = 0; i < 16; i++) if ((a[i]! & 0x80) !== 0) mask |= (1 << i);
            valueStack.push(mask);
            return;
        }
        case 101: case 102: { // i8x16.narrow_i16x8_{s,u}
            const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
            const dvA = dvOf(a), dvB = dvOf(b), out = new Uint8Array(16);
            const lo = subOp === 101 ? -128 : 0, hi = subOp === 101 ? 127 : 255;
            for (let i = 0; i < 8; i++) {
                out[i] = clamp(dvA.getInt16(i * 2, true), lo, hi) & 0xFF;
                out[i + 8] = clamp(dvB.getInt16(i * 2, true), lo, hi) & 0xFF;
            }
            valueStack.push(out);
            return;
        }
        case 103: valueStack.push(simdFloatUnary(valueStack.pop()! as Uint8Array, false, Math.ceil)); return;
        case 104: valueStack.push(simdFloatUnary(valueStack.pop()! as Uint8Array, false, Math.floor)); return;
        case 105: valueStack.push(simdFloatUnary(valueStack.pop()! as Uint8Array, false, Math.trunc)); return;
        case 106: valueStack.push(simdFloatUnary(valueStack.pop()! as Uint8Array, false, roundNearestEven)); return;
        case 107: case 108: case 109: { // i8x16.{shl,shr_s,shr_u}
            const s = (valueStack.pop()! as number) & 7;
            const a = valueStack.pop()! as Uint8Array, dvA = dvOf(a), out = new Uint8Array(16);
            for (let i = 0; i < 16; i++) {
                out[i] = subOp === 107 ? ((a[i]! << s) & 0xFF)
                    : subOp === 108 ? ((dvA.getInt8(i) >> s) & 0xFF)
                    : (a[i]! >>> s);
            }
            valueStack.push(out);
            return;
        }
        case 110: case 111: case 112: case 113: case 114: case 115:
        case 118: case 119: case 120: case 121: case 123: { // i8x16 binary arithmetic
            const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
            const dvA = dvOf(a), dvB = dvOf(b), out = new Uint8Array(16);
            for (let i = 0; i < 16; i++) {
                if (subOp === 110) out[i] = (a[i]! + b[i]!) & 0xFF;
                else if (subOp === 111) out[i] = clamp(dvA.getInt8(i) + dvB.getInt8(i), -128, 127) & 0xFF;
                else if (subOp === 112) out[i] = clamp(a[i]! + b[i]!, 0, 255);
                else if (subOp === 113) out[i] = (a[i]! - b[i]!) & 0xFF;
                else if (subOp === 114) out[i] = clamp(dvA.getInt8(i) - dvB.getInt8(i), -128, 127) & 0xFF;
                else if (subOp === 115) out[i] = clamp(a[i]! - b[i]!, 0, 255);
                else if (subOp === 118) out[i] = Math.min(dvA.getInt8(i), dvB.getInt8(i)) & 0xFF;
                else if (subOp === 119) out[i] = Math.min(a[i]!, b[i]!);
                else if (subOp === 120) out[i] = Math.max(dvA.getInt8(i), dvB.getInt8(i)) & 0xFF;
                else if (subOp === 121) out[i] = Math.max(a[i]!, b[i]!);
                else out[i] = (a[i]! + b[i]! + 1) >> 1; // 123: avgr_u
            }
            valueStack.push(out);
            return;
        }
        case 116: valueStack.push(simdFloatUnary(valueStack.pop()! as Uint8Array, true, Math.ceil)); return;
        case 117: valueStack.push(simdFloatUnary(valueStack.pop()! as Uint8Array, true, Math.floor)); return;
        case 122: valueStack.push(simdFloatUnary(valueStack.pop()! as Uint8Array, true, Math.trunc)); return;
        case 148: valueStack.push(simdFloatUnary(valueStack.pop()! as Uint8Array, true, roundNearestEven)); return;

        // --- Pairwise extadd ---
        case 124: case 125: { // i16x8.extadd_pairwise_i8x16_{s,u}
            const a = valueStack.pop()! as Uint8Array, dvA = dvOf(a);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 8; i++) {
                if (subOp === 124) dvO.setInt16(i * 2, dvA.getInt8(i * 2) + dvA.getInt8(i * 2 + 1), true);
                else dvO.setUint16(i * 2, a[i * 2]! + a[i * 2 + 1]!, true);
            }
            valueStack.push(out);
            return;
        }
        case 126: case 127: { // i32x4.extadd_pairwise_i16x8_{s,u}
            const a = valueStack.pop()! as Uint8Array, dvA = dvOf(a);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 4; i++) {
                if (subOp === 126) dvO.setInt32(i * 4, dvA.getInt16(i * 4, true) + dvA.getInt16(i * 4 + 2, true), true);
                else dvO.setUint32(i * 4, dvA.getUint16(i * 4, true) + dvA.getUint16(i * 4 + 2, true), true);
            }
            valueStack.push(out);
            return;
        }

        // --- i16x8 unary, narrow, shifts, arithmetic ---
        case 128: case 129: { // i16x8.{abs,neg}
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 8; i++) {
                const x = dvA.getInt16(i * 2, true);
                dvO.setInt16(i * 2, subOp === 128 ? (x < 0 ? -x : x) : -x, true);
            }
            valueStack.push(out);
            return;
        }
        case 131: { // i16x8.all_true
            const dv = dvOf(valueStack.pop()! as Uint8Array);
            let all = 1;
            for (let i = 0; i < 8; i++) if (dv.getUint16(i * 2, true) === 0) { all = 0; break; }
            valueStack.push(all);
            return;
        }
        case 132: { // i16x8.bitmask
            const dv = dvOf(valueStack.pop()! as Uint8Array);
            let mask = 0;
            for (let i = 0; i < 8; i++) if (dv.getInt16(i * 2, true) < 0) mask |= (1 << i);
            valueStack.push(mask);
            return;
        }
        case 133: case 134: { // i16x8.narrow_i32x4_{s,u}
            const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
            const dvA = dvOf(a), dvB = dvOf(b);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            const signed = subOp === 133;
            const lo = signed ? -32768 : 0, hi = signed ? 32767 : 65535;
            for (let i = 0; i < 4; i++) {
                const va = clamp(dvA.getInt32(i * 4, true), lo, hi);
                const vb = clamp(dvB.getInt32(i * 4, true), lo, hi);
                if (signed) {
                    dvO.setInt16(i * 2, va, true);
                    dvO.setInt16((i + 4) * 2, vb, true);
                } else {
                    dvO.setUint16(i * 2, va, true);
                    dvO.setUint16((i + 4) * 2, vb, true);
                }
            }
            valueStack.push(out);
            return;
        }
        case 139: case 140: case 141: { // i16x8.{shl,shr_s,shr_u}
            const s = (valueStack.pop()! as number) & 15;
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 8; i++) {
                if (subOp === 139) dvO.setUint16(i * 2, (dvA.getUint16(i * 2, true) << s) & 0xFFFF, true);
                else if (subOp === 140) dvO.setInt16(i * 2, dvA.getInt16(i * 2, true) >> s, true);
                else dvO.setUint16(i * 2, dvA.getUint16(i * 2, true) >>> s, true);
            }
            valueStack.push(out);
            return;
        }
        case 130: case 142: case 143: case 144: case 145: case 146: case 147:
        case 149: case 150: case 151: case 152: case 153: case 155: { // i16x8 binary arithmetic
            const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
            const dvA = dvOf(a), dvB = dvOf(b);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 8; i++) {
                const off = i * 2;
                if (subOp === 130) { // q15mulr_sat_s
                    dvO.setInt16(off, clamp((dvA.getInt16(off, true) * dvB.getInt16(off, true) + 0x4000) >> 15, -32768, 32767), true);
                } else if (subOp === 142) dvO.setInt16(off, dvA.getInt16(off, true) + dvB.getInt16(off, true), true);
                else if (subOp === 143) dvO.setInt16(off, clamp(dvA.getInt16(off, true) + dvB.getInt16(off, true), -32768, 32767), true);
                else if (subOp === 144) dvO.setUint16(off, clamp(dvA.getUint16(off, true) + dvB.getUint16(off, true), 0, 65535), true);
                else if (subOp === 145) dvO.setInt16(off, dvA.getInt16(off, true) - dvB.getInt16(off, true), true);
                else if (subOp === 146) dvO.setInt16(off, clamp(dvA.getInt16(off, true) - dvB.getInt16(off, true), -32768, 32767), true);
                else if (subOp === 147) dvO.setUint16(off, clamp(dvA.getUint16(off, true) - dvB.getUint16(off, true), 0, 65535), true);
                else if (subOp === 149) dvO.setInt16(off, dvA.getInt16(off, true) * dvB.getInt16(off, true), true);
                else if (subOp === 150) dvO.setInt16(off, Math.min(dvA.getInt16(off, true), dvB.getInt16(off, true)), true);
                else if (subOp === 151) dvO.setUint16(off, Math.min(dvA.getUint16(off, true), dvB.getUint16(off, true)), true);
                else if (subOp === 152) dvO.setInt16(off, Math.max(dvA.getInt16(off, true), dvB.getInt16(off, true)), true);
                else if (subOp === 153) dvO.setUint16(off, Math.max(dvA.getUint16(off, true), dvB.getUint16(off, true)), true);
                else dvO.setUint16(off, (dvA.getUint16(off, true) + dvB.getUint16(off, true) + 1) >> 1, true); // 155: avgr_u
            }
            valueStack.push(out);
            return;
        }

        // --- i32x4 unary, shifts, arithmetic, dot ---
        case 160: case 161: { // i32x4.{abs,neg}
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 4; i++) {
                const x = dvA.getInt32(i * 4, true);
                dvO.setInt32(i * 4, (subOp === 160 ? (x < 0 ? -x : x) : -x) | 0, true);
            }
            valueStack.push(out);
            return;
        }
        case 163: { // i32x4.all_true
            const dv = dvOf(valueStack.pop()! as Uint8Array);
            let all = 1;
            for (let i = 0; i < 4; i++) if (dv.getInt32(i * 4, true) === 0) { all = 0; break; }
            valueStack.push(all);
            return;
        }
        case 164: { // i32x4.bitmask
            const dv = dvOf(valueStack.pop()! as Uint8Array);
            let mask = 0;
            for (let i = 0; i < 4; i++) if (dv.getInt32(i * 4, true) < 0) mask |= (1 << i);
            valueStack.push(mask);
            return;
        }
        case 171: case 172: case 173: { // i32x4.{shl,shr_s,shr_u}
            const s = (valueStack.pop()! as number) & 31;
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 4; i++) {
                if (subOp === 171) dvO.setInt32(i * 4, dvA.getInt32(i * 4, true) << s, true);
                else if (subOp === 172) dvO.setInt32(i * 4, dvA.getInt32(i * 4, true) >> s, true);
                else dvO.setUint32(i * 4, dvA.getUint32(i * 4, true) >>> s, true);
            }
            valueStack.push(out);
            return;
        }
        case 174: case 177: case 181: case 182: case 183: case 184: case 185: { // i32x4 binary
            const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
            const dvA = dvOf(a), dvB = dvOf(b);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 4; i++) {
                const off = i * 4;
                if (subOp === 174) dvO.setInt32(off, (dvA.getInt32(off, true) + dvB.getInt32(off, true)) | 0, true);
                else if (subOp === 177) dvO.setInt32(off, (dvA.getInt32(off, true) - dvB.getInt32(off, true)) | 0, true);
                else if (subOp === 181) dvO.setInt32(off, Math.imul(dvA.getInt32(off, true), dvB.getInt32(off, true)), true);
                else if (subOp === 182) dvO.setInt32(off, Math.min(dvA.getInt32(off, true), dvB.getInt32(off, true)), true);
                else if (subOp === 183) dvO.setUint32(off, Math.min(dvA.getUint32(off, true), dvB.getUint32(off, true)), true);
                else if (subOp === 184) dvO.setInt32(off, Math.max(dvA.getInt32(off, true), dvB.getInt32(off, true)), true);
                else dvO.setUint32(off, Math.max(dvA.getUint32(off, true), dvB.getUint32(off, true)), true);
            }
            valueStack.push(out);
            return;
        }
        case 186: { // i32x4.dot_i16x8_s
            const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
            const dvA = dvOf(a), dvB = dvOf(b);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 4; i++) {
                const p0 = dvA.getInt16(i * 4, true) * dvB.getInt16(i * 4, true);
                const p1 = dvA.getInt16(i * 4 + 2, true) * dvB.getInt16(i * 4 + 2, true);
                dvO.setInt32(i * 4, (p0 + p1) | 0, true);
            }
            valueStack.push(out);
            return;
        }

        // --- i64x2 unary, shifts, arithmetic ---
        case 192: case 193: { // i64x2.{abs,neg}
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 2; i++) {
                const x = readI64Lane(dvA, i * 8);
                writeI64Lane(dvO, i * 8, BigInt.asIntN(64, subOp === 192 ? (x < 0n ? -x : x) : -x));
            }
            valueStack.push(out);
            return;
        }
        case 195: { // i64x2.all_true
            const dv = dvOf(valueStack.pop()! as Uint8Array);
            const nz0 = (dv.getUint32(0, true) | dv.getUint32(4, true)) !== 0;
            const nz1 = (dv.getUint32(8, true) | dv.getUint32(12, true)) !== 0;
            valueStack.push(nz0 && nz1 ? 1 : 0);
            return;
        }
        case 196: { // i64x2.bitmask
            const dv = dvOf(valueStack.pop()! as Uint8Array);
            let mask = 0;
            if (dv.getInt32(4, true) < 0) mask |= 1;
            if (dv.getInt32(12, true) < 0) mask |= 2;
            valueStack.push(mask);
            return;
        }
        case 203: case 204: case 205: { // i64x2.{shl,shr_s,shr_u}
            const s = BigInt((valueStack.pop()! as number) & 63);
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 2; i++) {
                const x = readI64Lane(dvA, i * 8);
                const r = subOp === 203 ? BigInt.asIntN(64, x << s)
                    : subOp === 204 ? (x >> s)
                    : BigInt.asIntN(64, BigInt.asUintN(64, x) >> s);
                writeI64Lane(dvO, i * 8, r);
            }
            valueStack.push(out);
            return;
        }
        case 206: case 209: case 213: { // i64x2.{add,sub,mul}
            const b = valueStack.pop()! as Uint8Array, a = valueStack.pop()! as Uint8Array;
            const dvA = dvOf(a), dvB = dvOf(b);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 2; i++) {
                const x = readI64Lane(dvA, i * 8), y = readI64Lane(dvB, i * 8);
                const r = subOp === 206 ? x + y : subOp === 209 ? x - y : x * y;
                writeI64Lane(dvO, i * 8, BigInt.asIntN(64, r));
            }
            valueStack.push(out);
            return;
        }

        // --- f32x4 & f64x2 sign-bit abs/neg & sqrt ---
        case 224: case 225: { // f32x4.{abs,neg} (bit-exact on NaNs)
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 4; i++) {
                const bits = dvA.getUint32(i * 4, true);
                dvO.setUint32(i * 4, subOp === 224 ? (bits & 0x7FFFFFFF) : ((bits ^ 0x80000000) >>> 0), true);
            }
            valueStack.push(out);
            return;
        }
        case 227: valueStack.push(simdFloatUnary(valueStack.pop()! as Uint8Array, false, Math.sqrt)); return;
        case 236: case 237: { // f64x2.{abs,neg} (bit-exact on NaNs)
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 2; i++) {
                dvO.setUint32(i * 8, dvA.getUint32(i * 8, true), true);
                const hi = dvA.getUint32(i * 8 + 4, true);
                dvO.setUint32(i * 8 + 4, subOp === 236 ? (hi & 0x7FFFFFFF) : ((hi ^ 0x80000000) >>> 0), true);
            }
            valueStack.push(out);
            return;
        }
        case 239: valueStack.push(simdFloatUnary(valueStack.pop()! as Uint8Array, true, Math.sqrt)); return;

        // --- Int <-> Float conversions ---
        case 248: case 249: { // i32x4.trunc_sat_f32x4_{s,u}
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 4; i++) {
                const v = dvA.getFloat32(i * 4, true);
                if (subOp === 248) dvO.setInt32(i * 4, truncSatI32S(v), true);
                else dvO.setUint32(i * 4, truncSatI32U(v), true);
            }
            valueStack.push(out);
            return;
        }
        case 250: case 251: { // f32x4.convert_i32x4_{s,u}
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 4; i++) {
                dvO.setFloat32(i * 4, subOp === 250 ? dvA.getInt32(i * 4, true) : dvA.getUint32(i * 4, true), true);
            }
            valueStack.push(out);
            return;
        }
        case 252: case 253: { // i32x4.trunc_sat_f64x2_{s,u}_zero
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 2; i++) {
                const v = dvA.getFloat64(i * 8, true);
                if (subOp === 252) dvO.setInt32(i * 4, truncSatI32S(v), true);
                else dvO.setUint32(i * 4, truncSatI32U(v), true);
            }
            valueStack.push(out);
            return;
        }
        case 254: case 255: { // f64x2.convert_low_i32x4_{s,u}
            const dvA = dvOf(valueStack.pop()! as Uint8Array);
            const out = new Uint8Array(16), dvO = new DataView(out.buffer);
            for (let i = 0; i < 2; i++) {
                dvO.setFloat64(i * 8, subOp === 254 ? dvA.getInt32(i * 4, true) : dvA.getUint32(i * 4, true), true);
            }
            valueStack.push(out);
            return;
        }

        default:
            throw new Error("wasm_trap: unimplemented 0xfd sub-opcode " + subOp);
    }
}

function execute(
    func: RuntimeFunc,
    args: WasmValue[],
    allFuncs: RuntimeFunc[],
    memories: RuntimeMemory[],
    globals: RuntimeGlobal[],
    table: (RuntimeFunc | null)[],
    types: FuncType[],
    stepsRemaining: { count: number },
): WasmValue | undefined {
    if (func.kind === "imported") {
        return func.importFn!(...args) as WasmValue | undefined;
    }

    const body = func.body!;
    const code = body.code;
    const codeLen = code.length;

    // Initialize locals: params + declared locals
    const paramCount = func.type.params.length;
    const localCount = paramCount + body.locals.length;
    const locals: WasmValue[] = new Array(localCount);
    for (let i = 0; i < paramCount; i++) locals[i] = args[i]!;
    for (let i = 0; i < body.locals.length; i++) {
        const t = body.locals[i];
        locals[paramCount + i] = t === TYPE_I64 ? 0n : t === TYPE_V128 ? new Uint8Array(16) : 0;
    }

    // Value stack and control stack
    const valueStack: WasmValue[] = [];
    const controlStack: ControlFrame[] = [];
    let pc = 0;

    // Helpers to access memories by index (lazily, since buffer may grow)
    function getMemBuf(memIdx: number): DataView {
        const mem = memories[memIdx];
        if (!mem || !mem.buffer) throw new Error("wasm_trap: no memory");
        return new DataView(mem.buffer);
    }

    function getMemU8(memIdx: number): Uint8Array {
        const mem = memories[memIdx];
        if (!mem || !mem.buffer) throw new Error("wasm_trap: no memory");
        return new Uint8Array(mem.buffer);
    }

    function growMem(memIdx: number, delta: number): number {
        const mem = memories[memIdx];
        if (!mem || !mem.buffer) throw new Error("wasm_trap: no memory");
        if (typeof mem.grow !== "function") return -1;
        try {
            return mem.grow(delta >>> 0);
        } catch {
            return -1;
        }
    }

    // Pre-scan for block structure: find matching END/ELSE for each block-starting opcode
    // This avoids linear scanning during branches.
    const endMap = new Map<number, number>();   // blockStart → END pc
    const elseMap = new Map<number, number>();  // blockStart → ELSE pc

    function prescan(): void {
        const stack: number[] = [];
        for (let i = 0; i < codeLen; ) {
            const op = code[i]!;
            if (op === 0x02 || op === 0x03 || op === 0x04) { // block, loop, if
                stack.push(i);
                i += 1 + lebLength(code, i + 1); // skip blocktype (valtype or s33 typeidx)
            } else if (op === 0x05) { // else
                if (stack.length > 0) elseMap.set(stack[stack.length - 1]!, i);
                i++;
            } else if (op === 0x0B) { // end
                if (stack.length > 0) endMap.set(stack.pop()!, i);
                i++;
            } else {
                i += instrLength(code, i);
            }
        }
    }

    prescan();

    // Read LEB128 u32 from code at pc (updates pc)
    function readCodeU32(): number {
        let result = 0, shift = 0;
        for (;;) {
            const byte = code[pc++]!;
            result |= (byte & 0x7F) << shift;
            if ((byte & 0x80) === 0) return result >>> 0;
            shift += 7;
        }
    }

    function readCodeI32(): number {
        let result = 0, shift = 0;
        for (;;) {
            const byte = code[pc++]!;
            result |= (byte & 0x7F) << shift;
            shift += 7;
            if ((byte & 0x80) === 0) {
                if (shift < 32 && (byte & 0x40) !== 0) result |= -(1 << shift);
                return result | 0;
            }
        }
    }

    function readCodeI64(): bigint {
        let result = 0n, shift = 0n;
        for (;;) {
            const byte = code[pc++]!;
            result |= BigInt(byte & 0x7F) << shift;
            shift += 7n;
            if ((byte & 0x80) === 0) {
                if (shift < 64n && (byte & 0x40) !== 0) result |= -(1n << shift);
                return BigInt.asIntN(64, result);
            }
        }
    }

    function readCodeF32(): number {
        const bytes = code.slice(pc, pc + 4);
        pc += 4;
        return new Float32Array(bytes.buffer, bytes.byteOffset, 1)[0]!;
    }

    function readCodeF64(): number {
        const bytes = code.slice(pc, pc + 8);
        pc += 8;
        return new Float64Array(bytes.buffer, bytes.byteOffset, 1)[0]!;
    }

    function readMemArg(): { memIdx: number; offset: number } {
        const rawAlign = readCodeU32();
        const memIdx = (rawAlign & 0x40) !== 0 ? readCodeU32() : 0;
        const offset = readCodeU32();
        return { memIdx, offset };
    }

    // Push the implicit function body block
    const bodyArity = func.type.results.length;

    // Main execution loop
    while (pc < codeLen) {
        if (--stepsRemaining.count <= 0) {
            throw new Error("wasm_step_limit: exceeded maximum instructions");
        }

        const op = code[pc++]!;

        switch (op) {
            // --- Control ---
            case 0x00: // unreachable
                throw new Error("wasm_trap: unreachable");

            case 0x01: // nop
                break;

            case 0x02: { // block
                const blockType = code[pc++]!;
                const arity = blockType === TYPE_VOID ? 0 : 1;
                const blockStartPc = pc - 2; // the 0x02 position
                controlStack.push({
                    kind: "block", startPc: pc, endPc: endMap.get(blockStartPc) ?? codeLen,
                    elsePc: -1, arity, stackHeight: valueStack.length,
                });
                break;
            }

            case 0x03: { // loop
                void code[pc++]; // blocktype (consumed but unused for loops)
                const blockStartPc = pc - 2;
                controlStack.push({
                    kind: "loop", startPc: pc, endPc: endMap.get(blockStartPc) ?? codeLen,
                    elsePc: -1, arity: 0, stackHeight: valueStack.length,
                });
                break;
            }

            case 0x04: { // if
                const blockType = code[pc++]!;
                const arity = blockType === TYPE_VOID ? 0 : 1;
                const cond = valueStack.pop()! as number;
                const blockStartPc = pc - 2;
                const endPcVal = endMap.get(blockStartPc) ?? codeLen;
                const elsePcVal = elseMap.get(blockStartPc) ?? -1;
                controlStack.push({
                    kind: "if", startPc: pc, endPc: endPcVal,
                    elsePc: elsePcVal, arity, stackHeight: valueStack.length,
                });
                if (!cond) {
                    // Skip to else or end
                    pc = elsePcVal !== -1 ? elsePcVal + 1 : endPcVal + 1;
                    if (elsePcVal === -1) controlStack.pop();
                }
                break;
            }

            case 0x05: { // else
                // We hit else while executing the if-true branch — jump to end
                const frame = controlStack[controlStack.length - 1]!;
                pc = frame.endPc + 1;
                controlStack.pop();
                break;
            }

            case 0x0B: { // end
                if (controlStack.length === 0) {
                    // End of function body
                    if (bodyArity > 0 && valueStack.length > 0) return valueStack.pop()!;
                    return undefined;
                }
                controlStack.pop();
                break;
            }

            case 0x0C: { // br
                const depth = readCodeU32();
                branchTo(depth);
                break;
            }

            case 0x0D: { // br_if
                const depth = readCodeU32();
                const cond = valueStack.pop()! as number;
                if (cond) branchTo(depth);
                break;
            }

            case 0x0F: { // return
                if (bodyArity > 0 && valueStack.length > 0) return valueStack.pop()!;
                return undefined;
            }

            case 0x0E: { // br_table
                const n = readCodeU32();
                const idx = (valueStack.pop()! as number) >>> 0;
                let target = 0;
                for (let i = 0; i <= n; i++) {
                    const d = readCodeU32();
                    if (i === idx || i === n) { target = d; if (i === idx) break; }
                }
                branchTo(target);
                break;
            }

            case 0x10: { // call
                const funcIdx = readCodeU32();
                const target = allFuncs[funcIdx]!;
                const callArgs: WasmValue[] = [];
                for (let i = 0; i < target.type.params.length; i++) callArgs.unshift(valueStack.pop()!);
                const result = execute(target, callArgs, allFuncs, memories, globals, table, types, stepsRemaining);
                if (target.type.results.length > 0 && result !== undefined) valueStack.push(result);
                break;
            }

            case 0x11: { // call_indirect
                void readCodeU32(); // typeIdx (consumed, type checked at compile time)
                readCodeU32(); // table index (always 0)
                const tableIdx = valueStack.pop()! as number;
                const target = table[tableIdx];
                if (!target) throw new Error("wasm_trap: undefined element " + tableIdx);
                const callArgs: WasmValue[] = [];
                for (let i = 0; i < target.type.params.length; i++) callArgs.unshift(valueStack.pop()!);
                const result = execute(target, callArgs, allFuncs, memories, globals, table, types, stepsRemaining);
                if (target.type.results.length > 0 && result !== undefined) valueStack.push(result);
                break;
            }

            case 0x1A: // drop
                valueStack.pop();
                break;

            case 0x1B: { // select
                const cond = valueStack.pop()! as number;
                const ifFalse = valueStack.pop()!;
                const ifTrue = valueStack.pop()!;
                valueStack.push(cond !== 0 ? ifTrue : ifFalse);
                break;
            }

            // --- Variables ---
            case 0x20: valueStack.push(locals[readCodeU32()]!); break; // local.get
            case 0x21: locals[readCodeU32()] = valueStack.pop()!; break; // local.set
            case 0x22: locals[readCodeU32()] = valueStack[valueStack.length - 1]!; break; // local.tee
            case 0x23: valueStack.push(globals[readCodeU32()]!.value); break; // global.get
            case 0x24: globals[readCodeU32()]!.value = valueStack.pop()!; break; // global.set

            // --- Memory (multi-memory aware 0x28..0x3E) ---
            case 0x28: case 0x29: case 0x2A: case 0x2B:
            case 0x2C: case 0x2D: case 0x2E: case 0x2F:
            case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: {
                const { memIdx, offset } = readMemArg();
                const addr = ((valueStack.pop()! as number) >>> 0) + offset;
                try {
                    const view = getMemBuf(memIdx);
                    switch (op) {
                        case 0x28: valueStack.push(view.getInt32(addr, true)); break;
                        case 0x29: valueStack.push(readI64Lane(view, addr)); break;
                        case 0x2A: valueStack.push(view.getFloat32(addr, true)); break;
                        case 0x2B: valueStack.push(view.getFloat64(addr, true)); break;
                        case 0x2C: valueStack.push(view.getInt8(addr)); break;
                        case 0x2D: valueStack.push(view.getUint8(addr)); break;
                        case 0x2E: valueStack.push(view.getInt16(addr, true)); break;
                        case 0x2F: valueStack.push(view.getUint16(addr, true)); break;
                        case 0x30: valueStack.push(BigInt(view.getInt8(addr))); break;
                        case 0x31: valueStack.push(BigInt(view.getUint8(addr))); break;
                        case 0x32: valueStack.push(BigInt(view.getInt16(addr, true))); break;
                        case 0x33: valueStack.push(BigInt(view.getUint16(addr, true))); break;
                        case 0x34: valueStack.push(BigInt(view.getInt32(addr, true))); break;
                        case 0x35: valueStack.push(BigInt(view.getUint32(addr, true))); break;
                    }
                } catch { throw new Error("wasm_trap: out of bounds memory access"); }
                break;
            }
            case 0x36: case 0x37: case 0x38: case 0x39:
            case 0x3A: case 0x3B: case 0x3C: case 0x3D: case 0x3E: {
                const { memIdx, offset } = readMemArg();
                const val = valueStack.pop()!;
                const addr = ((valueStack.pop()! as number) >>> 0) + offset;
                try {
                    const view = getMemBuf(memIdx);
                    switch (op) {
                        case 0x36: view.setInt32(addr, val as number, true); break;
                        case 0x37: writeI64Lane(view, addr, val as bigint); break;
                        case 0x38: view.setFloat32(addr, val as number, true); break;
                        case 0x39: view.setFloat64(addr, val as number, true); break;
                        case 0x3A: view.setUint8(addr, (val as number) & 0xFF); break;
                        case 0x3B: view.setUint16(addr, (val as number) & 0xFFFF, true); break;
                        case 0x3C: view.setUint8(addr, Number((val as bigint) & 0xFFn)); break;
                        case 0x3D: view.setUint16(addr, Number((val as bigint) & 0xFFFFn), true); break;
                        case 0x3E: view.setUint32(addr, Number((val as bigint) & 0xFFFFFFFFn), true); break;
                    }
                } catch { throw new Error("wasm_trap: out of bounds memory access"); }
                break;
            }

            case 0x3F: { // memory.size
                const memIdx = readCodeU32();
                valueStack.push((getMemU8(memIdx).byteLength / 65536) | 0);
                break;
            }
            case 0x40: { // memory.grow
                const memIdx = readCodeU32();
                const delta = valueStack.pop()! as number;
                valueStack.push(growMem(memIdx, delta));
                break;
            }
            // --- Constants ---
            case 0x41: valueStack.push(readCodeI32()); break; // i32.const
            case 0x42: valueStack.push(readCodeI64()); break; // i64.const
            case 0x43: valueStack.push(readCodeF32()); break; // f32.const
            case 0x44: valueStack.push(readCodeF64()); break; // f64.const

            // --- i32 comparison ---
            case 0x45: valueStack.push((valueStack.pop()! as number) === 0 ? 1 : 0); break; // i32.eqz
            case 0x46: { const b = valueStack.pop()!, a = valueStack.pop()!; valueStack.push(a === b ? 1 : 0); break; } // i32.eq
            case 0x47: { const b = valueStack.pop()!, a = valueStack.pop()!; valueStack.push(a !== b ? 1 : 0); break; } // i32.ne
            case 0x48: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a < b ? 1 : 0); break; } // i32.lt_s
            case 0x49: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push((a >>> 0) < (b >>> 0) ? 1 : 0); break; } // i32.lt_u
            case 0x4A: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a > b ? 1 : 0); break; } // i32.gt_s
            case 0x4B: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push((a >>> 0) > (b >>> 0) ? 1 : 0); break; } // i32.gt_u
            case 0x4C: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a <= b ? 1 : 0); break; } // i32.le_s
            case 0x4D: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push((a >>> 0) <= (b >>> 0) ? 1 : 0); break; } // i32.le_u
            case 0x4E: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a >= b ? 1 : 0); break; } // i32.ge_s
            case 0x4F: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push((a >>> 0) >= (b >>> 0) ? 1 : 0); break; } // i32.ge_u

            // --- i64 comparison ---
            case 0x50: valueStack.push((valueStack.pop()! as bigint) === 0n ? 1 : 0); break; // i64.eqz
            case 0x51: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(a === b ? 1 : 0); break; }
            case 0x52: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(a !== b ? 1 : 0); break; }
            case 0x53: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(a < b ? 1 : 0); break; }
            case 0x54: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asUintN(64, a) < BigInt.asUintN(64, b) ? 1 : 0); break; }
            case 0x55: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(a > b ? 1 : 0); break; }
            case 0x56: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asUintN(64, a) > BigInt.asUintN(64, b) ? 1 : 0); break; }
            case 0x57: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(a <= b ? 1 : 0); break; }
            case 0x58: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asUintN(64, a) <= BigInt.asUintN(64, b) ? 1 : 0); break; }
            case 0x59: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(a >= b ? 1 : 0); break; }
            case 0x5A: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asUintN(64, a) >= BigInt.asUintN(64, b) ? 1 : 0); break; }

            // --- f64 comparison ---
            case 0x61: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a === b ? 1 : 0); break; }
            case 0x62: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a !== b ? 1 : 0); break; }
            case 0x63: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a < b ? 1 : 0); break; }
            case 0x64: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a > b ? 1 : 0); break; }
            case 0x65: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a <= b ? 1 : 0); break; }
            case 0x66: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a >= b ? 1 : 0); break; }

            // --- i32 arithmetic ---
            case 0x67: { const a = valueStack.pop()! as number; valueStack.push(Math.clz32(a)); break; } // i32.clz
            case 0x68: { // i32.ctz
                const a = (valueStack.pop()! as number) | 0;
                valueStack.push(a === 0 ? 32 : 31 - Math.clz32(a & -a));
                break;
            }
            case 0x69: { // i32.popcnt
                let x = (valueStack.pop()! as number) >>> 0;
                x = x - ((x >>> 1) & 0x55555555);
                x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
                valueStack.push((Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24));
                break;
            }
            case 0x6A: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push((a + b) | 0); break; }
            case 0x6B: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push((a - b) | 0); break; }
            case 0x6C: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(Math.imul(a, b)); break; }
            case 0x6D: { // i32.div_s
                const b = valueStack.pop()! as number, a = valueStack.pop()! as number;
                if (b === 0) throw new Error("wasm_trap: integer divide by zero");
                valueStack.push((a / b) | 0);
                break;
            }
            case 0x6F: { // i32.rem_s
                const b = valueStack.pop()! as number, a = valueStack.pop()! as number;
                if (b === 0) throw new Error("wasm_trap: integer divide by zero");
                valueStack.push(a % b);
                break;
            }
            case 0x71: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a & b); break; } // i32.and
            case 0x72: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a | b); break; } // i32.or
            case 0x73: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a ^ b); break; } // i32.xor
            case 0x74: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a << b); break; } // i32.shl
            case 0x75: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a >> b); break; } // i32.shr_s
            case 0x76: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push((a >>> b) | 0); break; } // i32.shr_u

            // --- i64 arithmetic & bitwise ---
            case 0x7C: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asIntN(64, a + b)); break; }
            case 0x7D: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asIntN(64, a - b)); break; }
            case 0x7E: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asIntN(64, a * b)); break; }
            case 0x7F: { // i64.div_s
                const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint;
                if (b === 0n) throw new Error("wasm_trap: integer divide by zero");
                if (a === -9223372036854775808n && b === -1n) throw new Error("wasm_trap: integer overflow");
                valueStack.push(BigInt.asIntN(64, a / b));
                break;
            }
            case 0x80: { // i64.div_u
                const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint;
                if (b === 0n) throw new Error("wasm_trap: integer divide by zero");
                valueStack.push(BigInt.asIntN(64, BigInt.asUintN(64, a) / BigInt.asUintN(64, b)));
                break;
            }
            case 0x81: { // i64.rem_s
                const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint;
                if (b === 0n) throw new Error("wasm_trap: integer divide by zero");
                valueStack.push(BigInt.asIntN(64, a % b));
                break;
            }
            case 0x82: { // i64.rem_u
                const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint;
                if (b === 0n) throw new Error("wasm_trap: integer divide by zero");
                valueStack.push(BigInt.asIntN(64, BigInt.asUintN(64, a) % BigInt.asUintN(64, b)));
                break;
            }
            case 0x83: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asIntN(64, a & b)); break; } // i64.and
            case 0x84: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asIntN(64, a | b)); break; } // i64.or
            case 0x85: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asIntN(64, a ^ b)); break; } // i64.xor
            case 0x86: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asIntN(64, a << (b & 63n))); break; } // i64.shl
            case 0x87: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asIntN(64, a >> (b & 63n))); break; } // i64.shr_s
            case 0x88: { const b = valueStack.pop()! as bigint, a = valueStack.pop()! as bigint; valueStack.push(BigInt.asIntN(64, BigInt.asUintN(64, a) >> (b & 63n))); break; } // i64.shr_u

            // --- f64 arithmetic ---
            case 0x99: valueStack.push(Math.abs(valueStack.pop()! as number)); break; // f64.abs
            case 0x9A: valueStack.push(-(valueStack.pop()! as number)); break; // f64.neg
            case 0x9B: valueStack.push(Math.ceil(valueStack.pop()! as number)); break; // f64.ceil
            case 0x9C: valueStack.push(Math.floor(valueStack.pop()! as number)); break; // f64.floor
            case 0x9D: valueStack.push(Math.trunc(valueStack.pop()! as number)); break; // f64.trunc
            case 0x9E: valueStack.push(roundNearestEven(valueStack.pop()! as number)); break; // f64.nearest
            case 0x9F: valueStack.push(Math.sqrt(valueStack.pop()! as number)); break; // f64.sqrt
            case 0xA0: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a + b); break; }
            case 0xA1: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a - b); break; }
            case 0xA2: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a * b); break; }
            case 0xA3: { const b = valueStack.pop()! as number, a = valueStack.pop()! as number; valueStack.push(a / b); break; }

            // --- Conversions & Reinterprets ---
            case 0xA7: valueStack.push(Number(BigInt.asIntN(32, valueStack.pop()! as bigint))); break; // i32.wrap_i64
            case 0xAA: { // i32.trunc_f64_s
                const v = valueStack.pop()! as number;
                if (Number.isNaN(v)) throw new Error("wasm_trap: invalid conversion to integer");
                const t = Math.trunc(v);
                if (t < -2147483648 || t > 2147483647) throw new Error("wasm_trap: integer overflow");
                valueStack.push(t | 0);
                break;
            }
            case 0xAC: valueStack.push(BigInt((valueStack.pop()! as number) | 0)); break; // i64.extend_i32_s
            case 0xAD: valueStack.push(BigInt((valueStack.pop()! as number) >>> 0)); break; // i64.extend_i32_u
            case 0xB7: valueStack.push(valueStack.pop()! as number); break; // f64.convert_i32_s
            case 0xB9: valueStack.push(Number(valueStack.pop()! as bigint)); break; // f64.convert_i64_s
            case 0xBD: { // i64.reinterpret_f64
                const v = valueStack.pop()! as number;
                const tmp = new ArrayBuffer(8);
                const dv = new DataView(tmp);
                dv.setFloat64(0, v, true);
                const lo = dv.getUint32(0, true);
                const hi = dv.getInt32(4, true);
                valueStack.push((BigInt(hi) << 32n) | BigInt(lo));
                break;
            }
            case 0xBF: { // f64.reinterpret_i64
                const v = valueStack.pop()! as bigint;
                const tmp = new ArrayBuffer(8);
                const dv = new DataView(tmp);
                dv.setUint32(0, Number(v & 0xFFFFFFFFn), true);
                dv.setInt32(4, Number((v >> 32n) & 0xFFFFFFFFn), true);
                valueStack.push(dv.getFloat64(0, true));
                break;
            }

            // --- Prefixed operations (0xFC: saturating trunc + bulk memory) ---
            case 0xFC: {
                const subOp = readCodeU32();
                if (subOp === 0x02) { // i32.trunc_sat_f64_s
                    valueStack.push(truncSatI32S(valueStack.pop()! as number));
                    break;
                }
                if (subOp === 0x06) { // i64.trunc_sat_f64_s
                    const v = valueStack.pop()! as number;
                    if (Number.isNaN(v)) {
                        valueStack.push(0n);
                    } else if (v <= -9223372036854775808) {
                        valueStack.push(-9223372036854775808n);
                    } else if (v >= 9223372036854775808) {
                        valueStack.push(9223372036854775807n);
                    } else {
                        valueStack.push(BigInt(Math.trunc(v)));
                    }
                    break;
                }
                if (subOp === 0x0A) { // memory.copy
                    const dstMemIdx = readCodeU32();
                    const srcMemIdx = readCodeU32();
                    const len = (valueStack.pop()! as number) >>> 0;
                    const src = (valueStack.pop()! as number) >>> 0;
                    const dest = (valueStack.pop()! as number) >>> 0;
                    const dstU8 = getMemU8(dstMemIdx);
                    const srcU8 = getMemU8(srcMemIdx);
                    if (src + len > srcU8.length || dest + len > dstU8.length) {
                        throw new Error("wasm_trap: out of bounds memory access");
                    }
                    if (len > 0) {
                        if (dstU8.buffer === srcU8.buffer) {
                            dstU8.copyWithin(dest, src, src + len);
                        } else {
                            dstU8.set(srcU8.subarray(src, src + len), dest);
                        }
                    }
                    break;
                }
                if (subOp === 0x0B) { // memory.fill
                    const dstMemIdx = readCodeU32();
                    const len = (valueStack.pop()! as number) >>> 0;
                    const val = (valueStack.pop()! as number) & 0xFF;
                    const dest = (valueStack.pop()! as number) >>> 0;
                    const dstU8 = getMemU8(dstMemIdx);
                    if (dest + len > dstU8.length) {
                        throw new Error("wasm_trap: out of bounds memory access");
                    }
                    if (len > 0) {
                        dstU8.fill(val, dest, dest + len);
                    }
                    break;
                }
                throw new Error("wasm_trap: unimplemented 0xfc sub-opcode 0x" + subOp.toString(16));
            }

            // --- WASM 1.0 SIMD (0xFD prefix: v128) ---
            case 0xFD: {
                const subOp = readCodeU32();
                switch (subOp) {
                    case 0: { // v128.load
                        const { memIdx, offset } = readMemArg();
                        const addr = ((valueStack.pop()! as number) >>> 0) + offset;
                        const mem = getMemU8(memIdx);
                        if (addr + 16 > mem.length) throw new Error("wasm_trap: out of bounds memory access");
                        const out = new Uint8Array(16);
                        out.set(mem.subarray(addr, addr + 16));
                        valueStack.push(out);
                        break;
                    }
                    case 1: case 2: case 3: case 4: case 5: case 6: { // v128.load{8x8,16x4,32x2}_{s,u}
                        const { memIdx, offset } = readMemArg();
                        const addr = ((valueStack.pop()! as number) >>> 0) + offset;
                        const view = getMemBuf(memIdx);
                        if (addr + 8 > view.byteLength) throw new Error("wasm_trap: out of bounds memory access");
                        const out = new Uint8Array(16);
                        const dv = new DataView(out.buffer);
                        if (subOp === 1) {
                            for (let i = 0; i < 8; i++) dv.setInt16(i * 2, view.getInt8(addr + i), true);
                        } else if (subOp === 2) {
                            for (let i = 0; i < 8; i++) dv.setUint16(i * 2, view.getUint8(addr + i), true);
                        } else if (subOp === 3) {
                            for (let i = 0; i < 4; i++) dv.setInt32(i * 4, view.getInt16(addr + i * 2, true), true);
                        } else if (subOp === 4) {
                            for (let i = 0; i < 4; i++) dv.setUint32(i * 4, view.getUint16(addr + i * 2, true), true);
                        } else if (subOp === 5) {
                            for (let i = 0; i < 2; i++) writeI64Lane(dv, i * 8, BigInt(view.getInt32(addr + i * 4, true)));
                        } else {
                            for (let i = 0; i < 2; i++) writeI64Lane(dv, i * 8, BigInt(view.getUint32(addr + i * 4, true)));
                        }
                        valueStack.push(out);
                        break;
                    }
                    case 7: case 8: case 9: case 10: { // v128.load{8,16,32,64}_splat
                        const { memIdx, offset } = readMemArg();
                        const addr = ((valueStack.pop()! as number) >>> 0) + offset;
                        const width = 1 << (subOp - 7);
                        const mem = getMemU8(memIdx);
                        if (addr + width > mem.length) throw new Error("wasm_trap: out of bounds memory access");
                        const out = new Uint8Array(16);
                        for (let i = 0; i < 16; i += width) {
                            for (let j = 0; j < width; j++) out[i + j] = mem[addr + j]!;
                        }
                        valueStack.push(out);
                        break;
                    }
                    case 11: { // v128.store
                        const { memIdx, offset } = readMemArg();
                        const val = valueStack.pop()! as Uint8Array;
                        const addr = ((valueStack.pop()! as number) >>> 0) + offset;
                        const mem = getMemU8(memIdx);
                        if (addr + 16 > mem.length) throw new Error("wasm_trap: out of bounds memory access");
                        mem.set(val, addr);
                        break;
                    }
                    case 12: { // v128.const
                        const out = new Uint8Array(16);
                        out.set(code.subarray(pc, pc + 16));
                        pc += 16;
                        valueStack.push(out);
                        break;
                    }
                    case 13: { // i8x16.shuffle
                        const lanes = code.subarray(pc, pc + 16);
                        pc += 16;
                        const b = valueStack.pop()! as Uint8Array;
                        const a = valueStack.pop()! as Uint8Array;
                        const out = new Uint8Array(16);
                        for (let i = 0; i < 16; i++) {
                            const idx = lanes[i]!;
                            out[i] = idx < 16 ? a[idx]! : b[idx - 16]!;
                        }
                        valueStack.push(out);
                        break;
                    }
                    case 21: { // i8x16.extract_lane_s
                        const lane = code[pc++]!;
                        valueStack.push(dvOf(valueStack.pop()! as Uint8Array).getInt8(lane));
                        break;
                    }
                    case 22: { // i8x16.extract_lane_u
                        const lane = code[pc++]!;
                        valueStack.push((valueStack.pop()! as Uint8Array)[lane]!);
                        break;
                    }
                    case 23: { // i8x16.replace_lane
                        const lane = code[pc++]!;
                        const x = valueStack.pop()! as number;
                        const out = new Uint8Array(valueStack.pop()! as Uint8Array);
                        out[lane] = x & 0xFF;
                        valueStack.push(out);
                        break;
                    }
                    case 24: { // i16x8.extract_lane_s
                        const lane = code[pc++]!;
                        valueStack.push(dvOf(valueStack.pop()! as Uint8Array).getInt16(lane * 2, true));
                        break;
                    }
                    case 25: { // i16x8.extract_lane_u
                        const lane = code[pc++]!;
                        valueStack.push(dvOf(valueStack.pop()! as Uint8Array).getUint16(lane * 2, true));
                        break;
                    }
                    case 26: { // i16x8.replace_lane
                        const lane = code[pc++]!;
                        const x = valueStack.pop()! as number;
                        const out = new Uint8Array(valueStack.pop()! as Uint8Array);
                        new DataView(out.buffer).setInt16(lane * 2, x, true);
                        valueStack.push(out);
                        break;
                    }
                    case 27: { // i32x4.extract_lane
                        const lane = code[pc++]!;
                        valueStack.push(dvOf(valueStack.pop()! as Uint8Array).getInt32(lane * 4, true));
                        break;
                    }
                    case 28: { // i32x4.replace_lane
                        const lane = code[pc++]!;
                        const x = valueStack.pop()! as number;
                        const out = new Uint8Array(valueStack.pop()! as Uint8Array);
                        new DataView(out.buffer).setInt32(lane * 4, x, true);
                        valueStack.push(out);
                        break;
                    }
                    case 29: { // i64x2.extract_lane
                        const lane = code[pc++]!;
                        valueStack.push(readI64Lane(dvOf(valueStack.pop()! as Uint8Array), lane * 8));
                        break;
                    }
                    case 30: { // i64x2.replace_lane
                        const lane = code[pc++]!;
                        const x = valueStack.pop()! as bigint;
                        const out = new Uint8Array(valueStack.pop()! as Uint8Array);
                        writeI64Lane(new DataView(out.buffer), lane * 8, x);
                        valueStack.push(out);
                        break;
                    }
                    case 31: { // f32x4.extract_lane
                        const lane = code[pc++]!;
                        valueStack.push(dvOf(valueStack.pop()! as Uint8Array).getFloat32(lane * 4, true));
                        break;
                    }
                    case 32: { // f32x4.replace_lane
                        const lane = code[pc++]!;
                        const x = valueStack.pop()! as number;
                        const out = new Uint8Array(valueStack.pop()! as Uint8Array);
                        new DataView(out.buffer).setFloat32(lane * 4, x, true);
                        valueStack.push(out);
                        break;
                    }
                    case 33: { // f64x2.extract_lane
                        const lane = code[pc++]!;
                        valueStack.push(dvOf(valueStack.pop()! as Uint8Array).getFloat64(lane * 8, true));
                        break;
                    }
                    case 34: { // f64x2.replace_lane
                        const lane = code[pc++]!;
                        const x = valueStack.pop()! as number;
                        const out = new Uint8Array(valueStack.pop()! as Uint8Array);
                        new DataView(out.buffer).setFloat64(lane * 8, x, true);
                        valueStack.push(out);
                        break;
                    }
                    case 84: case 85: case 86: case 87: { // v128.load{8,16,32,64}_lane
                        const { memIdx, offset } = readMemArg();
                        const lane = code[pc++]!;
                        const width = 1 << (subOp - 84);
                        const vec = valueStack.pop()! as Uint8Array;
                        const addr = ((valueStack.pop()! as number) >>> 0) + offset;
                        const mem = getMemU8(memIdx);
                        if (addr + width > mem.length) throw new Error("wasm_trap: out of bounds memory access");
                        const out = new Uint8Array(vec);
                        out.set(mem.subarray(addr, addr + width), lane * width);
                        valueStack.push(out);
                        break;
                    }
                    case 88: case 89: case 90: case 91: { // v128.store{8,16,32,64}_lane
                        const { memIdx, offset } = readMemArg();
                        const lane = code[pc++]!;
                        const width = 1 << (subOp - 88);
                        const vec = valueStack.pop()! as Uint8Array;
                        const addr = ((valueStack.pop()! as number) >>> 0) + offset;
                        const mem = getMemU8(memIdx);
                        if (addr + width > mem.length) throw new Error("wasm_trap: out of bounds memory access");
                        mem.set(vec.subarray(lane * width, lane * width + width), addr);
                        break;
                    }
                    case 92: case 93: { // v128.load{32,64}_zero
                        const { memIdx, offset } = readMemArg();
                        const width = subOp === 92 ? 4 : 8;
                        const addr = ((valueStack.pop()! as number) >>> 0) + offset;
                        const mem = getMemU8(memIdx);
                        if (addr + width > mem.length) throw new Error("wasm_trap: out of bounds memory access");
                        const out = new Uint8Array(16);
                        out.set(mem.subarray(addr, addr + width), 0);
                        valueStack.push(out);
                        break;
                    }
                    default:
                        execSimdPureOp(subOp, valueStack);
                        break;
                }
                break;
            }

            default:
                throw new Error("wasm_trap: unimplemented opcode 0x" + op.toString(16).padStart(2, "0"));
        }
    }

    // Fell off end of function
    if (bodyArity > 0 && valueStack.length > 0) return valueStack.pop()!;
    return undefined;

    // --- Branch helper ---
    function branchTo(depth: number): void {
        if (depth >= controlStack.length) {
            // Branch past all control frames = return from function
            pc = codeLen;
            return;
        }
        const targetIdx = controlStack.length - 1 - depth;
        const frame = controlStack[targetIdx]!;

        if (frame.kind === "loop") {
            // Branch to loop = restart loop body; unwind inner frames & stack
            pc = frame.startPc;
            controlStack.length = targetIdx + 1;
            valueStack.length = frame.stackHeight;
        } else {
            // Branch to block/if = jump to end, keeping only the frame's results
            pc = frame.endPc + 1;
            // Pop frames above target
            controlStack.length = targetIdx;
            const results = valueStack.slice(valueStack.length - frame.arity);
            valueStack.length = frame.stackHeight;
            for (const v of results) valueStack.push(v);
        }
    }
}

// =============================================================================
// Instruction Length Calculator (for prescan)
// =============================================================================

function instrLength(code: Uint8Array, pos: number): number {
    const op = code[pos]!;

    switch (op) {
        // Fixed-size instructions
        case 0x00: case 0x01: case 0x05: case 0x0B: case 0x0F: case 0x1A: case 0x1B:
        case 0x45: case 0x46: case 0x47: case 0x48: case 0x49: case 0x4A: case 0x4B: case 0x4C: case 0x4D: case 0x4E: case 0x4F:
        case 0x50: case 0x51: case 0x52: case 0x53: case 0x54: case 0x55: case 0x56: case 0x57: case 0x58: case 0x59: case 0x5A:
        case 0x61: case 0x62: case 0x63: case 0x64: case 0x65: case 0x66:
        case 0x6A: case 0x6B: case 0x6C: case 0x6D: case 0x6F: case 0x71: case 0x72:
        case 0x73: case 0x74: case 0x75: case 0x76:
        case 0x7C: case 0x7D: case 0x7E: case 0x7F: case 0x80: case 0x81: case 0x82:
        case 0x83: case 0x84: case 0x85: case 0x86: case 0x87: case 0x88:
        case 0x99: case 0x9A: case 0x9B: case 0x9C: case 0x9D: case 0x9E: case 0x9F:
        case 0xA0: case 0xA1: case 0xA2: case 0xA3:
        case 0xA7: case 0xAA: case 0xAC: case 0xAD:
        case 0xB7: case 0xB9: case 0xBD: case 0xBF:
            return 1;

        // block/loop/if: opcode + blocktype byte
        case 0x02: case 0x03: case 0x04:
            return 1 + lebLength(code, pos + 1);

        // memory.size/grow: opcode + memIdx(u32)
        case 0x3F: case 0x40:
            return 1 + lebLength(code, pos + 1);

        // br, br_if, call: opcode + LEB128 u32
        case 0x0C: case 0x0D: case 0x10:
        // local.get/set/tee, global.get/set: opcode + LEB128 u32
        case 0x20: case 0x21: case 0x22: case 0x23: case 0x24:
            return 1 + lebLength(code, pos + 1);

        // br_table: opcode + count + (count + 1) labels
        case 0x0E: {
            let p = pos + 1;
            const [n, l] = readU32At(code, p);
            p += l;
            for (let i = 0; i <= n; i++) p += lebLength(code, p);
            return p - pos;
        }

        // i32.const: opcode + LEB128 i32
        case 0x41:
            return 1 + lebLength(code, pos + 1);

        // i64.const: opcode + LEB128 i64
        case 0x42:
            return 1 + lebLength(code, pos + 1);

        // f32.const: opcode + 4 bytes
        case 0x43:
            return 5;

        // f64.const: opcode + 8 bytes
        case 0x44:
            return 9;

        // Memory ops (0x28..0x3E): opcode + align(u32) + [memIdx(u32) if align&0x40] + offset(u32)
        case 0x28: case 0x29: case 0x2A: case 0x2B: case 0x2C: case 0x2D: case 0x2E: case 0x2F:
        case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35:
        case 0x36: case 0x37: case 0x38: case 0x39: case 0x3A: case 0x3B: case 0x3C: case 0x3D: case 0x3E: {
            let p = pos + 1;
            const [rawAlign, alignLen] = readU32At(code, p);
            p += alignLen;
            if ((rawAlign & 0x40) !== 0) p += lebLength(code, p); // multi-memory index
            p += lebLength(code, p); // offset
            return p - pos;
        }

        // call_indirect: opcode + typeIdx(u32) + tableIdx(u32)
        case 0x11: {
            let p = pos + 1;
            p += lebLength(code, p); // typeIdx
            p += lebLength(code, p); // tableIdx
            return p - pos;
        }

        // Bulk memory ops (0xFC prefix + subOp u32 + immediates)
        case 0xFC: {
            const [subOp, subLen] = readU32At(code, pos + 1);
            let p = pos + 1 + subLen;
            if (subOp === 8 || subOp === 10 || subOp === 12 || subOp === 14) {
                p += lebLength(code, p);
                p += lebLength(code, p);
            } else if (
                subOp === 9 || subOp === 11 || subOp === 13
                || subOp === 15 || subOp === 16 || subOp === 17
            ) {
                p += lebLength(code, p);
            }
            return p - pos;
        }

        // WASM 1.0 SIMD ops (0xFD prefix + subOp u32 + immediates)
        case 0xFD: {
            const [subOp, subLen] = readU32At(code, pos + 1);
            let p = pos + 1 + subLen;
            if ((subOp >= 0 && subOp <= 11) || subOp === 92 || subOp === 93) {
                // memarg: align (with optional 0x40 multi-mem flag + memidx) + offset
                const [rawAlign, alignLen] = readU32At(code, p);
                p += alignLen;
                if ((rawAlign & 0x40) !== 0) p += lebLength(code, p);
                p += lebLength(code, p);
            } else if (subOp >= 84 && subOp <= 91) {
                // memarg + 1-byte lane index
                const [rawAlign, alignLen] = readU32At(code, p);
                p += alignLen;
                if ((rawAlign & 0x40) !== 0) p += lebLength(code, p);
                p += lebLength(code, p);
                p += 1;
            } else if (subOp === 12 || subOp === 13) {
                // v128.const / i8x16.shuffle: 16 bytes
                p += 16;
            } else if (subOp >= 21 && subOp <= 34) {
                // extract_lane* / replace_lane: 1-byte lane index
                p += 1;
            }
            return p - pos;
        }

        default:
            return 1; // Unknown — treat as 1 byte
    }
}

function readU32At(code: Uint8Array, pos: number): [number, number] {
    let result = 0, shift = 0, len = 0;
    while (pos + len < code.length) {
        const byte = code[pos + len]!;
        result |= (byte & 0x7F) << shift;
        len++;
        if ((byte & 0x80) === 0) return [result >>> 0, len];
        shift += 7;
    }
    return [result >>> 0, len];
}

function lebLength(code: Uint8Array, pos: number): number {
    let len = 0;
    while (pos + len < code.length) {
        if ((code[pos + len]! & 0x80) === 0) return len + 1;
        len++;
    }
    return len;
}

// =============================================================================
// Module Instantiation
// =============================================================================

export function wasmInstantiate(
    bytes: Uint8Array,
    importObject?: Record<string, Record<string, unknown>>,
    options?: WasmInterpreterOptions,
): WasmInterpreterResult {
    const maxSteps = options?.maxSteps ?? 10_000_000;
    const mod = parseModule(bytes);

    // --- Link imported functions ---
    const allFuncs: RuntimeFunc[] = [];
    for (const imp of mod.imports) {
        if (imp.kind === 0) { // function import
            const ns = importObject?.[imp.module];
            if (!ns) throw new Error(`wasm_link: missing import ${imp.module}.${imp.name}`);
            const fn = ns[imp.name];
            if (typeof fn !== "function") throw new Error(`wasm_link: missing import ${imp.module}.${imp.name}`);
            allFuncs.push({ type: mod.types[imp.typeIdx!]!, kind: "imported", importFn: fn as Function });
        }
    }

    // --- Add local functions ---
    for (let i = 0; i < mod.funcTypeIndices.length; i++) {
        allFuncs.push({
            type: mod.types[mod.funcTypeIndices[i]!]!,
            kind: "local",
            body: mod.bodies[i],
        });
    }

    // --- Memories (imported memories first, then defined memories) ---
    const memories: RuntimeMemory[] = [];
    for (const imp of mod.imports) {
        if (imp.kind === 2) {
            const ns = importObject?.[imp.module];
            const mem = ns?.[imp.name] as RuntimeMemory | undefined;
            if (!mem || !mem.buffer) {
                throw new Error(`wasm_link: missing import ${imp.module}.${imp.name}`);
            }
            memories.push(mem);
        }
    }
    for (const def of mod.memories) {
        const maxPages = def.max !== undefined ? def.max : 65536;
        const mem: RuntimeMemory = {
            buffer: new ArrayBuffer(def.initial * 65536),
            grow(delta: number): number {
                const d = delta >>> 0;
                const oldPages = (mem.buffer.byteLength / 65536) | 0;
                const newPages = oldPages + d;
                if (newPages > maxPages) return -1;
                if (d === 0) return oldPages;
                const next = new ArrayBuffer(newPages * 65536);
                new Uint8Array(next).set(new Uint8Array(mem.buffer));
                mem.buffer = next;
                return oldPages;
            },
        };
        memories.push(mem);
    }

    // --- Globals ---
    const globals: RuntimeGlobal[] = [];
    for (const g of mod.globals) {
        const value = evalConstExpr(g.initExpr);
        globals.push({ value: value as WasmValue, mutable: g.mutable });
    }

    // --- Table ---
    const tableSize = mod.tables.length > 0 ? mod.tables[0]!.initial : 0;
    const table: (RuntimeFunc | null)[] = new Array(tableSize).fill(null);

    // --- Initialize element segments ---
    for (const seg of mod.elements) {
        const offset = Number(evalConstExpr(seg.offsetExpr));
        for (let i = 0; i < seg.funcIndices.length; i++) {
            table[offset + i] = allFuncs[seg.funcIndices[i]!]!;
        }
    }

    // --- Initialize data segments ---
    for (const seg of mod.dataSegments) {
        if (!seg.offsetExpr) continue; // passive data segment
        const mem = memories[seg.memIdx];
        if (!mem) throw new Error(`wasm_trap: no memory ${seg.memIdx}`);
        const offset = Number(evalConstExpr(seg.offsetExpr)) >>> 0;
        const u8 = new Uint8Array(mem.buffer);
        if (offset + seg.data.length > u8.length) {
            throw new Error("wasm_trap: out of bounds memory access");
        }
        u8.set(seg.data, offset);
    }

    // --- Build exports ---
    const exports: Record<string, unknown> = {};
    for (const exp of mod.exports) {
        if (exp.kind === 0) { // function export
            const func = allFuncs[exp.index]!;
            exports[exp.name] = (...args: unknown[]) => {
                const stepsRemaining = { count: maxSteps };
                const wasmArgs: WasmValue[] = args.map((a, i) => {
                    const paramType = func.type.params[i];
                    if (paramType === TYPE_I64) return BigInt(a as number);
                    return a as number;
                });
                return execute(func, wasmArgs, allFuncs, memories, globals, table, mod.types, stepsRemaining);
            };
        } else if (exp.kind === 2) { // memory export
            const mem = memories[exp.index];
            if (!mem) throw new Error(`wasm_invalid: unknown memory index ${exp.index}`);
            exports[exp.name] = mem;
        }
    }

    return { instance: { exports } };
}
