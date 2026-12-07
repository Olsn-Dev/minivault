// Git LFS standalone custom transfer agent that stores objects in Google Drive.
//
// Git LFS starts this program (lfs.customtransfer.minivault-drive.path/args, chosen by
// lfs.standalonetransferagent) and talks to it with one JSON message per line:
//   in:  init | upload | download | terminate
//   out: {} after init, then progress and complete events per object.
// See https://github.com/git-lfs/git-lfs/blob/main/docs/custom-transfers.md
//
// Usage: <node or Electron as Node> drive-agent.(ts|mjs) --config <path to minivault-drive.json>
// The config sits in the repository's .git folder; downloads are written to .git/lfs/tmp so
// Git LFS can move them into place on the same disk.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { AGENT_ERRORS, DriveClient, DriveError, tokenFromFile, type DriveAgentConfig } from './drive.ts';

interface Request {
  event: 'init' | 'upload' | 'download' | 'terminate';
  operation?: 'upload' | 'download';
  oid?: string;
  size?: number;
  path?: string;
}

/** Git LFS error codes are free-form numbers; these mirror HTTP. */
const errorCode = (e: unknown) => (e instanceof DriveError && e.status ? e.status : e instanceof DriveError && e.code === 'unauthorized' ? 401 : 500);

/** Messages MiniVault recognises again in Git's output (AGENT_ERRORS). */
function agentMessage(e: unknown): string {
  const msg = (e as Error).message;
  if (e instanceof DriveError && e.code === 'unauthorized') return `${AGENT_ERRORS.notSignedIn} (${msg})`;
  if (e instanceof DriveError && e.code === 'quota') return `${AGENT_ERRORS.full} (${msg})`;
  return msg;
}

export async function runAgent(configPath: string, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<void> {
  const send = (msg: unknown) => output.write(JSON.stringify(msg) + '\n');
  let client: DriveClient | null = null;
  let config: DriveAgentConfig | null = null;
  const tmpDir = path.join(path.dirname(configPath), 'lfs', 'tmp');

  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let req: Request;
    try {
      req = JSON.parse(line) as Request;
    } catch {
      continue;
    }
    if (req.event === 'terminate') break;

    if (req.event === 'init') {
      try {
        config = JSON.parse(await fsp.readFile(configPath, 'utf8')) as DriveAgentConfig;
        if (!config.folderId || !config.tokenFile) throw new Error('incomplete Drive configuration');
        client = new DriveClient({ apiBase: config.apiBase, token: tokenFromFile(config.tokenFile), chunkSize: config.chunkSize });
        send({});
      } catch (e) {
        send({ error: { code: 32, message: `MiniVault: Google Drive storage is not set up on this computer (${(e as Error).message}).` } });
      }
      continue;
    }

    const oid = req.oid ?? '';
    if (!client || !config) {
      send({ event: 'complete', oid, error: { code: 32, message: 'MiniVault: the transfer agent was not initialized.' } });
      continue;
    }
    const progress = (bytesSoFar: number, bytesSinceLast: number) => send({ event: 'progress', oid, bytesSoFar, bytesSinceLast });

    try {
      if (req.event === 'upload') {
        await client.upload(config.folderId, oid, req.path ?? '', req.size ?? 0, progress);
        send({ event: 'complete', oid });
      } else if (req.event === 'download') {
        await fsp.mkdir(tmpDir, { recursive: true });
        const dest = path.join(tmpDir, `drive-${oid}-${crypto.randomBytes(4).toString('hex')}`);
        await client.download(config.folderId, oid, dest, progress);
        send({ event: 'complete', oid, path: dest });
      }
    } catch (e) {
      send({ event: 'complete', oid, error: { code: errorCode(e), message: agentMessage(e) } });
    }
  }
}

// Run only when started as a program (not when imported, e.g. by tests).
if (/drive-agent\.(ts|mjs)$/.test(process.argv[1] ?? '')) {
  const i = process.argv.indexOf('--config');
  const configPath = i > 0 ? process.argv[i + 1] : '';
  if (!configPath) {
    process.stderr.write('usage: drive-agent --config <minivault-drive.json>\n');
    process.exit(2);
  }
  runAgent(configPath, process.stdin, process.stdout).then(
    () => process.exit(0),
    (e) => {
      process.stderr.write(`MiniVault Drive agent failed: ${(e as Error).stack ?? e}\n`);
      process.exit(1);
    },
  );
}
