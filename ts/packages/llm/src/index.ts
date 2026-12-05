/**
 * llm 包：模型接入 / 供应商配置 / 模型链 / 搜索编排 / 杂活模型 / TypeSafe 判定。
 * 只依赖 shared、core、memory、chancellor 与外部 SDK，不反向依赖 apps。
 *
 * 注意：`search.ts` 已经再导出了 `search-vendors.ts` 的
 * `SearchHit` / `SearchVendor` / `SEARCH_VENDORS` / `searchVendorOf`，
 * 所以这里不整桶再导出 search-vendors，只补它独有的符号；源文件导出名未改。
 */
export * from "./auxiliary.ts";
export * from "./internal-model.ts";
export * from "./model-chain.ts";
export * from "./provider.ts";
export * from "./provider-secrets.ts";
export * from "./search.ts";
export {
	callSearchVendor,
	plainText,
	type SearchErrorCode,
	type VendorCallInput,
	type VendorCallResult,
} from "./search-vendors.ts";
export * from "./search-config.ts";
export * from "./server-tool-support.ts";
export * from "./stream-error.ts";
export * from "./typesafe.ts";
