import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

describe("custom theme storage", () => {
    let tempDir: string;
    let configStore: typeof import("../../src/node/configStore.js").configStore;
    let addTheme: typeof import("../../src/node/theme.js").addTheme;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "wenyan-themes-"));
        vi.stubEnv("XDG_CONFIG_HOME", tempDir);
        vi.resetModules();
        ({ configStore } = await import("../../src/node/configStore.js"));
        ({ addTheme } = await import("../../src/node/theme.js"));
        await configStore.getConfig();
    });

    afterEach(async () => {
        vi.unstubAllEnvs();
        vi.resetModules();
        await fs.rm(tempDir, { recursive: true, force: true });
    });

    it("rejects traversal and path separators without writing files or config", async () => {
        const source = path.join(tempDir, "source.css");
        const outside = path.join(tempDir, "outside.css");
        await fs.writeFile(source, "new content");
        await fs.writeFile(outside, "original content");

        for (const name of ["../../outside", "..\\..\\outside", "../outside", "..\\outside", "nested/theme", "nested\\theme", "/absolute", "C:\\absolute", ".", "..", "bad:name", "bad\0name"]) {
            await expect(addTheme(name, source)).rejects.toThrow("主题名称无效");
            await expect(configStore.addThemeFile(name, "new content")).rejects.toThrow("主题名称无效");
        }
        await expect(configStore.addThemeToConfig("", "new content")).rejects.toThrow("主题名称无效");

        expect(await fs.readFile(outside, "utf-8")).toBe("original content");
        expect(await configStore.getThemes()).toEqual([]);
        await expect(fs.stat(path.join(tempDir, "wenyan-md", "themes"))).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.stat(path.join(tempDir, "wenyan-md", "config.json"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("stores and retrieves valid theme identifiers", async () => {
        const source = path.join(tempDir, "source.css");
        await fs.writeFile(source, "body { color: red; }");
        await addTheme("我的 theme-1.0", source);

        expect(await configStore.getThemeById("我的 theme-1.0")).toBe("body { color: red; }");
        expect(await configStore.getThemes()).toEqual([{
            id: "我的 theme-1.0",
            name: "我的 theme-1.0",
            path: "themes/我的 theme-1.0.css",
        }]);
        expect(await fs.readFile(path.join(tempDir, "wenyan-md", "themes", "我的 theme-1.0.css"), "utf-8"))
            .toBe("body { color: red; }");
    });
});
