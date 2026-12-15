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

function getJavaMajorVersion(): Promise<number> {
  return new Promise((resolve) => {
    execFile('java', ['-version'], { timeout: 3000 }, (_err, stdout, stderr) => {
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

async function isLocalLavalinkListening(): Promise<boolean> {
  try {
    const resp = await axios.get(`http://${LOCAL_HOST}:${String(LOCAL_PORT)}/version`, {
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

  const javaMajor = await getJavaMajorVersion();
  if (javaMajor < 17) {
    logger.warn(
      `[LocalLavalink] Java ${String(javaMajor)} detected (requires Java 17+); skipping local Lavalink and using remote nodes`,
    );
    localLavalinkActive = false;
    return false;
  }

  logger.info('[LocalLavalink] starting local Lavalink v4 process (-Xms128M -Xmx512M)...');
  const child = spawn('java', ['-Xms128M', '-Xmx512M', '-jar', LAVALINK_JAR], {
    cwd: LAVALINK_DIR,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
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

  // wait up to 10 seconds for local lavalink http server to accept connections
  for (let i = 0; i < 20; i += 1) {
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

  logger.warn('[LocalLavalink] still booting after 10s; continuing bot startup');
  localLavalinkActive = true;
  return true;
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
