import { HttpAdapter } from "./http.js";
import { TokenStore, TokenStorageAdapter } from "./tokenStore.js";
import { UploadCacheStorageAdapter, UploadCacheStore } from "./uploadCacheStore.js";
import {
    createWechatClient,
    WechatPublishOptions,
    WechatPublishResponse,
    WechatUploadResponse,
    WechatDraftListResponse,
    WechatDraftGetResponse,
    type WechatClient,
} from "./wechat.js";

export interface ArticleOptions {
    title: string;
    content: string;
    cover?: string;
    author?: string;
    source_url?: string;
    pic_crop_235_1?: string;
    pic_crop_1_1?: string;
    need_open_comment?: boolean;
    only_fans_can_comment?: boolean;
    digest?: string;
}

export interface ImageTextArticleOptions extends ArticleOptions {
    images: string[];
}

interface PendingUploadGroup {
    activeCalls: number;
    byFilename: Map<string, Promise<WechatUploadResponse>>;
    current?: Promise<WechatUploadResponse>;
    success?: WechatUploadResponse;
}

export class WechatPublisher {
    private tokenStore: TokenStore | undefined;
    private uploadCacheStore: UploadCacheStore | undefined;
    private readonly inFlightUploads = new Map<string, PendingUploadGroup>();
    private uploadCacheGeneration = 0;
    private cacheMutationQueue: Promise<void> = Promise.resolve();
    private cacheClearBarrier: Promise<void> = Promise.resolve();
    private uploadMaterial: WechatClient["uploadMaterial"];
    private publishArticle: WechatClient["publishArticle"];
    private _listDraftsFn: WechatClient["listDrafts"];
    private _getDraftFn: WechatClient["getDraft"];
    private _updateDraftFn: WechatClient["updateDraft"];
    private fetchAccessToken: WechatClient["fetchAccessToken"];

    constructor(
        httpAdapter: HttpAdapter,
        tokenStoreAdapter?: TokenStorageAdapter,
        uploadCacheStoreAdapter?: UploadCacheStorageAdapter,
    ) {
        const { uploadMaterial, publishArticle, fetchAccessToken, listDrafts, getDraft, updateDraft } = createWechatClient(httpAdapter);
        this.uploadMaterial = uploadMaterial;
        this.publishArticle = publishArticle;
        this.fetchAccessToken = fetchAccessToken;
        this._listDraftsFn = listDrafts;
        this._getDraftFn = getDraft;
        this._updateDraftFn = updateDraft;
        this.tokenStore = tokenStoreAdapter ? new TokenStore(tokenStoreAdapter) : undefined;
        this.uploadCacheStore = uploadCacheStoreAdapter ? new UploadCacheStore(uploadCacheStoreAdapter) : undefined;
    }

    public async getAccessTokenWithCache(appId: string, appSecret: string): Promise<string> {
        if (!this.tokenStore) {
            const result = await this.fetchAccessToken(appId, appSecret);
            return result.access_token;
        }
        const cached = await this.tokenStore.getToken(appId);
        if (cached) {
            return cached;
        }
        const result = await this.fetchAccessToken(appId, appSecret);
        await this.tokenStore.setToken(appId, result.access_token, result.expires_in);
        return result.access_token;
    }

    public async uploadImage(file: Blob, filename: string, accessToken: string, appId?: string): Promise<WechatUploadResponse> {
        const cacheStore = this.uploadCacheStore;
        if (!cacheStore) {
            return await this.uploadMaterial("image", file, filename, accessToken);
        }

        // Capture the boundary before blob reading/hashing can suspend.
        const generation = this.uploadCacheGeneration;
        const hash = await cacheStore.calcHash(await file.arrayBuffer());
        const cacheKey = appId ? `${hash}:${appId}` : hash;
        if (generation === this.uploadCacheGeneration) {
            await this.cacheClearBarrier;
            if (generation === this.uploadCacheGeneration) {
                const cached = await cacheStore.get(cacheKey);
                if (generation === this.uploadCacheGeneration && cached) {
                    return { media_id: cached.media_id, url: cached.url };
                }
            }
        }
        if (!hash) {
            return await this.uploadMaterial("image", file, filename, accessToken);
        }

        // Share only requests with the same content, upload identity and clear generation.
        // The credential and generation are transient, instance-local, not persistent cache keys.
        const inFlightKey = JSON.stringify([hash, appId ?? null, accessToken, file.type, generation]);
        let group = this.inFlightUploads.get(inFlightKey);
        if (!group) {
            group = { activeCalls: 0, byFilename: new Map() };
            this.inFlightUploads.set(inFlightKey, group);
        }
        const currentGroup = group;
        const ownAttempt = () => {
            // The caller only reaches here with no current attempt and no previous
            // attempt for its own filename. Register synchronously before yielding.
            const request = Promise.resolve().then(async () => {
                const data = await this.uploadMaterial("image", file, filename, accessToken);
                if (generation === this.uploadCacheGeneration) {
                    await this.enqueueCacheMutation(async () => {
                        if (generation === this.uploadCacheGeneration) {
                            await cacheStore.set(cacheKey, data.media_id, data.url);
                        }
                    });
                }
                currentGroup.success = data;
                return data;
            }).finally(() => {
                if (currentGroup.current === request) {
                    currentGroup.current = undefined;
                }
            });
            currentGroup.byFilename.set(filename, request);
            currentGroup.current = request;
            return request;
        };

        currentGroup.activeCalls++;
        try {
            for (;;) {
                const own = currentGroup.byFilename.get(filename);
                if (own) {
                    // Retain a shared same-filename rejection until this group drains.
                    return { ...await own };
                }
                if (currentGroup.success) {
                    return { ...currentGroup.success };
                }
                const shared = currentGroup.current;
                if (!shared) {
                    return { ...await ownAttempt() };
                }
                try {
                    return { ...await shared };
                } catch {
                    // A different filename failed. Re-enter arbitration: at most
                    // one attempt per filename, and one current attempt per group.
                    // A different successful fallback satisfies remaining waiters.
                }
            }
        } finally {
            currentGroup.activeCalls--;
            if (currentGroup.activeCalls === 0 && this.inFlightUploads.get(inFlightKey) === currentGroup) {
                this.inFlightUploads.delete(inFlightKey);
            }
        }
    }

    private enqueueCacheMutation(work: () => Promise<void>): Promise<void> {
        const request = this.cacheMutationQueue.then(work);
        this.cacheMutationQueue = request.catch(() => undefined);
        return request;
    }

    public async publishToDraft(accessToken: string, options: WechatPublishOptions): Promise<WechatPublishResponse> {
        return await this.publishArticle(accessToken, options);
    }

    public async listDrafts(accessToken: string, offset = 0, count = 20, noContent = 0): Promise<WechatDraftListResponse> {
        return await this._listDraftsFn(accessToken, offset, count, noContent);
    }

    public async getDraft(accessToken: string, mediaId: string): Promise<WechatDraftGetResponse> {
        return await this._getDraftFn(accessToken, mediaId);
    }

    public async updateDraft(accessToken: string, mediaId: string, articleIndex: number, options: Partial<WechatPublishOptions>): Promise<void> {
        await this._updateDraftFn(accessToken, mediaId, articleIndex, options);
    }

    public async clearCache(): Promise<void> {
        this.uploadCacheGeneration++;
        // Older uploads may return to their original callers, but may not join
        // or repopulate the new generation. An already-started save must finish
        // before the clear; new-generation cache reads wait for the clear.
        const clearing = this.enqueueCacheMutation(async () => {
            if (this.tokenStore) {
                await this.tokenStore.clear();
            }
            if (this.uploadCacheStore) {
                await this.uploadCacheStore.clear();
            }
        });
        this.cacheClearBarrier = clearing.catch(() => undefined);
        await clearing;
    }

    public async setExternalToken(appid: string, accessToken: string): Promise<void> {
        if (this.tokenStore) {
            await this.tokenStore.setExternalToken(appid, accessToken);
        }
    }
}

export * from "./tokenStore.js";
export * from "./uploadCacheStore.js";
export * from "./credentialStore.js";
