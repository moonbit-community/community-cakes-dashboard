import { deepStrictEqual, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { expandCommand, expandReposConfig, normalizeGitHubLink } from './community_config.ts';
import type { ReposConfig } from './community_types.ts';

test('normalizeGitHubLink removes trailing slash and git suffix', () => {
  deepStrictEqual(normalizeGitHubLink(' https://github.com/example/project.git/ '), 'https://github.com/example/project');
});

test('expandReposConfig propagates repo resource_intensive flag to tasks', () => {
  const config: ReposConfig = {
    schema_version: 1,
    defaults: {
      matrix: {
        os: ['linux-x64'],
        backends: ['wasm', 'js'],
      },
      commands: {
        check: {
          argv: ['moon', 'check', '--target', '{backend}'],
        },
        test: {
          skip: true,
          reason: 'not required for this test',
        },
      },
    },
    repos: {
      'https://github.com/example/heavy': {
        branch: 'main',
        resource_intensive: true,
        modules: [
          { path: '.' },
          { path: 'examples/foo' },
        ],
      },
      'https://github.com/example/light': {
        branch: 'main',
      },
      'https://github.com/example/explicit-light': {
        branch: 'main',
        resource_intensive: false,
      },
    },
  };

  const tasks = expandReposConfig(config, 'linux-x64');
  const heavyTasks = tasks.filter((task) => task.repo === 'https://github.com/example/heavy');
  const lightTasks = tasks.filter((task) => task.repo !== 'https://github.com/example/heavy');

  deepStrictEqual(heavyTasks.length, 4);
  deepStrictEqual(heavyTasks.every((task) => task.resource_intensive === true), true);
  deepStrictEqual(lightTasks.every((task) => task.resource_intensive === false), true);
});

test('expandReposConfig preserves inherited command when override only sets env', () => {
  const config: ReposConfig = {
    schema_version: 1,
    defaults: {
      matrix: {
        os: ['linux-x64'],
        backends: ['js'],
      },
      commands: {
        check: {
          argv: ['moon', 'check', '--target', '{backend}'],
        },
        test: {
          argv: ['moon', 'test', '--target', '{backend}'],
          timeout_seconds: 1200,
          run_after: 'check_passed',
        },
      },
    },
    repos: {
      'https://github.com/example/project': {
        branch: 'main',
        commands: {
          test: {
            env: { NODE_OPTIONS: '--max-old-space-size=4096' },
          },
        },
      },
    },
  };

  const [task] = expandReposConfig(config, 'linux-x64');

  deepStrictEqual(task.commands.test.argv, ['moon', 'test', '--target', '{backend}']);
  deepStrictEqual(task.commands.test.env, { NODE_OPTIONS: '--max-old-space-size=4096' });
  deepStrictEqual(task.commands.test.timeout_seconds, 1200);
  deepStrictEqual(task.commands.test.run_after, 'check_passed');
});

test('expandReposConfig applies module matrix and ordered overrides', () => {
  const config: ReposConfig = {
    schema_version: 1,
    defaults: {
      matrix: {
        os: ['linux-x64', 'windows-x64'],
        backends: ['wasm', 'native'],
      },
      commands: {
        check: {
          argv: ['moon', 'check', '--target', '{backend}'],
          timeout_seconds: 600,
        },
        test: {
          argv: ['moon', 'test', '--target', '{backend}'],
          timeout_seconds: 1200,
          run_after: 'check_passed',
        },
      },
    },
    repos: {
      'https://github.com/example/project.git': {
        branch: 'main',
        matrix: {
          exclude: [{ os: 'windows-x64', backend: 'native' }],
        },
        modules: [
          {
            path: '.',
          },
          {
            path: 'examples/foo',
            matrix: {
              backends: ['wasm'],
            },
          },
        ],
        overrides: [
          {
            match: { os: ['linux-x64'], backends: ['native'] },
            env: { NATIVE_ONLY: '1' },
            commands: {
              test: {
                shell: './scripts/native-test.sh {backend}',
                timeout_seconds: 42,
              },
            },
          },
        ],
      },
    },
  };

  const tasks = expandReposConfig(config, 'linux-x64');
  deepStrictEqual(tasks.map((task) => `${task.module_path}:${task.backend}`), [
    '.:wasm',
    '.:native',
    'examples/foo:wasm',
  ]);

  const windowsTasks = expandReposConfig(config, 'windows-x64');
  deepStrictEqual(windowsTasks.map((task) => `${task.module_path}:${task.backend}`), [
    '.:wasm',
    'examples/foo:wasm',
  ]);

  const windowsTasksWithExcluded = expandReposConfig(config, 'windows-x64', { includeExcluded: true });
  deepStrictEqual(
    windowsTasksWithExcluded.map((task) => `${task.module_path}:${task.backend}:${task.excluded === true}`),
    [
      '.:wasm:false',
      '.:native:true',
      'examples/foo:wasm:false',
    ],
  );

  const native = tasks.find((task) => task.backend === 'native');
  ok(native);
  deepStrictEqual(native.repo, 'https://github.com/example/project');
  deepStrictEqual(native.commands.test.shell, './scripts/native-test.sh {backend}');
  deepStrictEqual(native.commands.test.timeout_seconds, 42);
  deepStrictEqual(native.commands.test.env, { NATIVE_ONLY: '1' });

  const expanded = expandCommand(native.commands.test, {
    backend: native.backend,
    os: native.os,
    repo: native.repo,
    branch: native.branch,
    module: native.module_path,
    working_directory: native.commands.test.working_directory,
  });
  deepStrictEqual(expanded, './scripts/native-test.sh native');
});
