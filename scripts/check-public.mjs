// Check the index rather than a working tree which may contain uncommitted redactions.
import { execFileSync, spawnSync } from 'node:child_process';

const staged = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const forbidden = /^(?:sdk|cloud|admin|deploy|release|dist[^/]*|examples\/optional\/.+\.cbp)(?:\/|$)|(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|node_modules|\.ssh|driverPublicKey\.ts|bridge\.json|nexusdb-[^/]*\.json|CHAT_HISTORY\.md|id_(?:rsa|ed25519))(?:\/|$)|\.(?:cbp|pem|pfx|p8|key|p12|jks|dpapi|sqlite3?|db|sql|dump|bak|log|exe|zip|7z)$/i;
const rejected = new Set(staged.filter(file => forbidden.test(file)));
const patterns = [
  '-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----',
  'github_pat_[[:alnum:]_]{30,}|gh[pousr]_[[:alnum:]_]{20,}|(AKIA|ASIA)[A-Z0-9]{16}|LTAI[[:alnum:]]{16,}',
  '(Bearer|Basic) [A-Za-z0-9._~+/=-]{20,}',
  '(https?|ssh|postgres(ql)?|mysql|redis)://[^/@[:space:]]+:[^/@[:space:]]+@[^/[:space:]]+',
  String.raw`[[:alpha:]]:[/\\]+Users[/\\]+[^/\\[:space:]]+[/\\]|/(Users|home)/[^/[:space:]]+/`,
];
const scan = spawnSync('git', ['-c', 'core.quotepath=false', 'grep', '--cached', '-I', '-l', '-z', '-E',
  ...patterns.flatMap(pattern => ['-e', pattern]), '--', '.'], { encoding: 'utf8' });
if (scan.error || ![0, 1].includes(scan.status)) throw scan.error ?? new Error(scan.stderr);
for (const file of scan.stdout.split('\0').filter(Boolean)) rejected.add(file);
if (rejected.size) {
  console.error('请检查以下文件的发布范围和敏感内容\n' + [...rejected].join('\n'));
  process.exitCode = 1;
} else {
  console.log('已检查暂存区中的 ' + staged.length + ' 个文件。请继续人工检查示例、日志和二进制文件。');
}
