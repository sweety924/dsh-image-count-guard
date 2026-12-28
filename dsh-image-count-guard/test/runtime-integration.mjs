// 真实运行时集成验证（DSH 0.4.0-rc.1）：
// 用安装目录里的 Cordis + SessionStore + 官方 image/offload 投影，构建真实 Session，
// 再通过 agentEvents waterfall 触发 agent/request-finish，验证本插件端到端生效。
//
// 运行方式（需要一个运行中的 DSH 0.4.0-rc.1 安装；DSH_INSTALL_DIR 是
// @deepseek-ai/dsh 包目录，通常在 Desktop 安装的 app.asar\dsh\node_modules\@deepseek-ai\dsh）：
//   $env:DSH_INSTALL_DIR = '<dsh package dir>'
//   $env:ELECTRON_RUN_AS_NODE = '1'
//   & '<DeepSeek Harness.exe>' test/runtime-integration.mjs
//
// 注意：脚本通过 Node 的 package.json 解析从 DSH 安装目录解析 @deepseek-ai/* 包，
// 因此需要 Electron 作为 Node 运行（ELECTRON_RUN_AS_NODE=1），普通 node 可能无法读取 app.asar。
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const base = process.env.DSH_INSTALL_DIR;
if (!base) throw new Error('DSH_INSTALL_DIR is not set');
const req = createRequire(path.join(base, 'package.json'));

const importAt = async (resolvedPath) => import(pathToFileURL(resolvedPath).href);
const importPkg = async (pkg) => {
	const dir = path.dirname(req.resolve(`${pkg}/package.json`));
	const manifest = req(`${pkg}/package.json`);
	const entry = path.join(dir, manifest.main ?? 'index.js');
	return importAt(entry);
};

const { Context } = await importPkg('@deepseek-ai/cordis');
const { default: PersistedSessionDataService } = await importPkg('@deepseek-ai/dsh-session-data-persisted');
const { default: SessionStore, Session } = await importPkg('@deepseek-ai/dsh-session-store');
const { agentEvents } = await importPkg('@deepseek-ai/dsh-agent');
const { buildSessionHeader } = await importPkg('@deepseek-ai/dsh-session');
const { createUserMessage } = await importAt(req.resolve('@deepseek-ai/dsh-llm/message'));
const { imageOffloadProjection } = await importAt(req.resolve('@deepseek-ai/dsh-compaction-image-offload/projection'));

const pluginRoot = process.argv[2] ?? path.resolve(import.meta.dirname, '..');
const plugin = await importAt(path.join(pluginRoot, 'src', 'index.js'));

const ctx = new Context();
await ctx.plugin(PersistedSessionDataService);
await ctx.plugin(SessionStore);
ctx.sessions.registerMessageProjection(imageOffloadProjection);
plugin.apply(ctx);

const data = await ctx.sessionData.create(buildSessionHeader('verify-image-count-guard'));
// Detached Session over real persisted-backed data; writes are allowed before publication.
const session = Session.fromData(data, { mode: 'create', projections: [imageOffloadProjection] });

// 12 条用户消息，每条 3 张图 = 36 张。
for (let message = 0; message < 12; message += 1) {
	const content = [{ type: 'text', text: `message ${message}` }];
	for (let image = 0; image < 3; image += 1) {
		content.push({
			type: 'image',
			attachment: {
				attachmentId: `img-${message}-${image}`,
				mediaType: 'image/png',
				bytes: 1024,
				width: 32,
				height: 32,
				name: `img-${message}-${image}.png`,
			},
		});
	}
	session.append('user/message', createUserMessage({ content }), { surfaceOp: 'append' });
}

const count = () => plugin.countRetainedImages(session, session.surface.nodes);
const before = count();
const agent = { session };
const dispatch = agentEvents(ctx, agent);
const failure = {
	code: 'INVALID_REQUEST',
	message: '400: {"type":"invalid_request_error","message":"Upstream request failed: [invalid_request_error] a request may include at most 20 images"}',
};
const signal = new AbortController().signal;

let nextCalls = 0;
let retries = 0;
let retainedSeries = [before];
let lastAction;
// Simulated gateway: reject the request only while it still carries > 20 images.
for (;;) {
	const overLimit = count() > 20;
	lastAction = await dispatch.waterfall('agent/request-finish', {
		turn: 1,
		step: 1,
		attemptId: 'verify-1',
		config: {},
		reason: overLimit
			? { kind: 'error', failure }
			: { kind: 'stop' },
		startTime: 0,
		endTime: 1,
		retryPolicy: undefined,
		signal,
	}, () => {
		nextCalls += 1;
		return Promise.resolve(undefined);
	});
	if (lastAction?.kind !== 'retry') break;
	retries += 1;
	retainedSeries.push(count());
	if (retries > 40) throw new Error('retry loop did not converge');
}

const events = session.snapshotEvents();
const offloadEvents = events.filter((event) => event.type === 'image/offload');
const ok = before === 36 && retries === 1 && count() === 18 && nextCalls === 1
	&& offloadEvents.length === 1 && offloadEvents[0].data.targets.length === 6;

console.log(JSON.stringify({
	ok,
	before,
	retainedSeries,
	retries,
	finalRetained: count(),
	nextCalls,
	offloadEvents: offloadEvents.map((event) => ({ seq: event.seq, targets: event.data.targets })),
	lastAction: lastAction ?? null,
	eventTypes: [...new Set(events.map((event) => event.type))],
}, null, 2));
if (!ok) process.exitCode = 1;
