import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePush, parseState, parseUpdates, repositoryFromUrl, requireHolder, requestGrant } from './queue.mjs';

const sha = 'a'.repeat(40);
const zero = '0'.repeat(40);
const state = { version: 1, owner: 'alice', requirement: 'REQ-101', branch: 'feature/REQ-101', stage: 'external_submit', sourceSha: '' };
const updates = [{ localSha: sha, remoteRef: 'refs/heads/feature/REQ-101' }];

test('A 可以推送指定需求分支', () => assert.equal(evaluatePush(state, 'Alice', updates).allowed, true));
test('B 被阻止，并能看到当前负责人', () => {
  const result = evaluatePush(state, 'bob', updates);
  assert.equal(result.allowed, false);
  assert.match(result.message, /alice/);
});
test('内网同步时，A、B 均不能推送', () => {
  for (const actor of ['alice', 'bob']) assert.equal(evaluatePush({ ...state, stage: 'internal_sync', sourceSha: sha }, actor, updates).allowed, false);
});
test('未分配资格时，任何人均被阻止', () => assert.equal(evaluatePush({ ...state, stage: 'idle' }, 'alice', updates).allowed, false));
test('A 不能推送其他分支、标签或删除分支', () => {
  for (const update of [{ localSha: sha, remoteRef: 'refs/heads/main' }, { localSha: sha, remoteRef: 'refs/tags/v1' }, { localSha: zero, remoteRef: updates[0].remoteRef }]) {
    assert.equal(evaluatePush(state, 'alice', [update]).allowed, false);
  }
});
test('多分支推送中混入未经授权的分支，整次被阻止', () => assert.equal(evaluatePush(state, 'alice', [...updates, { localSha: sha, remoteRef: 'refs/heads/main' }]).allowed, false));
test('状态 JSON 缺失、损坏或字段不全时不会放行', () => {
  for (const value of ['', '{}', '[]', 'null', JSON.stringify({ ...state, owner: '' }), JSON.stringify({ ...state, stage: 'unknown' }), JSON.stringify({ ...state, stage: 'internal_sync' })]) {
    assert.throws(() => parseState(value));
  }
});
test('兼容 Issue 正文 JSON 代码围栏', () => assert.deepEqual(parseState('```json\n' + JSON.stringify(state) + '\n```'), state));
test('Git pre-push 输入可解析；畸形输入被拒绝', () => {
  const parsed = parseUpdates(`refs/heads/feature/REQ-101 ${sha} refs/heads/feature/REQ-101 ${zero}\n`);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].localSha, sha);
  assert.equal(parseUpdates(`HEAD ${sha} refs/heads/feature/REQ-101 ${zero}`)[0].localRef, 'HEAD');
  assert.deepEqual(parseUpdates(''), []);
  assert.throws(() => parseUpdates('malformed input'));
});
test('识别同一仓库的 SSH、HTTPS 和大小写；不误管内网或其他仓库', () => {
  for (const value of ['git@github.com:D0503/test.git', 'https://github.com/D0503/test.git', 'https://github.com/D0503/test.git/', 'ssh://git@github.com/D0503/test.git']) assert.equal(repositoryFromUrl(value), 'd0503/test');
  assert.equal(repositoryFromUrl('https://internal.example/test.git'), null);
  assert.equal(repositoryFromUrl('https://github.com/other/repo.git'), 'other/repo');
});

test('sync 和 finish 仅允许当前持有人，维护人也不能代替他人', () => {
  for (const stage of ['external_submit', 'internal_sync']) {
    const current = { ...state, stage };
    assert.doesNotThrow(() => requireHolder(current, 'Alice'));
    assert.throws(() => requireHolder(current, 'bob'), /只有当前持有人/);
    assert.throws(() => requireHolder(current, 'D0503'), /只有当前持有人/);
  }
  assert.throws(() => requireHolder({ ...state, stage: 'idle' }, 'alice'));
});

function sharedClient(initial) {
  let current = initial;
  let lock = null;
  let releases = 0;
  return {
    async acquire() {
      if (lock) throw new Error('申请锁已被占用');
      lock = Symbol('lease');
      return lock;
    },
    async read() { return structuredClone(current); },
    async write(next) { current = structuredClone(next); },
    async release(lease) {
      assert.equal(lease, lock);
      lock = null;
      releases++;
    },
    state: () => current,
    releases: () => releases
  };
}

const idle = { version: 1, owner: '', requirement: '', branch: '', stage: 'idle', sourceSha: '' };

test('普通协作者可以为自己申请，申请结果使用当前登录身份', async () => {
  const client = sharedClient(idle);
  const granted = await requestGrant(client, 'bob', 'REQ-202', 'main');
  assert.equal(granted.owner, 'bob');
  assert.equal(client.state().requirement, 'REQ-202');
  assert.equal(client.releases(), 1);
});

test('A、B 同时申请，只有一个成功；失败者不能释放成功者的申请锁', async () => {
  const client = sharedClient(idle);
  const results = await Promise.allSettled([
    requestGrant(client, 'alice', 'REQ-A', 'main'),
    requestGrant(client, 'bob', 'REQ-B', 'main')
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal(client.releases(), 1);
});

test('取得申请锁后重新读取状态，不能覆盖已有占用', async () => {
  const client = sharedClient(state);
  await assert.rejects(requestGrant(client, 'bob', 'REQ-B', 'main'), /正在占用/);
  assert.equal(client.state().owner, 'alice');
  assert.equal(client.releases(), 1);
});

test('读取或写入状态失败时释放本次申请锁，不报告申请成功', async () => {
  for (const method of ['read', 'write']) {
    const client = sharedClient(idle);
    client[method] = async () => { throw new Error('模拟网络异常'); };
    await assert.rejects(requestGrant(client, 'bob', 'REQ-B', 'main'), /模拟网络异常/);
    assert.equal(client.releases(), 1);
  }
});

test('锁释放失败时明确报错，避免误以为申请过程已全部完成', async () => {
  const client = sharedClient(idle);
  client.release = async () => { throw new Error('锁释放失败'); };
  await assert.rejects(requestGrant(client, 'bob', 'REQ-B', 'main'), /锁释放失败/);
});
