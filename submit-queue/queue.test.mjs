import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePush, parseState, parseUpdates, repositoryFromUrl } from './queue.mjs';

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
