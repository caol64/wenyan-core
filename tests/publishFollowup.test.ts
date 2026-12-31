import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpAdapter } from "../src/http.js";
import { WechatPublisher, type UploadCacheStorageAdapter, type CacheData } from "../src/publish.js";

function deferred() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    return { promise, release };
}
const image = () => new Blob(["synthetic PR36 follow-up bytes"], { type: "image/png" });
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
type Call = { name: string; token: string; id: number };
function fixture(transport: (call: Call) => Promise<boolean>, saveHook?: () => Promise<void>, clearHook?: () => Promise<void>) {
    const calls: Call[] = [];
    let persistent: CacheData = {};
    const fetch = vi.fn(async (input: RequestInfo, init?: RequestInit) => {
        const url = new URL(String(input));
        expect(url.hostname).toBe("api.weixin.qq.com");
        expect(url.pathname).toBe("/cgi-bin/material/add_material");
        const form = init?.body as FormData;
        const call = { name: (form.get("media") as File).name, token: url.searchParams.get("access_token")!, id: calls.length + 1 };
        calls.push(call);
        const ok = await transport(call);
        if (!ok) return new Response(JSON.stringify({ errcode: 40005, errmsg: "synthetic filename rejection" }));
        return new Response(JSON.stringify({ media_id: "mock-" + call.id, url: "https://mmbiz.qpic.cn/mock-" + call.id }));
    });
    const http: HttpAdapter = { fetch, createMultipart(field, file, filename) {
        const body = new FormData(); body.append(field, file, filename); return { body };
    }};
    const cache: UploadCacheStorageAdapter = {
        loadCache: vi.fn().mockResolvedValue({}),
        saveCache: vi.fn(async (data: CacheData) => {
            const snapshot = structuredClone(data);
            if (saveHook) await saveHook();
            persistent = snapshot;
        }),
        clearCache: vi.fn(async () => { if (clearHook) await clearHook(); persistent = {}; }),
        calcHash: vi.fn(async (buffer: ArrayBuffer) => createHash("sha256").update(Buffer.from(buffer)).digest("hex")),
    };
    return { publisher: new WechatPublisher(http, undefined, cache), calls, cache, persistent: () => structuredClone(persistent) };
}
beforeEach(() => { vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("external fetch forbidden in synthetic test"); })); });
afterEach(() => { vi.unstubAllGlobals(); });
function settled<T>(p: Promise<T>): Promise<PromiseSettledResult<T>> {
    return p.then(value => ({ status: "fulfilled", value } as const), reason => ({ status: "rejected", reason } as const));
}

describe("PR36 follow-up deterministic concurrency and clear boundary", () => {
    it("serializes different-name fallback after invalid leader and reuses first fallback success", async () => {
        const leader = deferred(), valid = deferred();
        const f = fixture(async (call) => {
            if (call.name === "invalid.bad") { await leader.promise; return false; }
            await valid.promise; return true;
        });
        const all = [settled(f.publisher.uploadImage(image(), "invalid.bad", "mock-token", "mock-app"))];
        try {
            await vi.waitFor(() => expect(f.calls.length).toBe(1));
            for (const name of ["valid-a.png", "valid-b.png"]) all.push(settled(f.publisher.uploadImage(image(), name, "mock-token", "mock-app")));
            await vi.waitFor(() => expect(f.cache.calcHash).toHaveBeenCalledTimes(3));
            await turn();
            expect(f.calls.length).toBe(1);
            leader.release();
            await vi.waitFor(() => expect(f.calls.length).toBeGreaterThanOrEqual(2));
            await turn();
        } finally { leader.release(); valid.release(); }
        const results = await Promise.all(all);
        expect(results.map(x => x.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
        expect(f.calls.map(x => x.name)).toHaveLength(2);
        expect(results[1]).toEqual(results[2]);
        expect(f.cache.saveCache).toHaveBeenCalledTimes(1);
    });

    it("captures generation before delayed blob read; post-clear same-name caller does not join stale failure", async () => {
        const read = deferred(), oldUpload = deferred();
        class DelayedBlob extends Blob {
            override async arrayBuffer(): Promise<ArrayBuffer> { await read.promise; return super.arrayBuffer(); }
        }
        const f = fixture(async (call) => {
            if (call.id === 1) { await oldUpload.promise; return false; }
            return true;
        });
        const oldResult = settled(f.publisher.uploadImage(new DelayedBlob(["synthetic PR36 follow-up bytes"], { type: "image/png" }), "same.png", "mock-token", "mock-app"));
        let fresh: Promise<PromiseSettledResult<unknown>> | undefined;
        try {
            await f.publisher.clearCache();
            read.release();
            await vi.waitFor(() => expect(f.calls.length).toBe(1));
            fresh = settled(f.publisher.uploadImage(image(), "same.png", "mock-token", "mock-app"));
            await vi.waitFor(() => expect(f.cache.calcHash).toHaveBeenCalledTimes(2));
            await turn();
        } finally { read.release(); oldUpload.release(); }
        expect((await oldResult).status).toBe("rejected");
        expect((await fresh!)?.status).toBe("fulfilled");
        expect(f.calls.length).toBe(2);
    });

    it("late old successful upload cannot overwrite new-generation cache after clear", async () => {
        const oldUpload = deferred();
        const f = fixture(async (call) => {
            if (call.id === 1) await oldUpload.promise;
            return true;
        });
        const old = f.publisher.uploadImage(image(), "old.png", "mock-token", "mock-app");
        let fresh;
        try {
            await vi.waitFor(() => expect(f.calls.length).toBe(1));
            await f.publisher.clearCache();
            fresh = await f.publisher.uploadImage(image(), "new.png", "mock-token", "mock-app");
            expect(fresh.media_id).toBe("mock-2");
        } finally { oldUpload.release(); }
        expect((await old).media_id).toBe("mock-1");
        expect(await f.publisher.uploadImage(image(), "warm.png", "mock-token", "mock-app")).toEqual(fresh);
        expect(Object.values(f.persistent()).map(v => v.media_id)).toEqual(["mock-2"]);
    });

    it("same-name failure remains shared while different account remains independently successful", async () => {
        const gate = deferred();
        const f = fixture(async (call) => { await gate.promise; return call.token === "other-token"; });
        const jobs = Promise.allSettled([
            f.publisher.uploadImage(image(), "same.png", "mock-token", "mock-app"),
            f.publisher.uploadImage(image(), "same.png", "mock-token", "mock-app"),
            f.publisher.uploadImage(image(), "same.png", "other-token", "other-app"),
        ]);
        try { await vi.waitFor(() => expect(f.cache.calcHash).toHaveBeenCalledTimes(3)); await turn(); }
        finally { gate.release(); }
        const results = await jobs;
        expect(results.map(x => x.status)).toEqual(["rejected", "rejected", "fulfilled"]);
        expect(f.calls.length).toBe(2);
        expect(f.cache.saveCache).toHaveBeenCalledTimes(1);
    });

    it("orders a clear after an already started persistent save so that it cannot resurrect stale storage", async () => {
        const save = deferred();
        const f = fixture(async () => true, () => save.promise);
        const old = f.publisher.uploadImage(image(), "old.png", "mock-token", "mock-app");
        let clearing: Promise<void> | undefined;
        try {
            await vi.waitFor(() => expect(f.cache.saveCache).toHaveBeenCalledTimes(1));
            clearing = f.publisher.clearCache();
            await turn();
        } finally { save.release(); }
        await old;
        await clearing;
        expect(f.persistent()).toEqual({});
        expect(f.cache.clearCache).toHaveBeenCalledTimes(1);
    });

    it("new generation does not persist until asynchronous clear finishes", async () => {
        const gate = deferred();
        const f = fixture(async () => true, undefined, () => gate.promise);
        const clearing = f.publisher.clearCache();
        let fresh: ReturnType<typeof f.publisher.uploadImage> | undefined;
        try {
            await vi.waitFor(() => expect(f.cache.clearCache).toHaveBeenCalledTimes(1));
            fresh = f.publisher.uploadImage(image(), "fresh.png", "mock-token", "mock-app");
            await vi.waitFor(() => expect(f.cache.calcHash).toHaveBeenCalledTimes(1));
            await turn();
        } finally { gate.release(); }
        await clearing;
        const result = await fresh!;
        expect(Object.values(f.persistent()).map(v => v.media_id)).toEqual([result.media_id]);
    });

    it("clear suppresses late writes from an old account while another account gets its own result", async () => {
        const gate = deferred();
        const f = fixture(async (call) => { if (call.token === "old-token") await gate.promise; return true; });
        const old = f.publisher.uploadImage(image(), "old.png", "old-token", "old-app");
        let fresh;
        try {
            await vi.waitFor(() => expect(f.calls.length).toBe(1));
            await f.publisher.clearCache();
            fresh = await f.publisher.uploadImage(image(), "fresh.png", "new-token", "new-app");
        } finally { gate.release(); }
        expect((await old).media_id).toBe("mock-1");
        expect(fresh!.media_id).toBe("mock-2");
        expect(Object.values(f.persistent()).map(v => v.media_id)).toEqual(["mock-2"]);
        expect(await f.publisher.uploadImage(image(), "warm.png", "new-token", "new-app")).toEqual(fresh);
    });

    it("a rejected clear does not poison subsequent clear and upload mutations", async () => {
        let failures = 0;
        const f = fixture(async () => true, undefined, async () => { if (failures++ === 0) throw new Error("synthetic clear failure"); });
        await expect(f.publisher.clearCache()).rejects.toThrow("synthetic clear failure");
        await f.publisher.clearCache();
        const result = await f.publisher.uploadImage(image(), "fresh.png", "mock-token", "mock-app");
        expect(Object.values(f.persistent()).map(v => v.media_id)).toEqual([result.media_id]);
    });
});
