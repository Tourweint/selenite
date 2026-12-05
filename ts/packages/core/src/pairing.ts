import { execFile } from "node:child_process";
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname } from "node:path";

/**
 * 一次性配对码 + 设备凭据（2026-10-29）。
 *
 * 背景：App 端去掉了账号体系，但 harness 仍需要回答"这台手机是不是被允许的"。
 * 设计取舍（详见 App 仓库 `docs/设计方案/2026-10-29-去账号化与改连Harness改造方案.md` §4.6）：
 *
 * - **码里不放长期密钥**：二维码只含 6 位短码（默认 300 秒、单次、错 5 次作废），
 *   手机拿码换一个长期 `deviceToken`。截图泄露的是废码，不是凭据。
 * - **落库不落明文**：码与设备令牌都只存 sha256；库文件泄露 ≠ 凭据可用。
 * - **只存文件不建表**：数据量极小（一枚码 + 几台设备），不值得为它开一个 SQLite schema；
 *   也刻意不混进 pi-durable 的存储（那边的表由内核管，外部表混进去升级会痛）。
 */

const CODE_TTL_SECONDS = Number(process.env.PAIR_CODE_TTL_SECONDS ?? 300);
const MAX_CODE_ATTEMPTS = 5;
const MAX_DEVICES = 32;
/** 客户端 hardwareId 的长度上限（2026-11-24 C-10）：超了当"没带"，不当错误。 */
const MAX_HARDWARE_ID_LENGTH = 128;
/** 「来过、没登记」的凭据留多久、留几枚（2026-11-14 五次打磨） */
const UNCLAIMED_TTL_MS = 7 * 86_400_000;
const UNCLAIMED_MAX = 5;

const STORE_PATH =
	process.env.PAIRING_STORE_PATH?.trim() || ".data/pairing.json";

interface StoredCode {
	/** sha256(code)，不存明文 */
	hash: string;
	expiresAt: number;
	usedAt?: number;
	attempts: number;
	/**
	 * 两段式配对（2026-11-10 批 28 §一）：sha256(confirmToken)，只存哈希。
	 * 只有 `begin()` 签发的码带这一位；`confirm()` 认它，`redeem()` 不认——
	 * 保证「只扫码（拿到 code）不能完成配对」。confirmToken 与 code 同记录、同 expiresAt，
	 * 即"与 code 绑定、同生共死"（默认 5 分钟，随 `PAIR_CODE_TTL_SECONDS`）。
	 */
	confirmHash?: string;
}

/**
 * 连接方式（2026-11-14）：只由服务端按**这条请求的对端地址**判定，不由手机上报。
 *
 * - `usb`：对端是回环（手机经 `adb reverse` 把 127.0.0.1:39847 打到这台电脑）；
 * - `local`：内网地址（同一 WiFi、USB 共享网络）；
 * - `direct`：公网地址直连（自己做了端口映射才会出现）。
 *
 * 经中继进来的手机**不在这套判定里**：中继投过来的是本进程 AGENT_TOKEN 的内部请求，
 * 它对应的是中继名册的 deviceId，不是这里的配对 id（两套名册不合并，2026-11-14 拍板）。
 */
export type DeviceTransport = "usb" | "local" | "direct";

interface StoredDevice {
	id: string;
	name: string;
	/** sha256(deviceToken) */
	tokenHash: string;
	/** 最近一次连进来的方式（2026-11-14）；老记录没有这一位 = 还没连过 */
	lastTransport?: DeviceTransport;
	lastTransportAt?: number;
	/** 三种方式各自最后一次的时刻：页面用它说「上次走数据线（2 小时前）」 */
	transportAt?: Partial<Record<DeviceTransport, number>>;
	/** 指纹（2026-11-10 批 26 §四）：sha256(id + tokenHash) 的短摘要，人眼可核。 */
	fingerprint?: string;
	/** 键被换过（文件里的 tokenHash 与指纹对不上）：该设备的凭据一律 fail-closed。 */
	keyChangedAt?: number;
	/**
	 * 硬件归并键（2026-11-24 C-10）：客户端 `hardwareId` 的**二次** sha256。
	 * 只作内部归并键——不进 `listDevices()` 投影、不进日志、不当下发字段；
	 * 同一 hash 的未撤销记录在配对时复用原 id（旧令牌因 tokenHash 被覆盖自然 403）。
	 * 老记录没有这一位 = 从没带过 hardwareId，不参与归并。
	 */
	hardwareHash?: string;
	createdAt: number;
	lastSeenAt?: number;
	revokedAt?: number;
}

interface Store {
	code?: StoredCode;
	devices: StoredDevice[];
	/**
	 * 「来过、但本机没登记」的凭据（2026-11-14 五次打磨）。
	 *
	 * 现场：平板手里那枚令牌不是这台机器发的 → 每个请求都 403 → 活口表 5 分钟就把它忘了 →
	 * 页面上又什么都没有，用户的原话是"我平板明明在线，它就是找不到"。这里把"谁来过"
	 * 落一笔：只记 sha256 与方式、时间，7 天自然消失，最多 5 枚（陌生扫描器不该把这儿当记事本）。
	 */
	unclaimed?: UnclaimedPeer[];
}

/** 一枚"没登记过、但来敲过门"的凭据：只有哈希，没有名字（名字本来就不存在） */
interface UnclaimedPeer {
	/** sha256(token) */
	hash: string;
	transport: DeviceTransport;
	firstAt: number;
	lastAt: number;
}

export type RedeemError =
	| "unknown_code"
	| "code_used"
	| "code_expired"
	| "too_many_attempts";

export interface RedeemResult {
	deviceToken: string;
	deviceId: string;
	/** 人眼可核的设备指纹（批 26 §四）；开关关着时不出现。 */
	fingerprint?: string;
}

/**
 * 两段式确认（`confirm`）的错误口径（2026-11-10 批 28 §一）。
 * 与 `RedeemError` 分开：单段 `redeem` 的契约一个字不改，新增错误只服务两段式。
 *   - `confirm_required`：只给了 code、没给 confirmToken（"只有 code 不能完成"）；
 *   - `bad_confirm`：confirmToken 错了；
 *   - `code_used`：重放（code / confirmToken 一次性，成功即作废）。
 * 其余 `unknown_code` / `code_expired` / `too_many_attempts` 与单段同义。
 */
export type ConfirmError =
	| "unknown_code"
	| "confirm_required"
	| "bad_confirm"
	| "code_used"
	| "code_expired"
	| "too_many_attempts";

/** 两段式开关（2026-11-10 批 28 §一）：默认 true（收紧）。false / 0 / off → 回到旧单段。 */
export function pairTwoStepEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.PAIR_TWO_STEP ?? "").trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * 指纹开关（2026-11-10 批 26 §四）：默认开。
 * `PAIR_DEVICE_FINGERPRINT=false` → 不生成 / 不下发指纹，也不做键变更判定（一行回滚）。
 */
export function deviceFingerprintEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.PAIR_DEVICE_FINGERPRINT ?? "").trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * 「认领未登记凭据」开关（2026-11-14 五次打磨）：默认开。
 * `PAIR_ADOPT=false` → 认领端点 404、设备列表不再上报 `unclaimed`，一行 env 退回上一形态。
 */
export function pairAdoptEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.PAIR_ADOPT ?? "").trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * 硬件归并开关（2026-11-24 C-10）：默认开。
 * `DEVICE_HARDWARE_MERGE=false` → **完全忽略**请求里的 `hardwareId`，逐字回到改动前的行为
 * （同一台手机重配又堆一条记录）。一行 env 回滚，不必改代码。
 */
export function deviceHardwareMergeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.DEVICE_HARDWARE_MERGE ?? "").trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * 请求里的 `hardwareId` → 服务端只存的二次 hash（2026-11-24 C-10）。
 *
 * 非字符串 / 空 / 超过 128 字符一律当"没带"（**不当错误**）：这是纯增量字段，
 * 老客户端缺字段、新客户端读不到系统 id 时都应该逐字走旧行为。
 */
export function hardwareHashOf(hardwareId: unknown): string | undefined {
	if (typeof hardwareId !== "string") return undefined;
	const trimmed = hardwareId.trim();
	if (!trimmed || trimmed.length > MAX_HARDWARE_ID_LENGTH) return undefined;
	return sha256(trimmed);
}

/**
 * 两个配对路由共用的一步：开关 + 形状一起判。
 * 返回 undefined = 本次按旧行为（每次新建一条记录）。
 */
export function hardwareHashForRequest(
	hardwareId: unknown,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return deviceHardwareMergeEnabled(env) ? hardwareHashOf(hardwareId) : undefined;
}

/**
 * 设备指纹：`sha256("lifediary-device-v1|id|tokenHash")` 前 12 位十六进制，4-4-4 分组。
 *
 * 只回答一个问题——"手机上和电脑上显示的是不是同一台"。48 bit 够人眼核对，
 * **不可反推令牌**，也不当凭据用（鉴权仍只认 deviceToken 的 sha256）。
 */
export function deviceFingerprint(deviceId: string, tokenHash: string): string {
	const digest = createHash("sha256")
		.update(`lifediary-device-v1|${deviceId}|${tokenHash}`)
		.digest("hex")
		.slice(0, 12)
		.toUpperCase();
	return `${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}`;
}

/**
 * 令牌的 sha256（2026-11-14 五次打磨）：其它模块要给"此刻谁在说话"记一笔"这枚凭据是谁的"，
 * 不必自己再拼一遍（拼错一个字母就永远认不出来）。
 */
export function hashToken(token: string): string {
	return sha256(token);
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/** 定长比较（两个 sha256 hex 等长），避免把"前缀对了"泄露给计时攻击 */
function hashEquals(a: string, b: string): boolean {
	const bufferA = Buffer.from(a);
	const bufferB = Buffer.from(b);
	if (bufferA.length !== bufferB.length) return false;
	return timingSafeEqual(bufferA, bufferB);
}

function load(storePath: string): Store {
	try {
		if (!existsSync(storePath)) return { devices: [] };
		const parsed = JSON.parse(readFileSync(storePath, "utf8")) as Store;
		return { code: parsed.code, devices: Array.isArray(parsed.devices) ? parsed.devices : [] };
	} catch (error) {
		// 文件损坏就当作没有配对过（设备得重新扫一次），而不是让服务起不来
		console.warn(
			`[pairing] 读取 ${storePath} 失败，按空状态继续: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { devices: [] };
	}
}

function save(storePath: string, store: Store): void {
	mkdirSync(dirname(storePath), { recursive: true });
	const tmp = `${storePath}.tmp`;
	writeFileSync(tmp, JSON.stringify(store, null, 2), "utf8");
	renameSync(tmp, storePath);
}

export class PairingStore {
	private readonly store: Store;

	constructor(private readonly storePath: string = STORE_PATH) {
		this.store = load(storePath);
		// 迁移 + 键变更判定都在构造时做一次：指纹缺失补算，指纹对不上 → 标记 fail-closed。
		if (deviceFingerprintEnabled()) this.sealFingerprints();
	}

	/**
	 * 给每台设备补/核指纹（2026-11-10 批 26 §四）。
	 *
	 * - 老记录没有指纹 → 补算写入（一次性迁移，不算键变更）；
	 * - 有指纹但对不上 → **标记 keyChangedAt**，该设备凭据 failed closed。
	 *   键只会在配对时生成、正常路径不会变；对不上说明文件被改过 / 从别的机器搬了过来，
	 *   这时"静默按新键认"等于把别人换进来的键当成主人。
	 */
	private sealFingerprints(now = Date.now()): void {
		let dirty = false;
		for (const device of this.store.devices) {
			const expected = deviceFingerprint(device.id, device.tokenHash);
			if (device.fingerprint === undefined) {
				device.fingerprint = expected;
				dirty = true;
				continue;
			}
			if (device.fingerprint !== expected && device.keyChangedAt === undefined) {
				device.keyChangedAt = now;
				dirty = true;
				console.warn(
					`[pairing] 设备 ${device.id.slice(0, 8)} 的凭据指纹不匹配，已按 fail-closed 停用`,
				);
			}
		}
		if (dirty) this.persist();
	}

	/** 落盘失败只 warn：配对库写不进去不该让服务起不来（与 load 同口径）。 */
	private persist(): void {
		try {
			save(this.storePath, this.store);
		} catch (error) {
			console.warn(
				`[pairing] 写入 ${this.storePath} 失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/** 生成一枚新码（同一时刻只保留一枚；新码顶掉旧码）。返回明文码，只在此刻存在。 */
	issueCode(now = Date.now()): { code: string; expiresAt: number } {
		const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
		const expiresAt = now + CODE_TTL_SECONDS * 1000;
		this.store.code = { hash: sha256(code), expiresAt, attempts: 0 };
		this.persist();
		return { code, expiresAt };
	}

	/**
	 * 两段式第一段（2026-11-10 批 28 §一）：出一枚带 `confirmToken` 的码。
	 *
	 * `code` 给手机扫（进二维码），`confirmToken` 给**电脑端**确认（不随二维码下发）。
	 * 两者都只在此刻以明文返回一次，落盘都只有 sha256；同一记录、同一过期时刻。
	 * 语义：**只拿到 code 不能换凭据**，必须 `confirm()` 同时交出 code + confirmToken。
	 */
	begin(now = Date.now()): { code: string; expiresAt: number; confirmToken: string } {
		const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
		const confirmToken = randomBytes(24).toString("base64url");
		const expiresAt = now + CODE_TTL_SECONDS * 1000;
		this.store.code = {
			hash: sha256(code),
			expiresAt,
			attempts: 0,
			confirmHash: sha256(confirmToken),
		};
		this.persist();
		return { code, expiresAt, confirmToken };
	}

	/** 当前是否还有一枚可用码（调试页据此显示"生成/等待扫码"） */
	hasLiveCode(now = Date.now()): boolean {
		return this.peekCode(now)?.live ?? false;
	}

	/**
	 * **只读**查当前码（2026-11-28 P0 增强：常驻保码循环）。
	 *
	 * 三项判定与 `redeem()` / `confirm()` 的前几行逐字同口径（未用过 `usedAt`、没过期
	 * `expiresAt`、没撞破 `attempts`），只是**不写**：不落盘、不累计 attempts、不动任何字段。
	 *
	 * 多给一个 `hash` 是因为盘上只存 sha256：保码循环拿它跟"自己手里那枚的 sha256"比，
	 * 对上了就是"盘上这枚正是我写进这台手机的"——直接复用，不新发（不把 `/pair` 页与二维码
	 * 上的码位顶掉）。拿回来的只有摘要，不等于拿到明文。
	 */
	peekCode(
		now = Date.now(),
	): { hash: string; expiresAt: number; usedAt?: number; live: boolean } | undefined {
		const code = this.store.code;
		if (!code) return undefined;
		return {
			hash: code.hash,
			expiresAt: code.expiresAt,
			...(code.usedAt !== undefined ? { usedAt: code.usedAt } : {}),
			live: !code.usedAt && code.expiresAt > now && code.attempts < MAX_CODE_ATTEMPTS,
		};
	}

	/**
	 * 发设备凭据（单段 redeem / 两段式 confirm 共用）：生成令牌、登记设备、把码标记为已用。
	 * 抽出来是为了两段式与单段逐字节共用同一套设备语义（指纹 / 上限 / 落盘），不改 `redeem` 行为。
	 *
	 * `hardwareHash`（2026-11-24 C-10）：同一 hash 的**未撤销**记录存在时**复用其 id**——
	 * 覆盖 tokenHash（旧令牌因此自然 403）、刷新名字 / 最近在线、重算指纹、清 `keyChangedAt`。
	 * 已撤销的记录**不复活**（撤销是明确作废意图，重配按新建）；`hardwareHash` 缺省 = 旧行为。
	 */
	private issueDevice(deviceName: string, now: number, hardwareHash?: string): RedeemResult {
		const deviceToken = randomBytes(32).toString("base64url");
		const tokenHash = sha256(deviceToken);
		const name = deviceName.trim().slice(0, 40) || "手机";
		const withFingerprint = deviceFingerprintEnabled();
		const reusable = hardwareHash
			? this.store.devices.find((item) => !item.revokedAt && item.hardwareHash === hardwareHash)
			: undefined;
		let device: StoredDevice;
		if (reusable) {
			// 复用：id 不变，主机位 / 设备描述 / 审计引用都挂在 id 上，不用迁移。
			reusable.tokenHash = tokenHash;
			reusable.name = name;
			reusable.lastSeenAt = now;
			// 重配对 = 主人持码重新认领，上一轮的"键被换过"标记不该继续锁死新令牌。
			delete reusable.keyChangedAt;
			// 指纹随令牌走：开着就重算；关着就把旧值删掉——留着会在下次开启时被判成"键被换过"。
			if (withFingerprint) reusable.fingerprint = deviceFingerprint(reusable.id, tokenHash);
			else delete reusable.fingerprint;
			device = reusable;
		} else {
			const id = randomBytes(8).toString("hex");
			device = {
				id,
				name,
				tokenHash,
				createdAt: now,
				...(hardwareHash ? { hardwareHash } : {}),
				...(withFingerprint ? { fingerprint: deviceFingerprint(id, tokenHash) } : {}),
			};
		}
		const current = this.store.code;
		if (current) current.usedAt = now;
		// 设备上限：踢掉最久没用过的那台（防无限堆积）。复用时先摘掉旧位置再重新排，避免重复一条。
		this.store.devices = [...this.store.devices.filter((item) => item !== device), device]
			.filter((item) => !item.revokedAt)
			.sort((a, b) => (b.lastSeenAt ?? b.createdAt) - (a.lastSeenAt ?? a.createdAt))
			.slice(0, MAX_DEVICES);
		this.persist();
		return {
			deviceToken,
			deviceId: device.id,
			...(withFingerprint && device.fingerprint ? { fingerprint: device.fingerprint } : {}),
		};
	}

	/** 用码换设备凭据（单段 / 回滚通道）。失败会累计尝试次数（撞上限即作废这枚码）。 */
	redeem(
		code: string,
		deviceName: string,
		now = Date.now(),
		hardwareHash?: string,
	): RedeemResult | RedeemError {
		const current = this.store.code;
		if (!current) return "unknown_code";
		if (current.usedAt) return "code_used";
		if (current.expiresAt <= now) return "code_expired";
		if (current.attempts >= MAX_CODE_ATTEMPTS) return "too_many_attempts";
		// 两段式码带 confirmHash：从**单段视角**它不是一枚可兑的码。服务端在
		// PAIR_TWO_STEP=true 时直接关掉 /pair/redeem 路由；这里再兜一层，避免任何
		// 其它调用面绕过开关把两段式码单段兑掉（"只扫码不能完成"）。
		if (current.confirmHash) return "unknown_code";

		if (!hashEquals(current.hash, sha256(code.trim()))) {
			current.attempts += 1;
			this.persist();
			return current.attempts >= MAX_CODE_ATTEMPTS ? "too_many_attempts" : "unknown_code";
		}

		return this.issueDevice(deviceName, now, hardwareHash);
	}

	/**
	 * 两段式第二段（2026-11-10 批 28 §一）：code + confirmToken 同时正确才发凭据。
	 *
	 * - `confirmToken` 一次性、随 code 一起 5 分钟过期、与 code 绑定（同一记录）；
	 * - 只给 code（无 confirmToken）→ `confirm_required`；confirmToken 错 → `bad_confirm`；
	 * - **失败一律计入既有 `attempts`**（与 `redeem` 共用一个计数器、共用 MAX_CODE_ATTEMPTS）；
	 * - 成功即把码标记已用，重放第二次 → `code_used`。
	 */
	confirm(
		code: string,
		confirmToken: string,
		deviceName: string,
		now = Date.now(),
		hardwareHash?: string,
	): RedeemResult | ConfirmError {
		const current = this.store.code;
		// 不是两段式码（普通 issueCode 出的）→ 不走这里，按"没有待确认的码"处理。
		if (!current || !current.confirmHash) return "unknown_code";
		if (current.usedAt) return "code_used";
		if (current.expiresAt <= now) return "code_expired";
		if (current.attempts >= MAX_CODE_ATTEMPTS) return "too_many_attempts";

		if (!hashEquals(current.hash, sha256(code.trim()))) {
			current.attempts += 1;
			this.persist();
			return current.attempts >= MAX_CODE_ATTEMPTS ? "too_many_attempts" : "unknown_code";
		}

		const supplied = (confirmToken ?? "").trim();
		if (!supplied || !hashEquals(current.confirmHash, sha256(supplied))) {
			current.attempts += 1;
			this.persist();
			if (current.attempts >= MAX_CODE_ATTEMPTS) return "too_many_attempts";
			return supplied ? "bad_confirm" : "confirm_required";
		}

		return this.issueDevice(deviceName, now, hardwareHash);
	}

	/** 设备凭据是否有效（每次请求都会走一次；命中即刷新 lastSeenAt，但最多每分钟落一次盘）
	 *
	 * `transport`（2026-11-14）：调用方按对端地址推出来的连接方式。传了就顺手记进设备记录——
	 * 页面要回答"这台设备是怎么连的、上一次是怎么连的"，而这件事只有服务端看得见。
	 */
	verifyDeviceToken(token: string, now = Date.now(), transport?: DeviceTransport): boolean {
		const hash = sha256(token);
		let touched = false;
		for (const device of this.store.devices) {
			if (device.revokedAt) continue;
			// 键变更 fail-closed（批 26 §四）：指纹对不上的设备不再接受任何凭据，
			// 直到主人在电脑上撤销 / 重新配对。宁可多要求一次配对，不静默认一把被换掉的键。
			if (device.keyChangedAt) continue;
			if (!hashEquals(device.tokenHash, hash)) continue;
			if (!device.lastSeenAt || now - device.lastSeenAt > 60_000) {
				device.lastSeenAt = now;
				touched = true;
			}
			// 方式每次变了就立刻落盘（不跟着 60s 节流走），否则页面会把"上次走数据线"说成别的
			if (transport && device.lastTransport !== transport) {
				device.lastTransport = transport;
				device.lastTransportAt = now;
				device.transportAt = { ...device.transportAt, [transport]: now };
				touched = true;
			} else if (transport && now - (device.lastTransportAt ?? 0) > 60_000) {
				device.lastTransportAt = now;
				device.transportAt = { ...device.transportAt, [transport]: now };
				touched = true;
			}
			if (touched) this.persist();
			return true;
		}
		return false;
	}

	/** 令牌属于哪台设备（**含已撤销 / 键变更**）。
	 *
	 * 只用于展示："它正拿着这枚凭据来敲门，但被拒了"——鉴权结论永远以 `verifyDeviceToken` 为准。
	 * 返回 null = 这枚令牌不属于本机任何一条记录（外人 / 旧版令牌）。
	 */
	identifyDeviceToken(token: string): { id: string; name: string; revoked: boolean } | null {
		const hash = sha256(token);
		for (const device of this.store.devices) {
			if (!hashEquals(device.tokenHash, hash)) continue;
			return {
				id: device.id,
				name: device.name,
				revoked: Boolean(device.revokedAt) || Boolean(device.keyChangedAt),
			};
		}
		return null;
	}

	/** 对外设备清单：始终不含 tokenHash 与 hardwareHash（后者只是内部归并键）；开关关着时连指纹 / 键变更位也不出现（回滚）。 */
	listDevices(): Array<Omit<StoredDevice, "tokenHash" | "hardwareHash">> {
		const withFingerprint = deviceFingerprintEnabled();
		return this.store.devices.map(({ tokenHash: _hidden, hardwareHash: _hardware, ...rest }) => {
			if (withFingerprint) return rest;
			const { fingerprint: _fingerprint, keyChangedAt: _keyChanged, ...legacy } = rest;
			return legacy;
		});
	}

	revokeDevice(id: string, now = Date.now()): boolean {
		const device = this.store.devices.find((item) => item.id === id && !item.revokedAt);
		if (!device) return false;
		device.revokedAt = now;
		this.persist();
		return true;
	}

	/**
	 * 彻底删掉一条设备记录（2026-11-14 五次打磨）。
	 *
	 * 撤销只回答"这枚凭据作废了"，记录本身还留在名册里占一行——用户的原话是"已经移除的
	 * 平板自检可以删除"。删的是**名册这一条**：它不再出现在设备列表里，也不再参与"同名合并"。
	 * 只该用在已撤销的旧记录上（活动的设备要先撤销），判断交给调用方。
	 */
	removeDevice(id: string): boolean {
		const before = this.store.devices.length;
		this.store.devices = this.store.devices.filter((item) => item.id !== id);
		if (this.store.devices.length === before) return false;
		this.persist();
		return true;
	}

	/**
	 * 认领一枚"本机没登记、但此刻正连着"的凭据（2026-11-14 五次打磨）。
	 * 场景：平板手里那枚令牌不是本机发出去的（另一台机器配的 / 中继发的 / 旧库留下的），
	 * 于是每个请求都 403，页面上只能把它叫"未知凭据"——用户看到的就是"平板明明在线，
	 * 可列表里没有它"。把它的 sha256 直接登记成一台设备，凭据立刻生效，不用重新扫码。
	 *
	 * 安全边界不在这一层：调用方必须自己证明"这枚哈希此刻真在连着"（活口表 + 本机页面）。
	 * 这里只拒绝两种：已经登记过的哈希（重复认领），和名册已满。
	 */
	adoptTokenHash(
		tokenHash: string,
		name: string,
		now = Date.now(),
	): { id: string; name: string } | "duplicate" | "too_many" {
		const normalized = tokenHash.trim().toLowerCase();
		// 只收本进程算出来的形状（64 位 hex）：别的写法一律当"不是这枚凭据"
		if (!/^[0-9a-f]{64}$/.test(normalized)) return "duplicate";
		if (this.store.devices.some((item) => hashEquals(item.tokenHash, normalized))) return "duplicate";
		if (this.store.devices.filter((item) => !item.revokedAt).length >= MAX_DEVICES) return "too_many";
		const id = randomBytes(8).toString("hex");
		const device: StoredDevice = {
			id,
			name: name.trim().slice(0, 40) || "设备",
			tokenHash: normalized,
			createdAt: now,
			...(deviceFingerprintEnabled() ? { fingerprint: deviceFingerprint(id, normalized) } : {}),
		};
		// 已撤销的老记录不清：认领不是"新配对"，没理由顺手把别人的历史抹掉。
		this.store.devices = [...this.store.devices, device];
		this.persist();
		return { id, name: device.name };
	}

	/**
	 * 记一笔"这枚没登记的凭据来过"（2026-11-14 五次打磨）。
	 *
	 * 每次 403 都会调一次。同一枚 60 秒内不重复落盘（扫描器打过来时别把磁盘写穿）；
	 * 已登记成设备的哈希不再记；7 天前的自动丢，最多留 5 枚。
	 */
	noteUnclaimed(tokenHash: string, transport: DeviceTransport, now = Date.now()): void {
		const normalized = tokenHash.trim().toLowerCase();
		if (!/^[0-9a-f]{64}$/.test(normalized)) return;
		if (this.store.devices.some((item) => hashEquals(item.tokenHash, normalized))) return;
		const list = this.store.unclaimed ?? [];
		const cutoff = now - UNCLAIMED_TTL_MS;
		const trimmed = list.filter((item) => item.lastAt > cutoff);
		let touched = trimmed.length !== list.length;
		const index = trimmed.findIndex((item) => item.hash === normalized);
		if (index >= 0) {
			const item = trimmed[index]!;
			if (now - item.lastAt > 60_000 || item.transport !== transport) touched = true;
			item.lastAt = now;
			item.transport = transport;
		} else {
			trimmed.push({ hash: normalized, transport, firstAt: now, lastAt: now });
			touched = true;
		}
		const kept = trimmed.sort((a, b) => b.lastAt - a.lastAt).slice(0, UNCLAIMED_MAX);
		if (kept.length !== trimmed.length) touched = true;
		this.store.unclaimed = kept;
		if (touched) this.persist();
	}

	/**
	 * 「来过、但还没登记」的凭据（页面用它把平板显示出来，而不是一片空白）。
	 * 只给 8 位短号：认领时按短号回查，完整哈希不出服务端。
	 */
	listUnclaimed(
		now = Date.now(),
	): Array<{ tokenHint: string; transport: DeviceTransport; firstAt: number; lastAt: number }> {
		return (this.store.unclaimed ?? [])
			.filter(
				(item) =>
					item.lastAt > now - UNCLAIMED_TTL_MS &&
					!this.store.devices.some((device) => hashEquals(device.tokenHash, item.hash)),
			)
			.sort((a, b) => b.lastAt - a.lastAt)
			.map((item) => ({
				tokenHint: item.hash.slice(0, 8),
				transport: item.transport,
				firstAt: item.firstAt,
				lastAt: item.lastAt,
			}));
	}

	/** 按短号取回完整哈希（认领用）；取不到返回 null */
	unclaimedHashByHint(tokenHint: string, now = Date.now()): string | null {
		const hint = tokenHint.trim().toLowerCase();
		const match = (this.store.unclaimed ?? []).find(
			(item) => item.hash.startsWith(hint) && item.lastAt > now - UNCLAIMED_TTL_MS,
		);
		return match?.hash ?? null;
	}

	/** 认领（或它自己变成正式设备）之后，把这枚哈希从"来过"里摘掉 */
	forgetUnclaimed(tokenHash: string): void {
		const normalized = tokenHash.trim().toLowerCase();
		const list = this.store.unclaimed ?? [];
		const kept = list.filter((item) => item.hash !== normalized);
		if (kept.length === list.length) return;
		this.store.unclaimed = kept;
		this.persist();
	}

	/** 调试页展示：当前码还剩多少秒（没有可用码返回 0） */
	codeRemainingSeconds(now = Date.now()): number {
		const code = this.store.code;
		if (!code || code.usedAt || code.expiresAt <= now) return 0;
		return Math.max(0, Math.ceil((code.expiresAt - now) / 1000));
	}
}

/** 配对链接：手机扫出来的就是这一行（自定义 scheme，App 自己 parse） */
export function buildPairUrl(base: string, code: string): string {
	const url = new URL(base.startsWith("http") ? base : `http://${base}`);
	return `lifediary-pair://v1?base=${encodeURIComponent(url.origin)}&code=${code}`;
}

/**
 * 手机该连的地址：显式 `PAIR_BASE_URL` 优先，否则取首个非内网回环的 IPv4 + 端口。
 * 手机经 USB 反代时也可能填 127.0.0.1，所以这里只负责"给一个大概率可用的默认值"。
 */
export function resolvePairBase(port: number): string {
	const explicit = process.env.PAIR_BASE_URL?.trim();
	if (explicit) return explicit.replace(/\/+$/, "");
	const interfaces = networkInterfaces();
	for (const group of Object.values(interfaces)) {
		for (const item of group ?? []) {
			if (item.family === "IPv4" && !item.internal) return `http://${item.address}:${port}`;
		}
	}
	return `http://127.0.0.1:${port}`;
}

// ── USB 自动发码（2026-11-28 P0：全路径无感配对方案 §二）─────────────────
/**
 * 开关：`LIFEDIARY_USB_AUTO_PAIRING=false` → 端点业务拒绝（400 带说明，不是 404）。
 * 默认开，`0` / `off` 也算关（与 `PAIR_TWO_STEP` 等既有开关同口径），一行 env 回滚。
 */
export function usbAutoPairingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.LIFEDIARY_USB_AUTO_PAIRING ?? "").trim().toLowerCase();
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/** adb 单步超时（任务书口径 5s）。`adb devices` 要起守护进程时也吃这一档，不另设。 */
const ADB_TIMEOUT_MS = 5000;

/**
 * 常驻保码周期（2026-11-28 P0 增强）：30 秒一轮。
 *
 * 够快接上"插了线、几秒内就能连"，又不至于让 adb 常驻忙（每轮 `adb devices` 是一次子进程）。
 * 刻意不上 `adb track-devices` 事件流：那要多养一个常驻子进程，30s 轮询已够用（方案里明确不做）。
 */
const USB_PROVISION_INTERVAL_MS = 30_000;

/**
 * `serial → 本进程上次写进这台手机的那枚码`（**只存内存，进程重启即忘**）。
 *
 * 作用只有一个：写入前比对，同一枚码不重复 `settings put`——否则每 30s 都要动一次
 * `Settings.Global`（无谓 churn，还会把手机侧的写入时机搅乱）。忘掉也无害：最多重写一次。
 * 明文只在这一处和 adb 命令行里存在，不进日志。
 */
const lastWrittenCode = new Map<string, string>();

/**
 * 出码 + 扫码链接：`POST /api/v1/pair/code` 与 USB 自动发码共用这一处
 * （2026-11-28 P0 最小提炼：路由里原本内联的 `issueCode` + `buildPairUrl` 搬到这里，行为不变）。
 */
export function issuePairCode(
	store: PairingStore,
	port: number,
): { code: string; expiresAt: number; url: string } {
	const { code, expiresAt } = store.issueCode();
	return { code, expiresAt, url: buildPairUrl(resolvePairBase(port), code) };
}

/** 跑一次 adb：argv 数组直传、绝不拼字符串；失败把子进程错误原样抛出，由调用方翻译成人话。 */
function runAdb(args: string[]): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			"adb",
			args,
			{ timeout: ADB_TIMEOUT_MS, windowsHide: true, encoding: "utf8" },
			(error, stdout, stderr) => {
				if (error) reject(error);
				else resolve({ stdout, stderr });
			},
		);
	});
}

/**
 * `adb devices` 的文本 → 设备行（serial + state）。
 *
 * 只认「serial<TAB>state」两列：标题行（`List of devices attached`）、空行、
 * 守护进程提示（`* daemon not running...`，一般走 stderr，出现也不认）一律跳过。
 * state 原样保留（device / unauthorized / offline / recovery ...），由调用方决定怎么处理。
 */
function parseAdbDevices(stdout: string): Array<{ serial: string; state: string }> {
	const devices: Array<{ serial: string; state: string }> = [];
	for (const line of stdout.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("*") || trimmed.startsWith("List of devices")) continue;
		const [serial, state] = trimmed.split(/\s+/);
		if (!serial || !state) continue;
		devices.push({ serial, state });
	}
	return devices;
}

/**
 * 子进程错误的一句话描述：只取「超时 / 退出码 / 错误名」。
 *
 * **不搬原始 stderr**：那里可能带着命令行里的参数（`settings put ... <code>` 的码就在里面），
 * 码一旦进了响应或日志就等于把凭据写在了别人看得见的地方。
 */
function execErrorDetail(error: unknown): string {
	if (!error || typeof error !== "object") return "";
	const { code, killed } = error as { code?: unknown; killed?: unknown };
	if (killed) return "超时";
	if (typeof code === "number") return `退出码 ${code}`;
	if (typeof code === "string") return code; // ENOENT / EACCES
	return "";
}

function adbStepFailure(step: string, error: unknown): string {
	const detail = execErrorDetail(error);
	return detail ? `${step}失败（${detail}）` : `${step}失败`;
}

/**
 * 探一次 `adb devices`。两种"探测不到"都翻译成一句话回给端点（200 + error，不 500）：
 * adb 根本没装（ENOENT）→「未检测到 adb」；其它（守护进程起不来 / 超时 / 权限）→「adb 探测失败」。
 *
 * `quiet`（2026-11-28 P0 增强的常驻保码用）：失败**不打日志**。30s 一轮的循环里，
 * 没装 adb 的机器会每 30s 刷一行、一天上千行——常态必须零日志，这里只安静地返回失败。
 */
async function probeAdbDevices(options: { quiet?: boolean } = {}): Promise<
	| { ok: true; devices: Array<{ serial: string; state: string }> }
	| { ok: false; error: string }
> {
	const quiet = options.quiet === true;
	try {
		const { stdout } = await runAdb(["devices"]);
		return { ok: true, devices: parseAdbDevices(stdout) };
	} catch (error) {
		if ((error as { code?: unknown } | null)?.code === "ENOENT") {
			if (!quiet) console.warn("[pair] USB 自动发码：这台机器上没有 adb");
			return { ok: false, error: "未检测到 adb" };
		}
		if (!quiet) {
			console.warn(`[pair] USB 自动发码：adb devices ${execErrorDetail(error) || "失败"}`);
		}
		return { ok: false, error: "adb 探测失败" };
	}
}

export interface UsbProvisionDevice {
	serial: string;
	state: string;
	result: "provisioned" | "unauthorized" | "error";
	message?: string;
}

export interface UsbProvisionOutcome {
	devices: UsbProvisionDevice[];
	error?: string;
}

/**
 * 「确保」一枚可用码（2026-11-28 P0 增强）：usb-provision 端点与常驻保码共用。
 *
 * 判定顺序：
 * 1. 盘上有一枚**有效且未用过**的码，并且这枚明文在本进程手里（`peekCode().hash` 与内存映射
 *    里某枚码的 sha256 相同——多台同插时共用同一枚，单码 store 的边界照旧）→ 直接复用它，
 *    **不新发**：按钮连点、循环每轮都不该把 `/pair` 页与二维码上那枚码顶掉；
 * 2. 没有可用码（没有 / 已用过 / 已过期 / 撞破尝试上限）→ `issuePairCode()` 新发一枚；
 * 3. 盘上有一枚活码但**明文不在手里**（别的入口发的：`/pair` 页、`pair/code`；盘上只有 sha256）。
 *    - `displaceLive = true`（端点：用户按下按钮，就是要此刻把码送到手机）→ 顶掉它、改发新的，
 *      与改动前的端点同行为（重载签名保证这条路径一定拿到 string）；
 *    - `displaceLive = false`（30s 常驻循环）→ `undefined`：这轮**不新发也不写**，宁可晚 ≤5 分钟
 *      等它过期，也不悄悄把人在屏幕上看的那枚码顶掉（自愈：下一轮自然出新码）。
 */
function ensureUsbCode(store: PairingStore, port: number, displaceLive: true): string;
function ensureUsbCode(
	store: PairingStore,
	port: number,
	displaceLive: false,
): string | undefined;
function ensureUsbCode(
	store: PairingStore,
	port: number,
	displaceLive: boolean,
): string | undefined {
	const current = store.peekCode();
	if (current?.live) {
		// 明文只有"本进程写出去过"时才拿得到：在映射里按 sha256 找那枚码。
		// 找不到 = 这枚是别的入口发的，盘上只有摘要，明文拿不回来。
		let known: string | undefined;
		for (const written of lastWrittenCode.values()) {
			if (sha256(written) === current.hash) {
				known = written;
				break;
			}
		}
		if (known !== undefined) return known;
		if (!displaceLive) return undefined;
	}
	return issuePairCode(store, port).code;
}

/**
 * 给**此刻插在这台电脑上**的手机发一次性配对码（2026-11-28 P0，按钮/端点路径）。
 *
 * 信任锚是 **adb 授权**（手机上弹过的"允许 USB 调试"）：adb 能做的事（装应用、跑 shell）
 * 远大于一枚对话令牌，所以经它送码不扩大攻击面。每台已授权设备依次做三步：
 *   ① `adb -s <serial> reverse tcp:<port> tcp:<port>`，把手机回环端口打到本机；
 *   ② 确保一枚码（`ensureUsbCode`：盘上已有有效码且是写过的那枚就复用，否则新发——与常驻循环同一处逻辑）；
 *   ③ `adb -s <serial> shell settings put global lifediary_pair_code <code>`。
 * 手机端读 `Settings.Global` → 走现有 redeem / 两段式 confirm → 自己 `settings delete` 自清。
 *
 * 边界：仍是一次调用探一次（"按钮立即发码"语义不变；常驻保码在 `startUsbProvisionLoop` 里另起，
 * 由 listen 成功后挂上）；一次只维护一枚码（`pair/code` 的既有一枚码语义，不做多码管理——
 * 多台同时插线时后发的那枚会顶掉前一枚）；码不回传调用方（前端不需要，少一个人手里有明文）。
 *
 * 日志只记台数与 result 计数：serial 是设备标识、码是凭据，两样都不进日志。
 */
export async function provisionUsbDevices(
	store: PairingStore,
	port: number,
): Promise<UsbProvisionOutcome> {
	const probe = await probeAdbDevices();
	if (!probe.ok) return { devices: [], error: probe.error };

	const devices = probe.devices;
	const results: UsbProvisionDevice[] = [];
	const counts = { provisioned: 0, unauthorized: 0, error: 0 };

	for (const device of devices) {
		if (device.state === "unauthorized") {
			// 手机上还没点"允许 USB 调试"：连 adb shell 都跑不了，只能如实回一条让页面提示。
			results.push({ serial: device.serial, state: device.state, result: "unauthorized" });
			counts.unauthorized += 1;
			continue;
		}
		if (device.state !== "device") {
			// offline / recovery / sideload 之类：不是"没授权"，而是这个状态发不了码。
			results.push({
				serial: device.serial,
				state: device.state,
				result: "error",
				message: `设备状态是 ${device.state}，未发码`,
			});
			counts.error += 1;
			continue;
		}

		const tunnel = `tcp:${port}`;
		try {
			await runAdb(["-s", device.serial, "reverse", tunnel, tunnel]);
		} catch (error) {
			results.push({
				serial: device.serial,
				state: device.state,
				result: "error",
				message: adbStepFailure("反向隧道", error),
			});
			counts.error += 1;
			continue;
		}

		// 按钮路径：明文不在手里时允许顶掉盘上那枚（用户按下了按钮，就是要此刻拿到码）。
		const code = ensureUsbCode(store, port, true);
		try {
			await runAdb([
				"-s",
				device.serial,
				"shell",
				"settings",
				"put",
				"global",
				"lifediary_pair_code",
				code,
			]);
		} catch (error) {
			// 只报"哪一步 + 退出码/超时"，绝不把 code 带回去（它可能出现在原始命令行里）。
			results.push({
				serial: device.serial,
				state: device.state,
				result: "error",
				message: adbStepFailure("写入配对码", error),
			});
			counts.error += 1;
			continue;
		}

		// 端点写成功的码也记进同一份内存映射：常驻循环据此认定"这台手机上已经是这枚了"，不再重写。
		lastWrittenCode.set(device.serial, code);
		results.push({ serial: device.serial, state: device.state, result: "provisioned" });
		counts.provisioned += 1;
	}

	console.log(
		`[pair] USB 自动发码：探测 ${devices.length} 台（成功 ${counts.provisioned}，未授权 ${counts.unauthorized}，失败 ${counts.error}）`,
	);
	return { devices: results };
}

/**
 * 常驻保码循环（2026-11-28 P0 增强）：**每 30s 一轮**，让插着线的手机永远有一枚可用码。
 *
 * 现场：发码原本只在浮层「检测 USB 设备」按钮那一处；手机里残留的是已兑换过的旧码，
 * 于是"清空令牌后想重连"得先进浮层点一下按钮。这里把发码搬到后台常驻：手机一直插着线，
 * 盘上那枚码一旦被兑掉/过期，30s 内就补一枚并写进 `Settings.Global`——不用插拔、不用进浮层。
 *
 * 每轮（安静跑，只有状态变化才打日志）：
 *   1. `adb devices`（`quiet`：没装 adb / 起不来都只算"这轮没设备"）；
 *   2. 对每台 `state === "device"` 设备：`adb reverse` 每轮补一次（拔插后映射会随连接消失）→
 *      `ensureUsbCode(..., displaceLive: false)` → 与内存映射比对，同一枚码**不再写**；
 *   3. `unauthorized` / `offline` 之类照端点口径跳过：不写码，也不算"有设备接入"。
 *
 * 刻意不做（写进注释免得后来者补"优化"）：
 * - **不做 `adb track-devices` 事件流**：30s 轮询足够，少一个常驻子进程；
 * - **不做多码管理**：单码 store 语义不变（多台同插后者顶前者，与端点同一边界）；
 * - **不动手机端**：触发点已够（进连接页 / 检测连接）。**刻意不做"断开后自动重连"**——
 *   "断开连接"是用户的明确意图，自动接回去等于这个按钮没作用。
 *
 * 返回停止函数；开关 `LIFEDIARY_USB_AUTO_PAIRING=false` 时不启动（端点行为也不变）。
 * 和 `usb-provision` 端点**必须共用同一个 `PairingStore` 实例**（`index.ts` 里的 `pairing`）：
 * 两实例各持一份内存副本，一边发码另一边兑不出来。
 */
export function startUsbProvisionLoop(
	store: PairingStore,
	port: number,
): (() => void) | undefined {
	if (!usbAutoPairingEnabled()) return undefined;

	/** 上一轮是否还在跑：adb 卡在超时里时，30s 到了也不叠加第二只子进程。 */
	let inFlight = false;
	/** 是否处于"有设备接入、正在保码"：日志只在它翻转时打一行，常态零日志。 */
	let provisioning = false;

	const runRound = async (): Promise<void> => {
		if (inFlight) return; // 上一轮没跑完：跳过，绝不叠加
		inFlight = true;
		try {
			const probe = await probeAdbDevices({ quiet: true });
			const eligible = probe.ok
				? probe.devices.filter((item) => item.state === "device")
				: [];
			if (eligible.length === 0) {
				if (provisioning) {
					provisioning = false;
					console.log("[pair] 常驻保码：无可用 USB 设备，保码暂停");
				}
				return;
			}
			if (!provisioning) {
				provisioning = true;
				console.log(
					`[pair] 常驻保码：检测到 USB 设备，开始每 ${USB_PROVISION_INTERVAL_MS / 1000}s 确保一枚可用码`,
				);
			}

			// 拔掉的设备从映射里清掉：同一 serial 回来时重写一次即可（无副作用），映射也不会无限长。
			const connected = new Set(eligible.map((item) => item.serial));
			for (const serial of lastWrittenCode.keys()) {
				if (!connected.has(serial)) lastWrittenCode.delete(serial);
			}

			for (const device of eligible) {
				const tunnel = `tcp:${port}`;
				try {
					// 每轮都补：拔插会让 adb reverse 随连接一起消失，不补的话手机就走不了数据线。
					await runAdb(["-s", device.serial, "reverse", tunnel, tunnel]);
				} catch {
					continue; // 隧道起不来这轮不写码，下一轮再来
				}
				const ensured = ensureUsbCode(store, port, false);
				// undefined = 盘上那枚活码拿不到明文（不是这轮能复用的那枚）：等它过期，不顶掉。
				if (!ensured) continue;
				// 这台手机里已经是这枚码：跳过 settings put，别每 30s 动一次 Settings.Global
				if (lastWrittenCode.get(device.serial) === ensured) continue;
				try {
					await runAdb([
						"-s",
						device.serial,
						"shell",
						"settings",
						"put",
						"global",
						"lifediary_pair_code",
						ensured,
					]);
				} catch {
					continue; // 写不进去等下一轮（常态零日志，别为单台设备的失败每 30s 刷一行）
				}
				lastWrittenCode.set(device.serial, ensured);
			}
		} catch {
			// 单轮里的意外错误（不该发生）只丢这一轮：定时器不能被一次异常打死。详情不打（命令行参数可能带码）。
			console.warn("[pair] 常驻保码：这一轮异常，跳过（不影响下一轮）");
		} finally {
			inFlight = false;
		}
	};

	const timer = setInterval(() => void runRound(), USB_PROVISION_INTERVAL_MS);
	// 不靠它撑住事件循环：服务本身还有长连接，关停时不该被这个定时器拖住。
	timer.unref();

	return () => {
		clearInterval(timer);
		// 关停即忘：下一次启动重新写一遍，无副作用。
		lastWrittenCode.clear();
	};
}

// ── 同一 WiFi 一键批准（2026-11-28 P1：全路径无感配对方案 §三）──────────────
/**
 * 开关：`LIFEDIARY_WIFI_TAP_PAIR=false` → 四个 claim 端点一律 404、mDNS 广告也不起。
 * 默认开，`0` / `off` 也算关（与 `LIFEDIARY_USB_AUTO_PAIRING` 等既有开关同口径），一行 env 回滚。
 */
export function wifiTapPairEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.LIFEDIARY_WIFI_TAP_PAIR ?? "").trim().toLowerCase();
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/** claim 有效期（契约 §5 口径：120 秒）；过期惰性清除，不挂定时器。 */
const CLAIM_TTL_MS = 120_000;
/** deviceName / model 的长度上限（契约：trim 后 ≤80 字符，超长按坏请求 400）。 */
const MAX_CLAIM_FIELD_LENGTH = 80;

/**
 * claim 里的一个文本字段：trim 后 ≤80 字符。
 *
 * 缺字段 = 空串（手机少带 `model` 不该被 400）；**非字符串与超长一律 null**（调用方回 400）——
 * 这两个字段要原样进电脑浮层，不能当字符串倾倒场。
 */
export function normalizeClaimField(value: unknown): string | null {
	if (value === undefined || value === null) return "";
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > MAX_CLAIM_FIELD_LENGTH ? null : trimmed;
}

export type ClaimStatus = "pending" | "approved";

/** 电脑浮层能看到的 pending claim（不含码：码只在手机侧 `claim/:id` 兑出）。 */
export interface PendingClaimView {
	claimId: string;
	deviceName: string;
	model: string;
	expiresAt: number;
}

interface PendingClaim extends PendingClaimView {
	status: ClaimStatus;
	/** 批准时当场出的一次性短码；只在 approved 后存在，手机拿去走既有 redeem 即废。 */
	code?: string;
}

/**
 * 同 WiFi 配对的 pending claim（**内存态、不落盘**：它只活 120 秒、重启即无意义）。
 *
 * 语义（契约 §5）：**同刻只留最新一条**——新 claim 直接顶掉旧 claim（不管旧的到没到 approved）；
 * TTL 120 秒惰性清除。批准是人在电脑上按下的那一下（P1 的信任锚），这里只管"最新一条是谁"。
 */
export class PendingClaimStore {
	private current?: PendingClaim;

	/** 惰性清除：过期就丢；读 / 写都先过一遍。 */
	private live(now: number): PendingClaim | undefined {
		if (this.current && this.current.expiresAt <= now) this.current = undefined;
		return this.current;
	}

	/** 手机侧发起：新建一条 pending，顶掉旧的（latest-wins 即全部，不做多 claim 队列）。 */
	create(
		deviceName: string,
		model: string,
		now = Date.now(),
	): { claimId: string; expiresAt: number } {
		const claimId = randomUUID();
		const expiresAt = now + CLAIM_TTL_MS;
		this.current = { claimId, deviceName, model, expiresAt, status: "pending" };
		return { claimId, expiresAt };
	}

	/** 电脑浮层读最新 pending：已经批准过的 claim 不再算"待批"。 */
	pending(now = Date.now()): PendingClaimView | null {
		const claim = this.live(now);
		if (!claim || claim.status !== "pending") return null;
		return {
			claimId: claim.claimId,
			deviceName: claim.deviceName,
			model: claim.model,
			expiresAt: claim.expiresAt,
		};
	}

	/** 手机轮询：pending / approved（附码）/ 未知或过期一律 expired。 */
	status(
		claimId: string,
		now = Date.now(),
	): { status: "pending" } | { status: "approved"; code: string } | { status: "expired" } {
		const claim = this.live(now);
		if (!claim || claim.claimId !== claimId) return { status: "expired" };
		if (claim.status === "approved" && claim.code) return { status: "approved", code: claim.code };
		return { status: "pending" };
	}

	/**
	 * 电脑端批准最新 pending：置 approved 并当场出码（码由调用方 `issuePairCode()` 发，
	 * 与 USB 自动发码共用同一枚码语义）。无 pending（含已批准）→ null（路由回 404 `no_pending_claim`）。
	 */
	approve(issue: () => string, now = Date.now()): { claimId: string } | null {
		const claim = this.live(now);
		if (!claim || claim.status !== "pending") return null;
		claim.status = "approved";
		claim.code = issue();
		return { claimId: claim.claimId };
	}
}
