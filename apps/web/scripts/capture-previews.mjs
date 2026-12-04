// Captures the images of the overview page (src/index.html) into src/previews/. The page is the list: every link
// that contains an image is opened in headless Chrome, and the capture replaces the file the image points to.
//
//   yarn workspace @minerender/web previews                  all images
//   yarn workspace @minerender/web previews demo/skin/       only links that start with this path
//   CHROME_PATH=/path/to/chrome yarn workspace @minerender/web previews
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.PORT ?? 3178);
const base = `http://127.0.0.1:${port}/`;
const chrome = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const requested = process.argv.slice(2);

// Presets are cut out on a transparent background; pages without one are shown as a 16:9 screenshot.
const PRESET = { viewport: { width: 900, height: 900 }, size: 320 };
const PAGE = { viewport: { width: 1600, height: 900 }, size: 800 };

/** Camera zoom for pages whose default view leaves a 16:9 picture mostly empty or cuts off the content. */
const PAGE_ZOOM = { "demo/exports/": 1.6, "demo/world/": 0.65 };

/** The editor starts empty, so its picture shows this scene. */
const EDITOR_SCENE = {
    format: "minerender-scene", version: 1,
    camera: { position: [35, 35, 70], target: [0, 12, 0] },
    objects: [
        { id: "player", type: "skin", skin: "inventivetalent", position: [0, 8, 0], pose: { rightArm: [-2.6, 0, -0.2] } },
        { id: "sheep", type: "entity", asset: "minecraft:sheep", when: ["not_sheared"], position: [17, 8, 0], rotation: [0, 0.4, 0] },
        { id: "chest", type: "block", asset: "minecraft:chest", position: [-16, 16, 0] },
        ...[-16, 0, 16].map(x => ({ id: `grass_${x}`, type: "block", asset: "minecraft:grass_block", position: [x, 0, 0] }))
    ]
};

const server = spawn(process.execPath, ["build.mjs", "--serve", "--port", String(port)], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
for (let attempt = 0; !await fetch(base).then(response => response.ok, () => false); attempt++) {
    if (server.exitCode !== null || attempt > 120) throw new Error(`Dev server did not start on port ${port}.`);
    await new Promise(resolve => setTimeout(resolve, 250));
}
const browser = await puppeteer.launch({
    executablePath: chrome, headless: "new",
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist"]
});

async function capture({ href, src }) {
    const { viewport, size } = href.includes("?preset=") ? PRESET : PAGE;
    const page = await browser.newPage();
    try {
        await page.setViewport(viewport);
        if (href === "editor/") {
            await page.evaluateOnNewDocument(scene => localStorage.setItem("minerender-scene-editor-v1", scene), JSON.stringify(EDITOR_SCENE));
        }
        await page.goto(base + href);
        const status = await page.waitForFunction(() => {
            const element = document.querySelector(".playground-status, #status");
            const text = element?.textContent ?? "";
            return element?.classList.contains("error") || /^(Ready|Local save restored)/.test(text) ? text : false;
        }, { timeout: 120000 }).then(handle => handle.jsonValue());
        if (!/^(Ready|Local save restored)/.test(status)) throw new Error(status);
        await page.evaluate(() => {
            if (document.body.classList.contains("playground")) document.body.classList.add("controls-hidden");
            document.querySelector(".panel-toggle")?.remove();
        });
        if (PAGE_ZOOM[href]) await page.evaluate(zoom => {
            const renderer = window.renderer ?? window.worldDemo.renderer;
            renderer.camera.zoom = zoom;
            renderer.camera.updateProjectionMatrix();
            renderer.dirty = true;
        }, PAGE_ZOOM[href]);
        await new Promise(resolve => setTimeout(resolve, 800));
        const image = size === PRESET.size
            ? await page.evaluate(() => { window.playground.fit(); return window.renderer.toImage(true); })
            : `data:image/png;base64,${await page.screenshot({ encoding: "base64" })}`;
        const webp = await page.evaluate(async (source, size) => {
            const image = new Image();
            image.src = source;
            await image.decode();
            // The boss bar is 36 times as wide as it is high; show the part where its progress ends so it stays visible in a square card.
            const width = Math.min(image.width, image.height * 10);
            const scale = Math.min(1, size / Math.max(width, image.height));
            const canvas = document.createElement("canvas");
            canvas.width = Math.round(width * scale);
            canvas.height = Math.round(image.height * scale);
            const context = canvas.getContext("2d");
            context.imageSmoothingQuality = "high";
            context.drawImage(image, (image.width - width) * 0.7, 0, width, image.height, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL("image/webp", 0.85).split(",")[1];
        }, image, size);
        const file = path.join(root, "src", src);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, Buffer.from(webp, "base64"));
        console.log(` ok  ${src}`);
    } catch (error) {
        process.exitCode = 1;
        console.log(`FAIL ${href}: ${error.message}`);
    } finally {
        await page.close();
    }
}

try {
    const index = await browser.newPage();
    await index.goto(base);
    const links = await index.$$eval("a:has(img)", links => links.map(link => ({
        href: link.getAttribute("href"), src: link.querySelector("img").getAttribute("src")
    })));
    await index.close();
    for (const link of links) {
        if (!requested.length || requested.some(prefix => link.href.startsWith(prefix))) await capture(link);
    }
} finally {
    await browser.close();
    server.kill();
}
