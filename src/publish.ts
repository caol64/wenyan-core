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
}

export class WechatPublisher {
    private tokenStore: TokenStore | undefined;
    private uploadCacheStore: UploadCacheStore | undefined;
    private readonly inFlightUploads = new Map<string, PendingUploadGroup>();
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

        const hash = await cacheStore.calcHash(await file.arrayBuffer());
        const cacheKey = appId ? `${hash}:${appId}` : hash;
        const cached = await cacheStore.get(cacheKey);
        if (cached) {
            return { media_id: cached.media_id, url: cached.url };
        }
        if (!hash) {
            return await this.uploadMaterial("image", file, filename, accessToken);
        }

        // Share only requests with the same content and upload identity.
        // The credential is part of this transient, instance-local key, not the persistent cache.
        const inFlightKey = JSON.stringify([hash, appId ?? null, accessToken, file.type]);
        let group = this.inFlightUploads.get(inFlightKey);
        if (!group) {
            group = { activeCalls: 0, byFilename: new Map() };
            this.inFlightUploads.set(inFlightKey, group);
        }
        const currentGroup = group;
        const ownAttempt = () => {
            const pending = currentGroup.byFilename.get(filename);
            if (pending) {
                return pending;
            }
            const request = Promise.resolve().then(async () => {
                const data = await this.uploadMaterial("image", file, filename, accessToken);
                await cacheStore.set(cacheKey, data.media_id, data.url);
                return data;
            }).finally(() => {
                if (currentGroup.byFilename.get(filename) === request) {
                    currentGroup.byFilename.delete(filename);
                }
            });
            currentGroup.byFilename.set(filename, request);
            return request;
        };

        currentGroup.activeCalls++;
        try {
            const own = currentGroup.byFilename.get(filename);
            if (own) {
                return { ...await own };
            }

            const shared = currentGroup.byFilename.values().next().value;
            if (shared) {
                try {
                    return { ...await shared };
                } catch {
                    // A different filename may have caused the failure. Give this filename
                    // its own attempt, sharing only with callers of that same filename.
                    return { ...await ownAttempt() };
                }
            }

            return await ownAttempt();
        } finally {
            currentGroup.activeCalls--;
            if (currentGroup.activeCalls === 0 && this.inFlightUploads.get(inFlightKey) === currentGroup) {
                this.inFlightUploads.delete(inFlightKey);
            }
        }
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
        this.inFlightUploads.clear();
        if (this.tokenStore) {
            await this.tokenStore.clear();
        }
        if (this.uploadCacheStore) {
            await this.uploadCacheStore.clear();
        }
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
