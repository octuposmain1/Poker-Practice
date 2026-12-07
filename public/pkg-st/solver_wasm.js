/**
 * A solver instance for one game.
 */
export class Solver {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        SolverFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_solver_free(ptr, 0);
    }
    /**
     * Average strategies of the root region's decision nodes in input order: k × (input hand count) each.
     * @returns {Float32Array}
     */
    average() {
        const ret = wasm.solver_average(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * @returns {number}
     */
    dealt_cards() {
        const ret = wasm.solver_dealt_cards(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Exploitability of the average strategies, in chips per compatible pair of hands (river_cfr.js's `expl`).
     * @returns {number}
     */
    exploitability() {
        const ret = wasm.solver_exploitability(this.__wbg_ptr);
        return ret;
    }
    /**
     * Hands in the solver (the input's plus those added to close them under the suit symmetries).
     * @returns {number}
     */
    hands() {
        const ret = wasm.solver_hands(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Runs `count` DCFR iterations.
     * @param {number} count
     */
    iterate(count) {
        wasm.solver_iterate(this.__wbg_ptr, count);
    }
    /**
     * @returns {number}
     */
    iterations() {
        const ret = wasm.solver_iterations(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * All bytes held (storage, snapshot, scratch).
     * @returns {number}
     */
    memory_bytes() {
        const ret = wasm.solver_memory_bytes(this.__wbg_ptr);
        return ret;
    }
    /**
     * Builds the game (see game.rs for the arrays). `compressed`: 16-bit regrets and strategy sums;
     * `iso`: merge suit-isomorphic dealt cards; `lock_player` −1, or the player whose strategies `lock` fixes.
     * @param {Int32Array | number[]} nodes
     * @param {Int32Array | number[]} kids
     * @param {Float64Array | number[]} pay
     * @param {Uint8Array | number[]} cards
     * @param {Int32Array | number[]} score
     * @param {Float64Array | number[]} w0
     * @param {Float64Array | number[]} w1
     * @param {Uint8Array | number[]} board
     * @param {boolean} compressed
     * @param {boolean} iso
     * @param {number} lock_player
     * @param {Float64Array | number[]} lock
     */
    constructor(nodes, kids, pay, cards, score, w0, w1, board, compressed, iso, lock_player, lock) {
        const val10 = +compressed;
        const val11 = +iso;
        const val12 = +lock_player;
        let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7, ptr8, len8;
        try {
            ptr0 = passArray32ToWasm0(nodes, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray32ToWasm0(kids, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArrayF64ToWasm0(pay, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
            ptr3 = passArray8ToWasm0(cards, wasm.__wbindgen_malloc);
            len3 = WASM_VECTOR_LEN;
            ptr4 = passArray32ToWasm0(score, wasm.__wbindgen_malloc);
            len4 = WASM_VECTOR_LEN;
            ptr5 = passArrayF64ToWasm0(w0, wasm.__wbindgen_malloc);
            len5 = WASM_VECTOR_LEN;
            ptr6 = passArrayF64ToWasm0(w1, wasm.__wbindgen_malloc);
            len6 = WASM_VECTOR_LEN;
            ptr7 = passArray8ToWasm0(board, wasm.__wbindgen_malloc);
            len7 = WASM_VECTOR_LEN;
            ptr8 = passArrayF64ToWasm0(lock, wasm.__wbindgen_malloc);
            len8 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr8) { wasm.__wbindgen_free(ptr8, len8 * 8, 8); }
            if (ptr7) { wasm.__wbindgen_free(ptr7, len7 * 1, 1); }
            if (ptr6) { wasm.__wbindgen_free(ptr6, len6 * 8, 8); }
            if (ptr5) { wasm.__wbindgen_free(ptr5, len5 * 8, 8); }
            if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 4, 4); }
            if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 1, 1); }
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 8, 8); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.solver_new(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7, val10, val11, val12, ptr8, len8);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        SolverFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Values of the actions at decision node `id` (input id, on the root street) for the player to act there, with
     * both players on their average strategies: k × (input hand count), counterfactual (see Solver::node_values).
     * Empty if `id` is not such a node.
     * @param {number} id
     * @returns {Float32Array}
     */
    node_values(id) {
        const ret = wasm.solver_node_values(this.__wbg_ptr, id);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * Puts back the last snapshot; false if there is none.
     * @returns {boolean}
     */
    restore() {
        const ret = wasm.solver_restore(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Keeps a copy of the regrets and strategy sums (the keep-best rule).
     */
    snapshot() {
        wasm.solver_snapshot(this.__wbg_ptr);
    }
    /**
     * Dealt cards solved (representatives) and dealt cards in total.
     * @returns {number}
     */
    solved_cards() {
        const ret = wasm.solver_solved_cards(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Bytes of regrets and strategy sums.
     * @returns {number}
     */
    storage_bytes() {
        const ret = wasm.solver_storage_bytes(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    sum_pairs() {
        const ret = wasm.solver_sum_pairs(this.__wbg_ptr);
        return ret;
    }
    /**
     * Size of the suit symmetry group used (1: none).
     * @returns {number}
     */
    symmetry() {
        const ret = wasm.solver_symmetry(this.__wbg_ptr);
        return ret >>> 0;
    }
}
if (Symbol.dispose) Solver.prototype[Symbol.dispose] = Solver.prototype.free;

/**
 * Internal benchmark for tests/t_wasm.js: runs one vector kernel `reps` times on rows of `n` floats
 * (0 regret matching k = 3, 1 regret update, 2 strategy-sum update, 3 multiply, 4 multiply-add, 5 terminal
 * combination) and returns a checksum (so the work is not optimised away). Time it from JavaScript.
 * @param {number} which
 * @param {number} n
 * @param {number} reps
 * @returns {number}
 */
export function bench_kernel(which, n, reps) {
    const ret = wasm.bench_kernel(which, n, reps);
    return ret;
}

/**
 * The build's features: "simd128", "threads", comma separated.
 * @returns {string}
 */
export function features() {
    let deferred1_0;
    let deferred1_1;
    try {
        const ret = wasm.features();
        deferred1_0 = ret[0];
        deferred1_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
    }
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg_Error_208446807d0d1e30: function(arg0, arg1) {
            const ret = Error(getStringFromWasm0(arg0, arg1));
            return ret;
        },
        __wbg___wbindgen_throw_4c88d8bf264fd984: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            table.set(0, undefined);
            table.set(1024, undefined);
            table.set(1025, null);
            table.set(1026, true);
            table.set(1027, false);
        },
    };
    return {
        __proto__: null,
        "./solver_wasm_bg.js": import0,
    };
}

const SolverFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_solver_free(ptr, 1));

function getArrayF32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
    if (cachedFloat32ArrayMemory0 === null || cachedFloat32ArrayMemory0.byteLength === 0) {
        cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
    }
    return cachedFloat32ArrayMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let cachedUint32ArrayMemory0 = null;
function getUint32ArrayMemory0() {
    if (cachedUint32ArrayMemory0 === null || cachedUint32ArrayMemory0.byteLength === 0) {
        cachedUint32ArrayMemory0 = new Uint32Array(wasm.memory.buffer);
    }
    return cachedUint32ArrayMemory0;
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function passArray32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getUint32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF64ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 8, 8) >>> 0;
    getFloat64ArrayMemory0().set(arg, ptr / 8);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(bytes) {
    numBytesDecoded += bytes.length;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
        cachedTextDecoder.decode();
        numBytesDecoded = bytes.length;
    }
    return cachedTextDecoder.decode(bytes);
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedFloat32ArrayMemory0 = null;
    cachedFloat64ArrayMemory0 = null;
    cachedUint32ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

let __wbg_init_promise;
async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;
    if (__wbg_init_promise === undefined) {
        __wbg_init_promise = __wbg_init_once(module_or_path);
        __wbg_init_promise.catch(() => { __wbg_init_promise = undefined; });
    }
    return __wbg_init_promise;
}

async function __wbg_init_once(module_or_path) {

    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('solver_wasm_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
