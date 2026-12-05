/**
 * skills 包：技能手册索引 / 判定 / 启停 / 用量 / 建议。
 * 内置手册目录与本包 src 同级（skills.ts 用 new URL("../skills", import.meta.url) 读）。
 */
export * from "./core-skills.ts";
export * from "./skill-advice.ts";
export * from "./skill-state.ts";
export * from "./skill-usage.ts";
export * from "./skills-api.ts";
export * from "./skills-dirs.ts";
export * from "./skills.ts";
