import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { HttpAdapter } from "../src/http.js";
import { WechatPublisher, type UploadCacheStorageAdapter } from "../src/publish.js";

function setup(useCache = true) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let fail = false;
    let sequence = 0;
    const failingNames = new Set<string>();
    const fetch = vi.fn(async (input: RequestInfo, init?: RequestInit) => {
        const url = new URL(String(input));
        expect(url.hostname).toBe("api.weixin.qq.com");
        expect(url.pathname).toBe("/cgi-bin/material/add_material");
        expect(url.searchParams.get("type")).toBe("image");
        const id = ++sequence;
        await gate;
        if (fail) throw new Error("synthetic upload failure");
        const uploaded = (init?.body as FormData).get("media") as File;
        if (failingNames.has(uploaded.name)) { return new Response(JSON.stringify({ errcode: 40005, errmsg: "synthetic filename rejection" })); }
        return new Response(JSON.stringify({
            media_id: "mock-media-" + id,
            url: "https://mmbiz.qpic.cn/mock-image-" + id + ".png",
        }));
    });
    const http: HttpAdapter = {
        fetch,
        createMultipart: vi.fn((field, file, filename) => {
            const body = new FormData();
            body.append(field, file, filename);
            return { body };
        }),
    };
    const cache: UploadCacheStorageAdapter = {
        loadCache: vi.fn().mockResolvedValue({}),
        saveCache: vi.fn().mockResolvedValue(undefined),
        clearCache: vi.fn().mockResolvedValue(undefined),
        calcHash: vi.fn(async (bytes: ArrayBuffer) => createHash("sha256").update(Buffer.from(bytes)).digest("hex")),
    };
    return {
        publisher: new WechatPublisher(http, undefined, useCache ? cache : undefined),
        fetch,
        cache,
        release,
        setFailure: (value: boolean) => { fail = value; },
        failingNames,
    };
}

const image = (body = "same synthetic image bytes", type = "image/png") => new Blob([body], { type });

async function waitForColdCalls(fixture: ReturnType<typeof setup>, hashes = 2) {
    // Both callers have hashed their own blob; keep the HTTP request(s) pending
    // until they have had a chance to observe the cold cache.
    await vi.waitFor(() => {
        expect(fixture.cache.calcHash).toHaveBeenCalledTimes(hashes);
        expect(fixture.fetch).toHaveBeenCalled();
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("WechatPublisher uploadImage cache concurrency", () => {
    it("coalesces concurrent cold-cache uploads for the same account, credential and image bytes", async () => {
        const f = setup();
        const first = f.publisher.uploadImage(image(), "first.png", "mock-token", "mock-app");
        const second = f.publisher.uploadImage(image(), "second.png", "mock-token", "mock-app");
        try {
            await waitForColdCalls(f);
        } finally {
            f.release();
        }
        const [a, b] = await Promise.all([first, second]);
        expect(f.fetch).toHaveBeenCalledTimes(1);
        expect(a).toEqual(b);
        expect(a).not.toBe(b);
        expect(f.cache.saveCache).toHaveBeenCalledTimes(1);
        expect(await f.publisher.uploadImage(image(), "warm.png", "mock-token", "mock-app")).toEqual(a);
        expect(f.fetch).toHaveBeenCalledTimes(1);
    });

    it("shares an in-flight failure for the same filename, then retries successfully without poisoning the cache", async () => {
        const f = setup();
        f.setFailure(true);
        const jobs = Promise.allSettled([
            f.publisher.uploadImage(image(), "first.png", "mock-token", "mock-app"),
            f.publisher.uploadImage(image(), "first.png", "mock-token", "mock-app"),
        ]);
        try {
            await waitForColdCalls(f);
        } finally {
            f.release();
        }
        const result = await jobs;
        expect(result.every((item) => item.status === "rejected")).toBe(true);
        expect(f.fetch).toHaveBeenCalledTimes(1);
        expect(f.cache.saveCache).not.toHaveBeenCalled();
        f.setFailure(false);
        const retried = await f.publisher.uploadImage(image(), "retry.png", "mock-token", "mock-app");
        expect(retried.media_id).toBe("mock-media-2");
        expect(f.fetch).toHaveBeenCalledTimes(2);
    });

    it("preserves a different filename's independent success after a shared rejection", async () => {
        const f = setup();
        f.failingNames.add("invalid.bad");
        const jobs = Promise.allSettled([
            f.publisher.uploadImage(image(), "invalid.bad", "mock-token", "mock-app"),
            f.publisher.uploadImage(image(), "valid.png", "mock-token", "mock-app"),
        ]);
        try {
            await waitForColdCalls(f);
        } finally {
            f.release();
        }
        const [invalid, valid] = await jobs;
        expect(invalid.status).toBe("rejected");
        expect(valid.status).toBe("fulfilled");
        expect(f.fetch).toHaveBeenCalledTimes(2);
        expect(f.cache.saveCache).toHaveBeenCalledTimes(1);
        if (valid.status === "fulfilled") {
            expect(await f.publisher.uploadImage(image(), "warm.png", "mock-token", "mock-app")).toEqual(valid.value);
        }
        expect(f.fetch).toHaveBeenCalledTimes(2);
    });

    it("coalesces multiple same-name fallbacks and keeps different-name failures independent", async () => {
        const f = setup();
        f.failingNames.add("leader.png");
        f.failingNames.add("follower.png");
        f.failingNames.add("other.png");
        const names = ["leader.png", "follower.png", "follower.png", "other.png", "other.png"];
        const jobs = Promise.allSettled(names.map(name => f.publisher.uploadImage(image(), name, "mock-token", "mock-app")));
        try {
            await waitForColdCalls(f, names.length);
        } finally {
            f.release();
        }
        const results = await jobs;
        expect(results.every(result => result.status === "rejected")).toBe(true);
        expect(f.fetch).toHaveBeenCalledTimes(3);
        expect(f.cache.saveCache).not.toHaveBeenCalled();
        const sent = f.fetch.mock.calls.map(([, init]) => ((init?.body as FormData).get("media") as File).name);
        expect(sent.sort()).toEqual(["follower.png", "leader.png", "other.png"]);
        f.failingNames.delete("follower.png");
        const retry = await f.publisher.uploadImage(image(), "follower.png", "mock-token", "mock-app");
        expect(retry.media_id).toBe("mock-media-4");
        expect(f.fetch).toHaveBeenCalledTimes(4);
    });

    it("coalesces shared success for different filenames without requiring the same suffix", async () => {
        const f = setup();
        const first = f.publisher.uploadImage(image(), "first.png", "mock-token", "mock-app");
        const second = f.publisher.uploadImage(image(), "second.bin", "mock-token", "mock-app");
        try {
            await waitForColdCalls(f);
        } finally {
            f.release();
        }
        expect(await first).toEqual(await second);
        expect(f.fetch).toHaveBeenCalledTimes(1);
    });

    it("keeps sequential warm-cache reuse unchanged", async () => {
        const f = setup();
        f.release();
        const first = await f.publisher.uploadImage(image(), "first.png", "mock-token", "mock-app");
        const second = await f.publisher.uploadImage(image(), "second.png", "mock-token", "mock-app");
        expect(first).toEqual(second);
        expect(f.fetch).toHaveBeenCalledTimes(1);
        expect(f.cache.saveCache).toHaveBeenCalledTimes(1);
    });

    it.each([
        { label: "different content", body: "different synthetic bytes", type: "image/png", token: "mock-token", app: "mock-app", firstApp: "mock-app" },
        { label: "different account", body: "same synthetic image bytes", type: "image/png", token: "mock-token", app: "other-app", firstApp: "mock-app" },
        { label: "different credential", body: "same synthetic image bytes", type: "image/png", token: "other-token", app: "mock-app", firstApp: "mock-app" },
        { label: "different MIME type", body: "same synthetic image bytes", type: "image/jpeg", token: "mock-token", app: "mock-app", firstApp: "mock-app" },
        { label: "different credential without appId", body: "same synthetic image bytes", type: "image/png", token: "other-token", app: undefined, firstApp: undefined },
    ])("does not coalesce $label on a cold cache", async ({ body, type, token, app, firstApp }) => {
        const f = setup();
        const first = f.publisher.uploadImage(image(), "first.png", "mock-token", firstApp);
        const second = f.publisher.uploadImage(image(body, type), "second.png", token, app);
        try {
            await waitForColdCalls(f);
        } finally {
            f.release();
        }
        const [a, b] = await Promise.all([first, second]);
        expect(f.fetch).toHaveBeenCalledTimes(2);
        expect(a.media_id).not.toBe(b.media_id);
    });

    it("does not share in-flight responses between distinct publisher instances", async () => {
        const a = setup(), b = setup();
        const first = a.publisher.uploadImage(image(), "first.png", "mock-token", "mock-app");
        const second = b.publisher.uploadImage(image(), "second.png", "mock-token", "mock-app");
        try {
            await vi.waitFor(() => {
                expect(a.fetch).toHaveBeenCalledTimes(1);
                expect(b.fetch).toHaveBeenCalledTimes(1);
            });
        } finally {
            a.release();
            b.release();
        }
        await Promise.all([first, second]);
    });
    it("leaves independent uploads unchanged when no upload cache is configured", async () => {
        const f = setup(false);
        const first = f.publisher.uploadImage(image(), "first.png", "mock-token", "mock-app");
        const second = f.publisher.uploadImage(image(), "second.png", "mock-token", "mock-app");
        try {
            await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(2));
        } finally {
            f.release();
        }
        const [a, b] = await Promise.all([first, second]);
        expect(a.media_id).not.toBe(b.media_id);
        expect(f.cache.calcHash).not.toHaveBeenCalled();
    });

    it("does not join an upload already pending before an explicit cache clear", async () => {
        const f = setup();
        const first = f.publisher.uploadImage(image(), "first.png", "mock-token", "mock-app");
        await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(1));
        await f.publisher.clearCache();
        const second = f.publisher.uploadImage(image(), "second.png", "mock-token", "mock-app");
        try {
            await waitForColdCalls(f);
        } finally {
            f.release();
        }
        const [a, b] = await Promise.all([first, second]);
        expect(a.media_id).not.toBe(b.media_id);
        expect(f.fetch).toHaveBeenCalledTimes(2);
    });
});
