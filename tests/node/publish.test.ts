import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 使用 vi.hoisted 确保 mock 对象在 vi.mock 提升时已定义
const { mockWechatClient, mockCredentials } = vi.hoisted(() => {
    return {
        mockCredentials: {} as Record<string, { appSecret: string; alias?: string }>,
        mockWechatClient: {
            fetchAccessToken: vi.fn(),
            uploadMaterial: vi.fn(),
            publishArticle: vi.fn(),
        }
    };
});

vi.mock("../../src/node/credentialStoreNodeAdapter.js", () => ({
    NodeCredentialStorageAdapter: vi.fn().mockImplementation(() => ({
        loadCredential: vi.fn().mockResolvedValue({ wechat: mockCredentials }),
        saveCredential: vi.fn(),
        clearCredential: vi.fn(),
    })),
}));

vi.mock("../../src/wechat.js", () => {
    return {
        createWechatClient: vi.fn(() => mockWechatClient),
    };
});

// Mock cache to ensure we always call the actual upload during tests
vi.mock("../../src/node/uploadCacheNodeAdapter.js", () => {
    return {
        NodeUploadCacheAdapter: vi.fn().mockImplementation(() => {
            return {
                loadCache: vi.fn().mockResolvedValue({}),
                saveCache: vi.fn().mockResolvedValue(undefined),
                clearCache: vi.fn().mockResolvedValue(undefined),
                calcHash: vi.fn().mockImplementation(async (buffer: ArrayBuffer) => {
                    // Simple hash for testing - using a random value to avoid any collision between tests
                    return Math.random().toString(36).substring(7);
                })
            };
        })
    };
});

// Mock TokenStorage to avoid reading/writing to disk
vi.mock("../../src/node/tokenStoreNodeAdapter.js", () => {
    return {
        NodeTokenStorageAdapter: vi.fn().mockImplementation(() => {
            return {
                loadToken: vi.fn().mockResolvedValue(null),
                saveToken: vi.fn().mockResolvedValue(undefined),
                clearToken: vi.fn().mockResolvedValue(undefined)
            };
        })
    };
});

// 在 mock 之后导入
import { publishToDraft, publishToWechatDraft, publishImageTextToWechatDraft, wechatPublisher } from "../../src/node/publish.js";

describe("publish.ts tests", () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        // Clear wechatPublisher cache between tests
        await wechatPublisher.clearCache();
        for (const appId of Object.keys(mockCredentials)) delete mockCredentials[appId];

        vi.stubEnv("WECHAT_APP_ID", "mock_app_id");
        vi.stubEnv("WECHAT_APP_SECRET", "mock_app_secret");

        mockWechatClient.fetchAccessToken.mockResolvedValue({
            access_token: "mock_token",
            expires_in: 7200,
        });
        mockWechatClient.uploadMaterial.mockResolvedValue({
            media_id: "mock_media_id",
            url: "https://mock.url/image.jpg",
        });
        mockWechatClient.publishArticle.mockResolvedValue({
            media_id: "mock_article_media_id",
        });

        // Mock global fetch for remote image tests
        const mockFetch = vi.fn().mockImplementation((url: string) => {
            if (url.includes("example.com")) {
                return Promise.resolve({
                    ok: true,
                    body: {},
                    arrayBuffer: () => Promise.resolve(new ArrayBuffer(10)),
                    headers: {
                        get: (name: string) => name === "content-type" ? "image/png" : null
                    }
                });
            }
            return Promise.reject(new Error("Not found"));
        });
        vi.stubGlobal("fetch", mockFetch);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it("uses a unique stored credential for both article types", async () => {
        vi.stubEnv("WECHAT_APP_ID", "");
        vi.stubEnv("WECHAT_APP_SECRET", "");
        mockCredentials["stored-app"] = { appSecret: "stored-secret", alias: "main" };
        const imgPath = path.join(__dirname, "../wenyan.jpg");

        await publishToWechatDraft({ title: "文章", content: "", cover: imgPath });
        expect(mockWechatClient.fetchAccessToken).toHaveBeenCalledWith("stored-app", "stored-secret");
        await wechatPublisher.clearCache();
        mockWechatClient.fetchAccessToken.mockClear();
        await publishImageTextToWechatDraft({ title: "图片", content: "", images: [imgPath] });
        expect(mockWechatClient.fetchAccessToken).toHaveBeenCalledWith("stored-app", "stored-secret");
    });

    it("prefers complete environment credentials even with multiple stored accounts", async () => {
        mockCredentials["mock_app_id"] = { appSecret: "different-secret" };
        mockCredentials["other"] = { appSecret: "other-secret" };
        await publishToWechatDraft({ title: "文章", content: "", cover: path.join(__dirname, "../wenyan.jpg") });
        expect(mockWechatClient.fetchAccessToken).toHaveBeenCalledWith("mock_app_id", "mock_app_secret");
    });

    it("rejects missing or ambiguous credentials before contacting WeChat", async () => {
        vi.stubEnv("WECHAT_APP_SECRET", "");
        const article = { title: "文章", content: "", cover: path.join(__dirname, "../wenyan.jpg") };
        await expect(publishToWechatDraft(article)).rejects.toThrow("未找到公众号凭据");
        mockCredentials["first"] = { appSecret: "first-secret" };
        mockCredentials["second"] = { appSecret: "second-secret" };
        await expect(publishToWechatDraft(article)).rejects.toThrow("请显式提供 AppID 或别名");
        expect(mockWechatClient.fetchAccessToken).not.toHaveBeenCalled();
    });

    it.each(["stored-app", "main"])("resolves explicit AppID or alias %s", async (appId) => {
        mockCredentials["stored-app"] = { appSecret: "stored-secret", alias: "main" };
        mockCredentials["other"] = { appSecret: "other-secret" };
        await publishToWechatDraft(
            { title: "文章", content: "", cover: path.join(__dirname, "../wenyan.jpg") },
            { appId },
        );
        expect(mockWechatClient.fetchAccessToken).toHaveBeenCalledWith("stored-app", "stored-secret");
    });

    it("preserves explicit credentials over environment and storage", async () => {
        mockCredentials["explicit"] = { appSecret: "stored-secret" };
        await publishToWechatDraft(
            { title: "文章", content: "", cover: path.join(__dirname, "../wenyan.jpg") },
            { appId: "explicit", appSecret: "explicit-secret" },
        );
        expect(mockWechatClient.fetchAccessToken).toHaveBeenCalledWith("explicit", "explicit-secret");
    });

    it("should publish article successfully", async () => {
        const imgPath = path.join(__dirname, "../wenyan.jpg");
        const result = await publishToDraft("自动化测试", "<p>正文</p>", imgPath);
        expect(result).toHaveProperty("media_id", "mock_article_media_id");
        expect(mockWechatClient.fetchAccessToken).toHaveBeenCalled();
        expect(mockWechatClient.uploadMaterial).toHaveBeenCalled();
        expect(mockWechatClient.publishArticle).toHaveBeenCalled();
    });

    it("should throw error when publishArticle fails", async () => {
        mockWechatClient.publishArticle.mockRejectedValueOnce(new Error("41005: mock error"));

        const imgPath = path.join(__dirname, "../wenyan.jpg");
        await expect(
            publishToDraft("失败测试", "<p>正文</p>", imgPath)
        ).rejects.toThrow(/41005: mock error/);
    });

    it("should pass comment and crop options to publishArticle", async () => {
        const imgPath = path.join(__dirname, "../wenyan.jpg");
        await publishToWechatDraft({
            title: "选项测试",
            content: "<p>正文</p>",
            cover: imgPath,
            pic_crop_235_1: "0_0_1_1",
            pic_crop_1_1: "0_0_0.425532_1",
            need_open_comment: true,
            only_fans_can_comment: true,
        });

        expect(mockWechatClient.publishArticle).toHaveBeenCalledWith(
            "mock_token",
            expect.objectContaining({
                pic_crop_235_1: "0_0_1_1",
                pic_crop_1_1: "0_0_0.425532_1",
                need_open_comment: 1,
                only_fans_can_comment: 1,
            }),
        );
    });

    it("should use first image in content if cover is not provided", async () => {
        const imgPath = path.join(__dirname, "../wenyan.jpg");
        const content = `<p>正文</p><img src="${imgPath}">`;
        const result = await publishToDraft("无封面测试", content);

        expect(result).toHaveProperty("media_id", "mock_article_media_id");
        expect(mockWechatClient.uploadMaterial).toHaveBeenCalled();
    });

    it("should handle remote images in content", async () => {
        const content = `<p>正文</p><img src="https://example.com/test.png">`;
        const result = await publishToDraft("远程图片测试", content, path.join(__dirname, "../wenyan.jpg"));

        expect(result).toHaveProperty("media_id", "mock_article_media_id");
        // Should upload both remote image and cover
        expect(mockWechatClient.uploadMaterial).toHaveBeenCalledTimes(2);
    });

    it("should throw error if no images provided and no cover", async () => {
        await expect(
            publishToDraft("无图测试", "<p>只有文字</p>")
        ).rejects.toThrow("你必须指定一张封面图或者在正文中至少出现一张图片。");
    });

    it("should handle URL-encoded image paths with spaces", async () => {
        const imgPath = path.join(__dirname, "../wenyan.jpg");
        const encodedPath = encodeURIComponent(imgPath);
        const result = await publishToDraft("编码路径测试", "<p>正文</p>", encodedPath);
        expect(result).toHaveProperty("media_id", "mock_article_media_id");
    });
});
