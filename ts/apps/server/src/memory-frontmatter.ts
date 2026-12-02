/**
 * 别家记忆文件的 frontmatter 解析（2026-11-16 从 memory-import-sources 抽出）：
 * 导入与拆分都要用同一份口径，别再各写一份。
 *
 * 2026-11-30 批（记忆污染治理 P1）：补**缩进续行**。原来键行之后的续行
 * （YAML 折叠标量 `>-` / 字面块 `|` 的内容行、以及长行手动换行的缩进续行）
 * 不匹配键形态被整段丢掉，description 入库只剩首行（实测：`— local store of`、
 * `installed on D: drive;`、`argv=一词，Git`）。现在：
 *   - `>` / `>-` / `>`+ 折叠：非空行之间折成空格，空行算段落换行；
 *   - `|` / `|-` / `|`+ 字面：保留换行；
 *   - 普通单行值后面跟的缩进续行（不以 `- ` 起手）= 手动换行，按折叠处理；
 *   - 列表项 `- ` 维持旧口径（不并入），嵌套键 `metadata.type` 也不变。
 * 只动解析层，导入聚合逻辑不碰。
 */

/** 块标量起始标记：`>` / `>`+ / `>`- / `|` / `|+` / `|-`（chomp 指示符认，显式缩进位数不认）。 */
const BLOCK_MARKER = /^([>|])([+-]?)$/;

/** YAML 列表项行：旧口径里它们不是键，也不该被并进上一个键。 */
const LIST_ITEM = /^\s*-\s/;

/** 缩进去掉引号（与旧实现同一口径：只剥首尾一对引号）。 */
function unquote(value: string): string {
	return value.trim().replace(/^["']|["']$/g, "");
}

/**
 * 块标量取值：从 `start` 行起收集到缩进回退（返回那一行的下标，主循环从它继续）
 * 或 frontmatter 结束。块缩进 = 第一条非空行的缩进；空行属于块。
 */
function blockScalarOf(
	lines: string[],
	start: number,
	end: number,
	folded: boolean,
	strip: boolean,
): { value: string; next: number } {
	let indent = -1;
	const collected: string[] = [];
	let next = end;
	for (let index = start; index < end; index += 1) {
		const line = lines[index] ?? "";
		if (!line.trim()) {
			collected.push("");
			continue;
		}
		const currentIndent = line.length - line.trimStart().length;
		if (indent === -1) indent = currentIndent;
		if (currentIndent < indent) {
			next = index;
			break;
		}
		collected.push(line.slice(indent));
	}
	while (collected.length && !collected[0]!.trim()) collected.shift();
	while (collected.length && !collected[collected.length - 1]!.trim()) collected.pop();
	if (!collected.length) return { value: "", next };
	if (!folded) return { value: collected.join("\n") + (strip ? "" : "\n"), next };
	let value = "";
	for (const text of collected) {
		if (!text.trim()) {
			if (value && !value.endsWith("\n")) value += "\n";
		} else {
			value += (value && !value.endsWith("\n") ? " " : "") + text.trim();
		}
	}
	return { value, next };
}

/** 剥 YAML frontmatter，返回（meta 键值对, 正文）。只在首行是 `---` 时剥；
 *  没有或残缺就整个当正文——别家的格式残缺不是咱们的错，能拿多少拿多少。
 *
 *  嵌套键记成 `metadata.type` 这样的点路径（ZCode 记忆的 type 藏在 metadata 下）。 */
export function stripFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
	const lines = raw.split(/\r?\n/);
	if ((lines[0] ?? "").trim() !== "---") {
		return { meta: {}, body: raw };
	}
	const meta: Record<string, string> = {};
	let end = -1;
	let prefix = "";
	for (let i = 1; i < lines.length; i += 1) {
		const line = lines[i]!;
		if (line.trim() === "---") {
			end = i;
			break;
		}
		const m = /^(\s*)([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
		if (!m) continue;
		const [, indent, key, rawValue] = m;
		const keyIndent = indent!.length;
		const value = rawValue!.trim();
		const fullKey = keyIndent > 0 ? (prefix ? `${prefix}.${key!.toLowerCase()}` : "") : key!.toLowerCase();
		if (keyIndent === 0) prefix = key!.toLowerCase();
		// 缩进键但还没有父键：旧实现直接忽略，这里保持一致
		if (!fullKey) continue;

		const block = BLOCK_MARKER.exec(value);
		if (block) {
			const scalar = blockScalarOf(lines, i + 1, lines.length, block[1] === ">", block[2] === "-");
			// 块必须落在 frontmatter 内：结束行是 `---` 时，next 指向它自己
			if (scalar.next <= lines.length - 1 && lines[scalar.next]?.trim() === "---") {
				meta[fullKey] = scalar.value;
				i = scalar.next - 1;
				continue;
			}
			meta[fullKey] = scalar.value;
			i = Math.min(scalar.next, lines.length) - 1;
			continue;
		}

		if (!value) {
			// 空值键（`metadata:`）：只当嵌套前缀，不落 meta（旧口径一致）
			continue;
		}

		// 普通单行值 + 缩进续行（长行手动换行）：并成一行，空白折叠。
		const parts = [unquote(value)];
		let next = i + 1;
		while (next < lines.length) {
			const follow = lines[next]!;
			if (follow.trim() === "---") break;
			if (LIST_ITEM.test(follow)) break; // 列表项维持旧口径：不并入
			if (!follow.trim()) break; // 空行结束普通标量
			const followIndent = follow.length - follow.trimStart().length;
			if (followIndent <= keyIndent) break;
			parts.push(follow.trim());
			next += 1;
		}
		meta[fullKey] = parts.join(" ");
		i = next - 1;
	}
	if (end < 0) return { meta: {}, body: raw };
	return { meta, body: lines.slice(end + 1).join("\n") };
}
