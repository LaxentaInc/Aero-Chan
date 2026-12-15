import { ChildProcess, execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { logger } from '../../utils/logger';

const LAVALINK_DIR = path.resolve(process.cwd(), 'lavalink');
const LAVALINK_JAR = path.join(LAVALINK_DIR, 'Lavalink.jar');
const LOCAL_HOST = '127.0.0.1';
const LOCAL_PORT = 2333;

let lavalinkProcess: ChildProcess | null = null;
let localLavalinkActive = false;

// reports whether local lavalink was verified listening during startup
export function isLocalLavalinkActive(): boolean {
  return localLavalinkActive;
}

function getJavaMajorVersionForBin(javaBin: string): Promise<number> {
  return new Promise((resolve) => {
    execFile(javaBin, ['-version'], { timeout: 3000 }, (_err, stdout, stderr) => {
      const output = `${stdout || ''}\n${stderr || ''}`;
      const legacyMatch = /version "1\.(\d+)/.exec(output);
      if (legacyMatch?.[1] !== undefined) {
        resolve(Number(legacyMatch[1]));
        return;
      }
      const modernMatch = /version "(\d+)/.exec(output);
      if (modernMatch?.[1] !== undefined) {
        resolve(Number(modernMatch[1]));
        return;
      }
      resolve(0);
    });
  });
}

// locates a java 17+ executable across JAVA_HOME, PATH, and standard windows install directories
async function findJava17Executable(): Promise<{ bin: string; major: number } | null> {
  const candidates: string[] = [];
  const exeName = process.platform === 'win32' ? 'java.exe' : 'java';

  if (process.env.JAVA_HOME) {
    candidates.push(path.join(process.env.JAVA_HOME, 'bin', exeName));
  }
  candidates.push('java');

  if (process.platform === 'win32') {
    const roots = [
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Zulu',
    ];
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      try {
        const entries = fs.readdirSync(root, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const bin = path.join(root, entry.name, 'bin', 'java.exe');
            if (fs.existsSync(bin)) {
              candidates.push(bin);
            }
          }
        }
      } catch {
        // ignore unreadable directories
      }
    }
  }

  let bestFallback: { bin: string; major: number } | null = null;
  for (const bin of candidates) {
    const major = await getJavaMajorVersionForBin(bin);
    if (major >= 17) {
      return { bin, major };
    }
    if (major > 0 && (bestFallback === null || major > bestFallback.major)) {
      bestFallback = { bin, major };
    }
  }
  return bestFallback;
}

async function isLocalLavalinkListening(): Promise<boolean> {
  try {
    const resp = await axios.get(`http://${LOCAL_HOST}:${String(LOCAL_PORT)}/version`, {
      headers: {
        Authorization: process.env.LOCAL_LAVALINK_PASSWORD || 'aero-local-lava',
      },
      timeout: 800,
      validateStatus: () => true,
    });
    return resp.status > 0 && resp.status < 500;
  } catch {
    return false;
  }
}

// starts local lavalink.jar if java 17+ and lavalink/Lavalink.jar are present, waiting briefly for port 2333
export async function startLocalLavalinkIfAvailable(): Promise<boolean> {
  if (process.env.ENABLE_LOCAL_LAVALINK === 'false') {
    localLavalinkActive = false;
    return false;
  }

  if (await isLocalLavalinkListening()) {
    logger.info('[LocalLavalink] already listening on 127.0.0.1:2333');
    localLavalinkActive = true;
    return true;
  }

  if (!fs.existsSync(LAVALINK_JAR)) {
    logger.info('[LocalLavalink] lavalink/Lavalink.jar not found; using remote Lavalink nodes');
    localLavalinkActive = false;
    return false;
  }

  const javaInfo = await findJava17Executable();
  if (javaInfo === null || javaInfo.major < 17) {
    logger.warn(
      `[LocalLavalink] Java ${String(javaInfo?.major ?? 0)} detected (requires Java 17+); skipping local Lavalink and using remote nodes`,
    );
    localLavalinkActive = false;
    return false;
  }

  logger.info(`[LocalLavalink] starting local Lavalink v4 process using Java ${String(javaInfo.major)} (-Xms128M -Xmx512M)...`);
  const child = spawn(javaInfo.bin, ['-Xms128M', '-Xmx512M', '-jar', LAVALINK_JAR], {
    cwd: LAVALINK_DIR,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...(process.env.SPOTIFY_CLIENT_ID ? { PLUGINS_LAVASRC_SPOTIFY_CLIENTID: process.env.SPOTIFY_CLIENT_ID } : {}),
      ...(process.env.SPOTIFY_CLIENT_SECRET
        ? { PLUGINS_LAVASRC_SPOTIFY_CLIENTSECRET: process.env.SPOTIFY_CLIENT_SECRET }
        : {}),
    },
  });

  lavalinkProcess = child;

  child.on('exit', (code) => {
    logger.info(`[LocalLavalink] process exited with code ${String(code ?? 'null')}`);
    if (lavalinkProcess === child) {
      lavalinkProcess = null;
      localLavalinkActive = false;
    }
  });

  child.on('error', (err) => {
    logger.warn(`[LocalLavalink] failed to spawn java process: ${err.message}`);
    if (lavalinkProcess === child) {
      lavalinkProcess = null;
    }
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    const line = chunk.toString('utf8').trim();
    if (line.length > 0) {
      logger.warn(`[LocalLavalink:err] ${line}`);
    }
  });

  // wait up to 45 seconds for local lavalink http server to accept connections (first boot downloads plugins)
  for (let i = 0; i < 90; i += 1) {
    if (lavalinkProcess === null) {
      localLavalinkActive = false;
      return false;
    }
    if (await isLocalLavalinkListening()) {
      logger.info('[LocalLavalink] ready on 127.0.0.1:2333');
      localLavalinkActive = true;
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  logger.warn('[LocalLavalink] timed out waiting 45s for 127.0.0.1:2333; using remote Lavalink nodes');
  localLavalinkActive = false;
  return false;
}

// cleanly terminates the managed local lavalink child process during bot shutdown
export function stopLocalLavalink(): void {
  localLavalinkActive = false;
  if (lavalinkProcess === null) {
    return;
  }
  const proc = lavalinkProcess;
  lavalinkProcess = null;
  try {
    proc.kill('SIGTERM');
    logger.info('[LocalLavalink] stopped local Lavalink process');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`[LocalLavalink] failed stopping process: ${msg}`);
  }
}
