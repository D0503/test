#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const configPath = join(here, 'config.json');
const stages = ['idle', 'external_submit', 'internal_sync'];
const grantLockRef = 'refs/tags/submit-queue-grant-lock';
const emptyState = () => ({ version: 1, owner: '', requirement: '', branch: '', stage: 'idle', sourceSha: '' });

function run(file, args, options = {}) {
  const result = spawnSync(file, args, { encoding: 'utf8', cwd: root, windowsHide: true, timeout: 20000, ...options });
  if (result.error) throw new Error(`无法运行 ${file}：${result.error.message}`);
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `${file} 失败`).trim());
  return result.stdout.trim();
}

function git(...args) { return run('git', args); }

export function repositoryFromUrl(value) {
  let path;
  if (/^git@github\.com:/i.test(value)) path = value.slice(value.indexOf(':') + 1);
  else {
    try {
      const url = new URL(value);
      if (url.hostname.toLowerCase() !== 'github.com' || !['https:', 'ssh:'].includes(url.protocol)) return null;
      path = url.pathname.replace(/^\//, '');
    } catch { return null; }
  }
  path = path.replace(/\/$/, '').replace(/\.git$/i, '');
  return /^[^/]+\/[^/]+$/.test(path) ? path.toLowerCase() : null;
}

export function parseState(body) {
  // Issue 正文只包含一个 JSON 对象，也兼容整个正文被 JSON 代码围栏包裹。
  const source = String(body ?? '').trim().replace(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i, '$1');
  let state;
  try { state = JSON.parse(source); } catch { throw new Error('状态 Issue 正文不是有效 JSON，已阻止推送。'); }
  if (!state || Array.isArray(state) || state.version !== 1 || !stages.includes(state.stage)) {
    throw new Error('状态版本或阶段无效，已阻止推送。');
  }
  for (const field of ['owner', 'requirement', 'branch', 'sourceSha']) {
    if (typeof state[field] !== 'string') throw new Error(`状态字段 ${field} 无效。`);
  }
  if (state.stage !== 'idle' && (!state.owner.trim() || !state.requirement.trim() || !state.branch.trim())) {
    throw new Error('占用状态缺少负责人、需求单或分支。');
  }
  if (state.stage === 'internal_sync' && !/^[a-f\d]{40,64}$/i.test(state.sourceSha)) {
    throw new Error('内网同步状态缺少有效的外网来源 SHA。');
  }
  return state;
}

export function parseUpdates(input) {
  if (!String(input).trim()) return [];
  return input.trim().split(/\r?\n/).map(line => {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 4 || !fields[2].startsWith('refs/') ||
      !/^[a-f\d]{40,64}$/i.test(fields[1]) || !/^[a-f\d]{40,64}$/i.test(fields[3])) {
      throw new Error('Git 推送信息格式无效，已阻止推送。');
    }
    return { localRef: fields[0], localSha: fields[1], remoteRef: fields[2], remoteSha: fields[3] };
  });
}

export function evaluatePush(state, actor, updates) {
  if (state.stage === 'idle') return { allowed: false, message: '尚未申请提交资格，请先执行 grant <需求单> <分支>。' };
  if (state.stage === 'internal_sync') {
    return { allowed: false, message: `${state.owner} 正在同步内网（${state.requirement}），所有外网推送暂停。` };
  }
  if (state.owner.toLowerCase() !== actor.toLowerCase()) {
    return { allowed: false, message: `当前轮到 ${state.owner}（${state.requirement}），你的账号是 ${actor}，请等待。` };
  }
  if (!updates.length) return { allowed: false, message: '没有取得待推送的分支信息。' };
  for (const update of updates) {
    if (/^0+$/.test(update.localSha)) return { allowed: false, message: '排队提交不允许删除分支或标签。' };
    if (update.remoteRef !== `refs/heads/${state.branch}`) {
      return { allowed: false, message: `本次只允许推送 ${state.branch}，收到 ${update.remoteRef}。` };
    }
  }
  return { allowed: true, message: `已放行 ${actor}：${state.requirement} → ${state.branch}` };
}

export function requireHolder(state, actor) {
  if (state.stage === 'idle' || state.owner.toLowerCase() !== actor.toLowerCase()) {
    throw new Error(`只有当前持有人 ${state.owner || '（尚无人申请）'} 可以执行 sync 或 finish；当前账号：${actor}。`);
  }
}

export async function requestGrant(client, actor, requirement, branch) {
  // 空闲检查放在互斥区内，避免两名申请者都根据旧的 idle 状态写入。
  const lease = await client.acquire();
  try {
    const state = await client.read();
    if (state.stage !== 'idle') throw new Error(`${state.owner} 正在占用（${state.requirement}），请等待其 finish 后再申请。`);
    const next = { ...emptyState(), owner: actor, requirement, branch, stage: 'external_submit' };
    await client.write(next);
    return next;
  } finally {
    // 只有成功取得本次锁的调用才会执行释放；申请失败不能删除他人的锁。
    await client.release(lease);
  }
}

function loadConfig() {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!/^[\w.-]+\/[\w.-]+$/.test(config.repository) || !config.maintainer) throw new Error('config.json 仓库配置无效。');
  return config;
}

function ghPath() {
  let configured = '';
  try { configured = git('config', '--local', '--get', 'submitqueue.ghPath'); } catch { /* 使用 PATH 中的 gh。 */ }
  return configured || 'gh';
}

function api(endpoint, { method = 'GET', body } = {}) {
  const args = ['api', '--hostname', 'github.com', '-H', 'Accept: application/vnd.github+json',
    '-H', 'Cache-Control: no-cache', '--method', method, endpoint];
  if (body !== undefined) args.push('--input', '-');
  let proxy = '';
  try { proxy = git('config', '--local', '--get', 'submitqueue.httpsProxy'); } catch { /* 使用调用方环境。 */ }
  const env = proxy ? { ...process.env, HTTPS_PROXY: proxy } : process.env;
  const text = run(ghPath(), args, { env, input: body === undefined ? undefined : JSON.stringify(body) });
  if (!text) return null;
  try { return JSON.parse(text); } catch { throw new Error('GitHub API 未返回有效 JSON。'); }
}

function currentActor() {
  const user = api('user');
  if (typeof user.login !== 'string' || !user.login) throw new Error('无法确认 GitHub 登录账号。');
  return user.login;
}

function issueEndpoint(config) {
  if (!Number.isSafeInteger(config.issueNumber) || config.issueNumber < 1) {
    throw new Error('尚未配置状态 Issue。请先运行 node submit-queue/queue.mjs init。');
  }
  return `repos/${config.repository}/issues/${config.issueNumber}`;
}

function readSharedState(config) {
  const issue = api(issueEndpoint(config));
  if (issue.pull_request || issue.state !== 'open') throw new Error('状态 Issue 必须是打开的普通 Issue。');
  return parseState(issue.body);
}

function writeSharedState(config, state) {
  api(issueEndpoint(config), { method: 'PATCH', body: { body: JSON.stringify(state, null, 2) } });
  console.log(JSON.stringify(state, null, 2));
}

function requireMaintainer(config, actor) {
  if (actor.toLowerCase() !== config.maintainer.toLowerCase()) throw new Error(`只有维护人 ${config.maintainer} 可以初始化状态 Issue。`);
}

function grantClient(config) {
  const base = `repos/${config.repository}`;
  const lockPath = `${base}/git/refs/${grantLockRef.slice('refs/'.length)}`;
  return {
    acquire() {
      const commits = api(`${base}/commits?per_page=1`);
      const sha = commits[0]?.sha;
      if (!/^[a-f\d]{40}$/i.test(sha ?? '')) throw new Error('无法取得远端提交，未申请资格。');
      try {
        return api(`${base}/git/refs`, { method: 'POST', body: { ref: grantLockRef, sha } });
      } catch (error) {
        throw new Error(`未能取得申请锁，可能有人正在申请，或当前账号缺少仓库写权限。请稍后查看 status 再重试。原始错误：${error.message}`);
      }
    },
    read: () => readSharedState(config),
    write: state => writeSharedState(config, state),
    release() {
      try { api(lockPath, { method: 'DELETE' }); }
      catch (error) {
        throw new Error(`申请锁未能释放，请先查看 status，勿直接重新申请。锁标签：submit-queue-grant-lock。原始错误：${error.message}`);
      }
    }
  };
}

async function readInput() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

function install(config, executable) {
  if (executable) {
    run(executable, ['--version']);
    git('config', '--local', 'submitqueue.ghPath', resolve(executable));
  }
  const actor = currentActor();
  const state = readSharedState(config);
  let hooksPath = '';
  try { hooksPath = git('config', '--get', 'core.hooksPath'); } catch { /* 未配置。 */ }
  if (hooksPath && hooksPath !== '.githooks') throw new Error(`当前已有 hooksPath=${hooksPath}，请先人工合并钩子。`);
  git('config', '--local', 'core.hooksPath', '.githooks');
  console.log(`已为本地仓库安装 pre-push，GitHub 登录账号：${actor}，当前阶段：${state.stage}`);
  console.log('Git 推送使用的账号应与以上 gh 账号一致；本地检查不能验证实际 SSH/HTTPS 推送身份。');
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === 'help') {
    console.log(`提交排队示例（Node.js 18+、Git、已登录的 GitHub CLI）
  init                                  创建状态 Issue，初始为 idle
  install [gh.exe完整路径]               为当前仓库安装钩子
  status                                查看共享状态
  check                                 只读检查当前分支是否可推送到 origin
  grant <需求单> <分支>                  当前登录账号申请自己的提交资格
  sync                                  当前持有人固定外网 SHA，进入内网同步阶段
  finish --confirm-merged <内网MR编号>     当前持有人确认内网已合入，释放资格
命令前加 node submit-queue/queue.mjs；hook 由 Git 自动调用。`);
    return;
  }
  const config = loadConfig();
  if (command === 'hook') {
    const [, remoteUrl] = args;
    if (!remoteUrl) throw new Error('缺少推送目标 URL。');
    const target = repositoryFromUrl(remoteUrl);
    if (target !== config.repository.toLowerCase()) {
      console.error(`[提交排队] 非受控仓库 ${remoteUrl}，本钩子不检查该目标。`);
      return;
    }
    const updates = parseUpdates(await readInput());
    if (!updates.length) return;
    const result = evaluatePush(readSharedState(config), currentActor(), updates);
    console.error(`[提交排队] ${result.message}`);
    if (!result.allowed) process.exitCode = 1;
    return;
  }
  if (command === 'install') { install(config, args[0]); return; }
  if (command === 'init') {
    requireMaintainer(config, currentActor());
    if (config.issueNumber !== null) throw new Error('已配置 Issue，不能重复初始化。');
    const issue = api(`repos/${config.repository}/issues`, { method: 'POST', body: {
      title: '提交排队状态（请勿关闭）', body: JSON.stringify(emptyState(), null, 2)
    } });
    if (!Number.isSafeInteger(issue.number)) throw new Error('创建 Issue 未返回有效编号。');
    config.issueNumber = issue.number;
    writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
    console.log(`已创建 ${issue.html_url}，并更新 config.json。`);
    return;
  }
  if (command === 'status') {
    console.log(`https://github.com/${config.repository}/issues/${config.issueNumber}`);
    console.log(JSON.stringify(readSharedState(config), null, 2));
    return;
  }
  if (command === 'check') {
    const remoteUrl = git('remote', 'get-url', '--push', 'origin');
    if (repositoryFromUrl(remoteUrl) !== config.repository.toLowerCase()) throw new Error('origin 不是配置的受控外网仓库。');
    const branch = git('symbolic-ref', '--short', 'HEAD');
    const sha = git('rev-parse', 'HEAD');
    const result = evaluatePush(readSharedState(config), currentActor(), [{ remoteRef: `refs/heads/${branch}`, localSha: sha }]);
    console.log(result.message);
    if (!result.allowed) process.exitCode = 1;
    return;
  }
  if (!['grant', 'sync', 'finish'].includes(command)) throw new Error(`未知命令：${command}`);
  const actor = currentActor();
  if (command === 'grant') {
    const [requirement, branch] = args;
    if (args.length !== 2 || !requirement?.trim() || !branch) {
      throw new Error('用法：grant <需求单> <分支>；持有人自动使用当前登录账号，不能指定其他人。');
    }
    git('check-ref-format', '--branch', branch);
    await requestGrant(grantClient(config), actor, requirement, branch);
    return;
  }
  const state = readSharedState(config);
  requireHolder(state, actor);
  if (command === 'sync') {
    if (state.stage !== 'external_submit') throw new Error('只有外网提交阶段可以开始内网同步。');
    const path = state.branch.split('/').map(encodeURIComponent).join('/');
    const ref = api(`repos/${config.repository}/git/ref/heads/${path}`);
    const sourceSha = ref.object?.sha;
    if (!/^[a-f\d]{40}$/i.test(sourceSha ?? '')) throw new Error('未能取得外网分支的完整提交 SHA。');
    writeSharedState(config, { ...state, stage: 'internal_sync', sourceSha });
    console.log('请只同步以上 sourceSha 所对应的已确认提交范围；同步完成前不再推送外网。');
    return;
  }
  if (state.stage !== 'internal_sync' || args.length !== 2 || args[0] !== '--confirm-merged' || !args[1].trim()) {
    throw new Error('先进入 internal_sync；确认内网远端 MR 已合入后执行 finish --confirm-merged <内网MR编号>。');
  }
  api(`${issueEndpoint(config)}/comments`, { method: 'POST', body: {
    body: `${args[1].startsWith('DEMO-') ? '演示交接（模拟内网合入）' : '完成交接'}\n\n负责人：${state.owner}\n需求：${state.requirement}\n外网分支：${state.branch}\n来源 SHA：${state.sourceSha}\n内网合入编号：${args[1]}\n确认账号：${actor}\n确认方式：当前持有人通过命令人工确认；DEMO- 编号仅表示模拟，不核验真实内网。`
  } });
  writeSharedState(config, emptyState());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`[提交排队] ${error.message}\n操作失败或未完成。请查看 status，检查 gh 登录、状态 Issue 或联系维护人。`);
    process.exitCode = 1;
  });
}
