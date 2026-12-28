import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const repository = 'KungFuBytes/ConnBase-Plugins';
const github = 'https://api.github.com/repos/' + repository;
const gitee = 'https://gitee.com/api/v5/repos/chaolemen/connbase-plugins';
const checkName = 'dev-verify';

async function request(url, token, body) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(new URL(url).pathname + ' HTTP ' + response.status);
  return response.json();
}

// Only a successful push run on dev counts. A green PR merge commit is a different build.
export async function verifyDev({ prHead, syncGitee = false, ghToken, giteeToken, retries = 0 }) {
  if (syncGitee && !giteeToken) throw new Error('请在本机为当前进程设置 GITEE_TOKEN。');
  const gh = path => request(github + path, ghToken);
  const ge = (path, body) => request(gitee + path, giteeToken, body);
  const sha = (await gh('/branches/dev')).commit.sha;
  if (!/^[0-9a-f]{40}$/.test(sha) || (!syncGitee && prHead !== sha)) {
    throw new Error('PR 提交与 GitHub dev 最新提交不一致。');
  }
  const path = '/actions/workflows/plugins.yml/runs?event=push&branch=dev&head_sha=' + sha + '&per_page=1';
  let run;
  for (let i = 0; ; i++) {
    [run] = (await gh(path)).workflow_runs;
    if (run?.status === 'completed' || i >= retries) break;
    console.log('等待 dev 测试完成', sha);
    await wait(30000);
  }
  if (run?.status !== 'completed' || run.conclusion !== 'success' ||
      run.head_sha !== sha || run.head_branch !== 'dev' || run.event !== 'push' ||
      run.head_repository?.full_name !== repository || !Number.isSafeInteger(run.id)) {
    throw new Error('未找到该提交成功完成的 dev 推送测试。');
  }
  const { jobs } = await gh('/actions/runs/' + run.id + '/jobs?filter=latest');
  const verify = jobs.filter(job => job.name === 'verify');
  if (verify.length !== 1 || verify[0].head_sha !== sha || verify[0].conclusion !== 'success') {
    throw new Error('verify 未通过或被跳过。');
  }
  if ((await gh('/branches/dev')).commit.sha !== sha) throw new Error('测试期间 dev 已更新。');
  const details = 'https://github.com/' + repository + '/actions/runs/' + run.id;
  console.log('GitHub dev verify ✓', sha, details);
  if (!syncGitee) return;

  if ((await ge('/branches/dev')).commit.sha !== sha) throw new Error('两边 dev 提交不一致。');
  const matches = check => check.name === checkName && check.head_sha === sha &&
    check.status === 'completed' && check.conclusion === 'success' && check.details_url === details;
  const checks = await ge('/commits/' + sha + '/check-runs?check_name=' + checkName + '&filter=latest');
  if (!checks.check_runs.some(matches)) {
    const result = await ge('/check-runs', {
      name: checkName, head_sha: sha, details_url: details, status: 'completed', conclusion: 'success',
      output: { title: 'ConnBase dev verification passed',
        summary: 'GitHub Actions Plugin checks / verify succeeded on dev at ' + sha + '. ' + details },
    });
    if (!matches(result)) throw new Error('Gitee 未确认该提交的检查结果。');
  }
  console.log('Gitee dev-verify ✓', sha);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (mode === '--pr') {
    await verifyDev({ prHead: process.env.HEAD_SHA, ghToken: process.env.GH_TOKEN, retries: 52 });
  } else if (mode === '--gitee') {
    await verifyDev({ syncGitee: true, giteeToken: process.env.GITEE_TOKEN });
  } else {
    throw new Error('请指定 --pr 或 --gitee。');
  }
}
