import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import z from 'zod';
import { communityStat, writeCommunityJsonl } from './lib/community_health.ts';
import { type CommunityOS, CommunityOSSchema, ReposConfigSchema } from './lib/community_types.ts';

type Cli =
  | { subcommand: 'stat'; options: { config?: string; outDir?: string; os?: CommunityOS; maxConcurrentRepos?: number } }
  | { subcommand: 'schema' };

function showHelp() {
  console.log(`
Community Cakes Dashboard

USAGE:
    node main.ts <SUBCOMMAND> [OPTIONS]

SUBCOMMANDS:
    stat             Run MoonBit nightly health checks from resources/repos.yaml
    schema           Generate resources/repos.schema.json

GLOBAL OPTIONS:
    -h, --help       Show this help message
`);
}

function showStatHelp() {
  console.log(`
Run nightly health checks

USAGE:
    npm run stat -- [OPTIONS]

OPTIONS:
    --config <PATH>                  Path to repos.yaml [default: resources/repos.yaml]
    --out-dir <PATH>                 Output directory [default: data/community/<os>]
    --os <OS>                        windows-x64, macos-arm64, or linux-x64 [default: auto]
    --max-concurrent-repos <NUMBER>  Maximum concurrent repositories [default: 2]
    -h, --help                       Show this help message
`);
}

function parseCommunityOs(value: unknown): CommunityOS | undefined {
  if (value === undefined) return undefined;
  const parsed = CommunityOSSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Invalid --os value: ${String(value)}. Expected windows-x64, macos-arm64, or linux-x64.`);
  }
  return parsed.data;
}

function parseStatArgs(args: string[]): Cli {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      'out-dir': { type: 'string' },
      os: { type: 'string' },
      'max-concurrent-repos': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) {
    showStatHelp();
    process.exit(0);
  }

  return {
    subcommand: 'stat',
    options: {
      config: values.config,
      outDir: values['out-dir'],
      os: parseCommunityOs(values.os),
      maxConcurrentRepos: values['max-concurrent-repos'] ? parseInt(values['max-concurrent-repos'], 10) : undefined,
    },
  };
}

function parseCli(args: string[]): Cli {
  const [subcommand, ...rest] = args;
  if (subcommand === '-h' || subcommand === '--help') {
    showHelp();
    process.exit(0);
  }

  switch (subcommand) {
    case 'stat':
      return parseStatArgs(rest);
    case 'schema':
      return { subcommand: 'schema' };
    default:
      throw new Error(subcommand ? `Unknown subcommand: ${subcommand}` : 'No subcommand specified.');
  }
}

try {
  const cli = parseCli(process.argv.slice(2));

  if (cli.subcommand === 'stat') {
    const dashboard = await communityStat(cli.options);
    const path = join(dashboard.outDir, 'data.jsonl');
    await writeCommunityJsonl(path, dashboard.metadata, dashboard.result);
    console.log(`Wrote ${dashboard.result.length} health records to ${path}`);
  } else if (cli.subcommand === 'schema') {
    await mkdir('resources', { recursive: true });
    await writeFile(
      'resources/repos.schema.json',
      `${JSON.stringify(z.toJSONSchema(ReposConfigSchema), null, 2)}\n`,
    );
    console.log('Generated resources/repos.schema.json');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
