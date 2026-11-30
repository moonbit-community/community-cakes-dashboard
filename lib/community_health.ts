import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expandCommand, expandReposConfig, getCurrentCommunityOS, loadReposConfig } from './community_config.ts';
import type {
  CommunityMetadata,
  CommunityOS,
  CommunityResultRecord,
  CommunityStep,
  CommunityTask,
  EffectiveCommandSpec,
  ExpandedCommand,
} from './community_types.ts';
import { getMoonVersion } from './moon.ts';
import { executeWithExclusiveConcurrency } from './utils.ts';
import { sha256Hex } from './log.ts';

const DEFAULT_MAX_CONCURRENT_REPOS = 2;
const MOON_ENV = {
  MOON_IGNORE_PREBUILD: '1',
  MOON_NO_WORKSPACE: '1',
} as const;
const WARNING_LINE_PATTERN = /^Warning: \[[0-9]{4}\]/m;
const execFileAsync = promisify(execFile);

export interface CommunityStatOptions {
  config?: string;
  outDir?: string;
  os?: CommunityOS;
  maxConcurrentRepos?: number;
}

interface ProcessResult {
  success: boolean;
  exit_code?: number;
  elapsed: number;
  reason?: string;
}

export function hasWarningDiagnostic(output: string): boolean {
  return WARNING_LINE_PATTERN.test(output);
}

export function shouldDisableGitAutocrlf(os: NodeJS.Platform): boolean {
  return os === 'win32';
}

async function commandOutputHasWarning(paths: { stdout_path: string; stderr_path: string }): Promise<boolean> {
  const [stdout, stderr] = await Promise.all([
    readFile(paths.stdout_path, 'utf8').catch(() => ''),
    readFile(paths.stderr_path, 'utf8').catch(() => ''),
  ]);
  return hasWarningDiagnostic(stdout) || hasWarningDiagnostic(stderr);
}

function groupTasks(tasks: CommunityTask[]): CommunityTask[][] {
  const groups = new Map<string, CommunityTask[]>();
  for (const task of tasks) {
    const key = `${task.repo}\0${task.branch}`;
    const group = groups.get(key) ?? [];
    group.push(task);
    groups.set(key, group);
  }
  return Array.from(groups.values());
}

function isResourceIntensiveGroup(tasks: CommunityTask[]): boolean {
  return tasks.some((task) => task.resource_intensive === true);
}

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

export async function getDashboardCommitSha(): Promise<string | undefined> {
  const githubSha = process.env.GITHUB_SHA?.trim();
  if (githubSha) return githubSha;

  try {
    return await runGit(['rev-parse', 'HEAD'], process.cwd());
  } catch {
    return undefined;
  }
}

async function cloneRepo(task: CommunityTask, repoDir: string, workdir: string): Promise<string> {
  const config = shouldDisableGitAutocrlf(process.platform) ? ['-c', 'core.autocrlf=false'] : [];
  await runGit(['clone', ...config, '--depth', '1', '-b', task.branch, task.repo, repoDir], workdir);
  return await runGit(['rev-parse', 'HEAD'], repoDir);
}

async function makeLogPaths(
  dataDir: string,
  task: CommunityTask,
  step: CommunityStep,
): Promise<{ stdout_path: string; stderr_path: string }> {
  await mkdir(join(dataDir, 'logs'), { recursive: true });
  const hash = await sha256Hex([
    task.repo,
    task.branch,
    task.module_path,
    task.os,
    task.backend,
    step,
  ].join('|'));
  const prefix = hash.slice(0, 16);
  return {
    stdout_path: join(dataDir, 'logs', `${prefix}-${step}.stdout.log`),
    stderr_path: join(dataDir, 'logs', `${prefix}-${step}.stderr.log`),
  };
}

function commandContext(task: CommunityTask, command: EffectiveCommandSpec) {
  return {
    backend: task.backend,
    os: task.os,
    repo: task.repo,
    branch: task.branch,
    module: task.module_path,
    working_directory: command.working_directory,
  };
}

function baseRecord(
  task: CommunityTask,
  step: CommunityStep,
  command: EffectiveCommandSpec,
  commitSha: string | undefined,
  expandedCommand: ExpandedCommand | undefined,
): Omit<CommunityResultRecord, 'status'> {
  const env = Object.keys(command.env).length > 0 ? { env: { ...command.env } } : {};

  return {
    repo: task.repo,
    branch: task.branch,
    commit_sha: commitSha,
    module_path: task.module_path,
    os: task.os,
    backend: task.backend,
    step,
    working_directory: command.working_directory,
    expanded_command: expandedCommand,
    ...env,
  };
}

async function writeFailureLog(
  dataDir: string,
  task: CommunityTask,
  step: CommunityStep,
  message: string,
): Promise<{ stdout_path: string; stderr_path: string }> {
  const paths = await makeLogPaths(dataDir, task, step);
  await writeFile(paths.stdout_path, '');
  await writeFile(paths.stderr_path, message);
  return paths;
}

async function runExpandedCommand(
  expandedCommand: ExpandedCommand,
  cwd: string,
  env: Record<string, string>,
  timeoutSeconds: number,
  stdoutPath: string,
  stderrPath: string,
): Promise<ProcessResult> {
  const started = performance.now();
  const shell = typeof expandedCommand === 'string';
  const [command, ...args] = shell ? [expandedCommand] : expandedCommand;

  try {
    await using stdoutFile = await open(stdoutPath, 'w');
    await using stderrFile = await open(stderrPath, 'w');
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...MOON_ENV, ...env },
      shell,
      stdio: ['inherit', stdoutFile.fd, stderrFile.fd],
    });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = child.kill('SIGKILL');
    }, timeoutSeconds * 1000);

    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('close', resolve);
        child.once('error', reject);
      });
      return {
        success: code === 0 && !timedOut,
        exit_code: code ?? undefined,
        elapsed: Math.round((performance.now() - started) / 10) / 100,
        reason: timedOut ? `Command timed out after ${timeoutSeconds} seconds.` : undefined,
      };
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    await writeFile(stderrPath, error instanceof Error ? error.message : String(error)).catch(() => {});
    return {
      success: false,
      elapsed: Math.round((performance.now() - started) / 10) / 100,
      reason: String(error),
    };
  }
}

async function executeStep(
  repoDir: string,
  dataDir: string,
  task: CommunityTask,
  step: CommunityStep,
  commitSha: string | undefined,
): Promise<CommunityResultRecord> {
  const command = task.commands[step];
  const expandedCommand = expandCommand(command, commandContext(task, command));
  const record = baseRecord(task, step, command, commitSha, expandedCommand);

  if (command.skip) {
    return {
      ...record,
      status: 'Skipped',
      reason: command.reason ?? `${step} skipped by configuration.`,
    };
  }

  if (!expandedCommand) {
    return {
      ...record,
      status: 'Error',
      reason: `No executable command was resolved for ${step}.`,
    };
  }

  const paths = await makeLogPaths(dataDir, task, step);
  const startTime = new Date().toISOString();
  const result = await runExpandedCommand(
    expandedCommand,
    join(repoDir, command.working_directory),
    command.env,
    command.timeout_seconds ?? (step === 'check' ? 600 : 1200),
    paths.stdout_path,
    paths.stderr_path,
  );

  const hasWarnings = result.success && step === 'check' && await commandOutputHasWarning(paths);
  const status: CommunityResultRecord['status'] = !result.success
    ? 'Error'
    : hasWarnings
    ? 'Passed with Warning'
    : 'Pass';

  return {
    ...record,
    status,
    start_time: startTime,
    elapsed: result.elapsed,
    exit_code: result.exit_code,
    stdout_path: paths.stdout_path,
    stderr_path: paths.stderr_path,
    reason: result.reason,
  };
}

function skippedAfterCheck(task: CommunityTask, commitSha: string | undefined, reason: string): CommunityResultRecord {
  const command = task.commands.test;
  const expandedCommand = expandCommand(command, commandContext(task, command));
  return {
    ...baseRecord(task, 'test', command, commitSha, expandedCommand),
    status: 'Skipped',
    reason,
  };
}

function excludedRecords(task: CommunityTask): CommunityResultRecord[] {
  return (['check', 'test'] as const).map((step) => {
    const command = task.commands[step];
    return {
      ...baseRecord(task, step, command, undefined, undefined),
      status: 'Excluded',
      reason: 'Excluded by matrix configuration.',
    };
  });
}

async function cloneFailureRecords(
  dataDir: string,
  tasks: CommunityTask[],
  error: unknown,
): Promise<CommunityResultRecord[]> {
  const message = error instanceof Error ? error.message : String(error);
  const records: CommunityResultRecord[] = [];

  for (const task of tasks) {
    const checkCommand = task.commands.check;
    const checkExpanded = expandCommand(checkCommand, commandContext(task, checkCommand));
    const paths = await writeFailureLog(dataDir, task, 'check', message);
    records.push({
      ...baseRecord(task, 'check', checkCommand, undefined, checkExpanded),
      status: 'Error',
      stdout_path: paths.stdout_path,
      stderr_path: paths.stderr_path,
      reason: `Failed to clone repository: ${message}`,
    });
    records.push(skippedAfterCheck(task, undefined, 'Skipped because repository checkout failed.'));
  }

  return records;
}

async function executeRepoGroup(dataDir: string, tasks: CommunityTask[]): Promise<CommunityResultRecord[]> {
  if (tasks.length === 0) return [];

  const tmp = await mkdtemp(join(tmpdir(), 'community-cakes-'));
  const repoDir = join(tmp, 'repo');

  try {
    let commitSha: string;
    try {
      commitSha = await cloneRepo(tasks[0], repoDir, tmp);
    } catch (error) {
      return await cloneFailureRecords(dataDir, tasks, error);
    }

    const records: CommunityResultRecord[] = [];
    for (const task of tasks) {
      const check = await executeStep(repoDir, dataDir, task, 'check', commitSha);
      records.push(check);

      if (check.status === 'Pass' || check.status === 'Passed with Warning') {
        records.push(await executeStep(repoDir, dataDir, task, 'test', commitSha));
      } else {
        records.push(skippedAfterCheck(task, commitSha, `Skipped because check was ${check.status}.`));
      }
    }
    return records;
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

export async function communityStat(
  options: CommunityStatOptions,
): Promise<{ metadata: CommunityMetadata; result: CommunityResultRecord[]; os: CommunityOS; outDir: string }> {
  const os = options.os ?? getCurrentCommunityOS();
  const outDir = options.outDir ?? `data/community/${os}`;
  const config = await loadReposConfig(options.config ?? 'resources/repos.yaml');
  const tasks = expandReposConfig(config, os, { includeExcluded: true });
  const executableTasks = tasks.filter((task) => !task.excluded);
  const excludedResult = tasks.filter((task) => task.excluded).flatMap(excludedRecords);
  const groups = groupTasks(executableTasks);
  const maxConcurrentRepos = options.maxConcurrentRepos ??
    parseInt(process.env.MAX_CONCURRENT_REPOS ?? String(DEFAULT_MAX_CONCURRENT_REPOS), 10);

  const groupedResults = await executeWithExclusiveConcurrency(
    groups.map((group) => ({
      exclusive: isResourceIntensiveGroup(group),
      run: () => executeRepoGroup(outDir, group),
    })),
    maxConcurrentRepos,
  );

  return {
    os,
    outDir,
    metadata: {
      runId: process.env.GITHUB_ACTION_RUN_ID || '0',
      runNumber: process.env.GITHUB_ACTION_RUN_NUMBER || '0',
      generated_at: new Date().toISOString(),
      dashboard_commit_sha: await getDashboardCommitSha(),
      toolchainVersion: await getMoonVersion(),
    },
    result: [...groupedResults.flat(), ...excludedResult],
  };
}

export async function writeCommunityJsonl(
  path: string,
  metadata: CommunityMetadata,
  records: CommunityResultRecord[],
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  function* lines() {
    yield `${JSON.stringify(metadata)}\n`;
    for (const record of records) {
      yield `${JSON.stringify(record)}\n`;
    }
  }
  await writeFile(path, lines());
}
