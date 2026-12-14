#!/usr/bin/env node
/**
 * 拉取界面可选字体到 web/fonts/（2026-12-07）。
 *
 * 字体体积大、部分许可证禁止再分发，所以 web/fonts/ 不入 git；
 * 本地首次运行 `pnpm fonts:fetch` 即可。默认跳过已存在文件，`--force` 覆盖。
 *
 * 许可证与官方来源（逐款核对，2026-12-07）：
 *   汉字
 *   - MiSans               小米"免费商用"自有条款（非 OFL）  https://hyperos.mi.com/font/
 *   - HarmonyOS Sans       华为"免费商用"自有条款（非 OFL）  https://developer.huawei.com/consumer/cn/doc/design-guides-V1/font-0000001157868583-V1
 *   - OPPO Sans 4.0        OPPO"免费商用"自有条款（非 OFL，禁止改编/转售/另提供下载） https://open.oppomobile.com/new/developmentDoc/info?id=13223
 *   - 阿里巴巴普惠体 3.0   阿里"免费商用"自有条款（非 OFL）  https://www.alibabafonts.com/
 *   - LXGW Neo XiHei       IPA Font License 1.0（不是 OFL）  https://github.com/lxgw/LxgwNeoXiHei
 *   - Glow Sans SC         SIL OFL 1.1                       https://github.com/welai/glow-sans
 *   - Noto Sans SC         SIL OFL 1.1                       https://github.com/google/fonts/tree/main/ofl/notosanssc
 *   - LXGW WenKai          SIL OFL 1.1                       https://github.com/lxgw/LxgwWenKai
 *   代码
 *   - Commit Mono          MIT（官方 LICENSE 为准；调研初稿误写 OFL） https://github.com/eigilnikolajsen/commit-mono
 *   - OpenMono             SIL OFL 1.1                       https://github.com/anomalyco/openmono
 *   - JetBrains Mono       SIL OFL 1.1                       https://github.com/JetBrains/JetBrainsMono
 *   - Geist Mono           SIL OFL 1.1                       https://github.com/vercel/geist-font
 *   - Monaspace Argon      SIL OFL 1.1                       https://github.com/githubnext/monaspace
 *   - Maple Mono CN        SIL OFL 1.1（字体） https://github.com/subframe7536/maple-font
 *                          npm 分片包 @mogeko/maple-mono-cn 为 MIT
 *   拉丁
 *   - Allo                 SIL OFL 1.1（Copyright 2026 Josh Puckett；基于 Inter，
 *                          Copyright 2016 The Inter Project Authors） https://github.com/joshpuckett/allo
 *
 * 下载源：汉字用 @fontpkg/* 的 jsDelivr 镜像（官方站多为需 UA 的 ZIP，脚本不伪装 UA）；
 *     代码字体用 fontsource CDN 的 latin-400-normal.woff2；OpenMono 用 GitHub v1.001 的 woff2；
 *     Maple Mono CN 用 npm registry 的 tgz，解包后复制 result.css + woff2 分片；
 *     Allo 用 jsDelivr 的 GitHub v1.2.4 tag（上游 README 推荐自托管 AlloVariable.woff2）。
 * 以上 URL 均实测 HTTP 200 且字节数与上游/本地对照一致（2026-12-07；Allo 2026-12-12）。
 *
 * 2026-12-08 补 600 face（中文界面字体加粗太粗）：界面 CSS 有 600/700 字重，
 * 之前每款汉字只有 400 face，浏览器做合成加粗导致发黑。这里补真实字重映射为 600：
 *   MiSans            Medium(500)  → misans-600.otf（用户反馈 Semibold 仍偏粗）
 *   HarmonyOS Sans    Medium(500)  → harmonyos-600.ttf（该家族无 Semibold）
 *   OPPO Sans 4.0     官方只发可变字体（无静态 Medium，许可禁止实例化衍生文件），
 *                     复用 oppo-sans.ttf，fonts.css 里用 font-variation-settings 锁 wght=500
 *   Neo XiHei         单字重，复用 neoxihei.ttf（600 用常规字形，不再合成加粗）
 *   Glow Sans SC      Medium(500)  → glow-sans-600.otf（该包无 Semibold）
 *   阿里巴巴普惠体 3.0  65-Medium(500) → puhuiti-600.ttf（用户反馈 75-SemiBold 仍偏重）
 *   Noto Sans CJK SC  Medium(500)  → noto-sans-sc-600.otf（无 600）
 *   LXGW WenKai       Medium(500)  → wenkai-600.ttf（无 Bold，Medium 为最重）
 */
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(HERE, "../web");
const FONTS_DIR = join(WEB_DIR, "fonts");

const MIN_CJK_BYTES = 100 * 1024;
const MIN_WOFF2_BYTES = 5 * 1024;
const MAPLE_MIN_SHARDS = 200;
const MAPLE_NPM_TGZ = "https://registry.npmjs.org/@mogeko/maple-mono-cn/-/maple-mono-cn-7.9.0.tgz";
const MAPLE_FAMILY_OLD = 'font-family:"Maple Mono CN"';
const MAPLE_FAMILY_NEW = 'font-family:"Lifediary Maple Mono CN"';

/** 单文件字体：落盘名 → 下载 URL / 最小字节数。 */
const FILES = [
	{ file: "misans.otf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/mi-sans@4.3.0/MiSans-Regular.otf", min: MIN_CJK_BYTES },
	{ file: "harmonyos.ttf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/harmony-os-sans-sc@1.0.3/HarmonyOS_Sans_SC_Regular.ttf", min: MIN_CJK_BYTES },
	{ file: "oppo-sans.ttf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/oppo-sans-4-0@1.700.0/OPPO%20Sans%204.0.ttf", min: MIN_CJK_BYTES },
	{ file: "neoxihei.ttf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/lxgw-neo-xi-hei@1.110.0/LXGWNeoXiHei.ttf", min: MIN_CJK_BYTES },
	{ file: "glow-sans.otf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/glow-sans-sc@0.93.2/GlowSansSC-Normal-Regular.otf", min: MIN_CJK_BYTES },
	{ file: "puhuiti.ttf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/alibaba-pu-hui-ti-3-0@3.1.2/AlibabaPuHuiTi-3-55-Regular.ttf", min: MIN_CJK_BYTES },
	{ file: "noto-sans-sc.otf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/noto-sans-cjk-sc@2.4.0/NotoSansCJKsc-Regular.otf", min: MIN_CJK_BYTES },
	{ file: "wenkai.ttf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/lxgw-wen-kai@1.520.0/LXGWWenKai-Regular.ttf", min: MIN_CJK_BYTES },
	/* 600 face（2026-12-08）：真实字重映射，避免浏览器合成加粗。
	 * OPPO Sans 与 Neo XiHei 无独立文件，fonts.css 复用上面的常规文件再声明 600。 */
	{ file: "misans-600.otf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/mi-sans@4.3.0/MiSans-Medium.otf", min: MIN_CJK_BYTES },
	{ file: "harmonyos-600.ttf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/harmony-os-sans-sc@1.0.3/HarmonyOS_Sans_SC_Medium.ttf", min: MIN_CJK_BYTES },
	{ file: "glow-sans-600.otf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/glow-sans-sc@0.93.2/GlowSansSC-Normal-Medium.otf", min: MIN_CJK_BYTES },
	{ file: "puhuiti-600.ttf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/alibaba-pu-hui-ti-3-0@3.1.2/AlibabaPuHuiTi-3-65-Medium.ttf", min: MIN_CJK_BYTES },
	{ file: "noto-sans-sc-600.otf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/noto-sans-cjk-sc@2.4.0/NotoSansCJKsc-Medium.otf", min: MIN_CJK_BYTES },
	{ file: "wenkai-600.ttf", url: "https://cdn.jsdelivr.net/npm/@fontpkg/lxgw-wen-kai@1.520.0/LXGWWenKai-Medium.ttf", min: MIN_CJK_BYTES },
	{ file: "commit-mono.woff2", url: "https://cdn.jsdelivr.net/npm/@fontsource/commit-mono@5/files/commit-mono-latin-400-normal.woff2", min: MIN_WOFF2_BYTES },
	{ file: "openmono.woff2", url: "https://cdn.jsdelivr.net/gh/anomalyco/openmono@v1.001/fonts/OpenMono/woff2/OpenMono-Regular.woff2", min: MIN_WOFF2_BYTES },
	{ file: "jetbrains-mono.woff2", url: "https://cdn.jsdelivr.net/npm/@fontsource/jetbrains-mono@5/files/jetbrains-mono-latin-400-normal.woff2", min: MIN_WOFF2_BYTES },
	{ file: "geist-mono.woff2", url: "https://cdn.jsdelivr.net/npm/@fontsource/geist-mono@5/files/geist-mono-latin-400-normal.woff2", min: MIN_WOFF2_BYTES },
	{ file: "monaspace-argon.woff2", url: "https://cdn.jsdelivr.net/npm/@fontsource/monaspace-argon@5/files/monaspace-argon-latin-400-normal.woff2", min: MIN_WOFF2_BYTES },
	/* 拉丁（2026-12-12）：Allo 只有拉丁字母与数字，无汉字；界面里中文由字体栈后续项回退。 */
	{ file: "allo-variable.woff2", url: "https://cdn.jsdelivr.net/gh/joshpuckett/allo@v1.2.4/fonts/webfonts/AlloVariable.woff2", min: MIN_WOFF2_BYTES },
];

const force = process.argv.includes("--force");

async function fileSize(path) {
	try {
		return (await stat(path)).size;
	} catch {
		return -1;
	}
}

/** 先写 .part 再 rename：中断不会留下"看着像完整"的半文件。 */
async function download(url, dest, minBytes) {
	const res = await fetch(url, { redirect: "follow" });
	if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
	const bytes = Buffer.from(await res.arrayBuffer());
	if (bytes.length < minBytes) {
		throw new Error(`字节数 ${bytes.length} 小于下限 ${minBytes}: ${url}`);
	}
	const part = `${dest}.part`;
	try {
		await writeFile(part, bytes);
		await rename(part, dest);
	} catch (err) {
		await rm(part, { force: true });
		throw err;
	}
	return bytes.length;
}

async function fetchSingle(entry) {
	const dest = join(FONTS_DIR, entry.file);
	const size = await fileSize(dest);
	if (!force && size >= entry.min) {
		console.log(`skip  ${entry.file} (${size} bytes)`);
		return;
	}
	const written = await download(entry.url, dest, entry.min);
	console.log(`ok    ${entry.file} (${written} bytes)`);
}

async function fetchMaple() {
	const outDir = join(FONTS_DIR, "maple-mono-cn");
	const cssPath = join(outDir, "result.css");
	const existing = (await readdir(outDir).catch(() => [])).filter((name) => name.endsWith(".woff2")).length;
	if (!force && (await fileSize(cssPath)) > 0 && existing >= MAPLE_MIN_SHARDS) {
		console.log(`skip  maple-mono-cn/ (${existing} shards + result.css)`);
		return;
	}

	const work = join(tmpdir(), `lifediary-fonts-${process.pid}-${Date.now()}`);
	const tgz = join(work, "maple-mono-cn.tgz");
	try {
		await mkdir(work, { recursive: true });
		const res = await fetch(MAPLE_NPM_TGZ, { redirect: "follow" });
		if (!res.ok) throw new Error(`HTTP ${res.status}: ${MAPLE_NPM_TGZ}`);
		const bytes = Buffer.from(await res.arrayBuffer());
		if (bytes.length < 1024 * 1024) throw new Error(`maple tgz 太小: ${bytes.length} bytes`);
		await writeFile(tgz, bytes);

		// 只用系统 tar 解包；解出来的包里若有脚本一律不执行。
		// 用 cwd + 相对文件名而不是绝对路径：Windows 的 tar 会把 `C:\` 当成远程主机。
		execFileSync("tar", ["-xzf", "maple-mono-cn.tgz"], { cwd: work, stdio: "inherit" });

		const srcDir = join(work, "package", "dist", "font");
		const shards = (await readdir(srcDir)).filter((name) => name.endsWith(".woff2"));
		if (shards.length < MAPLE_MIN_SHARDS) {
			throw new Error(`maple 分片只有 ${shards.length} 个，低于下限 ${MAPLE_MIN_SHARDS}`);
		}

		await mkdir(outDir, { recursive: true });
		for (const name of shards) {
			await cp(join(srcDir, name), join(outDir, name), { force: true });
		}
		// index.proto 是 cn-font-split 的元数据，浏览器不用；不复制，保持目录干净。

		const css = await readFile(join(srcDir, "result.css"), "utf8");
		const rewritten = css.split(MAPLE_FAMILY_OLD).join(MAPLE_FAMILY_NEW);
		if (rewritten.includes(MAPLE_FAMILY_OLD)) {
			throw new Error("Maple result.css 家族名未完全改写");
		}
		await writeFile(cssPath, rewritten);
		console.log(`ok    maple-mono-cn/ (${shards.length} shards + result.css)`);
	} finally {
		await rm(work, { recursive: true, force: true });
	}
}

async function main() {
	await mkdir(FONTS_DIR, { recursive: true });
	for (const entry of FILES) await fetchSingle(entry);
	await fetchMaple();
	console.log(`done: ${FONTS_DIR}`);
}

main().catch((err) => {
	console.error(`fonts:fetch failed: ${err instanceof Error ? err.message : String(err)}`);
	process.exitCode = 1;
});
