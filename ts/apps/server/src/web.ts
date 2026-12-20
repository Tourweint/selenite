import { readFile } from "node:fs/promises";
import type { Hono } from "hono";
import { attachLocalCredential } from "@lifediary/core/auth";

/**
 * 界面（`web/`）由服务自己发。
 *
 * 为什么不做成单独的静态服务 / 塞进桌面壳里：界面和 API 同源，就没有 CORS、
 * 没有跨域 cookie、没有第二份部署。浏览器、桌面壳、（以后）手机 WebView
 * 打开的是同一个地址，看到的是同一份代码。
 *
 * 没有打包步骤：静态文件（index.html / app.js / stream-reveal.js / style.css），
 * 改完刷新就见效。真要上框架了再引构建链，现在这一层不值得。
 */
const WEB_DIR = new URL("../web/", import.meta.url);

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".otf": "font/otf",
};

// 字体目录（web/fonts/）不入 git，由 scripts/fetch-ui-fonts.mjs 本地拉取。
// 允许 maple-mono-cn/ 一层子目录，所以单独一条通配路由，不能走单层的 /assets/:file。
const FONT_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
// 执行器 / 供应商图标（web/icons/，2026-12-08）只认单层 .svg 文件名。
const ICON_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.svg$/;

function fontContentType(name: string): string | undefined {
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return undefined;
	return CONTENT_TYPES[name.slice(dot)];
}

export function mountWeb(app: Hono, webDir: URL = WEB_DIR): void {
	// 每次都读盘：这是本地单人服务，省掉热更新的同时也就省掉了"改了没生效"的困惑。
	app.get("/", async (c) => {
		const html = await readFile(new URL("index.html", webDir), "utf8");
		// 本机打开时顺手发一枚本地凭据，后续 /api/v1 请求自动带上，不用手填令牌。
		attachLocalCredential(c);
		return c.html(html, 200, { "cache-control": "no-store" });
	});

	// 执行器 / 供应商图标（web/icons/，2026-12-08）：图标来自 magpie（MIT，见 THIRD_PARTY_NOTICES.md）。
	// 单层文件名 + 只认 .svg；和字体 / 预设一样必须在通用 /assets/:file 之前注册。
	app.get("/assets/icons/:file", async (c) => {
		const name = c.req.param("file");
		if (!ICON_PATH_RE.test(name) || name.includes("..")) return c.notFound();
		try {
			const body = await readFile(new URL(`icons/${name}`, webDir));
			return c.body(body, 200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
		} catch {
			return c.notFound();
		}
	});

	// 预设头像图库（web/preset/）：单独一条路由，只认 m01..m10 / f01..f20 形状的 PNG。
	// 必须在通用 /assets/:file 之前注册，否则会被单层文件名规则先匹配成 404。
	app.get("/assets/preset/:file", async (c) => {
		const name = c.req.param("file");
		if (!/^[mf]\d{2}\.png$/.test(name)) return c.notFound();
		try {
			const body = await readFile(new URL(`preset/${name}`, webDir));
			return c.body(body, 200, { "content-type": "image/png", "cache-control": "no-store" });
		} catch {
			return c.notFound();
		}
	});

	// 字体（web/fonts/）：必须在 /assets/:file 之前注册。单层模式匹配不到 `子目录/文件`，
	// 但顺序写清楚，避免以后有人把单层规则改成通配。
	app.get("/assets/fonts/:rest{.+}", async (c) => {
		const name = c.req.param("rest");
		if (!name || !FONT_PATH_RE.test(name)) return c.notFound();
		if (name.includes("..") || name.includes("\\") || name.includes("//") || name.startsWith("/")) {
			return c.notFound();
		}
		const type = fontContentType(name);
		if (!type) return c.notFound();
		try {
			const body = await readFile(new URL(`fonts/${name}`, webDir));
			return c.body(body, 200, { "content-type": type, "cache-control": "no-store" });
		} catch {
			return c.notFound();
		}
	});

	app.get("/assets/:file", async (c) => {
		const name = c.req.param("file");
		// 只允许白名单形状的文件名，挡掉 `..` 一类的路径穿越
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return c.notFound();
		const ext = name.slice(name.lastIndexOf("."));
		const type = CONTENT_TYPES[ext];
		if (!type) return c.notFound();
		try {
			// 二进制读：.png 这类资源不能按 utf8 解码；文本资源发原始 UTF-8 字节也一样
			const body = await readFile(new URL(name, webDir));
			return c.body(body, 200, { "content-type": type, "cache-control": "no-store" });
		} catch {
			return c.notFound();
		}
	});
}
